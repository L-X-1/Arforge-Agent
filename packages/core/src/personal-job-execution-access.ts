import { sql } from "drizzle-orm"
import { Context, Effect } from "effect"
import { Database } from "./database/database"
import { usesPostgres } from "./database/dialect"
import { IdentityTenantMemberTable, IdentityUserTable } from "./identity/sql"
import { SessionSchema } from "./session/schema"
import { SessionTable } from "./session/sql"

/** The scoped Session Runner supplies this guard to admitted tool invocations. */
export const PersonalJobToolAccess = Context.Reference<Effect.Effect<void>>("@arforge/PersonalJobToolAccess", {
  defaultValue: () => Effect.void,
})

/** Re-read both the authenticated principal and the session in its normal RLS scope. */
export const hasPersonalJobExecutionAccess = (
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
  principal: Database.Principal,
  options?: { readonly lockIdentity?: boolean },
) => {
  const hosted = !Database.isDefaultLocalPrincipal(principal)
  const identity = hosted ? sql`
    JOIN ${IdentityUserTable} ON ${IdentityUserTable.id} = ${SessionTable.owner_user_id}
    JOIN ${IdentityTenantMemberTable}
      ON ${IdentityTenantMemberTable.tenant_id} = ${SessionTable.tenant_id}
      AND ${IdentityTenantMemberTable.user_id} = ${IdentityUserTable.id}` : sql.empty()
  const active = hosted ? sql`
    AND ${IdentityUserTable.status} = 'active' AND ${IdentityUserTable.email_verified_at} IS NOT NULL
    AND ${IdentityTenantMemberTable.status} = 'active'` : sql.empty()
  // The durable event callback uses a short transaction. Order the identity
  // revocation and event commit through the same account/membership rows.
  const lock = hosted && usesPostgres && options?.lockIdentity
    ? sql`FOR SHARE OF ${IdentityUserTable}, ${IdentityTenantMemberTable}` : sql.empty()
  return db.get<{ id: SessionSchema.ID }>(sql`
    SELECT ${SessionTable.id}
    FROM ${SessionTable} ${identity}
    WHERE ${SessionTable.id} = ${sessionID}
      AND ${SessionTable.tenant_id} = ${principal.tenantID}
      AND ${SessionTable.owner_user_id} = ${principal.userID} ${active}
    ${lock}
  `).pipe(Effect.map((row) => row !== undefined))
}
