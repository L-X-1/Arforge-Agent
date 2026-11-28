import { describe, expect } from "bun:test"
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Scope } from "effect"
import { LayerNode } from "@arforge-ai/core/effect/layer-node"
import { AppNodeBuilder } from "@arforge-ai/core/effect/app-node-builder"
import { EventV2 } from "@arforge-ai/core/event"
import { QuestionV2 } from "@arforge-ai/core/question"
import { SessionV2 } from "@arforge-ai/core/session"
import { testEffect } from "./lib/effect"

const questions = AppNodeBuilder.build(LayerNode.group([EventV2.node, QuestionV2.node]))
const it = testEffect(questions)

const sessionID = SessionV2.ID.make("ses_question_test")
const question: QuestionV2.Info = {
  question: "Which option?",
  header: "Option",
  options: [{ label: "One", description: "First option" }],
}

const waitForAsk = Effect.fn("QuestionV2Test.waitForAsk")(function* (
  service: QuestionV2.Interface,
  input: QuestionV2.AskInput,
) {
  const events = yield* EventV2.Service
  const asked = yield* Deferred.make<QuestionV2.Request>()
  const unsubscribe = yield* events.listen((event) =>
    event.type === QuestionV2.Event.Asked.type
      ? Deferred.succeed(asked, event.data as QuestionV2.Request).pipe(Effect.asVoid)
      : Effect.void,
  )
  yield* Effect.addFinalizer(() => unsubscribe)
  const fiber = yield* service.ask(input).pipe(Effect.forkScoped)
  return { fiber, request: yield* Deferred.await(asked) }
})

describe("QuestionV2", () => {
  it.effect("publishes lifecycle events and settles a pending reply", () =>
    Effect.gen(function* () {
      const service = yield* QuestionV2.Service
      const events = yield* EventV2.Service
      const published: EventV2.Payload[] = []
      const unsubscribe = yield* events.listen((event) =>
        Effect.sync(() => {
          if (event.type.startsWith("question.v2.")) published.push(event)
        }),
      )
      yield* Effect.addFinalizer(() => unsubscribe)
      const { fiber, request } = yield* waitForAsk(service, { sessionID, questions: [question] })

      expect(request.id).toMatch(/^que_/)
      expect(yield* service.list()).toEqual([request])
      yield* service.reply({ requestID: request.id, answers: [["One"]] })

      expect(yield* Fiber.join(fiber)).toEqual([["One"]])
      expect(yield* service.list()).toEqual([])
      expect(published.map((event) => [event.type, event.data])).toEqual([
        [QuestionV2.Event.Asked.type, request],
        [QuestionV2.Event.Replied.type, { sessionID, requestID: request.id, answers: [["One"]] }],
      ])
    }),
  )

  it.effect("publishes rejection, fails the ask, and rejects unknown IDs", () =>
    Effect.gen(function* () {
      const service = yield* QuestionV2.Service
      const events = yield* EventV2.Service
      const published: EventV2.Payload[] = []
      const unsubscribe = yield* events.listen((event) =>
        Effect.sync(() => {
          if (event.type === QuestionV2.Event.Rejected.type) published.push(event)
        }),
      )
      yield* Effect.addFinalizer(() => unsubscribe)
      const { fiber, request } = yield* waitForAsk(service, { sessionID, questions: [question] })

      yield* service.reject(request.id)
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect(exit.cause.toString()).toContain("QuestionV2.RejectedError")
      expect(published.map((event) => event.data)).toEqual([{ sessionID, requestID: request.id }])

      const unknown = QuestionV2.ID.ascending("que_unknown")
      expect(yield* service.reply({ requestID: unknown, answers: [] }).pipe(Effect.flip)).toEqual(
        new QuestionV2.NotFoundError({ requestID: unknown }),
      )
      expect(yield* service.reject(unknown).pipe(Effect.flip)).toEqual(
        new QuestionV2.NotFoundError({ requestID: unknown }),
      )
    }),
  )

  for (const first of ["reply", "reject"] as const) {
    it.effect(`allows only the first ${first} while its question event is publishing`, () =>
      Effect.gen(function* () {
        const service = yield* QuestionV2.Service
        const events = yield* EventV2.Service
        const publishing = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const recorded: string[] = []
        const unsubscribe = yield* events.listen((event) =>
          Effect.gen(function* () {
            if (event.type !== QuestionV2.Event.Replied.type && event.type !== QuestionV2.Event.Rejected.type) return
            recorded.push(event.type)
            if (yield* Deferred.succeed(publishing, undefined)) yield* Deferred.await(release)
          }),
        )
        yield* Effect.addFinalizer(() => unsubscribe)
        const { request, fiber } = yield* waitForAsk(service, { sessionID, questions: [question] })
        const reply = service.reply({ requestID: request.id, answers: [["One"]] })
        const reject = service.reject(request.id)
        const previous = yield* (first === "reply" ? reply : reject).pipe(Effect.forkScoped)
        const outcome = { onFailure: (error: QuestionV2.NotFoundError) => error, onSuccess: () => undefined }
        const observed = yield* Effect.gen(function* () {
          yield* Deferred.await(publishing)
          return yield* Effect.all([Effect.match(reply, outcome), Effect.match(reject, outcome)], {
            concurrency: "unbounded",
          })
        }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
        yield* Fiber.join(previous)
        const result = yield* Fiber.join(fiber).pipe(
          Effect.match({ onFailure: (error) => error, onSuccess: (answers) => answers }),
        )

        expect(recorded).toEqual([first === "reply" ? QuestionV2.Event.Replied.type : QuestionV2.Event.Rejected.type])
        const missing = new QuestionV2.NotFoundError({ requestID: request.id })
        expect(observed).toEqual([missing, missing])
        if (first === "reply") expect(result).toEqual([["One"]])
        else expect(result).toEqual(new QuestionV2.RejectedError())
        expect(yield* service.list()).toEqual([])
      }),
    )
  }

  it.effect("delivers the accepted answer to remaining listeners if one listener fails", () =>
    Effect.gen(function* () {
      const service = yield* QuestionV2.Service
      const events = yield* EventV2.Service
      const { fiber, request } = yield* waitForAsk(service, { sessionID, questions: [question] })
      const before: unknown[] = []
      const after: unknown[] = []
      const record = (list: unknown[]) =>
        events.listen((event) =>
          Effect.sync(() => {
            if (event.type === QuestionV2.Event.Replied.type) list.push(event.data)
          }),
        )
      const unsubscribeBefore = yield* record(before)
      const unsubscribeBroken = yield* events.listen((event) =>
        event.type === QuestionV2.Event.Replied.type ? Effect.die("Question listener failed") : Effect.void,
      )
      const unsubscribeAfter = yield* record(after)
      yield* Effect.addFinalizer(() => Effect.all([unsubscribeBefore, unsubscribeBroken, unsubscribeAfter]))

      yield* service.reply({ requestID: request.id, answers: [["First"]] })
      expect(yield* Fiber.join(fiber)).toEqual([["First"]])
      const event = { sessionID, requestID: request.id, answers: [["First"]] }
      expect(before).toEqual([event])
      expect(after).toEqual([event])
      const retry = service.reply({ requestID: request.id, answers: [["Second"]] })
      expect(yield* Effect.flip(retry)).toEqual(new QuestionV2.NotFoundError({ requestID: request.id }))
      expect(yield* service.list()).toEqual([])
    }),
  )

  for (const retirement of ["the location closes", "the ask is interrupted"] as const) {
    it.effect(`returns not found if ${retirement} while an answer is publishing`, () =>
      Effect.gen(function* () {
        const scope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
        const isolated = yield* Layer.buildWithScope(Layer.fresh(questions), scope)
        const service = Context.get(isolated, QuestionV2.Service)
        const events = Context.get(isolated, EventV2.Service)
        const { request, fiber } = yield* waitForAsk(service, { sessionID, questions: [question] }).pipe(
          Effect.provideService(EventV2.Service, events),
        )
        const publishing = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const unsubscribe = yield* events.listen((event) =>
          event.type === QuestionV2.Event.Replied.type
            ? Deferred.succeed(publishing, undefined).pipe(Effect.andThen(Deferred.await(release)))
            : Effect.void,
        )
        yield* Effect.addFinalizer(() => unsubscribe)
        const answer = service.reply({ requestID: request.id, answers: [["One"]] })
        const replying = yield* answer.pipe(Effect.forkScoped)
        yield* Deferred.await(publishing).pipe(
          Effect.andThen(retirement === "the location closes" ? Scope.close(scope, Exit.void) : Fiber.interrupt(fiber)),
          Effect.ensuring(Deferred.succeed(release, undefined)),
        )

        if (retirement === "the location closes") {
          expect(yield* Effect.flip(Fiber.join(fiber))).toEqual(new QuestionV2.RejectedError())
        } else {
          const interrupted = yield* Fiber.await(fiber)
          expect(Exit.isFailure(interrupted) && Cause.hasInterrupts(interrupted.cause)).toBe(true)
        }
        const outcome = yield* Fiber.join(replying).pipe(
          Effect.match({ onFailure: (error) => error, onSuccess: () => undefined }),
        )
        expect(outcome).toEqual(new QuestionV2.NotFoundError({ requestID: request.id }))
        expect(yield* service.list()).toEqual([])
      }),
    )
  }

  it.effect("isolates pending requests by location-layer instance and rejects them on finalization", () =>
    Effect.gen(function* () {
      const firstScope = yield* Scope.make()
      const secondScope = yield* Scope.make()
      const first = Context.get(yield* Layer.buildWithScope(Layer.fresh(questions), firstScope), QuestionV2.Service)
      const second = Context.get(yield* Layer.buildWithScope(Layer.fresh(questions), secondScope), QuestionV2.Service)
      const fiber = yield* first.ask({ sessionID, questions: [question] }).pipe(Effect.forkScoped)
      yield* Effect.yieldNow
      const request = (yield* first.list())[0]!

      expect(yield* second.list()).toEqual([])
      expect(yield* second.reply({ requestID: request.id, answers: [["One"]] }).pipe(Effect.flip)).toEqual(
        new QuestionV2.NotFoundError({ requestID: request.id }),
      )

      yield* Scope.close(firstScope, Exit.void)
      const exit = yield* Fiber.await(fiber)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) expect(exit.cause.toString()).toContain("QuestionV2.RejectedError")
      yield* Scope.close(secondScope, Exit.void)
    }),
  )
})
