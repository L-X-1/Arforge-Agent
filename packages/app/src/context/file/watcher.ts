import type { FileNode } from "@arforge-ai/sdk/v2"

type WatcherEvent = {
  type: string
  properties: unknown
}

type WatcherOps = {
  normalize: (input: string) => string
  hasFile: (path: string) => boolean
  isOpen?: (path: string) => boolean
  loadFile: (path: string) => void
  node: (path: string) => FileNode | undefined
  isDirObserved: (path: string) => boolean
  retireDir?: (path: string) => void
  refreshDir: (path: string) => void
}

export function invalidateFromWatcher(event: WatcherEvent, ops: WatcherOps) {
  if (event.type !== "file.watcher.updated") return
  const props =
    typeof event.properties === "object" && event.properties ? (event.properties as Record<string, unknown>) : undefined
  const rawPath = typeof props?.file === "string" ? props.file : undefined
  const kind = typeof props?.event === "string" ? props.event : undefined
  if (!rawPath) return
  if (!kind) return

  const windowsAbsolute = /^[a-z]:[\\/]|^\\\\/i.test(rawPath)
  const path = ops.normalize(windowsAbsolute ? rawPath.replaceAll("\\", "/") : rawPath)
  if (!path) return
  if (path.startsWith(".git/")) return

  if (ops.hasFile(path) || ops.isOpen?.(path)) {
    ops.loadFile(path)
  }

  if (kind === "change") {
    const dir = (() => {
      if (path === "") return ""
      const node = ops.node(path)
      if (node?.type !== "directory") return
      return path
    })()
    if (dir === undefined) return
    if (!ops.isDirObserved(dir)) return
    ops.refreshDir(dir)
    return
  }
  if (kind !== "add" && kind !== "unlink") return
  if (kind === "unlink" && (ops.node(path)?.type === "directory" || ops.isDirObserved(path))) {
    ops.retireDir?.(path)
  }

  const parent = path.split("/").slice(0, -1).join("/")
  if (!ops.isDirObserved(parent)) return

  ops.refreshDir(parent)
}
