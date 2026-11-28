import { describe, expect } from "bun:test"
import { and, eq } from "drizzle-orm"
import { DateTime, Deferred, Effect, Fiber, FileSystem, Layer, LayerMap, Schedule } from "effect"
import { PromptInput } from "@arforge-ai/schema/prompt-input"
import { SessionMessage } from "@arforge-ai/schema/session-message"
import { AgentV2 } from "@arforge-ai/core/agent"
import { Database } from "@arforge-ai/core/database/database"
import { AppNodeBuilder } from "@arforge-ai/core/effect/app-node-builder"
import { LayerNodePlatform } from "@arforge-ai/core/effect/app-node-platform"
import { LayerNode } from "@arforge-ai/core/effect/layer-node"
import { EventV2 } from "@arforge-ai/core/event"
import type { Location } from "@arforge-ai/core/location"
import { LocationServiceMap } from "@arforge-ai/core/location-service-map"
import type { LocationServices } from "../src/location-services"
import { Project } from "@arforge-ai/core/project"
import { ProjectTable } from "@arforge-ai/core/project/sql"
import { AbsolutePath } from "@arforge-ai/core/schema"
import { ScheduledPromptV2 } from "@arforge-ai/core/scheduled-prompt"
import { SessionV2 } from "@arforge-ai/core/session"
import { SessionExecution } from "@arforge-ai/core/session/execution"
import { SessionProjector } from "@arforge-ai/core/session/projector"
import { SessionInputTable, ScheduledPromptTable, SessionTable } from "@arforge-ai/core/session/sql"
import { SessionStore } from "@arforge-ai/core/session/store"
import { testEffect } from "./lib/effect"

const active = new Set<SessionV2.ID>()
let failActiveOnce = false
let beforeActive: Effect.Effect<void> | undefined
const execution = Layer.succeed(
  SessionExecution.Service,
  SessionExecution.Service.of({
    exclusive: () => Effect.die(new Error("Exclusive execution is not part of this fixture")),
    active: Effect.suspend(() => {
      const before = beforeActive
      beforeActive = undefined
      return (before ?? Effect.void).pipe(Effect.andThen(Effect.sync(() => {
        if (failActiveOnce) {
          failActiveOnce = false
          throw new Error("fixture stopped one scheduler tick after it claimed a row")
        }
        return new Set(active)
      })))
    }),
    resume: () => Effect.void,
    resumeWith: () => Effect.void,
    interrupt: () => Effect.void,
    wake: () => Effect.void,
    wakeAndWait: () => Effect.void,
  }),
)
const recordingLocations = Layer.effect(
  LocationServiceMap.Service,
  Effect.gen(function* () {
    // Use the existing recording-only Location shape without a provider runner.
    const map = yield* LayerMap.make((_ref: Location.Ref) => AgentV2.locationLayer)
    return map as unknown as LayerMap.LayerMap<Location.Ref, LocationServices>
  }),
)
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      LayerNodePlatform.filesystem,
      Database.node,
      EventV2.node,
      SessionProjector.node,
      SessionStore.node,
      SessionV2.node,
      ScheduledPromptV2.node,
    ]),
    [[SessionExecution.node, execution], [LocationServiceMap.node, recordingLocations]],
  ),
)
const sessionID = SessionV2.ID.make("ses_scheduled_prompt_test")

const setup = Effect.gen(function* () {
  const { db } = yield* Database.Service
  const fs = yield* FileSystem.FileSystem
  const directory = AbsolutePath.make(yield* fs.makeTempDirectoryScoped({ prefix: "arforge-scheduled-prompt-" }))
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
      slug: "scheduled",
      directory,
      title: "scheduled",
      version: "test",
    })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
})

const create = (durable = true) =>
  ScheduledPromptV2.Service.use((service) =>
    service.create({
      sessionID,
      name: ScheduledPromptV2.Name.make(durable ? "daily review" : "ephemeral review"),
      cron: ScheduledPromptV2.Cron.make("* * * * *"),
      prompt: ScheduledPromptV2.Prompt.make("Review the current implementation."),
      durable,
    }),
  )

describe("ScheduledPrompt", () => {
  it.live("previews without writing and persists the timezone used by a paused and resumed plan", () =>
    Effect.gen(function* () {
      yield* setup
      const service = yield* ScheduledPromptV2.Service
      const legacy = yield* create()
      expect(legacy.timezone).toBeUndefined()
      const cron = ScheduledPromptV2.Cron.make("15 9 * * *")
      const timezone = "America/New_York"
      const preview = yield* service.preview({ sessionID, cron, timezone })
      expect(preview.effectiveTimezone).toBe(timezone)
      expect((yield* service.list(sessionID)).map((item) => item.id)).toEqual([legacy.id])
      const invalid = yield* Effect.flip(service.preview({ sessionID, cron, timezone: "+01:00" }))
      expect(invalid._tag).toBe("ScheduledPrompt.InvalidTimezoneError")
      const zoneChanged = yield* service.update({
        sessionID,
        scheduleID: legacy.id,
        expectedRevision: legacy.revision,
        enabled: false,
        cron,
        timezone,
      })
      expect(zoneChanged.enabled).toBe(false)
      expect(zoneChanged.timezone).toBe(timezone)
      const next = DateTime.toEpochMillis(zoneChanged.time.nextRun!)
      expect(next).toBeGreaterThanOrEqual(DateTime.toEpochMillis(preview.matchedAt))
      expect(next - DateTime.toEpochMillis(preview.matchedAt)).toBeLessThan(30_000)
      const resumed = yield* service.update({
        sessionID,
        scheduleID: zoneChanged.id,
        expectedRevision: zoneChanged.revision,
        enabled: true,
      })
      expect(resumed.timezone).toBe(timezone)
      expect(DateTime.toEpochMillis(resumed.time.nextRun!)).toBe(next)
      const rejected = yield* Effect.flip(service.update({
        sessionID,
        scheduleID: resumed.id,
        expectedRevision: resumed.revision,
        timezone: "Mars/Olympus",
      }))
      expect(rejected._tag).toBe("ScheduledPrompt.InvalidTimezoneError")
      expect(yield* service.get({ sessionID, scheduleID: resumed.id })).toEqual(resumed)
    }),
  )

  it.live("continues automatic dispatch after a tick encounters a defect", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const service = yield* ScheduledPromptV2.Service
      const waitForStatus = (scheduleID: ScheduledPromptV2.ID, status: ScheduledPromptV2.Status) =>
        service.get({ sessionID, scheduleID }).pipe(
          Effect.repeat({ schedule: Schedule.spaced("20 millis"), until: (row) => row.status === status }),
          Effect.timeout("4 seconds"),
        )
      const first = yield* create()
      const makeDue = (id: ScheduledPromptV2.ID) => db
        .update(ScheduledPromptTable)
        .set({ next_run: Date.now() - 1_000 })
        .where(eq(ScheduledPromptTable.id, id))
        .run()
        .pipe(Effect.orDie)
      failActiveOnce = true
      yield* makeDue(first.id).pipe(
        Effect.andThen(waitForStatus(first.id, "failed")),
        Effect.ensuring(Effect.sync(() => { failActiveOnce = false })),
      )
      const failed = yield* db.select().from(ScheduledPromptTable)
        .where(eq(ScheduledPromptTable.id, first.id)).get().pipe(Effect.orDie)
      expect(failed).toMatchObject({
        status: "failed",
        revision: first.revision,
        lease_owner: null,
        lease_until: null,
        last_error: "Scheduled prompt dispatch failed",
      })

      const next = yield* create(false)
      yield* makeDue(next.id)
      expect((yield* waitForStatus(next.id, "completed")).status).toBe("completed")
      const inputs = yield* db.select().from(SessionInputTable)
        .where(eq(SessionInputTable.session_id, sessionID)).all().pipe(Effect.orDie)
      expect(inputs.map((input) => input.id)).toEqual([SessionMessage.ID.make(`msg_scheduled_${next.id}_1`)])

      const retried = yield* service.run({ sessionID, scheduleID: first.id, expectedRevision: first.revision })
      expect(retried).toMatchObject({ status: "completed", revision: first.revision + 1, lastError: "" })
      const retriedInputs = yield* db.select().from(SessionInputTable)
        .where(eq(SessionInputTable.session_id, sessionID)).all().pipe(Effect.orDie)
      expect(retriedInputs.map((input) => input.id).sort()).toEqual(
        [first, next].map((schedule) => SessionMessage.ID.make(`msg_scheduled_${schedule.id}_1`)).sort(),
      )
    }),
  )

  it.effect("settles the last recurring occurrence without attempting a run beyond the lifetime", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const service = yield* ScheduledPromptV2.Service
      const schedule = yield* service.create({
        sessionID,
        name: ScheduledPromptV2.Name.make("bounded recurrence"),
        cron: ScheduledPromptV2.Cron.make("* * * * *"),
        prompt: ScheduledPromptV2.Prompt.make("Review the isolated test project."),
        recurring: true,
      })
      const due = Math.floor(Date.now() / 60_000) * 60_000 + 20_000
      yield* db.update(ScheduledPromptTable)
        .set({ next_run: due, expires: due + 10_000 })
        .where(eq(ScheduledPromptTable.id, schedule.id)).run().pipe(Effect.orDie)

      yield* service.tick(due)
      const settled = yield* service.get({ sessionID, scheduleID: schedule.id })
      expect(settled.status).toBe("completed")
      expect(settled.revision).toBe(schedule.revision + 1)
      expect(settled.time.nextRun).toBeUndefined()
      expect(settled.time.lastRun && DateTime.toEpochMillis(settled.time.lastRun)).toBe(due)
      expect(settled.lastError).toBe("")
      yield* service.tick(due + 60_000)
      const inputs = yield* db.select().from(SessionInputTable)
        .where(eq(SessionInputTable.session_id, sessionID)).all().pipe(Effect.orDie)
      expect(inputs.map((input) => input.id)).toEqual([SessionMessage.ID.make(`msg_scheduled_${schedule.id}_1`)])
    }),
  )

  it.effect("keeps a replacement claim intact when an older attempt settles", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const service = yield* ScheduledPromptV2.Service
      const schedule = yield* create()
      const entered = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const readClaim = () => db.select().from(ScheduledPromptTable)
        .where(eq(ScheduledPromptTable.id, schedule.id)).get().pipe(Effect.orDie)
      const run = () => service.run({ sessionID, scheduleID: schedule.id, expectedRevision: schedule.revision })
      beforeActive = Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
      const first = yield* run().pipe(Effect.flip, Effect.forkScoped)
      yield* Deferred.await(entered)
      const original = yield* readClaim()
      expect(original?.status).toBe("running")
      expect(original?.lease_owner).toBeTruthy()

      // Persist elapsed time while the first driver is paused and exercise the existing recovery policy.
      const now = Date.now()
      yield* db.update(ScheduledPromptTable).set({ lease_until: now - 1 })
        .where(eq(ScheduledPromptTable.id, schedule.id)).run().pipe(Effect.orDie)
      yield* service.recover(now)
      const replacementEntered = yield* Deferred.make<void>()
      const replacementRelease = yield* Deferred.make<void>()
      beforeActive = Deferred.succeed(replacementEntered, undefined).pipe(Effect.andThen(Deferred.await(replacementRelease)))
      const replacement = yield* run().pipe(Effect.forkScoped)
      yield* Deferred.await(replacementEntered)
      const current = yield* readClaim()
      expect(current?.lease_owner).toBeTruthy()
      expect(current?.lease_owner).not.toBe(original?.lease_owner)

      yield* Deferred.succeed(release, undefined)
      expect(yield* Fiber.join(first)).toMatchObject({ _tag: "ScheduledPrompt.InvalidStateError", status: "running" })
      expect(yield* readClaim()).toEqual(current)
      yield* Deferred.succeed(replacementRelease, undefined)
      expect(yield* Fiber.join(replacement)).toMatchObject({ status: "completed", revision: schedule.revision + 1 })

      const inputs = yield* db.select().from(SessionInputTable)
        .where(eq(SessionInputTable.session_id, sessionID)).all().pipe(Effect.orDie)
      expect(inputs.map((input) => input.id)).toEqual([SessionMessage.ID.make(`msg_scheduled_${schedule.id}_1`)])
    }).pipe(Effect.ensuring(Effect.sync(() => { beforeActive = undefined }))),
  )

  it.effect("persists a bounded schedule and rejects stale revisions", () =>
    Effect.gen(function* () {
      yield* setup
      const service = yield* ScheduledPromptV2.Service
      const scheduled = yield* create()

      expect(scheduled.status).toBe("scheduled")
      expect(scheduled.revision).toBe(1)
      expect(yield* service.list(sessionID)).toEqual([scheduled])

      const updated = yield* service.update({
        sessionID,
        scheduleID: scheduled.id,
        expectedRevision: scheduled.revision,
        enabled: false,
      })
      expect(updated.enabled).toBe(false)
      expect(updated.revision).toBe(2)

      const stale = yield* Effect.flip(
        service.update({
          sessionID,
          scheduleID: scheduled.id,
          expectedRevision: 1,
          enabled: true,
        }),
      )
      expect(stale).toMatchObject({
        _tag: "ScheduledPrompt.StaleRevisionError",
        expectedRevision: 1,
        actualRevision: 2,
      })
    }),
  )

  it.effect("rejects run-missed before claiming a schedule and preserves its state", () =>
    Effect.gen(function* () {
      yield* setup
      const service = yield* ScheduledPromptV2.Service
      const scheduled = yield* create()

      const error = yield* Effect.flip(
        service.runMissed({
          sessionID,
          scheduleID: scheduled.id,
          expectedRevision: scheduled.revision,
        }),
      )
      expect(error).toMatchObject({
        _tag: "ScheduledPrompt.InvalidStateError",
        scheduleID: scheduled.id,
        status: "scheduled",
        action: "run missed",
      })

      const unchanged = yield* service.get({ sessionID, scheduleID: scheduled.id })
      expect(unchanged.status).toBe("scheduled")
      expect(unchanged.revision).toBe(scheduled.revision)
      expect(unchanged.lastError).toBe("")
    }),
  )

  it.effect("preserves ineligible schedules when an explicit run is rejected", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const service = yield* ScheduledPromptV2.Service
      const schedule = yield* create()
      const input = { sessionID, scheduleID: schedule.id, expectedRevision: schedule.revision }
      const target = eq(ScheduledPromptTable.id, schedule.id)
      const read = db.select().from(ScheduledPromptTable).where(target).get().pipe(Effect.orDie)
      for (const status of ["completed", "missed", "expired", "running"] as const) {
        yield* db.update(ScheduledPromptTable).set({
          status, enabled: status !== "expired", last_error: "Previous status information",
          lease_owner: status === "running" ? "another-worker" : null,
          lease_until: status === "running" ? Date.now() + 60_000 : null,
        }).where(target).run().pipe(Effect.orDie)
        const before = yield* read
        expect(yield* Effect.flip(service.run(input))).toMatchObject({
          _tag: "ScheduledPrompt.InvalidStateError", status,
        })
        expect(yield* read).toEqual(before)
      }
      yield* db.update(ScheduledPromptTable).set({
        status: "missed", enabled: false, lease_owner: null, lease_until: null,
      }).where(target).run().pipe(Effect.orDie)
      const paused = yield* read
      expect(yield* Effect.flip(service.runMissed(input))).toMatchObject({
        _tag: "ScheduledPrompt.InvalidStateError", status: "missed",
      })
      expect(yield* read).toEqual(paused)
      const admitted = yield* db.select().from(SessionInputTable)
        .where(eq(SessionInputTable.session_id, sessionID)).all().pipe(Effect.orDie)
      expect(admitted).toEqual([])
    }),
  )

  it.effect("recovers an expired lease as missed and admits a one-shot prompt exactly once", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const service = yield* ScheduledPromptV2.Service
      const scheduled = yield* create()
      const now = Date.now()
      yield* db
        .update(ScheduledPromptTable)
        .set({ status: "running", next_run: now - 1_000, lease_owner: "dead-process", lease_until: now - 1 })
        .where(eq(ScheduledPromptTable.id, scheduled.id))
        .run()
        .pipe(Effect.orDie)

      yield* service.recover(now)
      const missed = yield* service.get({ sessionID, scheduleID: scheduled.id })
      expect(missed.status).toBe("missed")

      const messageID = SessionMessage.ID.make(`msg_scheduled_${scheduled.id}_1`)
      yield* SessionV2.Service.use((sessions) =>
        sessions.prompt({
          id: messageID,
          sessionID,
          prompt: PromptInput.Prompt.make({ text: scheduled.prompt }),
          delivery: "queue",
        }),
      )
      const completed = yield* service.runMissed({
        sessionID,
        scheduleID: scheduled.id,
        expectedRevision: missed.revision,
      })
      expect(completed.status).toBe("completed")

      const inputs = yield* db
        .select()
        .from(SessionInputTable)
        .where(eq(SessionInputTable.session_id, sessionID))
        .all()
        .pipe(Effect.orDie)
      expect(inputs).toHaveLength(1)
      expect(inputs[0]?.id).toBe(messageID)
    }),
  )

  it.effect("restores a missed schedule when its session is busy", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const service = yield* ScheduledPromptV2.Service
      const scheduled = yield* create()
      yield* db
        .update(ScheduledPromptTable)
        .set({ status: "missed", next_run: Date.now() - 1 })
        .where(eq(ScheduledPromptTable.id, scheduled.id))
        .run()
        .pipe(Effect.orDie)
      active.add(sessionID)
      const error = yield* Effect.flip(
        service.runMissed({ sessionID, scheduleID: scheduled.id, expectedRevision: scheduled.revision }),
      ).pipe(Effect.ensuring(Effect.sync(() => active.delete(sessionID))))

      expect(error._tag).toBe("Session.BusyError")
      const restored = yield* service.get({ sessionID, scheduleID: scheduled.id })
      expect(restored.status).toBe("missed")
      expect(restored.lastError).toBe("Session.BusyError")
    }),
  )

  it.effect("removes non-durable schedules during startup recovery", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const service = yield* ScheduledPromptV2.Service
      const durable = yield* create(true)
      const ephemeral = yield* create(false)

      yield* service.recover()
      const rows = yield* db
        .select({ id: ScheduledPromptTable.id })
        .from(ScheduledPromptTable)
        .where(and(eq(ScheduledPromptTable.session_id, sessionID), eq(ScheduledPromptTable.durable, true)))
        .all()
        .pipe(Effect.orDie)
      expect(rows).toEqual([{ id: durable.id }])
      expect(yield* service.list(sessionID)).not.toContainEqual(expect.objectContaining({ id: ephemeral.id }))
    }),
  )

  it.live("expires plans only for the active owner and preserves non-durable plans created since hosted startup", () =>
    Effect.gen(function* () {
      yield* setup
      const { db } = yield* Database.Service
      const service = yield* ScheduledPromptV2.Service
      const cutoff = Date.now()
      const foreignOwner = { tenantID: "ten_scheduled_test", userID: "usr_scheduled_test" }
      const expired = yield* create()
      const ephemeral = yield* create(false)
      const change = (id: ScheduledPromptV2.ID, fields: Partial<typeof ScheduledPromptTable.$inferInsert>) =>
        db.update(ScheduledPromptTable).set(fields).where(eq(ScheduledPromptTable.id, id)).run().pipe(Effect.orDie)
      yield* change(expired.id, { tenant_id: foreignOwner.tenantID, owner_user_id: foreignOwner.userID, expires: cutoff - 1 })
      yield* change(ephemeral.id, { time_created: cutoff })
      yield* service.recover(cutoff, { preserveSchedulesCreatedSince: cutoff })
      yield* service.tick(cutoff)
      expect((yield* service.get({ sessionID, scheduleID: ephemeral.id })).status).toBe("scheduled")
      expect((yield* service.get({ sessionID, scheduleID: expired.id })).status).toBe("scheduled")
      yield* Database.principalContext(foreignOwner, service.tick(cutoff))
      expect((yield* service.get({ sessionID, scheduleID: expired.id })).status).toBe("expired")
    }),
  )
})
