import { expect, test } from "@playwright/test"

type OverviewFixture = {
  calls: string[]
  resolve: (workspace: "workspace-a" | "workspace-b", failures?: string[]) => void
}

test("drops a late System Overview response from the prior workspace scope", async ({ page }) => {
  const pageErrors: string[] = []
  page.on("pageerror", (error) => pageErrors.push(error.stack ?? error.message))
  await page.goto("/")

  const overview = page.getByTestId("control-center-overview")
  await page.waitForFunction(() => {
    const fixture = (globalThis as typeof globalThis & { __systemOverviewScopeFixture?: { calls: string[] } })
      .__systemOverviewScopeFixture
    return fixture?.calls.includes("overview:workspace-a")
  })
  await expect(overview).toHaveAttribute("aria-busy", "true")

  await page.getByTestId("system-overview-scope-b").click()
  await page.waitForFunction(() => {
    const fixture = (globalThis as typeof globalThis & { __systemOverviewScopeFixture?: { calls: string[] } })
      .__systemOverviewScopeFixture
    return fixture?.calls.includes("overview:workspace-b")
  })

  await page.evaluate(() => {
    const fixture = (globalThis as typeof globalThis & {
      __systemOverviewScopeFixture: { resolve: (workspace: "workspace-a" | "workspace-b") => void }
    }).__systemOverviewScopeFixture
    fixture.resolve("workspace-a")
  })
  await expect(overview).not.toContainText("overview-workspace-a")
  await expect(overview).toHaveAttribute("aria-busy", "true")

  await page.evaluate(() => {
    const fixture = (globalThis as typeof globalThis & {
      __systemOverviewScopeFixture: { resolve: (workspace: "workspace-a" | "workspace-b") => void }
    }).__systemOverviewScopeFixture
    fixture.resolve("workspace-b")
  })
  await overview.getByRole("button", { name: /Runtime status/ }).click()
  await expect(overview).toContainText("overview-workspace-b")
  await expect(overview).not.toContainText("overview-workspace-a")
  await expect(overview).toHaveAttribute("aria-busy", "false")
  expect(pageErrors).toEqual([])
})

test("labels retained values after a failed refresh and retries only the failed source", async ({ page }) => {
  await page.goto("/")
  const overview = page.getByTestId("control-center-overview")
  const calls = () => page.evaluate(() => (globalThis as typeof globalThis & {
    __systemOverviewScopeFixture?: OverviewFixture
  }).__systemOverviewScopeFixture?.calls ?? [])
  const settle = (failures: string[] = []) => page.evaluate((failedReads) => (globalThis as typeof globalThis & {
    __systemOverviewScopeFixture: OverviewFixture
  }).__systemOverviewScopeFixture.resolve("workspace-a", failedReads), failures)
  const metric = (name: string) => overview.locator(".arforge-management-metrics > *").filter({
    has: page.getByText(name, { exact: true }),
  })
  const health = metric("Server")
  const engine = metric("Agent engine")
  await expect.poll(calls).toHaveLength(5)
  await settle()
  await expect(health).toContainText("Connectable")
  await expect(engine).toContainText("ok")

  await overview.getByRole("button", { name: "Refresh", exact: true }).click()
  await expect.poll(calls).toHaveLength(10)
  await settle(["health"])
  await expect(overview).toHaveAttribute("aria-busy", "false")
  await expect(health).toContainText("Last known: Connectable")
  await expect(engine).toContainText("ok")
  await expect(engine).not.toContainText("Last known")

  await overview.getByRole("button", { name: "Retry read", exact: true }).click()
  await expect.poll(calls).toHaveLength(11)
  expect((await calls()).slice(10)).toEqual(["health:workspace-a"])
  await settle()
  await expect(health).toContainText("Connectable")
  await expect(health).not.toContainText("Last known")
  await expect(overview.getByText("health temporarily unavailable")).toHaveCount(0)
})

test("shows reviewed internal APIs distinctly from methods only present in the registry", async ({ page }) => {
  await page.goto("/?coverage")
  const coverage = page.getByTestId("control-center-coverage")
  await coverage.getByRole("button", { name: /mcp-capability-observability/ }).click()
  const method = coverage.getByText("mcp.capabilities", { exact: true })
  await expect(method.locator("..")).toHaveText("mcp.capabilities · Internal transport")
  const unreviewed = coverage.getByText("mcp.toolDetails", { exact: true })
  await expect(unreviewed.locator("..")).toHaveText("mcp.toolDetails · Mapped · no separate review")
  await method.click()
  await expect(coverage.getByText("GET /api/mcp/capabilities", { exact: true })).toBeVisible()
  await expect(coverage.getByText("packages/arforge/src/server/routes/instance/httpapi/handlers/mcp-v2.ts")).toBeVisible()
  await expect(coverage.getByText(/Source review is independent of runtime verification/)).toBeVisible()
})
