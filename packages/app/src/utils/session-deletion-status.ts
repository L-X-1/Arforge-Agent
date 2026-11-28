import type { ServerSDK } from "@/context/server-sdk"
import { pathKey } from "./path-key"
import { isSessionNotFoundError } from "./server-errors"

type SessionLocation = { id: string; directory: string; workspaceID?: string }

export async function readSessionDeletionStatus(
  sdk: Pick<ServerSDK, "protocol" | "client" | "createClient">,
  target: SessionLocation,
  current: () => boolean,
): Promise<"deleted" | "present"> {
  const protocol = await sdk.protocol
  if (!current()) throw new Error("Session deletion source changed")
  const { id, directory, workspaceID } = target
  const matches = (session: SessionLocation) =>
    session.id === id && pathKey(session.directory) === pathKey(directory) && session.workspaceID === workspaceID

  if (protocol === "v2") {
    const client = sdk.createClient({ directory, experimental_workspaceID: workspaceID, throwOnError: false })
    const result = await client.v2.session.get({ sessionID: id })
    if (result.response.status === 404 && isSessionNotFoundError(result.error, id)) return "deleted"
    const session = result.data?.data
    if (result.response.ok && session && matches({ id: session.id, ...session.location })) return "present"
  } else {
    const result = await sdk.client.session.get({ sessionID: id, directory, workspace: workspaceID }, { throwOnError: false })
    const error = result.error
    if (
      result.response.status === 404 &&
      error && "name" in error && error.name === "NotFoundError" &&
      error.data?.message === `Session not found: ${id}`
    ) return "deleted"
    if (result.response.ok && result.data && matches(result.data)) return "present"
  }
  throw new Error("Session deletion status could not be verified")
}
