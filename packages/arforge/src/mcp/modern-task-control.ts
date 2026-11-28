import { z } from "zod/v4"
import { canonicalHash } from "@arforge-ai/core/util/canonical-hash"
import type { Mcp } from "@arforge-ai/schema/mcp"
import type { ModernTaskSnapshot, ModernTaskInputResponses } from "./modern-task-wire"

const key = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/).refine((value) => value !== "constructor" && value !== "prototype")
const fieldLabel = { title: z.string().max(160).optional(), description: z.string().max(360).optional() }
const FormField = z.discriminatedUnion("type", [
  z.strictObject({ ...fieldLabel, type: z.literal("string"), minLength: z.int().min(0).max(512).optional(),
    maxLength: z.int().min(0).max(512).optional(), enum: z.array(z.string().min(1).max(120)).min(1).max(20).optional() }),
  z.strictObject({ ...fieldLabel, type: z.literal("boolean") }),
  z.strictObject({ ...fieldLabel, type: z.literal("number"), minimum: z.number().optional(), maximum: z.number().optional() }),
  z.strictObject({ ...fieldLabel, type: z.literal("integer"), minimum: z.int().optional(), maximum: z.int().optional() }),
])
const FormRequest = z.strictObject({
  mode: z.literal("form").optional(),
  message: z.string().min(1).max(500),
  requestedSchema: z.strictObject({
    type: z.literal("object"),
    properties: z.record(key, FormField),
    required: z.array(key).max(12).optional(),
    additionalProperties: z.literal(false).optional(),
  }),
})

const clean = (value: string, taskID: string) => value.replaceAll(taskID, "[task reference]")
  .replace(/[\u0000-\u001f\u007f]/gu, " ").trim()

type TaskForm = {
  readonly providerKey: string
  readonly public: Mcp.TaskInputRequest
  readonly schema: z.infer<typeof FormRequest>["requestedSchema"]
}

/** Unsupported elicitation is never interpreted as another tool or input channel. */
export function taskInputForms(snapshot: ModernTaskSnapshot, taskDigest: string): TaskForm[] {
  if (snapshot.status !== "input_required") return []
  const forms: TaskForm[] = []
  for (const [providerKey, request] of Object.entries(snapshot.inputRequests)) {
    if (request.method !== "elicitation/create") continue
    const parsed = FormRequest.safeParse(request.params)
    if (!parsed.success) continue
    const { requestedSchema: schema, message } = parsed.data
    const fields = Object.entries(schema.properties)
    const required = new Set(schema.required ?? [])
    if (!fields.length || fields.length > 12 || [...required].some((field) => !Object.hasOwn(schema.properties, field))) continue
    // Provider values are sent only after the exact same sanitized options
    // were shown. A field that embeds the protected task ID is ineligible.
    if (fields.some(([name, field]) => name.includes(snapshot.taskId) ||
      (field.type === "string" && (field.enum?.some((value) => value.includes(snapshot.taskId) || /[\u0000-\u001f\u007f]/u.test(value) ||
        value.length < (field.minLength ?? 0) || value.length > (field.maxLength ?? 512)) ||
        (field.minLength ?? 0) > (field.maxLength ?? 512))) ||
      ((field.type === "integer" || field.type === "number") && field.minimum !== undefined &&
        field.maximum !== undefined && field.minimum > field.maximum))) continue
    const selection = canonicalHash({ taskDigest, providerKey })
    if (!selection) continue
    const projected: Mcp.TaskInputField[] = fields.map(([name, field]) => {
      const base = {
        key: name,
        label: clean(field.title ?? name, snapshot.taskId).slice(0, 160) || name,
        ...(field.description ? { description: clean(field.description, snapshot.taskId).slice(0, 360) } : {}),
        required: required.has(name),
      }
      switch (field.type) {
        case "string": return field.enum
          ? { ...base, kind: "choice", choices: field.enum }
          : { ...base, kind: "text", min: field.minLength ?? 0, max: field.maxLength ?? 512 }
        case "boolean": return { ...base, kind: "boolean" }
        default: return { ...base, kind: field.type, ...(field.minimum === undefined ? {} : { min: field.minimum }),
          ...(field.maximum === undefined ? {} : { max: field.maximum }) }
      }
    })
    forms.push({ providerKey, schema, public: { key: selection, message: clean(message, snapshot.taskId).slice(0, 500) || "Input requested", fields: projected } })
  }
  return forms
}

export function taskInputResponse(form: TaskForm, command: Mcp.TaskInputCommand): ModernTaskInputResponses | undefined {
  if (command.decision !== "accept") return command.values === undefined
    ? { [form.providerKey]: { action: command.decision } }
    : undefined
  const values = command.values ?? {}
  const required = form.schema.required ?? []
  if (required.some((name) => !Object.hasOwn(values, name))) return undefined
  for (const [name, value] of Object.entries(values)) {
    const field = Object.hasOwn(form.schema.properties, name) ? form.schema.properties[name] : undefined
    if (!field) return undefined
    if (field.type === "boolean") {
      if (typeof value !== "boolean") return undefined
    } else if (field.type === "string") {
      if (typeof value !== "string" || value.length < (field.minLength ?? 0) || value.length > (field.maxLength ?? 512) ||
          (field.enum && !field.enum.includes(value))) return undefined
    } else if (typeof value !== "number" || !Number.isFinite(value) ||
        (field.type === "integer" && !Number.isSafeInteger(value)) ||
        (field.minimum !== undefined && value < field.minimum) || (field.maximum !== undefined && value > field.maximum)) {
      return undefined
    }
  }
  return { [form.providerKey]: { action: "accept", content: values } }
}
