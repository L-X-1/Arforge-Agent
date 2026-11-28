import { describe, expect, test } from "bun:test"
import { isPermissionRequestGone, readPermissionRequestState } from "./permission-reply-error"

describe("isPermissionRequestGone", () => {
  test("recognizes the typed server error", () => {
    const error = new Error("request failed", {
      cause: {
        body: {
          _tag: "PermissionNotFoundError",
          requestID: "per_123",
          message: "Permission request not found: per_123",
        },
      },
    })
    expect(isPermissionRequestGone(error, "per_123")).toBe(true)
    expect(isPermissionRequestGone(error, "per_other")).toBe(false)
  })

  test("recognizes the legacy readable error without swallowing unrelated failures", () => {
    expect(isPermissionRequestGone(new Error("Permission request not found: per_123"), "per_123")).toBe(true)
    expect(isPermissionRequestGone(new Error("Session not found: ses_123"), "per_123")).toBe(false)
    expect(isPermissionRequestGone(new Error("Permission request not found: per_other"), "per_123")).toBe(false)
  })
})

describe("readPermissionRequestState", () => {
  const request = { id: "per_reviewed", sessionID: "ses_reviewed" }

  test("reports pending only for the same request and session", async () => {
    expect(await readPermissionRequestState(request, async () => request)).toBe("pending")
    expect(await readPermissionRequestState(request, async () => ({ ...request, sessionID: "ses_other" }))).toBe("unknown")
    expect(await readPermissionRequestState(request, async () => undefined)).toBe("unknown")
  })

  test("uses the exact missing-request error without treating transport or unrelated absence as a decision", async () => {
    const fail = (body: object) => async () => { throw new Error("Read failed", { cause: { body } }) }
    expect(await readPermissionRequestState(request, fail({ _tag: "PermissionNotFoundError", requestID: request.id }))).toBe("ended")
    expect(await readPermissionRequestState(request, fail({ _tag: "PermissionNotFoundError", requestID: "per_other" }))).toBe("unknown")
    expect(await readPermissionRequestState(request, fail({ _tag: "SessionNotFoundError", sessionID: request.sessionID }))).toBe("unknown")
    expect(await readPermissionRequestState(request, async () => { throw new TypeError("Failed to fetch") })).toBe("unknown")
  })
})
