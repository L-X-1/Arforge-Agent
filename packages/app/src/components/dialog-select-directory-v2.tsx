import "@pierre/trees/web-components"
import { FileTree } from "@pierre/trees"
import { Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from "@arforge-ai/ui/v2/dialog-v2"
import { ButtonV2 } from "@arforge-ai/ui/v2/button-v2"
import { TextInputV2 } from "@arforge-ai/ui/v2/text-input-v2"
import { useDialog } from "@arforge-ai/ui/context/dialog"
import { batch, createEffect, createMemo, createResource, createSignal, For, on, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useGlobal } from "@/context/global"
import { useLanguage } from "@/context/language"
import { ServerConnection } from "@/context/server"
import {
  absoluteTreePath,
  activeTreeNavigation,
  advanceTreePreload,
  isPickerBranchExpanded,
  nextSuggestionIndex,
  nextTreeScrollTop,
  pickerFileSearchQuery,
  pickerAbsoluteInput,
  pickerMode,
  pickerRelativePath,
  preloadTreeDirectories,
  cleanPickerInput,
  createPriorityTaskQueue,
  createDirectorySearch,
  currentPickerSuggestions,
  displayPickerPath,
  pickerParent,
  pickerRoot,
} from "./directory-picker-domain"
import "./dialog-select-directory-v2.css"
import { DividerV2 } from "@arforge-ai/ui/v2/divider-v2"
import { getFilename } from "@arforge-ai/core/util/path"

interface DialogSelectDirectoryV2Props {
  title?: string
  multiple?: boolean
  onSelect: (result: string | string[] | null) => void
  server: ServerConnection.Any
  mode?: "directory" | "file"
  start?: string
}

export function DialogSelectDirectoryV2(props: DialogSelectDirectoryV2Props) {
  const global = useGlobal()
  const { sync, sdk } = global.ensureServerCtx(props.server)
  const dialog = useDialog()
  const language = useLanguage()
  const workspaceRoot = props.start
  const policy = pickerMode(props.mode ?? "directory", workspaceRoot)
  const action = {
    file: language.t("dialog.directory.action.selectFile"),
    directory: language.t("dialog.directory.action.selectFolder"),
  }
  const [root, setRoot] = createSignal("")
  const [input, setInput] = createSignal("")
  const [selected, setSelected] = createSignal("")
  const [suggestionsOpen, setSuggestionsOpen] = createSignal(false)
  const [activeSuggestion, setActiveSuggestion] = createSignal(-1)
  const [loading, setLoading] = createSignal(false)
  const [error, setError] = createSignal(false)
  const [validatedRoot, setValidatedRoot] = createSignal("")
  const [branches, setBranches] = createStore({ expanded: new Set<string>() as ReadonlySet<string>, failed: [] as string[] })
  const visibleBranchFailures = createMemo(() => branches.failed.filter((path) => isPickerBranchExpanded(path, branches.expanded)))
  const listings = new Map<string, Promise<Array<{ name: string; type: "file" | "directory" }> | undefined>>()
  const loads = createPriorityTaskQueue<Array<{ name: string; type: "file" | "directory" }> | undefined>(3)
  const advanced = new Set<string>()
  let tree: FileTree | undefined
  let container: HTMLDivElement | undefined
  let pathArea: HTMLDivElement | undefined
  let pathInput: HTMLInputElement | undefined
  let navigation = 0

  const missingBase = createMemo(() => !(sync.data.path.home || sync.data.path.directory))
  const [fallbackPath, { refetch: retryPath }] = createResource(
    () => (missingBase() ? true : undefined),
    () => sdk.api.path.get().catch(() => undefined),
    { initialValue: undefined },
  )
  const home = createMemo(() => sync.data.path.home || fallbackPath()?.home || "")
  const start = createMemo(
    () =>
      props.start ||
      sync.data.path.home ||
      sync.data.path.directory ||
      fallbackPath()?.home ||
      fallbackPath()?.directory,
  )
  const rootValid = () => !loading() && !!root() && root() === validatedRoot()
  const base = () => validatedRoot() || start()
  const busy = () => loading() || (!base() && fallbackPath.loading)
  const canRetryPath = () => !base() && !busy()
  const search = createDirectorySearch({ sdk, home, base })
  const suggestionQuery = createMemo(() => ({ value: input(), root: root(), base: base(), home: home() }))
  const [suggestions, { refetch: retrySearch }] = createResource(suggestionQuery, async (query) => {
    const { value } = query
    const cleaned = cleanPickerInput(value)
    const typed = cleaned.replace(/\/+$/, "")
    const current = displayPickerPath(query.root, value, query.home).replace(/\/+$/, "")
    if (!cleaned || (query.root && typed === current)) return { query, items: [], failed: false }
    const { paths, failed } = await search(value)
    const directories = paths.map((absolute) => ({ absolute, type: "directory" as const }))
    const directoryResult = { query, items: directories.slice(0, 5), failed }
    if (!policy.includeFiles) return directoryResult
    const base = pickerRoot(cleaned) || query.base
    if (!base || query !== suggestionQuery()) return directoryResult
    const files = await sdk.api.file
      .find({
        location: { directory: base },
        query: pickerFileSearchQuery(base, value, query.home),
        type: "file",
        limit: 20,
      })
      .then((result) => result.data)
      .catch(() => [])
    const results = [
      ...directories,
      ...files.map((entry) => ({ absolute: absoluteTreePath(base, entry.path), type: "file" as const })),
    ]
    return {
      query,
      items: Array.from(new Map(results.map((result) => [result.absolute, result])).values()).slice(0, 8),
      failed,
    }
  })
  const currentSuggestions = createMemo(() => currentPickerSuggestions(suggestions(), suggestionQuery()))
  const searchFailed = () => {
    const value = suggestions.latest
    return value?.query === suggestionQuery() && value.failed
  }
  const canRetrySearch = () => !suggestions.loading && searchFailed()
  const canRetry = () => canRetryPath() || canRetrySearch()

  async function load(path: string, generation: number, eager = false) {
    const key = path.replace(/\/+$/, "")
    const absolute = absoluteTreePath(root(), key)
    const existing = listings.get(key)
    if (existing && !eager) loads.promote(`${generation}:${key}`)
    const request =
      existing ??
      loads.schedule(`${generation}:${key}`, eager ? "background" : "user", () => {
        if (!activeTreeNavigation(generation, navigation)) return Promise.resolve(undefined)
        return sdk.api.file
          .list({ location: { directory: absolute } })
          .then((result) =>
            result.data.map((entry) => ({
              name: getFilename(entry.path.replace(/[\\/]+$/, "")),
              type: entry.type,
            })),
          )
          .catch(() => undefined)
      })
    listings.set(key, request)
    const nodes = await request
    if (!activeTreeNavigation(generation, navigation)) return false
    if (!nodes) {
      if (listings.get(key) !== request) return false
      listings.delete(key)
      if (!key) setError(true)
      else if (branches.expanded.has(key)) setBranches("failed", (paths) => (paths.includes(key) ? paths : [...paths, key]))
      return false
    }
    if (!existing) tree?.batch(policy.entries(key, nodes).map((item) => ({ type: "add", path: item })))
    if (!eager && advanceTreePreload(advanced, key)) {
      for (const directory of preloadTreeDirectories(key, nodes)) void load(directory, generation, true)
    }
    return true
  }

  function loadBranch(path: string) {
    setBranches("failed", (paths) => paths.filter((failed) => failed !== path))
    void load(path, navigation)
  }

  function retryBranch(path: string) {
    if (!visibleBranchFailures().includes(path)) return
    const rows = tree?.getFileTreeContainer()?.shadowRoot?.querySelectorAll<HTMLButtonElement>(
      'button[role="treeitem"]:not([data-item-parked="true"])',
    )
    const row = Array.from(rows ?? []).find((item) => item.dataset.itemPath?.replace(/\/+$/, "") === path)
    if (row) row.focus({ preventScroll: true })
    else pathInput?.focus()
    loadBranch(path)
  }

  async function navigate(path: string, preserveInput = false) {
    const cleaned = cleanPickerInput(path)
    const from = base() || ""
    if (!from && !pickerRoot(cleaned)) return
    const value = policy.navigation(pickerAbsoluteInput(cleaned, home() || from, from))
    if (!value) return
    const token = ++navigation
    batch(() => {
      setLoading(true)
      setError(false)
      setSelected("")
      setBranches({ expanded: new Set(), failed: [] })
      if (!preserveInput) {
        setSuggestionsOpen(false)
        setInput(displayPickerPath(value, value, home()))
      }
      setActiveSuggestion(-1)
      setRoot(value)
    })
    listings.clear()
    advanced.clear()
    tree?.resetPaths([])
    const valid = await load("", token)
    if (!activeTreeNavigation(token, navigation)) return
    batch(() => {
      if (valid) setValidatedRoot(value)
      else if (validatedRoot() === value) setValidatedRoot("")
      setLoading(false)
    })
    // A path read may finish while the first explicit directory is still being checked.
    const discovered = start()
    if (!valid && !from && discovered) void navigate(discovered, !!input())
  }

  function complete() {
    const items = currentSuggestions()
    const match = items[activeSuggestion()] ?? items[0]
    if (!match) return
    const value = displayPickerPath(match.absolute, input(), home())
    setInput(match.type === "directory" && !value.endsWith("/") ? value + "/" : value)
    if (match.type === "file") selectSuggestedFile(match.absolute)
  }

  function selectSuggestedFile(absolute: string) {
    setSelected(pickerRelativePath(workspaceRoot, absolute) ?? "")
    setSuggestionsOpen(false)
    setActiveSuggestion(-1)
  }

  function chooseSuggestion(suggestion: { absolute: string; type: "file" | "directory" }) {
    if (suggestion.type === "directory") {
      void navigate(suggestion.absolute)
      return
    }
    setInput(displayPickerPath(suggestion.absolute, input(), home()))
    selectSuggestedFile(suggestion.absolute)
  }

  function moveSuggestion(delta: -1 | 1) {
    setSuggestionsOpen(true)
    setActiveSuggestion((current) => nextSuggestionIndex(current, delta, currentSuggestions().length))
  }

  function activeSuggestionValue() {
    const items = currentSuggestions()
    return items[activeSuggestion()] ?? items[0]
  }

  const keyActions: Partial<Record<string, () => void>> = {
    ArrowDown: () => moveSuggestion(1),
    ArrowUp: () => moveSuggestion(-1),
    Enter: () => {
      const suggestion = activeSuggestionValue()
      if (suggestion) chooseSuggestion(suggestion)
      if (!suggestion) void navigate(input())
    },
    Tab: complete,
  }

  function handleInputKey(event: KeyboardEvent) {
    const action = keyActions[event.key]
    if (!action) return
    if (event.key === "Tab" && (event.shiftKey || canRetry() || !suggestionsOpen() || currentSuggestions().length === 0)) return
    event.preventDefault()
    action()
  }

  function resolve() {
    const path = policy.result(root(), selected(), rootValid())
    if (!path) return
    props.onSelect(props.multiple ? [path] : path)
    dialog.close()
  }

  onMount(() => {
    const closeSuggestions = (event: PointerEvent) => {
      if (pathArea?.contains(event.target as Node)) return
      setSuggestionsOpen(false)
      setActiveSuggestion(-1)
    }
    document.addEventListener("pointerdown", closeSuggestions)
    onCleanup(() => document.removeEventListener("pointerdown", closeSuggestions))
    tree = new FileTree({
      paths: [],
      flattenEmptyDirectories: false,
      initialExpansion: "closed",
      stickyFolders: true,
      unsafeCSS: `
        button[data-type="item"] {
          background: transparent !important;
          box-shadow: none !important;
        }
        button[data-type="item"]:hover {
          background: var(--v2-overlay-simple-overlay-hover) !important;
        }
        button[data-type="item"]:focus-visible {
          outline: none !important;
          box-shadow: none !important;
        }
        [data-file-tree-virtualized-scroll] {
          overscroll-behavior: contain;
          scrollbar-width: thin;
        }
      `,
      onExpansionChange(change) {
        const path = change.path.replace(/\/+$/, "")
        setBranches("expanded", (current) => {
          const next = new Set(current)
          if (change.expanded) next.add(path)
          else next.delete(path)
          return next
        })
        if (change.expanded) loadBranch(path)
      },
      onSelectionChange(paths) {
        const path = paths.at(-1)
        setSelected(path ? (policy.selection(root(), path) ?? "") : "")
      },
    })
    if (!container) return
    tree.render({ containerWrapper: container })
    tree.getFileTreeContainer()?.classList.add("directory-picker-v2-tree")
  })

  createEffect(
    on(start, (path) => {
      if (!path || validatedRoot() || loading()) return
      void navigate(path, !!input())
    }),
  )

  onCleanup(() => {
    navigation++
    tree?.cleanUp()
  })

  return (
    <Dialog size="large" class="directory-picker-v2">
      <DialogHeader>
        <DialogTitle>{props.title ?? language.t("command.project.open")}</DialogTitle>
      </DialogHeader>
      <DividerV2 />
      <DialogBody class="directory-picker-v2-body pt-4!">
        <div class="directory-picker-v2-path" ref={pathArea}>
          <TextInputV2
            ref={(node) => (pathInput = node)}
            value={input()}
            autofocus
            autocomplete="off"
            spellcheck={false}
            class="!w-full"
            onInput={(event) => {
              setInput(cleanPickerInput(event.currentTarget.value))
              setSelected("")
              setSuggestionsOpen(true)
              setActiveSuggestion(-1)
            }}
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={suggestionsOpen()}
            aria-controls="directory-picker-v2-suggestions"
            aria-activedescendant={
              activeSuggestion() >= 0 ? `directory-picker-v2-suggestion-${activeSuggestion()}` : undefined
            }
            onKeyDown={handleInputKey}
          />
          <div class="directory-picker-v2-actions">
            <ButtonV2 size="small" variant="ghost" onClick={() => void navigate(home())}>
              ~
            </ButtonV2>
            <ButtonV2 size="small" variant="ghost" onClick={() => void navigate(pickerRoot(root()) || root())}>
              {language.t("dialog.directory.root")}
            </ButtonV2>
            <ButtonV2 size="small" variant="ghost" onClick={() => void navigate(pickerParent(root()))}>
              {language.t("dialog.directory.parent")}
            </ButtonV2>
          </div>
          <Show when={suggestionsOpen() && currentSuggestions().length > 0}>
            <div id="directory-picker-v2-suggestions" role="listbox" class="directory-picker-v2-suggestions">
              <For each={currentSuggestions()}>
                {(suggestion, index) => (
                  <button
                    id={`directory-picker-v2-suggestion-${index()}`}
                    role="option"
                    aria-selected={index() === activeSuggestion()}
                    data-active={index() === activeSuggestion() ? "" : undefined}
                    onPointerMove={() => setActiveSuggestion(index())}
                    onClick={() => chooseSuggestion(suggestion)}
                  >
                    {displayPickerPath(suggestion.absolute, input(), home())}
                    {suggestion.type === "directory" ? "/" : ""}
                  </button>
                )}
              </For>
            </div>
          </Show>
        </div>
        <div
          class="directory-picker-v2-browser"
          ref={container}
          onWheel={(event) => {
            const scroller = tree
              ?.getFileTreeContainer()
              ?.shadowRoot?.querySelector<HTMLElement>("[data-file-tree-virtualized-scroll]")
            if (!scroller) return
            const next = nextTreeScrollTop(
              scroller.scrollTop,
              event.deltaY,
              scroller.scrollHeight,
              scroller.clientHeight,
            )
            if (next === scroller.scrollTop) return
            event.preventDefault()
            scroller.scrollTop = next
            scroller.dispatchEvent(new Event("scroll"))
          }}
        >
          <Show when={busy()}>
            <div class="directory-picker-v2-state" role="status">{language.t("common.loading")}</div>
          </Show>
          <Show when={!busy() && (error() || canRetryPath())}>
            <div class="directory-picker-v2-state" role="status">{language.t("dialog.directory.readError")}</div>
          </Show>
        </div>
        <Show when={visibleBranchFailures().length > 0}>
          <div class="flex max-h-24 shrink-0 flex-col gap-1 overflow-auto">
            <For each={visibleBranchFailures()}>
              {(path) => (
                <div class="flex shrink-0 items-center gap-2">
                  <div class="directory-picker-v2-selection min-w-0 grow" role="status">
                    <div>{language.t("dialog.directory.readError")}</div>
                    <div class="truncate" title={path}>{path}</div>
                  </div>
                  <ButtonV2
                    variant="neutral"
                    size="small"
                    aria-label={`${language.t("dialog.directory.retry")} ${path}`}
                    onClick={() => retryBranch(path)}
                  >
                    {language.t("dialog.directory.retry")}
                  </ButtonV2>
                </div>
              )}
            </For>
          </div>
        </Show>
        <div class="directory-picker-v2-selection">{policy.result(root(), selected(), rootValid())}</div>
        <Show when={searchFailed()}>
          <div class="directory-picker-v2-selection" role="status">{language.t("dialog.directory.searchError")}</div>
        </Show>
      </DialogBody>
      <DialogFooter>
        <Show when={canRetry()}>
          <ButtonV2
            variant="neutral"
            onClick={() => {
              pathInput?.focus()
              setSuggestionsOpen(!!input())
              if (canRetrySearch()) void retrySearch()
              else if (canRetryPath()) void retryPath()
            }}
          >
            {language.t("dialog.directory.retry")}
          </ButtonV2>
        </Show>
        <ButtonV2 variant="neutral" onClick={() => dialog.close()}>
          {language.t("common.cancel")}
        </ButtonV2>
        <ButtonV2 variant="contrast" disabled={!policy.result(root(), selected(), rootValid())} onClick={resolve}>
          {action[policy.action]}
        </ButtonV2>
      </DialogFooter>
    </Dialog>
  )
}
