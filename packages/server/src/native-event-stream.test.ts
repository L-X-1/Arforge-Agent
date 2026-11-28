import { expect, test } from "bun:test"
import { DateTime, Deferred, Effect, Exit, Fiber, Stream } from "effect"
import { EventV2 } from "@arforge-ai/core/event"
import { Database } from "@arforge-ai/core/database/database"
import { AgentRuntime } from "@arforge-ai/schema/agent-runtime"
import { McpEvent } from "@arforge-ai/schema/mcp-event"
import { Project } from "@arforge-ai/schema/project"
import { AbsolutePath } from "@arforge-ai/schema/schema"
import { nativeEventStream } from "./native-event-stream"

test("native stream survives compatibility lifecycle events and delivers the later scoped error", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const ready = yield* Deferred.make<void>()
    let listener: Parameters<EventV2.Interface["listen"]>[0] | undefined
    let released = false
    const events = { listen: (next: NonNullable<typeof listener>) => Effect.gen(function* () {
      listener = next
      yield* Deferred.succeed(ready, undefined)
      return Effect.sync(() => { released = true; listener = undefined })
    }) }
    const collected = yield* nativeEventStream(events, undefined, 1).pipe(Stream.take(2), Stream.runCollect, Effect.forkScoped)
    yield* Deferred.await(ready)
    for (let index = 0; index < 300; index++) {
      yield* listener!({ id: EventV2.ID.create(), type: "session.idle", data: { sessionID: "ses_native_fixture" } })
    }
    const error = { id: EventV2.ID.create(), type: "session.error", location: { directory: AbsolutePath.make("C:/formal/native") },
      data: { sessionID: "ses_native_fixture", error: { name: "UnknownError", data: { message: "Formal compile failure" } } } }
    yield* listener!(error)
    const wire = Array.from(yield* Fiber.join(collected)).map((event) => JSON.parse(event.data))
    expect(wire.map((event) => event.type)).toEqual(["server.connected", "session.error"])
    expect(wire[1]).toEqual(error)
    expect(released).toBe(true)
  })))
})

test("native status follows the owning principal for a busy and idle Shell", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const ready = yield* Deferred.make<void>()
    let listener: Parameters<EventV2.Interface["listen"]>[0] | undefined
    const events = { listen: (next: NonNullable<typeof listener>) => Effect.gen(function* () {
      listener = next
      yield* Deferred.succeed(ready, undefined)
      return Effect.void
    }) }
    const principal = { tenantID: "ten_shell", userID: "usr_shell" }
    const collected = yield* nativeEventStream(events, principal, 2).pipe(Stream.take(3), Stream.runCollect, Effect.forkScoped)
    yield* Deferred.await(ready)
    const status = (type: "busy" | "idle") => ({
      id: EventV2.ID.create(),
      type: "session.status",
      location: { directory: AbsolutePath.make("C:/formal/native") },
      data: { sessionID: "ses_native_fixture", status: { type } },
    })
    yield* listener!(status("busy"))
    yield* Database.principalContext({ ...principal, userID: "usr_foreign" }, listener!(status("busy")))
    const busy = status("busy")
    const idle = status("idle")
    yield* Database.principalContext(principal, listener!(busy))
    yield* Database.principalContext(principal, listener!(idle))
    const wire = Array.from(yield* Fiber.join(collected)).map((event) => JSON.parse(event.data))
    expect(wire.slice(1)).toEqual([busy, idle])
  })))
})

test("local MCP completion invalidates status only on the owner's native stream", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const ready = yield* Deferred.make<void>()
    let listener: Parameters<EventV2.Interface["listen"]>[0] | undefined
    const events = { listen: (next: NonNullable<typeof listener>) => Effect.gen(function* () {
      listener = next
      yield* Deferred.succeed(ready, undefined)
      return Effect.void
    }) }
    const owner = { tenantID: "ten_mcp", userID: "usr_mcp" }
    const collected = yield* nativeEventStream(events, owner, 1).pipe(Stream.take(2), Stream.runCollect, Effect.forkScoped)
    yield* Deferred.await(ready)
    const event = {
      id: EventV2.ID.create(),
      type: McpEvent.StatusChanged.type,
      location: { directory: AbsolutePath.make("C:/formal/native") },
      data: { server: "private-mcp" },
    }
    yield* listener!(event)
    yield* Database.principalContext({ ...owner, userID: "usr_peer" }, listener!(event))
    yield* Database.principalContext({ ...owner, tenantID: "ten_other" }, listener!(event))
    const matching = { ...event, id: EventV2.ID.create() }
    yield* Database.principalContext(owner, listener!(matching))
    const wire = Array.from(yield* Fiber.join(collected)).map((item) => JSON.parse(item.data))
    expect(wire[1]).toEqual(matching)
  })))
})

test("declared native events still reject malformed payloads", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const ready = yield* Deferred.make<void>()
    let listener: Parameters<EventV2.Interface["listen"]>[0] | undefined
    const events = { listen: (next: NonNullable<typeof listener>) => Effect.gen(function* () {
      listener = next; yield* Deferred.succeed(ready, undefined)
      return Effect.void
    }) }
    const collected = yield* nativeEventStream(events).pipe(Stream.take(2), Stream.runCollect, Effect.forkScoped)
    yield* Deferred.await(ready)
    yield* listener!({ id: EventV2.ID.create(), type: "session.error", data: { sessionID: 42 } })
    const exit = yield* Fiber.await(collected)
    expect(Exit.isFailure(exit)).toBe(true)
  })))
})

test("project updates require a matching tenant and user before entering the queue", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const ready = yield* Deferred.make<void>()
    let listener: Parameters<EventV2.Interface["listen"]>[0] | undefined
    const events = { listen: (next: NonNullable<typeof listener>) => Effect.gen(function* () {
      listener = next
      yield* Deferred.succeed(ready, undefined)
      return Effect.void
    }) }
    const owner = { tenantID: "ten_owner", userID: "usr_owner" }
    const collected = yield* nativeEventStream(events, owner, 1).pipe(Stream.take(2), Stream.runCollect, Effect.forkScoped)
    yield* Deferred.await(ready)
    const update = {
      id: EventV2.ID.create(),
      type: Project.Event.Updated.type,
      data: { id: Project.ID.make("project-id"), worktree: "C:/project", sandboxes: [], time: { created: 1, updated: 2 } },
    }
    yield* listener!(update)
    yield* Database.principalContext({ ...owner, userID: "usr_foreign" }, listener!(update))
    yield* Database.principalContext({ ...owner, tenantID: "ten_foreign" }, listener!(update))
    const matching = { ...update, id: EventV2.ID.create() }
    yield* Database.principalContext(owner, listener!(matching))
    const wire = Array.from(yield* Fiber.join(collected)).map((event) => JSON.parse(event.data))
    expect(wire[1]).toEqual(matching)
  })))
})

test("a committed rewind receipt reaches only its owning principal", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const ready = yield* Deferred.make<void>()
    let listener: Parameters<EventV2.Interface["listen"]>[0] | undefined
    const events = { listen: (next: NonNullable<typeof listener>) => Effect.gen(function* () {
      listener = next
      yield* Deferred.succeed(ready, undefined)
      return Effect.void
    }) }
    const owner = { tenantID: "ten_owner", userID: "usr_owner" }
    const collected = yield* nativeEventStream(events, owner, 1).pipe(Stream.take(2), Stream.runCollect, Effect.forkScoped)
    yield* Deferred.await(ready)
    const event = {
      id: EventV2.ID.create(), type: "session.next.rewind.recorded",
      data: { sessionID: "ses_owned", timestamp: DateTime.makeUnsafe(1), receipt: {
        checkpoint: { id: "chk_owned", sessionID: "ses_owned", label: "Private checkpoint", sequence: 1, time: { created: DateTime.makeUnsafe(1) } },
        rewoundMessages: 1, lastSequence: 1, workspaceEffectsUnchanged: true,
      } },
    }
    yield* listener!(event)
    yield* Database.principalContext({ ...owner, tenantID: "ten_foreign" }, listener!(event))
    yield* Database.principalContext({ ...owner, userID: "usr_foreign" }, listener!(event))
    const matching = { ...event, id: EventV2.ID.create() }
    yield* Database.principalContext(owner, listener!(matching))
    const wire = Array.from(yield* Fiber.join(collected)).map((item) => JSON.parse(item.data))
    expect(wire[1]).toEqual({ ...matching, data: {
      ...matching.data, timestamp: 1,
      receipt: { ...matching.data.receipt, checkpoint: { ...matching.data.receipt.checkpoint, time: { created: 1 } } },
    } })
  })))
})

test("control approval notifications only reach their tenant and user", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const ready = yield* Deferred.make<void>()
    let listener: Parameters<EventV2.Interface["listen"]>[0] | undefined
    const events = { listen: (next: NonNullable<typeof listener>) => Effect.gen(function* () {
      listener = next
      yield* Deferred.succeed(ready, undefined)
      return Effect.void
    }) }
    const owner = { tenantID: "ten_approval", userID: "usr_approval" }
    const collected = yield* nativeEventStream(events, owner, 2).pipe(Stream.take(3), Stream.runCollect, Effect.forkScoped)
    yield* Deferred.await(ready)
    const subject = {
      type: "control-plane", id: "ctl_example", location: "/arforge/evolution", project: "global",
      actor: "user", principalRef: "prn_example", requestID: "cpr_example",
    }
    const asked = {
      id: EventV2.ID.create(), type: AgentRuntime.ControlEvent.Asked.type,
      data: { id: "per_example", subject, action: "evolution.proposal.create", resources: ["evolution:candidate"] },
    }
    const replied = {
      id: EventV2.ID.create(), type: AgentRuntime.ControlEvent.Replied.type,
      data: { subject, requestID: "per_example", reply: "once" },
    }
    for (const event of [asked, replied]) {
      yield* listener!({ ...event, id: EventV2.ID.create() })
      yield* Database.principalContext({ ...owner, tenantID: "ten_peer" }, listener!({ ...event, id: EventV2.ID.create() }))
      yield* Database.principalContext({ ...owner, userID: "usr_peer" }, listener!({ ...event, id: EventV2.ID.create() }))
      yield* Database.principalContext(owner, listener!(event))
    }
    const wire = Array.from(yield* Fiber.join(collected)).map((item) => JSON.parse(item.data))
    expect(wire.slice(1)).toEqual([asked, replied])
  })))
})
