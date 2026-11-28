import { For, Show, createEffect, on, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { Button } from "@arforge-ai/ui/button"
import { isForbiddenError, isServiceUnavailableError, isSessionNotFoundError, isUnauthorizedError } from "@arforge-ai/client/promise"
import { useLanguage } from "@/context/language"
import { isTransientBootstrapReadError } from "@/context/global-sync/bootstrap-read"
import { managementErrorText } from "@/components/settings-v2/management-state"
import type { OperationsApi } from "@/utils/server"
import { createScopeRequestGuard } from "@/utils/scope-request"
import { readSessionHistory } from "@/pages/session/execution-run-history-model"
import { projectWaitSources, joinWaitChildren, type WaitChildGroup, type WaitSourceLocation } from "./session-wait-sources"

function readFailure(error: unknown) {
  const cause: unknown = error instanceof Error ? error.cause : undefined
  const status = cause && typeof cause === "object" && "status" in cause ? cause.status : undefined
  if (status === 401 || status === 403 || isUnauthorizedError(error) || isForbiddenError(error)) return "denied"
  if (status === 404 || isSessionNotFoundError(error)) return "missing"
  if (isServiceUnavailableError(error) || (typeof status === "number" && status >= 500 && status < 600) ||
    isTransientBootstrapReadError(error)) return "temporary"
  return "unavailable"
}

type ChildRead = { parentRunID: string; issue: "refreshing" | ReturnType<typeof readFailure> }

/** Read-only source preview. Decisions stay in the conversation and child-control owners. */
export function SessionWaitSourcesPanel(props: {
  api: OperationsApi
  sessionID: string
  location: WaitSourceLocation
}) {
  const language = useLanguage()
  const t = (en: string, zh: string, zht = zh) => language.locale() === "zh" ? zh : language.locale() === "zht" ? zht : en
  const [state, setState] = createStore({
    loading: false, refreshingSnapshot: false, error: "",
    data: undefined as ReturnType<typeof projectWaitSources> | undefined,
    groups: [] as WaitChildGroup[], childReads: [] as ChildRead[],
  })
  let disposed = false, controller: AbortController | undefined
  const scope = () => JSON.stringify([props.sessionID, props.location.directory, props.location.workspace ?? ""])
  const guard = createScopeRequestGuard(scope)
  onCleanup(() => { disposed = true; controller?.abort(); guard.invalidate() })
  const load = async (keepPrevious = false) => {
    controller?.abort()
    const active = controller = new AbortController()
    const signal = active.signal, request = guard.invalidate(), api = props.api
    const sessionID = props.sessionID, location = { ...props.location }
    const current = () => !disposed && !signal.aborted && guard.isCurrent(request) && props.api === api
    setState({ loading: true, refreshingSnapshot: keepPrevious, error: "",
      ...(keepPrevious ? {} : { data: undefined, groups: [], childReads: [] }) })
    const invalidSnapshot = () => new Error(t("Received an invalid source snapshot.", "收到的来源快照无效。", "收到的來源快照無效。"))
    const failed = (error: unknown) => {
      if (!current()) return
      const failure = readFailure(error)
      const fallback = t("Unable to refresh sources.", "暂时无法刷新来源。", "暫時無法重新整理來源。")
      if (failure === "temporary") {
        if (!state.error) setState("error", fallback)
        return
      }
      const message = failure === "denied"
        ? t("Access to these sources was denied.", "没有读取这些来源的权限。", "沒有讀取這些來源的權限。")
        : failure === "missing"
          ? t("These sources are no longer available.", "这些来源已不可用。", "這些來源已無法使用。")
          : managementErrorText(error, fallback) || fallback
      setState({ error: message, data: undefined, groups: [], childReads: [] })
      if (failure === "unavailable") return
      setState({ loading: false, refreshingSnapshot: false })
      active.abort()
    }
    try {
      const eventsRead = readSessionHistory(sessionID, async input => {
        const page = await api.sessions.history(input, { signal })
        if (!page || !Array.isArray(page.data) || typeof page.hasMore !== "boolean") throw invalidSnapshot()
        return page
      }, signal)
      const approvalsRead = api.permissions.list({ sessionID }, { signal }).then(requests => {
        if (!Array.isArray(requests) || requests.some(value => !value || typeof value.id !== "string" ||
          typeof value.sessionID !== "string" || typeof value.action !== "string" ||
          (value.source != null && (typeof value.source.messageID !== "string" || typeof value.source.callID !== "string")))) {
          throw invalidSnapshot()
        }
        return requests
      })
      // Observe each read independently so a temporary failure cannot mask a later denial.
      const [events, requests] = await Promise.all([
        eventsRead.catch(failed), approvalsRead.catch(failed),
      ])
      if (!current() || !events || !requests) return
      const data = projectWaitSources({ sessionID, location, events, requests })
      // Bound the read fanout visibly. Older calls remain explicitly incomplete.
      const parents = [...new Set(data.tasks.map(task => task.parentRunID))].slice(0, 12)
      setState({ data, refreshingSnapshot: false, groups: state.groups.filter(group => parents.includes(group.parentRunID)),
        childReads: parents.map(parentRunID => ({ parentRunID, issue: "refreshing" })) })
      await Promise.all(parents.map(async parentRunID => {
        try {
          const group = await api.subagentControl.children({ parentRunID, location }, { signal })
          if (!current()) return
          if (group?.parentRunID !== parentRunID || !Array.isArray(group.children) || group.children.some(child =>
            !child || typeof child.childRunID !== "string" || typeof child.sessionID !== "string")) throw invalidSnapshot()
          setState("groups", groups => [...groups.filter(value => value.parentRunID !== parentRunID), group])
          setState("childReads", reads => reads.filter(value => value.parentRunID !== parentRunID))
        } catch (error) {
          if (!current()) return
          const issue = readFailure(error)
          if (issue !== "temporary") setState("groups", groups => groups.filter(value => value.parentRunID !== parentRunID))
          setState("childReads", reads => [...reads.filter(value => value.parentRunID !== parentRunID), { parentRunID, issue }])
        }
      }))
    } catch (error) {
      failed(error)
    } finally { if (current()) setState({ loading: false, refreshingSnapshot: false }) }
  }
  createEffect(on(() => [scope(), props.api] as const, () => void load()))
  const children = () => joinWaitChildren(state.data?.tasks ?? [], state.groups)
  const childReadStatus = (parentRunID: string, previous: boolean) => {
    const issue = state.childReads.find(read => read.parentRunID === parentRunID)?.issue
    if (issue === "refreshing") return previous
      ? t("Refreshing child receipt. Showing the last successful read.", "正在刷新子任务回执，显示上次成功读取的结果。", "正在重新整理子任務回執，顯示上次成功讀取的結果。")
      : t("Reading child receipt…", "正在读取子任务回执…", "正在讀取子任務回執…")
    if (issue === "temporary") return previous
      ? t("Child receipt refresh failed. Showing the last successful read.", "子任务回执刷新失败，显示上次成功读取的结果。", "子任務回執重新整理失敗，顯示上次成功讀取的結果。")
      : t("Child receipt is temporarily unavailable.", "暂时无法读取子任务回执。", "暫時無法讀取子任務回執。")
    if (issue === "denied") return t("Access to the child receipt was denied.", "没有读取子任务回执的权限。", "沒有讀取子任務回執的權限。")
    return undefined
  }
  const childState = (child: ReturnType<typeof children>[number]["child"]) => {
    if (!child) return t("Child source unavailable", "子任务来源暂不可用", "子任務來源暫不可用")
    if (child.resultReceiptStatus === "present") return t("Result receipt present; parent continuation is separate", "结果回执已存在；父任务是否继续须单独确认", "結果回執已存在；父任務是否繼續須另外確認")
    if (child.resultReceiptStatus === "missing") return t("Result receipt missing", "结果回执缺失", "結果回執缺失")
    if (child.resultReceiptStatus === "not-required") return t("Cancelled; no result receipt required", "已取消；无需结果回执", "已取消；無需結果回執")
    if (child.resultReceiptStatus === "pending") return t("Waiting for child result", "等待子任务结果", "等待子任務結果")
    return t("Result receipt unknown", "结果回执状态未知", "結果回執狀態未知")
  }
  return <section class="flex flex-col gap-3" data-testid="session-wait-sources" aria-busy={state.loading}>
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h3 class="text-13-medium text-text-strong">{t("Approval and child sources", "审批与子任务来源", "審批與子任務來源")}</h3>
      <Button size="small" variant="ghost" disabled={state.loading} onClick={() => void load(true)}>{t("Refresh sources", "刷新来源", "重新整理來源")}</Button>
    </div>
    <p class="text-11-regular text-text-weak">{t("Read-only snapshot. Open the original conversation for approval or Personal Workspace for child controls. Timed Wait wake does not resolve either source.", "这里只读展示当前快照。审批请打开原会话，子任务控制位于个人工作台；定时 Wait 的唤醒不会替代这些操作。", "這裡唯讀顯示目前快照。審批請開啟原對話，子任務控制位於個人工作台；定時 Wait 的喚醒不會取代這些操作。")}</p>
    <Show when={state.refreshingSnapshot && state.data && !state.error}><p role="status" class="text-12-regular text-text-weak">
      {t("Refreshing. Showing the last successful source read.", "正在刷新，显示上次成功读取的来源。", "正在重新整理，顯示上次成功讀取的來源。")}
    </p></Show>
    <Show when={state.error}><p role="alert" class="text-12-regular text-text-warning">
      {state.error}
      <Show when={state.data}>{" "}{t("Showing the last successful source read.", "当前显示上次成功读取的来源。", "目前顯示上次成功讀取的來源。")}</Show>
    </p></Show>
    <For each={state.data?.approvals}>{approval => <article class="flex flex-col gap-1 rounded-md border border-border-warning p-3" data-testid="wait-approval-source">
      <b class="text-12-medium">{t("Waiting for approval", "等待审批", "等待審批")} · {approval.action}</b>
      <code class="break-all text-11-regular">{approval.requestID}</code>
      <Show when={approval.source}>{source => <code class="break-all text-11-regular">{source().messageID} · {source().callID}</code>}</Show>
      <Show when={approval.parentRunID} fallback={<span class="text-11-regular text-text-weak">{t("Parent Run binding unavailable", "父任务 Run 关联不可用", "父任務 Run 關聯不可用")}</span>}>{runID => <code class="break-all text-11-regular">{runID()}</code>}</Show>
    </article>}</For>
    <For each={children()}>{source => <article class="flex flex-col gap-1 rounded-md border border-border-weak-base p-3" data-testid="wait-child-source">
      <b class="text-12-medium">{childState(source.child)}</b>
      <Show when={childReadStatus(source.parentRunID, !!source.child)}>{status =>
        <span role="status" class="text-11-regular text-text-weak">{status()}</span>}
      </Show>
      <code class="break-all text-11-regular">{source.parentRunID} → {source.childRunID}</code>
      <code class="break-all text-11-regular">{source.childSessionID} · {source.assistantMessageID} · {source.callID}</code>
    </article>}</For>
    <Show when={(state.data?.incomplete ?? 0) > 0}><p class="text-11-regular text-text-weak">{t("Some Task calls have no complete stored child binding.", "部分 Task 调用尚无完整的已存储子任务关联。", "部分 Task 呼叫尚無完整的已儲存子任務關聯。")}</p></Show>
    <Show when={state.data && !state.data.approvals.length && !state.data.tasks.length && !state.data.incomplete}><p class="text-12-regular text-text-weak">{t("No pending approval or bound foreground child call in this snapshot.", "当前快照没有待审批请求或已关联的前台子任务调用。", "目前快照沒有待審批請求或已關聯的前景子任務呼叫。")}</p></Show>
  </section>
}
