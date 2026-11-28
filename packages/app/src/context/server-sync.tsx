import type {
  Config,
  ArforgeClient,
  Path,
  Project,
  ProviderAuthResponse,
  SessionStatus,
} from "@arforge-ai/sdk/v2/client"
import { showToast } from "@/utils/toast"
import { getFilename } from "@arforge-ai/core/util/path"
import { type Accessor, batch, createMemo, getOwner, onCleanup, onMount, untrack } from "solid-js"
import { createStore, produce, reconcile } from "solid-js/store"
import { useLanguage } from "@/context/language"
import type { InitError } from "../pages/error"
import { ServerSDK } from "./server-sdk"
import {
  bootstrapDirectory,
  bootstrapGlobal,
  clearDirectoryBootstrap,
  loadAgentsQuery,
  loadCommands,
  loadGlobalConfigQuery,
  loadPathQuery,
  loadProjectsQuery,
  loadProvidersQuery,
  loadReferencesQuery,
} from "./global-sync/bootstrap"
import { createChildStoreManager } from "./global-sync/child-store"
import { applyDirectoryEvent, applyGlobalEvent } from "./global-sync/event-reducer"
import { estimateRootSessionTotal, loadRootSessions, loadRootSessionsV1 } from "./global-sync/session-load"
import { trimSessions } from "./global-sync/session-trim"
import type { McpConnectionStatus, ProjectMeta } from "./global-sync/types"
import { SESSION_RECENT_LIMIT } from "./global-sync/types"
import { formatServerError } from "@/utils/server-errors"
import { queryOptions, useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/solid-query"
import type { QueryClient, SolidQueryOptions } from "@tanstack/solid-query"
import { createRefreshQueue } from "./global-sync/queue"
import { directoryKey } from "./global-sync/utils"
import { PathKey } from "@/utils/path-key"
import { createDirSyncContext } from "./directory-sync"
import { createSimpleContext } from "@arforge-ai/ui/context"
import { NormalizedProviderListResponse } from "@arforge-ai/session-ui/context"
import { createRefCountMap } from "@/utils/refcount"
import { useGlobal } from "./global"
import { ServerConnection, useServer } from "./server"
import { retry } from "@arforge-ai/core/util/retry"
import type { ServerScope } from "@/utils/server-scope"
import { createHomeSessionIndexCache } from "./global-sync/home-session-index"
import { persisted } from "@/utils/persist"
import type { ServerApi } from "@/utils/server"
import type {
  McpListInput,
  McpResource,
  McpResourceCatalogInput,
  McpResourceCatalogOutput,
  McpServer,
  SessionActiveOutput,
} from "@arforge-ai/client/promise"
import { toggleMcp } from "./global-sync/mcp"
import { createServerSession, type ServerSession } from "./server-session"
import { createRequestLifetime } from "./request-lifetime"
import { createDirectoryAccess } from "./directory-access"
import { assertBootstrapReadCurrent, bootstrapReadQuery, retryBootstrapRead } from "./global-sync/bootstrap-read"
import { createPendingRequestRetirement } from "./global-sync/permission-retirement"

type GlobalStore = {
  ready: boolean
  error?: InitError
  path: Path
  project: Project[]
  provider: NormalizedProviderListResponse
  provider_auth: ProviderAuthResponse
  config: Config
  reload: undefined | "pending" | "complete"
}

type McpListApi = {
  readonly list: (input?: McpListInput) => Promise<{
    readonly data: ReadonlyArray<{ readonly name: string; readonly status: McpConnectionStatus }>
  }>
}

type McpResourceApi = {
  readonly resource: {
    readonly catalog: (input?: McpResourceCatalogInput) => Promise<McpResourceCatalogOutput>
  }
}

type ApiQueryOptions<T, K extends readonly unknown[]> = SolidQueryOptions<T, Error, T, K> & {
  initialData?: undefined
  queryKey: K
}

type SessionActiveApi = {
  readonly active: () => Promise<SessionActiveOutput>
}

export const loadMcpQuery = (
  scope: ServerScope,
  directory: string,
  api: McpListApi,
  legacy?: ArforgeClient,
  protocol?: Promise<"v1" | "v2">,
  bootstrapCurrent?: () => boolean,
): ApiQueryOptions<Record<string, McpConnectionStatus>, readonly [ServerScope, string, "mcp"]> =>
  queryOptions<
    Record<string, McpConnectionStatus>,
    Error,
    Record<string, McpConnectionStatus>,
    readonly [ServerScope, string, "mcp"]
  >({
    queryKey: [scope, directoryKey(directory), "mcp"] as const,
    ...bootstrapReadQuery(
      async (read) => {
        if ((await protocol) === "v1" && legacy) return (await read(() => legacy.mcp.status())).data ?? {}
        return read(() => api.list({ location: { directory } }))
          .then((result) => Object.fromEntries(result.data.map((server) => [server.name, server.status])))
      },
      bootstrapCurrent,
    ),
  })

export const loadMcpResourcesQuery = (
  scope: ServerScope,
  directory: string,
  api: McpResourceApi,
  legacy?: ArforgeClient,
  protocol?: Promise<"v1" | "v2">,
  bootstrapCurrent?: () => boolean,
): ApiQueryOptions<Record<string, McpResource>, readonly [ServerScope, string, "mcpResources"]> =>
  queryOptions<
    Record<string, McpResource>,
    Error,
    Record<string, McpResource>,
    readonly [ServerScope, string, "mcpResources"]
  >({
    queryKey: [scope, directoryKey(directory), "mcpResources"] as const,
    ...bootstrapReadQuery(
      async (read) => {
        if ((await protocol) === "v1" && legacy) {
          return Object.fromEntries(
            Object.entries((await read(() => legacy.experimental.resource.list())).data ?? {}).map(([key, resource]) => [
              key,
              { ...resource, server: resource.client },
            ]),
          )
        }
        const result = await read(() => api.resource.catalog({ location: { directory } }))
        return Object.fromEntries(result.data.resources.map((resource) => [`${resource.server}:${resource.uri}`, resource]))
      },
      bootstrapCurrent,
    ),
    placeholderData: {},
  })

export const loadLspQuery = (scope: ServerScope, directory: string, sdk: ArforgeClient) =>
  queryOptions({
    queryKey: [scope, directory, "lsp"] as const,
    queryFn: () => sdk.lsp.status().then((r) => r.data ?? []),
  })

export const loadActiveSessionsQuery = (
  scope: ServerScope,
  api: SessionActiveApi,
): ApiQueryOptions<SessionActiveOutput, readonly [ServerScope, "activeSessions"]> =>
  queryOptions<SessionActiveOutput, Error, SessionActiveOutput, readonly [ServerScope, "activeSessions"]>({
    queryKey: [scope, "activeSessions"] as const,
    queryFn: () => api.active(),
    enabled: true,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: Number.POSITIVE_INFINITY,
    refetchOnMount: false,
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
  })

export function seedActiveSessionStatuses(
  session: Pick<ServerSession, "data" | "set">,
  active: SessionActiveOutput | Record<string, SessionStatus>,
) {
  for (const sessionID of Object.keys(active)) {
    if (session.data.session_status[sessionID] !== undefined) continue
    const status = active[sessionID]
    session.set("session_status", sessionID, status?.type === "running" ? { type: "busy" } : status)
  }
}

type SessionStatusSnapshot = Record<string, string | undefined>

const encodeSessionStatus = (status: SessionStatus | undefined) => (status ? JSON.stringify(status) : undefined)

function snapshotSessionStatuses(session: Pick<ServerSession, "data">): SessionStatusSnapshot {
  return Object.fromEntries(
    Object.entries(session.data.session_status).map(([sessionID, status]) => [sessionID, encodeSessionStatus(status)]),
  )
}

/**
 * Reconcile the event-backed status cache after the server event stream connects.
 *
 * A prompt can finish between the optimistic "busy" write and the event stream
 * becoming ready. In that case the completion event is not replayed and the UI
 * would otherwise remain stuck on "thinking" even though the response is already
 * durable. `expected` prevents a slower status request from overwriting a newer
 * event that arrived while the request was in flight.
 */
export function reconcileActiveSessionStatuses(
  session: Pick<ServerSession, "data" | "set">,
  active: SessionActiveOutput | Record<string, SessionStatus>,
  expected: SessionStatusSnapshot = snapshotSessionStatuses(session),
) {
  const normalized = Object.fromEntries(
    Object.entries(active).map(([sessionID, status]) => [
      sessionID,
      status?.type === "running" ? ({ type: "busy" } satisfies SessionStatus) : status,
    ]),
  ) as Record<string, SessionStatus>
  const settled: string[] = []

  batch(() => {
    for (const [sessionID, status] of Object.entries(session.data.session_status)) {
      if (status?.type === "idle" || normalized[sessionID]) continue
      if (encodeSessionStatus(status) !== expected[sessionID]) continue
      session.set("session_status", sessionID, { type: "idle" })
      settled.push(sessionID)
    }

    for (const [sessionID, status] of Object.entries(normalized)) {
      if (encodeSessionStatus(session.data.session_status[sessionID]) !== expected[sessionID]) continue
      session.set("session_status", sessionID, status)
    }
  })

  return settled
}

function makeQueryOptionsApi(
  scope: ServerScope,
  serverSDK: () => ArforgeClient,
  serverAPI: ServerApi,
  sdkFor: (dir: PathKey) => ArforgeClient,
  protocol: Promise<"v1" | "v2">,
) {
  return {
    globalConfig: () => loadGlobalConfigQuery(scope, serverSDK()),
    projects: () => loadProjectsQuery(scope, serverAPI.project),
    providers: (directory: PathKey | null) =>
      loadProvidersQuery(scope, directory, serverAPI, directory ? sdkFor(directory) : serverSDK(), protocol),
    path: (directory: PathKey | null) => loadPathQuery(scope, directory, serverAPI.path),
    agents: (directory: PathKey) => loadAgentsQuery(scope, directory, serverAPI.agent, sdkFor(directory), protocol),
    references: (directory: PathKey) =>
      loadReferencesQuery(scope, directory, serverAPI.reference, sdkFor(directory), protocol),
    mcp: (directory: PathKey) => loadMcpQuery(scope, directory, serverAPI.mcp, sdkFor(directory), protocol),
    mcpResources: (directory: PathKey) =>
      loadMcpResourcesQuery(scope, directory, serverAPI.mcp, sdkFor(directory), protocol),
    lsp: (directory: PathKey) => loadLspQuery(scope, directory, sdkFor(directory)),
    sessions: (directory: PathKey) => ({ queryKey: [scope, directory, "loadSessions"] as const }),
  }
}
export type QueryOptionsApi = ReturnType<typeof makeQueryOptionsApi>

export function createServerSyncContextInner(serverSDK: ServerSDK, homeSessionQueryClient?: QueryClient) {
  const language = useLanguage()
  const owner = getOwner()
  if (!owner) throw new Error("ServerSync must be created within owner")

  const lifetime = createRequestLifetime(typeof window === "undefined" ? undefined : window, () => {
    for (const directory of Object.keys(directoryAccess.data)) void directoryAccess.check(directory, { force: true })
    for (const directory of Object.keys(children.children)) {
      if (!children.active(directory)) continue
      void loadSessions(directory).catch((error) => console.error("Failed to resume session loading", error))
    }
  })
  onCleanup(() => lifetime.dispose())

  const sdkCache = new Map<string, ArforgeClient>()
  const booting = new Map<string, Promise<void>>()
  const sessionLoads = new Map<string, Promise<void>>()
  const sessionMeta = new Map<string, { limit: number }>()

  const sdkFor = (directory: string) => {
    const key = directoryKey(directory)
    const cached = sdkCache.get(key)
    if (cached) return cached
    const sdk = serverSDK.createClient({
      directory,
      throwOnError: true,
    })
    sdkCache.set(key, sdk)
    return sdk
  }

  const session = createServerSession(serverSDK.client, serverSDK.api.session, serverSDK.api.message, {
    capture: lifetime.capture,
    protocol: serverSDK.protocol,
    latestRewind: async (sessionID) => (await serverSDK.protocol) === "v2"
      ? serverSDK.operationsApi.sessions.rewindLatest({ sessionID })
      : null,
  })
  const pendingRequestError = (error: unknown, retry: () => void) =>
    showToast({
      variant: "error",
      title: language.t("common.requestFailed"),
      description: formatServerError(error, language.t),
      actions: [{ label: language.t("common.retry"), onClick: retry }],
    })
  const permissionRetirement = createPendingRequestRetirement("permission", {
    get: (sessionID) => session.data.permission[sessionID] ?? [],
    set: (sessionID, requests) => session.set("permission", sessionID, requests),
    capture: lifetime.capture,
    read: async (sessionID, current) => {
      const info = session.get(sessionID) ?? (await session.resolve(sessionID))
      assertBootstrapReadCurrent(current)
      if ((await serverSDK.protocol) === "v1") {
        assertBootstrapReadCurrent(current)
        const result = await sdkFor(info.directory).permission.list()
        if (!Array.isArray(result.data)) throw new TypeError("Invalid pending permission response")
        return result.data
      }
      assertBootstrapReadCurrent(current)
      return (
        await serverSDK.api.permission.request.list({
          location: { directory: info.directory, ...(info.workspaceID ? { workspace: info.workspaceID } : {}) },
        })
      ).data
    },
    onError: pendingRequestError,
  })
  const questionRetirement = createPendingRequestRetirement("question", {
    get: (sessionID) => session.data.question[sessionID] ?? [],
    set: (sessionID, requests) => session.set("question", sessionID, requests),
    capture: lifetime.capture,
    read: async (sessionID, current) => {
      const protocol = await serverSDK.protocol
      assertBootstrapReadCurrent(current)
      if (protocol === "v1") {
        const info = session.get(sessionID) ?? (await session.resolve(sessionID))
        assertBootstrapReadCurrent(current)
        const result = await sdkFor(info.directory).question.list()
        if (!Array.isArray(result.data)) throw new TypeError("Invalid pending question response")
        return result.data.filter((request) => request.sessionID === sessionID)
      }
      return serverSDK.api.question.list({ sessionID }, { signal: AbortSignal.timeout(8_000) })
    },
    onError: pendingRequestError,
  })
  onCleanup(() => {
    permissionRetirement.dispose()
    questionRetirement.dispose()
  })
  const directoryAccess = createDirectoryAccess(async (directory) => {
    if ((await serverSDK.protocol) === "v1") {
      await sdkFor(directory).file.list({ path: "." })
      return { directory }
    }
    const result = await serverSDK.api.file.list({ location: { directory }, path: "." })
    return result.location
  }, lifetime.capture)
  onCleanup(() => directoryAccess.dispose())
  const queryOptionsApi = makeQueryOptionsApi(
    serverSDK.scope,
    () => serverSDK.client,
    serverSDK.api,
    sdkFor,
    serverSDK.protocol,
  )

  const [configQuery, providerQuery, pathQuery] = useQueries(() => ({
    queries: [queryOptionsApi.globalConfig(), queryOptionsApi.providers(null), queryOptionsApi.path(null)],
  }))
  const refreshProviders = () =>
    queryClient.invalidateQueries(
      { predicate: (query) => query.queryKey[0] === serverSDK.scope && query.queryKey[2] === "providers" },
      { cancelRefetch: true },
    )
  const activeSessionsQuery = useQuery(() =>
    loadActiveSessionsQuery(serverSDK.scope, {
      active: async () => {
        const expected = snapshotSessionStatuses(session)
        if ((await serverSDK.protocol) === "v1") {
          const statuses = (await serverSDK.client.session.status()).data ?? {}
          const settled = reconcileActiveSessionStatuses(session, statuses, expected)
          for (const sessionID of settled) void session.sync(sessionID, { force: true }).catch(() => undefined)
          for (const sessionID of Object.keys(statuses)) {
            void session.resolve(sessionID).catch(() => undefined)
          }
          return Object.fromEntries(
            Object.entries(statuses).flatMap(([sessionID, status]) =>
              status.type === "idle" ? [] : [[sessionID, { type: "running" as const }]],
            ),
          )
        }
        const active = await serverSDK.api.session.active()
        const settled = reconcileActiveSessionStatuses(session, active, expected)
        for (const sessionID of settled) void session.sync(sessionID, { force: true }).catch(() => undefined)
        for (const sessionID of Object.keys(active)) {
          void session.resolve(sessionID).catch(() => undefined)
        }
        return active
      },
    }),
  )

  const [globalStore, setGlobalStore] = createStore<GlobalStore>({
    get ready() {
      return !bootstrap.isPending
    },
    project: [],
    provider_auth: {},
    get path() {
      const EMPTY = { state: "", config: "", worktree: "", directory: "", home: "" }
      if (pathQuery.isLoading) return EMPTY
      return pathQuery.data ?? EMPTY
    },
    get provider() {
      const EMPTY = { all: new Map(), connected: [], default: {} }
      if (providerQuery.isLoading) return EMPTY
      return providerQuery.data ?? EMPTY
    },
    get config() {
      if (configQuery.isLoading) return {}
      return configQuery.data ?? {}
    },
    get reload() {
      return updateConfigMutation.isPending ? "pending" : undefined
    },
  })

  const queryClient = useQueryClient()
  // Session list queries live in the router shell, which mounts below GlobalProvider.
  const homeSessions = createHomeSessionIndexCache(
    homeSessionQueryClient ?? queryClient,
    ServerConnection.key(serverSDK.server),
    // The shell refreshes its active and archived lists together on reconnect.
    { refreshOnReconnect: !homeSessionQueryClient },
  )

  let bootedAt = 0
  let bootingRoot = false
  let eventFrame: number | undefined
  let eventTimer: ReturnType<typeof setTimeout> | undefined

  onCleanup(() => {
    if (eventFrame !== undefined) cancelAnimationFrame(eventFrame)
    if (eventTimer !== undefined) clearTimeout(eventTimer)
  })

  const setProjects = (next: Project[] | ((draft: Project[]) => Project[])) => {
    setGlobalStore("project", next)
  }

  const setBootStore = ((...input: unknown[]) => {
    if (input[0] === "project" && Array.isArray(input[1])) {
      setProjects(input[1] as Project[])
      return input[1]
    }
    return (setGlobalStore as (...args: unknown[]) => unknown)(...input)
  }) as typeof setGlobalStore

  const bootstrap = useQuery(() => ({
    queryKey: [serverSDK.scope, "bootstrap"],
    queryFn: async () => {
      const current = lifetime.capture()
      assertBootstrapReadCurrent(current)
      await bootstrapGlobal({
        serverSDK: serverSDK.client,
        serverAPI: serverSDK.api,
        protocol: serverSDK.protocol,
        scope: serverSDK.scope,
        requestFailedTitle: language.t("common.requestFailed"),
        translate: language.t,
        formatMoreCount: (count) => language.t("common.moreCountSuffix", { count }),
        setGlobalStore: setBootStore,
        queryClient,
        isCurrent: current,
      })
      assertBootstrapReadCurrent(current)
      bootedAt = Date.now()
      return bootedAt
    },
  }))

  const set = ((...input: unknown[]) => {
    if (input[0] === "project" && (Array.isArray(input[1]) || typeof input[1] === "function")) {
      setProjects(input[1] as Project[] | ((draft: Project[]) => Project[]))
      return input[1]
    }
    return (setGlobalStore as (...args: unknown[]) => unknown)(...input)
  }) as typeof setGlobalStore

  const paused = () => untrack(() => globalStore.reload) !== undefined

  const queue = createRefreshQueue({
    paused,
    key: directoryKey,
    bootstrap: () => queryClient.fetchQuery({ queryKey: [serverSDK.scope, "bootstrap"] }),
    bootstrapInstance,
  })

  const children = createChildStoreManager({
    owner,
    scope: serverSDK.scope,
    persist: persisted,
    isBooting: (directory) => booting.has(directory),
    isLoadingSessions: (directory) => sessionLoads.has(directory),
    onBootstrap: (directory) => {
      void bootstrapInstance(directory)
    },
    onMcp: (directory, setStore) => {
      const captured = lifetime.capture()
      const child = children.children[directoryKey(directory)]
      const current = () => captured() && children.children[directoryKey(directory)] === child
      void loadCommands(directory, serverSDK.api.command, sdkFor(directory), serverSDK.protocol, current)
        .then((commands) => {
          if (current()) setStore("command", commands)
        })
        .catch((err) => {
          if (!current()) return
          showToast({
            variant: "error",
            title: language.t("toast.project.reloadFailed.title", { project: getFilename(directory) }),
            description: formatServerError(err, language.t),
          })
        })
    },
    onDispose: (directory) => {
      const key = directoryKey(directory)
      queue.clear(key)
      sessionMeta.delete(key)
      sdkCache.delete(key)
      clearDirectoryBootstrap(serverSDK.scope, key)
    },
    translate: language.t,
    queryOptions: queryOptionsApi,
    global: {
      provider: globalStore.provider,
    },
  })

  async function loadSessions(directory: string, options?: { limit?: number }) {
    if (!lifetime.active()) return
    const key = directoryKey(directory)
    const pending = sessionLoads.get(key)
    if (pending) {
      await pending
      return loadSessions(directory, options)
    }

    children.pin(key)
    const [store, setStore] = children.child(directory, { bootstrap: false })
    const meta = sessionMeta.get(key)
    const retainedLimit = Math.max(store.limit, options?.limit ?? 0, meta?.limit ?? 0)
    if (meta && meta.limit >= retainedLimit) {
      const next = trimSessions(store.session, {
        limit: retainedLimit,
        permission: session.data.permission,
      })
      batch(() => {
        if (next.length !== store.session.length) {
          setStore("session", reconcile(next, { key: "id" }))
        }
        setStore("session_list_status", "ready")
      })
      children.unpin(key)
      return
    }

    const limit = Math.max(retainedLimit + SESSION_RECENT_LIMIT, SESSION_RECENT_LIMIT)
    const current = lifetime.capture()
    setStore("session_list_status", "loading")
    const promise = queryClient
      .fetchQuery({
        ...queryOptionsApi.sessions(key),
        staleTime: 0,
        queryFn: ({ signal }) => {
          const queryCurrent = () => current() && !signal.aborted
          return serverSDK.protocol
            .then((protocol) => {
              if (!queryCurrent()) return
              return protocol === "v1"
                ? loadRootSessionsV1({ client: sdkFor(directory), directory, limit })
                : retryBootstrapRead(
                    () => loadRootSessions({ api: serverSDK.api.session, directory, limit }),
                    queryCurrent,
                  )
            })
            .then((x) => {
              if (!queryCurrent() || !x) return
              const nonArchived = (x.data ?? [])
                .filter((s) => !!s?.id)
                .filter((s) => !s.time?.archived)
                .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
              const limit = Math.max(store.limit, options?.limit ?? 0, sessionMeta.get(key)?.limit ?? 0)
              const childSessions = store.session.filter((s) => !!s.parentID)
              const next = trimSessions([...nonArchived, ...childSessions], {
                limit,
                permission: session.data.permission,
              })
              batch(() => {
                const remembered = next.map((info) => session.remember(info))
                setStore(
                  "sessionTotal",
                  estimateRootSessionTotal({
                    count: nonArchived.length,
                    limit: x.limit,
                    limited: x.limited,
                  }),
                )
                setStore("session", reconcile(remembered, { key: "id" }))
                setStore("session_list_status", "ready")
              })
              sessionMeta.set(key, { limit })
            })
            .catch((err) => {
              if (!queryCurrent()) return
              console.error("Failed to load sessions", err)
              setStore("session_list_status", "error")
            })
            .then(() => null)
        },
      })
      .then(() => {})

    sessionLoads.set(key, promise)
    void promise.finally(() => {
      sessionLoads.delete(key)
      children.unpin(key)
    })
    return promise
  }

  async function bootstrapInstance(directory: string) {
    if (!lifetime.active()) return
    const key = directoryKey(directory)
    if (!key) return
    const pending = booting.get(key)
    if (pending) return pending

    children.pin(key)
    const captured = lifetime.capture()
    const promise = Promise.resolve().then(async () => {
      if (!captured()) return
      const child = children.ensureChild(directory)
      const ownsDirectory = () => lifetime.active() && children.children[key] === child
      const current = () => captured() && ownsDirectory()
      const cache = children.vcsCache.get(key)
      if (!cache) return
      const sdk = sdkFor(directory)
      await bootstrapDirectory({
        directory,
        scope: serverSDK.scope,
        mcp: children.mcp(key),
        global: {
          config: globalStore.config,
          path: globalStore.path,
          project: globalStore.project,
          provider: globalStore.provider,
        },
        sdk,
        api: serverSDK.api,
        store: child[0],
        setStore: child[1],
        vcsCache: cache,
        loadSessions,
        translate: language.t,
        queryClient,
        session,
        watchQuestionSnapshot: questionRetirement.watchSnapshot,
        protocol: serverSDK.protocol,
        isCurrent: current,
        retry: {
          canRun: ownsDirectory,
          run: () => {
            void bootstrapInstance(directory)
          },
        },
      })
    })

    booting.set(key, promise)
    void promise.finally(() => {
      booting.delete(key)
      children.unpin(key)
    })
    return promise
  }

  const indexSession = (info: Parameters<typeof session.remember>[0]) => {
    const key = directoryKey(info.directory)
    const existing = children.children[key]
    if (!existing) return
    applyDirectoryEvent({
      event: { type: "session.created", properties: { info } },
      directory: key,
      store: existing[0],
      setStore: existing[1],
      push: queue.push,
      retainedLimit: sessionMeta.get(key)?.limit,
      sessionContent: false,
      permission: session.data.permission,
      loadLsp() {},
    })
  }

  let hasConnected = false
  const unsub = serverSDK.event.listen((e) => {
    const directory = e.name
    const key = directoryKey(directory)
    const event = e.details
    const eventType: string = event.type
    const recent = bootingRoot || Date.now() - bootedAt < 1500

    if (event.current?.type === "catalog.updated" && event.current.metadata?.providerConfigurationUpdated === true) {
      // Host provider configuration applies to all directories on this source.
      void refreshProviders()
      return
    }

    if (event.current?.type === "catalog.updated" && event.current.metadata?.configUpdated === true) {
      if (!key || directory === "global") return
      const windows = key[1] === ":" || key.startsWith("//")
      const source = windows ? key.toLowerCase() : key
      const prefix = source.endsWith("/") ? source : `${source}/`
      for (const directory of Object.keys(children.children)) {
        const target = windows ? directory.toLowerCase() : directory
        if (target !== source && !target.startsWith(prefix)) continue
        void queryClient.invalidateQueries({ ...queryOptionsApi.agents(directoryKey(directory)), exact: true })
      }
      return
    }

    if (event.current?.type === "session.next.renamed") {
      const renamed = event.current
      const source = renamed.location
      const current = lifetime.capture()
      if (!current() || !source || directory === "global" || directoryKey(source.directory) !== key) return
      if (!session.applyV2(renamed)) return
      const fanout = () => {
        if (!current()) return
        const info = session.get(renamed.data.sessionID)
        if (!info || directoryKey(info.directory) !== key || info.workspaceID !== source.workspaceID) return
        indexSession(info)
        homeSessions.apply({ type: "session.updated", properties: { sessionID: info.id, info } })
      }
      if (session.get(renamed.data.sessionID)) fanout()
      else
        void session
          .resolve(renamed.data.sessionID)
          .then(fanout)
          .catch(() => {})
      return
    }

    if (event.current) session.applyV2(event.current)
    session.apply(event)
    permissionRetirement.observe(event)
    questionRetirement.observe(event)
    if (event.type === "session.created" || event.type === "session.updated" || event.type === "session.deleted") {
      homeSessions.apply(event)
    }
    homeSessions.refresh(event.type)

    if (directory === "global") {
      if (eventType === "server.connected") {
        // The live stream has no replay for configuration changes. On reconnect,
        // retire active catalog reads that could still hold a pre-disconnect snapshot.
        if (hasConnected) {
          void refreshProviders()
          session.resumeAfterReconnect()
        }
        hasConnected = true
        if (!activeSessionsQuery.isFetching) void activeSessionsQuery.refetch()
      }
      applyGlobalEvent({
        event,
        project: globalStore.project,
        refresh: () => {
          if (recent) return
          bootstrap.refetch()
        },
        setGlobalProject: setProjects,
      })
      if (
        eventType === "config.updated" ||
        eventType === "catalog.updated" ||
        eventType === "agent.updated" ||
        eventType === "project.directories.updated"
      )
        bootstrap.refetch()
      if (eventType === "server.connected" || eventType === "global.disposed") {
        if (recent) return
        for (const directory of Object.keys(children.children)) {
          if (!children.active(directory)) continue
          queue.push(directory)
        }
      }
      return
    }

    if (event.current?.type === "session.moved") {
      const info = session.get(event.current.data.sessionID)
      if (info) indexSession(info)
    }
    if (event.current?.type === "session.forked")
      void session
        .resolve(event.current.data.sessionID, { force: true })
        .then(indexSession)
        .catch(() => {})

    const existing = children.children[key]
    if (!existing) return
    children.mark(key)
    if (eventType === "server.instance.disposed" && children.active(key))
      void queryClient.invalidateQueries({ ...queryOptionsApi.agents(key), exact: true })
    if (
      event.current?.type === "session.moved" ||
      event.current?.type === "session.archived" ||
      event.current?.type === "session.forked" ||
      eventType === "command.updated" ||
      eventType === "config.updated" ||
      eventType === "agent.updated"
    )
      queue.push(key)
    if (eventType === "mcp.status.changed") void queryClient.invalidateQueries(queryOptionsApi.mcp(key))
    if (eventType === "mcp.resources.changed") void queryClient.invalidateQueries(queryOptionsApi.mcpResources(key))
    const [store, setStore] = existing
    applyDirectoryEvent({
      event,
      directory,
      store,
      setStore,
      push: (directory) => {
        if (children.active(directory)) queue.push(directory)
      },
      retainedLimit: sessionMeta.get(key)?.limit,
      sessionContent: false,
      permission: session.data.permission,
      vcsCache: children.vcsCache.get(key),
      loadLsp: () => {
        if (!children.active(key)) return
        void queryClient.fetchQuery(queryOptionsApi.lsp(key))
      },
      loadReferences: () => {
        if (!children.active(key)) return
        void queryClient.fetchQuery(queryOptionsApi.references(key))
      },
    })
  })

  onCleanup(unsub)
  onCleanup(() => {
    queue.dispose()
  })
  onCleanup(() => {
    for (const directory of Object.keys(children.children)) {
      children.disposeDirectory(directoryKey(directory))
    }
  })

  onMount(() => {
    if (typeof requestAnimationFrame === "function") {
      eventFrame = requestAnimationFrame(() => {
        eventFrame = undefined
        eventTimer = setTimeout(() => {
          eventTimer = undefined
          void serverSDK.event.start()
        }, 0)
      })
    } else {
      eventTimer = setTimeout(() => {
        eventTimer = undefined
        void serverSDK.event.start()
      }, 0)
    }
  })

  const projectApi = {
    loadSessions,
    meta(directory: string, patch: ProjectMeta) {
      children.projectMeta(directory, patch)
    },
    icon(directory: string, value: string | undefined) {
      children.projectIcon(directory, value)
    },
  }

  const updateConfigMutation = useMutation(() => ({
    mutationFn: (config: Config) => serverSDK.client.global.config.update({ config }),
    onSuccess: () => {
      bootstrap.refetch()
      // Invalidate all provider queries so newly configured custom providers
      // appear immediately in the available provider list across all directories.
      void refreshProviders()
    },
  }))

  return {
    data: globalStore,
    set,
    captureRequestLifetime: lifetime.capture,
    get ready() {
      return globalStore.ready
    },
    get error() {
      return globalStore.error
    },
    child: children.child,
    peek: children.peek,
    disableMcp: children.disableMcp,
    queryOptions: queryOptionsApi,
    directoryAccess,
    // Provider consumers must observe/refetch the cache owned by this sync root.
    queryClient,
    // bootstrap,
    updateConfig: updateConfigMutation.mutateAsync,
    project: projectApi,
    session,
    question: {
      check: (sessionID: string) => questionRetirement.refresh(sessionID, { fresh: true, notifyOnError: false }),
      retire: questionRetirement.retire,
    },
    homeSessions,
    mcp: {
      refresh: async (directory: string) => {
        const key = directoryKey(directory)
        const status = await queryClient.fetchQuery({ ...queryOptionsApi.mcp(key), staleTime: 0, retry: false })
        void queryClient.refetchQueries(queryOptionsApi.mcpResources(key))
        return status
      },
      toggle: async (directory: string, name: string, refresh = true) => {
        const key = directoryKey(directory)
        const sdk = sdkFor(key)
        const status = children.child(key, { bootstrap: false })[0].mcp[name]?.status
        if (!status) return
        await toggleMcp({
          status,
          connect: async () => {
            if ((await serverSDK.protocol) === "v1") {
              await sdk.mcp.connect({ name })
              return
            }
            await serverSDK.api.mcp.connect({ server: name, location: { directory: key } })
          },
          disconnect: async () => {
            if ((await serverSDK.protocol) === "v1") {
              await sdk.mcp.disconnect({ name })
              return
            }
            await serverSDK.api.mcp.disconnect({ server: name, location: { directory: key } })
          },
          authenticate: async () => {
            await sdk.mcp.auth.authenticate({ name })
          },
          refresh: refresh
            ? async () => {
                await queryClient.refetchQueries(queryOptionsApi.mcp(key))
                await queryClient.refetchQueries(queryOptionsApi.mcpResources(key))
              }
            : undefined,
        })
      },
    },
  }
}

export function createServerSyncContext(serverSDK: ServerSDK, homeSessionQueryClient?: QueryClient) {
  const inner = createServerSyncContextInner(serverSDK, homeSessionQueryClient)
  return Object.assign(inner, {
    ensureDirSyncContext: createRefCountMap(
      (dir) => createDirSyncContext(dir, inner, serverSDK),
      (dir) => inner.disableMcp(dir),
      directoryKey,
    ),
  })
}

export type ServerSync = ReturnType<typeof createServerSyncContext>

export const { use: useServerSync, provider: ServerSyncProvider } = createSimpleContext({
  name: "ServerSync",
  // Returns an accessor so the resolved server can change reactively without
  // re-instantiating the subtree (mirrors useServerSDK).
  init: (props: { server?: Accessor<ServerConnection.Any | undefined> }) => {
    const global = useGlobal()
    const language = useLanguage()
    const server = useServer()

    return createMemo<ServerSync>(() => {
      const conn = props.server?.() ?? server.current
      if (!conn) throw new Error(language.t("error.serverSDK.noServerAvailable"))
      return global.ensureServerCtx(conn).sync
    })
  },
})

export function useQueryOptions() {
  const sync = useServerSync()
  return createMemo(() => sync().queryOptions)
}
