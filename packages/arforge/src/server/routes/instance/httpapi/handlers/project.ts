import * as InstanceState from "@/effect/instance-state"
import { Project } from "@/project/project"
import { Database } from "@arforge-ai/core/database/database"
import { FSUtil } from "@arforge-ai/core/fs-util"
import { ProjectV2 } from "@arforge-ai/core/project"
import { Effect, Layer } from "effect"
import { HttpServerRequest } from "effect/unstable/http"
import { HttpApiBuilder, HttpApiError } from "effect/unstable/httpapi"
import { InstanceHttpApi } from "../api"
import { ProjectNotFoundError } from "../errors"
import { markInstanceForReload } from "../lifecycle"
import { WorkspaceRouteContext } from "../middleware/workspace-routing"

const updateMetadata = Effect.fn("ProjectHttpApi.update")(function* (
  svc: Project.Interface,
  ctx: { params: { projectID: ProjectV2.ID }; payload: Project.UpdatePayload },
  worktree?: string,
  defaultColor?: boolean,
) {
  const principal = yield* Database.CurrentPrincipal
  if (!principal) return yield* new HttpApiError.Unauthorized({})
  const projectID = ctx.params.projectID
  return yield* svc.update({ ...ctx.payload, projectID }, { principal, worktree, defaultColor }).pipe(
    Effect.catchTag("Project.NotFoundError", () =>
      Effect.fail(new ProjectNotFoundError({ projectID, message: `Project not found: ${projectID}` })),
    ),
  )
})

const metadataWorktree = Effect.fn("ProjectHttpApi.metadataWorktree")(function* () {
  // Resolve the scope without bootstrapping a project from the supplied path.
  const route = yield* WorkspaceRouteContext
  const request = yield* HttpServerRequest.HttpServerRequest
  const query = new URL(request.url, "http://localhost").searchParams
  const encodedHeader = !route.workspaceID && !query.has("location[directory]") && !query.has("directory")
    && request.headers["x-arforge-directory"]
  return yield* Effect.try({
    try: () => FSUtil.resolve(encodedHeader ? decodeURIComponent(route.directory) : route.directory),
    catch: () => new HttpApiError.BadRequest({}),
  })
})

const legacyProjectHandlers = HttpApiBuilder.group(InstanceHttpApi, "project", (handlers) =>
  Effect.gen(function* () {
    const svc = yield* Project.Service
    const project = yield* ProjectV2.Service

    const list = Effect.fn("ProjectHttpApi.list")(function* () {
      return yield* svc.list()
    })

    const current = Effect.fn("ProjectHttpApi.current")(function* () {
      return (yield* InstanceState.context).project
    })

    const initGit = Effect.fn("ProjectHttpApi.initGit")(function* () {
      const ctx = yield* InstanceState.context
      const next = yield* svc.initGit({ directory: ctx.directory, project: ctx.project })
      if (next.id === ctx.project.id && next.vcs === ctx.project.vcs && next.worktree === ctx.project.worktree)
        return next
      yield* markInstanceForReload(ctx, {
        directory: ctx.directory,
        worktree: ctx.directory,
        project: next,
      })
      return next
    })

    const directories = Effect.fn("ProjectHttpApi.directories")((ctx: { params: { projectID: ProjectV2.ID } }) =>
      project.directories({ projectID: ctx.params.projectID }),
    )

    return handlers
      .handle("list", list)
      .handle("current", current)
      .handle("initGit", initGit)
      .handle("update", (ctx) => updateMetadata(svc, ctx))
      .handle("directories", directories)
  }),
)

const metadataHandlers = HttpApiBuilder.group(InstanceHttpApi, "projectMetadata", (handlers) =>
  Effect.gen(function* () {
    const svc = yield* Project.Service
    return handlers
      .handle("update", (ctx) => metadataWorktree().pipe(Effect.flatMap((worktree) => updateMetadata(svc, ctx, worktree))))
      .handle("initializeIconColor", (ctx) => metadataWorktree().pipe(Effect.flatMap((worktree) =>
        updateMetadata(svc, { params: ctx.params, payload: { icon: { color: ctx.payload.color } } }, worktree, true),
      )))
  }),
)

export const projectHandlers = Layer.merge(legacyProjectHandlers, metadataHandlers)
