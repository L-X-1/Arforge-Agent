import { bindManagementApi, createManagementScope, loadManagementPartition } from "@/components/settings-v2/management-async"
import { For, Show, createEffect, createUniqueId, on, onCleanup } from "solid-js"
import { ManagementStatus } from "@/components/settings-v2/management-status"
import { managementCopy } from "@/components/settings-v2/management-state"
import "@/components/settings-v2/management-review.css"
import { ButtonV2 } from "@arforge-ai/ui/v2/button-v2"
import { SelectV2 } from "@arforge-ai/ui/v2/select-v2"
import { TextareaV2 } from "@arforge-ai/ui/v2/textarea-v2"
import { Feedback } from "@arforge-ai/schema/feedback"
import { useLanguage } from "@/context/language"
import type { OperationsApi } from "@/utils/server"
import { createStore } from "solid-js/store"
import { sessionFeedbackCategories, useSessionOperationsText } from "./session-operations-text"
import "./session-settings.css"

type SessionLocation = Awaited<ReturnType<OperationsApi["sessions"]["get"]>>["location"]
type FeedbackHistory = Awaited<ReturnType<OperationsApi["feedback"]["list"]>>
const historyPageSize = 10

export function SessionFeedbackControl(props: {
  api: () => OperationsApi
  sessionID: string
  location: SessionLocation | undefined
  disabled?: boolean
  visible?: boolean
}) {
  const language = useLanguage()
  const c = useSessionOperationsText()
  const ui = (en: string, zh: string, zht: string) => language.locale() === "zh" ? zh : language.locale() === "zht" ? zht : en
  const messageID = createUniqueId()
  const historyID = createUniqueId()
  const [state, setState] = createStore({
    category: "experience" as Feedback.Category,
    rating: 5,
    message: "",
    saving: false,
    error: undefined as unknown,
    notice: "",
    history: [] as FeedbackHistory["items"],
    nextBefore: undefined as FeedbackHistory["nextBefore"],
    historyRead: false,
    historyLoading: false,
    historyError: undefined as unknown,
  })
  const source = props.api()
  const sessionID = props.sessionID
  const scope = createManagementScope(source, sessionID, () => ({ source: props.api(), sessionID: props.sessionID }))
  onCleanup(scope.dispose)
  const api = bindManagementApi(source, scope)
  let attempt: { payload: string; id: Feedback.ID } | undefined
  const available = () => scope.live() && !!props.location?.directory && props.visible !== false
  const blocked = () => !available() || !!props.disabled || state.saving
  const readHistory = async (before?: FeedbackHistory["nextBefore"]) => {
    const location = props.location
    if (!location || !available()) return
    await loadManagementPartition(scope, "feedback-history", () => api.feedback.list({
      location: { directory: location.directory, workspace: location.workspaceID },
      sessionID,
      limit: historyPageSize,
      before,
    }), {
      start: () => setState({ historyLoading: true, historyError: undefined }),
      commit: (page) => {
        const previous = before ? state.history : []
        const seen = new Set(previous.map((entry) => entry.id))
        setState({
          history: [...previous, ...page.items.filter((entry) => !seen.has(entry.id))],
          nextBefore: page.nextBefore,
          historyRead: true,
        })
      },
      fail: (historyError) => setState({ historyError }),
      finish: () => setState({ historyLoading: false }),
    })
  }
  createEffect(on([() => props.visible, () => props.location?.directory, () => props.location?.workspaceID], () => {
    scope.next("feedback-history")
    setState({ history: [], nextBefore: undefined, historyRead: false, historyLoading: false, historyError: undefined })
    if (available()) void readHistory()
  }))
  const submit = async () => {
    const location = props.location
    const message = state.message.trim()
    if (blocked() || !location || !message) return
    const input = {
      location: { directory: location.directory, workspace: location.workspaceID },
      category: state.category,
      rating: state.rating,
      message,
      sessionID,
    }
    const payload = JSON.stringify(input)
    if (attempt?.payload !== payload) attempt = { payload, id: Feedback.ID.create() }
    setState({ saving: true, error: "", notice: "" })
    try {
      const result = await api.feedback.submit({ ...input, requestID: attempt.id })
      attempt = undefined
      setState({ message: "", notice: managementCopy(language.locale()).saved })
      if (available() && location.directory === props.location?.directory && location.workspaceID === props.location?.workspaceID) {
        setState("history", (items) => [result.feedback, ...items.filter((entry) => entry.id !== result.feedback.id)])
        void readHistory()
      }
    } catch (error) {
      if (scope.live()) setState("error", error)
    } finally {
      if (scope.live()) setState("saving", false)
    }
  }
  return (
    <Show when={props.visible !== false}>
      <section
        class="session-feedback-form flex flex-col gap-3 border-t border-border-weak-base pt-5"
        aria-labelledby="operations-feedback-title"
        data-testid="session-feedback-control"
        aria-busy={state.saving}
      >
        <h2 id="operations-feedback-title" class="text-14-medium text-text-strong">
          {c().feedbackTitle}
        </h2>
        <p class="text-12-regular text-text-weak">{c().feedbackDescription}</p>
        <div class="session-settings-fields">
          <fieldset class="flex min-w-0 flex-col gap-1">
            <legend class="text-12-regular text-text-weak">{c().category}</legend>
            <SelectV2
              disabled={blocked()}
              appearance="large"
              options={["bug", "feature", "experience", "other"] as const}
              label={(value) => sessionFeedbackCategories[language.locale()][value]}
              current={state.category}
              onSelect={(value) => value && setState("category", value)}
            />
          </fieldset>
          <fieldset class="flex min-w-0 flex-col gap-1">
            <legend class="text-12-regular text-text-weak">{c().rating}</legend>
            <SelectV2
              disabled={blocked()}
              appearance="large"
              numeric
              options={[5, 4, 3, 2, 1]}
              current={state.rating}
              onSelect={(value) => value && setState("rating", value)}
            />
          </fieldset>
        </div>
        <div class="flex min-w-0 flex-col gap-2">
          <label for={messageID} class="text-12-regular text-text-weak">{c().feedbackMessage}</label>
          <TextareaV2
            id={messageID}
            disabled={blocked()}
            rows={4}
            maxLength={2_000}
            value={state.message}
            onInput={(event) => setState("message", event.currentTarget.value)}
          />
        </div>
        <div>
          <ButtonV2 size="small" variant="neutral" disabled={blocked() || !state.message.trim()} onClick={submit}>
            {state.saving ? language.t("common.saving") : language.t("common.submit")}
          </ButtonV2>
        </div>
        <ManagementStatus saving={state.saving} error={state.error} notice={state.notice} />
        <section class="flex flex-col gap-3 border-t border-border-weak-base pt-4" aria-labelledby={historyID} data-testid="session-feedback-history">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <h3 id={historyID} class="text-13-medium text-text-strong">
              {ui("Saved feedback in this session", "此会话已保存的反馈", "此會話已儲存的回饋")}
            </h3>
            <ButtonV2
              size="small"
              variant="ghost"
              aria-disabled={!available() || state.historyLoading}
              onClick={() => { if (!state.historyLoading) void readHistory() }}
            >
              {ui("Refresh history", "刷新记录", "重新整理紀錄")}
            </ButtonV2>
          </div>
          <div role="status" class="text-12-regular text-text-weak">
            <Show when={state.historyLoading}>{ui("Reading feedback…", "正在读取反馈…", "正在讀取回饋…")}</Show>
            <Show when={!state.historyLoading && !state.historyError && state.historyRead && !state.history.length}>
              {ui("No feedback saved in this session yet.", "此会话还没有保存的反馈。", "此會話還沒有儲存的回饋。")}
            </Show>
          </div>
          <Show when={state.historyError}>
            <p role="alert" class="text-12-regular text-text-danger">
              {state.history.length
                ? ui("Could not read the latest feedback. Showing previously confirmed records.", "无法读取最新反馈，当前显示上次确认的记录。", "無法讀取最新回饋，目前顯示上次確認的紀錄。")
                : ui("Could not read feedback. Refresh history to retry.", "无法读取反馈，请点击刷新记录重试。", "無法讀取回饋，請點擊重新整理紀錄重試。")}
            </p>
          </Show>
          <Show when={state.history.length}>
            <ul class="m-0 flex list-none flex-col gap-2 p-0">
              <For each={state.history}>{(entry) => {
                const created = new Date(entry.time.created)
                return (
                  <li class="min-w-0 rounded-md border border-border-weak-base px-3 py-2">
                    <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-12-regular text-text-weak">
                      <span>{sessionFeedbackCategories[language.locale()][entry.category]} · {entry.rating}/5</span>
                      <time datetime={created.toISOString()}>{created.toLocaleString(language.intl())}</time>
                    </div>
                    <p class="m-0 whitespace-pre-wrap break-words text-13-regular text-text-base">{entry.message}</p>
                  </li>
                )
              }}</For>
            </ul>
          </Show>
          <Show when={state.nextBefore}>
            {(before) => (
              <div>
                <ButtonV2 size="small" variant="ghost" aria-disabled={state.historyLoading}
                  onClick={() => { if (!state.historyLoading) void readHistory(before()) }}>
                  {ui("Load older feedback", "加载更早的反馈", "載入更早的回饋")}
                </ButtonV2>
              </div>
            )}
          </Show>
        </section>
      </section>
    </Show>
  )
}
