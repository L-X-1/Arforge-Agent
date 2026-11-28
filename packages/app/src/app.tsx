import "@/index.css"
import { I18nProvider } from "@arforge-ai/ui/context"
import { DialogProvider } from "@arforge-ai/ui/context/dialog"
import { FileComponentProvider } from "@arforge-ai/ui/context/file"
import { MarkedProvider } from "@arforge-ai/ui/context/marked"
import { File } from "@arforge-ai/session-ui/file"
import { Font } from "@arforge-ai/ui/font"
import { Splash } from "@arforge-ai/ui/logo"
import { ThemeProvider } from "@arforge-ai/ui/theme/context"
import { MetaProvider } from "@solidjs/meta"
import {
  type BaseRouterProps,
  Navigate,
  Route,
  Router,
  useLocation,
  useNavigate,
  useParams,
  useSearchParams,
} from "@solidjs/router"
import { QueryClient, QueryClientProvider, useQueryClient } from "@tanstack/solid-query"
import { Effect } from "effect"
import { base64Encode } from "@arforge-ai/core/util/encode"
import {
  type Component,
  createEffect,
  createMemo,
  createRenderEffect,
  createResource,
  createRoot,
  createSignal,
  ErrorBoundary,
  For,
  type JSX,
  lazy,
  on,
  onCleanup,
  Suspense,
  type ParentProps,
  Show,
  untrack,
} from "solid-js"
import { createStore } from "solid-js/store"
import { Dynamic } from "solid-js/web"
import { makeEventListener } from "@solid-primitives/event-listener"
import { CommandProvider, useCommand, type CommandOption } from "@/context/command"
import { RouteLoadingFallback } from "@/components/route-loading-fallback"
import { CommentsProvider } from "@/context/comments"
import { FileProvider } from "@/context/file"
import { ServerSDKProvider, type ServerSDK } from "@/context/server-sdk"
import { ServerSyncProvider, useServerSync } from "@/context/server-sync"
import { GlobalProvider, useGlobal } from "@/context/global"
import { observeHomeArchiveUpdates } from "@/context/global-sync/home-archive-queries"
import { HighlightsProvider } from "@/context/highlights"
import { LanguageProvider, type Locale, useLanguage } from "@/context/language"
import { LayoutProvider } from "@/context/layout"
import { ModelsProvider } from "@/context/models"
import { NotificationProvider } from "@/context/notification"
import { PermissionProvider } from "@/context/permission"
import { ControlApprovalProvider } from "@/context/control-approval"
import { usePlatform } from "@/context/platform"
import { PromptProvider } from "@/context/prompt"
import { ServerConnection, ServerProvider, serverName, useServer } from "@/context/server"
import { SettingsProvider, useSettings } from "@/context/settings"
import { DraftTabsScopeProvider, TabsProvider, useTabs, type DraftTab } from "@/context/tabs"
import { SDKProvider, useSDK } from "@/context/sdk"
import { WslServersProvider } from "@/wsl/context"
import DirectoryLayout, { DirectoryDataProvider } from "@/pages/directory-layout"
import LegacyLayout from "@/pages/layout"
import NewLayout from "@/pages/layout-new"
import { ErrorPage } from "./pages/error"
import { useCheckServerHealth } from "./utils/server-health"
import { legacySessionHref, legacySessionServer, requireServerKey, sessionHref } from "./utils/session-route"
import { createSessionLineage } from "@/pages/session/session-lineage"
import { preloadNewSessionRoute } from "@/utils/new-session-route"
import { useSettingsDialog } from "@/components/settings-dialog"
import { ControlApprovalCenter } from "@/components/control-approval/control-approval-center"
import { ControlOperationRecovery } from "@/components/control-operation-recovery"
import { OnboardingProvider } from "@/context/onboarding"

import { NewHome } from "@/pages/home"
import { createHomeController, type HomeController } from "@/pages/home/home-controller"
import { createLogExportAction } from "@/utils/log-export-action"
import { showToast } from "@/utils/toast"
import { HomeProjectPicker } from "@/pages/home/home-project-picker"
import { homeCopy } from "@/pages/home/home-copy"
import { activeDraftID, sameDraftSource, type DraftSource } from "@/pages/home-compose/home-draft-state"
import { LegacyHome } from "@/pages/home/legacy-home"
import SettingsPage from "@/pages/settings"

const NewSession = lazy(preloadNewSessionRoute)
const HomeComposer = lazy(() =>
  import("@/pages/home-compose/home-compose").then((module) => ({ default: module.HomeCompose })),
)
const SessionPage = lazy(async () => {
  const module = await import("@/pages/session")
  return { default: module.SessionPage }
})
const SessionRouteErrorBoundary = lazy(async () => {
  const module = await import("@/pages/session")
  return { default: module.SessionRouteErrorBoundary }
})
const TargetSessionRouteContent = lazy(async () => {
  const module = await import("@/pages/session")
  return { default: module.TargetSessionRouteContent }
})

const SessionRoute = () => {
  const settings = useSettings()
  const params = useParams()
  const [search] = useSearchParams<{ draftId?: string; prompt?: string }>()
  const sdk = useSDK()
  const server = useServer()
  const tabs = useTabs()

  if (params.id && settings.general.newLayoutDesigns()) {
    const sessionID = params.id
    return (
      <Show when={tabs.ready()}>
        {(_) => {
          const persisted = tabs.store.filter((item) => item.type === "session")
          return <Navigate href={sessionHref(legacySessionServer(persisted, sessionID, server.key), sessionID)} />
        }}
      </Show>
    )
  }

  // When the new layout is enabled, the legacy new-session route (/:dir/session with no id)
  // is replaced by a draft at /new-session?draftId=…
  createEffect(() => {
    if (!settings.general.newLayoutDesigns()) return
    if (params.id || search.draftId) return
    if (!tabs.ready() || !sdk().directory) return
    tabs.newDraft({ server: server.key, directory: sdk().directory }, search.prompt)
  })

  return (
    <SessionRouteErrorBoundary sessionID={params.id}>
      <SessionPage />
    </SessionRouteErrorBoundary>
  )
}

function TargetServerRoute(props: ParentProps) {
  const params = useParams<{ serverKey: string; id: string }>()
  const global = useGlobal()
  const serverKey = createMemo(() => (params.serverKey ? requireServerKey(params.serverKey) : undefined))
  const conn = createMemo(() => {
    const key = serverKey()
    if (!key) return
    return global.servers.list().find((item) => ServerConnection.key(item) === key)
  })

  return (
    // Owns the server-identity remount. Session changes must NOT remount this
    // subtree (SessionRouteErrorBoundary resets and createSessionLineage
    // re-resolves reactively instead); both rely on this key for server changes.
    <Show when={serverKey()} keyed>
      <ServerSDKProvider server={conn}>
        <ServerSyncProvider server={conn}>{props.children}</ServerSyncProvider>
      </ServerSDKProvider>
    </Show>
  )
}

const TargetSessionRoute = () => (
  <TargetServerRoute>
    <TargetSessionRouteContent />
  </TargetServerRoute>
)

function LegacyTargetSessionRoute() {
  const params = useParams<{ serverKey: string; id: string }>()
  const serverKey = createMemo(() => (params.serverKey ? requireServerKey(params.serverKey) : undefined))
  return (
    <TargetServerRoute>
      <SessionRouteErrorBoundary sessionID={params.id} serverKey={serverKey()}>
        <LegacyTargetSessionRedirect />
      </SessionRouteErrorBoundary>
    </TargetServerRoute>
  )
}

function LegacyTargetSessionRedirect() {
  const params = useParams<{ id: string }>()
  const navigate = useNavigate()
  const sync = useServerSync()
  const current = createSessionLineage(
    () => params.id,
    () => sync().session.lineage,
  )

  createEffect(() => {
    const directory = current()?.session.directory
    if (!directory) return
    navigate(legacySessionHref(directory, params.id), { replace: true })
  })

  return null
}

// Wraps the non-draft routes. They are gated on (and keyed to) the globally selected
// server via ServerKey, then provide the server-scoped shell for that server.
function SelectedServerProviders(props: ParentProps) {
  return (
    <ServerKey>
      <ServerSDKProvider>
        <ServerSyncProvider>{props.children}</ServerSyncProvider>
      </ServerSDKProvider>
    </ServerKey>
  )
}

function LegacyServerLayout(props: ParentProps<{ serverScoped?: JSX.Element }>) {
  return (
    <SelectedServerProviders>
      <LegacyServerScopedShell serverScoped={props.serverScoped}>{props.children}</LegacyServerScopedShell>
    </SelectedServerProviders>
  )
}

function DraftRoute() {
  const [search] = useSearchParams<{ draftId?: string }>()
  const settings = useSettings()
  const tabs = useTabs()
  return (
    <Show when={tabs.ready()}>
      <Show
        when={tabs.store.find((tab): tab is DraftTab => tab.type === "draft" && tab.draftID === search.draftId)}
        keyed
        fallback={<Navigate href="/" />}
      >
        {(draft) => (
          <Show
            when={settings.general.newLayoutDesigns()}
            fallback={<Navigate href={`/${base64Encode(draft.directory)}/session`} />}
          >
            <ResolvedDraftRoute draft={draft} />
          </Show>
        )}
      </Show>
    </Show>
  )
}

function ResolvedDraftRoute(props: { draft: DraftTab; home?: HomeController }) {
  // A disposed composer's async callbacks retain their original SDK and draft
  // actions. A later server/directory selection gets a new provider subtree.
  const snapshot = createMemo(() => ({ ...props.draft }), undefined, {
    equals: (left, right) => !!left && left.draftID === right.draftID && sameDraftSource(left, right),
  })
  return (
    <Show when={snapshot()} keyed>
      {(draft) => <ResolvedDraftProviders draft={draft} home={props.home} />}
    </Show>
  )
}

function ResolvedDraftProviders(props: { draft: DraftTab; home?: HomeController }) {
  const global = useGlobal()
  const location = useLocation()
  const draft = { ...props.draft }
  const conn = global.servers.list().find((item) => ServerConnection.key(item) === draft.server)
  const directory = () => draft.directory
  const serverKey = () => draft.server
  const active = () => {
    if (activeDraftID(location.pathname, location.search) !== draft.draftID) return false
    if (!props.home) return true
    const selection = props.home.selection.value()
    return !!selection.directory && sameDraftSource({ server: selection.server, directory: selection.directory }, draft)
  }
  const retarget = props.home ? (source: DraftSource) => props.home!.selection.set(source) : undefined

  return (
    <Show when={conn}>
      <DraftTabsScopeProvider draft={draft} active={active} retarget={retarget}>
        <ServerSDKProvider server={() => conn}>
          <ServerSyncProvider server={() => conn}>
            <ModelsProvider directory={directory}>
              <SDKProvider directory={directory}>
                <DirectoryDataProvider directory={directory} server={serverKey} draftID={draft.draftID}>
                  <DraftProviders>
                    <Suspense fallback={<RouteLoadingFallback />}>
                      <Show when={props.home} fallback={<NewSession />}>
                        <HomeComposer />
                      </Show>
                    </Suspense>
                  </DraftProviders>
                </DirectoryDataProvider>
              </SDKProvider>
            </ModelsProvider>
          </ServerSyncProvider>
        </ServerSDKProvider>
      </DraftTabsScopeProvider>
    </Show>
  )
}

function HomeRoute() {
  const home = createHomeController()
  const tabs = useTabs()
  const language = useLanguage()
  const location = useLocation()
  const [search, setSearch] = useSearchParams<{ draftId?: string; history?: string; archived?: string }>()
  const [state, setState] = createStore({ error: "", retry: 0 })
  let request = 0
  let initialized = false
  let lastDraftID: string | undefined
  onCleanup(() => {
    request++
  })
  const source = createMemo<DraftSource | undefined>(
    () => {
      const conn = home.server.focused()
      const project = home.project.newSession()
      if (!conn || !project) return
      const selected = home.selection.value().directory
      const server = ServerConnection.key(conn)
      const directory =
        selected &&
        [project.worktree, ...(project.sandboxes ?? [])].some((directory) =>
          sameDraftSource({ server, directory }, { server, directory: selected }),
        )
          ? selected
          : project.worktree
      return { server, directory }
    },
    undefined,
    { equals: (left, right) => left === right || (!!left && !!right && sameDraftSource(left, right)) },
  )

  createEffect(() => {
    if (!tabs.ready()) return
    const preferredID = search.draftId
    const preferred = tabs.store.find(
      (tab): tab is DraftTab => tab.type === "draft" && !!tab.home && tab.draftID === preferredID,
    )
    const changedURL = !initialized || preferredID !== lastDraftID
    initialized = true
    lastDraftID = preferredID
    const target = source()
    const revision = ++request
    state.retry
    if (search.history === "1" || search.archived === "1") return
    // Explicit navigation to a home draft restores its source. A sidebar source
    // change with the same URL instead selects a different, independent draft.
    if (changedURL && preferred && (!target || !sameDraftSource(preferred, target))) {
      const conn = home.server.list().find((conn) => ServerConnection.key(conn) === preferred.server)
      if (conn) home.server.context(conn).projects.open(preferred.directory)
      home.selection.set({ server: preferred.server, directory: preferred.directory })
      return
    }
    if (!target) return
    if (preferred && sameDraftSource(preferred, target)) {
      untrack(() => {
        setState("error", "")
        const selection = home.selection.value()
        if (selection.server !== target.server || selection.directory !== target.directory) home.selection.set(target)
      })
      return
    }
    untrack(() => {
      setState("error", "")
      void tabs
        .ensureHomeDraft(target, preferredID)
        .then((draft) => {
          if (
            revision !== request ||
            location.pathname !== "/" ||
            !source() ||
            !sameDraftSource(source()!, target) ||
            !sameDraftSource(draft, target)
          )
            return
          home.selection.set({ server: draft.server, directory: draft.directory })
          setSearch({ draftId: draft.draftID }, { replace: true })
        })
        .catch((error) => {
          if (revision === request) setState("error", error instanceof Error ? error.message : String(error))
        })
    })
  })
  const draft = createMemo(() => {
    const target = source()
    if (!target) return
    return tabs.store.find(
      (tab): tab is DraftTab =>
        tab.type === "draft" && !!tab.home && tab.draftID === search.draftId && sameDraftSource(tab, target),
    )
  })
  return (
    <NewHome
      home={home}
      compose={() => (
        <Show
          when={source()}
          fallback={
            <section class="flex flex-col items-center gap-6">
              <HomeProjectPicker home={home} />
              <h1 class="home-launchpad__title">
                {homeCopy(language.locale(), language.t("session.new.title")).start}
              </h1>
              <p class="text-[13px] text-v2-text-text-muted">{language.t("home.empty.description")}</p>
            </section>
          }
        >
          <Show
            when={!state.error}
            fallback={
              <div class="workspace-sidebar__notice" role="alert">
                <span>{language.t("common.requestFailed")}</span>
                <button type="button" onClick={() => setState("retry", (value) => value + 1)}>
                  {language.t("common.retry")}
                </button>
              </div>
            }
          >
            <Show when={draft()} keyed fallback={<RouteLoadingFallback />}>
              {(draft) => <ResolvedDraftRoute draft={draft} home={home} />}
            </Show>
          </Show>
        </Show>
      )}
    />
  )
}

function UiI18nBridge(props: ParentProps) {
  const language = useLanguage()
  return <I18nProvider value={{ locale: language.intl, t: language.t }}>{props.children}</I18nProvider>
}

declare global {
  interface Window {
    __ARFORGE__?: {
      deepLinks?: string[]
    }
    api?: {
      setTitlebar?: (theme: { mode: "light" | "dark"; scheme?: "system" | "light" | "dark" }) => Promise<void>
      exportDebugLogs?: () => Promise<string>
    }
  }
}

function createAppQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        refetchOnReconnect: false,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
      },
    },
  })
}

function QueryProvider(props: ParentProps) {
  const client = createAppQueryClient()
  return <QueryClientProvider client={client}>{props.children}</QueryClientProvider>
}

function BodyDesignClass() {
  const settings = useSettings()

  createRenderEffect(() => {
    if (typeof document === "undefined") return

    const enabled = settings.general.newLayoutDesigns()
    document.body.toggleAttribute("data-new-layout", enabled)
    document.body.classList.toggle("text-12-regular", !enabled)
    document.body.classList.toggle("font-(family-name:--font-family-text)", enabled)
    document.body.classList.toggle("text-[13px]", enabled)
    document.body.classList.toggle("font-[440]", enabled)
  })

  return null
}

// Server-agnostic providers shared across every route. These live in the shared
// shell (router root) so they stay mounted regardless of the active server/route.
function SharedProviders(props: ParentProps) {
  return (
    <>
      <BodyDesignClass />
      <OnboardingProvider>
        <CommandProvider>
          <DesktopCommands />
          <HighlightsProvider>{props.children}</HighlightsProvider>
        </CommandProvider>
      </OnboardingProvider>
    </>
  )
}

function DesktopCommands() {
  const command = useCommand()
  const language = useLanguage()
  const platform = usePlatform()
  let active = true
  onCleanup(() => {
    active = false
  })
  const exportLogs = createLogExportAction({
    exportLogs: () => platform.exportDebugLogs!(),
    active: () => active,
    notify: (result) => {
      if (result.type === "success") {
        showToast({ title: language.t("desktop.logs.exported"), variant: "success" })
        return
      }
      showToast({
        title: language.t("desktop.logs.exportFailed"),
        description: language.t("desktop.logs.exportFailed.description"),
        variant: "error",
        persistent: true,
        actions: [{ label: language.t("desktop.logs.exportRetry"), onClick: result.retry }],
      })
    },
  })

  command.register("desktop", () => {
    const commands: CommandOption[] = []
    if (platform.platform === "desktop" && platform.exportDebugLogs) {
      commands.push({
        id: "logs.export",
        title: "导出日志",
        category: language.t("command.category.settings"),
        onSelect: () => {
          void exportLogs()
        },
      })
    }
    return commands
  })

  return null
}

// Server-scoped providers shared by the legacy shell and the top-level new shell.
type ServerScopedShellProps = ParentProps<{
  directory?: () => string | undefined
  serverScoped?: JSX.Element
}>

function ServerScopedProviders(props: ServerScopedShellProps) {
  return (
    <LayoutProvider>
      <ControlCenterCommands />
      {props.serverScoped}
      <ModelsProvider directory={props.directory}>{props.children}</ModelsProvider>
    </LayoutProvider>
  )
}

function ControlCenterCommands() {
  const command = useCommand()
  const open = useSettingsDialog("arforge-overview", { restoreAfterReload: true })

  command.register("control-center", () => [
    {
      id: "control-center.open",
      title: "打开 Arforge 控制中心",
      category: "Arforge",
      keybind: "mod+shift+comma",
      onSelect: open,
    },
  ])
  return null
}

function LegacyServerScopedShell(props: ServerScopedShellProps) {
  return (
    <ServerScopedProviders directory={props.directory} serverScoped={props.serverScoped}>
      <LegacyLayout>{props.children}</LegacyLayout>
    </ServerScopedProviders>
  )
}

function NewAppLayout(props: ParentProps<{ serverScoped?: JSX.Element }>) {
  return (
    <SelectedServerProviders>
      <ServerScopedProviders serverScoped={props.serverScoped}>
        <NewLayout>{props.children}</NewLayout>
      </ServerScopedProviders>
    </SelectedServerProviders>
  )
}

// The draft page only renders the prompt composer, so it drops TerminalProvider.
// FileProvider and CommentsProvider stay because PromptInput uses file search and comment context.
function DraftProviders(props: ParentProps) {
  return (
    <FileProvider>
      <PromptProvider>
        <CommentsProvider>{props.children}</CommentsProvider>
      </PromptProvider>
    </FileProvider>
  )
}

export function AppBaseProviders(props: ParentProps<{ locale?: Locale }>) {
  return (
    <MetaProvider>
      <Font />
      <ThemeProvider
        onThemeApplied={(_, mode, scheme) => {
          void window.api?.setTitlebar?.({ mode, scheme })
        }}
      >
        <LanguageProvider locale={props.locale}>
          <UiI18nBridge>
            <ErrorBoundary
              fallback={(error) => {
                return <ErrorPage error={error} />
              }}
            >
              <QueryProvider>
                <WslServersProvider>
                  <DialogProvider>
                    <MarkedProvider>
                      <FileComponentProvider component={File}>{props.children}</FileComponentProvider>
                    </MarkedProvider>
                  </DialogProvider>
                </WslServersProvider>
              </QueryProvider>
            </ErrorBoundary>
          </UiI18nBridge>
        </LanguageProvider>
      </ThemeProvider>
    </MetaProvider>
  )
}

function ConnectionGate(props: ParentProps<{ disableHealthCheck?: boolean; startup?: Promise<void> }>) {
  const server = useServer()
  const checkServerHealth = useCheckServerHealth()

  const [checkMode, setCheckMode] = createSignal<"blocking" | "background">("blocking")

  // performs repeated health check with a grace period for
  // non-http connections, otherwise fails instantly
  const [startupHealthCheck, healthCheckActions] = createResource(() =>
    props.disableHealthCheck
      ? true
      : Effect.gen(function* () {
          if (!server.current) return true
          const { http, type } = server.current

          while (true) {
            const res = yield* Effect.promise(() => checkServerHealth(http))
            if (res.healthy) return true
            if (checkMode() === "background" || type === "http") return false
          }
        }).pipe(
          Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.succeed(false) }),
          Effect.ensuring(Effect.sync(() => setCheckMode("background"))),
          Effect.runPromise,
        ),
  )
  const checking = createMemo(
    () => checkMode() === "blocking" && ["unresolved", "pending"].includes(startupHealthCheck.state),
  )
  const [startup] = createResource(async () => {
    if (!props.startup) return true
    await props.startup.catch((error) => {
      console.error("[startup] startup gate failed", error)
    })
    return true
  })
  const startupChecking = createMemo(
    () => startupHealthCheck.latest === true && ["unresolved", "pending"].includes(startup.state),
  )
  const loading = createMemo(() => checking() || startupChecking())

  return (
    <>
      <Show when={!checking()}>
        <Show
          when={startupHealthCheck.latest}
          fallback={
            <ConnectionError
              onRetry={() => {
                if (checkMode() === "background") void healthCheckActions.refetch()
              }}
              onServerSelected={(key) => {
                setCheckMode("blocking")
                server.setActive(key)
                void healthCheckActions.refetch()
              }}
            />
          }
        >
          {props.children}
        </Show>
      </Show>
      <Show when={loading()}>
        <div class="fixed inset-0 z-[9999] bg-background-base" role="status" aria-label="Arforge 正在初始化" />
      </Show>
    </>
  )
}

function ConnectionError(props: { onRetry?: () => void; onServerSelected?: (key: ServerConnection.Key) => void }) {
  const language = useLanguage()
  const server = useServer()
  const others = () => server.list.filter((s) => ServerConnection.key(s) !== server.key)
  const name = createMemo(() => server.name || server.key)
  const serverToken = "\u0000server\u0000"
  const unreachable = createMemo(() => language.t("app.server.unreachable", { server: serverToken }).split(serverToken))

  const timer = setInterval(() => props.onRetry?.(), 1000)
  onCleanup(() => clearInterval(timer))

  return (
    <div class="h-dvh w-screen flex flex-col items-center justify-center bg-background-base gap-6 p-6">
      <div class="flex flex-col items-center max-w-md text-center">
        <Splash class="w-12 h-15 mb-4" />
        <p class="text-14-regular text-text-base">
          {unreachable()[0]}
          <span class="text-text-strong font-medium">{name()}</span>
          {unreachable()[1]}
        </p>
        <p class="mt-1 text-12-regular text-text-weak">{language.t("app.server.retrying")}</p>
      </div>
      <Show when={others().length > 0}>
        <div class="flex flex-col gap-2 w-full max-w-sm">
          <span class="text-12-regular text-text-base text-center">{language.t("app.server.otherServers")}</span>
          <div class="flex flex-col gap-1 bg-surface-base rounded-lg p-2">
            <For each={others()}>
              {(conn) => {
                const key = ServerConnection.key(conn)
                return (
                  <button
                    type="button"
                    class="flex items-center gap-3 w-full px-3 py-2 rounded-md hover:bg-surface-raised-base-hover transition-colors text-left"
                    onClick={() => props.onServerSelected?.(key)}
                  >
                    <span class="text-14-regular text-text-strong truncate">{serverName(conn)}</span>
                  </button>
                )
              }}
            </For>
          </div>
        </div>
      </Show>
    </div>
  )
}

function HomeArchiveUpdates() {
  const global = useGlobal()
  const queryClient = useQueryClient()
  const subscriptions = new Map<ServerSDK, () => void>()
  createEffect(on(global.servers.list, (connections) => {
    const active = new Set(connections.map((connection) => global.ensureServerCtx(connection).sdk))
    for (const [sdk, dispose] of subscriptions) {
      if (active.has(sdk)) continue
      dispose()
      subscriptions.delete(sdk)
    }
    for (const sdk of active) {
      if (subscriptions.has(sdk)) continue
      const connection = sdk.server
      const observe = observeHomeArchiveUpdates(queryClient, ServerConnection.key(connection))
      // The emitter binds cleanup to its Solid owner. A per-server root keeps
      // retained listeners alive when the surrounding server list changes.
      const dispose = createRoot((dispose) => {
        sdk.event.listen(({ details }) => void observe(details))
        return dispose
      })
      subscriptions.set(sdk, dispose)
    }
  }))
  onCleanup(() => subscriptions.forEach((dispose) => dispose()))
  return null
}

function ServerKey(props: ParentProps) {
  const server = useServer()
  return (
    <Show when={server.key} keyed>
      {props.children}
    </Show>
  )
}

export function AppInterface(props: {
  children?: JSX.Element
  defaultServer: ServerConnection.Key
  canonicalLocalServer?: ServerConnection.Key
  servers?: Array<ServerConnection.Any>
  router?: Component<BaseRouterProps>
  disableHealthCheck?: boolean
  startup?: Promise<void>
  serverScoped?: JSX.Element
}) {
  const shellQueryClient = createAppQueryClient()
  // The visual new layout lives in the router root so it remains mounted across
  // route changes. Draft and session routes override only their server-bound data
  // providers beneath it.
  const ServerShell = (shellProps: ParentProps) => (
    <QueryClientProvider client={shellQueryClient}>
      <HomeArchiveUpdates />
      <SharedProviders>
        {props.children}
        {shellProps.children}
      </SharedProviders>
    </QueryClientProvider>
  )

  return (
    <ServerProvider
      defaultServer={props.defaultServer}
      canonicalLocalServer={props.canonicalLocalServer}
      servers={props.servers}
    >
      <GlobalProvider homeSessionQueryClient={shellQueryClient}>
        <SettingsProvider>
          <ConnectionGate disableHealthCheck={props.disableHealthCheck} startup={props.startup}>
            <Show when={useSettings().general.newLayoutDesigns().toString()} keyed>
              <Dynamic
                component={props.router ?? Router}
                root={(routerProps) => (
                  <TabsProvider>
                    <PermissionProvider>
                      <ControlApprovalProvider>
                        <NotificationProvider>
                          <Show when={!useSettings().general.newLayoutDesigns()}>
                            <ControlApprovalCenter />
                          </Show>
                          <ControlOperationRecovery />
                          <ServerShell>
                            <Show when={useSettings().general.newLayoutDesigns()} fallback={routerProps.children}>
                              <NewAppLayout serverScoped={props.serverScoped}>{routerProps.children}</NewAppLayout>
                            </Show>
                          </ServerShell>
                        </NotificationProvider>
                      </ControlApprovalProvider>
                    </PermissionProvider>
                  </TabsProvider>
                )}
              >
                <Routes serverScoped={props.serverScoped} />
              </Dynamic>
            </Show>
          </ConnectionGate>
        </SettingsProvider>
      </GlobalProvider>
    </ServerProvider>
  )
}

function Routes(props: { serverScoped?: JSX.Element }) {
  const settings = useSettings()

  return (
    <>
      <Show when={settings.general.newLayoutDesigns()}>
        <Route path="/settings" component={SettingsPage} />
      </Show>
      <Route
        component={(routeProps) => (
          <LegacyServerLayout serverScoped={props.serverScoped}>{routeProps.children}</LegacyServerLayout>
        )}
      >
        <Show when={!settings.general.newLayoutDesigns()}>
          {
            <>
              <Route path="/" component={LegacyHome} />
              <Route path="/server/:serverKey/session/:id" component={LegacyTargetSessionRoute} />
            </>
          }
        </Show>
        <Route path="/:dir" component={DirectoryLayout}>
          <Route path="/" component={() => <Navigate href="session" />} />
          <Route path="/session/:id?" component={SessionRoute} />
        </Route>
      </Route>
      <Show when={settings.general.newLayoutDesigns()}>
        <Route path="/" component={HomeRoute} />
        <Route path="/:dir/session/:id" component={NewLayoutLegacySessionRedirect} />
        <Route path="/server/:serverKey/session/:id" component={TargetSessionRoute} />
      </Show>
      <Route path="/new-session" component={DraftRoute} />
    </>
  )
}

function NewLayoutLegacySessionRedirect() {
  const server = useServer()
  const tabs = useTabs()
  const params = useParams<{ id: string }>()

  return (
    <Show when={tabs.ready()}>
      <Navigate
        href={sessionHref(
          legacySessionServer(
            tabs.store.filter((item) => item.type === "session"),
            params.id,
            server.key,
          ),
          params.id,
        )}
      />
    </Show>
  )
}
