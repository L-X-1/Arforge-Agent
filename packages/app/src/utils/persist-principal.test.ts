import { afterEach, beforeAll, describe, expect, mock, test } from "bun:test"
import { createRoot } from "solid-js"
import { createStore } from "solid-js/store"
import type { Platform } from "@/context/platform"
import { ServerScope } from "./server-scope"

let platform = { platform: "web" } as Platform & { persistenceScope?: string }
let api: typeof import("./persist")
const disposers: (() => void)[] = []
let sequence = 0
const owner = (user: string, tenant = "tenant", server = "http://owned.test") =>
  ({ platform: "web", persistenceScope: JSON.stringify([server, tenant, user]) }) as typeof platform

beforeAll(async () => {
  const values = new Map<string, string>()
  const storage: Storage = {
    get length() {
      return values.size
    },
    key: (index) => [...values.keys()][index] ?? null,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value)
    },
    removeItem: (key) => {
      values.delete(key)
    },
    clear: () => values.clear(),
  }
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage })
  mock.module("@/context/platform", () => ({ usePlatform: () => platform }))
  api = await import("./persist")
})
afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose())
})

function open(current: typeof platform, suffix: string) {
  platform = current
  return createRoot((dispose) => {
    disposers.push(dispose)
    const tabs = api.persisted(api.Persist.window("tabs." + suffix), createStore<{ title: string }[]>([]))
    const info = api.persisted(api.Persist.window("tabs.info." + suffix), createStore({ title: "" }))
    const layout = api.persisted(
      api.Persist.serverGlobal(ServerScope.local, "layout." + suffix),
      createStore({ path: "" }),
    )
    const draft = api.persisted(api.Persist.draft(suffix, "prompt"), createStore({ text: "" }))
    const session = api.persisted(
      api.Persist.serverSession(ServerScope.local, "/same", suffix, "prompt"),
      createStore({ text: "" }),
    )
    return { dispose, tabs, info, layout, draft, session }
  })
}

describe("Web principal persistence", () => {
  test("A to B hides titles, layout and drafts; returning to A restores without deleting B", () => {
    const id = "principal-switch-" + ++sequence
    const a = open(owner("A"), id)
    a.tabs[1]([{ title: "PRIVATE_SESSION_A" }])
    a.info[1]("title", "PRIVATE_SESSION_A")
    a.layout[1]("path", "/private-A")
    a.draft[1]("text", "PRIVATE_DRAFT_A")
    a.session[1]("text", "PRIVATE_SESSION_DRAFT_A")
    a.dispose()
    const b = open(owner("B", "other-tenant"), id)
    expect(b.tabs[0]).toEqual([])
    expect(b.info[0].title).toBe("")
    expect(b.layout[0].path).toBe("")
    expect(b.draft[0].text).toBe("")
    expect(b.session[0].text).toBe("")
    b.tabs[1]([{ title: "PRIVATE_SESSION_B" }])
    b.draft[1]("text", "PRIVATE_DRAFT_B")
    b.dispose()
    const restored = open(owner("A"), id)
    expect(restored.tabs[0]).toEqual([{ title: "PRIVATE_SESSION_A" }])
    expect(restored.info[0].title).toBe("PRIVATE_SESSION_A")
    expect(restored.layout[0].path).toBe("/private-A")
    expect(restored.draft[0].text).toBe("PRIVATE_DRAFT_A")
    expect(restored.session[0].text).toBe("PRIVATE_SESSION_DRAFT_A")
    const restoredB = open(owner("B", "other-tenant"), id)
    expect(restoredB.tabs[0]).toEqual([{ title: "PRIVATE_SESSION_B" }])
    expect(restoredB.draft[0].text).toBe("PRIVATE_DRAFT_B")
  })

  test("user, tenant and authentication server each partition state", () => {
    const id = "principal-identity-" + ++sequence
    open(owner("A"), id).draft[1]("text", "owned")
    for (const other of [owner("B"), owner("A", "other"), owner("A", "tenant", "http://other.test")])
      expect(open(other, id).draft[0].text).toBe("")
    expect(open(owner("A"), id).draft[0].text).toBe("owned")
  })

  test("server scopes remain separate within one principal", () => {
    platform = owner("A")
    createRoot((dispose) => {
      disposers.push(dispose)
      const key = "principal-server-" + ++sequence
      const a = api.persisted(
        api.Persist.serverWorkspace("server-a" as ServerScope, "/same", key),
        createStore({ text: "" }),
      )
      a[1]("text", "server A draft")
      const b = api.persisted(
        api.Persist.serverWorkspace("server-b" as ServerScope, "/same", key),
        createStore({ text: "" }),
      )
      expect(b[0].text).toBe("")
    })
  })

  test("unknown legacy ownership is neither adopted nor removed", () => {
    const key = "principal-legacy-" + ++sequence
    const target = {
      ...api.Persist.workspace("C:\\owned\\repo", key, [key]),
      legacyStorageNames: ["arforge.legacy." + key],
    }
    localStorage.setItem(`${target.storage}:${target.key}`, JSON.stringify({ title: "unknown owner" }))
    localStorage.setItem(key, JSON.stringify({ title: "unknown legacy" }))
    localStorage.setItem(`${target.legacyStorageNames[0]}:${target.key}`, JSON.stringify({ title: "unknown storage" }))
    platform = owner("B")
    createRoot((dispose) => {
      disposers.push(dispose)
      const [state, set] = api.persisted(target, createStore({ title: "" }))
      expect(state.title).toBe("")
      set("title", "B only")
    })
    api.removePersisted(target, platform)
    expect(localStorage.getItem(`${target.storage}:${target.key}`)).toContain("unknown owner")
    expect(localStorage.getItem(key)).toContain("unknown legacy")
    expect(localStorage.getItem(`${target.legacyStorageNames[0]}:${target.key}`)).toContain("unknown storage")
  })

  test("removing B's draft preserves A's same-ID draft", () => {
    const id = "principal-remove-" + ++sequence
    open(owner("A"), id).draft[1]("text", "A")
    open(owner("B"), id).draft[1]("text", "B")
    api.removePersisted(api.Persist.draft(id, "prompt"), owner("B"))
    expect(open(owner("A"), id).draft[0].text).toBe("A")
    expect(open(owner("B"), id).draft[0].text).toBe("")
  })

  test("private Web and desktop retain legacy window keys", () => {
    const target = api.Persist.window("tabs")
    expect(api.PersistTesting.resolveTarget(target, { platform: "web" } as Platform).storage).toBe(
      "arforge.window.browser.dat",
    )
    expect(api.PersistTesting.resolveTarget(target, { platform: "desktop", windowID: "123" } as Platform).storage).toBe(
      "arforge.window.123.dat",
    )
    expect(api.PersistTesting.resolveTarget(target, { platform: "desktop" } as Platform).storage).toBe(
      "arforge.global.dat",
    )
  })

  test("direct storage captures its principal and filters enumeration without adopting legacy keys", () => {
    const user = "direct-" + ++sequence
    const captured = owner(user)
    const a = api.principalStorage(captured, localStorage)
    const b = api.principalStorage(owner(user + "-B"), localStorage)
    const key = "arforge.control-operation.v1.same-digest"
    localStorage.setItem(key, "unknown legacy owner")
    expect(a.getItem(key)).toBeNull()
    expect(b.getItem(key)).toBeNull()
    a.setItem(key, "A request")
    expect(a.length).toBe(1)
    expect(a.key(0)).toBe(key)
    expect(a.key(1)).toBeNull()
    expect(b.length).toBe(0)
    expect(b.key(0)).toBeNull()
    b.setItem(key, "B request")
    captured.persistenceScope = owner(user + "-B").persistenceScope
    // A's already-captured cleanup must still address A, never B.
    a.removeItem(key)
    expect(a.length).toBe(0)
    expect(b.getItem(key)).toBe("B request")
    expect(localStorage.getItem(key)).toBe("unknown legacy owner")
    expect(api.principalStorage(owner(user + "-B"), localStorage).getItem(key)).toBe("B request")
    expect(api.principalStorage({ platform: "web" }, localStorage)).toBe(localStorage)
    expect(api.principalStorage({ platform: "desktop", persistenceScope: "ignored" }, localStorage)).toBe(localStorage)
  })

  test("a principal quota failure cannot evict other accounts or ownership-unknown data", () => {
    const id = "principal-quota-" + ++sequence
    open(owner("A"), id).draft[1]("text", "A retained")
    const b = open(owner("B"), id)
    b.draft[1]("text", "B retained")
    localStorage.setItem("arforge.unattributed." + id, "legacy retained")
    const target = api.PersistTesting.resolveTarget(api.Persist.draft(id, "prompt"), owner("B"))
    const key = `${target.storage}:${target.key}`
    const originalSet = localStorage.setItem.bind(localStorage)
    const originalRemove = localStorage.removeItem.bind(localStorage)
    const removed: string[] = []
    localStorage.setItem = (name, value) => {
      if (name === key) throw new DOMException("full", "QuotaExceededError")
      originalSet(name, value)
    }
    localStorage.removeItem = (name) => {
      removed.push(name)
      originalRemove(name)
    }
    try {
      b.draft[1]("text", "unsaved")
      expect(removed).toEqual([])
      expect(open(owner("A"), id).draft[0].text).toBe("A retained")
      expect(localStorage.getItem(key)).toContain("B retained")
      expect(localStorage.getItem("arforge.unattributed." + id)).toBe("legacy retained")
    } finally {
      localStorage.setItem = originalSet
      localStorage.removeItem = originalRemove
    }
  })
})
