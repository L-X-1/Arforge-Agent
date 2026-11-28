import { expect, test } from "bun:test"
import { createSessionForkRequests, SessionForkStorageError } from "./session-fork"

test("a failed or overlapping retry keeps its branch ID until acknowledgement", async () => {
  const fork = createSessionForkRequests()
  const target = ["server", "/workspace", "ses_source", "msg_boundary"]
  const requests: string[] = []
  await expect(fork(target, async (id) => {
    requests.push(id)
    throw new Error("lost response")
  })).rejects.toThrow("lost response")
  const first = requests[0]
  const wait = Promise.withResolvers<string>()
  const pending = fork(target, () => wait.promise)
  const retry = await fork(target, async (id) => id)
  expect(retry).toBe(first)
  const next = await fork(target, async (id) => id)
  expect(next).not.toBe(first)
  wait.resolve("earlier response")
  await pending
  const other = await fork(["another-server", ...target.slice(1)], async (id) => id)
  expect(other).not.toBe(first)
})

test("a response arriving after the action closes keeps the branch available to the next action", async () => {
  const fork = createSessionForkRequests()
  const target = ["/workspace", "workspace-id", "ses_source"]
  const response = Promise.withResolvers<void>()
  let active = true
  const closed = fork(target, async (id) => {
    await response.promise
    return id
  }, () => active)
  active = false
  response.resolve()
  const first = await closed

  expect(await fork(target, async (id) => id, () => true)).toBe(first)
  expect(await fork(target, async (id) => id)).not.toBe(first)
})

test("a replacement owner recovers the original branch from scoped storage", async () => {
  const items = new Map<string, string>()
  const storage = {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => { items.set(key, value) },
    removeItem: (key: string) => { items.delete(key) },
  }
  const target = ["server", "/workspace", "workspace-id", "ses_source"]
  const original = createSessionForkRequests(() => storage)
  let branchID = ""
  await expect(original(target, async (id) => {
    branchID = id
    expect([...items.values()]).toEqual([id])
    throw new Error("lost receipt")
  })).rejects.toThrow("lost receipt")
  expect(branchID).toMatch(/^ses_[0-9a-z]{26}$/i)

  const reopened = createSessionForkRequests(() => storage)
  expect(await reopened(["other-server", ...target.slice(1)], async (id) => id)).not.toBe(branchID)
  expect(await reopened(target, async (id) => id)).toBe(branchID)
  expect(items.size).toBe(0)
  expect(await reopened(target, async (id) => id)).not.toBe(branchID)
})

test("a blocked durable write does not send a fork request", async () => {
  const fork = createSessionForkRequests(() => ({
    getItem: () => null,
    setItem: () => { throw new Error("storage denied") },
    removeItem: () => undefined,
  }))
  let dispatched = false
  await expect(fork(["server", "ses_source"], async () => { dispatched = true }))
    .rejects.toBeInstanceOf(SessionForkStorageError)
  expect(dispatched).toBe(false)
})

test("waits for native persistence of an earlier renderer intent before dispatch", async () => {
  const original = `ses_${"a".repeat(26)}`
  const writing = Promise.withResolvers<void>()
  const persisted = Promise.withResolvers<void>()
  let disk: string | null = null
  let renderer: string | null = original
  let presented = false
  let dispatched = false
  const fork = createSessionForkRequests(() => ({
    getItem: async () => disk,
    async setItem(_, id) {
      writing.resolve()
      await persisted.promise
      disk = id
    },
    async removeItem() {
      expect(presented).toBe(true)
      disk = null
    },
  }), () => ({ getItem: () => renderer, removeItem: () => { renderer = null } }))

  const action = fork(["sidecar", "ses_source"], async (id) => {
    dispatched = true
    expect(disk).toBe(original)
    return id
  }, () => {
    presented = true
    return true
  })
  await writing.promise
  expect(dispatched).toBe(false)
  expect(renderer).toBe(original)
  persisted.resolve()
  expect(await action).toBe(original)
  expect(disk).toBeNull()
  expect(renderer).toBeNull()
})
