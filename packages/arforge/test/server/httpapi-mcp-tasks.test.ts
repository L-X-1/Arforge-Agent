import { afterEach, expect } from "bun:test"
import { Context, Effect } from "effect"
import { HttpApiApp } from "../../src/server/routes/instance/httpapi/server"
import { resetDatabase } from "../fixture/db"
import { tmpdir } from "../fixture/fixture"
import { it } from "../lib/effect"

afterEach(resetDatabase)

it.live(
  "MCP Tasks routes hide unavailable actions and validate commands through the product HTTP API",
  Effect.gen(function* () {
    const directory = yield* Effect.acquireRelease(
      Effect.promise(() => tmpdir({ config: { formatter: false, lsp: false } })),
      (value) => Effect.promise(() => value[Symbol.asyncDispose]()),
    )
    const web = HttpApiApp.webHandler()
    const request = (path: string, payload?: unknown) =>
      Effect.promise(() => {
        const url = new URL(`/api/mcp/tasks/${path}`, "http://localhost")
        url.searchParams.set("location[directory]", directory.path)
        return web.handler(
          new Request(
            url,
            payload === undefined
              ? undefined
              : {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify(payload),
                },
          ),
          Context.empty() as Context.Context<unknown>,
        )
      })

    const revision = "a".repeat(64)
    const key = "b".repeat(64)
    for (const [path, payload] of [
      ["act_missing", undefined],
      ["act_missing/input", { revision, key, decision: "accept", values: { confirmed: true } }],
      ["act_missing/stop", { revision }],
    ] as const) {
      const response = yield* request(path, payload)
      expect(response.status).toBe(404)
      expect(response.headers.get("cache-control")).toBe("private, no-store")
      const body: unknown = yield* Effect.promise(() => response.json())
      expect(body).toEqual({
        _tag: "McpTaskNotFoundError",
        message: "MCP task is unavailable in the current workspace.",
      })
    }
    expect((yield* request("provider-private")).status).toBe(400)
    expect((yield* request("act_missing/stop", { revision: "unbound" })).status).toBe(400)
    expect(
      (yield* request("act_missing/input", { revision, key, decision: "decline", values: { ignored: true } })).status,
    ).toBe(400)
  }),
)
