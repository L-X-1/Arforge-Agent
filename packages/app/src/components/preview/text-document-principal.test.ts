import { describe, expect, test } from "bun:test"
import { createTextDocumentCloseGuard } from "./text-document-close-guard"
import { createTextDraftRepository, textDraftKey, type TextDraft } from "./text-document-draft"

const base = { path: "notes.md", text: "disk", version: "a".repeat(64), bom: false, lineEnding: "lf" as const }
const draft = (text: string): TextDraft => ({ format: 1, base, text })
const key = (principal?: string) => textDraftKey("server", "C:/workspace", base.path, principal)
const ownerA = "tenant/owner-A"
const ownerB = "tenant/owner-B"

function fixture() {
  const values = new Map<string, string>()
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
    removeItem: (key: string) => { values.delete(key) },
  }
  const repository = createTextDraftRepository(() => storage)
  const put = (principal: string | undefined, text: string) => {
    const target = key(principal)
    repository.restore(target)
    repository.remember(target, draft(text))
    repository.flush(target)
    return target
  }
  return { values, storage, repository, put }
}

describe("text draft principal ownership", () => {
  test("same file isolates memory and persisted drafts and restores A after B", () => {
    const f = fixture()
    const a = f.put(ownerA, "A private edit")
    expect(f.repository.restore(key(ownerB))).toBeUndefined()
    const b = f.put(ownerB, "B private edit")
    expect(a).not.toBe(b)
    expect(f.repository.restore(a)?.text).toBe("A private edit")
    expect(f.repository.restore(b)?.text).toBe("B private edit")
    const reopened = createTextDraftRepository(() => f.storage)
    expect(reopened.restore(a)?.text).toBe("A private edit")
    expect(reopened.restore(b)?.text).toBe("B private edit")
  })

  test("late A save uses its captured key and cannot acknowledge, flush or notify B", async () => {
    const f = fixture()
    const platform = { persistenceScope: ownerA }
    const captured = platform.persistenceScope
    const a = f.put(captured, "A submitted")
    const submitted = f.repository.restore(a)!
    let finish!: () => void
    const response = new Promise<void>((resolve) => { finish = resolve })
    const pending = response.then(() => {
      f.repository.acknowledge(a, submitted.base.version, { ...base, text: submitted.text, version: "b".repeat(64) })
      f.repository.flush(a)
    })
    platform.persistenceScope = ownerB
    const b = f.put(platform.persistenceScope, "B must survive")
    const bytes = f.values.get(b), revision = f.repository.revision(b)
    finish()
    await pending
    expect(f.values.get(b)).toBe(bytes)
    expect(f.repository.restore(b)?.text).toBe("B must survive")
    expect(f.repository.revision(b)).toBe(revision)
    expect(f.repository.saveAcknowledgement(b)).toBeUndefined()
    expect(f.repository.saveAcknowledgement(a)?.saved.text).toBe("A submitted")
    expect(f.values.has(a)).toBe(false)
  })

  test("late A deletion does not delete B or unowned legacy bytes", () => {
    const f = fixture()
    const legacy = f.put(undefined, "unattributed legacy")
    const a = f.put(ownerA, "A edit")
    const b = f.put(ownerB, "B edit")
    const bytes = f.values.get(b), legacyBytes = f.values.get(legacy)
    f.repository.remember(a, null)
    f.repository.flush(a)
    expect(f.values.has(a)).toBe(false)
    expect(f.values.get(b)).toBe(bytes)
    expect(f.values.get(legacy)).toBe(legacyBytes)
    expect(f.repository.restore(b)?.text).toBe("B edit")
  })

  test("principal storage does not import or delete undecodable legacy data", () => {
    const f = fixture()
    f.values.set(key(), "{unknown-owner-malformed")
    expect(f.repository.restore(key(ownerA))).toBeUndefined()
    f.put(ownerA, "new scoped draft")
    expect(f.values.get(key())).toBe("{unknown-owner-malformed")
  })

  test("observed writes still reject another window of the same principal only", () => {
    const f = fixture()
    const a = f.put(ownerA, "A old")
    const other = createTextDraftRepository(() => f.storage)
    other.restore(a)
    f.put(ownerB, "B edit")
    other.remember(a, draft("A new"))
    expect(() => other.flush(a)).not.toThrow()
    f.repository.remember(a, draft("A stale window"))
    expect(() => f.repository.flush(a)).toThrow("Another window")
    expect(f.repository.restore(key(ownerB))?.text).toBe("B edit")
  })

  test("undefined scope retains the exact desktop identity and behavior", () => {
    expect(key()).toBe('arforge-text-draft:["server","C:/workspace","notes.md"]')
    expect(key(undefined)).toBe(textDraftKey("server", "C:/workspace", base.path))
    expect(key("")).not.toBe(key())
    const f = fixture()
    f.put(undefined, "desktop edit")
    expect(createTextDraftRepository(() => f.storage).restore(key())?.text).toBe("desktop edit")
  })

  test("close and navigation select only the captured principal for exact and broad targets", () => {
    const f = fixture()
    const legacy = f.put(undefined, "legacy edit")
    const a = f.put(ownerA, "A edit"), b = f.put(ownerB, "B edit")
    const flushed: string[] = []
    const guard = createTextDocumentCloseGuard({ ...f.repository, flush: (key) => { flushed.push(key) } }, {
      confirm: () => true, alert: () => { throw new Error("Unexpected draft error") }, defer: () => {},
    })
    expect(guard.confirm({ persistenceScope: ownerA }, false)).toBe(true)
    expect(flushed.splice(0)).toEqual([a])
    expect(guard.confirm({ persistenceScope: ownerB, scope: "server", directory: "C:/workspace", paths: [base.path] }, false)).toBe(true)
    expect(flushed.splice(0)).toEqual([b])
    expect(guard.confirm(undefined, false)).toBe(true)
    expect(flushed.splice(0)).toEqual([legacy])
  })
})
