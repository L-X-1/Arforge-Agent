import { describe, expect, test } from "bun:test"
import { createRoot } from "solid-js"
import type { FileNode } from "@arforge-ai/sdk/v2"
import { createFileTreeStore } from "./tree-store"
import { createPathHelpers } from "./path"

const deferred = <T>() => {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

const node = (path: string): FileNode => ({
  path,
  absolute: `/owned/${path}`,
  name: path,
  type: "file",
  ignored: false,
})

function fixture(normalizeDir = (input: string) => input) {
  const requests: ReturnType<typeof deferred<FileNode[]>>[] = []
  const errors: string[] = []
  let directory = "A"
  const value = createRoot((dispose) => ({
    dispose,
    tree: createFileTreeStore({
      scope: () => directory,
      normalizeDir,
      list() {
        const request = deferred<FileNode[]>()
        requests.push(request)
        return request.promise
      },
      onError: (message) => errors.push(message),
    }),
  }))
  return {
    ...value,
    requests,
    errors,
    source: (next: string) => {
      directory = next
    },
  }
}

describe("file tree request ownership", () => {
  test("a closed workspace cannot publish a delayed directory error", async () => {
    const f = fixture()
    const pending = f.tree.listDir("")
    f.dispose()
    f.requests[0].reject(new Error("retired workspace read failure"))
    await pending
    expect(f.errors).toEqual([])
    expect(f.tree.isLoaded("")).toBe(false)
  })

  test("returning to the same directory cannot accept a retired pre-reset listing", async () => {
    const f = fixture()
    try {
      const first = f.tree.listDir("")
      f.source("B")
      f.tree.reset()
      f.source("A")
      f.tree.reset()
      const current = f.tree.listDir("")
      f.requests[1].resolve([node("current.txt")])
      await current
      f.requests[0].resolve([node("retired.txt")])
      await first
      expect(f.tree.children("").map((file) => file.path)).toEqual(["current.txt"])
      expect(f.tree.node("retired.txt")).toBeUndefined()
      expect(f.errors).toEqual([])
    } finally {
      f.dispose()
    }
  })

  test("an old completion cannot remove a current request from deduplication", async () => {
    const f = fixture()
    try {
      const first = f.tree.listDir("")
      f.tree.reset()
      const current = f.tree.listDir("")
      f.requests[0].reject(new Error("old"))
      await first
      const joined = f.tree.listDir("")
      expect(joined).toBe(current)
      expect(f.requests).toHaveLength(2)
      expect(f.errors).toEqual([])
      f.requests[1].resolve([node("new.txt")])
      await current
      expect(f.tree.children("").map((file) => file.path)).toEqual(["new.txt"])
    } finally {
      f.dispose()
    }
  })

  test("a current failure remains visible and retry still loads the directory", async () => {
    const f = fixture()
    try {
      const first = f.tree.listDir("")
      expect(f.tree.listDir("")).toBe(first)
      f.requests[0].reject(new Error("current error"))
      await first
      expect(f.errors).toEqual(["current error"])
      expect(f.tree.dirState("")?.error).toBe("current error")
      const retry = f.tree.listDir("", { force: true })
      f.requests[1].resolve([node("recovered.txt")])
      await retry
      expect(f.tree.children("").map((file) => file.path)).toEqual(["recovered.txt"])
      expect(f.tree.dirState("")?.error).toBeUndefined()
    } finally {
      f.dispose()
    }
  })

  test("directory changes during the first listing keep only the refreshed children", async () => {
    const f = fixture()
    try {
      const first = f.tree.listDir("")
      expect(f.tree.listDir("", { invalidate: true })).toBe(first)
      expect(f.tree.listDir("", { invalidate: true })).toBe(first)
      expect(f.requests).toHaveLength(1)
      f.requests[0].resolve([node("first.txt")])
      await Bun.sleep(0)
      expect(f.requests).toHaveLength(2)
      expect(f.tree.children("")).toEqual([])
      f.requests[1].resolve([node("first.txt"), node("second.txt")])
      await first
      expect(f.tree.children("").map((file) => file.path)).toEqual(["first.txt", "second.txt"])
      expect(f.requests).toHaveLength(2)
    } finally {
      f.dispose()
    }
  })

  test("a removed directory cannot restore its children across recreation at the same path", async () => {
    const f = fixture()
    try {
      const dir = { ...node("nested"), type: "directory" } as const
      const initial = f.tree.listDir("")
      f.requests[0].resolve([dir])
      await initial
      const old = f.tree.listDir("nested")
      const removed = f.tree.listDir("", { force: true })
      f.requests[2].resolve([])
      await removed
      expect(f.tree.dirState("nested")).toBeUndefined()

      const recreated = f.tree.listDir("", { force: true })
      f.requests[3].resolve([dir])
      await recreated
      const current = f.tree.listDir("nested")
      expect(f.requests).toHaveLength(5)
      f.requests[1].resolve([node("nested/removed.txt")])
      await old
      expect(f.tree.node("nested/removed.txt")).toBeUndefined()
      expect(f.tree.listDir("nested")).toBe(current)
      f.requests[4].resolve([node("nested/current.txt")])
      await current
      expect(f.tree.children("nested").map((file) => file.path)).toEqual(["nested/current.txt"])
    } finally {
      f.dispose()
    }
  })

  test("retiring a directory on unlink fences old reads even if the parent still lists it", async () => {
    const f = fixture()
    try {
      const dir = { ...node("nested"), type: "directory" } as const
      const parent = f.tree.listDir("")
      f.requests[0].resolve([dir])
      await parent
      const old = f.tree.listDir("nested")
      f.tree.retireDir("nested")
      const sameParent = f.tree.listDir("", { force: true })
      f.requests[2].resolve([dir])
      await sameParent
      const current = f.tree.listDir("nested")
      expect(f.requests).toHaveLength(4)
      f.requests[1].reject(new Error("retired directory read"))
      await old
      expect(f.errors).toEqual([])
      expect(f.tree.listDir("nested")).toBe(current)
      f.requests[3].resolve([node("nested/current.txt")])
      await current
      expect(f.tree.children("nested").map((file) => file.path)).toEqual(["nested/current.txt"])
    } finally {
      f.dispose()
    }
  })

  test("Windows directory nodes and state share one key regardless of trailing wire separators", async () => {
    const f = fixture(createPathHelpers(() => "C:\\owned").normalizeDir)
    try {
      const first = f.tree.listDir("")
      f.requests[0].resolve(
        ["nested\\", "nested#archive\\", "nested%23archive\\"].map((path) => ({ ...node(path), type: "directory" })),
      )
      await first
      expect(f.tree.children("").map((item) => item.path)).toEqual(["nested", "nested#archive", "nested%23archive"])
      expect(f.tree.node("nested")?.type).toBe("directory")
      f.tree.expandDir("nested\\")
      expect(f.tree.dirState("nested")?.expanded).toBe(true)
      const expanded = f.tree.listDir("nested/")
      expect(f.requests).toHaveLength(2)
      f.requests[1].resolve([node("nested/current.txt")])
      await expanded
      expect(f.tree.children("nested").map((item) => item.path)).toEqual(["nested/current.txt"])
    } finally {
      f.dispose()
    }
  })
})
