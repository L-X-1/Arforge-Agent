import { TextDocument } from "@arforge-ai/schema/text-document"
import { encodeTextDocument, textDocumentVersion } from "@arforge-ai/core/util/text-document-bytes"
import { batch } from "solid-js"
import { createStore } from "solid-js/store"

export interface TextDraft {
  readonly format: 1
  readonly base: TextDocument.Info
  readonly text: string
}

export interface TextSaveAttempt {
  readonly id: symbol
  readonly baseVersion: string
  readonly expectedVersion: string
  readonly status: "saving" | "checking" | "unconfirmed"
}

export type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">

// Not an `arforge.` cache key: cache quota eviction must never evict user drafts.
// Capture persistenceScope from the mounted workspace, never from a mutable account getter.
// Unscoped desktop keys remain byte-for-byte compatible; never adopt unowned legacy drafts.
export const textDraftKey = (scope: string, directory: string, filePath: string, persistenceScope?: string) =>
  `arforge-text-draft:${JSON.stringify(persistenceScope === undefined ? [scope, directory, filePath] : [scope, directory, filePath, persistenceScope])}`

export const isDirty = (draft: TextDraft | undefined) => !!draft && draft.text !== draft.base.text

function decodeDraft(raw: string | null) {
  if (raw === null) return undefined
  const value: unknown = JSON.parse(raw)
  if (
    !value ||
    typeof value !== "object" ||
    !("format" in value) ||
    value.format !== 1 ||
    !("base" in value) ||
    !TextDocument.isInfo(value.base) ||
    !("text" in value) ||
    typeof value.text !== "string"
  )
    throw new Error("The stored draft could not be decoded. It was not deleted.")
  const draft: TextDraft = { format: 1, base: value.base, text: value.text }
  const expectedVersion = "expectedSaveVersion" in value &&
    typeof value.expectedSaveVersion === "string" && /^[a-f0-9]{64}$/.test(value.expectedSaveVersion)
    ? value.expectedSaveVersion
    : undefined
  return { draft, expectedVersion }
}

export function acknowledgeSave(draft: TextDraft, saved: TextDocument.Info): TextDraft {
  // A save response must not discard text typed while the request was in flight.
  return { format: 1, base: saved, text: draft.text }
}

export function createTextDraftRepository(storage: () => DraftStorage) {
  const memory = new Map<string, TextDraft | null>()
  const observed = new Map<string, string | null>()
  // Presentation subscribers track a key without changing storage or close-guard behavior.
  const [revisions, setRevisions] = createStore<Record<string, number>>({})
  const [saves, setSaves] = createStore<Record<string, { baseVersion: string; saved: TextDocument.Info }>>({})
  const [saveAttempts, setSaveAttempts] = createStore<Record<string, TextSaveAttempt | undefined>>({})
  const remember = (key: string, draft: TextDraft | null) => {
    memory.set(key, draft)
    setRevisions(key, (revision) => (revision ?? 0) + 1)
  }
  return {
    restore(key: string): TextDraft | undefined {
      if (memory.has(key)) return memory.get(key) ?? undefined
      const raw = storage().getItem(key)
      observed.set(key, raw)
      const stored = decodeDraft(raw)
      if (!stored) return undefined
      const { draft, expectedVersion } = stored
      memory.set(key, draft)
      if (expectedVersion && !saveAttempts[key]) setSaveAttempts(key, {
        id: Symbol(), baseVersion: draft.base.version, expectedVersion, status: "unconfirmed",
      })
      return draft
    },
    hasRecoverableDraft(key: string, path: string) {
      // Observe local edits without claiming the stored draft before the editor opens.
      void revisions[key]
      try {
        if (memory.has(key)) {
          const draft = memory.get(key) ?? undefined
          return draft?.base.path === path && (isDirty(draft) || !!saveAttempts[key])
        }
        const stored = decodeDraft(storage().getItem(key))
        return stored?.draft.base.path === path && (isDirty(stored.draft) || !!stored.expectedVersion)
      } catch {
        return false
      }
    },
    revision(key: string) {
      return revisions[key] ?? 0
    },
    remember,
    saveAcknowledgement(key: string) {
      return saves[key]
    },
    saveAttempt(key: string) {
      return saveAttempts[key]
    },
    beginSave(key: string, submitted: TextDraft): TextSaveAttempt | undefined {
      if (saveAttempts[key]) return undefined
      const attempt: TextSaveAttempt = {
        id: Symbol(),
        baseVersion: submitted.base.version,
        expectedVersion: textDocumentVersion(encodeTextDocument(submitted.text, submitted.base)),
        status: "saving",
      }
      setSaveAttempts(key, attempt)
      return attempt
    },
    setSaveStatus(key: string, id: symbol, status?: TextSaveAttempt["status"]) {
      const attempt = saveAttempts[key]
      if (attempt?.id !== id) return false
      setSaveAttempts(key, status ? { ...attempt, status } : undefined)
      return true
    },
    acknowledge(key: string, baseVersion: string, saved: TextDocument.Info): TextDraft {
      const latest = memory.get(key)
      // Another editor may already have loaded or saved a newer disk revision.
      if (latest && latest.base.version !== baseVersion) return latest
      // An explicitly discarded draft must not be resurrected by a delayed response.
      const next = acknowledgeSave(latest ?? { format: 1, base: saved, text: saved.text }, saved)
      batch(() => {
        remember(key, isDirty(next) ? next : null)
        setSaves(key, { baseVersion, saved })
      })
      return next
    },
    flush(key: string) {
      if (!memory.has(key)) return
      const draft = memory.get(key)
      const attempt = saveAttempts[key]
      const expectedSaveVersion = attempt?.baseVersion === draft?.base.version ? attempt?.expectedVersion : undefined
      const next = draft && (isDirty(draft) || expectedSaveVersion) ? JSON.stringify({ ...draft, expectedSaveVersion }) : null
      const target = storage()
      const current = target.getItem(key)
      if (observed.has(key) && current !== observed.get(key) && current !== next)
        throw new Error("Another window changed this draft. The in-memory edit was retained without overwriting it.")
      if (next === null) target.removeItem(key)
      else target.setItem(key, next)
      observed.set(key, next)
    },
    unsavedKeys() {
      return [...memory].filter(([key, draft]) => draft !== null && (isDirty(draft) || !!saveAttempts[key])).map(([key]) => key)
    },
    hasUnsaved() {
      return [...memory].some(([key, draft]) => draft !== null && (isDirty(draft) || !!saveAttempts[key]))
    },
  }
}

export const textDrafts = createTextDraftRepository(() => localStorage)

if (typeof window !== "undefined") {
  // Keep the warning active even after an unsaved file tab has been closed.
  window.addEventListener("beforeunload", (event) => {
    if (!textDrafts.hasUnsaved()) return
    event.preventDefault()
    event.returnValue = ""
  })
}
