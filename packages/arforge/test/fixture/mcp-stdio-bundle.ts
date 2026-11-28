import path from "node:path"
import { expect } from "bun:test"
import { Effect } from "effect"

export const bundledStdioEntry = "./server.mjs"

// Build the existing SDK server in a fresh compiler process. Windows Bun can
// otherwise reuse stale source handles across temporary workspace cleanup.
export const bundleStdioFixture = (directory: string) =>
  Effect.promise(async (signal) => {
    const source = path.join(import.meta.dir, "mcp-lifecycle-stdio.ts")
    const file = path.join(directory, bundledStdioEntry)
    const compiler = Bun.spawn(
      [process.execPath, "build", source, "--target=bun", "--format=esm", "--outfile", file],
      { cwd: import.meta.dir, signal, stdin: "ignore", stdout: "ignore", stderr: "inherit" },
    )
    expect(await compiler.exited).toBe(0)
  }).pipe(Effect.timeout("30 seconds"))
