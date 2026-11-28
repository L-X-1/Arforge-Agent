import { retryBootstrapRead } from "./bootstrap-read"

type RequestRef = { readonly id: string; readonly sessionID: string }
type RequestKind = "permission" | "question"
type Event = {
  readonly type: string
  readonly properties?: unknown
  readonly current?: { readonly type: string; readonly data: unknown }
}
type Read = {
  valid: boolean
  loading: boolean
  failed: boolean
  touched: Set<string>
  refreshAgain: boolean
  isSourceCurrent: () => boolean
  promise: Promise<boolean>
}
const fields = (value: unknown) => (value && typeof value === "object" ? (value as Record<string, unknown>) : undefined)

export type PendingRequestSnapshot = { isCurrent: (sessionID: string) => boolean; release: () => void }

/** Retire obsolete UI asks from an authoritative GET; never invent a human reply. */
export function createPendingRequestRetirement<T extends RequestRef>(
  kind: RequestKind,
  input: {
    get: (sessionID: string) => readonly T[]
    set: (sessionID: string, requests: T[]) => void
    read: (sessionID: string, current: () => boolean) => Promise<readonly RequestRef[]>
    capture: () => () => boolean
    onError: (error: unknown, retry: () => void) => void
  },
) {
  const reads = new Map<string, Read>()
  const snapshots = new Set<Set<string>>()
  const requestEvents = new Set(
    (kind === "question" ? ["asked", "replied", "rejected"] : ["asked", "replied"]).flatMap((action) => [
      `${kind}.${action}`,
      `${kind}.v2.${action}`,
    ]),
  )
  let disposed = false
  const touchSnapshots = (sessionID: string) => {
    for (const snapshot of snapshots) snapshot.add(sessionID)
  }
  const invalidate = (sessionID: string) => {
    const pending = reads.get(sessionID)
    if (pending) pending.valid = false
    reads.delete(sessionID)
  }
  const retire = (sessionID: string, requestID: string) => {
    if (disposed) return
    touchSnapshots(sessionID)
    reads.get(sessionID)?.touched.add(requestID)
    const before = input.get(sessionID)
    const next = before.filter((request) => request.id !== requestID)
    if (next.length !== before.length) input.set(sessionID, next)
  }
  const refresh = (sessionID: string, options?: { notifyOnError?: boolean; fresh?: boolean }): Promise<boolean> => {
    if (disposed) return Promise.resolve(false)
    const pending = reads.get(sessionID)
    if (pending?.loading && pending.isSourceCurrent()) {
      if (!options?.fresh) return pending.promise
      return pending.promise.then(() =>
        pending.valid && pending.isSourceCurrent() ? refresh(sessionID, { notifyOnError: options.notifyOnError }) : false,
      )
    }
    if (pending) invalidate(sessionID)
    const captured = new Set(
      input
        .get(sessionID)
        .filter((x) => x.sessionID === sessionID)
        .map((x) => x.id),
    )
    if (!captured.size) return Promise.resolve(false)
    const lifetime = input.capture()
    const entry: Read = {
      valid: true,
      loading: true,
      failed: false,
      touched: new Set(),
      refreshAgain: false,
      isSourceCurrent: lifetime,
      promise: Promise.resolve(false),
    }
    const current = () => !disposed && entry.valid && entry.isSourceCurrent()
    reads.set(sessionID, entry)
    entry.promise = Promise.resolve()
      .then(async () => {
        const result = await retryBootstrapRead(() => input.read(sessionID, current), current)
        if (!Array.isArray(result) || result.some((x) => typeof x?.id !== "string" || typeof x?.sessionID !== "string"))
          throw new TypeError(`Invalid pending ${kind} response`)
        if (kind === "question" && result.some((x) => x.sessionID !== sessionID))
          throw new TypeError("Pending question response belongs to another session")
        if (!current()) return false
        const live = new Set(result.filter((x) => x.sessionID === sessionID).map((x) => x.id))
        const before = input.get(sessionID)
        // A fresh Asked/Replied event outranks a read started earlier. Only prune
        // untouched captured identities; never resurrect or overwrite a request.
        const next = before.filter((x) => !captured.has(x.id) || entry.touched.has(x.id) || live.has(x.id))
        if (next.length !== before.length) {
          touchSnapshots(sessionID)
          input.set(sessionID, next)
        }
        return true
      })
      .catch((error) => {
        if (!current() || fields(error)?.name === "AbortError" || entry.refreshAgain) return false
        entry.failed = true
        if (options?.notifyOnError !== false) {
          input.onError(error, () => {
            if (current()) void refresh(sessionID)
          })
        }
        return false
      })
      .finally(() => {
        entry.loading = false
        // Keep a failed read's retry token until a source change or retry, so
        // a stale toast cannot act after delete/move/A-B-A navigation.
        if (reads.get(sessionID) !== entry) return
        if (entry.refreshAgain && current()) {
          reads.delete(sessionID)
          return refresh(sessionID)
        }
        if (!entry.failed || !current()) reads.delete(sessionID)
      })
    return entry.promise
  }
  return {
    refresh,
    retire,
    watchSnapshot(): PendingRequestSnapshot {
      const touched = new Set<string>()
      snapshots.add(touched)
      return {
        isCurrent: (sessionID) => !disposed && !touched.has(sessionID),
        release: () => {
          snapshots.delete(touched)
        },
      }
    },
    observe(event: Event) {
      const type = event.current?.type ?? event.type
      const data = fields(event.current?.data ?? event.properties)
      const info = fields(data?.info)
      const sessionID = data?.sessionID ?? info?.id
      if (typeof sessionID !== "string") return
      if (type === "session.deleted" || type === "session.moved" || type === "session.next.moved") {
        touchSnapshots(sessionID)
        invalidate(sessionID)
        return
      }
      if (requestEvents.has(type)) {
        touchSnapshots(sessionID)
        const id = data?.requestID ?? data?.id
        if (typeof id === "string") reads.get(sessionID)?.touched.add(id)
        if (reads.get(sessionID)?.failed && !input.get(sessionID).length) invalidate(sessionID)
        return
      }
      if (
        type === "session.next.step.failed" ||
        (type === "session.next.step.ended" && /interrupt|cancel/.test(String(data?.finish))) ||
        (type === "agent.run.state-changed" &&
          ["paused", "completed", "failed", "cancelled"].includes(String(data?.to)))
      ) {
        touchSnapshots(sessionID)
        // A later stop can retire the same question returned by an earlier read.
        const pending = reads.get(sessionID)
        if (kind === "question" && pending?.loading && pending.isSourceCurrent()) pending.refreshAgain = true
        void refresh(sessionID)
      }
    },
    dispose() {
      disposed = true
      for (const entry of reads.values()) entry.valid = false
      reads.clear()
      snapshots.clear()
    },
  }
}
