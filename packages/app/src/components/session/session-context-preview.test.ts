import { describe, expect, test } from "bun:test"
import { contextReadRevision, createContextPreviewController, type ContextPreviewSnapshot, type ContextPreviewState } from "./session-context-preview"

const snapshot = (revision = "v1"): ContextPreviewSnapshot => ({
  sessionID: "ses_owned", directory: "C:/isolated/context", projectID: "project", updatedAt: 1,
  revision, sampledAt: 2, candidates: [{ id: "msg_real", type: "user", createdAt: 1 }], contextJSON: '[{"id":"msg_real"}]',
})
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done }); return { promise, resolve } }

describe("context preview owner", () => {
  test("only reads on open/cancel and rechecks exact evidence before original compact; admission is not completion", async () => {
    let reads = 0, writes = 0
    let state: ContextPreviewState = { phase: "closed" }
    const controller = createContextPreviewController({
      capture: () => ({ key: "A", isCurrent: () => true, read: async () => { reads++; return snapshot() }, compact: async () => { writes++ } }),
      update: next => { state = next },
    })
    await controller.open(); expect(reads).toBe(1); expect(writes).toBe(0)
    controller.close(); expect(writes).toBe(0)
    await controller.open(); await controller.confirm()
    expect(reads).toBe(3); expect(writes).toBe(1); expect(state.phase).toBe("admitted")
    await controller.confirm(); expect(writes).toBe(1)
    expect(state.canCheckResult).toBe(false)
    await controller.checkResult()
    await controller.open()
    expect(state.phase).toBe("ready")
    expect(reads).toBe(4)
    expect(writes).toBe(1)
  })
  test("same IDs with changed content revision invalidate the preview without writing", async () => {
    let reads = 0, writes = 0
    let state: ContextPreviewState = { phase: "closed" }
    const controller = createContextPreviewController({ capture: () => ({ key: "A", isCurrent: () => true,
      read: async () => snapshot(++reads === 1 ? "v1" : "v2"), compact: async () => { writes++ } }), update: next => { state = next } })
    await controller.open(); await controller.confirm()
    expect(state.phase).toBe("stale"); expect(state.snapshot).toBeUndefined(); expect(writes).toBe(0)
  })
  for (const phase of ["read", "confirm"] as const) test(`server/session/model A→B→A invalidation drops late ${phase} and prevents compact`, async () => {
    const pending = deferred<ContextPreviewSnapshot>(); let reads = 0, writes = 0
    let state: ContextPreviewState = { phase: "closed" }
    const controller = createContextPreviewController({ capture: () => ({ key: "A", isCurrent: () => true,
      read: async () => ++reads === (phase === "read" ? 1 : 2) ? pending.promise : snapshot(), compact: async () => { writes++ } }), update: next => { state = next } })
    const open = controller.open()
    if (phase === "confirm") await open
    const action = phase === "read" ? open : controller.confirm()
    controller.invalidate(); pending.resolve(snapshot()); await action
    expect(state.phase).toBe("stale"); expect(state.snapshot).toBeUndefined(); expect(writes).toBe(0)
  })
  test("real unsupported/error response stays failure with retained evidence; retry must reread", async () => {
    let reads = 0, writes = 0; let state: ContextPreviewState = { phase: "closed" }
    const controller = createContextPreviewController({ capture: () => ({ key: "A", isCurrent: () => true,
      read: async () => { reads++; return snapshot() }, compact: async () => { writes++; throw new Error("compact unavailable503") } }), update: next => { state = next } })
    await controller.open(); await controller.confirm()
    expect(state.phase).toBe("error"); expect(String(state.error)).toContain("503"); expect(state.snapshot?.revision).toBe("v1")
    await controller.confirm(); expect(reads).toBe(3); expect(writes).toBe(2); expect(state.phase).toBe("error")
  })

  test("a lost response can be verified after its own context change without resubmitting", async () => {
    const receipt = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    let current = true
    let visibleRequest: string | undefined
    let submitted: string | undefined
    let writes = 0
    let state: ContextPreviewState = { phase: "closed" }
    const controller = createContextPreviewController({
      capture: () => ({
        key: "A", isCurrent: () => current, isOwner: () => true, read: async () => snapshot(),
        compact: async (_, id) => { writes++; submitted = id; started.resolve(); await receipt.promise },
        verify: async (id) => visibleRequest === id,
      }),
      update: next => { state = next },
    })
    await controller.open()
    const pending = controller.confirm()
    await started.promise
    current = false
    visibleRequest = "unrelated compaction"
    controller.invalidate()
    receipt.reject(new TypeError("Failed to fetch"))
    await pending
    expect(state.phase).toBe("unconfirmed")
    await controller.confirm()
    await controller.open()
    expect(state.phase).toBe("unconfirmed")
    expect(writes).toBe(1)
    visibleRequest = submitted
    await controller.checkResult()
    expect(state.phase).toBe("completed")
    expect(writes).toBe(1)
  })

  test("a verification result from the retired owner cannot settle a replacement preview", async () => {
    const check = Promise.withResolvers<boolean>()
    const started = Promise.withResolvers<void>()
    let owner = true
    let state: ContextPreviewState = { phase: "closed" }
    const controller = createContextPreviewController({
      capture: () => ({
        key: "A", isCurrent: () => owner, isOwner: () => owner, read: async () => snapshot(),
        compact: async () => undefined, verify: () => { started.resolve(); return check.promise },
      }),
      update: next => { state = next },
    })
    await controller.open()
    const pending = controller.confirm()
    await started.promise
    owner = false
    controller.invalidate()
    owner = true
    await controller.open()
    check.resolve(true)
    await pending
    expect(state.phase).toBe("ready")
  })

  test("an acknowledged request retains the exact read-only result check after a failed lookup", async () => {
    let state: ContextPreviewState = { phase: "closed" }
    let submitted: string | undefined
    let writes = 0
    let previewReads = 0
    const checks: string[] = []
    const controller = createContextPreviewController({
      capture: () => ({
        key: "A",
        isCurrent: () => true,
        read: async () => { previewReads++; return snapshot() },
        compact: async (_, id) => { writes++; submitted = id },
        verify: async (id) => {
          checks.push(id)
          if (checks.length === 1) throw new TypeError("Failed to fetch")
          return checks.length === 3 && id === submitted
        },
      }),
      update: next => { state = next },
    })
    await controller.open()
    await controller.confirm()
    expect(state.phase).toBe("admitted")
    expect(state.canCheckResult).toBe(true)
    await controller.open()
    await controller.confirm()
    expect(previewReads).toBe(2)
    expect(writes).toBe(1)
    await controller.checkResult()
    expect(state.phase).toBe("admitted")
    expect(state.canCheckResult).toBe(true)
    await controller.checkResult()
    expect(state.phase).toBe("completed")
    if (!submitted) throw new Error("Expected the original compression request ID")
    expect(checks).toEqual([submitted, submitted, submitted])
    expect(writes).toBe(1)
  })
  test("content digest detects same-length edits and source changes", async () => {
    expect(await contextReadRevision({ id: "same", text: "abc" })).not.toBe(await contextReadRevision({ id: "same", text: "xyz" }))
    expect(await contextReadRevision({ directory: "A" })).not.toBe(await contextReadRevision({ directory: "B" }))
  })
  test("an identical display fingerprint cannot hide changed exact context bytes", async () => {
    let reads = 0, writes = 0; let state: ContextPreviewState = { phase: "closed" }
    const controller = createContextPreviewController({ capture: () => ({ key: "A", isCurrent: () => true,
      read: async () => ({ ...snapshot("same-display-fingerprint"), contextJSON: ++reads === 1 ? "original" : "changed!" }),
      compact: async () => { writes++ } }), update: next => { state = next } })
    await controller.open(); await controller.confirm()
    expect(state.phase).toBe("stale"); expect(writes).toBe(0)
  })
})
