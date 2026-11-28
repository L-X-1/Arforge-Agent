/**
 * The global settings command is mounted above the route-specific Session
 * subtree, so useParams() can be empty even while the renderer is visibly on
 * a Session page. Read only the canonical route segment as presentation
 * context; the server still verifies the Session owner before any mutation.
 */
export function sessionIDFromRoutePath(pathname: string): string | undefined {
  const match = /\/session\/([^/]+)$/.exec(pathname)
  if (!match?.[1]) return undefined
  try {
    const value = decodeURIComponent(match[1]).trim()
    return value.length > 0 ? value : undefined
  } catch {
    return undefined
  }
}

/** Only known workspace routes can be used as a settings return target. */
export function settingsReturnTarget(value: string | undefined): string | undefined {
  if (!value) return
  if (value === "/") return "/"
  if (/^\/server\/[^/?#]+\/session\/[^/?#]+$/.test(value) && sessionIDFromRoutePath(value)) return value
  const home = value.startsWith("/?")
  if (!home && !value.startsWith("/new-session?")) return
  const params = new URLSearchParams(value.slice(value.indexOf("?") + 1))
  const draftID = params.get("draftId")?.trim()
  const query: string[] = []
  if (draftID) query.push(`draftId=${encodeURIComponent(draftID)}`)
  if (home && params.get("archived") === "1") query.push("archived=1")
  else if (home && params.get("history") === "1") query.push("history=1")
  if (query.length) return `${home ? "/" : "/new-session"}?${query.join("&")}`
}

/** Carry the original canonical source or draft without changing either owner. */
export function settingsRoute(sessionID: string | undefined, origin: string): string {
  const value = sessionID?.trim()
  const params: string[] = []
  if (value) params.push(`sessionID=${encodeURIComponent(value)}`)
  const target = settingsReturnTarget(origin)
  if (target && (!value || target.startsWith("/new-session?") || sessionIDFromRoutePath(target) === value))
    params.push(`returnTo=${encodeURIComponent(target)}`)
  const query = params.join("&")
  return query ? `/settings?${query}` : "/settings"
}

const recoveryKey = "arforge.settings.dialog-recovery"

export type SettingsRecoveryTarget = "dialog" | "drawer"

type RecoverySource = {
  route: string
  server: string
  principal?: string
  sessionScoped: boolean
}

type RecoveryRequest = { tab: string; presentation: SettingsRecoveryTarget }

type RecoveryStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">

// The request is consumed by the same window and presentation owner.
export function saveSettingsDialogRecovery(source: RecoverySource & { presentation?: SettingsRecoveryTarget }, tab: string, storage: RecoveryStorage = window.sessionStorage) {
  const value = JSON.stringify({ ...source, tab })
  storage.setItem(recoveryKey, value)
  return () => {
    if (storage.getItem(recoveryKey) === value) storage.removeItem(recoveryKey)
  }
}

export function takeSettingsDialogRecovery(
  source: Omit<RecoverySource, "server"> & { server?: string; drawerReady?: boolean },
  storage?: RecoveryStorage,
): RecoveryRequest | undefined {
  try {
    const target = storage ?? window.sessionStorage
    const value = target.getItem(recoveryKey)
    if (!value) return undefined
    const request: Partial<RecoverySource & RecoveryRequest> | null = JSON.parse(value)
    if (typeof request?.sessionScoped === "boolean" && request.sessionScoped !== source.sessionScoped) return undefined
    const matches = request?.route === source.route && typeof request.server === "string" && request.server === source.server &&
      request.principal === source.principal && typeof request.tab === "string"
    if (matches && request.presentation === "drawer" && source.sessionScoped && source.drawerReady === false) return undefined
    target.removeItem(recoveryKey)
    if (!matches || typeof request.tab !== "string") return undefined
    if (request.presentation === "drawer" && source.sessionScoped) return { tab: request.tab, presentation: "drawer" }
    if (request.presentation === "dialog" || request.presentation === undefined) return { tab: request.tab, presentation: "dialog" }
  } catch {}
  return undefined
}

export class SettingsModuleLoadFailure extends Error {}

export async function loadSettingsPanel<T>(load: () => Promise<T>) {
  try {
    return await load()
  } catch (error) {
    if (error instanceof Error && /^(Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS for)\b/i.test(error.message)) {
      throw new SettingsModuleLoadFailure(error.message, { cause: error })
    }
    throw error
  }
}
