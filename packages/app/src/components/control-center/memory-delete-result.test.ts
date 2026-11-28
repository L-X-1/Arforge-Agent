import { expect, test } from "bun:test"
import { readMemoryDeleteResult } from "./memory-delete-result"

const missing = (memoryID: string) => ({ _tag: "MemoryNotFoundError", memoryID })
const location = { directory: "/project", workspace: "workspace" }

test("checks the exact selected memories and counts those that remain in scope", async () => {
  const requests: unknown[] = []
  const result = await readMemoryDeleteResult(async (input) => {
    requests.push(input)
    if (input.memoryID === "mem_deleted") throw missing(input.memoryID)
    return { id: input.memoryID }
  }, location, ["mem_deleted", "mem_present"], () => true)

  expect(result).toEqual({ remaining: 1 })
  expect(requests).toEqual([
    { memoryID: "mem_deleted", location },
    { memoryID: "mem_present", location },
  ])
})

test("an exact missing response confirms absence, but a generic 404 or a different ID does not", async () => {
  for (const error of [missing("mem_other"), { status: 404 }, new TypeError("Failed to fetch")]) {
    expect(await readMemoryDeleteResult(async () => {
      throw error
    }, location, ["mem_deleted"], () => true)).toBeUndefined()
  }
  expect(await readMemoryDeleteResult(async () => ({ id: "mem_other" }), location, ["mem_deleted"], () => true)).toBeUndefined()
  expect(await readMemoryDeleteResult(async () => {
    throw new Error("Not found", { cause: { status: 404, body: missing("mem_deleted") } })
  }, location, ["mem_deleted"], () => true)).toEqual({ remaining: 0 })
})

test("retiring the source stops later reads and discards the outcome", async () => {
  let live = true
  const requests: string[] = []
  const ids = Array.from({ length: 8 }, (_, index) => "mem_" + index)
  const result = await readMemoryDeleteResult(async ({ memoryID }) => {
    requests.push(memoryID)
    live = false
    return { id: memoryID }
  }, location, ids, () => live)

  expect(result).toBeUndefined()
  expect(requests).toEqual(ids.slice(0, 5))
})
