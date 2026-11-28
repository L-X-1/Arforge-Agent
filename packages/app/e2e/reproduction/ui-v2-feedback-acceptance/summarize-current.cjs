const fs = require("node:fs")
const path = require("node:path")
const assert = require("node:assert/strict")
const { createHash } = require("node:crypto")
const root = __dirname
const beforeID = "workspace-baseline-2026-10-28T14-21-26-953Z"
const afterID = "workspace-fixed-2026-10-28T14-23-48-966Z"
const read = (id) => JSON.parse(fs.readFileSync(path.join(root, "results", id, "report.json"), "utf8"))
const before = read(beforeID), after = read(afterID)
assert.equal(before.cases.filter((c) => !c.passed).length, 1)
assert.equal(after.cases.length, 26)
assert.ok(after.cases.every((c) => c.passed))
assert.deepEqual(after.errors, [])
for (const c of after.cases) {
  assert.deepEqual(c.pageErrors, []); assert.deepEqual(c.networkViolations, [])
  assert.deepEqual(c.application.violations, []); assert.deepEqual(c.application.nativeAttempts, [])
}
const parentSamples = (report) => report.cases.filter((c) => c.name.startsWith("parent-production-ready-")).map((c) => c.readyMs)
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]
const sources = ["session-feedback-control.tsx", "session-operations-dialog.tsx"].map((name) => {
  const file = path.resolve(root, "../../../src/components/session", name)
  return { file, normalizedSourceSHA256: createHash("sha256").update(fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n")).digest("hex") }
})
const result = { capturedAt: new Date().toISOString(), beforeID, afterID, passed: 26, interactions: 20, baselineChecks: 6, parentInteractions: 7,
  sources, productionReadyMs: { before: parentSamples(before), after: parentSamples(after), beforeMedian: median(parentSamples(before)), afterMedian: median(parentSamples(after)) },
  sourceCaptureNote: "Source values describe the inspection time. The shared parent also contains later Task-only repairs; the feedback/location paths are unchanged from the retained feedback browser run and the final integrated typecheck/build checks the current parent.",
  fixes: ["Preserve structured public API errors", "Bind feedback query location to the actual parent SessionsGetOutput.location, not the server current directory"],
  boundaries: ["Actual production SessionSettingsPanels/FeedbackControl/ServerSDKProvider/request adapter with memory transport", "Location policy models the inspected LocationMiddleware and Core Feedback session-directory check, not a live Core/database test", "Scope changes are fixture-driven; no global route/native acceptance", "Shared-machine readiness samples do not establish statistical no-regression performance"],
}
fs.writeFileSync(path.join(root, "results", "current-acceptance.json"), JSON.stringify(result, null, 2))
console.log(JSON.stringify({ passed: result.passed, interactions: result.interactions, baselineChecks: result.baselineChecks, productionReadyMs: result.productionReadyMs }))
