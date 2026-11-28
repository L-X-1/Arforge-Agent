import { InstanceRef } from "@/effect/instance-ref"
import { MCP } from "@/mcp"
import { McpControlGateway } from "@/mcp/control-gateway"
import { createSkillSelectionReceipts, SkillInspectionError } from "@/mcp/skill-inspection"
import { InstanceStore } from "@/project/instance-store"
import {
  createMcpOperationReconciliationLookup,
  isMcpChildAction,
  registerMcpReconciliationAdapter,
  type McpReconciliationLookup,
  type McpReconciliationSnapshot,
} from "@/mcp/reconciliation"
import { ActionGateway } from "@arforge-ai/core/action-gateway"
import { WorkspaceTable } from "@arforge-ai/core/control-plane/workspace.sql"
import { Database } from "@arforge-ai/core/database/database"
import { FSUtil } from "@arforge-ai/core/fs-util"
import { Location } from "@arforge-ai/core/location"
import { ProjectV2 } from "@arforge-ai/core/project"
import { ProjectDirectoryTable, ProjectTable } from "@arforge-ai/core/project/sql"
import { DurableAction } from "@arforge-ai/core/runtime/durable-action"
import { SessionTable } from "@arforge-ai/core/session/sql"
import {
  ReconciliationRegistry,
  type ReconciliationDecision,
  type ReconciliationRequest,
} from "@arforge-ai/core/runtime/reconciliation"
import { AgentRuntime } from "@arforge-ai/schema/agent-runtime"
import { ForbiddenError, InvalidRequestError, McpServerNotFoundError } from "@arforge-ai/protocol/errors"
import { McpTaskNotFoundError } from "@arforge-ai/protocol/groups/mcp"
import { Api } from "@arforge-ai/server/api"
import { IdentityContext } from "@arforge-ai/server/identity-context"
import { response } from "@arforge-ai/server/location"
import { and, eq } from "drizzle-orm"
import { Effect, Exit } from "effect"
import { HttpEffect, HttpServerResponse } from "effect/unstable/http"
import { HttpApiBuilder } from "effect/unstable/httpapi"

const notFound = (error: { readonly name: string }) =>
  new McpServerNotFoundError({
    server: error.name,
    message: `MCP server not found: ${error.name}`,
  })

const mcpCatalogError = (_error: unknown) =>
  new InvalidRequestError({
    kind: "mcp-catalog-control-failed",
    field: "query",
    message:
      "MCP catalog could not be read from the current generation-scoped transport; retry after checking connection and authorization.",
  })

const toolDetailsUnavailable = () =>
  new InvalidRequestError({
    kind: "mcp-tool-details-unavailable",
    field: "query",
    message: "The advertised MCP tool definition is unavailable for the current connection and capability generation.",
  })

function inLocation<A, E, R>(effect: Effect.Effect<A, E, R>) {
  return Effect.gen(function* () {
    const location = yield* Location.Service
    const store = yield* InstanceStore.Service
    return yield* store.provide({ directory: location.directory }, effect)
  })
}

const skillError = (reason: SkillInspectionError["reason"]) =>
  new InvalidRequestError({
    kind: `mcp-skill-${reason}`,
    field: "query",
    message: {
      stale: "This MCP Skills selection is no longer current. Reload the catalog and select the skill again.",
      "verification-failed": "The MCP source returned a SKILL.md that failed manifest verification.",
      unavailable: "MCP Skills preview is unavailable for this source in the current workspace.",
    }[reason],
  })

const noMcpResponseCache = HttpEffect.appendPreResponseHandler((_request, value) =>
  Effect.succeed(HttpServerResponse.setHeader(value, "Cache-Control", "private, no-store")),
)

const skillScope = Effect.gen(function* () {
  const { tenantID, userID, sessionID } = yield* IdentityContext.Current
  const location = yield* Location.Service
  return {
    tenantID,
    userID,
    sessionID,
    projectID: location.project.id,
    directory: FSUtil.resolve(location.directory),
    workspaceID: location.workspaceID,
  }
})

function withLoadedMcpSource<A, E, R>(effect: Effect.Effect<A, E, R>) {
  return Effect.gen(function* () {
    const location = yield* Location.Service
    const identity = yield* IdentityContext.Current
    const store = yield* InstanceStore.Service
    const { db } = yield* Database.Service
    const directory = FSUtil.resolve(location.directory)
    const projectID = location.project.id
    const stillAuthorized = Effect.gen(function* () {
      if (IdentityContext.isLocalOwner(identity)) return true
      const project = yield* db
        .select({ worktree: ProjectTable.worktree, owner: ProjectTable.owner_user_id })
        .from(ProjectTable)
        .where(and(eq(ProjectTable.id, projectID), eq(ProjectTable.tenant_id, identity.tenantID)))
        .get()
        .pipe(Effect.orElseSucceed(() => undefined))
      if (!project) return false
      if (ProjectV2.ID.isGlobal(projectID) && project.owner !== identity.userID) return false
      if (!ProjectV2.ID.isGlobal(projectID) && FSUtil.resolve(project.worktree) !== directory) {
        const path = yield* db
          .select({ directory: ProjectDirectoryTable.directory })
          .from(ProjectDirectoryTable)
          .where(
            and(
              eq(ProjectDirectoryTable.project_id, projectID),
              eq(ProjectDirectoryTable.tenant_id, identity.tenantID),
              eq(ProjectDirectoryTable.directory, location.directory),
            ),
          )
          .get()
          .pipe(Effect.orElseSucceed(() => undefined))
        if (!path) return false
      }
      if (!location.workspaceID) return true
      const workspace = yield* db
        .select({ directory: WorkspaceTable.directory })
        .from(WorkspaceTable)
        .where(
          and(
            eq(WorkspaceTable.id, location.workspaceID),
            eq(WorkspaceTable.project_id, projectID),
            eq(WorkspaceTable.tenant_id, identity.tenantID),
          ),
        )
        .get()
        .pipe(Effect.orElseSucceed(() => undefined))
      return !!workspace?.directory && FSUtil.resolve(workspace.directory) === directory
    })

    if (!(yield* stillAuthorized)) return undefined
    let result: A | undefined
    // Inspection can only use an already-loaded instance. The regular
    // provide path may bootstrap a project and connect unrelated sources.
    yield* store.withLoaded(
      directory,
      Effect.gen(function* () {
        const instance = yield* InstanceRef
        if (!instance || (!IdentityContext.isLocalOwner(identity) && instance.project.id !== projectID)) return
        const value = yield* effect
        if (yield* stillAuthorized) result = value
      }),
    )
    return result
  })
}

const taskNotFound = () => new McpTaskNotFoundError({ message: "MCP task is unavailable in the current workspace." })

function taskCommandError(error: unknown) {
  const stale = error !== null && typeof error === "object" && "reason" in error && error.reason === "stale"
  return new InvalidRequestError({
    kind: stale ? "mcp-task-stale" : "mcp-task-command-unavailable",
    message: "This MCP task command could not be applied. Refresh the task status and try again.",
  })
}

function inOwnedTask<A extends { readonly actionID: string; readonly sessionID?: string }, E, R>(
  actionID: AgentRuntime.ActionID,
  operation: Effect.Effect<A | undefined, E, R>,
) {
  return withLoadedMcpSource(
    Effect.gen(function* () {
      const actions = yield* DurableAction.Service
      const snapshot = yield* actions.load(actionID).pipe(Effect.orElseSucceed(() => undefined))
      const subject = snapshot?.action.subject
      if (
        !snapshot ||
        !isMcpChildAction(snapshot) ||
        subject?.type !== "session" ||
        snapshot.externalOperation?.version !== 2
      )
        return undefined

      const location = yield* Location.Service
      const identity = yield* IdentityContext.Current
      const { db } = yield* Database.Service
      const directory = FSUtil.resolve(location.directory)
      const stillOwned = Effect.gen(function* () {
        const row = yield* db
          .select({ directory: SessionTable.directory, workspaceID: SessionTable.workspace_id })
          .from(SessionTable)
          .where(
            and(
              eq(SessionTable.id, subject.sessionID),
              eq(SessionTable.project_id, location.project.id),
              eq(SessionTable.tenant_id, identity.tenantID),
              eq(SessionTable.owner_user_id, identity.userID),
            ),
          )
          .get()
          .pipe(Effect.orElseSucceed(() => undefined))
        return (
          !!row?.directory &&
          FSUtil.resolve(row.directory) === directory &&
          (row.workspaceID ?? undefined) === location.workspaceID
        )
      })

      if (!(yield* stillOwned)) return undefined
      const value = yield* operation
      if (
        !value ||
        value.actionID !== actionID ||
        (value.sessionID !== undefined && value.sessionID !== subject.sessionID)
      )
        return undefined
      return (yield* stillOwned) ? value : undefined
    }),
  )
}

const projectReconciliation = (actionID: string, decision: ReconciliationDecision) => ({
  actionID,
  kind: decision.kind,
  state: decision.state,
  automaticRetryAllowed: decision.automaticRetryAllowed,
  reason: decision.reason,
  evidence: {
    state: decision.evidence.state,
    evidenceDigest: decision.evidence.evidenceDigest,
    source: decision.evidence.source,
    observedAt: decision.evidence.observedAt,
    summary: decision.evidence.summary ?? null,
  },
})

const reconciliationRequest = (input: {
  readonly actionID: string
  readonly intentDigest: string
  readonly idempotencyKey: string
}): ReconciliationRequest => ({
  actionID: input.actionID,
  actionKind: "mcp",
  actionVersion: "1",
  intentDigest: input.intentDigest,
  idempotencyKey: input.idempotencyKey,
})

const registryForSnapshot = (snapshot: McpReconciliationSnapshot | undefined, lookup?: McpReconciliationLookup) =>
  registerMcpReconciliationAdapter(new ReconciliationRegistry(), {
    // Keep the loader in the current request Effect. Running a second Effect
    // root inside Effect.promise would lose a PostgreSQL request principal or
    // transaction; the current MCP adapter is read-only and can reconcile the
    // already loaded immutable snapshot.
    loadAction: () => snapshot,
    ...(lookup ? { lookup } : {}),
  })

const reconcileSnapshot = (
  snapshot: McpReconciliationSnapshot | undefined,
  request: ReconciliationRequest,
  lookup?: McpReconciliationLookup,
) =>
  Effect.promise(() => registryForSnapshot(snapshot, lookup).reconcile(request)).pipe(
    Effect.mapError(
      () =>
        new InvalidRequestError({
          kind: "mcp-reconciliation-invalid",
          field: "query",
          message: "MCP reconciliation input or durable evidence is invalid; manual recovery is required.",
        }),
    ),
  )

export const mcpV2Handlers = HttpApiBuilder.group(Api, "server.mcp", (handlers) =>
  Effect.gen(function* () {
    const mcp = yield* MCP.Service
    const skillReceipts = createSkillSelectionReceipts()
    const operationLookupForRequest = Effect.gen(function* () {
      // ReconciliationRegistry is promise-based, while MCP.lookupTask is an
      // Effect that needs the current location/instance context. Capture the
      // request context explicitly instead of starting an unbound runtime.
      const context = yield* Effect.context<
        IdentityContext.Current | Database.Service | Location.Service | InstanceStore.Service | DurableAction.Service
      >()
      return createMcpOperationReconciliationLookup({
        ...(mcp.lookupTask
          ? {
              lookupTask: (reference) =>
                Effect.runPromise(mcp.lookupTask!(reference.server, reference.taskID).pipe(Effect.provide(context))),
            }
          : {}),
        ...(mcp.modernTaskStatus
          ? {
              lookupProtectedTask: (actionID: AgentRuntime.ActionID) =>
                Effect.runPromise(
                  inOwnedTask(actionID, mcp.modernTaskStatus!(actionID)).pipe(
                    Effect.map(
                      (value) =>
                        value && {
                          state: value.state,
                          ...(value.observedAt === undefined ? {} : { observedAt: value.observedAt }),
                        },
                    ),
                    Effect.orElseSucceed(() => undefined),
                    Effect.provide(context),
                  ),
                ),
            }
          : {}),
        // Non-`tasks` vendor providers are opt-in. The standard MCP service
        // does not guess a vendor endpoint; an embedding host may provide a
        // read-only lookup contract without exposing transport or payloads.
        ...(mcp.lookupExternalOperation
          ? {
              providers: {
                get:
                  (provider: string) =>
                  (reference: { readonly server: string; readonly provider: string; readonly operationID: string }) =>
                    reference.provider !== provider
                      ? Promise.resolve(undefined)
                      : Effect.runPromise(
                          mcp.lookupExternalOperation!(reference.server, provider, reference.operationID).pipe(
                            Effect.provide(context),
                          ),
                        ),
              },
            }
          : {}),
      })
    })

    return handlers
      .handle(
        "mcp.list",
        Effect.fn("McpV2.list")(function* () {
          return yield* response(
            inLocation(mcp.status()).pipe(
              Effect.map((status) => Object.entries(status).map(([name, value]) => ({ name, status: value }))),
            ),
          )
        }),
      )
      .handle(
        "mcp.resource.catalog",
        Effect.fn("McpV2.resourceCatalog")(function* () {
          const identity = yield* IdentityContext.Current
          return yield* response(
            inLocation(
              McpControlGateway.catalog({
                mcp,
                principal: { tenantID: identity.tenantID, userID: identity.userID },
                requestID: AgentRuntime.ControlPlaneRequestID.create(),
              }),
            ).pipe(
              Effect.mapError(mcpCatalogError),
              Effect.map(({ resources, resourceTemplates: templates }) => ({
                resources: Object.values(resources).map(({ client, ...resource }) => ({
                  ...resource,
                  server: client,
                })),
                templates: Object.values(templates).map(({ client, ...template }) => ({
                  ...template,
                  server: client,
                })),
              })),
            ),
          )
        }),
      )
      .handle(
        "mcp.capabilities",
        Effect.fn("McpV2.capabilities")(function* () {
          const identity = yield* IdentityContext.Current
          return yield* response(
            inLocation(
              McpControlGateway.catalog({
                mcp,
                principal: { tenantID: identity.tenantID, userID: identity.userID },
                requestID: AgentRuntime.ControlPlaneRequestID.create(),
              }),
            ).pipe(
              Effect.mapError(mcpCatalogError),
              Effect.map((snapshot) => snapshot.capabilities),
            ),
          )
        }),
      )
      .handle(
        "mcp.tool.describe",
        Effect.fn("McpV2.describeTool")(function* ({ query }) {
          return yield* response(
            inLocation(
              Effect.gen(function* () {
                const details = mcp.describeTool
                  ? yield* mcp.describeTool({
                      server: query.server,
                      capabilityID: query.capabilityID,
                      generation: query.generation,
                    })
                  : undefined
                if (!details) return yield* toolDetailsUnavailable()
                return details
              }),
            ),
          )
        }),
      )
      .handle(
        "mcp.skills.list",
        Effect.fn("McpV2.listSkills")(function* ({ query }) {
          yield* noMcpResponseCache
          const scope = yield* skillScope
          return yield* response(
            Effect.gen(function* () {
              const server = query.server
              const catalog = mcp.listSkills ? yield* withLoadedMcpSource(mcp.listSkills(server)) : undefined
              if (catalog?.status !== "available" || catalog.generation === undefined || !catalog.connectionID)
                return {
                  server,
                  status: catalog?.status === "unsupported" ? ("unsupported" as const) : ("unavailable" as const),
                  skills: [],
                }
              const { generation, connectionID } = catalog
              return {
                server,
                generation,
                status: "available" as const,
                skills: catalog.skills.map((skill) => ({
                  ...skill,
                  proof: skillReceipts.issue(scope, { ...skill, server, generation }, connectionID),
                })),
              }
            }),
          )
        }),
      )
      .handle(
        "mcp.skills.preview",
        Effect.fn("McpV2.previewSkill")(function* ({ query }) {
          yield* noMcpResponseCache
          const scope = yield* skillScope
          const { server, generation, uri, manifestSha256, proof } = query
          const selection = { server, generation, uri, manifestSha256 }
          const connectionID = skillReceipts.open(scope, selection, proof)
          if (!connectionID) return yield* skillError("stale")
          if (!mcp.previewSkill) return yield* skillError("unavailable")
          const text = yield* withLoadedMcpSource(mcp.previewSkill({ ...selection, connectionID })).pipe(
            Effect.mapError((error) => skillError(error.reason)),
          )
          if (text === undefined) return yield* skillError("unavailable")
          return yield* response(Effect.succeed({ ...selection, text }))
        }),
      )
      .handle(
        "mcp.tasks.status",
        Effect.fn("McpV2.taskStatus")(function* ({ params }) {
          yield* noMcpResponseCache
          const actionID = AgentRuntime.ActionID.make(params.actionID)
          if (!mcp.modernTaskStatus) return yield* taskNotFound()
          const value = yield* inOwnedTask(actionID, mcp.modernTaskStatus(actionID)).pipe(
            Effect.orElseSucceed(() => undefined),
          )
          if (value === undefined) return yield* taskNotFound()
          return yield* response(Effect.succeed(value))
        }),
      )
      .handle(
        "mcp.tasks.input",
        Effect.fn("McpV2.taskInput")(function* ({ params, payload }) {
          yield* noMcpResponseCache
          if (payload.decision !== "accept" && payload.values !== undefined)
            return yield* new InvalidRequestError({
              kind: "mcp-task-input-invalid",
              field: "values",
              message: "MCP task values can only accompany an accepted input request.",
            })
          const actionID = AgentRuntime.ActionID.make(params.actionID)
          if (!mcp.modernTaskInput) return yield* taskNotFound()
          const value = yield* inOwnedTask(actionID, mcp.modernTaskInput(actionID, payload)).pipe(
            Effect.mapError(taskCommandError),
          )
          if (value === undefined) return yield* taskNotFound()
          return yield* response(Effect.succeed(value))
        }),
      )
      .handle(
        "mcp.tasks.stop",
        Effect.fn("McpV2.taskStop")(function* ({ params, payload }) {
          yield* noMcpResponseCache
          const actionID = AgentRuntime.ActionID.make(params.actionID)
          if (!mcp.modernTaskStop) return yield* taskNotFound()
          const value = yield* inOwnedTask(actionID, mcp.modernTaskStop(actionID, payload)).pipe(
            Effect.mapError(taskCommandError),
          )
          if (value === undefined) return yield* taskNotFound()
          return yield* response(Effect.succeed(value))
        }),
      )
      .handle(
        "mcp.action.reconciliation",
        Effect.fn("McpV2.actionReconciliation")(function* ({ params, query }) {
          return yield* response(
            inLocation(
              Effect.gen(function* () {
                const actions = yield* DurableAction.Service
                const loaded = yield* actions.load(AgentRuntime.ActionID.make(params.actionID)).pipe(Effect.exit)
                const snapshot = Exit.isSuccess(loaded) ? loaded.value : undefined
                const operationLookup = yield* operationLookupForRequest
                const decision = yield* reconcileSnapshot(
                  snapshot,
                  reconciliationRequest({
                    actionID: params.actionID,
                    intentDigest: query.intentDigest,
                    idempotencyKey: query.idempotencyKey,
                  }),
                  operationLookup,
                )
                return projectReconciliation(params.actionID, decision)
              }),
            ),
          )
        }),
      )
      .handle(
        "mcp.action.reconciliationRecord",
        Effect.fn("McpV2.actionReconciliationRecord")(function* ({ params, query, payload }) {
          return yield* response(
            inLocation(
              Effect.gen(function* () {
                const principal = yield* IdentityContext.Current
                if (principal.role === "member")
                  return yield* new ForbiddenError({
                    message: "Recording MCP reconciliation evidence requires an owner/admin operator.",
                  })

                const actions = yield* DurableAction.Service
                const actionID = AgentRuntime.ActionID.make(params.actionID)
                const snapshot = yield* actions.load(actionID).pipe(
                  Effect.catchTag(
                    "DurableAction.NotFoundError",
                    () =>
                      new InvalidRequestError({
                        kind: "durable-action-not-found",
                        field: "actionID",
                        message: "The requested MCP durable action was not found in this workspace.",
                      }),
                  ),
                  Effect.catchTag(
                    "DurableAction.CorruptHistoryError",
                    () =>
                      new InvalidRequestError({
                        kind: "durable-action-history-corrupt",
                        field: "actionID",
                        message:
                          "The MCP durable action history failed integrity validation; manual recovery is required.",
                      }),
                  ),
                )
                if (!isMcpChildAction(snapshot))
                  return yield* new InvalidRequestError({
                    kind: "mcp-reconciliation-unsupported-action",
                    field: "actionID",
                    message: "Only a marked MCP child action can receive MCP reconciliation evidence.",
                  })

                const request = reconciliationRequest({
                  actionID: params.actionID,
                  intentDigest: query.intentDigest,
                  idempotencyKey: query.idempotencyKey,
                })
                const operationLookup = yield* operationLookupForRequest
                const decision = yield* reconcileSnapshot(snapshot, request, operationLookup)
                if (decision.evidence.evidenceDigest !== payload.expectedEvidenceDigest)
                  return yield* new InvalidRequestError({
                    kind: "mcp-reconciliation-stale-evidence",
                    field: "expectedEvidenceDigest",
                    message: "The confirmation is based on stale MCP evidence; inspect again before recording it.",
                  })

                // The read-only projection above may race with a concurrent
                // observation or reconciliation event. Re-load and project
                // once more immediately before the write so a confirmation
                // cannot append evidence derived from an obsolete snapshot.
                const refreshed = yield* actions.load(actionID).pipe(
                  Effect.catchTag(
                    "DurableAction.NotFoundError",
                    () =>
                      new InvalidRequestError({
                        kind: "mcp-reconciliation-stale-evidence",
                        field: "actionID",
                        message: "The MCP durable action changed while it was being confirmed; inspect it again.",
                      }),
                  ),
                  Effect.catchTag(
                    "DurableAction.CorruptHistoryError",
                    () =>
                      new InvalidRequestError({
                        kind: "mcp-reconciliation-stale-evidence",
                        field: "actionID",
                        message: "The MCP durable action changed while it was being confirmed; inspect it again.",
                      }),
                  ),
                )
                if (!isMcpChildAction(refreshed))
                  return yield* new InvalidRequestError({
                    kind: "mcp-reconciliation-unsupported-action",
                    field: "actionID",
                    message: "Only a marked MCP child action can receive MCP reconciliation evidence.",
                  })
                const freshDecision = yield* reconcileSnapshot(refreshed, request, operationLookup)
                if (
                  freshDecision.evidence.evidenceDigest !== payload.expectedEvidenceDigest ||
                  freshDecision.evidence.evidenceDigest !== decision.evidence.evidenceDigest
                )
                  return yield* new InvalidRequestError({
                    kind: "mcp-reconciliation-stale-evidence",
                    field: "expectedEvidenceDigest",
                    message:
                      "The MCP evidence changed while it was being confirmed; inspect it again before recording.",
                  })

                const gateway = yield* ActionGateway.Service
                const recorded = yield* gateway.reconcile(request, freshDecision).pipe(
                  Effect.mapError(
                    () =>
                      new InvalidRequestError({
                        kind: "mcp-reconciliation-write-rejected",
                        field: "payload",
                        message:
                          "MCP reconciliation evidence could not be recorded; the durable identity or history changed.",
                      }),
                  ),
                )
                return projectReconciliation(params.actionID, recorded)
              }),
            ),
          )
        }),
      )
      .handle(
        "mcp.connect",
        Effect.fn("McpV2.connect")(function* ({ params }) {
          yield* inLocation(mcp.connect(params.server)).pipe(Effect.mapError(notFound))
        }),
      )
      .handle(
        "mcp.disconnect",
        Effect.fn("McpV2.disconnect")(function* ({ params }) {
          yield* inLocation(mcp.disconnect(params.server)).pipe(Effect.mapError(notFound))
        }),
      )
  }),
)
