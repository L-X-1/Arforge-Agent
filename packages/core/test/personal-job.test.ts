import { describe, expect, test } from "bun:test"
import { PersonalJob } from "@arforge-ai/schema/personal-job"
import * as PersonalJobInput from "@arforge-ai/schema/personal-job-input"
import { AgentRuntime } from "@arforge-ai/schema/agent-runtime"
import { Credential } from "@arforge-ai/schema/credential"
import { ScheduledPrompt } from "@arforge-ai/schema/scheduled-prompt"
import { DateTime, Deferred, Effect, Layer, Schema } from "effect"
import { and, eq, sql } from "drizzle-orm"
import { Database } from "@arforge-ai/core/database/database"
import { AppNodeBuilder } from "@arforge-ai/core/effect/app-node-builder"
import { LayerNode } from "@arforge-ai/core/effect/layer-node"
import { EventV2 } from "@arforge-ai/core/event"
import { EventSequenceTable, EventTable } from "@arforge-ai/core/event/sql"
import { PersonalJobV2 } from "@arforge-ai/core/personal-job"
import { personalJobRecoveryPending } from "@arforge-ai/core/personal-job-admission"
import { dispatchDueWith, executeWith, type SessionRuntime } from "@arforge-ai/core/personal-job-executor"
import { Project } from "@arforge-ai/core/project"
import { ProjectTable } from "@arforge-ai/core/project/sql"
import { AbsolutePath } from "@arforge-ai/core/schema"
import { SessionV2 } from "@arforge-ai/core/session"
import { SessionMessage } from "@arforge-ai/schema/session-message"
import { SessionInput } from "@arforge-ai/core/session/input"
import * as SessionCheckpoint from "@arforge-ai/core/session/checkpoint"
import { SessionProjector } from "@arforge-ai/core/session/projector"
import { Prompt } from "@arforge-ai/core/session/prompt"
import { SessionTable } from "@arforge-ai/core/session/sql"
import { canonicalHash } from "@arforge-ai/core/util/canonical-hash"
import { resultDigest } from "@arforge-ai/core/personal-job-result"
import { OpaqueArtifact } from "@arforge-ai/core/runtime/artifact-ref"
import { DurableRun } from "@arforge-ai/core/runtime/durable-run"
import { testEffect } from "./lib/effect"

const testNodes = LayerNode.group([Database.node, EventV2.node, PersonalJobV2.node, SessionProjector.node])
const layer = AppNodeBuilder.build(testNodes)
const it = testEffect(layer)
const withRuns = testEffect(AppNodeBuilder.build(LayerNode.group([testNodes, DurableRun.node])))
const testRun = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
const sessionID = SessionV2.ID.make(`ses_personal_job_${testRun}`)
const isolatedSessionID = SessionV2.ID.make(`ses_personal_job_tick_${testRun}`)
const dispatchSessionID = SessionV2.ID.make(`ses_personal_job_dispatch_${testRun}`)

const setupSession = (ownerSessionID: SessionV2.ID) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/personal-job"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(SessionTable)
      .values({
        id: ownerSessionID,
        project_id: Project.ID.global,
        slug: ownerSessionID,
        directory: "/personal-job",
        title: "personal-job",
        version: "test",
      })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
  })

const setup = setupSession(sessionID)

const policy = PersonalJob.ApprovalPolicy.make({ mode: "automatic", rationale: "test policy" })
const budget = PersonalJob.BudgetLimits.make({ maxAttempts: 2, maxDurationMs: 60_000, maxCostMicros: 10_000 })
const notificationPolicy = PersonalJob.NotificationPolicy.make({
  mode: "in_app",
  events: ["completed", "failed", "cancelled"],
})

const input = (idempotencyKey: string, now: number, recurring = false, ownerSessionID = sessionID) =>
  ({
    idempotencyKey: PersonalJob.IdempotencyKey.make(`${idempotencyKey}-${testRun}`),
    sessionID: ownerSessionID,
    title: PersonalJob.Title.make("Nightly personal task"),
    prompt: PersonalJob.Prompt.make("Review the current project and report verified changes."),
    schedule: PersonalJob.Schedule.make({
      kind: recurring ? "cron" : "once",
      label: recurring ? "每分钟审查" : "立即审查",
      ...(recurring ? { cron: ScheduledPrompt.Cron.make("* * * * *") } : {}),
      nextRunAt: DateTime.makeUnsafe(now - 1_000),
      timezone: "UTC",
    }),
    budget,
    approvalPolicy: policy,
    notificationPolicy,
  }) satisfies PersonalJobV2.CreateInput

const result = () => {
  const payload = {
    status: "completed" as const,
    summary: "Verified project changes.",
    artifactRefs: [],
    usage: { durationMs: 250, costMicros: 20 },
  }
  const digest = canonicalHash(payload)
  if (!digest) throw new Error("test result must be canonical")
  return { ...payload, digest }
}

describe("PersonalJobV2", () => {
  test("only one worker claims the same queued revision at the same clock time", () =>
    Effect.gen(function* () {
      const bothCandidatesReady = yield* Deferred.make<void>()
      let contenders = 0
      const contenderLeases: string[] = []
      const eventsWithBarrier = Layer.effect(
        EventV2.Service,
        Effect.gen(function* () {
          const events = yield* EventV2.Service
          const publish: EventV2.Interface["publish"] = (definition, data, options) => {
            const write = events.publish(definition, data, options)
            if (definition.type !== PersonalJob.Event.Changed.type) return write
            if (Schema.is(PersonalJob.Event.Changed.data)(data) && data.job.execution)
              contenderLeases.push(data.job.execution.leaseID)
            // Both workers have prepared their event from the same durable revision.
            return Effect.suspend(() =>
              ++contenders === 2 ? Deferred.succeed(bothCandidatesReady, undefined) : Deferred.await(bothCandidatesReady),
            ).pipe(Effect.andThen(write))
          }
          return { ...events, publish }
        }),
      ).pipe(Layer.provide(EventV2.layerWith()))
      const competingClaims = AppNodeBuilder.build(testNodes, [[EventV2.node, eventsWithBarrier]])

      yield* Effect.gen(function* () {
        yield* setup
        const jobs = yield* PersonalJobV2.Service
        const now = Date.now()
        const queued = yield* jobs.create(input("concurrent-claim", now))
        const claim = jobs.start({ jobID: queued.id, expectedRevision: queued.revision, now }).pipe(
          Effect.match({
            onSuccess: (job) => ({ job }),
            onFailure: (error) => ({ error }),
          }),
        )
        const attempts = yield* Effect.all([claim, claim], { concurrency: 2 })
        const winners = attempts.flatMap((attempt) => ("job" in attempt ? [attempt.job] : []))
        expect(contenders).toBe(2)
        expect(contenderLeases).toHaveLength(2)
        expect(new Set(contenderLeases).size).toBe(2)
        expect(winners).toHaveLength(1)
        expect(attempts.find((attempt) => "error" in attempt)).toMatchObject({
          error: { _tag: "PersonalJob.StaleRevisionError" },
        })
        const recorded = yield* jobs.get(queued.id)
        expect(recorded).toEqual(winners[0])
        expect(recorded.budget.attemptsUsed).toBe(1)
        expect(recorded.occurrence?.messageID).toBe(
          SessionMessage.ID.make(`msg_personal_job_${queued.id}_${recorded.revision}`),
        )
      }).pipe(Effect.provide(competingClaims))
    }).pipe(Effect.runPromise),
  )

  it.effect("checks the owning session at start commit and preserves the queued revision on refusal", () =>
    Effect.gen(function* () {
      const ownerSessionID = SessionV2.ID.make(`ses_personal_job_claim_scope_${testRun}`)
      yield* setupSession(ownerSessionID)
      const jobs = yield* PersonalJobV2.Service
      const events = yield* EventV2.Service
      const { db } = yield* Database.Service
      const now = Date.now()
      const queued = yield* jobs.create(input("claim-scope", now, false, ownerSessionID))

      yield* events.project(PersonalJob.Event.Changed, () =>
        db.delete(SessionTable).where(eq(SessionTable.id, ownerSessionID)).run().pipe(Effect.orDie, Effect.asVoid),
      )
      const denial = yield* Effect.flip(jobs.start({ jobID: queued.id, expectedRevision: queued.revision, now }))
      expect(denial).toMatchObject({
        _tag: "PersonalJob.InvalidInputError",
        message: "The session does not belong to the current owner.",
      })
      expect(yield* jobs.get(queued.id)).toEqual(queued)
      const session = yield* db
        .select({ id: SessionTable.id })
        .from(SessionTable)
        .where(eq(SessionTable.id, ownerSessionID))
        .get()
      expect(session).toEqual({ id: ownerSessionID })
    }),
  )

  it.effect("advances and recovers only jobs with an accessible owning session", () =>
    Effect.gen(function* () {
      const jobs = yield* PersonalJobV2.Service
      const { db } = yield* Database.Service
      const now = Date.now()
      const healthySession = SessionV2.ID.make(`ses_personal_job_scan_active_${testRun}`)
      const unavailableSession = SessionV2.ID.make(`ses_personal_job_scan_lost_${testRun}`)
      const seedJobs = Effect.fn(function* (session: SessionV2.ID) {
        yield* setupSession(session)
        const start = (recurring: boolean) =>
          Effect.gen(function* () {
            const queued = yield* jobs.create(input(`scan-${session}-${recurring}`, now, recurring, session))
            return yield* jobs.start({ jobID: queued.id, expectedRevision: queued.revision, now })
          })
        const recurring = yield* start(true)
        const completed = yield* jobs.recordResult({
          jobID: recurring.id,
          expectedRevision: recurring.revision,
          result: result(),
        })
        return { completed, running: yield* start(false) }
      })
      const healthy = yield* seedJobs(healthySession)
      const unavailable = yield* seedJobs(unavailableSession)
      yield* db.delete(SessionTable).where(eq(SessionTable.id, unavailableSession)).run().pipe(Effect.orDie)

      const scanTime = now + 120_000
      expect(yield* jobs.tick({ now: scanTime, limit: 1 })).toBe(1)
      expect(yield* jobs.recover({ now: scanTime, limit: 1 })).toBe(1)
      const rolled = yield* jobs.get(healthy.completed.id)
      expect(rolled.status).toBe("completed")
      expect(DateTime.toEpochMillis(rolled.schedule.nextRunAt)).toBeGreaterThan(scanTime)
      const recovered = yield* jobs.get(healthy.running.id)
      expect(recovered.status).toBe("queued")
      const restarted = yield* jobs.start({ jobID: recovered.id, expectedRevision: recovered.revision, now: scanTime })
      expect(restarted.execution?.leaseID).not.toBe(healthy.running.execution?.leaseID)
      expect(restarted.occurrence).toEqual(healthy.running.occurrence)
      expect(yield* jobs.get(unavailable.completed.id)).toEqual(unavailable.completed)
      expect(yield* jobs.get(unavailable.running.id)).toEqual(unavailable.running)
    }),
  )

  it.effect("selects current, due, recurring and stale jobs beyond 500 historical jobs", () =>
    Effect.gen(function* () {
      const jobs = yield* PersonalJobV2.Service
      const { db } = yield* Database.Service
      const now = Date.now()
      const historySession = SessionV2.ID.make(`ses_personal_job_history_${testRun}`)
      const currentSession = SessionV2.ID.make(`ses_personal_job_current_${testRun}`)
      yield* setupSession(historySession)
      yield* setupSession(currentSession)
      const prompt = PersonalJob.Prompt.make(
        "Preserve " + String.fromCharCode(0, 0xd800) + " and the literal " + String.raw`\u0000`,
      )
      const ready = yield* jobs.create({ ...input("after-history-due", now, false, currentSession), prompt })
      const spawn = (key: string, recurring: boolean) =>
        Effect.gen(function* () {
          const queued = yield* jobs.create(input(key, now, recurring, currentSession))
          return yield* jobs.start({ jobID: queued.id, expectedRevision: queued.revision, now })
        })
      const recurring = yield* spawn("after-history-recurring", true)
      const completed = yield* jobs.recordResult({
        jobID: recurring.id,
        expectedRevision: recurring.revision,
        result: result(),
      })
      const running = yield* spawn("after-history-running", false)

      const encodeCreated = Schema.encodeSync(PersonalJob.Event.Created.data)
      const encodeChanged = Schema.encodeSync(PersonalJob.Event.Changed.data)
      for (let batch = 0; batch < 11; batch++) {
        const histories = Array.from({ length: batch === 10 ? 1 : 50 }, (_, row) => {
          const index = batch * 50 + row
          const id = PersonalJob.ID.make(`pjob_${"0".repeat(32)}_${testRun}_${String(index).padStart(3, "0")}`)
          const created = DateTime.makeUnsafe(now - 60_000 + index)
          return {
            id,
            job: {
              ...ready,
              id,
              sessionID: historySession,
              schedule: { ...ready.schedule, nextRunAt: DateTime.makeUnsafe(now + 600_000) },
              time: { created, updated: created },
            },
          }
        })
        yield* db.insert(EventSequenceTable).values(histories.map(({ id }) => ({ aggregate_id: id, seq: 1 })))
          .run().pipe(Effect.orDie)
        yield* db.insert(EventTable).values(histories.flatMap(({ id, job }) => [
          {
            id: EventV2.ID.make(`evt_${id}_created`),
            aggregate_id: id,
            seq: 0,
            type: EventV2.versionedType(PersonalJob.Event.Created.type, 1),
            data: encodeCreated({ jobID: id, job }),
          },
          {
            id: EventV2.ID.make(`evt_${id}_2`),
            aggregate_id: id,
            seq: 1,
            type: EventV2.versionedType(PersonalJob.Event.Changed.type, 1),
            data: encodeChanged({
              jobID: id,
              job: { ...job, revision: 2, status: "cancelled" },
              reason: "archived fixture",
              changedAt: job.time.updated,
            }),
          },
        ])).run().pipe(Effect.orDie)
      }

      const readyPage = yield* jobs.listDue({ now, sessionID: currentSession, limit: 1 })
      expect(readyPage.map((job) => job.id)).toEqual([ready.id])
      expect(readyPage[0]?.prompt).toBe(prompt)
      const current = yield* jobs.list({ sessionID: currentSession })
      const queued = yield* jobs.list({ status: "queued" })
      const latest = yield* jobs.list()
      const scanTime = now + 120_000
      const advanced = yield* jobs.tick({ now: scanTime, limit: 1 })
      const recovered = yield* jobs.recover({ now: scanTime, limit: 1 })
      expect({
        current: new Set(current.map((job) => job.id)),
        queued: queued.map((job) => job.id),
        currentJobsLeadHistory: latest.slice(0, 3).every((job) => job.sessionID === currentSession),
        advanced,
        recovered,
      }).toEqual({
        current: new Set([ready.id, completed.id, running.id]),
        queued: [ready.id],
        currentJobsLeadHistory: true,
        advanced: 1,
        recovered: 1,
      })
      const next = yield* jobs.get(recurring.id)
      expect(next.status).toBe("completed")
      expect(DateTime.toEpochMillis(next.schedule.nextRunAt)).toBeGreaterThan(scanTime)
      expect((yield* jobs.get(running.id)).occurrence).toEqual(running.occurrence)

      const ordered = [ready.id, running.id].sort()
      let after: PersonalJob.ID | undefined
      for (const id of ordered) {
        const page = yield* jobs.listDue({ now: scanTime, sessionID: currentSession, limit: 1, after })
        expect(page.map((job) => job.id)).toEqual([id])
        after = id
      }
      expect(yield* jobs.listDue({ now: scanTime, sessionID: currentSession, limit: 1, after })).toEqual([])
    }),
  )

  it.effect("skips invalid job heads and corrupt histories when selecting a ready page", () =>
    Effect.gen(function* () {
      const corruptionSession = SessionV2.ID.make(`ses_personal_job_corruption_${testRun}`)
      yield* setupSession(corruptionSession)
      const jobs = yield* PersonalJobV2.Service
      const events = yield* EventV2.Service
      const { db } = yield* Database.Service
      const now = Date.now()
      const ready = yield* jobs.create(input("ready-despite-corruption", now, false, corruptionSession))
      const emit = Effect.fn(function* (key: string, validHead: boolean) {
        const id = PersonalJob.ID.make(`pjob_${"0".repeat(32)}_${testRun}_${key}`)
        const job = { ...ready, id }
        yield* events.publish(PersonalJob.Event.Created, { jobID: id, job })
        if (validHead) {
          yield* events.publish(PersonalJob.Event.Changed, {
            jobID: id,
            job: { ...job, revision: 2 },
            reason: "fixture head remains well-formed",
            changedAt: job.time.updated,
          })
        }
        yield* db.run(sql`UPDATE ${EventTable} SET data = ${"{"}
          WHERE ${EventTable.aggregate_id} = ${id} AND ${EventTable.seq} = 0`).pipe(Effect.orDie)
        return id
      })
      yield* emit("invalid-head", false)
      const corrupt = yield* emit("invalid-prior", true)
      const unrelated = `evt_unrelated_head_${testRun}`
      yield* db.insert(EventSequenceTable).values({ aggregate_id: unrelated, seq: 0 }).run().pipe(Effect.orDie)
      yield* db.insert(EventTable).values({
        id: EventV2.ID.make(unrelated),
        aggregate_id: unrelated,
        seq: 0,
        type: "fixture.unrelated.1",
        data: {},
      }).run().pipe(Effect.orDie)
      yield* db.run(sql`UPDATE ${EventTable} SET data = ${"{"}
        WHERE ${EventTable.aggregate_id} = ${unrelated}`).pipe(Effect.orDie)

      expect(yield* Effect.flip(jobs.get(corrupt))).toMatchObject({ _tag: "PersonalJob.CorruptHistoryError" })
      expect((yield* jobs.listDue({ now, limit: 1, sessionID: corruptionSession })).map((job) => job.id)).toEqual([ready.id])
      expect((yield* jobs.list({ sessionID: corruptionSession })).map((job) => job.id)).toEqual([ready.id])
    }),
  )

  for (const boundary of ["recovery", "pause"] as const) {
    it.effect(`reuses the original executor input after ${boundary} changes the job revision`, () =>
      Effect.gen(function* () {
        const ownerSessionID = SessionV2.ID.make(`ses_personal_job_input_${boundary}_${testRun}`)
        yield* setupSession(ownerSessionID)
        const jobs = yield* PersonalJobV2.Service
        const created = yield* jobs.create(input(`input-${boundary}`, Date.now(), false, ownerSessionID))
        const { db } = yield* Database.Service
        const events = yield* EventV2.Service
        const inputs: SessionMessage.ID[] = []
        const sessions: SessionRuntime = {
          context: () => Effect.succeed([]),
          prompt: (request) =>
            Effect.gen(function* () {
              if (!request.id) return yield* Effect.die("Expected the durable occurrence input ID")
              inputs.push(request.id)
              yield* SessionInput.admit(db, events, {
                id: request.id,
                sessionID: request.sessionID,
                prompt: Prompt.make({ text: request.prompt.text }),
                delivery: "queue",
              })
              return yield* Effect.die("Injected interruption after input admission")
            }),
          resume: () => Effect.die("No model execution belongs to this admission-only test"),
          resumeWithCredentials: () => Effect.die("No model execution belongs to this admission-only test"),
          interrupt: () => Effect.void,
        }
        // Keep the original job running as if the worker was lost before its
        // result transaction. This is injected lifecycle coverage, not SIGKILL.
        const execute = (revision: number) =>
          executeWith(
            { jobs: { ...jobs, recordResult: () => Effect.die("Injected lost settlement") }, sessions },
            { jobID: created.id, expectedRevision: revision },
          ).pipe(Effect.exit)
        yield* execute(created.revision)
        const first = yield* jobs.get(created.id)
        if (boundary === "recovery") {
          expect(yield* jobs.recover({ sessionID: ownerSessionID, now: Date.now() + 62_000 })).toBe(1)
        } else {
          const paused = yield* jobs.pause({ jobID: first.id, expectedRevision: first.revision })
          yield* jobs.resume({ jobID: paused.id, expectedRevision: paused.revision })
        }
        const queued = yield* jobs.get(created.id)
        yield* execute(queued.revision)
        const resumed = yield* jobs.get(created.id)
        expect(resumed.revision).toBeGreaterThan(first.revision)
        expect(inputs).toHaveLength(2)
        expect(inputs[1]).toBe(inputs[0])
        expect(resumed.occurrence?.messageID).toBe(inputs[0])
        expect(resumed.occurrence).toEqual(first.occurrence)
        const pending = yield* SessionInput.find(db, inputs[0]!)
        expect(pending?.id).toBe(inputs[0])
        expect(pending?.prompt.text).toBe(created.prompt)
        expect(pending?.promotedSeq).toBeUndefined()
        expect(yield* SessionInput.pendingDeliveries(db, ownerSessionID)).toEqual([])
        expect(yield* SessionInput.listQueued(db, ownerSessionID)).toEqual([])
        const ordinary = SessionMessage.ID.make(`msg_ordinary_${boundary}_${testRun}`)
        yield* SessionInput.admit(db, events, {
          id: ordinary,
          sessionID: ownerSessionID,
          prompt: Prompt.make({ text: "Ordinary queued conversation message" }),
          delivery: "queue",
        })
        expect((yield* SessionInput.listQueued(db, ownerSessionID)).map((item) => item.id)).toEqual([ordinary])
        expect(yield* SessionInput.promoteNextQueued(db, events, ownerSessionID)).toBe(true)
        expect((yield* SessionInput.find(db, ordinary))?.promotedSeq).toBeDefined()
        expect((yield* SessionInput.find(db, inputs[0]!))?.promotedSeq).toBeUndefined()
      }),
    )
  }

  it.effect("durably admits, settles, notifies, and logically deletes a visible background job", () =>
    Effect.gen(function* () {
      yield* setup
      const jobs = yield* PersonalJobV2.Service
      const now = Date.now()
      const created = yield* jobs.create(input("job-replay", now))
      const replay = yield* jobs.create(input("job-replay", now))

      expect(replay).toEqual(created)
      expect(created.visibility).toEqual({ mode: "background", label: "后台自动", userVisible: true })
      expect(created.status).toBe("queued")

      const running = yield* jobs.start({ jobID: created.id, expectedRevision: created.revision, now })
      const completed = yield* jobs.recordResult({
        jobID: created.id,
        expectedRevision: running.revision,
        result: result(),
      })
      expect(completed.status).toBe("completed")
      expect(completed.result?.artifactRefs).toEqual([])
      expect((yield* jobs.notifications(created.id)).map((item) => item.kind)).toEqual(["completed"])

      const { db } = yield* Database.Service
      const events = yield* db
        .select({ type: EventTable.type, seq: EventTable.seq })
        .from(EventTable)
        .where(
          and(
            eq(EventTable.aggregate_id, created.id),
            eq(EventTable.type, EventV2.versionedType("personal.job.created", 1)),
          ),
        )
        .all()
        .pipe(Effect.orDie)
      expect(events).toEqual([{ type: "personal.job.created.1", seq: 0 }])

      yield* jobs.delete({ jobID: completed.id, expectedRevision: completed.revision, now })
      expect(yield* jobs.list({ sessionID })).toEqual([])
      expect(yield* Effect.flip(jobs.get(created.id))).toMatchObject({ _tag: "PersonalJob.NotFoundError" })
    }),
  )

  it.effect("the original result owner verifies the same canonical opaque receipt as its executor", () =>
    Effect.gen(function* () {
      const ownerSessionID = SessionV2.ID.make(`ses_personal_job_result_receipt_${testRun}`)
      yield* setupSession(ownerSessionID)
      const jobs = yield* PersonalJobV2.Service
      const created = yield* jobs.create(input("canonical-result-receipt", Date.now(), false, ownerSessionID))
      const running = yield* jobs.start({ jobID: created.id, expectedRevision: created.revision })
      const artifactRef = OpaqueArtifact.make({
        version: 1,
        kind: "primary_delivery",
        digest: "c".repeat(64),
        mime: "text/markdown",
        sizeBytes: 128,
        owner: { scope: "session", id: ownerSessionID },
        retention: { mode: "session" },
        retrievalHint: { kind: "managed", handle: "artifact_personal_job" },
        createdAt: DateTime.makeUnsafe(0),
      })
      const artifact = PersonalJob.ResultArtifact.make({
        id: artifactRef.artifactID,
        artifactRef,
        kind: "primary_delivery",
        uri: "C:/fixture/report.md",
        name: "report.md",
        mime: artifactRef.mime,
        sizeBytes: artifactRef.sizeBytes,
        digest: artifactRef.digest,
      })
      const original = { ...result(), artifactRefs: [artifact.id], artifacts: [artifact] }
      const recorded = yield* jobs.recordResult({
        jobID: running.id,
        expectedRevision: running.revision,
        result: { ...original, digest: resultDigest(original) },
      })
      expect(recorded.status).toBe("completed")
      expect(recorded.result?.artifacts?.[0]?.artifactRef).toEqual(artifactRef)
      expect(yield* jobs.get(running.id)).toEqual(recorded)
    }),
  )

  it.effect("keeps approval and lifecycle mutations revisioned and fail-closed", () =>
    Effect.gen(function* () {
      yield* setup
      const jobs = yield* PersonalJobV2.Service
      const now = Date.now()
      const pending = yield* jobs.create({
        ...input("job-approval", now),
        approvalPolicy: PersonalJob.ApprovalPolicy.make({ mode: "user_once", rationale: "review before running" }),
      })
      expect(pending.status).toBe("awaiting_approval")
      const approved = yield* jobs.approve({ jobID: pending.id, expectedRevision: pending.revision })
      const paused = yield* jobs.pause({ jobID: approved.id, expectedRevision: approved.revision })
      const resumed = yield* jobs.resume({ jobID: paused.id, expectedRevision: paused.revision })
      const cancelled = yield* jobs.cancel({
        jobID: resumed.id,
        expectedRevision: resumed.revision,
        reason: "user stop",
      })

      expect(cancelled.status).toBe("cancelled")
      expect(cancelled.revision).toBe(resumed.revision + 1)
      expect(
        yield* Effect.flip(jobs.start({ jobID: cancelled.id, expectedRevision: cancelled.revision, now })),
      ).toMatchObject({ _tag: "PersonalJob.InvalidStateError", action: "start" })
      expect(
        yield* Effect.flip(jobs.cancel({ jobID: cancelled.id, expectedRevision: resumed.revision })),
      ).toMatchObject({ _tag: "PersonalJob.StaleRevisionError", actualRevision: cancelled.revision })

      const eachRun = yield* jobs.create({
        ...input("job-each-run", now),
        approvalPolicy: PersonalJob.ApprovalPolicy.make({ mode: "user_each_run", rationale: "approve every run" }),
      })
      const eachRunApproved = yield* jobs.approve({ jobID: eachRun.id, expectedRevision: eachRun.revision })
      const eachRunStarted = yield* jobs.start({ jobID: eachRun.id, expectedRevision: eachRunApproved.revision, now })
      expect(eachRunStarted.approvalState).toBe("pending")
      const eachRunPaused = yield* jobs.pause({ jobID: eachRun.id, expectedRevision: eachRunStarted.revision })
      const eachRunResumed = yield* jobs.resume({ jobID: eachRun.id, expectedRevision: eachRunPaused.revision })
      expect(eachRunResumed.status).toBe("awaiting_approval")
      expect(
        yield* Effect.flip(jobs.start({ jobID: eachRun.id, expectedRevision: eachRunResumed.revision, now })),
      ).toMatchObject({ _tag: "PersonalJob.ApprovalError", action: "start" })
    }),
  )

  it.effect("heartbeats the execution fence and safely requeues an abandoned worker", () =>
    Effect.gen(function* () {
      yield* setup
      const jobs = yield* PersonalJobV2.Service
      const now = Date.now()
      const created = yield* jobs.create(input("job-recovery", now))
      const running = yield* jobs.start({ jobID: created.id, expectedRevision: created.revision, now })
      expect(running.execution?.leaseID).toMatch(/^pje_/)

      const heartbeat = yield* jobs.heartbeat({
        jobID: running.id,
        expectedRevision: running.revision,
        now: now + 1_000,
      })
      expect(heartbeat.revision).toBe(running.revision + 1)
      expect(heartbeat.occurrence).toEqual(running.occurrence)
      expect(DateTime.toEpochMillis(heartbeat.execution!.heartbeatAt)).toBe(now + 1_000)

      expect(
        yield* jobs.recover({
          now: now + 62_000,
          staleAfterMs: 60_000,
          sessionID,
        }),
      ).toBe(1)
      const recovered = yield* jobs.get(created.id)
      expect(recovered.status).toBe("queued")
      expect(recovered.execution).toBeUndefined()
      expect(recovered.occurrence).toEqual(running.occurrence)
      expect(recovered.lastError).toContain("重新排队")
    }),
  )

  it.effect("advances a recurring schedule only through durable tick", () =>
    Effect.gen(function* () {
      yield* setup
      const jobs = yield* PersonalJobV2.Service
      const now = Date.now()
      const created = yield* jobs.create(input("job-recurring", now, true))
      const running = yield* jobs.start({ jobID: created.id, expectedRevision: created.revision, now })
      const completed = yield* jobs.recordResult({
        jobID: running.id,
        expectedRevision: running.revision,
        result: result(),
      })

      expect(completed.status).toBe("completed")
      expect(yield* jobs.tick({ now: now + 2_000 })).toBe(1)
      const rolled = yield* jobs.get(created.id)
      expect(rolled.status).toBe("completed")
      expect(rolled.result).toEqual(completed.result)
      const nextSlot = DateTime.toEpochMillis(rolled.schedule.nextRunAt)
      expect(nextSlot).toBeGreaterThan(now + 2_000)
      expect(yield* jobs.tick({ now: nextSlot, sessionID })).toBe(1)
      const queued = yield* jobs.get(created.id)
      expect(queued.status).toBe("queued")
      expect(running.occurrence?.messageID).toBeDefined()
      expect(queued.occurrence?.messageID).toBeDefined()
      expect(queued.occurrence?.messageID).not.toBe(running.occurrence?.messageID)
      const nextRun = yield* jobs.start({ jobID: queued.id, expectedRevision: queued.revision, now: nextSlot })
      expect(nextRun.occurrence).toEqual(queued.occurrence)
      expect(DateTime.toEpochMillis(queued.schedule.nextRunAt)).toBeGreaterThan(nextSlot)

      const cancelled = yield* jobs.create(input("job-recurring-cancel", now, true))
      const cancelledJob = yield* jobs.cancel({
        jobID: cancelled.id,
        expectedRevision: cancelled.revision,
        reason: "test",
      })
      expect(cancelledJob.status).toBe("cancelled")
      yield* jobs.tick({ now: now + 2_000 })
      expect((yield* jobs.get(cancelled.id)).status).toBe("cancelled")
    }),
  )

  test("recover limit one passes an unavailable original result and revisits it after the read recovers", () => {
    let unavailableSession: SessionV2.ID | undefined
    const runs = Layer.mock(DurableRun.Service, {
      list: (request) =>
        unavailableSession !== undefined && request?.sessionID === unavailableSession
          ? Effect.die(new Error("Fixture original-result read unavailable"))
          : Effect.succeed([]),
    })
    return Effect.gen(function* () {
      const jobs = yield* PersonalJobV2.Service
      const now = Date.now()
      const staleAfterMs = 60_000
      const startedAt = now - staleAfterMs - 1_000
      const seed = (label: string) =>
        Effect.gen(function* () {
          const fixtureSession = SessionV2.ID.make(`ses_personal_job_recovery_page_${label}_${testRun}`)
          yield* setupSession(fixtureSession)
          const created = yield* jobs.create(input(`recovery-page-${label}`, startedAt, false, fixtureSession))
          return yield* jobs.start({ jobID: created.id, expectedRevision: created.revision, now: startedAt })
        })
      const first = yield* seed("a")
      const second = yield* seed("b")
      const [blocked, ready] = first.id < second.id ? [first, second] : [second, first]
      unavailableSession = blocked.sessionID

      const selection = { now, limit: 1, staleAfterMs }
      expect(yield* jobs.recover(selection)).toBe(0)
      expect(yield* jobs.recover({ ...selection, sessionID: blocked.sessionID })).toBe(0)
      expect(yield* jobs.recover(selection)).toBe(1)
      expect(yield* jobs.get(blocked.id)).toEqual(blocked)
      expect(yield* jobs.get(ready.id)).toMatchObject({
        status: "queued",
        occurrence: ready.occurrence,
        budget: ready.budget,
        revision: ready.revision + 1,
      })

      unavailableSession = undefined
      expect(yield* jobs.recover(selection)).toBe(1)
      expect(yield* jobs.get(blocked.id)).toMatchObject({
        status: "queued",
        occurrence: blocked.occurrence,
        budget: blocked.budget,
        revision: blocked.revision + 1,
      })
      expect(yield* jobs.recover(selection)).toBe(0)
    }).pipe(Effect.provide(AppNodeBuilder.build(testNodes, [[DurableRun.node, runs]])), Effect.runPromise)
  })

  withRuns.effect("holds an uncertain original dispatch without consuming another job attempt or allowing Resume", () =>
    Effect.gen(function* () {
      const jobs = yield* PersonalJobV2.Service
      const runs = yield* DurableRun.Service
      const ownerSessionID = SessionV2.ID.make(`ses_personal_job_dispatch_hold_${testRun}`)
      yield* setupSession(ownerSessionID)
      const now = Date.now()
      const startedAt = now - 65_000
      const created = yield* jobs.create({
        ...input("dispatch-hold", startedAt, true, ownerSessionID),
        budget: PersonalJob.BudgetLimits.make({ ...budget, maxAttempts: 1 }),
        notificationPolicy: PersonalJob.NotificationPolicy.make({ mode: "in_app", events: ["paused"] }),
      })
      const original = yield* jobs.start({ jobID: created.id, expectedRevision: created.revision, now: startedAt })
      if (!original.occurrence) throw new Error("Fixture task must have its durable occurrence")
      const opened = yield* runs.create({
        sessionID: ownerSessionID,
        initiator: "recovery",
        authority: "automatic",
        riskTier: "L0",
        reasonSummary: "Synthetic original request",
        budget: AgentRuntime.Budget.make({
          ...budget, maxTokens: 10_000, attemptsUsed: 0, durationMsUsed: 0, costMicrosUsed: 0, tokensUsed: 0,
        }),
        traceID: `trace_${ownerSessionID}`,
        visibility: "details",
        admission: AgentRuntime.SessionRunAdmission.make({
          version: 1, owner: "session-runner", credentialIDs: null, billing: null,
          personalJob: { jobID: original.id, occurrence: original.occurrence },
        }),
      }, { exclusiveSession: true, initialLease: { ownerID: "lost-fixture", ttlMs: 30_000 } })
      const { run, lease } = opened
      if (!lease) throw new Error("Fixture runner must have its first lease")
      const execution = { leaseID: lease.id, ownerID: lease.ownerID, attempt: 1 }
      yield* runs.transition({ runID: run.id, to: "preflight", reason: "scope inspected" })
      yield* runs.transition({ runID: run.id, to: "queued", reason: "ready" })
      yield* runs.transition({ runID: run.id, to: "running", reason: "first attempt" })
      yield* runs.beginAttempt({
        runID: run.id,
        execution: { ...execution, attempt: 0 },
        usageBaseline: AgentRuntime.RunUsageBaseline.make({ costMicros: 0, tokens: 0 }),
      })
      const digest = "a".repeat(64)
      const state = SessionCheckpoint.withRequestDispatch(undefined, {
        sessionID: ownerSessionID,
        turn: {
          turnStep: 1, requestDigest: digest, contextDigest: digest, toolSetRevision: digest,
          routeConfigRevision: digest, compilerRevision: "fixture",
        },
        dispatch: { version: 1, requestEventID: "evt_original_request", requestDigest: digest, turnStep: 1, attempt: 1,
          providerAttempt: 1, phase: "dispatching" },
      })
      yield* runs.checkpoint({ runID: run.id, state, execution })
      const originalEvidence = yield* runs.load(run.id)

      expect(yield* jobs.recover({ now, sessionID: ownerSessionID })).toBe(1)
      const held = yield* jobs.get(original.id)
      expect(held).toMatchObject({
        status: "paused", lastError: personalJobRecoveryPending, occurrence: original.occurrence,
        budget: original.budget, revision: original.revision + 1,
      })
      expect(held.result).toEqual(original.result)
      expect(held.execution).toBeUndefined()
      expect(held.notifications).toEqual([expect.objectContaining({ kind: "paused", body: personalJobRecoveryPending })])
      expect(yield* runs.load(run.id)).toEqual(originalEvidence)
      expect(yield* jobs.recover({ now, sessionID: ownerSessionID })).toBe(0)
      expect(yield* jobs.tick({ now, sessionID: ownerSessionID })).toBe(0)

      const refused = yield* Effect.flip(jobs.resume({ jobID: held.id, expectedRevision: held.revision }))
      expect(refused.message).toBe(personalJobRecoveryPending)
      expect(yield* jobs.get(held.id)).toEqual(held)
    }),
  )

  it.effect("ticks due recurring jobs beyond an earlier non-recurring queue entry", () =>
    Effect.gen(function* () {
      yield* setupSession(isolatedSessionID)
      const jobs = yield* PersonalJobV2.Service
      const now = Date.now()
      const queued = yield* jobs.create(input("job-tick-queued", now, false, isolatedSessionID))
      const recurring = yield* jobs.create(input("job-tick-recurring", now, true, isolatedSessionID))
      const running = yield* jobs.start({ jobID: recurring.id, expectedRevision: recurring.revision, now })
      const completed = yield* jobs.recordResult({
        jobID: recurring.id,
        expectedRevision: running.revision,
        result: result(),
      })

      expect(queued.status).toBe("queued")
      expect(completed.status).toBe("completed")
      expect(yield* jobs.tick({ sessionID: isolatedSessionID, now, limit: 1 })).toBe(1)
      expect((yield* jobs.get(recurring.id)).status).toBe("completed")
    }),
  )

  it.effect("does not repeat a consumed recurring slot and dispatches the next slot exactly once", () =>
    Effect.gen(function* () {
      yield* setupSession(dispatchSessionID)
      const jobs = yield* PersonalJobV2.Service
      const now = Date.now()
      const created = yield* jobs.create(input("job-dispatch-recurring", now, true, dispatchSessionID))
      const firstRun = yield* jobs.start({ jobID: created.id, expectedRevision: created.revision, now })
      const firstResult = yield* jobs.recordResult({
        jobID: firstRun.id,
        expectedRevision: firstRun.revision,
        result: result(),
      })

      const dispatch = (at: number) =>
        dispatchDueWith(
          {
            jobs,
            execute: ({ jobID, expectedRevision }) =>
              Effect.gen(function* () {
                const running = yield* jobs.start({ jobID, expectedRevision, now: at })
                return yield* jobs.recordResult({ jobID, expectedRevision: running.revision, result: result() })
              }),
          },
          { now: at, limit: 1, sessionID: dispatchSessionID },
        )
      expect(yield* dispatch(now + 2_000)).toMatchObject({ advanced: 1, attempted: 0, completed: 0 })
      const rolled = yield* jobs.get(created.id)
      expect(rolled).toMatchObject({
        status: "completed",
        result: firstResult.result,
        occurrence: firstResult.occurrence,
        budget: firstResult.budget,
      })
      const due = DateTime.toEpochMillis(rolled.schedule.nextRunAt)
      expect(yield* dispatch(due - 1)).toMatchObject({ advanced: 0, attempted: 0, completed: 0 })
      expect(yield* dispatch(due)).toMatchObject({ advanced: 1, attempted: 1, completed: 1, failed: 0, skipped: 0 })
      const completed = yield* jobs.get(created.id)
      expect(completed.status).toBe("completed")
      expect(completed.budget.attemptsUsed).toBe(2)
      expect(completed.occurrence?.messageID).not.toBe(firstResult.occurrence?.messageID)
      expect(yield* dispatch(due + 1_000)).toMatchObject({ advanced: 0, attempted: 0, completed: 0 })
    }),
  )

  it.effect("allows only an explicit manual run to start before its saved schedule", () =>
    Effect.gen(function* () {
      yield* setup
      const jobs = yield* PersonalJobV2.Service
      const now = Date.now()
      const future = yield* jobs.create({
        ...input("job-run-now", now),
        schedule: PersonalJob.Schedule.make({
          kind: "once",
          label: "later",
          nextRunAt: DateTime.makeUnsafe(now + 60_000),
          timezone: "UTC",
        }),
      })

      expect(
        yield* Effect.flip(jobs.start({ jobID: future.id, expectedRevision: future.revision, now })),
      ).toMatchObject({ _tag: "PersonalJob.ScheduleNotDueError" })

      const running = yield* jobs.start({
        jobID: future.id,
        expectedRevision: future.revision,
        now,
        allowEarly: true,
      })
      expect(running.status).toBe("running")
      expect(DateTime.toEpochMillis(running.schedule.nextRunAt)).toBe(now)
    }),
  )

  it.effect("preserves the waiting calendar slot after an early manual recurring run", () =>
    Effect.gen(function* () {
      const ownerSession = SessionV2.ID.make(`ses_personal_job_early_recurring_${testRun}`)
      yield* setupSession(ownerSession)
      const jobs = yield* PersonalJobV2.Service
      const now = Date.UTC(2026, 10, 27, 8)
      const due = Date.UTC(2026, 10, 27, 9)
      const submitted = input("early-recurring", now, true, ownerSession)
      const created = yield* jobs.create({
        ...submitted,
        schedule: {
          ...submitted.schedule,
          cron: ScheduledPrompt.Cron.make("0 9 * * *"),
          nextRunAt: DateTime.makeUnsafe(due),
        },
      })
      const running = yield* jobs.start({ jobID: created.id, expectedRevision: created.revision, now, allowEarly: true })
      const completed = yield* jobs.recordResult({ jobID: running.id, expectedRevision: running.revision, result: result() })
      expect(yield* jobs.tick({ now: due - 1, sessionID: ownerSession })).toBe(0)
      expect(yield* jobs.get(created.id)).toEqual(completed)
      expect(yield* jobs.tick({ now: due, sessionID: ownerSession })).toBe(1)
      const queued = yield* jobs.get(created.id)
      expect(queued.status).toBe("queued")
      expect(queued.occurrence?.messageID).not.toBe(completed.occurrence?.messageID)
      expect(DateTime.toEpochMillis(queued.schedule.nextRunAt)).toBe(Date.UTC(2026, 10, 28, 9))
    }),
  )

  it.effect("stops an exhausted recurring job instead of leaving it permanently queued", () =>
    Effect.gen(function* () {
      yield* setup
      const jobs = yield* PersonalJobV2.Service
      const now = Date.now()
      const created = yield* jobs.create({
        ...input("job-recurring-budget-stop", now, true),
        budget: PersonalJob.BudgetLimits.make({ maxAttempts: 1, maxDurationMs: 60_000, maxCostMicros: 0 }),
        notificationPolicy: PersonalJob.NotificationPolicy.make({ mode: "in_app", events: ["budget_exhausted"] }),
      })
      const running = yield* jobs.start({ jobID: created.id, expectedRevision: created.revision, now })
      const zeroCostResult = {
        status: "completed" as const,
        summary: "Completed without billable usage.",
        artifactRefs: [],
        usage: { durationMs: 10, costMicros: 0 },
      }
      const digest = canonicalHash(zeroCostResult)
      if (!digest) throw new Error("zero-cost result must be canonical")
      const completed = yield* jobs.recordResult({
        jobID: running.id,
        expectedRevision: running.revision,
        result: { ...zeroCostResult, digest },
      })

      expect(yield* jobs.tick({ now: now + 2_000, sessionID })).toBe(1)
      const stopped = yield* jobs.get(completed.id)
      expect(stopped.status).toBe("cancelled")
      expect(stopped.lastError).toContain("预算已用尽")
      expect(stopped.notifications.map((item) => item.kind)).toEqual(["budget_exhausted"])
    }),
  )

  it.effect("advances a monthly job and rejects an impossible new recurrence without writing a job", () =>
    Effect.gen(function* () {
      const ownerSession = SessionV2.ID.make(`ses_personal_job_monthly_${testRun}`)
      yield* setupSession(ownerSession)
      const jobs = yield* PersonalJobV2.Service
      const now = Date.UTC(2026, 10, 27, 8)
      const submitted = input("monthly-possible", now, true, ownerSession)
      const monthly = yield* jobs.create({
        ...submitted,
        schedule: { ...submitted.schedule, cron: ScheduledPrompt.Cron.make("0 9 15 * *") },
      })
      const started = yield* jobs.start({ jobID: monthly.id, expectedRevision: monthly.revision, now })
      yield* jobs.recordResult({ jobID: started.id, expectedRevision: started.revision, result: result() })
      expect(yield* jobs.tick({ now, sessionID: ownerSession })).toBe(1)
      const advanced = yield* jobs.get(monthly.id)
      expect(advanced.status).toBe("completed")
      expect(DateTime.toEpochMillis(advanced.schedule.nextRunAt)).toBe(Date.UTC(2026, 11, 15, 9))

      const impossible = input("monthly-impossible", now, true, ownerSession)
      expect(
        yield* Effect.flip(jobs.create({
          ...impossible,
          schedule: { ...impossible.schedule, cron: ScheduledPrompt.Cron.make("0 0 31 2 *") },
        })),
      ).toMatchObject({ _tag: "PersonalJob.InvalidInputError" })
      expect((yield* jobs.list({ sessionID: ownerSession })).map((job) => job.id)).toEqual([monthly.id])
    }),
  )

  it.effect("stops only a legacy impossible recurrence and still admits another due job for the owner", () =>
    Effect.gen(function* () {
      const ownerSession = SessionV2.ID.make(`ses_personal_job_legacy_cron_${testRun}`)
      const unrelatedSession = SessionV2.ID.make(`ses_personal_job_other_cron_${testRun}`)
      yield* setupSession(ownerSession)
      yield* setupSession(unrelatedSession)
      const jobs = yield* PersonalJobV2.Service
      const events = yield* EventV2.Service
      const now = Date.UTC(2026, 10, 27, 8)
      const created = yield* jobs.create(input("downgraded-calendar", now, true, ownerSession))
      const started = yield* jobs.start({ jobID: created.id, expectedRevision: created.revision, now })
      const completed = yield* jobs.recordResult({ jobID: started.id, expectedRevision: started.revision, result: result() })
      const legacy = {
        ...completed,
        schedule: { ...completed.schedule, cron: ScheduledPrompt.Cron.make("0 0 31 2 *") },
        revision: completed.revision + 1,
      }
      yield* events.publish(PersonalJob.Event.Changed, {
        jobID: legacy.id,
        job: legacy,
        reason: "Legacy unmet calendar fixture",
        changedAt: legacy.time.updated,
      })
      const ready = yield* jobs.create(input("same-owner-after-calendar-stop", now, false, ownerSession))
      const unrelated = yield* jobs.create(input("unrelated-after-calendar-stop", now, false, unrelatedSession))

      const dispatch = yield* dispatchDueWith(
        { jobs, execute: (request) => jobs.start({ ...request, now }) },
        { now, sessionID: ownerSession, limit: 1 },
      )
      expect(dispatch).toMatchObject({ advanced: 1, attempted: 1, skipped: 0 })
      const stopped = yield* jobs.get(legacy.id)
      expect(stopped.status).toBe("cancelled")
      expect(stopped.revision).toBe(legacy.revision + 1)
      expect(stopped.result).toEqual(completed.result)
      expect(stopped.time.finished).toEqual(completed.time.finished)
      expect(stopped.occurrence).toEqual(completed.occurrence)
      expect(stopped.lastError).toContain("无法计算下一次运行")
      expect(stopped.notifications.map((item) => item.kind)).toEqual(["completed", "failed"])
      expect((yield* jobs.get(ready.id)).status).toBe("running")
      expect(yield* jobs.get(unrelated.id)).toEqual(unrelated)
      expect(yield* jobs.tick({ now: now + 2_000, sessionID: ownerSession })).toBe(0)
      expect(yield* jobs.get(legacy.id)).toEqual(stopped)
    }),
  )

  it.effect("enforces credential scope, quiet hours, per-job budget, and retention", () =>
    Effect.gen(function* () {
      yield* setup
      const jobs = yield* PersonalJobV2.Service
      const now = Date.now()

      const missingCredential = yield* Effect.flip(
        jobs.create({
          ...input("job-missing-credential", now),
          credentialIDs: [Credential.ID.make("cred_missing_personal_job")],
        }),
      )
      expect(missingCredential).toMatchObject({ _tag: "PersonalJob.CredentialScopeError" })

      const quietNow = Date.UTC(2026, 0, 15, 12, 0)
      const quietJob = yield* jobs.create({
        ...input("job-quiet-hours", quietNow),
        quietHours: PersonalJob.QuietHours.make({ timezone: "UTC", startMinute: 0, endMinute: 1_439 }),
        notificationPolicy: PersonalJob.NotificationPolicy.make({ mode: "in_app", events: ["started"] }),
      })
      const quietStarted = yield* jobs.start({ jobID: quietJob.id, expectedRevision: quietJob.revision, now: quietNow })
      expect(DateTime.toEpochMillis(quietStarted.notifications[0].availableAt)).toBeGreaterThan(quietNow)

      const budgetJob = yield* jobs.create({
        ...input("job-budget", now),
        budget: PersonalJob.BudgetLimits.make({ maxAttempts: 1, maxDurationMs: 1_000, maxCostMicros: 10 }),
      })
      const budgetRunning = yield* jobs.start({ jobID: budgetJob.id, expectedRevision: budgetJob.revision, now })
      const invalidUsage = result()
      const invalidUsagePayload = { ...invalidUsage, usage: { durationMs: -1, costMicros: 1 } }
      const invalidUsageDigest = canonicalHash({
        status: invalidUsagePayload.status,
        summary: invalidUsagePayload.summary,
        artifactRefs: [...invalidUsagePayload.artifactRefs],
        usage: invalidUsagePayload.usage,
      })
      if (!invalidUsageDigest) throw new Error("invalid usage test result must be canonical")
      const invalidUsageError = yield* Effect.flip(
        jobs.recordResult({
          jobID: budgetRunning.id,
          expectedRevision: budgetRunning.revision,
          result: { ...invalidUsagePayload, digest: invalidUsageDigest },
        }),
      )
      expect(invalidUsageError).toMatchObject({ _tag: "PersonalJob.InvalidInputError" })
      const exhausted = yield* Effect.flip(
        jobs.recordResult({ jobID: budgetRunning.id, expectedRevision: budgetRunning.revision, result: result() }),
      )
      expect(exhausted).toMatchObject({ _tag: "PersonalJob.BudgetExhaustedError", jobID: budgetJob.id })

      const failedOverBudget = {
        status: "failed" as const,
        summary: "Provider reported a final charge above the estimate.",
        artifactRefs: [],
        usage: { durationMs: 1, costMicros: 11 },
      }
      const failedOverBudgetDigest = canonicalHash(failedOverBudget)
      if (!failedOverBudgetDigest) throw new Error("over-budget failure result must be canonical")
      const settledOverBudget = yield* jobs.recordResult({
        jobID: budgetRunning.id,
        expectedRevision: budgetRunning.revision,
        result: { ...failedOverBudget, digest: failedOverBudgetDigest },
      })
      expect(settledOverBudget.status).toBe("failed")
      expect(settledOverBudget.execution).toBeUndefined()
      expect(settledOverBudget.budget.costMicrosUsed).toBe(11)

      expect(yield* Effect.flip(jobs.tick({ now, limit: 0 }))).toMatchObject({
        _tag: "PersonalJob.InvalidInputError",
      })

      const retentionBase = Date.now()
      const retained = yield* jobs.create({
        ...input("job-retention", retentionBase),
        retainUntil: DateTime.makeUnsafe(retentionBase + 60_000),
      })
      const cancelled = yield* jobs.cancel({ jobID: retained.id, expectedRevision: retained.revision, reason: "test" })
      const retentionError = yield* Effect.flip(
        jobs.delete({ jobID: retained.id, expectedRevision: cancelled.revision, now: retentionBase }),
      )
      expect(retentionError).toMatchObject({ _tag: "PersonalJob.RetentionActiveError", jobID: retained.id })
    }),
  )

  it.effect("decodes legacy jobs without inventing an occurrence and refuses an unidentified retry", () =>
    Effect.gen(function* () {
      expect(PersonalJob.ID).toBe(PersonalJobInput.ID)
      expect(PersonalJob.Occurrence).toBe(PersonalJobInput.Occurrence)
      expect(PersonalJob.Digest).toBe(PersonalJobInput.Digest)
      const oldAdmission = { version: 1 as const, owner: "session-runner" as const, credentialIDs: null, billing: null }
      const admissionWire = Schema.encodeSync(AgentRuntime.SessionRunAdmission)({
        ...oldAdmission,
        personalJob: undefined,
      })
      expect(Object.hasOwn(admissionWire, "personalJob")).toBe(false)
      expect(Schema.decodeUnknownSync(AgentRuntime.SessionRunAdmission)(admissionWire)).toEqual(oldAdmission)
      const ownerSessionID = SessionV2.ID.make(`ses_personal_job_legacy_${testRun}`)
      yield* setupSession(ownerSessionID)
      const jobs = yield* PersonalJobV2.Service
      const events = yield* EventV2.Service
      const now = Date.now()
      const created = yield* jobs.create(input("legacy-occurrence", now, false, ownerSessionID))
      const wire = Schema.encodeSync(PersonalJob.Info)({ ...created, occurrence: undefined })
      expect(Object.hasOwn(wire, "occurrence")).toBe(false)
      expect(Schema.decodeUnknownSync(PersonalJob.Info)(wire).occurrence).toBeUndefined()
      const legacy: PersonalJob.Info = {
        ...created,
        status: "running",
        revision: created.revision + 1,
        budget: { ...created.budget, attemptsUsed: 1 },
        execution: { leaseID: "legacy-execution", heartbeatAt: DateTime.makeUnsafe(now - 62_000) },
        time: { ...created.time, started: DateTime.makeUnsafe(now - 62_000) },
      }
      yield* events.publish(PersonalJob.Event.Changed, {
        jobID: created.id,
        job: legacy,
        reason: "start",
        changedAt: legacy.time.updated,
      })
      expect(yield* jobs.recover({ sessionID: ownerSessionID, now })).toBe(1)
      const queued = yield* jobs.get(created.id)
      const error = yield* Effect.flip(jobs.start({ jobID: queued.id, expectedRevision: queued.revision, now }))
      expect(error).toMatchObject({ _tag: "PersonalJob.InvalidInputError" })
      expect(yield* jobs.get(created.id)).toEqual(queued)
    }),
  )

  for (const change of ["message", "digest", "drop", "prompt"] as const) {
    it.effect(`rejects occurrence ${change} drift while replaying the original job`, () =>
      Effect.gen(function* () {
        const ownerSessionID = SessionV2.ID.make(`ses_personal_job_corrupt_${change}_${testRun}`)
        yield* setupSession(ownerSessionID)
        const jobs = yield* PersonalJobV2.Service
        const events = yield* EventV2.Service
        const created = yield* jobs.create(input(`corrupt-${change}`, Date.now(), false, ownerSessionID))
        const running = yield* jobs.start({ jobID: created.id, expectedRevision: created.revision })
        if (!running.occurrence) return yield* Effect.die("Original occurrence missing")
        const prompt = change === "prompt" ? PersonalJob.Prompt.make("Different task") : running.prompt
        const messageID =
          change === "message" ? SessionMessage.ID.make("msg_wrong_occurrence") : running.occurrence.messageID
        const digest =
          change === "digest"
            ? "0".repeat(64)
            : canonicalHash({
                version: 1,
                jobID: running.id,
                sessionID: running.sessionID,
                prompt,
                messageID,
              })
        if (!digest) return yield* Effect.die("Fixture binding is not canonical")
        const corrupt: PersonalJob.Info = {
          ...running,
          revision: running.revision + 1,
          prompt,
          occurrence: change === "drop" ? undefined : { version: 1, messageID, digest },
        }
        yield* events.publish(PersonalJob.Event.Changed, {
          jobID: running.id,
          job: corrupt,
          reason: "heartbeat",
          changedAt: corrupt.time.updated,
        })
        const { db } = yield* Database.Service
        const before = yield* db.select().from(EventTable).where(eq(EventTable.aggregate_id, running.id)).all()
        expect(yield* Effect.flip(jobs.get(running.id))).toMatchObject({ _tag: "PersonalJob.CorruptHistoryError" })
        expect(yield* db.select().from(EventTable).where(eq(EventTable.aggregate_id, running.id)).all()).toEqual(before)
        return yield* Effect.void
      }),
    )
  }
})
