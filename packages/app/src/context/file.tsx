import { batch, createEffect, createMemo, onCleanup } from "solid-js"
import { createStore, produce, reconcile } from "solid-js/store"
import { createSimpleContext } from "@arforge-ai/ui/context"
import { showToast } from "@/utils/toast"
import { useParams } from "@solidjs/router"
import { base64Encode } from "@arforge-ai/core/util/encode"
import { getFilename } from "@arforge-ai/core/util/path"
import { useSDK } from "./sdk"
import { useSync } from "./sync"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { createPathHelpers } from "./file/path"
import {
  approxBytes,
  evictContentLru,
  getFileContentBytesTotal,
  getFileContentEntryCount,
  hasFileContent,
  removeFileContentBytes,
  resetFileContentLru,
  setFileContentBytes,
  touchFileContent,
} from "./file/content-cache"
import { createFileViewCache } from "./file/view-cache"
import { useServerSDK } from "./server-sdk"
import { SessionRouteKey, SessionStateKey } from "@/utils/server-scope"
import { createFileTreeStore } from "./file/tree-store"
import { createFileReadRequests } from "./file/read-requests"
import { invalidateFromWatcher } from "./file/watcher"
import {
  selectionFromLines,
  type FileState,
  type FileSelection,
  type FileViewState,
  type FilePreviewMode,
  type SelectedLineRange,
} from "./file/types"

export type { FileSelection, SelectedLineRange, FileViewState, FileState }
export { selectionFromLines }
export {
  evictContentLru,
  getFileContentBytesTotal,
  getFileContentEntryCount,
  removeFileContentBytes,
  resetFileContentLru,
  setFileContentBytes,
  touchFileContent,
}

type FileSearchOptions = { limit?: number; signal?: AbortSignal; throwOnError?: boolean }

function errorMessage(error: unknown, fallback: string) {
  if (error instanceof Error && error.message) return error.message
  if (typeof error === "string" && error) return error
  return fallback
}

export const { use: useFile, provider: FileProvider } = createSimpleContext({
  name: "File",
  gate: false,
  init: () => {
    const sdk = useSDK()
    useSync()
    const params = useParams()
    const serverSDK = useServerSDK()
    const language = useLanguage()
    const layout = useLayout()

    const scope = createMemo(() => sdk().directory)
    const path = createPathHelpers(scope)
    const tabs = layout.tabs(() =>
      SessionStateKey.from(serverSDK().scope, SessionRouteKey.fromRoute(base64Encode(sdk().directory), params.id)),
    )

    const inflight = createFileReadRequests()
    let generation = 0
    let disposed = false
    const [store, setStore] = createStore<{
      file: Record<string, FileState>
    }>({
      file: {},
    })

    const tree = createFileTreeStore({
      scope,
      normalizeDir: path.normalizeDir,
      list: (dir) =>
        sdk()
          .client.file.list({ path: dir })
          .then((x) => x.data ?? []),
      onError: (message) => {
        showToast({
          variant: "error",
          title: language.t("toast.file.listFailed.title"),
          description: message,
        })
      },
    })

    const evictContent = (keep?: Set<string>) => {
      evictContentLru(keep, (target) => {
        if (!store.file[target]) return
        setStore(
          "file",
          target,
          produce((draft) => {
            draft.content = undefined
            draft.loaded = false
          }),
        )
      })
    }

    createEffect(() => {
      scope()
      generation++
      inflight.clear()
      resetFileContentLru()
      batch(() => {
        setStore("file", reconcile({}))
        tree.reset()
      })
    })

    const viewCache = createFileViewCache(serverSDK().scope)
    const view = createMemo(() => viewCache.load(scope(), params.id))

    const ensure = (file: string) => {
      if (!file) return
      if (store.file[file]) return
      setStore("file", file, { path: file, name: getFilename(file) })
    }

    const setLoading = (file: string) => {
      setStore(
        "file",
        file,
        produce((draft) => {
          draft.loading = true
          draft.error = undefined
        }),
      )
    }

    const setLoaded = (file: string, content: FileState["content"]) => {
      setStore(
        "file",
        file,
        produce((draft) => {
          draft.loaded = true
          draft.loading = false
          draft.missing = undefined
          draft.content = content
        }),
      )
    }

    const setLoadError = (file: string, message: string, reason?: "missing") => {
      setStore(
        "file",
        file,
        produce((draft) => {
          draft.loading = false
          draft.error = message
          if (reason === "missing") draft.missing = true
        }),
      )
      showToast({
        variant: "error",
        title: language.t("toast.file.loadFailed.title"),
        description: message,
      })
    }

    const load = (input: string, options?: { force?: boolean; invalidate?: boolean }): Promise<void> => {
      if (disposed) return Promise.resolve()
      const file = path.normalize(input)
      if (!file) return Promise.resolve()

      const directory = scope()
      const requestGeneration = generation
      const currentRequest = () => !disposed && generation === requestGeneration && scope() === directory
      const key = `${directory}\n${file}`
      ensure(file)

      const current = store.file[file]
      if (!options?.force && !options?.invalidate && current?.loaded) return Promise.resolve()

      const pending = inflight.join(key, options?.invalidate === true)
      if (pending) return pending

      setLoading(file)

      return inflight.start(
        key,
        currentRequest,
        (canPublish) =>
          sdk()
            .client.file.read({ path: file })
            .then((x) => {
              if (!canPublish()) return
              const content = x.data
              if (content?.missing) {
                setLoadError(file, language.t("toast.file.loadFailed.missing"), "missing")
                return
              }
              setLoaded(file, content)

              if (!content) return
              touchFileContent(file, approxBytes(content))
              evictContent(new Set([file]))
            })
            .catch((e) => {
              if (!canPublish()) return
              setLoadError(file, errorMessage(e, language.t("error.chain.unknown")))
            }),
        () => load(file, { force: true }),
      )
    }

    const searchEntries = (query: string, type: "file" | "directory" | undefined, options?: FileSearchOptions) =>
      serverSDK()
        .api.file.find(
          {
            location: { directory: sdk().directory },
            query,
            ...(type === undefined ? {} : { type }),
            limit: options?.limit,
          },
          { signal: options?.signal },
        )
        .then(
          (x) => x.data.map((entry) => ({ ...entry, path: path.normalize(entry.path) })),
          (error) => {
            if (options?.signal?.aborted || options?.throwOnError) throw error
            return []
          },
        )

    const search = (...args: Parameters<typeof searchEntries>) =>
      searchEntries(...args).then((entries) => entries.map((entry) => entry.path))

    const stop = sdk().event.listen((e) => {
      invalidateFromWatcher(e.details, {
        normalize: path.normalize,
        hasFile: (file) => Boolean(store.file[file]),
        isOpen: (file) => tabs.all().some((tab) => path.pathFromTab(tab) === file),
        loadFile: (file) => {
          void load(file, { invalidate: true })
        },
        node: tree.node,
        isDirObserved: (dir) => tree.isLoaded(dir) || !!tree.dirState(dir)?.loading,
        retireDir: tree.retireDir,
        refreshDir: (dir) => {
          void tree.listDir(dir, { invalidate: true })
        },
      })
    })

    const get = (input: string) => {
      const file = path.normalize(input)
      const state = store.file[file]
      const content = state?.content
      if (!content) return state
      if (hasFileContent(file)) {
        touchFileContent(file)
        return state
      }
      touchFileContent(file, approxBytes(content))
      return state
    }

    function withPath(input: string, action: (file: string) => unknown) {
      return action(path.normalize(input))
    }
    const scrollTop = (input: string) => withPath(input, (file) => view().scrollTop(file))
    const scrollLeft = (input: string) => withPath(input, (file) => view().scrollLeft(file))
    const selectedLines = (input: string) => withPath(input, (file) => view().selectedLines(file))
    const previewMode = (input: string) => view().previewMode(path.normalize(input))
    const setPreviewMode = (input: string, mode: FilePreviewMode) => view().setPreviewMode(path.normalize(input), mode)
    const setScrollTop = (input: string, top: number) => withPath(input, (file) => view().setScrollTop(file, top))
    const setScrollLeft = (input: string, left: number) => withPath(input, (file) => view().setScrollLeft(file, left))
    const setSelectedLines = (input: string, range: SelectedLineRange | null) =>
      withPath(input, (file) => view().setSelectedLines(file, range))

    onCleanup(() => {
      disposed = true
      generation++
      inflight.clear()
      stop()
      viewCache.clear()
    })

    return {
      ready: () => view().ready(),
      normalize: path.normalize,
      tab: path.tab,
      pathFromTab: path.pathFromTab,
      tree: {
        list: tree.listDir,
        refresh: (input: string) => tree.listDir(input, { force: true }),
        state: tree.dirState,
        children: tree.children,
        expand: tree.expandDir,
        collapse: tree.collapseDir,
        toggle(input: string) {
          if (tree.dirState(input)?.expanded) {
            tree.collapseDir(input)
            return
          }
          tree.expandDir(input)
        },
      },
      get,
      load,
      scrollTop,
      scrollLeft,
      setScrollTop,
      setScrollLeft,
      selectedLines,
      previewMode,
      setPreviewMode,
      setSelectedLines,
      searchFiles: (query: string, options?: FileSearchOptions) => search(query, "file", options),
      searchFilesAndDirectories: (query: string) => search(query, undefined),
      searchFileAndDirectoryEntries: (query: string, options?: FileSearchOptions) =>
        searchEntries(query, undefined, options),
    }
  },
})
