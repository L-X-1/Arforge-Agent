import { useLocation, useNavigate, useParams } from "@solidjs/router"
import { createEffect, createMemo, ErrorBoundary, lazy, onCleanup, untrack, type JSX } from "solid-js"
import { useCommand } from "@/context/command"
import { useLanguage } from "@/context/language"
import { usePermission } from "@/context/permission"
import type { useSync } from "@/context/sync"
import { useDialog } from "@arforge-ai/ui/context/dialog"
import { showToast } from "@arforge-ai/ui/toast"
import { loadSettingsPanel, sessionIDFromRoutePath, settingsReturnTarget, settingsRoute, takeSettingsDialogRecovery, type SettingsRecoveryTarget } from "./settings-dialog-context"
import { useSettings } from "@/context/settings"
import { usePlatform } from "@/context/platform"
import { useGlobal } from "@/context/global"
import { ServerConnection, serverName, useServer } from "@/context/server"
import { ServerSDKProvider, useServerSDK } from "@/context/server-sdk"
import { ServerSyncProvider } from "@/context/server-sync"
import { ModelsProvider } from "@/context/models"
import { requireServerKey } from "@/utils/session-route"
import { SDKProvider } from "@/context/sdk"
import { createSessionOwnership } from "@/pages/session/session-ownership"
import { invalidateSessionDetails, presentSessionDetail } from "./session/session-detail-drawer"
import { canRestoreSessionDetailFocus } from "./session/session-detail-drawer-state"
import { sessionSettingsTab, type SessionSettingsValue } from "./session/session-settings-navigation"
import { useSessionOperationsText } from "./session/session-operations-text"
import { settingsTabValue } from "./settings-v2/navigation"
import { SettingsPanelRecovery } from "./settings-v2/settings-panel-recovery"

const SessionDetailPanels = lazy(async () => {
  const module = await loadSettingsPanel(() => import("./session/session-operations-dialog"))
  return { default: module.SessionSettingsPanels }
})

type SettingsDialogOptions = {
  sync?: ReturnType<typeof useSync>
  presentation?: "dialog" | "detail"
  restoreAfterReload?: boolean
}

export function useSettingsDialog(defaultValue?: string, options: SettingsDialogOptions = {}) {
  const dialog = useDialog()
  const params = useParams<{ id?: string; serverKey?: string }>()
  const location = useLocation()
  const permission = usePermission()
  const global = useGlobal()
  const platform = usePlatform()
  const serverState = useServer()
  const language = useLanguage()
  const serverSDK = useServerSDK()
  const sessionText = useSessionOperationsText()
  const search = () => new URLSearchParams(location.search)
  const sourcePath = () => location.pathname === "/settings"
    ? settingsReturnTarget(search().get("returnTo") ?? undefined) ?? location.pathname
    : location.pathname
  const serverSegment = () => params.serverKey ?? /^\/server\/([^/]+)\/session\//.exec(sourcePath())?.[1]
  const targetServer = createMemo(() => {
    const encoded = serverSegment()
    if (!encoded) return undefined
    let key: ServerConnection.Key
    try {
      key = requireServerKey(encoded)
    } catch {
      return undefined
    }
    return global.servers.list().find((conn) => ServerConnection.key(conn) === key)
  })
  let run = 0
  let dead = false
  let activeDialog: ReturnType<typeof dialog.pushScoped> | undefined
  let activeCurrent: (() => boolean) | undefined
  const route = () => location.pathname + location.search + location.hash
  const sourceOwner = createSessionOwnership(() => [
    route(), serverSDK().scope,
    targetServer() ? ServerConnection.key(targetServer()!) : "",
    options.sync?.().data.path.directory ?? "",
  ].join("\n"))

  createEffect(() => {
    sourceOwner.key()
    if (activeCurrent?.() !== false) return
    activeDialog?.discard()
    activeDialog = undefined
  })

  onCleanup(() => {
    dead = true
    activeDialog?.discard()
    invalidateSessionDetails()
  })

  const open = (value: string | undefined, restoring?: SettingsRecoveryTarget) => {
    const target = targetServer()
    if (serverSegment() && !target) {
      showToast({ variant: "error", title: language.t("error.serverSDK.noServerAvailable") })
      return
    }
    const opening = ++run
    const owner = sourceOwner.capture()
    const current = () => !dead && run === opening && owner.current()
    const sessionID = params.id ?? sessionIDFromRoutePath(sourcePath()) ??
      (restoring && location.pathname === "/settings" ? search().get("sessionID") ?? undefined : undefined)
    const server = target ?? serverSDK().server
    const originalSync = options.sync?.()
    const sync = originalSync ? () => originalSync : undefined
    const directory = originalSync?.data.path.directory ?? ""
    const key = ServerConnection.key(server)
    const provide = (render: () => JSX.Element) => (
      <ServerSDKProvider server={() => server}>
        <ServerSyncProvider server={() => server}>
          <ModelsProvider>
            {directory ? <SDKProvider directory={directory}>{render()}</SDKProvider> : render()}
          </ModelsProvider>
        </ServerSyncProvider>
      </ServerSDKProvider>
    )
    const showFullSettings = (origin?: HTMLButtonElement) => {
      if (!current()) return
      const restoreDrawerFocus = origin && ((event: Event) => {
        if (event.defaultPrevented || !current() || dialog.active || !origin.isConnected) return
        if (origin.closest('[hidden], [inert], [aria-hidden="true"]')) return
        if (canRestoreSessionDetailFocus(null, origin.ownerDocument)) origin.focus({ preventScroll: true })
      })
      void import("@/components/settings-v2").then((module) => {
        if (!current()) return
        activeDialog?.discard()
        activeCurrent = current
        activeDialog = dialog.pushScoped(() => provide(() => {
        // The modal is mounted above the route-specific ServerSyncProvider.
        // Bind permission mutations to the route's server as well; otherwise
        // a remote session can display its directory but send the setting to
        // the default local server.
        const targetPermission = {
          ...permission,
          currentServerState: () => permission.ensureServerState(key),
          isAutoAccepting: (sessionID: string, directory?: string) =>
            permission.ensureServerState(key).isAutoAccepting(sessionID, directory),
          isAutoAcceptingDirectory: (directory: string) =>
            permission.ensureServerState(key).isAutoAcceptingDirectory(directory),
          enableAutoAccept: (sessionID: string, directory: string) =>
            permission.ensureServerState(key).enableAutoAccept(sessionID, directory),
          disableAutoAccept: (sessionID: string, directory?: string) =>
            permission.ensureServerState(key).disableAutoAccept(sessionID, directory),
        }
          return <module.DialogSettings sessionID={sessionID} defaultValue={value} sync={sync}
            permission={targetPermission} onCloseAutoFocus={restoreDrawerFocus} />
        }))
      })
    }
    const ordinary = value === "session-goal-task" || value === "session-prompt-queue" || value === "session-feedback"
    if (restoring !== "dialog" && options.presentation !== "dialog" && ordinary && sessionID && sync && directory) {
      const tab = sessionSettingsTab(value)
      const focused = document.activeElement
      const origin = focused instanceof HTMLElement && focused !== document.body && !focused.closest('[role="menu"]')
        ? focused : document.querySelector<HTMLElement>('[data-component="session-titlebar-actions"] .session-titlebar-menu') ?? undefined
      if (presentSessionDetail({
        scope: owner.key, current, sessionID, directory, serverLabel: serverName(server),
        sourceCurrent: () => !dead && owner.current(),
        onClose: () => {
          if (run !== opening) return
          run++
          activeDialog?.discard()
          activeDialog = undefined
        },
        value: value as SessionSettingsValue,
        title: tab ? sessionText()[tab.label] : sessionText().title,
        origin, fullSettings: showFullSettings,
        content: (value) => provide(() => (
          <ErrorBoundary fallback={(error, reset) => (
            <SettingsPanelRecovery error={error} reset={reset} tab={value()} active={current}
              presentation={{ dialog: true, sessionScoped: true, drawer: true }} />
          )}>
            <SessionDetailPanels value={value()} sessionID={sessionID} sync={sync} />
          </ErrorBoundary>
        )),
      })) {
        activeDialog?.discard()
        activeDialog = undefined
        return
      }
    }
    showFullSettings()
  }

  if (options.restoreAfterReload) createEffect(() => {
    if (!serverState.ready()) return
    const drawerReady = !!options.sync?.().data.path.directory
    untrack(() => {
      const target = targetServer()
      const recovery = takeSettingsDialogRecovery({
        route: route(),
        server: serverSegment() && !target ? undefined : ServerConnection.key(target ?? serverSDK().server),
        principal: platform.persistenceScope,
        sessionScoped: !!options.sync,
        drawerReady,
      })
      if (recovery && settingsTabValue(recovery.tab) === recovery.tab) open(recovery.tab, recovery.presentation)
    })
  })

  return () => open(defaultValue)
}

export function useSettingsCommand(options: SettingsDialogOptions = {}) {
  const command = useCommand()
  const language = useLanguage()
  const showDialog = useSettingsDialog(undefined, options)
  const settings = useSettings()
  const location = useLocation()
  const navigate = useNavigate()
  const show = () => {
    if (settings.general.newLayoutDesigns() && options.presentation !== "dialog") {
      const origin = location.pathname + location.search
      const target = location.pathname === "/settings" ? origin : settingsRoute(sessionIDFromRoutePath(location.pathname), origin)
      navigate(target)
      return
    }
    showDialog()
  }

  command.register("settings", () => [
    {
      id: "settings.open",
      title: language.t("command.settings.open"),
      category: language.t("command.category.settings"),
      keybind: "mod+comma",
      onSelect: show,
    },
  ])

  return show
}
