import type { JSX } from "solid-js"
import { Show, createEffect, on, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { useSortable } from "@dnd-kit/solid/sortable"
import { IconButton } from "@arforge-ai/ui/icon-button"
import { Tabs } from "@arforge-ai/ui/tabs"
import { DropdownMenu } from "@arforge-ai/ui/dropdown-menu"
import { Icon } from "@arforge-ai/ui/icon"
import { MenuV2 } from "@arforge-ai/ui/v2/menu-v2"
import { isDefaultTitle as isDefaultTerminalTitle } from "@/context/terminal-title"
import { useTerminal, type LocalPTY } from "@/context/terminal"
import { useLanguage } from "@/context/language"
import { focusTerminalById } from "@/pages/session/helpers"
import { terminalPanelOperationPending, type TerminalPanelAction } from "@/pages/session/terminal-panel-operations"

export function SortableTerminalTabV2(props: {
  terminal: LocalPTY
  index: () => number
  newLayout: boolean
  directory?: string
  connection?: "connecting" | "connected" | "error"
  onClose?: () => void
}): JSX.Element {
  const terminal = useTerminal()
  const language = useLanguage()
  const sortable = useSortable({
    get id() {
      return props.terminal.id
    },
    get index() {
      return props.index()
    },
  })
  const [store, setStore] = createStore({
    editing: false,
    title: props.terminal.title,
    menuOpen: false,
    menuPosition: { x: 0, y: 0 },
    blurEnabled: false,
  })
  let input: HTMLInputElement | undefined
  let tabTrigger: HTMLElement | undefined
  let blurFrame: number | undefined
  let editRequested = false
  let disposed = false
  const busy = (action: TerminalPanelAction) =>
    terminalPanelOperationPending(terminal.pending, action, props.terminal.id)

  const isDefaultTitle = () => {
    const number = props.terminal.titleNumber
    if (!Number.isFinite(number) || number <= 0) return false
    return isDefaultTerminalTitle(props.terminal.title, number)
  }

  const label = () => {
    language.locale()
    if (props.terminal.title && !isDefaultTitle()) return props.terminal.title

    const number = props.terminal.titleNumber
    if (Number.isFinite(number) && number > 0) return language.t("terminal.title.numbered", { number })
    if (props.terminal.title) return props.terminal.title
    return language.t("terminal.title")
  }

  const connectionLabel = () => {
    const chinese = language.locale().startsWith("zh")
    if (terminal.pending("close", props.terminal.id)) return chinese ? "关闭中" : "Closing"
    if (terminal.pending("clone", props.terminal.id)) return chinese ? "恢复中" : "Recovering"
    if (props.connection === "connected") return chinese ? "已连接" : "Connected"
    if (props.connection === "error") return chinese ? "连接失败" : "Connection failed"
    if (props.connection === "connecting") return chinese ? "连接中" : "Connecting"
    return undefined
  }

  const close = async () => {
    if (busy("close")) return
    const ops = terminal.bind()
    await ops.close(props.terminal.id)
    if (!disposed && terminal.all().length === 0) props.onClose?.()
  }

  const focus = () => {
    if (store.editing) return
    terminal.requestFocus(props.terminal.id)
    terminal.open(props.terminal.id)
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    focusTerminalById(props.terminal.id)
    const input = document.getElementById(`terminal-wrapper-${props.terminal.id}`)?.querySelector("textarea")
    if (input === document.activeElement) terminal.consumeFocus(props.terminal.id)
  }

  const edit = (e?: Event) => {
    if (e) {
      e.stopPropagation()
      e.preventDefault()
    }

    if (busy("rename")) return
    // Renaming is the newer focus intent. A terminal selected by the first
    // click may still be mounting; it must not blur this editor when ready.
    terminal.cancelFocus()
    setStore("blurEnabled", false)
    setStore("title", props.terminal.title)
    setStore("editing", true)
  }

  const restoreRenameFocus = (target: HTMLElement | undefined) => {
    if (!target?.isConnected) return
    const doc = target.ownerDocument
    const active = doc.activeElement
    if (!active || active === doc.body || active === doc.documentElement || active === input) {
      target.focus({ preventScroll: true })
    }
  }

  const finishRename = (returnFocus: boolean) => {
    // Removing the focused input can fire blur before its handlers detach.
    setStore("blurEnabled", false)
    setStore("editing", false)
    if (returnFocus) restoreRenameFocus(tabTrigger)
  }

  const save = async (returnFocus = false) => {
    if (!store.blurEnabled || busy("rename")) return
    const value = store.title.trim()
    if (!value || value === props.terminal.title) {
      finishRename(returnFocus)
      return
    }
    const id = props.terminal.id
    const ops = terminal.bind()
    setStore("blurEnabled", false)
    await ops.update({ id, title: value })
    if (disposed) return
    if (props.terminal.id === id && props.terminal.title === value) finishRename(returnFocus)
    else {
      setStore("blurEnabled", true)
      if (returnFocus) restoreRenameFocus(input)
    }
  }

  const keydown = (e: KeyboardEvent) => {
    if (e.isComposing || e.keyCode === 229) return
    if (e.key === "Enter") {
      e.preventDefault()
      void save(true)
      return
    }
    if (e.key === "Escape") {
      e.preventDefault()
      e.stopPropagation()
      finishRename(true)
    }
  }

  const menu = (e: MouseEvent) => {
    e.preventDefault()
    setStore("menuPosition", { x: e.clientX, y: e.clientY })
    setStore("menuOpen", true)
  }

  createEffect(
    on(() => store.editing, (editing) => {
      if (!editing || !input) return
      input.focus()
      input.select()
      if (blurFrame !== undefined) cancelAnimationFrame(blurFrame)
      blurFrame = requestAnimationFrame(() => {
        blurFrame = undefined
        if (store.editing) setStore("blurEnabled", true)
      })
    }),
  )

  onCleanup(() => {
    disposed = true
    if (blurFrame === undefined) return
    cancelAnimationFrame(blurFrame)
  })

  return (
    <div
      ref={sortable.ref}
      data-slot="terminal-sortable-tab"
      classList={{
        "h-full flex items-center": props.newLayout,
        "h-full": !props.newLayout,
      }}
    >
      <Show
        when={props.newLayout}
        fallback={
          <div class="relative h-full">
            <Tabs.Trigger
              ref={(element: HTMLButtonElement) => (tabTrigger = element)}
              value={props.terminal.id}
              onClick={focus}
              onMouseDown={(e) => e.preventDefault()}
              onContextMenu={menu}
              class="!shadow-none"
              classes={{
                button: "border-0 outline-none focus:outline-none focus-visible:outline-none !shadow-none !ring-0",
              }}
              closeButton={
                <IconButton
                  icon="close"
                  variant="ghost"
                  onClick={(e) => {
                    e.stopPropagation()
                    close()
                  }}
                  disabled={busy("close")}
                  aria-label={language.t("terminal.close")}
                />
              }
            >
              <span onDblClick={edit} classList={{ invisible: store.editing }}>
                {label()}
              </span>
            </Tabs.Trigger>
            <Show when={store.editing}>
              <div class="absolute inset-0 flex items-center px-3 bg-muted z-10 pointer-events-auto">
                <input
                  ref={input}
                  type="text"
                  disabled={busy("rename")}
                  aria-busy={busy("rename")}
                  value={store.title}
                  onInput={(e) => setStore("title", e.currentTarget.value)}
                  onBlur={() => void save()}
                  onKeyDown={keydown}
                  onMouseDown={(e) => e.stopPropagation()}
                  class="bg-transparent border-none outline-none text-sm min-w-0 flex-1"
                />
              </div>
            </Show>
            <DropdownMenu open={store.menuOpen} onOpenChange={(open) => setStore("menuOpen", open)}>
              <DropdownMenu.Portal>
                <DropdownMenu.Content
                  class="fixed"
                  style={{
                    left: `${store.menuPosition.x}px`,
                    top: `${store.menuPosition.y}px`,
                  }}
                  onCloseAutoFocus={(e) => {
                    if (!editRequested) return
                    e.preventDefault()
                    editRequested = false
                    requestAnimationFrame(() => edit())
                  }}
                >
                  <DropdownMenu.Item disabled={busy("rename")} onSelect={() => (editRequested = true)}>
                    <Icon name="edit" class="w-4 h-4 mr-2" />
                    {language.t("common.rename")}
                  </DropdownMenu.Item>
                  <DropdownMenu.Item disabled={busy("close")} onSelect={close}>
                    <Icon name="close" class="w-4 h-4 mr-2" />
                    {language.t("common.close")}
                  </DropdownMenu.Item>
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu>
          </div>
        }
      >
        <MenuV2.Context>
          <MenuV2.Context.Trigger class="relative" as="div">
            <Tabs.Trigger
              ref={(element: HTMLButtonElement) => (tabTrigger = element)}
              value={props.terminal.id}
              onMouseDown={(e) => {
                // Switch on mousedown to shave the press-release delay off tab switches.
                if (e.button !== 0) return
                if (store.editing) return
                focus()
              }}
              onClick={(e) => {
                // Mouse navigation already happened on mousedown; detail 0 means keyboard activation.
                if (e.detail > 0) return
                focus()
              }}
              closeButton={
                <IconButton
                  icon="close-small"
                  variant="ghost"
                  class="h-5 w-5"
                  onClick={(e) => {
                    e.stopPropagation()
                    close()
                  }}
                  disabled={busy("close")}
                  aria-label={language.t("terminal.close")}
                />
              }
              hideCloseButton
              onMiddleClick={close}
            >
              <span
                class="truncate"
                data-slot="terminal-tab-title"
                title={[label(), props.directory, connectionLabel()].filter(Boolean).join(" · ")}
                onDblClick={edit}
                classList={{ invisible: store.editing }}
              >
                {label()}
              </span>
              <Show when={connectionLabel()}>
                {(status) => (
                  <span
                    data-slot="terminal-tab-connection"
                    data-state={props.connection}
                    role="status"
                    class="ml-1 shrink-0 text-[12px] text-v2-text-text-muted"
                    title={props.directory}
                  >
                    {status()}
                  </span>
                )}
              </Show>
            </Tabs.Trigger>
            <Show when={store.editing}>
              <div class="absolute inset-0 flex items-center bg-v2-background-bg-layer-01 z-10 pointer-events-auto rounded-[6px] shadow-[inset_0_0_0_0.5px_var(--v2-border-border-muted)] px-2">
                <input
                  ref={input}
                  type="text"
                  disabled={busy("rename")}
                  aria-busy={busy("rename")}
                  value={store.title}
                  onInput={(e) => setStore("title", e.currentTarget.value)}
                  onBlur={() => void save()}
                  onKeyDown={keydown}
                  onMouseDown={(e) => e.stopPropagation()}
                  class="bg-transparent border-none outline-none min-w-0 flex-1 p-0 text-[13px] leading-4 tracking-[-0.04px] text-v2-text-text-base [font-weight:440] [font-variation-settings:'slnt'_0] [font-variant-numeric:tabular-nums]"
                />
              </div>
            </Show>
          </MenuV2.Context.Trigger>
          <MenuV2.Context.Portal>
            <MenuV2.Context.Content
              onCloseAutoFocus={(e) => {
                if (!editRequested) return
                e.preventDefault()
                editRequested = false
                requestAnimationFrame(() => edit())
              }}
            >
              <MenuV2.Item disabled={busy("rename")} onSelect={() => (editRequested = true)}>
                {language.t("common.rename")}
              </MenuV2.Item>
              <MenuV2.Item disabled={busy("close")} onSelect={close}>
                {language.t("common.close")}
              </MenuV2.Item>
            </MenuV2.Context.Content>
          </MenuV2.Context.Portal>
        </MenuV2.Context>
      </Show>
    </div>
  )
}
