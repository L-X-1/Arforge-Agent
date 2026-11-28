import { expect, test } from "bun:test"
import { CLIENT_CAPABILITIES_META_KEY } from "@modelcontextprotocol/client"
import { Server, createMcpHandler } from "@modelcontextprotocol/server"
import { z } from "zod/v4"
import { ModernHttpTransport, ModernMcpClient, modernProtocolVersion } from "../../src/mcp/modern-client"
import { hasModernTaskCapability } from "../../src/mcp/modern-task-wire"

const identity = { name: "arforge-task-fixture", version: "1" }
const options = { timeout: 2_000, maxTotalTimeout: 2_000 }
const extension = "io.modelcontextprotocol/tasks"
const taskId = "synthetic-review-task"
const base = {
  taskId,
  createdAt: "2026-11-27T00:00:00Z",
  lastUpdatedAt: "2026-11-27T00:00:01Z",
  ttlMs: 60_000,
  pollIntervalMs: 500,
}
const complete = {
  content: [{ type: "text" as const, text: "<literal> result" }],
  structuredContent: { reviewed: true },
}
const definition = {
  name: "echo_review",
  inputSchema: {
    type: "object" as const,
    properties: { ticket: { type: "string", "x-mcp-header": "Ticket" } },
  },
  outputSchema: {
    type: "object" as const,
    required: ["reviewed"],
    properties: { reviewed: { type: "boolean" } },
  },
}
const rpcBody = z.looseObject({ method: z.string(), params: z.record(z.string(), z.unknown()).optional() })
const capabilityMeta = z.object({ extensions: z.record(z.string(), z.unknown()).optional() })

async function fixture(supported = true) {
  const state = {
    status: { ...base, status: "working" } as Record<string, unknown>,
    acknowledgement: {} as Record<string, unknown>,
    fault: undefined as { method: string; status: number } | undefined,
    refreshes: 0,
    requests: [] as { method: string; params?: Record<string, unknown>; headers: Headers; pathname: string }[],
  }
  const app = createMcpHandler(
    () => {
      const server = new Server(identity, {
        capabilities: { tools: {}, ...(supported ? { extensions: { [extension]: {} } } : {}) },
      })
      server.setRequestHandler("tools/list", () => ({ tools: [definition] }))
      // Stock SDK server normalizes a bare task tool response with `content: []`.
      // The loopback dispatch preserves normal responses and removes that default
      // for the finalized top-level task envelope only.
      server.setRequestHandler("tools/call", ({ params }) => {
        return params.arguments?.ticket === "R-2"
          ? { ...base, resultType: "task", status: "working", content: [] }
          : complete
      })
      server.setRequestHandler("tasks/get", { params: z.looseObject({ taskId: z.string() }) }, () => state.status)
      for (const method of ["tasks/update", "tasks/cancel"]) {
        server.setRequestHandler(method, { params: z.looseObject({ taskId: z.string() }) }, () => state.acknowledgement)
      }
      return server
    },
    { legacy: "reject" },
  )
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.method !== "POST") return app.fetch(request)
      const body = rpcBody.parse(await request.clone().json())
      state.requests.push({ ...body, headers: request.headers, pathname: new URL(request.url).pathname })
      if (state.fault?.method === body.method)
        return new Response(null, {
          status: state.fault.status,
          headers: { location: "/redirected", "www-authenticate": "Bearer" },
        })
      const response = await app.fetch(request)
      const declared = capabilityMeta.safeParse(
        z.record(z.string(), z.unknown()).safeParse(body.params?._meta).data?.[CLIENT_CAPABILITIES_META_KEY],
      )
      if (body.method !== "tools/call" || !declared.success || !hasModernTaskCapability(declared.data) || !response.ok)
        return response
      const envelope = z.looseObject({ result: z.record(z.string(), z.unknown()) }).parse(await response.json())
      if (envelope.result.resultType !== "task") return Response.json(envelope, { status: response.status })
      expect(envelope.result.content).toEqual([])
      delete envelope.result.content
      return Response.json(envelope)
    },
  })
  const client = new ModernMcpClient(
    new ModernHttpTransport(server.url, {
      authProvider: {
        token: async () => "synthetic-credential",
        onUnauthorized: async () => {
          state.refreshes++
        },
      },
    }),
    identity,
  )
  const close = async () => {
    await client.close()
    await app.close()
    await server.stop(true)
  }
  try {
    await client.connect(options)
    const {
      tools: [tool],
    } = await client.listTools(undefined, options)
    return { client, state, tool, close }
  } catch (error) {
    await close()
    throw error
  }
}

test("only an explicit audited modern tool call advertises Tasks and can return a durable-handle candidate", async () => {
  const { client, state, tool, close } = await fixture()
  try {
    expect(client.supportsTasks).toBe(true)
    expect(await client.callAuditedTool(tool, { ticket: "R-1" }, options)).toMatchObject(complete)
    expect(await client.callAuditedToolWithTask(tool, { ticket: "R-2" }, options)).toEqual({
      ...base,
      status: "working",
      resultType: "task",
    })
    const [ordinary, audited] = state.requests.filter(({ method }) => method === "tools/call")
    expect(ordinary.params?._meta).not.toHaveProperty([CLIENT_CAPABILITIES_META_KEY, "extensions", extension])
    expect(audited.params?._meta).toHaveProperty([CLIENT_CAPABILITIES_META_KEY, "extensions", extension], {})
    expect(audited.headers.get("mcp-param-ticket")).toBe("R-2")
    expect(audited.headers.get("mcp-name")).toBe(definition.name)
    await expect(client.callAuditedToolWithTask({ ...tool }, {}, options)).rejects.toThrow("definition is unavailable")
    expect(state.requests.filter(({ method }) => method === "tools/call")).toHaveLength(2)
  } finally {
    await close()
  }
})

test("modern task follow-ups bind exact identity, status and neutral terminal validation", async () => {
  const { client, state, tool, close } = await fixture()
  try {
    expect(await client.getTask(taskId, options)).toEqual({ ...base, status: "working" })
    const waiting = {
      ...base,
      status: "input_required" as const,
      inputRequests: {
        review: {
          method: "elicitation/create",
          params: { mode: "form", message: "Confirm the synthetic result" },
        },
      },
    }
    state.status = waiting
    expect(await client.getTask(taskId, options)).toEqual(waiting)
    await client.submitTaskInput(taskId, { review: { action: "accept", content: { observed: true } } }, options)
    await client.cancelTask(taskId, options)
    const completed = { ...base, status: "completed" as const, result: complete }
    state.status = completed
    expect(await client.getTask(taskId, options)).toEqual(completed)
    for (const call of state.requests.filter(({ method }) => method.startsWith("tasks/"))) {
      expect(call.headers.get("mcp-protocol-version")).toBe(modernProtocolVersion)
      expect(call.headers.get("mcp-method")).toBe(call.method)
      expect(call.headers.get("mcp-name")).toBe(taskId)
      expect(call.params?._meta).toHaveProperty([CLIENT_CAPABILITIES_META_KEY, "extensions", extension], {})
      expect(call.params?.taskId).toBe(taskId)
    }
    expect(state.requests.find(({ method }) => method === "tasks/update")?.params?.inputResponses).toEqual({
      review: { action: "accept", content: { observed: true } },
    })
    const count = state.requests.length
    expect(await client.validateTaskToolResult(tool, complete)).toEqual(complete)
    await expect(
      client.validateTaskToolResult(tool, { ...complete, structuredContent: { reviewed: "wrong" } }),
    ).rejects.toThrow()
    await expect(client.getTask(" invalid", options)).rejects.toThrow("identifier is invalid")
    await expect(
      client.submitTaskInput(taskId, { review: { action: "accept", content: { value: "x".repeat(65_536) } } }, options),
    ).rejects.toThrow("input response is invalid")
    expect(state.requests).toHaveLength(count)
    state.status = { ...base, taskId: "another-task", status: "completed", result: complete }
    await expect(client.getTask(taskId, options)).rejects.toThrow("Invalid MCP task status")
    state.status = { ...base, status: "completed" }
    await expect(client.getTask(taskId, options)).rejects.toThrow("Invalid MCP task status")
    state.acknowledgement = { ok: true }
    await expect(client.cancelTask(taskId, options)).rejects.toThrow("Invalid MCP task acknowledgement")
  } finally {
    await close()
  }
})

test("unsupported modern sources dispatch neither initial nor follow-up task operations", async () => {
  const { client, state, tool, close } = await fixture(false)
  try {
    expect(client.supportsTasks).toBe(false)
    const count = state.requests.length
    await expect(client.callAuditedToolWithTask(tool, {}, options)).rejects.toThrow("Tasks is unavailable")
    await expect(client.getTask(taskId, options)).rejects.toThrow("Tasks is unavailable")
    await expect(client.cancelTask(taskId, options)).rejects.toThrow("Tasks is unavailable")
    expect(state.requests).toHaveLength(count)
  } finally {
    await close()
  }
})

test("a missing SDK Tasks patch stops before the tool send", async () => {
  const { client, state, tool, close } = await fixture()
  try {
    const sdkClient: unknown = Reflect.get(client, "client")
    if (!sdkClient || typeof sdkClient !== "object") throw new Error("Fixture SDK client is missing")
    Object.defineProperty(sdkClient, "validateAuditedModernToolResult", { value: undefined })
    expect(client.supportsTasks).toBe(false)
    const count = state.requests.length
    await expect(client.callAuditedToolWithTask(tool, {}, options)).rejects.toThrow("Tasks is unavailable")
    expect(state.requests).toHaveLength(count)
    expect(await client.callAuditedTool(tool, {}, options)).toMatchObject(complete)
  } finally {
    await close()
  }
})

test("modern task mutations stop after one response to authorization and redirect challenges", async () => {
  const { client, state, close } = await fixture()
  try {
    for (const method of ["tasks/update", "tasks/cancel"]) {
      for (const status of [401, 403, 307, 308]) {
        state.fault = { method, status }
        const count = state.requests.length
        const operation =
          method === "tasks/update"
            ? client.submitTaskInput(taskId, { review: { action: "decline" } }, options)
            : client.cancelTask(taskId, options)
        await expect(operation).rejects.toThrow("invocation stopped")
        expect(state.requests.slice(count).map(({ method, pathname }) => ({ method, pathname }))).toEqual([
          { method, pathname: "/" },
        ])
      }
    }
    expect(state.refreshes).toBe(0)
  } finally {
    await close()
  }
})
