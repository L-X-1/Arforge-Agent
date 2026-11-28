export * as SessionOrganization from "./organization"

import { and, asc, desc, eq, exists, gt, isNull, or } from "drizzle-orm"
import { Cause, DateTime, Effect, Option, Schema } from "effect"
import path from "node:path"
import { SessionOrganization as Contract } from "@arforge-ai/schema/session-organization"
import { SessionEvent } from "@arforge-ai/schema/session-event"
import { Database } from "../database/database"
import { EventV2 } from "../event"
import { EventSequenceTable, EventTable } from "../event/sql"
import { NonNegativeInt } from "../schema"
import { Location } from "../location"
import { canonicalHash } from "../util/canonical-hash"
import { SessionInput } from "./input"
import { SessionMessage } from "./message"
import { SessionSchema } from "./schema"
import {
  SessionCheckpointTable,
  SessionContextEpochTable,
  SessionInputTable,
  SessionMessageTable,
  SessionTable,
  SessionTagTable,
} from "./sql"

export const Tag = Contract.Tag
export type Tag = Contract.Tag
export const Tags = Contract.Tags
export type Tags = Contract.Tags
export const CheckpointID = Contract.CheckpointID
export type CheckpointID = Contract.CheckpointID
export const CheckpointLabel = Contract.CheckpointLabel
export type CheckpointLabel = Contract.CheckpointLabel
export const Checkpoint = Contract.Checkpoint
export type Checkpoint = Contract.Checkpoint
export const RewindPreview = Contract.RewindPreview
export type RewindPreview = Contract.RewindPreview
export const RewindResult = Contract.RewindResult
export type RewindResult = Contract.RewindResult

export class InvalidTagsError extends Schema.TaggedErrorClass<InvalidTagsError>()("Session.InvalidTagsError", {
  message: Schema.String,
}) {}

export class StaleTagsError extends Schema.TaggedErrorClass<StaleTagsError>()("Session.StaleTagsError", {
  sessionID: SessionSchema.ID,
}) {}

export class CheckpointNotFoundError extends Schema.TaggedErrorClass<CheckpointNotFoundError>()(
  "Session.CheckpointNotFoundError",
  {
    sessionID: SessionSchema.ID,
    checkpointID: CheckpointID,
  },
) {}

export class StaleRewindError extends Schema.TaggedErrorClass<StaleRewindError>()("Session.StaleRewindError", {
  checkpointID: CheckpointID,
  expectedLastSequence: NonNegativeInt,
  actualLastSequence: NonNegativeInt,
}) {}

export class RewindMessageNotFoundError extends Schema.TaggedErrorClass<RewindMessageNotFoundError>()("Session.RewindMessageNotFoundError", {
  sessionID: SessionSchema.ID,
  messageID: SessionMessage.ID,
}) {}

export class RewindConflictError extends Schema.TaggedErrorClass<RewindConflictError>()("Session.RewindConflictError", {
  sessionID: SessionSchema.ID,
  message: Schema.String,
}) {}

const readTags = Effect.fn("SessionOrganization.readTags")(function* (db: QueryDatabase, sessionID: SessionSchema.ID) {
  const rows = yield* db
    .select({ value: SessionTagTable.value })
    .from(SessionTagTable)
    .where(eq(SessionTagTable.session_id, sessionID))
    .orderBy(asc(SessionTagTable.position))
    .all()
    .pipe(Effect.orDie)
  return rows.map((row) => Contract.Tag.make(row.value))
})

export const listTags = Effect.fn("SessionOrganization.listTags")(function* (sessionID: SessionSchema.ID) {
  const { db } = yield* Database.Service
  return yield* readTags(db, sessionID)
})

export const updateTags = Effect.fn("SessionOrganization.updateTags")(function* (input: {
  readonly sessionID: SessionSchema.ID
  readonly tags: Tags
  readonly expectedTags?: Tags
}) {
  const { db } = yield* Database.Service
  const normalized = input.tags.map((value, position) => ({
    value,
    position,
    normalized: Contract.normalizeTag(value),
  }))
  if (new Set(normalized.map((item) => item.normalized)).size !== normalized.length)
    return yield* new InvalidTagsError({ message: "Session tags must be unique ignoring case." })

  return yield* db
    .transaction((tx) =>
      Effect.gen(function* () {
        yield* SessionInput.lockRewind(tx, input.sessionID)
        if (input.expectedTags !== undefined) {
          const current = yield* readTags(tx, input.sessionID)
          if (Contract.sameTags(current, input.tags)) return current
          if (!Contract.sameTags(current, input.expectedTags))
            return yield* new StaleTagsError({ sessionID: input.sessionID })
        }
        yield* tx.delete(SessionTagTable).where(eq(SessionTagTable.session_id, input.sessionID)).run()
        if (normalized.length)
          yield* tx
            .insert(SessionTagTable)
            .values(normalized.map((item) => ({ ...item, session_id: input.sessionID })))
            .run()
        yield* tx
          .update(SessionTable)
          .set({ time_updated: Date.now() })
          .where(eq(SessionTable.id, input.sessionID))
          .run()
        return input.tags
      }),
      { behavior: "immediate" },
    )
    .pipe(Effect.catchTags({ SqlError: Effect.die, EffectDrizzleQueryError: Effect.die }))
})

const checkpointFromRow = (row: typeof SessionCheckpointTable.$inferSelect): Checkpoint =>
  Contract.Checkpoint.make({
    id: Contract.CheckpointID.make(row.id),
    sessionID: SessionSchema.ID.make(row.session_id),
    label: Contract.CheckpointLabel.make(row.label),
    sequence: row.sequence,
    messageID: row.message_id ? SessionMessage.ID.make(row.message_id) : undefined,
    time: { created: DateTime.makeUnsafe(row.time_created) },
  })

type QueryDatabase = Pick<Database.Interface["db"], "select">

const ownedSession = (sessionID: SessionSchema.ID, principal: Database.Principal) =>
  and(eq(SessionTable.id, sessionID), eq(SessionTable.tenant_id, principal.tenantID), eq(SessionTable.owner_user_id, principal.userID))

const ownedInputs = (sessionID: SessionSchema.ID, principal: Database.Principal) =>
  and(eq(SessionInputTable.session_id, sessionID), eq(SessionInputTable.tenant_id, principal.tenantID), eq(SessionInputTable.owner_user_id, principal.userID))

const checkpointOwner = (principal: Database.Principal) =>
  or(
    and(eq(SessionCheckpointTable.tenant_id, principal.tenantID), eq(SessionCheckpointTable.owner_user_id, principal.userID)),
    // Older SQLite writes used the local defaults. Only an owned parent session can authorize them.
    and(eq(SessionCheckpointTable.tenant_id, Database.DefaultLocalPrincipal.tenantID), eq(SessionCheckpointTable.owner_user_id, Database.DefaultLocalPrincipal.userID)),
  )

const latestVisible = (db: QueryDatabase, sessionID: SessionSchema.ID, principal: Database.Principal) =>
  db
    .select({ id: SessionMessageTable.id, sequence: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(and(
      eq(SessionMessageTable.session_id, sessionID),
      eq(SessionMessageTable.tenant_id, principal.tenantID),
      eq(SessionMessageTable.owner_user_id, principal.userID),
      isNull(SessionMessageTable.time_rewound),
    ))
    .orderBy(desc(SessionMessageTable.seq))
    .get()

export const createCheckpoint = Effect.fn("SessionOrganization.createCheckpoint")(function* (input: {
  readonly sessionID: SessionSchema.ID
  readonly label: CheckpointLabel
}) {
  const { db } = yield* Database.Service
  const principal = (yield* Database.CurrentPrincipal) ?? Database.DefaultLocalPrincipal
  return yield* db.transaction(tx => Effect.gen(function* () {
    yield* SessionInput.lockRewind(tx, input.sessionID)
    const latest = yield* latestVisible(tx, input.sessionID, principal)
    const lastInput = yield* tx.select({ sequence: SessionInputTable.admitted_seq }).from(SessionInputTable)
      .where(ownedInputs(input.sessionID, principal)).orderBy(desc(SessionInputTable.admitted_seq)).get()
    const sequence = latest?.sequence ?? 0
    const row = yield* tx.insert(SessionCheckpointTable).values({
      tenant_id: principal.tenantID,
      owner_user_id: principal.userID,
      id: Contract.CheckpointID.create(),
      session_id: input.sessionID,
      label: input.label,
      sequence,
      queue_sequence: Math.max(sequence, lastInput?.sequence ?? 0),
      message_id: latest?.id,
    }).returning().get()
    if (!row) return yield* Effect.die("Failed to persist session checkpoint")
    return checkpointFromRow(row)
  }), { behavior: "immediate" }).pipe(databaseOrDie)
})

export const listCheckpoints = Effect.fn("SessionOrganization.listCheckpoints")(function* (
  sessionID: SessionSchema.ID,
) {
  const { db } = yield* Database.Service
  const principal = (yield* Database.CurrentPrincipal) ?? Database.DefaultLocalPrincipal
  const rows = yield* db
    .select()
    .from(SessionCheckpointTable)
    .where(and(
      eq(SessionCheckpointTable.session_id, sessionID),
      checkpointOwner(principal),
      exists(db.select({ id: SessionTable.id }).from(SessionTable).where(ownedSession(sessionID, principal))),
    ))
    .orderBy(desc(SessionCheckpointTable.time_created), desc(SessionCheckpointTable.id))
    .all()
    .pipe(Effect.orDie)
  return rows.map(checkpointFromRow)
})

const findCheckpoint = Effect.fn("SessionOrganization.findCheckpoint")(function* (
  db: QueryDatabase,
  input: { readonly sessionID: SessionSchema.ID; readonly checkpointID: CheckpointID },
  principal: Database.Principal,
) {
  const row = yield* db
    .select()
    .from(SessionCheckpointTable)
    .where(
      and(
        eq(SessionCheckpointTable.id, input.checkpointID),
        eq(SessionCheckpointTable.session_id, input.sessionID),
        checkpointOwner(principal),
      ),
    )
    .get()
    .pipe(Effect.orDie)
  if (!row) return yield* new CheckpointNotFoundError(input)
  return row
})

type RewindRequest = { readonly sessionID: SessionSchema.ID } & Contract.RewindTarget
type CheckpointRow = typeof SessionCheckpointTable.$inferSelect
const pendingInputBoundary = (checkpoint: CheckpointRow) => checkpoint.queue_sequence ?? checkpoint.sequence
const conflict = (sessionID: SessionSchema.ID) => new RewindConflictError({ sessionID, message: "The conversation or its source changed. Preview the rewind again before retrying." })

const rewindHead = (db: QueryDatabase, sessionID: SessionSchema.ID) =>
  db.select({ seq: EventSequenceTable.seq }).from(EventSequenceTable)
    .where(eq(EventSequenceTable.aggregate_id, sessionID)).get()
    .pipe(Effect.orDie, Effect.map(row => row?.seq ?? -1))

/** Sample the durable head before reading projections that can change under READ COMMITTED. */
const rewindState = Effect.fn("SessionOrganization.rewindState")(function* (db: QueryDatabase, input: RewindRequest) {
  if ((input.messageID !== undefined) === (input.checkpointID !== undefined) || (input.messageID !== undefined && input.expectedDirectory === undefined)) return yield* conflict(input.sessionID)
  const head = yield* rewindHead(db, input.sessionID)
  const principal = (yield* Database.CurrentPrincipal) ?? Database.DefaultLocalPrincipal
  const session = yield* db.select().from(SessionTable).where(ownedSession(input.sessionID, principal)).get().pipe(Effect.orDie)
  if (!session) return yield* conflict(input.sessionID)
  const location = Option.getOrUndefined(yield* Effect.serviceOption(Location.Service))
  if ((location && (path.resolve(location.directory) !== path.resolve(session.directory) || (location.workspaceID ?? null) !== session.workspace_id)) ||
    (input.expectedDirectory !== undefined && path.resolve(input.expectedDirectory) !== path.resolve(session.directory))) return yield* conflict(input.sessionID)
  const messages = yield* db.select().from(SessionMessageTable).where(and(
    eq(SessionMessageTable.session_id, input.sessionID), eq(SessionMessageTable.tenant_id, principal.tenantID), eq(SessionMessageTable.owner_user_id, principal.userID),
  )).orderBy(asc(SessionMessageTable.seq)).all().pipe(Effect.orDie)
  const inputs = yield* db.select().from(SessionInputTable).where(ownedInputs(input.sessionID, principal))
    .orderBy(asc(SessionInputTable.admitted_seq)).all().pipe(Effect.orDie)
  const visible = messages.filter(row => row.time_rewound === null)
  let checkpoint: CheckpointRow
  if (input.messageID !== undefined) {
    const target = visible.find(row => row.id === input.messageID && row.type === "user")
    const original = inputs.find(row => row.id === input.messageID)
    if (!target || !original || original.promoted_seq !== target.seq) return yield* new RewindMessageNotFoundError({ sessionID: input.sessionID, messageID: input.messageID })
    const previous = visible.filter(row => row.seq < target.seq).at(-1)
    const sequence = previous?.seq ?? 0
    // A planned checkpoint is deterministic but is not persisted by preview/cancel.
    checkpoint = {
      tenant_id: principal.tenantID, owner_user_id: principal.userID,
      id: Contract.CheckpointID.make(`chk_${canonicalHash({ sessionID: input.sessionID, messageID: input.messageID, sequence, directory: session.directory, workspaceID: session.workspace_id, principal })}`),
      session_id: input.sessionID, label: Contract.CheckpointLabel.make("Before regenerated prompt"),
      sequence, queue_sequence: null, message_id: previous?.id ?? null, time_created: Date.now(),
    }
  } else {
    checkpoint = yield* findCheckpoint(db, { sessionID: input.sessionID, checkpointID: input.checkpointID! }, principal)
  }
  const revisionAt = (sequence: number) => canonicalHash({
    session: { id: session.id, directory: session.directory, workspaceID: session.workspace_id, projectID: session.project_id, tenantID: session.tenant_id, ownerID: session.owner_user_id, updated: session.time_updated },
    checkpoint: {
      id: checkpoint.id, sequence: checkpoint.sequence, messageID: checkpoint.message_id,
      ...(checkpoint.queue_sequence === null ? {} : { queueSequence: checkpoint.queue_sequence }),
    },
    head: sequence, messages, inputs,
  })!
  return { checkpoint, visible, inputs, revisionAt, session, head }
})

export const afterRewindSequence = (
  db: QueryDatabase,
  sessionID: SessionSchema.ID,
  receipt: Contract.AfterRewind,
) => rewindState(db, { sessionID, checkpointID: receipt.checkpointID }).pipe(
  Effect.map(state => state.revisionAt(state.head) === receipt.expectedRevision ? state.head : undefined),
  Effect.catch(() => Effect.succeed(undefined)),
)

export const previewRewind = Effect.fn("SessionOrganization.previewRewind")(function* (input: RewindRequest) {
  const { db } = yield* Database.Service
  return yield* db.transaction(tx => Effect.gen(function* () {
    const state = yield* rewindState(tx, input)
    const pending = state.inputs.filter(row => row.promoted_seq === null)
    const boundary = pendingInputBoundary(state.checkpoint)
    const removed = input.messageID === undefined ? pending.filter(row => row.admitted_seq > boundary).length : 0
    return Contract.RewindPreview.make({
      checkpoint: checkpointFromRow(state.checkpoint),
      affectedMessages: state.visible.filter(row => row.seq > state.checkpoint.sequence).length,
      affectedPendingInputs: removed,
      retainedPendingInputs: pending.length - removed,
      expectedLastSequence: state.visible.at(-1)?.seq ?? 0,
      expectedRevision: state.revisionAt(state.head),
      workspaceEffectsUnchanged: true,
      continuationSupported: true,
      ...(input.messageID === undefined ? { checkpointReceiptSupported: true } : { receiptSupported: true }),
    })
  })).pipe(databaseOrDie)
})

const rewindReceiptID = (sessionID: SessionSchema.ID, requestID: SessionMessage.ID) =>
  EventV2.ID.make(`evt_${canonicalHash([SessionEvent.RewindRecorded.type, sessionID, requestID])}`)

const findRewindReceipt = Effect.fn("SessionOrganization.findRewindReceipt")(function* (
  sessionID: SessionSchema.ID,
  requestID?: SessionMessage.ID,
) {
  const { db } = yield* Database.Service
  const principal = (yield* Database.CurrentPrincipal) ?? Database.DefaultLocalPrincipal
  const definition = SessionEvent.RewindRecorded
  const row = yield* db.select({ data: EventTable.data, sequence: EventTable.seq }).from(EventTable).where(and(
    requestID === undefined ? undefined : eq(EventTable.id, rewindReceiptID(sessionID, requestID)),
    eq(EventTable.aggregate_id, sessionID),
    eq(EventTable.tenant_id, principal.tenantID),
    eq(EventTable.owner_user_id, principal.userID),
    eq(EventTable.type, EventV2.versionedType(definition.type, definition.durable!.version)),
  )).orderBy(desc(EventTable.seq)).limit(1).get().pipe(Effect.orDie)
  if (!row) return null
  const { receipt } = yield* Schema.decodeUnknownEffect(definition.data)(row.data).pipe(Effect.orDie)
  return { sequence: row.sequence, receipt }
})

export const readRewindReceipt = Effect.fn("SessionOrganization.readRewindReceipt")(function* (sessionID: SessionSchema.ID, requestID: SessionMessage.ID) {
  return (yield* findRewindReceipt(sessionID, requestID))?.receipt ?? null
})

export const latestRewind = Effect.fn("SessionOrganization.latestRewind")(function* (sessionID: SessionSchema.ID) {
  const recorded = yield* findRewindReceipt(sessionID)
  const afterRewind = recorded?.receipt.afterRewind
  return recorded && afterRewind ? Contract.RewindCursor.make({ sequence: recorded.sequence, afterRewind }) : null
})

export const applyRewind = Effect.fn("SessionOrganization.applyRewind")(function* (input: { readonly sessionID: SessionSchema.ID } & Contract.RewindApplyInput, events?: Pick<EventV2.Interface, "publish">) {
  const { db } = yield* Database.Service
  if (((input.messageID !== undefined || input.requestID !== undefined) && input.expectedRevision === undefined) ||
      (input.requestID !== undefined && !events)) return yield* conflict(input.sessionID)
  return yield* db
    .transaction((tx) =>
      Effect.gen(function* () {
        yield* SessionInput.lockRewind(tx, input.sessionID)
        if (input.requestID !== undefined && (yield* readRewindReceipt(input.sessionID, input.requestID)))
          return yield* conflict(input.sessionID)
        const state = yield* rewindState(tx, input)
        const checkpoint = state.checkpoint
        const actual = state.visible.at(-1)?.seq ?? 0
        if (actual !== input.expectedLastSequence)
          return yield* new StaleRewindError({
            checkpointID: checkpoint.id,
            expectedLastSequence: input.expectedLastSequence,
            actualLastSequence: actual,
          })
        if (input.expectedRevision !== undefined && input.expectedRevision !== state.revisionAt(state.head)) return yield* conflict(input.sessionID)
        if (input.messageID !== undefined) {
          const created = yield* tx.insert(SessionCheckpointTable).values(checkpoint).onConflictDoNothing().returning().get()
          if (!created) return yield* conflict(input.sessionID)
        }
        const later = yield* tx
          .select({ id: SessionMessageTable.id })
          .from(SessionMessageTable)
          .where(
            and(
              eq(SessionMessageTable.session_id, input.sessionID),
              eq(SessionMessageTable.tenant_id, state.session.tenant_id),
              eq(SessionMessageTable.owner_user_id, state.session.owner_user_id),
              isNull(SessionMessageTable.time_rewound),
              gt(SessionMessageTable.seq, checkpoint.sequence),
            ),
          )
          .all()
        if (later.length)
          yield* tx
            .update(SessionMessageTable)
            .set({ time_rewound: Date.now() })
            .where(
              and(
                eq(SessionMessageTable.session_id, input.sessionID),
                eq(SessionMessageTable.tenant_id, state.session.tenant_id),
                eq(SessionMessageTable.owner_user_id, state.session.owner_user_id),
                isNull(SessionMessageTable.time_rewound),
                gt(SessionMessageTable.seq, checkpoint.sequence),
              ),
            )
            .run()
        const removedInputs = yield* tx
          .delete(SessionInputTable)
          .where(
            and(
              eq(SessionInputTable.session_id, input.sessionID),
              eq(SessionInputTable.tenant_id, state.session.tenant_id),
              eq(SessionInputTable.owner_user_id, state.session.owner_user_id),
              or(
                gt(SessionInputTable.promoted_seq, checkpoint.sequence),
                input.messageID === undefined
                  ? and(isNull(SessionInputTable.promoted_seq), gt(SessionInputTable.admitted_seq, pendingInputBoundary(checkpoint)))
                  : undefined,
              ),
            ),
          )
          .returning({ promotedSequence: SessionInputTable.promoted_seq })
          .all()
        const settled = yield* tx
          .update(SessionTable)
          .set({ revert: null, time_updated: Math.max(Date.now(), state.session.time_updated + 1) })
          .where(and(
            eq(SessionTable.id, input.sessionID), eq(SessionTable.tenant_id, state.session.tenant_id), eq(SessionTable.owner_user_id, state.session.owner_user_id),
            eq(SessionTable.directory, state.session.directory), eq(SessionTable.project_id, state.session.project_id),
            state.session.workspace_id === null ? isNull(SessionTable.workspace_id) : eq(SessionTable.workspace_id, state.session.workspace_id),
            eq(SessionTable.time_updated, state.session.time_updated),
          ))
          .returning({ id: SessionTable.id }).get()
        if (!settled) return yield* conflict(input.sessionID)
        yield* tx
          .delete(SessionContextEpochTable)
          .where(eq(SessionContextEpochTable.session_id, input.sessionID))
          .run()
        const after = yield* rewindState(tx, { sessionID: input.sessionID, checkpointID: checkpoint.id })
        // Rewind writes projections directly and must keep the head it validated.
        // Check again after the final reads so overlapping durable changes roll it back.
        if (after.head !== state.head || (yield* rewindHead(tx, input.sessionID)) !== state.head)
          return yield* conflict(input.sessionID)
        const receipt = Contract.RewindResult.make({
          checkpoint: checkpointFromRow(checkpoint),
          rewoundMessages: later.length,
          removedPendingInputs: removedInputs.filter(row => row.promotedSequence === null).length,
          lastSequence: checkpoint.sequence,
          workspaceEffectsUnchanged: true,
          afterRewind: { checkpointID: checkpoint.id, expectedRevision: after.revisionAt(after.head + (input.requestID === undefined ? 0 : 1)) },
        })
        if (input.requestID !== undefined && events) {
          // Reserve the next head in the same transaction as the archive so the
          // recovered token is identical to the original continuation token.
          yield* events.publish(SessionEvent.RewindRecorded, {
            sessionID: input.sessionID, timestamp: yield* DateTime.now, receipt,
          }, { id: rewindReceiptID(input.sessionID, input.requestID), expectedSequence: state.head }).pipe(
            Effect.catchCause(cause => cause.reasons.some(reason => Cause.isDieReason(reason) && reason.defect instanceof EventV2.AggregateSequenceConflictError)
              ? conflict(input.sessionID)
              : Effect.failCause(cause)),
          )
        }
        return receipt
      }),
      { behavior: "immediate" },
    )
    .pipe(databaseOrDie)
})

type DomainError = CheckpointNotFoundError | StaleRewindError | RewindMessageNotFoundError | RewindConflictError

function databaseOrDie<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, Extract<E, DomainError>, R> {
  return effect.pipe(
    Effect.catch((error) => (isDomainError(error) ? Effect.fail(error) : Effect.die(error))),
  ) as Effect.Effect<A, Extract<E, DomainError>, R>
}

function isDomainError(error: unknown): error is DomainError {
  if (typeof error !== "object" || error === null || !("_tag" in error)) return false
  return error._tag === "Session.CheckpointNotFoundError" || error._tag === "Session.StaleRewindError" || error._tag === "Session.RewindMessageNotFoundError" || error._tag === "Session.RewindConflictError"
}
