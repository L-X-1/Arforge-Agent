import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

test("local operations recognizes a readable SQLite database without claiming backup or recovery", async () => {
  const root = mkdtempSync(join(tmpdir(), "arforge-private-operations-route-"))
  const workspace = join(root, "workspace")
  mkdirSync(workspace)

  try {
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dir, "private-operation-route.test-child.ts"), workspace],
      {
        cwd: join(import.meta.dir, ".."),
        env: {
          ...process.env,
          ARFORGE_AUTH_MODE: "private",
          ARFORGE_HOME: join(root, "profile"),
          ARFORGE_TEST_HOME: join(root, "profile"),
          ARFORGE_DB: join(root, "private-operations.sqlite"),
          ARFORGE_DB_URL: "",
          ARFORGE_DISABLE_CHANNEL_DB: "1",
          ARFORGE_DISABLE_MODELS_FETCH: "1",
          ARFORGE_BACKUP_DIRECTORY: join(root, "backups"),
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect({ code, output: stdout + stderr }).toMatchObject({ code: 0 })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 30_000)
