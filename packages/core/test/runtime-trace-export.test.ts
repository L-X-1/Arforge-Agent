import { expect, test } from "bun:test"
import { DateTime, Schema } from "effect"
import { RuntimeTraceExport } from "@arforge-ai/schema/runtime-trace"
import type { DurableAction } from "@arforge-ai/core/runtime/durable-action"
import type { DurableRun } from "@arforge-ai/core/runtime/durable-run"
import { projectRuntimeTrace, runtimeTraceActionLimit } from "@arforge-ai/core/runtime/trace-export"

const base = 1_792_000_000_000
const at = (offset: number) => DateTime.makeUnsafe(base + offset)

const run = (status = "completed", finished = true) => ({
  run: {
    id: "run_sensitive_original_id", sessionID: "ses_private", status,
    traceID: "tracing-service-original", reasonSummary: "private-run-reason",
    time: { created: at(0), started: at(4), updated: at(100), ...(finished ? { finished: at(100) } : {}) },
  },
}) as unknown as DurableRun.SessionSnapshot

const action = (index: number, sessionID = "ses_private", finish = 60, model = false) => ({
  action: {
    id: `act_original_${index}`, sessionID, runID: "run_sensitive_original_id", status: "settled",
    name: "/private/path/token", resources: ["private-file-name"],
    time: { created: at(10), updated: at(160) },
  },
  ...(model ? { modelRequest: { metadata: "private-model-metadata" } } : {}),
  observation: { status: "succeeded", observedAt: at(finish), output: "private-output" },
}) as unknown as DurableAction.Snapshot

test("exports real intervals with stable linked OTLP identifiers and an allowlisted projection", () => {
  const input = [action(1, undefined, 60, true), action(2), action(3, "ses_foreign"), action(4, undefined, 101)]
  const trace = Schema.decodeUnknownSync(RuntimeTraceExport)(projectRuntimeTrace(run(), input))
  const spans = trace.document.resourceSpans[0]!.scopeSpans[0]!.spans
  expect(spans.map(span => span.name)).toEqual(["arforge.durable.run", "arforge.durable.model-action", "arforge.durable.action"])
  expect(trace.actionSpans).toBe(2)
  expect(trace.omittedActions).toBe(2)
  expect(trace.capped).toBe(false)
  expect(spans.every(span => span.traceId === trace.traceID)).toBe(true)
  expect(spans.slice(1).every(span => span.parentSpanId === spans[0]!.spanId)).toBe(true)
  expect(spans[0]!.events?.[0]?.timeUnixNano).toBe(`${base + 4}000000`)
  expect(spans[0]!.endTimeUnixNano).toBe(`${base + 100}000000`)
  expect(spans[1]!.endTimeUnixNano).toBe(`${base + 60}000000`)
  expect(JSON.stringify(trace)).not.toMatch(/private|sensitive_original_id|act_original|tracing-service-original/)
  expect(projectRuntimeTrace(run(), input)).toEqual(trace)
})

test("rejects an unfinished run and preserves terminal outcome semantics", () => {
  expect(projectRuntimeTrace(run("running"), [])).toBeUndefined()
  expect(projectRuntimeTrace(run("completed", false), [])).toBeUndefined()
  const status = (value: string) => projectRuntimeTrace(run(value), [])?.document.resourceSpans[0]?.scopeSpans[0]?.spans[0]?.status.code
  expect(status("completed")).toBe(1)
  expect(status("failed")).toBe(2)
  expect(status("cancelled")).toBe(0)
})

test("reports truncated action evidence and records only bounded spans", () => {
  const actions = Array.from({ length: runtimeTraceActionLimit + 1 }, (_, index) => action(index))
  const trace = projectRuntimeTrace(run(), actions)!
  expect(trace.capped).toBe(true)
  expect(trace.actionSpans).toBe(100)
  expect(trace.omittedActions).toBe(0)
  const ids = trace.document.resourceSpans[0]!.scopeSpans[0]!.spans.map(span => span.spanId)
  expect(new Set(ids).size).toBe(101)
})
