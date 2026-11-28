import { expect, test } from "bun:test"
import { SESSION_TABS_REMOVED_EVENT, readSessionTabsRemovedDetail } from "@/components/titlebar-session-events"
import { archiveSessionWithRecovery } from "./home-session-archive"
import type { ServerConnection } from "@/context/server"

const remote = "remote" as ServerConnection.Key

test("archiving a Home session removes its open titlebar tab", async () => {
  let detail: ReturnType<typeof readSessionTabsRemovedDetail>
  let removed = false
  window.addEventListener(
    SESSION_TABS_REMOVED_EVENT,
    (event) => {
      detail = readSessionTabsRemovedDetail(event)
    },
    { once: true },
  )

  await archiveSessionWithRecovery({
    server: remote,
    session: { id: "ses_1", directory: "/workspace" },
    archive: async () => undefined,
    remove: () => {
      removed = true
    },
  })

  expect(removed).toBe(true)
  expect(detail).toEqual({ server: remote, directory: "/workspace", sessionIDs: ["ses_1"] })
})

test("reports archive failures without removing the session", async () => {
  const failure = new Error("offline")
  let error: unknown
  let removed = false

  await archiveSessionWithRecovery({
    server: remote,
    session: { id: "ses_1", directory: "/workspace" },
    archive: async () => Promise.reject(failure),
    remove: () => {
      removed = true
    },
    onError: (value) => {
      error = value
    },
  })

  expect(error).toBe(failure)
  expect(removed).toBe(false)
})

const session = { id: "ses_1", directory: "E:/workspace", workspaceID: "ws_1" }

test("checks the exact session after losing an archive receipt and retries only the read", async () => {
  let archiveCalls = 0
  let reads = 0
  let completion: number | undefined
  let confirmed = false
  let retry: (() => Promise<void>) | undefined
  await archiveSessionWithRecovery({
    server: remote,
    session,
    archive: async () => {
      archiveCalls++
      throw new TypeError("Failed to fetch")
    },
    remove: () => {},
    onArchived: (time) => { completion = time },
    onError: () => { throw new Error("Uncertain archive was reported as rejected") },
    recovery: {
      current: () => true,
      read: async () => {
        reads++
        if (reads === 1) throw new Error("Status unavailable")
        if (reads === 2) return { ...session, workspaceID: "ws_foreign", time: { archived: 15 } }
        return { ...session, time: { archived: 23 } }
      },
      unconfirmed: (check) => { retry = check },
      stillActive: () => { throw new Error("Archived session was reported as active") },
      confirmed: () => { confirmed = true },
    },
  })
  expect(completion).toBeUndefined()
  expect(retry).toBeDefined()
  await retry!()
  expect(completion).toBeUndefined()
  await Promise.all([retry!(), retry!()])
  expect([reads, archiveCalls, completion, confirmed]).toEqual([3, 1, 23, true])
})

test("a session verified active stays open, and stale results after navigation have no effect", async () => {
  for (const retireDuringRead of [false, true]) {
    let current = true
    let stillActive = false
    await archiveSessionWithRecovery({
      server: remote,
      session,
      archive: async () => { throw new TypeError("Failed to fetch") },
      remove: () => { throw new Error("Active or retired session should stay open") },
      recovery: {
        current: () => current,
        read: async () => {
          current = !retireDuringRead
          return { ...session, time: retireDuringRead ? { archived: 20 } : {} }
        },
        unconfirmed: () => { throw new Error("Read was successful") },
        stillActive: () => { stillActive = true },
        confirmed: () => { throw new Error("Active or retired session should not be confirmed") },
      },
    })
    expect(stillActive).toBe(!retireDuringRead)
  }
})

test("an acknowledged archive may clean up its captured tab after navigation", async () => {
  const removed: boolean[] = []
  for (const requiresCurrentView of [true, false]) {
    await archiveSessionWithRecovery({
      server: remote,
      session,
      archive: async () => undefined,
      remove: () => { removed.push(requiresCurrentView) },
      applyAcknowledged: requiresCurrentView ? () => false : undefined,
      recovery: {
        current: () => false,
        read: async () => { throw new Error("Acknowledged archive should not read") },
        unconfirmed: () => {},
        stillActive: () => {},
        confirmed: () => {},
      },
    })
  }
  expect(removed).toEqual([false])
})
