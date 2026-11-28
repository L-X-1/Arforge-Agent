// Arforge publish boundary for core events. Attach routed instance location
// so direct EventV2 consumers can isolate directory/workspace streams.
import { LayerNode } from "@arforge-ai/core/effect/layer-node"
import { InstanceRef, WorkspaceRef } from "@/effect/instance-ref"
import { GlobalBus } from "@/bus/global"
import { Database } from "@arforge-ai/core/database/database"
import { EventV2 } from "@arforge-ai/core/event"
import { Location } from "@arforge-ai/core/location"
import { Project } from "@arforge-ai/core/project"
import { AbsolutePath } from "@arforge-ai/core/schema"
import { Project as ProjectSchema } from "@arforge-ai/schema/project"
import { AgentRuntime } from "@arforge-ai/schema/agent-runtime"
import { SessionEvent } from "@arforge-ai/schema/session-event"
import { Context, Effect, Layer } from "effect"

export class Service extends Context.Service<Service, EventV2.Interface>()("@arforge/EventV2Bridge") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const events = yield* EventV2.Service

    const publish: EventV2.Interface["publish"] = (definition, data, options) =>
      Effect.gen(function* () {
        if (definition.type === ProjectSchema.Event.Updated.type) {
          // Project metadata belongs to the principal across all open directories.
          return yield* events.publish(definition, data).pipe(
            Effect.updateContext((context: Context.Context<never>) => Context.omit(Location.Service)(context)),
          )
        }
        if (options?.location) return yield* events.publish(definition, data, options)
        const ctx = yield* InstanceRef
        if (!ctx) return yield* events.publish(definition, data, options)
        const workspaceID = yield* WorkspaceRef
        return yield* events.publish(definition, data, {
          ...options,
          location: new Location.Info({
            directory: AbsolutePath.make(ctx.directory),
            ...(workspaceID ? { workspaceID } : {}),
            project: { id: Project.ID.make(ctx.project.id), directory: AbsolutePath.make(ctx.worktree) },
          }),
        })
      })

    const unsubscribe = yield* events.listen((event) =>
      Effect.gen(function* () {
        // A rewind receipt is scoped to the authenticated native stream.
        if (event.type === SessionEvent.RewindRecorded.type) return
        if (event.type === ProjectSchema.Event.Updated.type) {
          const principal = yield* Database.CurrentPrincipal
          if (!principal) return
          const data = event.data as EventV2.Data<typeof ProjectSchema.Event.Updated>
          GlobalBus.emit("event", {
            directory: "global",
            project: data.id,
            principal,
            payload: { id: event.id, type: event.type, properties: data },
          })
          return
        }
        const ctx = yield* InstanceRef
        const workspaceID = (yield* WorkspaceRef) ?? event.location?.workspaceID
        const approval = AgentRuntime.ControlEvent.isApprovalType(event.type)
        const principal = approval ? (yield* Database.CurrentPrincipal) ?? Database.DefaultLocalPrincipal : undefined
        GlobalBus.emit("event", {
          directory: event.location?.directory ?? ctx?.directory,
          project: ctx?.project.id,
          workspace: workspaceID,
          ...(principal ? { principal } : {}),
          payload: { id: event.id, type: event.type, properties: event.data },
        })
        // Approval payloads have a scoped list/reply API and need no legacy sync replay.
        if (event.durable === undefined || approval) return
        GlobalBus.emit("event", {
          directory: event.location?.directory ?? ctx?.directory,
          project: ctx?.project.id,
          workspace: workspaceID,
          payload: {
            type: "sync",
            syncEvent: {
              id: event.id,
              type: EventV2.versionedType(event.type, event.durable.version),
              seq: event.durable.seq,
              aggregateID: event.durable.aggregateID,
              data: event.data,
            },
          },
        })
      }),
    )
    yield* Effect.addFinalizer(() => unsubscribe)

    return Service.of({ ...events, publish })
  }),
)

export const node = LayerNode.make({ service: Service, layer: layer, deps: [EventV2.node] })

export * as EventV2Bridge from "./event-v2-bridge"
