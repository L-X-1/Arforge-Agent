import { useLocation } from "@solidjs/router"
import { createStore } from "solid-js/store"
import { usePlatform } from "@/context/platform"
import { useLanguage } from "@/context/language"
import { useServerSDK } from "@/context/server-sdk"
import { ServerConnection } from "@/context/server"
import { createSessionOwnership } from "@/pages/session/session-ownership"
import { textDrafts } from "../preview/text-document-draft"
import { saveSettingsDialogRecovery, SettingsModuleLoadFailure } from "../settings-dialog-context"
import { ManagementStatus } from "./management-status"

export type SettingsRecoveryPresentation = { dialog: boolean; sessionScoped: boolean; drawer?: boolean }

export function SettingsPanelRecovery(props: {
  error: unknown
  reset: () => void
  tab: string
  presentation: SettingsRecoveryPresentation
  active?: () => boolean
}) {
  const language = useLanguage()
  const location = useLocation()
  const platform = usePlatform()
  const sdk = useServerSDK()
  const currentRoute = () => location.pathname + location.search + location.hash
  const owner = createSessionOwnership(() => JSON.stringify([currentRoute(), props.tab, sdk().scope]))
  const [state, setState] = createStore({ reloading: false, reloadError: undefined as unknown })
  const web = platform.platform === "web"
  // A failed import stays rejected in this document's module map.
  const reload = props.error instanceof SettingsModuleLoadFailure && (web || !!platform.reloadView)
  const reloadLabel = language.locale() === "zh"
    ? web ? "重新加载页面" : "重新加载窗口"
    : language.locale() === "zht"
      ? web ? "重新載入頁面" : "重新載入視窗"
      : web ? "Reload page" : "Reload window"
  const recover = async () => {
    if (state.reloading) return
    const captured = owner.capture()
    const source = sdk()
    let undo: (() => void) | undefined
    const prepare = (): string | undefined => {
      if (!captured.current() || sdk() !== source || props.active?.() === false) return undefined
      // A canceled beforeunload would leave the modal handoff in this window.
      if (textDrafts.hasUnsaved()) throw new Error(language.locale() === "zh"
        ? "请先保存或放弃文件编辑，再重新加载设置。"
        : language.locale() === "zht"
          ? "請先儲存或放棄檔案編輯，再重新載入設定。"
          : "Save or discard your file edits before reloading Settings.")
      const route = currentRoute()
      if (props.presentation.dialog) {
        undo = saveSettingsDialogRecovery({
          route,
          server: ServerConnection.key(source.server),
          principal: platform.persistenceScope,
          sessionScoped: props.presentation.sessionScoped,
          presentation: props.presentation.drawer ? "drawer" : "dialog",
        }, props.tab)
        return route
      }
      const destination = new URL(route, window.location.href)
      destination.searchParams.set("tab", props.tab)
      return destination.pathname + destination.search + destination.hash
    }
    setState({ reloading: true, reloadError: undefined })
    try {
      if (!web) await platform.reloadView?.(prepare)
      else {
        const route = prepare()
        if (!route) return
        if (route === currentRoute()) await platform.restart()
        else window.location.replace(route)
      }
    } catch (error) {
      try { undo?.() } catch {}
      if (captured.current()) setState("reloadError", error)
    } finally {
      setState("reloading", false)
    }
  }
  return (
    <div class="settings-v2-tab-body arforge-management-recovery">
      <ManagementStatus
        error={state.reloadError ?? props.error}
        loading={state.reloading}
        retryLabel={reload ? reloadLabel : undefined}
        onRetry={reload ? () => void recover() : props.reset}
      />
    </div>
  )
}
