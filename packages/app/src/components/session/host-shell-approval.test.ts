import { expect, test } from "bun:test"
import { hostShellDirectory } from "./host-shell-approval"

test("accepts host scope only on an explicit shell confirmation", () => {
  const cwd = "C:\\工作区\\测试目录"
  const metadata = { shellExecution: { authority: "host-account", cwd } }
  const request = { action: "bash", requiresHumanConfirmation: true, metadata }

  expect(hostShellDirectory(request)).toBe(cwd)
  expect(hostShellDirectory({ ...request, requiresHumanConfirmation: false })).toBeUndefined()
  expect(hostShellDirectory({ ...request, action: "task" })).toBeUndefined()
  expect(hostShellDirectory({ action: "bash", requiresHumanConfirmation: true })).toBeUndefined()
  expect(hostShellDirectory({ ...request, metadata: { shellExecution: { ...metadata.shellExecution, cwd: 1 } } }))
    .toBeUndefined()
})
