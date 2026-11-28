import { test, expect } from "@playwright/test"
import type { Mcp } from "@arforge-ai/schema/mcp"
import { buildInitialStreamEvent, setupTimelineBenchmark } from "./session-timeline-benchmark.fixture"

test("the exact MCP task card keeps forms and stop receipts usable at 600 CSS pixels", async ({ page }) => {
  const fixture = await setupTimelineBenchmark(page, { historyTurns: 4, eventBatch: 1, newLayoutDesigns: true })
  await page.setViewportSize({ width: 600, height: 900 })
  const anchor = buildInitialStreamEvent(1)
  if (anchor.payload.type !== "message.part.updated") throw new Error("Missing live timeline anchor")
  const { sessionID, messageID } = anchor.payload.properties.part
  const actionID = "act_owned_mcp_task"
  const partID = "prt_owned_mcp_task"
  const revision = "b".repeat(64)
  const inputKey = "a".repeat(64)
  const marker = "SYNTHETIC-MCP-TASK-HANDLE-OMITTED"
  const formMessage = "<img src='fixture-only.png'> Enter your name."
  const base = { actionID, sessionID, server: "Owned MCP", tool: "Echo", canStop: true, revision }
  let view: Mcp.TaskView = { ...base, state: "working" }
  const calls: { method: string; path: string; body?: unknown }[] = []
  const location = { directory: anchor.directory, project: { id: "global", directory: anchor.directory } }
  const path = `/api/mcp/tasks/${actionID}`
  await page.route(url => url.pathname === path || url.pathname === path + "/input" || url.pathname === path + "/stop", async route => {
    const request = route.request()
    const method = request.method()
    const pathname = new URL(request.url()).pathname
    calls.push({ method, path: pathname, ...(method === "POST" ? { body: request.postDataJSON() } : {}) })
    const data = method === "GET" ? { ...view, taskId: marker } : {
      actionID, state: pathname.endsWith("/stop") ? "stop-requested" : "input-delivered",
    }
    await route.fulfill({ json: { location, data } })
  })
  const publish = (statusRevision: number, complete = false) => {
    const metadata = { mcpTaskActionID: actionID, mcpTaskStatusRevision: statusRevision }
    return fixture.transport.enqueue({
      directory: anchor.directory,
      payload: { type: "message.part.updated", properties: { part: {
        id: partID, sessionID, messageID, callID: "call_owned_mcp_task", type: "tool", tool: "owned_echo",
        state: complete
          ? { status: "completed", input: {}, output: "Done", title: "Echo", time: { start: 1, end: 2 },
            metadata: { output: "Done", metadata } }
          : { status: "running", input: {}, time: { start: 1 }, metadata },
      } } },
    })
  }

  const card = page.locator(`[data-component="mcp-task-card"][data-action-id="${actionID}"]`)
  await expect(card).toHaveCount(0)
  expect(calls).toHaveLength(0)
  publish(1)
  await expect(card.locator('[data-status="working"]')).toBeVisible()
  await card.evaluate(node => { node.dataset.acceptanceInstance = "original" })
  expect(calls).toHaveLength(1)
  const row = page.locator('[data-timeline-row="AssistantPart"]').filter({ has: page.locator(`[data-timeline-part-id="${partID}"]`) })
  await expect(row.locator('[data-component="mcp-task-card"]')).toHaveCount(1)
  view = { ...base, state: "input_required", inputRequests: [{ key: inputKey, message: formMessage,
    fields: [{ key: "name", label: "Name", kind: "text", required: true, max: 24 }] }] }
  publish(2)
  await expect(card.locator('[data-status="input_required"]')).toBeVisible()
  const opener = card.getByRole("button", { name: /^(Review and fill|查看并填写)$/ })
  const form = card.locator('[data-slot="mcp-task-form"]')
  await expect(form).toHaveCount(0)
  await opener.focus()
  await page.keyboard.press("Enter")
  const name = form.getByRole("textbox", { name: "Name" })
  await expect(name).toBeFocused()
  await expect(form).toContainText(formMessage)
  await expect(form.locator("img")).toHaveCount(0)
  expect(await card.innerHTML()).not.toContain(marker)
  await page.screenshot({ path: test.info().outputPath("task-form-600.png") })
  const layout = await card.evaluate(node => ({ viewport: innerWidth, pageWidth: document.documentElement.scrollWidth,
    cardWidth: node.clientWidth, contentWidth: node.scrollWidth }))
  expect(layout.viewport).toBe(600)
  expect(layout.pageWidth).toBe(600)
  expect(layout.contentWidth).toBeLessThanOrEqual(layout.cardWidth)
  await page.keyboard.press("Escape")
  await expect(form).toHaveCount(0)
  await expect(opener).toBeFocused()
  expect(calls.filter(call => call.method === "POST")).toHaveLength(0)
  await page.keyboard.press("Enter")
  await name.fill("Alice")
  await form.getByRole("button", { name: /^(Send response|提交内容)$/ }).click()
  await expect(card).toContainText(/Response sent|已提交/)
  expect(calls.filter(call => call.method === "POST")).toEqual([
    { method: "POST", path: path + "/input", body: { revision, key: inputKey, decision: "accept", values: { name: "Alice" } } },
  ])

  await card.getByRole("button", { name: /^(Request remote stop|请求远程停止)$/ }).click()
  const confirm = page.getByRole("dialog").getByRole("button", { name: /^(Send stop request|发送停止请求)$/ })
  await expect(confirm).toBeVisible()
  expect(calls.filter(call => call.path.endsWith("/stop"))).toHaveLength(0)
  await confirm.click()
  await expect(card.locator('[data-status="stop_requested"]')).toBeVisible()
  expect(calls.filter(call => call.path.endsWith("/stop"))).toEqual([
    { method: "POST", path: path + "/stop", body: { revision } },
  ])
  await page.screenshot({ path: test.info().outputPath("task-stop-requested-600.png") })
  view = { ...base, canStop: false, state: "completed" }
  publish(3, true)
  await expect(card.locator('[data-status="completed"]')).toBeVisible()
  await expect(card).toHaveCount(1)
  await expect(card).toHaveAttribute("data-acceptance-instance", "original")
  await expect(card.locator('[data-status="cancelled"]')).toHaveCount(0)
  console.log("MCP_TASK_CARD " + JSON.stringify({ layout, requests: calls.map(({ method, path }) => ({ method, path })) }))
})
