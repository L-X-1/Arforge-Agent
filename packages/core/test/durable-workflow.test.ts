import { describe, expect } from "bun:test"
import { AgentRuntime } from "@arforge-ai/schema/agent-runtime"
import { SessionSchema } from "@arforge-ai/core/session/schema"
import { Database } from "@arforge-ai/core/database/database"
import { AppNodeBuilder } from "@arforge-ai/core/effect/app-node-builder"
import { EventV2 } from "@arforge-ai/core/event"
import { LayerNode } from "@arforge-ai/core/effect/layer-node"
import { DurableRun } from "@arforge-ai/core/runtime/durable-run"
import { DurableWorkflowGraphRuntime } from "@arforge-ai/core/analysis/durable-workflow"
import {
  schedulingRequestDigest,
  workflowSchedulingRequest,
  type MultiAgentBenefitEvidence,
  type MultiAgentBenefitPolicy,
} from "@arforge-ai/core/runtime/multi-agent-scheduling"
import { Effect } from "effect"
import { testEffect } from "./lib/effect"
import type { WorkflowDefinition } from "@arforge-ai/core/analysis/workflow-graph"

const runtimeLayer = AppNodeBuilder.build(LayerNode.group([Database.node, EventV2.node, DurableRun.node]))
const it = testEffect(runtimeLayer)

const definition: WorkflowDefinition = {
  schema_version: 1,
  name: "durable-release",
  description: "Durable workflow test",
  source_path: ".arforge/workflows/release.json",
  steps: [
    {
      id: "agent",
      title: "Agent",
      prompt: "inspect",
      depends_on: [],
      continue_on_error: false,
      kind: "agent",
      max_attempts: 1,
      when_step: "",
      when_statuses: [],
      access: "read",
    },
    {
      id: "approval",
      title: "Approval",
      prompt: "Approve release",
      depends_on: ["agent"],
      continue_on_error: false,
      kind: "approval",
      max_attempts: 1,
      when_step: "",
      when_statuses: [],
      access: "read",
    },
    {
      id: "checkpoint",
      title: "Checkpoint",
      prompt: "released",
      depends_on: ["approval"],
      continue_on_error: false,
      kind: "checkpoint",
      max_attempts: 1,
      when_step: "",
      when_statuses: [],
      access: "read",
    },
  ],
}

const agentDefinition = (name: string, access: "read" | "write" = "read"): WorkflowDefinition => ({
  schema_version: 1,
  name,
  description: "workflow concurrency test",
  source_path: `.arforge/workflows/${name}.json`,
  steps: [
    {
      id: "agent",
      title: "Agent",
      prompt: "inspect",
      depends_on: [],
      continue_on_error: false,
      kind: "agent",
      max_attempts: 1,
      when_step: "",
      when_statuses: [],
      access,
    },
  ],
})

describe("DurableWorkflowGraphRuntime", () => {
  for (const boundary of ["dispatch", "child binding", "settlement", "pause"] as const) {
    it.effect(`preserves an approval that arrives during workflow ${boundary}`, () =>
      Effect.gen(function* () {
        const durableRun = yield* DurableRun.Service
        const atWrite = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        let delayCheckpoint = false
        let runnerCalls = 0
        const runtime = new DurableWorkflowGraphRuntime({
          durableRun: {
            ...durableRun,
            checkpoint(input) {
              const publish = durableRun.checkpoint(input)
              if (delayCheckpoint) {
                delayCheckpoint = false
                atWrite.resolve()
                return Effect.promise(() => release.promise).pipe(Effect.andThen(publish))
              }
              return publish.pipe(Effect.tap((checkpoint) => Effect.sync(() => {
                const nodes = checkpoint.state.nodes as
                  | Record<string, { status: string; child_run_id?: string }>
                  | undefined
                if (nodes?.approval?.status !== "waiting_approval") return
                const agent = nodes.agent
                if (boundary === "dispatch" && agent?.status === "pending") delayCheckpoint = true
                if (boundary === "child binding" && agent?.status === "running" && !agent.child_run_id)
                  delayCheckpoint = true
              })))
            },
            transition(input) {
              const transition = durableRun.transition(input)
              if (boundary !== "pause" || input.reason !== "workflow awaits approval") return transition
              atWrite.resolve()
              return Effect.promise(() => release.promise).pipe(Effect.andThen(transition))
            },
          },
          runner: async () => {
            runnerCalls++
            if (boundary === "settlement") delayCheckpoint = true
            return "independent result"
          },
        })
        const reviewer = new DurableWorkflowGraphRuntime({ durableRun })
        const { run_id: runID } = yield* Effect.promise(() =>
          runtime.createRun({
            definition: {
              ...definition,
              steps: definition.steps.map((step) => {
                if (step.kind === "approval") return { ...step, depends_on: [] }
                if (boundary === "pause" && step.kind === "agent") return { ...step, kind: "checkpoint" }
                return step
              }),
            },
            sessionId: SessionSchema.ID.create(),
            workspace: "E:/isolated-workflow-worker-order",
            permissionMode: "plan",
            maxParallel: 1,
          }),
        )
        yield* Effect.promise(() => runtime.start(runID))
        yield* Effect.promise(async () => {
          await atWrite.promise
          try {
            await reviewer.decideApproval(runID, "approval", true, "approved while the worker is active")
          } finally {
            release.resolve()
          }
        })
        const result = yield* Effect.promise(async () => {
          for (let attempt = 0; attempt < 100; attempt++) {
            const current = await runtime.getRun(runID)
            if (!["running", "waiting_approval", "verifying", "planned"].includes(current.status)) return current
            await Bun.sleep(20)
          }
          return runtime.getRun(runID)
        })
        const events = yield* Effect.promise(() => runtime.events(runID, 0, 100))
        const accepted = events.items.filter((event) => event.event_type === "node.approved")
        expect({ state: result.status, approvals: accepted.length }).toEqual({ state: "completed", approvals: 1 })
        expect(runnerCalls).toBe(boundary === "pause" ? 0 : 1)
        const nodes = yield* Effect.promise(() => runtime.nodesFor(runID))
        expect(nodes.get("checkpoint")?.status).toBe("completed")
        if (boundary !== "pause") expect(nodes.get("agent")?.output).toBe("independent result")
      }),
    )
  }

  for (const winner of ["approval", "cancellation"] as const) {
    it.effect(`keeps a late approval decision from overwriting an earlier ${winner}`, () =>
      Effect.gen(function* () {
        const durableRun = yield* DurableRun.Service
        const runtime = new DurableWorkflowGraphRuntime({ durableRun })
        const { run_id: runID } = yield* Effect.promise(() =>
          runtime.createRun({
            definition: {
              ...definition,
              steps: definition.steps.map((step) => (step.kind === "agent" ? { ...step, kind: "checkpoint" } : step)),
            },
            sessionId: SessionSchema.ID.create(),
            workspace: "E:/isolated-workflow-decision-order",
            permissionMode: "plan",
            maxParallel: 1,
          }),
        )
        yield* Effect.promise(() => runtime.start(runID))
        expect((yield* Effect.promise(() => runtime.wait(runID, 5_000))).status).toBe("waiting_approval")

        const entered = Promise.withResolvers<void>()
        const resumeWrite = Promise.withResolvers<void>()
        const late = new DurableWorkflowGraphRuntime({
          durableRun: {
            ...durableRun,
            checkpoint(input) {
              entered.resolve()
              return Effect.promise(() => resumeWrite.promise).pipe(Effect.andThen(durableRun.checkpoint(input)))
            },
          },
        })
        const outcome = yield* Effect.promise(async () => {
          const decision = late.decideApproval(runID, "approval", false).catch((error: unknown) => error)
          await entered.promise
          try {
            if (winner === "approval") await runtime.decideApproval(runID, "approval", true)
            else await runtime.cancel(runID)
            await runtime.wait(runID, 5_000)
          } finally {
            resumeWrite.resolve()
          }
          return decision
        })
        const events = yield* Effect.promise(() => runtime.events(runID, 0, 100))
        const decisions = events.items
          .map((event) => event.event_type)
          .filter((type) => type === "node.approved" || type === "node.rejected")
        expect(decisions).toEqual(winner === "approval" ? ["node.approved"] : [])
        expect(outcome).toMatchObject({ code: "WORKFLOW_STATE_CHANGED" })
        const run = yield* Effect.promise(() => runtime.getRun(runID))
        expect(run.status).toBe(winner === "approval" ? "completed" : "cancelled")
      }),
    )
  }

  it.effect("projects cancellation over a persisted approval gate and rejects a late decision", () =>
    Effect.gen(function* () {
      const durableRun = yield* DurableRun.Service
      const runtime = new DurableWorkflowGraphRuntime({
        durableRun,
        ownerId: "cancel-approval",
        runner: async () => { throw new Error("Checkpoint workflow cannot invoke an agent") },
      })
      const created = yield* Effect.promise(() =>
        runtime.createRun({
          definition: {
            ...definition,
            steps: definition.steps.map((step) => step.kind === "agent" ? { ...step, kind: "checkpoint" } : step),
          },
          sessionId: SessionSchema.ID.create(),
          workspace: "E:/isolated-workflow-cancellation",
          permissionMode: "plan",
          maxParallel: 1,
        }),
      )
      const runID = AgentRuntime.RunID.make(created.run_id)
      yield* Effect.promise(() => runtime.start(runID))
      expect((yield* Effect.promise(() => runtime.wait(runID, 5_000))).status).toBe("waiting_approval")
      const waiting = yield* durableRun.load(runID)
      const cancelled = yield* Effect.promise(() => runtime.cancel(runID))
      const persisted = yield* durableRun.load(runID)
      expect(persisted.run.status).toBe("cancelled")
      // The waiting gate is still in the last checkpoint, as it is on older installations.
      expect(persisted.checkpoint?.id).toBe(waiting.checkpoint?.id)
      expect(cancelled.status).toBe("cancelled")
      const nodes = yield* Effect.promise(() => runtime.nodesFor(runID))
      expect(nodes.get("agent")?.status).toBe("completed")
      expect(nodes.get("approval")).toMatchObject({ status: "cancelled", finished_at: cancelled.finished_at })
      expect(nodes.get("checkpoint")?.status).toBe("cancelled")
      const steps = yield* Effect.promise(() => runtime.stepsFor(runID))
      expect(steps.map((step) => step.status)).toEqual(["completed", "cancelled", "cancelled"])
      const rejection = yield* Effect.promise(() => runtime.decideApproval(runID, "approval", true).catch((error: unknown) => error))
      expect(rejection).toMatchObject({ message: "node is not waiting for approval: approval" })
      expect((yield* durableRun.load(runID)).lastSequence).toBe(persisted.lastSequence)
    }),
  )

  for (const from of ["failed", "recovering", "paused"] as const) {
    it.effect(`retries rejected approval through legal ${from} recovery and requires fresh approval`, () =>
      Effect.gen(function* () {
        const durableRun = yield* DurableRun.Service
        let runnerCalls = 0
        const runtime = new DurableWorkflowGraphRuntime({
          durableRun,
          ownerId: `approval-retry-${from}`,
          runner: async () => { runnerCalls++; throw new Error("Safe checkpoint workflow cannot invoke an agent") },
        })
        const safeDefinition: WorkflowDefinition = {
          ...definition,
          name: `approval-retry-${from}`,
          steps: definition.steps.map((step) => step.kind === "agent" ? { ...step, kind: "checkpoint" } : step),
        }
        const created = yield* Effect.promise(() => runtime.createRun({
          definition: safeDefinition,
          sessionId: SessionSchema.ID.create(),
          workspace: "E:/isolated-approval-retry",
          permissionMode: "plan",
          maxParallel: 1,
        }))
        const runID = AgentRuntime.RunID.make(created.run_id)
        yield* Effect.promise(() => runtime.start(created.run_id))
        expect((yield* Effect.promise(() => runtime.wait(created.run_id, 5_000))).status).toBe("waiting_approval")
        yield* Effect.promise(() => runtime.decideApproval(created.run_id, "approval", false, "Explicit rejection"))
        const failed = yield* Effect.promise(() => runtime.wait(created.run_id, 5_000))
        expect(failed.status).toBe("failed")
        const failedNodes = [...(yield* Effect.promise(() => runtime.nodesFor(created.run_id))).values()]
        expect(failedNodes.map((node) => [node.node_id, node.status])).toEqual([
          ["agent", "completed"], ["approval", "failed"], ["checkpoint", "blocked"],
        ])
        if (from !== "failed")
          yield* durableRun.transition({ runID, to: "recovering", reason: "Explicit recovery before retry" })
        if (from === "paused")
          yield* durableRun.transition({ runID, to: "paused", reason: "Paused recovery before retry" })
        expect((yield* durableRun.load(runID)).run.status).toBe(from)
        expect(DurableRun.canTransition("recovering", "queued")).toBe(false)

        yield* Effect.promise(() => runtime.retryNode(created.run_id, "approval", true))
        const waiting = yield* Effect.promise(() => runtime.wait(created.run_id, 5_000))
        expect(waiting.status).toBe("waiting_approval")
        expect(waiting.run_id).toBe(created.run_id)
        expect(waiting.definition_digest).toBe(created.definition_digest)
        const waitingNodes = [...(yield* Effect.promise(() => runtime.nodesFor(created.run_id))).values()]
        expect(waitingNodes.map((node) => [node.node_id, node.status])).toEqual([
          ["agent", "completed"], ["approval", "waiting_approval"], ["checkpoint", "pending"],
        ])
        expect(waitingNodes.find((node) => node.node_id === "checkpoint")?.output).toBe("")
        const events = (yield* Effect.promise(() => runtime.events(created.run_id))).items
        expect(events.filter((event) => event.event_type === "node.retry_requested")).toHaveLength(1)
        expect(events.filter((event) => event.event_type === "node.approval_requested")).toHaveLength(2)
        expect(events.some((event) => event.event_type === "node.approved")).toBe(false)

        yield* Effect.promise(() => runtime.decideApproval(created.run_id, "approval", true, "Explicit retry approval"))
        const completed = yield* Effect.promise(() => runtime.wait(created.run_id, 5_000))
        expect(completed.status).toBe("completed")
        const completedNodes = [...(yield* Effect.promise(() => runtime.nodesFor(created.run_id))).values()]
        expect(completedNodes.every((node) => node.status === "completed")).toBe(true)
        expect(completedNodes.find((node) => node.node_id === "checkpoint")?.output).toBe("released")
        expect(completed.verification).toMatchObject({ passed: true, total: 3, passed_count: 3, failed_checks: [] })
        expect(completed.verification?.evidence_digest).toMatch(/^[0-9a-f]{64}$/)
        expect((yield* durableRun.load(runID)).run.status).toBe("completed")
        expect(runnerCalls).toBe(0)
      }),
    )
  }

  it.effect("uses DurableRun for workflow state, approval, child runs, and recovery", () =>
    Effect.gen(function* () {
      const durableRun = yield* DurableRun.Service
      const runtime = new DurableWorkflowGraphRuntime({ durableRun, ownerId: "workflow-test" })
      const created = yield* Effect.promise(() =>
        runtime.createRun({
          definition,
          sessionId: SessionSchema.ID.create(),
          workspace: "E:/workspace",
          permissionMode: "plan",
          maxParallel: 2,
        }),
      )

      expect(created.status).toBe("planned")
      expect(created.permission_mode).toBe("plan")
      expect(created.definition_digest).toMatch(/^[0-9a-f]{64}$/)
      expect(created.budget).toMatchObject({ max_attempts: 3, reserved_attempts: 0, used_attempts: 0 })
      expect(created.scheduling).toMatchObject({
        action: "single",
        execute_mode: "single",
        effective_max_parallel: 1,
      })
      const projectedSteps = yield* Effect.promise(() => runtime.stepsFor(created.run_id))
      expect(projectedSteps.map((step) => ({ id: step.id, title: step.title, status: step.status }))).toEqual([
        { id: expect.stringMatching(/^stp_run_workflow_import|^stp_run_/), title: "Agent", status: "queued" },
        { id: expect.any(String), title: "Approval", status: "queued" },
        { id: expect.any(String), title: "Checkpoint", status: "queued" },
      ])
      yield* Effect.promise(() => runtime.start(created.run_id))
      const waiting = yield* Effect.promise(() => runtime.wait(created.run_id, 5_000))
      expect(waiting.status).toBe("waiting_approval")
      expect((yield* Effect.promise(() => runtime.nodesFor(created.run_id))).get("agent")).toMatchObject({
        status: "completed",
        budget_reserved_attempts: 1,
        child_run_id: expect.any(String),
      })
      const waitingSnapshot = yield* durableRun.load(AgentRuntime.RunID.make(created.run_id))
      expect(waitingSnapshot.checkpoint?.state).toMatchObject({
        approval_scopes: { approval: { definition_digest: expect.any(String), downstream: ["checkpoint"] } },
        budget: { max_attempts: 3, reserved_attempts: 1, used_attempts: 1 },
      })
      const requested = (yield* Effect.promise(() => runtime.events(created.run_id))).items.find(
        (event) => event.event_type === "node.approval_requested",
      )
      expect(JSON.parse(requested?.data_json ?? "{}")).toMatchObject({ downstream: ["checkpoint"] })

      yield* Effect.promise(() => runtime.decideApproval(created.run_id, "approval", true, "approved"))
      const completed = yield* Effect.promise(() => runtime.wait(created.run_id, 5_000))
      expect(completed.status).toBe("completed")
      expect(completed.verification).toMatchObject({
        action_kind: "workflow",
        action_version: "1",
        passed: true,
        total: 3,
        passed_count: 3,
        failed_checks: [],
      })
      expect(completed.verification?.evidence_digest).toMatch(/^[0-9a-f]{64}$/)

      const loaded = yield* durableRun.load(AgentRuntime.RunID.make(created.run_id))
      expect(loaded.run.status).toBe("completed")
      expect(loaded.checkpoint?.state).toMatchObject({
        artifact: { kind: "workflow-definition" },
        nodes: { checkpoint: { status: "completed" } },
        verification: { passed: true, evidence_digest: expect.any(String) },
      })
      expect(
        (yield* Effect.promise(() => runtime.events(created.run_id))).items.map((event) => event.event_type),
      ).toContain("node.approved")
      expect(
        (yield* durableRun.list({ sessionID: (loaded.run as AgentRuntime.SessionRun).sessionID, limit: 20 })).length,
      ).toBeGreaterThanOrEqual(2)
    }),
  )

  it.effect("imports the same run ID only for the same immutable definition digest", () =>
    Effect.gen(function* () {
      const durableRun = yield* DurableRun.Service
      const runtime = new DurableWorkflowGraphRuntime({ durableRun, ownerId: "workflow-import-test" })
      const runID = AgentRuntime.RunID.make("run_workflow_import")
      const input = { definition, sessionId: SessionSchema.ID.create(), workspace: "E:/workspace", runID }
      const first = yield* Effect.promise(() => runtime.createRun(input))
      const same = yield* Effect.promise(() => runtime.createRun(input))
      expect(same.run_id).toBe(first.run_id)

      const changed = { ...definition, description: "different digest" }
      const conflict = yield* Effect.promise(() =>
        runtime.createRun({ ...input, definition: changed }).catch((error) => error),
      )
      expect(conflict).toMatchObject({ code: "RUN_DIGEST_CONFLICT" })
      for (const change of [
        { workspace: "E:/another" },
        { sessionId: SessionSchema.ID.create() },
        { permissionMode: "fullAccess" },
        { maxParallel: 1 },
      ]) {
        const conflict = yield* Effect.promise(() =>
          runtime.createRun({ ...input, ...change }).catch((error: unknown) => error),
        )
        expect(conflict).toMatchObject({ code: "RUN_SCOPE_CONFLICT" })
      }
      expect((yield* durableRun.load(runID)).lastSequence).toBe(1)
    }),
  )

  it.effect("keeps a read-only workflow parent at read capability even under an editable session mode", () =>
    Effect.gen(function* () {
      const durableRun = yield* DurableRun.Service
      const runtime = new DurableWorkflowGraphRuntime({ durableRun, ownerId: "read-parent-capability-test" })
      const read = yield* Effect.promise(() =>
        runtime.createRun({
          definition: agentDefinition("read-parent-capability", "read"),
          sessionId: SessionSchema.ID.create(),
          workspace: "E:/read-parent-capability",
          permissionMode: "fullAccess",
        }),
      )
      const snapshot = yield* durableRun.load(AgentRuntime.RunID.make(read.run_id))

      expect(snapshot.run.riskTier).toBe("L0")
      if (!("sessionID" in snapshot.run)) throw new Error("expected a session workflow run")
      expect(snapshot.run.delegableCapabilities).toEqual([
        { action: "*", resources: ["workspace"], access: "read" },
      ])
    }),
  )

  it.effect("runs independent reads concurrently and serializes writes per workspace", () =>
    Effect.gen(function* () {
      const durableRun = yield* DurableRun.Service
      let active = 0
      let maxActive = 0
      const runner = async () => {
        active += 1
        maxActive = Math.max(maxActive, active)
        await Bun.sleep(40)
        active -= 1
        return "ok"
      }
      const reads: WorkflowDefinition = {
        ...agentDefinition("parallel-reads"),
        steps: [
          { ...agentDefinition("parallel-reads").steps[0]!, id: "read-a", title: "Read A" },
          { ...agentDefinition("parallel-reads").steps[0]!, id: "read-b", title: "Read B" },
        ],
      }
      const readRequest = workflowSchedulingRequest(reads, 2)
      const readPolicy: MultiAgentBenefitPolicy = {
        revision: "test-approved-v1",
        minSamples: 1,
        maxSuccessRegression: 0,
        maxDurationRatio: 1,
        maxTokenRatio: 1,
        maxCostRatio: 1,
        maxConflictRateDelta: 0,
      }
      const readEvidence: MultiAgentBenefitEvidence = {
        schemaVersion: 1,
        datasetDigest: "a".repeat(64),
        suiteID: "workflow-read-golden",
        suiteRevision: 1,
        requestDigest: schedulingRequestDigest(readRequest),
        evidenceIDs: ["evd_workflow_read_benefit" as AgentRuntime.EvidenceID],
        baseline: {
          sampleSize: 1,
          succeeded: 1,
          totalDurationMs: 100,
          totalTokens: 100,
          totalCostMinor: 10,
          conflicts: 0,
        },
        multi: {
          sampleSize: 1,
          succeeded: 1,
          totalDurationMs: 50,
          totalTokens: 80,
          totalCostMinor: 8,
          conflicts: 0,
        },
        source: "recorded",
      }
      const readRuntime = new DurableWorkflowGraphRuntime({
        durableRun,
        runner,
        ownerId: "parallel-read-test",
        scheduling: { evidence: readEvidence, policy: readPolicy },
      })
      const readRun = yield* Effect.promise(() =>
        readRuntime.createRun({
          definition: reads,
          sessionId: SessionSchema.ID.create(),
          workspace: "E:/shared-workspace",
          permissionMode: "plan",
          maxParallel: 2,
        }),
      )
      yield* Effect.promise(() => readRuntime.start(readRun.run_id))
      expect((yield* Effect.promise(() => readRuntime.wait(readRun.run_id, 5_000))).status).toBe("completed")
      expect(maxActive).toBe(2)
      const readParent = yield* durableRun.load(AgentRuntime.RunID.make(readRun.run_id))
      expect(readParent.checkpoint?.state).toMatchObject({
        scheduling: { action: "multi", execute_mode: "multi", effective_max_parallel: 2 },
      })
      const readChildren = yield* durableRun.list({
        sessionID: (readParent.run as AgentRuntime.SessionRun).sessionID,
        limit: 20,
      })
      const readChildRuns = readChildren.filter((item) => item.run.id !== readRun.run_id)
      expect(readChildRuns).toHaveLength(2)
      expect(
        readChildRuns.every((item) => item.run.budget.maxTokens === Math.floor(readParent.run.budget.maxTokens / 2)),
      ).toBe(true)

      active = 0
      maxActive = 0
      const firstRuntime = new DurableWorkflowGraphRuntime({ durableRun, runner, ownerId: "write-test-a" })
      const secondRuntime = new DurableWorkflowGraphRuntime({ durableRun, runner, ownerId: "write-test-b" })
      const writeDefinition = agentDefinition("serialized-write", "write")
      const first = yield* Effect.promise(() =>
        firstRuntime.createRun({
          definition: writeDefinition,
          sessionId: SessionSchema.ID.create(),
          workspace: "E:/shared-workspace",
          permissionMode: "fullAccess",
        }),
      )
      const second = yield* Effect.promise(() =>
        secondRuntime.createRun({
          definition: writeDefinition,
          sessionId: SessionSchema.ID.create(),
          workspace: "E:/shared-workspace",
          permissionMode: "fullAccess",
        }),
      )
      yield* Effect.promise(() => Promise.all([firstRuntime.start(first.run_id), secondRuntime.start(second.run_id)]))
      const completed = yield* Effect.promise(() =>
        Promise.all([firstRuntime.wait(first.run_id, 5_000), secondRuntime.wait(second.run_id, 5_000)]),
      )
      expect(completed.map((run) => run.status)).toEqual(["completed", "completed"])
      expect(maxActive).toBe(1)

      const parent = yield* durableRun.load(AgentRuntime.RunID.make(first.run_id))
      const children = yield* durableRun.list({
        sessionID: (parent.run as AgentRuntime.SessionRun).sessionID,
        limit: 20,
      })
      const child = children.find((item) => item.run.id !== first.run_id)
      expect(child?.run.initiator).toBe("agent")
      expect(child?.run.riskTier).toBe("L2")
      expect(child?.run.budget.maxAttempts).toBe(1)
      expect(child?.run.budget.maxTokens).toBe(parent.run.budget.maxTokens)
      expect(child?.run.budget.maxDurationMs).toBeLessThanOrEqual(parent.run.budget.maxDurationMs)
    }),
  )

  it.effect("exposes an explicit write lane only to mutation children", () =>
    Effect.gen(function* () {
      const durableRun = yield* DurableRun.Service
      const observed: Array<{ access: "read" | "write"; mode?: string; workspaceKey?: string }> = []
      const runtime = new DurableWorkflowGraphRuntime({
        durableRun,
        ownerId: "write-lane-context-test",
        runner: async (_step, context) => {
          observed.push({
            access: context.access,
            ...(context.writeLane
              ? { mode: context.writeLane.mode, workspaceKey: context.writeLane.workspaceKey }
              : {}),
          })
          return "ok"
        },
      })
      const created = yield* Effect.promise(() =>
        runtime.createRun({
          definition: agentDefinition("write-lane-context", "write"),
          sessionId: SessionSchema.ID.create(),
          workspace: "E:/lane-context",
          permissionMode: "fullAccess",
        }),
      )
      yield* Effect.promise(() => runtime.start(created.run_id))
      expect((yield* Effect.promise(() => runtime.wait(created.run_id, 5_000))).status).toBe("completed")
      expect(observed).toEqual([{ access: "write", mode: "workspace-exclusive", workspaceKey: "e:/lane-context" }])
      const started = (yield* Effect.promise(() => runtime.events(created.run_id))).items.find(
        (event) => event.event_type === "node.started",
      )
      expect(JSON.parse(started?.data_json ?? "{}")).toMatchObject({
        access: "write",
        write_lane: "workspace-exclusive",
      })
    }),
  )

  it.effect("keeps an eligible read split single-agent when benefit evidence is absent", () =>
    Effect.gen(function* () {
      const durableRun = yield* DurableRun.Service
      let active = 0
      let maxActive = 0
      const runtime = new DurableWorkflowGraphRuntime({
        durableRun,
        ownerId: "missing-benefit-evidence-test",
        runner: async () => {
          active += 1
          maxActive = Math.max(maxActive, active)
          await Bun.sleep(25)
          active -= 1
          return "ok"
        },
      })
      const reads: WorkflowDefinition = {
        ...agentDefinition("missing-benefit-evidence"),
        steps: [
          { ...agentDefinition("missing-benefit-evidence").steps[0]!, id: "read-a", title: "Read A" },
          { ...agentDefinition("missing-benefit-evidence").steps[0]!, id: "read-b", title: "Read B" },
        ],
      }
      const created = yield* Effect.promise(() =>
        runtime.createRun({
          definition: reads,
          sessionId: SessionSchema.ID.create(),
          workspace: "E:/single-agent-fallback",
          permissionMode: "plan",
          maxParallel: 2,
        }),
      )
      yield* Effect.promise(() => runtime.start(created.run_id))
      expect((yield* Effect.promise(() => runtime.wait(created.run_id, 5_000))).status).toBe("completed")
      expect(maxActive).toBe(1)
      expect((yield* durableRun.load(AgentRuntime.RunID.make(created.run_id))).checkpoint?.state).toMatchObject({
        scheduling: { action: "candidate", execute_mode: "single", effective_max_parallel: 1 },
      })
      const initialEvents = (yield* Effect.promise(() => runtime.events(created.run_id))).items
      expect(initialEvents.map((event) => event.event_type)).toContain("scheduling.gate_evaluated")
      expect(initialEvents.find((event) => event.event_type === "graph.created")?.sequence).toBe(1)
      expect(initialEvents.find((event) => event.event_type === "scheduling.gate_evaluated")?.sequence).toBe(2)
    }),
  )

  it.effect("fails closed for plan-mode mutation nodes and records parent budget", () =>
    Effect.gen(function* () {
      const durableRun = yield* DurableRun.Service
      let runnerCalls = 0
      const runtime = new DurableWorkflowGraphRuntime({
        durableRun,
        ownerId: "permission-test",
        runner: async () => {
          runnerCalls += 1
          return "must not run"
        },
      })
      const created = yield* Effect.promise(() =>
        runtime.createRun({
          definition: agentDefinition("plan-write", "write"),
          sessionId: SessionSchema.ID.create(),
          workspace: "E:/workspace",
          permissionMode: "plan",
        }),
      )
      yield* Effect.promise(() => runtime.start(created.run_id))
      const failed = yield* Effect.promise(() => runtime.wait(created.run_id, 5_000))
      expect(failed.status).toBe("failed")
      expect(runnerCalls).toBe(0)
      expect((yield* Effect.promise(() => runtime.nodesFor(created.run_id))).get("agent")).toMatchObject({
        status: "blocked",
        error: "permission denied",
      })
      const loaded = yield* durableRun.load(AgentRuntime.RunID.make(created.run_id))
      expect(loaded.run.riskTier).toBe("L0")
      expect(loaded.run.budget.maxAttempts).toBe(1)
      expect(loaded.checkpoint?.state).toMatchObject({ budget: { max_attempts: 1, used_attempts: 0 } })
    }),
  )

  it.effect("propagates pause and cancel to a child without settling the node", () =>
    Effect.gen(function* () {
      const durableRun = yield* DurableRun.Service
      let resolveEntered: (() => void) | undefined
      const entered = new Promise<void>((resolve) => {
        resolveEntered = resolve
      })
      const runtime = new DurableWorkflowGraphRuntime({
        durableRun,
        ownerId: "propagation-test",
        runner: async (_step, context) => {
          resolveEntered?.()
          await new Promise<never>((_, reject) => {
            context.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
          })
          return "unreachable"
        },
      })
      const created = yield* Effect.promise(() =>
        runtime.createRun({
          definition: agentDefinition("propagation", "read"),
          sessionId: SessionSchema.ID.create(),
          workspace: "E:/workspace",
          permissionMode: "plan",
        }),
      )
      yield* Effect.promise(() => runtime.start(created.run_id))
      yield* Effect.promise(() => entered)

      let childRunID = ""
      for (let attempt = 0; attempt < 50 && !childRunID; attempt++) {
        const snapshot = yield* durableRun.load(AgentRuntime.RunID.make(created.run_id))
        const checkpoint = snapshot.checkpoint?.state as
          | { nodes?: Record<string, { child_run_id?: string }> }
          | undefined
        childRunID = checkpoint?.nodes?.agent?.child_run_id ?? ""
        if (!childRunID) yield* Effect.promise(() => Bun.sleep(10))
      }
      expect(childRunID).not.toBe("")
      const paused = yield* Effect.promise(() => runtime.pause(created.run_id))
      expect(paused.status).toBe("paused")
      expect((yield* durableRun.load(AgentRuntime.RunID.make(childRunID))).run.status).toBe("paused")
      expect((yield* Effect.promise(() => runtime.nodesFor(created.run_id))).get("agent")?.status).toBe("paused")
      expect((yield* Effect.promise(() => runtime.wait(created.run_id, 100))).status).toBe("paused")

      const cancelled = yield* Effect.promise(() => runtime.cancel(created.run_id))
      expect(cancelled.status).toBe("cancelled")
      expect((yield* durableRun.load(AgentRuntime.RunID.make(childRunID))).run.status).toBe("cancelled")
      expect((yield* Effect.promise(() => runtime.nodesFor(created.run_id))).get("agent")?.status).toBe("cancelled")
    }),
  )

  for (const legacy of [false, true]) {
    it.effect(`resumes without replaying a stored child result${legacy ? " after a legacy checkpoint" : ""}`, () =>
      Effect.gen(function* () {
        const durableRun = yield* DurableRun.Service
        const atSettlement = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        let holdSettlement = false
        let calls = 0
        const worker = new DurableWorkflowGraphRuntime({
          durableRun: {
            ...durableRun,
            checkpoint(input) {
              const persist = durableRun.checkpoint(input)
              if (!holdSettlement) return persist
              holdSettlement = false
              atSettlement.resolve()
              return Effect.promise(() => release.promise).pipe(Effect.andThen(persist))
            },
          },
          runner: async () => {
            calls++
            holdSettlement = true
            return "already stored"
          },
        })
        const controller = new DurableWorkflowGraphRuntime({
          durableRun,
          runner: async () => { calls++; return "unexpected replay" },
        })
        const created = yield* Effect.promise(() => worker.createRun({
          definition: agentDefinition("resume-stored-child"),
          sessionId: SessionSchema.ID.create(),
          workspace: "E:/isolated-workflow-resume",
          permissionMode: "plan",
        }))
        const id = AgentRuntime.RunID.make(created.run_id)
        yield* Effect.promise(() => worker.start(id))
        yield* Effect.promise(() => atSettlement.promise)
        try {
          const paused = yield* Effect.promise(() => controller.pause(id))
          expect(paused.status).toBe("paused")
          const nodes = yield* Effect.promise(() => controller.nodesFor(id))
          const childId = nodes.get("agent")?.child_run_id
          expect(childId).toBeDefined()
          expect((yield* durableRun.load(AgentRuntime.RunID.make(childId!))).run.status).toBe("completed")
          if (legacy) {
            const state = (yield* durableRun.load(id)).checkpoint!.state as {
              nodes: Record<string, Record<string, unknown>>
              events: Array<{ sequence: number; created_at: string }>
            }
            const last = state.events.at(-1)!
            yield* durableRun.checkpoint({
              runID: id,
              state: {
                ...state,
                nodes: {
                  agent: {
                    ...state.nodes.agent,
                    status: "pending", attempt: 0, output: "", error: "",
                    started_at: null, finished_at: null, child_run_id: undefined,
                  },
                },
                events: [...state.events, {
                  sequence: last.sequence + 1, created_at: last.created_at,
                  event_type: "workflow.resumed", node_id: "", data: {},
                }],
              },
            })
          }
          const resuming = controller.resume(id)
          release.resolve()
          yield* Effect.promise(() => resuming)
          const result = yield* Effect.promise(() => controller.wait(id, 5_000))
          expect(result.status).toBe("completed")
          expect((yield* Effect.promise(() => controller.nodesFor(id))).get("agent")).toMatchObject({
            status: "completed", output: "already stored", child_run_id: childId,
          })
          expect(calls).toBe(1)
        } finally {
          release.resolve()
        }
      }),
    )
  }

  it.effect("resumes an interrupted read step with the same child and reservation", () =>
    Effect.gen(function* () {
      const durableRun = yield* DurableRun.Service
      const entered = Promise.withResolvers<void>()
      const executions: string[] = []
      const runtime = new DurableWorkflowGraphRuntime({
        durableRun,
        runner: async (_step, { signal, child_run_id }) => {
          executions.push(child_run_id!)
          if (executions.length !== 1) return "resumed result"
          entered.resolve()
          return new Promise<never>((_, fail) => {
            signal.addEventListener("abort", () => fail(new Error("paused")), { once: true })
          })
        },
      })
      const created = yield* Effect.promise(() => runtime.createRun({
        definition: agentDefinition("resume-interrupted-read"),
        sessionId: SessionSchema.ID.create(),
        workspace: "E:/isolated-workflow-resume",
        permissionMode: "plan",
      }))
      const id = AgentRuntime.RunID.make(created.run_id)
      yield* Effect.promise(() => runtime.start(id))
      yield* Effect.promise(() => entered.promise)
      expect((yield* Effect.promise(() => runtime.pause(id))).status).toBe("paused")
      expect((yield* Effect.promise(() => runtime.resume(id))).status).toBe("running")
      expect((yield* Effect.promise(() => runtime.wait(id, 5_000))).status).toBe("completed")
      expect(executions).toEqual([executions[0]!, executions[0]!])
      const child = yield* durableRun.load(AgentRuntime.RunID.make(executions[0]!))
      expect(child.run.status).toBe("completed")
      expect(child.run.budget.attemptsUsed).toBe(1)
      expect((yield* Effect.promise(() => runtime.nodesFor(id))).get("agent")).toMatchObject({
        status: "completed", output: "resumed result", child_run_id: executions[0],
      })
    }),
  )

  it.effect("keeps a newly created child unstarted if the workflow pauses before binding", () =>
    Effect.gen(function* () {
      const durableRun = yield* DurableRun.Service
      const createdChild = Promise.withResolvers<AgentRuntime.RunID>()
      const release = Promise.withResolvers<void>()
      let workerCalls = 0
      const worker = new DurableWorkflowGraphRuntime({
        durableRun: {
          ...durableRun,
          createChild(input) {
            return durableRun.createChild(input).pipe(Effect.tap((child) => Effect.promise(() => {
              createdChild.resolve(child.run.id)
              return release.promise
            })))
          },
        },
        runner: async () => { workerCalls++; return "unexpected start" },
      })
      const controller = new DurableWorkflowGraphRuntime({ durableRun, runner: async () => "resumed after binding" })
      const created = yield* Effect.promise(() => worker.createRun({
        definition: agentDefinition("pause-child-binding"),
        sessionId: SessionSchema.ID.create(),
        workspace: "E:/isolated-workflow-resume",
        permissionMode: "plan",
      }))
      const id = AgentRuntime.RunID.make(created.run_id)
      yield* Effect.promise(() => worker.start(id))
      const child = yield* Effect.promise(() => createdChild.promise)
      try {
        expect((yield* Effect.promise(() => controller.pause(id))).status).toBe("paused")
        const resuming = controller.resume(id)
        release.resolve()
        yield* Effect.promise(() => resuming)
        expect((yield* Effect.promise(() => controller.wait(id, 5_000))).status).toBe("completed")
        expect(workerCalls).toBe(0)
        expect((yield* Effect.promise(() => controller.nodesFor(id))).get("agent")).toMatchObject({
          status: "completed", output: "resumed after binding", child_run_id: child,
        })
      } finally {
        release.resolve()
      }
    }),
  )

  it.effect("recovers a lease-owner crash through DurableRun orphan detection", () =>
    Effect.gen(function* () {
      const durableRun = yield* DurableRun.Service
      const runtime = new DurableWorkflowGraphRuntime({
        durableRun,
        ownerId: "recovery-test",
        runner: async () => "recovered",
      })
      const created = yield* Effect.promise(() =>
        runtime.createRun({
          definition: agentDefinition("recovery"),
          sessionId: SessionSchema.ID.create(),
          workspace: "E:/workspace",
          permissionMode: "plan",
        }),
      )
      yield* durableRun.transition({
        runID: AgentRuntime.RunID.make(created.run_id),
        to: "preflight",
        reason: "test crash",
      })
      yield* durableRun.transition({
        runID: AgentRuntime.RunID.make(created.run_id),
        to: "queued",
        reason: "test crash",
      })
      yield* durableRun.transition({
        runID: AgentRuntime.RunID.make(created.run_id),
        to: "running",
        reason: "test crash",
      })
      const recovered = yield* Effect.promise(() => runtime.recover(created.run_id))
      expect(["running", "completed"]).toContain(recovered.status)
      expect((yield* Effect.promise(() => runtime.wait(created.run_id, 5_000))).status).toBe("completed")
    }),
  )
})
