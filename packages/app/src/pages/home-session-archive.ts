import { notifySessionTabsRemoved } from "@/components/titlebar-session-events"
import { isTransientBootstrapReadError } from "@/context/global-sync/bootstrap-read"
import type { useLanguage } from "@/context/language"
import type { ServerConnection } from "@/context/server"
import type { ServerSDK } from "@/context/server-sdk"
import { pathKey } from "@/utils/path-key"
import { sessionTitle } from "@/utils/session-title"
import { showToast } from "@/utils/toast"

type HomeSession = {
  id: string
  directory: string
  workspaceID?: string
}

export function sessionArchiveRecovery(
  sdk: Pick<ServerSDK, "protocol" | "createClient">,
  session: HomeSession & { title: string },
  language: ReturnType<typeof useLanguage>,
  current: () => boolean,
) {
  const name = sessionTitle(session.title) || session.id
  return {
    current,
    read: async () => {
      const protocol = await sdk.protocol
      if (!current()) throw new Error("Archive source changed")
      const client = sdk.createClient({
        directory: session.directory,
        experimental_workspaceID: session.workspaceID,
        throwOnError: true,
      })
      const input = { sessionID: session.id }
      if (protocol === "v2") {
        const data = (await client.v2.session.get(input)).data?.data
        if (!data) throw new Error("Archive status could not be read")
        return { id: data.id, ...data.location, time: data.time }
      }
      const { data } = await client.session.get(input)
      if (!data) throw new Error("Archive status could not be read")
      return data
    },
    unconfirmed: (retry: () => Promise<void>) =>
      showToast({
        title: language.t("home.sessions.archiveUnconfirmed", { name }),
        persistent: true,
        actions: [{ label: language.t("home.sessions.archiveCheck"), onClick: () => void retry() }],
      }),
    stillActive: () => showToast({ title: language.t("home.sessions.archiveStillActive", { name }) }),
    confirmed: () => showToast({ title: language.t("home.sessions.archiveConfirmed", { name }), variant: "success" }),
  }
}

export async function archiveSessionWithRecovery(input: {
  server: ServerConnection.Key
  session: HomeSession
  archive: (sessionID: string) => Promise<unknown>
  remove: () => void
  onArchived?: (confirmedAt?: number) => void | Promise<void>
  onError?: (error: unknown) => void
  applyAcknowledged?: () => boolean
  recovery?: {
    current: () => boolean
    read: () => Promise<HomeSession & { time: { archived?: number } }>
    unconfirmed: (retry: () => Promise<void>) => void
    stillActive: () => void
    confirmed: () => void
  }
}) {
  const recovery = input.recovery
  const complete = (confirmedAt?: number) => {
    input.remove()
    void input.onArchived?.(confirmedAt)
    notifySessionTabsRemoved({
      server: input.server,
      directory: input.session.directory,
      sessionIDs: [input.session.id],
    })
  }
  try {
    await input.archive(input.session.id)
  } catch (error) {
    if (recovery && !recovery.current()) return
    if (!recovery || !isTransientBootstrapReadError(error)) {
      input.onError?.(error)
      return
    }
    let checking = false
    let settled = false
    const check = async () => {
      if (checking || settled || !recovery.current()) return
      checking = true
      let status: Awaited<ReturnType<typeof recovery.read>>
      try {
        status = await recovery.read()
      } catch {
        if (recovery.current()) recovery.unconfirmed(check)
        return
      } finally {
        checking = false
      }
      if (!recovery.current()) return
      const target = input.session
      const archived = status.time?.archived ?? undefined
      if (
        status.id !== target.id ||
        pathKey(status.directory) !== pathKey(target.directory) ||
        status.workspaceID !== target.workspaceID ||
        !status.time ||
        (archived !== undefined && !Number.isFinite(archived))
      ) {
        recovery.unconfirmed(check)
        return
      }
      settled = true
      if (archived === undefined) {
        recovery.stillActive()
        return
      }
      complete(archived)
      recovery.confirmed()
    }
    await check()
    return
  }
  if (input.applyAcknowledged?.() !== false) complete()
}
