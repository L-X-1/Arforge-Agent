import { describe, expect, mock, test } from "bun:test"
import { hasOperationDirectory, isMissingTeam, readTeamSnapshot, resolveOperationLocation } from "./session-operation-boundary"

describe("session operation boundary", () => {
  test("uses the current workspace for imported sessions without a recorded directory", () => {
    expect(resolveOperationLocation({ directory: "" }, " E:\\Arforge-Agent ")).toEqual({
      directory: "E:\\Arforge-Agent",
    })
  })

  test("preserves a session-owned directory and workspace", () => {
    expect(
      resolveOperationLocation(
        { directory: "E:\\worktree", workspaceID: "workspace-1" },
        "E:\\Arforge-Agent",
      ),
    ).toEqual({
      directory: "E:\\worktree",
      workspace: "workspace-1",
    })
  })

  test("rejects empty operation locations and recognizes the Core team empty state", () => {
    expect(hasOperationDirectory({ location: { directory: " " } })).toBe(false)
    expect(hasOperationDirectory({ location: { directory: "E:\\Arforge-Agent" } })).toBe(true)
    expect(isMissingTeam({ _tag: "Team.NotFoundError" })).toBe(true)
    expect(isMissingTeam({ _tag: "TeamNotFoundError" })).toBe(true)
    expect(isMissingTeam({ _tag: "Session.NotFoundError" })).toBe(false)
  })
})

describe("team and inbox reads", () => {
  const oldTeam = { id: "team_before" }
  const currentTeam = { id: "team_current" }
  const currentInbox = { teamID: currentTeam.id, messages: ["Saved by the current team"] }
  const changed = "Refresh the current team"

  test("keeps stable reads to one matching pair", async () => {
    const readTeam = mock(async () => currentTeam)
    const readInbox = mock(async () => currentInbox)
    expect(await readTeamSnapshot(readTeam, readInbox, changed)).toEqual({
      team: currentTeam,
      messages: currentInbox.messages,
    })
    expect(readTeam).toHaveBeenCalledTimes(1)
    expect(readInbox).toHaveBeenCalledTimes(1)
  })

  test("rereads both endpoints once when the inbox belongs to a different team", async () => {
    const readTeam = mock(async () => currentTeam).mockResolvedValueOnce(oldTeam)
    const readInbox = mock(async () => currentInbox)
    expect(await readTeamSnapshot(readTeam, readInbox, changed)).toEqual({
      team: currentTeam,
      messages: currentInbox.messages,
    })
    expect(readTeam).toHaveBeenCalledTimes(2)
    expect(readInbox).toHaveBeenCalledTimes(2)
  })

  test("reads the empty state if the team was deleted before loading its inbox", async () => {
    const noTeam = { _tag: "TeamNotFoundError" }
    const readTeam = mock(async (): Promise<typeof oldTeam> => { throw noTeam }).mockResolvedValueOnce(oldTeam)
    const readInbox = mock(async () => currentInbox).mockRejectedValueOnce(noTeam)
    expect(await readTeamSnapshot(readTeam, readInbox, changed)).toEqual({ team: undefined, messages: [] })
    expect(readTeam).toHaveBeenCalledTimes(2)
    expect(readInbox).toHaveBeenCalledTimes(1)
  })

  test("surfaces a repeated mismatch and does not replay an unrelated inbox failure", async () => {
    const readTeam = mock(async () => oldTeam)
    const readInbox = mock(async () => currentInbox)
    await expect(readTeamSnapshot(readTeam, readInbox, changed)).rejects.toThrow(changed)
    expect(readTeam).toHaveBeenCalledTimes(2)
    expect(readInbox).toHaveBeenCalledTimes(2)

    const unavailable = new Error("Inbox service unavailable")
    const failedInbox = mock(async () => { throw unavailable })
    await expect(readTeamSnapshot(readTeam, failedInbox, changed)).rejects.toBe(unavailable)
    expect(failedInbox).toHaveBeenCalledTimes(1)
  })
})
