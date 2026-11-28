import { createEffect, createMemo, on, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import type { PermissionRequest, QuestionRequest, Todo } from "@arforge-ai/sdk/v2"
import { useParams } from "@solidjs/router"
import { showToast } from "@/utils/toast"
import { useServerSync } from "@/context/server-sync"
import { useLanguage } from "@/context/language"
import { usePermission } from "@/context/permission"
import { useSDK } from "@/context/sdk"
import { useSync } from "@/context/sync"
import { sessionPermissionRequest, sessionQuestionRequest } from "./session-request-tree"
import { isPermissionRequestGone, permissionVerificationCopy, readPermissionRequestState } from "./permission-reply-error"
import { isTransientBootstrapReadError } from "@/context/global-sync/bootstrap-read"
import { ScopedKey } from "@/utils/server-scope"
import { publicErrorMessage } from "@/utils/public-error"
import { managementErrorText } from "@/components/settings-v2/management-state"

export const todoState = (input: {
  count: number
  done: boolean
  live: boolean
}): "hide" | "clear" | "open" | "close" => {
  if (input.count === 0) return "hide"
  if (!input.live) return "clear"
  if (!input.done) return "open"
  return "close"
}

export const todoDockAtBoundary = (state: ReturnType<typeof todoState>) => state === "open"

const idle = { type: "idle" as const }

type PermissionDecision = "once" | "always" | "reject"
type PermissionFeedback = { key: string; message: string } & (
  | { retry: "verify" }
  | { retry: "decide"; response: PermissionDecision }
  | { retry?: undefined }
)

export function createSessionComposerController(options?: { closeMs?: number | (() => number) }) {
  const params = useParams()
  const sdk = useSDK()
  const sync = useSync()
  const serverSync = useServerSync()
  const language = useLanguage()
  const permission = usePermission()

  const questionRequest = createMemo((): QuestionRequest | undefined => {
    return sessionQuestionRequest(sync().data.session, sync().data.question, params.id)
  })

  const permissionRequest = createMemo((): PermissionRequest | undefined => {
    return sessionPermissionRequest(sync().data.session, sync().data.permission, params.id, (item) => {
      return !permission.autoResponds(item, sdk().directory)
    })
  })

  const blocked = createMemo(() => {
    const id = params.id
    if (!id) return false
    return !!permissionRequest() || !!questionRequest()
  })

  const todos = createMemo((): Todo[] => {
    const id = params.id
    if (!id) return []
    return serverSync().session.data.todo[id] ?? []
  })

  const done = createMemo(
    () => todos().length > 0 && todos().every((todo) => todo.status === "completed" || todo.status === "cancelled"),
  )

  const live = createMemo(() => sync().data.session_working(params.id ?? "") || blocked())

  const [store, setStore] = createStore({
    sessionID: params.id,
    responding: undefined as string | undefined,
    permissionFeedback: undefined as PermissionFeedback | undefined,
    verifyingPermission: undefined as string | undefined,
    dock: todos().length > 0 && !done() && live(),
    closing: false,
    opening: false,
  })

  const permissionKey = () => {
    const perm = permissionRequest()
    return perm ? ScopedKey.from(sdk().scope, sdk().directory, params.id ?? "", perm.sessionID, perm.id) : undefined
  }
  const permissionResponding = createMemo(() => !!permissionKey() && store.responding === permissionKey())
  const permissionFeedback = () => store.permissionFeedback?.key === permissionKey() ? store.permissionFeedback : undefined
  const permissionVerifying = () => !!permissionKey() && store.verifyingPermission === permissionKey()
  let disposed = false
  onCleanup(() => {
    disposed = true
  })

  const capturePermission = () => {
    const perm = permissionRequest()
    if (!perm) return undefined
    const key = permissionKey()!
    const source = sdk()
    const originSync = sync()
    const current = () => !disposed && key === permissionKey() && sdk().api === source.api && sync() === originSync
    const retire = () => {
      const pending = originSync.data.permission[perm.sessionID] ?? []
      originSync.set("permission", perm.sessionID, pending.filter((item) => item.id !== perm.id))
    }
    return { perm, key, source, current, retire }
  }

  const finishPermission = (key: string) => {
    if (disposed) return
    setStore("responding", (id) => (id === key ? undefined : id))
    setStore("verifyingPermission", (id) => (id === key ? undefined : id))
  }

  const verifyPermission = async (operation: NonNullable<ReturnType<typeof capturePermission>>) => {
    const { perm, key, source, current, retire } = operation
    setStore("verifyingPermission", key)
    const status = await readPermissionRequestState(perm, () => source.api.permission.get(
      { sessionID: perm.sessionID, requestID: perm.id },
      { signal: AbortSignal.timeout(8_000) },
    ))
    if (!current()) return
    const copy = permissionVerificationCopy(language.locale())
    if (status === "ended") {
      setStore("permissionFeedback", undefined)
      retire()
      showToast({ title: copy.ended })
    } else {
      setStore("permissionFeedback", status === "pending" ? { key, message: copy.pending }
        : { key, message: copy.unknown, retry: "verify" })
    }
  }

  const decide = (response: PermissionDecision) => {
    const operation = capturePermission()
    if (!operation) return
    const { perm, key, source, current, retire } = operation
    if (store.responding === key || permissionFeedback()?.retry === "verify") return
    const signal = AbortSignal.timeout(15_000)
    setStore({ responding: key, permissionFeedback: undefined })
    source.api.permission
      .reply(
        { sessionID: perm.sessionID, requestID: perm.id, reply: response },
        { signal },
      )
      .catch(async (err: unknown) => {
        if (!current()) return
        if (isPermissionRequestGone(err, perm.id)) {
          retire()
          const description =
            language.locale() === "zh"
              ? "这项授权请求已由其他窗口或运行流程处理，界面已自动刷新。"
              : language.locale() === "zht"
                ? "這項授權要求已由其他視窗或執行流程處理，介面已自動重新整理。"
                : "This permission request was already handled elsewhere. The prompt has been refreshed."
          showToast({ title: language.t("notification.permission.title"), description })
          return
        }
        if ((signal.aborted || isTransientBootstrapReadError(err)) && await source.protocol.catch(() => undefined) === "v2") {
          if (current()) await verifyPermission(operation)
          return
        }
        if (!current()) return
        const description = publicErrorMessage(managementErrorText(err, language.t("common.requestFailed"))).slice(
          0,
          500,
        )
        setStore("permissionFeedback", { key, message: description, retry: "decide", response })
        showToast({ title: language.t("common.requestFailed"), description })
      })
      .finally(() => finishPermission(key))
  }

  let timer: number | undefined
  let raf: number | undefined

  const closeMs = () => {
    const value = options?.closeMs
    if (typeof value === "function") return Math.max(0, value())
    if (typeof value === "number") return Math.max(0, value)
    return 400
  }

  const scheduleClose = () => {
    if (timer) window.clearTimeout(timer)
    timer = window.setTimeout(() => {
      setStore({ dock: false, closing: false })
      timer = undefined
    }, closeMs())
  }

  // Keep stale turn todos from reopening if the model never clears them.
  const clear = () => {
    const id = params.id
    if (!id) return
    sync().set("todo", id, [])
  }

  createEffect(
    on(
      () => [params.id, todos().length, done(), live()] as const,
      ([id, count, complete, active], previous) => {
        if (raf) cancelAnimationFrame(raf)
        raf = undefined

        const next = todoState({
          count,
          done: complete,
          live: active,
        })

        if (!previous || previous[0] !== id) {
          if (timer) window.clearTimeout(timer)
          timer = undefined
          setStore({ sessionID: id, dock: todoDockAtBoundary(next), closing: false, opening: false })
          if (next === "clear") clear()
          return
        }

        if (next === "hide") {
          if (timer) window.clearTimeout(timer)
          timer = undefined
          setStore({ dock: false, closing: false, opening: false })
          return
        }

        if (next === "clear") {
          if (timer) window.clearTimeout(timer)
          timer = undefined
          clear()
          return
        }

        if (next === "open") {
          if (timer) window.clearTimeout(timer)
          timer = undefined
          const hidden = !store.dock || store.closing
          setStore({ dock: true, closing: false })
          if (hidden) {
            setStore("opening", true)
            raf = requestAnimationFrame(() => {
              setStore("opening", false)
              raf = undefined
            })
            return
          }
          setStore("opening", false)
          return
        }

        setStore({ dock: true, opening: false, closing: true })
        if (!timer) scheduleClose()
      },
    ),
  )

  onCleanup(() => {
    if (!timer) return
    window.clearTimeout(timer)
  })

  onCleanup(() => {
    if (!raf) return
    cancelAnimationFrame(raf)
  })

  return {
    blocked,
    questionRequest,
    permissionRequest,
    permissionResponding,
    permissionError: () => permissionFeedback()?.message,
    permissionVerifying,
    permissionNeedsCheck: () => permissionFeedback()?.retry === "verify",
    permissionCanRetry: () => permissionFeedback()?.retry !== undefined,
    retryPermission: () => {
      const feedback = permissionFeedback()
      if (feedback?.retry === "decide") return decide(feedback.response)
      if (feedback?.retry !== "verify") return
      const operation = capturePermission()
      if (!operation || store.responding === operation.key) return
      setStore("responding", operation.key)
      void verifyPermission(operation).finally(() => finishPermission(operation.key))
    },
    decide,
    todos,
    dock: () =>
      store.sessionID === params.id
        ? store.dock
        : todoDockAtBoundary(todoState({ count: todos().length, done: done(), live: live() })),
    closing: () => store.sessionID === params.id && store.closing,
    opening: () => store.sessionID === params.id && store.opening,
  }
}

export type SessionComposerController = ReturnType<typeof createSessionComposerController>
