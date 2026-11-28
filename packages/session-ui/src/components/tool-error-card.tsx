import { type ComponentProps, createEffect, createMemo, on, onCleanup, Show, splitProps } from "solid-js"
import { createStore } from "solid-js/store"
import { Card, CardDescription } from "@arforge-ai/ui/card"
import { Collapsible } from "@arforge-ai/ui/collapsible"
import { Icon } from "@arforge-ai/ui/icon"
import { IconButton } from "@arforge-ai/ui/icon-button"
import { Tooltip } from "@arforge-ai/ui/tooltip"
import { useI18n } from "@arforge-ai/ui/context/i18n"
import { copyTextUsingSelection } from "@arforge-ai/ui/clipboard"
import { showToast } from "@arforge-ai/ui/toast"
import { parseFileConflict, shortVersion } from "./file-conflict"

export interface ToolErrorCardProps extends Omit<ComponentProps<typeof Card>, "children" | "variant"> {
  tool: string
  error: string
  title?: string
  defaultOpen?: boolean
  open?: boolean
  onOpenChange?: (open: boolean) => void
  subtitle?: string
  href?: string
  metadata?: Record<string, unknown>
}

export function ToolErrorCard(props: ToolErrorCardProps) {
  const i18n = useI18n()
  const [state, setState] = createStore({
    open: props.defaultOpen ?? false,
    copied: false,
  })
  const open = () => props.open ?? state.open
  const copied = () => state.copied
  const [split, rest] = splitProps(props, [
    "tool",
    "error",
    "title",
    "defaultOpen",
    "open",
    "onOpenChange",
    "subtitle",
    "href",
    "metadata",
  ])
  const setOpen = (value: boolean) => {
    if (props.open === undefined) setState("open", value)
    props.onOpenChange?.(value)
  }
  const name = createMemo(() => {
    if (split.title) return split.title
    const map: Record<string, string> = {
      read: "ui.tool.read",
      list: "ui.tool.list",
      glob: "ui.tool.glob",
      grep: "ui.tool.grep",
      task: "ui.tool.task",
      webfetch: "ui.tool.webfetch",
      websearch: "ui.tool.websearch",
      bash: "ui.tool.shell",
      shell: "ui.tool.shell",
      patch: "ui.tool.patch",
      apply_patch: "ui.tool.patch",
      question: "ui.tool.questions",
    }
    const key = map[split.tool]
    if (!key) return split.tool
    if (!key.includes(".")) return key
    return i18n.t(key)
  })
  const cleaned = createMemo(() => split.error.replace(/^Error:\s*/, "").trim())
  const tail = createMemo(() => {
    const value = cleaned()
    const prefix = `${split.tool} `
    if (value.startsWith(prefix)) return value.slice(prefix.length)
    return value
  })
  const conflict = createMemo(() => parseFileConflict(split.metadata))

  const subtitle = createMemo(() => {
    if (split.subtitle) return split.subtitle
    if (split.metadata?.interrupted === true || cleaned() === "Tool execution interrupted")
      return i18n.t("ui.message.interrupted")
    const fileConflict = conflict()
    if (fileConflict) {
      return fileConflict.code === "target_exists"
        ? i18n.t("ui.toolErrorCard.fileConflict.targetExists")
        : i18n.t("ui.toolErrorCard.fileConflict.changed")
    }
    const parts = tail().split(": ")
    if (parts.length <= 1) return i18n.t("ui.toolErrorCard.failed")
    const head = (parts[0] ?? "").trim()
    if (!head) return i18n.t("ui.toolErrorCard.failed")
    return head[0] ? head[0].toUpperCase() + head.slice(1) : i18n.t("ui.toolErrorCard.failed")
  })

  const body = createMemo(() => {
    const parts = tail().split(": ")
    if (parts.length <= 1) return cleaned()
    return parts.slice(1).join(": ").trim() || cleaned()
  })

  let copying: symbol | undefined
  let copiedTimeout: ReturnType<typeof setTimeout> | undefined
  createEffect(on([open, cleaned], () => {
    copying = undefined
    clearTimeout(copiedTimeout)
    setState("copied", false)
  }, { defer: true }))
  onCleanup(() => {
    copying = undefined
    clearTimeout(copiedTimeout)
  })

  const copy = async () => {
    const text = cleaned()
    if (!text || !open() || copying) return
    const request = Symbol()
    copying = request
    let copied = false
    try {
      const clipboard = navigator.clipboard
      if (clipboard?.writeText) {
        await clipboard.writeText(text)
        copied = true
      }
    } catch {
      // A browser can expose the Clipboard API and still deny its use.
    }
    if (copying !== request) return
    copying = undefined
    if (!copied) copied = copyTextUsingSelection(text)
    clearTimeout(copiedTimeout)
    setState("copied", copied)
    if (!copied) {
      showToast({ variant: "error", title: i18n.t("ui.message.copyUnavailable") })
      return
    }
    copiedTimeout = setTimeout(() => setState("copied", false), 2000)
  }

  return (
    <Card {...rest} data-kind="tool-error-card" data-open={open() ? "true" : "false"} variant="error">
      <Collapsible class="tool-collapsible" data-open={open() ? "true" : "false"} open={open()} onOpenChange={setOpen}>
        <Collapsible.Trigger>
          <div data-component="tool-trigger">
            <div data-slot="basic-tool-tool-trigger-content">
              <span data-slot="basic-tool-tool-indicator" data-component="tool-error-card-icon">
                <Icon name="circle-ban-sign" size="small" style={{ "stroke-width": 1.5 }} />
              </span>
              <div data-slot="basic-tool-tool-info">
                <div data-slot="basic-tool-tool-info-structured">
                  <div data-slot="basic-tool-tool-info-main">
                    <span data-slot="basic-tool-tool-title">{name()}</span>
                    <Show
                      when={split.href && split.subtitle}
                      fallback={<span data-slot="basic-tool-tool-subtitle">{subtitle()}</span>}
                    >
                      <a
                        data-slot="basic-tool-tool-subtitle"
                        class="clickable subagent-link"
                        href={split.href!}
                        onClick={(e) => e.stopPropagation()}
                      >
                        {subtitle()}
                      </a>
                    </Show>
                  </div>
                </div>
              </div>
            </div>
            <Collapsible.Arrow />
          </div>
        </Collapsible.Trigger>
        <Collapsible.Content>
          <div data-slot="tool-error-card-content">
            <Show when={open()}>
              <div data-slot="tool-error-card-copy">
                <Tooltip
                  value={copied() ? i18n.t("ui.message.copied") : i18n.t("ui.toolErrorCard.copyError")}
                  placement="top"
                  gutter={4}
                >
                  <IconButton
                    icon={copied() ? "check" : "copy"}
                    size="normal"
                    variant="ghost"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={(e) => {
                      e.stopPropagation()
                      void copy()
                    }}
                    aria-label={copied() ? i18n.t("ui.message.copied") : i18n.t("ui.toolErrorCard.copyError")}
                  />
                </Tooltip>
              </div>
            </Show>
            <Show
              when={conflict()}
              fallback={<Show when={body()}>{(value) => <CardDescription>{value()}</CardDescription>}</Show>}
            >
              {(value) => (
                <div data-slot="tool-error-card-conflict">
                  <CardDescription>{
                    value().code === "target_exists"
                      ? i18n.t("ui.toolErrorCard.fileConflict.targetExistsInstruction")
                      : i18n.t("ui.toolErrorCard.fileConflict.instruction")
                  }</CardDescription>
                  <div data-slot="tool-error-card-conflict-path">
                    <span>{i18n.t("ui.toolErrorCard.fileConflict.path")}:</span> <code>{value().path}</code>
                  </div>
                  <Show when={value().observedVersion || value().currentVersion}>
                    <div data-slot="tool-error-card-conflict-versions">
                      {i18n.t("ui.toolErrorCard.fileConflict.versions", {
                        observed: shortVersion(value().observedVersion) ?? "—",
                        current: shortVersion(value().currentVersion) ?? "—",
                      })}
                    </div>
                  </Show>
                  <Show when={body()}>{(error) => <div data-slot="tool-error-card-conflict-raw">{error()}</div>}</Show>
                </div>
              )}
            </Show>
          </div>
        </Collapsible.Content>
      </Collapsible>
    </Card>
  )
}
