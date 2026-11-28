import type {
  Config,
  ArforgeClient,
  Path,
  PermissionRequest,
  Project,
  ProviderAuthResponse,
  QuestionRequest,
  ReferenceInfo,
  Session,
} from "@arforge-ai/sdk/v2/client"
import type {
  AgentListInput,
  AgentListOutput,
  CatalogApi,
  CommandInfo,
  CommandListInput,
  CommandListOutput,
  McpApi,
  PathGetInput,
  PathGetOutput,
  PermissionApi,
  ProjectCurrentInput,
  ProjectCurrentOutput,
  ProjectListOutput,
  QuestionApi,
  ReferenceListInput,
  ReferenceListOutput,
  SessionApi,
  VcsApi,
} from "@arforge-ai/client/promise"
import { showToast } from "@/utils/toast"
import { toaster } from "@arforge-ai/ui/toast"
import { getFilename } from "@arforge-ai/core/util/path"
import { retry } from "@arforge-ai/core/util/retry"
import { batch } from "solid-js"
import { produce, reconcile, type SetStoreFunction, type Store } from "solid-js/store"
import type { State, VcsCache } from "./types"
import type { PendingRequestSnapshot } from "./permission-retirement"
import type { ServerSession } from "../server-session"
import {
  cmp,
  directoryKey,
  normalizeAgentList,
  normalizePermissionRequest,
  normalizeProjectInfo,
  normalizeProviderList,
} from "./utils"
import { formatServerError, isClientClosedRequestError } from "@/utils/server-errors"
import { QueryClient, queryOptions } from "@tanstack/solid-query"
import { loadMcpQuery, loadMcpResourcesQuery } from "../server-sync"
import { NormalizedProviderListResponse } from "@arforge-ai/session-ui/context"
import { ScopedKey, type ServerScope } from "@/utils/server-scope"
import { normalizeSessionInfo } from "@/utils/session"
import type { ServerProtocol } from "@/utils/server-protocol"
import {
  assertBootstrapReadCurrent,
  bootstrapReadQuery,
  isTransientBootstrapReadError,
  retryBootstrapRead,
} from "./bootstrap-read"
import { Model } from "@arforge-ai/schema/model"
import { Option, Schema } from "effect"

type GlobalStore = {
  ready: boolean
  path: Path
  project: Project[]
  provider: NormalizedProviderListResponse
  provider_auth: ProviderAuthResponse
  config: Config
  reload: undefined | "pending" | "complete"
}

const decodeExactAliases = Schema.decodeUnknownOption(Schema.Array(Model.Info))

function waitForPaint() {
  return new Promise<void>((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      resolve()
    }
    const timer = setTimeout(finish, 50)
    if (typeof requestAnimationFrame !== "function") return
    requestAnimationFrame(() => {
      setTimeout(() => {
        clearTimeout(timer)
        finish()
      }, 0)
    })
  })
}

function errors(list: PromiseSettledResult<unknown>[]) {
  return list.filter((item): item is PromiseRejectedResult => item.status === "rejected").map((item) => item.reason)
}

const directoryBootstrap = new Map<string, { retryToast?: number }>()

export function clearDirectoryBootstrap(scope: ServerScope, directory: string) {
  const key = ScopedKey.from(scope, directoryKey(directory))
  const retryToast = directoryBootstrap.get(key)?.retryToast
  if (retryToast !== undefined) toaster.dismiss(retryToast)
  directoryBootstrap.delete(key)
}

function runAll(list: Array<() => Promise<unknown>>) {
  return Promise.allSettled(list.map((item) => item()))
}

export const loadGlobalConfigQuery = (scope: ServerScope, sdk: ArforgeClient) =>
  queryOptions({
    queryKey: [scope, "config"],
    queryFn: () => retry(() => sdk.global.config.get().then((x) => x.data!)),
  })

type ProjectApi = {
  readonly list: () => Promise<ProjectListOutput>
  readonly current: (input?: ProjectCurrentInput) => Promise<ProjectCurrentOutput>
}

type PathApi = {
  readonly get: (input?: PathGetInput) => Promise<PathGetOutput>
}

export const loadProjectsQuery = (scope: ServerScope, api: ProjectApi) =>
  queryOptions({
    queryKey: [scope, "project"],
    queryFn: () =>
      retry(() =>
        api.list().then((projects) => {
          return projects
            .filter((p) => !!p?.id)
            .filter((p) => !!p.worktree && !p.worktree.includes("arforge-test"))
            .map(normalizeProjectInfo)
            .slice()
            .sort((a, b) => cmp(a.id, b.id))
        }),
      ),
  })

export async function bootstrapGlobal(input: {
  serverSDK: ArforgeClient
  serverAPI: CatalogApi & { readonly path: PathApi; readonly project: ProjectApi }
  protocol?: Promise<ServerProtocol>
  scope: ServerScope
  requestFailedTitle: string
  translate: (key: string, vars?: Record<string, string | number>) => string
  formatMoreCount: (count: number) => string
  setGlobalStore: SetStoreFunction<GlobalStore>
  queryClient: QueryClient
  isCurrent?: () => boolean
}) {
  const current = input.isCurrent ?? (() => true)
  if (!current()) return
  const slow = [
    () => input.queryClient.fetchQuery(loadGlobalConfigQuery(input.scope, input.serverSDK)),
    () =>
      input.queryClient.fetchQuery(
        loadProvidersQuery(input.scope, null, input.serverAPI, input.serverSDK, input.protocol, current),
      ),
    () => input.queryClient.fetchQuery(loadPathQuery(input.scope, null, input.serverAPI.path, current)),
    () =>
      input.queryClient.fetchQuery(loadProjectsQuery(input.scope, input.serverAPI.project)).then((data) => {
        if (current()) input.setGlobalStore("project", data)
      }),
  ]
  await runAll(slow)
}

function groupBySession<T extends { id: string; sessionID: string }>(input: T[]) {
  return input.reduce<Record<string, T[]>>((acc, item) => {
    if (!item?.id || !item.sessionID) return acc
    const list = acc[item.sessionID]
    if (list) list.push(item)
    if (!list) acc[item.sessionID] = [item]
    return acc
  }, {})
}

function projectID(directory: string, projects: Project[]) {
  return projects.find((project) => project.worktree === directory || project.sandboxes?.includes(directory))?.id
}

function mergeSession(setStore: SetStoreFunction<State>, session: Session) {
  setStore("session", (list) => {
    const next = list.slice()
    const idx = next.findIndex((item) => item.id >= session.id)
    if (idx === -1) return [...next, session]
    if (next[idx]?.id === session.id) {
      next[idx] = session
      return next
    }
    next.splice(idx, 0, session)
    return next
  })
}

function warmSessions(input: {
  ids: string[]
  store: Store<State>
  setStore: SetStoreFunction<State>
  api: Pick<SessionApi, "get">
  isCurrent: () => boolean
}) {
  const known = new Set(input.store.session.map((item) => item.id))
  const ids = [...new Set(input.ids)].filter((id) => !!id && !known.has(id))
  if (ids.length === 0) return Promise.resolve()
  return Promise.all(
    ids.map((sessionID) =>
      retryBootstrapRead(() => input.api.get({ sessionID }), input.isCurrent).then((session) => {
        assertBootstrapReadCurrent(input.isCurrent)
        mergeSession(input.setStore, normalizeSessionInfo(session))
      }),
    ),
  ).then(() => undefined)
}

export const loadProvidersQuery = (
  scope: ServerScope,
  directory: string | null,
  sdk: CatalogApi,
  legacy?: ArforgeClient,
  protocol?: Promise<ServerProtocol>,
  bootstrapCurrent?: () => boolean,
) =>
  queryOptions({
    queryKey: [scope, directory === null ? null : directoryKey(directory), "providers"],
    ...bootstrapReadQuery(
      async (read) => {
        if ((await protocol) === "v1" && legacy) {
          const result = await read(() => legacy.provider.list())
          return normalizeProviderList(result.data!)
        }
        const location = directory ? { location: { directory } } : undefined
        const [providers, models, defaultModel] = await Promise.all([
          read(() => sdk.provider.list(location)),
          read(() => sdk.model.list(location)),
          read(() => sdk.model.default(location)),
        ])
        const exactAliases = "exactAliases" in models ? Option.getOrUndefined(decodeExactAliases(models.exactAliases)) : undefined
        return normalizeProviderList(providers.data, models.data, defaultModel.data, exactAliases)
      },
      bootstrapCurrent,
      retry,
    ),
  })

type AgentListApi = {
  readonly list: (input?: AgentListInput) => Promise<AgentListOutput>
}

type CommandListApi = {
  readonly list: (input?: CommandListInput) => Promise<CommandListOutput>
}

type ReferenceListApi = {
  readonly list: (input?: ReferenceListInput) => Promise<ReferenceListOutput>
}

export const loadAgentsQuery = (
  scope: ServerScope,
  directory: string,
  sdk: AgentListApi,
  legacy?: ArforgeClient,
  protocol?: Promise<ServerProtocol>,
  bootstrapCurrent?: () => boolean,
) =>
  queryOptions({
    queryKey: [scope, directoryKey(directory), "agents"],
    ...bootstrapReadQuery(
      async (read) => {
        if ((await protocol) === "v1" && legacy) {
          return normalizeAgentList((await read(() => legacy.app.agents())).data ?? [])
        }
        return read(() => sdk.list({ location: { directory } })).then((result) => normalizeAgentList(result.data))
      },
      bootstrapCurrent,
      retry,
    ),
  })

export const loadCommands = (
  directory: string,
  api: CommandListApi,
  legacy?: ArforgeClient,
  protocol?: Promise<ServerProtocol>,
  isCurrent: () => boolean = () => true,
): Promise<CommandInfo[]> =>
  retryBootstrapRead(async () => {
    const kind = await protocol
    assertBootstrapReadCurrent(isCurrent)
    if (kind === "v1" && legacy) {
      return ((await legacy.command.list()).data ?? []).map((command) => {
        const [providerID, id] = command.model?.split("/") ?? []
        return {
          name: command.name,
          template: command.template,
          description: command.description,
          agent: command.agent,
          model: providerID && id ? { providerID, id } : undefined,
          subtask: command.subtask,
          source: command.source === "skill" ? undefined : command.source,
        }
      })
    }
    return api.list({ location: { directory } }).then((result) => result.data)
  }, isCurrent)

export const loadPathQuery = (scope: ServerScope, directory: string | null, api: PathApi, bootstrapCurrent?: () => boolean) =>
  queryOptions<Path>({
    queryKey: [scope, directory === null ? null : directoryKey(directory), "path"],
    ...bootstrapReadQuery(
      (read) => read(() => api.get(directory ? { location: { directory } } : undefined)),
      bootstrapCurrent,
      retry,
    ),
  })

export const loadReferencesQuery = (
  scope: ServerScope,
  directory: string,
  api: ReferenceListApi,
  legacy?: ArforgeClient,
  protocol?: Promise<ServerProtocol>,
) =>
  queryOptions<ReferenceInfo[]>({
    queryKey: [scope, directory, "references"] as const,
    queryFn: () =>
      retry(async () => {
        if ((await protocol) === "v1" && legacy) return (await legacy.v2.reference.list()).data?.data ?? []
        return api.list({ location: { directory } }).then((result) => result.data)
      }).catch(() => []),
    placeholderData: [],
  })

export async function bootstrapDirectory(input: {
  directory: string
  scope: ServerScope
  mcp: boolean
  sdk: ArforgeClient
  api: CatalogApi & {
    readonly agent: AgentListApi
    readonly command: CommandListApi
    readonly mcp: McpApi
    readonly path: PathApi
    readonly permission: PermissionApi
    readonly project: ProjectApi
    readonly question: QuestionApi
    readonly reference: ReferenceListApi
    readonly session: Omit<SessionApi, "compact">
    readonly vcs: VcsApi
  }
  store: Store<State>
  setStore: SetStoreFunction<State>
  vcsCache: VcsCache
  loadSessions: (directory: string) => Promise<void> | void
  translate: (key: string, vars?: Record<string, string | number>) => string
  global: {
    config: Config
    path: Path
    project: Project[]
    provider: NormalizedProviderListResponse
  }
  queryClient: QueryClient
  session?: ServerSession
  watchQuestionSnapshot?: () => PendingRequestSnapshot
  protocol?: Promise<ServerProtocol>
  isCurrent?: () => boolean
  retry?: { canRun: () => boolean; run: () => void }
}) {
  const sourceCurrent = input.isCurrent ?? (() => true)
  if (!sourceCurrent()) return
  const key = ScopedKey.from(input.scope, directoryKey(input.directory))
  clearDirectoryBootstrap(input.scope, input.directory)
  const attempt: { retryToast?: number } = {}
  directoryBootstrap.set(key, attempt)
  const current = () => sourceCurrent() && directoryBootstrap.get(key) === attempt
  const read = <T>(get: () => Promise<T>) => retryBootstrapRead(get, current)
  const reportFailure = (error: unknown) => {
    if (!current() || isClientClosedRequestError(error)) return
    const notice = {
      variant: "error" as const,
      title: input.translate("toast.project.reloadFailed.title", { project: getFilename(input.directory) }),
      description: formatServerError(error, input.translate),
    }
    const retry = input.retry
    if (!retry || !isTransientBootstrapReadError(error)) {
      showToast(notice)
      return
    }
    if (attempt.retryToast !== undefined) return
    let invoked = false
    attempt.retryToast = showToast({
      ...notice,
      persistent: true,
      actions: [
        {
          label: input.translate("common.retry"),
          onClick: () => {
            if (invoked || directoryBootstrap.get(key) !== attempt || !retry.canRun()) return
            invoked = true
            retry.run()
          },
        },
      ],
    })
  }
  const loading = input.store.status !== "complete"
  const seededProject = projectID(input.directory, input.global.project)
  const seededPath = input.global.path.directory === input.directory ? input.global.path : undefined
  if (seededProject) input.setStore("project", seededProject)
  if (seededPath) input.setStore("path", seededPath)
  if (Object.keys(input.store.config).length === 0 && Object.keys(input.global.config).length > 0) {
    input.setStore("config", reconcile(input.global.config, { merge: false }))
  }
  if (loading) input.setStore("status", "partial")
  ;(async () => {
    const slow = [
      () => Promise.resolve(input.loadSessions(input.directory)),
      () =>
        input.queryClient.ensureQueryData(
          loadAgentsQuery(input.scope, input.directory, input.api.agent, input.sdk, input.protocol, sourceCurrent),
        ),
      () =>
        read(() => input.sdk.config.get()).then((x) => {
          if (current()) input.setStore("config", reconcile(x.data!, { merge: false }))
        }),
      () =>
        read(() =>
          (async () => {
            const kind = await input.protocol
            assertBootstrapReadCurrent(current)
            if (kind !== "v1") return
            const x = await input.sdk.session.status()
            assertBootstrapReadCurrent(current)
            if (!input.session) {
              input.setStore("session_status", x.data!)
              return
            }
            const statuses = x.data ?? {}
            input.session.set(
              "session_status",
              produce((draft) => {
                for (const sessionID of Object.keys(draft)) {
                  if (statuses[sessionID]) continue
                  if (input.session?.get(sessionID)?.directory === input.directory) delete draft[sessionID]
                }
              }),
            )
            for (const [sessionID, status] of Object.entries(statuses)) {
              input.session.set("session_status", sessionID, reconcile(status))
            }
            await Promise.all(
              Object.keys(statuses).map((sessionID) => input.session!.resolve(sessionID).catch(() => undefined)),
            )
          })(),
        ),
      !seededProject &&
        (() =>
          read(() => input.api.project.current({ location: { directory: input.directory } })).then((project) => {
            if (current()) input.setStore("project", project.id)
          })),
      !seededPath &&
        (() =>
          input.queryClient
            .ensureQueryData(loadPathQuery(input.scope, input.directory, input.api.path, sourceCurrent))
            .then((data) => {
              if (!current()) return
              const next = projectID(data.directory ?? input.directory, input.global.project)
              if (next) input.setStore("project", next)
            })),
      () =>
        read(() => input.api.vcs.get({ location: { directory: input.directory } })).then((result) => {
          if (!current()) return
          const next = { branch: result.data.branch, default_branch: result.data.defaultBranch }
          input.setStore("vcs", next)
          if (next) input.vcsCache.setStore("value", next)
        }),
      input.mcp &&
        (() =>
          loadCommands(input.directory, input.api.command, input.sdk, input.protocol, current).then((commands) => {
            if (current()) input.setStore("command", commands)
          })),
      () =>
        input.queryClient.fetchQuery(
          loadReferencesQuery(input.scope, input.directory, input.api.reference, input.sdk, input.protocol),
        ),
      () =>
        read(() =>
          (async () => {
            const kind = await input.protocol
            assertBootstrapReadCurrent(current)
            if (kind === "v1") return (await input.sdk.permission.list()).data ?? []
            return input.api.permission.request
              .list({ location: { directory: input.directory } })
              .then((result) => result.data.map(normalizePermissionRequest))
          })(),
        ).then((permissions) => {
          if (!current()) return
          const ids = permissions.map((permission) => permission.sessionID)
          const grouped = groupBySession(permissions.filter((permission) => !!permission.id && !!permission.sessionID))
          const warm = input.session
            ? Promise.all(ids.map((sessionID) => input.session!.resolve(sessionID))).then(() => undefined)
            : warmSessions({
                ids,
                store: input.store,
                setStore: input.setStore,
                api: input.api.session,
                isCurrent: current,
              })
          return warm.then(() => {
            if (!current()) return
            return batch(() => {
              const current = input.session?.data.permission ?? input.store.permission
              for (const sessionID of Object.keys(current)) {
                if (grouped[sessionID]) continue
                if (input.session?.get(sessionID)?.directory !== input.directory) continue
                if (input.session) input.session.set("permission", sessionID, [])
                if (!input.session) input.setStore("permission", sessionID, [])
              }
              for (const [sessionID, permissions] of Object.entries(grouped)) {
                const value = reconcile(
                  permissions.filter((p) => !!p?.id).sort((a, b) => cmp(a.id, b.id)),
                  { key: "id" },
                )
                if (input.session) input.session.set("permission", sessionID, value)
                if (!input.session) input.setStore("permission", sessionID, value)
              }
            })
          })
        }),
      async () => {
        const snapshot = input.watchQuestionSnapshot?.()
        const currentQuestion = (sessionID: string) => snapshot?.isCurrent(sessionID) !== false
        try {
          const questions = await read(async () => {
            const kind = await input.protocol
            assertBootstrapReadCurrent(current)
            if (kind === "v1") return (await input.sdk.question.list()).data ?? []
            return input.api.question.request
              .list({ location: { directory: input.directory } })
              .then((result) => result.data)
          })
          if (!current()) return
          const grouped = groupBySession(
            questions.filter((q) => q.id && q.sessionID && currentQuestion(q.sessionID)) as QuestionRequest[],
          )
          const ids = Object.keys(grouped)
          const session = input.session
          if (session) await Promise.all(ids.map((sessionID) => session.resolve(sessionID)))
          else {
            await warmSessions({
              ids,
              store: input.store,
              setStore: input.setStore,
              api: input.api.session,
              isCurrent: current,
            })
          }
          if (!current()) return
          batch(() => {
            const existing = session?.data.question ?? input.store.question
            for (const sessionID of Object.keys(existing)) {
              if (!currentQuestion(sessionID) || grouped[sessionID]) continue
              if (session?.get(sessionID)?.directory !== input.directory) continue
              if (session) session.set("question", sessionID, [])
              else input.setStore("question", sessionID, [])
            }
            for (const [sessionID, questions] of Object.entries(grouped)) {
              if (!currentQuestion(sessionID)) continue
              const value = reconcile(questions.sort((a, b) => cmp(a.id, b.id)), { key: "id" })
              if (session) session.set("question", sessionID, value)
              else input.setStore("question", sessionID, value)
            }
          })
        } finally {
          snapshot?.release()
        }
      },
      () => Promise.resolve(input.loadSessions(input.directory)),
      input.mcp &&
        (() =>
          input.queryClient.fetchQuery(
            loadMcpQuery(input.scope, input.directory, input.api.mcp, undefined, undefined, sourceCurrent),
          )),
      input.mcp &&
        (() =>
          input.queryClient.fetchQuery(
            loadMcpResourcesQuery(input.scope, input.directory, input.api.mcp, undefined, undefined, sourceCurrent),
          )),
      () =>
        input.queryClient
          .fetchQuery(loadProvidersQuery(input.scope, input.directory, input.api, input.sdk, input.protocol, sourceCurrent))
          .catch((error: unknown) => reportFailure(error)),
    ].filter(Boolean) as (() => Promise<any>)[]

    await waitForPaint()
    if (!current()) return
    const slowErrs = errors(await runAll(slow))
    if (!current()) return
    const actionableSlowErrs = slowErrs.filter((error) => !isClientClosedRequestError(error))
    if (actionableSlowErrs.length > 0) {
      console.error("Failed to finish bootstrap instance", actionableSlowErrs[0])
      const first = actionableSlowErrs[0]
      reportFailure(first)
      const transient = isTransientBootstrapReadError(first)
      const other = actionableSlowErrs.findIndex((error) => isTransientBootstrapReadError(error) !== transient)
      if (other !== -1) reportFailure(actionableSlowErrs[other])
    }

    if (loading && actionableSlowErrs.length === 0) input.setStore("status", "complete")
  })()
}
