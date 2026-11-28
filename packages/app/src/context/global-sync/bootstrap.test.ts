import { describe, expect, test } from "bun:test"
import { createStore } from "solid-js/store"
import { QueryClient } from "@tanstack/solid-query"
import type { Config, ArforgeClient, Project, QuestionRequest } from "@arforge-ai/sdk/v2/client"
import type { AgentApi, CatalogApi, CommandApi, ProjectApi, ReferenceApi } from "@arforge-ai/client/promise"
import { Arforge } from "@arforge-ai/client/promise"
import type { NormalizedProviderListResponse } from "@arforge-ai/session-ui/context"
import {
  bootstrapDirectory,
  loadAgentsQuery,
  loadCommands,
  loadPathQuery,
  loadProjectsQuery,
  loadProvidersQuery,
  loadReferencesQuery,
} from "./bootstrap"
import type { State, VcsCache } from "./types"
import { ServerScope } from "@/utils/server-scope"
import type { ServerApi } from "@/utils/server"
import { Model } from "@arforge-ai/schema/model"
import { Provider } from "@arforge-ai/schema/provider"
import type { ServerSession } from "../server-session"
import { createPendingRequestRetirement } from "./permission-retirement"

const provider = { all: new Map(), connected: [], default: {} } satisfies NormalizedProviderListResponse
const api = {
  agent: { list: async () => ({ location: {}, data: [] }) },
  provider: { list: async () => ({ location: {}, data: [] }) },
  model: {
    list: async () => ({ location: {}, data: [] }),
    default: async () => ({ location: {}, data: null }),
  },
  permission: { request: { list: async () => ({ location: {}, data: [] }) } },
  project: {
    list: async () => [],
    current: async () => ({ id: "project", directory: "/project" }),
  },
  question: { request: { list: async () => ({ location: {}, data: [] }) } },
  reference: { list: async () => ({ location: {}, data: [] }) },
  vcs: { get: async () => ({ location: {}, data: {} }) },
} as unknown as ServerApi

function directoryState() {
  return createStore<State>({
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
    path: { state: "", config: "", worktree: "/project", directory: "/project", home: "/home" },
    session: [],
    sessionTotal: 0,
    session_list_status: "loading",
    session_status: {},
    session_working(id: string) {
      return this.session_status[id]?.type !== "idle"
    },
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
}

describe("bootstrapDirectory", () => {
  test("marks a loading directory partial during bootstrap and complete after success", async () => {
    const mcpReads: string[] = []
    const [store, setStore] = directoryState()

    await bootstrapDirectory({
      directory: "/project",
      scope: ServerScope.local,
      mcp: false,
      global: {
        config: {} satisfies Config,
        path: { state: "", config: "", worktree: "/project", directory: "/project", home: "/home" },
        project: [{ id: "project", worktree: "/project" } as Project],
        provider,
      },
      sdk: {
        app: { agents: async () => ({ data: [{ name: "build", mode: "primary" }] }) },
        config: { get: async () => ({ data: {} }) },
        vcs: { get: async () => ({ data: undefined }) },
        command: {
          list: async () => {
            mcpReads.push("command")
            return { data: [] }
          },
        },
        permission: { list: async () => ({ data: [] }) },
        question: { list: async () => ({ data: [] }) },
        v2: { reference: { list: async () => ({ data: { data: [] } }) } },
        mcp: {
          status: async () => {
            mcpReads.push("status")
            return { data: {} }
          },
        },
        provider: { list: async () => ({ data: { all: [], connected: [], default: {} } }) },
      } as unknown as ArforgeClient,
      api,
      store,
      setStore,
      vcsCache: { setStore() {} } as unknown as VcsCache,
      loadSessions() {},
      translate: (key) => key,
      queryClient: new QueryClient(),
    })

    expect(store.status).toBe("partial")

    await new Promise((resolve) => setTimeout(resolve, 80))

    expect(store.status).toBe("complete")
    expect(mcpReads).toEqual([])
  })

  test("a held question snapshot cannot restore an interrupted request or overwrite a newer question", async () => {
    const stopped = { id: "que_stopped", sessionID: "ses_stopped", questions: [] } satisfies QuestionRequest
    const old = { id: "que_old", sessionID: "ses_live", questions: [] } satisfies QuestionRequest
    const fresh = { ...old, id: "que_fresh" }
    const other = { id: "que_other", sessionID: "ses_other", questions: [] } satisfies QuestionRequest
    const [store, setStore] = directoryState()
    const [sessionData, setSession] = createStore({
      question: { ses_stopped: [stopped], ses_live: [old] } as Record<string, QuestionRequest[]>,
    })
    const getInfo = (sessionID: string) => ({ id: sessionID, directory: "/project" })
    const session = {
      data: sessionData,
      set: setSession,
      resolve: async (sessionID: string) => getInfo(sessionID),
      get: getInfo,
    } as unknown as ServerSession
    const started = Promise.withResolvers<void>()
    const response = Promise.withResolvers<QuestionRequest[]>()
    const released = Promise.withResolvers<void>()
    const retirement = createPendingRequestRetirement("question", {
      get: (id) => sessionData.question[id] ?? [],
      set: (id, requests) => setSession("question", id, requests),
      read: async () => [],
      capture: () => () => true,
      onError: (error) => {
        throw error
      },
    })

    await bootstrapDirectory({
      directory: "/project",
      scope: ServerScope.local,
      mcp: false,
      global: { config: {}, path: store.path, project: [], provider },
      sdk: { config: { get: async () => ({ data: {} }) } } as unknown as ArforgeClient,
      api: {
        ...api,
        question: {
          ...api.question,
          request: {
            list: async () => {
              started.resolve()
              return { data: await response.promise }
            },
          },
        },
      } as unknown as ServerApi,
      store,
      setStore,
      vcsCache: { setStore() {} } as unknown as VcsCache,
      loadSessions() {},
      translate: (key) => key,
      queryClient: new QueryClient(),
      session,
      protocol: Promise.resolve("v2"),
      watchQuestionSnapshot: () => {
        const snapshot = retirement.watchSnapshot()
        return { ...snapshot, release: () => { snapshot.release(); released.resolve() } }
      },
    })

    await started.promise
    retirement.observe({ type: "session.next.step.failed", properties: { sessionID: stopped.sessionID } })
    await retirement.refresh(stopped.sessionID)
    setSession("question", fresh.sessionID, [fresh])
    retirement.observe({ type: "question.asked", properties: fresh })
    response.resolve([stopped, old, other])
    await released.promise

    expect(sessionData.question).toEqual({ ses_stopped: [], ses_live: [fresh], ses_other: [other] })
  })
})

describe("query keys", () => {
  test("partitions identical directories by server scope", () => {
    const client = {} as Parameters<typeof loadPathQuery>[2]
    const api = {} as CatalogApi
    const remote = "https://debian.example" as typeof ServerScope.local

    expect([...loadPathQuery(ServerScope.local, "/repo", client).queryKey]).toEqual(["local", "/repo", "path"])
    expect([...loadPathQuery(remote, "/repo", client).queryKey]).toEqual(["https://debian.example", "/repo", "path"])
    expect([...loadProvidersQuery(remote, null, api).queryKey]).toEqual(["https://debian.example", null, "providers"])
  })

  test("loads the current provider and model catalog", async () => {
    const calls: unknown[] = []
    const api = {
      provider: {
        list: async (input: unknown) => {
          calls.push(["provider", input])
          return { location: {}, data: [{ id: "openai", name: "OpenAI", package: "@ai-sdk/openai" }] }
        },
      },
      model: {
        list: async (input: unknown) => {
          calls.push(["model", input])
          return { location: {}, data: [] }
        },
        default: async (input: unknown) => {
          calls.push(["default", input])
          return { location: {}, data: null }
        },
      },
    } as unknown as CatalogApi

    const result = await new QueryClient().fetchQuery(loadProvidersQuery(ServerScope.local, "/repo", api))

    expect(calls).toEqual([
      ["provider", { location: { directory: "/repo" } }],
      ["model", { location: { directory: "/repo" } }],
      ["default", { location: { directory: "/repo" } }],
    ])
    expect(result.connected).toEqual(["openai"])
  })

  test("preserves unavailable exact aliases delivered separately from available choices", async () => {
    const providerID = Provider.ID.make("deepseek")
    const id = Model.ID.make("deepseek-v4-flash")
    const exact = { ...Model.Info.empty(providerID, id), enabled: false }
    const api = Arforge.make({
      baseUrl: "http://owned-alias.test",
      fetch: Object.assign(async (input: RequestInfo | URL) => {
        const pathname = new URL(input instanceof Request ? input.url : input).pathname
        if (pathname === "/api/model") return Response.json({ data: [], exactAliases: [exact] })
        if (pathname === "/api/model/default") return Response.json({ data: null })
        if (pathname === "/api/provider") return Response.json({ data: [{ id: providerID, name: "DeepSeek" }] })
        throw new Error(`Unexpected request: ${pathname}`)
      }, { preconnect: () => {} }),
    })
    const result = await new QueryClient().fetchQuery(loadProvidersQuery(ServerScope.local, "/repo", api))
    expect(result.all.get(providerID)?.models[id]).toMatchObject({ id, enabled: false, listed: false })
  })

  test("loads agents from the current location-scoped endpoint", async () => {
    const calls: unknown[] = []
    const api = {
      list: async (input: unknown) => {
        calls.push(input)
        return { location: {}, data: [] }
      },
    } as unknown as AgentApi

    const result = await new QueryClient().fetchQuery(loadAgentsQuery(ServerScope.local, "/repo", api))

    expect(calls).toEqual([{ location: { directory: "/repo" } }])
    expect(result).toEqual([])
  })

  test("Windows directory aliases share the same Agent query without crossing server scopes", async () => {
    const calls: unknown[] = []
    const api = {
      list: async (input: unknown) => {
        calls.push(input)
        return { location: {}, data: [] }
      },
    } as unknown as AgentApi
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, gcTime: Infinity } } })
    const raw = loadAgentsQuery(ServerScope.local, String.raw`C:\owned\repo`, api)
    const canonical = loadAgentsQuery(ServerScope.local, "C:/owned/repo/", api)
    try {
      await Promise.all([client.fetchQuery(raw), client.fetchQuery(canonical)])
      expect(calls).toHaveLength(1)
      expect(raw.queryKey).toEqual(canonical.queryKey)
      const foreign = loadAgentsQuery("other-server" as ServerScope, "C:/owned/repo", api)
      expect(foreign.queryKey).not.toEqual(raw.queryKey)
    } finally {
      client.clear()
    }
  })

  test("loads commands from the current location-scoped endpoint", async () => {
    const calls: unknown[] = []
    const api = {
      list: async (input: unknown) => {
        calls.push(input)
        return {
          location: {},
          data: [{ name: "review", template: "Review files", source: "command" as const }],
        }
      },
    } as unknown as CommandApi

    const result = await loadCommands("/repo", api)

    expect(calls).toEqual([{ location: { directory: "/repo" } }])
    expect(result).toEqual([{ name: "review", template: "Review files", source: "command" }])
  })

  test("loads projects from the current endpoint", async () => {
    const api = {
      list: async () => [
        { id: "b", worktree: "/b", time: { created: 1, updated: 1 }, sandboxes: [] },
        { id: "a", worktree: "/a", time: { created: 1, updated: 1 }, sandboxes: [] },
      ],
    } as unknown as ProjectApi

    const result = await new QueryClient().fetchQuery(loadProjectsQuery(ServerScope.local, api))

    expect(result.map((project) => project.id)).toEqual(["a", "b"])
  })

  test("loads references from the current location-scoped endpoint", async () => {
    const calls: unknown[] = []
    const api = {
      list: async (input: unknown) => {
        calls.push(input)
        return { location: {}, data: [{ name: "AGENTS.md", path: "/repo/AGENTS.md", source: "instructions" }] }
      },
    } as unknown as ReferenceApi

    const result = await new QueryClient().fetchQuery(loadReferencesQuery(ServerScope.local, "/repo", api))

    expect(calls).toEqual([{ location: { directory: "/repo" } }])
    expect(result).toHaveLength(1)
  })
})
