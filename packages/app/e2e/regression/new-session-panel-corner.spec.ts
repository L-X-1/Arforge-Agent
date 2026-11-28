import { expect, test } from "@playwright/test"
import { mockArforgeServer } from "../utils/mock-server"
import { expectAppVisible } from "../utils/waits"

const draftID = "draft_new_session_panel_corner"
const directory = "C:/Arforge/NewSessionPanelCorner"
const server = `http://${process.env.PLAYWRIGHT_SERVER_HOST ?? "127.0.0.1"}:${process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"}`

test.use({
  viewport: { width: 935, height: 522 },
  deviceScaleFactor: 1,
})

test("matches the rounded panel corners to the dark new-session background", async ({ page }, testInfo) => {
  await mockArforgeServer(page, {
    directory,
    project: {
      id: "proj_new_session_panel_corner",
      worktree: directory,
      vcs: "git",
      name: "new-session-panel-corner",
      time: { created: 1700000000000, updated: 1700000000000 },
      sandboxes: [],
    },
    provider: { all: [], connected: [], default: {} },
    sessions: [],
    pageMessages: () => ({ items: [] }),
  })
  await page.addInitScript(
    ({ directory, draftID, server }) => {
      localStorage.setItem("settings.v3", JSON.stringify({ general: { newLayoutDesigns: true } }))
      localStorage.setItem("arforge-theme-id", "arforge-default")
      localStorage.setItem("arforge-color-scheme", "dark")
      localStorage.setItem(
        "arforge.global.dat:server",
        JSON.stringify({
          projects: { local: [{ worktree: directory, expanded: true }] },
          lastProject: { local: directory },
        }),
      )
      localStorage.setItem(
        "arforge.window.browser.dat:tabs",
        JSON.stringify([{ type: "draft", draftID, server, directory }]),
      )
    },
    { directory, draftID, server },
  )

  await page.goto(`/new-session?draftId=${draftID}`)
  await expectAppVisible(page.locator('[data-component="prompt-input"]'))
  await expect(page.locator("html")).toHaveAttribute("data-color-scheme", "dark")
  const panel = page.locator('[data-component="session-new-design"]')
  await expect(panel).toHaveCount(1)
  const box = await panel.boundingBox()
  if (!box) throw new Error("New-session panel bounds are unavailable")

  const screenshot = await page.screenshot({ path: testInfo.outputPath("new-session-dark.png") })
  const left = Math.ceil(box.x) + 1
  const right = Math.floor(box.x + box.width) - 2
  const top = Math.ceil(box.y) + 1
  const bottom = Math.floor(box.y + box.height) - 2
  const cornerDifferences = await page.evaluate(
    async ({ source, points }) => {
      const image = new Image()
      image.src = source
      await image.decode()
      const canvas = document.createElement("canvas")
      canvas.width = image.naturalWidth
      canvas.height = image.naturalHeight
      const context = canvas.getContext("2d")
      if (!context) throw new Error("2D canvas is unavailable")
      context.drawImage(image, 0, 0)
      return points.map(({ x, y, backgroundX, backgroundY }) => {
        const corner = context.getImageData(x, y, 1, 1).data
        const backdrop = context.getImageData(backgroundX, backgroundY, 1, 1).data
        return Math.max(...corner.map((channel, index) => Math.abs(channel - backdrop[index]!)))
      })
    },
    {
      source: `data:image/png;base64,${screenshot.toString("base64")}`,
      points: [
        { x: left, y: top, backgroundX: left + 4, backgroundY: top + 30 },
        { x: right, y: top, backgroundX: right - 4, backgroundY: top + 30 },
        { x: left, y: bottom, backgroundX: left + 4, backgroundY: bottom - 30 },
        { x: right, y: bottom, backgroundX: right - 4, backgroundY: bottom - 30 },
      ],
    },
  )

  expect(Math.max(...cornerDifferences)).toBeLessThanOrEqual(8)
})
