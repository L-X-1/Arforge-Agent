import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { Mcp } from "@arforge-ai/schema/mcp"
import { taskInputForms, taskInputResponse } from "@/mcp/modern-task-control"
import type { ModernTaskSnapshot } from "@/mcp/modern-task-wire"

const taskId = "provider-private-task-fixture"
const revision = "a".repeat(64)
const providerKey = "remote-form-choice"
const task: ModernTaskSnapshot = {
  taskId, status: "input_required", createdAt: "2026-11-27T09:30:00Z", lastUpdatedAt: "2026-11-27T09:31:00Z", ttlMs: null,
  inputRequests: {
    [providerKey]: { method: "elicitation/create", params: {
      mode: "form", message: `Choose a label <b>literally</b> for ${taskId}`,
      requestedSchema: { type: "object", required: ["category"], properties: {
        category: { type: "string", enum: ["alpha", "beta"] }, count: { type: "integer", minimum: 1, maximum: 4 },
        note: { type: "string", maxLength: 6 }, flag: { type: "boolean" },
      } },
    } },
    sampling: { method: "sampling/createMessage", params: {} },
    external: { method: "elicitation/create", params: { mode: "url" } },
  },
}

describe("modern task input forms", () => {
  test("projects only the exact supported form, with an opaque key and literal text", () => {
    const [form, ...rest] = taskInputForms(task, revision)
    expect(rest).toEqual([])
    expect(form?.public.key).toMatch(/^[a-f0-9]{64}$/)
    const view = Schema.decodeUnknownSync(Mcp.TaskInputRequest)(form?.public)
    expect(view.message).toContain("<b>literally</b>")
    expect(JSON.stringify(view)).not.toContain(taskId)
    expect(JSON.stringify(view)).not.toContain(providerKey)
    expect(taskInputForms(task, "b".repeat(64))[0]?.public.key).not.toBe(view.key)
  })

  test("validates presence, primitive type, ranges, choices, and extra fields", () => {
    const form = taskInputForms(task, revision)[0]!
    const command = { revision, key: form.public.key, decision: "accept" } as const
    const invalid: Array<Record<string, string | number | boolean>> = [{}, { category: "other" }, { category: "alpha", count: 1.2 },
      { category: "alpha", count: 5 }, { category: "alpha", note: "long note" },
      { category: "alpha", flag: "true" }, { category: "alpha", unseen: true }]
    for (const values of invalid) {
      expect(taskInputResponse(form, { ...command, values })).toBeUndefined()
    }
    const values = { category: "beta", flag: false, count: 3, note: "check" }
    expect(taskInputResponse(form, { ...command, values })).toEqual({ [providerKey]: { action: "accept", content: values } })
    expect(taskInputResponse(form, { revision, key: form.public.key, decision: "decline" })).toEqual({ [providerKey]: { action: "decline" } })
  })
})
