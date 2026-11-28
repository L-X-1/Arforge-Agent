import { basicSetup, EditorView } from "codemirror"
import { markdown } from "@codemirror/lang-markdown"
import { createEffect, createSignal, ErrorBoundary, lazy, onCleanup, onMount, Show, Suspense } from "solid-js"
import { createStore } from "solid-js/store"
import { createPanelFocusReturn } from "@/pages/session/panel-focus-return"
import { Dynamic } from "solid-js/web"
import { useFileComponent } from "@arforge-ai/ui/context/file"
import { TextDocument } from "@arforge-ai/schema/text-document"
import { TextDocumentRequestError, TextDocumentSaveUnconfirmedError, type TextDocumentApi } from "@/utils/text-document-api"
import {
  acknowledgeSave,
  isDirty,
  textDraftKey,
  textDrafts,
  type TextDraft,
  type TextSaveAttempt,
} from "./text-document-draft"
import { isHtmlDocument } from "./html-preview-policy"
import "./html-preview.css"
import "./file-preview-polish.css"
import { PreviewLoading } from "./preview-loading"

const HtmlPreview = lazy(() => import("./html-preview").then((module) => ({ default: module.HtmlPreview })))
const MarkdownPreview = lazy(() => import("./markdown-preview").then((module) => ({ default: module.MarkdownPreview })))

function ModificationPreview(props: {
  path: string
  directory: string
  version: string
  before: string
  after: string
  chinese: boolean
}) {
  const File = useFileComponent()
  return (
    <section
      data-slot="text-editor-change-preview"
      role="region"
      aria-label={props.chinese ? "修改预览" : "Modification preview"}
    >
      <p data-slot="text-editor-change-scope" title={props.version}>
        {props.chinese ? "保存前基线与当前草稿" : "Before-save baseline and current draft"} · {props.directory}/
        {props.path} · {props.version.slice(0, 12)}
      </p>
      <ErrorBoundary
        fallback={(error) => (
          <div role="alert">
            <p>{String(error)}</p>
            <pre>{props.before}</pre>
            <pre>{props.after}</pre>
          </div>
        )}
      >
        <div data-slot="text-editor-change-scroll" data-scrollable tabIndex={0}>
          <Dynamic
            component={File}
            mode="diff"
            diffStyle="unified"
            media={{ mode: "off" }}
            before={{ name: props.path, contents: props.before }}
            after={{ name: props.path, contents: props.after }}
          />
        </div>
      </ErrorBoundary>
    </section>
  )
}

function CodeEditor(props: { text: string; path: string; onChange: (text: string) => void }) {
  let host!: HTMLDivElement
  let view: EditorView | undefined
  onMount(() => {
    view = new EditorView({
      parent: host,
      doc: props.text,
      extensions: [
        basicSetup,
        ...(/\.(?:md|markdown)$/i.test(props.path) ? [markdown()] : []),
        EditorView.lineWrapping,
        EditorView.contentAttributes.of({ "aria-label": props.path, spellcheck: "false" }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) props.onChange(update.state.doc.toString())
        }),
        EditorView.theme({
          "&": { height: "100%", color: "var(--text-base)", backgroundColor: "var(--background-base)" },
          ".cm-scroller": { overflow: "auto", fontFamily: "var(--font-family-mono, monospace)" },
          ".cm-content": { minHeight: "240px", caretColor: "var(--text-strong)" },
          ".cm-gutters": { color: "var(--text-weak)", backgroundColor: "var(--background-weak)", border: "none" },
          ".cm-activeLine, .cm-activeLineGutter": { backgroundColor: "var(--surface-base-hover)" },
          "&.cm-focused": { outline: "none" },
        }),
      ],
    })
    const document = host.ownerDocument
    const active = document.activeElement
    if (!active || active === document.body || active === document.documentElement) view.focus()
  })
  createEffect(() => {
    const text = props.text
    if (!view || view.state.doc.toString() === text) return
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } })
  })
  onCleanup(() => view?.destroy())
  return <div data-slot="text-editor-code" ref={host} />
}

export default function TextDocumentEditor(props: {
  path: string
  directory: string
  scope: string
  persistenceScope?: string
  api: TextDocumentApi
  chinese: boolean
  refreshPreview: () => Promise<void>
  onClose: () => void
}) {
  const key = textDraftKey(props.scope, props.directory, props.path, props.persistenceScope)
  const [draft, setDraft] = createSignal<TextDraft>()
  const [loading, setLoading] = createSignal(true)
  const pendingSave = () => textDrafts.saveAttempt(key)
  const saveStatus = () => pendingSave()?.status
  const saving = () => saveStatus() === "saving" || saveStatus() === "checking"
  const [readError, setReadError] = createSignal("")
  const [error, setError] = createSignal("")
  const [warning, setWarning] = createSignal("")
  const [previewRefreshError, setPreviewRefreshError] = createSignal("")
  const [refreshingPreview, setRefreshingPreview] = createSignal(false)
  const [conflict, setConflict] = createSignal(false)
  const [restored, setRestored] = createSignal(false)
  const [saved, setSaved] = createSignal(false)
  const [confirm, setConfirm] = createSignal<"close" | "reload">()
  const [revision, setRevision] = createSignal(0)
  const [display, setDisplay] = createStore({ livePreview: true, changes: false })
  const [comparison, setComparison] = createStore({ disk: undefined as TextDocument.Info | undefined })
  const supportsPreview = () => isHtmlDocument(props.path) || /\.(?:md|markdown)$/i.test(props.path)
  let timer: ReturnType<typeof setTimeout> | undefined
  let alive = true
  let closeAfterSave: symbol | undefined
  let confirmation: HTMLDivElement | undefined
  let cancelConfirmation: HTMLButtonElement | undefined
  createPanelFocusReturn({
    opened: () => !!confirm(),
    readOpened: () => !alive || !!confirm(),
    source: () => props.scope,
    scope: () => JSON.stringify([props.directory, props.path]),
    region: () => confirmation,
  })
  createEffect(() => {
    if (!confirm()) return
    const source = props.scope
    const path = props.path
    queueMicrotask(() => {
      if (!alive || !confirm() || source !== props.scope || path !== props.path) return
      cancelConfirmation?.focus({ preventScroll: true })
    })
  })
  const t = (zh: string, en: string) => (props.chinese ? zh : en)
  const dirty = () => isDirty(draft()) || (!!draft() && !!pendingSave())
  const tooLarge = () => (draft()?.text.length ?? 0) > TextDocument.MAX_TEXT_LENGTH
  const saveDisabled = () => loading() || !!pendingSave() || refreshingPreview() || conflict() || tooLarge()

  createEffect(() => {
    const acknowledgement = textDrafts.saveAcknowledgement(key)
    const current = draft()
    if (
      !acknowledgement ||
      !current ||
      current.base.version !== acknowledgement.baseVersion ||
      current.base.version === acknowledgement.saved.version
    )
      return
    // A reopened editor keeps its own current buffer, while adopting the acknowledged base.
    setDraft(acknowledgeSave(current, acknowledgement.saved))
    // The earlier comparison may have read the very save whose receipt just arrived.
    if (comparison.disk?.version === acknowledgement.saved.version) {
      setConflict(false)
      setComparison("disk", undefined)
    }
  })

  const persist = () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    try {
      textDrafts.flush(key)
      if (alive) setWarning("")
    } catch (cause) {
      if (alive)
        setWarning(
          `${t("草稿仅保留在内存中，请勿退出：", "Draft retained in memory only; do not exit: ")}${String(cause)}`,
        )
    }
  }

  const remember = (value: TextDraft, immediately = false) => {
    textDrafts.remember(key, isDirty(value) || pendingSave() ? value : null)
    if (timer !== undefined) clearTimeout(timer)
    if (immediately) persist()
    else timer = setTimeout(persist, 200)
  }

  const load = async (discard = false) => {
    setLoading(true)
    setReadError("")
    setError("")
    try {
      const current = await props.api.read({ directory: props.directory, path: props.path })
      if (!alive) return
      const pending = pendingSave()
      if (!discard && pending?.status === "unconfirmed") {
        await settleSaveCheck(pending, current)
        return
      }
      const existing = discard ? undefined : draft()
      const next: TextDraft =
        existing && existing.text !== current.text ? existing : { format: 1, base: current, text: current.text }
      setDraft(next)
      setConflict(next.base.version !== current.version)
      setComparison("disk", next.base.version !== current.version ? current : undefined)
      setSaved(false)
      setRevision((value) => value + 1)
      remember(next, true)
    } catch (cause) {
      if (alive) setReadError(String(cause))
    } finally {
      if (alive) setLoading(false)
    }
  }

  onMount(() => {
    try {
      const recovered = textDrafts.restore(key)
      if (recovered && recovered.base.path === props.path) {
        setDraft(recovered)
        setRestored(true)
      }
    } catch (cause) {
      setWarning(`${t("无法恢复本地草稿：", "Could not restore the local draft: ")}${String(cause)}`)
    }
    void load()
  })

  const refreshPreview = async () => {
    if (refreshingPreview()) return
    setRefreshingPreview(true)
    try {
      await props.refreshPreview()
      if (alive) setPreviewRefreshError("")
    } catch (cause) {
      if (alive) setPreviewRefreshError(String(cause))
    } finally {
      if (alive) setRefreshingPreview(false)
    }
  }

  const confirmSaved = async (baseVersion: string, result: TextDocument.Info, close: boolean) => {
    const next = textDrafts.acknowledge(key, baseVersion, result)
    // Also complete persistence if the user switched tabs during the request.
    setDraft(next)
    remember(next, true)
    if (!alive) return
    setReadError("")
    setSaved(true)
    setRestored(false)
    await refreshPreview()
    if (alive && close && !isDirty(draft())) props.onClose()
  }

  const finishSave = (id: symbol) => {
    if (textDrafts.setSaveStatus(key, id)) persist()
  }

  const settleSaveCheck = async ({ id, baseVersion, expectedVersion }: TextSaveAttempt, current: TextDocument.Info) => {
    if (pendingSave()?.id !== id) return
    if (current.version === expectedVersion) {
      try {
        await confirmSaved(baseVersion, current, id === closeAfterSave)
      } finally {
        finishSave(id)
      }
      return
    }
    finishSave(id)
    if (!alive) return
    setReadError("")
    if (current.version !== draft()?.base.version) {
      setConflict(true)
      setComparison("disk", current)
      return
    }
    setConflict(false)
    setComparison("disk", undefined)
    setError(t(
      "磁盘文件仍是保存前的版本。草稿已保留，你可以再保存一次。",
      "The disk file still has its previous version. Your draft is retained and can be saved again.",
    ))
  }

  const checkSaveResult = async (pending: TextSaveAttempt) => {
    if (!textDrafts.setSaveStatus(key, pending.id, "checking")) return
    let current: TextDocument.Info
    try {
      current = await props.api.read({ directory: props.directory, path: props.path })
    } catch {
      textDrafts.setSaveStatus(key, pending.id, "unconfirmed")
      return
    }
    await settleSaveCheck(pending, current)
  }

  const retrySaveCheck = async () => {
    const pending = pendingSave()
    if (pending?.status !== "unconfirmed" || loading() || confirm()) return
    setError("")
    await checkSaveResult(pending)
  }

  const save = async (close = false) => {
    const value = draft()
    if (!value || confirm() || saveDisabled()) return
    if (!isDirty(value)) {
      if (close) props.onClose()
      return
    }
    const attempt = textDrafts.beginSave(key, value)
    if (!attempt) return
    closeAfterSave = close ? attempt.id : undefined
    setError("")
    remember(value, true)
    try {
      const result = await props.api.save({
        directory: props.directory,
        path: props.path,
        baseVersion: value.base.version,
        text: value.text,
      })
      await confirmSaved(attempt.baseVersion, result, close)
    } catch (cause) {
      if (cause instanceof TextDocumentSaveUnconfirmedError) {
        // Verification belongs to the file draft, including after the original editor is closed.
        await checkSaveResult(attempt)
        return
      }
      if (!alive) return
      setConflict(cause instanceof TextDocumentRequestError && cause.status === 409)
      setError(String(cause))
      if (cause instanceof TextDocumentRequestError && cause.status === 409) {
        try {
          const current = await props.api.read({ directory: props.directory, path: props.path })
          if (alive) {
            setReadError("")
            setComparison("disk", current)
          }
        } catch (readError) {
          if (alive)
            setReadError(
              `${t("无法读取磁盘版本进行对照：", "Could not read the disk version for comparison: ")}${String(readError)}`,
            )
        }
      }
    } finally {
      if (saveStatus() !== "unconfirmed") finishSave(attempt.id)
    }
  }

  const requestClose = () => {
    if (saving() || loading()) return
    if (dirty()) setConfirm("close")
    else props.onClose()
  }

  const discard = async () => {
    const action = confirm()
    setConfirm(undefined)
    const pending = pendingSave()
    if (pending?.status === "unconfirmed") finishSave(pending.id)
    if (action === "reload") {
      await load(true)
      return
    }
    textDrafts.remember(key, null)
    persist()
    props.onClose()
  }

  onCleanup(() => {
    persist()
    alive = false
  })

  return (
    <section
      data-component="text-document-editor"
      data-dirty={dirty() ? "true" : "false"}
      aria-busy={loading() || saving()}
      onKeyDown={(event) => {
        if (!(event.ctrlKey || event.metaKey) || event.altKey || event.key.toLowerCase() !== "s") return
        event.preventDefault()
        event.stopPropagation()
        void save()
      }}
    >
      <header data-slot="text-editor-toolbar">
        <span title={props.path}>{props.path}</span>
        <span data-slot="text-editor-state" role="status">
          <Show when={dirty()}>
            <span data-slot="text-editor-dirty-dot" aria-hidden="true" />
          </Show>
          {saving()
            ? saveStatus() === "checking" ? t("正在核对保存结果…", "Checking save result...") : t("正在保存…", "Saving...")
            : saveStatus() === "unconfirmed"
              ? t("保存待核对", "Save unconfirmed")
              : dirty()
                ? t("未保存", "Unsaved")
                : saved()
                  ? t("已保存", "Saved")
                  : t("未修改", "Unchanged")}
        </span>
        <Show when={isHtmlDocument(props.path)}>
          <button
            type="button"
            aria-pressed={display.changes}
            disabled={loading() || !draft() || tooLarge()}
            onClick={() => setDisplay("changes", !display.changes)}
          >
            {t("查看修改", "View changes")}
          </button>
        </Show>
        <button
          type="button"
          data-variant="primary"
          disabled={!!confirm() || !dirty() || saveDisabled()}
          onClick={() => void save()}
        >
          {t("保存", "Save")}
        </button>
        <Show when={saveStatus() === "checking" || saveStatus() === "unconfirmed"}>
          <button type="button" disabled={saving() || loading() || !!confirm()} onClick={() => void retrySaveCheck()}>
            {t("核对保存结果", "Check save result")}
          </button>
        </Show>
        <button type="button" disabled={saving() || loading()} onClick={requestClose}>
          {t("返回预览", "Back to preview")}
        </button>
        <Show when={supportsPreview()}>
          <button
            type="button"
            aria-pressed={display.livePreview && !display.changes}
            onClick={() =>
              display.changes
                ? setDisplay({ changes: false, livePreview: true })
                : setDisplay("livePreview", !display.livePreview)
            }
          >
            {t("\u5b9e\u65f6\u9884\u89c8", "Live preview")}
          </button>
        </Show>
      </header>
      <p data-slot="text-editor-hint">
        {t(
          "Ctrl/Cmd+S 保存；Ctrl/Cmd+F 查找。关闭标签后草稿仍保留，重新点击“编辑文件”可恢复。",
          "Ctrl/Cmd+S saves; Ctrl/Cmd+F searches. Drafts survive tab closure; use Edit file to restore them.",
        )}
      </p>
      <Show when={restored()}>
        <p role="status">{t("已恢复未保存草稿。", "Unsaved draft restored.")}</p>
      </Show>
      <Show when={warning()}>
        <p role="alert">{warning()}</p>
      </Show>
      <Show when={previewRefreshError()}>
        <div role="alert">
          <p>{t("上次保存成功，但预览刷新失败。", "The last save succeeded, but preview refresh failed.")}</p>
          <p>{previewRefreshError()}</p>
          <button
            type="button"
            disabled={refreshingPreview() || saving() || loading() || !!confirm()}
            onClick={() => void refreshPreview()}
          >
            {refreshingPreview()
              ? t("正在刷新预览…", "Refreshing preview…")
              : t("重试刷新预览", "Retry preview")}
          </button>
        </div>
      </Show>
      <Show when={readError()}>
        <div role="alert">
          <p>{readError()}</p>
          <button type="button" disabled={loading() || saving()} onClick={() => void load()}>
            {draft() ? t("重试读取磁盘文件", "Retry disk read") : t("重试", "Retry")}
          </button>
        </div>
      </Show>
      <Show when={error()}>
        <p role="alert">{error()}</p>
      </Show>
      <Show when={saveStatus() === "unconfirmed"}>
        <p role="alert">{t(
          "暂时无法核对保存结果。草稿已保留，可以再次核对磁盘文件。",
          "The save result could not be checked. Your draft is retained. Check the disk file again.",
        )}</p>
      </Show>
      <Show when={conflict()}>
        <div role="alert">
          <p>
            {t(
              "磁盘文件已被其他操作修改。草稿已保留，保存已暂停，不会覆盖外部改动。",
              "The file changed on disk. Your draft is retained and saving is paused to protect external changes.",
            )}
          </p>
          <Show when={comparison.disk}>
            <div data-slot="text-editor-conflict">
              <section>
                <h3>{t("当前草稿", "Your draft")}</h3>
                <pre>{draft()?.text}</pre>
              </section>
              <section>
                <h3>{t("磁盘版本", "Disk version")}</h3>
                <pre>{comparison.disk?.text}</pre>
              </section>
            </div>
          </Show>
          <button type="button" disabled={loading() || saving()} onClick={() => setConfirm("reload")}>
            {t("重新读取磁盘文件", "Reload disk file")}
          </button>
        </div>
      </Show>
      <Show when={tooLarge()}>
        <p role="alert">
          {t("超过 500,000 字符，缩短内容后才能保存。", "Over 500,000 characters; shorten the content before saving.")}
        </p>
      </Show>
      <Show when={confirm()}>
        <div
          ref={confirmation}
          role="alertdialog"
          aria-label={t("处理未保存的修改", "Unsaved changes")}
          tabIndex={-1}
          onKeyDown={(event) => {
            if (event.isComposing || event.keyCode === 229) return
            if (event.key === "Escape") {
              event.preventDefault()
              event.stopPropagation()
              setConfirm(undefined)
            } else if (event.key === "Tab") {
              const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")]
              const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
              if (event.shiftKey ? index <= 0 : index === buttons.length - 1) {
                event.preventDefault()
                buttons[event.shiftKey ? buttons.length - 1 : 0]?.focus()
              }
            }
          }}
        >
          <p>
            {t("是否丢弃当前草稿？取消将继续保留编辑内容。", "Discard the current draft? Cancel keeps your edits.")}
          </p>
          <p data-slot="text-editor-confirm-path">{props.path}</p>
          <p data-slot="text-editor-confirm-directory">{props.directory}</p>
          <div data-slot="text-editor-confirm-actions">
            <button ref={cancelConfirmation} type="button" data-action="cancel" onClick={() => setConfirm(undefined)}>
              {t("取消", "Cancel")}
            </button>
            <button type="button" onClick={() => void discard()}>
              {t("丢弃草稿", "Discard draft")}
            </button>
            <Show when={confirm() === "close"}>
              <button
                type="button"
                data-variant="primary"
                disabled={saveDisabled()}
                onClick={() => {
                  setConfirm(undefined)
                  void save(true)
                }}
              >
                {t("保存并返回", "Save and close")}
              </button>
            </Show>
          </div>
        </div>
      </Show>
      <Show
        when={!loading()}
        fallback={<PreviewLoading kind="text" label={t("正在读取文件版本…", "Reading file version...")} />}
      >
        <Show when={draft()}>
          <div
            data-component="text-editor-layout"
            data-preview={display.changes || (supportsPreview() && display.livePreview) ? "true" : "false"}
          >
            <Show when={revision() + 1} keyed>
              {(_revision) => (
                <CodeEditor
                  text={draft()!.text}
                  path={props.path}
                  onChange={(text) => {
                    const current = draft()
                    if (!current || current.text === text) return
                    const next = { ...current, text }
                    setDraft(next)
                    setSaved(false)
                    remember(next)
                  }}
                />
              )}
            </Show>
            <Show
              when={display.changes}
              fallback={
                <Show when={supportsPreview() && display.livePreview}>
                  <ErrorBoundary fallback={(error) => <p role="alert">{String(error)}</p>}>
                    <Suspense
                      fallback={
                        <p role="status">{t("\u6b63\u5728\u52a0\u8f7d\u9884\u89c8...", "Loading preview...")}</p>
                      }
                    >
                      <Show when={isHtmlDocument(props.path)} fallback={<MarkdownPreview text={draft()!.text} />}>
                        <HtmlPreview path={props.path} text={draft()!.text} live />
                      </Show>
                    </Suspense>
                  </ErrorBoundary>
                </Show>
              }
            >
              <ModificationPreview
                path={props.path}
                directory={props.directory}
                version={draft()!.base.version}
                before={draft()!.base.text}
                after={draft()!.text}
                chinese={props.chinese}
              />
            </Show>
          </div>
          <footer>
            {draft()!.base.bom ? "UTF-8 BOM" : "UTF-8"} · {draft()!.base.lineEnding.toUpperCase()}
          </footer>
        </Show>
      </Show>
    </section>
  )
}
