import { describe, expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { createMcpQuickToggle, toggleMcp } from "./mcp"

describe("toggleMcp", () => {
  test("runs the status action before refreshing the owning query", async () => {
    const calls: string[] = []
    const input = (status: "connected" | "needs_auth" | "disabled" | "needs_approval") => ({
      status,
      connect: async () => {
        calls.push("connect")
      },
      disconnect: async () => {
        calls.push("disconnect")
      },
      authenticate: async () => {
        calls.push("authenticate")
      },
      refresh: async () => {
        calls.push("refresh")
      },
    })

    await toggleMcp(input("connected"))
    expect(calls).toEqual(["disconnect", "refresh"])

    calls.length = 0
    await toggleMcp(input("needs_auth"))
    expect(calls).toEqual(["authenticate", "refresh"])

    calls.length = 0
    await toggleMcp(input("disabled"))
    expect(calls).toEqual(["connect", "refresh"])

    calls.length = 0
    await toggleMcp(input("needs_approval"))
    expect(calls).toEqual(["connect", "refresh"])
  })

  test("does not toggle a server while its connection is pending", async () => {
    const calls: string[] = []
    await toggleMcp({
      status: "pending",
      connect: async () => {
        calls.push("connect")
      },
      disconnect: async () => {
        calls.push("disconnect")
      },
      authenticate: async () => {
        calls.push("authenticate")
      },
      refresh: async () => {
        calls.push("refresh")
      },
    })
    expect(calls).toEqual([])
  })
})

test("an uncertain toggle stays locked until the owning status can be read without resending it", () =>
  createRoot(async (dispose) => {
    const calls: string[] = []
    let available = false
    const quick = createMcpQuickToggle({
      status: () => "connected",
      toggle: async (name) => {
        calls.push(name)
        throw new TypeError("Failed to fetch")
      },
      read: async () => {
        calls.push("status")
        if (!available) throw new Error("status unavailable")
        return { target: { status: "disabled" } }
      },
    })
    try {
      await quick.toggle("target")
      expect(quick.state.check).toEqual({ name: "target", previous: "connected" })
      await quick.toggle("target")
      await quick.toggle("other")
      available = true
      await quick.check()
      expect(calls).toEqual(["target", "status", "status"])
      expect(quick.state.check).toBeUndefined()
      expect(quick.state.confirmed).toEqual({ name: "target", previous: "connected", actual: "disabled" })
    } finally {
      dispose()
    }
  }))

test("a definite rejection is surfaced without performing another request", () =>
  createRoot(async (dispose) => {
    let reads = 0
    const rejected = Object.assign(new Error("Forbidden"), { status: 403 })
    const quick = createMcpQuickToggle({
      status: () => "disabled",
      toggle: async () => {
        throw rejected
      },
      read: async () => {
        reads++
        return {}
      },
    })
    try {
      expect(await quick.toggle("target").catch((error: unknown) => error)).toBe(rejected)
      expect(quick.state.busy).toBe(false)
      expect(quick.state.check).toBeUndefined()
      expect(reads).toBe(0)
    } finally {
      dispose()
    }
  }))
