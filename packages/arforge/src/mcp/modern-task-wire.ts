import { CLIENT_CAPABILITIES_META_KEY, type AuditedModernTaskResult } from "@modelcontextprotocol/client"
import { z } from "zod/v4"
import { isMcpTaskID } from "./reconciliation"

const extension = "io.modelcontextprotocol/tasks"
export const taskGetMethod = "tasks/get"
export const taskUpdateMethod = "tasks/update"
export const taskCancelMethod = "tasks/cancel"

// A stateless follow-up declares Tasks only on this request. The SDK still
// owns the version, client information and body-derived routing headers.
export const taskRequestMeta = { [CLIENT_CAPABILITIES_META_KEY]: { extensions: { [extension]: {} } } }

const dictionary = z.record(z.string(), z.unknown())
export const taskWireResult = dictionary
const requestKey = z
  .string()
  .regex(/^[^\u0000-\u001f\u007f]{1,160}$/)
  .refine((key) => key !== "__proto__" && key !== "constructor" && key !== "prototype")
const inputRequest = z.strictObject({
  method: z.string().min(1).max(160),
  params: dictionary.optional(),
})
const inputRequests = z.record(requestKey, inputRequest).refine((entries) => {
  const count = Object.keys(entries).length
  return count > 0 && count <= 16
})
const milliseconds = z.int().nonnegative()
const taskFields = {
  taskId: z.string().refine(isMcpTaskID),
  statusMessage: z.string().max(2048).optional(),
  createdAt: z.iso.datetime({ offset: true }).max(40),
  lastUpdatedAt: z.iso.datetime({ offset: true }).max(40),
  ttlMs: milliseconds.nullable(),
  pollIntervalMs: milliseconds.optional(),
  _meta: dictionary.optional(),
}

const TaskSnapshot = z
  .discriminatedUnion("status", [
    z.strictObject({ ...taskFields, status: z.literal("working") }),
    z.strictObject({ ...taskFields, status: z.literal("input_required"), inputRequests }),
    z.strictObject({ ...taskFields, status: z.literal("completed"), result: dictionary }),
    z.strictObject({
      ...taskFields,
      status: z.literal("failed"),
      error: z.strictObject({ code: z.int(), message: z.string().max(2048), data: z.unknown().optional() }),
    }),
    z.strictObject({ ...taskFields, status: z.literal("cancelled") }),
  ])
  .refine((task) => Date.parse(task.lastUpdatedAt) >= Date.parse(task.createdAt))
  .transform(({ _meta, ...task }) => task)

const formValue = z.union([z.string(), z.boolean(), z.number(), z.array(z.string())])
const formResponse = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("accept"), content: z.record(requestKey, formValue) }),
  z.strictObject({ action: z.literal("decline") }),
  z.strictObject({ action: z.literal("cancel") }),
])
const TaskInputResponses = z.record(requestKey, formResponse).refine((entries) => {
  const count = Object.keys(entries).length
  return count > 0 && count <= 16
})
const TaskAcknowledgement = z.strictObject({ _meta: dictionary.optional() })

export type ModernTaskCreationReceipt = AuditedModernTaskResult
export type ModernTaskSnapshot = z.infer<typeof TaskSnapshot>
export type ModernTaskInputResponses = z.infer<typeof TaskInputResponses>

export function hasModernTaskCapability(
  capabilities: { readonly extensions?: Readonly<Record<string, unknown>> } | undefined,
) {
  const settings = capabilities?.extensions?.[extension]
  return (
    typeof settings === "object" &&
    settings !== null &&
    Object.getPrototypeOf(settings) === Object.prototype &&
    Object.keys(settings).length === 0
  )
}

export function requireModernTaskID(taskID: string) {
  if (!isMcpTaskID(taskID)) throw new Error("The MCP task identifier is invalid")
}

export function parseModernTaskSnapshot(value: unknown, taskID: string): ModernTaskSnapshot {
  const parsed = TaskSnapshot.safeParse(value)
  if (!parsed.success || parsed.data.taskId !== taskID) throw new Error("Invalid MCP task status response")
  return parsed.data
}

export function parseModernTaskInput(input: ModernTaskInputResponses): ModernTaskInputResponses {
  const parsed = TaskInputResponses.safeParse(input)
  if (!parsed.success || Buffer.byteLength(JSON.stringify(parsed.data), "utf8") > 64 * 1024)
    throw new Error("The MCP task input response is invalid")
  return parsed.data
}

export function assertModernTaskAcknowledgement(value: unknown) {
  if (!TaskAcknowledgement.safeParse(value).success) throw new Error("Invalid MCP task acknowledgement")
}
