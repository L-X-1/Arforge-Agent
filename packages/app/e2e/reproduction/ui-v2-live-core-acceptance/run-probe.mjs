import { spawn } from "node:child_process"
import { mkdir, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
const root = dirname(fileURLToPath(import.meta.url))
const repo = resolve(root, "../../../../..")
const output = join(root, "results", new Date().toISOString().replaceAll(/[:.]/g, "-"))
const testEnvironment = { ...process.env }
for (const key of Object.keys(testEnvironment)) if (/^(?:VITE_|ARFORGE_|OPENCODE_|OPENAI_|ANTHROPIC_|AWS_|AZURE_|GOOGLE_|GEMINI_|DEEPSEEK_|PW_|PLAYWRIGHT_)/i.test(key) || /(?:PASSWORD|SECRET|TOKEN|API_KEY)/i.test(key) || /^(?:NODE_OPTIONS|NODE_PATH|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY)$/i.test(key)) delete testEnvironment[key]
for (const directory of ["profile", "profile/home", "profile/config", "profile/managed", "workspace"]) await mkdir(join(output, directory), { recursive: true })
Object.assign(testEnvironment, {
  ARFORGE_HOME: join(output, "profile"), ARFORGE_TEST_HOME: join(output, "profile/home"),
  ARFORGE_CONFIG_DIR: join(output, "profile/config"), ARFORGE_TEST_MANAGED_CONFIG_DIR: join(output, "profile/managed"),
  ARFORGE_DATABASE_MODE: "local", ARFORGE_DB: join(output, "fixture.sqlite"),
  ARFORGE_DISABLE_PROJECT_CONFIG: "1", ARFORGE_DISABLE_MODELS_FETCH: "true",
  ARFORGE_MODELS_PATH: join(repo, "packages/core/test/plugin/fixtures/models-dev.json"),
  ARFORGE_ACCEPTANCE_SERVER_ENTRY: join(repo, "packages/server/src/routes.ts"),
})
for (const name of ["ARFORGE_HOME", "ARFORGE_TEST_HOME", "ARFORGE_CONFIG_DIR", "ARFORGE_TEST_MANAGED_CONFIG_DIR", "ARFORGE_DB"]) {
  const inside = relative(output, testEnvironment[name])
  if (!inside || inside.startsWith("..") || isAbsolute(inside)) throw new Error("Unsafe isolated test profile")
}
console.log(JSON.stringify({ output, runtime: process.execPath, realCore: true }))
let stdout = "", stderr = ""
const bun = process.argv.includes("--bun")
const runtime = bun ? join(repo, ".tools/bun-1.3.14/bun.exe") : process.execPath
const args = bun ? ["--no-install", "--no-env-file", join(root, "probe.mjs"), output]
 : process.argv.includes("--compiled") ? [join(root, "results", "compiled", "probe.mjs"), output]
 : ["--experimental-transform-types", "--loader", pathToFileURL(join(root, "node-loader.mjs")).href, join(root, "probe.mjs"), output]
const child = spawn(runtime, args, { cwd: join(output, "workspace"), env: testEnvironment, stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
child.stdout.on("data", (data) => { stdout += String(data); process.stdout.write(data) })
child.stderr.on("data", (data) => { stderr += String(data); process.stderr.write(data) })
const timer = setTimeout(() => { console.error("Isolated probe exceeded 60s"); child.kill() }, 60000)
const exit = await new Promise((done, fail) => { child.on("error", fail); child.on("exit", (code, signal) => done({ code, signal })) })
clearTimeout(timer)
await writeFile(join(output, "process.json"), JSON.stringify({ ...exit, childPID: child.pid, runtime, finishedAt: new Date().toISOString(), stdout, stderr }, null, 2))
process.exitCode = exit.code === 0 ? 0 : 1
