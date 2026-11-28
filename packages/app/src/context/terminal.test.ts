import { afterEach, beforeAll, describe, expect, mock, test } from "bun:test"
import { createEffect, createRoot, createSignal, onCleanup } from "solid-js"
import { ClientError } from "@arforge-ai/client/promise"
import type { DirectorySDK } from "./sdk"
import { ServerScope } from "@/utils/server-scope"

let getWorkspaceTerminalCacheKey: typeof import("./terminal").getWorkspaceTerminalCacheKey
let getLegacyTerminalStorageKeys: (dir: string, legacySessionID?: string) => string[]
let migrateTerminalState: (value: unknown) => unknown
let createWorkspaceTerminalSession: typeof import("./terminal").createWorkspaceTerminalSession
const disposers: Array<() => void> = []
afterEach(() => { while (disposers.length) disposers.pop()!() })

beforeAll(async () => {
  mock.module("@solidjs/router", () => ({
    useNavigate: () => () => undefined,
    useParams: () => ({}),
    useLocation: () => ({}),
    useSearchParams: () => [{}, () => undefined],
  }))
  mock.module("@arforge-ai/ui/context", () => ({
    createSimpleContext: () => ({
      use: () => undefined,
      provider: () => undefined,
    }),
  }))
  const persistence = await import("@/utils/persist")
  mock.module("@/utils/persist", () => ({
    ...persistence,
    persisted: (_target: unknown, store: readonly [unknown, unknown]) => [store[0], store[1], undefined, () => true],
  }))
  const mod = await import("./terminal")
  getWorkspaceTerminalCacheKey = mod.getWorkspaceTerminalCacheKey
  getLegacyTerminalStorageKeys = mod.getLegacyTerminalStorageKeys
  migrateTerminalState = mod.migrateTerminalState
  createWorkspaceTerminalSession = mod.createWorkspaceTerminalSession
})

describe("getWorkspaceTerminalCacheKey", () => {
  test("uses workspace-only directory cache key", () => {
    expect(String(getWorkspaceTerminalCacheKey("/repo"))).toBe("local\u0000/repo\u0000__workspace__")
  })

  test("can include a server scope", () => {
    expect(String(getWorkspaceTerminalCacheKey("/repo", "ssh:debian" as ServerScope))).toBe(
      "ssh:debian\u0000/repo\u0000__workspace__",
    )
  })
})

describe("getLegacyTerminalStorageKeys", () => {
  test("keeps workspace storage path when no legacy session id", () => {
    expect(getLegacyTerminalStorageKeys("/repo")).toEqual(["/repo/terminal.v1"])
  })

  test("includes legacy session path before workspace path", () => {
    expect(getLegacyTerminalStorageKeys("/repo", "session-123")).toEqual([
      "/repo/terminal/session-123.v1",
      "/repo/terminal.v1",
    ])
  })
})

describe("migrateTerminalState", () => {
  test("drops invalid terminals and restores a valid active terminal", () => {
    expect(
      migrateTerminalState({
        active: "missing",
        all: [
          null,
          { id: "one", title: "Terminal 2" },
          { id: "one", title: "duplicate", titleNumber: 9 },
          { id: "two", title: "logs", titleNumber: 4, rows: 24, cols: 80 },
          { title: "no-id" },
        ],
      }),
    ).toEqual({
      active: "one",
      all: [
        { id: "one", title: "Terminal 2", titleNumber: 2 },
        { id: "two", title: "logs", titleNumber: 4, rows: 24, cols: 80 },
      ],
    })
  })

  test("keeps a valid active id", () => {
    expect(
      migrateTerminalState({
        active: "two",
        all: [
          { id: "one", title: "Terminal 1" },
          { id: "two", title: "shell", titleNumber: 7 },
        ],
      }),
    ).toEqual({
      active: "two",
      all: [
        { id: "one", title: "Terminal 1", titleNumber: 1 },
        { id: "two", title: "shell", titleNumber: 7 },
      ],
    })
  })
})


type CreatedPTY = { data?: { id?: string; title?: string } }
type ListedPTY = { id: string; title: string; status?: "running" | "exited" }
type PTYListResult = { data?: ListedPTY[]; response?: Response; error?: unknown }
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
function terminalHarness(options: {
  create?: () => Promise<CreatedPTY>
  update?: () => Promise<unknown>
  get?: () => Promise<CreatedPTY & { response?: { status: number }; error?: unknown }>
  list?: () => Promise<PTYListResult>
  remove?: () => Promise<unknown>
  scope?: ServerScope
} = {}) {
  let counter = 0
  type TerminalEvent = { properties: { id: string } | { info: { id: string; title: string } } }
  const listeners = new Map<string, (event: TerminalEvent) => void>()
  const calls = {
    create: mock(options.create ?? (async () => ({ data: { id: `pty-${++counter}` } }))),
    update: mock(options.update ?? (async () => ({ data: {} }))),
    get: mock(options.get ?? (async () => ({}))),
    list: mock(options.list ?? (async () => ({ data: [] }))),
    remove: mock(options.remove ?? (async () => ({ data: true }))),
  }
  let protocol = Promise.resolve<"v1" | "v2">("v2")
  const [connectionGeneration, advanceConnection] = createSignal(0)
  const sdk = {
    directory: "/repo",
    connectionGeneration,
    get protocol() { return protocol },
    api: { pty: calls },
    client: { pty: calls },
    event: {
      on(name: string, callback: (event: TerminalEvent) => void) {
        listeners.set(name, callback)
        return () => listeners.delete(name)
      },
    },
  } as unknown as DirectorySDK
  let dispose!: () => void
  const terminal = createRoot((stop) => {
    dispose = stop
    disposers.push(dispose)
    return createWorkspaceTerminalSession(sdk, "/repo", options.scope ?? ServerScope.local)
  })
  return {
    terminal,
    calls,
    dispose,
    protocol: (next: Promise<"v1" | "v2">) => { protocol = next },
    connected: () => advanceConnection((generation) => generation + 1),
    exited: (id: string) => listeners.get("pty.exited")?.({ properties: { id } }),
    deleted: (id: string) => listeners.get("pty.deleted")?.({ properties: { id } }),
    renamed: (id: string, title: string) => listeners.get("pty.updated")?.({ properties: { info: { id, title } } }),
  }
}

describe("workspace terminal update lifetime", () => {
  test("Solid cleanup after close does not PUT the retired viewport", async () => {
    const { terminal, calls } = terminalHarness()
    await terminal.new()
    const snapshot = { id: "pty-1", buffer: "shell output", cursor: 12, rows: 24, cols: 80, scrollY: 3 }
    createRoot((dispose) => {
      disposers.push(dispose)
      createEffect(() => {
        if (terminal.active() !== snapshot.id) return
        onCleanup(() => { void terminal.update(snapshot) })
      })
    })

    await terminal.close(snapshot.id)
    await Promise.resolve()
    expect(calls.remove).toHaveBeenCalledTimes(1)
    expect(calls.update).toHaveBeenCalledTimes(0)
    expect(terminal.all()).toEqual([])
    expect(terminal.operationError()).toBeUndefined()
  })

  test("ordinary component cleanup preserves a live PTY viewport and its legal update", async () => {
    const { terminal, calls } = terminalHarness()
    await terminal.new()
    const snapshot = { id: "pty-1", buffer: "live output", cursor: 11, rows: 30, cols: 100, scrollY: 5 }
    const dispose = createRoot((dispose) => {
      onCleanup(() => { void terminal.update(snapshot) })
      return dispose
    })
    dispose()
    await Promise.resolve()
    expect(terminal.all()[0]).toMatchObject(snapshot)
    expect(calls.update).toHaveBeenCalledWith({
      ptyID: "pty-1", location: { directory: "/repo" }, title: undefined, size: { rows: 30, cols: 100 },
    })
  })

  test("cleanup during close retains local metadata without PUT and close failure allows fresh updates", async () => {
    const response = deferred<unknown>()
    const { terminal, calls } = terminalHarness({ remove: () => response.promise })
    await terminal.new()
    const closing = terminal.close("pty-1")
    await terminal.update({ id: "pty-1", buffer: "keep on failure", rows: 24, cols: 80 })
    expect(calls.update).toHaveBeenCalledTimes(0)
    expect(terminal.all()[0]?.buffer).toBe("keep on failure")
    response.reject(new Error("close rejected"))
    await closing
    await terminal.update({ id: "pty-1", rows: 30, cols: 100 })
    expect(calls.update).toHaveBeenCalledTimes(1)
    expect(terminal.all()[0]).toMatchObject({ buffer: "keep on failure", rows: 30, cols: 100 })
  })

  for (const retirement of ["exit", "clear", "dispose"] as const) {
    test(`a deferred protocol cannot send updates after ${retirement}`, async () => {
      const fixture = terminalHarness()
      await fixture.terminal.new()
      const protocol = deferred<"v1" | "v2">()
      fixture.protocol(protocol.promise)
      const updating = fixture.terminal.update({ id: "pty-1", rows: 30, cols: 100 })
      if (retirement === "exit") fixture.exited("pty-1")
      if (retirement === "clear") fixture.terminal.clear()
      if (retirement === "dispose") fixture.dispose()
      protocol.resolve("v2")
      await updating
      expect(fixture.calls.update).toHaveBeenCalledTimes(0)
    })
  }

  test("a close attempt invalidates a pre-close deferred update even if closing fails", async () => {
    const fixture = terminalHarness({ remove: async () => { throw new Error("close rejected") } })
    await fixture.terminal.new()
    const protocol = deferred<"v1" | "v2">()
    fixture.protocol(protocol.promise)
    const updating = fixture.terminal.update({ id: "pty-1", rows: 24, cols: 80 })
    fixture.protocol(Promise.resolve("v2"))
    await fixture.terminal.close("pty-1")
    expect(fixture.terminal.pending("close", "pty-1")).toBe(false)
    protocol.resolve("v2")
    await updating
    expect(fixture.calls.update).toHaveBeenCalledTimes(0)
    await fixture.terminal.update({ id: "pty-1", rows: 30, cols: 100 })
    expect(fixture.calls.update).toHaveBeenCalledTimes(1)
  })
})

describe("workspace terminal operation feedback", () => {
  test("reconnect refreshes only known tabs and preserves the live viewport", async () => {
    for (const protocol of ["v1", "v2"] as const) {
      const response = deferred<PTYListResult>()
      const { terminal, connected, calls, protocol: selectProtocol } = terminalHarness({ list: () => response.promise })
      selectProtocol(Promise.resolve(protocol))
      connected()
      await terminal.new()
      await terminal.new()
      await terminal.update({ id: "pty-2", rows: 20, cols: 72, cursor: 8, buffer: "saved output" })
      expect(calls.list).toHaveBeenCalledTimes(0)
      connected()
      await Promise.resolve()
      expect(calls.list).toHaveBeenCalledTimes(1)
      if (protocol === "v2") expect(calls.list).toHaveBeenCalledWith({ location: { directory: "/repo" } })
      else expect(calls.list).toHaveBeenCalledWith({}, { throwOnError: false })
      response.resolve({
        data: [{ id: "pty-2", title: "Peer title" }, { id: "unknown", title: "Other process" }],
        response: new Response(),
      })
      await response.promise
      await Bun.sleep(0)
      expect(terminal.all()).toEqual([
        { id: "pty-2", title: "Peer title", titleNumber: 2, rows: 20, cols: 72, cursor: 8, buffer: "saved output" },
      ])
      expect(terminal.active()).toBe("pty-2")
      expect(calls.create).toHaveBeenCalledTimes(2)
      expect(calls.remove).toHaveBeenCalledTimes(0)
    }
  })

  test("a reconnect snapshot cannot overwrite a newer event or retire a new local tab", async () => {
    const response = deferred<{ data: ListedPTY[] }>()
    const { terminal, connected, renamed, calls } = terminalHarness({ list: () => response.promise })
    connected()
    await terminal.new()
    connected()
    await Promise.resolve()
    renamed("pty-1", "Live title")
    await terminal.new()
    response.resolve({ data: [] })
    await response.promise
    await Bun.sleep(0)
    expect(terminal.all().map((pty) => pty.title)).toEqual(["Live title", "Terminal 2"])
    expect(calls.remove).toHaveBeenCalledTimes(0)
  })

  test("an older or failed reconnect read leaves the surviving terminals intact", async () => {
    const first = deferred<{ data: ListedPTY[] }>()
    let count = 0
    const { terminal, connected, calls } = terminalHarness({
      list: () => ++count === 1 ? first.promise : Promise.reject(new Error("temporary unavailability")),
    })
    connected()
    await terminal.new()
    connected()
    await Promise.resolve()
    connected()
    await Promise.resolve()
    first.resolve({ data: [] })
    await first.promise
    await Bun.sleep(0)
    expect(terminal.all().map((pty) => pty.id)).toEqual(["pty-1"])
    expect(terminal.operationError()).toBeUndefined()
    expect(calls.list).toHaveBeenCalledTimes(2)
  })

  test.each(["v1", "v2"] as const)("a temporary %s terminal list failure gets one same-scope read", async (protocol) => {
    const retried = deferred<void>()
    let attempts = 0
    const { terminal, connected, calls, protocol: selectProtocol } = terminalHarness({
      async list() {
        if (++attempts === 1) {
          if (protocol === "v1") return { response: new Response(null, { status: 503 }) }
          throw new ClientError("UnexpectedStatus", { cause: { status: 503 } })
        }
        retried.resolve()
        return { data: [{ id: "pty-2", title: "Recovered" }], response: new Response() }
      },
    })
    selectProtocol(Promise.resolve(protocol))
    connected()
    await terminal.new()
    await terminal.new()
    connected()
    await retried.promise
    await Bun.sleep(0)
    expect(terminal.all().map(({ id, title }) => [id, title])).toEqual([["pty-2", "Recovered"]])
    expect(calls.list).toHaveBeenCalledTimes(2)
    expect(calls.list.mock.calls[0]).toEqual(calls.list.mock.calls[1])
    expect(calls.update).toHaveBeenCalledTimes(0)
    expect(calls.remove).toHaveBeenCalledTimes(0)
  })

  test.each([[401, 1], [503, 2]])("terminal list status %i is bounded to %i reads", async (status, attempts) => {
    const { terminal, connected, calls } = terminalHarness({
      list: async () => { throw new ClientError("UnexpectedStatus", { cause: { status } }) },
    })
    connected()
    await terminal.new()
    connected()
    await new Promise((done) => setTimeout(done, 350))
    expect(calls.list).toHaveBeenCalledTimes(attempts)
    expect(terminal.all().map((pty) => pty.id)).toEqual(["pty-1"])
  })

  test("clearing the terminal store prevents a pending network read retry", async () => {
    const failed = deferred<void>()
    const { terminal, connected, calls } = terminalHarness({
      async list() {
        failed.resolve()
        throw new TypeError("Failed to fetch")
      },
    })
    connected()
    await terminal.new()
    connected()
    await failed.promise
    await new Promise((done) => setTimeout(done, 0))
    terminal.clear()
    await new Promise((done) => setTimeout(done, 190))
    expect(calls.list).toHaveBeenCalledTimes(1)
    expect(terminal.all()).toEqual([])
  })

  test("a peer title update preserves local viewport and active selection during a resize", async () => {
    const resizing = deferred<unknown>()
    const { terminal, renamed, calls } = terminalHarness({ update: () => resizing.promise })
    await terminal.new()
    await terminal.new()
    const viewport = { id: "pty-1", buffer: "retained output", rows: 25, cols: 90, cursor: 5, scrollY: 7 }
    const resize = terminal.update(viewport)
    renamed("foreign", "Foreign title")
    renamed("pty-1", "Peer title")
    resizing.resolve({})
    await resize
    expect(terminal.all()).toHaveLength(2)
    expect(terminal.all()[0]).toMatchObject({ ...viewport, title: "Peer title", titleNumber: 1 })
    expect(terminal.all()[1]?.title).toBe("Terminal 2")
    expect(terminal.active()).toBe("pty-2")
    expect(calls.update).toHaveBeenCalledTimes(1)
  })

  test("an older resize observation leaves a successful local rename intact", async () => {
    const writing = deferred<unknown>()
    const { terminal, renamed } = terminalHarness({ update: () => writing.promise })
    await terminal.new()
    const rename = terminal.update({ id: "pty-1", title: "Local title" })
    renamed("pty-1", "Terminal 1")
    expect(terminal.all()[0]?.title).toBe("Local title")
    writing.resolve({})
    await rename
    expect(terminal.all()[0]?.title).toBe("Local title")
  })

  test("a failed local rename leaves the latest peer title and reports the failure", async () => {
    const writing = deferred<unknown>()
    const { terminal, renamed, calls } = terminalHarness({ update: () => writing.promise })
    await terminal.new()
    const rename = terminal.update({ id: "pty-1", title: "Local title" })
    renamed("pty-1", "Peer title")
    writing.reject(new Error("write unavailable"))
    await rename
    expect(terminal.all()[0]?.title).toBe("Peer title")
    expect(terminal.operationError()?.operation).toBe("update")
    expect(calls.get).toHaveBeenCalledTimes(1)
  })

  test("the observed local rename settles a lost reply and a later peer title wins", async () => {
    const writing = deferred<unknown>()
    const { terminal, renamed, calls } = terminalHarness({ update: () => writing.promise })
    await terminal.new()
    const rename = terminal.update({ id: "pty-1", title: "Local title" })
    renamed("pty-1", "Local title")
    renamed("pty-1", "Peer title")
    writing.reject(new Error("lost response"))
    await rename
    expect(terminal.all()[0]?.title).toBe("Peer title")
    expect(terminal.operationError()).toBeUndefined()
    expect(calls.get).toHaveBeenCalledTimes(0)
  })

  test("a failed rename receipt is resolved by an authoritative title match", async () => {
    for (const protocol of ["v1", "v2"] as const) {
      const { terminal, calls, protocol: selectProtocol } = terminalHarness({
        update: async () => { throw new Error("lost response") },
        get: async () => ({ data: { id: "pty-1", title: "Confirmed title" } }),
      })
      selectProtocol(Promise.resolve(protocol))
      await terminal.new()
      await terminal.update({ id: "pty-1", title: "Confirmed title" })
      expect(calls.update).toHaveBeenCalledTimes(1)
      expect(calls.get).toHaveBeenCalledTimes(1)
      expect(terminal.all()[0]?.title).toBe("Confirmed title")
      expect(terminal.operationError()).toBeUndefined()
      expect(terminal.pending("update", "pty-1")).toBe(false)
    }
  })

  test("an absent or mismatched readback does not confirm an attempted rename", async () => {
    const { terminal, calls } = terminalHarness({
      update: async () => { throw new Error("write unavailable") },
      get: async () => ({ data: { id: "different-pty", title: "Attempted title" } }),
    })
    await terminal.new()
    const before = terminal.all()[0]?.title
    await terminal.update({ id: "pty-1", title: "Attempted title" })
    expect(calls.update).toHaveBeenCalledTimes(1)
    expect(calls.get).toHaveBeenCalledTimes(1)
    expect(terminal.all()[0]?.title).toBe(before)
    expect(terminal.operationError()?.operation).toBe("update")
  })

  test("a rename readback cannot report a failure after the originating PTY retires", async () => {
    const reading = deferred<CreatedPTY>()
    const started = deferred<void>()
    const { terminal, calls } = terminalHarness({
      update: async () => { throw new Error("lost response") },
      get: () => { started.resolve(); return reading.promise },
    })
    await terminal.new()
    const update = terminal.update({ id: "pty-1", title: "Pending title" })
    await started.promise
    await terminal.close("pty-1")
    reading.resolve({})
    await update
    expect(calls.update).toHaveBeenCalledTimes(1)
    expect(terminal.all()).toEqual([])
    expect(terminal.operationError()).toBeUndefined()
  })

  test("creation failure clears busy state and exposes a safe, dismissible receipt", async () => {
    const { terminal } = terminalHarness({ create: async () => { throw new Error("private transport detail") } })
    await terminal.new({ focus: true })
    expect(terminal.all()).toEqual([])
    expect(terminal.pending("create")).toBe(false)
    expect(terminal.operationError()?.operation).toBe("create")
    expect(JSON.stringify(terminal.operationError())).not.toContain("private transport detail")
    terminal.dismissOperationError()
    expect(terminal.operationError()).toBeUndefined()
  })

  test("missing identifiers are not silently reported as successful creation", async () => {
    const { terminal } = terminalHarness({ create: async () => ({ data: {} }) })
    await terminal.new()
    expect(terminal.operationError()?.operation).toBe("create")
    expect(terminal.all()).toEqual([])
  })

  test("duplicate creation clicks share the pending operation", async () => {
    const pending = deferred<CreatedPTY>()
    const { terminal, calls } = terminalHarness({ create: () => pending.promise })
    const first = terminal.new()
    const second = terminal.new()
    await Promise.resolve()
    expect(terminal.pending("create")).toBe(true)
    expect(calls.create).toHaveBeenCalledTimes(1)
    pending.resolve({ data: { id: "one" } })
    await first
    await second
    expect(terminal.pending("create")).toBe(false)
    expect(terminal.all().map((item) => item.id)).toEqual(["one"])
  })

  test("failed close retains the active tab and its contents", async () => {
    const { terminal } = terminalHarness({ remove: async () => { throw new Error("close unavailable") } })
    await terminal.new()
    await terminal.update({ id: "pty-1", buffer: "retained output" })
    await terminal.close("pty-1")
    expect(terminal.active()).toBe("pty-1")
    expect(terminal.all()[0]?.buffer).toBe("retained output")
    expect(terminal.operationError()?.operation).toBe("close")
    expect(terminal.pending("close", "pty-1")).toBe(false)
  })

  test("close removes the tab only after acknowledgement and suppresses duplicate requests", async () => {
    const pending = deferred<unknown>()
    const { terminal, calls } = terminalHarness({ remove: () => pending.promise })
    await terminal.new()
    await terminal.new()
    const first = terminal.close("pty-2")
    const second = terminal.close("pty-2")
    await Promise.resolve()
    expect(terminal.all()).toHaveLength(2)
    expect(terminal.pending("close", "pty-2")).toBe(true)
    expect(calls.remove).toHaveBeenCalledTimes(1)
    pending.resolve({ data: true })
    await first
    await second
    expect(terminal.all().map((item) => item.id)).toEqual(["pty-1"])
    expect(terminal.active()).toBe("pty-1")
  })

  test("a confirmed exit event prevents a late close rejection from claiming failure", async () => {
    const pending = deferred<unknown>()
    const { terminal, exited } = terminalHarness({ remove: () => pending.promise })
    await terminal.new()
    const closing = terminal.close("pty-1")
    await Promise.resolve()
    exited("pty-1")
    pending.reject(new Error("already exited"))
    await closing
    expect(terminal.all()).toEqual([])
    expect(terminal.operationError()).toBeUndefined()
  })

  test("a dropped close reply is reconciled by an exact terminal not-found read", async () => {
    for (const protocol of ["v1", "v2"] as const) {
      const missing = Object.assign(new Error("Terminal not found"), { _tag: "PtyNotFoundError", ptyID: "pty-2" })
      const { terminal, calls, protocol: selectProtocol } = terminalHarness({
        remove: async () => { throw new Error("lost reply") },
        get: async () => {
          if (protocol === "v2") throw missing
          return { response: { status: 404 }, error: missing }
        },
      })
      selectProtocol(Promise.resolve(protocol))
      await terminal.new()
      await terminal.new()
      await terminal.close("pty-2")
      expect(calls.remove).toHaveBeenCalledTimes(1)
      expect(calls.get).toHaveBeenCalledTimes(1)
      expect(terminal.all().map((item) => item.id)).toEqual(["pty-1"])
      expect(terminal.active()).toBe("pty-1")
      expect(terminal.operationError()).toBeUndefined()
    }
  })

  test("a peer deletion removes only the matching tab and its obsolete error", async () => {
    const { terminal, calls, deleted } = terminalHarness({
      remove: async () => { throw new Error("close unavailable") },
    })
    await terminal.new()
    await terminal.new()
    await terminal.update({ id: "pty-1", buffer: "retained terminal output" })
    await terminal.close("pty-2")
    expect(terminal.operationError()?.terminalID).toBe("pty-2")
    deleted("different-pty")
    expect(terminal.all()).toHaveLength(2)
    deleted("pty-2")
    deleted("pty-2")
    expect(terminal.all().map((item) => item.id)).toEqual(["pty-1"])
    expect(terminal.all()[0]?.buffer).toBe("retained terminal output")
    expect(terminal.active()).toBe("pty-1")
    expect(terminal.operationError()).toBeUndefined()
    expect(calls.remove).toHaveBeenCalledTimes(1)
  })

  test("a deletion event settles the local tab even before a close reply is lost", async () => {
    const pending = deferred<unknown>()
    const { terminal, calls, deleted } = terminalHarness({ remove: () => pending.promise })
    await terminal.new()
    const closing = terminal.close("pty-1")
    await Promise.resolve()
    deleted("pty-1")
    expect(terminal.all()).toEqual([])
    pending.reject(new Error("lost close reply"))
    await closing
    expect(terminal.operationError()).toBeUndefined()
    expect(calls.get).toHaveBeenCalledTimes(0)
  })

  test("a failed close keeps its tab if the not-found receipt names a different terminal", async () => {
    const { terminal, calls } = terminalHarness({
      remove: async () => { throw new Error("close unavailable") },
      get: async () => {
        throw Object.assign(new Error("Terminal not found"), { _tag: "PtyNotFoundError", ptyID: "different-pty" })
      },
    })
    await terminal.new()
    await terminal.close("pty-1")
    expect(calls.get).toHaveBeenCalledTimes(1)
    expect(terminal.active()).toBe("pty-1")
    expect(terminal.operationError()?.operation).toBe("close")
  })

  test("an older failed update cannot overwrite a later successful edit", async () => {
    const firstReply = deferred<unknown>()
    const secondReply = deferred<unknown>()
    let request = 0
    const { terminal } = terminalHarness({ update: () => ++request === 1 ? firstReply.promise : secondReply.promise })
    await terminal.new()
    const first = terminal.update({ id: "pty-1", title: "first" })
    const second = terminal.update({ id: "pty-1", title: "second" })
    await Promise.resolve()
    secondReply.resolve({ data: {} })
    await second
    firstReply.reject(new Error("old write failed"))
    await first
    expect(terminal.all()[0]?.title).toBe("second")
    expect(terminal.operationError()).toBeUndefined()
    expect(terminal.pending("update", "pty-1")).toBe(false)
  })

  test("cloning rechecks the source index after a tab reorder", async () => {
    const pending = deferred<CreatedPTY>()
    let create = 0
    const { terminal } = terminalHarness({ create: async () => ++create <= 2
      ? { data: { id: `pty-${create}` } } : pending.promise })
    await terminal.new()
    await terminal.new()
    const cloning = terminal.clone("pty-1")
    terminal.move("pty-1", 1)
    pending.resolve({ data: { id: "replacement" } })
    await cloning
    expect(terminal.all().map((item) => item.id)).toEqual(["pty-2", "replacement"])
    expect(terminal.active()).toBe("pty-2")
  })

  test("late errors remain attached to their original workspace binding", async () => {
    const pending = deferred<unknown>()
    const first = terminalHarness({ scope: "server:first" as ServerScope, remove: () => pending.promise })
    const second = terminalHarness({ scope: "server:second" as ServerScope })
    await first.terminal.new()
    await second.terminal.new()
    const closing = first.terminal.close("pty-1")
    pending.reject(new Error("first server offline"))
    await closing
    expect(first.terminal.operationError()?.operation).toBe("close")
    expect(second.terminal.operationError()).toBeUndefined()
    expect(second.calls.remove).toHaveBeenCalledTimes(0)
    expect(second.terminal.all()).toHaveLength(1)
  })
})
