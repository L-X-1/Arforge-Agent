import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@arforge-ai/core/util/encode"
import { mockArforgeServer } from "../../utils/mock-server"
import { expectSessionTitle } from "../../utils/waits"
import { expandWorkbench } from "../../utils/workbench"

const directory = "C:/Arforge/IsolatedWorkbenchAudit"
const projectID = "proj_isolated_workbench_audit"
const sessionID = "ses_isolated_workbench_audit"
const otherSessionID = "ses_isolated_workbench_audit_other"
const server = `http://127.0.0.1:${process.env.PLAYWRIGHT_SERVER_PORT}`
const ptyID = "pty_isolated_audit"
test.use({ viewport: { width: 1440, height: 900 } })

async function setup(page: Page, opened = true) {
  const state = {
    text: "# Original\n",
    version: "a".repeat(64),
    writes: [] as string[],
    renames: [] as string[],
    reads: [] as string[],
    gate: undefined as Promise<void> | undefined,
  }
  await mockArforgeServer(page, {
    protocol: "v2",
    directory,
    project: {
      id: projectID,
      worktree: directory,
      name: "isolated-workbench",
      time: { created: 1700000000000, updated: 1700000000000 },
      sandboxes: [],
    },
    provider: {
      all: [
        { id: "arforge", name: "Arforge", models: { test: { id: "test", name: "Test", limit: { context: 200000 } } } },
      ],
      connected: ["arforge"],
      default: { providerID: "arforge", modelID: "test" },
    },
    sessions: [
      ...[sessionID, otherSessionID].map((id) => ({
        id,
        slug: id,
        projectID,
        directory,
        title: id === sessionID ? "Isolated workbench audit" : "Another audit session",
        version: "dev",
        time: { created: 1700000000000, updated: 1700000000000 },
      })),
    ],
    vcsDiff: [],
    pageMessages: () => ({ items: [] }),
    fileList: (path) =>
      path
        ? []
        : ["notes.md", "other.ts"].map((name) => ({
            name,
            path: name,
            absolute: `${directory}/${name}`,
            type: "file",
            ignored: false,
          })),
    fileContent: (path) => {
      state.reads.push(path)
      return { type: "text", content: path === "notes.md" ? state.text : "const other = true" }
    },
  })
  await page.route("**/api/fs/text?*", async (route) => {
    const request = route.request()
    expect(new URL(request.url()).searchParams.get("location[directory]")).toBe(directory)
    const path = new URL(request.url()).searchParams.get("path") ?? "notes.md"
    if (request.method() === "PUT") {
      const body = request.postDataJSON()
      state.writes.push(body.text)
      await state.gate
      if (body.baseVersion !== state.version)
        return route.fulfill({
          status: 409,
          contentType: "application/json",
          body: JSON.stringify({ data: { message: "Disk version changed" } }),
        })
      state.text = body.text
      state.version = "b".repeat(64)
    }
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        location: { directory },
        data: { path, text: state.text, version: state.version, bom: false, lineEnding: "lf" },
      }),
    })
  })
  const pty = {
    id: ptyID,
    title: "Terminal 1",
    command: "cmd.exe",
    args: [],
    cwd: directory,
    status: "running",
    pid: 1,
  }
  const location = { directory, project: { id: projectID, directory } }
  await page.route("**/api/pty**", async (route) => {
    const path = new URL(route.request().url()).pathname
    if (path.endsWith("connect-token"))
      return route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ location, data: { ticket: "audit-fixture", expires_in: 60 } }),
      })
    const body = route.request().postData()
    if (body && route.request().method() === "PUT") {
      const value = JSON.parse(body)
      if (value.title) {
        state.renames.push(value.title)
        pty.title = value.title
      }
    }
    await route.fulfill({ contentType: "application/json", body: JSON.stringify({ location, data: pty }) })
  })
  await page.routeWebSocket(new RegExp(`/api/pty/${ptyID}/connect`), () => {})
  await page.addInitScript(
    ({ directory, server, sessionID, otherSessionID, opened }) => {
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      localStorage.setItem(
        "arforge.global.dat:server",
        JSON.stringify({
          projects: { local: [{ worktree: directory, expanded: true }] },
          lastProject: { local: directory },
        }),
      )
      localStorage.setItem("arforge.global.dat:layout", JSON.stringify({ review: { panelOpened: opened } }))
      localStorage.setItem(
        "arforge.window.browser.dat:tabs",
        JSON.stringify([sessionID, otherSessionID].map((id) => ({ type: "session", server, sessionId: id }))),
      )
    },
    { directory, server, sessionID, otherSessionID, opened },
  )
  await page.goto(`/server/${base64Encode(server)}/session/${sessionID}`)
  await expectSessionTitle(page, "Isolated workbench audit")
  return state
}

async function editor(page: Page) {
  const panel = page.locator("#review-panel")
  await panel.getByRole("button", { name: "Open file", exact: true }).click()
  await panel.getByRole("button", { name: "notes.md", exact: true }).click()
  await panel.getByRole("button", { name: "Edit file", exact: true }).click()
  const code = panel.locator(".cm-content")
  await expect(code).toBeVisible()
  return code
}

async function compactNavigation(page: Page, pinFromTab = false) {
  const panel = page.locator("#review-panel")
  await panel.getByRole("button", { name: "Open file", exact: true }).click()
  await panel.getByRole("button", { name: "notes.md", exact: true }).dblclick()
  if (pinFromTab) await panel.getByRole("tab", { name: "notes.md", exact: true }).dblclick()
  const workbench = panel.locator('[data-component="review-file-workbench"]')
  await expect(workbench).toHaveAttribute("data-compact", "true")
  await expect(workbench).toHaveAttribute("data-navigation", "false")
  await workbench.locator('[data-slot="workbench-pane-switch"] button').first().click()
  await panel.getByRole("button", { name: "other.ts", exact: true }).click()
  await expect(panel.locator('[data-component="file-preview"]')).toContainText("const other = true")
  await panel.getByRole("button", { name: "All tabs", exact: true }).click()
  await page.getByRole("menuitem", { name: /notes.md/ }).click()
  await expect(panel.locator('[data-component="file-preview"]')).toContainText("# Original")
  await expect(page.locator('[data-component="workbench-browser-panel"]')).toHaveCount(0)
  await expect(panel.getByRole("button", { name: "More file actions", exact: true })).toHaveCount(0)
}

test("compact pane navigation and the actual all-tabs menu preserve file capabilities", async ({ page }) => {
  await setup(page)
  await compactNavigation(page)
})

test("real all-tabs menu activates a file pinned through its tab control", async ({ page }) => {
  await setup(page)
  await compactNavigation(page, true)
})

test("440px compact workbench keeps directory, all tabs and native-unsupported web files reachable", async ({
  page,
}) => {
  await setup(page)
  const panel = page.locator("#review-panel")
  const geometry = () =>
    panel.evaluate((element) => {
      const host = element.closest('[data-component="session-workbench-host"]')
      const row = host?.parentElement
      const nodes: Array<{ label: string; element: Element | null | undefined }> = []
      let ancestor: Element | null = element
      for (let depth = 0; ancestor && depth <= 4; depth++, ancestor = ancestor.parentElement)
        nodes.push({ label: depth === 0 ? "review-panel" : `ancestor-${depth}`, element: ancestor })
      nodes.push({ label: "panel-row", element: row }, { label: "chat-sibling", element: row?.firstElementChild })
      return nodes.map(({ label, element }) => {
        if (!(element instanceof HTMLElement)) return { label, missing: true }
        const style = getComputedStyle(element)
        const rect = element.getBoundingClientRect()
        return {
          label,
          tag: element.tagName,
          id: element.id,
          component: element.dataset.component,
          className: element.className,
          clientWidth: element.clientWidth,
          offsetWidth: element.offsetWidth,
          scrollWidth: element.scrollWidth,
          rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
          style: Object.fromEntries(
            [
              "box-sizing",
              "border-left-width",
              "border-right-width",
              "border-top-width",
              "border-bottom-width",
              "padding-left",
              "padding-right",
              "padding-top",
              "padding-bottom",
              "gap",
              "column-gap",
              "row-gap",
              "width",
              "min-width",
              "max-width",
              "flex",
              "flex-basis",
              "flex-grow",
              "flex-shrink",
              "display",
              "position",
              "transition",
            ].map((key) => [key, style.getPropertyValue(key)]),
          ),
        }
      })
    })
  await test
    .info()
    .attach("workbench-width-before", {
      body: JSON.stringify(await geometry(), null, 2),
      contentType: "application/json",
    })
  try {
    await expect.poll(() => panel.evaluate((element) => element.clientWidth)).toBe(440)
  } finally {
    await test
      .info()
      .attach("workbench-width-after", {
        body: JSON.stringify(await geometry(), null, 2),
        contentType: "application/json",
      })
  }
})

test("collapsing workbench returns to its actual opener and keeps composer draft", async ({ page }) => {
  await page.addInitScript(() => {
    const trail: string[] = []
    Reflect.set(window, "__auditFocus", trail)
    for (const type of ["focusin", "pointerdown"])
      document.addEventListener(
        type,
        (event) => {
          const element = event.target as HTMLElement
          trail.push(
            `${type}:${element.tagName}:${element.getAttribute("aria-label") ?? element.getAttribute("data-component") ?? element.className}`,
          )
        },
        true,
      )
    window.addEventListener("blur", () => trail.push("window-blur"))
  })
  await setup(page, false)
  const composer = page.getByRole("textbox", { name: "Prompt", exact: true })
  await composer.fill("keep composer draft")
  const opener = page.getByRole("button", { name: "Toggle review", exact: true })
  await opener.click()
  await expect(opener).toBeFocused()
  await editor(page)
  await page.getByRole("button", { name: "Collapse workbench", exact: true }).click()
  await test.info().attach("focus-events", {
    body: JSON.stringify(await page.evaluate(() => Reflect.get(window, "__auditFocus"))),
    contentType: "application/json",
  })
  await expect(opener).toBeFocused()
  await expect(composer).toHaveText("keep composer draft")
})

test("late save acknowledgement cannot replace a newer reopened file draft", async ({ page }) => {
  const state = await setup(page)
  await expandWorkbench(page)
  let code = await editor(page)
  await code.fill("first saved snapshot")
  let release!: () => void
  state.gate = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await expect.poll(() => state.writes.length).toBe(1)
  const panel = page.locator("#review-panel")
  await panel.getByRole("button", { name: "other.ts", exact: true }).click()
  await panel.getByRole("button", { name: "notes.md", exact: true }).click()
  await panel.getByRole("button", { name: "Edit file", exact: true }).click()
  code = panel.locator(".cm-content")
  await code.fill("newer reopened draft")
  release()
  await expect.poll(() => state.text).toBe("first saved snapshot")
  // Remount once more to inspect the actual retained repository, not just stale editor DOM.
  await panel.getByRole("button", { name: "other.ts", exact: true }).click()
  await panel.getByRole("button", { name: "notes.md", exact: true }).click()
  await panel.getByRole("button", { name: "Edit file", exact: true }).click()
  await expect(panel.locator(".cm-content")).toHaveText("newer reopened draft")
  expect(state.writes).toEqual(["first saved snapshot"])
})

test("dirty file close can cancel or retain its draft without a disk write", async ({ page }) => {
  const state = await setup(page)
  await expandWorkbench(page)
  const code = await editor(page)
  await code.fill("retained close draft")
  const panel = page.locator("#review-panel")
  const tab = panel.getByRole("tab", { name: /notes\.md/ })
  await tab.click({ button: "middle" })
  const confirmation = page.getByRole("dialog", { name: "Close an unsaved file", exact: true })
  await expect(confirmation).toContainText(directory)
  await expect(confirmation).toContainText("notes.md")
  await expect(confirmation.getByRole("button", { name: "Cancel", exact: true })).toBeFocused()
  await confirmation.getByRole("button", { name: "Cancel", exact: true }).click()
  await expect(code).toHaveText("retained close draft")
  await tab.click({ button: "middle" })
  await confirmation.getByRole("button", { name: "Keep draft and close", exact: true }).click()
  await expect(tab).toHaveCount(0)
  expect(state.writes).toEqual([])
  const restored = await editor(page)
  await expect(restored).toHaveText("retained close draft")
  await expect(panel.locator('[data-component="text-document-editor"]')).toHaveAttribute("data-dirty", "true")
  expect(state.text).toBe("# Original\n")
})

test("collapsing terminal returns its actual opener without consuming the composer draft", async ({ page }) => {
  await setup(page, false)
  const composer = page.getByRole("textbox", { name: "Prompt", exact: true })
  await composer.fill("terminal close draft")
  const opener = page.getByRole("button", { name: "Toggle terminal", exact: true })
  await opener.click()
  await expect(page.locator("#terminal-panel textarea")).toHaveCount(1)
  await page.getByRole("button", { name: "Collapse terminal", exact: true }).click()
  await expect(opener).toBeFocused()
  await expect(page.locator("#terminal-panel")).toHaveCount(0)
  await expect(composer).toHaveText("terminal close draft")
})

test("compact pointer single click waits500ms before opening the actual temporary preview", async ({ page }) => {
  const state = await setup(page)
  const panel = page.locator("#review-panel")
  await panel.getByRole("button", { name: "Open file", exact: true }).click()
  const started = Date.now()
  await panel.getByRole("button", { name: "notes.md", exact: true }).click()
  await page.waitForTimeout(200)
  expect(state.reads).toEqual([])
  await expect(panel.getByRole("button", { name: "notes.md", exact: true })).toBeVisible()
  await expect(panel.locator('[data-component="file-preview"]')).toContainText("# Original")
  expect(Date.now() - started).toBeGreaterThanOrEqual(500)
  await panel.getByRole("button", { name: "All tabs", exact: true }).click()
  await expect(page.getByRole("menuitem", { name: /notes\.md.*Preview/ })).toBeVisible()
})

test("compact human second click at200ms pins immediately and remains in all tabs", async ({ page }) => {
  await setup(page)
  const panel = page.locator("#review-panel")
  await panel.getByRole("button", { name: "Open file", exact: true }).click()
  const row = panel.getByRole("button", { name: "notes.md", exact: true })
  await row.click()
  await page.waitForTimeout(200)
  await expect(row).toBeVisible()
  await row.click({ clickCount: 2 })
  await expect(panel.locator('[data-component="file-preview"]')).toContainText("# Original")
  await panel.locator('[data-slot="workbench-pane-switch"] button').first().click()
  await panel.getByRole("button", { name: "other.ts", exact: true }).click()
  await expect(panel.locator('[data-component="file-preview"]')).toContainText("const other = true")
  await panel.getByRole("button", { name: "All tabs", exact: true }).click()
  const pinned = page.getByRole("menuitem", { name: /notes\.md/ })
  await expect(pinned).toBeVisible()
  await expect(pinned).not.toContainText("Preview")
  await pinned.click()
  await expect(panel.locator('[data-component="file-preview"]')).toContainText("# Original")
})

test("compact rapid file clicks cancel the original captured path", async ({ page }) => {
  const state = await setup(page)
  const panel = page.locator("#review-panel")
  await panel.getByRole("button", { name: "Open file", exact: true }).click()
  await panel.getByRole("button", { name: "notes.md", exact: true }).click()
  await page.waitForTimeout(100)
  await panel.getByRole("button", { name: "other.ts", exact: true }).click()
  await expect(panel.locator('[data-component="file-preview"]')).toContainText("const other = true")
  expect(state.reads).not.toContain("notes.md")
  expect(state.reads).toContain("other.ts")
})

test("compact pending preview cannot cross a real session-tab navigation", async ({ page }) => {
  const state = await setup(page)
  const panel = page.locator("#review-panel")
  await panel.getByRole("button", { name: "Open file", exact: true }).click()
  await panel.getByRole("button", { name: "notes.md", exact: true }).click()
  await page.waitForTimeout(200)
  await page.locator("[data-titlebar-tab-slot]", { hasText: "Another audit session" }).click()
  await expectSessionTitle(page, "Another audit session")
  await page.waitForTimeout(600)
  expect(state.reads).not.toContain("notes.md")
  await expect(panel.locator('[data-component="file-preview"]')).toHaveCount(0)
})

test("compact pending preview cancels when the user moves to the composer", async ({ page }) => {
  const state = await setup(page)
  const panel = page.locator("#review-panel")
  await panel.getByRole("button", { name: "Open file", exact: true }).click()
  await panel.getByRole("button", { name: "notes.md", exact: true }).click()
  const composer = page.getByRole("textbox", { name: "Prompt", exact: true })
  await composer.click()
  await composer.fill("keep this draft")
  await page.waitForTimeout(600)
  expect(state.reads).not.toContain("notes.md")
  await expect(composer).toBeFocused()
  await expect(composer).toHaveText("keep this draft")
})

test("terminal rename keeps IME candidate confirmation local until a committed Enter", async ({ page }) => {
  const state = await setup(page, false)
  await page.getByRole("button", { name: "Toggle terminal", exact: true }).click()
  const panel = page.locator("#terminal-panel")
  await expect(panel.locator("textarea")).toHaveCount(1)
  await panel.locator('[data-slot="terminal-tab-title"]').dblclick()
  const name = panel.locator('input[type="text"]')
  await name.fill("终端名称")
  await name.dispatchEvent("keydown", { key: "Enter", code: "Enter", isComposing: true, keyCode: 229, bubbles: true })
  await expect(name).toBeVisible()
  expect(state.renames).toEqual([])
  await name.press("Enter")
  await expect.poll(() => state.renames).toEqual(["终端名称"])
  await expect(name).toHaveCount(0)
})
