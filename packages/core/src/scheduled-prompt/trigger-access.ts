export * as ScheduledPromptTriggerAccess from "./trigger-access"

import { ScheduledPrompt } from "@arforge-ai/schema/scheduled-prompt"
import { and, asc, count, eq } from "drizzle-orm"
import { Context, DateTime, Effect, Layer, Schema } from "effect"
import { Database } from "../database/database"
import { makeGlobalNode } from "../effect/app-node"
import { SessionSchema } from "../session/schema"
import { ScheduledPromptTable, SessionTable } from "../session/sql"
import { Lifetime, jitter, requireOccurrence, validateTimezone } from "./timing"

const MaximumPerSession = 64

export class AccessError extends Schema.TaggedErrorClass<AccessError>()("ScheduledPrompt.TriggerAccessError", {
  code: Schema.String,
  message: Schema.String,
}) {}

export interface Interface {
  readonly list: (sessionID: SessionSchema.ID) => Effect.Effect<ReadonlyArray<ScheduledPrompt.Info>, AccessError>
  readonly get: (input: {
    readonly sessionID: SessionSchema.ID
    readonly scheduleID: ScheduledPrompt.ID
  }) => Effect.Effect<ScheduledPrompt.Info, AccessError>
  readonly create: (input: {
    readonly sessionID: SessionSchema.ID
    readonly name: ScheduledPrompt.Name
    readonly cron: ScheduledPrompt.Cron
    readonly timezone?: ScheduledPrompt.Timezone
    readonly prompt: ScheduledPrompt.Prompt
    readonly recurring: boolean
    readonly durable: boolean
    readonly enabled: boolean
  }) => Effect.Effect<ScheduledPrompt.Info, AccessError>
  readonly update: (input: {
    readonly sessionID: SessionSchema.ID
    readonly scheduleID: ScheduledPrompt.ID
    readonly name?: ScheduledPrompt.Name
    readonly cron?: ScheduledPrompt.Cron
    readonly timezone?: ScheduledPrompt.Timezone
    readonly expectedRevision?: number
    readonly prompt?: ScheduledPrompt.Prompt
    readonly recurring?: boolean
    readonly enabled?: boolean
  }) => Effect.Effect<ScheduledPrompt.Info, AccessError>
  readonly runRequested: (input: {
    readonly sessionID: SessionSchema.ID
    readonly scheduleID: ScheduledPrompt.ID
  }) => Effect.Effect<ScheduledPrompt.Info, AccessError>
}

export class Service extends Context.Service<Service, Interface>()("@arforge/v2/ScheduledPromptTriggerAccess") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const database = yield* Database.Service
    const { db } = database

    const sessionExists = Effect.fn("ScheduledPromptTriggerAccess.sessionExists")(function* (
      sessionID: SessionSchema.ID,
    ) {
      const row = yield* db
        .select({ id: SessionTable.id })
        .from(SessionTable)
        .where(eq(SessionTable.id, sessionID))
        .get()
        .pipe(Effect.orDie)
      if (!row) return yield* access("SESSION_NOT_FOUND", "session not found")
    })

    const lookup = Effect.fn("ScheduledPromptTriggerAccess.lookup")(function* (input: {
      readonly sessionID: SessionSchema.ID
      readonly scheduleID: ScheduledPrompt.ID
    }) {
      yield* sessionExists(input.sessionID)
      const row = yield* db
        .select()
        .from(ScheduledPromptTable)
        .where(and(eq(ScheduledPromptTable.id, input.scheduleID), eq(ScheduledPromptTable.session_id, input.sessionID)))
        .get()
        .pipe(Effect.orDie)
      if (!row) return yield* access("TRIGGER_NOT_FOUND", "scheduled prompt not found")
      return row
    })

    const list: Interface["list"] = Effect.fn("ScheduledPromptTriggerAccess.list")(function* (sessionID) {
      yield* sessionExists(sessionID)
      const rows = yield* db
        .select()
        .from(ScheduledPromptTable)
        .where(eq(ScheduledPromptTable.session_id, sessionID))
        .orderBy(asc(ScheduledPromptTable.time_created), asc(ScheduledPromptTable.id))
        .all()
        .pipe(Effect.orDie)
      return rows.map(fromRow)
    })

    const get: Interface["get"] = Effect.fn("ScheduledPromptTriggerAccess.get")(function* (input) {
      return fromRow(yield* lookup(input))
    })

    const create: Interface["create"] = Effect.fn("ScheduledPromptTriggerAccess.create")(function* (input) {
      yield* sessionExists(input.sessionID)
      const now = Date.now()
      const id = ScheduledPrompt.ID.create()
      const expires = now + Lifetime
      const nextRun = yield* nextRunEffect(input.cron, now, id, expires, input.timezone)
      const row = yield* db
        .transaction((tx) =>
          Effect.gen(function* () {
            const conflict = yield* tx
              .select({ id: ScheduledPromptTable.id })
              .from(ScheduledPromptTable)
              .where(and(eq(ScheduledPromptTable.session_id, input.sessionID), eq(ScheduledPromptTable.name, input.name)))
              .get()
            if (conflict) return yield* access("NAME_CONFLICT", "scheduled prompt name already exists")
            const total = yield* tx
              .select({ value: count() })
              .from(ScheduledPromptTable)
              .where(eq(ScheduledPromptTable.session_id, input.sessionID))
              .get()
            if ((total?.value ?? 0) >= MaximumPerSession)
              return yield* access("LIMIT_EXCEEDED", `scheduled prompt limit is ${MaximumPerSession}`)
            const inserted = yield* tx
              .insert(ScheduledPromptTable)
              .values({
                id,
                session_id: input.sessionID,
                name: input.name,
                cron: input.cron,
                timezone: input.timezone,
                prompt: input.prompt,
                recurring: input.recurring,
                durable: input.durable,
                enabled: input.enabled,
                status: "scheduled",
                next_run: nextRun,
                expires,
              })
              .returning()
              .get()
            if (!inserted) return yield* access("WRITE_FAILED", "failed to create scheduled prompt")
            return inserted
          }),
        )
        .pipe(databaseOrAccess)
      return fromRow(row)
    })

    const update: Interface["update"] = Effect.fn("ScheduledPromptTriggerAccess.update")(function* (input) {
      const current = yield* lookup(input)
      if (input.expectedRevision !== undefined && input.expectedRevision !== current.revision)
        return yield* access("STALE_REVISION", "scheduled prompt changed concurrently")
      if (["running", "completed", "expired"].includes(current.status))
        return yield* access("INVALID_STATE", `scheduled prompt cannot be updated while ${current.status}`)
      if (input.name !== undefined && input.name !== current.name) {
        const conflict = yield* db
          .select({ id: ScheduledPromptTable.id })
          .from(ScheduledPromptTable)
          .where(and(eq(ScheduledPromptTable.session_id, input.sessionID), eq(ScheduledPromptTable.name, input.name)))
          .get()
          .pipe(Effect.orDie)
        if (conflict) return yield* access("NAME_CONFLICT", "scheduled prompt name already exists")
      }
      const now = Date.now()
      const enabled = input.enabled ?? current.enabled
      const cron = input.cron ?? current.cron
      const timezone = input.timezone ?? current.timezone ?? undefined
      const recalculate = input.cron !== undefined || input.timezone !== undefined || input.recurring !== undefined || input.enabled === true
      const nextRun = recalculate
        ? yield* nextRunEffect(cron, now, current.id, current.expires, timezone)
        : current.next_run
      const updated = yield* db
        .update(ScheduledPromptTable)
        .set({
          name: input.name,
          cron: input.cron,
          timezone: input.timezone,
          prompt: input.prompt,
          recurring: input.recurring,
          enabled,
          status: enabled ? "scheduled" : current.status,
          next_run: nextRun,
          last_error: "",
          revision: current.revision + 1,
        })
        .where(
          and(
            eq(ScheduledPromptTable.id, input.scheduleID),
            eq(ScheduledPromptTable.session_id, input.sessionID),
            eq(ScheduledPromptTable.revision, current.revision),
            eq(ScheduledPromptTable.status, current.status),
          ),
        )
        .returning()
        .get()
        .pipe(Effect.orDie)
      if (!updated) return yield* access("STALE_REVISION", "scheduled prompt changed concurrently")
      return fromRow(updated)
    })

    return Service.of({ list, get, create, update, runRequested: get })
  }),
)

const access = (code: string, message: string) => Effect.fail(new AccessError({ code, message }))

function fromRow(row: typeof ScheduledPromptTable.$inferSelect): ScheduledPrompt.Info {
  return ScheduledPrompt.Info.make({
    id: row.id,
    sessionID: row.session_id,
    name: row.name,
    cron: row.cron,
    ...(row.timezone == null ? {} : { timezone: row.timezone }),
    prompt: row.prompt,
    recurring: row.recurring,
    durable: row.durable,
    enabled: row.enabled,
    status: row.status,
    revision: row.revision,
    lastError: row.last_error,
    time: {
      created: DateTime.makeUnsafe(row.time_created),
      updated: DateTime.makeUnsafe(row.time_updated),
      nextRun: row.next_run === null ? undefined : DateTime.makeUnsafe(row.next_run),
      lastRun: row.last_run === null ? undefined : DateTime.makeUnsafe(row.last_run),
      expires: DateTime.makeUnsafe(row.expires),
    },
  })
}

function nextRunEffect(
  expression: ScheduledPrompt.Cron,
  after: number,
  id: ScheduledPrompt.ID,
  expires: number,
  timezone: string | undefined,
) {
  return Effect.gen(function* () {
    yield* validateTimezone(timezone).pipe(
      Effect.mapError(() => new AccessError({ code: "INVALID_TIMEZONE", message: "Invalid IANA time zone." })),
    )
    const offset = jitter(id)
    const next = yield* requireOccurrence(expression, after, expires - offset, timezone).pipe(
      Effect.mapError((error) => new AccessError({ code: "INVALID_CRON", message: error.message })),
    )
    return next + offset
  })
}

function databaseOrAccess<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, AccessError, R> {
  return effect.pipe(
    Effect.catch((error) => (error instanceof AccessError ? Effect.fail(error) : Effect.die(error))),
  ) as Effect.Effect<A, AccessError, R>
}

export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node] })
