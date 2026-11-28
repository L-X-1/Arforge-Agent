import { Config as EffectConfig, Context, Effect, Layer } from "effect"
import { HttpApiBuilder, OpenApi } from "effect/unstable/httpapi"
import { HttpClient, HttpMiddleware, HttpRouter, HttpServer, HttpServerResponse } from "effect/unstable/http"
import * as Socket from "effect/unstable/socket/Socket"
import { FSUtil } from "@arforge-ai/core/fs-util"
import * as Observability from "@arforge-ai/core/observability"
import { Account } from "@/account/account"
import { Agent } from "@/agent/agent"
import { Auth } from "@/auth"
import { BackgroundJob } from "@/background/job"
import { Command } from "@/command"
import { Config } from "@/config/config"
import { Workspace } from "@/control-plane/workspace"
import { Env } from "@/env"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Format } from "@/format"
import { Git } from "@/git"
import { Installation } from "@/installation"
import { LSP } from "@/lsp/lsp"
import { MCP } from "@/mcp"
import { McpAuth } from "@/mcp/auth"
import { Permission } from "@/permission"
import { Plugin } from "@/plugin"
import { PluginPtyEnvironment } from "@/plugin/pty-environment"
import { InstanceStore } from "@/project/instance-store"
import { Project } from "@/project/project"
import { Vcs } from "@/project/vcs"
import { ProviderAuth } from "@/provider/auth"
import { Provider } from "@/provider/provider"
import { Question } from "@/question"
import { SessionCompaction } from "@/session/compaction"
import { Instruction } from "@/session/instruction"
import { LLM } from "@/session/llm"
import { SessionProcessor } from "@/session/processor"
import { SessionPrompt } from "@/session/prompt"
import { SessionRevert } from "@/session/revert"
import { SessionRevertReadonlyLocal } from "@/session/revert-readonly-local"
import { Session } from "@/session/session"
import { SessionStatus } from "@/session/status"
import { SessionSummary } from "@/session/summary"
import { Todo } from "@/session/todo"
import { SessionShare } from "@/share/session"
import { SessionShareReadonlyLocal } from "@/share/readonly-local"
import { SessionShareReceiptStore } from "@/share/receipt-store"
import { SessionShareProvider } from "@/share/provider"
import { ShareNext } from "@/share/share-next"
import { Skill } from "@/skill"
import { Discovery } from "@/skill/discovery"
import { Snapshot } from "@/snapshot"
import { Storage } from "@/storage/storage"
import { ToolRegistry } from "@/tool/registry"
import { Truncate } from "@/tool/truncate"
import { Worktree } from "@/worktree"
import { WorktreeControlScheduler } from "@/control-operation/worktree-scheduler"
import { SessionRevertControlScheduler } from "@/control-operation/session-revert-scheduler"
import { SessionRevertControlOperationNode } from "@/control-operation/session-revert-node"
import { SessionShareControlOperationNode } from "@/control-operation/session-share-node"
import { SessionShareControlScheduler } from "@/control-operation/session-share-scheduler"
import { ControlOperationNode } from "@/control-operation/node"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { MoveSession } from "@arforge-ai/core/control-plane/move-session"
import { Database } from "@arforge-ai/core/database/database"
import { makeGlobalNode } from "@arforge-ai/core/effect/app-node"
import { AppNodeBuilderV1 } from "@/effect/app-node-builder-v1"
import { LayerNode } from "@arforge-ai/core/effect/layer-node"
import { httpClient } from "@arforge-ai/core/effect/app-node-platform"
import { EventV2 } from "@arforge-ai/core/event"
import { ModelsDev } from "@arforge-ai/core/models-dev"
import { Npm } from "@arforge-ai/core/npm"
import { PermissionSaved } from "@arforge-ai/core/permission/saved"
import { ProjectV2 } from "@arforge-ai/core/project"
import { ProjectCopy } from "@arforge-ai/core/project/copy"
import { PtyTicket } from "@arforge-ai/core/pty/ticket"
import { Ripgrep } from "@arforge-ai/core/ripgrep"
import { SessionProjector } from "@arforge-ai/core/session/projector"
import { SessionV2 } from "@arforge-ai/core/session"
import { ScheduledPromptV2 } from "@arforge-ai/core/scheduled-prompt"
import { TriggerV2 } from "@arforge-ai/core/trigger"
import { node as tenantPlatformNode } from "@arforge-ai/core/tenant-platform"
import { ControlClaimIndex } from "@arforge-ai/core/runtime"
import { RollbackArtifact } from "@arforge-ai/core/runtime"
import { DurableAction } from "@arforge-ai/core/runtime/durable-action"
import { node as artifactMaintenanceScanNode } from "@arforge-ai/core/runtime/artifact-maintenance-scan"
import { node as profileMaintenanceLifecycleNode } from "@arforge-ai/core/runtime/profile-maintenance-lifecycle"
import { DurableRun } from "@arforge-ai/core/runtime/durable-run"
import { SubagentControl } from "@arforge-ai/core/runtime/subagent-control"
import { SubagentControlRecovery } from "@arforge-ai/core/runtime/subagent-control-recovery"
import { RuntimeInvariants } from "@arforge-ai/core/runtime"
import { PersonalJobV2 } from "@arforge-ai/core/personal-job"
import { PersonalJobExecutor } from "@arforge-ai/core/personal-job-executor"
import { Credential } from "@arforge-ai/core/credential"
import { ToolOutputStore } from "@arforge-ai/core/tool-output-store"
import { SessionExecution } from "@arforge-ai/core/session/execution"
import { SessionExecutionFormal } from "@/session/execution-formal"
import { lazy } from "@/util/lazy"
import { CorsConfig, isAllowedCorsOrigin, type CorsOptions } from "@arforge-ai/server/cors"
import { serveUIEffect } from "@/server/shared/ui"
import { ServerAuth } from "@/server/auth"
import { InstanceHttpApi, RootHttpApi } from "./api"
import { Api } from "@arforge-ai/server/api"
import { PublicApi } from "./public"
import {
  authorizationLayer,
  authorizationRouterMiddleware,
  ptyConnectAuthorizationLayer,
  serverAuthorizationLayer,
} from "./middleware/authorization"
import { EventApi } from "./groups/event"
import { PtyConnectApi } from "./groups/pty"
import { eventHandlers } from "./handlers/event"
import { configHandlers } from "./handlers/config"
import { bootstrapHandlers } from "./handlers/bootstrap"
import { controlHandlers } from "./handlers/control"
import { controlPlaneHandlers } from "./handlers/control-plane"
import { experimentalHandlers } from "./handlers/experimental"
import { fileHandlers } from "./handlers/file"
import { globalHandlers } from "./handlers/global"
import { instanceHandlers } from "./handlers/instance"
import { mcpHandlers } from "./handlers/mcp"
import { mcpV2Handlers } from "./handlers/mcp-v2"
import { permissionHandlers } from "./handlers/permission"
import { projectHandlers } from "./handlers/project"
import { projectCopyHandlers } from "./handlers/project-copy"
import { providerHandlers } from "./handlers/provider"
import { ptyConnectHandlers, ptyHandlers } from "./handlers/pty"
import { questionHandlers } from "./handlers/question"
import { sessionHandlers } from "./handlers/session"
import { syncHandlers } from "./handlers/sync"
import { tuiHandlers } from "./handlers/tui"
import { handlers } from "@arforge-ai/server/handlers"
import { providerConfigurationDependencies } from "@arforge-ai/server/provider-configuration"
import { buildSharedLocationServiceMap, LocationServiceMap } from "@arforge-ai/core/location-services"
import { layer as locationLayer } from "@arforge-ai/server/location"
import { sessionLocationLayer } from "@arforge-ai/server/middleware/session-location"
import { PtyEnvironment } from "@arforge-ai/server/pty-environment"
import { schemaErrorLayer as v2SchemaErrorLayer } from "@arforge-ai/server/middleware/schema-error"
import { workspaceHandlers } from "./handlers/workspace"
import { selfHostedShareHandlers } from "./handlers/self-hosted-share"
import { instanceContextLayer } from "./middleware/instance-context"
import { workspaceRoutingLayer } from "./middleware/workspace-routing"
import { disposeMiddleware } from "./lifecycle"
import { memoMap } from "@arforge-ai/core/effect/memo-map"
import { compressionLayer } from "./middleware/compression"
import { corsVaryFix } from "./middleware/cors-vary"
import { errorLayer } from "./middleware/error"
import { fenceLayer } from "./middleware/fence"
import { schemaErrorLayer } from "./middleware/schema-error"
import { privateAuthRoutes } from "./private-auth"
import { UserAuth } from "@arforge-ai/server/user-auth"
import { automationDispatchLayer } from "@arforge-ai/server/personal-job-dispatcher"

export const context = Context.makeUnsafe<unknown>(new Map())

const cors = (corsOptions?: CorsOptions) =>
  HttpRouter.middleware(
    HttpMiddleware.cors({
      allowedOrigins: (origin) => isAllowedCorsOrigin(origin, corsOptions),
      credentials: true,
      maxAge: 86_400,
    }),
    { global: true },
  )

// Route tree:
// - rootApiRoutes: typed /global/* and control routes; auth is declared by RootHttpApi.
// - eventApiRoutes: typed SSE route with instance routing context and its existing API contract.
// - ptyConnectApiRoutes: typed WebSocket upgrade route with ticket-aware auth.
// - instanceApiRoutes: remaining typed instance routes.
// - uiRoute: raw catch-all fallback; auth is router middleware so public static assets can bypass it.
const authenticationConfiguration = Layer.mergeAll(ServerAuth.Config.layer, UserAuth.Config.layer)
const authenticationServices = Layer.mergeAll(authenticationConfiguration, AppNodeBuilderV1.build(Database.node))
const authOnlyRouterLayer = authorizationRouterMiddleware.layer.pipe(Layer.provide(authenticationServices))
const httpApiAuthLayer = authorizationLayer.pipe(Layer.provide(authenticationServices))
const ptyConnectHttpApiAuthLayer = ptyConnectAuthorizationLayer.pipe(Layer.provide(authenticationServices))
const serverHttpApiAuthLayer = serverAuthorizationLayer.pipe(Layer.provide(authenticationServices))
const workspaceRoutingLive = workspaceRoutingLayer.pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal))
const rootApiRoutes = HttpApiBuilder.layer(RootHttpApi).pipe(
  Layer.provide([controlHandlers, controlPlaneHandlers, globalHandlers]),
  Layer.provide(schemaErrorLayer),
  Layer.provide(httpApiAuthLayer),
)
const eventApiRoutes = HttpApiBuilder.layer(EventApi).pipe(
  Layer.provide(eventHandlers),
  Layer.provide([httpApiAuthLayer, workspaceRoutingLive, instanceContextLayer]),
)
const ptyConnectApiRoutes = HttpApiBuilder.layer(PtyConnectApi).pipe(
  Layer.provide(ptyConnectHandlers),
  Layer.provide([ptyConnectHttpApiAuthLayer, workspaceRoutingLive, instanceContextLayer]),
)
const instanceApiRoutes = HttpApiBuilder.layer(InstanceHttpApi).pipe(
  Layer.provide([
    bootstrapHandlers,
    configHandlers,
    experimentalHandlers,
    fileHandlers,
    instanceHandlers,
    mcpHandlers,
    projectHandlers,
    projectCopyHandlers,
    ptyHandlers,
    questionHandlers,
    permissionHandlers,
    providerHandlers,
    sessionHandlers,
    selfHostedShareHandlers,
    syncHandlers,
    tuiHandlers,
    workspaceHandlers,
  ]),
)

const instanceRoutes = instanceApiRoutes.pipe(
  Layer.provide([httpApiAuthLayer, workspaceRoutingLive, instanceContextLayer, schemaErrorLayer]),
)
const serverRoutes = HttpApiBuilder.layer(Api).pipe(
  Layer.provide([handlers, mcpV2Handlers]),
  Layer.provide(PluginPtyEnvironment.layer),
  Layer.provide([serverHttpApiAuthLayer, v2SchemaErrorLayer]),
)

// `OpenApi.fromApi` is non-trivial; defer until /doc is actually hit so
// processes that never serve it (CLI, scripts) don't pay at module load.
// `HttpServerResponse.jsonUnsafe` runs JSON.stringify eagerly, so caching
// the response also caches the serialized body — every /doc request reuses
// the same Uint8Array instead of re-stringifying the spec.
const docResponse = lazy(() => HttpServerResponse.jsonUnsafe(OpenApi.fromApi(PublicApi)))

const docRoute = HttpRouter.use((router) => router.add("GET", "/doc", () => Effect.succeed(docResponse()))).pipe(
  Layer.provide(authOnlyRouterLayer),
)

const authRoutes = privateAuthRoutes.pipe(Layer.provide(authenticationServices))

const uiRoute = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const client = yield* HttpClient.HttpClient
    const flags = yield* RuntimeFlags.Service
    yield* router.add("*", "/*", (request) =>
      serveUIEffect(request, { fs, client, disableEmbeddedWebUi: flags.disableEmbeddedWebUi }),
    )
  }),
).pipe(Layer.provide(authOnlyRouterLayer))

type RouteRequirements =
  | HttpRouter.HttpRouter
  | HttpRouter.Request<"Error", unknown>
  | HttpRouter.Request<"GlobalError", unknown>
  | HttpRouter.Request<"Requires", unknown>
  | HttpRouter.Request<"GlobalRequires", never>

const app = LayerNode.group([
  providerConfigurationDependencies,
  Npm.node,
  FSUtil.node,
  Database.node,
  Credential.node,
  Auth.node,
  Account.node,
  Config.node,
  Env.node,
  Git.node,
  Ripgrep.node,
  Storage.node,
  Snapshot.node,
  Plugin.node,
  ModelsDev.node,
  Provider.node,
  ProviderAuth.node,
  Agent.node,
  Skill.node,
  Discovery.node,
  Question.node,
  Permission.node,
  PermissionSaved.node,
  Todo.node,
  Session.node,
  SessionExecution.node,
  SessionV2.node,
  ScheduledPromptV2.node,
  SessionProjector.node,
  SessionStatus.node,
  BackgroundJob.node,
  RuntimeFlags.node,
  EventV2Bridge.node,
  SessionProcessor.node,
  SessionCompaction.node,
  SessionRevert.node,
  SessionRevertReadonlyLocal.node,
  SessionSummary.node,
  SessionPrompt.node,
  Instruction.node,
  LLM.node,
  LSP.node,
  MCP.node,
  McpAuth.node,
  Command.node,
  Truncate.node,
  ToolRegistry.node,
  Format.node,
  Project.node,
  Vcs.node,
  Workspace.node,
  Worktree.node,
  WorktreeControlScheduler.node,
  SessionRevertControlScheduler.node,
  SessionRevertControlOperationNode.node,
  SessionShareControlOperationNode.node,
  SessionShareControlScheduler.node,
  ControlOperationNode.node,
  Installation.node,
  ShareNext.node,
  SessionShare.node,
  SessionShareReadonlyLocal.node,
  SessionShareReceiptStore.node,
  SessionShareProvider.node,
  InstanceStore.node,
  httpClient,
  EventV2.node,
  ControlClaimIndex.node,
  RollbackArtifact.node,
  TriggerV2.node,
  ToolOutputStore.cleanupNode,
  DurableRun.node,
  SubagentControl.node,
  SubagentControlRecovery.node,
  RuntimeInvariants.node,
  DurableAction.node,
  artifactMaintenanceScanNode,
  profileMaintenanceLifecycleNode,
  PersonalJobV2.node,
  PersonalJobExecutor.node,
  tenantPlatformNode,
  ProjectV2.node,
  ProjectCopy.node,
  PtyTicket.node,
])

export const locationServiceMapV2 = buildSharedLocationServiceMap()
export const locationServiceMapV2Node = makeGlobalNode({
  service: LocationServiceMap.Service,
  layer: locationServiceMapV2,
  deps: [Database.node],
})

export function createRoutes(
  corsOptions?: CorsOptions,
  options: { readonly backgroundPersonalJobs?: boolean } = {},
): Layer.Layer<never, EffectConfig.ConfigError, RouteRequirements> {
  return Layer.mergeAll(
    rootApiRoutes,
    eventApiRoutes,
    ptyConnectApiRoutes,
    instanceRoutes,
    serverRoutes,
    authRoutes,
    docRoute,
    uiRoute,
  ).pipe(
    Layer.provide([
      errorLayer,
      compressionLayer,
      corsVaryFix,
      fenceLayer,
      cors(corsOptions),
      AppNodeBuilderV1.build(MoveSession.node, [[LocationServiceMap.node, locationServiceMapV2Node]]),
      HttpServer.layerServices,
    ]),
    Layer.provide(Layer.succeed(CorsConfig)(corsOptions)),
    Layer.provide(sessionLocationLayer),
    Layer.provide(locationLayer),
    Layer.provide(PtyEnvironment.layer),
    Layer.provide(
      AppNodeBuilderV1.build(LayerNode.group([SessionV2.node, ScheduledPromptV2.node]), [
        [LocationServiceMap.node, locationServiceMapV2Node],
        [SessionExecution.node, SessionExecutionFormal.node],
      ]),
    ),
    Layer.provide(locationServiceMapV2),
    Layer.provide(options.backgroundPersonalJobs
      ? automationDispatchLayer.pipe(Layer.provide(authenticationConfiguration))
      : Layer.empty),

    Layer.provide(
      AppNodeBuilderV1.build(app, [
        [LocationServiceMap.node, locationServiceMapV2Node],
        [SessionExecution.node, SessionExecutionFormal.node],
      ]),
    ),
    // Must stay last: layers provided later in this pipe build beneath earlier ones,
    // so Observability must come after every service graph. Otherwise eagerly forked
    // fibers (e.g. the ModelsDev background refresh) capture Effect's default stdout
    // logger and corrupt the TUI (#34730).
    Layer.provideMerge(Observability.layer),
  )
}

export const routes = createRoutes()

export const webHandler = lazy(() =>
  HttpRouter.toWebHandler(routes, {
    disableLogger: true,
    memoMap,
    middleware: disposeMiddleware,
  }),
)

export * as HttpApiApp from "./server"
