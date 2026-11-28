import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { isAbsolute, relative } from "node:path"

const profile = process.env.ARFORGE_HOME
const root = process.env.CROSS_PROVIDER_RUN_ROOT
const key = process.env.ARFORGE_TEST_GRANT_LINEAGE_KEY
const url = process.env.ARFORGE_TEST_GRANT_LINEAGE_URL
const digest = process.env.ARFORGE_TEST_GRANT_LINEAGE_DIGEST
assert.ok(profile && root && key && url && digest && process.env.ARFORGE_SECRET_MASTER_KEY)
const owned = relative(root, profile)
assert.ok(owned.length > 0 && !owned.startsWith("..") && !isAbsolute(owned))

const { Effect } = await import("effect")
const { AppNodeBuilder } = await import("@arforge-ai/core/effect/app-node-builder")
const { McpAuth } = await import("../../src/mcp/auth.ts")
const verified = await Effect.runPromise(Effect.gen(function* () {
  const auth = yield* McpAuth.Service
  const actual = yield* auth.getGrantLineage(key, url)
  assert.match(actual ?? "", /^[a-f0-9]{32}$/)
  assert.equal(createHash("sha256").update(actual).digest("hex"), digest)
  assert.equal(yield* auth.getGrantLineage(key, `${url}/alternate`), undefined)
  return { recoveredSameGrant: true, wrongUrlAbsent: true }
}).pipe(Effect.provide(AppNodeBuilder.build(McpAuth.node))))
console.log(JSON.stringify(verified))
