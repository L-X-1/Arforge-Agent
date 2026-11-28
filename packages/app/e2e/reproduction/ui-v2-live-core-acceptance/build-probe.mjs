import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { mkdir, readFile, writeFile } from "node:fs/promises"
const root = dirname(fileURLToPath(import.meta.url))
const appRequire = createRequire(new URL("../../../package.json", import.meta.url))
const viteRequire = createRequire(appRequire.resolve("vite"))
const cliRequire = createRequire(new URL("../../../../cli/package.json", import.meta.url))
const { build } = viteRequire("esbuild")
await mkdir(join(root, "results", "compiled"), { recursive: true })
try {
  const result = await build({
    entryPoints: [join(root, "probe.mjs")], outfile: join(root, "results", "compiled", "probe.mjs"),
    bundle: true, platform: "node", format: "esm", target: "node24", conditions: ["node"],
    loader: { ".txt": "text", ".md": "text", ".sql": "text" },
    banner: { js: 'import { createRequire as __probeRequire } from "node:module"; const require = __probeRequire(import.meta.url);' },
    external: ["node:*"], logLevel: "warning", metafile: true,
    plugins: [{ name: "workspace-entry", setup(build) {
      build.onResolve({ filter: /^@arforge-ai\/server\/routes$/ }, () => ({ path: cliRequire.resolve("@arforge-ai/server/routes") }))
      build.onLoad({ filter: /[\\/]core[\\/]src[\\/].*\.ts$/ }, async ({ path }) => {
        const code = await readFile(path, "utf8")
        const source = code.replace(/(\bfrom\s+["'][^"'\r\n]+["'])\s+with\s*\{\s*type:\s*["'](?:text|file)["']\s*\}/g, "$1")
        if (source !== code) return { contents: source, loader: "ts" }
      })
      build.onResolve({ filter: /\.wasm$/ }, ({ path, resolveDir }) => ({ path: createRequire(join(resolveDir, "package.json")).resolve(path), namespace: "probe-file-asset" }))
      build.onLoad({ filter: /.*/, namespace: "probe-file-asset" }, ({ path }) => ({ contents: "export default " + JSON.stringify(path), loader: "js" }))
    } }],
  })
  await writeFile(join(root, "results", "compiled", "build-manifest.json"), JSON.stringify(result.metafile, null, 2))
  console.log(JSON.stringify({ built: true, modules: Object.keys(result.metafile.inputs).length }))
} catch (error) {
  await writeFile(join(root, "results", "compiled", "build-error.json"), JSON.stringify({ message: error.message, errors: error.errors }, null, 2))
  process.exitCode = 1
}
