import { describe, expect, test } from "bun:test"
import { defaults, generate } from "./variant"

describe("variant plugin", () => {
  test("retains official thinking levels for the legacy DeepSeek Flash ID", () => {
    const model = {
      id: "deepseek-v4-flash",
      api: {
        id: "deepseek-v4-flash",
        type: "aisdk",
        package: "@ai-sdk/openai-compatible",
      },
    }

    expect(defaults(model)).toEqual({
      thinking: { type: "enabled" },
      reasoning_effort: "high",
    })
    expect(generate(model)).toEqual([
      {
        id: "none",
        headers: {},
        body: { thinking: { type: "disabled" } },
      },
      {
        id: "low",
        headers: {},
        body: { thinking: { type: "enabled" }, reasoning_effort: "low" },
      },
      {
        id: "high",
        headers: {},
        body: { thinking: { type: "enabled" }, reasoning_effort: "high" },
      },
      {
        id: "max",
        headers: {},
        body: { thinking: { type: "enabled" }, reasoning_effort: "max" },
      },
    ])
  })
})
