import { describe, expect, test } from "bun:test"
import type { SessionMessageInfo } from "@arforge-ai/client/promise"
import type { AssistantMessage, Message, Part, SessionStatus } from "@arforge-ai/sdk/v2"
import { normalizeSessionMessages } from "@/utils/session-message"
import { buildExecutionTrace, executionElapsedSeconds } from "./execution-trace-model"
import { projectRunHistory, type SessionHistoryEvent } from "./execution-run-history-model"

const sessionID = "ses_elapsed"
const start = 1794585589369
const completed = 1794585592547
const user: Message = {
  id: "user",
  sessionID,
  role: "user",
  time: { created: start },
  agent: "build",
  model: { providerID: "fixture", modelID: "model" },
}
const assistant: AssistantMessage = {
  id: "assistant",
  sessionID,
  role: "assistant",
  parentID: user.id,
  time: { created: 1794585591655, completed },
  finish: "stop",
  mode: "build",
  agent: "build",
  modelID: "model",
  providerID: "fixture",
  path: { cwd: "/owned", root: "/owned" },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
}
const answer: Part = { id: "answer", sessionID, messageID: assistant.id, type: "text", text: "Done" }
function trace(
  messages: Message[] = [user, assistant],
  status: SessionStatus = { type: "idle" },
  parts: Part[] = [answer],
) {
  return buildExecutionTrace({ messages, status, parts: (id) => parts.filter((part) => part.messageID === id) })
}

describe("canonical execution turn timing", () => {
  test("includes admission and final answer time from the actual normalized message structure", () => {
    const source: SessionMessageInfo[] = [
      { id: user.id, type: "user", text: "Inspect", time: { created: start } },
      {
        id: assistant.id,
        type: "assistant",
        agent: "build",
        model: { providerID: "fixture", id: "model" },
        time: assistant.time,
        finish: "stop",
        content: [
          { type: "reasoning", text: "Thinking", time: { created: 1794585591664, completed: 1794585591862 } },
          { type: "text", text: "Done" },
        ],
      },
    ]
    const normalized = normalizeSessionMessages(sessionID, source)
    const result = buildExecutionTrace({
      messages: normalized.messages,
      parts: (id) => normalized.parts.get(id) ?? [],
      status: { type: "idle" },
    })
    expect(result).toMatchObject({ startedAt: start, endedAt: completed, phase: "completed" })
    expect(executionElapsedSeconds(result, completed + 60000)).toBe(3)
    expect(result.steps).toMatchObject([
      { startedAt: 1794585591664, endedAt: 1794585591862 },
      { startedAt: undefined, endedAt: undefined },
    ])
  })

  test("uses the latest user's assistants only, even when an earlier turn finishes later", () => {
    const oldUser = { ...user, id: "old-user", time: { created: start - 60000 } }
    const oldAssistant = {
      ...assistant,
      id: "old-assistant",
      parentID: oldUser.id,
      time: { created: start - 50000, completed: completed + 100000 },
    }
    expect(trace([oldUser, user, assistant, oldAssistant])).toMatchObject({
      userMessageID: user.id,
      startedAt: start,
      endedAt: completed,
    })
  })

  test("covers every assistant of one turn and preserves individual tool times", () => {
    const intermediate = {
      ...assistant,
      id: "intermediate",
      time: { created: start + 100, completed: start + 1500 },
      finish: "tool-calls",
    }
    const tool: Part = {
      id: "tool",
      type: "tool",
      sessionID,
      messageID: intermediate.id,
      callID: "call",
      tool: "read",
      state: {
        status: "completed",
        input: { path: "file" },
        title: "read",
        output: "data",
        metadata: {},
        time: { start: start + 500, end: start + 1000 },
      },
    }
    const result = trace([user, intermediate, assistant], { type: "idle" }, [tool, answer])
    expect(result).toMatchObject({ startedAt: start, endedAt: completed })
    expect(result.steps[0]).toMatchObject({ startedAt: start + 500, endedAt: start + 1000 })
  })

  test.each(["error", "abort"])("uses recorded assistant completion for %s without part timestamps", (kind) => {
    const failed: AssistantMessage = {
      ...assistant,
      finish: undefined,
      error:
        kind === "abort"
          ? { name: "MessageAbortedError", data: { message: "Interrupted" } }
          : { name: "UnknownError", data: { message: "Failed" } },
    }
    expect(trace([user, failed], { type: "idle" }, [])).toMatchObject({
      startedAt: start,
      endedAt: completed,
      phase: kind === "abort" ? "interrupted" : "failed",
    })
  })

  test("keeps the original start before first token, during approval/retry and after settling", () => {
    const active = { ...assistant, time: { created: assistant.time.created }, finish: undefined }
    const first = trace([user], { type: "busy" }, [])
    const streamed = trace([user, active], { type: "busy" }, [{ ...answer, time: { start: start + 2500 } }])
    const waiting = { ...streamed, status: "idle" as const, phase: "approval" as const }
    const retry = trace([user, active], { type: "retry", attempt: 1, message: "Retry", next: completed + 1000 })
    for (const live of [first, streamed, waiting, retry]) {
      expect(live.startedAt).toBe(start)
      expect(live.endedAt).toBeUndefined()
      expect(executionElapsedSeconds(live, start + 3000)).toBe(3)
    }
    const settled = trace()
    expect(executionElapsedSeconds(settled, completed)).toBe(3)
    expect(executionElapsedSeconds(settled, completed + 60000)).toBe(3)
  })

  test("does not fabricate completion from finished parts, a tool-calls intermediate or partial assistant receipts", () => {
    const timedAnswer = { ...answer, time: { start: start + 2400, end: start + 2800 } }
    const partials: AssistantMessage[] = [
      { ...assistant, time: { created: assistant.time.created } },
      { ...assistant, finish: undefined },
      { ...assistant, finish: "tool-calls" },
      {
        ...assistant,
        finish: undefined,
        time: { created: assistant.time.created },
        error: { name: "MessageAbortedError", data: { message: "Interrupted" } },
      },
      {
        ...assistant,
        finish: undefined,
        time: { created: assistant.time.created },
        error: { name: "UnknownError", data: { message: "Failed" } },
      },
    ]
    for (const partial of partials) {
      const settled = trace([user, partial], { type: "idle" }, [timedAnswer])
      expect(settled.endedAt).toBeUndefined()
      expect(executionElapsedSeconds(settled, completed + 60000)).toBeUndefined()
    }
    const missingPrior = { ...assistant, id: "partial-prior", finish: "tool-calls", time: { created: start + 100 } }
    expect(trace([user, missingPrior, assistant]).endedAt).toBeUndefined()
    expect(trace([user]).endedAt).toBeUndefined()
  })

  test("rejects negative, missing, non-finite and reversed canonical timestamps", () => {
    for (const value of [-1, NaN, Infinity, -Infinity]) {
      const invalidStart = trace([{ ...user, time: { created: value } }, assistant])
      expect(invalidStart.startedAt).toBeUndefined()
      expect(executionElapsedSeconds(invalidStart, completed)).toBeUndefined()
      expect(trace([user, { ...assistant, time: { created: value, completed } }]).endedAt).toBeUndefined()
      expect(
        trace([user, { ...assistant, time: { created: assistant.time.created, completed: value } }]).endedAt,
      ).toBeUndefined()
      expect(executionElapsedSeconds(trace([user], { type: "busy" }), value)).toBeUndefined()
    }
    for (const time of [
      { created: start - 1, completed },
      { created: assistant.time.created, completed: start + 1 },
      { created: assistant.time.created },
    ])
      expect(trace([user, { ...assistant, time }]).endedAt).toBeUndefined()
    expect(executionElapsedSeconds({ ...trace(), startedAt: undefined }, completed)).toBeUndefined()
    expect(executionElapsedSeconds(trace([user], { type: "busy" }), start - 1)).toBeUndefined()
    expect(executionElapsedSeconds({ ...trace(), startedAt: 0, endedAt: 0 }, completed)).toBe(0)
  })

  test("history uses the original turn boundaries for completed and failed runs", () => {
    const events: SessionHistoryEvent[] = []
    for (const [index, failure] of [undefined, "failed"].entries()) {
      const seq = index * 3 + 1,
        at = start + index * 60000,
        id = `history-assistant-${index}`
      const base = (offset: number) => ({
        id: `event-${seq + offset}`,
        durable: { aggregateID: sessionID, seq: seq + offset, version: 1 },
        location: { directory: "/owned" },
      })
      events.push(
        {
          ...base(0),
          type: "session.next.prompted",
          data: {
            sessionID,
            timestamp: at,
            messageID: `history-user-${index}`,
            prompt: { text: "Inspect" },
            delivery: "steer",
          },
        },
        {
          ...base(1),
          type: "session.next.step.started",
          data: {
            sessionID,
            timestamp: at + 2000,
            assistantMessageID: id,
            runID: `run-${index}`,
            agent: "build",
            model: { providerID: "fixture", id: "model" },
          },
        },
        failure
          ? {
              ...base(2),
              type: "session.next.step.failed",
              data: {
                sessionID,
                timestamp: at + 3178,
                assistantMessageID: id,
                error: { type: "unknown", message: failure },
              },
            }
          : {
              ...base(2),
              type: "session.next.step.ended",
              data: {
                sessionID,
                timestamp: at + 3178,
                assistantMessageID: id,
                finish: "stop",
                cost: 0,
                tokens: assistant.tokens,
              },
            },
      )
    }
    const history = projectRunHistory(sessionID, events, [])
    for (let index = 0; index < 2; index++) {
      const recorded = history.traces(`run-${index}`)[0]
      expect(recorded.startedAt).toBe(start + index * 60000)
      expect(recorded.endedAt).toBe(start + index * 60000 + 3178)
      expect(executionElapsedSeconds(recorded, start + 1000000)).toBe(3)
    }
    const partial = projectRunHistory(sessionID, events.slice(0, -1), []).traces("run-1")[0]
    expect(partial.endedAt).toBeUndefined()
    expect(executionElapsedSeconds(partial, start + 1000000)).toBeUndefined()
  })
})
