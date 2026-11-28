import { afterEach, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { assertUnchangedSource, captureSource, verifyDelivery, writeDeliveryProvenance } from "./usage-provenance"

const roots: string[] = []
// These scenarios perform real Git and Windows filesystem operations under the test watchdog.
const provenanceTimeout = 12_000
const sha256 = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex")
async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "arforge provenance [test] "))
  roots.push(root)
  execFileSync("git", ["init", "--quiet", "--template=", root], { windowsHide: true })
  await put(root, "package.json", "{}")
  await put(root, "bun.lock", "lock")
  await put(root, "packages/core/src/main.ts", "export const value = 1\r\n")
  return root
}
async function put(root: string, name: string, content: string | Uint8Array = "fixture") {
  const target = path.join(root, name)
  await mkdir(path.dirname(target), { recursive: true })
  await writeFile(target, content)
}
async function putAll(root: string, names: readonly string[], content: string | Uint8Array) {
  const writes = await Promise.allSettled(names.map((name) => put(root, name, content)))
  const failed = writes.find((result) => result.status === "rejected")
  if (failed) throw failed.reason
}
afterEach(async () => {
  // These are only mkdtemp-owned fixtures, never workspace or delivery roots.
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

test("captures tracked and untracked workspace bytes, assets, shipped dist and root inputs in ordinal order", async () => {
  const root = await fixture()
  execFileSync("git", ["-C", root, "add", "package.json"], { windowsHide: true })
  const included = [
    "packages/desktop/src/z.ts",
    "packages/app/src/A.tsx",
    "packages/server/src/new.ts",
    "packages/sdk/js/src/generated.ts",
    "packages/ui/assets/font.bin",
    "packages/desktop/icons/prod/icon.ico",
    "packages/ghostty-web/dist/ghostty-vt.wasm",
    "packages/gitlab-ai-provider/dist/index.js",
    "patches/dependency.patch",
    "script/build.ts",
    "scripts/build.ps1",
    "assets/icon.svg",
    "tsconfig.base.json",
    "bunfig.toml",
    ".github/TEAM_MEMBERS",
    "packages/core/src/目录 [1] space.ts",
    "packages/core/src/secrets.ts",
  ]
  await putAll(root, included.toReversed(), Buffer.from([0, 255, 13, 10]))
  const first = await captureSource(root)
  expect(first.files.map((file) => file.path)).toEqual(
    [...included, "package.json", "bun.lock", "packages/core/src/main.ts"].sort(),
  )
  expect(first.files.find((file) => file.path === included[0])?.sha256).toBe(sha256(Buffer.from([0, 255, 13, 10])))
  expect(first.files.find((file) => file.path.endsWith("main.ts"))?.sha256).toBe(sha256("export const value = 1\r\n"))
  expect(await captureSource(root)).toEqual(first)
  expect(first.sourceTreeSha256).toBe(sha256(JSON.stringify(first.files)))
}, provenanceTimeout)

test("excludes secrets, user data, temporary and generated output even when tracked", async () => {
  const root = await fixture()
  const before = await captureSource(root)
  const excluded = [
    ".env",
    ".env.production",
    ".npmrc",
    "opencode.json",
    ".tmp/source.ts",
    "packages/core/.env",
    "packages/app/.env.local",
    "packages/core/.npmrc",
    "packages/arforge/config.json",
    "packages/core/.arforge/settings.json",
    "packages/core/user-data/settings.json",
    "packages/core/profiles/default.json",
    "packages/core/secrets/token.json",
    "packages/core/credentials.json",
    "packages/core/auth.json",
    "packages/core/key.pem",
    "packages/core/signing.pfx",
    "packages/core/state.sqlite-wal",
    "packages/core/.tmp-probe/input.ts",
    "packages/core/node_modules/dependency/index.js",
    "packages/desktop/out/main/index.js",
    "packages/desktop/dist-acceptance/Arforge.exe",
    "packages/arforge/dist/node.js",
    "packages/app/e2e/reproduction/case/results/screenshot.png",
    "packages/app/test-results/result.json",
    "packages/core/test/.cache/file",
    "packages/core/tsconfig.tsbuildinfo",
    "packages/desktop/resources/agent-python-dist/runtime.exe",
    "packages/desktop/resources/.agent-python-build/file",
  ]
  await putAll(root, excluded, "synthetic-secret-marker")
  execFileSync("git", ["-C", root, "add", "--force", "packages/core/credentials.json"], { windowsHide: true })
  expect(await captureSource(root)).toEqual(before)
}, provenanceTimeout)

test.each(["change", "add", "remove"])(
  "refuses delivery on source %s, preserving artifacts without metadata",
  async (kind) => {
    const root = await fixture()
    await put(root, "packages/core/package.json", "{}")
    const before = await captureSource(root)
    if (kind === "change") await put(root, "packages/core/src/main.ts", "export const value = 2\r\n")
    if (kind === "add") await put(root, "packages/llm/src/new.ts")
    if (kind === "remove") await rm(path.join(root, "packages/core/src/main.ts"))
    const delivery = path.join(root, ".tmp/unpacked")
    await put(delivery, "Arforge.exe", "exe")
    await put(delivery, "resources/app.asar", "asar")
    await expect(writeDeliveryProvenance(root, before, delivery)).rejects.toThrow("Source changed during build")
    await expect(readFile(path.join(delivery, "local-delivery.json"))).rejects.toThrow()
    expect(await readFile(path.join(delivery, "Arforge.exe"), "utf8")).toBe("exe")
  },
  provenanceTimeout,
)

test("rejects changed revision and malformed or altered snapshot digest", async () => {
  const root = await fixture()
  const before = await captureSource(root)
  expect(() => assertUnchangedSource(before, { ...before, sourceRevision: "a".repeat(40) })).toThrow()
  expect(() => assertUnchangedSource({ ...before, sourceTreeSha256: "0".repeat(64) }, before)).toThrow()
}, provenanceTimeout)

test("does not follow input junctions or artifact links", async () => {
  const root = await fixture()
  const outside = await fixture()
  await symlink(outside, path.join(root, "packages/linked"), "junction")
  await expect(captureSource(root)).rejects.toThrow("link")
  const artifactRoot = await fixture()
  const before = await captureSource(artifactRoot)
  const delivery = path.join(artifactRoot, ".tmp/unpacked")
  await put(delivery, "Arforge.exe", "exe")
  await put(outside, "app.asar", "outside")
  await symlink(outside, path.join(delivery, "resources"), "junction")
  await expect(writeDeliveryProvenance(artifactRoot, before, delivery)).rejects.toThrow("link")
  await expect(readFile(path.join(delivery, "local-delivery.json"))).rejects.toThrow()
}, provenanceTimeout)

test("binds raw EXE and ASAR hashes to source and an explicitly pending acceptance receipt", async () => {
  const root = await fixture()
  const before = await captureSource(root)
  const delivery = path.join(root, ".tmp/unpacked")
  const exe = Buffer.from([0, 255, 10, 13, 1])
  await put(delivery, "Arforge.exe", exe)
  await put(delivery, "resources/app.asar", "asar-contents")
  await writeDeliveryProvenance(root, before, delivery)
  const metadata = JSON.parse(await readFile(path.join(delivery, "local-delivery.json"), "utf8"))
  const sourceBytes = await readFile(path.join(delivery, "source-manifest.json"))
  expect(JSON.parse(sourceBytes.toString())).toEqual(before)
  expect(metadata.sourceManifest).toEqual({
    path: "source-manifest.json",
    sha256: sha256(sourceBytes),
    sourceTreeSha256: before.sourceTreeSha256,
    fileCount: before.files.length,
  })
  expect(metadata.artifacts).toEqual([
    { path: "Arforge.exe", size: exe.length, sha256: sha256(exe) },
    { path: "resources/app.asar", size: 13, sha256: sha256("asar-contents") },
  ])
  expect(metadata.acceptance).toEqual({ status: "pending", receiptPath: "acceptance-receipt.json" })
  expect(metadata.sourceRevision).toBe(before.sourceRevision)
  expect(Number.isFinite(Date.parse(metadata.builtAt))).toBe(true)
  expect(metadata.signing).toBe(false)
  expect(metadata.publishing).toBe(false)
  expect(metadata.desktopShortcutCreated).toBe(false)
  const receipt = JSON.parse(await readFile(path.join(delivery, metadata.acceptance.receiptPath), "utf8"))
  expect(receipt.status).toBe("pending")
  expect(receipt.artifacts).toEqual(metadata.artifacts)
  expect(receipt.sourceTreeSha256).toBe(before.sourceTreeSha256)
  expect((await verifyDelivery(root, delivery)).sourceAndArtifacts).toBe("verified")
  // Windows PowerShell 5.1 writes a UTF-8 BOM when updating shortcut metadata.
  const metadataPath = path.join(delivery, "local-delivery.json")
  await writeFile(metadataPath, "\ufeff" + JSON.stringify(metadata))
  expect((await verifyDelivery(root, delivery)).sourceAndArtifacts).toBe("verified")
  await expect(writeDeliveryProvenance(root, before, delivery)).rejects.toThrow()
}, provenanceTimeout)

test.each(["source", "exe", "asar", "manifest"])("independent verify rejects changed %s", async (kind) => {
  const root = await fixture()
  const before = await captureSource(root)
  const delivery = path.join(root, ".tmp/unpacked")
  await put(delivery, "Arforge.exe", "exe")
  await put(delivery, "resources/app.asar", "asar")
  await writeDeliveryProvenance(root, before, delivery)
  if (kind === "source") await put(root, "packages/core/src/main.ts", "changed")
  if (kind === "exe") await put(delivery, "Arforge.exe", "changed")
  if (kind === "asar") await put(delivery, "resources/app.asar", "changed")
  if (kind === "manifest") await put(delivery, "source-manifest.json", JSON.stringify({ ...before, files: [] }))
  await expect(verifyDelivery(root, delivery)).rejects.toThrow()
}, provenanceTimeout)

test("runtime search executable and its licenses are included in delivery verification", async () => {
  const root = await fixture()
  const before = await captureSource(root)
  const delivery = path.join(root, ".tmp/unpacked")
  await put(delivery, "Arforge.exe", "exe")
  await put(delivery, "resources/app.asar", "asar")
  const filenames = ["rg.exe", "COPYING", "LICENSE-MIT", "UNLICENSE"]
  for (const name of filenames) await put(delivery, `resources/ripgrep/${name}`, name)
  await writeDeliveryProvenance(root, before, delivery)
  const proof = await verifyDelivery(root, delivery)
  expect(proof.artifacts.slice(2)).toEqual(
    filenames.map((name) => ({ path: `resources/ripgrep/${name}`, size: name.length, sha256: sha256(name) })),
  )
  await put(delivery, "resources/ripgrep/rg.exe", "changed")
  await expect(verifyDelivery(root, delivery)).rejects.toThrow("Delivery artifact hashes changed")
}, provenanceTimeout)

test("missing app.asar fails without creating delivery metadata", async () => {
  const root = await fixture()
  const before = await captureSource(root)
  const delivery = path.join(root, ".tmp/unpacked")
  await put(delivery, "Arforge.exe")
  await expect(writeDeliveryProvenance(root, before, delivery)).rejects.toThrow()
  await expect(readFile(path.join(delivery, "local-delivery.json"))).rejects.toThrow()
}, provenanceTimeout)

test("usage verification binds the native Windows sandbox helper to its artifact digest", async () => {
  const root = await fixture()
  const before = await captureSource(root)
  const delivery = path.join(root, ".tmp/unpacked")
  await put(delivery, "Arforge.exe", "exe")
  await put(delivery, "resources/app.asar", "asar")
  const executable = "resources/windows-sandbox/arforge-sandbox.exe"
  await put(delivery, executable, "sandbox")
  await writeDeliveryProvenance(root, before, delivery)
  expect((await verifyDelivery(root, delivery)).artifacts).toContainEqual({
    path: executable,
    size: 7,
    sha256: sha256("sandbox"),
  })
  await put(delivery, executable, "changed")
  await expect(verifyDelivery(root, delivery)).rejects.toThrow("Delivery artifact hashes changed")
}, provenanceTimeout)

const windowsTest = process.platform === "win32" ? test : test.skip
windowsTest.each(["powershell.exe", "pwsh.exe"])(
  "%s parses packaging and runs snapshot/finalize/verify CLI",
  async (shell) => {
    const root = await fixture()
    const delivery = path.join(root, ".tmp/unpacked")
    await put(delivery, "Arforge.exe", "exe")
    await put(delivery, "resources/app.asar", "asar")
    const quote = (value: string) => "'" + value.replaceAll("'", "''") + "'"
    const helper = fileURLToPath(new URL("./usage-provenance.ts", import.meta.url))
    const build = fileURLToPath(new URL("./build-usage-win.ps1", import.meta.url))
    const sourceBefore = path.join(root, ".tmp/source-before.json")
    const prefix = `& ${quote(process.execPath)} ${quote(helper)}`
    // Only parse the packaging script; canonical build tools are never invoked.
    const command = [
      "$ErrorActionPreference = 'Stop'",
      "$tokens = $null; $errors = $null",
      `[void][System.Management.Automation.Language.Parser]::ParseFile(${quote(build)}, [ref]$tokens, [ref]$errors)`,
      "if ($errors.Count) { throw ($errors | Out-String) }",
      `${prefix} snapshot ${quote(root)} ${quote(sourceBefore)}`,
      "if ($LASTEXITCODE) { throw 'snapshot failed' }",
      `${prefix} finalize ${quote(root)} ${quote(sourceBefore)} ${quote(delivery)}`,
      "if ($LASTEXITCODE) { throw 'finalize failed' }",
      `${prefix} verify ${quote(root)} ${quote(delivery)}`,
      "if ($LASTEXITCODE) { throw 'verify failed' }",
    ].join("\n")
    const output = execFileSync(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 20_000,
    })
    expect(output).toContain('"sourceAndArtifacts": "verified"')
  },
  25_000,
)
