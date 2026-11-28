import { build, preview, type Plugin } from "vite"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { resolve } from "node:path"

const root = fileURLToPath(new URL("../../../../../", import.meta.url))
const app = resolve(root, "packages/app")
const audit = resolve(root, "docs/ui-redesign/interaction-audit-v3-20261029")
const baseline = JSON.parse(await readFile(resolve(audit, "baseline-ready.json"), "utf8"))
if (baseline.status !== "passed" || baseline.productMutationsMayProceed !== true)
  throw new Error("Main production baseline has not authorized this run")
const run = process.env.WORKBENCH_AUDIT_RUN
const port = Number(process.env.WORKBENCH_AUDIT_PORT)
if (!run || !/^workbench-[a-z0-9-]+$/.test(run) || !Number.isInteger(port) || port < 10000 || port === 9222)
  throw new Error("Invalid owned audit identity")
const builtRun = process.env.WORKBENCH_AUDIT_REUSE_BUILD === "1" ? (process.env.WORKBENCH_AUDIT_BUILD_FROM ?? run) : run
if (!/^workbench-[a-z0-9-]+$/.test(builtRun)) throw new Error("Invalid owned build identity")
const outDir = resolve(audit, builtRun, "app")
const gate: Plugin = {
  name: "workbench-audit-isolation",
  configurePreviewServer(server) {
    server.middlewares.use((request, response, next) => {
      const path = new URL(request.url ?? "/", `http://127.0.0.1:${port}`).pathname
      if (path === "/__workbench-audit-ready") {
        response.setHeader("content-type", "application/json")
        response.end(JSON.stringify({ owner: run, pid: process.pid, port }))
        return
      }
      // API traffic must be fulfilled by each test's fixture. Never proxy it.
      if (/^\/(?:api|global|auth|file|pty|provider|project|session|vcs|experimental)(?:\/|$)/.test(path)) {
        // /session/<id> is a client route; API calls use the fixture /server URL.
        if (request.headers.accept?.includes("text/html")) return next()
        response.writeHead(403, { "content-type": "application/json" })
        response.end(JSON.stringify({ error: "Unmocked request blocked by isolated workbench audit" }))
        return
      }
      next()
    })
  },
}
process.env.VITE_ARFORGE_SERVER_HOST = "127.0.0.1"
process.env.VITE_ARFORGE_SERVER_PORT = String(port)
// Direct Vite API: no package lifecycle, desktop build, icon generation or prebuild.
if (process.env.WORKBENCH_AUDIT_REUSE_BUILD !== "1")
  await build({
    root: app,
    configFile: resolve(app, "vite.config.ts"),
    logLevel: "warn",
    build: { outDir, emptyOutDir: false },
  })
const server = await preview({
  root: app,
  configFile: resolve(app, "vite.config.ts"),
  logLevel: "warn",
  plugins: [gate],
  build: { outDir },
  preview: { host: "127.0.0.1", port, strictPort: true },
})
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => server.httpServer.close(() => process.exit(0)))
await new Promise(() => {})
