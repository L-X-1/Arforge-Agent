function unwrapErrorBody(error: unknown) {
  if (!(error instanceof Error)) return error
  if (!error.cause || typeof error.cause !== "object") return error
  const cause = error.cause as Record<string, unknown>
  return "body" in cause ? cause.body : error
}

/**
 * A permission can disappear after it was rendered when another window,
 * auto-response rule, or the agent runtime answers it first. Treat that as a
 * stale local prompt, not as a failed user decision.
 */
export function isPermissionRequestGone(error: unknown, requestID: string) {
  const body = unwrapErrorBody(error)
  if (body && typeof body === "object") {
    const value = body as Record<string, unknown>
    const tag = value._tag ?? value.name
    if (tag === "PermissionNotFoundError") {
      return typeof value.requestID !== "string" || value.requestID === requestID
    }
  }

  const message = error instanceof Error ? error.message : typeof error === "string" ? error : ""
  return message.startsWith("Permission request not found:") && message.includes(requestID)
}

export async function readPermissionRequestState(
  request: { id: string; sessionID: string },
  read: () => Promise<{ id: string; sessionID: string } | undefined>,
) {
  try {
    const data = await read()
    return data?.id === request.id && data.sessionID === request.sessionID ? "pending" : "unknown"
  } catch (error) {
    return isPermissionRequestGone(error, request.id) ? "ended" : "unknown"
  }
}

export function permissionVerificationCopy(locale: string) {
  if (locale === "zh") return {
    check: "核对审批状态",
    checking: "正在核对审批状态…",
    unknown: "暂时无法确认审批状态，请核对后再操作。",
    pending: "请求仍在等待审批。请重新选择。",
    ended: "审批请求已结束。",
  }
  if (locale === "zht") return {
    check: "核對審批狀態",
    checking: "正在核對審批狀態…",
    unknown: "暫時無法確認審批狀態，請核對後再操作。",
    pending: "要求仍在等待審批。請重新選擇。",
    ended: "審批要求已結束。",
  }
  return {
    check: "Check approval status",
    checking: "Checking approval status…",
    unknown: "The approval status is unavailable. Check it before making another decision.",
    pending: "The request is still pending. Choose a decision again.",
    ended: "Approval request is no longer pending.",
  }
}
