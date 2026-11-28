import { base64Encode } from "@arforge-ai/core/util/encode"
import { expect, test, type Page, type Route } from "@playwright/test"
import { fulfillMockJson, mockArforgeServer } from "../utils/mock-server"
import { expectSessionTitle } from "../utils/waits"

const directory = "C:/Arforge/TerminalComposerFocus"
const projectID = "proj_terminal_composer_focus"
const sessionID = "ses_terminal_composer_focus"
const ptyID = "pty_terminal_composer_focus"
const newPtyID = "pty_terminal_composer_focus_new"
const ptyCollection = /\/api\/pty(?:\?|$)/

test.use({ viewport: { width: 1440, height: 900 } })

test.beforeEach(async ({ page }) => {
  await mockArforgeServer(page, {
    protocol: "v2",
    directory,
    project: {
      id: projectID,
      worktree: directory,
      vcs: "git",
      name: "terminal-composer-focus",
      time: { created: 1700000000000, updated: 1700000000000 },
      sandboxes: [],
    },
    provider: {
      all: [
        {
          id: "arforge",
          name: "Arforge",
          models: { test: { id: "test", name: "Test", limit: { context: 200_000 } } },
        },
      ],
      connected: ["arforge"],
      default: { providerID: "arforge", modelID: "test" },
    },
    sessions: [
      {
        id: sessionID,
        slug: "terminal-composer-focus",
        projectID,
        directory,
        title: "Terminal composer focus",
        version: "dev",
        time: { created: 1700000000000, updated: 1700000000000 },
      },
    ],
    pageMessages: () => ({ items: [] }),
  })
  await page.route(ptyCollection, (route) => {
    if (route.request().method() === "OPTIONS") return route.fallback()
    expect(new URL(route.request().url()).searchParams.get("location[directory]")).toBe(directory)
    return ptyResponse(route, route.request().method() === "GET" ? [ptyInfo(ptyID, "Terminal 1")] : ptyInfo(ptyID, "Terminal 1"))
  })
  await page.route(`**/api/pty/${ptyID}*`, (route) => ptyResponse(route, ptyInfo(ptyID, "Terminal 1")))
  await page.route(`**/api/pty/${ptyID}/connect-token*`, (route) =>
    ptyResponse(route, { ticket: "e2e-ticket", expires_in: 60 }),
  )
  await page.routeWebSocket(new RegExp(`/api/pty/${ptyID}/connect`), () => undefined)
  await page.addInitScript(() => {
    localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
  })
})

test("routes typing to the composer unless the open terminal is focused", async ({ page }) => {
  await page.goto(`/${base64Encode(directory)}/session/${sessionID}`)
  await expectSessionTitle(page, "Terminal composer focus")

  const composer = page.locator('[data-component="prompt-input"]')
  const terminal = page.locator('[data-component="terminal"]')
  await page.getByRole("button", { name: "Toggle terminal", exact: true }).click()
  await expect(terminal.locator("textarea")).toHaveCount(1)
  await terminal.click()
  await expect.poll(() => terminal.evaluate((element) => element.contains(document.activeElement))).toBe(true)

  await page.keyboard.type("x")
  await expect(composer).toHaveText("")

  await page.waitForTimeout(300)
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
  await page.keyboard.type("a")

  await expect(composer).toBeFocused()
  await expect(composer).toHaveText("a")
})

test("keeps composer focus when a cached terminal finishes mounting", async ({ page }) => {
  const ghostty = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const created = { count: 0 }
  await page.route(ptyCollection, (route) => {
    if (route.request().method() !== "POST") return route.fallback()
    created.count++
    return ptyResponse(route, ptyInfo(ptyID, "Terminal 1"))
  })
  await page.route(/ghostty-web/, async (route) => {
    ghostty.resolve()
    await release.promise
    await route.continue()
  })
  await seedCachedTerminal(page)

  const composer = page.locator('[data-component="prompt-input"]')
  const terminal = page.locator('[data-component="terminal"]')
  try {
    await page.goto(`/${base64Encode(directory)}/session/${sessionID}`, { waitUntil: "commit" })
    await expectSessionTitle(page, "Terminal composer focus")
    await expect(terminal).toBeVisible()
    expect(created.count).toBe(0)
    await ghostty.promise
    await composer.click()
    await expect(composer).toBeFocused()
  } finally {
    release.resolve()
  }
  await expect(terminal.locator("textarea")).toHaveCount(1)
  await page.waitForTimeout(300)
  await expect(composer).toBeFocused()
})

test("keeps newer composer focus while an explicit terminal open finishes", async ({ page }) => {
  const ghostty = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  await page.goto(`/${base64Encode(directory)}/session/${sessionID}`)
  await expectSessionTitle(page, "Terminal composer focus")

  await page.route(/ghostty-web/, async (route) => {
    ghostty.resolve()
    await release.promise
    await route.continue()
  })

  const composer = page.locator('[data-component="prompt-input"]')
  const terminal = page.locator('[data-component="terminal"]')
  try {
    await page.getByRole("button", { name: "Toggle terminal", exact: true }).click()
    await expect(terminal).toBeVisible()
    await ghostty.promise
    await composer.click()
    await expect(composer).toBeFocused()
  } finally {
    release.resolve()
  }
  await expect(terminal.locator("textarea")).toHaveCount(1)
  await page.waitForTimeout(50)
  await expect(composer).toBeFocused()
})

test("focuses a terminal created from the new-terminal button", async ({ page }) => {
  const created = { count: 0 }
  await page.route(ptyCollection, (route) => {
    const method = route.request().method()
    if (method === "GET") {
      const live = [ptyInfo(ptyID, "Terminal 1")]
      if (created.count > 1) live.push(ptyInfo(newPtyID, "Terminal 2"))
      return ptyResponse(route, live)
    }
    if (method !== "POST") return route.fallback()
    created.count += 1
    const next = created.count === 1 ? ptyInfo(ptyID, "Terminal 1") : ptyInfo(newPtyID, "Terminal 2")
    return ptyResponse(route, next)
  })
  await page.route(`**/api/pty/${newPtyID}*`, (route) => ptyResponse(route, ptyInfo(newPtyID, "Terminal 2")))
  await page.route(`**/api/pty/${newPtyID}/connect-token*`, (route) =>
    ptyResponse(route, { ticket: "e2e-ticket", expires_in: 60 }),
  )
  await page.routeWebSocket(new RegExp(`/api/pty/${newPtyID}/connect`), () => undefined)

  await page.goto(`/${base64Encode(directory)}/session/${sessionID}`)
  await expectSessionTitle(page, "Terminal composer focus")

  const composer = page.locator('[data-component="prompt-input"]')
  const terminal = page.locator('[data-component="terminal"]')
  await page.getByRole("button", { name: "Toggle terminal", exact: true }).click()
  await expect(terminal.locator("textarea")).toHaveCount(1)
  await composer.click()
  await expect(composer).toBeFocused()

  await page.getByRole("button", { name: "New terminal" }).click()
  await expect(page.locator(`[data-slot="tabs-trigger"][data-value="${newPtyID}"]`).first()).toHaveAttribute(
    "aria-selected",
    "true",
  )
  await expect.poll(() => terminal.evaluate((element) => element.contains(document.activeElement))).toBe(true)
})

test("reconnects from the narrow terminal menu with keyboard focus before typing", async ({ page }) => {
  const writes: string[] = []
  let connections = 0
  let created = false
  const info = ptyInfo(ptyID, "Terminal 1")
  await page.routeWebSocket(new RegExp(`/api/pty/${ptyID}/connect`), (socket) => {
    connections++
    socket.onMessage((data) => writes.push(String(data)))
  })
  await page.route(ptyCollection, (route) => {
    const method = route.request().method()
    if (method === "OPTIONS") return route.fallback()
    if (method === "GET") return ptyResponse(route, created ? [info] : [])
    created = true
    return ptyResponse(route, info)
  })
  await page.setViewportSize({ width: 375, height: 800 })
  await page.goto(`/${base64Encode(directory)}/session/${sessionID}`)
  await expectSessionTitle(page, "Terminal composer focus")
  await page.getByRole("button", { name: "Toggle terminal", exact: true }).click()
  const terminal = page.locator('#terminal-panel [data-component="terminal"]')
  await expect(terminal.locator("textarea")).toHaveCount(1)
  await expect.poll(() => connections).toBe(1)
  await page.getByRole("button", { name: "Terminal actions and all tabs", exact: true }).click()
  await page.locator("[data-terminal-workbench-menu]").getByRole("menuitem", { name: "Reconnect", exact: true }).click()
  await expect.poll(() => connections).toBe(2)
  // Do not click/focus the terminal here: that would conceal a menu handoff bug.
  await expect.poll(() => terminal.evaluate((element) => element.contains(document.activeElement) && document.activeElement?.tagName === "TEXTAREA")).toBe(true)
  await page.keyboard.type("echo NARROW_RECONNECT_FOCUS")
  await page.keyboard.press("Enter")
  await expect.poll(() => writes.join("")).toContain("echo NARROW_RECONNECT_FOCUS\r")
  await expect(page.locator('[data-component="prompt-input"]')).toHaveText("")
})

function seedCachedTerminal(page: Page) {
  return page.addInitScript(
    ({ terminalKey, ptyID }) => {
      localStorage.setItem("arforge.global.dat:layout", JSON.stringify({ terminal: { height: 320, opened: true } }))
      localStorage.setItem(
        terminalKey,
        JSON.stringify({
          active: ptyID,
          all: [{ id: ptyID, title: "Terminal 1", titleNumber: 1 }],
        }),
      )
    },
    { terminalKey: `${base64Encode(directory)}/terminal.v1`, ptyID },
  )
}

function ptyLocation() {
  return { directory, project: { id: projectID, directory } }
}

function ptyResponse(route: Route, data: unknown) {
  if (route.request().method() === "OPTIONS") return route.fallback()
  return fulfillMockJson(route, { location: ptyLocation(), data })
}

function ptyInfo(id: string, title: string) {
  return { id, title, command: "cmd.exe", args: [], cwd: directory, status: "running", pid: 1 }
}
