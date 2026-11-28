import { Mcp } from "@arforge-ai/schema/mcp"
import { Location } from "@arforge-ai/schema/location"
import { Context, Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiMiddleware, HttpApiSchema, OpenApi } from "effect/unstable/httpapi"
import { ForbiddenError, InvalidRequestError, McpServerNotFoundError } from "../errors"
import { LocationQuery, locationQueryOpenApi } from "./location"

const root = "/api/mcp"

export class McpTaskNotFoundError extends Schema.TaggedErrorClass<McpTaskNotFoundError>()(
  "McpTaskNotFoundError",
  { message: Schema.String },
  { httpApiStatus: 404 },
) {}

const taskParams = { actionID: Mcp.TaskActionID }

/** Cached metadata lookup; it never invokes a tool or opens a transport. */
export const ToolDetailsQuery = Schema.Struct({
  ...LocationQuery.fields,
  server: Schema.String.check(Schema.isNonEmpty()),
  capabilityID: Schema.String.check(Schema.isNonEmpty()),
  generation: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})

export const SkillCatalogQuery = Schema.Struct({
  ...LocationQuery.fields,
  server: Schema.String.check(Schema.isNonEmpty()),
})

/** A selection issued by the catalog for this principal, location and connection. */
export const SkillPreviewQuery = Schema.Struct({
  ...SkillCatalogQuery.fields,
  generation: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  uri: Mcp.SkillManifestUri,
  manifestSha256: Mcp.SkillManifestSha256,
  proof: Mcp.SkillSelectionProof,
})

/** Exact identity required for a read-only MCP action reconciliation lookup. */
export const ReconciliationQuery = Schema.Struct({
  ...LocationQuery.fields,
  intentDigest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  idempotencyKey: Schema.String.check(Schema.isTrimmed(), Schema.isNonEmpty(), Schema.isMaxLength(160)),
})

/** Explicit operator acknowledgement for recording a fresh read-only result. */
export const ReconciliationRecordRequest = Schema.Struct({
  expectedEvidenceDigest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  approval: Schema.Literal("record_evidence"),
})

export const makeMcpGroup = <I extends HttpApiMiddleware.AnyId, S>(locationMiddleware: Context.Key<I, S>) =>
  HttpApiGroup.make("server.mcp")
    .add(
      HttpApiEndpoint.get("mcp.list", root, {
        query: LocationQuery,
        success: Location.response(Schema.Array(Mcp.Server)),
      })
        .middleware(locationMiddleware)
        .annotateMerge(locationQueryOpenApi),
    )
    .add(
      HttpApiEndpoint.get("mcp.resource.catalog", `${root}/resource`, {
        query: LocationQuery,
        success: Location.response(Mcp.ResourceCatalog),
      })
        .middleware(locationMiddleware)
        .annotateMerge(locationQueryOpenApi),
    )
    .add(
      HttpApiEndpoint.get("mcp.capabilities", `${root}/capabilities`, {
        query: LocationQuery,
        success: Location.response(Mcp.CapabilityCatalog),
      })
        .middleware(locationMiddleware)
        .annotateMerge(locationQueryOpenApi),
    )
    .add(
      HttpApiEndpoint.get("mcp.tool.describe", `${root}/tool`, {
        query: ToolDetailsQuery,
        success: Location.response(Mcp.ToolDetails),
        error: InvalidRequestError,
      })
        .middleware(locationMiddleware)
        .annotateMerge(locationQueryOpenApi)
        .annotateMerge(
          OpenApi.annotations({
            summary: "Inspect one current MCP tool definition",
            description:
              "Returns the cached advertised definition for an exact server, capability and generation. Does not invoke a tool, refresh discovery or change authorization.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.get("mcp.skills.list", `${root}/skills`, {
        query: SkillCatalogQuery,
        success: Location.response(Mcp.SkillCatalog),
      })
        .middleware(locationMiddleware)
        .annotateMerge(locationQueryOpenApi)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.mcp.skills.list",
            summary: "List previewable Skills on one current MCP connection",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.get("mcp.skills.preview", `${root}/skills/preview`, {
        query: SkillPreviewQuery,
        success: Location.response(Mcp.SkillPreview),
        error: InvalidRequestError,
      })
        .middleware(locationMiddleware)
        .annotateMerge(locationQueryOpenApi)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.mcp.skills.preview",
            summary: "Read one verified MCP SKILL.md as text",
            description:
              "Checks the live source, catalog selection, size, SHA-256 and frontmatter before returning text.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.get("mcp.tasks.status", `${root}/tasks/:actionID`, {
        params: taskParams,
        query: LocationQuery,
        success: Location.response(Mcp.TaskView),
        error: McpTaskNotFoundError,
      })
        .middleware(locationMiddleware)
        .annotateMerge(locationQueryOpenApi)
        .annotateMerge(OpenApi.annotations({ summary: "Read the status of an owned MCP task" })),
    )
    .add(
      HttpApiEndpoint.post("mcp.tasks.input", `${root}/tasks/:actionID/input`, {
        params: taskParams,
        query: LocationQuery,
        payload: Mcp.TaskInputCommand,
        success: Location.response(Mcp.TaskCommandReceipt),
        error: [McpTaskNotFoundError, InvalidRequestError],
      })
        .middleware(locationMiddleware)
        .annotateMerge(locationQueryOpenApi)
        .annotateMerge(OpenApi.annotations({ summary: "Respond to one current input request for an owned MCP task" })),
    )
    .add(
      HttpApiEndpoint.post("mcp.tasks.stop", `${root}/tasks/:actionID/stop`, {
        params: taskParams,
        query: LocationQuery,
        payload: Mcp.TaskStopCommand,
        success: Location.response(Mcp.TaskCommandReceipt),
        error: [McpTaskNotFoundError, InvalidRequestError],
      })
        .middleware(locationMiddleware)
        .annotateMerge(locationQueryOpenApi)
        .annotateMerge(OpenApi.annotations({ summary: "Request cooperative stop for an owned MCP task" })),
    )
    .add(
      HttpApiEndpoint.get("mcp.action.reconciliation", `${root}/actions/:actionID/reconciliation`, {
        params: { actionID: Schema.String },
        query: ReconciliationQuery,
        success: Location.response(Mcp.Reconciliation),
        error: InvalidRequestError,
      })
        .middleware(locationMiddleware)
        .annotateMerge(locationQueryOpenApi)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.mcp.action.reconciliation",
            summary: "Inspect MCP action reconciliation",
            description:
              "Read-only, identity-bound reconciliation of an MCP child action; it never calls MCP transport, changes Action status, or authorizes a retry.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.post("mcp.action.reconciliationRecord", `${root}/actions/:actionID/reconciliation/record`, {
        params: { actionID: Schema.String },
        query: ReconciliationQuery,
        payload: ReconciliationRecordRequest,
        success: Location.response(Mcp.Reconciliation),
        error: [ForbiddenError, InvalidRequestError],
      })
        .middleware(locationMiddleware)
        .annotateMerge(locationQueryOpenApi)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.mcp.action.reconciliationRecord",
            summary: "Record an operator-confirmed MCP reconciliation",
            description:
              "Records only a fresh, identity-bound read-only MCP evidence projection after explicit operator confirmation; it never calls MCP transport, changes Action status, or authorizes a retry.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.post("mcp.connect", `${root}/:server/connect`, {
        params: { server: Schema.String },
        query: LocationQuery,
        success: HttpApiSchema.NoContent,
        error: McpServerNotFoundError,
      })
        .middleware(locationMiddleware)
        .annotateMerge(locationQueryOpenApi),
    )
    .add(
      HttpApiEndpoint.post("mcp.disconnect", `${root}/:server/disconnect`, {
        params: { server: Schema.String },
        query: LocationQuery,
        success: HttpApiSchema.NoContent,
        error: McpServerNotFoundError,
      })
        .middleware(locationMiddleware)
        .annotateMerge(locationQueryOpenApi),
    )
    .annotateMerge(
      OpenApi.annotations({
        title: "MCP",
        description: "Workspace-scoped Model Context Protocol status, resources, and connection control.",
      }),
    )
