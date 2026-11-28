import { expect, test } from "bun:test"
import { execFile } from "node:child_process"
import { mkdtemp, mkdir, symlink, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { promisify } from "node:util"

// Both lifecycle cases execute exactly the same frozen handler/adapter bytes.
const compiled = Bun.build({ entrypoints: [join(import.meta.dir, "serve-pty-close.fixture.ts")], target: "node", format: "esm", external: ["jsonc-parser", "@lydell/node-pty"] }).then(async build => {
  if (!build.success) throw new AggregateError(build.logs, "Wire fixture transpilation failed")
  return build.outputs[0].text()
})

test.each(["ack", "abort"] as const)("PTY close releases the Node HTTP connection and attachment (%s)", async mode => {
  const owned = await mkdtemp(join(tmpdir(), "arforge-pty-close-wire-"))
  const home = join(owned, "home"), bundle = join(owned, "wire.mjs")
  await mkdir(home)
  const coreModules = join(dirname(dirname(createRequire(import.meta.url).resolve("@arforge-ai/core/pty"))), "node_modules")
  await symlink(coreModules, join(owned, "node_modules"), process.platform === "win32" ? "junction" : "dir")
  await writeFile(bundle, await compiled)
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, ARFORGE_TEST_HOME: home, ARFORGE_HOME: home,
    XDG_CONFIG_HOME: join(home, "config"), XDG_DATA_HOME: join(home, "data"), XDG_CACHE_HOME: join(home, "cache"), XDG_STATE_HOME: join(home, "state"),
    ARFORGE_DB_URL: "", ARFORGE_DB_ADMIN_URL: "", ARFORGE_MULTIAGENT_DB_URL: "", ARFORGE_DATABASE_MODE: "local", ARFORGE_DISABLE_MODELS_FETCH: "1", ARFORGE_DISABLE_DEFAULT_PLUGINS: "1" }
  if (mode === "abort" && env.ARFORGE_PTY_WIRE_RECEIPT) env.ARFORGE_PTY_WIRE_RECEIPT = env.ARFORGE_PTY_WIRE_RECEIPT.replace(/\.json$/, "-abort.json")
  // Bun's node:http compatibility has a different upgrade/shutdown lifecycle.
  // Production desktop/CLI use Node; exercise that runtime directly.
  const run = await promisify(execFile)(process.env.ARFORGE_TEST_NODE ?? "node", [bundle, mode], { env, windowsHide: true, timeout: 15000, maxBuffer: 1024 * 1024 })
  expect(run.stderr).not.toContain("Invalid frame header")
}, 30000)
