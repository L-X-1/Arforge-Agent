import { Component, createMemo, onCleanup } from "solid-js"
import { useNavigate, useParams } from "@solidjs/router"
import { useSync } from "@/context/sync"
import { useSDK } from "@/context/sdk"
import { usePrompt } from "@/context/prompt"
import { useDialog } from "@arforge-ai/ui/context/dialog"
import { Dialog } from "@arforge-ai/ui/dialog"
import { List } from "@arforge-ai/ui/list"
import { showToast } from "@/utils/toast"
import { extractPromptFromParts } from "@/utils/prompt"
import type { TextPart as SDKTextPart } from "@arforge-ai/sdk/v2/client"
import { base64Encode } from "@arforge-ai/core/util/encode"
import { useLanguage } from "@/context/language"
import { ServerConnection } from "@/context/server"
import { useServerSDK } from "@/context/server-sdk"
import { sessionHref } from "@/utils/session-route"
import { SessionForkStorageError } from "@/utils/session-fork"
import { useScopedSessionFork } from "@/utils/scoped-session-fork"

interface ForkableMessage {
  id: string
  text: string
  time: string
}

function formatTime(date: Date): string {
  return date.toLocaleTimeString(undefined, { timeStyle: "short" })
}

export const DialogFork: Component = () => {
  const params = useParams()
  const navigate = useNavigate()
  const sync = useSync()
  const sdk = useSDK()
  const serverSDK = useServerSDK()
  const prompt = usePrompt()
  const dialog = useDialog()
  const language = useLanguage()
  let alive = true
  let pending = false
  const forkSession = useScopedSessionFork()
  onCleanup(() => {
    alive = false
  })

  const messages = createMemo((): ForkableMessage[] => {
    const sessionID = params.id
    if (!sessionID) return []

    const msgs = sync().data.message[sessionID] ?? []
    const result: ForkableMessage[] = []

    for (const message of msgs) {
      if (message.role !== "user") continue

      const parts = sync().data.part[message.id] ?? []
      const textPart = parts.find((x): x is SDKTextPart => x.type === "text" && !x.synthetic && !x.ignored)
      if (!textPart) continue

      result.push({
        id: message.id,
        text: textPart.text.replace(/\n/g, " ").slice(0, 200),
        time: formatTime(new Date(message.time.created)),
      })
    }

    return result.reverse()
  })

  const handleSelect = (item: ForkableMessage | undefined) => {
    if (!item || pending) return

    const sessionID = params.id
    if (!sessionID) return
    const dialogID = dialog.active?.id
    if (!dialogID) return
    const source = sdk()
    const server = serverSDK().server
    const serverKey = ServerConnection.key(server)
    const workspaceID = sync().session.get(sessionID)?.workspaceID
    const current = () => alive && dialog.active?.id === dialogID && params.id === sessionID && sdk() === source

    const parts = sync().data.part[item.id] ?? []
    const restored = extractPromptFromParts(parts, {
      directory: source.directory,
      attachmentName: language.t("common.attachment"),
    })
    const dir = base64Encode(source.directory)

    pending = true
    void forkSession(
      { server, protocol: source.protocol, directory: source.directory, workspaceID, sessionID, messageID: item.id },
      (branchID) => source.api.session.fork({ sessionID, messageID: item.id, branchID }),
      current,
      (forked) => {
        dialog.close()
        navigate(sessionHref(serverKey, forked.id))
      },
      (forked) => prompt.seedEmpty(restored, { dir, id: forked.id }, current),
    )
      .catch((err: unknown) => {
        if (!current()) return
        const message = err instanceof SessionForkStorageError
          ? language.t("session.fork.storageUnavailable")
          : err instanceof Error ? err.message : String(err)
        showToast({ title: language.t("common.requestFailed"), description: message })
      })
      .finally(() => {
        pending = false
      })
  }

  return (
    <Dialog title={language.t("command.session.fork")}>
      <List
        class="flex-1 px-3 min-h-0 [&_[data-slot=list-scroll]]:flex-1 [&_[data-slot=list-scroll]]:min-h-0"
        search={{ placeholder: language.t("common.search.placeholder"), autofocus: true }}
        emptyMessage={language.t("dialog.fork.empty")}
        key={(x) => x.id}
        items={messages}
        filterKeys={["text"]}
        onSelect={handleSelect}
      >
        {(item) => (
          <div class="w-full flex items-center gap-2">
            <span class="truncate flex-1 min-w-0 text-left font-normal">{item.text}</span>
            <span class="text-text-weak shrink-0 font-normal">{item.time}</span>
          </div>
        )}
      </List>
    </Dialog>
  )
}
