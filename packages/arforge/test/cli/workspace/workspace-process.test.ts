import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { join } from "node:path"
import { cliIt } from "../../lib/cli-process"

describe("arforge workspace compatibility entry (TS Core owner)", () => {
  cliIt.concurrent(
    "lists the primary workspace and rejects legacy writes without creating state",
    ({ arforge, home }) =>
      Effect.gen(function* () {
        const json = yield* arforge.spawn(["workspace", "list", "--workspace", home, "--json"])
        arforge.expectExit(json, 0, "workspace list JSON")
        expect(json.stderr).toBe("")
        expect(JSON.parse(json.stdout)).toEqual({
          primary: home,
          roots: [{ path: home, primary: true, trusted: false }],
        })

        const human = yield* arforge.spawn(["workspace", "list", "--workspace", home])
        arforge.expectExit(human, 0, "workspace list human")
        expect(human.stdout).toContain("授权工作区：1 个")
        expect(human.stdout).toContain("（主工作区）")

        const audit = yield* arforge.spawn(["workspace", "--contract-audit", "--workspace", home, "--json"])
        arforge.expectExit(audit, 0, "workspace mutation contract audit")
        expect(audit.stderr).toBe("")
        expect(JSON.parse(audit.stdout)).toMatchObject({
          workspace: home,
          execution_mode: "read-only-workspace-root-mutation-contract-audit",
          side_effects: "none",
          status: "not_ready",
          ready: false,
          writes: 0,
          decision: "fail-closed",
        })

        for (const action of ["trust", "add", "remove"]) {
          const blocked = yield* arforge.spawn(["workspace", action, home, "--workspace", home])
          arforge.expectExit(blocked, 2, `workspace ${action}`)
          expect(blocked.stdout).toBe("")
          expect(blocked.stderr).toContain("fail-closed")
          expect(blocked.stderr).toContain("workspace list")
        }

        expect(yield* Effect.promise(() => Bun.file(join(home, "workspace_roots.json")).exists())).toBe(false)
        expect(yield* Effect.promise(() => Bun.file(join(home, "trusted_workspaces.json")).exists())).toBe(false)

        const missing = yield* arforge.spawn(["workspace", "list", "--workspace", join(home, "missing"), "--json"])
        arforge.expectExit(missing, 2, "workspace list missing workspace")
        expect(missing.stdout).toBe("")
        expect(missing.stderr).toContain("workspace must be an existing directory")
      }),
    120_000,
  )
})
