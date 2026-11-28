import { describe, expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { createStore } from "solid-js/store"
import { QueryClient, useMutation } from "@tanstack/solid-query"
import { createSessionOwnership } from "../session-ownership"
import { isCurrentFollowupAction } from "./session-followup-action"

describe("queued action source identity", () => {
  test("real mutation variables keep a pending Guide owned until its acknowledgement", async () => {
    const source = { url: "http://fixture.test", scope: "tenant-A" }
    const input = { source, owner: { current: () => true }, messageID: "msg_owned" }
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
    let dispose!: () => void
    const mutation = createRoot((cleanup) => {
      dispose = cleanup
      return useMutation(
        () => ({ mutationFn: async (_: typeof input) => gate }),
        () => client,
      )
    })
    try {
      const pending = mutation.mutateAsync(input)
      expect(mutation.isPending).toBe(true)
      expect(mutation.variables?.source === source).toBe(false)
      expect(isCurrentFollowupAction(mutation.variables!, source)).toBe(true)
      expect(mutation.variables?.messageID).toBe("msg_owned")
      release()
      await pending
      expect(mutation.isPending).toBe(false)
    } finally {
      release()
      dispose()
      client.clear()
    }
  })

  test("a replacement SDK at the same URL and scope is still a different owner", () => {
    const source = { url: "http://fixture.test", scope: "tenant-A" }
    const input = { source, owner: { current: () => true } }
    const [variables] = createStore(input)
    const [current] = createStore({ source })
    expect(isCurrentFollowupAction(input, source)).toBe(true)
    expect(isCurrentFollowupAction(variables, current.source)).toBe(true)
    expect(isCurrentFollowupAction(variables, { ...source })).toBe(false)
    expect(isCurrentFollowupAction(variables, { ...source, scope: "tenant-B" })).toBe(false)
  })

  test("unwrapping identity does not revive an old action after A to B to A navigation", () => {
    createRoot((dispose) => {
      const source = {}
      const [view, setView] = createStore({ sessionID: "A" })
      const owner = createSessionOwnership(() => view.sessionID).capture()
      const [variables] = createStore({ source, owner })
      expect(isCurrentFollowupAction(variables, source)).toBe(true)
      setView("sessionID", "B")
      setView("sessionID", "A")
      expect(isCurrentFollowupAction(variables, source)).toBe(false)
      dispose()
    })
  })

  test("disposed action ownership remains expired with the original SDK", () => {
    const source = {}
    let input!: { source: object; owner: { current: () => boolean } }
    createRoot((dispose) => {
      const owner = createSessionOwnership(() => "session-A").capture()
      const [variables] = createStore({ source, owner })
      input = variables
      dispose()
    })
    expect(isCurrentFollowupAction(input, source)).toBe(false)
  })
})
