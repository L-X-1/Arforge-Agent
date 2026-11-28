import { existsSync, statSync } from "node:fs"
import { fileURLToPath, pathToFileURL } from "node:url"
import { createRequire } from "node:module"
import { readFile } from "node:fs/promises"
const cliRequire = createRequire(new URL("../../../../cli/package.json", import.meta.url))

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "@npmcli/config/lib/definitions/index.js") {
    const original = createRequire(context.parentURL).resolve(specifier)
    const source = 'import { createRequire } from "node:module"; const actual = createRequire(' + JSON.stringify(context.parentURL) + ')(' + JSON.stringify(original) + '); export const { definitions, flatten, nerfDarts, shorthands } = actual;'
    return { url: "data:text/javascript;base64," + Buffer.from(source).toString("base64"), shortCircuit: true }
  }
  try { return await nextResolve(specifier, context) } catch (error) {
    if (specifier.startsWith(".") || specifier.startsWith("file:")) {
      const base = new URL(specifier, context.parentURL)
      if (base.protocol === "file:") {
        const file = fileURLToPath(base)
        const candidates = [".ts", ".mts", ".js", "/index.ts", "/index.js"].map((suffix) => file + suffix)
        if (/\.m?js$/.test(file)) candidates.unshift(file.replace(/\.m?js$/, ".ts"))
        for (const candidate of candidates) {
          if (existsSync(candidate) && statSync(candidate).isFile()) return { url: pathToFileURL(candidate).href, shortCircuit: true }
        }
      }
    } else if (!specifier.startsWith("node:")) {
      try { return { url: pathToFileURL(cliRequire.resolve(specifier)).href, shortCircuit: true } } catch {}
    }
    throw error
  }
}

export async function load(url, context, nextLoad) {
  if (url.startsWith("file:") && new URL(url).pathname.endsWith(".wasm")) {
    return { format: "module", source: "export default " + JSON.stringify(fileURLToPath(url)), shortCircuit: true }
  }
  if (url.startsWith("file:") && /\.(?:txt|md)$/.test(new URL(url).pathname)) {
    return { format: "module", source: "export default " + JSON.stringify(await readFile(fileURLToPath(url), "utf8")), shortCircuit: true }
  }
  return nextLoad(url, context)
}
