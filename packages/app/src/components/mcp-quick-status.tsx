import { Button } from "@arforge-ai/ui/button"
import { Show } from "solid-js"
import { useLanguage } from "@/context/language"
import type { useMcpToggle } from "@/context/mcp"
import { mcpStatusLabelKey } from "./mcp-status"

export function McpQuickStatus(props: { toggle: ReturnType<typeof useMcpToggle> }) {
  const language = useLanguage()
  const state = () => props.toggle.state
  const pending = () => state().check
  let summary: HTMLSpanElement | undefined
  const confirmed = () => {
    const result = state().confirmed
    if (!result) return undefined
    const label = mcpStatusLabelKey(result.actual)
    const status = label
      ? language.t(label)
      : language.t(result.actual === "pending" ? "mcp.quick.pending" : "mcp.quick.missing")
    return language.t(result.actual === result.previous ? "mcp.quick.unchanged" : "mcp.quick.confirmed", {
      name: result.name,
      status,
    })
  }
  const message = () => {
    const check = pending()
    return check ? language.t("mcp.quick.unconfirmed", { name: check.name }) : confirmed()
  }

  return (
    <Show when={message()}>
      <div class="flex flex-wrap items-center gap-2 px-3 py-2 text-12-regular text-text-base">
        <span role="status" tabIndex={-1} ref={summary}>
          {message()}
        </span>
        <Show when={pending()}>
          <Button
            size="small"
            variant="secondary"
            disabled={state().busy}
            onClick={() => {
              summary?.focus({ preventScroll: true })
              props.toggle.check()
            }}
          >
            {language.t("mcp.quick.check")}
          </Button>
        </Show>
      </div>
    </Show>
  )
}
