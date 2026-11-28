import { describe, expect, test } from "bun:test"
import { Database } from "@arforge-ai/core/database/database"
import { IdentityTenantMemberTable, IdentityTenantTable, IdentityUserTable } from "@arforge-ai/core/identity/sql"
import { PersonalJobExecutor } from "@arforge-ai/core/personal-job-executor"
import { ScheduledPromptV2 } from "@arforge-ai/core/scheduled-prompt"
import { and, eq } from "drizzle-orm"
import { Effect, Layer, Option } from "effect"
import * as TestClock from "effect/testing/TestClock"
import { automationDispatchLayer } from "./personal-job-dispatcher"
import { UserAuth } from "./user-auth"

const usersMode: UserAuth.Info = {
  mode: " users ",
  secret: Option.none(),
  publicUrl: "http://localhost",
  emailWebhookUrl: Option.none(),
  emailWebhookToken: Option.none(),
  exposeTokens: "true",
  trustProxy: "false",
}

const result: PersonalJobExecutor.DispatchResult = {
  advanced: 0,
  recovered: 0,
  attempted: 0,
  completed: 0,
  failed: 0,
  skipped: 0,
}
const unexpected = () => Effect.die(new Error("Unexpected executor entry point"))

const scheduleLayer = (
  tick: ScheduledPromptV2.Interface["tick"],
  recover: ScheduledPromptV2.Interface["recover"],
) => Layer.succeed(ScheduledPromptV2.Service, {
  create: unexpected,
  preview: unexpected,
  list: unexpected,
  get: unexpected,
  update: unexpected,
  delete: unexpected,
  run: unexpected,
  runMissed: unexpected,
  tick,
  recover,
})

const executorLayer = (dispatchBackground: PersonalJobExecutor.Interface["dispatchBackground"]) =>
  Layer.succeed(PersonalJobExecutor.Service, {
    dispatchBackground,
    dispatchDue: unexpected,
    execute: unexpected,
    launch: unexpected,
    interrupt: unexpected,
  })

const tenantA = "ten_fixture_a"
const tenantB = "ten_fixture_b"
const activeIDs = Array.from({ length: 17 }, (_, index) => `usr_fixture_${String(index + 1).padStart(2, "0")}`)
const owner = activeIDs[0]
const suspendedDuringTick = activeIDs[1]

const seedMemberships = Effect.gen(function* () {
  const { db } = yield* Database.Service
  const records = [
    ...activeIDs.map((id) => ({ id, status: "active" as const, email_verified_at: 1 })),
    { id: "usr_fixture_disabled", status: "disabled" as const, email_verified_at: 1 },
    { id: "usr_fixture_unverified", status: "active" as const, email_verified_at: null },
    { id: "usr_fixture_suspended", status: "active" as const, email_verified_at: 1 },
  ]
  yield* db
    .insert(IdentityUserTable)
    .values(
      records.map((record) => ({
        ...record,
        email: `${record.id}@example.invalid`,
        normalized_email: `${record.id}@example.invalid`,
        password_hash: "fixture-not-a-password",
      })),
    )
    .run()
  yield* db
    .insert(IdentityTenantTable)
    .values(
      [tenantB, tenantA].map((id) => ({
        id,
        name: id,
        slug: id,
        created_by_user_id: owner,
      })),
    )
    .run()
  yield* db
    .insert(IdentityTenantMemberTable)
    .values([
      { tenant_id: tenantB, user_id: suspendedDuringTick },
      { tenant_id: tenantB, user_id: owner },
      ...activeIDs.toReversed().map((user_id) => ({ tenant_id: tenantA, user_id })),
      { tenant_id: tenantA, user_id: "usr_fixture_disabled" },
      { tenant_id: tenantA, user_id: "usr_fixture_unverified" },
      { tenant_id: tenantA, user_id: "usr_fixture_suspended", status: "suspended" as const },
    ])
    .run()
})

describe("personal job dispatcher", () => {
  test("pages exact verified memberships, rechecks a revoked membership, and continues after an owner fails", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* seedMemberships
        const { db } = yield* Database.Service
        const calls: Array<{ tenantID: string; userID: string; limit?: number }> = []
        const scheduled: (Database.Principal | undefined)[] = []
        const recovered: (Database.Principal | undefined)[] = []
        const schedules = scheduleLayer(
          () => Database.CurrentPrincipal.pipe(Effect.map((principal) => { scheduled.push(principal) })),
          () => Database.CurrentPrincipal.pipe(Effect.map((principal) => { recovered.push(principal) })),
        )
        let failFirstOwner = true
        const executor = executorLayer((input) =>
          Effect.gen(function* () {
            const principal = yield* Database.CurrentPrincipal
            if (!principal) return yield* Effect.die(new Error("Expected background principal"))
            calls.push({ ...principal, limit: input?.limit })
            if (failFirstOwner && principal.tenantID === tenantA && principal.userID === owner) {
              failFirstOwner = false
              yield* db
                .update(IdentityTenantMemberTable)
                .set({ status: "suspended" })
                .where(
                  and(
                    eq(IdentityTenantMemberTable.tenant_id, tenantA),
                    eq(IdentityTenantMemberTable.user_id, suspendedDuringTick),
                  ),
                )
                .run()
                .pipe(Effect.orDie)
              return yield* Effect.die(new Error("Fixture failure during the first dispatch"))
            }
            return result
          }),
        )
        const pair = (tenantID: string, userID: string) => ({ tenantID, userID, limit: 1 })
        const firstPage = [pair(tenantA, owner), ...activeIDs.slice(2, 16).map((id) => pair(tenantA, id))]
        const secondPage = [pair(tenantA, activeIDs[16]), pair(tenantB, owner), pair(tenantB, suspendedDuringTick)]
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* Layer.build(automationDispatchLayer.pipe(Layer.provide(Layer.merge(executor, schedules))))
            yield* TestClock.adjust(4_999)
            expect(calls).toEqual([])
            yield* TestClock.adjust(1)
            expect(calls.splice(0)).toEqual(firstPage)
            yield* TestClock.adjust("5 seconds")
            expect(calls.splice(0)).toEqual(secondPage)
            yield* TestClock.adjust("5 seconds")
            expect(calls.splice(0)).toEqual([...firstPage, pair(tenantA, activeIDs[16])])
            const owners = (items: typeof firstPage) => items.map(({ tenantID, userID }) => ({ tenantID, userID }))
            expect(recovered).toEqual(owners([...firstPage, ...secondPage]))
            expect(scheduled).toEqual(owners([...firstPage, ...secondPage, ...firstPage, pair(tenantA, activeIDs[16])]))
          }),
        )
        yield* TestClock.adjust("5 seconds")
        expect(calls).toEqual([])
      }).pipe(
        Effect.provide(
          Layer.mergeAll(Database.layerFromPath(":memory:"), UserAuth.Config.configLayer(usersMode), TestClock.layer()),
        ),
      ),
    )
  })

  test("dispatches only the private principal and interrupts the worker when its scope closes", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* seedMemberships
        const calls: Array<{ readonly owner: Database.Principal | undefined; readonly limit?: number }> = []
        let interrupted = false
        const executor = executorLayer((input) =>
          Effect.gen(function* () {
            calls.push({ owner: yield* Database.CurrentPrincipal, limit: input?.limit })
            return yield* Effect.never.pipe(
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  interrupted = true
                }),
              ),
            )
          }),
        )
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* Layer.build(automationDispatchLayer.pipe(Layer.provide(
              Layer.merge(executor, scheduleLayer(unexpected, unexpected)),
            )))
            yield* TestClock.adjust("5 seconds")
            expect(calls).toEqual([{ owner: Database.DefaultLocalPrincipal, limit: 8 }])
          }),
        )
        expect(interrupted).toBe(true)
        yield* TestClock.adjust("5 seconds")
        expect(calls).toHaveLength(1)
      }).pipe(
        Effect.provide(
          Layer.mergeAll(Database.layerFromPath(":memory:"), UserAuth.Config.privateLayer, TestClock.layer()),
        ),
      ),
    )
  })
})
