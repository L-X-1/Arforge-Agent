export type ConfigInvalidError = {
  name: "ConfigInvalidError"
  data: {
    path?: string
    message?: string
    issues?: Array<{ message: string; path: string[] }>
  }
}

export type ProviderModelNotFoundError = {
  name: "ProviderModelNotFoundError"
  data: {
    providerID: string
    modelID: string
    suggestions?: string[]
  }
}

type Translator = (key: string, vars?: Record<string, string | number>) => string

function tr(translator: Translator | undefined, key: string, text: string, vars?: Record<string, string | number>) {
  if (!translator) return text
  const out = translator(key, vars)
  if (!out || out === key) return text
  return out
}

export function formatServerError(error: unknown, translate?: Translator, fallback?: string) {
  const unwrapped = unwrapNamedError(error)
  if (isConfigInvalidErrorLike(unwrapped)) return parseReadableConfigInvalidError(unwrapped, translate)
  if (isProviderModelNotFoundErrorLike(unwrapped)) return parseReadableProviderModelNotFoundError(unwrapped, translate)
  const modelMessage = promptModelErrorMessage(unwrapped)
  if (modelMessage) return modelMessage
  if (error instanceof Error && error.message) return error.message
  if (typeof error === "string" && error) return error
  if (fallback) return fallback
  return tr(translate, "error.chain.unknown", "Unknown error")
}

export function promptModelErrorMessage(error: unknown) {
  const value = unwrapNamedError(error)
  if (typeof value !== "object" || value === null) return
  if (
    "_tag" in value && value._tag === "InvalidRequestError" &&
    "kind" in value && value.kind === "session.prompt.model" &&
    "message" in value && typeof value.message === "string"
  )
    return value.message
}

/**
 * HTTP 499 is emitted by the local server when the browser closes a request
 * while a page is being replaced or unmounted. It is not an actionable server
 * failure, so bootstrap code can ignore it without hiding other 4xx/5xx
 * responses. The generated clients keep the status under `error.cause`, while
 * the SDK interceptor also exposes it in the human-readable error message;
 * support both shapes and bounded nested causes.
 */
export function isClientClosedRequestError(error: unknown): boolean {
  const seen = new Set<unknown>()

  const visit = (value: unknown, depth: number): boolean => {
    if (value === null || value === undefined || depth > 4) return false
    if (typeof value === "string") return clientClosedMessage.test(value)
    if (typeof value !== "object" && typeof value !== "function") return false
    if (seen.has(value)) return false
    seen.add(value)

    const record = value as Record<string, unknown>
    for (const key of ["status", "statusCode"]) {
      const status = record[key]
      if (status === 499 || status === "499") return true
    }

    if (typeof record.message === "string" && clientClosedMessage.test(record.message)) return true
    for (const key of ["cause", "error", "response", "body"]) {
      if (visit(record[key], depth + 1)) return true
    }
    return false
  }

  return visit(error, 0)
}

const clientClosedMessage = /(?:→|->)\s*499\b|\bHTTP\s*499\b|\bstatus(?:\s+code)?\s*[:=]?\s*499\b/i

function unwrapNamedError(error: unknown): unknown {
  if (error instanceof Error && error.cause && typeof error.cause === "object" && "body" in error.cause) {
    return (error.cause as Record<string, unknown>).body
  }
  return error
}

// Client-synthesized session not-found errors share one constructor and
// predicate so the message contract cannot drift between the sync store
// (server-session.ts), the route lineage (session-lineage.ts), and the
// not-found fallback matching (session.tsx).
const sessionNotFoundMessage = (sessionID: string) => `Session not found: ${sessionID}`

export function sessionNotFoundError(sessionID: string) {
  return new Error(sessionNotFoundMessage(sessionID))
}

export function isLocalSessionNotFoundError(error: unknown, sessionID: string) {
  return error instanceof Error && error.message === sessionNotFoundMessage(sessionID)
}

export function isSessionNotFoundError(error: unknown, sessionID: string) {
  const matches = (value: unknown) =>
    typeof value === "object" && value !== null &&
    "_tag" in value && value._tag === "SessionNotFoundError" &&
    "sessionID" in value && value.sessionID === sessionID
  // Solid wraps thrown protocol data in Error.cause at an error boundary.
  return matches(unwrapNamedError(error)) || (error instanceof Error && matches(error.cause))
}

export function isMemoryNotFoundError(error: unknown, memoryID: string) {
  const unwrapped = unwrapNamedError(error)
  if (typeof unwrapped !== "object" || unwrapped === null) return false
  const value = unwrapped as Record<string, unknown>
  return value._tag === "MemoryNotFoundError" && value.memoryID === memoryID
}

export function isGoalNotFoundError(error: unknown, sessionID: string, goalID: string) {
  const value = unwrapNamedError(error)
  return typeof value === "object" && value !== null &&
    "_tag" in value && value._tag === "GoalNotFoundError" &&
    "sessionID" in value && value.sessionID === sessionID &&
    "goalID" in value && value.goalID === goalID
}

export function isSessionShareUnavailable(error: unknown, operation: "share" | "unshare") {
  const unwrapped = unwrapNamedError(error)
  if (typeof unwrapped !== "object" || unwrapped === null) return false
  const value = unwrapped as Record<string, unknown>
  return value._tag === "ServiceUnavailableError" && value.service === `session.${operation}`
}

function isConfigInvalidErrorLike(error: unknown): error is ConfigInvalidError {
  if (typeof error !== "object" || error === null) return false
  const o = error as Record<string, unknown>
  return o.name === "ConfigInvalidError" && typeof o.data === "object" && o.data !== null
}

function isProviderModelNotFoundErrorLike(error: unknown): error is ProviderModelNotFoundError {
  if (typeof error !== "object" || error === null) return false
  const o = error as Record<string, unknown>
  return o.name === "ProviderModelNotFoundError" && typeof o.data === "object" && o.data !== null
}

export function parseReadableConfigInvalidError(errorInput: ConfigInvalidError, translator?: Translator) {
  const file = errorInput.data.path && errorInput.data.path !== "config" ? errorInput.data.path : "config"
  const detail = errorInput.data.message?.trim() ?? ""
  const issues = (errorInput.data.issues ?? [])
    .map((issue) => {
      const msg = issue.message.trim()
      if (!issue.path.length) return msg
      return `${issue.path.join(".")}: ${msg}`
    })
    .filter(Boolean)
  const msg = issues.length ? issues.join("\n") : detail
  if (!msg) return tr(translator, "error.chain.configInvalid", `Config file at ${file} is invalid`, { path: file })
  return tr(translator, "error.chain.configInvalidWithMessage", `Config file at ${file} is invalid: ${msg}`, {
    path: file,
    message: msg,
  })
}

function parseReadableProviderModelNotFoundError(errorInput: ProviderModelNotFoundError, translator?: Translator) {
  const p = errorInput.data.providerID.trim()
  const m = errorInput.data.modelID.trim()
  const list = (errorInput.data.suggestions ?? []).map((v) => v.trim()).filter(Boolean)
  const body = tr(translator, "error.chain.modelNotFound", `Model not found: ${p}/${m}`, { provider: p, model: m })
  const tail = tr(translator, "error.chain.checkConfig", "Check your config (arforge.json) provider/model names")
  if (list.length) {
    const suggestions = list.slice(0, 5).join(", ")
    return [body, tr(translator, "error.chain.didYouMean", `Did you mean: ${suggestions}`, { suggestions }), tail].join(
      "\n",
    )
  }
  return [body, tail].join("\n")
}
