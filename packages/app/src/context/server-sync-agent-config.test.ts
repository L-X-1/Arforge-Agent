import { afterEach, expect, mock, test } from "bun:test"
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query"
import { createComponent } from "solid-js"
import { render } from "solid-js/web"
import type { ServerSDK, ServerEvent } from "./server-sdk"
import { ServerScope } from "@/utils/server-scope"
import { pathKey } from "@/utils/path-key"
import { ServerConnection } from "./server"
import { resolveAgentSelection } from "./local-agent"

await mock.module("./language", () => ({ useLanguage: () => ({ t: (key: string) => key }) }))
await mock.module("@/utils/toast", () => ({ showToast() {} }))
await mock.module("@/utils/persist", () => ({
  Persist: { serverWorkspace: (...parts: unknown[]) => parts },
  persisted: (_target: unknown, store: unknown[]) => [store[0], store[1], null, () => true],
}))

const { createServerSyncContextInner } = await import("./server-sync")
const { adaptServerEvent } = await import("./server-sdk")
const root = "C:/owned/agent-config"
const nested = `${root}/nested`
const unrelated = `${root}-other`
const agent = { name: "owned-reviewer", mode: "primary", native: false, hidden: false, options: {}, permission: [] }
const build = { ...agent, name: "build", native: true }
const cleanups: (() => void)[] = []
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()))
const flush = async () => {
  for (let attempt = 0; attempt < 10; attempt++) await new Promise((done) => setTimeout(done, 0))
}

function fixture(name: string) {
  const scope = ServerScope.fromServerKey(ServerConnection.Key.make(name))
  let listener: ((event: { name: string; details: ServerEvent }) => void) | undefined
  let disabled = false
  const reads: string[] = []
  const modelReads: (string | undefined)[] = []
  let holdDirectoryModelRead: Promise<void> | undefined
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  })
  const data = async () => ({ data: [] })
  const legacy = {
    global: { config: { get: async () => ({ data: {} }) } },
    config: { get: async () => ({ data: {} }) },
    provider: { auth: async () => ({ data: {} }) },
    lsp: { status: data },
  }
  // Only transport/storage boundaries are fixtures; real sync, Query and directory owners run below.
  // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
  const sdk = {
    scope,
    server: { type: "http", http: { url: `http://${scope}.invalid` } },
    protocol: Promise.resolve("v2"),
    client: legacy,
    createClient: () => legacy,
    event: {
      listen: (next: typeof listener) => {
        listener = next
        return () => {
          listener = undefined
        }
      },
      start() {},
    },
    api: {
      agent: {
        list: async (input: { location: { directory: string } }) => {
          const directory = input.location.directory
          reads.push(directory)
          return {
            data: disabled && (directory === root || directory.startsWith(root + "/")) ? [build] : [build, agent],
          }
        },
      },
      provider: { list: data },
      model: {
        list: async (input?: { location?: { directory: string } }) => {
          const directory = input?.location?.directory
          modelReads.push(directory)
          if (directory === root && holdDirectoryModelRead) {
            const held = holdDirectoryModelRead
            holdDirectoryModelRead = undefined
            await held
          }
          return data()
        },
        default: async () => ({ data: {} }),
      },
      path: {
        get: async (input?: { location: { directory: string } }) => ({
          directory: input?.location.directory ?? root,
          worktree: root,
          state: "",
          config: "",
          home: "",
        }),
      },
      project: { list: async () => [], current: async () => ({ id: "prj_owned" }) },
      session: { active: async () => ({}), list: data },
      file: { list: async (input: { location: unknown }) => ({ location: input.location, data: [] }) },
      vcs: { get: async () => ({ data: {} }) },
      command: { list: data },
      reference: { list: data },
      permission: { request: { list: data } },
      question: { request: { list: data } },
      mcp: { list: data, resource: { catalog: async () => ({ data: { resources: [] } }) } },
    },
  } as unknown as ServerSDK
  let sync!: ReturnType<typeof createServerSyncContextInner>
  const host = document.createElement("div")
  const dispose = render(
    () =>
      createComponent(QueryClientProvider, {
        client,
        get children() {
          return createComponent(() => {
            sync = createServerSyncContextInner(sdk)
            return null
          }, {})
        },
      }),
    host,
  )
  cleanups.push(() => {
    dispose()
    client.clear()
    host.remove()
  })
  return {
    sync,
    client,
    reads,
    modelReads,
    dispose,
    holdModels(until: Promise<void>) {
      holdDirectoryModelRead = until
    },
    connected() {
      listener?.({
        name: "global",
        details: adaptServerEvent({ id: "evt_connected", type: "server.connected", data: {} } as Parameters<typeof adaptServerEvent>[0]),
      })
    },
    disable: () => {
      disabled = true
    },
    emit(directory: string, configUpdated = true) {
      listener?.({
        name: directory,
        details: adaptServerEvent({
          id: "evt_a04",
          type: "catalog.updated",
          created: Date.now(),
          data: {},
          metadata: { configUpdated },
          location: { directory, project: { id: "prj_owned", directory: root } },
        } as Parameters<typeof adaptServerEvent>[0]),
      })
    },
  }
}

test("a committed external config event refreshes open Agents and descendants without navigation or another source", async () => {
  const a = fixture("a04-server-a")
  const b = fixture("a04-server-b")
  const [current] = a.sync.child(root)
  const [child] = a.sync.child(nested)
  const [other] = a.sync.child(unrelated)
  const [foreign] = b.sync.child(root)
  await flush()
  expect(current.agent.map((item) => item.name)).toEqual(["build", "owned-reviewer"])
  const before = a.reads.length
  const foreignReads = b.reads.length
  a.disable()
  a.emit(String.raw`C:\owned\agent-config`, false)
  await flush()
  expect(a.reads.length).toBe(before)
  a.emit(String.raw`C:\owned\agent-config`)
  await flush()
  expect(a.reads.slice(before).sort()).toEqual([root, nested].sort())
  for (const state of [current, child]) {
    expect(state.agent.map((item) => item.name)).toEqual(["build"])
    expect(resolveAgentSelection(state.agent, { selected: "owned-reviewer", fallback: "build" })).toEqual({
      current: undefined,
      selected: "owned-reviewer",
      unavailable: "owned-reviewer",
    })
  }
  expect(other.agent.map((item) => item.name)).toEqual(["build", "owned-reviewer"])
  expect(foreign.agent.map((item) => item.name)).toEqual(["build", "owned-reviewer"])
  expect(b.reads.length).toBe(foreignReads)
})

test("a retired source cannot refresh a replacement through its old catalog listener", async () => {
  const old = fixture("a04-retired")
  old.sync.child(root)
  await flush()
  old.dispose()
  const current = fixture("a04-retired")
  const [state] = current.sync.child(root)
  await flush()
  const reads = current.reads.length
  old.disable()
  old.emit(root)
  await flush()
  expect(current.reads.length).toBe(reads)
  expect(state.agent.map((item) => item.name)).toEqual(["build", "owned-reviewer"])
})

test("reconnecting refreshes the owning provider catalog before its earlier model read settles", async () => {
  const source = fixture("catalog-reconnect")
  const other = fixture("catalog-other-source")
  source.sync.child(root)
  other.sync.child(root)
  await flush()
  source.connected()
  await flush()
  const foreignReads = other.modelReads.length
  const previous = source.modelReads.length
  const hold = Promise.withResolvers<void>()
  const query = source.sync.queryOptions.providers(pathKey(root))
  source.holdModels(hold.promise)
  const oldRefresh = source.client.invalidateQueries({ queryKey: query.queryKey, exact: true })
  try {
    await flush()
    expect(source.modelReads.slice(previous)).toEqual([root])
    source.connected()
    await flush()
    expect(source.modelReads.slice(previous).filter((directory) => directory === root)).toEqual([root, root])
    expect(source.client.getQueryState(query.queryKey)?.fetchStatus).toBe("idle")
    expect(other.modelReads.length).toBe(foreignReads)
  } finally {
    hold.resolve()
    await oldRefresh
  }
})
