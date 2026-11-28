import { checksum, hash } from "@arforge-ai/core/util/encode"
import { isTransientBootstrapReadError } from "@/context/global-sync/bootstrap-read"
import { uuid } from "@/utils/uuid"

/** Read-only context evidence. No range selector or compaction result is invented here. */
export type ContextCandidate = { id: string; type: string; createdAt: number }
export type ContextPreviewSnapshot = {
  sessionID: string
  directory: string
  projectID: string
  updatedAt: number
  revision: string
  candidates: ContextCandidate[]
  contextJSON: string
  sampledAt: number
}

export type ContextPreviewBinding = {
  key: string
  isCurrent: () => boolean
  isOwner?: () => boolean
  read: () => Promise<ContextPreviewSnapshot>
  compact: (snapshot: ContextPreviewSnapshot, requestID: string) => Promise<unknown>
  verify?: (requestID: string) => Promise<boolean>
}

export type ContextPreviewState = {
  phase: "closed" | "loading" | "ready" | "checking" | "submitting" | "verifying" | "admitted" | "completed" | "unconfirmed" | "error" | "stale"
  snapshot?: ContextPreviewSnapshot
  error?: unknown
  canCheckResult?: boolean
}

export class ContextPreviewChanged extends Error {
  constructor() { super("Context preview changed") }
}

/** The exact read projection is re-read before dispatch; it is not a server CAS token. */
export function createContextPreviewController(input: {
  capture: () => ContextPreviewBinding | undefined
  update: (state: ContextPreviewState) => void
}) {
  let generation = 0
  let disposed = false
  let binding: ContextPreviewBinding | undefined
  let result: { id: string; acknowledged: boolean } | undefined
  let state: ContextPreviewState = { phase: "closed" }
  const set = (next: ContextPreviewState) => {
    state = next
    if (!disposed) input.update(next)
  }
  const retire = () => {
    generation++
    binding = undefined
    result = undefined
  }
  const stale = () => {
    retire()
    if (state.phase !== "closed") set({ phase: "stale", error: new ContextPreviewChanged() })
  }
  const close = () => {
    retire()
    set({ phase: "closed" })
  }
  const owns = (source: ContextPreviewBinding, request: number) =>
    !disposed && request === generation && (source.isOwner ?? source.isCurrent)()

  async function readResult(source: ContextPreviewBinding, request: number) {
    const pending = result
    if (!pending || !owns(source, request)) return
    if (source.verify) {
      set({ phase: "verifying" })
      const verified = await source.verify(pending.id).catch(() => false)
      if (!owns(source, request)) return
      if (verified) {
        result = undefined
        set({ phase: "completed" })
        return
      }
    }
    set({ phase: pending.acknowledged ? "admitted" : "unconfirmed", canCheckResult: !!source.verify })
  }

  return {
    invalidate() {
      // A committed compaction changes the preview revision itself. Once
      // dispatched, retire the result only if its view owner changes.
      if (binding?.isOwner?.() && ["submitting", "verifying", "completed", "unconfirmed", "admitted"].includes(state.phase)) return
      stale()
    },
    close,
    dispose() { disposed = true; retire() },
    async checkResult() {
      if (binding && state.canCheckResult) await readResult(binding, generation)
    },
    async open() {
      if (state.canCheckResult || ["checking", "submitting", "verifying"].includes(state.phase)) return
      const source = input.capture()
      if (!source) return
      const request = ++generation
      binding = source
      result = undefined
      const current = () => !disposed && request === generation && source.isCurrent()
      set({ phase: "loading" })
      try {
        const snapshot = await source.read()
        if (current()) set({ phase: "ready", snapshot })
      } catch (error) {
        if (current()) {
          if (error instanceof ContextPreviewChanged) stale()
          else set({ phase: "error", error })
        }
      }
    },
    async confirm() {
      if (!["ready", "error"].includes(state.phase) || !state.snapshot || !binding) return
      const source = binding, snapshot = state.snapshot, request = generation
      const current = () => !disposed && request === generation && source.isCurrent()
      if (!current()) { stale(); return }
      set({ phase: "checking", snapshot })
      try {
        const fresh = await source.read()
        if (!current()) return
        if (fresh.revision !== snapshot.revision || fresh.sessionID !== snapshot.sessionID ||
            fresh.directory !== snapshot.directory || fresh.projectID !== snapshot.projectID ||
            fresh.updatedAt !== snapshot.updatedAt || fresh.contextJSON !== snapshot.contextJSON) {
          stale()
          return
        }
      } catch (error) {
        if (current()) {
          if (error instanceof ContextPreviewChanged) stale()
          else set({ phase: "error", snapshot, error })
        }
        return
      }
      const id = uuid()
      set({ phase: "submitting", snapshot })
      try {
        await source.compact(snapshot, id)
        if (!owns(source, request)) return
        result = { id, acknowledged: true }
      } catch (error) {
        if (!owns(source, request)) return
        if (!source.verify || !isTransientBootstrapReadError(error)) {
          if (error instanceof ContextPreviewChanged || !source.isCurrent()) stale()
          else set({ phase: "error", snapshot, error })
          return
        }
        result = { id, acknowledged: false }
      }
      await readResult(source, request)
    },
  }
}

export async function contextReadRevision(value: unknown): Promise<string> {
  const json = JSON.stringify(value) ?? "null"
  // Remote HTTP Web origins may lack SubtleCrypto. Exact contextJSON and
  // metadata comparison above remains authoritative for this client fence.
  return globalThis.crypto?.subtle ? `sha256:${await hash(json)}` : `checksum:${checksum(json)}`
}
