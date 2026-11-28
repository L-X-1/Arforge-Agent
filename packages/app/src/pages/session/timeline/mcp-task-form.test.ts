import { expect, test } from "bun:test"
import type { Part } from "@arforge-ai/sdk/v2"
import type { Mcp } from "@arforge-ai/schema/mcp"
import { mcpTaskMetadata, taskForms, taskFormValues } from "./mcp-task-form"

const request: Mcp.TaskInputRequest = {
  key: "a".repeat(64),
  message: "Enter test values.",
  fields: [
    { key: "name", kind: "text", label: "Name", required: true, min: 2, max: 5 },
    { key: "more", kind: "boolean", label: "More?", required: true },
    { key: "priority", kind: "choice", label: "Priority", required: false, choices: ["one", "two"] },
    { key: "count", kind: "integer", label: "Count", required: true, min: 1, max: 6 },
    { key: "size", kind: "number", label: "Size", required: false, min: 0, max: 4 },
  ],
}

test("sends only bounded typed MCP input fields, including an explicit false", () => {
  expect(taskFormValues(request, ["name", "false", "2", "4", "1.5"]))
    .toEqual({ values: { name: "name", more: false, priority: "two", count: 4, size: 1.5 } })
  expect(taskFormValues(request, ["name", "true", undefined, "4"]))
    .toEqual({ values: { name: "name", more: true, count: 4 } })
  expect(taskFormValues(request, ["abcdef", "false", "2", "4"])).toEqual({ invalid: 0 })
  expect(taskFormValues(request, ["name", "", "2", "4"])).toEqual({ invalid: 1 })
  expect(taskFormValues(request, ["name", "false", "3", "4"])).toEqual({ invalid: 2 })
  expect(taskFormValues(request, ["name", "false", "2", "4.1"])).toEqual({ invalid: 3 })
  expect(taskFormValues(request, ["name", "false", "2", "4", "Infinity"])).toEqual({ invalid: 4 })
})

test("requires a fresh revision and distinct requests and fields before displaying a form", () => {
  const task = { actionID: "act_fixture", sessionID: "ses_fixture", server: "Fixture", tool: "Echo",
    state: "input_required", canStop: true, revision: "b".repeat(64), inputRequests: [request] } as const
  expect(taskForms(task)).toEqual([request])
  expect(taskForms({ ...task, revision: undefined })).toEqual([])
  expect(taskForms({ ...task, state: "completed" })).toEqual([])
  expect(taskForms({ ...task, inputRequests: [request, request] })).toEqual([])
  expect(taskForms({ ...task, inputRequests: [{ ...request, fields: [request.fields[0], request.fields[0]] }] })).toEqual([])
})

test("a task card needs an opaque action ID from the exact tool part", () => {
  const part = {
    type: "tool", id: "prt_fixture", sessionID: "ses_fixture", messageID: "msg_fixture", callID: "call_fixture", tool: "echo",
    state: { status: "running", input: {}, time: { start: 1 }, metadata: { mcpTaskActionID: "act_fixture", mcpTaskStatusRevision: 2 } },
  } satisfies Part
  expect(mcpTaskMetadata(part)).toEqual({ actionID: "act_fixture", statusRevision: 2 })
  expect(mcpTaskMetadata({ ...part, state: { ...part.state, metadata: { mcpTaskActionID: "owned-remote-task-secret" } } })).toBeUndefined()
  expect(mcpTaskMetadata({ ...part, state: { ...part.state, metadata: {} } })).toBeUndefined()
})

test("the formal terminal output preserves the same local action bound during live progress", () => {
  const part = {
    type: "tool", id: "prt_fixture", sessionID: "ses_fixture", messageID: "msg_fixture", callID: "call_fixture", tool: "echo",
    state: { status: "completed", input: {}, output: "Done", title: "Echo", time: { start: 1, end: 2 },
      metadata: { output: "Done", metadata: { mcpTaskActionID: "act_fixture", mcpTaskStatusRevision: 3 } } },
  } satisfies Part
  expect(mcpTaskMetadata(part)).toEqual({ actionID: "act_fixture", statusRevision: 3 })
  expect(mcpTaskMetadata({ ...part, state: { status: "error", input: {}, error: "Stopped", time: { start: 1, end: 2 },
    metadata: { mcpTaskActionID: "act_fixture", mcpTaskStatusRevision: 4 } } }))
    .toEqual({ actionID: "act_fixture", statusRevision: 4 })
  expect(mcpTaskMetadata({ ...part, state: { ...part.state, metadata: { metadata: [part.state.metadata.metadata] } } })).toBeUndefined()
})
