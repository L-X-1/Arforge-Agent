import { expect, test } from "bun:test"
import { readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { validateMigrationFreshness } from "./arforge-migration-freshness"
import { SOURCE_SNAPSHOT_PATH, writeSourceSnapshot } from "./arforge-source-snapshot"

test(
  "migration freshness gate validates the checked-in ledgers as one contract",
  async () => {
    const root = path.resolve(import.meta.dir, "..")
    const file = path.join(root, SOURCE_SNAPSHOT_PATH)
    const previous = await readFile(file).catch((error) => {
      if (error.code !== "ENOENT") throw error
      return undefined
    })
    // Exact working-tree snapshots include HEAD and must be generated in the test checkout.
    await writeSourceSnapshot(root)
    try {
      const report = await validateMigrationFreshness(root)

      expect(report.schema_version).toBe("1.0")
      expect(report.checks.flatMap((check) => check.findings)).toEqual([])
      expect(report.valid).toBe(true)
      expect(report.checks.map((check) => check.id)).toEqual([
        "python-capabilities",
        "python-tests",
        "python-dependencies",
        "ts-composition",
        "ts-boot",
        "source-inputs",
        "capability-links",
      ])
      expect(report.checks.every((check) => check.valid)).toBe(true)
    } finally {
      if (previous) await writeFile(file, previous)
      else await rm(file, { force: true })
    }
  },
  { timeout: 180_000 },
)

test("migration freshness gate fails closed when the repository root is unavailable", async () => {
  const report = await validateMigrationFreshness(path.join(os.tmpdir(), "arforge-missing-migration-root"))

  expect(report.valid).toBe(false)
  expect(report.checks).toHaveLength(7)
  expect(report.checks.every((check) => !check.valid && check.findings.length > 0)).toBe(true)
})
