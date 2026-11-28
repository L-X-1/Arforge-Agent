import { Schema } from "effect"
import { optional } from "./schema"

const TraceID = Schema.String.check(Schema.isPattern(/^(?!0{32}$)[0-9a-f]{32}$/))
const SpanID = Schema.String.check(Schema.isPattern(/^(?!0{16}$)[0-9a-f]{16}$/))
const Timestamp = Schema.String.check(Schema.isPattern(/^[0-9]{1,20}$/))
const Attribute = Schema.Struct({
  key: Schema.Literals(["service.name", "arforge.trace.source", "arforge.run.status", "arforge.action.status", "arforge.observation.status"]),
  value: Schema.Struct({ stringValue: Schema.String }),
})
const Span = Schema.Struct({
  traceId: TraceID,
  spanId: SpanID,
  parentSpanId: SpanID.pipe(optional),
  name: Schema.Literals(["arforge.durable.run", "arforge.durable.model-action", "arforge.durable.action"]),
  kind: Schema.Literal(1),
  startTimeUnixNano: Timestamp,
  endTimeUnixNano: Timestamp,
  attributes: Schema.Array(Attribute),
  events: Schema.Array(Schema.Struct({
    name: Schema.Literal("arforge.run.started"),
    timeUnixNano: Timestamp,
  })).pipe(optional),
  status: Schema.Struct({ code: Schema.Literals([0, 1, 2]) }),
})

/** The subset of OTLP/JSON emitted for a durable run. IDs use the OTLP hex encoding. */
export const RuntimeTraceExport = Schema.Struct({
  traceID: TraceID,
  actionSpans: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  omittedActions: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  capped: Schema.Boolean,
  document: Schema.Struct({
    resourceSpans: Schema.Array(Schema.Struct({
      resource: Schema.Struct({ attributes: Schema.Array(Attribute) }),
      scopeSpans: Schema.Array(Schema.Struct({
        scope: Schema.Struct({ name: Schema.Literal("arforge.runtime.durable"), version: Schema.Literal("1") }),
        spans: Schema.Array(Span),
      })),
    })),
  }),
}).annotate({ identifier: "RuntimeTraceExport" })
export interface RuntimeTraceExport extends Schema.Schema.Type<typeof RuntimeTraceExport> {}
