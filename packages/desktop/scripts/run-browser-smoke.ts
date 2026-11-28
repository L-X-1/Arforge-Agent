import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

const smoke = process.argv[2]
if ((smoke !== "embed" && smoke !== "workbench") || process.argv.length !== 3) {
  throw new Error("Usage: bun packages/desktop/scripts/run-browser-smoke.ts <embed|workbench>")
}

const require = createRequire(import.meta.url)
const electronDirectory = dirname(require.resolve("electron/package.json"))
const electronName = (await readFile(join(electronDirectory, "path.txt"), "utf8")).trim()
if (!electronName) throw new Error("Installed Electron executable path is empty")
const executable = join(electronDirectory, "dist", electronName)
const output = resolve(process.env.ARFORGE_BROWSER_SMOKE_OUTPUT ?? join(import.meta.dir, "../../../artifacts"))

const scratch = await mkdtemp(join(tmpdir(), `arforge-browser-${smoke}-smoke-`))
try {
  const profile = join(scratch, "profile")
  await mkdir(profile)
  await mkdir(output, { recursive: true })
  const build = await Bun.build({
    entrypoints: [join(import.meta.dir, `browser-${smoke}-smoke.ts`)],
    target: "node",
    format: "cjs",
    external: ["electron"],
    naming: "smoke.cjs",
    outdir: scratch,
  })
  if (!build.success) throw new Error(build.logs.join("\n"))

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ARFORGE_BROWSER_SMOKE_OUTPUT: output,
    ARFORGE_BROWSER_SMOKE_PROFILE: profile,
  }
  delete env.ELECTRON_RUN_AS_NODE
  const child = Bun.spawn([executable, join(scratch, "smoke.cjs")], {
    env,
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  })
  process.exitCode = await child.exited
} finally {
  await rm(scratch, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
}
