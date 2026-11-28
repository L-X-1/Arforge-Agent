import { Database } from "@arforge-ai/core/database/database"
import { IdentityTenantMemberTable, IdentityUserTable } from "@arforge-ai/core/identity/sql"
import { PersonalJobExecutor } from "@arforge-ai/core/personal-job-executor"
import { ScheduledPromptV2 } from "@arforge-ai/core/scheduled-prompt"
import { and, eq, gt, isNotNull, ne, or } from "drizzle-orm"
import { Cause, Effect, Layer } from "effect"
import { UserAuth } from "./user-auth"

const cadence = "5 seconds"
const ownersPerTick = 16

const member = IdentityTenantMemberTable
const user = IdentityUserTable
const eligibleMembership = and(
  eq(member.status, "active"),
  eq(user.status, "active"),
  isNotNull(user.email_verified_at),
  ne(member.user_id, Database.DefaultLocalPrincipal.userID),
)

const memberships = (db: Database.Interface["db"]) =>
  db
    .select({ tenantID: member.tenant_id, userID: member.user_id })
    .from(member)
    .innerJoin(user, eq(user.id, member.user_id))

const continueAfterFailure = <A, E, R>(effect: Effect.Effect<A, E, R>, warning: string) =>
  effect.pipe(
    Effect.asVoid,
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.logWarning(warning),
    ),
  )

/** Run automatic work under each eligible account while the server listener is alive. */
export const automationDispatchLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const config = yield* UserAuth.Config
    const executor = yield* PersonalJobExecutor.Service
    const schedules = yield* ScheduledPromptV2.Service
    const startedAt = Date.now()
    let cursor: Database.Principal | undefined
    let recovering = true
    let recoveryFailed = false

    const dispatchFor = (principal: Database.Principal) =>
      Effect.gen(function* () {
        // Recheck the exact membership immediately before giving the executor its principal.
        const current = yield* memberships(db)
          .where(
            and(eligibleMembership, eq(member.tenant_id, principal.tenantID), eq(member.user_id, principal.userID)),
          )
          .get()
        if (!current) return
        yield* Database.principalContext(current, Effect.gen(function* () {
          if (recovering) {
            yield* continueAfterFailure(
              schedules.recover(startedAt, { preserveSchedulesCreatedSince: startedAt }).pipe(
                Effect.tapCause(() => Effect.sync(() => { recoveryFailed = true })),
              ),
              "Scheduled prompt recovery failed for an eligible account",
            )
          }
          yield* continueAfterFailure(schedules.tick(), "Scheduled prompt dispatch failed for an eligible account")
          yield* executor.dispatchBackground({ limit: 1 })
        }))
      })

    const dispatchUsers = Effect.gen(function* () {
      const after = cursor
      const page = yield* memberships(db)
        .where(
          and(
            eligibleMembership,
            after &&
              or(
                gt(member.tenant_id, after.tenantID),
                and(eq(member.tenant_id, after.tenantID), gt(member.user_id, after.userID)),
              ),
          ),
        )
        .orderBy(member.tenant_id, member.user_id)
        .limit(ownersPerTick + 1)
        .all()
      cursor = page.length > ownersPerTick ? page[ownersPerTick - 1] : undefined
      for (const principal of page.slice(0, ownersPerTick)) {
        yield* continueAfterFailure(dispatchFor(principal), "Personal job dispatch failed for an eligible account")
      }
      if (!cursor) {
        recovering = recoveryFailed
        recoveryFailed = false
      }
    })

    const tick = UserAuth.enabled(config)
      ? dispatchUsers
      : Database.principalContext(Database.DefaultLocalPrincipal, executor.dispatchBackground({ limit: 8 }))
    yield* Effect.sleep(cadence).pipe(
      Effect.andThen(continueAfterFailure(tick, "Account automation dispatcher tick failed")),
      Effect.forever,
      Effect.forkScoped({ startImmediately: true }),
    )
  }),
)
