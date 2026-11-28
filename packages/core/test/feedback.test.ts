import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { inArray } from "drizzle-orm"
import { AppNodeBuilder } from "@arforge-ai/core/effect/app-node-builder"
import { LayerNode } from "@arforge-ai/core/effect/layer-node"
import { Database } from "@arforge-ai/core/database/database"
import { FeedbackV2 } from "@arforge-ai/core/feedback"
import { FeedbackTable } from "@arforge-ai/core/feedback/sql"
import { LearningV2 } from "@arforge-ai/core/learning"
import { Location } from "@arforge-ai/core/location"
import { Project } from "@arforge-ai/core/project"
import { ProjectTable } from "@arforge-ai/core/project/sql"
import { AbsolutePath } from "@arforge-ai/core/schema"
import { SessionV2 } from "@arforge-ai/core/session"
import { SessionTable } from "@arforge-ai/core/session/sql"
import { testEffect } from "./lib/effect"

const directory = AbsolutePath.make("C:/workspaces/feedback")
const sessionID = SessionV2.ID.make("ses_feedback")
const current = Layer.succeed(
  Location.Service,
  Location.Service.of({
    directory,
    project: { id: Project.ID.global, directory },
  }),
)
const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node, LearningV2.node, FeedbackV2.node]), [[Location.node, current]]),
)

const setup = Effect.gen(function* () {
  const { db } = yield* Database.Service
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: directory, sandboxes: [] })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  yield* db
    .insert(SessionTable)
    .values({
      id: sessionID,
      project_id: Project.ID.global,
      slug: "feedback",
      directory,
      title: "feedback",
      version: "test",
    })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
})

describe("Feedback", () => {
  it.effect("stores only redacted local records, lists newest first, summarizes, and feeds non-neutral learning", () =>
    Effect.gen(function* () {
      yield* setup
      const feedback = yield* FeedbackV2.Service
      const secret = `sk-${"Q".repeat(38)}`
      const first = yield* feedback.submit({
        category: "bug",
        rating: FeedbackV2.Rating.make(2),
        message: FeedbackV2.Message.make(`Command failed with api_key=${secret}`),
        sessionID,
      })
      yield* feedback.submit({
        category: "experience",
        rating: FeedbackV2.Rating.make(3),
        message: FeedbackV2.Message.make("Neutral observation"),
      })
      yield* feedback.submit({
        category: "feature",
        rating: FeedbackV2.Rating.make(5),
        message: FeedbackV2.Message.make("Please add a compact report"),
      })

      expect(first.storedLocally).toBe(true)
      expect(first.feedback.message).not.toContain(secret)
      expect(first.feedback.message).toContain("[REDACTED_SECRET]")
      expect(first.feedback.learningOutcomeID).toBeDefined()
      const listed = yield* feedback.list({ limit: 10 })
      expect(listed.items.map((item) => item.category)).toEqual(["feature", "experience", "bug"])
      expect(yield* feedback.summary()).toMatchObject({
        storedLocally: true,
        total: 3,
        averageRating: 3.33,
        byCategory: [
          { category: "bug", count: 1 },
          { category: "experience", count: 1 },
          { category: "feature", count: 1 },
        ],
      })
      const learning = yield* (yield* LearningV2.Service).status()
      expect(learning.totalTurns).toBe(2)
      expect(learning.recent.map((item) => item.userFeedback).sort()).toEqual(["helpful", "unhelpful"])
      expect(learning.recent.every((item) => item.tags.includes("explicit-feedback"))).toBe(true)
      yield* feedback.delete(first.feedback.id)
      expect((yield* (yield* LearningV2.Service).status()).totalTurns).toBe(1)
    }),
  )

  it.effect("fails closed on control characters or cross-workspace session linkage", () =>
    Effect.gen(function* () {
      yield* setup
      const feedback = yield* FeedbackV2.Service
      expect(
        yield* Effect.flip(
          feedback.submit({
            category: "other",
            rating: FeedbackV2.Rating.make(4),
            message: FeedbackV2.Message.make("bad\u0000message"),
          }),
        ),
      ).toBeInstanceOf(FeedbackV2.InvalidMessageError)
      expect(
        yield* Effect.flip(
          feedback.submit({
            category: "other",
            rating: FeedbackV2.Rating.make(4),
            message: FeedbackV2.Message.make("valid message"),
            sessionID: SessionV2.ID.make("ses_missing"),
          }),
        ),
      ).toBeInstanceOf(FeedbackV2.InvalidSessionError)
    }),
  )

  it.effect("settles concurrent retries once and rejects reuse for another payload", () =>
    Effect.gen(function* () {
      yield* setup
      const feedback = yield* FeedbackV2.Service
      const input = {
        category: "feature" as const,
        rating: FeedbackV2.Rating.make(5),
        message: FeedbackV2.Message.make("Keep the local feedback receipt"),
        sessionID,
        requestID: FeedbackV2.ID.create(),
      }
      const [first, second] = yield* Effect.all([feedback.submit(input), feedback.submit(input)], {
        concurrency: "unbounded",
      })
      expect(second).toEqual(first)
      expect(first.feedback.learningOutcomeID).toBeDefined()
      const changed = { ...input, message: FeedbackV2.Message.make("A different item") }
      expect(yield* Effect.flip(feedback.submit(changed))).toBeInstanceOf(FeedbackV2.InvalidMessageError)
      expect((yield* feedback.summary()).total).toBe(1)
      const learning = yield* LearningV2.Service
      expect((yield* learning.status()).totalTurns).toBe(1)

      const { requestID: _, ...legacy } = input
      const independent = yield* feedback.submit(legacy)
      expect(independent.feedback.id).not.toBe(first.feedback.id)
      expect((yield* feedback.summary()).total).toBe(2)
    }),
  )

  it.effect("pages the current owner's exact session before applying the limit", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const feedback = yield* FeedbackV2.Service
      const otherSession = SessionV2.ID.make("ses_feedback_other")
      yield* db.insert(SessionTable).values({
        id: otherSession, project_id: Project.ID.global, slug: "other", directory, title: "other", version: "test",
      }).run()
      const create = (message: string, selected = sessionID) => feedback.submit({
        category: "experience",
        rating: FeedbackV2.Rating.make(3),
        message: FeedbackV2.Message.make(message),
        sessionID: selected,
      }).pipe(Effect.map((result) => result.feedback.id))
      const first = yield* create("First saved receipt")
      const second = yield* create("Second saved receipt")
      const sibling = yield* create("Sibling receipt", otherSession)
      const peer = yield* create("A different author's receipt")
      yield* db.update(FeedbackTable).set({ time_created: 10 }).where(inArray(FeedbackTable.id, [first, second])).run()
      yield* db.update(FeedbackTable).set({ owner_user_id: "usr_other" }).where(inArray(FeedbackTable.id, [peer])).run()
      const newestFirst = [first, second].sort().reverse()
      const page = yield* feedback.list({ sessionID, limit: 1 })
      expect(page).toMatchObject({ count: 1, total: 2, nextBefore: newestFirst[0] })
      expect(page.items.map((item) => item.id)).toEqual(newestFirst.slice(0, 1))
      const lastPage = yield* feedback.list({ sessionID, limit: 1, before: page.nextBefore })
      expect(lastPage.items.map((item) => item.id)).toEqual(newestFirst.slice(1))
      expect(lastPage.nextBefore).toBeUndefined()
      for (const before of [sibling, peer]) {
        expect((yield* feedback.list({ sessionID, before })).items).toEqual([])
      }
      expect((yield* feedback.list()).total).toBe(4)
      const isolated = yield* Database.principalContext(
        { ...Database.DefaultLocalPrincipal, userID: "usr_other" },
        feedback.list({ sessionID }),
      )
      expect(isolated.items.map((item) => item.id)).toEqual([peer])
    }),
  )

  it.effect("deletes explicitly and idempotently", () =>
    Effect.gen(function* () {
      yield* setup
      const feedback = yield* FeedbackV2.Service
      const entry = yield* feedback.submit({
        category: "other",
        rating: FeedbackV2.Rating.make(3),
        message: FeedbackV2.Message.make("Neutral"),
      })
      expect(yield* feedback.delete(entry.feedback.id)).toMatchObject({ deleted: true, status: "deleted" })
      expect(yield* feedback.delete(entry.feedback.id)).toMatchObject({ deleted: false, status: "not_found" })
      expect((yield* feedback.summary()).total).toBe(0)
    }),
  )
})
