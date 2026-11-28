export type OperationLocation = {
  directory: string
  workspace?: string
}

export function resolveOperationLocation(
  session: { directory?: string; workspaceID?: string },
  fallbackDirectory?: string,
): OperationLocation {
  const directory = session.directory?.trim() || fallbackDirectory?.trim() || ""
  return {
    directory,
    ...(session.workspaceID ? { workspace: session.workspaceID } : {}),
  }
}

export function hasOperationDirectory(input: { location: { directory: string } }) {
  return input.location.directory.trim().length > 0
}

export function isMissingTeam(error: unknown) {
  if (typeof error !== "object" || error === null || !("_tag" in error)) return false
  return error._tag === "Team.NotFoundError" || error._tag === "TeamNotFoundError"
}

export async function readTeamSnapshot<Team extends { id: string }, Message>(
  readTeam: () => Promise<Team>,
  readInbox: () => Promise<{ teamID: string; messages: readonly Message[] }>,
  changedMessage: string,
) {
  const whenAbsent = (error: unknown) => {
    if (!isMissingTeam(error)) throw error
    return undefined
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    const team = await readTeam().catch(whenAbsent)
    if (!team) return { team: undefined, messages: [] }

    const inbox = await readInbox().catch(whenAbsent)
    if (inbox?.teamID === team.id) return { team, messages: [...inbox.messages] }
  }

  throw new Error(changedMessage)
}
