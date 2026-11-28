import { For, Match, Show, Switch, createEffect, createMemo, createRoot, createSignal, onCleanup, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { useLocation } from "@solidjs/router"
import { createMediaQuery } from "@solid-primitives/media"
import { createResizeObserver } from "@solid-primitives/resize-observer"
import { DragDropProvider as DndKitProvider, PointerSensor } from "@dnd-kit/solid"
import { isSortable } from "@dnd-kit/solid/sortable"
import { Accessibility, AutoScroller, Feedback, PointerActivationConstraints } from "@dnd-kit/dom"
import { RestrictToHorizontalAxis } from "@dnd-kit/abstract/modifiers"
import { RestrictToElement } from "@dnd-kit/dom/modifiers"
import {
  DragDropProvider,
  DragDropSensors,
  DragOverlay,
  SortableProvider,
  closestCenter,
  type DragEvent,
} from "@thisbeyond/solid-dnd"
import { Tabs } from "@arforge-ai/ui/tabs"
import { IconButton } from "@arforge-ai/ui/icon-button"
import { Icon } from "@arforge-ai/ui/icon"
import { TooltipKeybind } from "@arforge-ai/ui/tooltip"
import { ResizeHandle } from "@arforge-ai/ui/resize-handle"
import { Mark } from "@arforge-ai/ui/logo"
import { IconButtonV2 } from "@arforge-ai/ui/v2/icon-button-v2"
import { KeybindV2 } from "@arforge-ai/ui/v2/keybind-v2"
import { TooltipV2 } from "@arforge-ai/ui/v2/tooltip-v2"
import type { SnapshotFileDiff, VcsFileDiff } from "@arforge-ai/sdk/v2"
import type { FileDiffInfo } from "@arforge-ai/client/promise"
import { ConstrainDragYAxis, getDraggableId } from "@/utils/solid-dnd"
import { useDialog } from "@arforge-ai/ui/context/dialog"
import { useConfirmAction } from "@/components/confirm-action"

import FileTree from "@/components/file-tree"
import { normalizeFileTreeV2Path } from "@/components/file-tree-v2-model"
import { SessionContextUsage } from "@/components/session-context-usage"
import { WorkbenchBrowserPanel } from "@/components/browser-workbench-panel"

const reviewTabID = "session-side-panel-review-tab"
const reviewTabPanelID = "session-side-panel-review-tabpanel"
const fileBrowserTabPanelID = "session-side-panel-file-browser-tabpanel"
import { SessionContextTab, SortableTab, SortableTabV2, FileVisual } from "@/components/session"
import { OpenInAppV2 } from "@/components/session/open-in-app-v2"
import { useCommand } from "@/context/command"
import { useFile, type SelectedLineRange } from "@/context/file"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { useLayout } from "@/context/layout"
import { useSDK } from "@/context/sdk"
import { useServerSDK } from "@/context/server-sdk"
import { isDirty, textDraftKey, textDrafts } from "@/components/preview/text-document-draft"
import "@/components/preview/workbench-review.css"
import { useSettings } from "@/context/settings"
import { textDocumentCloseGuard } from "@/components/preview/text-document-close-guard"
import { createFileTabListSync } from "@/pages/session/file-tab-scroll"
import { createPanelFocusReturn } from "@/pages/session/panel-focus-return"
import { fileTreePanelSizing } from "@/pages/session/session-panel-width"
import { FileTabContent } from "@/pages/session/file-tabs"
import { FileTabsMenu } from "@/pages/session/file-tabs-menu"
import {
  SESSION_OPEN_FILE_TAB,
  createOpenSessionFileTab,
  createSessionTabs,
  getTabReorderIndex,
  shouldShowFileTree,
  type Sizing,
} from "@/pages/session/helpers"
import { setSessionHandoff } from "@/pages/session/handoff"
import { useSessionLayout } from "@/pages/session/session-layout"
import { SessionFileBrowserTab, type SessionFileBrowserState } from "@/pages/session/v2/session-file-browser-tab"

type ReviewDiff = FileDiffInfo | SnapshotFileDiff | VcsFileDiff
type RenderDiff = FileDiffInfo | (SnapshotFileDiff & { file: string }) | VcsFileDiff

function renderDiff(value: ReviewDiff): value is RenderDiff {
  return typeof value.file === "string"
}

export function SessionSidePanel(props: {
  divider: () => HTMLDivElement | undefined
  canReview: () => boolean
  diffs: () => ReviewDiff[]
  diffsReady: () => boolean
  empty: () => string
  hasReview: () => boolean
  reviewHasFocusableContent: () => boolean
  reviewCount: () => number
  reviewPanel: () => JSX.Element
  reviewSidebarToggle?: (disabled: boolean) => JSX.Element
  fileBrowserState?: SessionFileBrowserState
  activeDiff?: string
  focusReviewDiff: (path: string) => void
  reviewSnap: boolean
  size: Sizing
  stacked?: boolean
  fullWorkbench?: boolean
  narrow?: boolean
  onFullWorkbenchChange?: (expanded: boolean) => void
}) {
  const layout = useLayout()
  const settings = useSettings()
  const file = useFile()
  const language = useLanguage()
  const persistenceScope = usePlatform().persistenceScope
  const command = useCommand()
  const dialog = useDialog()
  const confirmAction = useConfirmAction()
  const sdk = useSDK()
  const server = useServerSDK()
  const location = useLocation()
  const { sessionKey, tabs, view, params } = useSessionLayout()
  const projectDirectory = createMemo(() => sdk().directory)

  const isDesktop = createMediaQuery("(min-width: 768px)")
  const presented = () => isDesktop() || (settings.general.newLayoutDesigns() && !!props.narrow)
  const shown = settings.visibility.fileTree

  const reviewOpen = createMemo(() => presented() && view().reviewPanel.opened())
  const fileOpen = createMemo(
    () =>
      isDesktop() &&
      shouldShowFileTree({
        visible: shown(),
        opened: layout.fileTree.opened(),
      }),
  )
  const open = createMemo(() => reviewOpen() || fileOpen())
  const reviewTab = createMemo(() => isDesktop())
  const panelWidth = createMemo(() => {
    if (!open()) return "0px"
    if (settings.general.newLayoutDesigns()) return "100%"
    if (reviewOpen()) return "auto"
    return `${layout.fileTree.width()}px`
  })
  const [panelRoot, setPanelRoot] = createSignal<HTMLElement>()
  const [availableWidth, setAvailableWidth] = createSignal<number>()
  createResizeObserver(panelRoot, ({ width }, element) => {
    if (element === panelRoot()) setAvailableWidth(width)
  })
  const treeSizing = createMemo(() =>
    fileTreePanelSizing({
      width: layout.fileTree.width(),
      available: reviewOpen() || settings.general.newLayoutDesigns() ? availableWidth() : undefined,
      reviewOpen: reviewOpen(),
    }),
  )
  createPanelFocusReturn({
    opened: open,
    readOpened: () =>
      createRoot((dispose) => {
        try {
          const current = layout.view(sessionKey())
          return (
            presented() &&
            (current.reviewPanel.opened() || shouldShowFileTree({ visible: shown(), opened: layout.fileTree.opened() }))
          )
        } finally {
          dispose()
        }
      }),
    source: server,
    scope: () => JSON.stringify([sdk().directory, sessionKey(), location.pathname]),
    region: panelRoot,
    divider: props.divider,
  })

  const diffs = createMemo(() => props.diffs().filter(renderDiff))
  const diffFiles = createMemo(() => diffs().map((d) => d.file))
  const kinds = createMemo(() => {
    const merge = (a: "add" | "del" | "mix" | undefined, b: "add" | "del" | "mix") => {
      if (!a) return b
      if (a === b) return a
      return "mix" as const
    }

    const out = new Map<string, "add" | "del" | "mix">()
    for (const diff of diffs()) {
      const file = normalizeFileTreeV2Path(diff.file)
      const kind = diff.status === "added" ? "add" : diff.status === "deleted" ? "del" : "mix"

      out.set(file, kind)

      const parts = file.split("/")
      for (const [idx] of parts.slice(0, -1).entries()) {
        const dir = parts.slice(0, idx + 1).join("/")
        if (!dir) continue
        out.set(dir, merge(out.get(dir), kind))
      }
    }
    return out
  })

  const empty = (msg: string) => (
    <div class="h-full flex flex-col">
      <div class="h-6 shrink-0" aria-hidden />
      <div class="flex-1 pb-64 flex items-center justify-center text-center">
        <div class="text-12-regular text-text-weak">{msg}</div>
      </div>
    </div>
  )

  const nofiles = createMemo(() => {
    const state = file.tree.state("")
    if (!state?.loaded) return false
    return file.tree.children("").length === 0
  })

  const normalizeTab = (tab: string) => {
    if (!tab.startsWith("file://")) return tab
    return file.tab(tab)
  }

  const openReviewPanel = () => {
    if (!view().reviewPanel.opened()) view().reviewPanel.open()
  }

  const openTab = createOpenSessionFileTab({
    normalizeTab,
    openTab: tabs().open,
    pathFromTab: file.pathFromTab,
    loadFile: file.load,
    openReviewPanel,
    setActive: tabs().setActive,
  })

  const tabState = createSessionTabs({
    tabs,
    pathFromTab: file.pathFromTab,
    normalizeTab,
    review: reviewTab,
    hasReview: props.canReview,
    fileBrowser: () => !!props.fileBrowserState,
  })
  const contextOpen = tabState.contextOpen
  const openFileOpen = tabState.openFileOpen
  const panelTabs = tabState.panelTabs
  const openedTabs = tabState.openedTabs
  const activeTab = tabState.activeTab
  const activeFileTab = tabState.activeFileTab

  const fileTreeTab = () => layout.fileTree.tab()

  const setFileTreeTabValue = (value: string) => {
    if (value !== "changes" && value !== "all") return
    layout.fileTree.setTab(value)
  }

  const showAllFiles = () => {
    if (fileTreeTab() !== "changes") return
    layout.fileTree.setTab("all")
  }

  let fileFilter: HTMLInputElement | undefined
  let tabList: HTMLDivElement | undefined
  const temporaryTab = tabs().preview
  const dirtyTab = (tab: string) => {
    const path = file.pathFromTab(tab)
    if (!path) return false
    const key = textDraftKey(server().scope, sdk().directory, path, persistenceScope)
    textDrafts.revision(key)
    return isDirty(textDrafts.restore(key))
  }
  // A corrupt draft must remain protected; its existing close error path explains why.
  const dirtyTabIndicator = (tab: string) => {
    try {
      return dirtyTab(tab)
    } catch {
      return true
    }
  }
  const pendingFileCloses = new Set<string>()
  let disposed = false
  onCleanup(() => {
    disposed = true
    pendingFileCloses.clear()
  })
  const closeFileTab = async (tab: string) => {
    if (disposed) return
    const scope = server().scope
    const directory = sdk().directory
    const session = sessionKey()
    const requestKey = JSON.stringify([scope, directory, session, tab])
    if (disposed || pendingFileCloses.has(requestKey)) return
    pendingFileCloses.add(requestKey)
    const sameScope = () => {
      if (disposed) return false
      try {
        return server().scope === scope && sdk().directory === directory && sessionKey() === session
      } catch {
        return false
      }
    }
    try {
      const path = file.pathFromTab(tab)
      if (!path) {
        if (sameScope()) tabs().close(tab)
        return
      }
      const key = textDraftKey(scope, directory, path, persistenceScope)
      const draft = textDrafts.restore(key)
      const revision = textDrafts.revision(key)
      const baseVersion = draft?.base.version
      const chinese = language.locale().startsWith("zh")
      const isCurrent = () => {
        try {
          if (
            !sameScope() ||
            file.pathFromTab(tab) !== path ||
            !panelTabs().includes(tab) ||
            textDrafts.revision(key) !== revision
          )
            return false
          const current = textDrafts.restore(key)
          return current === draft && current?.base.version === baseVersion
        } catch {
          return false
        }
      }
      if (isDirty(draft)) {
        const accepted = await confirmAction(
          chinese
            ? "文件：" +
                path +
                "\n工作区：" +
                directory +
                "\n\n此文件有未保存的修改。关闭后草稿仍保留，可重新打开并点击编辑恢复。确定关闭？"
            : "File: " +
                path +
                "\nWorkspace: " +
                directory +
                "\n\nThis file has unsaved changes. Its draft will be retained; reopen Edit file to restore it. Close this tab?",
          {
            isCurrent,
            title: chinese ? "关闭未保存的文件" : "Close an unsaved file",
            confirmLabel: chinese ? "保留草稿并关闭" : "Keep draft and close",
          },
        )
        // A saved, edited, replaced or out-of-scope draft invalidates this decision.
        if (!accepted || !isCurrent()) return
      }
      if (!isCurrent()) return
      textDocumentCloseGuard.withConfirmation({ scope, directory, paths: [path], persistenceScope }, chinese, () => {
        if (isCurrent()) tabs().close(tab)
      })
    } catch (error) {
      if (sameScope()) setStore("closeError", error instanceof Error ? error.message : String(error))
    } finally {
      pendingFileCloses.delete(requestKey)
    }
  }
  const previewTab = (value: string) => {
    const previous = temporaryTab()
    if (previous) {
      try {
        if (dirtyTab(previous)) tabs().open(previous)
      } catch (error) {
        setStore("closeError", String(error))
        return
      }
    }
    const next = normalizeTab(value)
    tabs().previewTab(next)
    const path = file.pathFromTab(next)
    if (path) void file.load(path)
    openReviewPanel()
    queueMicrotask(() => tabs().setActive(next))
  }
  const openFileBrowser = () => {
    previewTab(SESSION_OPEN_FILE_TAB)
    queueMicrotask(() => fileFilter?.focus())
  }
  const activateTab = (value: string, options?: { revealFile?: boolean }) => {
    const next = normalizeTab(value)
    const path = file.pathFromTab(next)
    if (path) void file.load(path)
    openReviewPanel()
    tabs().setActive(next, options)
  }
  const browserTab = createMemo(() => {
    if (!props.fileBrowserState) return undefined
    const active = activeTab()
    if (active === SESSION_OPEN_FILE_TAB) return SESSION_OPEN_FILE_TAB
    if (active && file.pathFromTab(active)) return active
    return activeFileTab()
  })
  // Keep the file-browser shell mounted while any file tab exists. Kobalte briefly
  // selects Review while the tab For replaces a preview trigger, which would
  // otherwise dispose the sidebar and reset scroll.
  const fileBrowserMounted = createMemo(() => {
    if (!props.fileBrowserState) return false
    return openedTabs().length > 0 || openFileOpen() || !!browserTab()
  })
  const fileBrowserVisible = createMemo(() => {
    const active = activeTab()
    return active !== "review" && active !== "context" && active !== "empty"
  })
  const allPanelTabs = createMemo(() => [
    ...(reviewTab() && props.canReview() ? ["review"] : []),
    ...(contextOpen() ? ["context"] : []),
    ...panelTabs(),
  ])
  const tabMenuLabel = (tab: string) => {
    if (tab === "review") return language.t("session.tab.review")
    if (tab === "context") return language.t("session.tab.context")
    if (tab === SESSION_OPEN_FILE_TAB) return language.t("command.file.open")
    return file.pathFromTab(tab) ?? tab
  }
  const fullWorkbenchLabel = () =>
    language.locale().startsWith("zh")
      ? props.fullWorkbench
        ? "返回对话"
        : "完整工作台"
      : props.fullWorkbench
        ? "Back to conversation"
        : "Full workbench"
  const panelActions = () => (
    <div data-slot="workbench-panel-actions" onPointerDown={(event) => event.stopPropagation()}>
      <Show when={props.onFullWorkbenchChange}>
        <TooltipV2 value={fullWorkbenchLabel()} placement="top" contentStyle={{ "max-width": "280px" }}>
          <IconButton
            icon={props.fullWorkbench ? "collapse" : "expand"}
            variant="ghost"
            aria-label={fullWorkbenchLabel()}
            aria-pressed={!!props.fullWorkbench}
            onClick={() => props.onFullWorkbenchChange?.(!props.fullWorkbench)}
          />
        </TooltipV2>
      </Show>
      <TooltipV2
        value={language.locale().startsWith("zh") ? "收起工作台" : "Collapse workbench"}
        placement="top"
        contentStyle={{ "max-width": "280px" }}
      >
        <IconButton
          icon="close-small"
          variant="ghost"
          aria-label={language.locale().startsWith("zh") ? "收起工作台" : "Collapse workbench"}
          onClick={() => {
            props.onFullWorkbenchChange?.(false)
            view().reviewPanel.close()
            layout.fileTree.close()
          }}
        />
      </TooltipV2>
    </div>
  )
  const allTabsMenu = () => (
    <>
      <FileTabsMenu
        tabs={allPanelTabs()}
        active={activeTab()}
        label={tabMenuLabel}
        dirty={dirtyTabIndicator}
        temporary={(tab) => temporaryTab() === tab}
        onSelect={(tab) => activateTab(tab, { revealFile: true })}
      />
      {panelActions()}
    </>
  )
  const openFileKeybind = createMemo(() => command.keybindParts("file.open"))
  const closeTabKeybind = createMemo(() => command.keybindParts("tab.close"))
  const [store, setStore] = createStore({
    activeDraggable: undefined as string | undefined,
    closeError: "",
  })

  const handleDragStart = (event: unknown) => {
    const id = getDraggableId(event)
    if (!id) return
    setStore("activeDraggable", id)
  }

  const handleDragOver = (event: DragEvent) => {
    const { draggable, droppable } = event
    if (!draggable || !droppable) return

    const currentTabs = tabs().all()
    const toIndex = getTabReorderIndex(currentTabs, draggable.id.toString(), droppable.id.toString())
    if (toIndex === undefined) return
    tabs().move(draggable.id.toString(), toIndex)
  }

  const handleDragEnd = () => {
    setStore("activeDraggable", undefined)
  }

  createEffect(() => {
    if (!file.ready()) return

    setSessionHandoff(sessionKey(), {
      files: tabs()
        .all()
        .reduce<Record<string, SelectedLineRange | null>>((acc, tab) => {
          const path = file.pathFromTab(tab)
          if (!path) return acc

          const selected = file.selectedLines(path)
          acc[path] =
            selected && typeof selected === "object" && "start" in selected && "end" in selected
              ? (selected as SelectedLineRange)
              : null

          return acc
        }, {}),
    })
  })

  return (
    <Show when={presented() && !(settings.general.newLayoutDesigns() && !params.id)}>
      <aside
        ref={(element) => {
          setAvailableWidth(undefined)
          setPanelRoot(element)
          onCleanup(() => setPanelRoot((current) => (current === element ? undefined : current)))
        }}
        id="review-panel"
        data-workbench-mode={props.fullWorkbench ? "full" : "side"}
        aria-label={language.t("session.panel.reviewAndFiles")}
        aria-hidden={!open()}
        inert={!open()}
        class="arforge-review-workbench relative min-w-0 flex overflow-hidden"
        classList={{
          "bg-v2-background-bg-base": settings.general.newLayoutDesigns(),
          "bg-background-base": !settings.general.newLayoutDesigns(),
          "h-full shrink-0": !props.stacked,
          "h-full min-h-0": props.stacked,
          "pointer-events-none": !open(),
          "transition-[width] duration-[140ms] ease-out motion-reduce:transition-none":
            !props.size.active() && !props.reviewSnap,
          "overflow-hidden": settings.general.newLayoutDesigns(),
          "flex-1": reviewOpen(),
        }}
        style={{ width: panelWidth() }}
      >
        <Show when={open()}>
          <Show when={store.closeError}>
            <div role="alert" class="absolute bottom-0 left-0 right-0 z-30 bg-background-base p-3 text-text-strong">
              {store.closeError}
              <button type="button" onClick={() => setStore("closeError", "")}>
                {language.t("common.close")}
              </button>
            </div>
          </Show>
          <WorkbenchBrowserPanel
            scope={params.id ? sessionKey() : undefined}
            blocked={!!dialog.active || !!store.activeDraggable || props.size.active()}
            actions={panelActions()}
          >
            <div
              data-session-side-panel-body
              class="size-full flex"
              classList={{
                "border-l border-v2-border-border-muted": settings.general.newLayoutDesigns(),
                "border-l border-border-weaker-base": !settings.general.newLayoutDesigns(),
              }}
            >
              <Show when={reviewOpen()}>
                <div
                  class="relative min-w-0 h-full flex-1 overflow-hidden"
                  classList={{
                    "bg-v2-background-bg-base": settings.general.newLayoutDesigns(),
                    "bg-background-base": !settings.general.newLayoutDesigns(),
                  }}
                >
                  <div
                    class="size-full min-w-0 h-full"
                    classList={{
                      "bg-v2-background-bg-base": settings.general.newLayoutDesigns(),
                      "bg-background-base": !settings.general.newLayoutDesigns(),
                    }}
                  >
                    <Show
                      when={props.fileBrowserState}
                      fallback={
                        <DragDropProvider
                          onDragStart={handleDragStart}
                          onDragEnd={handleDragEnd}
                          onDragOver={handleDragOver}
                          collisionDetector={closestCenter}
                        >
                          <DragDropSensors />
                          <ConstrainDragYAxis />
                          <Tabs value={activeTab()} onChange={activateTab}>
                            <div class="session-file-tabs-bar sticky top-0 shrink-0 flex">
                              <Tabs.List
                                ref={(el: HTMLDivElement) => {
                                  const stop = createFileTabListSync({ el, contextOpen })
                                  onCleanup(stop)
                                }}
                              >
                                <Show when={reviewTab() && props.canReview()}>
                                  <Tabs.Trigger
                                    value="review"
                                    id={reviewTabID}
                                    aria-controls={activeTab() === "review" ? reviewTabPanelID : undefined}
                                  >
                                    <div class="flex items-center gap-1.5">
                                      <div>{language.t("session.tab.review")}</div>
                                      <Show when={props.hasReview()}>
                                        <div>{props.reviewCount()}</div>
                                      </Show>
                                    </div>
                                  </Tabs.Trigger>
                                </Show>
                                <Show when={contextOpen()}>
                                  <Tabs.Trigger
                                    value="context"
                                    closeButton={
                                      <TooltipKeybind
                                        title={language.t("common.closeTab")}
                                        keybind={command.keybind("tab.close")}
                                        placement="bottom"
                                        gutter={10}
                                      >
                                        <IconButton
                                          icon="close-small"
                                          variant="ghost"
                                          class="h-5 w-5"
                                          onClick={() => tabs().close("context")}
                                          aria-label={language.t("common.closeTab")}
                                        />
                                      </TooltipKeybind>
                                    }
                                    hideCloseButton
                                    onMiddleClick={() => tabs().close("context")}
                                  >
                                    <div class="flex items-center gap-2">
                                      <SessionContextUsage variant="indicator" />
                                      <div>{language.t("session.tab.context")}</div>
                                    </div>
                                  </Tabs.Trigger>
                                </Show>
                                <SortableProvider ids={openedTabs()}>
                                  <For each={panelTabs()}>
                                    {(tab) => (
                                      <Show
                                        when={tab === SESSION_OPEN_FILE_TAB}
                                        fallback={
                                          <SortableTab
                                            tab={tab}
                                            temporary={temporaryTab() === tab}
                                            dirty={dirtyTabIndicator(tab)}
                                            onTabClose={closeFileTab}
                                            onTabDoubleClick={temporaryTab() === tab ? openTab : undefined}
                                          />
                                        }
                                      >
                                        <Tabs.Trigger
                                          value={SESSION_OPEN_FILE_TAB}
                                          closeButton={
                                            <TooltipKeybind
                                              title={language.t("common.closeTab")}
                                              keybind={command.keybind("tab.close")}
                                              placement="bottom"
                                              gutter={10}
                                            >
                                              <IconButton
                                                icon="close-small"
                                                variant="ghost"
                                                class="h-5 w-5"
                                                onClick={() => tabs().close(SESSION_OPEN_FILE_TAB)}
                                                aria-label={language.t("common.closeTab")}
                                              />
                                            </TooltipKeybind>
                                          }
                                          hideCloseButton
                                          onMiddleClick={() => tabs().close(SESSION_OPEN_FILE_TAB)}
                                        >
                                          <div class="flex items-center gap-1.5 italic">
                                            <Icon name="open-file" size="small" />
                                            <span>{language.t("command.file.open")}</span>
                                          </div>
                                        </Tabs.Trigger>
                                      </Show>
                                    )}
                                  </For>
                                </SortableProvider>
                                <div
                                  class="h-full shrink-0 sticky right-0 z-10 flex items-center justify-center pr-3"
                                  classList={{
                                    "bg-v2-background-bg-base": settings.general.newLayoutDesigns(),
                                    "bg-background-stronger": !settings.general.newLayoutDesigns(),
                                  }}
                                >
                                  <TooltipKeybind
                                    title={language.t("command.file.open")}
                                    keybind={command.keybind("file.open")}
                                    class="flex items-center"
                                  >
                                    <IconButton
                                      icon="plus-small"
                                      variant="ghost"
                                      iconSize="large"
                                      class="!rounded-md"
                                      onClick={() => {
                                        void import("@/components/dialog-select-file").then((x) => {
                                          dialog.show(() => (
                                            <x.DialogSelectFile mode="files" onOpenFile={showAllFiles} />
                                          ))
                                        })
                                      }}
                                      aria-label={language.t("command.file.open")}
                                    />
                                  </TooltipKeybind>
                                </div>
                              </Tabs.List>
                              {allTabsMenu()}
                            </div>

                            <Show when={reviewTab() && props.canReview() && activeTab() === "review"}>
                              <div
                                id={reviewTabPanelID}
                                role="tabpanel"
                                aria-labelledby={reviewTabID}
                                tabIndex={props.reviewHasFocusableContent() ? undefined : 0}
                                data-slot="tabs-content"
                                class="flex flex-col h-full overflow-hidden contain-strict"
                              >
                                {props.reviewPanel()}
                              </div>
                            </Show>

                            <Show when={activeTab() === "empty"}>
                              <Tabs.Content value="empty" class="flex flex-col h-full overflow-hidden contain-strict">
                                <div class="relative pt-2 flex-1 min-h-0 overflow-hidden">
                                  <div class="h-full px-6 pb-42 -mt-4 flex flex-col items-center justify-center text-center gap-6">
                                    <Mark class="w-14 opacity-10" />
                                    <div class="text-14-regular text-text-weak max-w-56">
                                      {language.t("session.files.selectToOpen")}
                                    </div>
                                  </div>
                                </div>
                              </Tabs.Content>
                            </Show>

                            <Show when={activeTab() === "context"}>
                              <Tabs.Content value="context" class="flex flex-col h-full overflow-hidden contain-strict">
                                <div class="relative pt-2 flex-1 min-h-0 overflow-hidden">
                                  <SessionContextTab />
                                </div>
                              </Tabs.Content>
                            </Show>

                            <Show when={activeFileTab()} keyed>
                              {(tab) => <FileTabContent tab={tab} />}
                            </Show>
                          </Tabs>
                          <DragOverlay>
                            <Show when={store.activeDraggable} keyed>
                              {(tab) => {
                                const path = file.pathFromTab(tab)
                                return (
                                  <div data-component="tabs-drag-preview">
                                    <Show when={path}>
                                      {(p) => <FileVisual active path={p()} temporary={temporaryTab() === tab} />}
                                    </Show>
                                  </div>
                                )
                              }}
                            </Show>
                          </DragOverlay>
                        </DragDropProvider>
                      }
                    >
                      <DndKitProvider
                        sensors={[
                          PointerSensor.configure({
                            activationConstraints: [new PointerActivationConstraints.Distance({ value: 4 })],
                            preventActivation: (event) =>
                              event.target instanceof Element &&
                              (!!event.target.closest('[data-slot="tabs-trigger-close-button"]') ||
                                !!event.target.closest(".session-review-v2-open-in-app-slot") ||
                                !!event.target.closest(".session-file-tabs-overflow-slot") ||
                                !!event.target.closest("[data-workbench-file-tabs-menu]")),
                          }),
                        ]}
                        modifiers={[
                          RestrictToHorizontalAxis,
                          RestrictToElement.configure({ element: () => tabList ?? null }),
                        ]}
                        plugins={(defaults) => [
                          ...defaults.filter((plugin) => plugin !== Accessibility),
                          AutoScroller.configure({ acceleration: 8, threshold: { x: 0.05, y: 0 } }),
                          Feedback.configure({ dropAnimation: null }),
                        ]}
                        onDragEnd={(event) => {
                          const source = event.operation.source
                          if (event.canceled || !isSortable(source) || source.initialIndex === source.index) return
                          tabs().move(source.id.toString(), source.index)
                        }}
                      >
                        <Tabs value={activeTab()} onChange={activateTab}>
                          <div class="session-review-v2-tabs-bar sticky top-0 shrink-0 flex items-center">
                            <div data-slot="file-tab-strip" class="flex min-w-0 flex-1 items-center gap-2">
                              <Show when={props.reviewSidebarToggle}>
                                {(toggle) => (
                                  <div class="session-review-v2-sidebar-toggle-slot shrink-0 flex self-stretch items-center justify-center">
                                    {toggle()(activeTab() === SESSION_OPEN_FILE_TAB)}
                                  </div>
                                )}
                              </Show>
                              <Tabs.List
                                ref={(el: HTMLDivElement) => {
                                  tabList = el
                                  const stop = createFileTabListSync({ el, contextOpen })
                                  onCleanup(stop)
                                }}
                              >
                                <Show when={reviewTab() && props.canReview()}>
                                  <Tabs.Trigger
                                    value="review"
                                    id={reviewTabID}
                                    aria-controls={activeTab() === "review" ? reviewTabPanelID : undefined}
                                  >
                                    {props.hasReview()
                                      ? language.t("session.review.filesChanged", { count: props.reviewCount() })
                                      : language.t("session.tab.review")}
                                  </Tabs.Trigger>
                                </Show>
                                <Show when={contextOpen()}>
                                  <Tabs.Trigger
                                    value="context"
                                    closeButton={
                                      <TooltipV2
                                        value={
                                          <>
                                            {language.t("common.closeTab")}
                                            <Show when={closeTabKeybind().length > 0}>
                                              <KeybindV2 keys={closeTabKeybind()} variant="neutral" />
                                            </Show>
                                          </>
                                        }
                                        placement="bottom"
                                        gutter={10}
                                      >
                                        <IconButton
                                          icon="close-small"
                                          variant="ghost"
                                          class="h-5 w-5"
                                          onClick={() => tabs().close("context")}
                                          aria-label={language.t("common.closeTab")}
                                        />
                                      </TooltipV2>
                                    }
                                    hideCloseButton
                                    onMiddleClick={() => tabs().close("context")}
                                  >
                                    <div class="flex items-center gap-2">
                                      <SessionContextUsage variant="indicator" />
                                      <div>{language.t("session.tab.context")}</div>
                                    </div>
                                  </Tabs.Trigger>
                                </Show>
                                <For each={panelTabs()}>
                                  {(tab) => (
                                    <Show
                                      when={tab === SESSION_OPEN_FILE_TAB}
                                      fallback={
                                        <SortableTabV2
                                          tab={tab}
                                          index={() => tabs().all().indexOf(tab)}
                                          temporary={temporaryTab() === tab}
                                          dirty={dirtyTabIndicator(tab)}
                                          onTabClose={closeFileTab}
                                          onTabDoubleClick={temporaryTab() === tab ? openTab : undefined}
                                        />
                                      }
                                    >
                                      <Tabs.Trigger
                                        value={SESSION_OPEN_FILE_TAB}
                                        closeButton={
                                          <TooltipV2
                                            value={
                                              <>
                                                {language.t("common.closeTab")}
                                                <Show when={closeTabKeybind().length > 0}>
                                                  <KeybindV2 keys={closeTabKeybind()} variant="neutral" />
                                                </Show>
                                              </>
                                            }
                                            placement="bottom"
                                            gutter={10}
                                          >
                                            <IconButton
                                              icon="close-small"
                                              variant="ghost"
                                              class="h-5 w-5"
                                              onClick={() => tabs().close(SESSION_OPEN_FILE_TAB)}
                                              aria-label={language.t("common.closeTab")}
                                            />
                                          </TooltipV2>
                                        }
                                        hideCloseButton
                                        onMiddleClick={() => tabs().close(SESSION_OPEN_FILE_TAB)}
                                      >
                                        <div class="flex items-center gap-1.5 italic">
                                          <Icon name="open-file" size="small" />
                                          <span>{language.t("command.file.open")}</span>
                                        </div>
                                      </Tabs.Trigger>
                                    </Show>
                                  )}
                                </For>
                              </Tabs.List>
                              <div class="shrink-0 flex self-stretch items-center justify-center">
                                <TooltipV2
                                  value={
                                    <>
                                      {language.t("command.file.open")}
                                      <Show when={openFileKeybind().length > 0}>
                                        <KeybindV2 keys={openFileKeybind()} variant="neutral" />
                                      </Show>
                                    </>
                                  }
                                  placement="bottom"
                                  class="flex items-center"
                                >
                                  <IconButtonV2
                                    icon={<Icon name="plus-small" />}
                                    variant="ghost-muted"
                                    size="large"
                                    onClick={() => openFileBrowser()}
                                    aria-label={language.t("command.file.open")}
                                  />
                                </TooltipV2>
                              </div>
                            </div>
                            {allTabsMenu()}
                            <div
                              class="session-review-v2-open-in-app-slot shrink-0 flex items-center pr-3"
                              onPointerDown={(event) => event.stopPropagation()}
                              onClick={(event) => event.stopPropagation()}
                            >
                              <OpenInAppV2 directory={projectDirectory} />
                            </div>
                          </div>

                          <Show when={reviewTab() && props.canReview() && activeTab() === "review"}>
                            <div
                              id={reviewTabPanelID}
                              role="tabpanel"
                              aria-labelledby={reviewTabID}
                              tabIndex={props.reviewHasFocusableContent() ? undefined : 0}
                              data-slot="tabs-content"
                              class="flex flex-col h-full overflow-hidden contain-strict"
                            >
                              {props.reviewPanel()}
                            </div>
                          </Show>

                          <Show when={activeTab() === "empty"}>
                            <Tabs.Content value="empty" class="flex flex-col h-full overflow-hidden contain-strict">
                              <div class="relative pt-2 flex-1 min-h-0 overflow-hidden">
                                <div class="h-full px-6 pb-42 -mt-4 flex flex-col items-center justify-center text-center gap-6">
                                  <Mark class="w-14 opacity-10" />
                                  <div class="text-14-regular text-text-weak max-w-56">
                                    {language.t("session.files.selectToOpen")}
                                  </div>
                                </div>
                              </div>
                            </Tabs.Content>
                          </Show>

                          <Show when={activeTab() === "context"}>
                            <Tabs.Content value="context" class="flex flex-col h-full overflow-hidden contain-strict">
                              <div class="relative pt-2 flex-1 min-h-0 overflow-hidden">
                                <SessionContextTab />
                              </div>
                            </Tabs.Content>
                          </Show>

                          <Show when={fileBrowserMounted()}>
                            <div
                              id={fileBrowserTabPanelID}
                              role="tabpanel"
                              data-slot="tabs-content"
                              class="h-full min-h-0 overflow-hidden"
                              classList={{ hidden: !fileBrowserVisible() }}
                              inert={!fileBrowserVisible() || undefined}
                            >
                              <SessionFileBrowserTab
                                tab={browserTab() ?? activeFileTab() ?? SESSION_OPEN_FILE_TAB}
                                placeholder={
                                  (browserTab() ?? activeFileTab() ?? SESSION_OPEN_FILE_TAB) === SESSION_OPEN_FILE_TAB
                                }
                                active={file.pathFromTab(browserTab() ?? activeFileTab() ?? "")}
                                kinds={kinds()}
                                state={props.fileBrowserState!}
                                onSelect={(path) => previewTab(file.tab(path))}
                                onSelectPermanent={(path) => openTab(file.tab(path))}
                                filterRef={(element) => (fileFilter = element)}
                              />
                            </div>
                          </Show>
                        </Tabs>
                      </DndKitProvider>
                    </Show>
                  </div>
                </div>
              </Show>

              <Show when={fileOpen()}>
                <div
                  id="file-tree-panel"
                  class="relative min-w-0 h-full shrink-0 overflow-hidden"
                  classList={{
                    "transition-[width] duration-[140ms] ease-out motion-reduce:transition-none": !props.size.active(),
                  }}
                  style={{ width: `${treeSizing().width}px` }}
                >
                  <div
                    class="h-full flex flex-col overflow-hidden group/filetree"
                    classList={{ "border-l border-border-weaker-base": reviewOpen() }}
                  >
                    <Tabs
                      variant="pill"
                      value={fileTreeTab()}
                      onChange={setFileTreeTabValue}
                      class="h-full"
                      data-scope="filetree"
                    >
                      <Tabs.List>
                        <Tabs.Trigger value="changes" class="flex-1" classes={{ button: "w-full" }}>
                          <Show
                            when={settings.general.newLayoutDesigns()}
                            fallback={
                              <>
                                {props.reviewCount()}{" "}
                                {language.t(
                                  props.reviewCount() === 1
                                    ? "session.review.change.one"
                                    : "session.review.change.other",
                                )}
                              </>
                            }
                          >
                            {language.t("session.review.filesChanged", { count: props.reviewCount() })}
                          </Show>
                        </Tabs.Trigger>
                        <Tabs.Trigger value="all" class="flex-1" classes={{ button: "w-full" }}>
                          {language.t("session.files.all")}
                        </Tabs.Trigger>
                      </Tabs.List>
                      <Show when={fileTreeTab() === "changes"}>
                        <Tabs.Content value="changes" class="bg-background-stronger px-3 py-0">
                          <Switch>
                            <Match when={props.hasReview() || !props.diffsReady()}>
                              <Show
                                when={props.diffsReady()}
                                fallback={
                                  <div class="px-2 py-2 text-12-regular text-text-weak">
                                    {language.t("common.loading")}
                                    {language.t("common.loading.ellipsis")}
                                  </div>
                                }
                              >
                                <FileTree
                                  path=""
                                  class="pt-3"
                                  allowed={diffFiles()}
                                  kinds={kinds()}
                                  draggable={false}
                                  active={props.activeDiff}
                                  onFileClick={(node) => props.focusReviewDiff(node.path)}
                                />
                              </Show>
                            </Match>
                          </Switch>
                        </Tabs.Content>
                      </Show>
                      <Show when={fileTreeTab() === "all"}>
                        <Tabs.Content value="all" class="bg-background-stronger px-3 py-0">
                          <Switch>
                            <Match when={nofiles()}>{empty(language.t("session.files.empty"))}</Match>
                            <Match when={true}>
                              <FileTree
                                path=""
                                class="pt-3"
                                modified={diffFiles()}
                                kinds={kinds()}
                                onFileClick={(node) => openTab(file.tab(node.path))}
                              />
                            </Match>
                          </Switch>
                        </Tabs.Content>
                      </Show>
                    </Tabs>
                  </div>
                  <Show when={fileOpen()}>
                    <div onPointerDown={() => props.size.start()}>
                      <ResizeHandle
                        direction="horizontal"
                        edge="start"
                        size={treeSizing().width}
                        min={treeSizing().min}
                        max={treeSizing().max}
                        onResize={(width) => {
                          if (width === treeSizing().width) return
                          props.size.touch()
                          layout.fileTree.resize(width)
                        }}
                      />
                    </div>
                  </Show>
                </div>
              </Show>
            </div>
          </WorkbenchBrowserPanel>
        </Show>
      </aside>
    </Show>
  )
}
