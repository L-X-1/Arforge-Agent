import { For, Show, createMemo } from "solid-js"
import { createStore } from "solid-js/store"
import { Button } from "@arforge-ai/ui/button"
import { DockTray } from "@arforge-ai/ui/dock-surface"
import { IconButton } from "@arforge-ai/ui/icon-button"
import { useLanguage } from "@/context/language"

export type SessionFollowupDockProps = {
  items: { id: string; text: string; admittedSeq?: number; editRevision?: string }[]
  sending?: string
  disabled?: boolean
  recovery?: { message: string; label?: string; loading: boolean; retry: () => void }
  onSend?: (id: string) => void
  onGuide?: (id: string, expectedAdmittedSeq: number, expectedEditRevision?: string) => void
  onEdit: (id: string) => void
  onDelete?: (id: string, expectedAdmittedSeq: number, expectedEditRevision?: string) => void
}

export function SessionFollowupDock(props: SessionFollowupDockProps) {
  const language = useLanguage()
  const [store, setStore] = createStore({
    collapsed: false,
  })

  const toggle = () => setStore("collapsed", (value) => !value)
  const total = createMemo(() => props.items.length)
  const label = createMemo(() =>
    language.t(total() === 1 ? "session.followupDock.summary.one" : "session.followupDock.summary.other", {
      count: total(),
    }),
  )
  const preview = createMemo(() => props.items[0]?.text ?? "")
  const actionDisabled = () => props.disabled || !!props.sending

  return (
    <DockTray
      data-component="session-followup-dock"
      style={{
        "margin-bottom": "-0.875rem",
        "border-bottom-left-radius": 0,
        "border-bottom-right-radius": 0,
      }}
    >
      <div
        class="pl-3 pr-2 py-2 flex items-center gap-2"
        role="button"
        tabIndex={0}
        onClick={toggle}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return
          event.preventDefault()
          toggle()
        }}
      >
        <span class="shrink-0 text-13-medium text-text-strong cursor-default">{label()}</span>
        <Show when={store.collapsed && preview()}>
          <span class="min-w-0 flex-1 truncate text-13-regular text-text-base cursor-default">{preview()}</span>
        </Show>
        <div class="ml-auto shrink-0">
          <IconButton
            data-collapsed={store.collapsed ? "true" : "false"}
            icon="chevron-down"
            size="normal"
            variant="ghost"
            style={{ transform: `rotate(${store.collapsed ? 180 : 0}deg)` }}
            onMouseDown={(event) => {
              event.preventDefault()
              event.stopPropagation()
            }}
            onClick={(event) => {
              event.stopPropagation()
              toggle()
            }}
            aria-label={
              store.collapsed ? language.t("session.followupDock.expand") : language.t("session.followupDock.collapse")
            }
          />
        </div>
      </div>

      <Show when={store.collapsed}>
        <div class="h-5" aria-hidden="true" />
      </Show>

      <Show when={!store.collapsed || total() === 0}>
        <div class="px-3 pb-7 flex flex-col gap-1.5 max-h-42 overflow-y-auto no-scrollbar">
          <Show when={props.recovery}>
            {(recovery) => (
              <div class="flex items-center gap-2 py-1 text-12-regular text-text-weak" data-slot="followup-refresh">
                <span class="min-w-0 flex-1" role="status">{recovery().message}</span>
                <Button type="button" size="small" variant="ghost" disabled={recovery().loading} onClick={recovery().retry}>
                  {recovery().label ?? language.t("controlCenter.m020")}
                </Button>
              </div>
            )}
          </Show>
          <For each={props.items}>
            {(item) => (
              <div class="flex items-center gap-2 min-w-0 py-1" aria-busy={props.sending === item.id}>
                <span class="min-w-0 flex-1 truncate text-13-regular text-text-strong">{item.text}</span>
                <Show
                  when={item.admittedSeq !== undefined && props.onGuide}
                  fallback={
                    <Show when={props.onSend}>
                      {(send) => (
                        <Button
                          type="button"
                          size="small"
                          variant="secondary"
                          class="shrink-0"
                          disabled={actionDisabled()}
                          onClick={() => send()(item.id)}
                        >
                          {language.t("session.followupDock.sendNow")}
                        </Button>
                      )}
                    </Show>
                  }
                >
                  {(guide) => (
                    <Button
                      type="button"
                      size="small"
                      variant="secondary"
                      class="shrink-0"
                      data-action="followup-guide"
                      disabled={actionDisabled()}
                      aria-label={language.t("session.followupDock.guide")}
                      onClick={() => guide()(item.id, item.admittedSeq!, item.editRevision)}
                    >
                      {language.t("session.followupDock.guide")}
                    </Button>
                  )}
                </Show>
                <Button
                  type="button"
                  size="small"
                  variant="ghost"
                  class="shrink-0"
                  disabled={actionDisabled()}
                  onClick={() => props.onEdit(item.id)}
                >
                  {language.t("session.followupDock.edit")}
                </Button>
                <Show when={item.admittedSeq !== undefined && props.onDelete}>
                  {(remove) => (
                    <IconButton
                      type="button"
                      icon="trash"
                      variant="ghost"
                      size="small"
                      class="shrink-0"
                      data-action="followup-delete"
                      aria-label={language.t("common.delete")}
                      disabled={actionDisabled()}
                      onClick={() => remove()(item.id, item.admittedSeq!, item.editRevision)}
                    />
                  )}
                </Show>
              </div>
            )}
          </For>
        </div>
      </Show>
    </DockTray>
  )
}
