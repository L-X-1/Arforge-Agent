import { createHash } from "node:crypto"
import { DateTime } from "effect"
import type { RuntimeTraceExport } from "@arforge-ai/schema/runtime-trace"
import type { DurableAction } from "./durable-action"
import type { DurableRun } from "./durable-run"

type Span = RuntimeTraceExport["document"]["resourceSpans"][number]["scopeSpans"][number]["spans"][number]
type Attribute = Span["attributes"][number]
export const runtimeTraceActionLimit = 100

const attribute = (key: Attribute["key"], stringValue: string): Attribute => ({ key, value: { stringValue } })
const toNanos = (value: number) => (BigInt(value) * 1_000_000n).toString()
const validTime = (value: number) => Number.isSafeInteger(value) && value >= 0 && value <= 18_446_744_073_709
const id = (domain: string, value: string, length: number) => {
  const hex = createHash("sha256").update(domain).update("\0").update(value).digest("hex").slice(0, length)
  return /^0+$/.test(hex) ? hex.slice(1) + "1" : hex
}

export function projectRuntimeTrace(
  snapshot: DurableRun.SessionSnapshot,
  actions: readonly DurableAction.Snapshot[],
): RuntimeTraceExport | undefined {
  const { run } = snapshot
  if (run.status !== "completed" && run.status !== "failed" && run.status !== "cancelled") return
  if (!run.time.finished) return
  const first = DateTime.toEpochMillis(run.time.created)
  const last = DateTime.toEpochMillis(run.time.finished)
  if (!validTime(first) || !validTime(last) || last < first) return

  const start = run.time.started ? DateTime.toEpochMillis(run.time.started) : undefined
  const traceId = id("arforge.durable.trace.v1", run.id, 32)
  const rootID = id("arforge.durable.run-span.v1", run.id, 16)
  const spans: Span[] = [{
    traceId,
    spanId: rootID,
    name: "arforge.durable.run",
    kind: 1,
    startTimeUnixNano: toNanos(first),
    endTimeUnixNano: toNanos(last),
    status: { code: run.status === "completed" ? 1 : run.status === "failed" ? 2 : 0 },
    attributes: [attribute("arforge.trace.source", "durable-reconstruction"), attribute("arforge.run.status", run.status)],
    ...(start !== undefined && validTime(start) && start >= first && start <= last
      ? { events: [{ name: "arforge.run.started" as const, timeUnixNano: toNanos(start) }] }
      : {}),
  }]
  const selected = actions.slice(0, runtimeTraceActionLimit)
  for (const { action, observation, modelRequest } of selected) {
    if (!("sessionID" in action) || action.sessionID !== run.sessionID || action.runID !== run.id || !observation) continue
    const opened = DateTime.toEpochMillis(action.time.created)
    const observed = DateTime.toEpochMillis(observation.observedAt)
    if (!validTime(opened) || !validTime(observed) || opened < first || observed > last || observed < opened) continue
    spans.push({
      traceId,
      spanId: id("arforge.durable.action-span.v1", action.id, 16),
      parentSpanId: rootID,
      name: modelRequest ? "arforge.durable.model-action" : "arforge.durable.action",
      kind: 1,
      startTimeUnixNano: toNanos(opened),
      endTimeUnixNano: toNanos(observed),
      status: { code: observation.status === "succeeded" ? 1 : observation.status === "failed" ? 2 : 0 },
      attributes: [attribute("arforge.action.status", action.status), attribute("arforge.observation.status", observation.status)],
    })
  }
  return {
    traceID: traceId,
    actionSpans: spans.length - 1,
    omittedActions: selected.length - (spans.length - 1),
    capped: actions.length > runtimeTraceActionLimit,
    document: {
      resourceSpans: [{
        resource: { attributes: [attribute("service.name", "arforge")] },
        scopeSpans: [{ scope: { name: "arforge.runtime.durable", version: "1" }, spans }],
      }],
    },
  }
}
