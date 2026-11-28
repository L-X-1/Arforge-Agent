export * as SessionInput from "./input"

import { and, asc, eq, gt, isNull, lte, sql } from "drizzle-orm"
import { Context, DateTime, Effect, Schema } from "effect"
import { Admitted, Delivery } from "@arforge-ai/schema/session-input"
import { Database } from "../database/database"
import { usesPostgres } from "../database/dialect"
import { EventV2 } from "../event"
import { EventTable } from "../event/sql"
import { personalJobOccurrencePrefix } from "../personal-job-admission"
import { canonicalHash } from "../util/canonical-hash"
import { SessionEvent } from "./event"
import { SessionMessage } from "./message"
import { Prompt } from "./prompt"
import { SessionSchema } from "./schema"
import { SessionInputTable, SessionMessageTable } from "./sql"

type DatabaseService = Database.Interface["db"]

export { Admitted, Delivery }

const decodePrompt = Schema.decodeUnknownSync(Prompt)
const encodePrompt = Schema.encodeSync(Prompt)
export const editRevision = (prompt: Prompt) => canonicalHash(encodePrompt(prompt))

/** PersonalJob occurrence identities can only be promoted by that scoped runner. */
export const ordinaryRunnerInput = sql`substr(${SessionInputTable.id}, 1, ${personalJobOccurrencePrefix.length}) <> ${personalJobOccurrencePrefix}`

const QueueEditExpectation = Context.Reference<{
  sessionID: SessionSchema.ID
  messageID: SessionMessage.ID
  revision: string
} | undefined>("arforge/QueueEditExpectation", { defaultValue: () => undefined })

type QueueTarget = {
  readonly sessionID: SessionSchema.ID
  readonly messageID: SessionMessage.ID
  readonly expectedAdmittedSeq: number
  readonly expectedEditRevision?: string
}

// The live request supplies the revision through the projection transaction.
// Older callers and durable event replay retain admission-only behavior.
const applyQueueExpectation = (input: QueueTarget) => <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.provideService(QueueEditExpectation, input.expectedEditRevision === undefined ? undefined : {
      sessionID: input.sessionID, messageID: input.messageID, revision: input.expectedEditRevision,
    }),
    Effect.catchDefect((error) => error instanceof QueuedPromptChangedError ? Effect.fail(error) : Effect.die(error)),
  )

const fromRow = (row: typeof SessionInputTable.$inferSelect): Admitted =>
  Admitted.make({
    admittedSeq: row.admitted_seq,
    id: SessionMessage.ID.make(row.id),
    sessionID: SessionSchema.ID.make(row.session_id),
    prompt: decodePrompt(row.prompt),
    delivery: row.delivery,
    timeCreated: DateTime.makeUnsafe(row.time_created),
    ...(row.promoted_seq === null ? {} : { promotedSeq: row.promoted_seq }),
  })

export const find = Effect.fn("SessionInput.find")(function* (db: DatabaseService, id: SessionMessage.ID) {
  const row = yield* db.select().from(SessionInputTable).where(eq(SessionInputTable.id, id)).get().pipe(Effect.orDie)
  return row === undefined ? undefined : fromRow(row)
})

/** Guide changes delivery in the inbox, while the original POST keeps its immutable retry identity. */
export const originalQueueAdmission = Effect.fn("SessionInput.originalQueueAdmission")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  item: Admitted,
) {
  if (item.sessionID !== sessionID || item.delivery !== "steer") return undefined
  const row = yield* db.select({ data: EventTable.data }).from(EventTable).where(and(
    eq(EventTable.aggregate_id, sessionID),
    eq(EventTable.seq, item.admittedSeq),
    eq(EventTable.type, EventV2.versionedType(SessionEvent.PromptAdmitted.type, 1)),
  )).get().pipe(Effect.orDie)
  if (!row) return undefined
  const admitted = Schema.decodeUnknownSync(SessionEvent.PromptAdmitted.data)(row.data)
  if (admitted.sessionID !== sessionID || admitted.messageID !== item.id || admitted.delivery !== "queue")
    return undefined
  return Admitted.make({ ...item, prompt: admitted.prompt, delivery: admitted.delivery })
})

export class LifecycleConflict extends Schema.TaggedErrorClass<LifecycleConflict>()("SessionInput.LifecycleConflict", {
  id: SessionMessage.ID,
}) {}

export class QueuedPromptNotFoundError extends Schema.TaggedErrorClass<QueuedPromptNotFoundError>()(
  "SessionInput.QueuedPromptNotFoundError",
  {
    sessionID: SessionSchema.ID,
    messageID: SessionMessage.ID,
  },
) {}

export class QueuedPromptChangedError extends Schema.TaggedErrorClass<QueuedPromptChangedError>()(
  "SessionInput.QueuedPromptChangedError",
  { messageID: SessionMessage.ID },
) {}

export const listQueued = Effect.fn("SessionInput.listQueued")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  const rows = yield* db
    .select()
    .from(SessionInputTable)
    .where(
      and(
        eq(SessionInputTable.session_id, sessionID),
        isNull(SessionInputTable.promoted_seq),
        eq(SessionInputTable.delivery, "queue"),
        ordinaryRunnerInput,
      ),
    )
    .orderBy(asc(SessionInputTable.admitted_seq))
    .limit(100)
    .all()
    .pipe(Effect.orDie)
  return rows.map(fromRow)
})

/**
 * Returns pending inbox rows without changing their durable lifecycle.
 * Mature runtime adapters use this to materialize the legacy-compatible
 * message projection before publishing the V2 promotion event. A retry can
 * therefore detect the same stable message id instead of losing a steer in
 * the gap between the two TypeScript projections.
 */
export const listPending = Effect.fn("SessionInput.listPending")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  delivery: Delivery,
  cutoff = Number.MAX_SAFE_INTEGER,
) {
  const rows = yield* db
    .select()
    .from(SessionInputTable)
    .where(
      and(
        eq(SessionInputTable.session_id, sessionID),
        isNull(SessionInputTable.promoted_seq),
        eq(SessionInputTable.delivery, delivery),
        lte(SessionInputTable.admitted_seq, cutoff),
        ordinaryRunnerInput,
      ),
    )
    .orderBy(asc(SessionInputTable.admitted_seq))
    .limit(100)
    .all()
    .pipe(Effect.orDie)
  return rows.map(fromRow)
})

/** Inbox mutations and rewind acquire this before touching projection rows. */
export const lockRewind = (db: Pick<DatabaseService, "run">, sessionID: SessionSchema.ID) =>
  usesPostgres
    ? db.run(sql`SELECT pg_advisory_xact_lock(hashtextextended('session-rewind:' || ${sessionID}::text, 0))`).pipe(Effect.orDie, Effect.asVoid)
    : Effect.void

const withRewindTransaction = <A, E, R>(
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  effect: Effect.Effect<A, E, R>,
) => db.transaction(tx => lockRewind(tx, sessionID).pipe(Effect.andThen(effect)), { behavior: "immediate" })
  .pipe(Effect.catchTag("SqlError", Effect.die))

export const admit = Effect.fn("SessionInput.admit")(function* <E = never>(
  db: DatabaseService,
  events: EventV2.Interface,
  input: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly prompt: Prompt
    readonly delivery: Delivery
  },
  beforeAdmit?: () => Effect.Effect<number | void, E>,
) {
  const existing = yield* find(db, input.id)
  if (existing !== undefined) return existing
  const publish = Effect.gen(function* () {
    const expectedSequence = beforeAdmit ? yield* beforeAdmit() : undefined
    const timestamp = yield* DateTime.now
    const event = yield* events.publish(SessionEvent.PromptAdmitted, {
      messageID: input.id,
      sessionID: input.sessionID,
      timestamp,
      prompt: input.prompt,
      delivery: input.delivery,
    }, typeof expectedSequence === "number" ? { expectedSequence } : undefined)
    if (!event.durable) return yield* Effect.die("Prompt admission event is missing aggregate sequence")
    return Admitted.make({
      admittedSeq: event.durable.seq,
      id: input.id,
      sessionID: input.sessionID,
      prompt: input.prompt,
      delivery: input.delivery,
      timeCreated: timestamp,
    })
  })
  const commit = usesPostgres || beforeAdmit
    ? withRewindTransaction(db, input.sessionID, Effect.gen(function* () {
        return (yield* find(db, input.id)) ?? (yield* publish)
      }))
    : publish
  return yield* commit.pipe(
    Effect.catchDefect((defect) =>
      find(db, input.id).pipe(Effect.flatMap((stored) => (stored ? Effect.succeed(stored) : Effect.die(defect)))),
    ),
  )
})

export const projectAdmitted = Effect.fn("SessionInput.projectAdmitted")(function* (
  db: DatabaseService,
  input: {
    readonly admittedSeq: number
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly prompt: Prompt
    readonly delivery: Delivery
    readonly timeCreated: DateTime.Utc
  },
) {
  const message = yield* db
    .select({ id: SessionMessageTable.id })
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.id, input.id))
    .get()
    .pipe(Effect.orDie)
  if (message !== undefined) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
  const principal = (yield* Database.CurrentPrincipal) ?? Database.DefaultLocalPrincipal
  const stored = yield* db
    .insert(SessionInputTable)
    .values({
      tenant_id: principal.tenantID,
      owner_user_id: principal.userID,
      id: input.id,
      session_id: input.sessionID,
      admitted_seq: input.admittedSeq,
      prompt: encodePrompt(input.prompt) as Prompt,
      delivery: input.delivery,
      time_created: DateTime.toEpochMillis(input.timeCreated),
    })
    .onConflictDoNothing()
    .returning({ id: SessionInputTable.id })
    .get()
    .pipe(Effect.orDie)
  if (!stored) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
})

export const projectPrompted = Effect.fn("SessionInput.projectPrompted")(function* (
  db: DatabaseService,
  input: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly prompt: Prompt
    readonly delivery: Delivery
    readonly timeCreated: DateTime.Utc
    readonly promotedSeq: number
  },
) {
  const updated = yield* db
    .update(SessionInputTable)
    .set({ promoted_seq: input.promotedSeq })
    .where(
      and(
        eq(SessionInputTable.id, input.id),
        eq(SessionInputTable.session_id, input.sessionID),
        isNull(SessionInputTable.promoted_seq),
      ),
    )
    .returning()
    .get()
    .pipe(Effect.orDie)
  if (updated) {
    const stored = fromRow(updated)
    if (!matchesProjection(stored, input)) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
    return
  }

  const stored = yield* find(db, input.id)
  if (stored) {
    if (!matchesProjection(stored, input) || stored.promotedSeq !== input.promotedSeq)
      return yield* Effect.die(new LifecycleConflict({ id: input.id }))
    return
  }

  const principal = (yield* Database.CurrentPrincipal) ?? Database.DefaultLocalPrincipal
  yield* db
    .insert(SessionInputTable)
    .values({
      tenant_id: principal.tenantID,
      owner_user_id: principal.userID,
      id: input.id,
      session_id: input.sessionID,
      prompt: encodePrompt(input.prompt) as Prompt,
      delivery: input.delivery,
      admitted_seq: input.promotedSeq,
      promoted_seq: input.promotedSeq,
      time_created: DateTime.toEpochMillis(input.timeCreated),
    })
    .run()
    .pipe(Effect.orDie)
})

const verifyQueueProjection = Effect.fn("SessionInput.verifyQueueProjection")(function* (db: DatabaseService, input: QueueTarget) {
  const expected = yield* QueueEditExpectation
  if (expected?.sessionID !== input.sessionID || expected.messageID !== input.messageID) return
  const item = yield* find(db, input.messageID)
  if (item?.sessionID === input.sessionID && item.delivery === "queue" && item.promotedSeq === undefined &&
    item.admittedSeq === input.expectedAdmittedSeq && editRevision(item.prompt) !== expected.revision)
    return yield* Effect.die(new QueuedPromptChangedError({ messageID: input.messageID }))
})

export const projectQueueUpdated = Effect.fn("SessionInput.projectQueueUpdated")(function* (
  db: DatabaseService,
  input: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly prompt: Prompt
    readonly expectedAdmittedSeq: number
  },
) {
  yield* verifyQueueProjection(db, { ...input, messageID: input.id })
  const updated = yield* db
    .update(SessionInputTable)
    .set({ prompt: encodePrompt(input.prompt) as Prompt })
    .where(
      and(
        eq(SessionInputTable.id, input.id),
        eq(SessionInputTable.session_id, input.sessionID),
        eq(SessionInputTable.admitted_seq, input.expectedAdmittedSeq),
        isNull(SessionInputTable.promoted_seq),
        eq(SessionInputTable.delivery, "queue"),
      ),
    )
    .returning()
    .get()
    .pipe(Effect.orDie)
  if (!updated) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
})

export const projectQueueRemoved = Effect.fn("SessionInput.projectQueueRemoved")(function* (
  db: DatabaseService,
  input: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly expectedAdmittedSeq: number
  },
) {
  yield* verifyQueueProjection(db, { ...input, messageID: input.id })
  const removed = yield* db
    .delete(SessionInputTable)
    .where(
      and(
        eq(SessionInputTable.id, input.id),
        eq(SessionInputTable.session_id, input.sessionID),
        eq(SessionInputTable.admitted_seq, input.expectedAdmittedSeq),
        isNull(SessionInputTable.promoted_seq),
        eq(SessionInputTable.delivery, "queue"),
      ),
    )
    .returning({ id: SessionInputTable.id })
    .get()
    .pipe(Effect.orDie)
  if (!removed) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
})

export const projectQueueSteered = Effect.fn("SessionInput.projectQueueSteered")(function* (
  db: DatabaseService,
  input: Pick<SessionEvent.PromptQueueSteered["data"], "messageID" | "sessionID" | "expectedAdmittedSeq">,
) {
  yield* verifyQueueProjection(db, input)
  const updated = yield* db.update(SessionInputTable).set({ delivery: "steer" }).where(and(
    eq(SessionInputTable.id, input.messageID),
    eq(SessionInputTable.session_id, input.sessionID),
    eq(SessionInputTable.admitted_seq, input.expectedAdmittedSeq),
    isNull(SessionInputTable.promoted_seq),
    eq(SessionInputTable.delivery, "queue"),
  )).returning({ id: SessionInputTable.id }).get().pipe(Effect.orDie)
  if (!updated) return yield* Effect.die(new LifecycleConflict({ id: input.messageID }))
})

const queuedOrFail = Effect.fn("SessionInput.queuedOrFail")(function* (
  db: DatabaseService,
  input: {
    readonly sessionID: SessionSchema.ID
    readonly messageID: SessionMessage.ID
    readonly expectedAdmittedSeq: number
  },
) {
  if (input.messageID.startsWith(personalJobOccurrencePrefix)) return yield* new QueuedPromptNotFoundError(input)
  const current = yield* find(db, input.messageID)
  if (
    current === undefined ||
    current.sessionID !== input.sessionID ||
    current.delivery !== "queue" ||
    current.promotedSeq !== undefined ||
    current.admittedSeq !== input.expectedAdmittedSeq
  ) {
    return yield* new QueuedPromptNotFoundError({
      sessionID: input.sessionID,
      messageID: input.messageID,
    })
  }
  return current
})

const rejectRetiredQueueItem = (input: { sessionID: SessionSchema.ID; messageID: SessionMessage.ID }) =>
  Effect.catchDefect((defect) => defect instanceof LifecycleConflict
    ? new QueuedPromptNotFoundError(input)
    : Effect.die(defect))

// On SQLite the event's immediate transaction already serializes the projection.
const lockQueueMutation = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  db: DatabaseService,
  _events: EventV2.Interface,
  input: { readonly sessionID: SessionSchema.ID },
) => usesPostgres ? withRewindTransaction(db, input.sessionID, effect) : effect

export const updateQueued = Effect.fn("SessionInput.updateQueued")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  input: QueueTarget & { readonly prompt: Prompt; readonly editRequestID?: string },
) {
  const previous = yield* queuedOrFail(db, input)
  const revision = input.expectedEditRevision
  if (revision !== undefined && editRevision(previous.prompt) !== revision)
    return yield* new QueuedPromptChangedError({ messageID: input.messageID })
  yield* events.publish(SessionEvent.PromptQueueUpdated, {
    sessionID: input.sessionID,
    messageID: input.messageID,
    timestamp: yield* DateTime.now,
    prompt: input.prompt,
    delivery: "queue",
    expectedAdmittedSeq: input.expectedAdmittedSeq,
    editRequestID: input.editRequestID,
  }).pipe(
    applyQueueExpectation(input),
    rejectRetiredQueueItem(input),
  )
  const updated = yield* find(db, input.messageID)
  if (!updated) return yield* Effect.die(new LifecycleConflict({ id: input.messageID }))
  return updated
}, lockQueueMutation)

export const removeQueued = Effect.fn("SessionInput.removeQueued")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  input: QueueTarget,
) {
  yield* queuedOrFail(db, input)
  yield* events.publish(SessionEvent.PromptQueueRemoved, {
    sessionID: input.sessionID,
    messageID: input.messageID,
    timestamp: yield* DateTime.now,
    expectedAdmittedSeq: input.expectedAdmittedSeq,
    editRevision: input.expectedEditRevision,
  }).pipe(applyQueueExpectation(input), rejectRetiredQueueItem(input))
}, lockQueueMutation)

export type QueueMutationReceiptTarget = QueueTarget & (
  | { readonly expectedEditRevision: string; readonly action: "steer" | "remove" }
  | { readonly editRequestID: string; readonly action: "update" }
)

export const mutationCommitted = Effect.fn("SessionInput.mutationCommitted")(function* (
  db: DatabaseService,
  input: QueueMutationReceiptTarget,
) {
  const principal = (yield* Database.CurrentPrincipal) ?? Database.DefaultLocalPrincipal
  const event = input.action === "update" ? SessionEvent.PromptQueueUpdated
    : input.action === "steer" ? SessionEvent.PromptQueueSteered : SessionEvent.PromptQueueRemoved
  const text = (key: "messageID" | "expectedAdmittedSeq" | "editRevision" | "editRequestID") =>
    usesPostgres
      ? sql`${EventTable.data}::jsonb ->> CAST(${key} AS text)`
      : sql`CAST(json_extract(${EventTable.data}, ${"$." + key}) AS TEXT)`
  const found = yield* db.select({ id: EventTable.id }).from(EventTable).where(and(
    eq(EventTable.aggregate_id, input.sessionID),
    eq(EventTable.tenant_id, principal.tenantID),
    eq(EventTable.owner_user_id, principal.userID),
    eq(EventTable.type, EventV2.versionedType(event.type, 1)),
    gt(EventTable.seq, input.expectedAdmittedSeq),
    eq(text("messageID"), input.messageID),
    eq(text("expectedAdmittedSeq"), String(input.expectedAdmittedSeq)),
    input.action === "update"
      ? eq(text("editRequestID"), input.editRequestID)
      : eq(text("editRevision"), input.expectedEditRevision),
  )).limit(1).get().pipe(Effect.orDie)
  return found !== undefined
})

export const steerQueued = Effect.fn("SessionInput.steerQueued")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  input: QueueTarget,
) {
  if (input.messageID.startsWith(personalJobOccurrencePrefix)) return yield* new QueuedPromptNotFoundError(input)
  const matches = (item: Admitted | undefined): item is Admitted =>
    item !== undefined && item.sessionID === input.sessionID && item.admittedSeq === input.expectedAdmittedSeq
  const alreadySteered = Effect.gen(function* () {
    const current = yield* find(db, input.messageID)
    if (matches(current) && current.delivery === "steer") {
      const history = yield* EventV2.readSerialized(db, {
        aggregateIDs: [input.sessionID],
        types: [EventV2.versionedType(SessionEvent.PromptQueueSteered.type, 1)],
      })
      if (history.some(({ data }) => data.messageID === input.messageID && data.expectedAdmittedSeq === input.expectedAdmittedSeq)) {
        if (input.expectedEditRevision !== undefined && editRevision(current.prompt) !== input.expectedEditRevision)
          return yield* new QueuedPromptChangedError({ messageID: input.messageID })
        return current
      }
    }
    return yield* new QueuedPromptNotFoundError(input)
  })
  const current = yield* find(db, input.messageID)
  if (!matches(current) || current.delivery !== "queue" || current.promotedSeq !== undefined) return yield* alreadySteered
  return yield* events.publish(SessionEvent.PromptQueueSteered, {
    sessionID: input.sessionID,
    messageID: input.messageID,
    expectedAdmittedSeq: input.expectedAdmittedSeq,
    editRevision: input.expectedEditRevision,
    timestamp: yield* DateTime.now,
  }).pipe(
    applyQueueExpectation(input),
    Effect.flatMap(() => find(db, input.messageID)),
    Effect.map((admitted) => {
      if (!matches(admitted) || admitted.delivery !== "steer") throw new LifecycleConflict({ id: input.messageID })
      return admitted
    }),
    Effect.catchDefect((defect) => defect instanceof LifecycleConflict ? alreadySteered : Effect.die(defect)),
  )
}, lockQueueMutation)

export const hasPending = Effect.fn("SessionInput.hasPending")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  delivery: Delivery,
) {
  const row = yield* db
    .select({ id: SessionInputTable.id })
    .from(SessionInputTable)
    .where(
      and(
        eq(SessionInputTable.session_id, sessionID),
        isNull(SessionInputTable.promoted_seq),
        eq(SessionInputTable.delivery, delivery),
        ordinaryRunnerInput,
      ),
    )
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  return row !== undefined
})

export const pendingDeliveries = Effect.fn("SessionInput.pendingDeliveries")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  const rows = yield* db.select({ delivery: SessionInputTable.delivery }).from(SessionInputTable)
    .where(and(eq(SessionInputTable.session_id, sessionID), isNull(SessionInputTable.promoted_seq), ordinaryRunnerInput))
    .groupBy(SessionInputTable.delivery).all().pipe(Effect.orDie)
  return rows.map(({ delivery }) => delivery)
})

export const equivalent = (
  input: Admitted,
  expected: {
    readonly sessionID: SessionSchema.ID
    readonly prompt: Prompt
    readonly delivery: Delivery
  },
) => input.delivery === expected.delivery && matchesPrompt(input, expected)

const matchesPrompt = (input: Admitted, expected: { readonly sessionID: SessionSchema.ID; readonly prompt: Prompt }) =>
  input.sessionID === expected.sessionID &&
  JSON.stringify(encodePrompt(input.prompt)) === JSON.stringify(encodePrompt(expected.prompt))

const matchesProjection = (
  input: Admitted,
  expected: {
    readonly sessionID: SessionSchema.ID
    readonly prompt: Prompt
    readonly delivery: Delivery
    readonly timeCreated: DateTime.Utc
  },
) =>
  equivalent(input, expected) &&
  DateTime.toEpochMillis(input.timeCreated) === DateTime.toEpochMillis(expected.timeCreated)

/** Commit the sampled routes and inputs together. A losing sample publishes nothing. */
export const promoteSelected = Effect.fn("SessionInput.promoteSelected")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  sessionID: SessionSchema.ID,
  rows: ReadonlyArray<typeof SessionInputTable.$inferSelect>,
) {
  if (rows.length === 0) return 0
  return yield* withRewindTransaction(db, sessionID, Effect.gen(function* () {
    // Lock the sampled inbox rows before publishing route events. Queue
    // edits, deletions and Guide all acquire these same row locks before
    // writing the aggregate sequence, including on PostgreSQL.
    const selected = rows.map(fromRow)
    for (const item of selected) {
      const locked = yield* db.update(SessionInputTable).set({ delivery: item.delivery }).where(and(
        eq(SessionInputTable.id, item.id),
        eq(SessionInputTable.session_id, sessionID),
        eq(SessionInputTable.admitted_seq, item.admittedSeq),
        isNull(SessionInputTable.promoted_seq),
        eq(SessionInputTable.delivery, item.delivery),
      )).returning().get().pipe(Effect.orDie)
      if (!locked || !matchesProjection(fromRow(locked), item))
        return yield* Effect.die(new LifecycleConflict({ id: item.id }))
    }
    for (const { id, prompt, delivery, timeCreated: timestamp } of selected) {
      if (prompt.route?.agent !== undefined)
        yield* events.publish(SessionEvent.AgentSwitched, {
          sessionID, timestamp, messageID: SessionMessage.ID.create(), agent: prompt.route.agent,
        })
      if (prompt.route?.model !== undefined)
        yield* events.publish(SessionEvent.ModelSwitched, {
          sessionID, timestamp, messageID: SessionMessage.ID.create(), model: prompt.route.model,
        })
      yield* events.publish(SessionEvent.Prompted, { sessionID, timestamp, messageID: id, prompt, delivery })
    }
    return rows.length
  })).pipe(
    Effect.catchDefect((defect) => defect instanceof LifecycleConflict ? Effect.succeed(0) : Effect.die(defect)),
  )
})

export const promoteSteers = Effect.fn("SessionInput.promoteSteers")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  sessionID: SessionSchema.ID,
  cutoff: number,
) {
  const rows = yield* db
    .select()
    .from(SessionInputTable)
    .where(
      and(
        eq(SessionInputTable.session_id, sessionID),
        isNull(SessionInputTable.promoted_seq),
        eq(SessionInputTable.delivery, "steer"),
        lte(SessionInputTable.admitted_seq, cutoff),
        ordinaryRunnerInput,
      ),
    )
    .orderBy(asc(SessionInputTable.admitted_seq))
    .all()
    .pipe(Effect.orDie)
  return yield* promoteSelected(db, events, sessionID, rows)
})

export const promoteNextQueued = Effect.fn("SessionInput.promoteNextQueued")(function* (
  db: DatabaseService,
  events: EventV2.Interface,
  sessionID: SessionSchema.ID,
  messageID?: SessionMessage.ID,
) {
  const row = yield* db
    .select()
    .from(SessionInputTable)
    .where(
      and(
        eq(SessionInputTable.session_id, sessionID),
        isNull(SessionInputTable.promoted_seq),
        eq(SessionInputTable.delivery, "queue"),
        ordinaryRunnerInput,
        messageID === undefined ? undefined : eq(SessionInputTable.id, messageID),
      ),
    )
    .orderBy(asc(SessionInputTable.admitted_seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  return row === undefined ? false : (yield* promoteSelected(db, events, sessionID, [row])) > 0
})
