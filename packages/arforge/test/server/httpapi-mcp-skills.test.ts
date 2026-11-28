import { afterEach, expect } from "bun:test"
import { Context, Effect, Schema } from "effect"
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server"
import { memorySkillFiles, SkillsExtension } from "@modelcontextprotocol/server/ext/skills"
import { Location } from "@arforge-ai/schema/location"
import { Mcp } from "@arforge-ai/schema/mcp"
import { HttpApiApp } from "../../src/server/routes/instance/httpapi/server"
import { resetDatabase } from "../fixture/db"
import { tmpdir } from "../fixture/fixture"
import { it } from "../lib/effect"

afterEach(resetDatabase)

const uri = "skill://review/SKILL.md"
const manifest = "---\nname: review\ndescription: Read the checklist.\n---\n\n# Review\n\n<literal>\n"
const context = Context.empty() as Context.Context<unknown>
const catalogResponse = Schema.decodeUnknownSync(Location.response(Mcp.SkillCatalog))
const previewResponse = Schema.decodeUnknownSync(Location.response(Mcp.SkillPreview))

async function upstream(name: string, text?: string, substitute?: string) {
  const catalog =
    text === undefined ? undefined : await SkillsExtension.load(memorySkillFiles({ "review/SKILL.md": text }))
  const calls: string[] = []
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name, version: "1" })
    if (substitute !== undefined)
      server.registerResource("substitute", uri, { mimeType: "text/markdown" }, () => ({
        contents: [{ uri, text: substitute }],
      }))
    catalog?.attach(server)
    return server
  })
  // This listener is the external protocol fixture. Arforge's HTTP routes
  // still run through the real Effect web handler below.
  const listener = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      if (request.method === "POST") {
        const message: unknown = await request.clone().json()
        if (message && typeof message === "object" && "method" in message && typeof message.method === "string")
          calls.push(message.method)
      }
      return handler.fetch(request)
    },
  })
  return {
    url: new URL("/mcp", listener.url).href,
    calls,
    close: async () => {
      await listener.stop(true)
      await handler.close()
    },
  }
}

it.live(
  "HTTP Skills routes only read a selected manifest from its live source and generation",
  Effect.gen(function* () {
    const open = (name: string, text?: string, substitute?: string) =>
      Effect.acquireRelease(
        Effect.promise(() => upstream(name, text, substitute)),
        (source) => Effect.promise(source.close),
      )
    const good = yield* open("first", manifest)
    const other = yield* open("second", manifest.replace("# Review", "# Other"))
    const tampered = yield* open("tampered", manifest, manifest.replace("# Review", "# Edited"))
    const unsupported = yield* open("unsupported")
    const remote = (url: string) => ({
      type: "remote" as const,
      protocolVersion: "2026-07-28" as const,
      oauth: false as const,
      url,
    })
    const directory = yield* Effect.acquireRelease(
      Effect.promise(() =>
        tmpdir({
          config: {
            formatter: false,
            lsp: false,
            mcp: {
              first: remote(good.url),
              second: remote(other.url),
              tampered: remote(tampered.url),
              unsupported: remote(unsupported.url),
            },
          },
        }),
      ),
      (value) => Effect.promise(() => value[Symbol.asyncDispose]()),
    )
    const web = HttpApiApp.webHandler()
    const request = (route: string, query: Record<string, string> = {}, method = "GET") =>
      Effect.promise(() => {
        const url = new URL(route, "http://localhost")
        url.searchParams.set("location[directory]", directory.path)
        for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value)
        return web.handler(new Request(url, { method }), context)
      })
    const json = (value: Response): Effect.Effect<unknown> => Effect.promise(() => value.json())
    const list = (server: string) =>
      Effect.gen(function* () {
        const response = yield* request("/api/mcp/skills", { server })
        expect(response.status).toBe(200)
        expect(response.headers.get("cache-control")).toBe("private, no-store")
        return catalogResponse(yield* json(response)).data
      })
    const selection = (catalog: Mcp.SkillCatalog) => {
      expect(catalog.status).toBe("available")
      expect(catalog.generation).toBeGreaterThanOrEqual(0)
      expect(catalog.skills).toHaveLength(1)
      const skill = catalog.skills[0]
      return {
        server: catalog.server,
        generation: String(catalog.generation),
        uri: skill.uri,
        manifestSha256: skill.manifestSha256,
        proof: skill.proof,
      }
    }
    const preview = (query: ReturnType<typeof selection>) => request("/api/mcp/skills/preview", query)
    const checkError = (value: Response, kind: string) =>
      Effect.gen(function* () {
        expect(value.status).toBe(400)
        expect(value.headers.get("cache-control")).toBe("private, no-store")
        expect(yield* json(value)).toMatchObject({ kind })
      })

    expect((yield* list("first")).status).toBe("unavailable")
    expect(good.calls).toEqual([])
    for (const server of ["first", "second", "tampered", "unsupported"])
      expect((yield* request(`/api/mcp/${server}/connect`, {}, "POST")).status).toBe(204)

    const first = selection(yield* list("first"))
    const second = selection(yield* list("second"))
    expect(first.uri).toBe(second.uri)
    expect(first.manifestSha256).not.toBe(second.manifestSha256)
    const forged = yield* preview({ ...first, server: second.server })
    yield* checkError(forged, "mcp-skill-stale")
    expect(other.calls).not.toContain("resources/read")

    const success = yield* preview(first)
    expect(success.status).toBe(200)
    expect(success.headers.get("cache-control")).toBe("private, no-store")
    expect(previewResponse(yield* json(success)).data).toEqual({
      server: "first",
      generation: Number(first.generation),
      uri,
      manifestSha256: first.manifestSha256,
      text: manifest,
    })
    yield* checkError(yield* preview(selection(yield* list("tampered"))), "mcp-skill-verification-failed")
    expect((yield* list("unsupported")).status).toBe("unsupported")
    expect(unsupported.calls).not.toContain("skills/list")

    expect((yield* request("/api/mcp/first/disconnect", {}, "POST")).status).toBe(204)
    expect((yield* request("/api/mcp/first/connect", {}, "POST")).status).toBe(204)
    const readCount = good.calls.filter((method) => method === "resources/read").length
    yield* checkError(yield* preview(first), "mcp-skill-stale")
    expect(good.calls.filter((method) => method === "resources/read")).toHaveLength(readCount)
    expect([...good.calls, ...other.calls, ...tampered.calls, ...unsupported.calls]).not.toContain("tools/call")
  }),
  30_000,
)
