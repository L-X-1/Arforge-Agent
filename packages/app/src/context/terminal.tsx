import { createStore, produce } from "solid-js/store"
import { createSimpleContext } from "@arforge-ai/ui/context"
import { batch, createEffect, createMemo, createRoot, on, onCleanup, untrack } from "solid-js"
import { useParams } from "@solidjs/router"
import { useSDK, type DirectorySDK } from "./sdk"
import type { Platform } from "./platform"
import { useServerSDK } from "./server-sdk"
import { ClientError, isServiceUnavailableError } from "@arforge-ai/client/promise"
import { base64Encode } from "@arforge-ai/core/util/encode"
import { retry } from "@arforge-ai/core/util/retry"
import { defaultTitle, titleNumber } from "./terminal-title"
import { isTransientBootstrapReadError } from "./global-sync/bootstrap-read"
import { Persist, persisted, removePersisted } from "@/utils/persist"
import { ScopedKey, ServerScope, type ServerScope as ServerScopeValue } from "@/utils/server-scope"

export type LocalPTY = {
  id: string
  title: string
  titleNumber: number
  rows?: number
  cols?: number
  buffer?: string
  scrollY?: number
  cursor?: number
}

export type TerminalOperation = "create" | "clone" | "update" | "close"
export type TerminalOperationError = { operation: TerminalOperation; terminalID?: string; sequence: number }

const WORKSPACE_KEY = "__workspace__"
const MAX_TERMINAL_SESSIONS = 20

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function text(value: unknown) {
  return typeof value === "string" ? value : undefined
}

function num(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function numberFromTitle(title: string) {
  return titleNumber(title, MAX_TERMINAL_SESSIONS)
}

function pty(value: unknown): LocalPTY | undefined {
  if (!record(value)) return

  const id = text(value.id)
  if (!id) return

  const title = text(value.title) ?? ""
  const number = num(value.titleNumber)
  const rows = num(value.rows)
  const cols = num(value.cols)
  const buffer = text(value.buffer)
  const scrollY = num(value.scrollY)
  const cursor = num(value.cursor)

  return {
    id,
    title,
    titleNumber: number && number > 0 ? number : (numberFromTitle(title) ?? 0),
    ...(rows !== undefined ? { rows } : {}),
    ...(cols !== undefined ? { cols } : {}),
    ...(buffer !== undefined ? { buffer } : {}),
    ...(scrollY !== undefined ? { scrollY } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
  }
}

export function migrateTerminalState(value: unknown) {
  if (!record(value)) return value

  const seen = new Set<string>()
  const all = (Array.isArray(value.all) ? value.all : []).flatMap((item) => {
    const next = pty(item)
    if (!next || seen.has(next.id)) return []
    seen.add(next.id)
    return [next]
  })

  const active = text(value.active)

  return {
    active: active && seen.has(active) ? active : all[0]?.id,
    all,
  }
}

export function getWorkspaceTerminalCacheKey(dir: string, scope: ServerScopeValue = ServerScope.local) {
  return ScopedKey.from(scope, dir, WORKSPACE_KEY)
}

export function getLegacyTerminalStorageKeys(dir: string, legacySessionID?: string) {
  if (!legacySessionID) return [`${dir}/terminal.v1`]
  return [`${dir}/terminal/${legacySessionID}.v1`, `${dir}/terminal.v1`]
}

type TerminalSession = ReturnType<typeof createWorkspaceTerminalSession>

type TerminalCacheEntry = {
  value: TerminalSession
  dispose: VoidFunction
}

const caches = new Set<Map<string, TerminalCacheEntry>>()

const trimTerminal = (pty: LocalPTY) => {
  if (!pty.buffer && pty.cursor === undefined && pty.scrollY === undefined) return pty
  return {
    ...pty,
    buffer: undefined,
    cursor: undefined,
    scrollY: undefined,
  }
}

function terminalPersistTarget(scope: ServerScopeValue, dir: string, legacy?: string[]) {
  return Persist.serverWorkspace(scope, dir, "terminal", legacy)
}

export function clearWorkspaceTerminals(
  dir: string,
  sessionIDs?: string[],
  platform?: Platform,
  scope: ServerScopeValue = ServerScope.local,
) {
  const key = getWorkspaceTerminalCacheKey(dir, scope)
  for (const cache of caches) {
    const entry = cache.get(key)
    entry?.value.clear()
  }

  void removePersisted(terminalPersistTarget(scope, dir), platform)

  if (scope !== ServerScope.local) return
  const legacy = new Set(getLegacyTerminalStorageKeys(dir))
  for (const id of sessionIDs ?? []) {
    for (const key of getLegacyTerminalStorageKeys(dir, id)) {
      legacy.add(key)
    }
  }
  for (const key of legacy) {
    void removePersisted({ key }, platform)
  }
}

export function createWorkspaceTerminalSession(
  sdk: DirectorySDK,
  dir: string,
  scope: ServerScopeValue,
  legacySessionID?: string,
) {
  const location = { directory: sdk.directory }
  const legacy = scope === ServerScope.local ? getLegacyTerminalStorageKeys(dir, legacySessionID) : []

  const [store, setStore, _, ready] = persisted(
    {
      ...terminalPersistTarget(scope, dir, legacy),
      migrate: migrateTerminalState,
    },
    createStore<{
      active?: string
      all: LocalPTY[]
    }>({
      all: [],
    }),
  )
  const [ui, setUi] = createStore<{
    focus?: { request: number; id?: string; pending: boolean }
    operationError?: TerminalOperationError
    pending: Record<string, number | undefined>
  }>({ pending: {} })
  const focus = { request: 0 }
  let terminalRefresh: Set<string> | undefined
  let sequence = 0
  const latest = new Map<string, number>()
  const removedWhileClosing = new Set<string>()
  const updateOwners = new Map<string, object>()
  const pendingRenames = new Map<string, {
    title: string
    observedTitle?: string
    observedRequestedTitle: boolean
    current: () => boolean
  }>()
  let disposed = false
  onCleanup(() => {
    disposed = true
    updateOwners.clear()
    pendingRenames.clear()
  })
  const operationKey = (operation: TerminalOperation, terminalID?: string) => `${operation}:${terminalID ?? ""}`
  const operationPending = (operation: TerminalOperation, terminalID?: string) =>
    (ui.pending[operationKey(operation, terminalID)] ?? 0) > 0
  const captureUpdate = (id: string) => {
    const alive = () => !disposed && !operationPending("close", id) && store.all.some((pty) => pty.id === id)
    if (!alive()) return () => false
    const owner = updateOwners.get(id) ?? {}
    updateOwners.set(id, owner)
    return () => updateOwners.get(id) === owner && alive()
  }
  const beginOperation = (operation: TerminalOperation, terminalID?: string) => untrack(() => {
    const ticket = { operation, terminalID, sequence: ++sequence }
    const key = operationKey(operation, terminalID)
    latest.set(key, ticket.sequence)
    batch(() => {
      setUi("pending", key, (count) => (count ?? 0) + 1)
      if (ui.operationError?.operation === operation && ui.operationError.terminalID === terminalID) {
        setUi("operationError", undefined)
      }
    })
    return ticket
  })
  const isLatest = (ticket: TerminalOperationError) =>
    latest.get(operationKey(ticket.operation, ticket.terminalID)) === ticket.sequence
  const finishOperation = (ticket: TerminalOperationError, failed: boolean) => untrack(() => {
    const key = operationKey(ticket.operation, ticket.terminalID)
    const remaining = Math.max(0, (ui.pending[key] ?? 1) - 1)
    batch(() => {
      setUi("pending", key, remaining || undefined)
      if (failed && isLatest(ticket)) setUi("operationError", ticket)
    })
    if (!remaining) latest.delete(key)
  })
  const removePTY = async (id: string) => {
    if ((await sdk.protocol) === "v1") return sdk.client.pty.remove({ ptyID: id })
    return sdk.api.pty.remove({ ptyID: id, location })
  }

  const confirmPTYRemoved = async (id: string, current: () => boolean) => {
    const missing = (cause: unknown) =>
      !!cause && typeof cause === "object" && "_tag" in cause && cause._tag === "PtyNotFoundError" &&
      "ptyID" in cause && cause.ptyID === id
    try {
      const protocol = await sdk.protocol
      if (!current()) return false
      if (protocol === "v1") {
        const result = await sdk.client.pty.get({ ptyID: id }, { throwOnError: false })
        return result.response.status === 404 && missing(result.error)
      }
      await sdk.api.pty.get({ ptyID: id, location })
      return false
    } catch (error) {
      return missing(error)
    }
  }

  const requestFocus = (id?: string, pending = false) => {
    focus.request += 1
    setUi("focus", { request: focus.request, id, pending })
    return focus.request
  }

  const focusRequested = (id?: string) => {
    if (!id) return false
    if (!ui.focus || ui.focus.pending) return false
    return !ui.focus.id || ui.focus.id === id
  }

  const consumeFocus = (id: string) => {
    if (!focusRequested(id)) return
    setUi("focus", undefined)
  }

  const cancelFocus = (request?: number) => {
    if (request !== undefined && ui.focus?.request !== request) return
    setUi("focus", undefined)
  }

  if (typeof document !== "undefined") {
    const cancelOnOutsideFocus = (event: FocusEvent) => {
      if (!ui.focus) return
      if (!(event.target instanceof Element)) return
      if (event.target.closest("#terminal-panel")) return
      cancelFocus()
    }
    document.addEventListener("focusin", cancelOnOutsideFocus)
    onCleanup(() => document.removeEventListener("focusin", cancelOnOutsideFocus))
  }

  const pickNextTerminalNumber = () => {
    const existingTitleNumbers = new Set(
      store.all.flatMap((pty) => {
        const direct = Number.isFinite(pty.titleNumber) && pty.titleNumber > 0 ? pty.titleNumber : undefined
        if (direct !== undefined) return [direct]
        const parsed = numberFromTitle(pty.title)
        if (parsed === undefined) return []
        return [parsed]
      }),
    )

    return (
      Array.from({ length: existingTitleNumbers.size + 1 }, (_, index) => index + 1).find(
        (number) => !existingTitleNumbers.has(number),
      ) ?? 1
    )
  }

  const removeTab = (id: string, previous = false) => {
    updateOwners.delete(id)
    terminalRefresh?.delete(id)
    const all = store.all
    const index = all.findIndex((x) => x.id === id)
    if (index === -1) return
    const next = previous ? (index > 0 ? all[index - 1]?.id : all[1]?.id) : (index === 0 ? all[1]?.id : all[0]?.id)
    const active = store.active === id ? next : store.active
    batch(() => {
      setStore("active", active)
      if (ui.operationError?.terminalID === id) setUi("operationError", undefined)
      setStore(
        "all",
        produce((draft) => {
          draft.splice(index, 1)
        }),
      )
    })
  }

  const receiveRemoval = (id: string, previous = false) => {
    if (operationPending("close", id)) removedWhileClosing.add(id)
    removeTab(id, previous)
  }
  const receiveTitle = (id: string, title: string) => {
    const index = store.all.findIndex((pty) => pty.id === id)
    if (index < 0) return
    const rename = pendingRenames.get(id)
    if (rename?.current()) {
      // A resize can report the previous title before the rename reaches the server.
      rename.observedTitle = title
      rename.observedRequestedTitle ||= title === rename.title
      return
    }
    setStore("all", index, "title", title)
  }
  onCleanup(sdk.event.on("pty.exited", (event) => receiveRemoval(event.properties.id)))
  onCleanup(sdk.event.on("pty.deleted", (event) => receiveRemoval(event.properties.id, true)))
  onCleanup(sdk.event.on("pty.updated", ({ properties: { info: { id, title } } }) => {
    terminalRefresh?.delete(id)
    receiveTitle(id, title)
  }))

  const refreshAfterReconnect = async () => {
    const terminals = new Set(store.all.map(({ id }) => id))
    terminalRefresh = terminals.size ? terminals : undefined
    if (!terminals.size) return
    const current = () => !disposed && terminalRefresh === terminals && terminals.size > 0
    try {
      const protocol = await sdk.protocol
      const data = await retry(async () => {
        if (!current()) return
        if (protocol === "v2") return (await sdk.api.pty.list({ location })).data
        const result = await sdk.client.pty.list({}, { throwOnError: false })
        if (!result.response) throw result.error
        if (!result.response.ok) {
          throw new ClientError("UnexpectedStatus", { cause: { status: result.response.status } })
        }
        return result.data
      }, {
        attempts: 2,
        delay: 150,
        retryIf: (error) => {
          if (!current()) return false
          if (isTransientBootstrapReadError(error) || isServiceUnavailableError(error)) return true
          return error instanceof ClientError && error.reason === "UnexpectedStatus" && record(error.cause) &&
            (error.cause.status === 502 || error.cause.status === 503 || error.cause.status === 504)
        },
      })
      if (!current() || !Array.isArray(data)) return
      const live = new Map(data.map((pty) => [pty.id, pty]))
      batch(() => {
        for (const id of terminals) {
          const pty = live.get(id)
          if (!pty || pty.status === "exited") receiveRemoval(id, true)
          else receiveTitle(id, pty.title)
        }
      })
    } catch {
      // Without an authoritative list, keep the current tabs.
    } finally {
      if (terminalRefresh === terminals) terminalRefresh = undefined
    }
  }
  createEffect(on([sdk.connectionGeneration, ready], ([generation, hydrated]) => {
    if (generation > 1 && hydrated) void refreshAfterReconnect()
  }, { defer: true }))

  const update = (pty: Partial<LocalPTY> & { id: string }) => {
    const index = store.all.findIndex((x) => x.id === pty.id)
    if (disposed || index < 0) return Promise.resolve()
    const previous = index >= 0 ? { ...store.all[index] } : undefined
    const rollback = previous ? Object.fromEntries(
      (Object.keys(pty) as Array<keyof LocalPTY>).filter((key) => key !== "id").map((key) => [key, previous[key]]),
    ) as Partial<LocalPTY> : undefined
    if (index >= 0) {
      setStore("all", index, (item) => ({ ...item, ...pty }))
    }
    // View cleanup still persists a live PTY while close is pending, in case close fails.
    const isCurrent = captureUpdate(pty.id)
    if (!isCurrent()) return Promise.resolve()
    const ticket = beginOperation("update", pty.id)
    const rename = pty.title === undefined ? undefined : {
      title: pty.title,
      observedTitle: pendingRenames.get(pty.id)?.observedTitle,
      observedRequestedTitle: false,
      current: isCurrent,
    }
    if (rename) {
      terminalRefresh?.delete(pty.id)
      pendingRenames.set(pty.id, rename)
    }
    let failed = false
    const doUpdate = async () => {
      const protocol = await sdk.protocol
      if (!isCurrent()) return
      if (protocol === "v1") {
        await sdk.client.pty.update({
          ptyID: pty.id,
          title: pty.title,
          size: pty.cols && pty.rows ? { rows: pty.rows, cols: pty.cols } : undefined,
        })
      } else {
        await sdk.api.pty.update({
          ptyID: pty.id,
          location,
          title: pty.title,
          size: pty.cols && pty.rows ? { rows: pty.rows, cols: pty.cols } : undefined,
        })
      }
    }
    return doUpdate().catch(async (error: unknown) => {
      if (rename && !pty.cols && !pty.rows) {
        const current = () => isCurrent() && pendingRenames.get(pty.id) === rename
        if (!current() || rename.observedRequestedTitle) return
        try {
          const protocol = await sdk.protocol
          if (!current()) return
          const { data } = protocol === "v1"
            ? await sdk.client.pty.get({ ptyID: pty.id })
            : await sdk.api.pty.get({ ptyID: pty.id, location })
          if (data?.id === pty.id && data.title === pty.title) return
        } catch {
          // Without an authoritative match, keep the normal failure and rollback.
        }
        if (!current() || rename.observedRequestedTitle) return
      }
      failed = true
      if (rollback && isLatest(ticket)) {
        if (rename) delete rollback.title
        const currentIndex = store.all.findIndex((item) => item.id === pty.id)
        if (currentIndex >= 0) setStore("all", currentIndex, (item) => ({ ...item, ...rollback }))
      }
      console.error("Failed to update terminal", error)
    }).finally(() => {
      if (rename && pendingRenames.get(pty.id) === rename) {
        pendingRenames.delete(pty.id)
        const title = rename.observedTitle ?? previous?.title
        if (isCurrent() && title !== undefined && (failed || rename.observedRequestedTitle)) {
          setStore("all", (item) => item.id === pty.id, "title", title)
        }
      }
      finishOperation(ticket, failed)
    })
  }

  const clone = async (id: string) => {
    if (operationPending("clone", id)) return
    const original = store.all.find((item) => item.id === id)
    if (!original) return
    const pty = { ...original }
    const ticket = beginOperation("clone", id)
    let failed = false
    try {
      const data = (await sdk.protocol) === "v1"
        ? (await sdk.client.pty.create({ title: pty.title })).data
        : (await sdk.api.pty.create({ location, title: pty.title })).data
      if (!data?.id) throw new Error("Terminal creation returned no identifier")
      const index = store.all.findIndex((item) => item.id === id)
      if (index < 0) {
        await removePTY(data.id)
        return
      }
      const active = store.active === id
      updateOwners.delete(id)
      batch(() => {
        setStore("all", index, {
          id: data.id,
          title: data.title ?? pty.title,
          titleNumber: pty.titleNumber,
          buffer: undefined,
          cursor: undefined,
          scrollY: undefined,
          rows: undefined,
          cols: undefined,
        })
        if (active) setStore("active", data.id)
      })
    } catch (error) {
      failed = true
      console.error("Failed to clone terminal", error)
    } finally {
      finishOperation(ticket, failed)
    }
  }

  return {
    ready,
    operationError: () => ui.operationError,
    pending: operationPending,
    captureUpdate,
    dismissOperationError: () => setUi("operationError", undefined),
    all: createMemo(() => store.all),
    active: createMemo(() => store.active),
    clear() {
      updateOwners.clear()
      terminalRefresh = undefined
      batch(() => {
        setStore("active", undefined)
        setStore("all", [])
      })
    },
    async new(options?: { focus?: boolean }) {
      if (operationPending("create")) return
      const ticket = beginOperation("create")
      const nextNumber = pickNextTerminalNumber()
      const focusRequest = options?.focus ? requestFocus(undefined, true) : undefined
      let failed = false
      try {
        const data = (await sdk.protocol) === "v1"
          ? (await sdk.client.pty.create({ title: defaultTitle(nextNumber) })).data
          : (await sdk.api.pty.create({ location, title: defaultTitle(nextNumber) })).data
        const id = data?.id
        if (!id) throw new Error("Terminal creation returned no identifier")
        const newTerminal = {
          id,
          title: data.title ?? defaultTitle(nextNumber),
          titleNumber: nextNumber,
        }
        batch(() => {
          setStore("all", store.all.length, newTerminal)
          setStore("active", id)
          if (focusRequest !== undefined && ui.focus?.request === focusRequest) {
            setUi("focus", { request: focusRequest, id, pending: false })
          }
        })
      } catch (error) {
        failed = true
        if (focusRequest !== undefined) cancelFocus(focusRequest)
        console.error("Failed to create terminal", error)
      } finally {
        finishOperation(ticket, failed)
      }
    },
    update(pty: Partial<LocalPTY> & { id: string }) {
      return update(pty)
    },
    trim(id: string) {
      const index = store.all.findIndex((x) => x.id === id)
      if (index === -1) return
      setStore("all", index, (pty) => trimTerminal(pty))
    },
    trimAll() {
      setStore("all", (all) => {
        const next = all.map(trimTerminal)
        if (next.every((pty, index) => pty === all[index])) return all
        return next
      })
    },
    async clone(id: string) {
      await clone(id)
    },
    bind() {
      return {
        trim(id: string) {
          const index = store.all.findIndex((x) => x.id === id)
          if (index === -1) return
          setStore("all", index, (pty) => trimTerminal(pty))
        },
        update(pty: Partial<LocalPTY> & { id: string }) {
          update(pty)
        },
        async clone(id: string) {
          await clone(id)
        },
      }
    },
    open(id: string) {
      setStore("active", id)
    },
    requestFocus(id?: string) {
      requestFocus(id)
    },
    focusRequested(id?: string) {
      return focusRequested(id)
    },
    consumeFocus(id: string) {
      consumeFocus(id)
    },
    cancelFocus() {
      cancelFocus()
    },
    next() {
      const index = store.all.findIndex((x) => x.id === store.active)
      if (index === -1) return
      const nextIndex = (index + 1) % store.all.length
      setStore("active", store.all[nextIndex]?.id)
    },
    previous() {
      const index = store.all.findIndex((x) => x.id === store.active)
      if (index === -1) return
      const prevIndex = index === 0 ? store.all.length - 1 : index - 1
      setStore("active", store.all[prevIndex]?.id)
    },
    async close(id: string) {
      if (operationPending("close", id)) return
      // A failed close may resume new updates, but must not revive pre-close continuations.
      updateOwners.delete(id)
      const ticket = beginOperation("close", id)
      let failed = false
      try {
        await removePTY(id)
        removeTab(id, true)
      } catch (error) {
        const current = () => !disposed && isLatest(ticket) && !removedWhileClosing.has(id) &&
          store.all.some((terminal) => terminal.id === id)
        if (!current()) return
        const removed = await confirmPTYRemoved(id, current)
        if (!current()) return
        if (removed) removeTab(id, true)
        else failed = true
        if (failed) console.error("Failed to close terminal", error)
      } finally {
        removedWhileClosing.delete(id)
        finishOperation(ticket, failed)
      }
    },
    move(id: string, to: number) {
      const index = store.all.findIndex((f) => f.id === id)
      if (index === -1) return
      setStore(
        "all",
        produce((all) => {
          all.splice(to, 0, all.splice(index, 1)[0])
        }),
      )
    },
  }
}

export const { use: useTerminal, provider: TerminalProvider } = createSimpleContext({
  name: "Terminal",
  gate: false,
  init: () => {
    const sdk = useSDK()
    const serverSDK = useServerSDK()
    const params = useParams()
    const cache = new Map<string, TerminalCacheEntry>()
    const scope = () => serverSDK().scope
    const directory = createMemo(() => base64Encode(sdk().directory))

    caches.add(cache)
    onCleanup(() => caches.delete(cache))

    const disposeAll = () => {
      for (const entry of cache.values()) {
        entry.dispose()
      }
      cache.clear()
    }

    onCleanup(disposeAll)

    const prune = () => {
      while (cache.size > MAX_TERMINAL_SESSIONS) {
        const first = cache.keys().next().value
        if (!first) return
        const entry = cache.get(first)
        entry?.dispose()
        cache.delete(first)
      }
    }

    const loadWorkspace = (dir: string, legacySessionID: string | undefined, serverScope: ServerScopeValue) => {
      // Terminals are workspace-scoped so tabs persist while switching sessions in the same directory.
      const key = getWorkspaceTerminalCacheKey(dir, serverScope)
      const existing = cache.get(key)
      if (existing) {
        cache.delete(key)
        cache.set(key, existing)
        return existing.value
      }

      const entry = createRoot((dispose) => ({
        value: createWorkspaceTerminalSession(sdk(), dir, serverScope, legacySessionID),
        dispose,
      }))

      cache.set(key, entry)
      prune()
      return entry.value
    }

    const workspace = createMemo(() => loadWorkspace(directory(), params.id, scope()))

    createEffect(
      on(
        () => ({ dir: directory(), id: params.id, scope: scope() }),
        (next, prev) => {
          if (!prev?.dir) return
          if (next.dir === prev.dir && next.id === prev.id && next.scope === prev.scope) return
          if (next.dir === prev.dir && next.id && next.scope === prev.scope) return
          loadWorkspace(prev.dir, prev.id, prev.scope).trimAll()
        },
        { defer: true },
      ),
    )

    return {
      ready: () => workspace().ready(),
      operationError: () => workspace().operationError(),
      pending: (operation: TerminalOperation, terminalID?: string) => workspace().pending(operation, terminalID),
      dismissOperationError: () => workspace().dismissOperationError(),
      all: () => workspace().all(),
      active: () => workspace().active(),
      new: (options?: { focus?: boolean }) => workspace().new(options),
      update: (pty: Partial<LocalPTY> & { id: string }) => workspace().update(pty),
      trim: (id: string) => workspace().trim(id),
      trimAll: () => workspace().trimAll(),
      clone: (id: string) => workspace().clone(id),
      bind: () => workspace(),
      open: (id: string) => workspace().open(id),
      requestFocus: (id?: string) => workspace().requestFocus(id),
      focusRequested: (id?: string) => workspace().focusRequested(id),
      consumeFocus: (id: string) => workspace().consumeFocus(id),
      cancelFocus: () => workspace().cancelFocus(),
      close: (id: string) => workspace().close(id),
      move: (id: string, to: number) => workspace().move(id, to),
      next: () => workspace().next(),
      previous: () => workspace().previous(),
    }
  },
})
