import { afterEach, describe, expect, test } from "bun:test"
import { Context } from "effect"
import * as fs from "node:fs/promises"
import path from "node:path"
import { ExperimentalPaths } from "../../src/server/routes/instance/httpapi/groups/experimental"
import { HttpApiApp } from "../../src/server/routes/instance/httpapi/server"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, tmpdir } from "../fixture/fixture"

// HttpApi's web handler exposes an opaque request context; all services are provided by its route layer.
// oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
const context = Context.empty() as Context.Context<unknown>

function request(route: string, directory: string) {
  return HttpApiApp.webHandler().handler(
    new Request(`http://localhost${route}`, { headers: { "x-arforge-directory": directory } }),
    context,
  )
}

afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

describe("control approval missing location", () => {
  test("reports a deleted registered workspace as missing and recovers on the same route after recreation", async () => {
    await using tmp = await tmpdir()
    const parent = path.join(tmp.path, "historical-project")
    const directory = path.join(parent, "workspace")
    await fs.mkdir(directory, { recursive: true })
    const registered = await request("/project/current", directory)
    expect(registered.status).toBe(200)
    const project = await registered.json()
    await fs.rmdir(directory)
    await fs.rmdir(parent)

    const missing = await request(ExperimentalPaths.controlApproval, directory)
    expect(missing.status).toBe(404)
    expect(await missing.json()).toEqual({
      name: "NotFoundError",
      data: { message: "The approval workspace directory does not exist. Restore it and retry." },
    })

    await fs.mkdir(directory, { recursive: true })
    const restored = await request(ExperimentalPaths.controlApproval, directory)
    expect(restored.status).toBe(200)
    expect(await restored.json()).toEqual([])
    const retained = await request("/project/current", directory)
    expect(retained.status).toBe(200)
    expect(await retained.json()).toEqual(project)
  }, 30_000)
})
