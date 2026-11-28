import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import {
  acknowledgeSave,
  createTextDraftRepository,
  isDirty,
  textDraftKey,
  type DraftStorage,
  type TextDraft,
} from "./text-document-draft"

const base = { path: "notes.md", text: "base", version: "a".repeat(64), bom: false, lineEnding: "lf" as const }
const draft: TextDraft = { format: 1, base, text: "my draft" }
const key = textDraftKey("local", "C:/project", base.path)

function storage() {
  const values = new Map<string, string>()
  const api: DraftStorage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value)
    },
    removeItem: (key) => {
      values.delete(key)
    },
  }
  return { values, api }
}

describe("text document drafts", () => {
  test("isolates servers, workspaces and paths without separator collisions", () => {
    const keys = [
      key,
      textDraftKey("remote", "C:/project", base.path),
      textDraftKey("local", "C:/other", base.path),
      textDraftKey("local", "C:/project", "other.md"),
      textDraftKey("local|C:/project", "", base.path),
    ]
    expect(new Set(keys).size).toBe(keys.length)
    expect(key.startsWith("arforge.")).toBe(false)
  })
  test("persists a draft and restores it in a new repository", () => {
    const target = storage()
    const first = createTextDraftRepository(() => target.api)
    expect(first.restore(key)).toBeUndefined()
    first.remember(key, draft)
    first.flush(key)
    expect(createTextDraftRepository(() => target.api).restore(key)).toEqual(draft)
    expect(first.hasUnsaved()).toBe(true)
  })

  test("shares one save check per scoped draft and rejects a retired attempt's status", () => {
    const target = storage()
    const repository = createTextDraftRepository(() => target.api)
    const otherKey = textDraftKey("local", "C:/project", base.path, "other-principal")
    const attempt = repository.beginSave(key, draft)!
    const other = repository.beginSave(otherKey, draft)!
    expect(repository.beginSave(key, draft)).toBeUndefined()
    expect(repository.setSaveStatus(key, other.id, "checking")).toBe(false)
    expect(repository.setSaveStatus(key, attempt.id, "checking")).toBe(true)
    expect(repository.setSaveStatus(key, attempt.id, "unconfirmed")).toBe(true)
    expect(repository.saveAttempt(key)).toEqual({ ...attempt, status: "unconfirmed" })
    expect(repository.saveAttempt(otherKey)).toEqual(other)
    expect(repository.setSaveStatus(key, attempt.id)).toBe(true)
    const next = repository.beginSave(key, { ...draft, text: "new revision" })!
    expect(repository.setSaveStatus(key, attempt.id)).toBe(false)
    expect(repository.saveAttempt(key)).toEqual(next)
    expect(target.values.size).toBe(0)
  })
  test("checks availability without taking ownership of another window's stored revision", () => {
    const target = storage()
    const repository = createTextDraftRepository(() => target.api)
    target.values.set(key, JSON.stringify(draft))
    expect(repository.hasRecoverableDraft(key, base.path)).toBe(true)
    expect(repository.hasUnsaved()).toBe(false)
    const newer = { ...draft, text: "newer edit from another window" }
    target.values.set(key, JSON.stringify(newer))
    expect(repository.restore(key)).toEqual(newer)
  })
  test("offers recovery only for an edited draft with the exact scoped key and path", () => {
    const target = storage()
    const repository = createTextDraftRepository(() => target.api)
    target.values.set(key, JSON.stringify(draft))
    const otherPrincipal = textDraftKey("local", "C:/project", base.path, "other-principal")
    expect(repository.hasRecoverableDraft(otherPrincipal, base.path)).toBe(false)
    expect(repository.hasRecoverableDraft(key, "other.md")).toBe(false)
    repository.remember(key, null)
    expect(repository.hasRecoverableDraft(key, base.path)).toBe(false)
  })
  test("a completed save does not replace newer typing", () => {
    const result = acknowledgeSave(
      { ...draft, text: "typed during save" },
      { ...base, text: "my draft", version: "b".repeat(64) },
    )
    expect(result.text).toBe("typed during save")
    expect(result.base.text).toBe("my draft")
    expect(isDirty(result)).toBe(true)
    expect(isDirty(acknowledgeSave(draft, { ...base, text: draft.text, version: "b".repeat(64) }))).toBe(false)
  })
  test("only persists the expected byte hash with the latest draft, and restores it as unconfirmed", () => {
    const target = storage()
    const repository = createTextDraftRepository(() => target.api)
    const submitted: TextDraft = {
      ...draft, base: { ...base, bom: true, lineEnding: "crlf" }, text: "saved\n第二行 🧪",
    }
    const attempt = repository.beginSave(key, submitted)!
    const expectedVersion = createHash("sha256").update("\uFEFFsaved\r\n第二行 🧪").digest("hex")
    expect(attempt.expectedVersion).toBe(expectedVersion)
    // Reverting to the old text during the request is still an edit relative to this write.
    const latest = { ...submitted, text: base.text }
    repository.remember(key, latest)
    repository.flush(key)
    expect(repository.hasUnsaved()).toBe(true)
    expect(JSON.parse(target.values.get(key)!)).toEqual({ ...latest, expectedSaveVersion: expectedVersion })
    const reopened = createTextDraftRepository(() => target.api)
    expect(reopened.hasRecoverableDraft(key, base.path)).toBe(true)
    expect(reopened.restore(key)).toEqual(latest)
    const recovered = reopened.saveAttempt(key)!
    expect(recovered).toEqual({ ...attempt, id: recovered.id, status: "unconfirmed" })
    expect(recovered.id).not.toBe(attempt.id)
    const other = textDraftKey("remote", "C:/project", base.path)
    expect(reopened.restore(other)).toBeUndefined()
    expect(reopened.saveAttempt(other)).toBeUndefined()
    const saved = { ...submitted.base, text: submitted.text, version: expectedVersion }
    reopened.acknowledge(key, recovered.baseVersion, saved)
    reopened.setSaveStatus(key, recovered.id)
    reopened.flush(key)
    expect(JSON.parse(target.values.get(key)!)).toEqual({ ...latest, base: saved })
  })
  test("a late save acknowledges the current reopened draft rather than the disposed editor", () => {
    const target = storage()
    const repository = createTextDraftRepository(() => target.api)
    repository.restore(key)
    repository.remember(key, draft)
    const reopened = { ...draft, text: "newer reopened draft" }
    repository.remember(key, reopened)
    const saved = { ...base, text: draft.text, version: "b".repeat(64) }
    expect(repository.acknowledge(key, draft.base.version, saved)).toEqual({ ...reopened, base: saved })
    repository.flush(key)
    expect(repository.restore(key)?.text).toBe("newer reopened draft")
    expect(JSON.parse(target.values.get(key)!).base.version).toBe(saved.version)
    expect(repository.saveAcknowledgement(key)).toEqual({ baseVersion: base.version, saved })
  })
  test("an old save cannot roll back an already newer disk base or affect another source", () => {
    const target = storage()
    const repository = createTextDraftRepository(() => target.api)
    const newer = { ...draft, base: { ...base, version: "c".repeat(64) }, text: "new base draft" }
    const other = textDraftKey("remote", "C:/project", base.path)
    repository.remember(key, newer)
    repository.remember(other, draft)
    expect(repository.acknowledge(key, draft.base.version, { ...base, version: "b".repeat(64) })).toBe(newer)
    expect(repository.restore(key)).toBe(newer)
    expect(repository.restore(other)).toBe(draft)
    expect(repository.saveAcknowledgement(key)).toBeUndefined()
    expect(repository.saveAcknowledgement(other)).toBeUndefined()
  })
  test("acknowledgement never resurrects a discarded edit and clean saves remain clean", () => {
    const target = storage()
    const repository = createTextDraftRepository(() => target.api)
    repository.remember(key, draft)
    repository.remember(key, null)
    const saved = { ...base, text: draft.text, version: "b".repeat(64) }
    expect(isDirty(repository.acknowledge(key, draft.base.version, saved))).toBe(false)
    expect(repository.restore(key)).toBeUndefined()
    expect(repository.hasUnsaved()).toBe(false)
  })
  test("quota failure keeps both the prior stored draft and the newest in-memory edit", () => {
    const target = storage()
    const prior = JSON.stringify(draft)
    target.values.set(key, prior)
    const api = {
      ...target.api,
      setItem: () => {
        throw new Error("QuotaExceededError")
      },
    }
    const repository = createTextDraftRepository(() => api)
    repository.restore(key)
    const newer = { ...draft, text: "newer text" }
    repository.remember(key, newer)
    expect(() => repository.flush(key)).toThrow("QuotaExceededError")
    expect(repository.restore(key)).toEqual(newer)
    expect(target.values.get(key)).toBe(prior)
  })
  test("does not silently overwrite another window's draft", () => {
    const target = storage()
    const first = createTextDraftRepository(() => target.api)
    const second = createTextDraftRepository(() => target.api)
    first.restore(key)
    second.restore(key)
    first.remember(key, draft)
    first.flush(key)
    second.remember(key, { ...draft, text: "other window" })
    expect(() => second.flush(key)).toThrow("Another window")
    expect(JSON.parse(target.values.get(key)!).text).toBe(draft.text)
    expect(second.restore(key)?.text).toBe("other window")
  })
  test("discard clears the draft and no stale in-memory entry is recovered", () => {
    const target = storage()
    const repository = createTextDraftRepository(() => target.api)
    repository.restore(key)
    repository.remember(key, draft)
    repository.flush(key)
    repository.remember(key, null)
    repository.flush(key)
    expect(repository.restore(key)).toBeUndefined()
    expect(repository.hasUnsaved()).toBe(false)
    expect(target.values.has(key)).toBe(false)
  })
  test("leaves malformed draft bytes intact", () => {
    const target = storage()
    target.values.set(key, "{malformed")
    const repository = createTextDraftRepository(() => target.api)
    expect(repository.hasRecoverableDraft(key, base.path)).toBe(false)
    expect(() => repository.restore(key)).toThrow()
    expect(target.values.get(key)).toBe("{malformed")
  })
})
