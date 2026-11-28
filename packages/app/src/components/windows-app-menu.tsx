import { Show, type JSX } from "solid-js"
import { DropdownMenu } from "@arforge-ai/ui/dropdown-menu"
import { Mark } from "@arforge-ai/ui/logo"
import { Icon } from "@arforge-ai/ui/icon"
import { IconButton } from "@arforge-ai/ui/icon-button"
import { IconButtonV2 } from "@arforge-ai/ui/v2/icon-button-v2"
import { Icon as IconV2 } from "@arforge-ai/ui/v2/icon"

import { useCommand } from "@/context/command"
import { DESKTOP_MENU, desktopMenuVisible, type DesktopMenuAction, type DesktopMenuEntry } from "@/desktop-menu"
import { usePlatform } from "@/context/platform"

export function WindowsAppMenu(props: {
  command: ReturnType<typeof useCommand>
  platform: ReturnType<typeof usePlatform>
  variant?: "legacy" | "v2" | "brand"
}) {
  let lastFocused: HTMLElement | undefined

  const rememberFocus = () => {
    const active = document.activeElement
    lastFocused = active instanceof HTMLElement ? active : undefined
  }
  const commandDisabled = (id: string) => {
    const option = props.command.options.find((option) => option.id === id)
    if (!option) return true
    return option.disabled ?? false
  }
  const runCommand = (id: string) => {
    if (commandDisabled(id)) return
    props.command.trigger(id)
  }
  const runAction = (action: DesktopMenuAction) => {
    if (action.startsWith("edit.") && lastFocused?.isConnected) {
      lastFocused.focus({ preventScroll: true })
      if (
        (action === "edit.undo" || action === "edit.redo") &&
        document.activeElement === lastFocused &&
        lastFocused.matches(".cm-content[contenteditable='true']") &&
        lastFocused.closest('[data-slot="text-editor-code"]')
      ) {
        // CodeMirror owns a history independent of the browser's native redo stack.
        const handled = !lastFocused.dispatchEvent(
          new InputEvent("beforeinput", {
            inputType: action === "edit.undo" ? "historyUndo" : "historyRedo",
            bubbles: true,
            cancelable: true,
          }),
        )
        if (handled) return
      }
    }
    void props.platform.runDesktopMenuAction?.(action)
  }
  const runEntry = (entry: DesktopMenuEntry) => {
    if (entry.type === "separator") return
    if (entry.command) {
      runCommand(entry.command)
      return
    }
    if (entry.action) {
      runAction(entry.action)
      return
    }
    if (entry.href) props.platform.openLink(entry.href)
  }

  return (
    <DropdownMenu gutter={4} modal={false} placement="bottom-start">
      {props.variant === "brand" ? (
        <DropdownMenu.Trigger
          class="workspace-brand-menu"
          aria-label="Arforge menu"
          onPointerDown={rememberFocus}
          onKeyDown={rememberFocus}
        >
          <Mark class="size-5" />
        </DropdownMenu.Trigger>
      ) : props.variant === "v2" ? (
        <div
          data-component="desktop-icon-button"
          class="flex h-7 w-9 shrink-0 items-center justify-center rounded-[6px] px-1"
        >
          <DropdownMenu.Trigger
            as={IconButtonV2}
            variant="ghost-muted"
            size="large"
            icon={<IconV2 name="menu" />}
            aria-label="Arforge menu"
            onPointerDown={rememberFocus}
            onKeyDown={rememberFocus}
          />
        </div>
      ) : (
        <DropdownMenu.Trigger
          as={IconButton}
          icon="menu"
          variant="ghost"
          class="titlebar-icon rounded-md shrink-0"
          aria-label="Arforge menu"
          onPointerDown={rememberFocus}
          onKeyDown={rememberFocus}
        />
      )}
      <DropdownMenu.Portal>
        <DropdownMenu.Content class="desktop-app-menu">
          <DropdownMenu.Group>
            <DropdownMenu.GroupLabel class="desktop-app-menu-heading">
              Arforge
              <Show when={import.meta.env.VITE_ARFORGE_CHANNEL && import.meta.env.VITE_ARFORGE_CHANNEL !== "prod"}>
                <span class="ml-auto text-11-regular text-v2-text-text-muted">
                  {import.meta.env.VITE_ARFORGE_CHANNEL === "dev"
                    ? "TEST"
                    : import.meta.env.VITE_ARFORGE_CHANNEL?.toUpperCase()}
                </span>
              </Show>
            </DropdownMenu.GroupLabel>
            <Show when={props.command.options.some((option) => option.id === "debug.tools.toggle")}>
              <DesktopMenuItem label="切换性能诊断" onSelect={() => runCommand("debug.tools.toggle")} />
            </Show>
            {DESKTOP_MENU.filter((menu) => desktopMenuVisible(menu, "windows")).map((menu) => (
              <DesktopMenuSubmenu label={menu.label}>
                {menu.items
                  ?.filter((entry) => desktopMenuVisible(entry, "windows"))
                  .map((entry) =>
                    entry.type === "separator" ? (
                      <DropdownMenu.Separator />
                    ) : (
                      <DesktopMenuItem
                        label={entry.label ?? ""}
                        keybind={entry.command ? props.command.keybind(entry.command) : entry.accelerator?.windows}
                        disabled={entry.command ? commandDisabled(entry.command) : false}
                        onSelect={() => runEntry(entry)}
                      />
                    ),
                  )}
              </DesktopMenuSubmenu>
            ))}
          </DropdownMenu.Group>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu>
  )
}

function DesktopMenuSubmenu(props: { label: string; children: JSX.Element }) {
  return (
    <DropdownMenu.Sub>
      <DropdownMenu.SubTrigger>
        <span data-slot="dropdown-menu-item-label">{props.label}</span>
        <span data-slot="desktop-app-menu-chevron">
          <Icon name="chevron-right" size="small" />
        </span>
      </DropdownMenu.SubTrigger>
      <DropdownMenu.Portal>
        <DropdownMenu.SubContent class="desktop-app-menu">{props.children}</DropdownMenu.SubContent>
      </DropdownMenu.Portal>
    </DropdownMenu.Sub>
  )
}

function DesktopMenuItem(props: { label: string; keybind?: string; disabled?: boolean; onSelect: () => void }) {
  return (
    <DropdownMenu.Item disabled={props.disabled} onSelect={props.onSelect}>
      <DropdownMenu.ItemLabel>{props.label}</DropdownMenu.ItemLabel>
      <Show when={props.keybind}>
        <span data-slot="desktop-app-menu-keybind">{props.keybind}</span>
      </Show>
    </DropdownMenu.Item>
  )
}
