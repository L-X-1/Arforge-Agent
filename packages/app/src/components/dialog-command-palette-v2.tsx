import { getDirectory, getFilename } from "@arforge-ai/core/util/path"
import { FileIcon } from "@arforge-ai/ui/file-icon"
import { ScrollView } from "@arforge-ai/ui/scroll-view"
import { Dialog, DialogBody } from "@arforge-ai/ui/v2/dialog-v2"
import { ButtonV2 } from "@arforge-ai/ui/v2/button-v2"
import { Icon } from "@arforge-ai/ui/v2/icon"
import { KeybindV2 } from "@arforge-ai/ui/v2/keybind-v2"
import { TextInputV2 } from "@arforge-ai/ui/v2/text-input-v2"
import { useDialog } from "@arforge-ai/ui/context/dialog"
import { createEffect, createMemo, createResource, createSignal, For, Match, on, onCleanup, Show, Switch, untrack } from "solid-js"
import { commandPaletteOptions, formatKeybindParts, useCommand } from "@/context/command"
import { useGlobal } from "@/context/global"
import { useLanguage } from "@/context/language"
import { ServerConnection } from "@/context/server"
import { useTabs } from "@/context/tabs"
import { SessionTabAvatar } from "@/pages/layout/session-tab-avatar"
import { getRelativeTime } from "@/utils/time"
import {
  createCommandPaletteCommandEntry,
  createCommandPaletteFileEntry,
  createCommandPaletteModel,
  createServerSessionEntries,
  uniqueCommandPaletteEntries,
  type CommandPaletteEntry,
} from "./command-palette"
import "./dialog-command-palette-v2.css"

function groups(entries: CommandPaletteEntry[]) {
  const map = new Map<string, Map<string, CommandPaletteEntry>>()
  for (const entry of entries) {
    const items = map.get(entry.category) ?? new Map<string, CommandPaletteEntry>()
    items.set(entry.id, entry)
    map.set(entry.category, items)
  }
  return map
}

function matchesEntry(entry: CommandPaletteEntry, query: string) {
  const value = query.toLowerCase()
  return [entry.title, entry.description, entry.category].some((text) => text?.toLowerCase().includes(value))
}

export function DialogCommandPaletteV2(props: { onOpenFile?: (path: string) => void }) {
  const palette = createCommandPaletteModel({ ...props, throwOnSearchError: true })
  const localItems = (query: string) => query
    ? palette.commandEntries().filter((entry) => matchesEntry(entry, query))
    : [...palette.preferredCommandEntries(), ...palette.recentFileEntries()]
  const loadFiles = async (query: string, signal: AbortSignal) => {
    const files = await palette.file.searchFiles(query, { signal, throwOnError: true })
    const category = palette.language.t("palette.group.files")
    return files.map((path) => createCommandPaletteFileEntry(path, category))
  }

  return (
    <CommandPaletteView
      placeholder={palette.language.t("palette.search.placeholder")}
      localItems={localItems}
      loadSessions={palette.sessions}
      loadFiles={loadFiles}
      highlight={palette.highlight}
      select={palette.select}
      close={palette.close}
    />
  )
}

export function DialogHomeCommandPaletteV2(props: {
  server: ServerConnection.Any
  onSelectSession: (entry: CommandPaletteEntry) => void
}) {
  const command = useCommand()
  const dialog = useDialog()
  const global = useGlobal()
  const language = useLanguage()
  const serverCtx = global.ensureServerCtx(props.server)
  const state = { cleanup: undefined as (() => void) | void, committed: false }
  const commandEntries = createMemo(() => {
    const category = language.t("palette.group.commands")
    return commandPaletteOptions(command.options).map((option) => createCommandPaletteCommandEntry(option, category))
  })
  const sessions = createServerSessionEntries({
    server: ServerConnection.key(props.server),
    opened: serverCtx.projects.list,
    stored: () => serverCtx.sync.data.project,
    load: (search, signal) => serverCtx.sdk.api.session.list({ parentID: null, search, limit: 50 }, { signal }),
    untitled: () => language.t("command.session.new"),
    category: () => language.t("command.category.session"),
    throwOnError: true,
  })

  const highlight = (item: CommandPaletteEntry | undefined) => {
    state.cleanup?.()
    state.cleanup = undefined
    if (item?.type !== "command") return
    state.cleanup = item.option?.onHighlight?.()
  }
  const select = (item: CommandPaletteEntry | undefined) => {
    if (!item) return
    state.committed = true
    state.cleanup = undefined
    dialog.close()
    if (item.type === "command") {
      item.option?.onSelect?.("palette")
      return
    }
    if (item.type === "session") props.onSelectSession(item)
  }
  const localItems = (query: string) => query
    ? commandEntries().filter((entry) => matchesEntry(entry, query))
    : commandEntries().slice(0, 5)

  onCleanup(() => {
    if (state.committed) return
    state.cleanup?.()
  })

  return (
    <CommandPaletteView
      placeholder={language.t("palette.search.placeholder.home")}
      localItems={localItems}
      loadSessions={sessions}
      highlight={highlight}
      select={select}
      close={() => dialog.close()}
    />
  )
}

function CommandPaletteView(props: {
  placeholder: string
  localItems: (query: string) => CommandPaletteEntry[]
  loadSessions: (query: string) => Promise<CommandPaletteEntry[]>
  loadFiles?: (text: string, signal: AbortSignal) => Promise<CommandPaletteEntry[]>
  highlight: (item: CommandPaletteEntry | undefined) => void
  select: (item: CommandPaletteEntry | undefined) => void
  close: () => void
}) {
  const language = useLanguage()
  const tabs = useTabs()
  const [query, setQuery] = createSignal("")
  const [active, setActive] = createSignal<string>()

  type Results = { query: string; items: CommandPaletteEntry[]; failed?: boolean }
  const empty: Results = { query: "", items: [] }
  const localEntries = createMemo(() => props.localItems(query().trim()))
  async function loadResults(text: string, load: () => Promise<CommandPaletteEntry[]>): Promise<Results> {
    try {
      return { query: text, items: await load() }
    } catch {
      return { query: text, items: [], failed: true }
    }
  }
  const [sessions, { refetch: retrySessions }] = createResource(
    query, (text) => loadResults(text, () => props.loadSessions(text.trim())), { initialValue: empty },
  )
  let fileSearch: AbortController | undefined
  onCleanup(() => fileSearch?.abort())
  const [files, { refetch: retryFiles }] = createResource(query, (text): Results | Promise<Results> => {
    fileSearch?.abort()
    fileSearch = undefined
    if (!props.loadFiles || !text.trim()) return { query: text, items: [] }
    const search = new AbortController()
    fileSearch = search
    const load = props.loadFiles
    return loadResults(text, () => load(text.trim(), search.signal))
  }, { initialValue: empty })

  const loading = () => sessions.loading || files.loading
  const filesFailed = () => !files.loading && files.latest?.query === query() && files.latest.failed === true
  const sessionsFailed = () => !sessions.loading && sessions.latest?.query === query() && sessions.latest.failed === true
  const failed = () => filesFailed() || sessionsFailed()
  const readyEntries = createMemo(() => uniqueCommandPaletteEntries([
    ...localEntries(),
    ...(!sessions.loading && sessions.latest?.query === query() ? sessions.latest.items : []),
    ...(!files.loading && files.latest?.query === query() ? files.latest.items : []),
  ]))
  // Keep previous remote results visible during an empty wait, with selection disabled.
  const visibleEntries = createMemo(() => {
    const ready = readyEntries()
    if (ready.length || !loading()) return ready
    return uniqueCommandPaletteEntries([...(sessions.latest?.items ?? []), ...(files.latest?.items ?? [])])
  })
  const selectable = createMemo(() => new Set(readyEntries().map(item => item.id)))
  const groupedEntries = createMemo(() => groups(visibleEntries()))
  const activeEntry = createMemo(() => readyEntries().find(item => item.id === active()) ?? readyEntries()[0])
  const openSessions = createMemo(
    () => new Set(tabs.store.flatMap((tab) => (tab.type === "session" ? [`${tab.server}\0${tab.sessionId}`] : []))),
  )

  createEffect(on(query, () => setActive(undefined)))

  createEffect(() => {
    const entry = activeEntry()
    if (entry && entry.id !== untrack(active)) setActive(entry.id)
    props.highlight(entry)
  })

  let resultsRef: HTMLDivElement | undefined
  let searchInput: HTMLInputElement | undefined

  const retryFailedSearches = () => {
    if (!failed()) return
    searchInput?.focus({ preventScroll: true })
    if (filesFailed()) void retryFiles()
    if (sessionsFailed()) void retrySessions()
  }

  const move = (delta: -1 | 1) => {
    const items = readyEntries()
    if (!items.length) return
    const index = items.findIndex(item => item.id === activeEntry()?.id)
    setActive(items[(index + delta + items.length) % items.length]?.id)
    requestAnimationFrame(() => {
      resultsRef?.querySelector("[data-active]")?.scrollIntoView({ block: "nearest" })
    })
  }

  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229) return
    if (event.key === "ArrowDown") {
      event.preventDefault()
      move(1)
      return
    }
    if (event.key === "ArrowUp") {
      event.preventDefault()
      move(-1)
      return
    }
    if (event.key === "Enter") {
      event.preventDefault()
      const item = activeEntry()
      if (item) props.select(item)
      return
    }
    if (event.key === "Escape") {
      event.preventDefault()
      props.close()
    }
  }

  return (
    <Dialog class="command-palette-v2" size="large">
      <DialogBody class="command-palette-v2-body">
        <div class="command-palette-v2-search">
          <TextInputV2
            ref={(element) => { searchInput = element }}
            value={query()}
            autofocus
            autocomplete="off"
            spellcheck={false}
            appearance="large"
            placeholder={props.placeholder}
            leadingIcon={<Icon name="magnifying-glass" />}
            onInput={(event) => setQuery(event.currentTarget.value)}
            onKeyDown={handleKeyDown}
          />
        </div>
        <Show when={failed()}>
          <div class="command-palette-v2-failure">
            <div role="status">
              <Show when={filesFailed()}><div>{language.t("palette.search.filesFailed")}</div></Show>
              <Show when={sessionsFailed()}><div>{language.t("palette.search.sessionsFailed")}</div></Show>
            </div>
            <ButtonV2 type="button" variant="ghost" size="small" onClick={retryFailedSearches}>
              {language.t("common.retry")}
            </ButtonV2>
          </div>
        </Show>
        <ScrollView class="command-palette-v2-scroll" viewportRef={(el) => (resultsRef = el)}>
          <div class="command-palette-v2-results" role="listbox" aria-busy={loading()}>
            <Show
              when={visibleEntries().length > 0}
              fallback={
                <Show when={loading() || !failed()}>
                  <div class="command-palette-v2-state">
                    {loading() ? language.t("common.loading") : language.t("palette.empty")}
                  </div>
                </Show>
              }
            >
              <For each={[...groupedEntries().keys()]}>
                {(category) => {
                  const entries = () => groupedEntries().get(category)
                  return (
                    <div class="command-palette-v2-group">
                      <Show when={category}>
                        <div class="command-palette-v2-group-title">{category}</div>
                      </Show>
                      <For each={[...(entries()?.keys() ?? [])]}>
                        {(id) => (
                          <Show when={entries()?.get(id)}>
                            {(item) => (
                              <PaletteRow
                                item={item()}
                                disabled={!selectable().has(id)}
                                active={activeEntry()?.id === id}
                                language={language}
                                sessionOpen={
                                  item().server && item().sessionID
                                    ? openSessions().has(`${item().server}\0${item().sessionID}`)
                                    : false
                                }
                                onActive={() => { if (selectable().has(id)) setActive(id) }}
                                onSelect={() => { if (selectable().has(id)) props.select(item()) }}
                              />
                            )}
                          </Show>
                        )}
                      </For>
                    </div>
                  )
                }}
              </For>
            </Show>
          </div>
        </ScrollView>
      </DialogBody>
    </Dialog>
  )
}

function PaletteRow(props: {
  item: CommandPaletteEntry
  disabled: boolean
  active: boolean
  language: ReturnType<typeof useLanguage>
  sessionOpen: boolean
  onActive: () => void
  onSelect: () => void
}) {
  const session = () =>
    props.item.server && props.item.directory && props.item.sessionID
      ? { server: props.item.server, directory: props.item.directory, sessionID: props.item.sessionID }
      : undefined

  return (
    <button
      type="button"
      class="command-palette-v2-row group"
      role="option"
      disabled={props.disabled}
      aria-selected={props.active}
      data-active={props.active ? "" : undefined}
      onMouseMove={(event) => {
        // Ignore hover from a static cursor when keyboard scrolling moves rows underneath it.
        if (event.movementX === 0 && event.movementY === 0) return
        props.onActive()
      }}
      onMouseDown={(event) => event.preventDefault()}
      onClick={props.onSelect}
    >
      <Switch
        fallback={
          <div class="command-palette-v2-row-main">
            <FileIcon node={{ path: props.item.path ?? "", type: "file" }} class="command-palette-v2-row-icon size-4" />
            <div class="command-palette-v2-file-path">
              <span class="command-palette-v2-file-dir">{getDirectory(props.item.path ?? "")}</span>
              <span class="command-palette-v2-file-name">{getFilename(props.item.path ?? "")}</span>
            </div>
          </div>
        }
      >
        <Match when={props.item.type === "command"}>
          <div class="command-palette-v2-row-main">
            <div class="command-palette-v2-row-text">
              <span class="command-palette-v2-title">{props.item.title}</span>
              <Show when={props.item.description}>
                <span class="command-palette-v2-description">{props.item.description}</span>
              </Show>
            </div>
          </div>
          <Show when={props.item.keybind}>
            <KeybindV2 keys={formatKeybindParts(props.item.keybind ?? "", props.language.t)} variant="neutral" />
          </Show>
        </Match>
        <Match when={props.item.type === "session"}>
          <div class="command-palette-v2-row-main">
            <div class="relative shrink-0">
              <Show when={props.sessionOpen}>
                <span
                  aria-hidden="true"
                  class="pointer-events-none absolute top-1/2 h-3 w-0.5 -translate-y-1/2 rounded-[2px] bg-v2-background-bg-layer-04"
                  style={{ right: "calc(100% + 4px)" }}
                />
              </Show>
              <Show when={session()}>
                {(session) => (
                  <SessionTabAvatar
                    project={props.item.project}
                    directory={session().directory}
                    sessionId={session().sessionID}
                    server={session().server}
                  />
                )}
              </Show>
            </div>
            <div class="command-palette-v2-row-text">
              <span class="command-palette-v2-title" classList={{ "opacity-70": !!props.item.archived }}>
                {props.item.title}
              </span>
              <Show when={props.item.description}>
                <span class="command-palette-v2-description" classList={{ "opacity-70": !!props.item.archived }}>
                  {props.item.description}
                </span>
              </Show>
            </div>
          </div>
          <Show when={props.item.updated}>
            <span class="command-palette-v2-meta">
              {getRelativeTime(new Date(props.item.updated!).toISOString(), props.language.t)}
            </span>
          </Show>
        </Match>
      </Switch>
    </button>
  )
}
