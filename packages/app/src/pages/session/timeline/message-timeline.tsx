import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Index,
  on,
  onCleanup,
  onMount,
  startTransition,
  Show,
  type Accessor,
  type JSX,
} from "solid-js"
import { createStore, produce } from "solid-js/store"
import "./message-timeline.css"
import { Dynamic, Portal } from "solid-js/web"
import { useTitlebarSessionMount } from "@/components/titlebar"
import { useLocation, useNavigate } from "@solidjs/router"
import { useMutation, useQueryClient } from "@tanstack/solid-query"
import { createVirtualizer, defaultRangeExtractor, elementScroll, type VirtualItem } from "@tanstack/solid-virtual"
import { Accordion } from "@arforge-ai/ui/accordion"
import { Button } from "@arforge-ai/ui/button"
import { Card } from "@arforge-ai/ui/card"
import {
  CommandToolGroup,
  ContextToolGroup,
  Message,
  MessageDivider,
  Part as MessagePart,
  partDefaultOpen,
  type UserActions,
  type MessageReplyActionSet,
  captureReplyPrompt,
  MessageReplyActionFooter,
} from "@arforge-ai/session-ui/message-part"
import { DiffChanges } from "@arforge-ai/ui/diff-changes"
import { FileIcon } from "@arforge-ai/ui/file-icon"
import { Icon } from "@arforge-ai/ui/icon"
import { IconButton } from "@arforge-ai/ui/icon-button"
import { Icon as IconV2 } from "@arforge-ai/ui/v2/icon"
import { IconButtonV2 } from "@arforge-ai/ui/v2/icon-button-v2"
import { TooltipV2 } from "@arforge-ai/ui/v2/tooltip-v2"
import { DropdownMenu } from "@arforge-ai/ui/dropdown-menu"
import { MenuV2 } from "@arforge-ai/ui/v2/menu-v2"
import { Dialog } from "@arforge-ai/ui/dialog"
import { DialogFooter, DialogHeader, DialogTitleGroup, DialogV2 } from "@arforge-ai/ui/v2/dialog-v2"
import { InlineInput } from "@arforge-ai/ui/inline-input"
import { ButtonV2 } from "@arforge-ai/ui/v2/button-v2"
import { SessionRetry } from "@arforge-ai/session-ui/session-retry"
import { reasoningHeading } from "@arforge-ai/session-ui/reasoning-heading"
import { isScrollKeyTarget, scrollKey, scrollKeyOwner, ScrollView } from "@arforge-ai/ui/scroll-view"
import { StickyAccordionHeader } from "@arforge-ai/ui/sticky-accordion-header"
import { TextField } from "@arforge-ai/ui/text-field"
import { TextShimmer } from "@arforge-ai/ui/text-shimmer"
import { TextReveal } from "@arforge-ai/ui/text-reveal"
import type {
  AssistantMessage,
  Message as MessageType,
  Part as PartType,
  ToolPart,
  UserMessage,
} from "@arforge-ai/sdk/v2"
import { showToast } from "@/utils/toast"
import { createBrowserLinkFeedback } from "@/utils/browser-link-feedback"
import { isBrowserLinkUrl } from "@/utils/open-browser-link"
import { openShareLink, readSessionShare } from "@/utils/share-link"
import { copyTextUsingSelection } from "@/utils/copy-text-selection"
import { isSessionShareUnavailable } from "@/utils/server-errors"
import { publicErrorMessage } from "@/utils/public-error"
import { getDirectory, getFilename } from "@arforge-ai/core/util/path"
import { Popover as KobaltePopover } from "@kobalte/core/popover"
import { normalize } from "@arforge-ai/session-ui/session-diff"
import { useFileComponent } from "@arforge-ai/ui/context/file"
import { shouldMarkBoundaryGesture, normalizeWheelDelta } from "@/pages/session/message-gesture"
import { SessionContextUsage } from "@/components/session-context-usage"
import { useDialog } from "@arforge-ai/ui/context/dialog"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { useSessionKey } from "@/pages/session/session-layout"
import { isTransientBootstrapReadError } from "@/context/global-sync/bootstrap-read"
import { refreshHomeArchiveQueries } from "@/context/global-sync/home-archive-queries"
import { useServerSDK } from "@/context/server-sdk"
import { usePlatform } from "@/context/platform"
import { useSettings } from "@/context/settings"
import { useTabs } from "@/context/tabs"
import { legacySessionHref, requireServerKey, sessionHref } from "@/utils/session-route"
import { SessionForkStorageError } from "@/utils/session-fork"
import { useScopedSessionFork } from "@/utils/scoped-session-fork"
import { useSDK } from "@/context/sdk"
import { useSync } from "@/context/sync"
import { isDirectShellToolForTurn } from "@/utils/session-message"
import { useLocal } from "@/context/local"
import { regenerateConversationReply, type RegenerateReplyRecovery } from "@/utils/regenerate-reply"
import { usePrompt } from "@/context/prompt"
import { useSettingsDialog } from "@/components/settings-dialog"
import { useConfirmAction } from "@/components/confirm-action"
import { createSessionOwnership } from "../session-ownership"
import { extractPromptFromParts } from "@/utils/prompt"
import { Identifier } from "@/utils/id"
import { base64Encode } from "@arforge-ai/core/util/encode"
import { DEFAULT_VISIBLE_LANGUAGE_SYSTEM_PROMPT } from "@/components/prompt-input/submit"
import { notifySessionTabsRemoved } from "@/components/titlebar-session-events"
import { sessionTitle } from "@/utils/session-title"
import { readSessionDeletionStatus } from "@/utils/session-deletion-status"
import { readRenameConflict, renameConflictNotice, renameReceiptNotice, renameSessionWithReceipt } from "@/utils/session-rename"
import { archiveSessionWithRecovery, sessionArchiveRecovery } from "@/pages/home-session-archive"
import { scheduleConnectedMeasure } from "./measure"
import { observeElementOffsetReconnectAware } from "./observe-element-offset"
import { createTimelineProjection } from "./projection"
import { MessageComment, SummaryDiff, TimelineRow, TimelineRowMap } from "./rows"
import { filterVirtualIndexes } from "./virtual-items"
import { HistoryRail } from "./history-rail"
import { McpTaskCard } from "./mcp-task-card"
import { mcpTaskMetadata } from "./mcp-task-form"
import { historyEntries } from "./history-rail-model"
import { waitForHistoryTarget } from "./history-jump"
import { SessionExecutionError } from "./session-execution-error"
import { safeControlServerLabel } from "@/context/control-approval"
import { ServerConnection } from "@/context/server"

const emptyMessages: MessageType[] = []
const emptyParts: PartType[] = []
const emptyTools: ToolPart[] = []
const emptyAssistantMessages: AssistantMessage[] = []
const idle = { type: "idle" as const }

const formatDeliveryBytes = (bytes: number) => {
  if (bytes < 1_024) return `${bytes} B`
  if (bytes < 1_024 * 1_024) return `${(bytes / 1_024).toFixed(bytes < 10 * 1_024 ? 1 : 0)} KB`
  return `${(bytes / (1_024 * 1_024)).toFixed(bytes < 10 * 1_024 * 1_024 ? 1 : 0)} MB`
}

type FramedTimelineRow = Exclude<TimelineRow.TimelineRow, { _tag: "TurnGap" }>
type TimelineRowByTag<T extends TimelineRow.TimelineRow["_tag"]> = Extract<TimelineRow.TimelineRow, { _tag: T }>

const timelineFallbackItemSize = 60
const timelineToolbarHeight = 64
const timelineToolbarPadding = 16
const timelineBottomPadding = 64
const timelineCache = new Map<string, { measurements: VirtualItem[]; toolOpen: Record<string, boolean | undefined> }>()
const [deletingSessions, setDeletingSessions] = createStore<Record<string, boolean | undefined>>({})
const archivingSessions = new Set<string>()

const taskDescription = (part: PartType, sessionID: string) => {
  if (part.type !== "tool" || part.tool !== "task") return
  const metadata = "metadata" in part.state ? part.state.metadata : undefined
  if (metadata?.sessionId !== sessionID) return
  const value = part.state.input?.description
  if (typeof value === "string" && value) return value
}

const boundaryTarget = (root: HTMLElement, target: EventTarget | null) => {
  const current = target instanceof Element ? target : undefined
  const nested = current?.closest("[data-scrollable]")
  if (!nested || nested === root) return root
  if (!(nested instanceof HTMLElement)) return root
  return nested
}

const markBoundaryGesture = (input: {
  root: HTMLDivElement
  target: EventTarget | null
  delta: number
  onMarkScrollGesture: (target?: EventTarget | null) => void
}) => {
  const target = boundaryTarget(input.root, input.target)
  if (target === input.root) {
    input.onMarkScrollGesture(input.root)
    return
  }
  if (
    shouldMarkBoundaryGesture({
      delta: input.delta,
      scrollTop: target.scrollTop,
      scrollHeight: target.scrollHeight,
      clientHeight: target.clientHeight,
    })
  ) {
    input.onMarkScrollGesture(input.root)
  }
}

function TimelineThinkingRow(props: { heading?: string }) {
  const language = useLanguage()

  return (
    <div data-slot="session-turn-thinking">
      <TextShimmer text={language.t("ui.sessionTurn.status.thinking")} />
      <Show when={props.heading}>
        {(heading) => <TextReveal class="session-turn-thinking-heading" text={heading()} travel={25} duration={700} />}
      </Show>
    </div>
  )
}

function TimelineDiffSummaryRow(props: { diffs: SummaryDiff[] }) {
  const language = useLanguage()
  const maxFiles = 10
  const [state, setState] = createStore({
    showAll: false,
    expanded: [] as string[],
  })
  const showAll = () => state.showAll
  const expanded = () => state.expanded
  const overflow = createMemo(() => Math.max(0, props.diffs.length - maxFiles))
  const visible = createMemo(() => (showAll() ? props.diffs : props.diffs.slice(0, maxFiles)))

  return (
    <div
      data-slot="session-turn-diffs"
      data-component="session-turn-diffs-group"
      data-show-all={showAll() || undefined}
    >
      <div data-slot="session-turn-diffs-header">
        <span data-slot="session-turn-diffs-label">
          {language.t(
            props.diffs.length === 1 ? "ui.sessionTurn.diffs.changed.one" : "ui.sessionTurn.diffs.changed.other",
            { count: String(props.diffs.length) },
          )}
        </span>
        <DiffChanges changes={props.diffs} />
        <Show when={overflow() > 0}>
          <span data-slot="session-turn-diffs-toggle" onClick={() => setState("showAll", !showAll())}>
            {showAll() ? language.t("ui.sessionTurn.diffs.showLess") : language.t("ui.sessionTurn.diffs.showAll")}
          </span>
        </Show>
      </div>
      <div data-component="session-turn-diffs-content">
        <Accordion
          multiple
          style={{ "--sticky-accordion-offset": "44px" }}
          value={expanded()}
          onChange={(value) => setState("expanded", Array.isArray(value) ? value : value ? [value] : [])}
        >
          <For each={visible()}>
            {(diff) => {
              const opened = createMemo(() => expanded().includes(diff.file))

              return (
                <Accordion.Item value={diff.file}>
                  <StickyAccordionHeader>
                    <Accordion.Trigger>
                      <div data-slot="session-turn-diff-trigger">
                        <span data-slot="session-turn-diff-path">
                          <Show when={diff.file.includes("/")}>
                            <span data-slot="session-turn-diff-directory">{`\u202A${getDirectory(diff.file)}\u202C`}</span>
                          </Show>
                          <span data-slot="session-turn-diff-filename">{getFilename(diff.file)}</span>
                        </span>
                        <div data-slot="session-turn-diff-meta">
                          <span data-slot="session-turn-diff-changes">
                            <DiffChanges changes={diff} />
                          </span>
                          <span data-slot="session-turn-diff-chevron">
                            <Icon name="chevron-down" size="small" />
                          </span>
                        </div>
                      </div>
                    </Accordion.Trigger>
                  </StickyAccordionHeader>
                  <Accordion.Content>
                    <Show when={opened()}>
                      <TimelineDiffView diff={diff} />
                    </Show>
                  </Accordion.Content>
                </Accordion.Item>
              )
            }}
          </For>
        </Accordion>
        <Show when={!showAll() && overflow() > 0}>
          <div data-slot="session-turn-diffs-more" onClick={() => setState("showAll", true)}>
            {language.t("ui.sessionTurn.diffs.more", { count: String(overflow()) })}
          </div>
        </Show>
      </div>
    </div>
  )
}

function TimelineDiffView(props: { diff: SummaryDiff }) {
  const fileComponent = useFileComponent()
  const view = normalize(props.diff)

  return (
    <div data-slot="session-turn-diff-view" data-scrollable>
      <Dynamic component={fileComponent} mode="diff" virtualize={false} fileDiff={view.fileDiff} />
    </div>
  )
}

export type ReplyRegenerationState = {
  recovery?: RegenerateReplyRecovery
  pending?: symbol
}

export function MessageTimeline(props: {
  actions?: UserActions
  captureSessionOwnership: ReturnType<typeof createSessionOwnership>["capture"]
  replyRegeneration: Readonly<ReplyRegenerationState>
  setReplyRegeneration: (state: ReplyRegenerationState) => void
  scroll: { overflow: boolean; bottom: boolean; jump: boolean }
  onResumeScroll: () => void
  setScrollRef: (el: HTMLDivElement | undefined) => void
  onScheduleScrollState: (el: HTMLDivElement) => void
  onAutoScrollHandleScroll: () => void
  onMarkScrollGesture: (target?: EventTarget | null) => void
  hasScrollGesture: () => boolean
  onUserScroll: () => void
  onHistoryScroll: () => void
  onAutoScrollInteraction: (event: MouseEvent) => void
  shouldAnchorBottom: () => boolean
  centered: boolean
  setContentRef: (el: HTMLDivElement) => void
  userMessages: UserMessage[]
  onSelectHistoryMessage?: (message: UserMessage) => void
  historyMore?: boolean
  historyLoading?: boolean
  onLoadHistory?: () => Promise<void>
  anchor: (id: string) => string
  setRevealMessage?: (fn: (id: string) => void) => void
  setScrollToEnd?: (fn: () => void) => void
  setHistoryAnchor?: (handlers: { capture: () => void; restore: (done: boolean) => void }) => void
  onCloseTab?: () => void
}) {
  let touchGesture: number | undefined

  const navigate = useNavigate()
  const location = useLocation()
  const serverSDK = useServerSDK()
  const sdk = useSDK()
  const sync = useSync()
  const queryClient = useQueryClient()
  const local = useLocal()
  const settings = useSettings()
  const layout = useLayout()
  const tabs = useTabs()
  const dialog = useDialog()
  const language = useLanguage()
  const { params, sessionKey } = useSessionKey()
  const replyOwnership = createSessionOwnership(sessionKey)
  const linkFeedback = createBrowserLinkFeedback()
  createEffect(on(replyOwnership.key, linkFeedback.retire, { defer: true }))
  const openTimelineLink = (event: MouseEvent) => {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
    const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a.external-link[href]") : null
    if (!link?.closest('[data-component="markdown"]')) return
    const href = link.getAttribute("href")
    if (!href || !isBrowserLinkUrl(href)) return
    event.preventDefault()
    event.stopPropagation()
    void linkFeedback.open(link, href)
  }
  const prompt = usePrompt()
  const confirmReplyAction = useConfirmAction()
  const openReplyFeedback = useSettingsDialog("session-feedback", { sync })
  const openReplyCheckpoints = useSettingsDialog("session-checkpoint", { sync })
  const [replyAction, setReplyAction] = createStore({ pending: false, userID: "", notice: "", error: "" })
  const forkSession = useScopedSessionFork()
  const replyLabel = (zh: string, en: string) => (language.locale().startsWith("zh") ? zh : en)
  const ownerSessionKey = sessionKey()
  const cached = timelineCache.get(ownerSessionKey)
  const initialMeasurements = cached?.measurements
  const coldBottomMount = !initialMeasurements?.length && props.shouldAnchorBottom()
  const platform = usePlatform()

  const [listRoot, setListRoot] = createSignal<HTMLDivElement>()
  const sessionID = createMemo(() => params.id)
  const sessionStatus = createMemo(() => {
    const id = sessionID()
    if (!id) return idle
    return sync().data.session_status[id] ?? idle
  })
  let initialBottomAnchor = props.shouldAnchorBottom()
  let disposed = false
  createEffect(() => {
    // Initial measurements may arrive after mount, including async file tools.
    // This permission ends with user navigation or the first live turn; it is
    // never re-enabled by a later transition back to idle.
    if (sessionStatus().type !== "idle" || props.hasScrollGesture() || !props.shouldAnchorBottom()) {
      initialBottomAnchor = false
    }
  })
  const sessionMessages = createMemo(() => (sessionID() ? (sync().data.message[sessionID()!] ?? []) : []))
  const projectedMessages = createMemo(() => {
    const id = sessionID()
    if (!id) return []
    const visible = new Set(props.userMessages.map((message) => message.id))
    const boundary = sessionMessages().find((message) => message.role === "user" && !visible.has(message.id))?.id
    const messages = sync().data.session_message[id] ?? []
    return boundary ? messages.filter((message) => message.id < boundary) : messages
  })
  const info = createMemo(() => {
    const id = sessionID()
    if (!id) return
    return sync().session.get(id)
  })
  const titleValue = createMemo(() => info()?.title)
  const titleLabel = createMemo(() => sessionTitle(titleValue()))
  const shareEnabled = createMemo(() => sync().data.config.share !== "disabled")
  const parentID = createMemo(() => info()?.parentID)
  const parent = createMemo(() => {
    const id = parentID()
    if (!id) return
    return sync().session.get(id)
  })
  const parentMessages = createMemo(() => {
    const id = parentID()
    if (!id) return emptyMessages
    return sync().data.message[id] ?? emptyMessages
  })
  const parentTitle = createMemo(() => sessionTitle(parent()?.title) ?? language.t("command.session.new"))
  const getMsgParts = (msgId: string) => sync().data.part[msgId] ?? emptyParts
  const getMsgPart = (messageID: string, partID: string) => getMsgParts(messageID).find((part) => part.id === partID)
  const childTaskDescription = createMemo(() => {
    const id = sessionID()
    if (!id) return
    return parentMessages()
      .flatMap((message) => getMsgParts(message.id))
      .map((part) => taskDescription(part, id))
      .findLast((value): value is string => !!value)
  })
  const childTitle = createMemo(() => {
    if (!parentID()) return titleLabel() ?? ""
    if (childTaskDescription()) return childTaskDescription()
    const value = titleLabel()?.replace(/\s+\(@[^)]+ subagent\)$/, "")
    if (value) return value
    return language.t("command.session.new")
  })
  const showHeader = createMemo(() => !!(titleValue() || parentID()))
  // Keep the toolbar visible for untitled sessions so the close action remains
  // available while the first message is being composed.
  const toolbarMount = useTitlebarSessionMount()
  const toolbarRequested = createMemo(() => showHeader() || !!props.onCloseTab)
  const toolbarInTitlebar = createMemo(() => settings.general.newLayoutDesigns() && !!toolbarMount())
  const showToolbar = createMemo(() => toolbarRequested() && !toolbarInTitlebar())
  const projection = createTimelineProjection({
    messages: sessionMessages,
    userMessages: () => props.userMessages,
    sessionMessages: projectedMessages,
    parts: getMsgParts,
    status: sessionStatus,
    showReasoningSummaries: settings.general.showReasoningSummaries,
    inlineComments: settings.general.newLayoutDesigns,
  })
  const activeMessageID = projection.activeMessageID
  const assistantMessagesByParent = projection.assistantMessagesByParent
  const lastAssistantGroupKey = projection.lastAssistantGroupKey
  const messageByID = projection.messageByID
  const messageLastRowIndex = projection.messageLastRowIndex
  const messageRowIndex = projection.messageRowIndex
  const timelineRowByKey = projection.rowByKey
  const timelineRows = projection.rows

  let prependAnchor: { key: string; offset: number } | undefined
  const [prependAnchorKey, setPrependAnchorKey] = createSignal<string>()
  let prependAnchorFrame: number | undefined
  let prependLoading = false
  const clearPrependAnchor = () => {
    prependLoading = false
    prependAnchor = undefined
    setPrependAnchorKey(undefined)
    if (prependAnchorFrame === undefined) return
    cancelAnimationFrame(prependAnchorFrame)
    prependAnchorFrame = undefined
  }
  const capturePrependAnchor = () => {
    prependLoading = true
    updatePrependAnchor()
  }
  const updatePrependAnchor = () => {
    const root = listRoot()
    if (!root) return
    const view = root.getBoundingClientRect()
    const anchor = [...root.querySelectorAll<HTMLElement>("[data-timeline-key]")]
      .map((element) => ({ element, rect: element.getBoundingClientRect() }))
      .filter((item) => item.rect.bottom > view.top && item.rect.top < view.bottom)
      .sort((a, b) => a.rect.top - b.rect.top)[0]
    if (!anchor) return
    if (!anchor.element.dataset.timelineKey) return
    prependAnchor = { key: anchor.element.dataset.timelineKey, offset: anchor.rect.top - view.top }
    setPrependAnchorKey(prependAnchor.key)
  }
  const restorePrependAnchor = (done: boolean) => {
    if (done) prependLoading = false
    applyPrependAnchor()
  }
  const applyPrependAnchor = () => {
    const root = listRoot()
    if (!root || !prependAnchor) return
    if (prependAnchorFrame !== undefined) cancelAnimationFrame(prependAnchorFrame)
    let frames = 0
    let stable = 0
    const apply = () => {
      prependAnchorFrame = undefined
      const anchor = prependAnchor
      if (!anchor) return
      const element = root.querySelector<HTMLElement>(`[data-timeline-key="${CSS.escape(anchor.key)}"]`)
      const delta = element
        ? element.getBoundingClientRect().top - root.getBoundingClientRect().top - anchor.offset
        : undefined
      if (delta !== undefined && Math.abs(delta) > 0.5) {
        if (virtualContent) virtualContent.style.height = `${virtualizer.getTotalSize()}px`
        root.scrollTop += delta
        stable = 0
      } else if (delta !== undefined) {
        stable += 1
      } else {
        // An unmounted anchor is not evidence that the viewport is stable.
        stable = 0
      }
      frames += 1
      if (stable >= 30 || frames >= 180) {
        if (!prependLoading) clearPrependAnchor()
        return
      }
      prependAnchorFrame = requestAnimationFrame(apply)
    }
    prependAnchorFrame = requestAnimationFrame(apply)
  }

  const [toolOpen, setToolOpen] = createStore<Record<string, boolean | undefined>>(cached?.toolOpen ?? {})
  const [renderOverscan, setRenderOverscan] = createSignal(initialMeasurements?.length || coldBottomMount ? 6 : 20)
  let resizePinnedIndexes: number[] = []
  let resizePinFrame: number | undefined
  let virtualContent: HTMLDivElement | undefined
  const virtualizer = createVirtualizer<HTMLDivElement, HTMLDivElement>({
    get count() {
      return timelineRows().length
    },
    getScrollElement: () => listRoot() ?? null,
    observeElementOffset: observeElementOffsetReconnectAware,
    initialOffset: () => (props.shouldAnchorBottom() ? Number.MAX_SAFE_INTEGER : 0),
    initialMeasurementsCache: initialMeasurements,
    estimateSize: () => timelineFallbackItemSize,
    scrollToFn: (offset, options, instance) => {
      // Expose the computed range before core writes an anchor correction so the browser does not clamp it to the old height.
      if (virtualContent) virtualContent.style.height = `${instance.getTotalSize()}px`
      elementScroll(offset, options, instance)
    },
    get getItemKey() {
      const rows = timelineRows()
      return (index: number) => {
        const row = rows[index]
        // ResizeObserver can report a removed element after its row has left the projection.
        if (!row) return `removed:${index}`
        return TimelineRow.key(row)
      }
    },
    // Core's keyed prepend anchoring is part of its end-anchor mode. Keep it
    // enabled while reading idle history too; resize following is controlled
    // separately below so late error rows cannot pull the reader to the end.
    anchorTo: "end",
    get followOnAppend() {
      return sessionStatus().type !== "idle"
    },
    scrollEndThreshold: 80,
    get scrollMargin() {
      return showToolbar() ? timelineToolbarHeight : 0
    },
    overscan: 50,
    paddingEnd: timelineBottomPadding,
    get rangeExtractor() {
      const key = prependAnchorKey()
      const anchorIndex = key ? timelineRows().findIndex((row) => TimelineRow.key(row) === key) : -1
      return (range: Parameters<typeof defaultRangeExtractor>[0]) => {
        const id = activeMessageID()
        const active = id ? (messageLastRowIndex().get(id) ?? -1) : -1
        const indexes = defaultRangeExtractor({ ...range, overscan: renderOverscan() })
        // A prepend moves the old viewport outside the new range. Keep its
        // stable row mounted until the DOM-based anchor correction completes.
        return filterVirtualIndexes(
          [
            ...new Set([
              ...resizePinnedIndexes,
              ...indexes,
              ...(anchorIndex < 0 ? [] : [anchorIndex]),
              ...(active < 0 ? [] : [active]),
            ]),
          ].sort((a, b) => a - b),
          range.count,
        )
      }
    },
  })
  const resizeItem = virtualizer.resizeItem
  let resizeAnchorScheduled = false
  const anchorResizedBottom = () => {
    // Once the turn is idle, a late measurement (for example an interruption
    // error replacing a running placeholder) must not pull the user's viewport
    // to the new bottom and hide content they were already reading.
    if (
      disposed ||
      (sessionStatus().type === "idle" && !initialBottomAnchor) ||
      resizeAnchorScheduled ||
      props.hasScrollGesture()
    )
      return
    resizeAnchorScheduled = true
    queueMicrotask(() => {
      resizeAnchorScheduled = false
      if (
        disposed ||
        (sessionStatus().type === "idle" && !initialBottomAnchor) ||
        !props.shouldAnchorBottom() ||
        props.hasScrollGesture()
      )
        return
      virtualizer.scrollToEnd()
    })
  }
  virtualizer.resizeItem = (index, size) => {
    const item = virtualizer.measurementsCache[index]
    const previous = item ? (virtualizer.itemSizeCache.get(item.key) ?? item.size) : undefined
    const root = listRoot()
    if (root && previous !== undefined && Math.abs(size - previous) > root.clientHeight) {
      const view = root.getBoundingClientRect()
      resizePinnedIndexes = [...root.querySelectorAll<HTMLElement>("[data-index]")]
        .filter((element) => {
          const rect = element.getBoundingClientRect()
          return rect.bottom > view.top && rect.top < view.bottom
        })
        .map((element) => Number(element.dataset.index))
      if (resizePinFrame !== undefined) cancelAnimationFrame(resizePinFrame)
      resizePinFrame = requestAnimationFrame(() => {
        resizePinFrame = requestAnimationFrame(() => {
          resizePinFrame = undefined
          resizePinnedIndexes = []
        })
      })
    }
    // An idle first mount still follows its async measurements before paint.
    // After the reader interacts or a live turn starts, retain the existing
    // idle/error behavior instead of automatically following late row growth.
    const idle = sessionStatus().type === "idle" && !initialBottomAnchor
    const anchor = virtualizer.options.anchorTo
    if (idle && anchor === "end") virtualizer.options.anchorTo = "start"
    try {
      resizeItem(index, size)
    } finally {
      if (idle && anchor === "end") virtualizer.options.anchorTo = anchor
    }
    if (root && props.shouldAnchorBottom()) anchorResizedBottom()
  }
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item) => {
    if (props.shouldAnchorBottom()) return false
    const first = virtualizer.range?.startIndex
    return first !== undefined && item.index < first
  }
  const virtualItemByKey = createMemo(
    () => new Map(virtualizer.getVirtualItems().map((item) => [item.key, item] as const)),
  )
  const virtualRowKeys = createMemo(() => virtualizer.getVirtualItems().map((item) => item.key as string))
  const promptHistory = createMemo(() => historyEntries(props.userMessages, getMsgParts))
  const visiblePromptID = createMemo(() => {
    const items = virtualizer.getVirtualItems()
    const offset = (virtualizer.scrollOffset ?? 0) + (showToolbar() ? timelineToolbarHeight : 0)
    const first = items.find((item) => item.end > offset)
    return first ? timelineRows()[first.index]?.userMessageID : props.userMessages.at(-1)?.id
  })
  const [confirmedHistoryPrompt, setConfirmedHistoryPrompt] = createSignal<string>()
  let historyNavigationRevision = 0
  const clearHistorySelection = () => {
    historyNavigationRevision++
    setConfirmedHistoryPrompt(undefined)
  }
  createEffect(on(sessionKey, clearHistorySelection, { defer: true }))
  const activeHistoryPromptID = createMemo(() => {
    const selected = confirmedHistoryPrompt()
    if (selected && location.hash === `#${props.anchor(selected)}`) return selected
    if (props.scroll.bottom) return props.userMessages.at(-1)?.id
    return visiblePromptID()
  })
  const selectHistoryPrompt = async (id: string) => {
    const message = props.userMessages.find((value) => value.id === id)
    if (!message || !props.onSelectHistoryMessage) return false
    const scope = sessionKey()
    clearHistorySelection()
    const revision = historyNavigationRevision
    const current = () => !disposed && revision === historyNavigationRevision && sessionKey() === scope && !!listRoot()?.isConnected
    clearPrependAnchor()
    props.onSelectHistoryMessage(message)
    const reached = await waitForHistoryTarget(() => document.getElementById(props.anchor(id)), listRoot, current)
    if (!current()) return "superseded" as const
    if (reached) setConfirmedHistoryPrompt(id)
    return reached
  }
  const resumeTimelineScroll = (event: MouseEvent & { currentTarget: HTMLButtonElement }) => {
    clearHistorySelection()
    if (document.activeElement === event.currentTarget) listRoot()?.focus({ preventScroll: true })
    props.onResumeScroll()
  }
  const historyReply = (id: string) =>
    (assistantMessagesByParent().get(id) ?? emptyAssistantMessages)
      .flatMap((message) => getMsgParts(message.id))
      .filter((part) => part.type === "text" && !part.synthetic && !part.ignored)
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("\n")
  createEffect(() => {
    props.setRevealMessage?.((id) => {
      const index = messageRowIndex().get(id)
      if (index === undefined) return
      virtualizer.scrollToIndex(index, { align: "center" })
    })
    props.setScrollToEnd?.(() => virtualizer.scrollToEnd())
    props.setHistoryAnchor?.({ capture: capturePrependAnchor, restore: restorePrependAnchor })
  })

  let overscanFrame: number | undefined
  onMount(() => {
    // onMount runs before paint. Do not wait for a second animation frame to
    // align a cold tab whose estimated rows have just been measured.
    queueMicrotask(() => {
      if (!disposed && props.shouldAnchorBottom() && !props.hasScrollGesture()) virtualizer.scrollToEnd()
    })
    overscanFrame = requestAnimationFrame(() => {
      if (props.shouldAnchorBottom()) virtualizer.scrollToEnd()
      overscanFrame = requestAnimationFrame(() => {
        overscanFrame = undefined
        if (renderOverscan() < 20) setRenderOverscan(20)
        if (props.shouldAnchorBottom()) virtualizer.scrollToEnd()
      })
    })
  })

  const maybeAnchorBottom = () => {
    if (timelineRows().length === 0) return
    if (sessionStatus().type === "idle") return
    const lastRow = timelineRows().at(-1)
    if (lastRow?._tag === "TurnDivider" && lastRow.label === "interrupted") return
    if (!props.shouldAnchorBottom() || props.hasScrollGesture()) return
    if (resizePinFrame !== undefined) cancelAnimationFrame(resizePinFrame)
    clearPrependAnchor()
    if (prependAnchorFrame !== undefined) cancelAnimationFrame(prependAnchorFrame)
    virtualizer.scrollToEnd()
  }

  let measuredSessionKey = sessionKey()
  createEffect(() => {
    const key = sessionKey()
    timelineRows().length
    if (measuredSessionKey !== key) {
      measuredSessionKey = key
      virtualizer.measure()
    }
    maybeAnchorBottom()
  })

  onCleanup(() => {
    disposed = true
    initialBottomAnchor = false
    clearPrependAnchor()
    timelineCache.delete(ownerSessionKey)
    timelineCache.set(ownerSessionKey, { measurements: virtualizer.takeSnapshot(), toolOpen: { ...toolOpen } })
    while (timelineCache.size > 16) timelineCache.delete(timelineCache.keys().next().value!)
    if (resizePinFrame !== undefined) cancelAnimationFrame(resizePinFrame)
    if (overscanFrame !== undefined) cancelAnimationFrame(overscanFrame)
    props.setRevealMessage?.(() => {})
    props.setScrollToEnd?.(() => {})
    props.setHistoryAnchor?.({ capture: () => {}, restore: () => {} })
  })

  const [title, setTitle] = createStore({
    draft: "",
    expectedTitle: "",
    conflict: false,
    editing: false,
    menuOpen: false,
    pendingRename: false,
    pendingShare: false,
    pendingDelete: undefined as string | undefined,
  })
  const titleOwnership = createSessionOwnership(sessionKey)
  createEffect(() => {
    if (!title.menuOpen) return
    // A portaled menu can retain its pointer lock when another layer consumes Escape.
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return
      setTitle("menuOpen", false)
      event.preventDefault()
      event.stopPropagation()
    }
    window.addEventListener("keydown", dismiss, true)
    onCleanup(() => window.removeEventListener("keydown", dismiss, true))
  })
  let titleRef: HTMLInputElement | undefined

  const [share, setShare] = createStore({
    open: false,
    dismiss: null as "escape" | "outside" | null,
    status: "loading" as "loading" | "ready" | "failed",
    url: undefined as string | undefined,
  })
  const shareUrl = () => share.url
  const shareOwnership = createSessionOwnership(() => JSON.stringify([
    sessionKey(), info()?.workspaceID, shareEnabled(), share.open,
  ]))
  let more: HTMLButtonElement | undefined
  let replyShareAnchor: HTMLElement | undefined

  createEffect(
    on(
      sessionKey,
      () => {
        replyShareAnchor = undefined
        setReplyAction({ pending: false, userID: "", notice: "", error: "" })
      },
      { defer: true },
    ),
  )

  const bindListRoot = (root: HTMLDivElement) => {
    if (root === listRoot()) return
    setListRoot(root)
    props.setScrollRef(root)
  }

  const handleListWheel = (event: WheelEvent & { currentTarget: HTMLDivElement }) => {
    if (!prependLoading) clearPrependAnchor()
    const root = event.currentTarget
    const delta = normalizeWheelDelta({
      deltaY: event.deltaY,
      deltaMode: event.deltaMode,
      rootHeight: root.clientHeight,
    })
    if (!delta) return
    markBoundaryGesture({ root, target: event.target, delta, onMarkScrollGesture: props.onMarkScrollGesture })
  }

  const handleListTouchStart = (event: TouchEvent) => {
    if (!prependLoading) clearPrependAnchor()
    touchGesture = event.touches[0]?.clientY
  }

  const handleListTouchMove = (event: TouchEvent & { currentTarget: HTMLDivElement }) => {
    const next = event.touches[0]?.clientY
    const prev = touchGesture
    touchGesture = next
    if (next === undefined || prev === undefined) return

    const delta = prev - next
    if (!delta) return

    markBoundaryGesture({
      root: event.currentTarget,
      target: event.target,
      delta,
      onMarkScrollGesture: props.onMarkScrollGesture,
    })
  }

  const handleListTouchEnd = () => {
    touchGesture = undefined
  }

  const handleListPointerDown = (event: PointerEvent & { currentTarget: HTMLDivElement }) => {
    if (!prependLoading) clearPrependAnchor()
    props.onMarkScrollGesture(event.target)
  }

  const handleListPointerMove = (event: PointerEvent) => {
    if (event.buttons !== 1) return
    props.onMarkScrollGesture(event.target)
  }

  const handleListKeyDown = (event: KeyboardEvent & { currentTarget: HTMLDivElement }) => {
    const key = scrollKey(event)
    if (!key) return
    if (!isScrollKeyTarget(event.target, key)) return
    if (scrollKeyOwner(event.currentTarget, event.target, key) !== event.currentTarget) return
    if (!prependLoading) clearPrependAnchor()
    props.onMarkScrollGesture(event.currentTarget)
  }

  const handleListScroll = (event: Event & { currentTarget: HTMLDivElement }) => {
    if (prependLoading) updatePrependAnchor()
    props.onScheduleScrollState(event.currentTarget)
    props.onHistoryScroll()
    if (!props.hasScrollGesture()) return
    clearHistorySelection()
    props.onUserScroll()
    props.onAutoScrollHandleScroll()
    props.onMarkScrollGesture(event.currentTarget)
  }

  onCleanup(() => {
    props.setScrollRef(undefined)
  })

  const readShare = async () => {
    const source = info()
    if (!share.open || !shareEnabled() || !source) return
    const owner = shareOwnership.capture()
    setShare({ status: "loading", url: undefined })
    try {
      const url = await readSessionShare(sdk().client.session, source)
      owner.run(() => setShare({ status: "ready", url }))
    } catch {
      owner.run(() => setShare("status", "failed"))
    }
  }
  createEffect(on(
    () => [shareOwnership.key(), info()?.id] as const,
    () => {
      setShare({ status: "loading", url: undefined })
      if (share.open && !shareEnabled()) {
        setShare("open", false)
        return
      }
      void readShare()
    },
  ))

  let shareViewAttempt = 0
  const viewShare = async () => {
    const url = shareUrl()
    if (!url) return
    const owner = shareOwnership.capture()
    const attempt = ++shareViewAttempt
    if (await openShareLink(platform, url)) return
    if (!owner.current() || shareUrl() !== url || attempt !== shareViewAttempt) return
    showToast({ title: language.t("session.share.openFailed"), variant: "error" })
  }

  const errorMessage = (err: unknown) => {
    if (err && typeof err === "object" && "data" in err) {
      const data = (err as { data?: { message?: string } }).data
      if (data?.message) return data.message
    }
    if (err instanceof Error) return err.message
    return language.t("common.requestFailed")
  }

  type ShareRequest = {
    sessionID: string
    workspace?: string
    client: ReturnType<typeof sdk>["client"]
    owner: ReturnType<typeof props.captureSessionOwnership>
  }
  const shareRequest = (sessionID: string): ShareRequest => ({
    sessionID, workspace: info()?.workspaceID, client: sdk().client, owner: shareOwnership.capture(),
  })
  const showShareFailure = (error: unknown, operation: "share" | "unshare", input: ShareRequest) => {
    if (!input.owner.current()) return
    showToast({
      title: language.t(`toast.session.${operation}.failed.title`),
      description: language.t(isSessionShareUnavailable(error, operation)
        ? `session.${operation}.unavailable` : `toast.session.${operation}.failed.description`),
      variant: "error",
    })
  }
  const shareMutation = useMutation(() => ({
    mutationFn: ({ client, sessionID, workspace }: ShareRequest) => client.session.share({ sessionID, workspace }),
    onSuccess: (_result, input) => {
      if (input.owner.current()) void readShare()
    },
    onError: (error, input) => showShareFailure(error, "share", input),
  }))

  const unshareMutation = useMutation(() => ({
    mutationFn: ({ client, sessionID, workspace }: ShareRequest) => client.session.unshare({ sessionID, workspace }),
    onSuccess: (_result, input) => {
      if (input.owner.current()) void readShare()
    },
    onError: (error, input) => showShareFailure(error, "unshare", input),
  }))

  const titleMutation = useMutation(() => ({
    mutationFn: (input: {
      origin: NonNullable<ReturnType<typeof info>>
      next: string
      expectedTitle: string
      owner: ReturnType<typeof titleOwnership.capture>
      client: ReturnType<typeof sdk>
      server: ReturnType<typeof serverSDK>
    }) => renameSessionWithReceipt(input.server, input.origin, input.next, input.owner.current, () => input.client.api.session.rename({
      sessionID: input.origin.id,
      title: input.next,
      expectedTitle: input.expectedTitle,
    })),
    onSuccess: (_, input) => {
      if (!input.owner.current()) return
      sync().set(
        produce((draft) => {
          const session = draft.session.find((item) => item.id === input.origin.id)
          if (session?.title === input.expectedTitle) session.title = input.next
        }),
      )
      setTitle({ editing: false, conflict: false })
    },
    onError: async (err, input) => {
      if (!input.owner.current()) return
      const current = await readRenameConflict(err, input.server, input.origin, input.expectedTitle, input.owner.current)
      if (!input.owner.current()) return
      if (current !== undefined) setTitle({ expectedTitle: current, conflict: true })
      showToast({
        title: language.t("common.requestFailed"),
        description: current === undefined
          ? renameReceiptNotice(err, language.locale()) ?? errorMessage(err)
          : renameConflictNotice(language.locale(), current),
      })
    },
  }))

  const shareSession = () => {
    const id = sessionID()
    if (!id || shareMutation.isPending || unshareMutation.isPending) return
    if (!share.open || !shareEnabled() || share.status !== "ready" || shareUrl()) return
    shareMutation.mutate(shareRequest(id))
  }

  const unshareSession = () => {
    const id = sessionID()
    if (!id || unshareMutation.isPending || shareMutation.isPending) return
    if (!share.open || !shareEnabled() || share.status !== "ready" || !shareUrl()) return
    unshareMutation.mutate(shareRequest(id))
  }
  let pendingShareCopy: { key: string; url: string } | undefined
  const copyShareUrl: JSX.EventHandler<HTMLButtonElement, MouseEvent> = async (event) => {
    const url = shareUrl()
    if (!url) return
    const button = event.currentTarget
    const owner = shareOwnership.capture()
    if (pendingShareCopy?.key === owner.key && pendingShareCopy.url === url) return
    const attempt = { key: owner.key, url }
    pendingShareCopy = attempt
    let copied = false
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(url)
        copied = true
      }
    } catch {
      // The browser can still allow copying a selection when its Clipboard API is denied.
    } finally {
      if (pendingShareCopy === attempt) pendingShareCopy = undefined
    }
    if (!owner.current() || shareUrl() !== url || !button.isConnected) return
    const popover = button.closest<HTMLElement>('[data-component="popover-content"]')
    if (!copied && popover) copied = copyTextUsingSelection(url, popover)
    if (!copied) {
      showToast({ variant: "error", title: language.t("toast.session.share.copyFailed.title") })
      return
    }
    showToast({
      variant: "success",
      icon: "circle-check",
      title: language.t("session.share.copy.copied"),
      description: url,
    })
  }
  const selectShareUrlText: JSX.EventHandler<HTMLDivElement, MouseEvent> = (event) => {
    const selection = window.getSelection()
    if (!selection) return
    const range = document.createRange()
    range.selectNodeContents(event.currentTarget)
    selection.removeAllRanges()
    selection.addRange(range)
  }

  createEffect(
    on(
      sessionKey,
      () =>
        setTitle({
          draft: "",
          expectedTitle: "",
          conflict: false,
          editing: false,
          menuOpen: false,
          pendingRename: false,
          pendingShare: false,
          pendingDelete: undefined,
        }),
      { defer: true },
    ),
  )

  createEffect(
    on(
      () => [parentID(), childTaskDescription()] as const,
      ([id, description]) => {
        if (!id || description) return
        if (sync().data.message[id] !== undefined) return
        void sync().session.sync(id)
      },
      { defer: true },
    ),
  )

  const openTitleEditor = () => {
    const original = titleValue()
    if (!sessionID() || parentID() || original === undefined || titleMutation.isPending) return
    setTitle({ editing: true, draft: sessionTitle(original) ?? "", expectedTitle: original, conflict: false })
    requestAnimationFrame(() => {
      if (!titleRef) return
      titleRef.focus()
      titleRef.select()
    })
  }

  const closeTitleEditor = () => {
    if (titleMutation.isPending) return
    setTitle({ editing: false, conflict: false })
  }

  const saveTitleEditor = () => {
    const origin = info()
    if (!origin) return
    if (titleMutation.isPending) return

    const next = title.draft.trim()
    if (!next || next === sessionTitle(title.expectedTitle)) {
      closeTitleEditor()
      return
    }

    titleMutation.mutate({
      origin, next, expectedTitle: title.expectedTitle, owner: titleOwnership.capture(), client: sdk(), server: serverSDK(),
    })
  }

  const navigateAfterSessionRemoval = (sessionID: string, parentID?: string, nextSessionID?: string) => {
    if (params.id !== sessionID) return
    const href = (id: string) =>
      params.serverKey ? sessionHref(requireServerKey(params.serverKey), id) : legacySessionHref(sdk().directory, id)
    if (parentID) {
      navigate(href(parentID))
      return
    }
    if (nextSessionID) {
      navigate(href(nextSessionID))
      return
    }
    if (params.serverKey) {
      tabs.newDraft({ server: requireServerKey(params.serverKey), directory: sdk().directory })
      return
    }
    navigate(`/${params.dir}/session`)
  }

  const archiveSession = async (sessionID: string) => {
    const sdkContext = sdk()
    const syncContext = sync()
    const serverContext = serverSDK()
    const source = ServerConnection.key(serverContext.server)
    const session = syncContext.session.get(sessionID)
    if (!session) return

    // The archive event can clear the messages and remount the timeline while
    // the session page is still active.
    const owner = props.captureSessionOwnership()
    const key = sessionKey()
    if (archivingSessions.has(key)) return
    archivingSessions.add(key)
    const current = () => owner.current() && sdk() === sdkContext && serverSDK() === serverContext
    const sessions = syncContext.data.session ?? []
    const index = sessions.findIndex((s) => s.id === sessionID)
    const nextSession = index === -1 ? undefined : (sessions[index + 1] ?? sessions[index - 1])

    try {
      await archiveSessionWithRecovery({
        server: source,
        session,
        archive: () => sdkContext.api.session.archive({ sessionID }),
        remove: () => {
          syncContext.set(
            produce((draft) => {
              const index = draft.session.findIndex((s) => s.id === sessionID)
              if (index !== -1) draft.session.splice(index, 1)
            }),
          )
          syncContext.session.evict(sessionID)
          if (current()) navigateAfterSessionRemoval(sessionID, session.parentID, nextSession?.id)
        },
        onArchived: () => refreshHomeArchiveQueries(queryClient, source),
        onError: (err) => showToast({
          title: language.t("common.requestFailed"),
          description: errorMessage(err),
        }),
        recovery: sessionArchiveRecovery(serverContext, session, language, current),
      })
    } finally {
      archivingSessions.delete(key)
    }
  }

  const deleteSession = async (sessionID: string, close: () => void) => {
    const sdkContext = sdk()
    const syncContext = sync()
    const serverContext = serverSDK()
    const source = ServerConnection.key(serverContext.server)
    // Deleting a session can replace the entire page with the not-found view
    // before the response arrives. The server route still owns the selection.
    const current = () => {
      const route = layout.route()
      return route.type === "session" && route.server === source && route.sessionId === sessionID &&
        serverSDK.isAlive() && serverSDK() === serverContext
    }
    const session = syncContext.session.get(sessionID)
    if (!session) return

    const sessions = (syncContext.data.session ?? []).filter((s) => !s.parentID && !s.time?.archived)
    const index = sessions.findIndex((s) => s.id === sessionID)
    const nextSession = index === -1 ? undefined : (sessions[index + 1] ?? sessions[index - 1])

    const removed = new Set<string>([sessionID])
    const byParent = new Map<string, string[]>()
    for (const item of syncContext.data.session) {
      const parentID = item.parentID
      if (!parentID) continue
      const existing = byParent.get(parentID)
      if (existing) {
        existing.push(item.id)
        continue
      }
      byParent.set(parentID, [item.id])
    }

    const stack = [sessionID]
    while (stack.length) {
      const parentID = stack.pop()
      if (!parentID) continue

      const children = byParent.get(parentID)
      if (!children) continue

      for (const child of children) {
        if (removed.has(child)) continue
        removed.add(child)
        stack.push(child)
      }
    }

    const complete = () => {
      if (current()) navigateAfterSessionRemoval(sessionID, session.parentID, nextSession?.id)
      syncContext.set(
        produce((draft) => {
          draft.session = draft.session.filter((s) => !removed.has(s.id))
        }),
      )
      for (const id of removed) syncContext.session.evict(id)
      notifySessionTabsRemoved({ server: source, directory: sdkContext.directory, sessionIDs: [...removed] })
      void refreshHomeArchiveQueries(queryClient, source)
    }

    try {
      await sdkContext.api.session.remove({ sessionID, directory: sdkContext.directory })
    } catch (cause) {
      if (!current()) {
        close()
        return
      }
      if (!isTransientBootstrapReadError(cause)) {
        showToast({
          title: language.t("session.delete.failed.title"),
          description: publicErrorMessage(cause, errorMessage(cause)),
        })
        return
      }
      close()
      const name = sessionTitle(session.title) || sessionID
      let checking = false
      let settled = false
      const verify = async () => {
        if (checking || settled || !current()) return
        checking = true
        let result: Awaited<ReturnType<typeof readSessionDeletionStatus>>
        try {
          result = await readSessionDeletionStatus(serverContext, session, current)
        } catch {
          if (current()) showToast({
            title: language.t("home.archived.deleteUnconfirmed", { name }),
            persistent: true,
            actions: [{ label: language.t("home.archived.deleteCheck"), onClick: () => void verify() }],
          })
          return
        } finally {
          checking = false
        }
        if (!current()) return
        settled = true
        if (result === "present") {
          showToast({ title: language.t("home.archived.deleteStillExists") })
          return
        }
        complete()
        showToast({ title: language.t("home.archived.deleted"), variant: "success" })
      }
      await verify()
      return
    }
    close()
    complete()
  }

  const navigateParent = () => {
    const id = parentID()
    if (!id) return
    navigate(
      params.serverKey ? sessionHref(requireServerKey(params.serverKey), id) : legacySessionHref(sdk().directory, id),
    )
  }

  const deletionKey = (id: string) => JSON.stringify([ServerConnection.key(serverSDK().server), sdk().directory, id])
  const deletionPending = (id: string) => deletingSessions[deletionKey(id)] === true
  const showDeleteSessionDialog = (sessionID: string) => {
    const owner = replyOwnership.capture()
    void startTransition(() => {
      if (!owner.current() || params.id !== sessionID || deletionPending(sessionID)) return
      const handle = dialog.showScoped(() => <DialogDeleteSession sessionID={sessionID} close={() => handle.close()} />)
    })
  }
  const openPendingDeletion = (event: Event) => {
    const id = title.pendingDelete
    if (!id) return false
    setTitle("pendingDelete", undefined)
    event.preventDefault()
    more?.focus()
    showDeleteSessionDialog(id)
    return true
  }

  function DialogDeleteSession(props: { sessionID: string; close: () => void }) {
    const owner = replyOwnership.capture()
    const syncContext = sync()
    const key = deletionKey(props.sessionID)
    const pending = () => deletingSessions[key] === true
    const name = createMemo(
      () => sessionTitle(syncContext.session.get(props.sessionID)?.title) ?? language.t("command.session.new"),
    )
    const handleDelete = async () => {
      if (pending() || disposed || !owner.current() || sessionID() !== props.sessionID) return
      setDeletingSessions(key, true)
      try {
        await deleteSession(props.sessionID, props.close)
      } finally {
        setDeletingSessions(key, undefined)
      }
    }

    if (settings.general.newLayoutDesigns())
      return (
        <DialogV2 fit>
          <DialogHeader hideClose>
            <DialogTitleGroup
              title={language.t("session.delete.title")}
              description={language.t("session.delete.confirm", { name: name() })}
            />
          </DialogHeader>
          <DialogFooter>
            <ButtonV2 variant="ghost" onClick={props.close}>
              {language.t("common.cancel")}
            </ButtonV2>
            <ButtonV2 variant="danger" disabled={pending()} aria-busy={pending()} onClick={handleDelete}>
              {language.t("session.delete.button")}
            </ButtonV2>
          </DialogFooter>
        </DialogV2>
      )

    return (
      <Dialog title={language.t("session.delete.title")} fit>
        <div class="flex flex-col gap-4 pl-6 pr-2.5 pb-3">
          <div class="flex flex-col gap-1">
            <span class="text-14-regular text-text-strong">
              {language.t("session.delete.confirm", { name: name() })}
            </span>
          </div>
          <div class="flex justify-end gap-2">
            <Button variant="ghost" size="large" onClick={props.close}>
              {language.t("common.cancel")}
            </Button>
            <Button variant="primary" size="large" disabled={pending()} aria-busy={pending()} onClick={handleDelete}>
              {language.t("session.delete.button")}
            </Button>
          </div>
        </div>
      </Dialog>
    )
  }

  const workingTurn = (userMessageID: string) => sessionStatus().type !== "idle" && activeMessageID() === userMessageID

  const turnDurationMs = (userMessageID: string) => {
    const message = messageByID().get(userMessageID)
    if (!message || message.role !== "user") return
    const end = (assistantMessagesByParent().get(userMessageID) ?? emptyAssistantMessages).reduce<number | undefined>(
      (max, item) => {
        const completed = item.time.completed
        if (typeof completed !== "number") return max
        if (max === undefined) return completed
        return Math.max(max, completed)
      },
      undefined,
    )
    if (typeof end !== "number") return
    if (end < message.time.created) return
    return end - message.time.created
  }

  const assistantCopyPartID = (userMessageID: string) => {
    if (workingTurn(userMessageID)) return null
    const messages = assistantMessagesByParent().get(userMessageID) ?? emptyAssistantMessages

    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i]
      if (!message) continue

      const parts = getMsgParts(message.id)
      for (let j = parts.length - 1; j >= 0; j--) {
        const part = parts[j]
        if (!part || part.type !== "text" || !part.text?.trim()) continue
        return part.id
      }
    }
  }

  const replyBlocked = () => {
    const id = sessionID()
    if (!id || !info()) return replyLabel("当前会话尚未就绪", "The conversation is not ready")
    if (replyAction.pending || props.replyRegeneration.pending)
      return replyLabel("消息操作正在进行", "A message action is in progress")
    if (sessionStatus().type !== "idle" || sync().data.session_working(id))
      return replyLabel("请等待当前回复结束", "Wait for the current reply to finish")
    if (sync().data.permission[id]?.length || sync().data.question[id]?.length)
      return replyLabel("请先处理当前权限请求或提问", "Resolve the pending permission request or question first")
    return undefined
  }

  const retryRegeneration = async (recovery: RegenerateReplyRecovery) => {
    if (replyAction.pending || props.replyRegeneration.pending || !recovery.ready() || !recovery.retry) return
    const owner = props.captureSessionOwnership()
    const operation = Symbol()
    const current = () => owner.current() && props.replyRegeneration.pending === operation
    props.setReplyRegeneration({ recovery, pending: operation })
    try {
      const result = await recovery.retry()
      if (!current()) return
      props.setReplyRegeneration({ recovery: typeof result === "string" ? undefined : result, pending: undefined })
      if (result === "superseded") showToast({
        title: replyLabel("会话已变化", "Conversation changed"),
        description: replyLabel("请核对当前消息后决定是否重新发送。", "Review the current messages before resending."),
      })
    } catch (error) {
      if (current()) props.setReplyRegeneration({ recovery: { ...recovery, error }, pending: undefined })
    }
  }

  const replyActionsFor = (userID: string): MessageReplyActionSet | undefined => {
    const user = messageByID().get(userID)
    if (!user || user.role !== "user") return
    const owner = replyOwnership.capture()
    const source = sdk()
    const server = serverSDK()
    const sourceSync = sync()
    const current = () => !disposed && owner.current()
    // SessionPage survives an empty-history timeline remount. Its existing
    // ownership token still expires on real page/source/session navigation.
    const continuationOwner = props.captureSessionOwnership()
    const disabledReason = replyBlocked()
    const selectedRoute = () => {
      if (!local.model.ready() || !local.modelSelection.ready() || local.modelSelection.unavailable()) return undefined
      const model = local.model.current()
      if (!model) return undefined
      const key = local.modelSelection.key()
      if (key && (key.providerID !== model.provider.id || key.modelID !== model.id)) return undefined
      return { providerID: model.provider.id, modelID: model.id, variant: local.model.variant.current() }
    }
    const isCommandTurn = () => (assistantMessagesByParent().get(userID) ?? emptyAssistantMessages)
      .some((assistant) => getMsgParts(assistant.id).some((part) => isDirectShellToolForTurn(part, assistant)))
    const commandTurn = isCommandTurn()
    const modelReason = !commandTurn && (!user.agent || !selectedRoute())
      ? replyLabel("请选择当前可用的模型后重新生成", "Select an available current model before regenerating")
      : undefined
    const run = async (kind: "retry" | "branch" | "revert") => {
      if (!current() || replyBlocked() || (kind === "retry" && (modelReason || isCommandTurn()))) return
      const directory = source.directory
      const operation = kind === "retry" ? Symbol() : undefined
      const ownsRegeneration = () => !!operation && continuationOwner.current() && props.replyRegeneration.pending === operation
      if (operation) props.setReplyRegeneration({ recovery: props.replyRegeneration.recovery, pending: operation })
      setReplyAction({ pending: true, userID, error: "", notice: "" })
      try {
        if (kind === "revert") {
          await props.actions?.revert?.({ sessionID: user.sessionID, messageID: userID })
          return
        }
        if (kind === "branch") {
          if (props.actions?.fork) {
            await props.actions.fork({ sessionID: user.sessionID, messageID: userID })
            return
          }
          const originalPrompt = extractPromptFromParts(getMsgParts(userID), {
            directory,
            attachmentName: language.t("common.attachment"),
          })
          // Preserve DialogFork's boundary and draft restoration without replacing this draft.
          await forkSession(
            { server: server.server, protocol: source.protocol, directory,
              workspaceID: sourceSync.session.get(user.sessionID)?.workspaceID, sessionID: user.sessionID, messageID: userID },
            (branchID) => source.api.session.fork({ sessionID: user.sessionID, messageID: userID, branchID }),
            current,
            (forked) => {
              navigate(
                params.serverKey
                  ? sessionHref(requireServerKey(params.serverKey), forked.id)
                  : legacySessionHref(directory, forked.id),
              )
            },
            (forked) => prompt.seedEmpty(originalPrompt, { dir: base64Encode(directory), id: forked.id }, current),
          )
          return
        }
        const route = selectedRoute()
        if (!route) throw new Error(replyLabel("当前选择的模型不可用，请重新选择后重试。", "The selected model is unavailable. Select a model before retrying."))
        const request = captureReplyPrompt(user, getMsgParts(userID), Identifier.ascending("message"), route)
        const selectionCurrent = () => {
          const selected = selectedRoute()
          return continuationOwner.current() && !!selected && selected.providerID === route.providerID && selected.modelID === route.modelID && selected.variant === route.variant
        }
        const idleForResending = () => (sourceSync.data.session_status[user.sessionID]?.type ?? "idle") === "idle" &&
          !sourceSync.data.session_working(user.sessionID) &&
          !sourceSync.data.permission[user.sessionID]?.length && !sourceSync.data.question[user.sessionID]?.length
        const canContinue = () => selectionCurrent() && idleForResending()
        const result = await regenerateConversationReply({
          api: server.operationsApi.sessions,
          target: { sessionID: user.sessionID, messageID: userID, expectedDirectory: directory },
          receiptLookup: {
            requestID: request.id,
            read: () => server.operationsApi.sessions.rewindReceipt({ sessionID: user.sessionID, requestID: request.id }),
          },
          current: continuationOwner.current,
          ready: canContinue,
          confirm: preview => confirmReplyAction(
            replyLabel(
              `归档此提示词起的 ${preview.affectedMessages} 条会话消息，并使用当前选择的模型 ${route.providerID}/${route.modelID} 重新发送原提示词和附件。文件、命令、Git 历史及外部副作用保持不变；当前草稿和排队提示词保留。`,
              `Archive ${preview.affectedMessages} conversation messages from this prompt and resend its original text and attachments with the selected model ${route.providerID}/${route.modelID}. Files, commands, Git history and external effects remain unchanged. Your current draft and queued prompts are preserved.`,
            ),
            { isCurrent: canContinue, title: replyLabel("重新生成回复", "Regenerate reply"), confirmLabel: replyLabel("重新生成", "Regenerate") },
          ),
          rewindRead: revision => sourceSync.session.history.rewindAcknowledged(user.sessionID, revision),
          replacementVisible: () => !!sourceSync.data.message[user.sessionID]?.some(message => message.id === request.id),
          submit: afterRewind => source.api.session.prompt({ ...request, afterRewind, system: request.system ?? DEFAULT_VISIBLE_LANGUAGE_SYSTEM_PROMPT }),
        })
        if (typeof result !== "string") {
          if (ownsRegeneration()) props.setReplyRegeneration({ recovery: result, pending: undefined })
          return
        }
        if (result === "admitted" && ownsRegeneration()) {
          props.setReplyRegeneration({ recovery: undefined, pending: undefined })
        }
        if (result === "superseded" && ownsRegeneration()) {
          props.setReplyRegeneration({ recovery: undefined, pending: undefined })
          showToast({ title: replyLabel("会话已变化", "Conversation changed") })
          return
        }
        if (current())
          setReplyAction(
            "notice",
            result === "admitted"
              ? replyLabel("重新生成请求已提交", "Regeneration was submitted")
              : result === "cancelled"
                ? ""
                : replyLabel("会话或模型选择已变化，未追加新的请求。", "The conversation or model selection changed; no additional request was sent."),
          )
      } catch (error) {
        if (current()) setReplyAction({ error: error instanceof SessionForkStorageError
          ? language.t("session.fork.storageUnavailable") : errorMessage(error), notice: "" })
      } finally {
        if (ownsRegeneration()) {
          props.setReplyRegeneration({ recovery: props.replyRegeneration.recovery, pending: undefined })
        }
        if (current()) setReplyAction("pending", false)
      }
    }
    return {
      retry: commandTurn ? undefined : {
        label: replyLabel("重新生成回复", "Regenerate reply"),
        disabledReason: disabledReason || modelReason,
        run: () => void run("retry"),
      },
      branch: { label: language.t("command.session.fork"), disabledReason, run: () => void run("branch") },
      moreLabel: language.t("common.moreOptions"),
      more: [
        ...(props.actions?.revert
          ? [{ id: "revert", label: language.t("ui.message.revertMessage"), disabledReason, run: () => void run("revert") }]
          : []),
        {
          id: "checkpoints",
          label: replyLabel("检查点与对话回退", "Checkpoints and rewind"),
          run: () => {
            if (current()) openReplyCheckpoints()
          },
        },
        {
          id: "feedback",
          label: replyLabel("会话反馈", "Session feedback"),
          run: () => {
            if (current()) openReplyFeedback()
          },
        },
        ...(shareEnabled() && !parentID()
          ? [
              {
                id: "share",
                label: language.t("session.share.action.share"),
                run: (origin?: HTMLElement) => {
                  if (!current() || !shareEnabled() || parentID()) return
                  replyShareAnchor = origin?.isConnected ? origin : undefined
                  setShare({ open: true, dismiss: null })
                },
              },
            ]
          : []),
      ],
      busy: replyAction.pending,
      notice: replyAction.userID === userID ? replyAction.notice : undefined,
      error: replyAction.userID === userID ? replyAction.error : undefined,
    }
  }

  const renderAssistantPartGroup = (row: Accessor<TimelineRowMap["AssistantPart"]>, onSizeChange?: () => void) => {
    if (row().group.type === "commands") {
      const parts = createMemo(() => {
        const group = row().group
        if (group.type !== "commands") return emptyTools
        return group.refs
          .map((ref) => getMsgPart(ref.messageID, ref.partID))
          .filter((part): part is ToolPart => part?.type === "tool")
      })
      const commandOpenKey = () => `commands:${row().group.key}`
      const open = createMemo(() => toolOpen[commandOpenKey()] === true)

      return (
        <CommandToolGroup
          parts={parts()}
          open={open()}
          onOpenChange={(value) => setToolOpen(commandOpenKey(), value)}
          busy={
            workingTurn(row().userMessageID) && lastAssistantGroupKey().get(row().userMessageID) === row().group.key
          }
          onSizeChange={onSizeChange}
        />
      )
    }

    if (row().group.type === "context") {
      const parts = createMemo(() => {
        const group = row().group
        if (group.type !== "context") return emptyTools
        return group.refs
          .map((ref) => getMsgPart(ref.messageID, ref.partID))
          .filter((part): part is ToolPart => part?.type === "tool")
      })
      const contextOpenKey = () => `context:${row().group.key}`
      const open = createMemo(() => {
        return toolOpen[contextOpenKey()] === true
      })

      return (
        <ContextToolGroup
          parts={parts()}
          open={open()}
          onOpenChange={(value) => setToolOpen(contextOpenKey(), value)}
          busy={
            workingTurn(row().userMessageID) && lastAssistantGroupKey().get(row().userMessageID) === row().group.key
          }
          onSizeChange={onSizeChange}
        />
      )
    }

    const message = createMemo(() => {
      const group = row().group
      if (group.type !== "part") return
      return messageByID().get(group.ref.messageID)
    })
    const part = createMemo(() => {
      const group = row().group
      if (group.type !== "part") return
      return getMsgPart(group.ref.messageID, group.ref.partID)
    })
    const defaultOpen = createMemo(() => {
      const item = part()
      if (!item) return
      return partDefaultOpen(item, settings.general.shellToolPartsExpanded(), settings.general.editToolPartsExpanded())
    })
    const task = createMemo(() => mcpTaskMetadata(part()))

    return (
      <Show when={message()}>
        {(message) => (
          <Show when={part()}>
            {(part) => (<>
              <MessagePart
                part={part()}
                message={message()}
                showAssistantCopyPartID={assistantCopyPartID(row().userMessageID)}
                turnDurationMs={turnDurationMs(row().userMessageID)}
                useV2Actions={settings.general.newLayoutDesigns()}
                replyActions={settings.general.newLayoutDesigns() ? replyActionsFor(row().userMessageID) : undefined}
                defaultOpen={defaultOpen()}
                toolOpen={toolOpen[part().id] ?? defaultOpen()}
                onToolOpenChange={(open) => setToolOpen(part().id, open)}
                deferToolContent
                virtualizeDiff={false}
                onContentRendered={onSizeChange}
              />
              <Show when={task()?.actionID} keyed>{(actionID) => (
                <McpTaskCard actionID={actionID} sessionID={part().sessionID} statusRevision={task()?.statusRevision}
                  source={() => {
                    const server = serverSDK()
                    const workspace = sync().session.get(part().sessionID)?.workspaceID
                    return { api: server.operationsApi.mcp, scope: sessionKey(), location: { directory: sdk().directory, workspace } }
                  }} />
              )}</Show>
            </>)}
          </Show>
        )}
      </Show>
    )
  }

  function TimelineRowFrame(input: { row: Accessor<FramedTimelineRow>; children: JSX.Element }) {
    const anchor = () => {
      const row = input.row()
      return row._tag === "CommentStrip" || (row._tag === "UserMessage" && row.anchor)
    }
    const previousAssistantPart = () => {
      const row = input.row()
      return row._tag === "AssistantPart" && row.previousAssistantPart
    }

    return (
      <div
        id={anchor() ? props.anchor(input.row().userMessageID) : undefined}
        data-message-id={input.row().userMessageID}
        data-timeline-row={input.row()._tag}
        classList={{
          "min-w-0 w-full max-w-full": true,
          "md:max-w-[calc(var(--arforge-review-reading-width,760px)+40px)] 2xl:max-w-[840px]": props.centered,
          "md:mx-auto": props.centered,
          "pt-3": previousAssistantPart(),
        }}
      >
        <div data-component="session-turn" class="min-w-0 w-full relative" style={{ height: "auto" }}>
          {input.children}
        </div>
      </div>
    )
  }

  const renderTimelineRow = (row: Accessor<TimelineRow.TimelineRow>, onSizeChange?: () => void) => {
    switch (row()._tag) {
      case "TurnGap":
        return <div data-timeline-row="TurnGap" aria-hidden="true" class="h-7" />
      case "CommentStrip": {
        const commentStripRow = row as Accessor<TimelineRowByTag<"CommentStrip">>
        const comments = createMemo(() =>
          getMsgParts(commentStripRow().userMessageID).flatMap((part) => MessageComment.fromPart(part) ?? []),
        )
        return (
          <TimelineRowFrame row={commentStripRow}>
            <div class="w-full px-4 md:px-5 pb-2">
              <div class="ml-auto max-w-[82%] overflow-x-auto no-scrollbar">
                <div class="flex w-max min-w-full justify-end gap-2">
                  <Index each={comments()}>
                    {(comment) => (
                      <div
                        classList={{
                          "shrink-0 max-w-[260px] rounded-[6px] border-border-weak-base bg-background-stronger px-2.5 py-2": true,
                          "border-[0.5px]": settings.general.newLayoutDesigns(),
                          border: !settings.general.newLayoutDesigns(),
                        }}
                      >
                        <div class="flex items-center gap-1.5 min-w-0 text-11-medium text-text-strong">
                          <FileIcon node={{ path: comment().path, type: "file" }} class="size-3.5 shrink-0" />
                          <span class="truncate">{getFilename(comment().path)}</span>
                          <Show when={comment().selection}>
                            {(selection) => (
                              <span class="shrink-0 text-text-weak">
                                {selection().startLine === selection().endLine
                                  ? `:${selection().startLine}`
                                  : `:${selection().startLine}-${selection().endLine}`}
                              </span>
                            )}
                          </Show>
                        </div>
                        <div class="pt-1 text-12-regular text-text-strong whitespace-pre-wrap break-words">
                          {comment().comment}
                        </div>
                      </div>
                    )}
                  </Index>
                </div>
              </div>
            </div>
          </TimelineRowFrame>
        )
      }
      case "UserMessage": {
        const userMessageRow = row as Accessor<TimelineRowByTag<"UserMessage">>
        const message = createMemo(() => {
          const m = messageByID().get(userMessageRow().userMessageID)
          if (m?.role === "user") return m
        })
        const messageComments = createMemo(() => {
          if (!settings.general.newLayoutDesigns()) return []
          return getMsgParts(userMessageRow().userMessageID).flatMap((part) => MessageComment.fromPart(part) ?? [])
        })
        return (
          <TimelineRowFrame row={userMessageRow}>
            <Show when={message()}>
              {(message) => (
                <div data-slot="session-turn-message-container" class="w-full px-4 md:px-5">
                  <div data-slot="session-turn-message-content" aria-live="off">
                    <Message
                      message={message()}
                      parts={getMsgParts(userMessageRow().userMessageID)}
                      actions={props.actions}
                      useV2Actions={settings.general.newLayoutDesigns()}
                      comments={messageComments()}
                    />
                  </div>
                </div>
              )}
            </Show>
          </TimelineRowFrame>
        )
      }
      case "TurnDivider": {
        const turnDividerRow = row as Accessor<TimelineRowByTag<"TurnDivider">>
        return (
          <TimelineRowFrame row={turnDividerRow}>
            <div data-slot="session-turn-message-container" class="w-full px-4 md:px-5">
              <div data-slot="session-turn-compaction">
                <MessageDivider
                  label={language.t(
                    turnDividerRow().label === "compaction" ? "ui.messagePart.compaction" : "ui.message.interrupted",
                  )}
                />
              </div>
            </div>
          </TimelineRowFrame>
        )
      }
      case "AssistantPart": {
        const assistantPartRow = row as Accessor<TimelineRowByTag<"AssistantPart">>
        return (
          <TimelineRowFrame row={assistantPartRow}>
            <div data-slot="session-turn-message-container" class="w-full px-4 md:px-5">
              <div
                data-slot="session-turn-assistant-content"
                aria-busy={workingTurn(assistantPartRow().userMessageID) || undefined}
              >
                {renderAssistantPartGroup(assistantPartRow, onSizeChange)}
                <Show
                  when={
                    settings.general.newLayoutDesigns() &&
                    !workingTurn(assistantPartRow().userMessageID) &&
                    !assistantCopyPartID(assistantPartRow().userMessageID) &&
                    lastAssistantGroupKey().get(assistantPartRow().userMessageID) === assistantPartRow().group.key
                  }
                >
                  <Show when={replyActionsFor(assistantPartRow().userMessageID)}>
                    {(actions) => <MessageReplyActionFooter actions={actions()} />}
                  </Show>
                </Show>
              </div>
            </div>
          </TimelineRowFrame>
        )
      }
      case "PrimaryDelivery": {
        const deliveryRow = row as Accessor<TimelineRowByTag<"PrimaryDelivery">>
        const open = (path: string) => {
          if (platform.platform !== "desktop" || !platform.openPath) return
          platform.openPath(path).catch((error: unknown) =>
            showToast({
              variant: "error",
              icon: "circle-x",
              title: language.t("common.requestFailed"),
              description: error instanceof Error ? error.message : String(error),
            }),
          )
        }
        return (
          <TimelineRowFrame row={deliveryRow}>
            <div data-slot="session-turn-message-container" class="w-full px-4 md:px-5">
              <div class="flex flex-col gap-2" data-slot="session-primary-delivery">
                <Show when={deliveryRow().delivery.status === "proactive"}>
                  <div class="flex items-center gap-1.5 text-11-medium uppercase tracking-wide text-text-weak">
                    <Icon name="status" size="small" />
                    <span>{deliveryRow().delivery.status}</span>
                    <span aria-hidden="true">·</span>
                    <span>localOnly</span>
                  </div>
                </Show>
                <Show when={deliveryRow().delivery.attachments.length > 0}>
                  <div class="grid gap-2 sm:grid-cols-2">
                    <For each={deliveryRow().delivery.attachments}>
                      {(attachment) => (
                        <button
                          type="button"
                          class="flex min-w-0 items-center gap-2 rounded-md border border-border-weak-base bg-background-stronger px-3 py-2 text-left disabled:cursor-default"
                          disabled={platform.platform !== "desktop" || !platform.openPath}
                          title={attachment.path}
                          onClick={() => open(attachment.path)}
                        >
                          <FileIcon node={{ path: attachment.path, type: "file" }} class="size-4 shrink-0" />
                          <span class="min-w-0 flex-1">
                            <span class="block truncate text-12-medium text-text-strong">{attachment.displayName}</span>
                            <span class="block truncate text-11-regular text-text-weak">
                              {attachment.mime} · {formatDeliveryBytes(attachment.sizeBytes)}
                            </span>
                          </span>
                          <Show when={platform.platform === "desktop" && platform.openPath}>
                            <Icon name="open-file" size="small" />
                            <span class="sr-only">{language.t("common.open")}</span>
                          </Show>
                        </button>
                      )}
                    </For>
                  </div>
                </Show>
              </div>
            </div>
          </TimelineRowFrame>
        )
      }
      case "Thinking": {
        const thinkingRow = row as Accessor<TimelineRowByTag<"Thinking">>
        const heading = createMemo(() => {
          if (settings.general.showReasoningSummaries()) return undefined
          const assistants = assistantMessagesByParent().get(thinkingRow().userMessageID) ?? emptyAssistantMessages
          for (let messageIndex = assistants.length - 1; messageIndex >= 0; messageIndex -= 1) {
            const assistant = assistants[messageIndex]
            if (!assistant) continue
            const parts = getMsgParts(assistant.id)
            for (let partIndex = parts.length - 1; partIndex >= 0; partIndex -= 1) {
              const part = parts[partIndex]
              if (part?.type !== "reasoning") continue
              const value = reasoningHeading(part.text)
              if (value) return value
            }
          }
          return undefined
        })
        return (
          <TimelineRowFrame row={thinkingRow}>
            <div data-slot="session-turn-message-container" class="w-full px-4 md:px-5">
              <TimelineThinkingRow heading={heading()} />
            </div>
          </TimelineRowFrame>
        )
      }
      case "Retry": {
        const retryRow = row as Accessor<TimelineRowByTag<"Retry">>
        return (
          <TimelineRowFrame row={retryRow}>
            <div data-slot="session-turn-message-container" class="w-full px-4 md:px-5">
              <SessionRetry status={sessionStatus()} show={activeMessageID() === retryRow().userMessageID} />
            </div>
          </TimelineRowFrame>
        )
      }
      case "DiffSummary": {
        const diffSummaryRow = row as Accessor<TimelineRowByTag<"DiffSummary">>
        return (
          <TimelineRowFrame row={diffSummaryRow}>
            <div data-slot="session-turn-message-container" class="w-full px-4 md:px-5">
              <TimelineDiffSummaryRow diffs={diffSummaryRow().diffs} />
            </div>
          </TimelineRowFrame>
        )
      }
      case "Error": {
        const errorRow = row as Accessor<TimelineRowByTag<"Error">>
        return (
          <TimelineRowFrame row={errorRow}>
            <div data-slot="session-turn-message-container" class="w-full px-4 md:px-5">
              <Card variant="error" class="error-card">
                {errorRow().text}
              </Card>
              <Show
                when={
                  settings.general.newLayoutDesigns() &&
                  !workingTurn(errorRow().userMessageID) &&
                  !lastAssistantGroupKey().has(errorRow().userMessageID)
                }
              >
                <Show when={replyActionsFor(errorRow().userMessageID)}>
                  {(actions) => <MessageReplyActionFooter actions={actions()} />}
                </Show>
              </Show>
            </div>
          </TimelineRowFrame>
        )
      }
    }
  }

  function TimelineRowView(props: { row: TimelineRow.TimelineRow; onSizeChange?: () => void }) {
    return renderTimelineRow(() => props.row, props.onSizeChange)
  }

  function VirtualTimelineRow(props: { rowKey: string }) {
    let element: HTMLDivElement
    const initialItem = virtualItemByKey().get(props.rowKey)!
    const initialRow = timelineRowByKey().get(props.rowKey)!
    const item = createMemo(() => virtualItemByKey().get(props.rowKey) ?? initialItem)
    const row = createMemo(() => timelineRowByKey().get(props.rowKey) ?? initialRow)
    const tool = () => {
      const value = row()
      if (value._tag !== "AssistantPart" || value.group.type !== "part") return
      const part = getMsgPart(value.group.ref.messageID, value.group.ref.partID)
      if (part?.type === "tool") return part
    }
    const asyncFile = () => ["edit", "write", "apply_patch"].includes(tool()?.tool ?? "")
    const [ready, setReady] = createSignal(initialItem.size <= timelineFallbackItemSize || !asyncFile())
    let contentMeasureFrame: number | undefined

    onMount(() => virtualizer.measureElement(element))

    createEffect(
      on(
        () => item().index,
        () => {
          virtualizer.measureElement(element)
        },
        { defer: true },
      ),
    )

    onCleanup(() => {
      if (contentMeasureFrame !== undefined) cancelAnimationFrame(contentMeasureFrame)
    })

    return (
      <div
        data-timeline-key={props.rowKey}
        style={{
          position: "absolute",
          top: `${item().start - (showToolbar() ? timelineToolbarHeight : 0)}px`,
          left: "0",
          width: "100%",
          height: `${item().size}px`,
          // A virtual row may intentionally be fractionally shorter than its
          // content. Let the outer clip establish that exact geometry instead
          // of allowing the inner natural height to impose a min-content size.
          "min-height": "0",
          overflow: "clip",
          // Rounded virtual measurements can otherwise clip a framed row's outer paint.
          "overflow-clip-margin": row()._tag === "TurnGap" ? undefined : "0.5px",
        }}
      >
        <div
          ref={(value) => {
            element = value
          }}
          data-index={item().index}
          style={{ "min-height": ready() ? undefined : `${initialItem.size}px` }}
        >
          <TimelineRowView
            row={row()}
            onSizeChange={() => {
              setReady(true)
              if (contentMeasureFrame !== undefined) cancelAnimationFrame(contentMeasureFrame)
              contentMeasureFrame = scheduleConnectedMeasure(element, virtualizer.measureElement)
            }}
          />
        </div>
      </div>
    )
  }

  return (
    <div
      data-component="message-timeline"
      data-history-gutter={settings.general.newLayoutDesigns() ? "" : undefined}
      class="relative w-full h-full min-w-0"
      on:click={openTimelineLink}
    >
      <SessionExecutionError
        scope={sessionKey()}
        sessionID={sessionID()}
        directory={sdk().directory}
        events={serverSDK().event}
        serverLabel={safeControlServerLabel(ServerConnection.key(serverSDK().server))}
      />
      <Show when={props.replyRegeneration.recovery}>
        {(recovery) => (
          <div
            data-component="reply-action-recovery"
            class="absolute inset-x-4 bottom-3 z-30 flex flex-wrap items-center gap-3 rounded-xl border border-v2-border-border-muted bg-v2-background-bg-layer-01 p-3 text-12-regular text-v2-text-text-base shadow-lg"
          >
            <div role="alert" class="min-w-0 flex-1 break-words">
              {recovery().stage === "rewind"
                ? replyLabel("暂时无法确认对话是否已回退。", "The conversation rewind could not be confirmed.")
                : recovery().stage === "submit"
                ? replyLabel("会话已回退，重新发送尚未确认。", "Conversation rewound. Resend is unconfirmed.")
                : recovery().admitted
                  ? replyLabel("重新生成请求已提交，消息记录刷新失败。", "Regeneration was submitted. The message history could not refresh.")
                  : replyLabel("会话已回退，消息记录刷新失败。", "Conversation rewound. The message history could not refresh.")}
              <Show when={recovery().error !== undefined}>
                <div class="text-text-weak">{publicErrorMessage(recovery().error, language.t("common.requestFailed"))}</div>
              </Show>
              <Show when={recovery().retry && recovery().stage === "submit" && !recovery().ready() && !props.replyRegeneration.pending}>
                <div class="text-text-weak">
                  {replyLabel("会话空闲且原模型和思考强度仍选中时可以重试。", "Retry when the conversation is idle and the original model and thinking level are selected.")}
                </div>
              </Show>
            </div>
            <Show when={recovery().retry}>
              <ButtonV2
                type="button"
                size="small"
                variant="ghost-muted"
                disabled={replyAction.pending || !!props.replyRegeneration.pending || !recovery().ready()}
                onClick={() => void retryRegeneration(recovery())}
              >
                {recovery().stage === "rewind"
                  ? replyLabel("核对对话回退", "Check conversation rewind")
                  : recovery().stage === "submit"
                  ? replyLabel("重试发送", "Retry send")
                  : replyLabel("重试刷新记录", "Retry history refresh")}
              </ButtonV2>
            </Show>
            <IconButtonV2
              type="button"
              variant="ghost-muted"
              icon={<IconV2 name="outline-xmark" />}
              aria-label={language.t("common.close")}
              disabled={!!props.replyRegeneration.pending}
              onClick={() => props.setReplyRegeneration({ recovery: undefined, pending: undefined })}
            />
          </div>
        )}
      </Show>
      <Show when={!props.replyRegeneration.recovery && replyAction.error && !props.userMessages.some((message) => message.id === replyAction.userID)}>
        <div
          data-component="reply-action-recovery"
          role="alert"
          class="absolute inset-x-4 bottom-3 z-30 flex items-center gap-3 rounded-xl border border-v2-border-border-muted bg-v2-background-bg-layer-01 p-3 text-12-regular text-v2-text-text-base shadow-lg"
        >
          <span class="min-w-0 flex-1 break-words">{replyAction.error}</span>
          <ButtonV2 size="small" variant="ghost-muted" onClick={openReplyCheckpoints}>
            {replyLabel("检查点与对话回退", "Checkpoints and rewind")}
          </ButtonV2>
          <IconButtonV2
            type="button"
            variant="ghost-muted"
            icon={<IconV2 name="outline-xmark" />}
            aria-label={language.t("common.close")}
            onClick={() => setReplyAction("error", "")}
          />
        </div>
      </Show>
      <HistoryRail
        scope={sessionKey()}
        entries={promptHistory()}
        activeID={activeHistoryPromptID()}
        followingLatest={props.shouldAnchorBottom()}
        navigationRevision={() => historyNavigationRevision}
        locale={language.locale()}
        reply={historyReply}
        replying={(id) => sessionStatus().type !== "idle" && props.userMessages.at(-1)?.id === id}
        hasOlder={props.historyMore}
        loading={props.historyLoading}
        onLoadOlder={props.onLoadHistory}
        onSelect={selectHistoryPrompt}
      />
      <div
        data-component="timeline-jump-to-latest"
        inert={!props.scroll.overflow || !props.scroll.jump ? true : undefined}
        aria-hidden={!props.scroll.overflow || !props.scroll.jump ? true : undefined}
        class="absolute left-1/2 -translate-x-1/2 z-[60] pointer-events-none transition-all duration-200 ease-out"
        classList={{
          "bottom-8": settings.general.newLayoutDesigns(),
          "bottom-6": !settings.general.newLayoutDesigns(),
          "opacity-100 translate-y-0 scale-100": props.scroll.overflow && props.scroll.jump,
          "opacity-0 translate-y-2 pointer-events-none": !props.scroll.overflow || !props.scroll.jump,
          "scale-[0.8]": (!props.scroll.overflow || !props.scroll.jump) && settings.general.newLayoutDesigns(),
          "scale-95": (!props.scroll.overflow || !props.scroll.jump) && !settings.general.newLayoutDesigns(),
        }}
      >
        <Show
          when={settings.general.newLayoutDesigns()}
          fallback={
            <button
              type="button"
              aria-label={language.t("session.messages.jumpToLatest")}
              class="pointer-events-auto flex items-center justify-center w-10 h-8 bg-transparent border-none cursor-pointer p-0 group"
              onClick={resumeTimelineScroll}
            >
              <div
                class="flex items-center justify-center w-8 h-6 rounded-[6px] border border-border-weaker-base bg-[color-mix(in_srgb,var(--surface-raised-stronger-non-alpha)_80%,transparent)] backdrop-blur-[0.75px] transition-colors group-hover:border-[var(--border-weak-base)] group-hover:[--icon-base:var(--icon-hover)]"
                style={{
                  "box-shadow":
                    "0 51px 60px 0 rgba(0,0,0,0.10), 0 15px 18px 0 rgba(0,0,0,0.12), 0 6.386px 7.513px 0 rgba(0,0,0,0.12), 0 2.31px 2.717px 0 rgba(0,0,0,0.20)",
                }}
              >
                <Icon name="arrow-down-to-line" size="small" />
              </div>
            </button>
          }
        >
          <button
            type="button"
            aria-label={language.t("session.messages.jumpToLatest")}
            class="pointer-events-auto flex items-center justify-center w-8 h-7 px-2 py-1.5 rounded-lg border-none cursor-pointer text-v2-text-text-base backdrop-blur-[2px]"
            style={{
              background: "color-mix(in srgb, var(--v2-background-bg-base) 92%, transparent)",
              "box-shadow": "var(--v2-elevation-raised), 0px 2px 8px var(--v2-background-bg-base)",
            }}
            onClick={resumeTimelineScroll}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path
                d="M12.3333 8.66665L8 13L3.66667 8.66665M8 12.6667V2.83332"
                stroke="currentColor"
                stroke-linecap="square"
              />
            </svg>
          </button>
        </Show>
      </div>
      <ScrollView
        viewportRef={bindListRoot}
        onWheel={handleListWheel}
        onTouchStart={handleListTouchStart}
        onTouchMove={handleListTouchMove}
        onTouchEnd={handleListTouchEnd}
        onTouchCancel={handleListTouchEnd}
        onPointerDown={handleListPointerDown}
        onPointerMove={handleListPointerMove}
        onKeyDown={handleListKeyDown}
        onScroll={handleListScroll}
        onClick={props.onAutoScrollInteraction}
        class="relative min-w-0 w-full h-full"
        style={{
          "--sticky-accordion-top": showToolbar() ? "48px" : "0px",
        }}
      >
        <Show when={toolbarRequested()}>
          <TimelineToolbarHost mount={toolbarInTitlebar() ? toolbarMount() : undefined}>
            <div
              data-session-title
              style={{ "padding-bottom": `${timelineToolbarPadding}px` }}
              classList={{
                "sticky top-0 z-30": true,
                "bg-[linear-gradient(to_bottom,var(--v2-background-bg-base)_48px,transparent)]":
                  settings.general.newLayoutDesigns(),
                "bg-[linear-gradient(to_bottom,var(--background-stronger)_48px,transparent)]":
                  !settings.general.newLayoutDesigns(),
                "w-full": true,
                "pr-3": true,
                "pl-2.5": settings.general.newLayoutDesigns(),
                "pl-2 md:pl-4": !settings.general.newLayoutDesigns(),
                "md:max-w-200 md:mx-auto 2xl:max-w-[1000px]": props.centered && !settings.general.newLayoutDesigns(),
              }}
            >
              <div
                class="w-full flex items-center justify-between gap-2"
                style={{ height: `${timelineToolbarHeight - timelineToolbarPadding}px` }}
              >
                <Show when={!toolbarInTitlebar() || title.editing || !!parentID()}>
                  <div
                    classList={{
                      "flex items-center gap-1 min-w-0 flex-1": true,
                      "pr-3": !settings.general.newLayoutDesigns(),
                    }}
                  >
                    <div class="flex items-center min-w-0 flex-1 w-full">
                      <Show when={parentID()}>
                        <button
                          type="button"
                          data-slot="session-title-parent"
                          class="min-w-0 max-w-[40%] truncate pl-2 text-[13px] font-[530] leading-4 tracking-[-0.04px] text-v2-text-text-faint transition-colors hover:text-v2-text-text-muted"
                          onClick={navigateParent}
                        >
                          {parentTitle()}
                        </button>
                        <span
                          data-slot="session-title-separator"
                          class="-translate-y-[0.5px] pl-2 pr-1 text-[11px] font-medium text-v2-text-text-faint"
                          aria-hidden="true"
                        >
                          /
                        </span>
                      </Show>
                      <Show when={childTitle() || title.editing}>
                        <Show
                          when={title.editing}
                          fallback={
                            <h1
                              role={settings.general.newLayoutDesigns() && !parentID() ? "presentation" : undefined}
                              data-slot="session-title-child"
                              classList={{
                                "truncate text-[13px] font-[530] leading-4 tracking-[-0.04px] text-v2-text-text-base": true,
                                "w-fit rounded-[6px] px-2 py-1 hover:bg-v2-overlay-simple-overlay-hover":
                                  settings.general.newLayoutDesigns(),
                                "grow-1 min-w-0": !settings.general.newLayoutDesigns(),
                              }}
                              onClick={openTitleEditor}
                            >
                              {childTitle()}
                            </h1>
                          }
                        >
                          <InlineInput
                            ref={(el) => {
                              titleRef = el
                            }}
                            data-slot="session-title-child"
                            value={title.draft}
                            disabled={titleMutation.isPending}
                            classList={{
                              "block text-[13px] font-[530] leading-4 tracking-[-0.04px] text-v2-text-text-base": true,
                              "w-full flex-1 grow-1 min-w-0 pl-1 -ml-1 rounded-[6px]":
                                !settings.general.newLayoutDesigns(),
                              "field-sizing-content self-start rounded-[6px] px-2 py-1 ":
                                settings.general.newLayoutDesigns(),
                            }}
                            style={{
                              "--inline-input-shadow": settings.general.newLayoutDesigns()
                                ? "none"
                                : "var(--shadow-xs-border-select)",
                            }}
                            onInput={(event) => setTitle("draft", event.currentTarget.value)}
                            onKeyDown={(event) => {
                              event.stopPropagation()
                              if (event.isComposing || event.keyCode === 229) return
                              if (event.key === "Enter") {
                                event.preventDefault()
                                void saveTitleEditor()
                                return
                              }
                              if (event.key === "Escape") {
                                event.preventDefault()
                                closeTitleEditor()
                              }
                            }}
                            onBlur={() => { if (!title.conflict) closeTitleEditor() }}
                          />
                        </Show>
                      </Show>
                    </div>
                  </div>
                </Show>
                <Show when={sessionID()} keyed>
                  {(id) => (
                    <div
                      classList={{
                        "shrink-0 flex items-center": true,
                        "gap-2": settings.general.newLayoutDesigns(),
                        "gap-3": !settings.general.newLayoutDesigns(),
                      }}
                    >
                      <Show when={props.onCloseTab && !toolbarInTitlebar()}>
                        <TooltipV2 placement="bottom" value={language.t("command.tab.close")}>
                          <IconButtonV2
                            type="button"
                            variant="ghost-muted"
                            size="large"
                            icon={<IconV2 name="xmark-small" />}
                            onClick={props.onCloseTab}
                            aria-label={language.t("command.tab.close")}
                          />
                        </TooltipV2>
                      </Show>
                      <SessionContextUsage
                        placement="bottom"
                        buttonAppearance={settings.general.newLayoutDesigns() ? "v2" : "default"}
                      />
                      <Show when={!parentID()}>
                        <Show
                          when={settings.general.newLayoutDesigns()}
                          fallback={
                            <DropdownMenu
                              gutter={4}
                              placement="bottom-end"
                              open={title.menuOpen}
                              onOpenChange={(open) => {
                                setTitle("menuOpen", open)
                                if (open) return
                              }}
                            >
                              <DropdownMenu.Trigger
                                as={IconButton}
                                icon="dot-grid"
                                variant="ghost"
                                class="size-6 rounded-md data-[expanded]:bg-surface-base-active"
                                classList={{
                                  "bg-surface-base-active": share.open || title.pendingShare,
                                }}
                                aria-label={language.t("common.moreOptions")}
                                aria-expanded={title.menuOpen || share.open || title.pendingShare}
                                ref={(el: HTMLButtonElement) => {
                                  more = el
                                }}
                              />
                              <DropdownMenu.Portal>
                                <DropdownMenu.Content
                                  style={{ "min-width": "104px" }}
                                  onCloseAutoFocus={(event) => {
                                    if (openPendingDeletion(event)) return
                                    if (title.pendingRename) {
                                      event.preventDefault()
                                      setTitle("pendingRename", false)
                                      openTitleEditor()
                                      return
                                    }
                                    if (title.pendingShare) {
                                      event.preventDefault()
                                      requestAnimationFrame(() => {
                                        setShare({ open: true, dismiss: null })
                                        setTitle("pendingShare", false)
                                      })
                                    }
                                  }}
                                >
                                  <DropdownMenu.Item
                                    onSelect={() => {
                                      setTitle("pendingRename", true)
                                      setTitle("menuOpen", false)
                                    }}
                                  >
                                    <DropdownMenu.ItemLabel>{language.t("common.rename")}</DropdownMenu.ItemLabel>
                                  </DropdownMenu.Item>
                                  <Show when={shareEnabled()}>
                                    <DropdownMenu.Item
                                      onSelect={() => {
                                        setTitle({ pendingShare: true, menuOpen: false })
                                      }}
                                    >
                                      <DropdownMenu.ItemLabel>
                                        {language.t("session.share.action.share")}
                                      </DropdownMenu.ItemLabel>
                                    </DropdownMenu.Item>
                                  </Show>
                                  <DropdownMenu.Item onSelect={() => void archiveSession(id)}>
                                    <DropdownMenu.ItemLabel>{language.t("common.archive")}</DropdownMenu.ItemLabel>
                                  </DropdownMenu.Item>
                                  <DropdownMenu.Separator />
                                  <DropdownMenu.Item
                                    disabled={deletionPending(id)}
                                    onSelect={() => setTitle({ pendingDelete: id, menuOpen: false })}
                                  >
                                    <DropdownMenu.ItemLabel>{language.t("common.delete")}</DropdownMenu.ItemLabel>
                                  </DropdownMenu.Item>
                                </DropdownMenu.Content>
                              </DropdownMenu.Portal>
                            </DropdownMenu>
                          }
                        >
                          <MenuV2
                            gutter={6}
                            placement="bottom-end"
                            open={title.menuOpen}
                            onOpenChange={(open) => {
                              setTitle("menuOpen", open)
                              if (open) return
                            }}
                          >
                            <MenuV2.Trigger
                              as={IconButtonV2}
                              icon={<IconV2 name="outline-dots" />}
                              variant="ghost-muted"
                              size="large"
                              state={share.open || title.pendingShare ? "pressed" : undefined}
                              aria-label={language.t("common.moreOptions")}
                              aria-expanded={title.menuOpen || share.open || title.pendingShare}
                              ref={(el: HTMLButtonElement) => {
                                more = el
                              }}
                            />
                            <MenuV2.Portal>
                              <MenuV2.Content
                                style={{ width: "120px", "min-width": "120px" }}
                                onCloseAutoFocus={(event) => {
                                  if (openPendingDeletion(event)) return
                                  if (title.pendingRename) {
                                    event.preventDefault()
                                    setTitle("pendingRename", false)
                                    openTitleEditor()
                                    return
                                  }
                                  if (title.pendingShare) {
                                    event.preventDefault()
                                    requestAnimationFrame(() => {
                                      setShare({ open: true, dismiss: null })
                                      setTitle("pendingShare", false)
                                    })
                                  }
                                }}
                              >
                                <MenuV2.Item
                                  onSelect={() => {
                                    setTitle("pendingRename", true)
                                    setTitle("menuOpen", false)
                                  }}
                                >
                                  {language.t("common.rename")}
                                </MenuV2.Item>
                                <Show when={shareEnabled()}>
                                  <MenuV2.Item
                                    onSelect={() => {
                                      setTitle({ pendingShare: true, menuOpen: false })
                                    }}
                                  >
                                    {language.t("session.share.action.share")}...
                                  </MenuV2.Item>
                                </Show>
                                <MenuV2.Item onSelect={() => void archiveSession(id)}>
                                  {language.t("common.archive")}
                                </MenuV2.Item>
                                <MenuV2.Separator />
                                <MenuV2.Item
                                  disabled={deletionPending(id)}
                                  onSelect={() => setTitle({ pendingDelete: id, menuOpen: false })}
                                >
                                  {language.t("common.delete")}...
                                </MenuV2.Item>
                              </MenuV2.Content>
                            </MenuV2.Portal>
                          </MenuV2>
                        </Show>

                        <KobaltePopover
                          open={share.open}
                          anchorRef={() => replyShareAnchor ?? more}
                          placement="bottom-end"
                          gutter={settings.general.newLayoutDesigns() ? 6 : 4}
                          modal={false}
                          onOpenChange={(open) => {
                            if (open) setShare("dismiss", null)
                            setShare("open", open)
                          }}
                        >
                          <KobaltePopover.Portal>
                            <KobaltePopover.Content
                              data-component="popover-content"
                              classList={{
                                "flex w-80 max-w-none flex-col items-start gap-3 rounded-[10px] border-0 bg-v2-background-bg-layer-01 p-3 shadow-[var(--v2-elevation-floating)]":
                                  settings.general.newLayoutDesigns(),
                              }}
                              style={{ "min-width": "320px" }}
                              onEscapeKeyDown={(event) => {
                                setShare({ dismiss: "escape", open: false })
                                event.preventDefault()
                                event.stopPropagation()
                              }}
                              onPointerDownOutside={() => {
                                setShare({ dismiss: "outside", open: false })
                              }}
                              onFocusOutside={() => {
                                setShare({ dismiss: "outside", open: false })
                              }}
                              onCloseAutoFocus={(event) => {
                                if (share.dismiss === "outside") event.preventDefault()
                                if (replyShareAnchor?.isConnected && share.dismiss !== "outside") {
                                  event.preventDefault()
                                  replyShareAnchor.focus({ preventScroll: true })
                                }
                                replyShareAnchor = undefined
                                setShare("dismiss", null)
                              }}
                            >
                              <Show when={share.status === "loading"}>
                                <div class="p-3 text-13-regular text-text-weak" role="status">
                                  {language.t("common.loading")}
                                </div>
                              </Show>
                              <Show when={share.status === "failed"}>
                                <div class="flex w-full flex-col gap-2 p-3 text-13-regular text-text-weak">
                                  <p role="alert">{language.t("session.share.readFailed")}</p>
                                  <Button onClick={() => void readShare()}>{language.t("common.retry")}</Button>
                                </div>
                              </Show>
                              <Show when={share.status === "ready"}>
                                <Show
                                  when={settings.general.newLayoutDesigns()}
                                  fallback={
                                    <div class="flex flex-col p-3">
                                      <div class="flex flex-col gap-1">
                                        <div class="text-13-medium text-text-strong">
                                          {language.t("session.share.popover.title")}
                                        </div>
                                        <div class="text-12-regular text-text-weak">
                                          {shareUrl()
                                            ? language.t("session.share.popover.description.shared")
                                            : language.t("session.share.popover.description.unshared")}
                                        </div>
                                      </div>
                                      <div class="mt-3 flex flex-col gap-2">
                                        <Show
                                          when={shareUrl()}
                                          fallback={
                                            <Button
                                              size="large"
                                              variant="primary"
                                              class="w-full"
                                              onClick={shareSession}
                                              disabled={shareMutation.isPending}
                                            >
                                              {shareMutation.isPending
                                                ? language.t("session.share.action.publishing")
                                                : language.t("session.share.action.publish")}
                                            </Button>
                                          }
                                        >
                                          <div class="flex flex-col gap-2">
                                            <TextField
                                              value={shareUrl() ?? ""}
                                              readOnly
                                              copyable
                                              copyKind="link"
                                              tabIndex={-1}
                                              class="w-full"
                                            />
                                            <div class="grid grid-cols-2 gap-2">
                                              <Button
                                                size="large"
                                                variant="secondary"
                                                class="w-full shadow-none border border-border-weak-base"
                                                onClick={unshareSession}
                                                disabled={unshareMutation.isPending}
                                              >
                                                {unshareMutation.isPending
                                                  ? language.t("session.share.action.unpublishing")
                                                  : language.t("session.share.action.unpublish")}
                                              </Button>
                                              <Button
                                                size="large"
                                                variant="primary"
                                                class="w-full"
                                                onClick={viewShare}
                                                disabled={unshareMutation.isPending}
                                              >
                                                {language.t("session.share.action.view")}
                                              </Button>
                                            </div>
                                          </div>
                                        </Show>
                                      </div>
                                    </div>
                                  }
                                >
                                  <div class="flex w-full flex-col gap-1.5 px-0.5 pt-0.5">
                                    <div class="select-none text-[13px] font-[530] leading-none tracking-[-0.04px] text-v2-text-text-base [font-variation-settings:'slnt'_0]">
                                      {language.t("session.share.popover.title")}
                                    </div>
                                    <div class="select-none text-[13px] font-[440] leading-5 tracking-[-0.04px] text-v2-text-text-muted [font-variation-settings:'slnt'_0]">
                                      {shareUrl()
                                        ? language.t("session.share.popover.description.shared")
                                        : language.t("session.share.popover.description.unshared")}
                                    </div>
                                  </div>
                                  <div class="flex w-full flex-col gap-2">
                                    <Show
                                      when={shareUrl()}
                                      fallback={
                                        <ButtonV2
                                          variant="contrast"
                                          class="w-full"
                                          onClick={shareSession}
                                          disabled={shareMutation.isPending}
                                        >
                                          {shareMutation.isPending
                                            ? language.t("session.share.action.publishing")
                                            : language.t("session.share.action.publish")}
                                        </ButtonV2>
                                      }
                                    >
                                      <div class="flex flex-col gap-2">
                                        <div
                                          class="flex h-8 w-full items-center gap-1.5 rounded-[6px] py-1 pl-2.5 pr-1.5 shadow-[var(--v2-elevation-button-neutral)]"
                                          style={{
                                            background:
                                              "linear-gradient(180deg, var(--v2-alpha-light-2) 0%, var(--v2-alpha-light-0) 100%), var(--v2-background-bg-button-neutral)",
                                          }}
                                        >
                                          <div
                                            class="min-w-0 flex-1 truncate select-text cursor-text text-[13px] font-[440] leading-5 tracking-[-0.04px] text-v2-text-text-base [font-variation-settings:'slnt'_0]"
                                            onClick={selectShareUrlText}
                                          >
                                            {shareUrl()}
                                          </div>
                                          <IconButtonV2
                                            type="button"
                                            size="small"
                                            variant="ghost-muted"
                                            icon={<IconV2 name="outline-copy" />}
                                            aria-label={language.t("session.share.copy.copyLink")}
                                            onClick={copyShareUrl}
                                          />
                                          <IconButtonV2
                                            type="button"
                                            size="small"
                                            variant="ghost-muted"
                                            icon={<IconV2 name="outline-square-arrow" />}
                                            aria-label={language.t("session.share.action.view")}
                                            onClick={viewShare}
                                            disabled={unshareMutation.isPending}
                                          />
                                        </div>
                                        <div class="flex w-full">
                                          <ButtonV2
                                            variant="outline"
                                            class="w-full"
                                            onClick={unshareSession}
                                            disabled={unshareMutation.isPending}
                                          >
                                            {unshareMutation.isPending
                                              ? language.t("session.share.action.unpublishing")
                                              : language.t("session.share.action.unpublish")}
                                          </ButtonV2>
                                        </div>
                                      </div>
                                    </Show>
                                  </div>
                                </Show>
                              </Show>
                            </KobaltePopover.Content>
                          </KobaltePopover.Portal>
                        </KobaltePopover>
                      </Show>
                    </div>
                  )}
                </Show>
              </div>
            </div>
          </TimelineToolbarHost>
        </Show>
        <div
          data-timeline-virtual-content
          ref={(element) => {
            virtualContent = element
            props.setContentRef(element)
          }}
          style={{
            height: `${virtualizer.getTotalSize()}px`,
            position: "relative",
            width: "100%",
          }}
        >
          <For each={virtualRowKeys()}>{(rowKey) => <VirtualTimelineRow rowKey={rowKey} />}</For>
          <Show when={timelineRows().length > 0}>
            <div
              data-timeline-row="bottom-spacer"
              aria-hidden="true"
              class="absolute top-0 left-0 w-full"
              style={{
                height: `${timelineBottomPadding}px`,
                transform: `translateY(${virtualizer.getTotalSize() - timelineBottomPadding}px)`,
              }}
            />
          </Show>
        </div>
      </ScrollView>
    </div>
  )
}

function TimelineToolbarHost(props: { mount?: HTMLElement | null; children?: JSX.Element }) {
  return (
    <Show when={props.mount} fallback={props.children}>
      {(mount) => <Portal mount={mount()}>{props.children}</Portal>}
    </Show>
  )
}
