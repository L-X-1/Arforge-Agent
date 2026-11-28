import { useConfirmAction, confirmationSnapshot } from "@/components/confirm-action"
import { bindManagementApi, createManagementScope, loadManagementPartition, managementWriteBlocked, ManagementRefreshFailure, createManagementReadRecovery, runManagementMutation, type ManagementPartition } from "@/components/settings-v2/management-async"
import { ManagementStatus } from "@/components/settings-v2/management-status"
import "@/components/settings-v2/management-review.css"
import { Button } from "@arforge-ai/ui/button"
import { Checkbox } from "@arforge-ai/ui/checkbox"
import { TextField } from "@arforge-ai/ui/text-field"
import { TabsV2 } from "@arforge-ai/ui/v2/tabs-v2"
import { SelectV2 } from "@arforge-ai/ui/v2/select-v2"
import { For, Show, createMemo, createUniqueId, onCleanup, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { useServerSDK, type ServerSDK } from "@/context/server-sdk"
import type { useSync } from "@/context/sync"
import type { OperationsApi } from "@/utils/server"
import { isConflictError, isInvalidRequestError } from "@arforge-ai/client/promise"
import { SessionGoalControl } from "./session-goal-control"
import { SessionPromptQueueControl } from "./session-prompt-queue-control"
import { SessionWaitSourcesPanel } from "./session-wait-sources-panel"
import { readTeamSnapshot } from "./session-operation-boundary"
import { sessionOperationConfirmation, type SessionConfirmationObject } from "./session-operation-confirmation"
import { ServerConnection } from "@/context/server"
import { SessionFeedbackControl } from "./session-feedback-control"
import { SessionPersonalJobsControl } from "./session-personal-jobs-control"
import { useSessionOperationsText } from "./session-operations-text"
import { useLanguage } from "@/context/language"
import { useControlCenterText } from "@/components/control-center/control-center-text"
import { sessionSettingsTab, type SessionSettingsValue } from "./session-settings-navigation"
import { rebaseTaskDraft, taskEditPatch } from "./task-edit-draft"
import { canSaveTags, parseTagDraft, rebaseTagDraft } from "./session-tag-draft"
import { editableLocalTrigger } from "./session-trigger-draft"
import { SessionOrganization } from "@arforge-ai/schema/session-organization"
import { TaskGraph } from "@arforge-ai/schema/task-graph"
import { canRunMissedScheduledPrompt, canRunScheduledPromptNow } from "@arforge-ai/core/scheduled-prompt/eligibility"
import { Identifier } from "@/utils/id"
import { isTransientBootstrapReadError } from "@/context/global-sync/bootstrap-read"
import { pathKey } from "@/utils/path-key"
import "./session-settings.css"

type Schedule = Awaited<ReturnType<OperationsApi["scheduledPrompts"]["list"]>>[number]
type SchedulePreview = Awaited<ReturnType<OperationsApi["scheduledPrompts"]["preview"]>>
type Task = Awaited<ReturnType<OperationsApi["tasks"]["list"]>>["items"][number]
type TaskDraftWrite =
  | { kind: "create"; fields: Pick<Task, "title" | "description" | "blockedBy">; previousIDs: ReadonlySet<string> }
  | { kind: "update"; id: string; revision: number; patch: ReturnType<typeof taskEditPatch> }
type TaskTransition = {
  taskID: string
  expectedRevision: number
  status: Task["status"]
  owner?: string
}
type Team = Awaited<ReturnType<OperationsApi["teams"]["get"]>>
type TeamMessage = Awaited<ReturnType<OperationsApi["teams"]["messageList"]>>["messages"][number]
type Checkpoint = Awaited<ReturnType<OperationsApi["sessions"]["checkpointList"]>>[number]
type RewindPreview = Awaited<ReturnType<OperationsApi["sessions"]["rewindPreview"]>>
type TriggerProfile = Awaited<ReturnType<OperationsApi["triggers"]["profiles"]>>["items"][number]
type ActiveWait = Exclude<Awaited<ReturnType<OperationsApi["waits"]["active"]>>, null>

type SessionLocation = Awaited<ReturnType<OperationsApi["sessions"]["get"]>>["location"]
type TriggerItem = Readonly<Record<string, unknown>>

const sessionSections = ["identity", "activity", "schedules", "tasks", "team", "checkpoints", "triggers", "wait"] as const
type SessionSection = (typeof sessionSections)[number]

type SessionSettingsProps = {
  sessionID: string
  value: string
  sync?: ReturnType<typeof useSync>
  onReturnToSourceSession?: () => void
  onOpenDelegations?: (location: { directory: string; workspace?: string }) => void
}

export function SessionSettingsPanels(props: SessionSettingsProps) {
  const serverSDK = useServerSDK()
  return (
    <Show when={serverSDK()} keyed>
      {(sdk) => <Show when={props.sessionID} keyed>
        {(sessionID) => <SessionSettingsContent {...props} sdk={sdk} sessionID={sessionID} />}
      </Show>}
    </Show>
  )
}

function SessionSettingsContent(props: SessionSettingsProps & { sdk: ServerSDK }) {
  const serverSDK = useServerSDK()
  const language = useLanguage()
  const c = useSessionOperationsText()
  const controlText = useControlCenterText()
  const ui = (english: string, simplifiedChinese: string, traditionalChinese = simplifiedChinese) => {
    if (language.locale() === "zh") return simplifiedChinese
    if (language.locale() === "zht") return traditionalChinese
    return english
  }
  const taskStatus = (status: Task["status"]) => {
    if (status === "pending") return ui("Pending", "待领取", "待領取")
    if (status === "in_progress") return ui("In progress", "进行中", "進行中")
    if (status === "completed") return ui("Completed", "已完成", "已完成")
    if (status === "cancelled") return ui("Cancelled", "已取消", "已取消")
    return status
  }
  const scheduleStatus = (schedule: Schedule) => {
    switch (schedule.status) {
      case "scheduled":
        return schedule.enabled ? ui("Scheduled", "等待派发", "等待派發") : ui("Paused", "已暂停", "已暫停")
      case "missed":
        return ui("Missed", "已错过", "已錯過")
      case "running":
        return ui("Sending to session", "正在发送到会话", "正在傳送到會話")
      case "completed":
        return ui("Sent to session", "已发送到会话", "已傳送到會話")
      case "failed":
        return ui("Could not send", "派发失败", "派發失敗")
      case "expired":
        return ui("Expired", "已到期", "已到期")
    }
    return ui("Unknown status", "状态未知", "狀態未知")
  }
  const browserTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
  const timezoneListID = createUniqueId()
  const commonTimezones = [...new Set([browserTimezone, "Asia/Shanghai", "UTC", "America/New_York", "Europe/London"])]
  const scheduleModes = ["daily", "weekdays", "custom"] as const
  const legacyTimezone = () => ui("Server time zone (existing schedule)", "服务器时区（旧计划）", "伺服器時區（舊排程）")
  const [state, setState] = createStore({
    loading: true,
    ready: false,
    saving: false,
    active: false,
    sessionTitle: "",
    sessionLocation: undefined as SessionLocation | undefined,
    error: "",
    notice: "",
    acknowledged: {} as Partial<Record<SessionSection, string>>,
    sections: Object.fromEntries(sessionSections.map((key) => [key, { loading: true, fresh: false, error: "" }])) as Record<SessionSection, ManagementPartition>,
    tags: "",
    savedTags: [] as readonly string[],
    reviewTags: false,
    scheduleName: "",
    scheduleCron: "0 9 * * *",
    scheduleMode: "daily" as (typeof scheduleModes)[number],
    scheduleTimezone: browserTimezone,
    schedulePreview: undefined as SchedulePreview | undefined,
    schedulePreviewError: "",
    schedulePreviewBusy: false,
    schedulePrompt: "",
    scheduleEditingID: "",
    scheduleEditingRevision: 0,
    scheduleEnabled: true,
    recurring: false,
    durable: true,
    schedules: [] as Schedule[],
    pendingScheduleDelete: undefined as Schedule["id"] | undefined,
    taskTitle: "",
    taskDescription: "",
    taskOwner: "user",
    taskBlockers: [] as string[],
    taskEdit: undefined as Task | undefined,
    tasks: [] as Task[],
    team: undefined as Team | undefined,
    teamName: "",
    teamDescription: "",
    teamMemberName: "",
    teamAgentID: "",
    teamRecipient: "*" as string | undefined,
    teamMessage: "",
    teamMessages: [] as TeamMessage[],
    checkpointLabel: "",
    checkpoints: [] as Checkpoint[],
    preview: undefined as RewindPreview | undefined,
    pendingRewind: undefined as { requestID: string; checkpointID: string } | undefined,
    triggerProfiles: [] as TriggerProfile[],
    triggerProfile: "local",
    triggerID: "",
    triggerRevision: undefined as number | undefined,
    triggerBody: JSON.stringify({
      name: "Daily review", cron_expression: "0 9 * * *",
      prompt: "Review the current implementation.", recurring: true, durable: true, enabled: true,
    }, null, 2),
    triggerItems: [] as TriggerItem[],
    activeWait: undefined as ActiveWait | undefined,
    requestedWakeID: "",
  })

  const sessionID = props.sessionID
  const tagDraft = createMemo(() =>
    state.tags === state.savedTags.join(", ") ? state.savedTags : parseTagDraft(state.tags),
  )
  const validTags = createMemo(() => canSaveTags(tagDraft()))
  const retainedTaskPrerequisites = createMemo(() => TaskGraph.retainedCancelledPrerequisites(state.tasks))
  const clearableTasks = createMemo(() => state.tasks.filter(
    (task) => task.status === "completed" || (task.status === "cancelled" && !retainedTaskPrerequisites().has(task.id)),
  ))
  const availableTaskBlockers = createMemo(() =>
    state.tasks.filter(
      (task) =>
        task.id !== state.taskEdit?.id &&
        ((task.status !== "completed" && task.status !== "cancelled") ||
          state.taskBlockers.includes(task.id) || state.taskEdit?.blockedBy.includes(task.id)),
    ),
  )
  const confirmAction = useConfirmAction()
  const confirmCurrent = (message: string, object: SessionConfirmationObject) => {
    const snapshot = confirmationSnapshot(state)
    const directory = state.sessionLocation?.directory
    if (snapshot === undefined || !directory || !scope.live()) return Promise.resolve(false)
    const source = props.sdk
    const confirmation = sessionOperationConfirmation({
      message, object: { ...object }, server: ServerConnection.key(source.server), directory, sessionID,
    }, language.locale())
    return confirmAction(confirmation.message, { danger: confirmation.danger,
      isCurrent: () => scope.live() && serverSDK() === source && props.sessionID === sessionID && !state.saving && confirmationSnapshot(state) === snapshot })
  }
  const defaultTriggerBody = state.triggerBody
  const triggerDrafts = new Map<string, { id: string; body: string; revision?: number }>()
  const acceptTriggerResult = <T extends { ok: boolean; profile: string; action: string; status: number }>(result: T) => {
    if (!result.ok) throw new Error(ui(
      `Trigger ${result.action} failed for profile “${result.profile}” (${result.status}).`,
      `Profile“${result.profile}”的 Trigger ${result.action} 失败（${result.status}）。`,
      `Profile「${result.profile}」的 Trigger ${result.action} 失敗（${result.status}）。`,
    ))
    return result
  }
  const loadTriggerItems = async (profile: string) => profile === "local"
    ? []
    : triggerItemsFrom(acceptTriggerResult(await api().triggers.list({ sessionID, profile })).data)
  const scope = createManagementScope(props.sdk, sessionID, () => ({ source: serverSDK(), sessionID: props.sessionID }))
  onCleanup(scope.dispose)
  const scopedAPI = bindManagementApi(props.sdk.operationsApi, scope)
  const api = () => scopedAPI
  let pendingTagSave: { location: SessionLocation; tags: readonly string[] } | undefined
  let pendingTaskClearReview = false
  let pendingTaskRemoval: ReadonlySet<string> | undefined
  let pendingTaskTransition: (TaskTransition & { conflicted: boolean }) | undefined
  let pendingTaskDraftWrite: TaskDraftWrite | undefined
  const taskDraftUnconfirmed = () => ui(
    "The task write could not be checked. Retry reading the task list.",
    "暂时无法核对任务保存结果。请重试读取任务列表。",
    "暫時無法核對任務儲存結果。請重新讀取任務清單。",
  )
  const taskRemovalUnconfirmed = () => ui(
    "Task removal could not be confirmed. Retry reading the task list.",
    "暂时无法确认任务是否已移除。请重试读取任务列表。",
    "暫時無法確認任務是否已移除。請重新讀取任務清單。",
  )
  const taskTransitionUnconfirmed = () => ui(
    "The task state could not be confirmed. Retry reading the task list.",
    "暂时无法确认任务状态。请重试读取任务列表。",
    "暫時無法確認任務狀態。請重新讀取任務清單。",
  )
  const tagsSaved = () => ui("Tags updated.", "标签已保存。", "標籤已儲存。")
  const tagsUnconfirmed = () => ui(
    "The tag save could not be confirmed. Retry reading the session.",
    "暂时无法确认标签是否已保存。请重试读取会话。",
    "暫時無法確認標籤是否已儲存。請重新讀取會話。",
  )
  const rewindRecovery = createManagementReadRecovery(scope)
  const rewindNotice = () => ui("Conversation rewound; workspace effects were left unchanged.", "对话已回退。", "對話已回退。")
  const rewindUnconfirmed = () => ui("The conversation rewind could not be confirmed.", "暂时无法确认对话是否已回退。", "暫時無法確認對話是否已回退。")
  const scheduleDeleted = () => ui("Scheduled Prompt deleted.", "计划 Prompt 已删除。", "排程 Prompt 已刪除。")
  const scheduleDeleteUnconfirmed = () => ui(
    "The scheduled Prompt deletion could not be confirmed.",
    "暂时无法确认计划 Prompt 是否已删除。",
    "暫時無法確認排程 Prompt 是否已刪除。",
  )
  const subagentNames = createMemo(() => (props.sync?.().data.agent ?? [])
    .filter((agent) => agent.mode === "subagent" && !agent.hidden)
    .map((agent) => agent.name))
  const blocked = (section: SessionSection) => managementWriteBlocked({
    live: scope.live(), saving: state.saving, identity: state.sections.identity,
    activity: state.sections.activity, section: state.sections[section],
  })
  const fail = (error: unknown) => {
    if (!scope.live()) return
    setState("error", publicError(error))
    setState("notice", "")
  }
  const sectionLabel = (section: SessionSection) => ({
    identity: ui("Session identity", "会话身份"),
    activity: ui("Running state", "运行状态"),
    schedules: ui("Schedules", "定时任务"),
    tasks: ui("Tasks", "任务"),
    team: ui("Team and inbox", "团队与消息箱"),
    checkpoints: ui("Checkpoints", "检查点"),
    triggers: ui("Triggers", "触发器"),
    wait: ui("Wait", "等待"),
  })[section]
  const visibleSections = createMemo<SessionSection[]>(() => {
    const shared: SessionSection[] = ["identity", "activity"]
    switch (props.value) {
      case "session-goal-task":
        return [...shared, "tasks"]
      case "session-automation":
        return [...shared, "schedules", "triggers", "wait"]
      case "session-team":
        return [...shared, "team"]
      case "session-checkpoint":
        return [...shared, "checkpoints"]
      default:
        return shared
    }
  })
  const load = <T,>(section: SessionSection, read: () => Promise<T>, commit: (value: T) => void) =>
    loadManagementPartition(scope, section, read, {
      start: () => {
        setState("sections", section, {
          loading: true, fresh: false, error: state.acknowledged[section] ? state.sections[section].error : "",
        })
        setState("loading", true)
      },
      commit: (value) => {
        commit(value)
        setState("sections", section, { fresh: true, error: "" })
        setState("acknowledged", section, undefined)
      },
      fail: (error) => {
        const message = section === "identity" && pendingTagSave ? tagsUnconfirmed()
          : section === "tasks" && pendingTaskRemoval ? taskRemovalUnconfirmed()
          : section === "tasks" && pendingTaskTransition ? taskTransitionUnconfirmed()
          : section === "tasks" && pendingTaskDraftWrite ? taskDraftUnconfirmed()
          : publicError(error)
        setState("sections", section, "error", message)
      },
      finish: () => {
        setState("sections", section, "loading", false)
        setState("loading", sessionSections.some((key) => state.sections[key].loading))
      },
    })
  const refreshSection = (section: SessionSection, rebaseEditor = false): Promise<boolean> => {
    switch (section) {
      case "identity":
        return load(section, () => api().sessions.get({ sessionID }), (session) => {
          const pending = pendingTagSave
          if (pending && (session.id !== sessionID ||
            pathKey(session.location.directory) !== pathKey(pending.location.directory) ||
            session.location.workspaceID !== pending.location.workspaceID)) {
            throw new Error(tagsUnconfirmed())
          }
          const savedTags = session.tags ?? []
          const changed = !SessionOrganization.sameTags(savedTags, state.savedTags)
          const dirty = state.tags !== state.savedTags.join(", ")
          const confirmed = !!pending && SessionOrganization.sameTags(savedTags, pending.tags)
          const tags = state.ready && !confirmed
            ? rebaseTagDraft(state.savedTags, state.tags, savedTags)
            : savedTags.join(", ")
          setState({
            ready: true,
            sessionTitle: session.title,
            sessionLocation: session.location,
            savedTags,
            tags,
            reviewTags: !confirmed && (state.reviewTags || (changed && dirty)) && tags !== savedTags.join(", "),
          })
          if (!pending) return
          pendingTagSave = undefined
          setState("notice", confirmed ? tagsSaved() : changed ? ui(
            "Tags differ from the attempted save. Review your draft before saving again.",
            "当前标签与尝试保存的内容不同。请核对草稿后再保存。",
            "目前標籤與嘗試儲存的內容不同。請核對草稿後再儲存。",
          ) : ui(
            "The saved tags are unchanged. Your draft is still available.",
            "已保存的标签未变化。你的草稿仍在。",
            "已儲存的標籤未變更。你的草稿仍在。",
          ))
        })
      case "activity":
        return load(section, () => api().sessions.active(), (active) => setState("active", sessionID in active))
      case "schedules":
        return load(section, async () => {
          const items = await api().scheduledPrompts.list({ sessionID })
          if (state.pendingScheduleDelete && items.some((item) => item.sessionID !== sessionID))
            throw new Error(scheduleDeleteUnconfirmed())
          return items
        }, (items) => {
          setState("schedules", [...items])
          const pending = state.pendingScheduleDelete
          if (!pending) return
          setState("pendingScheduleDelete", undefined)
          if (items.some((item) => item.id === pending)) {
            setState("error", ui(
              "The scheduled Prompt is still listed. Review its current revision before trying again.",
              "计划 Prompt 仍在列表中，请核对当前版本后再试。",
              "排程 Prompt 仍在清單中，請核對目前版本後再試。",
            ))
            return
          }
          if (state.scheduleEditingID === pending) cancelScheduleEdit()
          setState({ error: "", notice: scheduleDeleted() })
        })
      case "tasks":
        return load(section, () => api().tasks.list({ sessionID }), (page) => {
          const pending = pendingTaskRemoval
          const transition = pendingTaskTransition
          const draftWrite = pendingTaskDraftWrite
          const ids = pending || transition || draftWrite ? new Set(page.items.map(task => task.id)) : undefined
          if (ids && (page.total !== page.items.length || ids.size !== page.total || page.items.some(task => task.sessionID !== sessionID)))
            throw new Error("The task list is incomplete or belongs to a different session.")
          if (pending && ids) {
            pendingTaskRemoval = undefined
            if ([...pending].every(id => !ids.has(id))) {
              forgetRemovedTasks(pending)
              setState("notice", ui(
                "The selected tasks are no longer listed in this session.",
                "所选任务已不在此会话的任务列表中。",
                "所選任務已不在此會話的任務清單中。",
              ))
            } else {
              setState("notice", ui(
                "At least one selected task is still listed. Review the current tasks before trying again.",
                "至少有一条所选任务仍在列表中。请核对后再操作。",
                "至少有一個所選任務仍在清單中。請核對後再操作。",
              ))
            }
          }
          if (transition) {
            pendingTaskTransition = undefined
            const actual = page.items.find(task => task.id === transition.taskID)
            const confirmed = !transition.conflicted && actual && actual.revision > transition.expectedRevision &&
              actual.status === transition.status &&
              (transition.status !== "in_progress" || actual.owner === transition.owner) &&
              (transition.status !== "pending" || actual.owner === undefined)
            setState("notice", confirmed ? ui(
              "The task now has the requested state.",
              "已核对任务当前状态。",
              "已核對任務目前狀態。",
            ) : ui(
              "The task has a different state. Review it before trying again.",
              "当前任务状态与请求不同。请核对后再操作。",
              "目前任務狀態與請求不同。請核對後再操作。",
            ))
          }
          setState("tasks", [...page.items])
          if (draftWrite) {
            pendingTaskDraftWrite = undefined
            const submitted = draftWrite.kind === "create" ? draftWrite.fields : draftWrite.patch
            const actual = draftWrite.kind === "create"
              ? page.items.find(task => task.title === draftWrite.fields.title &&
                task.description === draftWrite.fields.description && !draftWrite.previousIDs.has(task.id))
              : page.items.find(task => task.id === draftWrite.id)
            const matches = actual && Object.keys(submitted).length > 0 &&
              (draftWrite.kind === "create" || actual.revision > draftWrite.revision) &&
              Object.keys(taskEditPatch(actual, { ...actual, ...submitted })).length === 0
            if (matches) cancelTaskEdit()
            setState("notice", matches ? ui(
              "The submitted task details are in this session.",
              "已在当前会话核对到提交的任务内容。",
              "已在目前會話核對到提交的任務內容。",
            ) : !actual && draftWrite.kind === "update" ? "" : ui(
              "The task list does not match what you submitted. Your draft is still here.",
              "任务列表与提交内容不同。你的草稿仍在。",
              "任務清單與提交內容不同。你的草稿仍在。",
            ))
          }
          if (pendingTaskClearReview) {
            pendingTaskClearReview = false
            setState("notice", ui(
              "The task list changed. Review the current tasks before clearing them again.",
              "任务列表已变化。请核对当前任务后再清理。",
              "任務清單已變更。請核對目前任務後再清理。",
            ))
          }
          const original = state.taskEdit
          if (!rebaseEditor || !original) return
          const current = page.items.find((task) => task.id === original.id)
          if (!current) return
          const draft = rebaseTaskDraft(
            original,
            { title: state.taskTitle, description: state.taskDescription, blockedBy: state.taskBlockers },
            current,
            ids ?? new Set(page.items.map((task) => task.id)),
          )
          setState({
            taskTitle: draft.title,
            taskDescription: draft.description,
            taskBlockers: draft.blockedBy,
            taskEdit: current,
          })
        })
      case "team":
        return load(section, () => readTeamSnapshot(
          () => api().teams.get({ sessionID }),
          () => api().teams.messageList({ sessionID }),
          ui(
            "The team changed while its inbox was loading. Retry to load the current team.",
            "读取收件箱时团队已变更。请重试以载入当前团队。",
            "讀取收件匣時團隊已變更。請重試以載入目前團隊。",
          ),
        ), commitTeamSnapshot)
      case "checkpoints":
        return load(section, async () => {
          const pending = state.pendingRewind
          if (pending && props.sync) {
            const receipt = await api().sessions.rewindReceipt({ sessionID, requestID: pending.requestID })
            scope.assert()
            if (receipt?.checkpoint.id !== pending.checkpointID || receipt.checkpoint.sessionID !== sessionID)
              throw new Error(rewindUnconfirmed())
            setState({ pendingRewind: undefined, preview: undefined, error: "" })
            setState("acknowledged", "checkpoints", rewindNotice())
            rewindRecovery.require(props.sync().session.history.rewindAcknowledged(sessionID, receipt.afterRewind?.expectedRevision))
          }
          const items = await rewindRecovery.refresh(() => api().sessions.checkpointList({ sessionID }))
          return { items, verifiedRewind: !!pending && !state.pendingRewind }
        }, ({ items, verifiedRewind }) => {
          setState("checkpoints", [...items])
          if (verifiedRewind) setState("notice", rewindNotice())
        })
      case "triggers": {
        const profile = state.triggerProfile
        return load(section, async () => {
          const [profiles, items] = await Promise.all([
            api().triggers.profiles(), loadTriggerItems(profile),
          ])
          return { profiles, items }
        }, ({ profiles, items }) => setState({
          triggerProfiles: [...profiles.items], triggerProfile: profile, triggerItems: items,
        }))
      }
      case "wait":
        return load(section, () => api().waits.active({ sessionID }), (value) => setState("activeWait", value ?? undefined))
    }
  }
  const refreshWrittenSection = async (section: SessionSection) => {
    const refreshed = await refreshSection(section)
    scope.assert()
    if (!refreshed) throw new ManagementRefreshFailure(new Error(state.sections[section].error))
  }
  const mutate = async (section: SessionSection, action: () => Promise<unknown>, notice: string) => {
    if (blocked(section)) return
    setState({ saving: true, error: "", notice: "" })
    const result = await runManagementMutation(scope, action)
    if (!scope.live()) return
    if (result.status === "failed") {
      if (section === "schedules" && isScheduleTimeError(result.error)) {
        setState({ schedulePreview: undefined, schedulePreviewError: scheduleTimeError(result.error) })
      } else {
        fail(result.error)
        setState("sections", section, { fresh: false, error: publicError(result.error) })
      }
    }
    if (result.status === "confirmed" && notice) setState("notice", notice)
    if (result.status === "confirmed-refresh-failed") {
      setState("sections", section, { fresh: false, error: publicError(result.error) })
      setState("acknowledged", section, notice)
    }
    setState("saving", false)
  }
  const refresh = async (rebaseEditor = false) => {
    if (state.saving || !scope.live()) return
    setState("error", "")
    await Promise.allSettled(sessionSections.map((section) => refreshSection(section, rebaseEditor)))
  }
  let refreshButton: HTMLButtonElement | undefined
  let operationsBody: HTMLDivElement | undefined
  const retrySection = async (section: SessionSection) => {
    if (state.saving || state.sections[section].loading || !scope.live()) return
    const panel = props.value
    const ownerDocument = operationsBody?.ownerDocument
    const origin = ownerDocument?.activeElement
    const feedback = () => operationsBody?.querySelector(`[data-section="${section}"]`)
    const retryOwnedFocus = origin?.tagName === "BUTTON" && feedback()?.contains(origin)
    const restored = await refreshSection(section, true)
    if (!retryOwnedFocus || props.value !== panel || !scope.live() || ownerDocument?.activeElement !== ownerDocument?.body) return
    const target = restored ? refreshButton : feedback()?.querySelector<HTMLButtonElement>("button")
    const next = target?.isConnected && !target.disabled ? target : operationsBody
    if (next?.isConnected) next.focus({ preventScroll: true })
  }

  onMount(() => void refresh())

  const page = () => {
    const tab = sessionSettingsTab(props.value)
    const title = tab ? c()[tab.label] : c().title
    const description = {
      "session-goal-task": ui(
        "Manage tags, autonomous Goals, and durable Task dependencies for this Session.",
        "管理当前会话的标签、自主目标和持久任务依赖关系。",
        "管理目前 Session 的標籤、自主目標與持久任務相依關係。",
      ),
      "session-prompt-queue": ui(
        "Review and reorder durable Prompts using the same FIFO queue as the composer.",
        "查看并调整等待发送的持久消息；顺序与输入区保持一致。",
        "查看並調整等待傳送的持久訊息；順序與輸入區保持一致。",
      ),
      "session-automation": ui(
        "Create schedules and Triggers, inspect cooperative Wait, and run only through explicit Session boundaries.",
        "创建定时与触发任务、查看协作等待，并始终在当前会话范围内执行。",
        "建立排程與觸發任務、查看協作等待，並一律在目前 Session 範圍內執行。",
      ),
      "session-team": ui(
        "Manage the durable Team, Subagent membership, and isolated mailboxes for this Session.",
        "管理当前会话的持久团队、子代理成员与隔离消息箱。",
        "管理目前 Session 的持久團隊、子代理成員與隔離訊息匣。",
      ),
      "session-checkpoint": ui(
        "Create conversation Checkpoints and preview exactly what Rewind will archive before applying it.",
        "创建对话检查点，并在回退前预览将被归档的内容。",
        "建立對話檢查點，並在回退前預覽將被封存的內容。",
      ),
      "session-feedback": ui(
        "Share feedback about your experience in this session.",
        "记录你在当前会话中的使用体验。",
        "記錄你在目前會話中的使用體驗。",
      ),
    } satisfies Record<SessionSettingsValue, string>
    return { title, description: description[props.value as SessionSettingsValue] ?? "" }
  }

  const updateTags = () =>
    mutate("identity",
      async () => {
        const tags = [...tagDraft()]
        const location = state.sessionLocation
        let saved: readonly string[]
        try {
          saved = await api().sessions.tagsUpdate({ sessionID, tags, expectedTags: [...state.savedTags] })
        } catch (error) {
          if (!scope.live() || !location || !isTransientBootstrapReadError(error)) throw error
          pendingTagSave = { location, tags }
          await refreshSection("identity")
          scope.assert()
          return
        }
        setState({ tags: saved.join(", "), savedTags: saved, reviewTags: false })
        setState("notice", tagsSaved())
      },
      "",
    )

  const changeScheduleTime = (fields: Partial<Pick<typeof state, "scheduleCron" | "scheduleMode" | "scheduleTimezone">>) =>
    setState({ ...fields, schedulePreview: undefined, schedulePreviewError: "" })
  const scheduleTimeError = (error: unknown) => {
    if (isInvalidRequestError(error) && error.field === "timezone")
      return ui("Enter a city-based time zone, such as Asia/Shanghai.", "请输入有效时区，例如 Asia/Shanghai。", "請輸入有效時區，例如 Asia/Shanghai。")
    return publicError(error)
  }
  const previewSchedule = async () => {
    if (blocked("schedules") || state.schedulePreviewBusy) return
    const cron = state.scheduleCron.trim()
    const timezone = state.scheduleTimezone.trim()
    const id = state.scheduleEditingID
    setState({ schedulePreviewBusy: true, schedulePreview: undefined, schedulePreviewError: "" })
    const sameDraft = () =>
      state.scheduleCron.trim() === cron && state.scheduleTimezone.trim() === timezone && state.scheduleEditingID === id
    try {
      const preview = await api().scheduledPrompts.preview({
        sessionID,
        cron,
        ...(timezone ? { timezone } : {}),
        ...(id ? { scheduleID: id } : {}),
      })
      if (scope.live() && sameDraft()) setState("schedulePreview", preview)
    } catch (error) {
      if (scope.live() && sameDraft()) setState("schedulePreviewError", scheduleTimeError(error))
    } finally {
      if (scope.live()) setState("schedulePreviewBusy", false)
    }
  }
  const editingLegacySchedule = () => state.schedules.some((item) => item.id === state.scheduleEditingID && !item.timezone)
  const scheduleTimeReady = () => !!state.scheduleCron.trim() && (!!state.scheduleTimezone.trim() || editingLegacySchedule())
  const scheduleLocale = () => ui("en-US", "zh-CN", "zh-TW")

  const createSchedule = () =>
    mutate("schedules",
      async () => {
        await api().scheduledPrompts.create({
          sessionID: sessionID,
          name: state.scheduleName.trim(),
          cron: state.scheduleCron.trim(),
          timezone: state.scheduleTimezone.trim(),
          prompt: state.schedulePrompt.trim(),
          recurring: state.recurring,
          durable: state.durable,
        })
        setState({ scheduleName: "", schedulePrompt: "", schedulePreview: undefined, schedulePreviewError: "" })
        await refreshWrittenSection("schedules")
      },
      ui("Scheduled Prompt created.", "计划 Prompt 已创建。", "排程 Prompt 已建立。"),
    )

  let scheduleEditorTitle: HTMLHeadingElement | undefined
  const focusScheduleEditor = () => scheduleEditorTitle?.focus()

  const openSchedule = (schedule: Schedule, focusEditor = false) =>
    mutate("schedules",
      async () => {
        const current = await api().scheduledPrompts.get({
          sessionID: sessionID,
          scheduleID: schedule.id,
        })
        setState("schedules", (items) => items.map((item) => item.id === current.id ? current : item))
        setState({
          scheduleEditingID: current.id,
          scheduleEditingRevision: current.revision,
          scheduleName: current.name,
          scheduleCron: current.cron,
          scheduleMode: simpleSchedule(current.cron)?.mode ?? "custom",
          scheduleTimezone: current.timezone ?? "",
          schedulePreview: undefined,
          schedulePreviewError: "",
          schedulePrompt: current.prompt,
          scheduleEnabled: current.enabled,
          recurring: current.recurring,
          durable: current.durable,
        })
        if (focusEditor && props.value === "session-automation") focusScheduleEditor()
      },
      ui(
        "Loaded current Schedule.",
        "已加载当前 Schedule。",
        "已載入目前 Schedule。",
      ),
    )

  const cancelScheduleEdit = () =>
    setState({
      scheduleEditingID: "",
      scheduleEditingRevision: 0,
      scheduleName: "",
      scheduleCron: "0 9 * * *",
      scheduleMode: "daily",
      scheduleTimezone: browserTimezone,
      schedulePreview: undefined,
      schedulePreviewError: "",
      schedulePrompt: "",
      scheduleEnabled: true,
      recurring: false,
      durable: true,
    })

  const updateSchedule = () => {
    const current = state.schedules.find((schedule) => schedule.id === state.scheduleEditingID)
    if (!current) return
    void mutate("schedules",
      async () => {
        const updated = await api().scheduledPrompts.update({
          sessionID: sessionID,
          scheduleID: current.id,
          expectedRevision: state.scheduleEditingRevision,
          name: state.scheduleName.trim(),
          cron: state.scheduleCron.trim(),
          ...(state.scheduleTimezone.trim() ? { timezone: state.scheduleTimezone.trim() } : {}),
          prompt: state.schedulePrompt.trim(),
          enabled: state.scheduleEnabled,
          recurring: state.recurring,
        })
        setState("schedules", (items) => items.map((item) => (item.id === updated.id ? updated : item)))
        cancelScheduleEdit()
      },
      ui("Scheduled Prompt updated.", "计划 Prompt 已更新。", "排程 Prompt 已更新。"),
    )
  }

  const runSchedule = async (schedule: Schedule) => {
    if (!canRunScheduledPromptNow(schedule.status)) return
    if (
      !await confirmCurrent(ui(
          `Run scheduled Prompt “${schedule.name}” now through the normal Prompt Queue?`,
          `立即通过常规 Prompt Queue 运行计划 Prompt“${schedule.name}”？`,
          `立即透過一般 Prompt Queue 執行排程 Prompt「${schedule.name}」？`,
        ), { kind: "schedule-run", id: schedule.id, revision: schedule.revision })
    )
      return
    void mutate("schedules",
      async () => {
        const updated = await api().scheduledPrompts.run({
          sessionID: sessionID,
          scheduleID: schedule.id,
          expectedRevision: schedule.revision,
        })
        setState("schedules", (items) => items.map((item) => (item.id === updated.id ? updated : item)))
      },
      ui(
        "Scheduled Prompt admitted to this Session.",
        "计划 Prompt 已进入此 Session。",
        "排程 Prompt 已進入此 Session。",
      ),
    )
  }

  const deleteSchedule = async (schedule: Schedule) => {
    if (
      !await confirmCurrent(ui(
          `Delete scheduled Prompt “${schedule.name}”?`,
          `删除计划 Prompt“${schedule.name}”？`,
          `刪除排程 Prompt「${schedule.name}」？`,
        ), { kind: "schedule-delete", id: schedule.id, revision: schedule.revision })
    )
      return
    void mutate("schedules",
      async () => {
        try {
          await api().scheduledPrompts.delete({
            sessionID,
            scheduleID: schedule.id,
            expectedRevision: schedule.revision,
          })
        } catch (error) {
          if (!scope.live() || !isTransientBootstrapReadError(error)) throw error
          setState("pendingScheduleDelete", schedule.id)
          const refreshed = await refreshSection("schedules")
          scope.assert()
          if (!refreshed) setState("error", scheduleDeleteUnconfirmed())
          return
        }
        setState("schedules", (items) => items.filter((item) => item.id !== schedule.id))
        if (state.scheduleEditingID === schedule.id) cancelScheduleEdit()
        setState("notice", scheduleDeleted())
      },
      "",
    )
  }

  const runMissed = async (schedule: Schedule) => {
    if (!canRunMissedScheduledPrompt(schedule.status, schedule.enabled)) return
    if (
      !await confirmCurrent(ui(
          `Run missed Prompt “${schedule.name}” now? It will enter the normal Session Queue.`,
          `立即运行错过的 Prompt“${schedule.name}”？它将进入常规 Session Queue。`,
          `立即執行錯過的 Prompt「${schedule.name}」？它將進入一般 Session Queue。`,
        ), { kind: "schedule-missed", id: schedule.id, revision: schedule.revision })
    )
      return
    void mutate("schedules",
      async () => {
        const updated = await api().scheduledPrompts.runMissed({
          sessionID: sessionID,
          scheduleID: schedule.id,
          expectedRevision: schedule.revision,
        })
        setState("schedules", (items) => items.map((item) => (item.id === updated.id ? updated : item)))
      },
      ui(
        "Missed Prompt admitted to this Session.",
        "错过的 Prompt 已进入此 Session。",
        "錯過的 Prompt 已進入此 Session。",
      ),
    )
  }

  const createCheckpoint = () =>
    mutate("checkpoints",
      async () => {
        await api().sessions.checkpointCreate({
          sessionID: sessionID,
          label: state.checkpointLabel,
        })
        setState("checkpointLabel", "")
        await refreshWrittenSection("checkpoints")
      },
      ui("Checkpoint created.", "检查点已创建。", "檢查點已建立。"),
    )

  const refreshTriggers = (profile = state.triggerProfile) => {
    const previousProfile = state.triggerProfile
    const previousDraft = { id: state.triggerID, body: state.triggerBody, revision: state.triggerRevision }
    return mutate("triggers",
      async () => {
        const items = await loadTriggerItems(profile)
        if (profile !== previousProfile) {
          triggerDrafts.set(previousProfile, previousDraft)
          const draft = triggerDrafts.get(profile) ?? { id: "", body: defaultTriggerBody }
          setState({ triggerID: draft.id, triggerBody: draft.body, triggerRevision: draft.revision })
        }
        setState({ triggerProfile: profile, triggerItems: items })
        if (profile === "local") await refreshWrittenSection("schedules")
      },
      ui(`Triggers refreshed from ${profile}.`, `已从 ${profile} 刷新 Trigger。`, `已從 ${profile} 重新整理 Trigger。`),
    )
  }

  const parseTriggerBody = () => {
    const value: unknown = JSON.parse(state.triggerBody)
    if (!isRecord(value))
      throw new Error(
        ui(
          "Trigger body must be a JSON object.",
          "Trigger Body 必须是 JSON Object。",
          "Trigger Body 必須是 JSON Object。",
        ),
      )
    return value
  }

  const triggerBodyForWrite = () => {
    try {
      return parseTriggerBody()
    } catch (error) {
      // Local form validation cannot make a successfully read Host stale.
      // Remote write failures still invalidate the partition in mutate().
      fail(error)
      return undefined
    }
  }

  const createTrigger = () => {
    if (blocked("triggers")) return
    const body = triggerBodyForWrite()
    if (!body) return
    return mutate("triggers",
      async () => {
        const result = acceptTriggerResult(await api().triggers.create({
          sessionID: sessionID,
          profile: state.triggerProfile,
          body: state.triggerProfile === "local" && body.timezone === undefined ? { ...body, timezone: browserTimezone } : body,
        }))
        const item = resultItem(result.data)
        if (item && typeof item.id === "string") setState({ triggerID: item.id, triggerRevision: undefined })
        await refreshWrittenSection(state.triggerProfile === "local" ? "schedules" : "triggers")
      },
      ui("Trigger created.", "Trigger 已创建。", "Trigger 已建立。"),
    )
  }

  const openTrigger = (triggerID: string) =>
    mutate("triggers",
      async () => {
        const result = acceptTriggerResult(await api().triggers.get({
          sessionID: sessionID,
          profile: state.triggerProfile,
          triggerID,
        }))
        const item = resultItem(result.data)
        const local = state.triggerProfile === "local"
        const revision = item?.revision
        setState({
          triggerID,
          triggerRevision: local && typeof revision === "number" ? revision : undefined,
          triggerBody: JSON.stringify(local && item ? editableLocalTrigger(item) : item ?? result.data, null, 2),
        })
      },
      ui(
        `Loaded current Trigger ${triggerID}.`,
        `已加载当前 Trigger ${triggerID}。`,
        `已載入目前 Trigger ${triggerID}。`,
      ),
    )

  const updateTrigger = () => {
    const reviewed = state.triggerRevision
    if (blocked("triggers") || (state.triggerProfile === "local" && reviewed === undefined)) return
    const body = triggerBodyForWrite()
    if (!body) return
    return mutate("triggers",
      async () => {
        const result = acceptTriggerResult(await api().triggers.update({
          sessionID: sessionID,
          profile: state.triggerProfile,
          triggerID: state.triggerID,
          body: state.triggerProfile === "local" && reviewed !== undefined ? { ...body, expectedRevision: reviewed } : body,
        }))
        if (state.triggerProfile === "local") {
          const revision = resultItem(result.data)?.revision
          setState("triggerRevision", typeof revision === "number" ? revision : undefined)
        }
        await refreshWrittenSection(state.triggerProfile === "local" ? "schedules" : "triggers")
      },
      ui("Trigger updated.", "Trigger 已更新。"),
    )
  }

  const runTrigger = async () => {
    if (
      !await confirmCurrent(state.triggerProfile === "local"
          ? ui(
              "Run this Trigger now through the normal Session Queue?",
              "立即通过常规 Session Queue 运行此 Trigger？",
              "立即透過一般 Session Queue 執行此 Trigger？",
            )
          : ui(
              `Run this Trigger now through Host Profile “${state.triggerProfile}”? This can cause an external side effect.`,
              `立即通过 Host Profile“${state.triggerProfile}”运行此 Trigger？这可能产生外部副作用。`,
              `立即透過 Host Profile「${state.triggerProfile}」執行此 Trigger？這可能產生外部副作用。`,
            ), { kind: "trigger-run", id: state.triggerID, profile: state.triggerProfile })
    )
      return
    void mutate("triggers",
      async () => {
        acceptTriggerResult(await api().triggers.run({
          sessionID: sessionID,
          profile: state.triggerProfile,
          triggerID: state.triggerID,
        }))
        await refreshWrittenSection("triggers")
      },
      ui("Trigger run requested.", "已请求运行 Trigger。", "已要求執行 Trigger。"),
    )
  }

  const refreshWait = () =>
    mutate("wait",
      async () => {
        setState("activeWait", (await api().waits.active({ sessionID: sessionID })) ?? undefined)
      },
      ui("Wait state refreshed.", "Wait 状态已刷新。", "Wait 狀態已重新整理。"),
    )

  const wakeWait = async () => {
    const activeWait = state.activeWait
    if (
      !activeWait ||
      !await confirmCurrent(ui(
          `Wake the active Wait “${activeWait.reason || activeWait.waitID}”?`,
          `唤醒活动 Wait“${activeWait.reason || activeWait.waitID}”？`,
          `喚醒活動 Wait「${activeWait.reason || activeWait.waitID}」？`,
        ), { kind: "wait-wake", id: activeWait.waitID })
    )
      return
    void mutate("wait",
      async () => {
        await api().waits.wake({
          sessionID: sessionID,
          waitID: activeWait.waitID,
        })
        setState("requestedWakeID", activeWait.waitID)
        await refreshWrittenSection("wait")
      },
      ui("Wake request accepted. Check this session for the result.", "已接受唤醒请求。执行结果可在本会话查看。", "已接受喚醒請求。執行結果可在本會話查看。"),
    )
  }

  const commitTeamSnapshot = ({ team, messages }: { team: Team | undefined; messages: TeamMessage[] }) => {
    const switchedTeam = state.team && state.team.id !== team?.id
    setState({
      team,
      teamMessages: messages,
      ...(switchedTeam ? { teamRecipient: state.teamMessage.trim() ? undefined : "*" } : {}),
    })
  }

  const createTeam = () =>
    mutate("team",
      async () => {
        await api().teams.create({
          sessionID: sessionID,
          name: state.teamName,
          description: state.teamDescription || undefined,
        })
        setState({ teamName: "", teamDescription: "" })
        await refreshWrittenSection("team")
      },
      ui("Durable team created.", "持久化团队已创建。", "持久化團隊已建立。"),
    )

  const addTeamMember = () => {
    const team = state.team
    if (!team) return
    return mutate("team",
      async () => {
        await api().teams.memberAddExact({
          sessionID,
          teamID: team.id,
          memberName: state.teamMemberName,
          agentID: state.teamAgentID,
        })
        setState({ teamMemberName: "", teamAgentID: "" })
        await refreshWrittenSection("team")
      },
      ui("Team member added.", "团队成员已添加。", "團隊成員已新增。"),
    )
  }

  const sendTeamMessage = () => {
    const { team, teamRecipient: recipient, teamMessage: message } = state
    if (!team || !recipient || !message.trim()) return
    return mutate("team",
      async () => {
        await api().teams.messageSendExact({ sessionID, teamID: team.id, recipient, message })
        setState("teamMessage", "")
        await refreshWrittenSection("team")
      },
      ui("Team message sent.", "团队消息已发送。", "團隊訊息已傳送。"),
    )
  }

  const requestMemberShutdown = async (member: Team["members"][number]) => {
    const team = state.team
    if (!team) return
    const { id: teamID, revision: expectedRevision } = team
    if (
      !await confirmCurrent(ui(
          `Ask “${member.name}” to stop gracefully? The member must explicitly approve.`,
          `请求“${member.name}”优雅停止？该成员必须明确批准。`,
          `要求「${member.name}」正常停止？該成員必須明確核准。`,
        ), { kind: "member-shutdown", id: member.name, revision: expectedRevision })
    )
      return
    void mutate("team", async () => {
      await api().teams.shutdownRequestExact({
        sessionID,
        teamID,
        expectedRevision,
        memberName: member.name,
        reason: "Lead requested graceful shutdown.",
      })
      await refreshWrittenSection("team")
    }, ui("Shutdown requested. Wait for the member's response.", "已请求停止，请等待该成员回应。", "已要求停止，請等待該成員回應。"))
  }

  const removeTeamMember = async (member: Team["members"][number]) => {
    const team = state.team
    if (!team) return
    const { id: teamID, revision: expectedRevision } = team
    if (
      !await confirmCurrent(ui(
          `Remove stopped member “${member.name}” from this team?`,
          `从此团队移除已停止成员“${member.name}”？`,
          `從此團隊移除已停止成員「${member.name}」？`,
        ), { kind: "member-remove", id: member.name, revision: expectedRevision })
    )
      return
    void mutate("team",
      async () => {
        await api().teams.memberRemoveExact({
          sessionID,
          teamID,
          expectedRevision,
          memberName: member.name,
        })
        await refreshWrittenSection("team")
      },
      ui("Stopped member removed.", "已停止成员已移除。", "已停止成員已移除。"),
    )
  }

  const deleteTeam = async () => {
    const team = state.team
    if (!team) return
    const { id, revision } = team
    if (!await confirmCurrent(ui(
      `Delete the team “${team.name}”, its complete mailbox, and all shutdown metadata?`,
      `删除团队“${team.name}”、完整消息箱和全部停止记录？`,
      `刪除團隊「${team.name}」、完整訊息箱和全部停止記錄？`,
    ), { kind: "team-delete", id, revision })) return
    void mutate("team",
      async () => {
        await api().teams.deleteExact({ sessionID, teamID: id, expectedRevision: revision })
        commitTeamSnapshot({ team: undefined, messages: [] })
      },
      ui("Team and mailbox deleted.", "团队与消息箱已删除。", "團隊與訊息箱已刪除。"),
    )
  }

  const recoverTaskDraftWrite = async (error: unknown, pending: TaskDraftWrite) => {
    if (!scope.live() || !isTransientBootstrapReadError(error)) throw error
    pendingTaskDraftWrite = pending
    await refreshSection("tasks", true)
    scope.assert()
  }

  const createTask = () =>
    mutate("tasks",
      async () => {
        const fields = {
          title: state.taskTitle.trim(),
          description: state.taskDescription.trim(),
          blockedBy: [...state.taskBlockers],
        }
        const previousIDs = new Set(state.tasks.map(task => task.id))
        try {
          await api().tasks.create({ sessionID, ...fields, description: fields.description || undefined })
        } catch (error) {
          return recoverTaskDraftWrite(error, { kind: "create", fields, previousIDs })
        }
        cancelTaskEdit()
        await refreshAcknowledgedTasks(ui("Durable Task created.", "持久任务已创建。", "持久任務已建立。"))
      },
      "",
    )

  const toggleTaskBlocker = (taskID: string, checked: boolean) =>
    setState("taskBlockers", (ids) => (checked ? [...new Set([...ids, taskID])] : ids.filter((id) => id !== taskID)))

  const replaceTask = (task: Task) =>
    setState("tasks", (items) => items.map((item) => (item.id === task.id ? task : item)))

  const cancelTaskEdit = () =>
    setState({
      taskTitle: "",
      taskDescription: "",
      taskBlockers: [],
      taskEdit: undefined,
    })
  const taskEditMissing = () => {
    const edit = state.taskEdit
    return !!edit && state.sections.tasks.fresh && !state.tasks.some(task => task.id === edit.id)
  }
  const forgetRemovedTasks = (removed: ReadonlySet<string>) => {
    setState("taskBlockers", (ids) => ids.filter((id) => !removed.has(id)))
    if (state.taskEdit && removed.has(state.taskEdit.id)) cancelTaskEdit()
  }

  const editTask = (task: Task) =>
    void mutate("tasks",
      async () => {
        const current = await api().tasks.get({ sessionID: sessionID, taskID: task.id })
        setState({
          taskTitle: current.title,
          taskDescription: current.description ?? "",
          taskBlockers: [...current.blockedBy],
          taskEdit: current,
        })
        requestAnimationFrame(() => {
          document.getElementById("operations-task-editor")?.scrollIntoView({
            block: "start",
            behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
          })
        })
      },
      ui("Task loaded for editing.", "任务已载入，可在上方表单中编辑。", "任務已載入，可在上方表單中編輯。"),
    )

  const updateTask = () => {
    const edit = state.taskEdit
    if (!edit || !state.taskTitle.trim() || taskEditMissing()) return
    const { id, revision } = edit
    const patch = taskEditPatch(edit, {
      title: state.taskTitle,
      description: state.taskDescription,
      blockedBy: state.taskBlockers,
    })
    void mutate("tasks",
      async () => {
        let updated: Task
        try {
          updated = await api().tasks.update({ sessionID, taskID: id, expectedRevision: revision, ...patch })
        } catch (error) {
          return recoverTaskDraftWrite(error, { kind: "update", id, revision, patch })
        }
        replaceTask(updated)
        cancelTaskEdit()
        const notice = ui("Task details updated.", "任务详情已更新。", "任務詳情已更新。")
        if (patch.blockedBy !== undefined) await refreshAcknowledgedTasks(notice)
        else setState("notice", notice)
      },
      "",
    )
  }

  const refreshAcknowledgedTasks = async (notice: string) => {
    const refreshed = await refreshSection("tasks")
    scope.assert()
    if (refreshed) setState("notice", notice)
    else setState("acknowledged", "tasks", notice)
  }

  const removeConfirmedTasks = (ids: readonly string[], write: () => Promise<unknown>, notice: string, reviewConflict = false) =>
    mutate("tasks", async () => {
      const removed = new Set(ids)
      try {
        await write()
      } catch (error) {
        if (!scope.live()) throw error
        if (isTransientBootstrapReadError(error)) pendingTaskRemoval = removed
        else if (reviewConflict && isConflictError(error)) pendingTaskClearReview = true
        else throw error
        await refreshSection("tasks", true)
        scope.assert()
        return
      }
      forgetRemovedTasks(removed)
      await refreshAcknowledgedTasks(notice)
    }, "")

  const clearTerminalTasks = async () => {
    if (blocked("tasks")) return
    const tasks = clearableTasks().map(({ id, revision }) => ({ id, revision }))
    const count = tasks.length
    const retained = retainedTaskPrerequisites().size
    const explanation = retained > 0 ? ui(
      ` ${retained} cancelled prerequisite(s) will stay in the list while active tasks still depend on them.`,
      ` 将保留 ${retained} 条仍被活动任务依赖的已取消任务。`,
      ` 將保留 ${retained} 條仍被活動任務依賴的已取消任務。`,
    ) : ""
    const message = ui(
      `Delete ${count} finished task(s)? Active tasks will remain.`,
      `清理 ${count} 条已结束任务？活动任务将保留。`,
      `清理 ${count} 條已結束任務？活動任務將保留。`,
    )
    if (!count || !await confirmCurrent(message + explanation,
      { kind: "tasks-clear", id: tasks.map(task => task.id).join(", "), revision: tasks.map(task => `${task.id}@${task.revision}`).join(", ") })) return
    void removeConfirmedTasks(
      tasks.map(task => task.id),
      async () => {
        const result = await api().tasks.clearConfirmed({ sessionID, tasks })
        if (result.deleted !== count) throw new Error(ui(
          "The number of cleared tasks could not be confirmed.",
          "暂时无法确认已清理的任务数量。",
          "暫時無法確認已清理的任務數量。",
        ))
      },
      ui("Terminal tasks cleared.", "已清理确认的任务。", "已清理確認的任務。"),
      true,
    )
  }

  const transitionTask = (
    task: Task,
    status: Task["status"],
    write: (request: { sessionID: string; taskID: string; expectedRevision: number }) => Promise<Task>,
    notice: string,
    owner?: string,
  ) => mutate("tasks", async () => {
    const request = { sessionID, taskID: task.id, expectedRevision: task.revision }
    let updated: Task
    try {
      updated = await write(request)
    } catch (error) {
      if (!scope.live()) throw error
      const conflicted = isConflictError(error)
      if (!conflicted && !isTransientBootstrapReadError(error)) throw error
      pendingTaskTransition = { ...request, status, owner, conflicted }
      await refreshSection("tasks", true)
      scope.assert()
      return
    }
    if (status === "completed" || status === "cancelled") {
      await refreshAcknowledgedTasks(notice)
    } else {
      replaceTask(updated)
      setState("notice", notice)
    }
  }, "")

  const claimTask = (task: Task) => {
    const owner = state.taskOwner
    void transitionTask(task, "in_progress", request => api().tasks.claim({ ...request, owner }),
      ui(`Task claimed by ${owner}.`, `任务已由 ${owner} 领取。`, `任務已由 ${owner} 領取。`), owner)
  }

  const releaseTask = (task: Task) => {
    const owner = task.owner
    if (!owner) return
    void transitionTask(task, "pending", request => api().tasks.release({ ...request, owner }),
      ui("Task released.", "任务已释放。", "任務已釋放。"))
  }

  const completeTask = (task: Task) =>
    void transitionTask(task, "completed", request => api().tasks.complete(request),
      ui("Task completed.", "任务已完成。", "任務已完成。"))

  const cancelTask = async (task: Task) => {
    if (!await confirmCurrent(ui(`Cancel task “${task.title}”? Tasks depending on it will remain blocked.`, `取消任务“${task.title}”？依赖它的任务仍将阻塞。`),
      { kind: "task-cancel", id: task.id, revision: task.revision })) return
    void transitionTask(task, "cancelled", request => api().tasks.cancel(request),
      ui("Task cancelled; dependent tasks remain blocked.", "任务已取消，依赖它的任务仍处于阻塞状态。", "任務已取消，依賴它的任務仍處於阻塞狀態。"))
  }

  const deleteTask = async (task: Task) => {
    const { id, revision } = task
    if (!await confirmCurrent(ui(`Delete task “${task.title}” and all of its dependency links?`, `删除任务“${task.title}”及其全部依赖链接？`),
      { kind: "task-delete", id, revision })) return
    void removeConfirmedTasks(
      [id],
      () => api().tasks.delete({ sessionID, taskID: id, expectedRevision: revision }),
      ui("Task and dependency links deleted.", "任务及依赖链接已删除。", "任務及相依連結已刪除。"),
    )
  }

  const previewRewind = (checkpoint: Checkpoint) =>
    mutate("checkpoints", async () => {
      setState("preview", undefined)
      setState(
        "preview",
        await api().sessions.rewindPreview({ sessionID: sessionID, checkpointID: checkpoint.id }),
      )
    }, "")

  const applyRewind = async () => {
    const preview = state.preview
    if (!preview) return
    const sync = props.sync
    if (!sync) {
      fail(
        new Error(
          ui(
            "Open these controls from the active Session before applying Rewind.",
            "请从当前 Session 打开此控制页后再应用 Rewind。",
            "請從目前 Session 開啟此控制頁後再套用 Rewind。",
          ),
        ),
      )
      return
    }
    const pending = preview.affectedPendingInputs
    const consequences = pending === undefined
      ? ui(
          `Archive ${preview.affectedMessages} conversation messages and remove pending inputs beyond this checkpoint?`,
          `归档 ${preview.affectedMessages} 条对话消息，并移除超出此检查点范围的待处理输入？`,
          `封存 ${preview.affectedMessages} 則對話訊息，並移除超出此檢查點範圍的待處理輸入？`,
        )
      : ui(
          `Archive ${preview.affectedMessages} conversation messages and remove ${pending} pending inputs?`,
          `归档 ${preview.affectedMessages} 条对话消息，并移除 ${pending} 条待处理输入？`,
          `封存 ${preview.affectedMessages} 則對話訊息，並移除 ${pending} 則待處理輸入？`,
        )
    if (
      !await confirmCurrent(consequences,
        { kind: "rewind", id: preview.checkpoint.id, revision: preview.expectedLastSequence })
    )
      return
    void mutate("checkpoints", async () => {
      const requestID = preview.checkpointReceiptSupported === true ? Identifier.ascending("message") : undefined
      let revision: string | undefined
      try {
        const receipt = await api().sessions.rewindApply({
          sessionID: sessionID,
          checkpointID: preview.checkpoint.id,
          expectedLastSequence: preview.expectedLastSequence,
          expectedRevision: preview.expectedRevision,
          ...(requestID ? { requestID } : {}),
        })
        revision = receipt.afterRewind?.expectedRevision
      } catch (error) {
        if (!scope.live()) throw error
        if (requestID && isTransientBootstrapReadError(error)) {
          setState("pendingRewind", { requestID, checkpointID: preview.checkpoint.id })
          throw new Error(rewindUnconfirmed(), { cause: error })
        }
        if (!isConflictError(error)) throw error
        setState("preview", undefined)
        throw new Error(ui(
          "The conversation or queue changed after the preview. Preview it again before confirming.",
          "预览后，会话或队列已变更。请重新预览再确认。",
          "預覽後，會話或佇列已變更。請重新預覽再確認。",
        ))
      }
      setState("preview", undefined)
      // Retain only the acknowledged write's read recovery, never the write itself.
      rewindRecovery.require(sync().session.history.rewindAcknowledged(sessionID, revision))
      await refreshWrittenSection("checkpoints")
    }, rewindNotice())
  }

  const rewindImpact = (preview: RewindPreview) => [
    { label: ui("Messages to archive", "将归档的对话消息", "將封存的對話訊息"), count: preview.affectedMessages },
    { label: ui("Pending inputs to remove", "将移除的待处理输入", "將移除的待處理輸入"), count: preview.affectedPendingInputs },
    { label: ui("Pending inputs to keep", "将保留的待处理输入", "將保留的待處理輸入"), count: preview.retainedPendingInputs },
  ].filter(item => item.count !== undefined)

  return (
    <TabsV2.Content value={props.value} class="settings-v2-panel session-settings-panel">
      <header class="settings-v2-tab-header session-settings-header">
        <h2 class="settings-v2-tab-title">{page().title}</h2>
        <p class="session-settings-description">{page().description}</p>
        <div class="session-settings-context">
          <div class="session-settings-context-copy">
            <strong>{state.sessionTitle || "Session"}</strong>
            <span title={sessionID}>{sessionID}</span>
          </div>
          <div class="session-settings-context-actions">
            <span
              class="session-settings-state"
              data-active={state.active ? "true" : undefined}
              data-loading={state.loading ? "true" : undefined}
            >
              {state.loading
                ? ui("Loading", "加载中", "載入中")
                : !state.ready || !state.sections.identity.fresh || !state.sections.activity.fresh
                  ? ui("Unavailable", "不可用", "無法使用")
                  : state.active
                    ? ui("Running", "运行中", "執行中")
                    : ui("Idle", "空闲", "閒置")}
            </span>
            <Button
              type="button"
              size="small"
              variant="ghost"
              disabled={state.loading || state.saving}
              ref={refreshButton}
              onClick={() => void refresh(true)}
            >
              {controlText("刷新")}
            </Button>
          </div>
        </div>
      </header>
      <div
        ref={operationsBody}
        class="settings-v2-tab-body session-settings-body"
        data-testid="session-operations"
        tabIndex={-1}
        aria-busy={state.loading || state.saving}
      >
        <ManagementStatus
          saving={state.saving}
          error={state.error}
          notice={state.notice}
        />
        <For each={visibleSections().filter((key) => state.sections[key].loading || !!state.sections[key].error || !!state.acknowledged[key])}>
          {(section) => <div class="flex flex-col gap-1" data-section={section}>
            <strong class="text-12-medium">{sectionLabel(section)}</strong>
            <ManagementStatus loading={state.sections[section].loading} saving={state.saving}
              acknowledged={!!state.acknowledged[section]}
              notice={state.acknowledged[section]}
              error={state.acknowledged[section] ? ui(
                "The write was confirmed. Refresh failed. Retry reading this section. ",
                "写入已确认。刷新失败，请重试读取此区块。",
                "寫入已確認。重新整理失敗，請重試讀取此區塊。",
              ) + state.sections[section].error : state.sections[section].error}
              onRetry={() => void retrySection(section)}
              retryLabel={section === "checkpoints" && state.pendingRewind
                ? ui("Check conversation rewind", "核对对话回退", "核對對話回退")
                : undefined} />
            <Show when={state.sections[section].error}>
              <p class="text-11-regular text-text-weak">{ui(
                "Unavailable or stale data. Dependent actions are disabled until refresh succeeds.",
                "数据不可用或已过期；刷新成功前已禁用依赖这些数据的操作。")}</p>
            </Show>
          </div>}
        </For>
        <Show when={state.active && state.sections.activity.fresh}>
          <div role="status" class="rounded-md border border-border-warning p-3 text-12-regular text-text-weak">
            {c().activeNotice}
          </div>
        </Show>

        <Show when={state.ready}>
          <Show when={props.value === "session-goal-task"}>
            <section class="flex flex-col gap-3" aria-labelledby="operations-tags-title">
              <h2 id="operations-tags-title" class="text-14-medium text-text-strong">
                {c().tags}
              </h2>
              <TextField
                label={c().tagLabel}
                value={state.tags}
                onChange={(value) => setState("tags", value)}
                placeholder="backend, release"
                disabled={blocked("identity") || state.active}
              />
              <Show when={!validTags()}>
                <p role="alert" class="text-12-regular text-text-weak">
                  {ui(
                    "Use up to 16 unique tags, each at most 48 characters and free of control characters.",
                    "最多可保存 16 个不重复的标签，每个标签最多 48 个字符，且不能含控制字符。",
                    "最多可儲存 16 個不重複的標籤，每個標籤最多 48 個字元，且不可包含控制字元。",
                  )}
                </p>
              </Show>
              <Show when={state.reviewTags}>
                <div role="status" class="text-12-regular text-text-weak">
                  <p>{ui(
                    "Tags changed during editing. Review your draft against the saved tags before saving.",
                    "编辑期间标签已变更。请对照已保存的标签检查草稿，再保存。",
                    "編輯期間標籤已變更。請對照已儲存的標籤檢查草稿，再儲存。",
                  )}</p>
                  <p>{ui("Saved tags", "已保存的标签", "已儲存的標籤")} · {state.savedTags.join(", ") || ui("None", "无", "無")}</p>
                </div>
              </Show>
              <div>
                <Button size="small" variant="secondary" disabled={blocked("identity") || state.active || !validTags()} onClick={updateTags}>
                  {language.t("common.save")}
                </Button>
              </div>
            </section>

            <SessionGoalControl sessionID={sessionID} disabled={blocked("identity")} />
          </Show>
          <Show when={props.value === "session-prompt-queue"}>
            <SessionPromptQueueControl sessionID={sessionID} disabled={blocked("identity")} />
          </Show>
          <SessionFeedbackControl
            api={api}
            sessionID={sessionID}
            location={state.sessionLocation}
            disabled={blocked("identity")}
            visible={props.value === "session-feedback"}
          />

          <Show when={props.value === "session-automation"}>
            <section
              class="flex flex-col gap-3 border-t border-border-weak-base pt-5"
              aria-labelledby="operations-schedule-title"
            >
              <h2 ref={scheduleEditorTitle} id="operations-schedule-title" tabIndex={-1} class="text-14-medium text-text-strong">
                {c().scheduleTitle}
              </h2>
              <div class="session-settings-fields session-schedule-fields">
                <TextField
                  label={ui("Schedule name", "计划名称", "排程名稱")}
                  value={state.scheduleName}
                  onChange={(value) => setState("scheduleName", value)}
                  placeholder={ui("Daily review", "每日复盘", "每日複盤")}
                  disabled={blocked("schedules")}
                />
                <TextField
                  label={ui("Time zone", "时区", "時區")}
                  value={state.scheduleTimezone}
                  onChange={(scheduleTimezone) => changeScheduleTime({ scheduleTimezone })}
                  placeholder={editingLegacySchedule() ? legacyTimezone() : browserTimezone}
                  description={ui("Choose a suggestion or enter a time zone such as Asia/Shanghai.", "选择建议时区，或输入 Asia/Shanghai 这样的时区。", "選擇建議時區，或輸入 Asia/Shanghai 這類時區。")}
                  list={timezoneListID}
                  maxLength={80}
                  disabled={blocked("schedules")}
                />
                <datalist id={timezoneListID}>
                  <For each={commonTimezones}>{(timezone) => <option value={timezone} />}</For>
                </datalist>
                <div class="flex min-w-0 flex-col gap-1">
                  <span class="text-12-medium text-text-strong">{ui("Time rule", "时间规则", "時間規則")}</span>
                  <SelectV2
                    aria-label={ui("Time rule", "时间规则", "時間規則")}
                    options={[...scheduleModes]}
                    current={state.scheduleMode}
                    label={(mode) => mode === "daily" ? ui("Every day", "每天", "每天")
                      : mode === "weekdays" ? ui("Monday–Friday", "周一至周五", "週一至週五")
                      : ui("Custom Cron", "自定义 Cron", "自訂 Cron")}
                    onSelect={(scheduleMode) => {
                      if (!scheduleMode) return
                      const at = simpleSchedule(state.scheduleCron)?.at ?? "09:00"
                      changeScheduleTime({
                        scheduleMode,
                        ...(scheduleMode === "custom" ? {} : { scheduleCron: simpleCron(at, scheduleMode) }),
                      })
                    }}
                    disabled={blocked("schedules")}
                  />
                </div>
                <Show when={state.scheduleMode !== "custom"} fallback={
                  <TextField
                    label={ui("Five-field Cron", "五段式 Cron", "五段式 Cron")}
                    value={state.scheduleCron}
                    onChange={(scheduleCron) => changeScheduleTime({ scheduleCron })}
                    description={ui("0 9 * * * means every day at 09:00.", "0 9 * * * 表示每天 09:00。", "0 9 * * * 表示每天 09:00。")}
                    disabled={blocked("schedules")}
                  />
                }>
                  <TextField
                    type="time"
                    label={ui("Send at", "派发时间", "派發時間")}
                    value={simpleSchedule(state.scheduleCron)?.at ?? ""}
                    onChange={(at) => {
                      if (state.scheduleMode !== "custom") changeScheduleTime({ scheduleCron: simpleCron(at, state.scheduleMode) })
                    }}
                    disabled={blocked("schedules")}
                  />
                </Show>
              </div>
              <div class="flex flex-col items-start gap-2">
                <Button size="small" variant="secondary" disabled={blocked("schedules") || !scheduleTimeReady() || state.schedulePreviewBusy} onClick={() => void previewSchedule()}>
                  {state.schedulePreviewBusy ? ui("Checking…", "正在预览…", "正在預覽…") : ui("Preview next send", "预览下次派发", "預覽下次派發")}
                </Button>
                <div role="status" class="text-12-regular text-text-weak">
                  <Show when={state.schedulePreview}>
                    {(preview) => <>
                      <time datetime={new Date(preview().matchedAt).toISOString()}>
                        {formatTime(preview().matchedAt, preview().effectiveTimezone, scheduleLocale(), false)}
                      </time>
                      {" · "}{preview().effectiveTimezone}
                      <p>{ui("The planned send time can be up to 30 seconds later.", "计划派发时间最多会比预览晚 30 秒。", "計畫派發時間最多會比預覽晚 30 秒。")}</p>
                    </>}
                  </Show>
                </div>
                <Show when={state.schedulePreviewError}>
                  <p role="alert" class="text-12-regular text-text-danger">{state.schedulePreviewError}</p>
                </Show>
              </div>
              <TextField
                label="Prompt"
                multiline
                value={state.schedulePrompt}
                onChange={(value) => setState("schedulePrompt", value)}
                placeholder={ui("Review the current implementation.", "复查当前实现。", "檢查目前實作。")}
                disabled={blocked("schedules")}
              />
              <div class="flex flex-wrap gap-4">
                <Checkbox checked={state.recurring} onChange={(value) => setState("recurring", value)} disabled={blocked("schedules")}>
                  {ui("Repeat during the next seven days", "七天内按规则重复", "七天內按規則重複")}
                </Checkbox>
                <Checkbox checked={state.durable} onChange={(value) => setState("durable", value)} disabled={blocked("schedules") || !!state.scheduleEditingID}>
                  {state.scheduleEditingID
                    ? ui("Restore after restart (fixed at creation)", "重启后恢复（创建时确定）", "重新啟動後恢復（建立時決定）")
                    : ui("Restore after restart", "重启后恢复", "重新啟動後恢復")}
                </Checkbox>
                <Show when={state.scheduleEditingID}>
                  <Checkbox checked={state.scheduleEnabled} onChange={(value) => setState("scheduleEnabled", value)} disabled={blocked("schedules")}>
                    {controlText("enabled")}
                  </Checkbox>
                </Show>
              </div>
              <div class="flex flex-wrap gap-2">
                <Show
                  when={state.scheduleEditingID}
                  fallback={
                    <Button
                      size="small"
                      variant="primary"
                      disabled={blocked("schedules") || !scheduleTimeReady() || !state.scheduleName.trim() || !state.schedulePrompt.trim()}
                      onClick={createSchedule}
                    >
                      {ui("Create Schedule", "创建计划", "建立排程")}
                    </Button>
                  }
                >
                  <Button
                    size="small"
                    variant="primary"
                    disabled={blocked("schedules") || !scheduleTimeReady() || !state.scheduleName.trim() || !state.schedulePrompt.trim()}
                    onClick={updateSchedule}
                  >
                    {ui("Save Schedule", "保存计划", "儲存排程")}
                  </Button>
                  <Button size="small" variant="ghost" disabled={blocked("schedules")} onClick={cancelScheduleEdit}>
                    {language.t("common.cancel")}
                  </Button>
                </Show>
              </div>
              <div class="flex flex-col gap-2">
                <For each={state.schedules}>
                  {(schedule) => (
                    <article class="flex flex-col gap-2 rounded-md border border-border-weak-base p-3">
                      <div class="flex flex-wrap items-start justify-between gap-3">
                        <div class="min-w-0">
                          <div class="text-13-medium text-text-strong">{schedule.name}</div>
                          <div class="text-11-regular text-text-weak">
                            {scheduleStatus(schedule)}{" · "}{schedule.timezone ?? legacyTimezone()}
                          </div>
                        </div>
                        <div class="flex flex-wrap gap-2">
                          <Button
                            size="small"
                            variant="ghost"
                            disabled={blocked("schedules")}
                            onClick={() => void openSchedule(schedule)}
                          >
                            {language.t("common.edit")}
                          </Button>
                          <Button
                            size="small"
                            variant="secondary"
                            disabled={blocked("schedules") || state.active || !canRunScheduledPromptNow(schedule.status)}
                            onClick={() => runSchedule(schedule)}
                          >
                            {schedule.status === "failed"
                              ? ui("Retry sending…", "重新派发…", "重新派發…")
                              : ui("Run now…", "立即运行…", "立即執行…")}
                          </Button>
                          <Show when={schedule.status === "missed"}>
                            <Button
                              size="small"
                              variant="secondary"
                              disabled={blocked("schedules") || state.active || !canRunMissedScheduledPrompt(schedule.status, schedule.enabled)}
                              onClick={() => runMissed(schedule)}
                            >
                              {ui("Run missed…", "运行错过项…", "執行錯過項…")}
                            </Button>
                          </Show>
                          <Button
                            size="small"
                            variant="ghost"
                            disabled={blocked("schedules")}
                            onClick={() => deleteSchedule(schedule)}
                          >
                            {language.t("common.delete")}
                          </Button>
                        </div>
                      </div>
                      <Show when={schedule.enabled && schedule.status === "scheduled" && schedule.time.nextRun}>
                        {(nextRun) => (
                          <p class="text-12-regular text-text-weak">
                            {ui("Next send", "下次派发", "下次派發")}{" · "}
                            <time datetime={new Date(nextRun()).toISOString()}>{formatTime(nextRun(), schedule.timezone, scheduleLocale())}</time>
                            <Show when={!schedule.timezone}>{" · "}{ui("Browser time", "浏览器时间", "瀏覽器時間")}</Show>
                          </p>
                        )}
                      </Show>
                      <Show when={schedule.time.lastRun}>
                        {(lastRun) => (
                          <p class="text-12-regular text-text-weak">
                            {ui("Last send", "上次派发", "上次派發")}{" · "}
                            <time datetime={new Date(lastRun()).toISOString()}>{formatTime(lastRun(), schedule.timezone, scheduleLocale())}</time>
                            <Show when={!schedule.timezone}>{" · "}{ui("Browser time", "浏览器时间", "瀏覽器時間")}</Show>
                          </p>
                        )}
                      </Show>
                      <p class="whitespace-pre-wrap break-words text-12-regular text-text-weak">{schedule.prompt}</p>
                      <Show when={schedule.lastError}>
                        <p class="text-12-regular text-text-danger">
                          {schedule.lastError === "Scheduled prompt dispatch failed"
                            ? ui(
                                "The message could not be sent. You can retry when this session is idle.",
                                "这条消息派发失败。会话空闲后，可以重新派发。",
                                "這則訊息派發失敗。會話閒置後，可以重新派發。",
                              )
                            : schedule.lastError}
                        </p>
                      </Show>
                    </article>
                  )}
                </For>
                <Show when={state.sections.schedules.fresh && state.schedules.length === 0}>
                  <p class="text-12-regular text-text-weak">
                    {ui("No scheduled Prompts.", "当前没有计划 Prompt。", "目前沒有排程 Prompt。")}
                  </p>
                </Show>
              </div>
            </section>

            <SessionPersonalJobsControl sessionID={sessionID} disabled={blocked("identity")} />

            <section
              class="flex flex-col gap-3 border-t border-border-weak-base pt-5"
              aria-labelledby="operations-trigger-title"
            >
              <h2 id="operations-trigger-title" class="text-14-medium text-text-strong">
                {c().triggerTitle}
              </h2>
              <p class="text-12-regular text-text-weak">
                {ui(
                  "Local triggers use the plans in this session. HTTP profiles and credentials are configured on the host.",
                  "本地触发器使用本会话的计划。HTTP 配置和凭据由主机管理。",
                  "本機觸發器使用本會話的排程。HTTP 設定和憑據由主機管理。",
                )}
              </p>
              <div class="flex flex-wrap items-end gap-3">
                <label class="flex min-w-48 flex-1 flex-col gap-1 text-12-medium text-text-strong">
                  {ui("Host Profile", "Host Profile")}
                  <SelectV2
                    options={state.triggerProfiles}
                    current={state.triggerProfiles.find((profile) => profile.name === state.triggerProfile)}
                    value={(profile) => profile.name}
                    label={(profile) => `${profile.name} (${profile.kind})`}
                    onSelect={(profile) => profile && void refreshTriggers(profile.name)}
                    disabled={blocked("triggers")}
                  />
                </label>
                <Button size="small" variant="ghost" disabled={blocked("triggers")} onClick={() => void refreshTriggers()}>
                  {controlText("刷新")}
                </Button>
              </div>
              <Show when={state.triggerProfiles.find((profile) => profile.name === state.triggerProfile)}>
                {(profile) => (
                  <div class="rounded-md border border-border-weak-base p-3 text-11-regular text-text-weak">
                    {profile().kind === "local"
                      ? ui("Local durable scheduler", "本地持久化调度器", "本機持久化排程器")
                      : profile().baseUrl}{" "}
                    · timeout {profile().timeout}s
                    <Show when={profile().auth}>
                      {(auth) => (
                        <>
                          {" "}
                          · {auth().type} ·{" "}
                          {auth().configured
                            ? ui("credentials configured", "凭据已配置", "憑據已設定")
                            : ui("credentials missing", "缺少凭据", "缺少憑據")}
                        </>
                      )}
                    </Show>
                  </div>
                )}
              </Show>
              <Show when={state.triggerProfile === "local"}>
                <div class="flex flex-col gap-3" data-testid="local-trigger-plans">
                  <Button size="small" variant="secondary" class="self-start" onClick={focusScheduleEditor}>
                    {ui("Go to plan editor", "前往计划编辑器", "前往排程編輯器")}
                  </Button>
                  <For each={state.schedules}>
                    {(schedule) => (
                      <article class="flex flex-col gap-2 rounded-md border border-border-weak-base p-3">
                        <div class="min-w-0 break-words text-13-medium text-text-strong">{schedule.name}</div>
                        <div class="text-12-regular text-text-weak">
                          {scheduleStatus(schedule)}{" · "}{schedule.timezone ?? legacyTimezone()}
                        </div>
                        <Show when={schedule.enabled && schedule.status === "scheduled" && schedule.time.nextRun}>
                          {(next) => <p class="text-12-regular text-text-weak">
                            {ui("Next send", "下次派发", "下次派發")}{" · "}
                            <time datetime={new Date(next()).toISOString()}>{formatTime(next(), schedule.timezone, scheduleLocale())}</time>
                            <Show when={!schedule.timezone}>{" · "}{ui("Browser time", "浏览器时间", "瀏覽器時間")}</Show>
                          </p>}
                        </Show>
                        <div class="flex flex-wrap gap-2">
                          <Button size="small" variant="ghost" disabled={blocked("schedules")} onClick={() => void openSchedule(schedule, true)}>
                            {ui("Edit plan", "编辑计划", "編輯排程")}
                          </Button>
                          <Button
                            size="small" variant="secondary"
                            disabled={blocked("schedules") || state.active || !canRunScheduledPromptNow(schedule.status)}
                            onClick={() => void runSchedule(schedule)}
                          >
                            {ui("Run now…", "立即运行…", "立即執行…")}
                          </Button>
                        </div>
                      </article>
                    )}
                  </For>
                  <Show when={state.sections.schedules.fresh && state.schedules.length === 0}>
                    <p class="text-12-regular text-text-weak">
                      {ui("Create a plan to set up a local trigger.", "创建一个计划即可设置本地触发器。", "建立一個排程即可設定本機觸發器。")}
                    </p>
                  </Show>
                </div>
              </Show>
              <details open={state.triggerProfile !== "local"} class="rounded-md border border-border-weak-base p-3">
              <summary class="cursor-pointer text-12-medium text-text-strong">
                {ui("Advanced parameters (JSON)", "高级参数（JSON）", "進階參數（JSON）")}
              </summary>
              <div class="mt-3 flex flex-col gap-3">
              <Show when={state.triggerProfile === "local"}>
                <p class="text-12-regular text-text-weak">
                  {ui(
                    "Open a listed trigger before updating it. New triggers use the app's time zone unless you choose one.",
                    "更新前，请打开列表中的触发器。新建时未填时区，将使用当前应用的时区。",
                    "更新前，請開啟清單中的觸發器。新建時未填時區，將使用目前應用程式的時區。",
                  )}
                </p>
              </Show>
              <TextField
                label={state.triggerProfile === "local" ? ui("Trigger ID", "触发器 ID", "觸發器 ID") : ui(
                  "Trigger ID (required for update and run)",
                  "Trigger ID（更新和运行时必填）",
                  "Trigger ID（更新和執行時必填）",
                )}
                value={state.triggerID}
                onChange={(value) => setState({ triggerID: value, triggerRevision: undefined })}
                placeholder={ui(
                  "Select an item below or paste its Provider ID",
                  "选择下方项目或粘贴其 Provider ID",
                  "選擇下方項目或貼上其 Provider ID",
                )}
                disabled={blocked("triggers")}
              />
              <TextField
                label={ui(
                  "Create or update body (JSON object)",
                  "创建或更新 Body（JSON Object）",
                  "建立或更新 Body（JSON Object）",
                )}
                multiline
                value={state.triggerBody}
                onChange={(value) => setState("triggerBody", value)}
                disabled={blocked("triggers")}
              />
              <div class="flex flex-wrap gap-2">
                <Button
                  size="small"
                  variant="primary"
                  disabled={blocked("triggers") || !state.triggerBody.trim()}
                  onClick={createTrigger}
                >
                  {ui("Create", "创建", "建立")}
                </Button>
                <Button
                  size="small"
                  variant="secondary"
                  disabled={blocked("triggers") || !state.triggerID.trim() || !state.triggerBody.trim() ||
                    (state.triggerProfile === "local" && state.triggerRevision === undefined)}
                  onClick={updateTrigger}
                >
                  {ui("Update", "更新")}
                </Button>
                <Show when={state.triggerProfile !== "local"}><Button
                  size="small"
                  variant="secondary"
                  disabled={blocked("triggers") || !state.triggerID.trim()}
                  onClick={runTrigger}
                >
                  {ui("Run now…", "立即运行…", "立即執行…")}
                </Button></Show>
              </div>
              <div class="flex flex-col gap-2">
                <For each={state.triggerProfile === "local" ? state.schedules : state.triggerItems}>
                  {(item) => (
                    <article class="flex flex-col gap-2 rounded-md border border-border-weak-base p-3">
                      <div class="flex flex-wrap items-center justify-between gap-3">
                        <div class="text-12-medium text-text-strong">
                          {typeof item.name === "string"
                            ? item.name
                            : typeof item.id === "string"
                              ? item.id
                              : ui("Provider Trigger", "Provider Trigger")}
                        </div>
                        <Show when={typeof item.id === "string" ? item.id : undefined}>
                          {(id) => (
                            <Button
                              size="small"
                              variant="ghost"
                              disabled={blocked("triggers")}
                              onClick={() => void openTrigger(id())}
                            >
                              {language.t("common.open")}
                            </Button>
                          )}
                        </Show>
                      </div>
                      <pre class="max-h-40 overflow-auto whitespace-pre-wrap break-all text-11-regular text-text-weak">
                        {JSON.stringify(item, null, 2)}
                      </pre>
                    </article>
                  )}
                </For>
                <Show when={state.sections.triggers.fresh && (state.triggerProfile === "local" ? state.schedules : state.triggerItems).length === 0}>
                  <p class="text-12-regular text-text-weak">
                    {ui(
                      "This Profile returned no Triggers.",
                      "此 Profile 未返回 Trigger。",
                      "此 Profile 未傳回 Trigger。",
                    )}
                  </p>
                </Show>
              </div>
              </div>
              </details>
            </section>

            <section
              class="flex flex-col gap-3 border-t border-border-weak-base pt-5"
              aria-labelledby="operations-wait-title"
            >
              <div class="flex flex-wrap items-center justify-between gap-3">
                <h2 id="operations-wait-title" class="text-14-medium text-text-strong">
                  {c().waitTitle}
                </h2>
                <Button size="small" variant="ghost" disabled={blocked("wait")} onClick={() => void refreshWait()}>
                  {controlText("刷新")}
                </Button>
              </div>
              <p class="text-12-regular text-text-weak">
                {ui(
                  "The current run can pause for a limited time. Refresh to check its progress, or wake it to continue.",
                  "当前运行可以暂停一段时间。点「刷新」查看进度，也可以立即唤醒它继续。",
                  "目前的執行可以暫停一段時間。點「重新整理」查看進度，也可以立即喚醒它繼續。",
                )}
              </p>
              <Show
                when={state.activeWait}
                fallback={
                  <Show when={state.sections.wait.fresh}>
                    <p class="text-12-regular text-text-weak">
                      {ui("No active cooperative Wait.", "当前没有活动的协作 Wait。", "目前沒有活動中的協作 Wait。")}
                    </p>
                  </Show>
                }
              >
                {(activeWait) => (
                  <article class="flex flex-col gap-3 rounded-md border border-border-warning p-3">
                    <div>
                      <div class="text-13-medium text-text-strong">
                        {activeWait().reason || ui("Active Wait", "活动 Wait", "活動 Wait")}
                      </div>
                      <div class="text-11-regular text-text-weak">
                        {ui(
                          `${activeWait().elapsedSeconds.toFixed(1)}s elapsed · ${activeWait().remainingSeconds.toFixed(1)}s remaining · ${activeWait().checkInCount} checks`,
                          `已等待 ${activeWait().elapsedSeconds.toFixed(1)} 秒 · 剩余 ${activeWait().remainingSeconds.toFixed(1)} 秒 · 已检查 ${activeWait().checkInCount} 次`,
                          `已等待 ${activeWait().elapsedSeconds.toFixed(1)} 秒 · 剩餘 ${activeWait().remainingSeconds.toFixed(1)} 秒 · 已檢查 ${activeWait().checkInCount} 次`,
                        )}
                      </div>
                    </div>
                    <div>
                      <Button
                        size="small" variant="secondary"
                        disabled={blocked("wait") || state.requestedWakeID === activeWait().waitID}
                        onClick={wakeWait}
                      >
                        {state.requestedWakeID === activeWait().waitID
                          ? ui("Wake requested", "已请求唤醒", "已要求喚醒")
                          : ui("Wake now…", "立即唤醒…", "立即喚醒…")}
                      </Button>
                    </div>
                  </article>
                )}
              </Show>
              <Show when={state.sessionLocation}>
                {(location) => <SessionWaitSourcesPanel api={scopedAPI} sessionID={sessionID} location={{ directory: location().directory, workspace: location().workspaceID }} />}
              </Show>
            </section>
          </Show>

          <Show when={props.value === "session-team"}>
            <section
              class="flex flex-col gap-3 border-t border-border-weak-base pt-5"
              aria-labelledby="operations-team-title"
              data-testid="session-team-control"
            >
              <h2 id="operations-team-title" class="text-14-medium text-text-strong">
                {c().teamTitle}
              </h2>
              <p class="text-12-regular text-text-weak">{c().teamDescription}</p>
              <Show when={props.onOpenDelegations}>
                <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
                  <Button
                    size="small"
                    variant="secondary"
                    disabled={!state.sections.identity.fresh || !state.sessionLocation?.directory}
                    onClick={() => {
                      const location = state.sessionLocation
                      if (!scope.live() || !state.sections.identity.fresh || !location?.directory) return
                      props.onOpenDelegations?.({ directory: location.directory, workspace: location.workspaceID })
                    }}
                  >{ui("View delegated results", "查看委派结果", "查看委派結果")}</Button>
                  <span class="text-11-regular text-text-weak">
                    {ui(
                      "Personal Workspace lists the recorded results and links to the child conversations.",
                      "个人工作区可查看结果回执，并打开子会话。",
                      "個人工作區可查看結果回執，並開啟子會話。",
                    )}
                  </span>
                </div>
              </Show>
              <div class="rounded-md border border-border-warning bg-background-weak p-3 text-11-regular leading-5 text-text-weak">
                {ui(
                  "Use a team only when work can be divided into clear roles. A single Agent is simpler and usually cheaper for small tasks; current multi-agent evidence does not justify enabling teams just for speed.",
                  "只在任务能拆成明确角色时使用团队。小任务使用单个代理更简单、通常也更省成本；当前多代理证据不足以支持仅为提速而启用团队。",
                  "只在任務能拆成明確角色時使用團隊。小任務使用單一代理更簡單、通常也更省成本；目前多代理證據不足以支持只為提速而啟用團隊。",
                )}
              </div>
              <Show
                when={state.team}
                fallback={
                  <>
                    <div class="session-settings-fields">
                      <TextField
                        label={ui("Team name (required)", "团队名称（必填）", "團隊名稱（必填）")}
                        value={state.teamName}
                        onChange={(value) => setState("teamName", value)}
                        placeholder={ui("Implementation review team", "功能审查团队", "功能審查團隊")}
                        disabled={blocked("team")}
                      />
                      <TextField
                        label={ui("Collaboration goal", "协作目标", "協作目標")}
                        value={state.teamDescription}
                        onChange={(value) => setState("teamDescription", value)}
                        placeholder={ui(
                          "Review implementation, tests, and user experience",
                          "分别检查实现、测试和用户体验",
                          "分別檢查實作、測試與使用者體驗",
                        )}
                        disabled={blocked("team")}
                      />
                    </div>
                    <div>
                      <Button
                        size="small"
                        variant="primary"
                        disabled={blocked("team") || !state.teamName.trim()}
                        onClick={createTeam}
                      >
                        {ui("Create collaboration team", "创建协作团队", "建立協作團隊")}
                      </Button>
                    </div>
                  </>
                }
              >
                {(team) => (
                  <>
                    <div class="rounded-md border border-border-weak-base p-3">
                      <div class="text-13-medium text-text-strong">{team().name}</div>
                      <p class="text-12-regular text-text-weak">
                        {team().description || ui("No collaboration goal provided.", "未填写协作目标。", "未填寫協作目標。")}
                      </p>
                      <div class="text-11-regular text-text-weak">
                        {team().memberCount}/8 {ui("members", "名成员", "名成員")} · {team().messageCount}/500 {ui("saved messages", "条已保存消息", "則已儲存訊息")}
                      </div>
                    </div>
                    <div class="session-settings-fields">
                      <TextField
                        label={ui("Member name", "成员名称", "成員名稱")}
                        value={state.teamMemberName}
                        onChange={(value) => setState("teamMemberName", value)}
                          placeholder={ui("reviewer", "审查员", "審查員")}
                        disabled={blocked("team") || team().memberCount >= 8}
                      />
                      <label class="flex flex-col gap-1 text-12-medium text-text-strong">
                        {ui("Subagent configuration", "子代理配置", "子代理設定")}
                        <SelectV2
                          placeholder={ui("Subagent…", "选择子代理…", "選擇子代理…")}
                          options={subagentNames()}
                          current={subagentNames().find((name) => name === state.teamAgentID)}
                          onSelect={(name) => setState("teamAgentID", name ?? "")}
                          disabled={blocked("team") || team().memberCount >= 8 || !subagentNames().length}
                        />
                      </label>
                    </div>
                    <Show when={!props.sync || !subagentNames().length}>
                      <p class="text-11-regular text-text-warning">
                        {props.sync
                          ? c().noSubagent
                          : ui(
                              "Open these controls from the active session to load subagents.",
                              "请从当前会话打开此控制页以加载子代理。",
                              "請從目前工作階段開啟此控制頁以載入子代理。",
                            )}
                      </p>
                    </Show>
                    <div>
                      <Button
                        size="small"
                        variant="secondary"
                        disabled={
                          blocked("team") ||
                          team().memberCount >= 8 ||
                          !props.sync ||
                          !state.teamMemberName.trim() ||
                          !subagentNames().includes(state.teamAgentID)
                        }
                        onClick={addTeamMember}
                      >
                        {ui("Add member", "添加成员", "新增成員")}
                      </Button>
                    </div>
                    <div class="flex flex-col gap-2">
                      <For each={team().members.filter((member) => member.name !== "lead")}>
                        {(member) => (
                          <article class="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border-weak-base p-3">
                            <div>
                              <div class="text-13-medium text-text-strong">{member.name}</div>
                              <div class="text-11-regular text-text-weak">
                                {ui("Subagent", "子代理", "子代理")} {member.agentID} · {member.status === "active" ? ui("Active", "工作中", "工作中") : member.status === "shutdown_requested" ? ui("Waiting for shutdown approval", "等待成员批准停止", "等待成員核准停止") : ui("Stopped", "已停止", "已停止")}
                              </div>
                            </div>
                            <div class="flex flex-wrap gap-2">
                              <Show when={member.status === "active"}>
                                <Button
                                  size="small"
                                  variant="ghost"
                                  disabled={blocked("team")}
                                  onClick={() => requestMemberShutdown(member)}
                                >
                                  {ui("Request shutdown…", "请求停止…", "要求停止…")}
                                </Button>
                              </Show>
                              <Show when={member.status === "stopped"}>
                                <Button
                                  size="small"
                                  variant="ghost"
                                  disabled={blocked("team")}
                                  onClick={() => removeTeamMember(member)}
                                >
                                  {ui("Remove…", "移除…")}
                                </Button>
                              </Show>
                            </div>
                          </article>
                        )}
                      </For>
                    </div>
                    <Show when={team().memberCount > 0}>
                      <div class="flex flex-col gap-3 rounded-md border border-border-weak-base p-3">
                        <label class="flex flex-col gap-1 text-12-medium text-text-strong">
                          {ui("Recipient", "接收者", "接收者")}
                          <Show when={team().id} keyed>
                            {(teamID) => (
                              <SelectV2
                                options={[
                                  "*",
                                  ...team()
                                    .members.filter((member) => member.name !== "lead" && member.status !== "stopped")
                                    .map((member) => member.name),
                                ]}
                                current={state.teamRecipient}
                                placeholder={ui("Choose a recipient for this team", "请选择当前团队的接收者", "請選擇目前團隊的接收者")}
                                label={(recipient) =>
                                  recipient === "*" ? ui("All active members", "所有活动成员", "所有活動成員") : recipient
                                }
                                onSelect={(recipient) => {
                                  if (state.team?.id === teamID)
                                    setState("teamRecipient", recipient ?? (state.teamRecipient ? "*" : undefined))
                                }}
                                disabled={blocked("team")}
                              />
                            )}
                          </Show>
                        </label>
                        <TextField
                          label={ui("Message", "消息", "訊息")}
                          multiline
                          value={state.teamMessage}
                          onChange={(value) => setState("teamMessage", value)}
                          placeholder={ui(
                            "Share a bounded request or result.",
                            "共享边界明确的请求或结果。",
                            "分享邊界明確的要求或結果。",
                          )}
                          disabled={blocked("team")}
                        />
                        <div>
                          <Button
                            size="small"
                            variant="secondary"
                            disabled={blocked("team") || !state.teamRecipient || !state.teamMessage.trim()}
                            onClick={sendTeamMessage}
                          >
                            {ui("Send", "发送", "傳送")}
                          </Button>
                        </div>
                      </div>
                    </Show>
                    <div class="flex items-center justify-between gap-3">
                      <h3 class="text-12-medium text-text-strong">{c().leadInbox}</h3>
                      <Button size="small" variant="ghost" disabled={state.saving || state.sections.team.loading}
                        onClick={() => {
                          if (state.saving || state.sections.team.loading) return
                          void refreshSection("team")
                        }}>
                        {controlText("刷新")}
                      </Button>
                    </div>
                    <div class="flex flex-col gap-2">
                      <For each={state.teamMessages}>
                        {(message) => (
                          <article class="rounded-md border border-border-weak-base p-3">
                            <div class="text-11-regular text-text-weak">
                              #{message.sequence} · {message.sender} · {message.kind}
                            </div>
                            <div class="text-12-medium text-text-strong">{message.summary}</div>
                            <p class="whitespace-pre-wrap break-words text-12-regular text-text-weak">
                              {message.message}
                            </p>
                          </article>
                        )}
                      </For>
                      <Show when={state.sections.team.fresh && state.teamMessages.length === 0}>
                        <p class="text-12-regular text-text-weak">
                          {ui(
                            "No messages addressed to the main agent.",
                            "当前没有发给主代理的消息。",
                            "目前沒有傳給主代理的訊息。",
                          )}
                        </p>
                      </Show>
                    </div>
                    <div>
                      <Button
                        size="small"
                        variant="ghost"
                        disabled={
                          blocked("team") ||
                          team().members.some((member) => member.name !== "lead" && member.status !== "stopped")
                        }
                        onClick={deleteTeam}
                      >
                        {ui("Delete team…", "删除团队…", "刪除團隊…")}
                      </Button>
                    </div>
                  </>
                )}
              </Show>
            </section>
          </Show>

          <Show when={props.value === "session-goal-task"}>
            <section
              id="operations-task-editor"
              class="flex flex-col gap-3 border-t border-border-weak-base pt-5"
              aria-labelledby="operations-task-title"
            >
              <div class="flex flex-wrap items-center justify-between gap-3">
                <h2 id="operations-task-title" class="text-14-medium text-text-strong">
                  {c().taskTitle}
                </h2>
                <Button
                  size="small"
                  variant="ghost"
                  disabled={blocked("tasks") || clearableTasks().length === 0}
                  onClick={clearTerminalTasks}
                >
                  {ui("Clear terminal Tasks…", "清理已结束任务…", "清理已結束任務…")}
                </Button>
              </div>
              <Show when={taskEditMissing()}>
                <p class="text-12-regular text-text-weak" role="status">{ui(
                  "This task is no longer listed. Your draft is still here.",
                  "此任务已不在列表中。你的草稿仍在。",
                  "此任務已不在清單中。你的草稿仍在。",
                )}</p>
              </Show>
              <p class="text-12-regular text-text-weak">{c().taskDescription}</p>
              <Show when={state.sections.tasks.fresh && retainedTaskPrerequisites().size > 0}>
                <p class="text-12-regular text-text-warning">
                  {ui(
                    `Cleanup keeps ${retainedTaskPrerequisites().size} cancelled prerequisite(s) used by active tasks.`,
                    `清理会保留 ${retainedTaskPrerequisites().size} 条仍被活动任务依赖的已取消任务。`,
                    `清理會保留 ${retainedTaskPrerequisites().size} 條仍被活動任務依賴的已取消任務。`,
                  )}
                </p>
              </Show>
              <div class="session-settings-fields">
                <TextField
                  label={ui("Task title", "任务标题", "任務標題")}
                  value={state.taskTitle}
                  onChange={(value) => setState("taskTitle", value)}
                  placeholder={ui("Implement authentication", "实现身份认证", "實作身分驗證")}
                  disabled={blocked("tasks")}
                />
                <TextField
                  label={ui("Claim owner", "领取者")}
                  value={state.taskOwner}
                  onChange={(value) => setState("taskOwner", value)}
                  placeholder="worker-1"
                  disabled={blocked("tasks")}
                />
              </div>
              <TextField
                label={ui("Description", "描述")}
                multiline
                value={state.taskDescription}
                onChange={(value) => setState("taskDescription", value)}
                placeholder={ui(
                  "Acceptance criteria and implementation notes.",
                  "验收标准与实现说明。",
                  "驗收標準與實作說明。",
                )}
                disabled={blocked("tasks")}
              />
              <Show when={availableTaskBlockers().length}>
                <fieldset class="flex flex-col gap-2">
                  <legend class="mb-1 text-12-medium text-text-strong">
                    {ui("Blocked by existing Tasks (optional)", "前置任务（可选）", "前置任務（選填）")}
                  </legend>
                  <For each={availableTaskBlockers()}>
                    {(task) => (
                      <Checkbox
                        checked={state.taskBlockers.includes(task.id)}
                        onChange={(checked) => toggleTaskBlocker(task.id, checked)}
                        disabled={blocked("tasks")}
                      >
                        {task.title}
                      </Checkbox>
                    )}
                  </For>
                </fieldset>
              </Show>
              <div class="flex flex-wrap gap-2">
                <Show
                  when={state.taskEdit}
                  fallback={
                    <Button
                      type="button"
                      size="small"
                      variant="primary"
                      disabled={blocked("tasks") || !state.taskTitle.trim()}
                      onClick={createTask}
                    >
                      {ui("Create Task", "创建任务", "建立任務")}
                    </Button>
                  }
                >
                  <Button
                    type="button"
                    size="small"
                    variant="primary"
                    disabled={blocked("tasks") || !state.taskTitle.trim() || taskEditMissing()}
                    onClick={updateTask}
                  >
                    {ui("Save Task", "保存任务", "儲存任務")}
                  </Button>
                  <Button type="button" size="small" variant="ghost" disabled={blocked("tasks")} onClick={cancelTaskEdit}>
                    {language.t("common.cancel")}
                  </Button>
                </Show>
              </div>
              <div class="flex flex-col gap-2">
                <For each={state.tasks}>
                  {(task) => (
                    <article class="flex flex-col gap-2 rounded-md border border-border-weak-base p-3">
                      <div class="flex flex-wrap items-start justify-between gap-3">
                        <div class="min-w-0">
                          <div class="text-13-medium text-text-strong">{task.title}</div>
                          <div class="text-11-regular text-text-weak">
                            {taskStatus(task.status)} · {ui("revision", "版本", "版本")} {task.revision}
                            <Show when={task.owner}>
                              {" "}
                              · {ui("owner", "领取者", "領取者")} {task.owner}
                            </Show>
                            <Show when={task.unresolvedBlockers > 0}>
                              {" "}
                              · {task.unresolvedBlockers}{" "}
                              {ui("unresolved blocker(s)", "个前置任务未完成", "個前置任務未完成")}
                            </Show>
                          </div>
                        </div>
                        <div class="flex flex-wrap gap-2">
                          <Button
                            type="button"
                            size="small"
                            variant="ghost"
                            disabled={blocked("tasks") || state.taskEdit?.id === task.id}
                            onClick={() => editTask(task)}
                          >
                            {language.t("common.edit")}
                          </Button>
                          <Show when={task.status === "pending"}>
                            <Button
                              size="small"
                              variant="secondary"
                              disabled={blocked("tasks") || task.unresolvedBlockers > 0 || !state.taskOwner.trim()}
                              onClick={() => claimTask(task)}
                            >
                              {ui("Claim", "领取")}
                            </Button>
                          </Show>
                          <Show when={task.status === "in_progress"}>
                            <Button
                              size="small"
                              variant="ghost"
                              disabled={blocked("tasks")}
                              onClick={() => releaseTask(task)}
                            >
                              {ui("Release", "释放")}
                            </Button>
                          </Show>
                          <Show when={task.status === "pending" || task.status === "in_progress"}>
                            <Button
                              size="small"
                              variant="secondary"
                              disabled={blocked("tasks")}
                              onClick={() => completeTask(task)}
                            >
                              {ui("Complete", "完成")}
                            </Button>
                            <Button
                              size="small"
                              variant="ghost"
                              disabled={blocked("tasks")}
                              onClick={() => cancelTask(task)}
                            >
                              {language.t("common.cancel")}…
                            </Button>
                          </Show>
                          <Button size="small" variant="ghost" disabled={blocked("tasks")} onClick={() => deleteTask(task)}>
                            {language.t("common.delete")}…
                          </Button>
                        </div>
                      </div>
                      <Show when={task.description}>
                        <p class="whitespace-pre-wrap break-words text-12-regular text-text-weak">{task.description}</p>
                      </Show>
                      <Show when={task.blockedBy.length > 0}>
                        <p class="break-words text-11-regular text-text-weak">
                          {ui("Prerequisites", "前置任务", "前置任務")} ·{" "}
                          {task.blockedBy
                            .map((id) => {
                              const prerequisite = state.tasks.find((candidate) => candidate.id === id)
                              return prerequisite ? `${prerequisite.title} (${taskStatus(prerequisite.status)})` : id
                            })
                            .join(", ")}
                        </p>
                      </Show>
                    </article>
                  )}
                </For>
                <Show when={state.sections.tasks.fresh && state.tasks.length === 0}>
                  <p class="text-12-regular text-text-weak">
                    {ui("No durable Tasks.", "当前没有持久任务。", "目前沒有持久任務。")}
                  </p>
                </Show>
              </div>
            </section>
          </Show>

          <Show when={props.value === "session-checkpoint"}>
            <section
              class="flex flex-col gap-3 border-t border-border-weak-base pt-5"
              aria-labelledby="operations-checkpoint-title"
            >
              <h2 id="operations-checkpoint-title" class="text-14-medium text-text-strong">
                {c().checkpointTitle}
              </h2>
              <p class="text-12-regular text-text-weak">
                {ui(
                  "Save a checkpoint before changing direction. The preview shows which conversation messages and pending inputs the rewind affects.",
                  "改变对话方向前，可以先创建检查点。回退前可查看哪些对话消息会归档，哪些待处理输入会被移除或保留。",
                  "改變對話方向前，可以先建立檢查點。回退前可查看哪些對話訊息會封存，哪些待處理輸入會被移除或保留。",
                )}
              </p>
              <div class="flex items-end gap-2">
                <div class="min-w-0 flex-1">
                  <TextField
                    label={ui("Checkpoint label", "检查点标签", "檢查點標籤")}
                    value={state.checkpointLabel}
                    onChange={(value) => setState("checkpointLabel", value)}
                    placeholder={ui("Before experiment", "实验前", "實驗前")}
                    disabled={blocked("checkpoints") || state.active}
                  />
                </div>
                <Button
                  size="small"
                  variant="secondary"
                  disabled={blocked("checkpoints") || state.active || !state.checkpointLabel.trim()}
                  onClick={createCheckpoint}
                >
                  {ui("Create", "创建", "建立")}
                </Button>
              </div>
              <div class="flex flex-col gap-2">
                <For each={state.checkpoints}>
                  {(checkpoint) => (
                    <article class="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border-weak-base p-3">
                      <div class="min-w-0">
                        <div class="wrap-anywhere text-13-medium text-text-strong">{checkpoint.label}</div>
                        <div class="text-11-regular text-text-weak">
                          {ui("Sequence", "序号", "序號")} {checkpoint.sequence} · {formatTime(checkpoint.time.created)}
                        </div>
                      </div>
                      <Button
                        size="small"
                        variant="ghost"
                        disabled={blocked("checkpoints") || state.active || !props.sync}
                        onClick={() => void previewRewind(checkpoint)}
                      >
                        {ui("Preview Rewind", "预览回退", "預覽回退")}
                      </Button>
                    </article>
                  )}
                </For>
              </div>
              <Show when={state.sections.checkpoints.fresh && state.checkpoints.length === 0}>
                <p role="status" class="arforge-management-empty">
                  {ui("No checkpoints yet. Create one before your next change.", "暂无检查点。可在下次变更前创建。", "暫無檢查點。可在下次變更前建立。")}
                </p>
              </Show>
              <Show when={!props.sync}>
                <div class="arforge-management-empty flex flex-wrap items-center gap-3">
                  <p class="min-w-0 flex-1">
                    {ui(
                      "In the source session, choose Session control center and then Checkpoints and rewind.",
                      "在来源会话顶部打开「会话控制中心」，再选择「检查点与对话回退」。",
                      "在來源會話頂部開啟「會話控制中心」，再選擇「檢查點與對話回退」。",
                    )}
                  </p>
                  <Show when={props.onReturnToSourceSession}>
                    <Button size="small" variant="secondary" onClick={props.onReturnToSourceSession}>
                      {ui("Return to source session", "返回来源会话", "返回來源會話")}
                    </Button>
                  </Show>
                </div>
              </Show>
              <Show when={state.preview}>
                {(preview) => (
                  <div
                    class="flex flex-col gap-3 rounded-md border border-border-warning p-3"
                    data-testid="rewind-preview"
                  >
                    <h3
                      class="wrap-anywhere text-13-medium text-text-strong"
                      tabIndex={-1}
                      ref={(heading) => queueMicrotask(() => {
                        if (scope.live() && heading.isConnected) heading.focus()
                      })}
                    >
                      {ui(
                        `Rewind to “${preview().checkpoint.label}”`,
                        `回退到「${preview().checkpoint.label}」`,
                        `回退至「${preview().checkpoint.label}」`,
                      )}
                    </h3>
                    <dl class="grid grid-cols-[repeat(auto-fit,minmax(min(100%,9rem),1fr))] gap-2">
                      <For each={rewindImpact(preview())}>
                        {(item) => (
                          <div class="rounded-md border border-border-weak-base p-2">
                            <dt class="text-12-regular text-text-weak">{item.label}</dt>
                            <dd class="text-14-medium text-text-strong" data-rewind-count>{item.count}</dd>
                          </div>
                        )}
                      </For>
                    </dl>
                    <Show when={preview().affectedPendingInputs === undefined}>
                      <p class="text-12-regular text-text-weak">
                        {ui(
                          "This server can remove pending inputs beyond the checkpoint. It does not report the number affected.",
                          "当前服务器会移除超出检查点范围的待处理输入，未提供具体数量。",
                          "目前的伺服器會移除超出檢查點範圍的待處理輸入，未提供具體數量。",
                        )}
                      </p>
                    </Show>
                    <p class="text-12-regular text-text-weak">
                      {c().checkpointDescription}
                    </p>
                    <div class="flex flex-wrap gap-2">
                      <Button
                        size="small"
                        variant="primary"
                        disabled={blocked("checkpoints") || state.active || !props.sync}
                        onClick={applyRewind}
                      >
                        {ui("Confirm conversation Rewind…", "确认对话回退…", "確認對話回退…")}
                      </Button>
                      <Button
                        size="small"
                        variant="ghost"
                        disabled={state.pendingRewind ? state.saving || state.sections.checkpoints.loading : blocked("checkpoints")}
                        onClick={() => {
                          const pending = state.pendingRewind
                          setState({ preview: undefined, pendingRewind: undefined })
                          if (!pending) return
                          setState("error", "")
                          if (props.sync) rewindRecovery.require(props.sync().session.history.rewindAcknowledged(sessionID))
                          void retrySection("checkpoints")
                        }}
                      >
                        {state.pendingRewind ? ui("Dismiss and refresh", "关闭并刷新", "關閉並重新整理") : language.t("common.cancel")}
                      </Button>
                    </div>
                  </div>
                )}
              </Show>
            </section>
          </Show>
        </Show>
      </div>
    </TabsV2.Content>
  )
}

function publicError(error: unknown) {
  if (error instanceof Error) return error.message
  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string")
    return error.message
  return "The operation failed. Refresh and try again."
}

function isScheduleTimeError(error: unknown) {
  return isInvalidRequestError(error) && (error.field === "cron" || error.field === "timezone")
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function triggerItemsFrom(value: unknown): TriggerItem[] {
  if (Array.isArray(value)) return value.filter(isRecord)
  if (isRecord(value) && Array.isArray(value.items)) return value.items.filter(isRecord)
  return isRecord(value) ? [value] : []
}

function resultItem(value: unknown): TriggerItem | undefined {
  return isRecord(value) ? value : undefined
}

function simpleSchedule(cron: string) {
  const match = /^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5)$/.exec(cron)
  if (!match) return undefined
  const [, minute, hour, days] = match
  if (Number(minute) > 59 || Number(hour) > 23) return undefined
  return {
    at: `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`,
    mode: days === "*" ? "daily" as const : "weekdays" as const,
  }
}

function simpleCron(at: string, mode: "daily" | "weekdays") {
  if (!at) return ""
  const [hour, minute] = at.split(":").map(Number)
  return `${minute} ${hour} * * ${mode === "daily" ? "*" : "1-5"}`
}

function formatTime(value: string | number | Date, timeZone?: string, locale?: string, seconds = true) {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return String(value)
  if (!locale) return date.toLocaleString()
  try {
    return date.toLocaleString(locale, { dateStyle: "medium", timeStyle: seconds ? "medium" : "short", timeZone })
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
    return date.toISOString()
  }
}
