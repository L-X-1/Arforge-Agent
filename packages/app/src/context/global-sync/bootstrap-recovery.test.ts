import { afterEach, expect, mock, test } from "bun:test"
import { QueryClient } from "@tanstack/solid-query"
import { createStore } from "solid-js/store"
import { ClientError } from "@arforge-ai/client"
import type { ServerApi } from "@/utils/server"
import type { State, VcsCache } from "./types"
import type { ArforgeClient } from "@arforge-ai/sdk/v2/client"
import { ServerScope } from "@/utils/server-scope"
import type { ToastOptions } from "@arforge-ai/ui/toast"
import { createRequestLifetime } from "../request-lifetime"

const notices: ToastOptions[] = []
const dismissed: number[] = []
let nextToastID = 0
mock.module("@/utils/toast", () => ({
  showToast: (notice: ToastOptions) => {
    notices.push(notice)
    return ++nextToastID
  },
}))
mock.module("@arforge-ai/ui/toast", () => ({ toaster: { dismiss: (id: number) => dismissed.push(id) } }))
const { bootstrapDirectory, clearDirectoryBootstrap } = await import("./bootstrap")
const clients: QueryClient[] = []
const flush = async () => {
  for (let index = 0; index < 8; index++) await new Promise<void>((resolve) => setTimeout(resolve, 0))
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((yes) => {
    resolve = yes
  })
  return { promise, resolve }
}
afterEach(() => {
  for (const client of clients.splice(0)) client.clear()
  clearDirectoryBootstrap(ServerScope.local, "/owned")
  notices.splice(0)
  dismissed.splice(0)
  nextToastID = 0
})

function fixture(
  options: {
    directory?: string
    vcs?: () => Promise<unknown>
    config?: () => Promise<unknown>
    permissions?: () => Promise<unknown>
    session?: () => Promise<unknown>
    agent?: () => Promise<unknown>
    provider?: () => Promise<unknown>
    models?: () => Promise<unknown>
    defaultModel?: () => Promise<unknown>
    path?: () => Promise<unknown>
    mcpStatus?: () => Promise<unknown>
    mcpResources?: () => Promise<unknown>
    onRetry?: () => void
    beforeCurrent?: () => void
  } = {},
) {
  let alive = true
  const directory = options.directory ?? "/owned"
  const page = new EventTarget()
  const lifetime = createRequestLifetime(page)
  const provider = { all: new Map(), connected: [], default: {} }
  const path = { state: "", config: "", worktree: directory, directory, home: "/home" }
  const [state, setStore] = createStore<State>({
    status: "loading",
    agent: [],
    command: [],
    reference: [],
    project: "",
    projectMeta: undefined,
    icon: undefined,
    provider_ready: true,
    provider,
    config: {},
    path,
    session: [],
    sessionTotal: 0,
    session_list_status: "loading",
    session_status: {},
    session_working: () => false,
    session_diff: {},
    todo: {},
    permission: {},
    question: {},
    mcp_ready: true,
    mcp: {},
    mcp_resource: {},
    lsp_ready: true,
    lsp: [],
    vcs: undefined,
    limit: 5,
    message: {},
    session_message: {},
    part: {},
    part_text_accum_delta: {},
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  clients.push(client)
  const api = {
    agent: { list: options.agent ?? (async () => ({ location: {}, data: [] })) },
    command: { list: async () => ({ location: {}, data: [] }) },
    mcp: {
      list: options.mcpStatus ?? (async () => ({ location: {}, data: [] })),
      resource: { catalog: options.mcpResources ?? (async () => ({ location: {}, data: { resources: [] } })) },
    },
    provider: { list: options.provider ?? (async () => ({ location: {}, data: [] })) },
    model: {
      list: options.models ?? (async () => ({ location: {}, data: [] })),
      default: options.defaultModel ?? (async () => ({ location: {}, data: null })),
    },
    permission: { request: { list: options.permissions ?? (async () => ({ location: {}, data: [] })) } },
    session: { get: options.session },
    question: { request: { list: async () => ({ location: {}, data: [] }) } },
    project: { current: async () => ({ id: "owned-project", directory }) },
    path: { get: options.path ?? (async () => path) },
    reference: { list: async () => ({ location: {}, data: [] }) },
    vcs: { get: options.vcs ?? (async () => ({ location: {}, data: { branch: "owned" } })) },
  } as unknown as ServerApi
  const sdk = { config: { get: options.config ?? (async () => ({ data: {} })) } } as unknown as ArforgeClient
  const input: Parameters<typeof bootstrapDirectory>[0] = {
    directory,
    scope: ServerScope.local,
    mcp: !!(options.mcpResources || options.mcpStatus),
    sdk,
    api,
    store: state,
    setStore,
    vcsCache: { setStore() {} } as unknown as VcsCache,
    loadSessions() {},
    translate: (key) => key,
    global: {
      config: {},
      path: options.path ? { ...path, directory: "/unrelated" } : path,
      project: [{ id: "owned-project", worktree: directory }] as never[],
      provider,
    },
    queryClient: client,
    protocol: Promise.resolve("v2"),
    retry: options.onRetry ? { canRun: () => alive && lifetime.active(), run: options.onRetry } : undefined,
  }
  return {
    state,
    start: () => {
      const current = lifetime.capture()
      return bootstrapDirectory({
        ...input,
        isCurrent: () => {
          options.beforeCurrent?.()
          return alive && current()
        },
      })
    },
    page,
    retire: () => {
      alive = false
    },
  }
}

test("one transient wrapped GET recovers directory bootstrap without replaying writes", async () => {
  let reads = 0
  const h = fixture({
    vcs: async () => {
      reads++
      if (reads === 1) throw new ClientError("Transport", { cause: new TypeError("Failed to fetch") })
      return { location: {}, data: { branch: "recovered" } }
    },
  })
  await h.start()
  for (let index = 0; index < 100 && h.state.status !== "complete" && notices.length === 0; index++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
  }
  expect(reads).toBe(2)
  expect(h.state.status).toBe("complete")
  expect(h.state.vcs?.branch).toBe("recovered")
  expect(notices).toHaveLength(0)
})

test("an interrupted initial MCP resource read recovers before showing a workspace failure", async () => {
  let reads = 0
  const h = fixture({
    mcpResources: async () => {
      reads++
      if (reads === 1) throw new ClientError("Transport", { cause: new TypeError("Failed to fetch") })
      return { location: {}, data: { resources: [] } }
    },
  })
  await h.start()
  for (let index = 0; index < 100 && h.state.status !== "complete" && notices.length === 0; index++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
  }
  expect(reads).toBe(2)
  expect(h.state.status).toBe("complete")
  expect(notices).toHaveLength(0)
})

test("a forbidden MCP resource read is reported without retrying it", async () => {
  let reads = 0
  const h = fixture({
    mcpResources: async () => {
      reads++
      throw { _tag: "ForbiddenError", message: "Forbidden", status: 403 }
    },
  })
  await h.start()
  for (let index = 0; index < 100 && notices.length === 0; index++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
  }
  expect(reads).toBe(1)
  expect(h.state.status).toBe("partial")
  expect(notices).toHaveLength(1)
})

test("concurrent directory query interruptions recover without a project loading warning", async () => {
  const reads = new Map<string, number>()
  const interruptedOnce = (key: string, value: unknown) => async () => {
    const count = (reads.get(key) ?? 0) + 1
    reads.set(key, count)
    if (count === 1) throw new ClientError("Transport", { cause: new TypeError("Failed to fetch") })
    return value
  }
  const catalog = { location: {}, data: [] }
  const h = fixture({
    agent: interruptedOnce("agent", catalog),
    provider: interruptedOnce("provider", catalog),
    path: interruptedOnce("path", { directory: "/owned", worktree: "/owned", home: "/home" }),
    mcpStatus: interruptedOnce("mcp", catalog),
  })
  await h.start()
  for (let index = 0; index < 100 && h.state.status !== "complete" && notices.length === 0; index++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
  }
  expect(Object.fromEntries(reads)).toEqual({ agent: 2, provider: 2, path: 2, mcp: 2 })
  expect(h.state.status).toBe("complete")
  expect(notices).toHaveLength(0)
})

test("the provider catalog only retries the individual interrupted GET", async () => {
  const reads = { provider: 0, models: 0, defaultModel: 0 }
  const recovered = deferred<void>()
  const h = fixture({
    provider: async () => {
      reads.provider++
      throw { _tag: "ForbiddenError", message: "Forbidden", status: 403 }
    },
    models: async () => {
      reads.models++
      if (reads.models === 1) throw new ClientError("Transport", { cause: new TypeError("Failed to fetch") })
      recovered.resolve()
      return { location: {}, data: [] }
    },
    defaultModel: async () => {
      reads.defaultModel++
      return { location: {}, data: null }
    },
  })
  await h.start()
  await recovered.promise
  expect(reads).toEqual({ provider: 1, models: 2, defaultModel: 1 })
  expect(notices).toHaveLength(1)
})

test("a retired workspace cannot retry the MCP resource read after an interruption", async () => {
  let reads = 0
  const interrupted = deferred<void>()
  const h = fixture({
    mcpResources: async () => {
      reads++
      interrupted.resolve()
      throw new ClientError("Transport", { cause: new TypeError("Failed to fetch") })
    },
  })
  await h.start()
  await interrupted.promise
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  h.retire()
  await new Promise<void>((resolve) => setTimeout(resolve, 140))
  expect(reads).toBe(1)
  expect(h.state.status).toBe("partial")
  expect(notices).toHaveLength(0)
})

test("a retired captured source cannot publish its held config or complete bootstrap", async () => {
  const started = deferred<void>()
  const held = deferred<{ data: { theme: string } }>()
  const h = fixture({
    config: async () => {
      started.resolve()
      return held.promise
    },
  })
  await h.start()
  await started.promise
  h.retire()
  held.resolve({ data: { theme: "old-source" } })
  await flush()
  expect(h.state.config).toEqual({})
  expect(h.state.status).toBe("partial")
  expect(notices).toHaveLength(0)
})

test("a genuine forbidden GET remains partial and visible without automatic replay", async () => {
  let reads = 0
  const h = fixture({
    vcs: async () => {
      reads++
      throw { _tag: "ForbiddenError", message: "Forbidden", status: 403 }
    },
    onRetry: () => {
      throw new Error("Forbidden reads must not offer the transport retry")
    },
  })
  await h.start()
  for (let index = 0; index < 100 && notices.length === 0; index++)
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
  expect(reads).toBe(1)
  expect(h.state.status).toBe("partial")
  expect(notices).toHaveLength(1)
  expect(notices[0]?.actions).toBeUndefined()
})

test("an exhausted project read offers one persistent retry per attempt and recovers in place", async () => {
  let online = false
  let reads = 0
  let requested = 0
  const h = fixture({
    vcs: async () => {
      reads++
      if (!online) throw new ClientError("Transport", { cause: new TypeError("Failed to fetch") })
      return { location: {}, data: { branch: "restored" } }
    },
    onRetry: () => {
      requested++
      void h.start()
    },
  })
  const waitFor = async (condition: () => boolean) => {
    for (let index = 0; index < 100 && !condition(); index++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 10))
    }
    expect(condition()).toBe(true)
  }
  const invokeNotice = (index: number) => {
    const notice = notices[index]
    expect(notice?.persistent).toBe(true)
    expect(notice?.actions).toHaveLength(1)
    expect(notice?.actions?.[0]?.label).toBe("common.retry")
    const retry = notice?.actions?.[0]?.onClick
    if (typeof retry !== "function") throw new Error("Expected a workspace retry")
    return retry
  }
  await h.start()
  await waitFor(() => notices.length === 1)
  expect(reads).toBe(3)
  const first = invokeNotice(0)
  first()
  first()
  await waitFor(() => notices.length === 2)
  expect(reads).toBe(6)
  expect(requested).toBe(1)

  online = true
  const second = invokeNotice(1)
  second()
  await waitFor(() => h.state.status === "complete")
  expect(reads).toBe(7)
  expect(requested).toBe(2)
  expect(h.state.vcs?.branch).toBe("restored")
  expect(dismissed).toEqual([1, 2])
})

test("disposing a Windows separator alias retires the original workspace retry", async () => {
  let retries = 0
  const h = fixture({
    directory: "C:\\Owned\\Project",
    vcs: async () => {
      throw new ClientError("Transport", { cause: new TypeError("Failed to fetch") })
    },
    onRetry: () => {
      retries++
    },
  })
  await h.start()
  for (let index = 0; index < 100 && notices.length === 0; index++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
  }
  const retry = notices[0]?.actions?.[0]?.onClick
  if (typeof retry !== "function") throw new Error("Expected a workspace retry")
  clearDirectoryBootstrap(ServerScope.local, "C:/Owned/Project/")
  retry()
  expect(retries).toBe(0)
  expect(dismissed).toEqual([1])
})

test("a persistent retry remains available after the same page is restored", async () => {
  let retries = 0
  const h = fixture({
    vcs: async () => {
      throw new ClientError("Transport", { cause: new TypeError("Failed to fetch") })
    },
    onRetry: () => {
      retries++
    },
  })
  await h.start()
  for (let index = 0; index < 100 && notices.length === 0; index++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
  }
  const retry = notices[0]?.actions?.[0]?.onClick
  if (typeof retry !== "function") throw new Error("Expected a workspace retry")
  h.page.dispatchEvent(new Event("pagehide"))
  retry()
  expect(retries).toBe(0)
  h.page.dispatchEvent(new Event("pageshow"))
  retry()
  expect(retries).toBe(1)
})

test("mixed load errors keep the terminal warning separate from the transport retry", async () => {
  const forbidden = Object.assign(new Error("Forbidden"), { status: 403 })
  const h = fixture({
    config: async () => {
      throw forbidden
    },
    vcs: async () => {
      throw new ClientError("Transport", { cause: new TypeError("Failed to fetch") })
    },
    onRetry: () => {},
  })
  await h.start()
  for (let index = 0; index < 100 && notices.length < 2; index++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
  }
  expect(notices).toHaveLength(2)
  expect(notices[0]?.description).toContain("Forbidden")
  expect(notices[0]?.actions).toBeUndefined()
  expect(notices[1]?.description).toContain("Transport")
  expect(notices[1]?.actions?.[0]?.label).toBe("common.retry")
})

test("a newer bootstrap generation for the same scope and directory fences its predecessor", async () => {
  const started = deferred<void>()
  const held = deferred<{ data: { model: string } }>()
  const older = fixture({
    config: async () => {
      started.resolve()
      return held.promise
    },
  })
  await older.start()
  await started.promise
  const newer = fixture({ config: async () => ({ data: { model: "owned/new-generation" } }) })
  await newer.start()
  for (let index = 0; index < 100 && newer.state.status !== "complete"; index++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
  }
  held.resolve({ data: { model: "owned/old-generation" } })
  await flush()
  expect(older.state.config).toEqual({})
  expect(older.state.status).toBe("partial")
  expect(newer.state.config).toEqual({ model: "owned/new-generation" })
  expect(newer.state.status).toBe("complete")
})

test("warm-session publication rejects a microtask retirement after the helper returns", async () => {
  const started = deferred<void>()
  const held = deferred<unknown>()
  let armed = false
  let retargeted = 0
  const h = fixture({
    permissions: async () => ({
      location: {},
      data: [{ id: "perm-owned", sessionID: "ses-owned", action: "read", resources: [] }],
    }),
    session: async () => {
      started.resolve()
      return held.promise
    },
    beforeCurrent: () => {
      if (!armed) return
      armed = false
      queueMicrotask(() => {
        retargeted++
        h.retire()
      })
    },
  })
  await h.start()
  await started.promise
  await flush()
  armed = true
  held.resolve({
    id: "ses-owned",
    projectID: "owned-project",
    agent: "build",
    title: "Owned warm session",
    model: { id: "owned-model", providerID: "owned-provider" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    location: { directory: "/owned" },
    time: { created: 1, updated: 1 },
  })
  await flush()
  expect(retargeted).toBe(1)
  expect(h.state.session).toEqual([])
  expect(h.state.permission).toEqual({})
  expect(h.state.status).toBe("partial")
  expect(notices).toHaveLength(0)
})
