import { describe, expect, test } from "bun:test"
import { canonicalHash, canonicalJson } from "@arforge-ai/core/util/canonical-hash"
import { personalJobAdmission } from "@arforge-ai/core/personal-job-admission"

test("retains the identity and digest of an existing personal job", () => {
  const input = {
    sessionID: "ses_deecebce3ffengwNc9jnkx5rgR",
    idempotencyKey: "personal-job-1795584772583",
    title: "Owned job with a missing admission reply",
    prompt: "This future job is held for approval and will not run.",
    schedule: {
      kind: "cron",
      label: "用户可见的周期任务",
      cron: "0 9 * * *",
      nextRunAt: 1_795_654_800_000,
      timezone: "Asia/Shanghai",
    },
    budget: { maxAttempts: 2, maxDurationMs: 600_000, maxCostMicros: 500_000 },
    approvalPolicy: { mode: "user_once", rationale: "由 Session 的个人任务面板创建。" },
    notificationPolicy: {
      mode: "in_app",
      events: ["approval_required", "started", "completed", "failed", "paused", "cancelled", "budget_exhausted"],
    },
  } as const
  const existing = {
    id: "pjob_1c78ca01c9d4cc2f029ec0173eef2632",
    digest: "eaa5ff1cc962196a5f351c3666399806dd97b1b0ae6ad394dc1adace16febaf8",
  }
  expect(personalJobAdmission(input)).toEqual(existing)
  expect(personalJobAdmission({ ...input, approvalPolicy: { ...input.approvalPolicy, mode: "automatic" } })).toMatchObject({
    id: existing.id,
  })
  expect(personalJobAdmission({ ...input, prompt: "Changed instructions" })?.digest).not.toEqual(existing.digest)
})

describe("canonical input hashing", () => {
  test("sorts object keys recursively and preserves array order", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe(canonicalJson({ a: { c: 3, d: 2 }, b: 1 }))
    expect(canonicalJson([1, 2, 3])).not.toBe(canonicalJson([3, 2, 1]))
    expect(canonicalHash({ b: 1, a: 2 })).toBe(canonicalHash({ a: 2, b: 1 }))
    expect(canonicalHash([1, 2])).not.toBe(canonicalHash([2, 1]))
  })

  test("undefined object fields do not collide with omitted fields", () => {
    expect(canonicalJson({ x: undefined })).not.toBe(canonicalJson({}))
    expect(canonicalJson({ x: undefined })).not.toBe(canonicalJson({ x: null }))
  })

  test("Dates do not collide with equal ISO strings", () => {
    const iso = "2026-08-09T00:00:00.000Z"
    expect(canonicalJson(new Date(iso))).not.toBe(canonicalJson(iso))
  })

  test("binary does not collide with an equal base64 string", () => {
    const base64 = Buffer.from("hello").toString("base64")
    expect(canonicalJson(Buffer.from("hello"))).not.toBe(canonicalJson(base64))
  })

  test("negative zero does not collide with positive zero", () => {
    expect(canonicalJson(-0)).not.toBe(canonicalJson(0))
  })

  test("preserves value types across distinct representations", () => {
    expect(canonicalJson("1")).not.toBe(canonicalJson(1))
    expect(canonicalJson(true)).not.toBe(canonicalJson(1))
    expect(canonicalJson(null)).not.toBe(canonicalJson(0))
  })

  test("fails closed on non-canonicalizable values", () => {
    expect(canonicalJson(1n)).toBeUndefined()
    expect(canonicalJson(() => {})).toBeUndefined()
    expect(canonicalJson(Symbol("x"))).toBeUndefined()
    expect(canonicalJson(NaN)).toBeUndefined()
    expect(canonicalJson(Infinity)).toBeUndefined()
    expect(canonicalJson(new (class {})())).toBeUndefined()
    expect(canonicalHash({ nested: { fn: () => {} } })).toBeUndefined()
  })

  test("digest is deterministic for identical inputs", () => {
    const input = { path: "src/a.ts", oldString: "x", newString: "y", replaceAll: false }
    expect(canonicalHash(input)).toBe(canonicalHash({ ...input }))
    expect(canonicalHash(input)).toMatch(/^[0-9a-f]{64}$/)
  })
})
