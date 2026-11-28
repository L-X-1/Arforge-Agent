import { expect, test } from "bun:test"
import { prepareEditorReload, takeEditorReload } from "./editor-reload-handoff"

const source = { route: "/server/one/session/two", fileIdentity: "server:workspace:file" }

function memoryStorage() {
  const values = new Map<string, string>()
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
    removeItem: (key: string) => { values.delete(key) },
    values,
  }
}

test("reopens only the original file in the original conversation and consumes the request once", () => {
  const storage = memoryStorage()
  prepareEditorReload(source, storage)
  expect(takeEditorReload({ ...source, route: "/server/one/session/other" }, storage)).toBe(false)
  expect(takeEditorReload({ ...source, fileIdentity: "server:workspace:sibling" }, storage)).toBe(false)
  expect(takeEditorReload(source, storage)).toBe(true)
  expect(takeEditorReload(source, storage)).toBe(false)
})

test("undo removes its own request without discarding a newer intent", () => {
  const storage = memoryStorage()
  const undo = prepareEditorReload(source, storage)
  const next = { ...source, fileIdentity: "server:workspace:sibling" }
  const undoNext = prepareEditorReload(next, storage)
  undo()
  expect(takeEditorReload(source, storage)).toBe(false)
  undoNext()
  expect(takeEditorReload(next, storage)).toBe(false)
})

test("ignores expired and unreadable state", () => {
  const storage = memoryStorage()
  prepareEditorReload(source, storage)
  for (const key of storage.values.keys()) storage.setItem(key, JSON.stringify({ ...source, expiresAt: 0 }))
  expect(takeEditorReload(source, storage)).toBe(false)
  expect(storage.values.size).toBe(0)
  prepareEditorReload(source, storage)
  for (const key of storage.values.keys()) storage.setItem(key, "invalid")
  expect(takeEditorReload(source, storage)).toBe(false)
})
