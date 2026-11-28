import { expect, test } from "bun:test"
import { McpServer, createMcpHandler, fromJsonSchema } from "@modelcontextprotocol/server"
import { ModernHttpTransport, ModernMcpClient, modernProtocolVersion } from "../../src/mcp/modern-client"

const identity = { name: "arforge-loopback-test", version: "1.0.0" }
const options = { timeout: 2_000, maxTotalTimeout: 2_000 }

test("a pinned modern connection sends the reviewed native tool headers without replay", async () => {
  let expectedHeader = "Ticket"
  let challenge = false
  let authorizedToolCalls = 0
  let authRefreshes = 0
  const calls: { method: string; headers: Headers }[] = []
  const app = createMcpHandler(() => {
    const server = new McpServer(identity)
    const ticketProperty = { type: "string" as const, "x-mcp-header": expectedHeader }
    server.registerTool("echo_ticket", {
      inputSchema: fromJsonSchema<{ ticket: string }>({
        type: "object",
        required: ["ticket"],
        properties: { ticket: ticketProperty },
      }),
    }, async ({ ticket }) => {
      authorizedToolCalls++
      return { content: [{ type: "text", text: ticket }] }
    })
    server.registerResource("fixture note", "fixture://suite/note", { mimeType: "text/plain" }, (uri) => ({
      contents: [{ uri: uri.href, text: "Synthetic resource" }],
    }))
    return server
  }, { legacy: "reject" })
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.method === "POST") {
        const body = await request.clone().json() as { method: string }
        calls.push({ method: body.method, headers: request.headers })
        if (challenge && body.method === "tools/call")
          return new Response(null, { status: 401, headers: { "www-authenticate": "Bearer" } })
      }
      return app.fetch(request)
    },
  })
  const transport = new ModernHttpTransport(server.url, {
    headers: {
      "Mcp-Protocol-Version": "forged",
      "Mcp-Name": "forged",
      "Mcp-Param-Ticket": "forged",
      "Mcp-Param-Updated": "forged",
      "x-fixture-scope": "ordinary-header",
    },
    authProvider: {
      token: async () => "synthetic-fixture-bearer",
      onUnauthorized: async () => { authRefreshes++ },
    },
  })
  const client = new ModernMcpClient(transport, identity)
  try {
    await client.connect(options)
    expect(calls[0]?.method).toBe("server/discover")
    expect(calls.some(({ method }) => method === "initialize")).toBe(false)
    const { tools } = await client.listTools(undefined, options)
    const [tool] = tools
    expect(tool?.name).toBe("echo_ticket")
    expect(client.toolDefinitionDigest(tool)).toMatch(/^[0-9a-f]{64}$/)
    expect(client.toolDefinitionDigest({ ...tool })).toBeUndefined()
    expect(await client.callAuditedTool(tool, { ticket: "R-27" }, options)).toMatchObject({
      content: [{ type: "text", text: "R-27" }],
    })
    const sent = calls.find(({ method }) => method === "tools/call")?.headers
    expect(sent?.get("mcp-protocol-version")).toBe(modernProtocolVersion)
    expect(sent?.get("mcp-name")).toBe("echo_ticket")
    expect(sent?.get("mcp-param-ticket")).toBe("R-27")
    expect(sent?.get("mcp-param-updated")).toBeNull()
    expect(sent?.get("x-fixture-scope")).toBe("ordinary-header")
    expect(await client.listResources(undefined, options)).toMatchObject({
      resources: [{ name: "fixture note", uri: "fixture://suite/note" }],
    })
    expect(await client.readResource({ uri: "fixture://suite/note" }, options)).toMatchObject({
      contents: [{ text: "Synthetic resource" }],
    })

    expectedHeader = "Updated"
    const beforeMismatch = calls.length
    await expect(client.callAuditedTool(tool, { ticket: "R-28" }, options)).rejects.toThrow()
    expect(calls.slice(beforeMismatch).map(({ method }) => method)).toEqual(["tools/call"])
    expect(authorizedToolCalls).toBe(1)

    challenge = true
    const beforeChallenge = calls.length
    await expect(client.callAuditedTool(tool, { ticket: "R-29" }, options)).rejects.toThrow("invocation stopped")
    expect(calls.slice(beforeChallenge).map(({ method }) => method)).toEqual(["tools/call"])
    expect(authRefreshes).toBe(0)
    expect(authorizedToolCalls).toBe(1)
  } finally {
    await client.close()
    await app.close()
    void server.stop(true)
  }
})
