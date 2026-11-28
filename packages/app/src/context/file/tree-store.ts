import { createStore, produce, reconcile } from "solid-js/store"
import { batch, onCleanup } from "solid-js"
import type { FileNode } from "@arforge-ai/sdk/v2"
import { createFileReadRequests } from "./read-requests"

type DirectoryState = {
  expanded: boolean
  loaded?: boolean
  loading?: boolean
  error?: string
  children?: string[]
}

type TreeStoreOptions = {
  scope: () => string
  normalizeDir: (input: string) => string
  list: (input: string) => Promise<FileNode[]>
  onError: (message: string) => void
}

export function createFileTreeStore(options: TreeStoreOptions) {
  const [tree, setTree] = createStore<{
    node: Record<string, FileNode>
    dir: Record<string, DirectoryState>
  }>({
    node: {},
    dir: { "": { expanded: true } },
  })

  const inflight = createFileReadRequests()
  let generation = 0
  let disposed = false

  onCleanup(() => {
    disposed = true
    generation++
    inflight.clear()
  })

  const reset = () => {
    generation++
    inflight.clear()
    setTree("node", reconcile({}))
    setTree("dir", reconcile({}))
    setTree("dir", "", { expanded: true })
  }

  const ensureDir = (path: string) => {
    if (tree.dir[path]) return
    setTree("dir", path, { expanded: false })
  }

  const retireDirectories = (directories: readonly string[]) => {
    if (!directories.length) return
    const descendant = (path: string) => directories.some((dir) => path.startsWith(dir + "/"))
    const retired = Object.keys(tree.dir).filter((path) => directories.includes(path) || descendant(path))
    for (const path of retired) inflight.retire(path)
    batch(() => {
      setTree(
        "dir",
        produce((draft) => {
          for (const path of retired) delete draft[path]
        }),
      )
      setTree(
        "node",
        produce((draft) => {
          for (const path of Object.keys(draft)) {
            if (descendant(path)) delete draft[path]
          }
        }),
      )
    })
  }

  const listDir = (input: string, opts?: { force?: boolean; invalidate?: boolean }): Promise<void> => {
    if (disposed) return Promise.resolve()
    const dir = options.normalizeDir(input)
    ensureDir(dir)

    const current = tree.dir[dir]
    if (!opts?.force && !opts?.invalidate && current?.loaded) return Promise.resolve()

    const pending = inflight.join(dir, opts?.invalidate === true)
    if (pending) return pending

    setTree(
      "dir",
      dir,
      produce((draft) => {
        draft.loading = true
        draft.error = undefined
      }),
    )

    const directory = options.scope()
    const requestGeneration = generation
    const currentRequest = () => !disposed && generation === requestGeneration && options.scope() === directory

    const read = (canPublish: () => boolean) =>
      options
        .list(dir)
        .then((entries) => {
          if (!canPublish()) return
          const nodes = entries.map((entry) =>
            entry.type === "directory" ? { ...entry, path: options.normalizeDir(entry.path) } : entry,
          )
          const prevChildren = tree.dir[dir]?.children ?? []
          const nextChildren = nodes.map((node) => node.path)
          const nextSet = new Set(nextChildren)
          const nextDirs = new Set(nodes.filter((node) => node.type === "directory").map((node) => node.path))
          const removedDirs = prevChildren.filter(
            (child) => tree.node[child]?.type === "directory" && !nextDirs.has(child),
          )
          batch(() => {
            retireDirectories(removedDirs)
            setTree(
              "node",
              produce((draft) => {
                for (const child of prevChildren) {
                  if (!nextSet.has(child)) delete draft[child]
                }
                for (const node of nodes) draft[node.path] = node
              }),
            )

            setTree(
              "dir",
              dir,
              produce((draft) => {
                draft.loaded = true
                draft.loading = false
                draft.children = nextChildren
              }),
            )
          })
        })
        .catch((e) => {
          if (!canPublish()) return
          setTree(
            "dir",
            dir,
            produce((draft) => {
              draft.loading = false
              draft.error = e.message
            }),
          )
          options.onError(e.message)
        })
    return inflight.start(dir, currentRequest, read, () => listDir(dir, { force: true }))
  }

  // `list: false` marks a directory expanded without fetching its children, for
  // trees whose nodes are synthesized from a filter; listing directories that
  // only exist on a diff's base branch fails and surfaces error toasts.
  const expandDir = (input: string, behavior?: { list?: boolean }) => {
    const dir = options.normalizeDir(input)
    ensureDir(dir)
    setTree("dir", dir, "expanded", true)
    if (behavior?.list === false) return
    void listDir(dir)
  }

  const collapseDir = (input: string) => {
    const dir = options.normalizeDir(input)
    ensureDir(dir)
    setTree("dir", dir, "expanded", false)
  }

  const dirState = (input: string) => {
    const dir = options.normalizeDir(input)
    return tree.dir[dir]
  }

  const children = (input: string) => {
    const dir = options.normalizeDir(input)
    const ids = tree.dir[dir]?.children
    if (!ids) return []
    const out: FileNode[] = []
    for (const id of ids) {
      const node = tree.node[id]
      if (node) out.push(node)
    }
    return out
  }

  return {
    listDir,
    expandDir,
    collapseDir,
    dirState,
    children,
    node: (path: string) => tree.node[path],
    isLoaded: (path: string) => Boolean(tree.dir[path]?.loaded),
    retireDir: (path: string) => retireDirectories([path]),
    reset,
  }
}
