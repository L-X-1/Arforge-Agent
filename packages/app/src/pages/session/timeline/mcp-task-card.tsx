import { For, Match, Show, Switch, createEffect, createMemo, createUniqueId, on, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { ButtonV2 } from "@arforge-ai/ui/v2/button-v2"
import type { Mcp } from "@arforge-ai/schema/mcp"
import { useConfirmAction } from "@/components/confirm-action"
import { useLanguage } from "@/context/language"
import type { McpTaskApi } from "@/utils/mcp-task-api"
import { createScopeRequestGuard } from "@/utils/scope-request"
import { taskForms, taskFormValues } from "./mcp-task-form"
import "./mcp-task-card.css"

type TaskSource = {
  scope: string
  location: { directory: string; workspace?: string }
  api: McpTaskApi
}

const pending = (view: Mcp.TaskView | undefined) => view?.state === "working" || view?.state === "input_required"

export function McpTaskCard(props: {
  actionID: string
  sessionID: string
  statusRevision?: number
  source: () => TaskSource
}) {
  const language = useLanguage()
  const confirm = useConfirmAction()
  const inputID = createUniqueId()
  const t = (en: string, zh: string) => language.locale().startsWith("zh") ? zh : en
  const labels = () => ({
    working: t("Remote task running", "远程任务运行中"),
    input_required: t("Waiting for your input", "等待你填写"),
    stop_requested: t("Stop requested", "已请求停止"),
    completed: t("Completed", "已完成"),
    failed: t("Remote task failed", "远程任务失败"),
    cancelled: t("Service confirmed cancellation", "服务确认已取消"),
    unknown: t("Result needs checking", "结果待核对"),
  })
  const [state, setState] = createStore({
    view: undefined as Mcp.TaskView | undefined,
    reading: false,
    readFailed: false,
    writing: false,
    stopped: false,
    stopUncertain: false,
    answered: [] as string[],
    notice: undefined as Mcp.TaskCommandReceipt["state"] | "form-changed" | undefined,
    form: undefined as Mcp.TaskInputRequest | undefined,
    draft: [] as (string | undefined)[],
    invalid: undefined as number | undefined,
  })
  const scope = () => {
    const source = props.source()
    return JSON.stringify([source.scope, source.location.directory, source.location.workspace, props.sessionID, props.actionID])
  }
  const guard = createScopeRequestGuard(scope)
  let activeRead: AbortController | undefined
  let card: HTMLElement | undefined
  let formElement: HTMLFormElement | undefined
  let opener: HTMLButtonElement | undefined
  let viewCurrent = () => false
  const capture = () => {
    const token = guard.capture()
    const source = props.source()
    const actionID = props.actionID
    const sessionID = props.sessionID
    return {
      source, actionID, sessionID,
      current: () => guard.isCurrent(token) && props.source().api === source.api,
    }
  }
  const closeForm = (fromForm = false) => {
    const document = card?.ownerDocument
    const restore = document?.activeElement
    const ownsFormFocus = restore?.closest('[data-slot="mcp-task-form"]')?.closest('[data-component="mcp-task-card"]') === card
    const move = fromForm || !restore || restore === document?.body || ownsFormFocus
    const target = opener
    const owner = capture()
    // Move focus before removing the focused input while the original trigger is still live.
    if (move && owner.current() && target?.isConnected && !target.disabled) target.focus({ preventScroll: true })
    setState({ form: undefined, draft: [], invalid: undefined })
    opener = undefined
    if (!move) return
    queueMicrotask(() => {
      if (!owner.current() || !card?.isConnected || state.form) return
      const active = card.ownerDocument.activeElement
      if (active?.isConnected && active !== restore && active !== card.ownerDocument.body) return
      if (target?.isConnected && !target.disabled) target.focus({ preventScroll: true })
      else card.focus({ preventScroll: true })
    })
  }
  const forms = createMemo<readonly Mcp.TaskInputRequest[]>(
    () => taskForms(state.view).filter((item) => !state.answered.includes(item.key)),
    [],
    { equals: (previous, next) => JSON.stringify(previous) === JSON.stringify(next) },
  )
  const refresh = async () => {
    if (state.writing) return
    const owner = capture()
    activeRead?.abort()
    const request = new AbortController()
    activeRead = request
    setState({ reading: true, readFailed: false })
    const current = () => activeRead === request && owner.current()
    try {
      const { data } = await owner.source.api.taskStatus({ actionID: owner.actionID, location: owner.source.location }, { signal: request.signal })
      if (!current()) return
      if (data.actionID !== owner.actionID || data.sessionID !== owner.sessionID) throw new Error("Unmatched task response")
      if (state.form) {
        const form = taskForms(data).find((item) => item.key === state.form?.key)
        if (!form || JSON.stringify(form) !== JSON.stringify(state.form)) {
          closeForm()
          setState("notice", "form-changed")
        }
      }
      viewCurrent = owner.current
      setState({ view: data })
      if (!pending(data) && data.state !== "unknown" && data.state !== "stop_requested") setState("notice", undefined)
    } catch {
      if (!current()) return
      if (state.form) closeForm()
      viewCurrent = () => false
      setState({ view: undefined, readFailed: true })
    } finally {
      if (current()) {
        activeRead = undefined
        setState("reading", false)
      }
    }
  }
  const retire = () => {
    guard.invalidate()
    activeRead?.abort()
    activeRead = undefined
    viewCurrent = () => false
    opener = undefined
  }
  createEffect(on([scope, () => props.source().api], () => {
    retire()
    setState({ view: undefined, reading: false, readFailed: false, writing: false, stopped: false,
      stopUncertain: false, answered: [], notice: undefined, form: undefined, draft: [], invalid: undefined })
    void refresh()
  }))
  createEffect(on(() => props.statusRevision, (revision, previous) => {
    if (revision !== undefined && (previous === undefined || revision > previous)) void refresh()
  }, { defer: true }))
  onCleanup(retire)

  const saving = () => state.reading || state.writing
  const open = (form: Mcp.TaskInputRequest, target: HTMLButtonElement) => {
    if (saving() || !viewCurrent() || !forms().includes(form)) return
    opener = target
    const owner = capture()
    if (state.form?.key !== form.key) setState({ form, draft: [], invalid: undefined, notice: undefined })
    queueMicrotask(() => {
      if (owner.current() && state.form?.key === form.key && card?.ownerDocument.activeElement === target) {
        const field = formElement?.querySelector<HTMLElement>("input, select, button")
        field?.focus({ preventScroll: true })
      }
    })
  }
  const run = async (command: Mcp.TaskInputCommand | Mcp.TaskStopCommand) => {
    if (saving() || !viewCurrent()) return
    const owner = capture()
    const input = "key" in command
    if (input && !forms().some((form) => form.key === command.key)) return
    if (command.revision !== state.view?.revision) return
    const request = { actionID: owner.actionID, location: owner.source.location }
    setState({ writing: true, notice: undefined })
    let receipt: Mcp.TaskCommandReceipt["state"] = "outcome-unknown"
    try {
      const { data } = input
        ? await owner.source.api.submitTaskInput({ ...request, ...command })
        : await owner.source.api.stopTask({ ...request, ...command })
      if (data.actionID === request.actionID && data.state !== (input ? "stop-requested" : "input-delivered")) receipt = data.state
    } catch {
      // A lost reply is ambiguous. Only a fresh read or a new request is safe to offer.
    }
    if (!owner.current()) return
    setState({ writing: false, notice: receipt })
    if (input) {
      setState("answered", (keys) => [...keys, command.key])
      closeForm()
    } else {
      setState({ stopped: receipt === "stop-requested", stopUncertain: receipt === "outcome-unknown" })
      if (state.form) closeForm()
    }
    void refresh()
  }
  const submit = (decision: "accept" | "decline") => {
    const request = state.form
    const revision = state.view?.revision
    if (saving() || !viewCurrent() || !request || !revision) return
    if (decision === "decline") {
      void run({ revision, key: request.key, decision })
      return
    }
    const result = taskFormValues(request, state.draft)
    if (result.invalid !== undefined) {
      setState("invalid", result.invalid)
      card?.ownerDocument.getElementById(`${inputID}-${result.invalid}`)?.focus()
      return
    }
    void run({ revision, key: request.key, decision, values: result.values })
  }
  const canStop = () => !!state.view && viewCurrent() && pending(state.view) && state.view.canStop && !!state.view.revision &&
    !state.stopped && !state.stopUncertain
  const stop = async (target: HTMLButtonElement) => {
    const revision = state.view?.revision
    if (!canStop() || !revision || saving()) return
    const owner = capture()
    const current = () => owner.current() && state.view?.revision === revision && canStop() && !saving()
    if (await confirm(t(
      "The service may still be running or have already finished. Check its final status after requesting a stop.",
      "服务可能仍在运行，也可能已经完成。发送停止请求后可核对最终状态。",
    ), { title: stopLabel(), confirmLabel: t("Send stop request", "发送停止请求"), isCurrent: current, returnFocusTo: target })) {
      if (current()) void run({ revision })
    }
  }
  const stopLabel = () => t("Request remote stop", "请求远程停止")
  const status = () => {
    const value = state.view?.state
    return pending(state.view) && state.stopped ? "stop_requested" : value
  }
  const statusLabel = () => {
    const value = status()
    if (value) return labels()[value]
    return state.reading ? t("Checking remote task…", "正在核对远程任务…") : labels().unknown
  }
  const unsupported = () => state.view?.state === "input_required" && taskForms(state.view).length === 0 && !state.stopped
  const notice = () => {
    switch (state.notice) {
      case "input-delivered": return t("Response sent. Waiting for the service.", "已提交，等待服务确认。")
      case "outcome-unknown": return t("The service may have received this request. Check its status.", "暂时无法确认服务是否收到请求，请核对状态。")
      case "form-changed": return t("The form has changed. Review the current request.", "填写请求已更新，请重新核对。")
      default: return undefined
    }
  }

  return (
    <section ref={card} tabindex={-1} data-component="mcp-task-card" data-action-id={props.actionID}
      aria-label={t("Remote tool task", "远程工具任务")}>
      <div data-slot="mcp-task-summary">
        <strong role="status" data-status={status()}>{statusLabel()}</strong>
        <Show when={state.view}>{(view) => <span>{t("Source service", "来源服务")} <b>{view().server}</b></span>}</Show>
      </div>
      <Show when={state.readFailed || status() === "unknown"}>
        <p>{t("The result is unavailable. A check only reads this task's current status.", "当前无法确认远程结果。核对只读取这次执行的状态。")}</p>
      </Show>
      <Show when={unsupported()}>
        <p role="status">{t("This request needs to be handled by the service provider.", "此请求需要在服务商处处理。")}</p>
      </Show>
      <Show when={state.writing}>
        <p role="status">{t("Waiting for permission confirmation or the service response…", "正在等待权限确认或服务回复…")}</p>
      </Show>
      <Show when={notice()}>{(message) => <p role="status">{message()}</p>}</Show>
      <div data-slot="mcp-task-actions">
        <ButtonV2 type="button" variant="ghost" size="small" disabled={saving()} onClick={() => void refresh()}>
          {state.reading ? t("Checking…", "正在核对…") : t("Check status", "核对状态")}
        </ButtonV2>
        <Show when={!state.stopped}>
          <For each={forms()}>{(form, index) => (
            <ButtonV2 type="button" variant="neutral" size="small" disabled={saving()}
              onClick={(event: MouseEvent & { currentTarget: HTMLButtonElement }) => open(form, event.currentTarget)}>
              {t("Review and fill", "查看并填写")}{forms().length > 1 ? ` ${index() + 1}` : ""}
            </ButtonV2>
          )}</For>
        </Show>
        <Show when={canStop()}>
          <ButtonV2 type="button" variant="ghost" size="small" disabled={saving()}
            onClick={(event: MouseEvent & { currentTarget: HTMLButtonElement }) => void stop(event.currentTarget)}>{stopLabel()}</ButtonV2>
        </Show>
      </div>
      <Show when={state.form} keyed>{(form) => (
        <form ref={formElement} noValidate data-slot="mcp-task-form" onSubmit={(event) => { event.preventDefault(); submit("accept") }}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || event.isComposing || state.writing) return
            event.preventDefault()
            event.stopPropagation()
            closeForm(true)
          }}>
          <p>{form.message}</p>
          <p>{t("Your response will be sent to", "填写内容将发送给")} <b>{state.view?.server}</b></p>
          <For each={form.fields}>{(field, index) => {
            const id = `${inputID}-${index()}`
            const value = () => state.draft[index()] ?? ""
            const invalid = () => state.invalid === index()
            const describe = () => [field.description ? `${id}-help` : "", invalid() ? `${id}-error` : ""].filter(Boolean).join(" ") || undefined
            const edit = (next: string) => {
              setState("draft", index(), next)
              if (invalid()) setState("invalid", undefined)
            }
            return (
              <div data-slot="mcp-task-field">
                <label for={id}>{field.label}{field.required && <span aria-hidden="true"> *</span>}</label>
                <Switch>
                  <Match when={field.kind === "choice" || field.kind === "boolean"}>
                    <select id={id} value={value()} disabled={state.writing} aria-required={field.required} aria-invalid={invalid()}
                      aria-describedby={describe()} onChange={(event) => edit(event.currentTarget.value)}>
                      <option value="">{t("Select", "请选择")}</option>
                      <Show when={field.kind === "boolean"}>
                        <option value="true">{t("Yes", "是")}</option>
                        <option value="false">{t("No", "否")}</option>
                      </Show>
                      <For each={field.choices}>{(choice, option) => <option value={option() + 1}>{choice}</option>}</For>
                    </select>
                  </Match>
                  <Match when={true}>
                    <input id={id} type="text" inputmode={field.kind === "integer" ? "numeric" : field.kind === "number" ? "decimal" : undefined}
                      value={value()} disabled={state.writing} maxlength={field.kind === "text" ? field.max ?? 2048 : 80}
                      aria-required={field.required} aria-invalid={invalid()} aria-describedby={describe()} autocomplete="off"
                      onInput={(event) => edit(event.currentTarget.value)} />
                  </Match>
                </Switch>
                <Show when={field.description}><small id={`${id}-help`}>{field.description}</small></Show>
                <Show when={invalid()}><small id={`${id}-error`} role="alert">{t("Check this field's required value, format or range.", "请检查此项是否已填写，以及格式和范围。")}</small></Show>
              </div>
            )
          }}</For>
          <div data-slot="mcp-task-actions">
            <ButtonV2 type="submit" variant="neutral" size="small" disabled={saving()}>{t("Send response", "提交内容")}</ButtonV2>
            <ButtonV2 type="button" variant="ghost" size="small" disabled={saving()} onClick={() => submit("decline")}>{t("Decline input", "拒绝填写")}</ButtonV2>
            <ButtonV2 type="button" variant="ghost" size="small" disabled={state.writing} onClick={() => closeForm(true)}>{t("Close form", "关闭表单")}</ButtonV2>
          </div>
        </form>
      )}</Show>
    </section>
  )
}
