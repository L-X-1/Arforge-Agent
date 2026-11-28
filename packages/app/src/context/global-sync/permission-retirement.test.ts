import { expect, test } from "bun:test"
import { ClientError } from "@arforge-ai/client/promise"
import { createStore } from "solid-js/store"
import { createPendingRequestRetirement } from "./permission-retirement"
import { createRequestLifetime } from "../request-lifetime"

const ask = (id: string, scope = "ses_owned") => ({
  id,
  sessionID: scope,
  resources: ["echo owned"],
  requiresHumanConfirmation: true,
})
const paused = { type: "agent.run.state-changed", data: { sessionID: "ses_owned", to: "paused" } }
const failed = { type: "session.next.step.failed", data: { sessionID: "ses_owned" } }
function setup(
  read: (current: () => boolean) => Promise<readonly ReturnType<typeof ask>[]>,
  kind: "permission" | "question" = "permission",
) {
  const [state, set] = createStore({
    requests: [ask("per_old"), ask("per_live")],
    draft: "retained draft",
    savedRules: [],
  })
  let live = true,
    calls = 0,
    writes = 0
  const notices: { error: unknown; retry: () => void }[] = []
  const owner = createPendingRequestRetirement(kind, {
    get: () => state.requests,
    set: (_id, requests) => {
      writes++
      set("requests", requests)
    },
    read: (_id, current) => {
      calls++
      return read(current)
    },
    capture: () => () => live,
    onError: (error, retry) => notices.push({ error, retry }),
  })
  return {
    owner,
    state,
    set,
    notices,
    retire: () => {
      live = false
    },
    calls: () => calls,
    writes: () => writes,
  }
}

test("question retirement fences older snapshots and leaves other sessions untouched", async () => {
  const response = Promise.withResolvers<ReturnType<typeof ask>[]>()
  const ctx = setup(() => response.promise, "question")
  const before = ctx.owner.watchSnapshot()
  ctx.owner.observe({ type: failed.type, current: failed })
  const afterEvent = ctx.owner.watchSnapshot()
  expect(before.isCurrent("ses_owned")).toBe(false)
  expect(afterEvent.isCurrent("ses_owned")).toBe(true)
  expect(before.isCurrent("ses_other")).toBe(true)

  const complete = ctx.owner.refresh("ses_owned")
  response.resolve([ask("per_live")])
  await complete
  expect(ctx.state.requests).toEqual([ask("per_live")])
  expect(afterEvent.isCurrent("ses_owned")).toBe(false)
  expect(afterEvent.isCurrent("ses_other")).toBe(true)
  expect(ctx.state.draft).toBe("retained draft")
  before.release()
  afterEvent.release()
})

test("a wrong-session question response keeps the current question and offers a scoped retry", async () => {
  let requests = [ask("que_foreign", "ses_other")]
  const ctx = setup(async () => requests, "question")
  await ctx.owner.refresh("ses_owned")
  expect(ctx.state.requests).toHaveLength(2)
  expect(ctx.notices).toHaveLength(1)

  requests = [ask("per_live")]
  ctx.notices[0]!.retry()
  await ctx.owner.refresh("ses_owned")
  expect(ctx.state.requests).toEqual([ask("per_live")])
  expect(ctx.calls()).toBe(2)
})

test("question receipt checks read again after an older pending list arrives", async () => {
  const earlier = Promise.withResolvers<ReturnType<typeof ask>[]>()
  const started = Promise.withResolvers<void>()
  let reads = 0
  const ctx = setup(() => {
    if (++reads > 1) return Promise.resolve([ask("per_live")])
    started.resolve()
    return earlier.promise
  }, "question")
  const pending = ctx.owner.refresh("ses_owned")
  await started.promise
  const receipt = ctx.owner.refresh("ses_owned", { fresh: true, notifyOnError: false })
  earlier.resolve([ask("per_old"), ask("per_live")])
  expect(await pending).toBe(true)
  expect(await receipt).toBe(true)
  expect(ctx.calls()).toBe(2)
  expect(ctx.state.requests).toEqual([ask("per_live")])
})

test("an acknowledged question is retired without waiting for a stream event", async () => {
  const ctx = setup(async () => [ask("per_live")], "question")
  const snapshot = ctx.owner.watchSnapshot()
  ctx.owner.retire("ses_owned", "per_old")
  expect(ctx.state.requests).toEqual([ask("per_live")])
  expect(snapshot.isCurrent("ses_owned")).toBe(false)
  expect(snapshot.isCurrent("ses_other")).toBe(true)
  expect(ctx.calls()).toBe(0)
  snapshot.release()
})

test("a buffered terminal event rechecks a newer question after the previous read settles", async () => {
  const old = Promise.withResolvers<ReturnType<typeof ask>[]>()
  let calls = 0
  const ctx = setup(() => ++calls === 1 ? old.promise : Promise.resolve([]), "question")
  const complete = ctx.owner.refresh("ses_owned")
  ctx.set("requests", [ask("que_new")])
  ctx.owner.observe({ type: "question.asked", properties: { sessionID: "ses_owned", id: "que_new" } })
  ctx.owner.observe({ type: paused.type, current: paused })
  old.resolve([])
  await complete
  expect(calls).toBe(2)
  expect(ctx.state.requests).toEqual([])
})

test("cancelling a paused request rechecks even if the older list still contains the same question", async () => {
  const earlier = Promise.withResolvers<ReturnType<typeof ask>[]>()
  const started = Promise.withResolvers<void>()
  let calls = 0
  const ctx = setup(() => {
    if (++calls > 1) return Promise.resolve([])
    started.resolve()
    return earlier.promise
  }, "question")
  ctx.owner.observe({ type: paused.type, current: paused })
  await started.promise
  const complete = ctx.owner.refresh("ses_owned")
  ctx.owner.observe({
    type: "agent.run.state-changed",
    properties: { sessionID: "ses_owned", to: "cancelled" },
  })
  earlier.resolve([ask("per_old"), ask("per_live")])
  await complete
  expect(calls).toBe(2)
  expect(ctx.state.requests).toEqual([])
})

test("a restored page starts its own question read while the previous page's read is still pending", async () => {
  const page = new EventTarget()
  const lifetime = createRequestLifetime(page)
  const earlier = Promise.withResolvers<ReturnType<typeof ask>[]>()
  const started = Promise.withResolvers<void>()
  let requests = [ask("que_waiting")]
  let calls = 0
  const owner = createPendingRequestRetirement("question", {
    get: () => requests,
    set: (_id, value) => {
      requests = value
    },
    capture: lifetime.capture,
    read: () => {
      if (++calls > 1) return Promise.resolve([])
      started.resolve()
      return earlier.promise
    },
    onError: (error) => {
      throw error
    },
  })
  try {
    const before = owner.refresh("ses_owned")
    await started.promise
    page.dispatchEvent(new Event("pagehide"))
    page.dispatchEvent(new Event("pageshow"))
    owner.observe({ type: failed.type, current: failed })
    const restored = owner.refresh("ses_owned")
    earlier.resolve([ask("que_waiting")])
    await Promise.all([before, restored])
    expect(before).not.toBe(restored)
    expect(calls).toBe(2)
    expect(requests).toEqual([])
  } finally {
    owner.dispose()
    lifetime.dispose()
  }
})

test("a stopped task prunes only vanished asks, coalesces terminal events and leaves live L3 requests/draft/rules intact", async () => {
  const response = Promise.withResolvers<ReturnType<typeof ask>[]>()
  const ctx = setup(() => response.promise)
  ctx.owner.observe({ type: failed.type, current: failed })
  ctx.owner.observe({ type: paused.type, current: paused })
  const done = ctx.owner.refresh("ses_owned")
  response.resolve([ask("per_live")])
  await done
  expect(ctx.calls()).toBe(1)
  expect(ctx.state.requests).toEqual([ask("per_live")])
  expect(ctx.state.draft).toBe("retained draft")
  expect(ctx.state.savedRules).toEqual([])
})

test("new and updated Asked events outrank an older empty GET", async () => {
  const response = Promise.withResolvers<ReturnType<typeof ask>[]>()
  const ctx = setup(() => response.promise),
    done = ctx.owner.refresh("ses_owned")
  ctx.set("requests", [ask("per_old"), ask("per_live"), ask("per_new")])
  ctx.owner.observe({ type: "permission.asked", properties: { id: "per_live", sessionID: "ses_owned" } })
  ctx.owner.observe({
    type: "permission.v2.asked",
    current: { type: "permission.v2.asked", data: { id: "per_new", sessionID: "ses_owned" } },
  })
  response.resolve([])
  await done
  expect(ctx.state.requests).toEqual([ask("per_live"), ask("per_new")])
})

test("a replied request is never resurrected by the earlier GET", async () => {
  const response = Promise.withResolvers<ReturnType<typeof ask>[]>()
  const ctx = setup(() => response.promise),
    done = ctx.owner.refresh("ses_owned")
  ctx.set("requests", [])
  ctx.owner.observe({ type: "permission.replied", properties: { requestID: "per_old", sessionID: "ses_owned" } })
  response.resolve([ask("per_old")])
  await done
  expect(ctx.state.requests).toEqual([])
  expect(ctx.writes()).toBe(0)
})

test("A-B-A source retirement blocks a late read and preserves its replacement's pending identity", async () => {
  const a = Promise.withResolvers<ReturnType<typeof ask>[]>(),
    b = Promise.withResolvers<ReturnType<typeof ask>[]>()
  let turn = 0
  const ctx = setup(() => (++turn === 1 ? a.promise : b.promise)),
    old = ctx.owner.refresh("ses_owned")
  await Promise.resolve()
  ctx.owner.observe({
    type: "session.next.moved",
    current: { type: "session.next.moved", data: { sessionID: "ses_owned" } },
  })
  const replacement = ctx.owner.refresh("ses_owned")
  a.resolve([])
  await old
  expect(ctx.state.requests).toHaveLength(2)
  expect(ctx.owner.refresh("ses_owned")).toBe(replacement)
  b.resolve([ask("per_live")])
  await replacement
  expect(ctx.state.requests).toEqual([ask("per_live")])
})

test("an unavailable GET keeps asks visible, offers explicit retry and never interprets403 as an empty list", async () => {
  let denied = true
  const error = new ClientError("UnexpectedStatus", { cause: { status: 403 } })
  const ctx = setup(async () => {
    if (denied) throw error
    return []
  })
  await ctx.owner.refresh("ses_owned")
  expect(ctx.calls()).toBe(1)
  expect(ctx.state.requests).toHaveLength(2)
  expect(ctx.notices).toHaveLength(1)
  denied = false
  ctx.notices[0].retry()
  await ctx.owner.refresh("ses_owned")
  expect(ctx.calls()).toBe(2)
  expect(ctx.state.requests).toEqual([])
})

test("a failed read's old retry cannot dispatch after delete or move back to the same ID", async () => {
  const ctx = setup(async () => {
    throw new Error("unavailable")
  })
  await ctx.owner.refresh("ses_owned")
  expect(ctx.notices).toHaveLength(1)
  ctx.owner.observe({ type: "session.deleted", properties: { info: { id: "ses_owned" } } })
  ctx.notices[0].retry()
  await Promise.resolve()
  expect(ctx.calls()).toBe(1)
})

test("page retirement during transport backoff prevents another GET and any error notice", async () => {
  const started = Promise.withResolvers<void>()
  const ctx = setup(async () => {
    started.resolve()
    throw new ClientError("Transport", { cause: new TypeError("Failed to fetch") })
  })
  const done = ctx.owner.refresh("ses_owned")
  await started.promise
  ctx.retire()
  await done
  expect(ctx.calls()).toBe(1)
  expect(ctx.writes()).toBe(0)
  expect(ctx.notices).toEqual([])
})

test("malformed success responses keep the existing asks rather than pruning them", async () => {
  const ctx = setup(async () => ({ data: [] }) as unknown as ReturnType<typeof ask>[])
  await ctx.owner.refresh("ses_owned")
  expect(ctx.writes()).toBe(0)
  expect(ctx.state.requests).toHaveLength(2)
  expect(ctx.notices).toHaveLength(1)
})

test("ordinary streaming/completion without a retired ask adds no polling; disposal blocks deferred first dispatch", async () => {
  const ctx = setup(async () => [])
  ctx.owner.observe({
    type: "session.next.text.delta",
    current: { type: "session.next.text.delta", data: { sessionID: "ses_owned" } },
  })
  ctx.owner.observe({
    type: "session.next.step.ended",
    current: { type: "session.next.step.ended", data: { sessionID: "ses_owned", finish: "stop" } },
  })
  expect(ctx.calls()).toBe(0)
  const done = ctx.owner.refresh("ses_owned")
  ctx.owner.dispose()
  await done
  expect(ctx.calls()).toBe(0)
  expect(ctx.writes()).toBe(0)
})

test("a settled run with no cached approval adds no GET", async () => {
  const ctx = setup(async () => [])
  ctx.set("requests", [])
  ctx.owner.observe({ type: paused.type, current: paused })
  await ctx.owner.refresh("ses_owned")
  expect(ctx.calls()).toBe(0)
  expect(ctx.writes()).toBe(0)
})
