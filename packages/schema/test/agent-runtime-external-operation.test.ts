import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { AgentRuntime } from "../src/agent-runtime"

const legacy = {
  version: 1,
  kind: "mcp_task",
  server: "fixture",
  operation: "inspect_note",
  taskID: "legacy-fixture-id",
  boundAt: 1_795_000_000_000,
} as const
const modern = {
  version: 2,
  kind: "mcp_task",
  protocol: "2026-07-28",
  server: "fixture",
  operation: "inspect_note",
  taskDigest: "a".repeat(64),
  sourceDigest: "b".repeat(64),
  boundAt: legacy.boundAt,
} as const
const privateHandle = { kind: "secret_provider", provider: "fixture", ciphertext: "A".repeat(40) } as const
const tenantHandle = {
  kind: "tenant_scoped",
  keyVersion: 2,
  ciphertext: `v1.${"B".repeat(40)}`,
  fingerprint: "c".repeat(64),
} as const
const decode = Schema.decodeUnknownSync(AgentRuntime.ActionExternalOperationBinding)
const encode = Schema.encodeSync(AgentRuntime.ActionExternalOperationBinding)

describe("AgentRuntime external task binding", () => {
  test("round-trips the original raw-reference record without changing the wire shape", () => {
    const decoded = decode(legacy)
    expect(decoded.version).toBe(1)
    expect(encode(decoded)).toEqual(legacy)
  })

  test("round-trips both protected handle kinds and keeps raw task IDs out", () => {
    for (const handle of [privateHandle, tenantHandle]) {
      const value = { ...modern, handle }
      const decoded = decode(value)
      expect(decoded.version).toBe(2)
      expect(encode(decoded)).toEqual(value)
      expect(encode(decoded)).not.toHaveProperty("taskID")
      expect(() => decode({ ...value, taskID: "private-fixture-id" })).toThrow()
      expect(() => decode({ ...value, handle: { ...handle, taskId: "private-fixture-id" } })).toThrow()
    }
  })

  test("rejects ambiguous handles, unbounded ciphertext and unpinned protocol revisions", () => {
    const value = { ...modern, handle: privateHandle }
    expect(() => decode({ ...value, protocol: "2025-11-25" })).toThrow()
    expect(() => decode({ ...value, sourceDigest: "unbound" })).toThrow()
    expect(() => decode({ ...value, handle: { ...privateHandle, keyVersion: 1 } })).toThrow()
    expect(() => decode({ ...value, handle: { ...privateHandle, ciphertext: "A".repeat(16_385) } })).toThrow()
    expect(() => decode({ ...value, handle: { ...tenantHandle, keyVersion: 0 } })).toThrow()
    expect(() => decode({ ...value, handle: { ...tenantHandle, ciphertext: privateHandle.ciphertext } })).toThrow()
  })
})
