import { describe, expect, test } from "bun:test"
import { AgentRuntime, FileSystem, Integration, Permission, Project, Reference, Session, Workspace } from "../src"
import { EventManifest } from "../src/event-manifest"
import { IdeEvent } from "../src/ide-event"
import { McpEvent } from "../src/mcp-event"
import { SessionEvent } from "../src/session-event"
import { SessionStatusEvent } from "../src/session-status-event"
import { SessionTodo } from "../src/session-todo"
import { SessionV1 } from "../src/session-v1"
import { WorkspaceEvent } from "../src/workspace-event"

describe("public event manifest", () => {
  test("owns the complete public event surface", () => {
    expect(EventManifest.ServerDefinitions.length).toBe(142)
    expect(EventManifest.Definitions.length).toBe(171)
    expect(SessionV1.Event.Definitions).toEqual([
      SessionV1.Event.Created,
      SessionV1.Event.Updated,
      SessionV1.Event.Deleted,
      SessionV1.Event.MessageUpdated,
      SessionV1.Event.MessageRemoved,
      SessionV1.Event.PartUpdated,
      SessionV1.Event.PartRemoved,
      SessionV1.Event.PartDelta,
      SessionV1.Event.Diff,
      SessionV1.Event.Error,
    ])
    expect(EventManifest.Latest.size).toBe(EventManifest.Definitions.length)
    expect(EventManifest.Durable.size).toBe(105)
  })

  test("native events retain the canonical pre-step session error without other V1 live events", () => {
    expect(EventManifest.ServerDefinitions.filter((definition) => definition.type === "session.error")).toEqual([
      SessionV1.Event.Error,
    ])
    expect(EventManifest.ServerDefinitions.find((definition) => definition.type === "session.error")).toBe(
      SessionV1.Event.Error,
    )
    const live = SessionV1.Event.Definitions.filter((definition) => definition.durable === undefined)
    const nativeLive = EventManifest.ServerDefinitions.filter((definition) =>
      live.some((event) => event.type === definition.type),
    )
    expect(nativeLive).toEqual([SessionV1.Event.Error])
    expect(SessionV1.Event.Error.durable).toBeUndefined()
    expect(EventManifest.ServerDefinitions).toContain(SessionStatusEvent.Status)
    expect(EventManifest.ServerDefinitions).not.toContain(SessionStatusEvent.Idle)
  })

  test("uses canonical definitions for current public events", () => {
    expect(Session.Event).toBe(SessionEvent)
    expect(Session.Event.Definitions).toBe(SessionEvent.Definitions)
    expect(Workspace.Event).toBe(WorkspaceEvent)
    expect(Workspace.Event.Definitions).toBe(WorkspaceEvent.Definitions)
    expect(EventManifest.Latest.get("session.next.step.ended")).toBe(SessionEvent.Step.Ended)
    expect(EventManifest.Latest.get("session.next.memory.context.prepared")).toBe(SessionEvent.MemoryContextPrepared)
    expect(EventManifest.Latest.get("session.next.context.fusion.prepared")).toBe(SessionEvent.ContextFusionPrepared)
    expect(EventManifest.Latest.get("todo.updated")).toBe(SessionTodo.Event.Updated)
    expect(EventManifest.Latest.get("project.updated")).toBe(Project.Event.Updated)
    expect(EventManifest.ServerDefinitions).toContain(Project.Event.Updated)
    expect(EventManifest.Latest.get("mcp.status.changed")).toBe(McpEvent.StatusChanged)
    expect(EventManifest.ServerDefinitions).toContain(McpEvent.StatusChanged)
    expect(McpEvent.StatusChanged.durable).toBeUndefined()
    expect(Project.Event.Definitions).toEqual([Project.Event.Updated])
    expect(FileSystem.Event.Definitions).toEqual([FileSystem.Event.Edited])
    expect(Integration.Event.Definitions).toEqual([Integration.Event.Updated, Integration.Event.ConnectionUpdated])
    expect(Permission.Event.Definitions).toEqual([Permission.Event.Asked, Permission.Event.Replied])
    expect(Reference.Event.Definitions).toEqual([Reference.Event.Updated])
    expect(EventManifest.Latest.has("ide.installed")).toBe(false)
    expect(IdeEvent.Definitions).toEqual([IdeEvent.Installed])
    const partDeltaIndex = EventManifest.Definitions.indexOf(SessionV1.Event.PartDelta)
    expect(partDeltaIndex).toBeGreaterThanOrEqual(0)
    expect(EventManifest.Definitions.slice(partDeltaIndex, partDeltaIndex + 3)).toEqual([
      SessionV1.Event.PartDelta,
      SessionV1.Event.Diff,
      SessionV1.Event.Error,
    ])
    expect(EventManifest.Durable.has("session.next.step.ended.1")).toBe(false)
    expect(EventManifest.Durable.get("session.next.step.ended.2")).toBe(SessionEvent.Step.Ended)
    expect(EventManifest.Durable.get("session.next.memory.context.prepared.1")).toBe(SessionEvent.MemoryContextPrepared)
    expect(EventManifest.Durable.get("session.next.context.fusion.prepared.1")).toBe(SessionEvent.ContextFusionPrepared)
    expect(EventManifest.Durable.get("session.next.rewind.recorded.1")).toBe(SessionEvent.RewindRecorded)
    expect(EventManifest.Durable.get("agent.action.authorization-granted.1")).toBe(
      AgentRuntime.Event.ActionAuthorizationGranted,
    )
  })
})
