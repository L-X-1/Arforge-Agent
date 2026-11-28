import { randomBytes } from "node:crypto"
import { DateTime, Effect, Schema } from "effect"
import { Database } from "@arforge-ai/core/database/database"
import type { SecretProvider } from "@arforge-ai/core/secret-provider"
import type * as TenantPlatform from "@arforge-ai/core/tenant-platform"
import { canonicalHash } from "@arforge-ai/core/util/canonical-hash"
import { AgentRuntime } from "@arforge-ai/schema/agent-runtime"
import { isMcpTaskID } from "./reconciliation"

const protocol = "2026-07-28"
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))
const field = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512))

const Scope = Schema.Struct({
  tenantID: field,
  userID: field,
  sessionID: field,
  actionID: AgentRuntime.ActionID,
  server: field,
  operation: field,
  sourceDigest: digest,
  definitionDigest: digest,
})
export type ModernTaskScope = typeof Scope.Type

const Material = Schema.Struct({
  scope: Scope,
  protocol: Schema.Literal(protocol),
  taskID: field,
  createdAt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  salt: digest,
}).annotate({ parseOptions: { onExcessProperty: "error" } })

export type ModernTaskProtection =
  | { kind: "secret_provider"; secrets: Pick<SecretProvider.Interface, "id" | "protect" | "unprotect"> }
  | {
      kind: "tenant_scoped"
      principal: TenantPlatform.Principal
      tenant: Pick<TenantPlatform.Interface, "sealScopedValue" | "unsealScopedValue">
    }

class TaskHandleError extends Schema.TaggedErrorClass<TaskHandleError>()("MCP.TaskHandleError", {
  message: Schema.Literal("The MCP task reference is unavailable for this action."),
}) {}

const unavailable = () => new TaskHandleError({ message: "The MCP task reference is unavailable for this action." })
const protectedPurpose = (scope: ModernTaskScope) => `mcp.task:${scope.actionID}`
const matchesOwner = (scope: ModernTaskScope, protection: ModernTaskProtection) =>
  protection.kind === "secret_provider"
    ? Database.isDefaultLocalPrincipal(scope)
    : scope.tenantID === protection.principal.tenantID && scope.userID === protection.principal.userID

export const sealModernTask = Effect.fn("MCP.sealTaskHandle")(function* (
  scope: ModernTaskScope,
  taskID: string,
  createdAt: number,
  protection: ModernTaskProtection,
) {
  if (!isMcpTaskID(taskID) || !Number.isSafeInteger(createdAt) || createdAt < 0 || !matchesOwner(scope, protection))
    return yield* unavailable()
  const canonicalScope = yield* Effect.try({ try: () => Schema.decodeUnknownSync(Scope)(scope), catch: unavailable })
  const material = { protocol, scope: canonicalScope, taskID, createdAt, salt: randomBytes(32).toString("hex") } as const
  const taskDigest = canonicalHash(material)
  if (!taskDigest) return yield* unavailable()
  const plaintext = Buffer.from(JSON.stringify(material), "utf8")
  const protect: Effect.Effect<AgentRuntime.ActionExternalOperationBindingV2["handle"], unknown> =
    protection.kind === "secret_provider"
      ? protection.secrets.protect(plaintext).pipe(Effect.map((ciphertext) => ({
        kind: "secret_provider" as const, provider: protection.secrets.id, ciphertext,
      })))
      : protection.tenant.sealScopedValue(protection.principal, {
        ownerUserID: scope.userID, purpose: protectedPurpose(scope), plaintext,
      }).pipe(Effect.map((sealed) => ({ kind: "tenant_scoped" as const, ...sealed })))
  const handle = yield* protect.pipe(Effect.mapError(unavailable), Effect.ensuring(Effect.sync(() => { plaintext.fill(0) })))
  const boundAt = yield* DateTime.now
  return yield* Effect.try({
    try: () => AgentRuntime.ActionExternalOperationBindingV2.make({
      version: 2, kind: "mcp_task", protocol, server: scope.server, operation: scope.operation,
      sourceDigest: scope.sourceDigest, taskDigest, handle, boundAt,
    }),
    catch: unavailable,
  })
})

/** Resolve the provider identifier inside the exact authenticated task scope. */
export const openModernTask = Effect.fn("MCP.openTaskHandle")(function* (
  scope: ModernTaskScope,
  binding: AgentRuntime.ActionExternalOperationBindingV2,
  protection: ModernTaskProtection,
) {
  if (!matchesOwner(scope, protection) || binding.protocol !== protocol || binding.server !== scope.server ||
      binding.operation !== scope.operation || binding.sourceDigest !== scope.sourceDigest)
    return yield* unavailable()
  const handle = binding.handle
  const decrypted = yield* (
    handle.kind === "secret_provider" && protection.kind === "secret_provider" && handle.provider === protection.secrets.id
      ? protection.secrets.unprotect(handle.ciphertext)
      : handle.kind === "tenant_scoped" && protection.kind === "tenant_scoped"
        ? protection.tenant.unsealScopedValue(protection.principal, {
          ownerUserID: scope.userID, purpose: protectedPurpose(scope), keyVersion: handle.keyVersion,
          ciphertext: handle.ciphertext, fingerprint: handle.fingerprint,
        })
        : Effect.fail(unavailable())
  ).pipe(Effect.mapError(unavailable))
  const material = yield* Effect.try({
    try: () => Schema.decodeUnknownSync(Material)(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(decrypted))),
    catch: unavailable,
  }).pipe(Effect.ensuring(Effect.sync(() => { decrypted.fill(0) })))
  const canonicalScope = yield* Effect.try({ try: () => Schema.decodeUnknownSync(Scope)(scope), catch: unavailable })
  if (!isMcpTaskID(material.taskID) || canonicalHash(material.scope) !== canonicalHash(canonicalScope) ||
      canonicalHash(material) !== binding.taskDigest)
    return yield* unavailable()
  return { taskID: material.taskID, createdAt: material.createdAt }
})
