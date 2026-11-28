import { expect, test } from "bun:test"
import { setTimeout as sleep } from "node:timers/promises"
import { AppNodeBuilder } from "@arforge-ai/core/effect/app-node-builder"
import { Effect, Layer } from "effect"
import { FSUtil } from "@arforge-ai/core/fs-util"
import { McpAuth } from "../../src/mcp/auth"
import { McpOAuthPendingProvider, McpOAuthProvider } from "../../src/mcp/oauth-provider"

function authFile() {
  let raw = ""
  let activeWrites = 0
  let sawOverlap = false

  const fsLayer = Layer.effect(
    FSUtil.Service,
    Effect.gen(function* () {
      const fs = yield* FSUtil.Service

      return FSUtil.Service.of({
        ...fs,
        readJson: (file) =>
          file.endsWith("mcp-auth.json")
            ? Effect.try({
                try: () => {
                  if (!raw) return {}
                  return JSON.parse(raw)
                },
                catch: (cause) => new FSUtil.FileSystemError({ method: "readJson", cause }),
              })
            : fs.readJson(file),
        writeJson: (file, value, mode) =>
          file.endsWith("mcp-auth.json")
            ? Effect.promise(async () => {
                activeWrites++
                sawOverlap = sawOverlap || activeWrites > 1
                raw = ""
                await sleep(10)
                const next = JSON.stringify(value, null, 2)
                raw = sawOverlap ? `${next}\n}` : next
                activeWrites--
              })
            : fs.writeJson(file, value, mode),
      })
    }),
  ).pipe(Layer.provide(AppNodeBuilder.build(FSUtil.node)))

  return { fsLayer, raw: () => raw }
}

function authService(fsLayer: Layer.Layer<FSUtil.Service>) {
  return McpAuth.Service.use((auth) => Effect.succeed(auth)).pipe(
    Effect.provide(AppNodeBuilder.build(McpAuth.node, [[FSUtil.node, fsLayer]])),
  )
}

test("serializes concurrent auth file updates across service instances", async () => {
  const file = authFile()

  await Effect.runPromise(
    Effect.gen(function* () {
      const first = yield* authService(file.fsLayer)
      const second = yield* authService(file.fsLayer)

      yield* Effect.all(
        [
          first.updateTokens("posthog", { accessToken: "access-token" }, "https://mcp.posthog.com/mcp"),
          second.updateClientInfo("posthog", { clientId: "client-id" }, "https://mcp.posthog.com/mcp"),
        ],
        { concurrency: "unbounded" },
      )

      const entry = yield* first.get("posthog")
      expect(entry?.tokens?.accessToken).toBe("access-token")
      expect(entry?.clientInfo?.clientId).toBe("client-id")
      expect(entry?.serverUrl).toBe("https://mcp.posthog.com/mcp")
      expect(() => JSON.parse(file.raw())).not.toThrow()
      expect(file.raw()).not.toContain("access-token")
      expect(JSON.parse(file.raw())).toMatchObject({ kind: "arforge-protected-json", schema_version: 1 })
    }),
  )
})

test("new authorization, imported tokens and invalidation change the protected grant identity", async () => {
  const file = authFile()
  await Effect.runPromise(Effect.gen(function* () {
    const auth = yield* authService(file.fsLayer)
    const key = "owned-lineage-auth"
    const url = "http://127.0.0.1:19991/mcp"
    const tokens = { accessToken: "synthetic-access", refreshToken: "synthetic-refresh" }
    const lineage = () => auth.getGrantLineage(key, url)
    yield* auth.updateTokens(key, tokens, url)
    const original = yield* lineage()
    expect(original).toMatch(/^[a-f0-9]{32}$/)

    const pending = new McpOAuthPendingProvider(key, url, { clientId: "owned-client" }, { onRedirect: () => {} }, auth)
    const reader = new McpOAuthProvider(key, url, { clientId: "owned-client" }, { onRedirect: () => {} }, auth)
    try {
      // A new authorization returning the same token bytes still owns a new grant.
      yield* Effect.promise(() => pending.saveTokens({
        access_token: tokens.accessToken, refresh_token: tokens.refreshToken, token_type: "Bearer",
      }))
      yield* Effect.promise(() => Promise.all([pending.commit(), pending.commit()]))
      const authorized = yield* lineage()
      expect(authorized).toMatch(/^[a-f0-9]{32}$/)
      expect(authorized).not.toBe(original)
      const committedBytes = file.raw()
      yield* Effect.promise(() => pending.commit())
      expect(yield* lineage()).toBe(authorized)
      expect(file.raw()).toBe(committedBytes)

      yield* auth.set(key, { tokens, grantLineage: original }, url)
      const imported = yield* lineage()
      expect(imported).toMatch(/^[a-f0-9]{32}$/)
      expect(imported).not.toBe(original)
      expect(imported).not.toBe(authorized)
      expect(file.raw()).not.toContain(tokens.accessToken)
      expect(file.raw()).not.toContain(imported)

      yield* Effect.promise(() => reader.tokens())
      yield* Effect.promise(() => reader.invalidateCredentials("client"))
      expect(yield* lineage()).toBeUndefined()
      expect((yield* auth.getForUrl(key, url))?.tokens).toEqual(tokens)
      expect((yield* auth.getForUrl(key, url))?.grantLineage).toBeNull()
      yield* auth.updateTokens(key, tokens, url)
      expect(yield* lineage()).not.toBe(imported)
      yield* Effect.promise(() => reader.tokens())
      yield* Effect.promise(() => reader.invalidateCredentials("tokens"))
      expect(yield* lineage()).toBeUndefined()
      expect((yield* auth.getForUrl(key, url))?.tokens).toBeUndefined()
    } finally {
      pending.oauthFetch.invalidate()
      reader.oauthFetch.invalidate()
    }
  }))
})
