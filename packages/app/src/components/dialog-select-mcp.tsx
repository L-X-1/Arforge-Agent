import { Component, createMemo, Show } from "solid-js"
import { useSync } from "@/context/sync"
import { Dialog } from "@arforge-ai/ui/dialog"
import { List } from "@arforge-ai/ui/list"
import { Switch } from "@arforge-ai/ui/switch"
import { Button } from "@arforge-ai/ui/button"
import { useLanguage } from "@/context/language"
import { useMcpToggle } from "@/context/mcp"
import { useSDK } from "@/context/sdk"
import type { McpConnectionStatus } from "@/context/global-sync/types"
import { useControlApprovalLauncher } from "./control-approval/control-approval-center"
import { McpQuickStatus } from "./mcp-quick-status"
import { mcpStatusLabelKey } from "./mcp-status"

type McpListItem = { name: string; status?: McpConnectionStatus["status"] }

export const DialogSelectMcp: Component = () => {
  const sync = useSync()
  const language = useLanguage()
  const sdk = useSDK()
  const approval = useControlApprovalLauncher()
  const review = () => {
    approval.registerLocation(sdk().directory, sdk().scope)
    approval.open()
  }

  const names = createMemo(
    () => Object.keys(sync().data.mcp ?? {}).sort((a, b) => a.localeCompare(b)),
    [],
    { equals: (prev, next) => prev.length === next.length && prev.every((name, i) => name === next[i]) },
  )
  const items = createMemo<McpListItem[]>(() =>
    names().map((name) => ({
      name,
      get status() {
        return sync().data.mcp[name]?.status
      },
    })),
  )

  const toggle = useMcpToggle()

  const enabledCount = createMemo(() => items().filter((i) => i.status === "connected").length)
  const totalCount = createMemo(() => items().length)

  return (
    <Dialog
      title={language.t("dialog.mcp.title")}
      description={language.t("dialog.mcp.description", { enabled: enabledCount(), total: totalCount() })}
    >
      <McpQuickStatus toggle={toggle} />
      <List<McpListItem>
        class="px-3"
        search={{ placeholder: language.t("common.search.placeholder"), autofocus: true }}
        emptyMessage={language.t("dialog.mcp.empty")}
        key={(x) => x?.name ?? ""}
        items={(filter) => (filter ? items().map((item) => ({ ...item })) : items())}
        filterKeys={["name", "status"]}
        sortBy={(a, b) => a.name.localeCompare(b.name)}
        onSelect={(x) => {
          if (!x) return
          if (x.status === "needs_approval") return review()
          if (x.status !== "pending" && !toggle.blocked) toggle.mutate(x.name)
        }}
      >
        {(i) => {
          const mcpStatus = () => sync().data.mcp[i.name]
          const status = () => mcpStatus()?.status
          const statusLabel = () => {
            const key = mcpStatusLabelKey(status())
            if (!key) return
            return language.t(key)
          }
          const error = () => {
            const s = mcpStatus()
            if (s?.status === "failed" || s?.status === "needs_client_registration") return s.error
            if (s?.status === "needs_approval") return s.reason
          }
          const enabled = () => status() === "connected"
          return (
            <div class="w-full flex items-center justify-between gap-x-3">
              <div class="flex flex-col gap-0.5 min-w-0">
                <div class="flex items-center gap-2">
                  <span class="truncate">{i.name}</span>
                  <Show when={statusLabel()}>
                    <span class="text-11-regular text-text-weaker">{statusLabel()}</span>
                  </Show>
                </div>
                <Show when={error()}>
                  <span class="text-11-regular text-text-weaker truncate">{error()}</span>
                </Show>
              </div>
              <div class="shrink-0" onClick={(e) => e.stopPropagation()}>
                <Show
                  when={status() === "needs_approval"}
                  fallback={
                    <Switch
                      checked={enabled()}
                      disabled={status() === "pending" || toggle.blocked}
                      onChange={() => {
                        if (toggle.blocked) return
                        toggle.mutate(i.name)
                      }}
                    />
                  }
                >
                  <Button size="small" variant="secondary" onClick={review}>
                    {language.t("mcp.approval.review")}
                  </Button>
                </Show>
              </div>
            </div>
          )
        }}
      </List>
    </Dialog>
  )
}
