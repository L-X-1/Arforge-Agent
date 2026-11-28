import { afterEach, beforeAll, expect, mock, test } from "bun:test"
import { createRoot } from "solid-js"
import {
  beginControlOperation,
  listPendingControlOperations,
  runControlOperation,
  settleControlOperation,
  type ControlOperationSpec,
} from "./control-operation-intent"
import { startControlOperationRecovery } from "./control-operation-recovery"
import { requestSessionRevert, requestSessionUnrevert } from "./session-revert-control"
import type { OperationsApi } from "./server"

const owner = (user: string) => ({
  platform: "web" as const,
  persistenceScope: JSON.stringify(["http://auth", "tenant", user]),
})
let platform = owner("A")
let principalStorage: typeof import("./persist").principalStorage
let Recovery: typeof import("../components/control-operation-recovery").ControlOperationRecovery
const notices: { requestID: string; hasApprovalAction: boolean }[] = []
const registered: { directory: string; scope: string }[] = []
let readSession = async (_input: { sessionID: string }) => undefined as
  { id: string; location: { directory: string } } | undefined
const disposers: (() => void)[] = []
const originalFetch = globalThis.fetch
const originalStorage = globalThis.localStorage

function memoryStorage() {
  const values = new Map<string, string>()
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
    key: (index: number) => [...values.keys()][index] ?? null,
    get length() {
      return values.size
    },
  }
}

const spec: ControlOperationSpec = {
  server: "local",
  project: "/repo",
  location: "/repo",
  kind: "worktree.create",
  input: {},
}
const status = (requestID: string, operation = "worktree.create") => ({
  runID: "run_owned",
  actionID: "act_owned",
  requestID,
  operation,
  phase: "waiting_for_confirmation",
  recovery: "awaiting_authorization",
  canApprove: true,
})
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

beforeAll(async () => {
  mock.module("@/context/platform", () => ({ usePlatform: () => platform }))
  mock.module("@/context/global", () => ({
    useGlobal: () => ({
      servers: { list: () => [{ http: { url: "http://backend.test" } }] },
      ensureServerCtx: () => ({
        sdk: { scope: "local", operationsApi: { sessions: { get: (input: { sessionID: string }) => readSession(input) } } },
      }),
    }),
  }))
  mock.module("@/context/language", () => ({ useLanguage: () => ({ t: (key: string) => key }) }))
  mock.module("@/utils/control-operation-notice", () => ({
    showControlOperationStatusNotice: (value: { requestID: string }, _translate: unknown, action?: () => void) =>
      notices.push({ requestID: value.requestID, hasApprovalAction: !!action }),
  }))
  mock.module("@/components/control-approval/control-approval-center", () => ({
    useControlApprovalLauncher: () => ({
      registerLocation: (directory: string, scope: string) => registered.push({ directory, scope }),
      open: () => {},
    }),
  }))
  principalStorage = (await import("./persist")).principalStorage
  Recovery = (await import("../components/control-operation-recovery")).ControlOperationRecovery
})

afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose())
  globalThis.fetch = originalFetch
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: originalStorage })
  notices.length = 0
  registered.length = 0
  readSession = async () => undefined
})

test("same operation has distinct A/B request IDs, unchanged digests, and captured settlement", async () => {
  const storage = memoryStorage()
  const legacy = await beginControlOperation(spec, { storage })
  const a = { storage: principalStorage(owner("A"), storage) }
  const first = await beginControlOperation(spec, a)
  const b = { storage: principalStorage(owner("B"), storage) }
  expect((await listPendingControlOperations(b)).intents).toEqual([])
  const second = await beginControlOperation(spec, b)
  expect(new Set([first.requestID, second.requestID, legacy.requestID]).size).toBe(3)
  expect(first.bindingDigest).toBe(second.bindingDigest)
  expect(first.inputDigest).toBe(second.inputDigest)
  expect((await beginControlOperation(spec, { storage: principalStorage(owner("A"), storage) })).requestID).toBe(
    first.requestID,
  )
  settleControlOperation(first, a)
  expect((await listPendingControlOperations(b)).intents.map((intent) => intent.requestID)).toEqual([second.requestID])
  expect((await listPendingControlOperations(a)).intents).toEqual([])
  expect((await listPendingControlOperations({ storage })).intents.map((intent) => intent.requestID)).toEqual([
    legacy.requestID,
  ])
  await runControlOperation(second, async () => ({ directory: "/repo/new" }), b)
  expect((await listPendingControlOperations(b)).intents).toEqual([])
})

test("session revert and unrevert propagate captured storage through begin and settlement", async () => {
  const storage = memoryStorage()
  const a = { storage: principalStorage(owner("A"), storage) }
  const b = { storage: principalStorage(owner("B"), storage) }
  const ids: string[] = []
  const api = {
    controlledSessions: {
      status: async () => { throw new Error("Status was not available") },
      revert: async (request: { requestID: string }) => {
        ids.push(request.requestID)
        return status(request.requestID, "session.revert")
      },
      unrevert: async (request: { requestID: string }) => ({
        ...status(request.requestID, "session.unrevert"),
        phase: "completed",
        recovery: "none",
        canApprove: false,
        result: { kind: "session.unrevert", completed: true },
      }),
    },
  } as unknown as OperationsApi
  const common = {
    api,
    server: "local",
    project: "/repo",
    location: { directory: "/repo" },
    sessionID: "ses_same",
    messageID: "msg_same",
  }
  await requestSessionRevert({ ...common, options: a })
  await requestSessionRevert({ ...common, options: b })
  await requestSessionRevert({ ...common, options: a })
  expect(ids[0]).not.toBe(ids[1])
  expect(ids[2]).toBe(ids[0])
  expect(await requestSessionUnrevert({ ...common, options: b })).toEqual({ state: "completed", value: true })
  expect((await listPendingControlOperations(b)).intents.map((intent) => intent.requestID)).toEqual([ids[1]])
  expect((await listPendingControlOperations(a)).intents.map((intent) => intent.requestID)).toEqual([ids[0]])
  expect((await listPendingControlOperations({ storage })).intents).toEqual([])
})

test("a repeated history change reads its exact prior receipt before opening a new request", async () => {
  const options = { storage: memoryStorage() }
  const submitted: string[] = []
  const lookedUp: string[] = []
  let completed = false
  let currentTarget: string | undefined
  const api = {
    sessions: {
      get: async () => ({
        id: "ses_same",
        location: { directory: "/repo" },
        revert: currentTarget ? { messageID: currentTarget } : undefined,
      }),
    },
    controlledSessions: {
      status: async (request: { requestID: string; directory: string }) => {
        expect(request.directory).toBe("/repo")
        lookedUp.push(request.requestID)
        const pending = status(request.requestID, "session.revert")
        return completed ? {
          ...pending, phase: "completed", recovery: "none", canApprove: false,
          result: { kind: "session.revert", completed: true },
        } : pending
      },
      revert: async (request: { requestID: string }) => {
        submitted.push(request.requestID)
        return status(request.requestID, "session.revert")
      },
    },
  } as unknown as OperationsApi
  const request = () => requestSessionRevert({
    api, options, server: "local", project: "/repo", location: { directory: "/repo" },
    sessionID: "ses_same", messageID: "msg_same",
  })
  await request()
  const original = submitted[0]
  expect((await request()).state).toBe("status")
  expect(submitted).toEqual([original])
  expect(lookedUp).toEqual([original])

  completed = true
  // The approved change was subsequently undone on the server.
  await request()
  expect(submitted).toHaveLength(2)
  expect(submitted[1]).not.toBe(original)
  expect(lookedUp).toEqual([original, original])

  currentTarget = "msg_same"
  expect(await request()).toEqual({ state: "completed", value: true })
  expect(submitted).toHaveLength(2)
  expect((await listPendingControlOperations(options)).intents).toEqual([])
})

test("aborted recovery discards a late result and does not look up subsequent intents", async () => {
  const storage = memoryStorage()
  await beginControlOperation(spec, { storage })
  await beginControlOperation({ ...spec, input: { name: "second" } }, { storage })
  const controller = new AbortController()
  let calls = 0
  await expect(
    startControlOperationRecovery(
      [
        {
          scope: "local",
          lookup: async (input) => {
            calls++
            controller.abort()
            return status(input.requestID)
          },
        },
      ],
      { storage, signal: controller.signal },
    ),
  ).rejects.toMatchObject({ name: "AbortError" })
  expect(calls).toBe(1)
  expect((await listPendingControlOperations({ storage })).intents).toHaveLength(2)
})

test("storage SecurityError is deferred to the action without dropping or unscoping its intent", async () => {
  let reads = 0
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() {
      reads++
      throw new DOMException("storage denied", "SecurityError")
    },
  })
  const options = { storage: principalStorage(owner("A")) }
  expect(options.storage).toBeDefined()
  expect(principalStorage({ platform: "web" })).toBeUndefined()
  expect(principalStorage({ platform: "desktop" })).toBeUndefined()
  expect(reads).toBe(0)
  await expect(beginControlOperation(spec, options)).rejects.toMatchObject({ name: "SecurityError" })
  expect(reads).toBe(1)
  await expect(startControlOperationRecovery([], options)).rejects.toMatchObject({ name: "SecurityError" })
  expect(reads).toBe(2)
})

test("real recovery root cancels A on unmount; B cannot enumerate A or receive its late notice", async () => {
  const storage = memoryStorage()
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage })
  const a = await beginControlOperation(spec, { storage: principalStorage(owner("A"), storage) })
  const pending: { url: string; signal?: AbortSignal | null; resolve: (response: Response) => void }[] = []
  globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((resolve) => {
      pending.push({ url: String(url), signal: init?.signal, resolve })
    })) as typeof fetch
  const mount = (user: string) => {
    platform = owner(user)
    return createRoot((dispose) => {
      disposers.push(dispose)
      Recovery()
      return dispose
    })
  }
  const disposeA = mount("A")
  await flush()
  expect(pending).toHaveLength(1)
  expect(pending[0].url).toContain(a.requestID)
  disposeA()
  expect(pending[0].signal?.aborted).toBe(true)
  const disposeEmptyB = mount("B")
  await flush()
  expect(pending).toHaveLength(1)
  disposeEmptyB()
  const b = await beginControlOperation(spec, { storage: principalStorage(owner("B"), storage) })
  mount("B")
  await flush()
  expect(pending).toHaveLength(2)
  expect(pending[1].url).toContain(b.requestID)
  pending[1].resolve(Response.json(status(b.requestID)))
  await flush()
  expect(notices.map((value) => value.requestID)).toEqual([b.requestID])
  // Even a transport that ignores abort cannot publish after the old root dies.
  pending[0].resolve(Response.json(status(a.requestID)))
  await flush()
  expect(notices.map((value) => value.requestID)).toEqual([b.requestID])
})

test("restored history approval only registers the matching Session directory on its original connection", async () => {
  const storage = memoryStorage()
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage })
  platform = owner("A")
  const options = { storage: principalStorage(platform, storage) }
  const valid = await beginControlOperation({
    server: "local", project: "E:\\Owned Workspace", location: "E:\\Owned Workspace",
    kind: "session.revert", input: { sessionID: "ses_owned", messageID: "msg_owned" },
  }, options)
  const mismatched = await beginControlOperation({
    server: "local", project: "E:\\Old Workspace", location: "E:\\Old Workspace",
    kind: "session.unrevert", input: { sessionID: "ses_moved" },
  }, options)
  readSession = async ({ sessionID }) => ({
    id: sessionID,
    location: { directory: sessionID === "ses_owned" ? "E:\\Owned Workspace" : "E:\\New Workspace" },
  })
  const reads: string[] = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    expect(init?.method ?? "GET").toBe("GET")
    const url = new URL(String(input))
    const requestID = url.pathname.split("/").at(-1)!
    reads.push(requestID)
    return Response.json(status(requestID, url.searchParams.get("operation")!))
  }) as typeof fetch
  createRoot((dispose) => {
    disposers.push(dispose)
    Recovery()
  })
  for (let attempt = 0; attempt < 100 && notices.length < 2; attempt++) {
    await flush()
  }
  expect(notices).toHaveLength(2)
  expect(reads.sort()).toEqual([valid.requestID, mismatched.requestID].sort())
  expect(registered).toEqual([{ directory: "E:\\Owned Workspace", scope: "local" }])
  expect(notices.find((notice) => notice.requestID === valid.requestID)?.hasApprovalAction).toBe(true)
  expect(notices.find((notice) => notice.requestID === mismatched.requestID)?.hasApprovalAction).toBe(false)
})
