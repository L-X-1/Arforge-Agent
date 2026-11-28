import { DataProvider } from "@arforge-ai/session-ui/context"
import { showToast } from "@/utils/toast"
import { base64Encode } from "@arforge-ai/core/util/encode"
import { useLocation, useNavigate, useParams } from "@solidjs/router"
import { type Accessor, createEffect, createMemo, createResource, type ParentProps, Show } from "solid-js"
import { useLanguage } from "@/context/language"
import { LocalProvider } from "@/context/local"
import { SDKProvider } from "@/context/sdk"
import { useSync } from "@/context/sync"
import { decode64 } from "@/utils/base64"
import { Schema } from "effect"
import type { ServerConnection } from "@/context/server"
import { sessionHref } from "@/utils/session-route"
import { useServerSDK } from "@/context/server-sdk"
import { useServerSync } from "@/context/server-sync"
import { createSessionOwnership } from "@/pages/session/session-ownership"
import { createSessionPin } from "@/pages/session/session-pin"
import { formatServerError, isLocalSessionNotFoundError, isSessionNotFoundError } from "@/utils/server-errors"

export function DirectoryDataProvider(
  props: ParentProps<{
    directory: string | Accessor<string>
    draftID?: string
    server?: Accessor<ServerConnection.Key | undefined>
  }>,
) {
  const location = useLocation()
  const navigate = useNavigate()
  const params = useParams()
  const language = useLanguage()
  const sync = useSync()
  const serverSDK = useServerSDK()
  const serverSync = useServerSync()
  const directory = () => (typeof props.directory === "function" ? props.directory() : props.directory)
  const slug = createMemo(() => base64Encode(directory()))
  const navigationOwner = createSessionOwnership(() =>
    JSON.stringify([serverSDK().scope, directory(), location.pathname, location.search, location.hash]),
  )
  let latestNavigation = 0
  const href = (sessionID: string) => {
    const server = props.server?.()
    if (server) return sessionHref(server, sessionID)
    return `/${slug()}/session/${sessionID}`
  }
  const navigateToSession = (sessionID: string) => {
    const target = href(sessionID)
    const owner = navigationOwner.capture()
    const request = ++latestNavigation
    const current = () => request === latestNavigation && owner.current()
    const source = sync()
    const sourceDirectory = directory()
    const lineage = serverSync().session.lineage
    // Child-session links can point at a lineage that has not entered the
    // server cache yet, or at a known child whose first message page is still
    // cold. Keep the current conversation painted while warming both pieces,
    // then commit the route once the destination can paint synchronously.
    const warm = async () => {
      if (!lineage.peek(sessionID)) await lineage.resolve(sessionID).catch(() => undefined)
      if (!current()) return
      const resolved = lineage.peek(sessionID)
      if (resolved?.session.directory === sourceDirectory) {
        await source.session.sync(sessionID)
      }
    }
    void warm().then(
      () => {
        if (current()) navigate(target)
      },
      (error: unknown) => {
        if (!current()) return
        if (isSessionNotFoundError(error, sessionID) || isLocalSessionNotFoundError(error, sessionID)) {
          navigate(target)
          return
        }
        showToast({
          variant: "error",
          title: language.t("common.loadMoreFailedRetry"),
          description: formatServerError(error, language.t),
          actions: [{
            label: language.t("common.retry"),
            onClick: () => {
              if (current()) navigateToSession(sessionID)
            },
          }],
        })
      },
    )
  }

  createEffect(() => {
    // A draft lives at /new-session?draftId=… and has no directory segment to normalize.
    if (props.draftID || props.server?.()) return
    const next = sync().data.path.directory
    if (!next || next === directory()) return
    const path = location.pathname.slice(slug().length + 1)
    navigate(`/${base64Encode(next)}${path}${location.search}${location.hash}`, { replace: true })
  })

  createResource(
    () => params.id,
    (id) =>
      sync()
        .session.sync(id)
        .catch(() => {}),
  )

  createSessionPin(() => serverSync().session, () => params.id)

  return (
    <Show when={directory()} keyed>
      {(directory) => (
        <DataProvider
          data={sync().data}
          directory={directory}
          onNavigateToSession={navigateToSession}
          onSessionHref={href}
        >
          <LocalProvider>{props.children}</LocalProvider>
        </DataProvider>
      )}
    </Show>
  )
}

export const ProjectDirString = Schema.String.pipe(Schema.brand("ProjectDirString"))
export type ProjectDirString = Schema.Schema.Type<typeof ProjectDirString>

export function decodeDirectory(dir: string): ProjectDirString | undefined {
  const decoded = decode64(dir)
  if (!decoded) return
  return ProjectDirString.make(decoded)
}

export default function Layout(props: ParentProps) {
  const params = useParams()
  const language = useLanguage()
  const navigate = useNavigate()
  let invalid = ""

  const resolved = createMemo(() => {
    if (!params.dir) return ""
    return decodeDirectory(params.dir) ?? ""
  })

  createEffect(() => {
    const dir = params.dir
    if (!dir) return
    if (resolved()) {
      invalid = ""
      return
    }
    if (invalid === dir) return
    invalid = dir
    showToast({
      variant: "error",
      title: language.t("common.requestFailed"),
      description: language.t("directory.error.invalidUrl"),
    })
    navigate("/", { replace: true })
  })

  return (
    <Show when={resolved()} keyed>
      {(resolved) => (
        <SDKProvider directory={resolved}>
          <DirectoryDataProvider directory={resolved}>{props.children}</DirectoryDataProvider>
        </SDKProvider>
      )}
    </Show>
  )
}
