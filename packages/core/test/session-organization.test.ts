import { describe, expect } from "bun:test"
import { eq } from "drizzle-orm"
import { DateTime, Effect } from "effect"
import { AppNodeBuilder } from "@arforge-ai/core/effect/app-node-builder"
import { Database } from "@arforge-ai/core/database/database"
import { LayerNode } from "@arforge-ai/core/effect/layer-node"
import { Project } from "@arforge-ai/core/project"
import { ProjectTable } from "@arforge-ai/core/project/sql"
import { AbsolutePath } from "@arforge-ai/core/schema"
import { SessionV2 } from "@arforge-ai/core/session"
import { SessionMessage } from "@arforge-ai/core/session/message"
import { SessionHistory } from "@arforge-ai/core/session/history"
import { SessionInput } from "@arforge-ai/core/session/input"
import { SessionOrganization } from "@arforge-ai/core/session/organization"
import { SessionCheckpointTable, SessionMessageTable, SessionTable } from "@arforge-ai/core/session/sql"
import { testEffect } from "./lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Database.node])))
const sessionID = SessionV2.ID.make("ses_organization_test")

const setup = Effect.gen(function* () {
  const { db } = yield* Database.Service
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .run()
    .pipe(Effect.orDie)
  yield* db
    .insert(SessionTable)
    .values({
      id: sessionID,
      project_id: Project.ID.global,
      slug: "organization",
      directory: "/project",
      title: "organization",
      version: "test",
    })
    .run()
    .pipe(Effect.orDie)
})

const addMessage = Effect.fn(function* (sequence: number, text: string) {
  const { db } = yield* Database.Service
  const id = SessionMessage.ID.create()
  yield* db
    .insert(SessionMessageTable)
    .values({
      id,
      session_id: sessionID,
      type: "user",
      seq: sequence,
      data: {
        text,
        files: [],
        agents: [],
        time: { created: Date.now() },
      } as typeof SessionMessageTable.$inferInsert.data,
    })
    .run()
    .pipe(Effect.orDie)
  return id
})

describe("SessionOrganization", () => {
  it.effect("keeps pending inputs admitted before a checkpoint and removes only later pending inputs", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const checkpointMessage = yield* addMessage(1, "before")
      const at = yield* DateTime.now
      const admit = (admittedSeq: number) => {
        const id = SessionMessage.ID.create()
        return SessionInput.projectAdmitted(db, {
          sessionID, id, admittedSeq, delivery: "queue", prompt: { text: `prompt-${admittedSeq}` }, timeCreated: at,
        }).pipe(Effect.as(id))
      }
      const kept = yield* admit(2)
      const promoted = yield* admit(3)
      const checkpoint = yield* SessionOrganization.createCheckpoint({
        sessionID, label: SessionOrganization.CheckpointLabel.make("Queue boundary"),
      })
      yield* SessionInput.projectPrompted(db, {
        sessionID, id: promoted, promotedSeq: 4, delivery: "queue", prompt: { text: "prompt-3" }, timeCreated: at,
      })
      const archived = yield* addMessage(5, "after")
      const target = { sessionID, checkpointID: checkpoint.id }
      const first = yield* SessionOrganization.previewRewind(target)
      expect(first).toMatchObject({ affectedMessages: 1, affectedPendingInputs: 0, retainedPendingInputs: 1 })
      const removed = yield* admit(6)
      const stale = yield* Effect.flip(SessionOrganization.applyRewind({
        ...target, expectedLastSequence: first.expectedLastSequence, expectedRevision: first.expectedRevision,
      }))
      expect(stale).toMatchObject({ _tag: "Session.RewindConflictError" })
      expect(yield* SessionInput.find(db, removed)).toBeDefined()
      expect((yield* SessionHistory.load(db, sessionID)).map(row => row.id)).toEqual([checkpointMessage, archived])
      const preview = yield* SessionOrganization.previewRewind(target)
      expect(preview).toMatchObject({ affectedMessages: 1, affectedPendingInputs: 1, retainedPendingInputs: 1 })
      const receipt = yield* SessionOrganization.applyRewind({
        ...target, expectedLastSequence: preview.expectedLastSequence, expectedRevision: preview.expectedRevision,
      })
      expect(receipt).toMatchObject({ rewoundMessages: 1, removedPendingInputs: 1, lastSequence: 1 })
      expect(yield* SessionInput.find(db, kept)).toBeDefined()
      expect(yield* SessionInput.find(db, promoted)).toBeUndefined()
      expect(yield* SessionInput.find(db, removed)).toBeUndefined()
      expect((yield* SessionHistory.load(db, sessionID)).map(row => row.id)).toEqual([checkpointMessage])
    }),
  )

  it.effect("records the current checkpoint owner and recovers legacy local rows only through their owned session", () =>
    Effect.gen(function* () {
      yield* setup
      const database = yield* Database.Service
      const { db } = database
      const principal = { tenantID: "ten_checkpoint_owner", userID: "usr_checkpoint_owner" }
      const ownership = { tenant_id: principal.tenantID, owner_user_id: principal.userID }
      yield* db.update(SessionTable).set(ownership).where(eq(SessionTable.id, sessionID)).run()
      const kept = yield* addMessage(1, "keep")
      yield* db.update(SessionMessageTable).set(ownership).where(eq(SessionMessageTable.id, kept)).run()
      const label = SessionOrganization.CheckpointLabel.make("Checkpoint")
      const checkpoint = yield* database.runAsPrincipal(principal, SessionOrganization.createCheckpoint({ sessionID, label }))
      const row = yield* db.select().from(SessionCheckpointTable).where(eq(SessionCheckpointTable.id, checkpoint.id)).get()
      expect(row).toMatchObject(ownership)
      expect(checkpoint.messageID).toBe(kept)

      const legacyID = SessionOrganization.CheckpointID.create()
      yield* db.insert(SessionCheckpointTable).values({ id: legacyID, session_id: sessionID, label, sequence: 1, message_id: kept }).run()
      const archived = yield* addMessage(2, "archive")
      yield* db.update(SessionMessageTable).set(ownership).where(eq(SessionMessageTable.id, archived)).run()
      const target = { sessionID, checkpointID: legacyID }
      expect(yield* SessionOrganization.listCheckpoints(sessionID)).toEqual([])
      expect(yield* Effect.flip(SessionOrganization.previewRewind(target))).toMatchObject({ _tag: "Session.RewindConflictError" })
      const checkpoints = yield* database.runAsPrincipal(principal, SessionOrganization.listCheckpoints(sessionID))
      expect(new Set(checkpoints.map(({ id }) => id))).toEqual(new Set([checkpoint.id, legacyID]))
      const preview = yield* database.runAsPrincipal(principal, SessionOrganization.previewRewind(target))
      expect(preview.affectedMessages).toBe(1)
      const applied = yield* database.runAsPrincipal(principal, SessionOrganization.applyRewind({
        ...target, expectedLastSequence: preview.expectedLastSequence,
      }))
      expect(applied).toMatchObject({ rewoundMessages: 1, lastSequence: 1 })
    }),
  )

  it.effect("stores ordered tags and rejects case-insensitive duplicates atomically", () =>
    Effect.gen(function* () {
      yield* setup
      const tags = SessionOrganization.Tags.make([
        SessionOrganization.Tag.make("Backend"),
        SessionOrganization.Tag.make("release"),
      ])

      expect(yield* SessionOrganization.updateTags({ sessionID, tags })).toEqual(tags)
      expect(yield* SessionOrganization.listTags(sessionID)).toEqual([...tags])

      const error = yield* Effect.flip(
        SessionOrganization.updateTags({
          sessionID,
          tags: SessionOrganization.Tags.make([
            SessionOrganization.Tag.make("Backend"),
            SessionOrganization.Tag.make("backend"),
          ]),
        }),
      )
      expect(error).toMatchObject({
        _tag: "Session.InvalidTagsError",
        message: "Session tags must be unique ignoring case.",
      })
      expect(yield* SessionOrganization.listTags(sessionID)).toEqual([...tags])
    }),
  )

  it.effect("admits only one replacement of the same snapshot and accepts a matching retry", () =>
    Effect.gen(function* () {
      yield* setup
      const expectedTags = SessionOrganization.Tags.make([])
      const updates = ["peer", "local"].map((tag) => ({
        sessionID,
        tags: SessionOrganization.Tags.make([SessionOrganization.Tag.make(tag)]),
        expectedTags,
      }))
      const results = yield* Effect.forEach(
        updates,
        (update) => SessionOrganization.updateTags(update).pipe(
          Effect.catchTag("Session.StaleTagsError", () => Effect.succeed(undefined)),
        ),
        { concurrency: "unbounded" },
      )
      expect(results.filter((result) => result !== undefined)).toHaveLength(1)
      const latest = yield* SessionOrganization.listTags(sessionID)
      expect(results).toContainEqual(latest)
      const retry = yield* SessionOrganization.updateTags({ sessionID, tags: latest, expectedTags })
      expect(retry).toEqual(latest)
      const cleared = yield* SessionOrganization.updateTags({ sessionID, tags: [], expectedTags: latest })
      expect(cleared).toEqual([])
      expect(yield* SessionOrganization.listTags(sessionID)).toEqual([])
    }),
  )

  it.effect("uses a stale-safe preview and archives later messages without deleting them", () =>
    Effect.gen(function* () {
      yield* setup
      yield* addMessage(1, "keep")
      const checkpoint = yield* SessionOrganization.createCheckpoint({
        sessionID,
        label: SessionOrganization.CheckpointLabel.make("Before experiment"),
      })
      yield* addMessage(2, "rewind one")

      const preview = yield* SessionOrganization.previewRewind({
        sessionID,
        checkpointID: checkpoint.id,
      })
      expect(preview).toMatchObject({
        affectedMessages: 1,
        expectedLastSequence: 2,
        workspaceEffectsUnchanged: true,
      })

      yield* addMessage(3, "rewind two")
      const stale = yield* Effect.flip(
        SessionOrganization.applyRewind({
          sessionID,
          checkpointID: checkpoint.id,
          expectedLastSequence: preview.expectedLastSequence,
        }),
      )
      expect(stale).toMatchObject({
        _tag: "Session.StaleRewindError",
        expectedLastSequence: 2,
        actualLastSequence: 3,
      })

      const current = yield* SessionOrganization.previewRewind({
        sessionID,
        checkpointID: checkpoint.id,
      })
      const result = yield* SessionOrganization.applyRewind({
        sessionID,
        checkpointID: checkpoint.id,
        expectedLastSequence: current.expectedLastSequence,
      })
      expect(result).toMatchObject({
        rewoundMessages: 2,
        lastSequence: 1,
        workspaceEffectsUnchanged: true,
      })

      const { db } = yield* Database.Service
      const rows = yield* db
        .select({ sequence: SessionMessageTable.seq, rewound: SessionMessageTable.time_rewound })
        .from(SessionMessageTable)
        .orderBy(SessionMessageTable.seq)
        .all()
        .pipe(Effect.orDie)
      expect(rows).toHaveLength(3)
      expect(rows[0]).toEqual({ sequence: 1, rewound: null })
      expect(rows.slice(1).every((row) => typeof row.rewound === "number")).toBe(true)
      expect((yield* SessionHistory.load(db, sessionID)).map((message) => message.id)).toEqual([
        checkpoint.messageID!,
      ])
      expect(
        (
          yield* SessionOrganization.previewRewind({
            sessionID,
            checkpointID: checkpoint.id,
          })
        ).affectedMessages,
      ).toBe(0)
    }),
  )
})
