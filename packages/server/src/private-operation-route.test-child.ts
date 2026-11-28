import assert from "node:assert/strict"
import { Context, Layer, Schema } from "effect"
import { HttpRouter, HttpServer } from "effect/unstable/http"
import { PrivateOperation } from "@arforge-ai/schema/private-operation"
import { createEmbeddedRoutes } from "./routes"

const workspace = Bun.argv[2]
assert.ok(workspace)
const web = HttpRouter.toWebHandler(createEmbeddedRoutes().pipe(Layer.provide(HttpServer.layerServices)), {
  disableLogger: true,
})
try {
  const url = new URL("http://localhost/api/private-operations/overview")
  url.searchParams.set("location[directory]", workspace)
  // The embedded route layer installs the services needed by this request.
  const context = Context.empty() as Parameters<typeof web.handler>[1]
  const response = await web.handler(new Request(url), context)
  assert.equal(response.status, 200)
  const overview = Schema.decodeUnknownSync(Schema.Struct({ data: PrivateOperation.Overview }))(await response.json()).data
  const database = overview.doctor.checks.find((check) => check.id === "database")
  console.log(JSON.stringify({
    status: response.status,
    database,
    readOnly: overview.readOnly,
    hostOperationsAvailable: overview.hostOperationsAvailable,
    usageSessionCount: overview.usage.sessions,
    backup: overview.backup.fileState,
    drill: overview.recoveryDrill.state,
  }))
  assert.notEqual(overview.hostOperationsAvailable, false)
  assert.equal(overview.readOnly, true)
  assert.equal(overview.usage.sessions, 0)
  assert.ok(database?.ok)
  assert.match(database.detail, /^SQLite/)
  assert.notEqual(overview.backup.checksumState, "verified")
  assert.notEqual(overview.recoveryDrill.state, "verified")
} finally {
  await web.dispose()
}
