export * as Mcp from "./mcp"

import { Schema } from "effect"
import { optional } from "./schema"

/** Stable resource marker for a durable MCP child action. */
export const CHILD_ACTION_RESOURCE = "mcp:child-action"

const LOCAL_CONNECT_PREFIX = "mcp.connect:"
const controlText = /[\p{Cc}\p{Cf}]/u
const approvalDigest = /^[A-Za-z0-9_-]{43}$/

export function localConnectServer(action: string): string | undefined {
  if (!action.startsWith(LOCAL_CONNECT_PREFIX)) return undefined
  const server = action.slice(LOCAL_CONNECT_PREFIX.length)
  return server.trim() && server.length <= 160 && !controlText.test(server) ? server : undefined
}

/** Decode only the server-owned local startup authorization resource layout. */
export function localConnectApprovalDetails(action: string, resources: readonly string[]) {
  const server = localConnectServer(action)
  if (!server || resources.length < 4 || resources.length > 32) return undefined
  if (resources.some(value => !value || value.length > 512 || controlText.test(value))) return undefined
  if (resources.filter(value => value === server).length !== 1) return undefined
  // The authorizer canonicalizes resource order before writing the approval.
  const details = resources.filter(value => value !== server)
  const only = (prefix: string) => {
    const values = details.filter(value => value.startsWith(prefix))
    return values.length === 1 ? values[0] : undefined
  }
  const intent = only("intent:")
  const executable = only("exec:")
  const cwd = only("cwd:")
  if (!intent || !approvalDigest.test(intent.slice(7)) || !executable || !cwd) return undefined
  const separator = executable.lastIndexOf("#")
  if (!approvalDigest.test(executable.slice(separator + 1))) return undefined
  const executablePath = executable.slice(5, separator)
  const directory = cwd.slice(4)
  const absolute = /^(?:[A-Za-z]:[\\/]|\/|\\\\)/
  if (!absolute.test(executablePath) || !absolute.test(directory)) return undefined
  const readOnlyDirectories: string[] = []
  for (const resource of details) {
    if (resource === intent || resource === executable || resource === cwd) continue
    if (resource.startsWith("read-only:") && absolute.test(resource.slice(10))) {
      readOnlyDirectories.push(resource.slice(10))
    } else if (!resource.startsWith("env:") || resource.length < 5) return undefined
  }
  return { server, directory, executable: executablePath, readOnlyDirectories }
}

export const Status = Schema.Union([
  Schema.Struct({ status: Schema.Literal("connected") }),
  Schema.Struct({ status: Schema.Literal("pending") }),
  Schema.Struct({ status: Schema.Literal("disabled") }),
  Schema.Struct({ status: Schema.Literal("failed"), error: Schema.String }),
  Schema.Struct({ status: Schema.Literal("needs_auth") }),
  Schema.Struct({
    status: Schema.Literal("needs_client_registration"),
    error: Schema.String,
  }),
  Schema.Struct({
    status: Schema.Literal("needs_approval"),
    reason: Schema.String,
  }),
]).annotate({ identifier: "McpStatus", discriminator: "status" })
export type Status = Schema.Schema.Type<typeof Status>

export const Server = Schema.Struct({
  name: Schema.String,
  status: Status,
  integrationID: Schema.optional(Schema.String),
}).annotate({ identifier: "McpServer" })
export type Server = Schema.Schema.Type<typeof Server>

export const Resource = Schema.Struct({
  server: Schema.String,
  name: Schema.String,
  uri: Schema.String,
  description: Schema.optional(Schema.String),
  mimeType: Schema.optional(Schema.String),
}).annotate({ identifier: "McpResource" })
export type Resource = Schema.Schema.Type<typeof Resource>

export const ResourceTemplate = Schema.Struct({
  server: Schema.String,
  name: Schema.String,
  uriTemplate: Schema.String,
  description: Schema.optional(Schema.String),
  mimeType: Schema.optional(Schema.String),
}).annotate({ identifier: "McpResourceTemplate" })
export type ResourceTemplate = Schema.Schema.Type<typeof ResourceTemplate>

export const ResourceCatalog = Schema.Struct({
  resources: Schema.Array(Resource),
  templates: Schema.Array(ResourceTemplate),
}).annotate({ identifier: "McpResourceCatalog" })
export type ResourceCatalog = Schema.Schema.Type<typeof ResourceCatalog>

/** Safe, generation-scoped capability metadata exposed to clients. */
export const Capability = Schema.Struct({
  id: Schema.String,
  server: Schema.String,
  kind: Schema.Literals(["tool", "prompt", "resource", "resource_template"]),
  generation: Schema.Int,
  name: Schema.String,
  reference: Schema.optional(Schema.String),
  permission: Schema.String,
  patterns: Schema.Array(Schema.String),
}).annotate({ identifier: "McpCapability" })
export type Capability = Schema.Schema.Type<typeof Capability>

export const CapabilityCatalog = Schema.Array(Capability).annotate({ identifier: "McpCapabilityCatalog" })
export type CapabilityCatalog = Schema.Schema.Type<typeof CapabilityCatalog>

/** One advertised tool definition, read from its exact current capability. */
export const ToolDetails = Schema.Struct({
  capability: Capability,
  definition: Schema.Record(Schema.String, Schema.Json),
}).annotate({ identifier: "Mcp.ToolDetails" })
export interface ToolDetails extends Schema.Schema.Type<typeof ToolDetails> {}

export const SkillManifestUri = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(2048))
export const SkillManifestSha256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))
export const SkillSelectionProof = Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}\.[a-f0-9]{64}$/))

/** Advertised, selectable SKILL.md metadata from one live MCP source. */
export interface Skill extends Schema.Schema.Type<typeof Skill> {}
export const Skill = Schema.Struct({
  uri: SkillManifestUri,
  name: Schema.String,
  description: Schema.String,
  manifestSha256: SkillManifestSha256,
  proof: SkillSelectionProof,
}).annotate({ identifier: "Mcp.Skill" })

export interface SkillCatalog extends Schema.Schema.Type<typeof SkillCatalog> {}
export const SkillCatalog = Schema.Struct({
  server: Schema.String,
  generation: optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  status: Schema.Literals(["available", "unsupported", "unavailable"]),
  skills: Schema.Array(Skill),
}).annotate({ identifier: "Mcp.SkillCatalog" })

/** Literal verified manifest text for the receipt's source and generation. */
export interface SkillPreview extends Schema.Schema.Type<typeof SkillPreview> {}
export const SkillPreview = Schema.Struct({
  server: Schema.String,
  generation: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  uri: SkillManifestUri,
  manifestSha256: SkillManifestSha256,
  text: Schema.String,
}).annotate({ identifier: "Mcp.SkillPreview" })

const boundedTaskText = (maximum: number) =>
  Schema.String.check(
    Schema.isMaxLength(maximum),
    Schema.isPattern(/^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]*$/),
  )
const taskDigest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/))
const taskFieldKey = Schema.String.check(
  Schema.isPattern(/^(?!(?:__proto__|constructor|prototype)$)[^\u0000-\u001f\u007f]{1,160}$/),
)
export const TaskActionID = Schema.String.check(Schema.isPattern(/^act_[A-Za-z0-9_.:-]{1,156}$/))

const taskInputField = {
  key: taskFieldKey,
  label: boundedTaskText(160).check(Schema.isNonEmpty()),
  description: optional(boundedTaskText(512)),
  required: Schema.Boolean,
  min: optional(Schema.Never),
  max: optional(Schema.Never),
  choices: optional(Schema.Never),
}
const taskTextLength = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2048 }))

/** A bounded form field projected by the task owner. */
export const TaskInputField = Schema.Union([
  Schema.Struct({
    ...taskInputField,
    kind: Schema.Literal("text"),
    min: optional(taskTextLength),
    max: optional(taskTextLength),
  }),
  Schema.Struct({ ...taskInputField, kind: Schema.Literal("boolean") }),
  Schema.Struct({
    ...taskInputField,
    kind: Schema.Literal("number"),
    min: optional(Schema.Finite),
    max: optional(Schema.Finite),
  }),
  Schema.Struct({
    ...taskInputField,
    kind: Schema.Literal("integer"),
    min: optional(Schema.Int),
    max: optional(Schema.Int),
  }),
  Schema.Struct({
    ...taskInputField,
    kind: Schema.Literal("choice"),
    choices: Schema.Array(boundedTaskText(256)).check(Schema.isMinLength(1), Schema.isMaxLength(32)),
  }),
]).annotate({ identifier: "Mcp.TaskInputField", discriminator: "kind" })
export type TaskInputField = Schema.Schema.Type<typeof TaskInputField>

export interface TaskInputRequest extends Schema.Schema.Type<typeof TaskInputRequest> {}
export const TaskInputRequest = Schema.Struct({
  key: taskDigest,
  message: boundedTaskText(1024).check(Schema.isNonEmpty()),
  fields: Schema.Array(TaskInputField).check(Schema.isMaxLength(16)),
}).annotate({ identifier: "Mcp.TaskInputRequest" })

export const TaskState = Schema.Literals([
  "working",
  "input_required",
  "stop_requested",
  "completed",
  "failed",
  "cancelled",
  "unknown",
]).annotate({ identifier: "Mcp.TaskState" })
export type TaskState = Schema.Schema.Type<typeof TaskState>

/** Owner-facing task state. Provider identifiers and tool output stay with the runtime. */
export interface TaskView extends Schema.Schema.Type<typeof TaskView> {}
export const TaskView = Schema.Struct({
  actionID: TaskActionID,
  sessionID: Schema.String.check(Schema.isStartsWith("ses"), Schema.isMaxLength(160)),
  server: boundedTaskText(160).check(Schema.isNonEmpty()),
  tool: boundedTaskText(160).check(Schema.isNonEmpty()),
  state: TaskState,
  observedAt: optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  revision: optional(taskDigest),
  canStop: Schema.Boolean,
  inputRequests: optional(Schema.Array(TaskInputRequest).check(Schema.isMaxLength(16))),
}).annotate({ identifier: "Mcp.TaskView" })

export interface TaskInputCommand extends Schema.Schema.Type<typeof TaskInputCommand> {}
export const TaskInputCommand = Schema.Struct({
  revision: taskDigest,
  key: taskDigest,
  decision: Schema.Literals(["accept", "decline", "cancel"]),
  values: optional(
    Schema.Record(taskFieldKey, Schema.Union([boundedTaskText(2048), Schema.Boolean, Schema.Finite])).check(
      Schema.isMaxProperties(16),
    ),
  ),
}).annotate({ identifier: "Mcp.TaskInputCommand" })

export interface TaskStopCommand extends Schema.Schema.Type<typeof TaskStopCommand> {}
export const TaskStopCommand = Schema.Struct({ revision: taskDigest }).annotate({ identifier: "Mcp.TaskStopCommand" })

export interface TaskCommandReceipt extends Schema.Schema.Type<typeof TaskCommandReceipt> {}
export const TaskCommandReceipt = Schema.Struct({
  actionID: TaskActionID,
  state: Schema.Literals(["input-delivered", "stop-requested", "outcome-unknown"]),
}).annotate({ identifier: "Mcp.TaskCommandReceipt" })

/**
 * Read-only evidence returned after an MCP child action is reconciled. The
 * response deliberately carries digests and bounded text only; request
 * arguments, credentials and protocol response bodies stay in the durable
 * action/provider boundary.
 */
export const ReconciliationEvidence = Schema.Struct({
  state: Schema.Literals(["known_success", "known_failure", "unknown"]),
  evidenceDigest: Schema.String,
  source: Schema.String,
  observedAt: Schema.Number,
  summary: Schema.NullOr(Schema.String),
}).annotate({ identifier: "McpReconciliationEvidence" })
export type ReconciliationEvidence = Schema.Schema.Type<typeof ReconciliationEvidence>

/**
 * User/maintenance projection of the shared Core reconciliation decision.
 * `automaticRetryAllowed` is a literal false in the wire contract.
 */
export const Reconciliation = Schema.Struct({
  actionID: Schema.String,
  kind: Schema.Literals(["confirmed", "manual_review"]),
  state: Schema.Literals(["known_success", "known_failure", "unknown"]),
  automaticRetryAllowed: Schema.Literal(false),
  reason: Schema.String,
  evidence: ReconciliationEvidence,
}).annotate({ identifier: "McpReconciliation" })
export type Reconciliation = Schema.Schema.Type<typeof Reconciliation>

/**
 * Content-free handle exposed by runtime insight for an MCP child action.
 *
 * The handle contains only the immutable identity needed to call the
 * read-only reconciliation endpoint. It deliberately omits tool arguments,
 * credentials, endpoint URLs, and protocol response bodies. `operatorRequired`
 * keeps the UI honest: evidence can be inspected by a member, but recording
 * it remains an owner/admin operation and never enables automatic retry.
 */
export const ReconciliationHandle = Schema.Struct({
  actionKind: Schema.Literal("mcp"),
  actionVersion: Schema.Literal("1"),
  intentDigest: Schema.String,
  idempotencyKey: Schema.String,
  state: Schema.NullOr(Schema.Literals(["known_success", "known_failure", "unknown"])),
  evidenceDigest: Schema.NullOr(Schema.String),
  source: Schema.NullOr(Schema.String),
  observedAt: Schema.NullOr(Schema.Number),
  summary: Schema.NullOr(Schema.String),
  operatorRequired: Schema.Literal(true),
}).annotate({ identifier: "McpReconciliationHandle" })
export type ReconciliationHandle = Schema.Schema.Type<typeof ReconciliationHandle>
