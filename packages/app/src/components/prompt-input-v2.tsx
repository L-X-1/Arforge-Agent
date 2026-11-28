import { ImagePreview } from "@arforge-ai/ui/image-preview"
import { useDialog } from "@arforge-ai/ui/context/dialog"
import { ButtonV2 } from "@arforge-ai/ui/v2/button-v2"
import { Icon } from "@arforge-ai/ui/v2/icon"
import { KeybindV2 } from "@arforge-ai/ui/v2/keybind-v2"
import { TooltipV2 } from "@arforge-ai/ui/v2/tooltip-v2"
import type { Prompt, ReferenceInfo } from "@arforge-ai/sdk/v2/client"
import { createEffect, createMemo, on, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { ModelSelectorPopoverV2, type ModelSelectionBinding } from "@/components/dialog-select-model"
import { chooserCopy } from "@/components/dialog-select-model-copy"
import { useLocal } from "@/context/local"
import { DialogSelectModelUnpaidV2 } from "@/components/dialog-select-model-unpaid-v2"
import type { PromptInputProps } from "@/components/prompt-input/contracts"
import {
  captureModelComposerFocus,
  captureModelEntry,
  resolveModelBinding,
} from "@/components/prompt-input/model-binding"
import { normalizePromptHistoryEntry, promptLength, type PromptHistoryComment } from "@/components/prompt-input/history"
import { createPersistedPromptInputHistory } from "@/components/prompt-input/history-store"
import { promptDesignPlaceholder, promptPlaceholder } from "@/components/prompt-input/placeholder"
import { createPromptSubmit } from "@/components/prompt-input/submit"
import { guardDraftSubmission } from "@/pages/home-compose/home-draft-state"
import {
  agentForPermissionMode,
  canUnifyAgentAndPermissionMode,
  permissionModeForAgent,
} from "@/components/prompt-input/execution-mode"
import { selectionFromLines, type SelectedLineRange, useFile } from "@/context/file"
import { useComments } from "@/context/comments"
import { useCommand } from "@/context/command"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { usePermission } from "@/context/permission"
import type { SessionPermissionMode } from "@/context/permission-mode"
import { type ImageAttachmentPart, usePrompt } from "@/context/prompt"
import { hasPromptContent } from "@/context/prompt-state"
import { usePlatform } from "@/context/platform"
import { useSDK } from "@/context/sdk"
import { useSync } from "@/context/sync"
import { createSessionTabs } from "@/pages/session/helpers"
import { showToast } from "@/utils/toast"
import {
  PromptInputV2,
  PromptInputV2Select,
  type PromptInputV2Suggestion,
} from "@arforge-ai/session-ui/v2/prompt-input"
import {
  createPromptInputV2Controller,
  createPromptInputV2State,
  type PromptInputV2Interaction,
} from "@arforge-ai/session-ui/v2/prompt-input/interaction"
import { useControlCenterText } from "@/components/control-center/control-center-text"
import {
  deprecatedReasoningVariant,
  reasoningControlKey,
  reasoningControlOptions,
} from "@/components/prompt-input/reasoning-options"
import { agentMenuOptions } from "@/components/prompt-input/agent-options"
import { useWorkspaceToastComposer } from "@/pages/layout/workspace-toasts"

export type PromptInputV2ComposerProps = {
  class?: string
  controller: PromptInputV2ComposerController
  borderUnderlay?: boolean
  edit?: PromptInputProps["edit"]
  onEditLoaded?: PromptInputProps["onEditLoaded"]
}

export type PromptInputV2ControllerProps = Omit<PromptInputProps, "class" | "edit" | "onEditLoaded" | "submission">
export type PromptInputV2ComposerController = PromptInputV2Interaction & {
  readonly model: PromptInputProps["controls"]["model"]
  readonly goal?: PromptInputProps["goal"]
  readonly agentUnavailable: () => string | undefined
  readonly modelUnavailable: ModelSelectionBinding["unavailable"]
  readonly permissionMode: {
    readonly current: () => SessionPermissionMode
    readonly select: (mode: SessionPermissionMode) => Promise<void>
    readonly unifiesAgent: () => boolean
  }
}

export function PromptInputV2Composer(props: PromptInputV2ComposerProps) {
  const toastComposer = useWorkspaceToastComposer()
  const dialog = useDialog()
  const command = useCommand()
  const language = useLanguage()
  const controlCenterText = useControlCenterText()
  const describe = (zh: string, en: string) => (language.locale().startsWith("zh") ? zh : en)
  const local = useLocal()
  const modelBinding = () => resolveModelBinding(props.controller.model.selection, local.model, local.modelSelection)
  const openUnpaidModel = () => {
    const controller = props.controller
    const entry = captureModelEntry({ model: () => props.controller.model.selection, binding: modelBinding })
    const restoreFocus = captureModelComposerFocus(
      document.querySelector<HTMLElement>('[data-component="prompt-input"]'),
      () => props.controller === controller && entry.current(),
      controller.restoreFocus,
    )
    return dialog.show(
      () => <DialogSelectModelUnpaidV2 model={entry.model} binding={entry.binding} />,
      () => {
        requestAnimationFrame(restoreFocus)
      },
    )
  }

  useCommands(props)
  useEditHandler(props)

  return (
    <div ref={toastComposer} class="flex flex-col gap-3">
      <Show when={props.controller.agentUnavailable()}>
        {(reason) => (
          <div class="px-3 pb-2 text-13-regular text-text-base" role="status">
            {reason()}
          </div>
        )}
      </Show>
      <Show when={props.controller.modelUnavailable()}>
        {(reason) => (
          <div class="px-3 pb-2 text-13-regular text-text-base" role="status" data-component="prompt-model-unavailable">
            {chooserCopy(language.locale())[reason()]}
          </div>
        )}
      </Show>
      <PromptInputV2
        controller={props.controller}
        labels={{
          removeAttachment: language.t("prompt.attachment.remove"),
          agent: describe("选择代理", "Choose agent"),
          model: language.t("command.model.choose"),
          variant: describe("选择模型变体", "Choose model variant"),
          dropFiles: language.t("prompt.dropzone.label"),
          editor: describe("输入消息", "Prompt"),
        }}
        hideAgentControl={props.controller.permissionMode.unifiesAgent()}
        borderUnderlay={props.borderUnderlay}
        class={props.class}
        attachKeybind={command.keybindParts("file.attach")}
        attachShortcut={command.keybind("file.attach")}
        goal={props.controller.goal}
        addMenu={{
          title: language.t("prompt.action.attachFile"),
          files: language.t("prompt.action.attachFile"),
          commands: language.t("palette.group.commands"),
          context: language.t("command.category.context"),
          shell: language.t("command.prompt.mode.shell"),
          filesDescription: describe("添加图片、文档或代码文件", "Attach images, documents or code files"),
          commandsDescription: describe("查找并运行已有命令", "Find and run available commands"),
          contextDescription: describe("引用文件、代理和已有上下文", "Reference files, agents and available context"),
          shellDescription: describe("切换到 Shell 命令输入", "Switch to shell command input"),
        }}
        modelControl={
          <PromptInputV2ModelControl
            loading={props.controller.model.loading}
            paid={props.controller.model.paid}
            title={language.t("command.model.choose")}
            keybind={command.keybindParts("model.choose")}
            model={props.controller.model.selection}
            binding={modelBinding()}
            modelName={
              props.controller.model.selection.current()?.name ??
              modelBinding()?.key()?.modelID ??
              language.t("dialog.model.select.title")
            }
            onClose={props.controller.restoreFocus}
            onUnpaidClick={openUnpaidModel}
          />
        }
        permissionControl={
          <PromptInputV2Select
            menuWidth={320}
            title={controlCenterText("Permission mode")}
            options={[
              {
                id: "plan",
                label: controlCenterText("Plan / read-only"),
                description: describe(
                  "读取与规划；禁止文件修改和命令执行",
                  "Read and plan; file edits and commands are blocked",
                ),
              },
              {
                id: "acceptEdits",
                label: controlCenterText("Accept edits"),
                description: describe(
                  "允许文件修改，其他操作按需确认",
                  "Allow file edits; ask before other operations",
                ),
              },
              {
                id: "fullAccess",
                label: controlCenterText("Full access"),
                description: describe(
                  "自动允许一般操作；保留强制人工确认",
                  "Allow general operations; mandatory human confirmations remain",
                ),
              },
            ]}
            current={props.controller.permissionMode.current()}
            onSelect={(value) => void props.controller.permissionMode.select(value as SessionPermissionMode)}
          />
        }
      />
    </div>
  )
}

const useEditHandler = (props: PromptInputV2ComposerProps) => {
  const prompt = usePrompt()

  createEffect(
    on(
      () => props.edit?.id,
      (id) => {
        const edit = props.edit
        if (!id || !edit) return
        prompt.context.items().forEach((item) => prompt.context.remove(item.key))
        edit.context.forEach((item) =>
          prompt.context.add({
            type: item.type,
            path: item.path,
            selection: item.selection,
            comment: item.comment,
            commentID: item.commentID,
            commentOrigin: item.commentOrigin,
            preview: item.preview,
          }),
        )
        props.controller.dispatch({ type: "mode.normal" })
        props.controller.resetHistory()
        prompt.set(edit.prompt, promptLength(edit.prompt))
        props.controller.restoreFocus()
        props.onEditLoaded?.()
      },
      { defer: true },
    ),
  )
}

const useCommands = (props: PromptInputV2ComposerProps) => {
  const command = useCommand()
  const language = useLanguage()

  command.register("prompt-input", () => [
    {
      id: "file.attach",
      title: language.t("prompt.action.attachFile"),
      category: language.t("command.category.file"),
      keybind: "mod+u",
      disabled: props.controller.state.mode !== "normal",
      onSelect: () => props.controller.attach(),
    },
    {
      id: "prompt.mode.shell",
      title: language.t("command.prompt.mode.shell"),
      category: language.t("command.category.session"),
      keybind: "mod+shift+x",
      disabled: props.controller.state.mode === "shell",
      onSelect: () => props.controller.dispatch({ type: "mode.shell" }),
    },
    {
      id: "prompt.mode.normal",
      title: language.t("command.prompt.mode.normal"),
      category: language.t("command.category.session"),
      keybind: "mod+shift+e",
      disabled: props.controller.state.mode === "normal",
      onSelect: () => props.controller.dispatch({ type: "mode.normal" }),
    },
  ])
}

export function usePromptInputV2Controller(props: PromptInputV2ControllerProps): PromptInputV2ComposerController {
  const sdk = useSDK()
  const sync = useSync()
  const local = useLocal()
  const files = useFile()
  const layout = useLayout()
  const comments = useComments()
  const dialog = useDialog()
  const command = useCommand()
  const permission = usePermission()
  const language = useLanguage()
  const platform = usePlatform()
  const prompt = props.state ?? usePrompt()
  const [permissionControl, setPermissionControl] = createStore({
    draft: permission.mode(undefined, sdk().directory) as SessionPermissionMode,
  })
  let editor: HTMLDivElement | undefined

  const interaction = createPromptInputV2State()
  const mode = () => interaction[0].mode
  const history = props.history ?? createPersistedPromptInputHistory()
  const tabs = () => props.controls.session.tabs
  const activeFileTab = createSessionTabs({
    tabs,
    pathFromTab: files.pathFromTab,
    normalizeTab: (tab) => (tab.startsWith("file://") ? files.tab(tab) : tab),
  }).activeFileTab
  const recent = createMemo(() => {
    const all = tabs().all()
    const active = activeFileTab()
    const order = active ? [active, ...all.filter((tab) => tab !== active)] : all
    return order.reduce<string[]>((result, tab) => {
      const path = files.pathFromTab(tab)
      if (!path || result.includes(path)) return result
      return [...result, path]
    }, [])
  })
  const info = createMemo(() => (props.controls.session.id ? sync().session.get(props.controls.session.id) : undefined))
  const working = createMemo(() => sync().data.session_working(props.controls.session.id ?? ""))
  const attachments = createMemo(() =>
    prompt.current().filter((part): part is ImageAttachmentPart => part.type === "image"),
  )
  const commentCount = createMemo(() => {
    if (mode() === "shell") return 0
    return prompt.context.items().filter((item) => !!item.comment?.trim()).length
  })
  const blank = createMemo(() => !hasPromptContent(prompt.current()) && commentCount() === 0)
  const stopping = createMemo(() => working() && blank())
  const placeholder = createMemo(() =>
    promptPlaceholder({
      mode: mode(),
      commentCount: commentCount(),
      example: mode() === "shell" ? "git status" : "",
      suggest: false,
      t: (key, params) => language.t(key as Parameters<typeof language.t>[0], params as never),
    }),
  )
  const designPlaceholder = () =>
    promptDesignPlaceholder(mode(), placeholder(), (key) => language.t(key as Parameters<typeof language.t>[0]))
  const currentPermissionMode = () => {
    const id = props.controls.session.id
    return id ? permission.mode(id, sdk().directory) : permissionControl.draft
  }
  const unifiesAgent = () =>
    !props.controls.agents.loading &&
    canUnifyAgentAndPermissionMode(props.controls.agents.options, props.controls.agents.current)
  const setPermissionMode = async (next: SessionPermissionMode) => {
    const id = props.controls.session.id
    if (!id) {
      setPermissionControl("draft", next)
      return true
    }
    try {
      await permission.setMode(id, sdk().directory, next)
      return true
    } catch (error) {
      showToast({
        variant: "error",
        title: language.t("common.requestFailed"),
        description: error instanceof Error ? error.message : String(error),
      })
      return false
    }
  }
  const selectPermissionMode = async (next: SessionPermissionMode) => {
    if (!(await setPermissionMode(next)) || !unifiesAgent()) return
    const agent = agentForPermissionMode(next)
    if (props.controls.agents.current !== agent) props.controls.agents.select(agent)
  }

  let lastUnifiedAgent: "build" | "plan" | undefined
  createEffect(() => {
    if (!unifiesAgent()) {
      lastUnifiedAgent = undefined
      return
    }

    const mode = currentPermissionMode()
    const agent = props.controls.agents.current as "build" | "plan"
    if (lastUnifiedAgent === undefined) {
      const expected = agentForPermissionMode(mode)
      lastUnifiedAgent = expected
      if (agent !== expected) props.controls.agents.select(expected)
      return
    }

    if (agent !== lastUnifiedAgent) {
      lastUnifiedAgent = agent
      const next = permissionModeForAgent(agent, mode)
      if (next !== mode) void setPermissionMode(next)
      return
    }

    const expected = agentForPermissionMode(mode)
    if (agent === expected) return
    lastUnifiedAgent = expected
    props.controls.agents.select(expected)
  })

  const historyComments = () => {
    const byID = new Map(comments.all().map((item) => [`${item.file}\n${item.id}`, item] as const))
    return prompt.context.items().flatMap((item) => {
      const comment = item.comment?.trim()
      if (!comment) return []
      const selection = item.commentID ? byID.get(`${item.path}\n${item.commentID}`)?.selection : undefined
      const nextSelection =
        selection ??
        (item.selection
          ? ({ start: item.selection.startLine, end: item.selection.endLine } satisfies SelectedLineRange)
          : undefined)
      if (!nextSelection) return []
      return [
        {
          id: item.commentID ?? item.key,
          path: item.path,
          selection: { ...nextSelection },
          comment,
          time: item.commentID ? (byID.get(`${item.path}\n${item.commentID}`)?.time ?? Date.now()) : Date.now(),
          origin: item.commentOrigin,
          preview: item.preview,
        } satisfies PromptHistoryComment,
      ]
    })
  }
  const restoreHistoryComments = (items: PromptHistoryComment[]) => {
    comments.replace(
      items.map((item) => ({
        id: item.id,
        file: item.path,
        selection: { ...item.selection },
        comment: item.comment,
        time: item.time,
      })),
    )
    prompt.context.replaceComments(
      items.map((item) => ({
        type: "file",
        path: item.path,
        selection: selectionFromLines(item.selection),
        comment: item.comment,
        commentID: item.id,
        commentOrigin: item.origin,
        preview: item.preview,
      })),
    )
  }

  const accepting = createMemo(() => {
    const id = props.controls.session.id
    if (!id) return permission.isAutoAcceptingDirectory(sdk().directory)
    return permission.isAutoAccepting(id, sdk().directory)
  })
  const modelUnavailable = () => {
    const model = props.controls.model.selection
    const binding = resolveModelBinding(model, local.model, local.modelSelection)
    if (model.ready() && binding?.ready()) return binding.unavailable()
  }
  const canSubmit = () => props.controls.session.canSubmit?.() !== false && !modelUnavailable()
  const submission = guardDraftSubmission(
    createPromptSubmit({
      prompt,
      info,
      imageAttachments: attachments,
      commentCount,
      autoAccept: accepting,
      permissionMode: currentPermissionMode,
      mode,
      editor: () => editor,
      queueScroll: () => requestAnimationFrame(() => editor?.scrollIntoView({ block: "nearest" })),
      promptLength,
      addToHistory: (value, mode) => controller.addHistory(value, mode),
      resetHistoryNavigation: () => controller.resetHistory(),
      setMode: (next) => controller.dispatch({ type: next === "shell" ? "mode.shell" : "mode.normal" }),
      setPopover: (popover) => {
        if (!popover) controller.dispatch({ type: "popover.close" })
      },
      newSessionWorktree: () => props.newSessionWorktree,
      onNewSessionWorktreeReset: props.onNewSessionWorktreeReset,
      shouldQueue: props.shouldQueue,
      onQueue: props.onQueue,
      captureQueue: props.captureQueue,
      captureQueueDiscard: props.captureQueueDiscard,
      onAbort: props.onAbort,
      onSubmit: props.onSubmit,
      model: props.controls.model.selection,
      agentUnavailable: () => props.controls.agents.unavailable,
      goal: props.goal,
    }),
    canSubmit,
  )

  const referenceDescription = (reference: ReferenceInfo) =>
    reference.source.type === "git" ? reference.source.repository : reference.source.path
  const references = createMemo(() =>
    sync()
      .data.reference.filter((reference) => !reference.hidden)
      .map((reference) => ({
        id: `reference:${reference.name}`,
        kind: "reference" as const,
        label: `@${reference.name}`,
        path: reference.path,
        description: reference.description ?? referenceDescription(reference),
        mention: {
          type: "file" as const,
          path: reference.path,
          content: `@${reference.name}`,
          start: 0,
          end: 0,
          mime: "application/x-directory",
          filename: reference.name,
        },
      })),
  )
  const resources = createMemo(() =>
    Object.values(sync().data.mcp_resource).map((resource) => ({
      id: `resource:${resource.server}:${resource.uri}`,
      kind: "resource" as const,
      label: `@${resource.name}`,
      path: resource.uri,
      description: resource.description,
      mention: {
        type: "file" as const,
        path: resource.uri,
        content: `@${resource.name}`,
        start: 0,
        end: 0,
        mime: resource.mimeType ?? "text/plain",
        filename: resource.name,
        url: resource.uri,
        source: {
          type: "resource" as const,
          text: { value: `@${resource.name}`, start: 0, end: resource.name.length + 1 },
          clientName: resource.server,
          uri: resource.uri,
        },
      },
      resource,
    })),
  )
  const context = createMemo<PromptInputV2Suggestion[]>(() => [
    ...references(),
    ...props.controls.agents.available
      .filter((agent) => !agent.hidden && agent.mode !== "primary")
      .map((agent) => ({
        id: `agent:${agent.name}`,
        kind: "agent" as const,
        label: `@${agent.name}`,
        mention: { type: "agent" as const, name: agent.name, content: `@${agent.name}`, start: 0, end: 0 },
      })),
    ...resources(),
    ...recent().map((path) => ({
      id: `file:${path}`,
      kind: "file" as const,
      label: path,
      path,
      recent: true,
      mention: { type: "file" as const, path, content: `@${path}`, start: 0, end: 0 },
    })),
  ])
  const slashCommands = createMemo(() => [
    ...sync().data.command.map((item) => ({
      id: `custom.${item.name}`,
      trigger: item.name,
      title: item.name,
      description: item.description,
      type: "custom" as const,
    })),
    ...command.options
      .filter((item) => !item.disabled && !item.id.startsWith("suggested.") && item.slash)
      .map((item) => ({
        id: item.id,
        trigger: item.slash!,
        title: item.title,
        description: item.description,
        type: "builtin" as const,
      })),
  ])
  const commands = createMemo<PromptInputV2Suggestion[]>(() =>
    slashCommands().map((item) => ({
      id: item.id,
      kind: "command",
      label: `/${item.trigger}`,
      trigger: item.trigger,
      title: item.title,
      description: item.description,
      keybind: command.keybindParts(item.id),
    })),
  )
  const reportModelWriteError = (error: unknown) =>
    showToast({
      title: language.t("common.requestFailed"),
      description: error instanceof Error ? error.message : String(error),
    })
  const setVariant = (value: string | undefined) => {
    void Promise.resolve(props.controls.model.selection.variant.set(value)).catch(reportModelWriteError)
  }
  const variants = createMemo(() =>
    reasoningControlOptions(
      props.controls.model.selection.variant.list(),
      props.controls.model.selection.current()?.variants,
      language.locale(),
    ),
  )
  createEffect(() => {
    if (!props.controls.model.selection.ready()) return
    const current = props.controls.model.selection.variant.current()
    if (deprecatedReasoningVariant(current, props.controls.model.selection.variant.list())) setVariant(undefined)
  })
  const controller = createPromptInputV2Controller({
    store: () => prompt.capture().store,
    state: interaction,
    identity: () => prompt.capture(),
    history: {
      entries: (mode) =>
        history.entries(mode).map((value) => {
          const entry = normalizePromptHistoryEntry(value)
          return { prompt: entry.prompt, metadata: entry.comments }
        }),
      add: (value, mode) => history.add(value, mode, mode === "shell" ? [] : historyComments()),
      capture: historyComments,
      restore: (metadata) => restoreHistoryComments(metadata as PromptHistoryComment[]),
    },
    commands,
    context,
    searchContextFiles: async (query) =>
      (await files.searchFileAndDirectoryEntries(query, { throwOnError: true })).map(({ path, type }) => ({
        id: `file:${path}`,
        kind: "file",
        label: path,
        path,
        mention: {
          type: "file",
          path,
          content: `@${path}`,
          start: 0,
          end: 0,
          mime: type === "directory" ? "application/x-directory" : undefined,
        },
      })),
    onContextRemove(item) {
      if (item?.commentID) comments.remove(item.path, item.commentID)
    },
    openAttachment: (attachment) =>
      dialog.show(() => <ImagePreview src={attachment.dataUrl} alt={attachment.filename} />),
    openContext(key) {
      const item = controller.contextItem(key)
      if (item) openComment(item, props, sync, layout, files, comments)
    },
    onEditor(element) {
      editor = element as HTMLDivElement
      props.ref?.(editor)
    },
    onSuggestionSelect(item) {
      if (item.kind !== "command") return
      const selected = slashCommands().find((entry) => entry.id === item.id)
      if (!selected || selected.type === "custom") return
      return () => command.trigger(selected.id, "slash")
    },
    attachments: {
      picker: platform.openAttachmentPickerDialog,
      directory: () => sdk().directory,
      isDialogActive: () => !!dialog.active,
      warn: () =>
        showToast({
          title: language.t("prompt.toast.pasteUnsupported.title"),
          description: language.t("prompt.toast.pasteUnsupported.description"),
        }),
      onError: (error) =>
        showToast({
          variant: "error",
          title: language.t("common.requestFailed"),
          description: error instanceof Error ? error.message : String(error),
        }),
      readClipboardImage: platform.readClipboardImage,
      getPathForFile: platform.getPathForFile,
    },
    view: {
      placeholder: designPlaceholder,
      get agent() {
        return props.controls.agents.visible && props.controls.agents.options.length > 0
          ? {
              options: () =>
                agentMenuOptions(props.controls.agents.options, props.controls.agents.available, language.locale()),
              current: () => props.controls.agents.current,
              onSelect: (value: string) => props.controls.agents.select(value),
              keybind: () => command.keybindParts("agent.cycle"),
              scope: () => JSON.stringify([sdk().scope, sdk().directory, props.controls.session.id ?? ""]),
              configure: {
                label: () => (language.locale().startsWith("zh") ? "代理可见性设置" : "Agent visibility settings"),
                run: () => command.trigger("settings.open"),
              },
            }
          : undefined
      },
      variant: {
        options: () => variants().map(({ id, label }) => ({ id, label })),
        current: () => reasoningControlKey(props.controls.model.selection.variant.current()),
        onSelect: (value) => {
          const option = variants().find((item) => item.id === value)
          if (option) setVariant(option.value)
        },
        keybind: () => command.keybindParts("model.variant.cycle"),
      },
      submit: {
        stopping,
        working,
        onSubmit: () => void submission.handleSubmit(new Event("submit")),
        onStop: () => void submission.abort(),
      },
    },
  })
  const canSubmitContent = controller.canSubmit
  controller.canSubmit = () => canSubmit() && canSubmitContent()
  Object.defineProperty(controller, "model", { get: () => props.controls.model })
  Object.defineProperty(controller, "goal", { get: () => props.goal })
  Object.defineProperty(controller, "agentUnavailable", { value: () => props.controls.agents.unavailable })
  Object.defineProperty(controller, "modelUnavailable", { value: modelUnavailable })
  Object.defineProperty(controller, "permissionMode", {
    get: () => ({ current: currentPermissionMode, select: selectPermissionMode, unifiesAgent }),
  })
  return controller as PromptInputV2ComposerController
}

function PromptInputV2ModelControl(props: {
  loading: boolean
  paid: boolean
  title: string
  keybind: string[]
  model: PromptInputV2ComposerController["model"]["selection"]
  binding?: NonNullable<PromptInputV2ComposerController["model"]["selection"]["binding"]>
  modelName: string
  onClose: () => void
  onUnpaidClick: () => void
}) {
  const shouldAnimate = createMemo<boolean>((previous) => previous ?? props.loading)
  const content = () => (
    <>
      <span class="truncate leading-4">{props.modelName}</span>
      <span class="-ml-0.5 -mr-1 flex shrink-0">
        <Icon name="chevron-down" />
      </span>
    </>
  )
  return (
    <Show when={!props.loading}>
      <TooltipV2
        placement="top"
        gutter={4}
        value={
          <>
            {props.title}
            <KeybindV2 keys={props.keybind} variant="neutral" />
          </>
        }
      >
        <ModelSelectorPopoverV2
          model={props.model}
          binding={props.binding}
          canOpen={props.paid || props.model.list().length === 0}
          onOpenBlocked={props.onUnpaidClick}
          triggerAs={ButtonV2}
          triggerProps={{
            variant: "ghost-muted",
            size: "normal",
            style: { height: "32px" },
            class: "min-w-0 max-w-[245px] justify-start ![font-weight:400] group",
            classList: { "animate-in fade-in": shouldAnimate() },
            "data-action": "prompt-model",
            type: "button",
            "aria-label": props.title + ": " + props.modelName,
          }}
          onClose={props.onClose}
        >
          {content()}
        </ModelSelectorPopoverV2>
      </TooltipV2>
    </Show>
  )
}

function openComment(
  item: { path: string; commentID?: string; commentOrigin?: "review" | "file" },
  props: PromptInputV2ControllerProps,
  sync: ReturnType<typeof useSync>,
  layout: ReturnType<typeof useLayout>,
  files: ReturnType<typeof useFile>,
  comments: ReturnType<typeof useComments>,
) {
  if (!item.commentID) return
  const focus = { file: item.path, id: item.commentID }
  comments.setActive(focus)
  const queueFocus = (attempts = 6) => {
    requestAnimationFrame(() => {
      comments.setFocus({ ...focus })
      if (attempts <= 0) return
      requestAnimationFrame(() => {
        const current = comments.focus()
        if (current?.file === focus.file && current.id === focus.id) queueFocus(attempts - 1)
      })
    })
  }
  const diffs = props.controls.session.id ? sync().data.session_diff[props.controls.session.id] : undefined
  const review =
    item.commentOrigin === "review" || (item.commentOrigin !== "file" && diffs?.some((diff) => diff.file === item.path))
  if (!props.controls.session.reviewPanel.opened()) props.controls.session.reviewPanel.open()
  if (review) {
    layout.fileTree.setTab("changes")
    props.controls.session.tabs.setActive("review")
    queueFocus()
    return
  }
  layout.fileTree.setTab("all")
  const tab = files.tab(item.path)
  void props.controls.session.tabs.open(tab)
  props.controls.session.tabs.setActive(tab)
  void Promise.resolve(files.load(item.path)).finally(() => queueFocus())
}
