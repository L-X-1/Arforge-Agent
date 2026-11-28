import { expect, test } from "bun:test"
import { Arforge, ClientError, type ArforgeEvent, type SessionMessageAssistant } from "@arforge-ai/client/promise"
import type { ArforgeClient, Session } from "@arforge-ai/sdk/v2/client"
import { unwrap } from "solid-js/store"
import { createRequestLifetime } from "./request-lifetime"
import { createServerSession } from "./server-session"
import type { NativeSessionEvent } from "./server-session-native-reducer"

const latest = { id: "msg_2", type: "user", text: "latest", time: { created: 2 } }
const older = { id: "msg_1", type: "user", text: "older", time: { created: 1 } }
const page = (data: unknown[], next: string | null) => ({ data, cursor: { previous: null, next } })
const transport = () => new ClientError("Transport", { cause: new TypeError("Failed to fetch") })
const metadata = (title = "Owned") => Response.json({ data: {
  id: "ses_owned", title, projectID: "p", location: { directory: "/owned" },
  time: { created: 1, updated: 1 },
} })

function setup(
  read: (url: URL, count: number) => Response | Promise<Response>,
  capture?: () => () => boolean,
  readMetadata: () => Response | Promise<Response> = metadata,
  latestRewind?: NonNullable<Parameters<typeof createServerSession>[3]>["latestRewind"],
) {
  const requests: URL[] = []
  const api = Arforge.make({
    baseUrl: "http://owned.invalid",
    fetch: Object.assign(
      async (input: Parameters<typeof fetch>[0]) => {
        const url = new URL(String(input))
        requests.push(url)
        if (url.pathname === "/api/session/ses_owned") return readMetadata()
        return read(url, requests.filter((request) => request.pathname.endsWith("/message")).length)
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  })
  const store = createServerSession({} as ArforgeClient, api.session, api.message, { capture, latestRewind })
  store.remember({
    id: "ses_owned",
    slug: "owned",
    projectID: "p",
    directory: "/owned",
    title: "Owned",
    version: "1",
    time: { created: 1, updated: 1 },
  } as Session)
  return { store, requests }
}

test("a successful read after Rewind replaces archived messages and retires an older in-flight page", async () => {
  const retired = Promise.withResolvers<Response>()
  const olderRequested = Promise.withResolvers<void>()
  const ctx = setup((_url, count) => {
    if (count === 1) return Response.json(page([latest, older], "old-cursor"))
    if (count === 2) {
      olderRequested.resolve()
      return retired.promise
    }
    if (count === 3) return new Response("Unavailable", { status: 503 })
    return Response.json(page([older], "fresh-cursor"))
  })
  await ctx.store.sync("ses_owned")
  const oldRead = ctx.store.history.loadMore("ses_owned")
  await olderRequested.promise

  const recover = ctx.store.history.rewindAcknowledged("ses_owned")
  const failed = await recover().then(() => false, () => true)
  expect(failed).toBe(true)
  expect(ctx.store.data.session_message.ses_owned?.map((item) => item.id)).toEqual(["msg_1", "msg_2"])
  await recover()
  retired.resolve(Response.json(page([latest], null)))
  await oldRead

  expect(ctx.store.data.session_message.ses_owned?.map((item) => item.id)).toEqual(["msg_1"])
  expect(ctx.store.data.message.ses_owned?.map((item) => item.id)).toEqual(["msg_1"])
  expect(ctx.store.history.loading("ses_owned")).toBe(false)
  expect(ctx.store.history.more("ses_owned")).toBe(true)
})

test("concurrent Rewind reads share the same completion and keep the previous snapshot on failure", async () => {
  const held = Promise.withResolvers<Response>()
  const requested = Promise.withResolvers<void>()
  const ctx = setup((_url, count) => {
    if (count === 1) return Response.json(page([latest, older], null))
    if (count === 2) {
      requested.resolve()
      return held.promise
    }
    return Response.json(page([older], null))
  })
  await ctx.store.sync("ses_owned")
  const recover = ctx.store.history.rewindAcknowledged("ses_owned")
  const first = recover()
  await requested.promise
  const second = recover()
  expect(second).toBe(first)
  const receipts = Promise.allSettled([first, second])
  held.resolve(new Response("Unavailable", { status: 503 }))
  expect((await receipts).map((result) => result.status)).toEqual(["rejected", "rejected"])
  expect(ctx.requests.filter((url) => url.pathname.endsWith("/message"))).toHaveLength(2)
  expect(ctx.store.data.message.ses_owned?.map((item) => item.id)).toEqual(["msg_1", "msg_2"])
  await recover()
  expect(ctx.store.data.message.ses_owned?.map((item) => item.id)).toEqual(["msg_1"])
})

test("an observed rewind refreshes the matching cached session and shares its explicit receipt read", async () => {
  const held = Promise.withResolvers<Response>()
  const started = Promise.withResolvers<void>()
  const ctx = setup((_url, count) => {
    if (count === 1) return Response.json(page([latest, older], null))
    started.resolve()
    return held.promise
  })
  const checkpoint = { id: "chk_owned", sessionID: "ses_owned", sequence: 1, label: "Owned", time: { created: 1 } }
  const expectedRevision = "a".repeat(64)
  const rewind = {
    id: "evt_owned_rewind", type: "session.next.rewind.recorded",
    location: { directory: "/owned" }, durable: { aggregateID: "ses_owned", seq: 42, version: 1 },
    data: { sessionID: "ses_owned", timestamp: 3, receipt: {
      checkpoint, lastSequence: 1, rewoundMessages: 1, workspaceEffectsUnchanged: true,
      afterRewind: { checkpointID: checkpoint.id, expectedRevision },
    } },
  } satisfies NativeSessionEvent
  await ctx.store.sync("ses_owned")
  ctx.store.applyV2({ ...rewind, location: { directory: "/other" } })
  ctx.store.applyV2({ ...rewind, durable: { ...rewind.durable, aggregateID: "ses_other" } })
  expect(ctx.requests.filter((url) => url.pathname.endsWith("/message"))).toHaveLength(1)
  ctx.store.applyV2(rewind)
  await started.promise
  const acknowledged = ctx.store.history.rewindAcknowledged("ses_owned", expectedRevision)()
  ctx.store.applyV2(rewind)
  held.resolve(Response.json(page([older], null)))
  await acknowledged
  expect(ctx.requests.filter((url) => url.pathname.endsWith("/message"))).toHaveLength(2)
  expect(ctx.store.data.session_message.ses_owned?.map((message) => message.id)).toEqual([older.id])
})

test("a reconnect replaces a missed rewind once, only for the owned cached session", async () => {
  const checked: string[] = []
  const cursor = { sequence: 42, afterRewind: { expectedRevision: "b".repeat(64) } }
  let rewound = false
  const ctx = setup(() => Response.json(page(rewound ? [older] : [latest, older], null)),
    undefined, metadata, async (sessionID) => { checked.push(sessionID); return cursor })
  await ctx.store.sync("ses_owned")
  ctx.store.pin("ses_owned")
  ctx.store.pin("ses_unloaded")
  expect(checked).toEqual([])
  rewound = true
  ctx.store.resumeAfterReconnect()
  await ctx.store.sync("ses_owned")
  expect(checked).toEqual(["ses_owned"])
  expect(ctx.store.data.message.ses_owned?.map((item) => item.id)).toEqual([older.id])
  expect(ctx.store.data.session_message.ses_owned?.map((item) => item.id)).toEqual([older.id])

  ctx.store.resumeAfterReconnect()
  await ctx.store.sync("ses_owned")
  expect(checked).toEqual(["ses_owned", "ses_owned"])
  expect(ctx.requests.filter((url) => url.pathname.endsWith("/message"))
    .map((url) => url.searchParams.get("limit"))).toEqual(["20", "20", "1"])
})

test("a later reconnect retires a held cursor and revalidates a reopened cached session", async () => {
  const old = Promise.withResolvers<{ sequence: number; afterRewind: { expectedRevision: string } }>()
  let lookups = 0
  const ctx = setup((url) => Response.json(page(url.searchParams.get("limit") === "1" ? [latest] : [latest, older], null)), undefined, metadata,
    () => ++lookups === 1 ? old.promise : Promise.resolve(null))
  await ctx.store.sync("ses_owned")
  ctx.store.resumeAfterReconnect()
  expect(lookups).toBe(0)
  const held = ctx.store.sync("ses_owned")
  await Promise.resolve()
  expect(lookups).toBe(1)
  ctx.store.pin("ses_owned")
  ctx.store.resumeAfterReconnect()
  old.resolve({ sequence: 1, afterRewind: { expectedRevision: "c".repeat(64) } })
  await held
  await ctx.store.sync("ses_owned")
  expect(lookups).toBe(2)
  expect(ctx.requests.filter((url) => url.pathname.endsWith("/message"))
    .map((url) => url.searchParams.get("limit"))).toEqual(["20", "1"])
  expect(ctx.store.data.message.ses_owned?.map((entry) => entry.id)).toEqual([older.id, latest.id])
})

test("an idle pinned session rechecks its latest message and recovers an unseen turn after reconnect", async () => {
  const queued = { id: "msg_3", type: "user", text: "Queued while disconnected", time: { created: 3 } }
  let changed = false
  const ctx = setup((url) => {
    const items = changed ? [queued, latest, older] : [latest, older]
    return Response.json(page(url.searchParams.get("limit") === "1" ? items.slice(0, 1) : items, null))
  }, undefined, metadata, async () => null)
  await ctx.store.sync("ses_owned")
  ctx.store.pin("ses_owned")
  const readSizes = () => ctx.requests.filter((url) => url.pathname.endsWith("/message"))
    .map((url) => url.searchParams.get("limit"))
  ctx.store.resumeAfterReconnect()
  await ctx.store.sync("ses_owned")
  expect(readSizes()).toEqual(["20", "1"])

  changed = true
  ctx.store.resumeAfterReconnect()
  await ctx.store.sync("ses_owned")
  expect(readSizes()).toEqual(["20", "1", "1", "20"])
  expect(ctx.store.data.session_message.ses_owned?.map((message) => message.id)).toEqual([older.id, latest.id, queued.id])
})

test("a reconnect with new messages retires an older pending pagination response", async () => {
  const requested = Promise.withResolvers<void>()
  const held = Promise.withResolvers<Response>()
  const queued = { id: "msg_3", type: "user", text: "Newly observed turn", time: { created: 3 } }
  let changed = false
  const ctx = setup((url) => {
    if (url.searchParams.get("cursor") === "old-page") {
      requested.resolve()
      return held.promise
    }
    if (url.searchParams.get("limit") === "1") return Response.json(page([queued], "latest-page"))
    return Response.json(changed ? page([queued, latest, older], "latest-page") : page([latest, older], "old-page"))
  }, undefined, metadata, async () => null)
  await ctx.store.sync("ses_owned")
  ctx.store.pin("ses_owned")
  const old = ctx.store.history.loadMore("ses_owned")
  await requested.promise
  changed = true
  ctx.store.resumeAfterReconnect()
  await ctx.store.sync("ses_owned")
  held.resolve(Response.json(page([{ ...older, text: "Retired page" }], null)))
  await old
  expect(ctx.store.data.session_message.ses_owned?.map((message) =>
    message.type === "user" ? message.text : message.id)).toEqual([older.text, latest.text, queued.text])
  expect(ctx.store.history.loading("ses_owned")).toBe(false)
})

test("the same latest assistant with a newly completed time is refreshed", async () => {
  const assistant: SessionMessageAssistant = {
    id: "msg_3", type: "assistant", agent: "build", model: { providerID: "owned", id: "fixture" },
    content: [], time: { created: 3 },
  }
  const failed: SessionMessageAssistant = {
    ...assistant,
    finish: "error",
    error: { type: "unknown", message: "Owned provider rejected the queued request" },
    time: { created: 3, completed: 4 },
  }
  let settled = false
  const ctx = setup((url) => {
    const items = [settled ? failed : assistant, latest]
    return Response.json(page(url.searchParams.get("limit") === "1" ? items.slice(0, 1) : items, null))
  }, undefined, metadata, async () => null)
  await ctx.store.sync("ses_owned")
  ctx.store.pin("ses_owned")
  settled = true
  ctx.store.resumeAfterReconnect()
  await ctx.store.sync("ses_owned")
  expect(unwrap(ctx.store.data.session_message.ses_owned?.at(-1))).toEqual(failed)
})

test("the first Rewind recovery after pageshow starts fresh history and metadata reads", async () => {
  const target = new EventTarget()
  const lifetime = createRequestLifetime(target)
  const oldMessages = Promise.withResolvers<Response>()
  const oldMetadata = Promise.withResolvers<Response>()
  const began = Promise.withResolvers<void>()
  let metadataReads = 0
  const ctx = setup((_url, reads) => {
    if (reads === 1) return Response.json(page([latest, older], null))
    if (reads === 2) {
      began.resolve()
      return oldMessages.promise
    }
    return Response.json(page([older], null))
  }, lifetime.capture, () => ++metadataReads === 1 ? oldMetadata.promise : metadata("Current"))
  try {
    await ctx.store.sync("ses_owned")
    const recover = ctx.store.history.rewindAcknowledged("ses_owned")
    const prior = recover().then(() => "resolved", () => "retired")
    await began.promise
    target.dispatchEvent(new Event("pagehide"))
    target.dispatchEvent(new Event("pageshow"))
    await recover()
    expect(metadataReads).toBe(2)
    expect(ctx.store.get("ses_owned")?.title).toBe("Current")
    expect(ctx.store.data.session_message.ses_owned?.map((item) => item.id)).toEqual(["msg_1"])
    oldMetadata.resolve(metadata("Expired"))
    oldMessages.resolve(Response.json(page([latest, older], "expired")))
    expect(await prior).toBe("retired")
    expect(ctx.store.get("ses_owned")?.title).toBe("Current")
    expect(ctx.store.data.session_message.ses_owned?.map((item) => item.id)).toEqual(["msg_1"])
  } finally {
    oldMetadata.resolve(metadata())
    oldMessages.resolve(Response.json(page([], null)))
    lifetime.dispose()
  }
})

test("a previously started message hydration cannot restore an archived message after Rewind", async () => {
  const held = Promise.withResolvers<Response>()
  const requested = Promise.withResolvers<void>()
  const fresh = { id: "msg_3", type: "user", text: "New message", time: { created: 3 } }
  const ctx = setup((url) => {
    if (url.pathname.endsWith("/message/" + latest.id)) {
      requested.resolve()
      return held.promise
    }
    if (url.pathname.endsWith("/message/" + fresh.id)) return Response.json({ data: fresh })
    return Response.json(page([older], null))
  })
  const promote = (message: typeof latest) =>
    ctx.store.applyV2({
      type: "session.input.promoted",
      id: "evt_" + message.id,
      created: message.time.created,
      location: { directory: "/owned" },
      data: { sessionID: "ses_owned", inputID: message.id },
    } as ArforgeEvent)
  await ctx.store.sync("ses_owned")
  promote(latest)
  await requested.promise
  await ctx.store.history.rewindAcknowledged("ses_owned")()
  held.resolve(Response.json({ data: latest }))
  promote(fresh)
  await Bun.sleep(0)
  expect(ctx.store.data.session_message.ses_owned?.map((item) => item.id)).toEqual(["msg_1", "msg_3"])
  expect(ctx.store.data.message.ses_owned?.map((item) => item.id)).toEqual(["msg_1", "msg_3"])
})

test("a separate acknowledged Rewind retires the previous read before its snapshot can publish", async () => {
  const firstReply = Promise.withResolvers<Response>()
  const secondReply = Promise.withResolvers<Response>()
  const began = Promise.withResolvers<void>()
  const middle = { id: "msg_middle", type: "user", text: "First rewind still sees this", time: { created: 2 } }
  const original = [latest, middle, older]
  const ctx = setup((_url, count) => {
    if (count === 1) return Response.json(page(original, null))
    if (count === 2) {
      began.resolve()
      return firstReply.promise
    }
    return secondReply.promise
  })
  await ctx.store.sync("ses_owned")
  const recoverFirst = ctx.store.history.rewindAcknowledged("ses_owned")
  const firstOutcome = recoverFirst().then(() => "resolved", () => "retired")
  await began.promise

  const recoverSecond = ctx.store.history.rewindAcknowledged("ses_owned")
  firstReply.resolve(Response.json(page([middle, older], null)))
  expect(await firstOutcome).toBe("retired")
  expect(ctx.store.data.session_message.ses_owned).toHaveLength(3)
  const oldCallback = await recoverFirst().then(() => "resolved", () => "retired")
  expect(oldCallback).toBe("retired")

  const second = recoverSecond()
  secondReply.resolve(Response.json(page([older], null)))
  await second
  expect(ctx.requests.filter((url) => url.pathname.endsWith("/message"))).toHaveLength(3)
  expect(ctx.store.data.session_message.ses_owned?.map((item) => item.id)).toEqual(["msg_1"])
  expect(ctx.store.data.message.ses_owned?.map((item) => item.id)).toEqual(["msg_1"])
})

test("real generated message GET retries wrapped Transport with the same opaque cursor", async () => {
  const ctx = setup((url, count) => {
    if (count === 1) return Response.json(page([latest], "opaque+/="))
    if (count === 2) throw new TypeError("Failed to fetch")
    return Response.json(page([older], null))
  })
  await ctx.store.sync("ses_owned")
  await ctx.store.history.loadMore("ses_owned")
  expect(ctx.requests).toHaveLength(3)
  expect(ctx.requests[1].searchParams.get("cursor")).toBe("opaque+/=")
  expect(ctx.requests[2].href).toBe(ctx.requests[1].href)
  expect(ctx.store.data.message.ses_owned.map((x) => x.id)).toEqual(["msg_1", "msg_2"])
  expect(ctx.store.history.loading("ses_owned")).toBe(false)
})

test("three failed attempts retain existing messages and the cursor for an explicit retry", async () => {
  let offline = true
  const ctx = setup((_url, count) => {
    if (count === 1) return Response.json(page([latest], "older"))
    if (offline) throw transport()
    return Response.json(page([older], null))
  })
  await ctx.store.sync("ses_owned")
  await expect(ctx.store.history.loadMore("ses_owned")).rejects.toMatchObject({ reason: "Transport" })
  expect(ctx.requests).toHaveLength(4)
  expect(ctx.store.data.message.ses_owned.map((x) => x.id)).toEqual(["msg_2"])
  expect(ctx.store.history.more("ses_owned")).toBe(true)
  expect(ctx.store.history.loading("ses_owned")).toBe(false)
  offline = false
  await ctx.store.history.loadMore("ses_owned")
  expect(ctx.requests).toHaveLength(5)
  expect(ctx.store.data.message.ses_owned.map((x) => x.id)).toEqual(["msg_1", "msg_2"])
})

test("HTTP forbidden never receives a read retry or clears loaded history", async () => {
  const ctx = setup((_url, count) =>
    count === 1 ? Response.json(page([latest], "older")) : new Response("Forbidden", { status: 403 }),
  )
  await ctx.store.sync("ses_owned")
  await expect(ctx.store.history.loadMore("ses_owned")).rejects.toBeDefined()
  expect(ctx.requests).toHaveLength(2)
  expect(ctx.store.data.message.ses_owned.map((x) => x.id)).toEqual(["msg_2"])
})

test("a retired page lifetime cannot issue another request during backoff", async () => {
  let live = true
  const firstFailure = Promise.withResolvers<void>()
  const ctx = setup(
    (_url, count) => {
      if (count === 1) return Response.json(page([latest], "older"))
      firstFailure.resolve()
      throw new TypeError("Failed to fetch")
    },
    () => () => live,
  )
  await ctx.store.sync("ses_owned")
  const observed = ctx.store.history.loadMore("ses_owned").catch((error) => error)
  await firstFailure.promise
  live = false
  expect(await observed).toBeUndefined()
  expect(ctx.requests).toHaveLength(2)
})

test("a successful response after page retirement never changes the cached messages", async () => {
  let live = true
  const pending = Promise.withResolvers<Response>()
  const requested = Promise.withResolvers<void>()
  const ctx = setup(
    (_url, count) => {
      if (count === 1) return Response.json(page([latest], "older"))
      requested.resolve()
      return pending.promise
    },
    () => () => live,
  )
  await ctx.store.sync("ses_owned")
  const observed = ctx.store.history.loadMore("ses_owned").catch((error) => error)
  await requested.promise
  live = false
  pending.resolve(Response.json(page([older], null)))
  expect(await observed).toBeUndefined()
  expect(ctx.store.data.message.ses_owned.map((x) => x.id)).toEqual(["msg_2"])
})
