import { describe, expect, test } from "bun:test"
import { regenerateConversationReply } from "./regenerate-reply"
import { createApiForServer, createOperationsApiForServer } from "./server"
import { captureReplyPrompt } from "@arforge-ai/session-ui/message-reply-action-run"
import type { Part, UserMessage } from "@arforge-ai/sdk/v2/client"
import { createRoot, onCleanup } from "solid-js"
import { createSessionOwnership } from "../pages/session/session-ownership"

const target = { sessionID: "ses_owned", messageID: "msg_original", expectedDirectory: "/owned/no-git" }
const checkpoint = { id: "chk_planned", sessionID: target.sessionID, label: "Before original prompt", sequence: 0, time: { created: 1 } }
const preview = { checkpoint, affectedMessages: 2, expectedLastSequence: 10, expectedRevision: "a".repeat(64), continuationSupported: true as const, workspaceEffectsUnchanged: true as const }
const afterRewind = { checkpointID: checkpoint.id, expectedRevision: "b".repeat(64) }
const setup = () => {
  const calls: unknown[] = []
  let current = true
  const input = {
    target,
    current: () => current,
    api: {
      async rewindPreview(value: unknown) { calls.push(["preview", value]); return preview },
      async rewindApply(value: unknown) { calls.push(["apply", value]); return { checkpoint, rewoundMessages: 2, lastSequence: 0, afterRewind, workspaceEffectsUnchanged: true as const } },
    },
    async confirm(value: unknown): Promise<boolean> { calls.push(["confirm", value]); return true },
    rewindRead: () => async () => { calls.push("refresh") },
    async submit() { calls.push("submit-current-model-original-parts") },
  } satisfies Parameters<typeof regenerateConversationReply>[0]
  return { input, calls, leave: () => { current = false } }
}

describe("conversation-only reply regeneration", () => {
  test("uses the current typed preview token, then archives, resends once and refreshes", async () => {
    const { input, calls } = setup()
    expect(await regenerateConversationReply(input)).toBe("admitted")
    expect(calls).toEqual([
      ["preview", target], ["confirm", preview],
      ["apply", { ...target, expectedLastSequence: 10, expectedRevision: preview.expectedRevision }],
      "submit-current-model-original-parts", "refresh",
    ])
  })
  test("cancel only previews and confirms; no archive, checkpoint creation, refresh or resend", async () => {
    const { input, calls } = setup()
    input.confirm = async value => { calls.push(["confirm", value]); return false }
    expect(await regenerateConversationReply(input)).toBe("cancelled")
    expect(calls).toEqual([["preview", target], ["confirm", preview]])
  })
  test("a source/model selection change during preview or confirmation prevents every write", async () => {
    for (const phase of ["preview", "confirm"] as const) {
      const { input, calls, leave } = setup()
      if (phase === "preview") input.api.rewindPreview = async value => { calls.push(["preview", value]); leave(); return preview }
      else input.confirm = async value => { calls.push(["confirm", value]); leave(); return true }
      expect(await regenerateConversationReply(input)).toBe("stale")
      expect(calls.some(value => Array.isArray(value) && value[0] === "apply")).toBe(false)
      expect(calls).not.toContain("submit-current-model-original-parts")
    }
  })
  test("a stale/busy/foreign apply failure cannot resend or claim success", async () => {
    const { input, calls } = setup()
    input.api.rewindApply = async () => { throw new Error("The conversation changed. Preview again.") }
    await expect(regenerateConversationReply(input)).rejects.toThrow("Preview again")
    expect(calls).not.toContain("refresh")
    expect(calls).not.toContain("submit-current-model-original-parts")
  })
  test("a lost archive response waits for the exact read-only receipt before resending", async () => {
    const { input, calls } = setup()
    const requestID = "msg_replacement"
    const result = await input.api.rewindApply({})
    calls.length = 0
    input.api.rewindPreview = async () => ({ ...preview, receiptSupported: true })
    input.api.rewindApply = async value => { calls.push(["apply", value]); throw new TypeError("Failed to fetch") }
    let reads = 0
    const initial = await regenerateConversationReply({
      ...input,
      receiptLookup: { requestID, read: async () => ++reads === 1 ? null : result },
    })
    expect(initial).toMatchObject({ stage: "rewind", admitted: false })
    if (typeof initial === "string") throw new Error("Missing rewind recovery")
    const unconfirmed = await initial.retry?.()
    expect(unconfirmed).toMatchObject({ stage: "rewind", admitted: false })
    if (!unconfirmed || typeof unconfirmed === "string") throw new Error("Missing rewind recovery after lookup")
    expect(calls).toEqual([
      ["confirm", { ...preview, receiptSupported: true }],
      ["apply", { ...target, expectedLastSequence: 10, expectedRevision: preview.expectedRevision, requestID }],
    ])
    expect(await unconfirmed.retry?.()).toBe("admitted")
    expect(calls.slice(-2)).toEqual(["submit-current-model-original-parts", "refresh"])
    expect(calls.filter(call => Array.isArray(call) && call[0] === "apply")).toHaveLength(1)
  })
  test("a late apply receipt cannot refresh or resend into a changed source", async () => {
    const { input, calls, leave } = setup()
    const apply = input.api.rewindApply.bind(input.api)
    input.api.rewindApply = async value => { const result = await apply(value); leave(); return result }
    expect(await regenerateConversationReply(input)).toBe("stale")
    expect(calls).not.toContain("refresh")
    expect(calls).not.toContain("submit-current-model-original-parts")
  })
  test("its own archival refresh may dispose the first-prompt timeline only after the acknowledged resend", async () => {
    const { input, calls, leave } = setup()
    input.rewindRead = () => async () => { calls.push("refresh"); leave() }
    expect(await regenerateConversationReply(input)).toBe("admitted")
    expect(calls.slice(-2)).toEqual(["submit-current-model-original-parts", "refresh"])
  })
  test("the existing higher Session owner survives its timeline cleanup but expires on real Session navigation", async () => {
    let key = "server-a/session-a"
    let timelineCleanups = 0
    const page = createRoot(stop => {
      const owner = createSessionOwnership(() => key).capture()
      const timeline = createRoot(dispose => { onCleanup(() => timelineCleanups++); return dispose })
      return { stop, owner, timeline }
    })
    try {
      const { input } = setup()
      input.current = () => page.owner.current()
      input.rewindRead = () => async () => page.timeline()
      expect(await regenerateConversationReply(input)).toBe("admitted")
      expect(timelineCleanups).toBe(1)
      expect(page.owner.current()).toBe(true)
      key = "server-b/session-b"
      expect(page.owner.current()).toBe(false)
      key = "server-a/session-a"
      expect(page.owner.current()).toBe(false)
    } finally { page.stop() }
    expect(page.owner.current()).toBe(false)
  })
  test("the acknowledged new Run becoming busy does not suppress its history refresh or turn success into stale", async () => {
    const { input, calls } = setup()
    let idle = true
    expect(await regenerateConversationReply({ ...input, ready: () => idle, submit: async () => { calls.push("submit"); idle = false } })).toBe("admitted")
    expect(calls.slice(-2)).toEqual(["submit", "refresh"])
  })
  test("a rejected resend refreshes the acknowledged rewind and retries only the captured submission", async () => {
    const failure = new Error("Admission unavailable")
    const { input, calls } = setup()
    const submit = input.submit
    let available = false
    input.submit = async () => {
      if (available) return submit()
      calls.push("submit-rejected")
      throw failure
    }
    const outcome = await regenerateConversationReply(input)
    if (typeof outcome === "string") throw new Error("Expected submission recovery")
    expect(outcome).toMatchObject({ stage: "submit", admitted: false, error: failure })
    expect(calls.slice(-2)).toEqual(["submit-rejected", "refresh"])
    available = true
    expect(await outcome.retry?.()).toBe("admitted")
    expect(calls.slice(-2)).toEqual(["submit-current-model-original-parts", "refresh"])
    expect(calls.filter(call => Array.isArray(call) && call[0] === "apply")).toHaveLength(1)
  })
  test("an acknowledged resend with an unavailable read can retry only that read", async () => {
    const { input, calls } = setup()
    let readAvailable = false
    input.rewindRead = () => async () => {
      calls.push("refresh")
      if (!readAvailable) throw new Error("History unavailable")
    }
    const outcome = await regenerateConversationReply(input)
    if (typeof outcome === "string") throw new Error("Expected read recovery")
    expect(outcome).toMatchObject({ stage: "refresh", admitted: true })
    readAvailable = true
    expect(await outcome.retry?.()).toBe("admitted")
    expect(calls.filter(value => value === "submit-current-model-original-parts")).toHaveLength(1)
  })
  test("a model change after archive cannot resend and can still refresh the archived history", async () => {
    const { input, calls, leave } = setup()
    let selected = true
    const apply = input.api.rewindApply.bind(input.api)
    input.api.rewindApply = async value => {
      const ack = await apply(value)
      selected = false
      return ack
    }
    const outcome = await regenerateConversationReply({ ...input, ready: () => selected })
    if (typeof outcome === "string") throw new Error("Expected submission recovery")
    expect(outcome.ready()).toBe(false)
    expect(calls.at(-1)).toBe("refresh")
    selected = true
    expect(outcome.ready()).toBe(true)
    leave()
    expect(await outcome.retry?.()).toBe("stale")
    expect(calls).not.toContain("submit-current-model-original-parts")
  })
  test("a server-rejected continuation retires the retry without applying another rewind", async () => {
    const { input, calls } = setup()
    input.submit = async (condition?: typeof afterRewind) => {
      calls.push(["admission-rejected", condition])
      if (calls.filter(call => Array.isArray(call) && call[0] === "admission-rejected").length === 1)
        throw new Error("Admission unavailable")
      throw new Error("Conversation changed", { cause: { body: { _tag: "ConflictError", resource: checkpoint.id } } })
    }
    const outcome = await regenerateConversationReply(input)
    if (typeof outcome === "string") throw new Error("Expected submission recovery")
    expect(await outcome.retry?.()).toBe("superseded")
    expect(calls.filter(call => Array.isArray(call) && call[0] === "admission-rejected")).toEqual([
      ["admission-rejected", afterRewind], ["admission-rejected", afterRewind],
    ])
    expect(calls.filter(call => Array.isArray(call) && call[0] === "apply")).toHaveLength(1)
  })
  test("a visible replacement reconciles a lost receipt without resending", async () => {
    const { input, calls } = setup()
    input.submit = async () => { calls.push("submit-unconfirmed"); throw new Error("Receipt unavailable") }
    const outcome = await regenerateConversationReply({ ...input, replacementVisible: () => true })
    if (typeof outcome === "string") throw new Error("Expected submission recovery")
    expect(await outcome.retry?.()).toBe("admitted")
    expect(calls.filter(call => call === "submit-unconfirmed")).toHaveLength(1)
  })
  test("older servers stop at preview without confirming, archiving or sending", async () => {
    const { input, calls } = setup()
    const check = input.api.rewindPreview
    const api = { ...input.api, rewindPreview: async (value: unknown) => ({ ...await check(value), continuationSupported: undefined }) }
    await expect(regenerateConversationReply({ ...input, api })).rejects.toThrow("Update this connection")
    expect(calls).toEqual([["preview", target]])
  })
  test("a missing continuation receipt can refresh a confirmed rewind without sending", async () => {
    const { input, calls } = setup()
    const apply = input.api.rewindApply
    const api = { ...input.api, rewindApply: async (value: unknown) => ({ ...await apply(value), afterRewind: undefined }) }
    const outcome = await regenerateConversationReply({ ...input, api })
    if (typeof outcome === "string") throw new Error("Expected acknowledgement recovery")
    expect(outcome).toMatchObject({ stage: "submit", admitted: false })
    expect(outcome.retry).toBeUndefined()
    expect(calls.at(-1)).toBe("refresh")
    expect(calls).not.toContain("submit-current-model-original-parts")
  })
  test("generated current APIs carry the preview token and explicitly selected replacement model/variant and original MIME", async () => {
    const requests: Request[] = []
    const fetcher = Object.assign(async (value: RequestInfo | URL, init?: RequestInit) => {
      const request = value instanceof Request ? value : new Request(value, init)
      requests.push(request)
      const path = new URL(request.url).pathname
      if (path.endsWith("/rewind/preview")) return Response.json({ data: preview })
      if (path.endsWith("/rewind/apply")) return Response.json({ data: { checkpoint, rewoundMessages: 2, lastSequence: 0, afterRewind, workspaceEffectsUnchanged: true } })
      const body = await request.clone().json()
      return Response.json({ data: { ...body, admittedSeq: 21, timeCreated: 1, delivery: "steer" } })
    }, { preconnect() {} })
    const server = { url: "http://owned-fixture.invalid" }
    const operations = createOperationsApiForServer({ server, fetch: fetcher })
    const api = createApiForServer({ server, fetch: fetcher })
    const user = { id: target.messageID, sessionID: target.sessionID, role: "user", agent: "build", time: { created: 1 }, model: { providerID: "failed-provider", modelID: "failed-model" } } satisfies UserMessage
    const parts = [{ id: "prt_file", sessionID: user.sessionID, messageID: user.id, type: "file", filename: "owned.svg", mime: "image/svg+xml", url: "file:///owned/owned.svg" }, { id: "prt_text", sessionID: user.sessionID, messageID: user.id, type: "text", text: "Original prompt" }] satisfies Part[]
    const prompt = captureReplyPrompt(user, parts, "msg_replacement", { providerID: "selected-provider", modelID: "selected-model", variant: "high" })
    expect(await regenerateConversationReply({ api: operations.sessions, target, current: () => true, confirm: async () => true, rewindRead: () => async () => {}, submit: condition => api.session.prompt({ ...prompt, afterRewind: condition }) })).toBe("admitted")
    expect(requests.map(request => new URL(request.url).pathname)).toEqual([`/api/session/${target.sessionID}/rewind/preview`, `/api/session/${target.sessionID}/rewind/apply`, `/api/session/${target.sessionID}/prompt`])
    expect(await requests[0].clone().json()).toEqual({ messageID: target.messageID, expectedDirectory: target.expectedDirectory })
    expect(await requests[1].clone().json()).toEqual({ messageID: target.messageID, expectedDirectory: target.expectedDirectory, expectedLastSequence: 10, expectedRevision: preview.expectedRevision })
    expect(await requests[2].clone().json()).toMatchObject({ id: "msg_replacement", afterRewind, prompt: { text: "Original prompt", route: { agent: "build", model: { id: "selected-model", providerID: "selected-provider", variant: "high" } }, files: [{ uri: "file:///owned/owned.svg", name: "owned.svg", mime: "image/svg+xml" }] } })
  })
})
