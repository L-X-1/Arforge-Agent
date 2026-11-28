import type { Session } from "@arforge-ai/sdk/v2/client"
import { preloadMarkdown } from "@arforge-ai/session-ui/markdown-cache"
import { useDialog } from "@arforge-ai/ui/context/dialog"
import { useMarked } from "@arforge-ai/ui/context/marked"
import { useQuery, useQueryClient } from "@tanstack/solid-query"
import { DateTime } from "luxon"
import { type Accessor, createEffect, createMemo, createRoot, type JSX, on, onCleanup, startTransition } from "solid-js"
import { produce } from "solid-js/store"
import { useCommand } from "@/context/command"
import {
  loadHomeSessionIndex,
  retainHomeSessions,
  type HomeSessionEvent,
  type HomeSessionEvents,
} from "@/context/global-sync/home-session-index"
import type { LocalProject } from "@/context/layout"
import { useLanguage } from "@/context/language"
import { ServerConnection } from "@/context/server"
import { sessionHasOpenTab, useTabs } from "@/context/tabs"
import { displayName, errorMessage, projectForSession } from "@/pages/layout/helpers"
import { useSessionTabAvatarState } from "@/pages/layout/project-avatar-state"
import { pathKey } from "@/utils/path-key"
import { normalizeSessionInfo } from "@/utils/session"
import { createCompatibleApi } from "@/utils/server-compat"
import { createScopeRequestGuard } from "@/utils/scope-request"
import {
  applyPinnedNavigationEvent,
  filterRemovedNavigationSessions,
  loadPinnedNavigationSessions,
  mergePinnedNavigationSessions,
  pinnedNavigationEventsKey,
  pinnedNavigationQueryKey,
  pinnedNavigationRemoved,
  pinnedNavigationRevision,
  retainPinnedNavigationRecords,
  type NavigationTarget,
  type PinnedNavigationEvents,
} from "../layout/workspace-shell-state"
import { showToast } from "@/utils/toast"
import { Binary } from "@arforge-ai/core/util/binary"
import { archiveSessionWithRecovery, sessionArchiveRecovery } from "../home-session-archive"
import { refreshHomeArchiveQueries } from "@/context/global-sync/home-archive-queries"
import type { HomeController } from "./home-controller"

const HOME_SESSION_LIMIT = 64
export type HomeSessionRecord = {
  session: Session
  project: LocalProject
  projectName: string
}

export type HomeSessionGroup = {
  id: "today" | "yesterday" | "older"
  title: string
  sessions: HomeSessionRecord[]
}

export type OpenSessionOptions = { background?: boolean }

export function createHomeSessionsController(
  home: HomeController,
  options: { navigationOnly?: boolean; enabled?: () => boolean; pins?: () => NavigationTarget[] } = {},
) {
  const tabs = useTabs()
  const command = useCommand()
  const dialog = useDialog()
  const language = useLanguage()
  const marked = useMarked()
  const queryClient = useQueryClient()
  const archiveGuard = createScopeRequestGuard(() => String(home.server.healthScope()))
  const archiving = new Set<string>()
  createEffect(() => { archiveGuard.current() })
  onCleanup(() => archiveGuard.invalidate())
  const projectDirectories = createMemo(() => {
    const project = home.project.selected()
    if (!project) return home.project.list().flatMap(directories)
    return directories(project)
  })
  const projectByID = createMemo(
    () => new Map(home.project.list().flatMap((project) => (project.id ? [[project.id, project] as const] : []))),
  )
  const homeSessions = () => home.server.focusedSync().homeSessions
  const sessionEventLoad = useQuery(() => ({
    queryKey: homeSessions().eventsKey,
    queryFn: async (): Promise<HomeSessionEvents> => ({ sequence: 0, entries: [] }),
    initialData: { sequence: 0, entries: [] } satisfies HomeSessionEvents,
    enabled: false,
  }))
  const sessionLoad = useQuery(() => ({
    queryKey: homeSessions().indexKey,
    enabled: !!home.server.focusedContext() && (options.enabled?.() ?? true),
    queryFn: async ({ signal }) => {
      const ctx = home.server.focusedContext()
      if (!ctx) return { sessions: [], eventSequence: 0 }
      const cache = homeSessions()
      const eventSequence = cache.eventSequence()
      const index = await loadHomeSessionIndex(
        (input, options) => ctx.sdk.client.v2.session.list(input, options),
        eventSequence,
        signal,
      )
      cache.complete(eventSequence)
      return index
    },
    retry: false,
    staleTime: 30_000,
    refetchOnMount: true,
    refetchOnReconnect: true,
  }))
  const focusedKey = () => {
    const conn = home.server.focused()
    return conn ? ServerConnection.key(conn) : ""
  }
  const pinTargets = createMemo(() => {
    const allowed = new Set(projectDirectories().map(pathKey))
    return (options.pins?.() ?? []).filter((target) =>
      target.server === focusedKey() && allowed.has(pathKey(target.directory)))
  })
  const pinnedEventsLoad = useQuery(() => ({
    queryKey: pinnedNavigationEventsKey(focusedKey()),
    queryFn: async (): Promise<PinnedNavigationEvents> => ({}),
    initialData: {} as PinnedNavigationEvents,
    enabled: false,
  }))
  const pinnedLoad = useQuery(() => {
    // Capture both context and targets before awaiting; never resolve via a later selection.
    const ctx = home.server.focusedContext()
    const targets = pinTargets()
    return {
      queryKey: pinnedNavigationQueryKey(focusedKey(), targets),
      enabled: !!ctx && targets.length > 0 && (options.enabled?.() ?? true),
      queryFn: ({ signal }: { signal: AbortSignal }) => loadPinnedNavigationSessions<Session>(
        ctx ? targets.filter((target) => !pinnedNavigationRemoved(queryClient, target)) : [],
        async (target) => {
          const api = createCompatibleApi({
            protocol: ctx!.sdk.protocol,
            current: ctx!.sdk.currentApi,
            legacy: (directory) => ctx!.sdk.createClient({ directory: directory ?? target.directory, throwOnError: true }),
            directory: target.directory,
          })
          return normalizeSessionInfo(await api.session.get({ sessionID: target.sessionID }))
        },
        signal,
        (target) => pinnedNavigationRevision(queryClient, target),
      ),
      retry: false,
      staleTime: 30_000,
      refetchOnMount: true,
      refetchOnReconnect: true,
    }
  })
  createEffect(on(home.server.list, (servers) => {
    const disposers = servers.map((conn) => {
      const server = ServerConnection.key(conn)
      return home.server.context(conn).sdk.event.listen(({ details }) => {
        if (details.type === "session.created" || details.type === "session.updated" || details.type === "session.deleted")
          applyPinnedNavigationEvent(queryClient, server, details)
      })
    })
    onCleanup(() => disposers.forEach((dispose) => dispose()))
  }))
  const indexedSessions = createMemo(() => {
    const indexed = homeSessions().sessions(sessionLoad.data, sessionEventLoad.data)
    return filterRemovedNavigationSessions(
      mergePinnedNavigationSessions(
        retainHomeSessions(indexed, HOME_SESSION_LIMIT, Date.now()),
        indexed,
        pinnedLoad.isPending ? [] : (pinnedLoad.data?.entries ?? []),
        pinTargets(),
        focusedKey(),
      ),
      focusedKey(),
      pinnedEventsLoad.data ?? {},
    )
  })
  const allRecords = createMemo(() =>
    buildHomeSessionRecords({
      sessions: indexedSessions,
      projectDirectories,
      projects: home.project.list,
      projectByID,
    }),
  )
  const records = createMemo(() => retainPinnedNavigationRecords(allRecords(), pinTargets(), focusedKey(), HOME_SESSION_LIMIT))
  const groups = createMemo(() => groupSessions(records(), language))
  const prefetched = new Set<string>()

  createEffect(() => {
    if (options.navigationOnly) return
    const ctx = home.server.focusedContext()
    const conn = home.server.focused()
    if (!ctx || !conn) return
    records()
      .slice(0, 2)
      .forEach((record) => {
        const key = `${ServerConnection.key(conn)}\0${record.session.id}`
        if (prefetched.has(key)) return
        prefetched.add(key)
        createRoot((dispose) => {
          try {
            void ctx.sync.session
              .sync(record.session.id)
              .then(() =>
                Promise.all(
                  (ctx.sync.session.data.message[record.session.id] ?? []).flatMap((message) =>
                    (ctx.sync.session.data.part[message.id] ?? []).flatMap((part) => {
                      if (part.type !== "text" || !part.text) return []
                      return preloadMarkdown(part.text, part.id, marked)
                    }),
                  ),
                ),
              )
              .catch(() => {})
              .finally(dispose)
          } catch {
            dispose()
          }
        })
      })
  })

  if (!options.navigationOnly) command.register("home.palette", () => [
    {
      id: "command.palette",
      title: language.t("command.palette"),
      hidden: true,
      onSelect: async () => {
        const conn = home.server.focused()
        if (!conn) return
        const ctx = home.server.focusedContext()
        if (!ctx) return
        const { DialogHomeCommandPaletteV2 } = await import("@/components/dialog-command-palette-v2")
        void dialog.show(() => (
          <DialogHomeCommandPaletteV2
            server={conn}
            onSelectSession={(entry) => {
              if (!entry.sessionID || !entry.directory || !entry.server) return
              const sessionID = entry.sessionID
              const server = entry.server
              const directory = entry.project?.worktree ?? entry.directory
              ctx.projects.open(directory)
              ctx.projects.touch(directory)
              void startTransition(() => {
                const tab = tabs.addSessionTab({ server, sessionId: sessionID })
                tabs.select(tab)
              })
            }}
          />
        ))
      },
    },
  ])

  return {
    copy: {
      language,
    },
    data: {
      records,
      groups,
      loading: () => sessionLoad.isLoading,
      retrying: () => sessionLoad.isError && sessionLoad.isFetching,
      error: () => sessionLoad.error,
      pinFailures: () => pinnedLoad.error ? 1 : pinnedLoad.isPending ? 0 : (pinnedLoad.data?.failures.length ?? 0),
      retry: () => Promise.all([sessionLoad.refetch(), pinnedLoad.refetch()]),
      searchRecords: allRecords,
    },
    session: {
      showProjectName: () => !home.project.selected(),
      server: () => home.selection.value().server,
      canCreate: () => !!home.project.newSession(),
      create: home.project.openNewSession,
      open: (session: Session, options?: OpenSessionOptions) => {
        const directoryKey = pathKey(session.directory)
        const project =
          home.project
            .list()
            .find(
              (item) =>
                pathKey(item.worktree) === directoryKey ||
                item.sandboxes?.some((sandbox) => pathKey(sandbox) === directoryKey),
            ) ?? projectForSession(session, home.project.list(), projectByID())
        const conn = home.server.focused()
        if (!conn) return
        const directory = project?.worktree ?? session.directory
        const ctx = home.server.focusedContext()
        if (!ctx) return
        ctx.projects.open(directory)
        if (options?.background) {
          tabs.addSessionTab({ server: ServerConnection.key(conn), sessionId: session.id })
          return
        }
        ctx.projects.touch(directory)
        void startTransition(() => {
          const tab = tabs.addSessionTab({ server: ServerConnection.key(conn), sessionId: session.id })
          tabs.select(tab)
        })
      },
      archive: async (session: Session) => {
        const conn = home.server.focused()
        const ctx = home.server.focusedContext()
        if (!conn || !ctx) return
        const scope = archiveGuard.capture()
        const requestKey = JSON.stringify([scope.generation, pathKey(session.directory), session.id])
        if (archiving.has(requestKey)) return
        archiving.add(requestKey)
        const current = () => archiveGuard.isCurrent(scope) && home.server.focusedContext() === ctx
        const [, setStore] = ctx.sync.child(session.directory)
        try {
          await archiveSessionWithRecovery({
            server: ServerConnection.key(conn),
            session,
            archive: (sessionID) => ctx.sdk.api.session.archive({ sessionID, directory: session.directory }),
            remove: () =>
              setStore(
                produce((draft) => {
                  const match = Binary.search(draft.session, session.id, (item) => item.id)
                  if (match.found) draft.session.splice(match.index, 1)
                }),
              ),
            onArchived: async (confirmedAt) => {
              const server = ServerConnection.key(conn)
              const event: HomeSessionEvent = {
                type: "session.updated",
                properties: {
                  sessionID: session.id,
                  info: { ...session, time: { ...session.time, archived: confirmedAt ?? Date.now() } },
                },
              }
              applyPinnedNavigationEvent(queryClient, server, event)
              await refreshHomeArchiveQueries(queryClient, server)
            },
            onError: (cause) =>
              showToast({
                title: language.t("common.requestFailed"),
                description: errorMessage(cause, language.t("common.requestFailed")),
              }),
            applyAcknowledged: current,
            recovery: sessionArchiveRecovery(ctx.sdk, session, language, current),
          })
        } finally {
          archiving.delete(requestKey)
        }
      },
    },
    tab: {
      isOpen: (record: HomeSessionRecord) =>
        sessionHasOpenTab(tabs.store, home.selection.value().server, record.session),
    },
  }
}

function directories(project: LocalProject) {
  return [project.worktree, ...(project.sandboxes ?? [])]
}

function buildHomeSessionRecords(input: {
  sessions: () => Session[]
  projectDirectories: () => string[]
  projects: () => LocalProject[]
  projectByID: () => Map<string, LocalProject>
}) {
  const directories = new Set(input.projectDirectories().map(pathKey))
  const sessions = input.sessions().filter((session) => directories.has(pathKey(session.directory)))
  return [...new Map(sessions.map((session) => [JSON.stringify([pathKey(session.directory), session.id]), session] as const)).values()]
    .sort((a, b) => (b.time.updated ?? b.time.created) - (a.time.updated ?? a.time.created))
    .flatMap((session) => {
      const directory = pathKey(session.directory)
      const project =
        input
          .projects()
          .find(
            (item) =>
              pathKey(item.worktree) === directory || item.sandboxes?.some((sandbox) => pathKey(sandbox) === directory),
          ) ?? projectForSession(session, input.projects(), input.projectByID())
      if (!project) return []
      return { session, project, projectName: displayName(project) }
    })
}

export function homeSessionSearchKey(record: HomeSessionRecord) {
  return `${pathKey(record.session.directory)}:${record.session.id}`
}

function groupSessions(records: HomeSessionRecord[], language: ReturnType<typeof useLanguage>): HomeSessionGroup[] {
  const now = DateTime.local()
  const yesterday = now.minus({ days: 1 })
  const todaySessions = records.filter((record) =>
    DateTime.fromMillis(record.session.time.updated ?? record.session.time.created).hasSame(now, "day"),
  )
  const yesterdaySessions = records.filter((record) =>
    DateTime.fromMillis(record.session.time.updated ?? record.session.time.created).hasSame(yesterday, "day"),
  )
  const olderSessions = records.filter((record) => {
    const time = DateTime.fromMillis(record.session.time.updated ?? record.session.time.created)
    return !time.hasSame(now, "day") && !time.hasSame(yesterday, "day")
  })
  const olderTitle =
    todaySessions.length === 0 && yesterdaySessions.length === 0
      ? language.t("sidebar.project.recentSessions")
      : language.t("home.sessions.group.older")
  return [
    { id: "today" as const, title: language.t("home.sessions.group.today"), sessions: todaySessions },
    { id: "yesterday" as const, title: language.t("home.sessions.group.yesterday"), sessions: yesterdaySessions },
    { id: "older" as const, title: olderTitle, sessions: olderSessions },
  ].filter((group) => group.sessions.length > 0)
}

export type HomeSessionsController = ReturnType<typeof createHomeSessionsController>

export function HomeSessionStatusController(props: {
  server: Accessor<ServerConnection.Key>
  record: HomeSessionRecord
  isOpenTab: (record: HomeSessionRecord) => boolean
  render: (state: { unread: Accessor<boolean>; loading: Accessor<boolean>; open: Accessor<boolean> }) => JSX.Element
}) {
  const avatar = useSessionTabAvatarState(
    props.server,
    () => props.record.session.directory,
    () => props.record.session.id,
  )
  return props.render({
    unread: avatar.unread,
    loading: avatar.loading,
    open: () => props.isOpenTab(props.record),
  })
}
