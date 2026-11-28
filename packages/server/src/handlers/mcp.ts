import { Effect } from "effect"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { InvalidRequestError, McpServerNotFoundError } from "@arforge-ai/protocol/errors"
import { McpTaskNotFoundError } from "@arforge-ai/protocol/groups/mcp"
import { HttpEffect, HttpServerResponse } from "effect/unstable/http"
import { Api } from "../api"
import { response } from "../location"

const taskUnavailable = Effect.gen(function* () {
  yield* HttpEffect.appendPreResponseHandler((_request, result) =>
    Effect.succeed(HttpServerResponse.setHeader(result, "Cache-Control", "private, no-store")),
  )
  return yield* new McpTaskNotFoundError({ message: "MCP task is unavailable in the current workspace." })
})

/**
 * The reusable Core server does not own an MCP transport runtime. It still
 * implements the shared read contract so embedded clients can bootstrap
 * deterministically; the full Arforge product server replaces this group with
 * its mature MCP handler.
 */
export const McpHandler = HttpApiBuilder.group(Api, "server.mcp", (handlers) =>
  handlers
    .handle("mcp.list", () => response(Effect.succeed([])))
    .handle("mcp.resource.catalog", () =>
      response(
        Effect.succeed({
          resources: [],
          templates: [],
        }),
      ),
    )
    .handle("mcp.capabilities", () => response(Effect.succeed([])))
    .handle("mcp.skills.list", ({ query }) =>
      response(Effect.succeed({ server: query.server, status: "unavailable" as const, skills: [] })),
    )
    .handle("mcp.skills.preview", () =>
      Effect.fail(
        new InvalidRequestError({
          kind: "mcp-skill-unavailable",
          field: "query",
          message: "MCP Skills preview is unavailable in the embedded Core runtime.",
        }),
      ),
    )
    .handle("mcp.tasks.status", () => taskUnavailable)
    .handle("mcp.tasks.input", () => taskUnavailable)
    .handle("mcp.tasks.stop", () => taskUnavailable)
    .handle("mcp.tool.describe", () =>
      Effect.fail(
        new InvalidRequestError({
          kind: "mcp-tool-details-unavailable",
          field: "query",
          message: "MCP tool details are unavailable in the embedded Core runtime.",
        }),
      ),
    )
    .handle("mcp.action.reconciliation", () =>
      Effect.fail(
        new InvalidRequestError({
          kind: "mcp-reconciliation-unavailable",
          message: "MCP reconciliation is unavailable in the embedded Core runtime.",
        }),
      ),
    )
    .handle("mcp.action.reconciliationRecord", () =>
      Effect.fail(
        new InvalidRequestError({
          kind: "mcp-reconciliation-unavailable",
          message: "MCP reconciliation recording is unavailable in the embedded Core runtime.",
        }),
      ),
    )
    .handle("mcp.connect", ({ params }) =>
      Effect.fail(
        new McpServerNotFoundError({
          server: params.server,
          message: `MCP server is not available in the embedded Core runtime: ${params.server}`,
        }),
      ),
    )
    .handle("mcp.disconnect", ({ params }) =>
      Effect.fail(
        new McpServerNotFoundError({
          server: params.server,
          message: `MCP server is not available in the embedded Core runtime: ${params.server}`,
        }),
      ),
    ),
)
