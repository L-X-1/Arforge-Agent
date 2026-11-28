import { cp, mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"

type Package = {
  name: string
  version: string
  type?: string
  exports?: Record<string, string>
  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  peerDependenciesMeta?: Record<string, { optional?: boolean }>
}

const plugin = fileURLToPath(new URL("../../plugin/", import.meta.url))

export function runtimeExports(exports: Record<string, string>) {
  return Object.fromEntries(
    Object.entries(exports).map(([name, source]) => [
      name,
      {
        types: source.replace("./src/", "./types/"),
        default: source.replace("./src/", "./runtime/").replace(/\.tsx?$/, ".js"),
      },
    ]),
  )
}

/** A real distributable SDK, including its dependency closure, not a QA profile seed. */
export async function buildPluginSDK(output: string, version: string) {
  await compileWorkspace(plugin, output, version, new Set())
}

async function compileWorkspace(source: string, output: string, version: string, ancestors: Set<string>) {
  const pkg = JSON.parse(await readFile(path.join(source, "package.json"), "utf8")) as Package
  if (!pkg.exports) throw new Error(`SDK package ${pkg.name} has no public exports`)
  await mkdir(output, { recursive: true })
  const result = await Bun.build({
    entrypoints: Object.values(pkg.exports).map((entry) => path.join(source, entry)),
    root: path.join(source, "src"),
    outdir: path.join(output, "runtime"),
    target: "node",
    format: "esm",
    naming: "[dir]/[name].js",
  })
  if (!result.success) throw new AggregateError(result.logs, `Could not compile ${pkg.name}`)
  await cp(path.join(source, "src"), path.join(output, "types"), {
    recursive: true,
    filter: (entry) => !/\.(test|spec)\.[cm]?[jt]sx?$/.test(entry),
  })
  const lineage = new Set(ancestors).add(await realpath(source))
  const resolved = Object.fromEntries(
    await finishCopies(Object.keys(pkg.dependencies ?? {}).map(async (name) => {
      const dependency = await packageDirectory(name, source)
      const metadata = JSON.parse(await readFile(path.join(dependency, "package.json"), "utf8")) as Package
      await copyDependency(dependency, path.join(output, "node_modules", name), version, lineage)
      return [name, name.startsWith("@arforge-ai/") ? version : metadata.version] as const
    })),
  )
  await writeFile(
    path.join(output, "package.json"),
    JSON.stringify(
      {
        name: pkg.name,
        version,
        type: "module",
        private: true,
        exports: runtimeExports(pkg.exports),
        dependencies: resolved,
        bundledDependencies: Object.keys(resolved),
        peerDependencies: pkg.peerDependencies,
        peerDependenciesMeta: pkg.peerDependenciesMeta,
      },
      null,
      2,
    ) + "\n",
  )
}

async function copyDependency(source: string, output: string, version: string, ancestors: Set<string>) {
  const canonical = await realpath(source)
  if (ancestors.has(canonical)) return
  const pkg = JSON.parse(await readFile(path.join(source, "package.json"), "utf8")) as Package
  if (pkg.name.startsWith("@arforge-ai/")) return compileWorkspace(source, output, version, ancestors)
  await mkdir(output, { recursive: true })
  const include = (entry: string) => {
    const relative = path.relative(source, entry).split(path.sep)
    return !relative.includes("node_modules") && !relative.includes(".git")
  }
  const entries = (await readdir(source)).map((entry) => path.join(source, entry)).filter(include)
  // Keep separate package branches concurrent without opening the entire tree at once.
  const batchSize = 4
  for (let start = 0; start < entries.length; start += batchSize) {
    await finishCopies(entries.slice(start, start + batchSize).map((entry) =>
      cp(entry, path.join(output, path.basename(entry)), { recursive: true, dereference: true, filter: include }),
    ))
  }
  const lineage = new Set(ancestors).add(canonical)
  for (const name of Object.keys(pkg.dependencies ?? {})) {
    await copyDependency(
      await packageDirectory(name, source),
      path.join(output, "node_modules", name),
      version,
      lineage,
    )
  }
}

// A failing sibling must settle the remaining writes before callers clean up the SDK directory.
async function finishCopies<T>(copies: Promise<T>[]) {
  const results = await Promise.allSettled(copies)
  return results.map((result) => {
    if (result.status === "rejected") throw result.reason
    return result.value
  })
}

async function packageDirectory(name: string, source: string) {
  const require = createRequire(path.join(await realpath(source), "package.json"))
  for (const parent of require.resolve.paths(name) ?? []) {
    const directory = path.join(parent, name)
    try {
      const pkg = JSON.parse(await readFile(path.join(directory, "package.json"), "utf8")) as Package
      if (pkg.name === name) return directory
    } catch {}
  }
  throw new Error(`Cannot locate bundled SDK dependency ${name}`)
}
