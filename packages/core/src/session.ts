export * as SessionV2 from "./session"
export * from "./session/schema"
export * from "./session/request-envelope"
export * from "./session/checkpoint"
export { RenameConflictError } from "./session/error"

import { DateTime, Effect, Layer, Schema, Context, Stream, Option, Semaphore } from "effect"
import { canonicalHash } from "./util/canonical-hash"
import { ListAnchor } from "@arforge-ai/schema/session"
import { and, asc, desc, eq, exists, gt, inArray, isNull, like, lt, or, type SQL } from "drizzle-orm"
import { ProjectV2 } from "./project"
import { WorkspaceV2 } from "./workspace"
import { ModelV2 } from "./model"
import { Location } from "./location"
import { SessionMessage } from "./session/message"
import { Prompt } from "./session/prompt"
import { PromptInput } from "@arforge-ai/schema/prompt-input"
import { EventV2 } from "./event"
import { Database } from "./database/database"
import { SessionProjector } from "./session/projector"
import { SessionMessageTable, SessionTable, SessionTagTable } from "./session/sql"
import { SessionSchema } from "./session/schema"
import { AbsolutePath, PositiveInt, RelativePath } from "./schema"
import { AgentV2 } from "./agent"
import { SessionV1 } from "./v1/session"
import { InstallationVersion } from "./installation/version"
import { Slug } from "./util/slug"
import { ProjectTable } from "./project/sql"
import path from "path"
import { fromRow } from "./session/info"
import { SessionRunner } from "./session/runner/index"
import { SessionRunnerModel } from "./session/runner/model"
import { Catalog } from "./catalog"
import { SessionStore } from "./session/store"
import { SessionExecution } from "./session/execution"
import { makeGlobalNode } from "./effect/app-node"
import { LocationServiceMap } from "./location-service-map"
import { MessageDecodeError, RenameConflictError } from "./session/error"
import { SessionEvent } from "./session/event"
import { SessionInput } from "./session/input"
import { Snapshot } from "./snapshot"
import { SessionRevert } from "./session/revert"
import { Revert } from "@arforge-ai/schema/revert"
import { FSUtil } from "./fs-util"
import { SessionDurable } from "@arforge-ai/schema/durable-event-manifest"
import { SessionOrganization as SessionOrganizationContract } from "@arforge-ai/schema/session-organization"
import { SessionOrganization } from "./session/organization"
import { parentPrefix as parentTitlePrefix, RenameTitleExpectation } from "./session/title"

export const RevertState = Revert.State
export type RevertState = Revert.State

// get project -> project.locations
//
// get all sessions
//

// - by project
//   - by subpath
// - by workspace (home is special)

export { ListAnchor }

const ListInputBase = {
  workspaceID: WorkspaceV2.ID.pipe(Schema.optional),
  search: Schema.String.pipe(Schema.optional),
  limit: PositiveInt.pipe(Schema.optional),
  order: Schema.Literals(["asc", "desc"]).pipe(Schema.optional),
  anchor: ListAnchor.pipe(Schema.optional),
  tags: SessionOrganizationContract.Tags.pipe(Schema.optional),
}

const ListDirectoryInput = Schema.Struct({
  ...ListInputBase,
  directory: AbsolutePath,
})

const ListProjectInput = Schema.Struct({
  ...ListInputBase,
  project: ProjectV2.ID,
  subpath: RelativePath.pipe(Schema.optional),
})

const ListAllInput = Schema.Struct(ListInputBase)

export const ListInput = Schema.Union([ListDirectoryInput, ListProjectInput, ListAllInput])
export type ListInput = typeof ListInput.Type

type CreateInput = {
  id?: SessionSchema.ID
  title?: string
  agent?: AgentV2.ID
  model?: ModelV2.Ref
  location: Location.Ref
  forkIntentDigest?: string
}

type CompactInput = SessionExecution.CompactInput

function forkedMessage(message: SessionMessage.Message, sessionID: SessionSchema.ID): SessionMessage.Message | undefined {
  if ((message.type === "assistant" || message.type === "shell") && !message.time.completed) return
  const id = SessionMessage.ID.create()
  if (message.type === "synthetic") return { ...message, id, sessionID }
  if (message.type === "user") return { ...message, id, scheduledTasks: undefined }
  if (message.type !== "assistant") return { ...message, id }
  const content = message.content.flatMap<SessionMessage.AssistantContent>((part) => {
    if (part.type !== "tool") return [part]
    if (part.state.status === "pending" || part.state.status === "running") return []
    return [{ ...part, state: { ...part.state, artifactRefs: undefined, outputPaths: undefined } }]
  })
  return { ...message, id, content, snapshot: undefined, delivery: undefined }
}

export class NotFoundError extends Schema.TaggedErrorClass<NotFoundError>()("Session.NotFoundError", {
  sessionID: SessionSchema.ID,
}) {}

export class OperationUnavailableError extends Schema.TaggedErrorClass<OperationUnavailableError>()(
  "Session.OperationUnavailableError",
  {
    operation: Schema.Literals(["move", "shell", "skill", "switchAgent", "compact", "wait"]),
  },
) {}

export { ContextSnapshotDecodeError, MessageDecodeError } from "./session/error"

export class PromptConflictError extends Schema.TaggedErrorClass<PromptConflictError>()("Session.PromptConflictError", {
  sessionID: SessionSchema.ID,
  messageID: SessionMessage.ID,
  checkpointID: Schema.optionalKey(SessionOrganizationContract.CheckpointID),
}) {}
export class BusyError extends Schema.TaggedErrorClass<BusyError>()("Session.BusyError", {
  sessionID: SessionSchema.ID,
  operation: Schema.String,
}) {}
export class ForkConflictError extends Schema.TaggedErrorClass<ForkConflictError>()("Session.ForkConflictError", {}) {}
export const MessageNotFoundError = SessionRevert.MessageNotFoundError
export type MessageNotFoundError = SessionRevert.MessageNotFoundError

export type Error = NotFoundError | MessageDecodeError | OperationUnavailableError | PromptConflictError

export interface Interface {
  readonly list: (input?: ListInput) => Effect.Effect<SessionSchema.Info[]>
  readonly create: (input: CreateInput) => Effect.Effect<SessionSchema.Info>
  readonly fork: (input: {
    sessionID: SessionSchema.ID
    messageID?: SessionMessage.ID
    branchID?: SessionSchema.ID
  }) => Effect.Effect<SessionSchema.Info, NotFoundError | MessageNotFoundError | MessageDecodeError | ForkConflictError>
  readonly get: (sessionID: SessionSchema.ID) => Effect.Effect<SessionSchema.Info, NotFoundError>
  readonly rename: (input: {
    sessionID: SessionSchema.ID
    title: string
    expectedTitle?: string
  }) => Effect.Effect<void, NotFoundError | RenameConflictError>
  readonly messages: (input: {
    sessionID: SessionSchema.ID
    limit?: number
    order?: "asc" | "desc"
    cursor?: {
      id: SessionMessage.ID
      direction: "previous" | "next"
    }
  }) => Effect.Effect<SessionMessage.Message[], NotFoundError | MessageDecodeError>
  readonly message: (input: {
    sessionID: SessionSchema.ID
    messageID: SessionMessage.ID
  }) => Effect.Effect<SessionMessage.Message | undefined>
  readonly context: (
    sessionID: SessionSchema.ID,
  ) => Effect.Effect<SessionMessage.Message[], NotFoundError | MessageDecodeError>
  readonly events: (input: {
    sessionID: SessionSchema.ID
    after?: number
  }) => Stream.Stream<SessionEvent.DurableEvent, NotFoundError>
  readonly history: (input: {
    sessionID: SessionSchema.ID
    after?: number
    limit: number
  }) => Effect.Effect<{ events: ReadonlyArray<SessionEvent.DurableEvent>; hasMore: boolean }, NotFoundError>
  readonly switchAgent: (input: { sessionID: SessionSchema.ID; agent: string }) => Effect.Effect<void, NotFoundError>
  readonly switchModel: (input: {
    sessionID: SessionSchema.ID
    model: ModelV2.Ref
  }) => Effect.Effect<void, NotFoundError>
  readonly prompt: (input: {
    id?: SessionMessage.ID
    sessionID: SessionSchema.ID
    prompt: PromptInput.Prompt
    delivery?: SessionInput.Delivery
    resume?: boolean
    afterRewind?: SessionOrganizationContract.AfterRewind
  }) => Effect.Effect<SessionInput.Admitted, NotFoundError | PromptConflictError | SessionExecution.OperationError>
  readonly promptQueue: {
    readonly mutationCommitted: (input: SessionInput.QueueMutationReceiptTarget) => Effect.Effect<boolean, NotFoundError>
    readonly list: (sessionID: SessionSchema.ID) => Effect.Effect<ReadonlyArray<SessionInput.Admitted>, NotFoundError>
    readonly update: (input: {
      sessionID: SessionSchema.ID
      messageID: SessionMessage.ID
      expectedAdmittedSeq: number
      expectedEditRevision?: string
      editRequestID?: string
      expectedModel?: ModelV2.Ref
      prompt: PromptInput.Prompt
    }) => Effect.Effect<SessionInput.Admitted, NotFoundError | SessionInput.QueuedPromptNotFoundError | SessionInput.QueuedPromptChangedError | SessionExecution.OperationError>
    readonly remove: (input: {
      sessionID: SessionSchema.ID
      messageID: SessionMessage.ID
      expectedAdmittedSeq: number
      expectedEditRevision?: string
    }) => Effect.Effect<void, NotFoundError | SessionInput.QueuedPromptNotFoundError | SessionInput.QueuedPromptChangedError>
    readonly steer: (input: {
      sessionID: SessionSchema.ID
      messageID: SessionMessage.ID
      expectedAdmittedSeq: number
      expectedEditRevision?: string
    }) => Effect.Effect<SessionInput.Admitted, NotFoundError | SessionInput.QueuedPromptNotFoundError | SessionInput.QueuedPromptChangedError>
  }
  readonly shell: (input: SessionExecution.ShellInput) => Effect.Effect<void, NotFoundError | OperationUnavailableError | SessionExecution.OperationError>
  readonly skill: (input: {
    id?: EventV2.ID
    sessionID: SessionSchema.ID
    skill: string
    resume?: boolean
  }) => Effect.Effect<void, OperationUnavailableError>
  readonly compact: (input: CompactInput) => Effect.Effect<void, NotFoundError | OperationUnavailableError | SessionExecution.OperationError>
  readonly wait: (id: SessionSchema.ID) => Effect.Effect<void, NotFoundError | OperationUnavailableError>
  readonly active: Effect.Effect<ReadonlySet<SessionSchema.ID>>
  readonly resume: (sessionID: SessionSchema.ID) => Effect.Effect<void, NotFoundError | SessionRunner.RunError>
  readonly resumeWithCredentials: (input: {
    readonly sessionID: SessionSchema.ID
    readonly credentialIDs: SessionExecution.RunOptions["credentialIDs"]
    readonly billing?: SessionExecution.RunOptions["billing"]
    readonly personalJob?: SessionExecution.RunOptions["personalJob"]
    readonly personalJobFinalization?: SessionExecution.RunOptions["personalJobFinalization"]
    /** Trusted metadata-only hook invoked after the committed terminal history gate. */
    readonly onSettled?: SessionExecution.RunOptions["onSettled"]
    /** Trusted parity/replay hook over the committed terminal rows. */
    readonly settlementCollector?: SessionExecution.RunOptions["settlementCollector"]
  }) => Effect.Effect<void, NotFoundError | SessionRunner.RunError>
  readonly interrupt: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  readonly updateTags: (input: {
    sessionID: SessionSchema.ID
    tags: SessionOrganization.Tags
    expectedTags?: SessionOrganization.Tags
  }) => Effect.Effect<
    SessionOrganization.Tags,
    NotFoundError | BusyError | SessionOrganization.InvalidTagsError | SessionOrganization.StaleTagsError
  >
  readonly checkpoints: {
    readonly create: (input: {
      sessionID: SessionSchema.ID
      label: SessionOrganization.CheckpointLabel
    }) => Effect.Effect<SessionOrganization.Checkpoint, NotFoundError | BusyError>
    readonly list: (
      sessionID: SessionSchema.ID,
    ) => Effect.Effect<ReadonlyArray<SessionOrganization.Checkpoint>, NotFoundError>
  }
  readonly rewind: {
    readonly preview: (input: { sessionID: SessionSchema.ID } & SessionOrganizationContract.RewindTarget) => Effect.Effect<SessionOrganization.RewindPreview, NotFoundError | BusyError | SessionOrganization.CheckpointNotFoundError | SessionOrganization.RewindMessageNotFoundError | SessionOrganization.RewindConflictError>
    readonly receipt: (input: { sessionID: SessionSchema.ID; requestID: SessionMessage.ID }) => Effect.Effect<SessionOrganization.RewindResult | null, NotFoundError>
    readonly latest: (sessionID: SessionSchema.ID) => Effect.Effect<SessionOrganizationContract.RewindCursor | null, NotFoundError>
    readonly apply: (input: { sessionID: SessionSchema.ID } & SessionOrganizationContract.RewindApplyInput) => Effect.Effect<
      SessionOrganization.RewindResult,
      NotFoundError | BusyError | SessionOrganization.CheckpointNotFoundError | SessionOrganization.StaleRewindError | SessionOrganization.RewindMessageNotFoundError | SessionOrganization.RewindConflictError
    >
  }
  readonly revert: {
    readonly stage: (input: {
      sessionID: SessionSchema.ID
      messageID: SessionMessage.ID
      files?: boolean
    }) => Effect.Effect<
      Revert.State,
      NotFoundError | MessageNotFoundError | Snapshot.Error | SessionRevert.MutationUnavailableError
    >
    readonly clear: (
      sessionID: SessionSchema.ID,
    ) => Effect.Effect<void, NotFoundError | Snapshot.Error | SessionRevert.MutationUnavailableError>
    readonly commit: (
      sessionID: SessionSchema.ID,
    ) => Effect.Effect<void, NotFoundError | SessionRevert.MutationUnavailableError>
  }
}

export class Service extends Context.Service<Service, Interface>()("@arforge/v2/Session") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const database = yield* Database.Service
    const db = database.db
    const events = yield* EventV2.Service
    const projects = yield* ProjectV2.Service
    const execution = yield* SessionExecution.Service
    const store = yield* SessionStore.Service
    const locations = yield* LocationServiceMap.Service
    // Serialize preparation with admission so a same-ID retry never reruns a
    // mutable command template (which may itself contain command substitutions).
    const preparation = yield* Semaphore.make(1)
    const prepare = Effect.fn("V2Session.preparePrompt")(function* (
      sessionID: SessionSchema.ID,
      id: SessionMessage.ID,
      input: PromptInput.Prompt,
      existing?: SessionInput.Admitted,
      validation?: SessionExecution.CommandValidation,
    ) {
      if (input.files?.some((file) => file.resource !== undefined && file.resource.uri !== file.uri))
        return (
          yield *
          new SessionExecution.OperationError({
            operation: "prompt",
            reason: "invalid",
            message: "MCP attachment URI differs from its selected resource target",
          })
        )
      if (!input.command) return resolvePrompt(input)
      const requestDigest = canonicalHash(resolvePrompt(input))!
      if (existing) {
        if (existing.sessionID !== sessionID || existing.prompt.command?.requestDigest !== requestDigest)
          return yield* new SessionExecution.OperationError({ operation: "command", reason: "conflict", message: "Command identity already belongs to a different request" })
        return existing.prompt
      }
      if (!execution.preparePrompt)
        return yield* new SessionExecution.OperationError({ operation: "command", reason: "unavailable", message: "Command preparation is unavailable" })
      const resolved = yield* execution.preparePrompt({ sessionID, id, prompt: input, ...validation })
      return Prompt.make({ ...resolved, command: { ...input.command, requestDigest } })
    })
    const validatePromptAgent = (source: SessionSchema.Info, requestedAgent: string) =>
      AgentV2.Service.use((agents) => Effect.gen(function* () {
        yield* agents.reload()
        if (!(yield* agents.get(AgentV2.ID.make(requestedAgent))))
          return yield* new SessionExecution.OperationError({
            operation: "prompt", reason: "invalid", message: `Unknown or unavailable Agent: ${requestedAgent}`,
          })
      })).pipe(
        Effect.provide(locations.get(source.location)),
        Effect.mapError((error) => error instanceof SessionExecution.OperationError ? error : new SessionExecution.OperationError({
          operation: "prompt", reason: "unavailable", message: "Agent availability could not be checked for the Session source",
        })),
      )
    const preflight = (source: SessionSchema.Info, model: ModelV2.Ref | undefined) =>
      Effect.gen(function* () {
        const resolver = yield* Effect.serviceOption(SessionRunnerModel.Service)
        // Recording-only hosts do not compose a model runner into their Location.
        if (Option.isNone(resolver)) return model
        yield* resolver.value.resolve({ ...source, model: model ?? source.model })
        if (!model || model.providerID !== "deepseek") return model
        const catalog = yield* Effect.serviceOption(Catalog.Service)
        const selected = Option.isSome(catalog) ? yield* catalog.value.model.get(model.providerID, model.id) : undefined
        return selected && selected.id !== model.id ? { ...model, id: selected.id } : model
      }).pipe(
        Effect.provide(locations.get(source.location)),
        Effect.mapError((error) => {
          let message: string
          switch (error._tag) {
            case "SessionRunnerModel.ModelUnavailableError":
              message = `Model ${error.providerID}/${error.modelID} is unavailable. Select an available model or check the provider in Settings.`
              break
            case "SessionRunnerModel.VariantUnavailableError":
              message = `${error.message}. Select another reasoning option or use the model default.`
              break
            case "SessionRunnerModel.UnsupportedApiError":
              message = `Model ${error.providerID}/${error.modelID} has an unsupported API format or endpoint. Check the provider in Settings.`
              break
            case "SessionRunnerModel.CredentialUnavailableError":
            case "SessionRunnerModel.CredentialScopeError":
              message = `Reconnect provider ${error.providerID} in Settings or select another model.`
              break
            case "SessionRunnerModel.ModelNotSelectedError":
              message = "Select an available model or connect a provider in Settings."
              break
            default:
              message = "The model could not be checked. Check the provider connection in Settings and retry."
          }
          return new SessionExecution.OperationError({ operation: "prompt.model", reason: "invalid", message })
        }),
      )
    const decodeMessage = Schema.decodeUnknownEffect(SessionMessage.Message)
    const isDurableSessionEvent = Schema.is(SessionEvent.Durable)
    const decode = (row: typeof SessionMessageTable.$inferSelect) =>
      decodeMessage({ ...row.data, id: row.id, type: row.type }).pipe(
        Effect.mapError(
          () =>
            new MessageDecodeError({
              sessionID: SessionSchema.ID.make(row.session_id),
              messageID: SessionMessage.ID.make(row.id),
            }),
        ),
      )

    const verifyFork = Effect.fnUntraced(function* (branch: SessionSchema.Info, intent: string) {
      const created = SessionV1.Event.Created
      const receipts = yield* EventV2.readSerialized(db, {
        aggregateIDs: [branch.id],
        types: [EventV2.versionedType(created.type, created.durable?.version ?? 1)],
      })
      if (receipts[0]?.data.forkIntentDigest !== intent) return yield* new ForkConflictError()
      return branch
    })

    const result = Service.of({
      create: Effect.fn("V2Session.create")(function* (input) {
        const sessionID = input.id ?? SessionSchema.ID.create()
        const recorded = yield* store.get(sessionID)
        if (recorded) return yield* result.get(sessionID).pipe(Effect.orDie)
        const project = yield* projects.resolve(input.location.directory)
        yield* db
          .insert(ProjectTable)
          .values({ id: project.id, worktree: project.directory, vcs: project.vcs?.type, sandboxes: [] })
          .onConflictDoNothing()
          .run()
          .pipe(Effect.orDie)
        const now = Date.now()
        const info = SessionV1.SessionInfo.make({
          id: sessionID,
          slug: Slug.create(),
          version: InstallationVersion,
          projectID: project.id,
          directory: input.location.directory,
          path: path.relative(project.directory, input.location.directory).replaceAll("\\", "/"),
          workspaceID: input.location.workspaceID ? WorkspaceV2.ID.make(input.location.workspaceID) : undefined,
          title: input.title ?? `${parentTitlePrefix}${new Date(now).toISOString()}`,
          agent: input.agent,
          model: input.model
            ? {
                id: ModelV2.ID.make(input.model.id),
                providerID: input.model.providerID,
                variant: input.model.variant,
              }
            : undefined,
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: now, updated: now },
        })
        const projected = yield* events
          .publish(SessionV1.Event.Created, {
            sessionID, info, forkIntentDigest: input.forkIntentDigest,
          }, { location: input.location })
          .pipe(
            Effect.as({ type: "created" } as const),
            Effect.catchDefect((defect) => {
              if (!(defect instanceof SessionProjector.SessionAlreadyProjected)) {
                return Effect.die(defect)
              }
              // Concurrent creation lost the projection race. The existing Session identity wins.
              return result
                .get(sessionID)
                .pipe(
                  Effect.map((session) => ({ type: "existing", session } as const)),
                  Effect.orDie,
                )
            }),
          )
        if (projected.type === "existing") return projected.session
        // TODO: Restore recorded sessions onto replacement synchronized workspaces in a future API slice.
        return yield* result.get(sessionID).pipe(Effect.orDie)
      }),
      fork: Effect.fn("V2Session.fork")(function* (input) {
        return yield* db.transaction(
          (tx) => Effect.gen(function* () {
            const source = yield* result.get(input.sessionID)
            const intent = input.branchID ? canonicalHash([input.sessionID, input.messageID ?? null]) : undefined
            if (input.branchID && !intent) return yield* new ForkConflictError()
            const identity = input.branchID && intent ? { id: input.branchID, forkIntentDigest: intent } : undefined
            if (identity) {
              // The request owns this destination. Serialize retries before the
              // first read, then match the immutable creation event.
              yield* SessionInput.lockRewind(tx, identity.id)
              const existing = yield* store.get(identity.id)
              if (existing) {
                const owned = yield* result.get(existing.id).pipe(
                  Effect.catchTag("Session.NotFoundError", () => Effect.fail(new ForkConflictError())),
                )
                return yield* verifyFork(owned, identity.forkIntentDigest)
              }
            }
            const messages = yield* result.messages({ sessionID: source.id, order: "asc" })
            const boundary = input.messageID
              ? messages.findIndex((message) => message.id === input.messageID)
              : messages.length
            if (boundary === -1 && input.messageID) {
              return yield* new MessageNotFoundError({ sessionID: source.id, messageID: input.messageID })
            }

            const match = /^(.+) \(fork #(\d+)\)$/.exec(source.title)
            const title = match ? `${match[1]} (fork #${Number(match[2]) + 1})` : `${source.title} (fork #1)`
            const branch = yield* result.create({
              ...identity, location: source.location, agent: source.agent, model: source.model, title,
            }).pipe(Effect.catchDefect((error) =>
              identity && error instanceof NotFoundError && error.sessionID === identity.id
                ? Effect.fail(new ForkConflictError())
                : Effect.die(error),
            ))
            if (identity) yield* verifyFork(branch, identity.forkIntentDigest)
            const timestamp = yield* DateTime.now
            for (const message of messages.slice(0, boundary)) {
              const copy = forkedMessage(message, branch.id)
              if (copy) {
                yield* events.publish(
                  SessionEvent.MessageForked,
                  { sessionID: branch.id, timestamp, message: copy },
                  { location: branch.location },
                )
              }
            }
            return branch
          }),
          { behavior: "immediate" },
        ).pipe(Effect.catchTag("SqlError", Effect.die))
      }),
      get: Effect.fn("V2Session.get")(function* (sessionID) {
        const principal = (yield* Database.CurrentPrincipal) ?? Database.DefaultLocalPrincipal
        const owned = yield* db.select({ id: SessionTable.id }).from(SessionTable).where(and(
          eq(SessionTable.id, sessionID), eq(SessionTable.tenant_id, principal.tenantID), eq(SessionTable.owner_user_id, principal.userID),
        )).get().pipe(Effect.orDie)
        if (!owned) return yield* new NotFoundError({ sessionID })
        const session = yield* store.get(sessionID)
        if (!session) return yield* new NotFoundError({ sessionID })
        return session
      }),
      rename: Effect.fn("V2Session.rename")(function* (input) {
        const principal = (yield* Database.CurrentPrincipal) ?? Database.DefaultLocalPrincipal
        const owned = () =>
          db
            .select()
            .from(SessionTable)
            .where(
              and(
                eq(SessionTable.id, input.sessionID),
                eq(SessionTable.tenant_id, principal.tenantID),
                eq(SessionTable.owner_user_id, principal.userID),
              ),
            )
            .get()
            .pipe(Effect.orDie)
        const original = yield* owned()
        if (!original) return yield* new NotFoundError({ sessionID: input.sessionID })
        const activeLocation = Option.getOrUndefined(yield* Effect.serviceOption(Location.Service))
        if (
          activeLocation &&
          (activeLocation.directory !== original.directory ||
            (activeLocation.workspaceID ?? null) !== original.workspace_id)
        )
          return yield* new RenameConflictError({ sessionID: input.sessionID })
        if (original.title === input.title) return
        if (input.expectedTitle !== undefined && original.title !== input.expectedTitle)
          return yield* new RenameConflictError({ sessionID: input.sessionID })
        yield* events
          .publish(
            SessionEvent.Renamed,
            {
              sessionID: input.sessionID,
              title: input.title,
              timestamp: yield* DateTime.now,
            },
            {
              location: Location.Ref.make({
                directory: AbsolutePath.make(original.directory),
                workspaceID: original.workspace_id ?? undefined,
              }),
              // EventV2 runs this after projection, inside the same transaction and
              // before inserting the event/sequence. Failure rolls every write back;
              // no notification can escape an uncommitted or moved-source rename.
              commit: () =>
                Effect.gen(function* () {
                  const current = yield* owned()
                  if (!current) return yield* Effect.die(new NotFoundError({ sessionID: input.sessionID }))
                  if (current.directory !== original.directory || current.workspace_id !== original.workspace_id)
                    return yield* Effect.die(new RenameConflictError({ sessionID: input.sessionID }))
                }),
            },
          )
          .pipe(
            Effect.provideService(
              RenameTitleExpectation,
              input.expectedTitle === undefined ? undefined : { sessionID: input.sessionID, title: input.expectedTitle },
            ),
            Effect.asVoid,
            Effect.catchDefect((defect) =>
              defect instanceof NotFoundError || defect instanceof RenameConflictError
                ? Effect.fail(defect)
                : Effect.die(defect),
            ),
          )
      }),
      list: Effect.fn("V2Session.list")(function* (input = {}) {
        const principal = (yield* Database.CurrentPrincipal) ?? Database.DefaultLocalPrincipal
        const direction = input.anchor?.direction ?? "next"
        const requestedOrder = input.order ?? "desc"
        const order = direction === "previous" ? (requestedOrder === "asc" ? "desc" : "asc") : requestedOrder
        const sortColumn = SessionTable.time_created
        const conditions: SQL[] = [
          eq(SessionTable.tenant_id, principal.tenantID),
          eq(SessionTable.owner_user_id, principal.userID),
        ]
        if ("directory" in input) conditions.push(eq(SessionTable.directory, input.directory))
        if (input.workspaceID) conditions.push(eq(SessionTable.workspace_id, input.workspaceID))
        if ("project" in input) conditions.push(eq(SessionTable.project_id, input.project))
        if (input.search) {
          const query = `%${input.search}%`
          conditions.push(
            or(
              like(SessionTable.title, query),
              exists(
                db
                  .select({ value: SessionTagTable.normalized })
                  .from(SessionTagTable)
                  .where(and(eq(SessionTagTable.session_id, SessionTable.id), like(SessionTagTable.value, query))),
              ),
            )!,
          )
        }
        for (const tag of input.tags ?? []) {
          const normalized = tag.normalize("NFKC").toLocaleLowerCase("en-US")
          conditions.push(
            exists(
              db
                .select({ value: SessionTagTable.normalized })
                .from(SessionTagTable)
                .where(
                  and(eq(SessionTagTable.session_id, SessionTable.id), eq(SessionTagTable.normalized, normalized)),
                ),
            ),
          )
        }
        if (input.anchor) {
          conditions.push(
            order === "asc"
              ? or(
                  gt(sortColumn, input.anchor.time),
                  and(eq(sortColumn, input.anchor.time), gt(SessionTable.id, input.anchor.id)),
                )!
              : or(
                  lt(sortColumn, input.anchor.time),
                  and(eq(sortColumn, input.anchor.time), lt(SessionTable.id, input.anchor.id)),
                )!,
          )
        }
        const query = db
          .select()
          .from(SessionTable)
          .where(conditions.length > 0 ? and(...conditions) : undefined)
          .orderBy(
            order === "asc" ? asc(sortColumn) : desc(sortColumn),
            order === "asc" ? asc(SessionTable.id) : desc(SessionTable.id),
          )
        const rows = yield* (input.limit === undefined ? query.all() : query.limit(input.limit).all()).pipe(
          Effect.orDie,
        )
        const ordered = direction === "previous" ? rows.toReversed() : rows
        if (!ordered.length) return []
        const tagRows = yield* db
          .select()
          .from(SessionTagTable)
          .where(
            inArray(
              SessionTagTable.session_id,
              ordered.map((row) => row.id),
            ),
          )
          .orderBy(asc(SessionTagTable.position))
          .all()
          .pipe(Effect.orDie)
        const tags = new Map<SessionSchema.ID, SessionOrganization.Tag[]>()
        for (const row of tagRows) {
          const id = SessionSchema.ID.make(row.session_id)
          const values = tags.get(id) ?? []
          values.push(SessionOrganization.Tag.make(row.value))
          tags.set(id, values)
        }
        return ordered.map((row) => fromRow(row, tags.get(SessionSchema.ID.make(row.id)) ?? []))
      }),
      messages: Effect.fn("V2Session.messages")(function* (input) {
        yield* result.get(input.sessionID)
        const direction = input.cursor?.direction ?? "next"
        const requestedOrder = input.order ?? "desc"
        const order = direction === "previous" ? (requestedOrder === "asc" ? "desc" : "asc") : requestedOrder
        const anchor = input.cursor
          ? yield* db
              .select({ seq: SessionMessageTable.seq })
              .from(SessionMessageTable)
              .where(
                and(
                  eq(SessionMessageTable.session_id, input.sessionID),
                  eq(SessionMessageTable.id, input.cursor.id),
                  isNull(SessionMessageTable.time_rewound),
                ),
              )
              .get()
              .pipe(Effect.orDie)
          : undefined
        if (input.cursor && !anchor) return []
        const boundary = anchor
          ? order === "asc"
            ? gt(SessionMessageTable.seq, anchor.seq)
            : lt(SessionMessageTable.seq, anchor.seq)
          : undefined
        const where = boundary
          ? and(eq(SessionMessageTable.session_id, input.sessionID), isNull(SessionMessageTable.time_rewound), boundary)
          : and(eq(SessionMessageTable.session_id, input.sessionID), isNull(SessionMessageTable.time_rewound))
        const query = db
          .select()
          .from(SessionMessageTable)
          .where(where)
          .orderBy(order === "asc" ? asc(SessionMessageTable.seq) : desc(SessionMessageTable.seq))
        const rows = yield* (input.limit === undefined ? query.all() : query.limit(input.limit).all()).pipe(
          Effect.orDie,
        )
        return yield* Effect.forEach(direction === "previous" ? rows.toReversed() : rows, decode)
      }),
      message: Effect.fn("V2Session.message")(function* (input) {
        const stored = yield* store.message(input.messageID)
        return stored?.sessionID === input.sessionID ? stored.message : undefined
      }),
      context: Effect.fn("V2Session.context")(function* (sessionID) {
        yield* result.get(sessionID)
        return yield* store.context(sessionID)
      }),
      events: (input) =>
        Stream.unwrap(
          result
            .get(input.sessionID)
            .pipe(Effect.as(events.durable({ aggregateID: input.sessionID, after: input.after }))),
        ).pipe(Stream.filter((event): event is SessionEvent.DurableEvent => isDurableSessionEvent(event))),
      history: Effect.fn("V2Session.history")(function* (input) {
        yield* result.get(input.sessionID)
        return yield* EventV2.readAggregate(db, {
          ...input,
          aggregateID: input.sessionID,
          manifest: SessionDurable,
        })
      }),
      prompt: Effect.fn("V2Session.prompt")((input) =>
        Effect.uninterruptibleMask(restore =>
          Effect.gen(function* () {
            const source = yield* result.get(input.sessionID)
            if (input.afterRewind && input.prompt.command) {
              return yield* new SessionExecution.OperationError({
                operation: "prompt",
                reason: "invalid",
                message: "A prompt sent after a rewind must use literal content.",
              })
            }
            const messageID = input.id ?? SessionMessage.ID.create()
            const delivery = input.delivery ?? "steer"
            const existing = input.id === undefined ? undefined : yield* SessionInput.find(db, messageID)
            const original = existing && delivery === "queue"
              ? yield* SessionInput.originalQueueAdmission(db, input.sessionID, existing)
              : undefined
            const shouldPreflight = input.resume !== false && existing === undefined
            const prompt = yield* restore(prepare(
              input.sessionID,
              messageID,
              input.prompt,
              original ?? existing,
              existing || !input.prompt.command ? undefined : {
                validateAgent: (agent) => validatePromptAgent(source, agent),
                validateModel: shouldPreflight
                  ? (model) => preflight(source, model).pipe(Effect.map((selected) => selected ?? model))
                  : undefined,
              },
            ))
            const requestedAgent = prompt.route?.agent
            if (requestedAgent !== undefined && existing === undefined)
              yield* restore(validatePromptAgent(source, requestedAgent))
            const current = yield* result.get(input.sessionID)
            if (canonicalHash(current.location) !== canonicalHash(source.location))
              return yield* new SessionExecution.OperationError({ operation: "command", reason: "conflict", message: "Session source changed during prompt preparation" })
            if (shouldPreflight) {
              yield* restore(preflight(current, prompt.route?.model))
              const checked = yield* result.get(input.sessionID)
              if (
                canonicalHash(checked.location) !== canonicalHash(source.location) ||
                (prompt.route?.model === undefined && canonicalHash(checked.model) !== canonicalHash(current.model))
              )
                return yield* new SessionExecution.OperationError({
                  operation: "prompt", reason: "conflict", message: "Session source or model changed during prompt preparation",
                })
            }
            const expected = { sessionID: input.sessionID, messageID, prompt, delivery }
            const admission = {
              id: messageID,
              sessionID: input.sessionID,
              prompt,
              delivery,
            }
            const afterRewind = input.afterRewind
            const beforeAdmit = afterRewind === undefined
              ? undefined
              : () => Effect.gen(function* () {
                  // Sample before the projection reads. Any intervening durable event then
                  // either changes the revision or loses the expected-sequence check.
                  const head = yield* SessionOrganization.afterRewindSequence(db, input.sessionID, afterRewind)
                  if (head === undefined) {
                    return yield* new PromptConflictError({ sessionID: input.sessionID, messageID, checkpointID: afterRewind.checkpointID })
                  }
                  return head
                })
            const admitted = existing ?? (yield* SessionInput.admit(db, events, admission, beforeAdmit).pipe(
              Effect.catchDefect((defect) =>
                defect instanceof SessionInput.LifecycleConflict
                  ? new PromptConflictError({ sessionID: input.sessionID, messageID })
                  : afterRewind && defect instanceof EventV2.AggregateSequenceConflictError
                    ? new PromptConflictError({ sessionID: input.sessionID, messageID, checkpointID: afterRewind.checkpointID })
                    : Effect.die(defect),
              ),
            ))
            const originalAdmission = existing === admitted ? original : delivery === "queue"
              ? yield* SessionInput.originalQueueAdmission(db, input.sessionID, admitted)
              : undefined
            if (!SessionInput.equivalent(originalAdmission ?? admitted, expected))
              return yield* new PromptConflictError({ sessionID: input.sessionID, messageID })
            if (input.resume !== false && (!originalAdmission || admitted.promotedSeq === undefined))
              yield* execution.wake(admitted.sessionID)
            return admitted
          }),
        ).pipe(preparation.withPermit),
      ),
      promptQueue: {
        mutationCommitted: Effect.fn("V2Session.promptQueue.mutationCommitted")(function* (input) {
          yield* result.get(input.sessionID)
          return yield* SessionInput.mutationCommitted(db, input)
        }),
        list: Effect.fn("V2Session.promptQueue.list")(function* (sessionID) {
          yield* result.get(sessionID)
          return yield* SessionInput.listQueued(db, sessionID)
        }),
        update: Effect.fn("V2Session.promptQueue.update")((input) =>
          Effect.uninterruptibleMask(restore =>
            Effect.gen(function* () {
              yield* result.get(input.sessionID)
              const queued = (yield* SessionInput.listQueued(db, input.sessionID)).find(item => item.id === input.messageID && item.admittedSeq === input.expectedAdmittedSeq)
              if (!queued) return yield* new SessionInput.QueuedPromptNotFoundError(input)
              if (input.expectedEditRevision !== undefined && SessionInput.editRevision(queued.prompt) !== input.expectedEditRevision)
                return yield* new SessionInput.QueuedPromptChangedError({ messageID: input.messageID })
              // Check under the permit before command preparation can run substitutions.
              const expected = input.expectedModel
              const current = queued.prompt.route?.model
              if (
                expected &&
                (current?.providerID !== expected.providerID ||
                  current.id !== expected.id ||
                  current.variant !== expected.variant)
              ) {
                return yield* new SessionExecution.OperationError({
                  operation: "promptQueue.update",
                  reason: "conflict",
                  message: "Queued prompt model changed before the edit was applied",
                })
              }
              const prompt = yield* restore(prepare(input.sessionID, input.messageID, input.prompt))
              return yield* SessionInput.updateQueued(db, events, {
                ...input,
                prompt,
              })
            }),
          ).pipe(preparation.withPermit),
        ),
        remove: Effect.fn("V2Session.promptQueue.remove")((input) =>
          Effect.uninterruptible(
            Effect.gen(function* () {
              yield* result.get(input.sessionID)
              yield* SessionInput.removeQueued(db, events, input)
            }),
          ),
        ),
        steer: Effect.fn("V2Session.promptQueue.steer")((input) =>
          Effect.uninterruptible(Effect.gen(function* () {
            yield* result.get(input.sessionID)
            const admitted = yield* SessionInput.steerQueued(db, events, input)
            if (admitted.promotedSeq === undefined) yield* execution.wake(input.sessionID)
            return admitted
          })).pipe(preparation.withPermit),
        ),
      },
      shell: Effect.fn("V2Session.shell")(function* (input) {
        yield* result.get(input.sessionID)
        if (!execution.shell) return yield* new OperationUnavailableError({ operation: "shell" })
        return yield* execution.shell(input)
      }),
      skill: Effect.fn("V2Session.skill")(function* () {
        return yield* new OperationUnavailableError({ operation: "skill" })
      }),
      switchAgent: Effect.fn("V2Session.switchAgent")(function* (input) {
        yield* result.get(input.sessionID)
        yield* events.publish(SessionEvent.AgentSwitched, {
          sessionID: input.sessionID,
          messageID: SessionMessage.ID.create(),
          timestamp: yield* DateTime.now,
          agent: input.agent,
        })
      }),
      switchModel: Effect.fn("V2Session.switchModel")(function* (input) {
        const session = yield* result.get(input.sessionID)
        if (
          session.model?.providerID === input.model.providerID &&
          session.model.id === input.model.id &&
          (session.model.variant ?? "default") === (input.model.variant ?? "default")
        )
          return
        yield* events.publish(SessionEvent.ModelSwitched, {
          sessionID: input.sessionID,
          messageID: SessionMessage.ID.create(),
          timestamp: yield* DateTime.now,
          model: input.model,
        })
      }),
      compact: Effect.fn("V2Session.compact")(function* (input) {
        yield* result.get(input.sessionID)
        if (!execution.compact) return yield* new OperationUnavailableError({ operation: "compact" })
        return yield* execution.compact(input)
      }),
      wait: Effect.fn("V2Session.wait")(function* (sessionID) {
        yield* result.get(sessionID)
        yield* execution
          .wakeAndWait(sessionID)
          .pipe(Effect.mapError(() => new OperationUnavailableError({ operation: "wait" })))
      }),
      active: execution.active,
      resume: Effect.fn("V2Session.resume")(function* (sessionID) {
        yield* result.get(sessionID)
        yield* execution.resume(sessionID)
      }),
      resumeWithCredentials: Effect.fn("V2Session.resumeWithCredentials")(function* (input) {
        yield* result.get(input.sessionID)
        yield* execution.resumeWith({
          sessionID: input.sessionID,
          options: {
            credentialIDs: input.credentialIDs,
            billing: input.billing,
            personalJob: input.personalJob,
            personalJobFinalization: input.personalJobFinalization,
            onSettled: input.onSettled,
            settlementCollector: input.settlementCollector,
          },
        })
      }),
      interrupt: Effect.fn("V2Session.interrupt")((sessionID) =>
        Effect.uninterruptible(execution.interrupt(sessionID)),
      ),
      updateTags: Effect.fn("V2Session.updateTags")(function* (input) {
        yield* result.get(input.sessionID)
        if ((yield* execution.active).has(input.sessionID))
          return yield* new BusyError({ sessionID: input.sessionID, operation: "update tags" })
        return yield* SessionOrganization.updateTags(input).pipe(Effect.provideService(Database.Service, database))
      }),
      checkpoints: {
        create: Effect.fn("V2Session.checkpoints.create")(function* (input) {
          yield* result.get(input.sessionID)
          if ((yield* execution.active).has(input.sessionID))
            return yield* new BusyError({ sessionID: input.sessionID, operation: "create checkpoint" })
          return yield* SessionOrganization.createCheckpoint(input).pipe(
            Effect.provideService(Database.Service, database),
          )
        }),
        list: Effect.fn("V2Session.checkpoints.list")(function* (sessionID) {
          yield* result.get(sessionID)
          return yield* SessionOrganization.listCheckpoints(sessionID).pipe(
            Effect.provideService(Database.Service, database),
          )
        }),
      },
      rewind: {
        preview: Effect.fn("V2Session.rewind.preview")((input) => Effect.gen(function* () {
          yield* result.get(input.sessionID)
          if ((yield* execution.active).has(input.sessionID))
            return yield* new BusyError({ sessionID: input.sessionID, operation: "preview conversation rewind" })
          return yield* SessionOrganization.previewRewind(input).pipe(Effect.provideService(Database.Service, database))
        }).pipe(effect => preparation.withPermit(effect))),
        apply: Effect.fn("V2Session.rewind.apply")((input) => Effect.gen(function* () {
          yield* result.get(input.sessionID)
          if ((yield* execution.active).has(input.sessionID))
            return yield* new BusyError({ sessionID: input.sessionID, operation: "rewind conversation" })
          return yield* SessionOrganization.applyRewind(input, events).pipe(Effect.provideService(Database.Service, database))
        }).pipe(effect => preparation.withPermit(effect))),
        receipt: Effect.fn("V2Session.rewind.receipt")(function* ({ sessionID, requestID }) {
          yield* result.get(sessionID)
          return yield* SessionOrganization.readRewindReceipt(sessionID, requestID).pipe(Effect.provideService(Database.Service, database))
        }),
        latest: Effect.fn("V2Session.rewind.latest")(function* (sessionID) {
          yield* result.get(sessionID)
          return yield* SessionOrganization.latestRewind(sessionID).pipe(Effect.provideService(Database.Service, database))
        }),
      },
      revert: {
        stage: Effect.fn("V2Session.revert.stage")(function* (input) {
          yield* result.get(input.sessionID)
          return yield* new SessionRevert.MutationUnavailableError({ operation: "stage" })
        }),
        clear: Effect.fn("V2Session.revert.clear")(function* (sessionID) {
          yield* result.get(sessionID)
          return yield* new SessionRevert.MutationUnavailableError({ operation: "clear" })
        }),
        commit: Effect.fn("V2Session.revert.commit")(function* (sessionID) {
          yield* result.get(sessionID)
          return yield* new SessionRevert.MutationUnavailableError({ operation: "commit" })
        }),
      },
    })

    return result
  }),
)

const resolvePrompt = (input: PromptInput.Prompt) =>
  Prompt.make({
    text: input.text,
    agents: input.agents,
    scheduledTasks: input.scheduledTasks,
    system: input.system,
    route: input.route,
    command: input.command,
    format: input.format,
    files: input.files?.map((file) => {
      const dataMime = file.uri.match(/^data:([^;,]+)[;,]/i)?.[1]
      const target = URL.canParse(file.uri) ? new URL(file.uri).pathname : (file.name ?? file.uri)
      return {
        ...file,
        mime: file.mime ?? dataMime ?? (target.endsWith("/") ? "application/x-directory" : FSUtil.mimeType(target)),
      }
    }),
  })

export const node = makeGlobalNode({
  service: Service,
  layer: layer.pipe(Layer.orDie),
  deps: [
    Database.node,
    EventV2.node,
    ProjectV2.node,
    SessionExecution.node,
    SessionStore.node,
    LocationServiceMap.node,
    SessionProjector.node,
  ],
})
