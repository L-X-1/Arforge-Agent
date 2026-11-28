import type { QueryClient } from "@tanstack/solid-query"
import type { ServerEvent } from "@/context/server-sdk"
import type { HomeArchivedSessionRecord } from "@/pages/home/home-archived-sessions-model"
import { homeSessionIndexKey } from "./home-session-index"

export function homeArchivedSessionsKey(server: string) {
  return ["home", "archived-sessions", server] as const
}

export async function refreshHomeArchiveQueries(queryClient: QueryClient, server: string) {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: homeSessionIndexKey(server), exact: true }),
    queryClient.invalidateQueries({ queryKey: homeArchivedSessionsKey(server), exact: true }),
  ])
}

export function observeHomeArchiveUpdates(queryClient: QueryClient, server: string) {
  let connected = false
  const archivedKey = homeArchivedSessionsKey(server)
  const activeKey = homeSessionIndexKey(server)

  const refresh = async () => {
    // A list's initial request can still contain the state from before this event.
    // Cancel it explicitly so invalidation will start a fresh read even without cached data.
    await Promise.all([
      queryClient.cancelQueries({ queryKey: activeKey, exact: true }),
      queryClient.cancelQueries({ queryKey: archivedKey, exact: true }),
    ])
    await refreshHomeArchiveQueries(queryClient, server)
  }

  return async (event: ServerEvent) => {
    if (event.type === "server.connected") {
      const reconnect = connected
      connected = true
      if (reconnect) await refresh()
      return
    }
    if (event.type !== "session.updated") return
    const { info } = event.properties
    if (info.parentID) return
    const archive = queryClient.getQueryData<HomeArchivedSessionRecord[]>(archivedKey)
    const before = archive?.find((record) => record.session.id === info.id)?.session.time.archived
    // Older servers have no marker. A difference from the visible archive still carries information.
    if (("archiveChanged" in event.properties && event.properties.archiveChanged === true) || before !== info.time.archived)
      await refresh()
  }
}
