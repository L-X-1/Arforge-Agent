import { describe, expect, test } from "bun:test"
import { Mcp } from "@arforge-ai/schema/mcp"
import { Schema } from "effect"

const revision = "a".repeat(64)
const key = "b".repeat(64)

describe("MCP Tasks public contract", () => {
  test("encodes only a bounded owner-facing task projection", () => {
    const view = {
      actionID: "act_fixture",
      sessionID: "ses_fixture",
      server: "fixture",
      tool: "review",
      state: "input_required" as const,
      observedAt: 1000,
      revision,
      canStop: true,
      inputRequests: [
        {
          key,
          message: "请完成核对。\n<literal>",
          fields: [
            { key: "姓名", label: "标记", required: true, kind: "text" as const, min: 1, max: 50 },
            { key: "result", label: "状态", required: true, kind: "choice" as const, choices: ["通过", "跳过"] },
          ],
        },
      ],
    }
    const provider = { ...view, taskId: "provider-private", result: { text: "provider internal" } }
    expect(Schema.encodeSync(Mcp.TaskView)(provider)).toEqual(view)
    expect(() => Schema.decodeUnknownSync(Mcp.TaskView)({ ...view, actionID: "provider-private" })).toThrow()
    expect(() =>
      Schema.decodeUnknownSync(Mcp.TaskInputField)({ ...view.inputRequests[0].fields[0], max: 2049 }),
    ).toThrow()
    expect(() =>
      Schema.decodeUnknownSync(Mcp.TaskInputField)({ ...view.inputRequests[0].fields[1], choices: [] }),
    ).toThrow()
    expect(() =>
      Schema.decodeUnknownSync(Mcp.TaskInputRequest)({ ...view.inputRequests[0], message: "a".repeat(1025) }),
    ).toThrow()
  })

  test("validates client commands and bounds all submitted field values", () => {
    const decode = Schema.decodeUnknownSync(Mcp.TaskInputCommand)
    const command = { revision, key, decision: "accept" as const, values: { name: "确认", approved: true, count: 2 } }
    expect(decode(command)).toEqual(command)
    expect(decode({ revision, key, decision: "decline" })).toEqual({ revision, key, decision: "decline" })
    expect(() => decode({ ...command, revision: "stale" })).toThrow()
    expect(() => decode({ ...command, key: "provider-private" })).toThrow()
    expect(() => decode({ ...command, decision: "unknown" })).toThrow()
    expect(() => decode({ ...command, values: { name: "a".repeat(2049) } })).toThrow()
    expect(() => decode({ ...command, values: { count: Infinity } })).toThrow()
    expect(() =>
      decode({
        ...command,
        values: Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`k${index}`, index])),
      }),
    ).toThrow()
    expect(Schema.decodeUnknownSync(Mcp.TaskStopCommand)({ revision })).toEqual({ revision })
  })
})
