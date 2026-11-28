import { expect, test } from "bun:test"
import { ServerScope } from "@/utils/server-scope"
import { createWorkflowStartRecovery, type WorkflowStartReceipt } from "./workflow-start-recovery"

const scope = {
  server: ServerScope.local,
  account: "user",
  directory: "E:\\repo",
  workspace: "workspace",
  sessionID: "session",
}
const receipt: WorkflowStartReceipt = {
  path: ".arforge/workflows/test.json",
  runID: "run_workflow_0123456789abcdef0123456789abcdef",
  permissionMode: "plan",
  maxParallel: 2,
}

function sessionStorageFixture() {
  const data = new Map<string, string>()
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value) },
    removeItem: (key: string) => { data.delete(key) },
  }
}

test("restores the exact launch through a new panel with the same workspace and session", () => {
  const storage = sessionStorageFixture()
  const current = createWorkflowStartRecovery(scope, storage)
  current.remember(receipt)
  const reopened = createWorkflowStartRecovery({ ...scope, directory: "E:/repo/" }, storage)
  expect(reopened.list()).toEqual([receipt])
  reopened.forget(receipt.path, receipt.runID)
  expect(storage.data.size).toBe(0)
})

test("separates server, account, directory, workspace and session", () => {
  const storage = sessionStorageFixture()
  createWorkflowStartRecovery(scope, storage).remember(receipt)
  for (const changed of [
    { server: "another" as ServerScope },
    { account: "other" },
    { directory: "E:/other" },
    { workspace: "other" },
    { sessionID: "other" },
  ]) {
    expect(createWorkflowStartRecovery({ ...scope, ...changed }, storage).list()).toEqual([])
  }
})

test("clears only the confirmed ID and keeps other pending launches", () => {
  const recovery = createWorkflowStartRecovery(scope, sessionStorageFixture())
  const another = { ...receipt, path: ".arforge/workflows/other.json" }
  const newer = { ...receipt, runID: "run_workflow_1123456789abcdef0123456789abcdef" }
  recovery.remember(receipt)
  recovery.remember(another)
  recovery.remember(newer)
  recovery.forget(receipt.path, receipt.runID)
  expect(recovery.list()).toEqual([another, newer])
})

test("ignores an invalid or unavailable journal", () => {
  const storage = sessionStorageFixture()
  const recovery = createWorkflowStartRecovery(scope, storage)
  recovery.remember(receipt)
  const key = [...storage.data.keys()][0]!
  storage.setItem(key, JSON.stringify([{ ...receipt, maxParallel: 99 }]))
  expect(recovery.list()).toEqual([])
  expect(createWorkflowStartRecovery(scope, undefined).list()).toEqual([])
})
