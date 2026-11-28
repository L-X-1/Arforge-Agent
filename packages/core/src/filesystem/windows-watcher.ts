import { watch } from "chokidar"
import { Minimatch } from "minimatch"
import path from "node:path"

type Publish = (file: string, event: "add" | "change" | "unlink") => void

export function windowsIgnored(directory: string, patterns: string[]) {
  const literals: string[] = []
  const globs: Minimatch[] = []
  const options = { dot: true, magicalBraces: true }
  for (const pattern of patterns) {
    const normalized = pattern.replaceAll("\\", "/").toLowerCase()
    const glob = new Minimatch(normalized, options)
    if (path.isAbsolute(pattern) || !glob.hasMagic()) {
      literals.push(path.resolve(directory, pattern).toLowerCase())
      continue
    }
    globs.push(glob)
    // Prune the whole ignored directory before traversal, including its entry.
    if (normalized.endsWith("/**")) globs.push(new Minimatch(normalized.slice(0, -3), options))
  }
  return (file: string) => {
    const absolute = path.resolve(file)
    const folded = absolute.toLowerCase()
    return (
      literals.some((target) => folded === target || folded.startsWith(target + path.sep)) ||
      globs.some((glob) => glob.match(path.relative(directory, absolute).replaceAll("\\", "/").toLowerCase()))
    )
  }
}

export function watchWindows(
  directory: string,
  options: { depth?: number; ignored?: (file: string) => boolean },
  publish: Publish,
  onError: (error: unknown) => void,
) {
  return watch(directory, { ignoreInitial: true, followSymlinks: false, ...options })
    .on("add", (file) => publish(path.normalize(file), "add"))
    .on("addDir", (file) => publish(path.normalize(file), "add"))
    .on("change", (file) => publish(path.normalize(file), "change"))
    .on("unlink", (file) => publish(path.normalize(file), "unlink"))
    .on("unlinkDir", (file) => publish(path.normalize(file), "unlink"))
    .on("error", onError)
}
