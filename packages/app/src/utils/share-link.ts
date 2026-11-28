import type { ArforgeClient, Session } from "@arforge-ai/sdk/v2/client"
import { pathKey } from "./path-key"

export { openBrowserLink as openShareLink } from "./open-browser-link"

export async function readSessionShare(
  client: Pick<ArforgeClient["session"], "get">,
  { id, directory, workspaceID }: Pick<Session, "id" | "directory" | "workspaceID">,
) {
  const { data } = await client.get({
    sessionID: id,
    directory,
    workspace: workspaceID,
  })
  if (
    !data || data.id !== id || pathKey(data.directory) !== pathKey(directory) || data.workspaceID !== workspaceID
  ) throw new Error("Session share source could not be verified")
  return data.share?.url
}
