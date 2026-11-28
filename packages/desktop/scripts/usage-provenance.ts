import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import { lstat, open, readFile, readdir, realpath, writeFile } from "node:fs/promises"
import path from "node:path"

type FileHash = { path: string; size: number; sha256: string }
type SourceManifest = {
  schemaVersion: 1
  coverage: "usage-workspace-v1"
  sourceRevision: string | null
  sourceTreeSha256: string
  files: FileHash[]
}
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex")
const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n"

// Scan the filesystem, not the Git index: local untracked/ignored build inputs count.
// Package sources (including generated SDK source), assets, scripts and configs are
// retained. These two checked-in dist trees are consumed as source dependencies.
const shippedDist = new Set(["packages/ghostty-web/dist", "packages/gitlab-ai-provider/dist"])
const trees = new Set(["packages", "patches", "script", "scripts", "assets"])
const rootFiles = new Set([
  "package.json",
  "bun.lock",
  "bun.lockb",
  "package-lock.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "yarn.lock",
  "bunfig.toml",
  "turbo.json",
  ".gitattributes",
  ".gitignore",
  ".editorconfig",
  ".npmignore",
  ".oxlintrc.json",
  ".prettierignore",
])
const excludedDirectories = new Set([
  "node_modules",
  ".git",
  ".bun",
  ".turbo",
  ".cache",
  ".tmp",
  "tmp",
  "temp",
  "coverage",
  ".arforge",
  ".arforge-run",
  ".codex",
  ".codex-runtime",
  ".codex-tmp",
  "user-data",
  "userdata",
  "profiles",
  "secrets",
  "credentials",
  ".aws",
  ".ssh",
  ".config",
  ".local",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".ruff_cache",
  ".mypy_cache",
  "test-results",
  "playwright-report",
  ".playwright-temp",
  ".vinxi",
  ".output",
  ".next",
  ".astro",
  ".svelte-kit",
])
function excluded(relative: string, directory: boolean) {
  const name = path.posix.basename(relative).toLowerCase()
  if (name.startsWith(".tmp-") || /^\.env(?:\.|$)/.test(name)) return true
  if (directory) {
    if (excludedDirectories.has(name)) return true
    // Build output locations, not similarly named source modules such as src/build.
    if (/^packages\/(?:[^/]+|sdk\/js)\/(?:dist(?:-[^/]+)?|out|build|target)$/.test(relative)) {
      return !shippedDist.has(relative)
    }
    return (
      /^packages\/app\/e2e\/reproduction\/.*\/(?:results|dist)$/.test(relative) ||
      /^packages\/desktop\/(?:native\/(?:build|swift-build)|resources\/(?:agent-python-dist|\.agent-python-build))$/.test(
        relative,
      )
    )
  }
  return (
    relative === "packages/arforge/config.json" ||
    /^(?:\.npmrc|\.yarnrc(?:\.yml)?|\.netrc|auth\.jsonc?)$/.test(name) ||
    /(?:^|[._-])(?:secrets?|credentials?|tokens?|passwords?|private[-_]?keys?)(?:[._-].*)?\.(?:jsonc?|ya?ml|toml|ini|txt)$/.test(
      name,
    ) ||
    /\.local\.(?:jsonc?|ya?ml|toml|ini)$/.test(name) ||
    /\.(?:pem|key|pfx|p12|db|sqlite3?)(?:-(?:wal|shm))?$/.test(name) ||
    /\.(?:log|stdout|stderr|tsbuildinfo|pyc|bak|backup)$/.test(name)
  )
}

async function safePath(root: string, relative: string) {
  if (!relative || relative.includes("\\") || relative.split("/").some((p) => !p || p === "." || p === "..")) {
    throw new Error("Invalid provenance path")
  }
  let current = root
  for (const part of relative.split("/")) {
    current = path.join(current, part)
    if ((await lstat(current)).isSymbolicLink()) throw new Error(`Provenance input contains link: ${relative}`)
  }
  return current
}

async function fileHash(root: string, relative: string): Promise<FileHash> {
  const filename = await safePath(root, relative)
  const handle = await open(filename, "r")
  try {
    const before = await handle.stat()
    if (!before.isFile()) throw new Error(`Provenance input is not a file: ${relative}`)
    const digest = createHash("sha256")
    for await (const chunk of handle.createReadStream({ autoClose: false })) digest.update(chunk)
    const after = await lstat(await safePath(root, relative))
    if (
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs ||
      before.ino !== after.ino
    ) {
      throw new Error(`Provenance input changed while hashing: ${relative}`)
    }
    return { path: relative, size: before.size, sha256: digest.digest("hex") }
  } finally {
    await handle.close()
  }
}

export async function captureSource(input: string): Promise<SourceManifest> {
  const root = await realpath(input)
  const names: string[] = []
  async function visit(relative: string) {
    const info = await lstat(path.join(root, relative))
    if (excluded(relative, info.isDirectory() || info.isSymbolicLink())) return
    if (info.isSymbolicLink()) throw new Error(`Provenance input contains link: ${relative}`)
    if (info.isFile()) names.push(relative)
    else if (info.isDirectory()) {
      for (const name of await readdir(path.join(root, relative))) await visit(`${relative}/${name}`)
    } else throw new Error(`Unsupported provenance input: ${relative}`)
  }
  for (const name of await readdir(root)) {
    if (trees.has(name) || rootFiles.has(name) || /^tsconfig(?:\.[^/]+)?\.json$/.test(name)) await visit(name)
  }
  // packages/script reads this optional root input; do not enumerate other .github state.
  try {
    await visit(".github/TEAM_MEMBERS")
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error
  }
  const files: FileHash[] = []
  for (const name of names.sort()) files.push(await fileHash(root, name))
  if (!files.some((file) => file.path === "package.json") || !files.some((file) => file.path.startsWith("packages/"))) {
    throw new Error("Provenance requires a workspace package.json and package inputs")
  }
  const revision = spawnSync("git", ["-C", root, "rev-parse", "--verify", "HEAD"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 10_000,
  })
  return {
    schemaVersion: 1,
    coverage: "usage-workspace-v1",
    sourceRevision: revision.status === 0 ? revision.stdout.trim() : null,
    sourceTreeSha256: hash(JSON.stringify(files)),
    files,
  }
}

export function assertUnchangedSource(before: SourceManifest, after: SourceManifest) {
  if (
    before.schemaVersion !== 1 ||
    before.coverage !== after.coverage ||
    before.sourceTreeSha256 !== hash(JSON.stringify(before.files)) ||
    before.sourceRevision !== after.sourceRevision ||
    before.sourceTreeSha256 !== after.sourceTreeSha256
  ) {
    throw new Error("Source changed during build or since delivery; refusing provenance verification")
  }
}

async function hashArtifacts(output: string) {
  const names = ["Arforge.exe", "resources/app.asar"]
  const resources = await readdir(await safePath(output, "resources"))
  if (resources.includes("ripgrep")) {
    for (const name of ["rg.exe", "COPYING", "LICENSE-MIT", "UNLICENSE"]) names.push(`resources/ripgrep/${name}`)
  }
  if (resources.includes("windows-sandbox")) names.push("resources/windows-sandbox/arforge-sandbox.exe")
  return Promise.all(names.map((name) => fileHash(output, name)))
}

export async function writeDeliveryProvenance(root: string, before: SourceManifest, unpacked: string) {
  // No delivery metadata is written until the entire input set and artifacts pass.
  assertUnchangedSource(before, await captureSource(root))
  const output = await realpath(unpacked)
  const artifacts = await hashArtifacts(output)
  const sourceBytes = json(before)
  const acceptance = { status: "pending", receiptPath: "acceptance-receipt.json" }
  const metadata = {
    schemaVersion: 1,
    version: "1.0.0",
    channel: "prod",
    appId: "ai.arforge.desktop",
    executable: "Arforge.exe",
    desktopShortcutCreated: false,
    signing: false,
    publishing: false,
    builtAt: new Date().toISOString(),
    sourceRevision: before.sourceRevision,
    sourceManifest: {
      path: "source-manifest.json",
      sha256: hash(sourceBytes),
      sourceTreeSha256: before.sourceTreeSha256,
      fileCount: before.files.length,
    },
    artifacts,
    acceptance,
    limitations: [
      "Workspace input hashes, not a reproducible-build or runtime-acceptance claim.",
      "Dependencies/toolchain installations, environment overrides and dynamically fetched catalog data are not independently proven.",
      "Arforge.exe, resources/app.asar and the bundled ripgrep and Windows sandbox helper (when present) are hashed.",
      "Before/after snapshots cannot detect a source edit reverted between captures; build from a quiescent workspace.",
      "Secret/config exclusions are path-based, not a content audit; the manifest contains only relative paths, sizes and hashes.",
    ],
  }
  await writeFile(path.join(output, "source-manifest.json"), sourceBytes, { flag: "wx" })
  await writeFile(
    path.join(output, acceptance.receiptPath),
    json({
      schemaVersion: 1,
      status: "pending",
      sourceTreeSha256: before.sourceTreeSha256,
      artifacts,
    }),
    { flag: "wx" },
  )
  await writeFile(path.join(output, "local-delivery.json"), json(metadata), { flag: "wx" })
}

/** Read-only: verifies current inputs and delivered bytes, never upgrades acceptance. */
export async function verifyDelivery(root: string, delivery: string) {
  const output = await realpath(delivery)
  const metadata = JSON.parse(
    (await readFile(await safePath(output, "local-delivery.json"), "utf8")).replace(/^\uFEFF/, ""),
  )
  const sourceBytes = await readFile(await safePath(output, "source-manifest.json"))
  const manifest: SourceManifest = JSON.parse(sourceBytes.toString("utf8"))
  if (
    metadata.schemaVersion !== 1 ||
    metadata.sourceManifest.path !== "source-manifest.json" ||
    hash(sourceBytes) !== metadata.sourceManifest.sha256 ||
    metadata.sourceRevision !== manifest.sourceRevision ||
    metadata.sourceManifest.sourceTreeSha256 !== manifest.sourceTreeSha256 ||
    metadata.sourceManifest.fileCount !== manifest.files.length
  ) {
    throw new Error("Delivery source manifest does not match metadata")
  }
  assertUnchangedSource(manifest, await captureSource(root))
  const artifacts = await hashArtifacts(output)
  if (JSON.stringify(artifacts) !== JSON.stringify(metadata.artifacts))
    throw new Error("Delivery artifact hashes changed")
  return {
    sourceAndArtifacts: "verified",
    sourceTreeSha256: manifest.sourceTreeSha256,
    artifacts,
    acceptance: "not evaluated; inspect acceptance-receipt.json separately",
  }
}

// Bun runs this helper on both Windows PowerShell 5.1 and PowerShell 7. No shell
// interpolation or Git filename parsing; each CLI argument is a separate path.
if (import.meta.main) {
  const [command, root, manifestOrDelivery, output] = process.argv.slice(2)
  if (!root || !manifestOrDelivery)
    throw new Error(
      "Usage: usage-provenance.ts snapshot <repo> <manifest> | finalize <repo> <manifest> <unpacked> | verify <repo> <delivery>",
    )
  if (command === "snapshot") {
    await writeFile(manifestOrDelivery, json(await captureSource(root)), { flag: "wx" })
  } else if (command === "finalize" && output) {
    await writeDeliveryProvenance(root, JSON.parse(await readFile(manifestOrDelivery, "utf8")), output)
  } else if (command === "verify") {
    console.log(json(await verifyDelivery(root, manifestOrDelivery)))
  } else throw new Error("Unknown or incomplete provenance command")
}
