import { writeFile } from "node:fs/promises"
import { isAbsolute, relative, resolve } from "node:path"
import { pathToFileURL } from "node:url"

const output = process.argv[2]
if (!output || !isAbsolute(output) || !process.env.ARFORGE_HOME?.startsWith(output)) throw new Error("An isolated output/profile is required")
for (const name of ["ARFORGE_TEST_HOME", "ARFORGE_CONFIG_DIR", "ARFORGE_TEST_MANAGED_CONFIG_DIR", "ARFORGE_DB"]) {
  const local = relative(output, process.env[name] ?? "")
  if (!local || local.startsWith("..") || isAbsolute(local)) throw new Error("Profile path escaped isolation: " + name)
}
process.chdir(resolve(output, "workspace"))
const report = { startedAt: new Date().toISOString(), mode: "actual server webHandler and real Core graph", status: "running", network: [] }
const originalFetch = globalThis.fetch
globalThis.fetch = (input, init) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url)
  report.network.push({ method: init?.method ?? "GET", origin: url.origin, path: url.pathname })
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) throw new Error("Non-loopback request denied in isolated Core probe")
  return originalFetch(input, init)
}
let service
try {
  const { webHandler } = await import(pathToFileURL(process.env.ARFORGE_ACCEPTANCE_SERVER_ENTRY).href)
  report.imported = true
  service = webHandler()
  const response = await service.handler(new Request("http://127.0.0.1/api/health"))
  report.healthStatus = response.status
  report.health = await response.json()
  if (response.status !== 200 || report.health.healthy !== true) throw new Error("Actual Core health check failed")
  report.status = "passed"
} catch (error) {
  report.status = "failed"
  report.error = String(error.stack ?? error)
} finally {
  if (service) await service.dispose()
  report.finishedAt = new Date().toISOString()
  await writeFile(resolve(output, "probe-report.json"), JSON.stringify(report, null, 2))
}
console.log(JSON.stringify(report))
process.exitCode = report.status === "passed" ? 0 : 1
