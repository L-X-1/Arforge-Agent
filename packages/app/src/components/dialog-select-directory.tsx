import { useDialog } from "@arforge-ai/ui/context/dialog"
import { Button } from "@arforge-ai/ui/button"
import { Dialog } from "@arforge-ai/ui/dialog"
import { FileIcon } from "@arforge-ai/ui/file-icon"
import { List } from "@arforge-ai/ui/list"
import type { ListRef } from "@arforge-ai/ui/list"
import { getDirectory, getFilename } from "@arforge-ai/core/util/path"
import { createMemo, createResource, createSignal, Show } from "solid-js"
import { useLanguage } from "@/context/language"
import { ServerConnection } from "@/context/server"
import { useGlobal } from "@/context/global"
import {
  cleanPickerInput,
  createDirectorySearch,
  directoryPickerSearchText,
  displayPickerPath,
  pickerRoot,
} from "./directory-picker-domain"

interface DialogSelectDirectoryProps {
  title?: string
  multiple?: boolean
  onSelect: (result: string | string[] | null) => void
  server: ServerConnection.Any
}

type Row = {
  absolute: string
  search: string
  group: "recent" | "folders"
}

function toRow(absolute: string, home: string, group: Row["group"]): Row {
  const full = displayPickerPath(absolute, "", "")
  const search = directoryPickerSearchText(full, home)
  return { absolute: full, search, group }
}

function uniqueRows(rows: Row[]) {
  const seen = new Set<string>()
  return rows.filter((row) => {
    if (seen.has(row.absolute)) return false
    seen.add(row.absolute)
    return true
  })
}

export function DialogSelectDirectory(props: DialogSelectDirectoryProps) {
  const global = useGlobal()
  const { sync, sdk, ...serverCtx } = global.ensureServerCtx(props.server)
  const dialog = useDialog()
  const language = useLanguage()

  const [filter, setFilter] = createSignal("")
  let list: ListRef | undefined

  const missingBase = createMemo(() => !(sync.data.path.home || sync.data.path.directory))
  const [fallbackPath, { refetch: retryPath }] = createResource(
    () => (missingBase() ? true : undefined),
    async () => {
      return sdk.api.path.get().catch(() => undefined)
    },
    { initialValue: undefined },
  )

  const home = createMemo(() => sync.data.path.home || fallbackPath()?.home || "")
  const start = createMemo(
    () => sync.data.path.home || sync.data.path.directory || fallbackPath()?.home || fallbackPath()?.directory,
  )
  const needsBase = () => !start() && !pickerRoot(filter())
  const canRetryPath = () => needsBase() && !fallbackPath.loading
  const directories = createDirectorySearch({
    sdk,
    home,
    base: start,
  })
  const searchQuery = createMemo(() => ({ value: filter(), base: start(), home: home() }))
  const [results, { refetch: retrySearch }] = createResource(searchQuery, async (query) => ({
    query,
    ...(await directories(query.value)),
  }))
  const currentResult = createMemo(() => {
    const value = results.latest
    return value?.query === searchQuery() ? value : undefined
  })
  const canRetrySearch = () => !needsBase() && !results.loading && currentResult()?.failed === true
  const canRetry = () => canRetryPath() || canRetrySearch()
  const emptyMessage = () => {
    if (needsBase()) return language.t(fallbackPath.loading ? "common.loading" : "dialog.directory.readError")
    if (results.loading) return language.t("common.loading")
    if (canRetrySearch()) return language.t("dialog.directory.searchError")
    return language.t("dialog.directory.empty")
  }

  const recentProjects = createMemo(() => {
    const projects = serverCtx.projects.list()
    const byProject = new Map<string, number>()

    for (const project of projects) {
      let at = 0
      const dirs = [project.worktree, ...(project.sandboxes ?? [])]
      for (const directory of dirs) {
        const sessions = sync.child(directory, { bootstrap: false })[0].session
        for (const session of sessions) {
          if (session.time.archived) continue
          const updated = session.time.updated ?? session.time.created
          if (updated > at) at = updated
        }
      }
      byProject.set(project.worktree, at)
    }

    return projects
      .map((project, index) => ({ project, at: byProject.get(project.worktree) ?? 0, index }))
      .sort((a, b) => b.at - a.at || a.index - b.index)
      .slice(0, 5)
      .map(({ project }) => {
        const row = toRow(project.worktree, home(), "recent")
        const name = project.name || getFilename(project.worktree)
        return {
          ...row,
          search: `${row.search}\n${name}`,
        }
      })
  })

  const items = createMemo(() => {
    const directoryRows = (currentResult()?.paths ?? []).map((absolute) => toRow(absolute, home(), "folders"))
    return uniqueRows([...recentProjects(), ...directoryRows])
  })

  function resolve(absolute: string) {
    props.onSelect(props.multiple ? [absolute] : absolute)
    dialog.close()
  }

  return (
    <Dialog title={props.title ?? language.t("command.project.open")}>
      <List
        class="px-3"
        search={{
          placeholder: language.t("dialog.directory.search.placeholder"),
          autofocus: true,
          action: (
            <Show when={canRetry()}>
              <Button
                size="small"
                variant="ghost"
                onClick={(event: MouseEvent & { currentTarget: HTMLButtonElement }) => {
                  event.currentTarget.parentElement?.querySelector("input")?.focus()
                  if (canRetryPath()) void retryPath()
                  else if (canRetrySearch()) void retrySearch()
                }}
              >
                {language.t("dialog.directory.retry")}
              </Button>
            </Show>
          ),
        }}
        emptyMessage={emptyMessage()}
        loadingMessage={language.t("common.loading")}
        items={items()}
        key={(x) => x.absolute}
        filterKeys={["search"]}
        groupBy={(item) => item.group}
        sortGroupsBy={(a, b) => {
          if (a.category === b.category) return 0
          return a.category === "recent" ? -1 : 1
        }}
        groupHeader={(group) =>
          group.category === "recent" ? language.t("home.recentProjects") : language.t("command.project.open")
        }
        ref={(r) => (list = r)}
        onFilter={(value) => setFilter(cleanPickerInput(value))}
        onKeyEvent={(e, item) => {
          if (e.key !== "Tab") return
          if (e.shiftKey) return
          if (canRetry()) return
          if (!item) return

          e.preventDefault()
          e.stopPropagation()

          const value = displayPickerPath(item.absolute, filter(), home())
          list?.setFilter(value.endsWith("/") ? value : value + "/")
        }}
        onSelect={(path) => {
          if (!path) return
          resolve(path.absolute)
        }}
      >
        {(item) => {
          const path = displayPickerPath(item.absolute, filter(), home())
          if (path === "~") {
            return (
              <div class="w-full flex items-center justify-between rounded-md">
                <div class="flex items-center gap-x-3 grow min-w-0">
                  <FileIcon node={{ path: item.absolute, type: "directory" }} class="shrink-0 size-4" />
                  <div class="flex items-center text-14-regular min-w-0">
                    <span class="text-text-strong whitespace-nowrap">~</span>
                    <span class="text-text-weak whitespace-nowrap">/</span>
                  </div>
                </div>
              </div>
            )
          }
          return (
            <div class="w-full flex items-center justify-between rounded-md">
              <div class="flex items-center gap-x-3 grow min-w-0">
                <FileIcon node={{ path: item.absolute, type: "directory" }} class="shrink-0 size-4" />
                <div class="flex items-center text-14-regular min-w-0">
                  <span class="text-text-weak whitespace-nowrap overflow-hidden overflow-ellipsis truncate min-w-0">
                    {getDirectory(path)}
                  </span>
                  <span class="text-text-strong whitespace-nowrap">{getFilename(path)}</span>
                  <span class="text-text-weak whitespace-nowrap">/</span>
                </div>
              </div>
            </div>
          )
        }}
      </List>
    </Dialog>
  )
}
