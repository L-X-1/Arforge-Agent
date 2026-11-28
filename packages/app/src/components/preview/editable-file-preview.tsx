import { useLocation } from "@solidjs/router"
import { createMemo, createSignal, ErrorBoundary, lazy, onCleanup, onMount, Show, Suspense } from "solid-js"
import { Icon } from "@arforge-ai/ui/icon"
import { useSDK } from "@/context/sdk"
import { useServerSDK } from "@/context/server-sdk"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { textDraftKey, textDrafts } from "./text-document-draft"
import { FilePreview } from "./file-preview"
import { previewRegistry } from "./registry"
import "./text-document-editor.css"
import "./file-preview-polish.css"
import { PreviewLoading } from "./preview-loading"
import { prepareEditorReload, takeEditorReload } from "./editor-reload-handoff"

class EditorModuleLoadFailure extends Error {}

const TextDocumentEditor = lazy(async () => {
  try {
    return await import("./text-document-editor")
  } catch (cause) {
    throw new EditorModuleLoadFailure("Could not load the file editor", { cause })
  }
})

export function EditableFilePreview(props: Parameters<typeof FilePreview>[0]) {
  const sdk = useSDK()
  const server = useServerSDK()
  const language = useLanguage()
  const platform = usePlatform()
  const location = useLocation()
  const route = () => location.pathname + location.search + location.hash
  const persistenceScope = platform.persistenceScope
  const identity = createMemo(() => textDraftKey(server().scope, sdk().directory, props.path, persistenceScope))
  const documentCanvas = createMemo(() => {
    const kind = previewRegistry.resolve(props.path, props.state?.content).kind
    return kind === "pdf" || kind === "office"
  })
  const chinese = () => language.locale().startsWith("zh")
  const t = (zh: string, en: string) => (chinese() ? zh : en)
  const canEdit = () => {
    const content = props.state?.content
    return (
      props.state?.loaded &&
      !props.state.missing &&
      content?.type === "text" &&
      content.content.length <= 500_000 &&
      !/\.(?:pdf|docx?|xlsx?|pptx?|odt|ods|odp)$/i.test(props.path)
    )
  }

  return (
    <Show when={identity()} keyed>
      {(draftKey) => {
        const [editing, setEditing] = createSignal(false)
        const [reloading, setReloading] = createSignal(false)
        const [reloadError, setReloadError] = createSignal("")
        const directory = sdk().directory
        const filePath = props.path
        const scope = server().scope
        const api = server().operationsApi.textDocuments
        const canRecover = createMemo(() => !canEdit() && textDrafts.hasRecoverableDraft(draftKey, filePath))
        let active = true
        onCleanup(() => { active = false })
        onMount(() => {
          if (takeEditorReload({ route: route(), fileIdentity: draftKey })) setEditing(true)
        })
        const canReload = platform.platform === "web" || !!platform.reloadView
        const refreshFilePreview = async () => {
          await props.onRetry()
          const error = props.state?.error
          if (active && error) throw new Error(error)
        }
        const reloadEditor = async () => {
          if (reloading()) return
          const source = { route: route(), fileIdentity: draftKey }
          const current = () => active && editing() && route() === source.route && identity() === source.fileIdentity
          let undo: (() => void) | undefined
          const prepare = () => {
            if (!current()) return undefined
            if (textDrafts.hasUnsaved()) throw new Error(t(
              "请先保存或放弃未保存的文件编辑，再重新加载编辑器。",
              "Save or discard your unsaved file edits before reloading the editor.",
            ))
            undo = prepareEditorReload(source)
            return source.route
          }
          setReloading(true)
          setReloadError("")
          try {
            if (platform.platform === "web") {
              if (prepare()) await platform.restart()
            } else await platform.reloadView?.(prepare)
          } catch (error) {
            try { undo?.() } catch {}
            if (current()) setReloadError(error instanceof Error ? error.message : t("无法重新加载编辑器。", "Could not reload the editor."))
          } finally {
            if (active) setReloading(false)
          }
        }
        return (
          <section data-component="editable-file-preview" data-document-canvas={documentCanvas() || undefined}>
            <Show
              when={editing()}
              fallback={
                <>
                  <Show when={canEdit() || canRecover()}>
                    <div data-slot="text-edit-entry">
                      <button type="button" onClick={() => setEditing(true)}>
                        <Icon name="edit" size="small" />
                        {canRecover() ? t("恢复未保存草稿", "Restore unsaved draft") : t("编辑文件", "Edit file")}
                      </button>
                    </div>
                  </Show>
                  <FilePreview {...props} sourceKey={draftKey} />
                </>
              }
            >
              <ErrorBoundary
                fallback={(error) => (
                  <div role="alert">
                    <p>{error instanceof EditorModuleLoadFailure
                      ? t("文件编辑器加载失败。", "Could not load the file editor.")
                      : String(error)}</p>
                    <Show when={reloadError()}><p>{reloadError()}</p></Show>
                    <div class="flex flex-wrap gap-3">
                      <Show when={canReload && error instanceof EditorModuleLoadFailure}>
                        <button type="button" disabled={reloading()} onClick={() => void reloadEditor()}>
                          {t("重新加载并打开编辑器", "Reload and reopen editor")}
                        </button>
                      </Show>
                      <button type="button" onClick={() => {
                        setReloadError("")
                        setEditing(false)
                      }}>
                        {t("返回预览", "Back to preview")}
                      </button>
                    </div>
                  </div>
                )}
              >
                <Suspense
                  fallback={<PreviewLoading kind="text" label={t("正在加载编辑器…", "Loading editor...")} />}
                >
                  <TextDocumentEditor
                    path={filePath}
                    directory={directory}
                    scope={scope}
                    persistenceScope={persistenceScope}
                    api={api}
                    chinese={chinese()}
                    refreshPreview={refreshFilePreview}
                    onClose={() => setEditing(false)}
                  />
                </Suspense>
              </ErrorBoundary>
            </Show>
          </section>
        )
      }}
    </Show>
  )
}
