import type { Mcp } from "@arforge-ai/schema/mcp"
import type { Part } from "@arforge-ai/sdk/v2"

type InputValue = string | boolean | number
const decimal = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i
const control = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/

export function mcpTaskMetadata(part: Part | undefined) {
  if (part?.type !== "tool" || !("metadata" in part.state) || !part.state.metadata) return undefined
  const nested = part.state.metadata.metadata
  const metadata = part.state.status === "completed" && nested && typeof nested === "object" && !Array.isArray(nested)
    ? nested
    : part.state.metadata
  if (!("mcpTaskActionID" in metadata) || typeof metadata.mcpTaskActionID !== "string" ||
    !/^act_[A-Za-z0-9_.:-]{1,156}$/.test(metadata.mcpTaskActionID)) return undefined
  const revision = "mcpTaskStatusRevision" in metadata ? metadata.mcpTaskStatusRevision : undefined
  return {
    actionID: metadata.mcpTaskActionID,
    statusRevision: typeof revision === "number" && Number.isSafeInteger(revision) && revision >= 0 ? revision : undefined,
  }
}

function parseField(field: Mcp.TaskInputField, raw: string): InputValue | undefined {
  if (field.kind === "text") {
    return raw.length >= (field.min ?? 0) && raw.length <= (field.max ?? 2048) && !control.test(raw) ? raw : undefined
  }
  if (field.kind === "boolean") return raw === "true" ? true : raw === "false" ? false : undefined
  if (field.kind === "choice") {
    const choice = Number(raw)
    return Number.isSafeInteger(choice) && choice >= 1 ? field.choices?.[choice - 1] : undefined
  }
  if (!decimal.test(raw)) return undefined
  const value = Number(raw)
  if (!Number.isFinite(value) || (field.kind === "integer" && !Number.isSafeInteger(value))) return undefined
  if ((field.min !== undefined && value < field.min) || (field.max !== undefined && value > field.max)) return undefined
  return value
}

export function taskFormValues(request: Mcp.TaskInputRequest, draft: readonly (string | undefined)[]) {
  const entries: [string, InputValue][] = []
  for (const [index, field] of request.fields.entries()) {
    const raw = draft[index]
    if ((raw === undefined || (raw === "" && field.kind !== "text")) && !field.required) continue
    const value = raw === undefined ? undefined : parseField(field, raw)
    if (value === undefined) return { invalid: index } as const
    entries.push([field.key, value])
  }
  return { values: Object.fromEntries(entries) } as const
}

export function taskForms(view: Mcp.TaskView | undefined) {
  if (view?.state !== "input_required" || !view.revision) return []
  const forms = view.inputRequests ?? []
  if (new Set(forms.map((form) => form.key)).size !== forms.length) return []
  return forms.filter((form) => new Set(form.fields.map((field) => field.key)).size === form.fields.length)
}
