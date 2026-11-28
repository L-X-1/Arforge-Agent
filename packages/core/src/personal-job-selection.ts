import { PersonalJob } from "@arforge-ai/schema/personal-job"
import { Event } from "@arforge-ai/schema/event"
import { and, eq, inArray, sql } from "drizzle-orm"
import { Duration, Effect, Schema } from "effect"
import type { Database } from "./database/database"
import { usesPostgres } from "./database/dialect"
import { EventSequenceTable, EventTable } from "./event/sql"
import { SessionTable } from "./session/sql"

type SessionID = PersonalJob.Info["sessionID"]

export type Selection = {
  readonly sessionID?: SessionID
} & (
  | { readonly kind: "list"; readonly status?: PersonalJob.Status }
  | { readonly kind: "due" | "recurring"; readonly now: number }
  | { readonly kind: "recover"; readonly before: number }
)

export type Head = { readonly id: string; readonly created_at: string; readonly session_id: SessionID }
type Cursor = { readonly id: string; readonly created_at?: string }

// PostgreSQL jsonb cannot represent U+0000 or lone UTF-16 surrogates in
// strings. Remove only those escapes in selection hints. Keep valid pairs and
// literal backslash sequences. Canonical replay still reads the original text.
const unsupportedEscapes =
  String.raw`(?<!\\)((?:\\\\)*)(?:(\\u[dD][89aAbB][0-9a-fA-F]{2}\\u[dD][c-fC-F][0-9a-fA-F]{2})|\\u(?:0000|[dD][89a-fA-F][0-9a-fA-F]{2}))`
const escapeReplacement = String.raw`\1\2`
const escapedCodeUnit = String.raw`\u`
const sourcePayload = usesPostgres
  ? sql`CASE WHEN strpos(${EventTable.data}, ${escapedCodeUnit}) > 0
      THEN regexp_replace(${EventTable.data}, ${unsupportedEscapes}, ${escapeReplacement}, 'g')
      ELSE ${EventTable.data} END`
  : sql`${EventTable.data}`
const safePayload = usesPostgres
  ? sql`CASE WHEN pg_input_is_valid(raw, 'jsonb') THEN CAST(raw AS jsonb) END`
  : sql`CASE WHEN json_valid(raw) THEN raw END`

const field = (type: "string" | "number", ...path: string[]) => {
  if (usesPostgres) {
    const pathArgs = sql.join(path.map((segment) => sql`${segment}`), sql`, `)
    const value = sql`jsonb_extract_path(payload, ${pathArgs})`
    const scalar = sql`(${value} #>> '{}')`
    return sql`CASE WHEN jsonb_typeof(${value}) = ${type}
      THEN ${type === "number" ? sql`CAST(${scalar} AS numeric)` : scalar} END`
  }
  const key = "$." + path.join(".")
  const matches = type === "string"
    ? sql`json_type(payload, ${key}) = 'text'`
    : sql`json_type(payload, ${key}) IN ('integer', 'real')`
  return sql`CASE WHEN ${matches} THEN json_extract(payload, ${key}) END`
}

const liveEventTypes = [...Event.durable([PersonalJob.Event.Created, PersonalJob.Event.Changed]).keys()]
const maximumEpoch = 8_640_000_000_000_000
const currentHeads = (owner: Database.Principal, after?: string, payload = sourcePayload) => sql`
  SELECT ${EventSequenceTable.aggregate_id} AS id, ${payload} AS raw
  FROM ${EventSequenceTable}
  INNER JOIN ${EventTable}
    ON ${EventTable.aggregate_id} = ${EventSequenceTable.aggregate_id}
    AND ${EventTable.seq} = ${EventSequenceTable.seq}
    AND ${EventTable.tenant_id} = ${EventSequenceTable.tenant_id}
    AND ${EventTable.owner_user_id} = ${EventSequenceTable.owner_user_id}
  WHERE ${EventSequenceTable.tenant_id} = ${owner.tenantID}
    AND ${EventSequenceTable.owner_user_id} = ${owner.userID}
    AND ${EventTable.type} IN (${sql.join(liveEventTypes.map((type) => sql`${type}`), sql`, `)})
    ${after !== undefined ? sql`AND ${EventSequenceTable.aggregate_id} > ${after}` : sql.empty()}
`

const selectHeads = (
  db: Database.Interface["db"],
  owner: Database.Principal,
  selection: Selection,
  limit: number,
  cursor?: Cursor,
) => {
  const conditions = [
    sql`event_job_id = id AND job_id = id AND session_id IS NOT NULL
      AND created_at BETWEEN ${-maximumEpoch} AND ${maximumEpoch}`,
  ]
  if (selection.sessionID !== undefined) conditions.push(sql`session_id = ${selection.sessionID}`)
  if (cursor?.created_at !== undefined)
    conditions.push(sql`(created_at < CAST(${cursor.created_at} AS numeric)
      OR (created_at = CAST(${cursor.created_at} AS numeric) AND id > ${cursor.id}))`)
  if (selection.kind === "list") {
    if (selection.status !== undefined) conditions.push(sql`status = ${selection.status}`)
  } else {
    conditions.push(sql`EXISTS (
      SELECT 1 FROM ${SessionTable}
      WHERE ${SessionTable.id} = heads.session_id
        AND ${SessionTable.tenant_id} = ${owner.tenantID}
        AND ${SessionTable.owner_user_id} = ${owner.userID}
    )`)
    if (selection.kind === "due")
      conditions.push(sql`status = 'queued' AND (next_run_at <= ${selection.now} OR started_at IS NOT NULL)`)
    else if (selection.kind === "recurring")
      conditions.push(sql`status IN ('completed', 'failed') AND schedule_kind = 'cron' AND next_run_at <= ${selection.now}`)
    else if (selection.kind === "recover")
      conditions.push(sql`status = 'running' AND COALESCE(heartbeat_at, started_at, updated_at) <= ${selection.before}`)
  }
  const order = selection.kind === "list" ? sql`heads.created_at DESC, id ASC` : sql`id ASC`
  const after = cursor?.created_at === undefined ? cursor?.id : undefined
  return db.all<Head>(sql`
    WITH current_heads AS (
      ${currentHeads(owner, after)}
    ), payloads AS MATERIALIZED (
      SELECT id, ${safePayload} AS payload FROM current_heads
    ), heads AS (
      SELECT id,
        ${field("string", "jobID")} AS event_job_id,
        ${field("string", "job", "id")} AS job_id,
        ${field("string", "job", "sessionID")} AS session_id,
        ${field("string", "job", "status")} AS status,
        ${field("string", "job", "schedule", "kind")} AS schedule_kind,
        ${field("number", "job", "schedule", "nextRunAt")} AS next_run_at,
        ${field("number", "job", "execution", "heartbeatAt")} AS heartbeat_at,
        ${field("number", "job", "time", "started")} AS started_at,
        ${field("number", "job", "time", "updated")} AS updated_at,
        ${field("number", "job", "time", "created")} AS created_at
      FROM payloads
    )
    SELECT id, CAST(created_at AS text) AS created_at, session_id
    FROM heads
    WHERE ${sql.join(conditions, sql` AND `)}
    ORDER BY ${order}
    LIMIT ${limit}
  `)
}

const decodeHint = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      jobID: Schema.String,
      job: Schema.Struct({
        id: Schema.String,
        sessionID: PersonalJob.Info.fields.sessionID,
        status: PersonalJob.Status,
        schedule: Schema.Struct({ kind: Schema.String, nextRunAt: Schema.Finite }),
        time: Schema.Struct({ created: Schema.Finite, started: Schema.optionalKey(Schema.Finite), updated: Schema.Finite }),
        execution: Schema.optionalKey(Schema.Struct({ heartbeatAt: Schema.Finite })),
      }),
    }),
  ),
)

type RawHead = { readonly id: string; readonly raw: string }
const rawPageSize = 128
const compareChronological = (left: Cursor, right: Cursor) =>
  Number(right.created_at) - Number(left.created_at) || (left.id < right.id ? -1 : Number(left.id > right.id))

const eligibleHint = (row: RawHead, selection: Selection): Head | undefined => {
  const decoded = decodeHint(row.raw)
  if (decoded._tag === "None") return undefined
  const { jobID, job } = decoded.value
  if (
    jobID !== row.id ||
    job.id !== row.id ||
    Math.abs(job.time.created) > maximumEpoch ||
    (selection.sessionID !== undefined && selection.sessionID !== job.sessionID)
  ) return undefined
  if (selection.kind === "list") {
    if (selection.status !== undefined && job.status !== selection.status) return undefined
  } else {
    // Bind only session IDs PostgreSQL can contain, including valid non-BMP characters.
    if (/[\u0000\uD800-\uDFFF]/u.test(job.sessionID)) return undefined
    if (selection.kind === "recover") {
      const lastActivity = job.execution?.heartbeatAt ?? job.time.started ?? job.time.updated
      if (job.status !== "running" || lastActivity > selection.before) return undefined
    } else if (selection.kind === "due") {
      if (job.status !== "queued" || (job.schedule.nextRunAt > selection.now && job.time.started === undefined))
        return undefined
    } else if (
      (job.status !== "completed" && job.status !== "failed") ||
      job.schedule.kind !== "cron" ||
      job.schedule.nextRunAt > selection.now
    ) return undefined
  }
  return { id: row.id, created_at: String(job.time.created), session_id: job.sessionID }
}

const selectLegacyHeads = Effect.fn("PersonalJob.selectLegacyHeads")(function* (
  db: Database.Interface["db"],
  owner: Database.Principal,
  selection: Selection,
  limit: number,
  cursor?: Cursor,
) {
  let after = selection.kind === "list" ? undefined : cursor?.id
  const heads: Head[] = []
  for (;;) {
    const rows = yield* db.all<RawHead>(sql`
      ${currentHeads(owner, after, sql`${EventTable.data}`)}
      ORDER BY ${EventSequenceTable.aggregate_id} ASC
      LIMIT ${rawPageSize}
    `)
    const candidates = rows.flatMap((row) => {
      const candidate = eligibleHint(row, selection)
      return candidate ? [candidate] : []
    })
    if (selection.kind === "list") {
      heads.push(...candidates.filter((candidate) => !cursor || compareChronological(candidate, cursor) > 0))
      heads.sort(compareChronological)
      heads.length = Math.min(heads.length, limit)
    } else if (candidates.length > 0) {
      const sessionIDs = [...new Set(candidates.map((row) => row.session_id))]
      const sessions = yield* db
        .select({ id: SessionTable.id })
        .from(SessionTable)
        .where(and(
          inArray(SessionTable.id, sessionIDs),
          eq(SessionTable.tenant_id, owner.tenantID),
          eq(SessionTable.owner_user_id, owner.userID),
        ))
        .all()
      const accessible = new Set(sessions.map((row) => row.id))
      heads.push(...candidates.filter((candidate) => accessible.has(candidate.session_id)))
      if (heads.length >= limit) return heads.slice(0, limit)
    }
    if (rows.length < rawPageSize) return heads
    after = rows.at(-1)!.id
  }
})

export const makeHeadSelector = Effect.fn("PersonalJob.makeHeadSelector")(function* (db: Database.Interface["db"]) {
  const probe = usesPostgres
    ? db.get<{ supported: boolean }>(sql`
        SELECT pg_catalog.to_regprocedure('pg_catalog.pg_input_is_valid(text,text)') IS NOT NULL AS supported
      `).pipe(Effect.map((row) => row?.supported === true))
    : Effect.succeed(true)
  const [cached, invalidate] = yield* Effect.cachedInvalidateWithTTL(probe, Duration.infinity)
  return (owner: Database.Principal, selection: Selection, limit: number, cursor?: Cursor) =>
    cached.pipe(
      Effect.tapError(() => invalidate),
      Effect.flatMap((supported) =>
        supported ? selectHeads(db, owner, selection, limit, cursor) : selectLegacyHeads(db, owner, selection, limit, cursor),
      ),
    )
})
