import { For, Show, createEffect, createMemo, onCleanup, onMount, type Component } from "solid-js"
import { createStore } from "solid-js/store"
import { useMutation } from "@tanstack/solid-query"
import { Button } from "@arforge-ai/ui/button"
import { DockPrompt } from "@arforge-ai/session-ui/dock-prompt"
import { Icon } from "@arforge-ai/ui/icon"
import { useSpring } from "@arforge-ai/ui/motion-spring"
import { showToast } from "@/utils/toast"
import type { QuestionAnswer, QuestionRequest } from "@arforge-ai/sdk/v2"
import { useLanguage } from "@/context/language"
import { useSDK } from "@/context/sdk"
import { makeEventListener } from "@solid-primitives/event-listener"
import { createResizeObserver } from "@solid-primitives/resize-observer"
import { useServerSDK } from "@/context/server-sdk"
import { type ServerSync, useServerSync } from "@/context/server-sync"
import { isTransientBootstrapReadError } from "@/context/global-sync/bootstrap-read"
import { ScopedKey } from "@/utils/server-scope"
import { useParams } from "@solidjs/router"
import { ServerConnection } from "@/context/server"
import { safeControlServerLabel } from "@/context/control-approval"
import { publicErrorMessage } from "@/utils/public-error"
import { managementErrorText } from "@/components/settings-v2/management-state"
import { requestFeedbackCopy, SessionRequestFeedback, SessionRequestOrigin } from "./session-request-feedback"

const cache = new Map<string, {
  tab: number
  choices: QuestionAnswer[]
  custom: string[]
  customOn: boolean[]
}>()

type ResponseAction = "reply" | "reject"
type ReceiptStatus = { phase: "sending" | "checking" | "unknown" | "pending"; action: ResponseAction }
const createReceiptStore = () => createStore<Record<string, ReceiptStatus | undefined>>({})
const receiptsByServer = new WeakMap<ServerSync, ReturnType<typeof createReceiptStore>>()

function receiptStore(server: ServerSync) {
  const existing = receiptsByServer.get(server)
  if (existing) return existing
  const store = createReceiptStore()
  receiptsByServer.set(server, store)
  return store
}

function questionReceiptCopy(locale: string) {
  if (locale === "zht") return {
    check: "核對提問狀態",
    checking: "正在核對提問狀態…",
    pending: "問題仍在等待回答。請確認答案後提交。",
    unknown: "暫時無法確認提問狀態，請核對後再操作。",
  }
  if (locale.startsWith("zh")) return {
    check: "核对提问状态",
    checking: "正在核对提问状态…",
    pending: "问题仍在等待回答。请确认答案后提交。",
    unknown: "暂时无法确认提问状态，请核对后再操作。",
  }
  return {
    check: "Check question status",
    checking: "Checking question status…",
    pending: "The question is still pending. Review your answer before submitting.",
    unknown: "The question status is unavailable. Check it before taking another action.",
  }
}

function Mark(props: { multi: boolean; picked: boolean; onClick?: (event: MouseEvent) => void }) {
  return (
    <span data-slot="question-option-check" aria-hidden="true" onClick={props.onClick}>
      <span data-slot="question-option-box" data-type={props.multi ? "checkbox" : "radio"} data-picked={props.picked}>
        <Show when={props.multi} fallback={<span data-slot="question-option-radio-dot" />}>
          <Icon name="check-small" size="small" />
        </Show>
      </span>
    </span>
  )
}

function Option(props: {
  multi: boolean
  picked: boolean
  label: string
  description?: string
  disabled: boolean
  ref?: (el: HTMLButtonElement) => void
  onFocus?: VoidFunction
  onClick: VoidFunction
}) {
  return (
    <button
      type="button"
      ref={props.ref}
      data-slot="question-option"
      data-picked={props.picked}
      role={props.multi ? "checkbox" : "radio"}
      aria-checked={props.picked}
      disabled={props.disabled}
      onFocus={props.onFocus}
      onClick={props.onClick}
    >
      <Mark multi={props.multi} picked={props.picked} />
      <span data-slot="question-option-main">
        <span data-slot="option-label">{props.label}</span>
        <Show when={props.description}>
          <span data-slot="option-description">{props.description}</span>
        </Show>
      </span>
    </button>
  )
}

export const SessionQuestionDock: Component<{ request: QuestionRequest; onSubmit: () => void }> = (props) => {
  const sdk = useSDK()
  const serverSDK = useServerSDK()
  const serverSync = useServerSync()
  const originSync = serverSync()
  const language = useLanguage()
  const receipt = () => questionReceiptCopy(language.locale())
  const params = useParams()
  const api = sdk().api
  const sourceScope = serverSDK().scope
  const rootSessionID = params.id
  const origin = {
    server: safeControlServerLabel(ServerConnection.key(serverSDK().server)),
    directory: sdk().directory,
    sessionID: props.request.sessionID,
    requestID: props.request.id,
  }
  const cacheKey = ScopedKey.from(sourceScope, origin.directory, origin.sessionID, origin.requestID)
  const [receipts, setReceipts] = receiptStore(originSync)
  const phase = () => receipts[cacheKey]?.phase
  const setStatus = (next: ReceiptStatus | undefined) => setReceipts(cacheKey, next)
  const needsCheck = () => phase() === "unknown"
  const pending = () => originSync.session.data.question[origin.sessionID]?.some((item) => item.id === origin.requestID)
  let disposed = false
  const current = () =>
    !disposed &&
    serverSync() === originSync &&
    serverSDK().scope === sourceScope &&
    sdk().api === api &&
    sdk().directory === origin.directory &&
    params.id === rootSessionID &&
    props.request.id === origin.requestID &&
    props.request.sessionID === origin.sessionID
  onCleanup(() => {
    disposed = true
  })

  const questions = createMemo(() => props.request.questions)
  const total = createMemo(() => questions().length)

  const cached = cache.get(cacheKey)
  const [store, setStore] = createStore({
    tab: cached?.tab ?? 0,
    choices: cached?.choices ?? ([] as QuestionAnswer[]),
    custom: cached?.custom ?? ([] as string[]),
    customOn: cached?.customOn ?? ([] as boolean[]),
    editing: false,
    focus: 0,
    minimized: false,
    optionsHeight: 180,
    error: "",
    lastAction: "reply" as ResponseAction,
  })

  let root: HTMLDivElement | undefined
  let optionsRef: HTMLDivElement | undefined
  let customRef: HTMLButtonElement | undefined
  let optsRef: HTMLButtonElement[] = []
  let replied = false
  let focusFrame: number | undefined

  const question = createMemo(() => questions()[store.tab])
  const options = createMemo(() => question()?.options ?? [])
  const input = createMemo(() => store.custom[store.tab] ?? "")
  const on = createMemo(() => store.customOn[store.tab] === true)
  const multi = createMemo(() => question()?.multiple === true)
  const count = createMemo(() => options().length + 1)

  const summary = createMemo(() => {
    const n = Math.min(store.tab + 1, total())
    return language.t("session.question.progress", { current: n, total: total() })
  })
  const customLabel = () => language.t("ui.messagePart.option.typeOwnAnswer")
  const customPlaceholder = () => language.t("ui.question.custom.placeholder")

  const last = createMemo(() => store.tab >= total() - 1)
  const collapse = useSpring(() => (store.minimized ? 1 : 0), { visualDuration: 0.3, bounce: 0 })
  const hidden = createMemo(() => Math.max(0, Math.min(1, collapse())))
  const optionsOff = createMemo(() => hidden() > 0.98)

  const measure = () => {
    if (!root) return

    const scroller = document.querySelector(".scroll-view__viewport")
    const head = scroller instanceof HTMLElement ? scroller.firstElementChild : undefined
    const top =
      head instanceof HTMLElement && head.classList.contains("sticky") ? head.getBoundingClientRect().bottom : 0
    if (!top) {
      root.style.removeProperty("--question-prompt-max-height")
      return
    }

    const dock = root.closest('[data-component="session-prompt-dock"]')
    if (!(dock instanceof HTMLElement)) return

    const dockBottom = dock.getBoundingClientRect().bottom
    const below = Math.max(0, dockBottom - root.getBoundingClientRect().bottom)
    const gap = 8
    const max = Math.max(240, Math.floor(dockBottom - top - gap - below))
    root.style.setProperty("--question-prompt-max-height", `${max}px`)
  }

  const clamp = (i: number) => Math.max(0, Math.min(count() - 1, i))

  const pickFocus = (tab: number = store.tab) => {
    const list = questions()[tab]?.options ?? []
    if (store.customOn[tab] === true) return list.length
    return Math.max(
      0,
      list.findIndex((item) => store.choices[tab]?.includes(item.label) ?? false),
    )
  }

  const focus = (i: number) => {
    const next = clamp(i)
    setStore("focus", next)
    if (store.editing) return
    if (focusFrame !== undefined) cancelAnimationFrame(focusFrame)
    focusFrame = requestAnimationFrame(() => {
      focusFrame = undefined
      const el = next === options().length ? customRef : optsRef[next]
      el?.focus()
    })
  }

  onMount(() => {
    let raf: number | undefined
    const update = () => {
      if (raf !== undefined) cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => {
        raf = undefined
        measure()
      })
    }

    update()

    makeEventListener(window, "resize", update)

    const dock = root?.closest('[data-component="session-prompt-dock"]')
    const scroller = document.querySelector(".scroll-view__viewport")
    createResizeObserver([dock, scroller], update)

    onCleanup(() => {
      if (raf !== undefined) cancelAnimationFrame(raf)
    })

    focus(pickFocus())
  })

  createEffect(() => {
    const el = optionsRef
    if (!el) return
    const update = () => setStore("optionsHeight", (height) => Math.max(height, el.scrollHeight))
    update()
    createResizeObserver(el, update)
  })

  onCleanup(() => {
    if (focusFrame !== undefined) cancelAnimationFrame(focusFrame)
    if (replied) return
    if (!pending()) {
      settled()
      return
    }
    cache.set(cacheKey, {
      tab: store.tab,
      choices: store.choices.map((choice) => (choice ? [...choice] : [])),
      custom: store.custom.map((s) => s ?? ""),
      customOn: store.customOn.map((b) => b ?? false),
    })
  })

  const settled = () => {
    replied = true
    cache.delete(cacheKey)
    setStatus(undefined)
  }
  const acknowledge = () => {
    settled()
    // The captured server owns the acknowledged request even after this dock unmounts.
    originSync.question.retire(origin.sessionID, origin.requestID)
  }
  const check = async () => {
    if (phase() === "checking" || !pending()) return
    const action = receipts[cacheKey]?.action ?? store.lastAction
    setStatus({ phase: "checking", action })
    const verified = await originSync.question.check(origin.sessionID)
    if (!pending()) {
      settled()
      return
    }
    setStatus({ phase: verified ? "pending" : "unknown", action })
  }
  const fail = async (err: unknown) => {
    if (isTransientBootstrapReadError(err)) return check()
    setStatus(undefined)
    if (!current()) return
    const message = publicErrorMessage(managementErrorText(err, language.t("common.requestFailed"))).slice(0, 500)
    setStore("error", message)
    showToast({ title: language.t("common.requestFailed"), description: message })
  }

  const replyMutation = useMutation(() => ({
    mutationFn: (answers: QuestionAnswer[]) =>
      api.question.reply({ sessionID: origin.sessionID, requestID: origin.requestID, answers }),
    onMutate: () => {
      if (!current()) return
      setStore({ error: "", lastAction: "reply" })
      props.onSubmit()
    },
    onSuccess: acknowledge,
    onError: fail,
  }))

  const rejectMutation = useMutation(() => ({
    mutationFn: () => api.question.reject({ sessionID: origin.sessionID, requestID: origin.requestID }),
    onMutate: () => {
      if (!current()) return
      setStore({ error: "", lastAction: "reject" })
      props.onSubmit()
    },
    onSuccess: acknowledge,
    onError: fail,
  }))

  const sending = createMemo(() => {
    const state = phase()
    return replyMutation.isPending || rejectMutation.isPending || state === "checking" || state === "sending"
  })
  const responseDisabled = () => sending() || needsCheck()

  const reply = async (answers: QuestionAnswer[]) => {
    if (responseDisabled() || !current()) return
    setStatus({ phase: "sending", action: "reply" })
    try {
      await replyMutation.mutateAsync(answers)
    } catch {
      /* onError owns the scoped, persistent failure feedback. */
    }
  }

  const reject = async () => {
    if (responseDisabled() || !current()) return
    setStatus({ phase: "sending", action: "reject" })
    try {
      await rejectMutation.mutateAsync()
    } catch {
      /* onError owns the scoped, persistent failure feedback. */
    }
  }

  const answersFor = (tab: number): QuestionAnswer => {
    const choices = [...(store.choices[tab] ?? [])]
    const custom = store.customOn[tab] ? store.custom[tab]?.trim() : undefined
    if (custom && !choices.some((choice) => choice.trim() === custom)) choices.push(custom)
    return choices
  }
  const submit = () => void reply(questions().map((_, i) => answersFor(i)))

  const answered = (i: number) => {
    if ((store.choices[i]?.length ?? 0) > 0) return true
    return store.customOn[i] === true && (store.custom[i] ?? "").trim().length > 0
  }

  const picked = (answer: string) => store.choices[store.tab]?.includes(answer) ?? false

  const pick = (answer: string) => {
    setStore("choices", store.tab, [answer])
    setStore("customOn", store.tab, false)
    setStore("editing", false)
  }

  const toggle = (answer: string) => {
    setStore("choices", store.tab, (current = []) => {
      if (current.includes(answer)) return current.filter((item) => item !== answer)
      return [...current, answer]
    })
  }

  const customOpen = () => {
    if (sending()) return
    setStore("focus", options().length)
    if (!multi()) setStore("choices", store.tab, [])
    setStore("customOn", store.tab, true)
    setStore("editing", true)
  }

  const customToggle = () => {
    if (sending()) return
    if (!multi() || !on()) {
      customOpen()
      return
    }
    setStore("customOn", store.tab, false)
    setStore("editing", false)
    focus(options().length)
  }

  const customKeyDown = (event: KeyboardEvent) => {
    if (!multi() || event.key !== " " || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if (!on() && !event.repeat) return
    event.preventDefault()
    if (!event.repeat) customToggle()
  }

  const move = (step: number) => {
    if (store.editing || sending()) return
    focus(store.focus + step)
  }

  const nav = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return

    if (event.key === "Escape") {
      event.preventDefault()
      void reject()
      return
    }

    const mod = (event.metaKey || event.ctrlKey) && !event.altKey
    if (mod && event.key === "Enter") {
      if (event.repeat) return
      event.preventDefault()
      next()
      return
    }

    const target =
      event.target instanceof HTMLElement ? event.target.closest('[data-slot="question-options"]') : undefined
    if (store.editing) return
    if (!(target instanceof HTMLElement)) return
    if (event.altKey || event.ctrlKey || event.metaKey) return

    if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      event.preventDefault()
      move(1)
      return
    }

    if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
      event.preventDefault()
      move(-1)
      return
    }

    if (event.key === "Home") {
      event.preventDefault()
      focus(0)
      return
    }

    if (event.key !== "End") return
    event.preventDefault()
    focus(count() - 1)
  }

  const selectOption = (optIndex: number) => {
    if (sending()) return

    if (optIndex === options().length) {
      customOpen()
      return
    }

    const opt = options()[optIndex]
    if (!opt) return
    if (multi()) {
      setStore("editing", false)
      toggle(opt.label)
      return
    }
    pick(opt.label)
  }

  const commitCustom = () => {
    setStore("editing", false)
    focus(options().length)
  }

  const resizeInput = (el: HTMLTextAreaElement) => {
    el.style.height = "0px"
    el.style.height = `${el.scrollHeight}px`
  }

  const focusCustom = (el: HTMLTextAreaElement) => {
    setTimeout(() => {
      el.focus()
      resizeInput(el)
    }, 0)
  }

  const toggleCustomMark = (event: MouseEvent) => {
    event.preventDefault()
    event.stopPropagation()
    customToggle()
  }

  const next = () => {
    if (sending()) return
    if (needsCheck() && last()) return
    if (store.editing) commitCustom()

    if (store.tab >= total() - 1) {
      submit()
      return
    }

    const tab = store.tab + 1
    setStore("tab", tab)
    setStore("editing", false)
    if (!store.minimized) focus(pickFocus(tab))
  }

  const back = () => {
    if (sending()) return
    if (store.tab <= 0) return
    const tab = store.tab - 1
    setStore("tab", tab)
    setStore("editing", false)
    if (!store.minimized) focus(pickFocus(tab))
  }

  const jump = (tab: number) => {
    if (sending()) return
    setStore("tab", tab)
    setStore("editing", false)
    if (!store.minimized) focus(pickFocus(tab))
  }

  const minimize = () => {
    if (sending()) return
    setStore("editing", false)
    setStore("minimized", true)
  }

  const restore = () => {
    if (sending()) return
    setStore("minimized", false)
    focus(pickFocus())
  }

  return (
    <div data-component="session-question-dock">
      <DockPrompt
        kind="question"
        busy={sending()}
        ref={(el) => (root = el)}
        onKeyDown={nav}
        header={
          <>
            <div data-slot="question-header-title">{summary()}</div>
            <div data-slot="question-header-actions">
              <Show when={total() > 1}>
                <div data-slot="question-progress">
                  <For each={questions()}>
                    {(_, i) => (
                      <button
                        type="button"
                        data-slot="question-progress-segment"
                        data-active={i() === store.tab}
                        data-answered={answered(i())}
                        disabled={sending()}
                        onClick={() => jump(i())}
                        aria-label={`${language.t("ui.tool.questions")} ${i() + 1}`}
                      />
                    )}
                  </For>
                </div>
              </Show>
              <button
                type="button"
                data-component="icon-button"
                data-icon="chevron-down"
                data-size="normal"
                data-variant="ghost"
                disabled={sending()}
                style={{ transform: `rotate(${hidden() * 180}deg)` }}
                onClick={store.minimized ? restore : minimize}
                aria-label={language.t(store.minimized ? "session.question.restore" : "session.question.minimize")}
              >
                <Icon name="chevron-down" size="small" />
              </button>
            </div>
          </>
        }
        footer={
          <>
            <Button variant="ghost" size="large" disabled={responseDisabled()} onClick={reject} aria-keyshortcuts="Escape">
              {rejectMutation.isPending
                ? requestFeedbackCopy(language.locale()).dismiss
                : language.t("ui.common.dismiss")}
            </Button>
            <div data-slot="question-footer-actions">
              <Show when={store.tab > 0}>
                <Button variant="secondary" size="large" disabled={sending()} onClick={back}>
                  {language.t("ui.common.back")}
                </Button>
              </Show>
              <Button
                variant={last() ? "primary" : "secondary"}
                size="large"
                disabled={sending() || (last() && needsCheck())}
                onClick={next}
                aria-keyshortcuts="Meta+Enter Control+Enter"
              >
                {replyMutation.isPending
                  ? requestFeedbackCopy(language.locale()).answer
                  : last()
                    ? language.t("ui.common.submit")
                    : language.t("ui.common.next")}
              </Button>
            </div>
          </>
        }
      >
        <SessionRequestOrigin origin={origin} />
        <SessionRequestFeedback
          busy={
            phase() === "checking"
              ? receipt().checking
              : sending()
                ? (receipts[cacheKey]?.action ?? store.lastAction) === "reject"
                  ? requestFeedbackCopy(language.locale()).dismiss
                  : requestFeedbackCopy(language.locale()).answer
                : undefined
          }
          error={needsCheck() ? receipt().unknown : phase() === "pending" ? receipt().pending : store.error}
          onRetry={() => {
            if (needsCheck()) {
              if (current()) void check()
            } else if ((receipts[cacheKey]?.action ?? store.lastAction) === "reject") void reject()
            else submit()
          }}
          retryLabel={needsCheck() ? receipt().check : undefined}
        />
        <div
          data-slot="question-text"
          style={{
            display: store.minimized ? "-webkit-box" : undefined,
            "-webkit-line-clamp": store.minimized ? "3" : undefined,
            "-webkit-box-orient": store.minimized ? "vertical" : undefined,
            overflow: store.minimized ? "hidden" : undefined,
          }}
        >
          {question()?.question}
        </div>
        <Show when={!store.minimized}>
          <Show when={multi()} fallback={<div data-slot="question-hint">{language.t("ui.question.singleHint")}</div>}>
            <div data-slot="question-hint">{language.t("ui.question.multiHint")}</div>
          </Show>
        </Show>
        <div
          ref={(el) => (optionsRef = el)}
          data-slot="question-options"
          aria-hidden={store.minimized || optionsOff() ? "true" : undefined}
          classList={{ "pointer-events-none": hidden() > 0.1 }}
          style={{
            "max-height": `${Math.max(0, store.optionsHeight * (1 - hidden()))}px`,
            opacity: `${Math.max(0, Math.min(1, 1 - hidden()))}`,
            visibility: optionsOff() ? "hidden" : "visible",
          }}
        >
          <For each={options()}>
            {(opt, i) => (
              <Option
                multi={multi()}
                picked={picked(opt.label)}
                label={opt.label}
                description={opt.description}
                disabled={sending()}
                ref={(el) => (optsRef[i()] = el)}
                onFocus={() => setStore("focus", i())}
                onClick={() => selectOption(i())}
              />
            )}
          </For>

          <Show
            when={store.editing}
            fallback={
              <button
                type="button"
                ref={customRef}
                data-slot="question-option"
                data-custom="true"
                data-picked={on()}
                role={multi() ? "checkbox" : "radio"}
                aria-checked={on()}
                disabled={sending()}
                onFocus={() => setStore("focus", options().length)}
                onClick={customOpen}
                onKeyDown={customKeyDown}
              >
                <Mark multi={multi()} picked={on()} onClick={toggleCustomMark} />
                <span data-slot="question-option-main">
                  <span data-slot="option-label">{customLabel()}</span>
                  <span data-slot="option-description">{input() || customPlaceholder()}</span>
                </span>
              </button>
            }
          >
            <form
              data-slot="question-option"
              data-custom="true"
              data-picked={on()}
              role={multi() ? "checkbox" : "radio"}
              aria-checked={on()}
              onMouseDown={(e) => {
                if (sending()) {
                  e.preventDefault()
                  return
                }
                if (e.target instanceof HTMLTextAreaElement) return
                const input = e.currentTarget.querySelector('[data-slot="question-custom-input"]')
                if (input instanceof HTMLTextAreaElement) input.focus()
              }}
              onSubmit={(e) => {
                e.preventDefault()
                commitCustom()
              }}
            >
              <Mark multi={multi()} picked={on()} onClick={toggleCustomMark} />
              <span data-slot="question-option-main">
                <span data-slot="option-label">{customLabel()}</span>
                <textarea
                  ref={focusCustom}
                  data-slot="question-custom-input"
                  placeholder={customPlaceholder()}
                  value={input()}
                  rows={1}
                  disabled={sending()}
                  onKeyDown={(e) => {
                    if (e.isComposing || e.keyCode === 229) return
                    if (e.key === "Escape") {
                      e.preventDefault()
                      setStore("editing", false)
                      focus(options().length)
                      return
                    }
                    if ((e.metaKey || e.ctrlKey) && !e.altKey) return
                    if (e.key !== "Enter" || e.shiftKey) return
                    e.preventDefault()
                    commitCustom()
                  }}
                  onInput={(e) => {
                    setStore("custom", store.tab, e.currentTarget.value)
                    resizeInput(e.currentTarget)
                  }}
                />
              </span>
            </form>
          </Show>
        </div>
      </DockPrompt>
    </div>
  )
}
