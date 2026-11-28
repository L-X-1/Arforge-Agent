import { expect, test } from "bun:test"
import type { Session } from "@arforge-ai/sdk/v2/client"
import { QueryClient, QueryObserver } from "@tanstack/solid-query"
import type { ServerEvent } from "@/context/server-sdk"
import type { HomeArchivedSessionRecord } from "@/pages/home/home-archived-sessions-model"
import { homeArchivedSessionsKey, observeHomeArchiveUpdates } from "./home-archive-queries"
import { createHomeSessionIndexCache, homeSessionIndexKey, type HomeSessionIndex } from "./home-session-index"

const session = (archived?: number, parentID?: string): Session => ({
  id: "ses_a",
  projectID: "global",
  directory: "E:/owned",
  title: "A",
  slug: "a",
  version: "test",
  parentID,
  time: { created: 1, updated: 2, archived },
})
const updated = (info: Session, archiveChanged?: true): ServerEvent => {
  const properties = { sessionID: info.id, info, archiveChanged }
  return { id: "archive-change", type: "session.updated", properties }
}
const archivedRecord = (time: number): HomeArchivedSessionRecord => ({
  session: { ...session(time), project: null },
  projectName: "owned",
})

test("the shared shell refreshes each list once on stream reconnect", async () => {
  const client = new QueryClient()
  const index = createHomeSessionIndexCache(client, "server-a", { refreshOnReconnect: false })
  const observeArchives = observeHomeArchiveUpdates(client, "server-a")
  const connected: ServerEvent = { id: "stream", type: "server.connected", properties: {} }
  const archiveKey = homeArchivedSessionsKey("server-a")
  const requests = { active: 0, archived: 0 }
  const active = new QueryObserver(client, {
    queryKey: index.indexKey,
    queryFn: async (): Promise<HomeSessionIndex> => {
      requests.active++
      return { sessions: [session()], eventSequence: 0 }
    },
    initialData: { sessions: [], eventSequence: 0 },
    staleTime: Infinity,
  })
  const archived = new QueryObserver(client, {
    queryKey: archiveKey,
    queryFn: async (): Promise<HomeArchivedSessionRecord[]> => {
      requests.archived++
      return [archivedRecord(42)]
    },
    initialData: [],
    staleTime: Infinity,
  })
  const releaseActive = active.subscribe(() => {})
  const releaseArchived = archived.subscribe(() => {})
  try {
    // The server sync listener runs before the router shell observer.
    index.refresh(connected.type)
    await observeArchives(connected)
    expect(requests).toEqual({ active: 0, archived: 0 })

    index.refresh(connected.type)
    await observeArchives(connected)
    expect(requests).toEqual({ active: 1, archived: 1 })
    expect(client.getQueryData<HomeSessionIndex>(index.indexKey)?.sessions).toEqual([session()])
    expect(client.getQueryData<HomeArchivedSessionRecord[]>(archiveKey)).toEqual([archivedRecord(42)])

    index.refresh("session.next.moved")
    expect(requests).toEqual({ active: 2, archived: 1 })
  } finally {
    releaseActive()
    releaseArchived()
    client.clear()
  }
})

test("a remote update refreshes both route lists through archive and restore for only its server", async () => {
  const client = new QueryClient()
  const observe = observeHomeArchiveUpdates(client, "server-a")
  const active = homeSessionIndexKey("server-a")
  const archived = homeArchivedSessionsKey("server-a")
  const other = homeArchivedSessionsKey("server-b")
  let archivedAt: number | undefined
  let requests = 0
  const activeList = new QueryObserver(client, {
    queryKey: active,
    queryFn: async (): Promise<HomeSessionIndex> => {
      requests++
      return { sessions: archivedAt === undefined ? [session()] : [], eventSequence: 0 }
    },
    initialData: { sessions: [session()], eventSequence: 0 },
    staleTime: Infinity,
  })
  const archivedList = new QueryObserver(client, {
    queryKey: archived,
    queryFn: async (): Promise<HomeArchivedSessionRecord[]> => {
      requests++
      return archivedAt === undefined ? [] : [archivedRecord(archivedAt)]
    },
    initialData: [],
    staleTime: Infinity,
  })
  const releaseActive = activeList.subscribe(() => {})
  const releaseArchived = archivedList.subscribe(() => {})
  try {
    client.setQueryData(other, [archivedRecord(8)])
    await observe(updated(session()))
    await observe(updated(session(4, "parent")))
    expect(requests).toBe(0)

    archivedAt = 42
    await observe(updated(session(archivedAt)))
    expect(client.getQueryData<HomeSessionIndex>(active)?.sessions).toEqual([])
    expect(client.getQueryData<HomeArchivedSessionRecord[]>(archived)).toEqual([archivedRecord(42)])

    archivedAt = undefined
    await observe(updated(session()))
    expect(client.getQueryData<HomeSessionIndex>(active)?.sessions).toEqual([session()])
    expect(client.getQueryData<HomeArchivedSessionRecord[]>(archived)).toEqual([])
    expect(client.getQueryData<HomeArchivedSessionRecord[]>(other)).toEqual([archivedRecord(8)])
    expect(client.getQueryState(other)?.isInvalidated).toBe(false)
    expect(requests).toBe(4)
  } finally {
    releaseActive()
    releaseArchived()
    client.clear()
  }
})

test("an archive change supersedes the archive list's pending first response", async () => {
  const client = new QueryClient()
  const observe = observeHomeArchiveUpdates(client, "server-a")
  const key = homeArchivedSessionsKey("server-a")
  const stale = Promise.withResolvers<HomeArchivedSessionRecord[]>()
  let attempts = 0
  let canceled = false
  const archivedList = new QueryObserver(client, {
    queryKey: key,
    queryFn: async ({ signal }) => {
      if (++attempts > 1) return []
      signal.addEventListener("abort", () => { canceled = true }, { once: true })
      return stale.promise
    },
  })
  const release = archivedList.subscribe(() => {})
  try {
    expect(attempts).toBe(1)
    await observe(updated(session()))
    await observe(updated(session()))
    expect(attempts).toBe(1)
    expect(canceled).toBe(false)
    await observe(updated(session(), true))
    stale.resolve([archivedRecord(3)])
    expect(canceled).toBe(true)
    expect(attempts).toBe(2)
    expect(client.getQueryData<HomeArchivedSessionRecord[]>(key)).toEqual([])
  } finally {
    release()
    client.clear()
  }
})

test("a committed restore refreshes active sessions after the archive read failed", async () => {
  const client = new QueryClient()
  const observe = observeHomeArchiveUpdates(client, "server-a")
  const active = homeSessionIndexKey("server-a")
  const archived = homeArchivedSessionsKey("server-a")
  const failure = new Error("Transient archive read failure")
  await client.fetchQuery({
    queryKey: archived,
    queryFn: async () => { throw failure },
    retry: false,
  }).then(
    () => { throw new Error("The test archive request should have failed") },
    (error) => expect(error).toBe(failure),
  )
  const activeList = new QueryObserver(client, {
    queryKey: active,
    queryFn: async () => ({ sessions: [session()], eventSequence: 0 }),
    initialData: { sessions: [], eventSequence: 0 },
    staleTime: Infinity,
  })
  const release = activeList.subscribe(() => {})
  try {
    expect(client.getQueryState(archived)?.status).toBe("error")
    expect(client.getQueryData<HomeSessionIndex>(active)?.sessions).toHaveLength(0)
    await observe(updated(session(), true))
    expect(client.getQueryData<HomeSessionIndex>(active)?.sessions).toEqual([session()])
  } finally {
    release()
    client.clear()
  }
})
