import { Component, ErrorBoundary, For, Show, Suspense, createEffect, createSignal, createUniqueId, lazy, on, onCleanup, onMount, startTransition } from "solid-js"
import { createStore } from "solid-js/store"
import { useBeforeLeave, useLocation } from "@solidjs/router"
import { Dialog } from "@arforge-ai/ui/v2/dialog-v2"
import { TabsV2 } from "@arforge-ai/ui/v2/tabs-v2"
import { Icon } from "@arforge-ai/ui/icon"
import { ProductDisplayVersion } from "@arforge-ai/core/installation/version"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import type { usePermission } from "@/context/permission"
import type { useSync } from "@/context/sync"
import { SettingsGeneralV2 } from "./general"
import { SettingsKeybinds } from "../settings-keybinds"
import { SettingsProvidersV2 } from "./providers"
import { SettingsModelsV2 } from "./models"
import "./settings-v2.css"
import "./management-review.css"
import "../control-center/management-views.css"
import { ManagementStatus } from "./management-status"
import { loadSettingsPanel } from "../settings-dialog-context"
import { SettingsPanelRecovery, type SettingsRecoveryPresentation } from "./settings-panel-recovery"
import { SettingsServersV2 } from "./servers"
import { useDialog, useDialogCloseGuard } from "@arforge-ai/ui/context/dialog"
import { SettingsProviderSaveContext } from "./provider-save-boundary"
import { useControlCenterText } from "../control-center/control-center-text"
import { ARFORGE_SETTINGS_GROUPS, ARFORGE_SETTINGS_TABS, arforgeSettingsTab, createNavigationScopeRequest, isArforgeSettingsValue, type NavigationScopeRequest } from "../control-center/navigation"
import { useSessionOperationsText } from "../session/session-operations-text"
import {
  SESSION_SETTINGS_TABS,
  isSessionSettingsValue,
  sessionSettingsTab,
} from "../session/session-settings-navigation"
import { onboardingCopy } from "../onboarding/onboarding-copy"
import {
  SETTINGS_INTEGRATIONS_TAB,
  isSettingsIntegrationsSection,
  settingsIntegrationsSection,
  settingsPageTab,
  settingsTabValue,
  type SettingsIntegrationsSection,
} from "./navigation"

const ArforgeSettingsPanels = lazy(async () => {
  const module = await loadSettingsPanel(() => import("../control-center"))
  return { default: module.ArforgeSettingsPanels }
})

const SessionSettingsPanels = lazy(async () => {
  const module = await loadSettingsPanel(() => import("../session/session-operations-dialog"))
  return { default: module.SessionSettingsPanels }
})

type SettingsProps = {
  sessionID?: string
  defaultValue?: string
  sync?: ReturnType<typeof useSync>
  permission: ReturnType<typeof usePermission>
  onReturnToWorkspace?: () => void
  onReturnToSourceSession?: () => void
  onTabChange?: (value: string) => void
}

type SettingsIntegrationsProps = {
  section: SettingsIntegrationsSection
  active: boolean
  keepProviderEditor: boolean
  sessionID?: string
  recovery: SettingsRecoveryPresentation
  onSectionChange: (section: SettingsIntegrationsSection) => void
  onBack?: () => void
  onNavigate: (value: string) => void
}

const SettingsIntegrationsPanel: Component<SettingsIntegrationsProps> = (props) => {
  const language = useLanguage()
  const copy = () => {
    if (language.locale() === "zh") {
      return {
        title: "模型与服务商",
        providers: "服务商配置",
        connections: "连接",
        models: "模型可见性",
      }
    }
    if (language.locale() === "zht") {
      return {
        title: "模型與服務商",
        providers: "服務商設定",
        connections: "連線",
        models: "模型可見性",
      }
    }
    return {
      title: "Models & providers",
      providers: "Provider configuration",
      connections: "Connections",
      models: "Model visibility",
    }
  }
  return (
    <TabsV2
      value={props.section}
      onChange={(value) => {
        if (isSettingsIntegrationsSection(value)) props.onSectionChange(value)
      }}
      class="arforge-management-views"
    >
      <TabsV2.List aria-label={copy().title}>
        <TabsV2.Trigger value="providers">{copy().providers}</TabsV2.Trigger>
        <TabsV2.Trigger value="arforge-integrations">{copy().connections}</TabsV2.Trigger>
        <TabsV2.Trigger value="models">{copy().models}</TabsV2.Trigger>
      </TabsV2.List>
      <TabsV2.Content
        value="providers"
        forceMount={props.keepProviderEditor}
        hidden={props.section !== "providers"}
        style={{ display: props.section !== "providers" ? "none" : undefined }}
      >
        <SettingsProvidersV2 title={copy().title} onBack={props.onBack} onNavigate={props.onNavigate} />
      </TabsV2.Content>
      <Show when={props.active}>
        <TabsV2.Content value="arforge-integrations">
          <Suspense
            fallback={
              <div class="settings-v2-tab-body">
                <ManagementStatus loading initialLoading />
              </div>
            }
          >
            <ErrorBoundary
              fallback={(error, reset) => (
                <SettingsPanelRecovery error={error} reset={reset} tab="arforge-integrations" presentation={props.recovery} />
              )}
            >
              <ArforgeSettingsPanels
                value="arforge-integrations"
                sessionID={props.sessionID}
                onNavigate={props.onNavigate}
              />
            </ErrorBoundary>
          </Suspense>
        </TabsV2.Content>
        <TabsV2.Content value="models">
          <SettingsModelsV2 />
        </TabsV2.Content>
      </Show>
    </TabsV2>
  )
}

const SettingsTabs: Component<SettingsProps> = (props) => {
  const language = useLanguage()
  const platform = usePlatform()
  const controlText = useControlCenterText()
  const sessionText = useSessionOperationsText()
  const dialog = useDialog()
  const location = useLocation()
  const [providerSaves, setProviderSaves] = createSignal(0)
  const savingProvider = () => providerSaves() > 0
  const beginProviderSave = () => {
    setProviderSaves((pending) => pending + 1)
    return () => setProviderSaves((pending) => pending - 1)
  }
  useDialogCloseGuard(() => !savingProvider())
  useBeforeLeave((event) => {
    if (!savingProvider() || event.defaultPrevented) return
    if (typeof event.to === "string") {
      const next = new URL(event.to, window.location.href)
      if (next.origin === window.location.origin && next.pathname === location.pathname) {
        const currentQuery = new URLSearchParams(location.search)
        if (props.onReturnToWorkspace) {
          currentQuery.delete("tab")
          next.searchParams.delete("tab")
        }
        currentQuery.sort()
        next.searchParams.sort()
        if (currentQuery.toString() === next.searchParams.toString()) return
      }
    }
    event.preventDefault()
  })
  const recovery = { dialog: !props.onReturnToWorkspace, sessionScoped: !!props.sync }
  const [state, setState] = createStore({
    tab: settingsTabValue(props.defaultValue),
    compact: false,
    navigationOpen: false,
    providerTabVisited: false,
  })
  const [delegationsRequest, setDelegationsRequest] = createSignal<NavigationScopeRequest>()
  createEffect(on(() => props.defaultValue, value => {
    const nextTab = settingsTabValue(value)
    if (nextTab !== "arforge-workspace") setDelegationsRequest(undefined)
    setState("tab", nextTab)
  }, { defer: true }))
  createEffect(on(() => props.sessionID, () => setDelegationsRequest(undefined), { defer: true }))
  const tab = () => state.tab
  const visibleTab = () => settingsPageTab(tab())
  const integrationSection = () => settingsIntegrationsSection(tab())
  const integrationsActive = () => visibleTab() === SETTINGS_INTEGRATIONS_TAB
  // Keep the source-owned editor in memory for this Settings instance after its first visit.
  createEffect(on(tab, (value) => {
    if (value === "providers") setState("providerTabVisited", true)
  }))
  const navID = createUniqueId()
  let root!: HTMLDivElement
  let navigationToggle!: HTMLButtonElement
  let navigationList!: HTMLDivElement
  const focusSelectedNavigationTab = () => {
    if (!navigationList.isConnected || navigationList.hidden) return
    const selected = navigationList.querySelector<HTMLButtonElement>('[data-slot="tabs-v2-trigger"][data-selected]')
    selected?.focus({ preventScroll: true })
    selected?.scrollIntoView({ block: "nearest", inline: "nearest" })
  }
  onMount(() => {
    const resize = () => {
      const compact = root.getBoundingClientRect().width < 640
      if (compact === state.compact) return
      const active = root.ownerDocument.activeElement
      const inNavigation = active instanceof Element && !!active.closest(".settings-v2-nav-list")
      setState({ compact, navigationOpen: false })
      if (compact && inNavigation) navigationToggle.focus({ preventScroll: true })
      if (!compact && active === navigationToggle) focusSelectedNavigationTab()
    }
    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(root)
    onCleanup(() => observer.disconnect())
  })
  const setCurrentTab = (value: string) => {
    // The single navigation entry lands on the provider workspace. Its own
    // historical route still opens the integration-connection section.
    const nextTab = value === SETTINGS_INTEGRATIONS_TAB ? "providers" : value
    if (nextTab !== "arforge-workspace") setDelegationsRequest(undefined)
    setState("navigationOpen", false)
    if (state.compact) navigationToggle.focus({ preventScroll: true })
    void startTransition(() => {
      setState("tab", nextTab)
      props.onTabChange?.(nextTab)
    }).then(() => requestAnimationFrame(() => {
      if (!root.isConnected || !state.compact || state.navigationOpen || state.tab !== nextTab) return
      const active = root.ownerDocument.activeElement
      // The tab primitive may focus its trigger after onChange returns.
      // Once the compact list is hidden, restore that focus to its toggle;
      // a later interaction with the content keeps its own focus.
      if (active === root.ownerDocument.body || active === root.ownerDocument.documentElement ||
          (active instanceof Element && active.closest(".settings-v2-nav-list")))
        navigationToggle.focus({ preventScroll: true })
    }))
  }
  const setIntegrationSection = (section: SettingsIntegrationsSection) => {
    setDelegationsRequest(undefined)
    setState("tab", section)
    props.onTabChange?.(section)
  }
  const navigateWithinSettings = (value: string) => {
    if (isSettingsIntegrationsSection(value)) setIntegrationSection(value)
    else setCurrentTab(value)
  }
  const groupedTabs = (id: string) => {
    const values: readonly string[] = ARFORGE_SETTINGS_GROUPS.find(group => group.id === id)?.values ?? []
    return ARFORGE_SETTINGS_TABS.filter(item => values.includes(item.value))
  }
  const groupLabel = (id: string) => {
    const labels: Record<string, readonly [string, string, string]> = {
      basic: ["基础", "基礎", "Basics"], connections: ["连接", "連線", "Connections"],
      agent: ["Agent 能力", "Agent 能力", "Agent capabilities"], security: ["安全", "安全", "Security"],
      data: ["数据", "資料", "Data"], navigation: ["设置导航", "設定導覽", "Settings navigation"],
    }
    return labels[id]?.[language.locale() === "zh" ? 0 : language.locale() === "zht" ? 1 : 2] ?? id
  }
  const copy = () => {
    if (language.locale() === "zh") {
      return {
        returnToWorkspace: "返回工作区",
        savingProvider: "正在保存服务商配置和密钥，请等待保存完成。",
        arforge: "Arforge 工作台",
        session: "当前会话",
        advanced: "高级工具",
        advancedHint: "面向自动化、扩展、诊断和治理场景",
        showAdvanced: "显示高级工具",
        hideAdvanced: "收起高级工具",
        sessionUnavailable: "请先打开会话，再点击会话顶部的“会话控制中心”。",
      }
    }
    if (language.locale() === "zht") {
      return {
        returnToWorkspace: "返回工作區",
        savingProvider: "正在儲存服務商設定與金鑰，請等待儲存完成。",
        arforge: "Arforge 工作台",
        session: "目前 Session",
        advanced: "進階工具",
        advancedHint: "適用於自動化、擴充、診斷與治理場景",
        showAdvanced: "顯示進階工具",
        hideAdvanced: "收合進階工具",
        sessionUnavailable: "請先開啟 Session，再點擊 Session 頂部的「Session 控制中心」。",
      }
    }
    return {
      returnToWorkspace: "Back to workspace",
      savingProvider: "Saving provider settings and key. Please wait for the save to finish.",
      arforge: "Arforge workspace",
      session: "Current session",
      advanced: "Advanced tools",
      advancedHint: "Automation, extensions, diagnostics, and governance",
      showAdvanced: "Show advanced tools",
      hideAdvanced: "Hide advanced tools",
      sessionUnavailable: "Open a Session, then choose Session control center in its header.",
    }
  }

  const showProviders = () => {
    void dialog.show(() => (
      <DialogSettings
        sessionID={props.sessionID}
        defaultValue="providers"
        sync={props.sync}
        permission={props.permission}
      />
    ))
  }

  return (
    <TabsV2 ref={root} orientation="vertical" variant="settings" value={visibleTab()} onChange={setCurrentTab}
      activationMode={state.compact ? "manual" : "automatic"}
      class="settings-v2" data-compact={state.compact} data-navigation-open={state.navigationOpen}
      onKeyDown={(event: KeyboardEvent) => {
        if (event.key !== "Escape" || !state.compact || !state.navigationOpen) return
        event.preventDefault()
        event.stopPropagation()
        setState("navigationOpen", false)
        navigationToggle.focus({ preventScroll: true })
      }}>
      <button ref={navigationToggle} type="button" class="settings-v2-navigation-toggle"
        aria-expanded={state.navigationOpen} aria-controls={navID}
        onClick={() => {
          setState("navigationOpen", !state.navigationOpen)
          if (state.navigationOpen) queueMicrotask(focusSelectedNavigationTab)
        }}>
        <Icon name={state.navigationOpen ? "close" : "menu"} /><span>{groupLabel("navigation")}</span>
      </button>
      <TabsV2.List ref={navigationList} id={navID} class="settings-v2-nav-list" aria-label={language.t("sidebar.settings")}
        hidden={state.compact && !state.navigationOpen}
        onKeyDown={(event) => {
          // The tab handles activation on keydown. Cancel the native button
          // click so it cannot reopen the compact rail after focus moves.
          if (state.compact && (event.key === "Enter" || event.key === " ") &&
              event.target instanceof HTMLElement && event.target.matches('[role="tab"]')) event.preventDefault()
        }}>
        <div class="settings-v2-nav">
          <div class="settings-v2-nav-heading">
            <button
              type="button"
              class="settings-v2-return disabled:cursor-default disabled:opacity-60"
              disabled={savingProvider()}
              onClick={() => {
                if (props.onReturnToWorkspace) props.onReturnToWorkspace()
                else dialog.close()
              }}
            >
              <Icon name="arrow-left" />
              <span>{copy().returnToWorkspace}</span>
            </button>
            <Show when={savingProvider()}>
              <p role="status" data-slot="settings-provider-saving" class="m-0 text-12-regular text-text-weak">
                {copy().savingProvider}
              </p>
            </Show>
            <h1>{language.t("sidebar.settings")}</h1>
          </div>
          <div class="settings-v2-nav-scroll">
            <div class="settings-v2-nav-groups">
              <div class="flex flex-col gap-1.5">
                <TabsV2.SectionTitle>{groupLabel("basic")}</TabsV2.SectionTitle>
                <div class="flex flex-col gap-1.5 w-full">
                  <TabsV2.Trigger value="general">
                    <Icon name="sliders" />
                    {language.t("settings.tab.general")}
                  </TabsV2.Trigger>
                  <TabsV2.Trigger value="shortcuts">
                    <Icon name="keyboard" />
                    {language.t("settings.tab.shortcuts")}
                  </TabsV2.Trigger>
                </div>
              </div>

              <div class="flex flex-col gap-1.5">
                <TabsV2.SectionTitle>{groupLabel("connections")}</TabsV2.SectionTitle>
                <div class="flex flex-col gap-1.5 w-full">
                  <TabsV2.Trigger value="servers">
                    <Icon name="server" />
                    {language.t("status.popover.tab.servers")}
                  </TabsV2.Trigger>
                  <For each={groupedTabs("connections")}>
                    {(item) => <TabsV2.Trigger value={item.value} title={controlText(item.label)}>
                      <Icon name={item.icon} />{controlText(item.label)}
                    </TabsV2.Trigger>}
                  </For>
                </div>
              </div>

              <For each={["agent", "security", "data"]}>{(group) => (
                <div class="flex flex-col gap-1.5" data-settings-group={group}>
                  <TabsV2.SectionTitle>{groupLabel(group)}</TabsV2.SectionTitle>
                  <div class="flex flex-col gap-1.5 w-full">
                    <For each={groupedTabs(group)}>{(item) => (
                      <TabsV2.Trigger value={item.value} title={controlText(item.label)}>
                        <Icon name={item.icon} />{controlText(item.label)}
                      </TabsV2.Trigger>
                    )}</For>
                  </div>
                </div>
              )}</For>

              <div class="flex flex-col gap-1.5">
                <TabsV2.SectionTitle>{copy().session}</TabsV2.SectionTitle>
                <div class="flex flex-col gap-1.5 w-full">
                  <For each={SESSION_SETTINGS_TABS}>
                    {(item) => (
                      <TabsV2.Trigger value={item.value} disabled={!props.sessionID}>
                        <Icon name={item.icon} />
                        {sessionText()[item.label]}
                      </TabsV2.Trigger>
                    )}
                  </For>
                  <Show when={!props.sessionID}>
                    <p class="settings-v2-nav-hint">{copy().sessionUnavailable}</p>
                  </Show>
                </div>
              </div>

              <div class="flex flex-col gap-1.5 border-t border-border-weak-base pt-3">
                <details class="settings-v2-nav-help">
                  <summary>{copy().advanced}</summary>
                  <p class="settings-v2-nav-hint">{copy().advancedHint}</p>
                    <div class="settings-v2-nav-hint">
                      <p class="text-11-medium text-text-strong">
                        {onboardingCopy(language.locale()).advancedAudience}
                      </p>
                      <p class="mt-1 text-10-regular leading-4 text-text-weak">
                        {onboardingCopy(language.locale()).advancedHelp}
                      </p>
                    </div>
                </details>
              </div>
            </div>
          </div>
          <div class="settings-v2-nav-footer">
            <span>{language.t(platform.platform === "desktop" ? "app.name.desktop" : "app.name.web")}</span>
            <span>{ProductDisplayVersion}</span>
          </div>
        </div>
      </TabsV2.List>
      <div class="settings-v2-main" inert={state.compact && state.navigationOpen} aria-hidden={state.compact && state.navigationOpen ? "true" : undefined}>
      <TabsV2.Content value="general" class="settings-v2-panel">
        <SettingsGeneralV2 sessionID={props.sessionID} permission={props.permission} />
      </TabsV2.Content>
      <TabsV2.Content value="shortcuts" class="settings-v2-panel">
        <SettingsKeybinds v2 />
      </TabsV2.Content>
      <TabsV2.Content value="servers" class="settings-v2-panel">
        <SettingsServersV2 />
      </TabsV2.Content>
      <TabsV2.Content
        value={SETTINGS_INTEGRATIONS_TAB}
        class="settings-v2-panel"
        forceMount={state.providerTabVisited}
        hidden={!integrationsActive()}
        style={{ display: integrationsActive() ? undefined : "none" }}
      >
        <SettingsProviderSaveContext.Provider value={beginProviderSave}>
          <SettingsIntegrationsPanel
            section={integrationSection()}
            active={integrationsActive()}
            keepProviderEditor={state.providerTabVisited}
            sessionID={props.sessionID}
            recovery={recovery}
            onSectionChange={setIntegrationSection}
            onBack={showProviders}
            onNavigate={navigateWithinSettings}
          />
        </SettingsProviderSaveContext.Provider>
      </TabsV2.Content>
      <Show when={isArforgeSettingsValue(tab()) && tab() !== SETTINGS_INTEGRATIONS_TAB}>
        <Suspense
          fallback={
            <TabsV2.Content value={tab()} class="settings-v2-panel">
              <header class="settings-v2-tab-header">
                <h2 class="settings-v2-tab-title">
                  {arforgeSettingsTab(tab()) ? controlText(arforgeSettingsTab(tab())!.label) : "Arforge"}
                </h2>
              </header>
              <div class="settings-v2-tab-body">
                <ManagementStatus loading initialLoading />
              </div>
            </TabsV2.Content>
          }
        >
          <ErrorBoundary fallback={(error, reset) => (
            <TabsV2.Content value={tab()} class="settings-v2-panel">
              <SettingsPanelRecovery error={error} reset={reset} tab={tab()} presentation={recovery} />
            </TabsV2.Content>
          )}>
            <ArforgeSettingsPanels
              value={tab()}
              sessionID={props.sessionID}
              onNavigate={setCurrentTab}
              delegationsRequest={delegationsRequest()}
              onDelegationsFocused={() => setDelegationsRequest(undefined)}
            />
          </ErrorBoundary>
        </Suspense>
      </Show>
      <Show when={isSessionSettingsValue(tab())}>
        <Suspense
          fallback={
            <TabsV2.Content value={tab()} class="settings-v2-panel">
              <header class="settings-v2-tab-header">
                <h2 class="settings-v2-tab-title">
                  {sessionSettingsTab(tab()) ? sessionText()[sessionSettingsTab(tab())!.label] : "Session"}
                </h2>
              </header>
              <div class="settings-v2-tab-body">
                <ManagementStatus loading initialLoading />
              </div>
            </TabsV2.Content>
          }
        >
          <Show
            when={props.sessionID}
            fallback={
              <TabsV2.Content value={tab()} class="settings-v2-panel">
                <header class="settings-v2-tab-header">
                  <h2 class="settings-v2-tab-title">Session</h2>
                </header>
                <div class="settings-v2-tab-body">
                  <p class="settings-v2-empty-state" role="status">
                    {language.locale() === "zh"
                      ? "请先打开一个会话，再管理它的目标、任务、定时安排和检查点。"
                      : language.locale() === "zht"
                        ? "請先開啟一個 Session，再管理它的目標、任務、排程與檢查點。"
                        : "Open a Session before managing its Goals, Tasks, schedules, or Checkpoints."}
                  </p>
                </div>
              </TabsV2.Content>
            }
          >
            {(sessionID) => (
              <ErrorBoundary fallback={(error, reset) => (
                <TabsV2.Content value={tab()} class="settings-v2-panel">
                  <SettingsPanelRecovery error={error} reset={reset} tab={tab()} presentation={recovery} />
                </TabsV2.Content>
              )}>
                <SessionSettingsPanels
                  value={tab()}
                  sessionID={sessionID()}
                  sync={props.sync}
                  onReturnToSourceSession={props.onReturnToSourceSession}
                  onOpenDelegations={location => {
                    setDelegationsRequest(createNavigationScopeRequest(location))
                    setCurrentTab("arforge-workspace")
                  }}
                />
              </ErrorBoundary>
            )}
          </Show>
        </Suspense>
      </Show>
      </div>
    </TabsV2>
  )
}

export const DialogSettings: Component<SettingsProps & { onCloseAutoFocus?: (event: Event) => void }> = (props) => (
  <Dialog size="x-large" variant="settings" class="settings-v2-dialog settings-v2-surface"
    containerClass="settings-v2-dialog-container" onCloseAutoFocus={props.onCloseAutoFocus}>
    <SettingsTabs {...props} />
  </Dialog>
)

// The settings route is a real workspace page. It shares the same tabs and
// panels as the modal entry point, but does not create a fixed dialog layer.
export const SettingsWorkspace: Component<SettingsProps> = (props) => (
  <div
    data-component="settings-workspace"
    data-settings-navigation="dedicated"
    data-arforge-material="dialog"
    class="settings-v2-workspace settings-v2-surface"
  >
    <SettingsTabs {...props} />
  </div>
)
