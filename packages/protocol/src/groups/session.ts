import { SessionMessage } from "@arforge-ai/schema/session-message"
import { SessionInput } from "@arforge-ai/schema/session-input"
import { PromptInput } from "@arforge-ai/schema/prompt-input"
import { Session } from "@arforge-ai/schema/session"
import { Project } from "@arforge-ai/schema/project"
import { AbsolutePath, NonNegativeInt, PositiveInt, RelativePath, optional, statics } from "@arforge-ai/schema/schema"
import { Workspace } from "@arforge-ai/schema/workspace"
import { Context, Effect, Encoding, Result, Schema, Struct } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiMiddleware, HttpApiSchema, OpenApi } from "effect/unstable/httpapi"
import {
  CheckpointNotFoundError,
  ConflictError,
  InvalidCursorError,
  InvalidRequestError,
  MessageNotFoundError,
  ServiceUnavailableError,
  SessionNotFoundError,
  UnknownError,
} from "../errors"
import { Agent } from "@arforge-ai/schema/agent"
import { Model } from "@arforge-ai/schema/model"
import { Location } from "@arforge-ai/schema/location"
import { Revert } from "@arforge-ai/schema/revert"
import { SessionEvent } from "@arforge-ai/schema/session-event"
import { SessionOrganization } from "@arforge-ai/schema/session-organization"

const SessionsQueryFields = {
  workspace: Workspace.ID.pipe(Schema.optional),
  limit: Schema.NumberFromString.pipe(Schema.decodeTo(PositiveInt), Schema.optional).annotate({
    description: "Maximum number of sessions to return. Defaults to the newest 50 sessions.",
  }),
  order: Schema.optional(Schema.Union([Schema.Literal("asc"), Schema.Literal("desc")])).annotate({
    description: "Session order for the first page. Use desc for newest first or asc for oldest first.",
  }),
  search: Schema.optional(Schema.String),
  tags: Schema.optional(Schema.String).annotate({
    description: "Comma-separated session tags; all requested tags must match.",
  }),
}

const SessionsDirectoryQuery = Schema.Struct({
  ...SessionsQueryFields,
  directory: AbsolutePath,
})

const SessionsProjectQuery = Schema.Struct({
  ...SessionsQueryFields,
  project: Project.ID,
  subpath: RelativePath.pipe(Schema.optional),
})

const SessionsAllQuery = Schema.Struct(SessionsQueryFields)

const withCursor = <Fields extends Schema.Struct.Fields>(schema: Schema.Struct<Fields>) =>
  schema.mapFields((fields) => ({
    ...Struct.omit(fields, ["limit"]),
    anchor: Session.ListAnchor,
  }))

const SessionsCursorInput = Schema.Union([
  withCursor(SessionsDirectoryQuery),
  withCursor(SessionsProjectQuery),
  withCursor(SessionsAllQuery),
])
const SessionsCursorJson = Schema.fromJsonString(SessionsCursorInput)
const encodeSessionsCursor = Schema.encodeSync(SessionsCursorJson)
const decodeSessionsCursor = Schema.decodeUnknownEffect(SessionsCursorJson)
const invalidCursor = "Invalid cursor" as const

export const SessionsCursor = Schema.String.pipe(
  Schema.brand("SessionsCursor"),
  statics((schema) => {
    const make = schema.make.bind(schema)
    return {
      make: (input: typeof SessionsCursorInput.Type) => make(Encoding.encodeBase64Url(encodeSessionsCursor(input))),
      parse: (input: string) =>
        Effect.suspend(() => {
          const result = Encoding.decodeBase64UrlString(input)
          return Result.isFailure(result)
            ? Effect.fail(invalidCursor)
            : decodeSessionsCursor(result.success).pipe(Effect.mapError(() => invalidCursor))
        }),
    }
  }),
)
export type SessionsCursor = typeof SessionsCursor.Type

const SessionActive = Schema.Struct({
  type: Schema.Literal("running"),
}).annotate({ identifier: "SessionActive" })

const SessionHistoryLimit = PositiveInt.check(Schema.isLessThanOrEqualTo(100))

export const SessionHistoryQuery = Schema.Struct({
  limit: Schema.NumberFromString.pipe(Schema.decodeTo(SessionHistoryLimit), Schema.optional),
  after: Schema.NumberFromString.pipe(Schema.decodeTo(NonNegativeInt), Schema.optional),
})

const SessionsQueryCursor = SessionsCursor.annotate({
  description: "Opaque pagination cursor returned as cursor.previous or cursor.next in the previous response.",
})

export const SessionsQuery = Schema.Struct({
  ...SessionsQueryFields,
  directory: AbsolutePath.pipe(Schema.optional),
  project: Project.ID.pipe(Schema.optional),
  subpath: RelativePath.pipe(Schema.optional),
  cursor: SessionsQueryCursor.pipe(Schema.optional),
}).annotate({ identifier: "SessionsQuery" })

export const makeSessionGroup = <I extends HttpApiMiddleware.AnyId, S>(sessionLocationMiddleware: Context.Key<I, S>) =>
  HttpApiGroup.make("server.session")
    .add(
      HttpApiEndpoint.get("session.list", "/api/session", {
        query: SessionsQuery,
        success: Schema.Struct({
          data: Schema.Array(Session.Info),
          cursor: Schema.Struct({
            previous: SessionsCursor.pipe(Schema.optional),
            next: SessionsCursor.pipe(Schema.optional),
          }),
        }).annotate({ identifier: "SessionsResponse" }),
        error: [InvalidCursorError, InvalidRequestError],
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "v2.session.list",
          summary: "List sessions",
          description:
            "Retrieve sessions in the requested order. Items keep that order across pages; use cursor.next or cursor.previous to move through the ordered list.",
        }),
      ),
    )
    .add(
      HttpApiEndpoint.post("session.create", "/api/session", {
        payload: Schema.Struct({
          id: Session.ID.pipe(Schema.optional),
          agent: Agent.ID.pipe(Schema.optional),
          model: Model.Ref.pipe(Schema.optional),
          location: Location.Ref.pipe(Schema.optional),
        }),
        success: Schema.Struct({ data: Session.Info }),
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "v2.session.create",
          summary: "Create session",
          description: "Create a session at the requested location.",
        }),
      ),
    )
    .add(
      HttpApiEndpoint.get("session.active", "/api/session/active", {
        success: Schema.Struct({ data: Schema.Record(Session.ID, SessionActive) }),
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "v2.session.active",
          summary: "List active sessions",
          description:
            "Retrieve foreground Session drains currently owned by this Arforge process. Sessions absent from the result are inactive.",
        }),
      ),
    )
    .add(
      HttpApiEndpoint.get("session.get", "/api/session/:sessionID", {
        params: { sessionID: Session.ID },
        success: Schema.Struct({ data: Session.Info }),
        error: SessionNotFoundError,
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.get",
            summary: "Get session",
            description: "Retrieve a session by ID.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.post("session.fork", "/api/session/:sessionID/fork", {
        params: { sessionID: Session.ID },
        payload: Schema.Struct({
          messageID: optional(SessionMessage.ID),
          branchID: optional(Session.ID),
        }),
        success: Schema.Struct({ data: Session.Info }),
        error: [SessionNotFoundError, MessageNotFoundError, ConflictError, UnknownError],
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.fork",
            summary: "Fork a conversation",
            description: "Copy the conversation into a new session. If a message is specified, copy only the messages preceding it.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.post("session.rename", "/api/session/:sessionID/rename", {
        params: { sessionID: Session.ID },
        payload: Schema.Struct({ title: Schema.String, expectedTitle: optional(Schema.String) }),
        success: HttpApiSchema.NoContent,
        error: [InvalidRequestError, SessionNotFoundError, ConflictError],
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.rename",
            summary: "Rename session",
            description: "Commit a manual title without changing other session metadata.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.put("session.tagsUpdate", "/api/session/:sessionID/tags", {
        params: { sessionID: Session.ID },
        payload: Schema.Struct({
          tags: SessionOrganization.Tags,
          expectedTags: SessionOrganization.Tags.pipe(Schema.optional),
        }),
        success: Schema.Struct({ data: SessionOrganization.Tags }),
        error: [ConflictError, InvalidRequestError, SessionNotFoundError],
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.tags.update",
            summary: "Replace session tags",
            description: "Replace the bounded tag set while the session is idle.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.post("session.checkpointCreate", "/api/session/:sessionID/checkpoint", {
        params: { sessionID: Session.ID },
        payload: Schema.Struct({ label: SessionOrganization.CheckpointLabel }),
        success: Schema.Struct({ data: SessionOrganization.Checkpoint }),
        error: [ConflictError, SessionNotFoundError],
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.checkpoint.create",
            summary: "Create conversation checkpoint",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.get("session.checkpointList", "/api/session/:sessionID/checkpoint", {
        params: { sessionID: Session.ID },
        success: Schema.Struct({ data: Schema.Array(SessionOrganization.Checkpoint) }),
        error: SessionNotFoundError,
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.checkpoint.list",
            summary: "List conversation checkpoints",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.post("session.rewindPreview", "/api/session/:sessionID/rewind/preview", {
        params: { sessionID: Session.ID },
        payload: SessionOrganization.RewindTarget,
        success: Schema.Struct({ data: SessionOrganization.RewindPreview }),
        error: [CheckpointNotFoundError, MessageNotFoundError, ConflictError, SessionNotFoundError],
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.rewind.preview",
            summary: "Preview conversation rewind",
            description: "Preview an archival conversation-only rewind without changing workspace side effects.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.post("session.rewindApply", "/api/session/:sessionID/rewind/apply", {
        params: { sessionID: Session.ID },
        payload: SessionOrganization.RewindApplyInput,
        success: Schema.Struct({ data: SessionOrganization.RewindResult }),
        error: [CheckpointNotFoundError, MessageNotFoundError, ConflictError, SessionNotFoundError],
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.rewind.apply",
            summary: "Apply conversation rewind",
            description:
              "Archive messages after a checkpoint using a concurrency token. Files, commands, Git, and external effects are unchanged.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.get("session.rewindReceipt", "/api/session/:sessionID/rewind/receipt/:requestID", {
        params: { sessionID: Session.ID, requestID: SessionMessage.ID },
        success: Schema.Struct({ data: Schema.NullOr(SessionOrganization.RewindResult) }),
        error: SessionNotFoundError,
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(OpenApi.annotations({
          identifier: "v2.session.rewind.receipt",
          summary: "Read the receipt of a committed conversation rewind",
        })),
    )
    .add(
      HttpApiEndpoint.get("session.rewindLatest", "/api/session/:sessionID/rewind/latest", {
        params: { sessionID: Session.ID },
        success: Schema.Struct({ data: Schema.NullOr(SessionOrganization.RewindCursor) }),
        error: SessionNotFoundError,
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(OpenApi.annotations({
          identifier: "v2.session.rewind.latest",
          summary: "Read the latest conversation rewind cursor",
        })),
    )
    .add(
      HttpApiEndpoint.post("session.switchAgent", "/api/session/:sessionID/agent", {
        params: { sessionID: Session.ID },
        payload: Schema.Struct({ agent: Agent.ID }),
        success: HttpApiSchema.NoContent,
        error: SessionNotFoundError,
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.switchAgent",
            summary: "Switch session agent",
            description: "Switch the agent used by subsequent provider turns.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.post("session.switchModel", "/api/session/:sessionID/model", {
        params: { sessionID: Session.ID },
        payload: Schema.Struct({ model: Model.Ref }),
        success: HttpApiSchema.NoContent,
        error: SessionNotFoundError,
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.switchModel",
            summary: "Switch session model",
            description: "Switch the model used by subsequent provider turns.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.post("session.prompt", "/api/session/:sessionID/prompt", {
        params: { sessionID: Session.ID },
        payload: Schema.Struct({
          id: SessionMessage.ID.pipe(Schema.optional),
          prompt: PromptInput.Prompt,
          delivery: SessionInput.Delivery.pipe(Schema.optional),
          resume: Schema.Boolean.pipe(Schema.optional),
          afterRewind: optional(SessionOrganization.AfterRewind),
        }),
        success: Schema.Struct({ data: SessionInput.Admitted }),
        error: [ConflictError, InvalidRequestError, ServiceUnavailableError, SessionNotFoundError],
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.prompt",
            summary: "Send message",
            description: "Validate the selected model for fresh execution, then durably admit the input and schedule the agent loop unless resume is false.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.post("session.shell", "/api/session/:sessionID/shell", {
        params: { sessionID: Session.ID },
        payload: Schema.Struct({
          id: SessionMessage.ID.pipe(Schema.optional),
          command: Schema.String,
          agent: Schema.String.pipe(Schema.optional),
          model: Model.Ref.pipe(Schema.optional),
        }),
        success: HttpApiSchema.NoContent,
        error: [ConflictError, InvalidRequestError, SessionNotFoundError, ServiceUnavailableError],
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(OpenApi.annotations({ identifier: "v2.session.shell", summary: "Run direct Shell", description: "Run a source-bound direct Shell command through the session execution owner and its permission gateway." })),
    )
    .add(
      HttpApiEndpoint.post("session.command", "/api/session/:sessionID/command", {
        params: { sessionID: Session.ID },
        payload: Schema.Struct({
          id: SessionMessage.ID.pipe(Schema.optional),
          command: Schema.String,
          arguments: Schema.String.pipe(Schema.optional),
          agent: Schema.String.pipe(Schema.optional),
          model: Model.Ref.pipe(Schema.optional),
          files: Schema.Array(PromptInput.FileAttachment).pipe(Schema.optional),
          delivery: SessionInput.Delivery.pipe(Schema.optional),
          resume: Schema.Boolean.pipe(Schema.optional),
        }),
        success: Schema.Struct({ data: SessionInput.Admitted }),
        error: [ConflictError, InvalidRequestError, SessionNotFoundError, ServiceUnavailableError],
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(OpenApi.annotations({ identifier: "v2.session.command", summary: "Send named command", description: "Resolve a named command before canonical durable admission; execution shares the existing session runner." })),
    )
    .add(
      HttpApiEndpoint.get("session.promptQueueList", "/api/session/:sessionID/prompt/queue", {
        params: { sessionID: Session.ID },
        success: Schema.Struct({ data: Schema.Array(SessionInput.Queued) }),
        error: SessionNotFoundError,
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.promptQueueList",
            summary: "List queued prompts",
            description: "List unpromoted durable queue entries in admission order.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.patch("session.promptQueueUpdate", "/api/session/:sessionID/prompt/queue/:messageID", {
        params: { sessionID: Session.ID, messageID: SessionMessage.ID },
        payload: Schema.Struct({
          expectedAdmittedSeq: NonNegativeInt,
          expectedEditRevision: SessionInput.EditRevision.pipe(optional),
          editRequestID: SessionInput.EditRequestID.pipe(optional),
          expectedModel: Model.Ref.pipe(optional),
          prompt: PromptInput.Prompt,
        }),
        success: Schema.Struct({ data: SessionInput.Queued }),
        error: [ConflictError, InvalidRequestError, ServiceUnavailableError, MessageNotFoundError, SessionNotFoundError],
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.promptQueueUpdate",
            summary: "Update queued prompt",
            description: "Replace one unpromoted queue entry without changing its FIFO position. An expected edit revision guards the saved content. An expected model guards the saved model route.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.get("session.promptQueueUpdateReceipt", "/api/session/:sessionID/prompt/queue/:messageID/edit-receipt", {
        params: { sessionID: Session.ID, messageID: SessionMessage.ID },
        query: {
          expectedAdmittedSeq: Schema.NumberFromString.pipe(Schema.decodeTo(NonNegativeInt)),
          editRequestID: SessionInput.EditRequestID,
        },
        success: Schema.Struct({ data: Schema.Boolean }),
        error: SessionNotFoundError,
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(OpenApi.annotations({
          identifier: "v2.session.promptQueueUpdateReceipt",
          summary: "Check whether the specific queue edit was saved",
        })),
    )
    .add(
      HttpApiEndpoint.delete("session.promptQueueRemove", "/api/session/:sessionID/prompt/queue/:messageID", {
        params: { sessionID: Session.ID, messageID: SessionMessage.ID },
        payload: Schema.Struct({ expectedAdmittedSeq: NonNegativeInt, expectedEditRevision: SessionInput.EditRevision.pipe(optional) }),
        success: HttpApiSchema.NoContent,
        error: [ConflictError, MessageNotFoundError, SessionNotFoundError],
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.promptQueueRemove",
            summary: "Remove queued prompt",
            description: "Remove one unpromoted durable queue entry. An expected edit revision guards the reviewed content.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.get("session.promptQueueRemoveReceipt", "/api/session/:sessionID/prompt/queue/:messageID/removal", {
        params: { sessionID: Session.ID, messageID: SessionMessage.ID },
        query: { expectedAdmittedSeq: Schema.NumberFromString.pipe(Schema.decodeTo(NonNegativeInt)), expectedEditRevision: SessionInput.EditRevision },
        success: Schema.Struct({ data: Schema.Boolean }),
        error: SessionNotFoundError,
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(OpenApi.annotations({
          identifier: "v2.session.promptQueueRemoveReceipt",
          summary: "Check whether the reviewed queued prompt was removed",
        })),
    )
    .add(
      HttpApiEndpoint.post("session.promptQueueSteer", "/api/session/:sessionID/prompt/queue/:messageID/steer", {
        params: { sessionID: Session.ID, messageID: SessionMessage.ID },
        payload: Schema.Struct({ expectedAdmittedSeq: NonNegativeInt, expectedEditRevision: SessionInput.EditRevision.pipe(optional) }),
        success: Schema.Struct({ data: SessionInput.Admitted }),
        error: [ConflictError, MessageNotFoundError, SessionNotFoundError],
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(OpenApi.annotations({
          identifier: "v2.session.promptQueueSteer",
          summary: "Steer a queued prompt",
          description: "Move one unpromoted durable queue entry to the next steer boundary without interrupting execution. An expected edit revision guards the reviewed content.",
        })),
    )
    .add(
      HttpApiEndpoint.get("session.promptQueueSteerReceipt", "/api/session/:sessionID/prompt/queue/:messageID/steer", {
        params: { sessionID: Session.ID, messageID: SessionMessage.ID },
        query: { expectedAdmittedSeq: Schema.NumberFromString.pipe(Schema.decodeTo(NonNegativeInt)), expectedEditRevision: SessionInput.EditRevision },
        success: Schema.Struct({ data: Schema.Boolean }),
        error: SessionNotFoundError,
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(OpenApi.annotations({
          identifier: "v2.session.promptQueueSteerReceipt",
          summary: "Check whether the reviewed queued prompt was accepted for steering",
        })),
    )
    .add(
      HttpApiEndpoint.post("session.compact", "/api/session/:sessionID/compact", {
        params: { sessionID: Session.ID },
        payload: Schema.Struct({
          model: Model.Ref.pipe(Schema.optional),
          requestID: Schema.String.check(Schema.isPattern(/^[0-9a-f-]{1,64}$/i)).pipe(Schema.optional),
          expectedContext: Schema.String.pipe(Schema.optional),
          expectedDirectory: AbsolutePath.pipe(Schema.optional),
        }),
        success: HttpApiSchema.NoContent,
        error: [ConflictError, InvalidRequestError, SessionNotFoundError, ServiceUnavailableError],
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.compact",
            summary: "Compact session",
            description: "Compact a session conversation through its transaction/checkpoint owner. Returns empty 204 only after committed settlement; an expectedContext projection rejects a stale preview before provider work.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.post("session.wait", "/api/session/:sessionID/wait", {
        params: { sessionID: Session.ID },
        success: HttpApiSchema.NoContent,
        error: [SessionNotFoundError, ServiceUnavailableError],
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.wait",
            summary: "Wait for session",
            description: "Wait for a session agent loop to become idle.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.post("session.revert.stage", "/api/session/:sessionID/revert/stage", {
        params: { sessionID: Session.ID },
        payload: Schema.Struct({ messageID: SessionMessage.ID, files: Schema.Boolean.pipe(Schema.optional) }),
        success: Schema.Struct({ data: Revert.State }),
        error: [MessageNotFoundError, SessionNotFoundError, ServiceUnavailableError, UnknownError],
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.revert.stage",
            summary: "Stage session revert",
            description:
              "Disabled until session restore executes through the sealed control-plane worker; no file changes are applied.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.post("session.revert.clear", "/api/session/:sessionID/revert/clear", {
        params: { sessionID: Session.ID },
        success: HttpApiSchema.NoContent,
        error: [SessionNotFoundError, ServiceUnavailableError, UnknownError],
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.revert.clear",
            summary: "Clear staged revert",
            description:
              "Disabled until session restore executes through the sealed control-plane worker; no file changes are applied.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.post("session.revert.commit", "/api/session/:sessionID/revert/commit", {
        params: { sessionID: Session.ID },
        success: HttpApiSchema.NoContent,
        error: [SessionNotFoundError, ServiceUnavailableError],
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.revert.commit",
            summary: "Commit staged revert",
            description: "Disabled until session restore executes through the sealed control-plane worker.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.get("session.context", "/api/session/:sessionID/context", {
        params: { sessionID: Session.ID },
        success: Schema.Struct({ data: Schema.Array(SessionMessage.Message) }),
        error: [SessionNotFoundError, UnknownError],
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.context",
            summary: "Get session context",
            description: "Retrieve the active context messages for a session (all messages after the last compaction).",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.get("session.history", "/api/session/:sessionID/history", {
        params: { sessionID: Session.ID },
        query: SessionHistoryQuery,
        success: Schema.Struct({
          data: Schema.Array(SessionEvent.Durable),
          hasMore: Schema.Boolean,
        }).annotate({ identifier: "SessionHistory" }),
        error: SessionNotFoundError,
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.history",
            summary: "Get session history",
            description:
              "Read one finite page of public durable Session events after an exclusive aggregate sequence. Newly committed events may appear on later pages.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.get("session.events", "/api/session/:sessionID/event", {
        params: { sessionID: Session.ID },
        query: {
          after: Schema.NumberFromString.pipe(Schema.decodeTo(NonNegativeInt), Schema.optional),
        },
        success: HttpApiSchema.StreamSse({ data: SessionEvent.Durable }),
        error: SessionNotFoundError,
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.events",
            summary: "Subscribe to session events",
            description: "Replay durable events after an aggregate sequence, then continue with new durable events.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.post("session.interrupt", "/api/session/:sessionID/interrupt", {
        params: { sessionID: Session.ID },
        success: HttpApiSchema.NoContent,
        error: SessionNotFoundError,
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.interrupt",
            summary: "Interrupt session execution",
            description: "Interrupt active execution owned by this Arforge process. Idle interruption is a no-op.",
          }),
        ),
    )
    .add(
      HttpApiEndpoint.get("session.message", "/api/session/:sessionID/message/:messageID", {
        params: { sessionID: Session.ID, messageID: SessionMessage.ID },
        success: Schema.Struct({ data: SessionMessage.Message }),
        error: [SessionNotFoundError, MessageNotFoundError],
      })
        .middleware(sessionLocationMiddleware)
        .annotateMerge(
          OpenApi.annotations({
            identifier: "v2.session.message",
            summary: "Get session message",
            description: "Retrieve one projected message owned by the Session.",
          }),
        ),
    )
    .annotateMerge(
      OpenApi.annotations({
        title: "sessions",
        description: "Experimental session routes.",
      }),
    )
