import { afterEach, describe, expect } from "bun:test"
import { Effect, Option, Queue, Schema, Stream } from "effect"
import { Sse } from "effect/unstable/encoding"
import { EventPaths } from "../../src/server/routes/instance/httpapi/groups/event"
import { InstancePaths } from "../../src/server/routes/instance/httpapi/groups/instance"
import { disposeMiddleware } from "../../src/server/routes/instance/httpapi/lifecycle"
import { resetDatabase } from "../fixture/db"
import { TestInstance } from "../fixture/fixture"
import { awaitWithTimeout, testEffect } from "../lib/effect"
import { makeHttpApiLayer, requestInDirectory } from "./httpapi-layer"

const EventData = Schema.Struct({
  id: Schema.optional(Schema.String),
  type: Schema.String,
  properties: Schema.Record(Schema.String, Schema.Any),
})

const readEvent = <E>(reader: Queue.Dequeue<typeof EventData.Type, E>) =>
  awaitWithTimeout(Queue.take(reader), "timed out waiting for event")

const openEventStream = (directory: string) =>
  Effect.gen(function* () {
    const response = yield* requestInDirectory(EventPaths.event, directory)
    const reader = yield* response.stream.pipe(
      Stream.decodeText(),
      Stream.pipeThroughChannel(Sse.decodeDataSchema(EventData)),
      Stream.map(({ data }) => data),
      Stream.toQueue({ capacity: "unbounded" }),
    )
    // End the stream through the production instance lifecycle while its reader
    // and HTTP server are still live. Bun's node:http shim can omit
    // ServerResponse.close on socket abort, which leaves the request fiber open.
    yield* Effect.addFinalizer(() =>
      awaitWithTimeout(
        Effect.gen(function* () {
          const disposed = yield* requestInDirectory(InstancePaths.dispose, directory, { method: "POST" })
          expect(disposed.status).toBe(200)
          expect(yield* disposed.json).toBe(true)
          const last = yield* Stream.fromQueue(reader).pipe(Stream.runLast)
          expect(Option.getOrUndefined(last)).toMatchObject({ type: "server.instance.disposed" })
        }).pipe(Effect.interruptible),
        "timed out waiting for the instance disposal event and stream EOF",
      ).pipe(Effect.orDie),
    )
    return { response, reader }
  })

afterEach(resetDatabase)

// These requests exercise a directory-scoped stream, so the fixture needs no
// Git repository and its asynchronous branch discovery.
const it = testEffect(makeHttpApiLayer(disposeMiddleware), {
  config: { formatter: false, lsp: false },
})

describe("event HttpApi", () => {
  it.instance(
    "serves event stream",
    () =>
      Effect.gen(function* () {
        const { directory } = yield* TestInstance
        const { response, reader } = yield* openEventStream(directory)

        expect(response.status).toBe(200)
        expect(response.headers["content-type"]).toContain("text/event-stream")
        expect(response.headers["cache-control"]).toBe("no-cache, no-transform")
        expect(response.headers["x-accel-buffering"]).toBe("no")
        expect(response.headers["x-content-type-options"]).toBe("nosniff")
        expect(yield* readEvent(reader)).toMatchObject({ type: "server.connected", properties: {} })
      }),
  )

  it.instance(
    "keeps the event stream open after the initial event",
    () =>
      Effect.gen(function* () {
        const { directory } = yield* TestInstance
        const { reader } = yield* openEventStream(directory)
        expect(yield* readEvent(reader)).toMatchObject({ type: "server.connected", properties: {} })

        // A clean EOF or stream failure rejects Queue.take promptly.
        const status = yield* Queue.take(reader).pipe(
          Effect.as("event" as const),
          Effect.timeoutOrElse({ duration: "250 millis", orElse: () => Effect.succeed("open" as const) }),
        )
        expect(status).toBe("open")
      }),
  )

  it.instance(
    "delivers instance events after the initial event",
    () =>
      Effect.gen(function* () {
        const { directory } = yield* TestInstance
        const { reader } = yield* openEventStream(directory)
        expect(yield* readEvent(reader)).toMatchObject({ type: "server.connected", properties: {} })

        const created = yield* requestInDirectory("/session", directory, { method: "POST" })
        expect(created.status).toBe(200)
        expect(yield* readEvent(reader)).toMatchObject({ type: "session.created" })
      }),
  )
})
