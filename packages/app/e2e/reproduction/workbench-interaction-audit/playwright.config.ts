import { defineConfig } from "@playwright/test"
import { fileURLToPath } from "node:url"
import { resolve } from "node:path"

const root = fileURLToPath(new URL("../../../../../", import.meta.url))
const audit = resolve(root, "docs/ui-redesign/interaction-audit-v3-20261029")
const run = process.env.WORKBENCH_AUDIT_RUN
const port = Number(process.env.WORKBENCH_AUDIT_PORT)
if (!run || !/^workbench-[a-z0-9-]+$/.test(run) || !Number.isInteger(port) || port < 10000 || port === 9222)
  throw new Error("An owned workbench audit run and high loopback port are required")
const baseURL = `http://127.0.0.1:${port}`
process.env.PLAYWRIGHT_BASE_URL = baseURL
process.env.PLAYWRIGHT_PORT = String(port)
process.env.PLAYWRIGHT_SERVER_HOST = "127.0.0.1"
process.env.PLAYWRIGHT_SERVER_PORT = String(port)
process.env.ARFORGE_PLAYWRIGHT_TEMP_PORT = String(port)

export default defineConfig({
  testDir: "../..",
  testMatch: [
    "performance/timeline/{file-preview,text-editor,pdf-preview,office-preview,html-preview,html-resource-preview,html-element-selection,html-selection-reference,html-edit-refresh}.spec.ts",
    "performance/workbench-v2/workbench-preview.spec.ts",
    "regression/{file-browser-sidebar-tab-switch,terminal-composer-focus,terminal-tab-switch,terminal-hidden,review-open-file,review-tab-switch,review-state-persistence,review-line-comment,review-terminal-stacked,review-image-flash}.spec.ts",
    "reproduction/workbench-interaction-audit/*.spec.ts",
  ],
  outputDir: resolve(audit, run, "results"),
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 45000,
  globalTimeout: 600000,
  expect: { timeout: 10000 },
  reporter: [["line"], ["json", { outputFile: resolve(audit, run, "results.json") }]],
  use: {
    baseURL,
    locale: "en-US",
    serviceWorkers: "block",
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
    launchOptions: { executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe" },
  },
  webServer: {
    command: `"${resolve(root, ".tools/bun-1.3.14/bun.exe")}" "${fileURLToPath(new URL("./server.ts", import.meta.url))}"`,
    cwd: resolve(root, "packages/app"),
    url: `${baseURL}/__workbench-audit-ready`,
    reuseExistingServer: false,
    timeout: 180000,
    env: { WORKBENCH_AUDIT_RUN: run, WORKBENCH_AUDIT_PORT: String(port) },
  },
})
