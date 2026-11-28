import { usePlatform } from "@/context/platform"
import { ServerConnection } from "@/context/server"
import { pathKey } from "./path-key"
import { principalStorage } from "./persist"
import type { ServerProtocol } from "./server-protocol"
import { createSessionForkRequests } from "./session-fork"

type ForkSource = {
  server: ServerConnection.Any
  protocol: Promise<ServerProtocol>
  directory: string
  workspaceID?: string
  sessionID: string
  messageID?: string
}

async function desktopStoreKey(key: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
}

export function useScopedSessionFork() {
  const platform = usePlatform()
  const storage = principalStorage(platform)
  const desktopStore = platform.platform === "desktop" ? platform.storage?.("arforge.session-fork.dat") : undefined
  const durableFork = desktopStore
    ? createSessionForkRequests(() => ({
        getItem: async (key) => (await desktopStore.getItem(await desktopStoreKey(key))) ?? null,
        setItem: async (key, value) => { await desktopStore.setItem(await desktopStoreKey(key), value) },
        removeItem: async (key) => { await desktopStore.removeItem(await desktopStoreKey(key)) },
      }), () => localStorage)
    : createSessionForkRequests(() => storage ?? localStorage)
  const legacyFork = createSessionForkRequests()

  return async <Result extends { id: string }>(
    source: ForkSource,
    fork: (branchID: string) => Promise<Result>,
    current: () => boolean,
    present: (branch: Result) => void,
    prepare?: (branch: Result) => Promise<void>,
  ) => {
    const protocol = await source.protocol
    if (!current()) throw new Error("The source conversation changed before branching")
    const endpoint = source.server.type === "http" ? new URL(source.server.http.url) : undefined
    const server = endpoint ? endpoint.origin + endpoint.pathname : ServerConnection.key(source.server)
    const target = [server, pathKey(source.directory), source.workspaceID ?? "", source.sessionID]
    if (source.messageID) target.push(source.messageID)
    const request = protocol === "v2" ? durableFork : legacyFork
    return request(target, async (branchID) => {
      if (!current()) throw new Error("The source conversation changed before branching")
      const branch = await fork(branchID)
      if (protocol === "v2" && branch.id !== branchID) throw new Error("The server returned an unexpected branch")
      if (prepare && current()) await prepare(branch)
      return branch
    }, (branch) => {
      if (!current()) return false
      present(branch)
      return true
    })
  }
}
