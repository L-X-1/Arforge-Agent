import { runTerminalNewShortcut, terminalPanelOperationPending } from "./terminal-panel-operations"
import { useNavigate } from "@solidjs/router"
import { createEffect, on, onCleanup, startTransition } from "solid-js"
import { useControlApprovalLauncher } from "@/components/control-approval/control-approval-center"
import { useCommand, type CommandOption } from "@/context/command"
import { useDialog } from "@arforge-ai/ui/context/dialog"
import { previewSelectedLines } from "@arforge-ai/session-ui/pierre/selection-bridge"
import { useFile, selectionFromLines, type FileSelection, type SelectedLineRange } from "@/context/file"
import { useLanguage } from "@/context/language"
import { useLayout } from "@/context/layout"
import { usePermission } from "@/context/permission"
import { usePrompt } from "@/context/prompt"
import { useSDK } from "@/context/sdk"
import { useServerSDK } from "@/context/server-sdk"
import { useSettings } from "@/context/settings"
import { useSync } from "@/context/sync"
import { useTerminal } from "@/context/terminal"
import { showToast } from "@/utils/toast"
import { copyTextUsingSelection } from "@/utils/copy-text-selection"
import { isSessionShareUnavailable } from "@/utils/server-errors"
import { readSessionShare } from "@/utils/share-link"
import { findLast } from "@arforge-ai/core/util/array"
import { createSessionTabs } from "@/pages/session/helpers"
import { UserMessage } from "@arforge-ai/sdk/v2"
import { useSessionLayout } from "@/pages/session/session-layout"
import { createSessionOwnership } from "./session-ownership"
import { useLocal } from "@/context/local"
import { usePlatform } from "@/context/platform"
import { principalStorage } from "@/utils/persist"
import { showControlOperationStatusNotice } from "@/utils/control-operation-notice"
import { requestSessionRevert, requestSessionUnrevert } from "@/utils/session-revert-control"
import { formatServerError } from "@/utils/server-errors"

export type SessionCommandContext = {
  navigateMessageByOffset: (offset: number) => void
  setActiveMessage: (message: UserMessage | undefined) => void
  focusInput: () => void
  review?: () => boolean
  fileBrowser?: () => boolean
}

const withCategory = (category: string) => {
  return (option: Omit<CommandOption, "category">): CommandOption => ({
    ...option,
    category,
  })
}

export const useSessionCommands = (actions: SessionCommandContext) => {
  const controlOptions = { storage: principalStorage(usePlatform()) }
  const command = useCommand()
  const dialog = useDialog()
  const controlApproval = useControlApprovalLauncher()
  const file = useFile()
  const language = useLanguage()
  const permission = usePermission()
  const prompt = usePrompt()
  const sdk = useSDK()
  const serverSDK = useServerSDK()
  const settings = useSettings()
  const sync = useSync()
  const terminal = useTerminal()
  const layout = useLayout()
  const local = useLocal()
  const navigate = useNavigate()
  const { params, sessionKey, tabs, view } = useSessionLayout()
  const sessionOwnership = createSessionOwnership(sessionKey)
  let fileDialog: ReturnType<typeof dialog.showScoped> | undefined
  const discardFileDialog = () => {
    fileDialog?.discard()
    fileDialog = undefined
  }
  createEffect(on(sessionOwnership.key, discardFileDialog, { defer: true }))
  onCleanup(discardFileDialog)

  const openDialog = async <T,>(load: () => Promise<T>, show: (value: T) => void) => {
    const owner = sessionOwnership.capture()
    const value = await load()
    owner.run(() => show(value))
  }
  const info = () => {
    const id = params.id
    if (!id) return
    return sync().session.get(id)
  }
  const sharingEnabled = () => sync().data.config.share !== "disabled"
  const shareOwnership = createSessionOwnership(() => JSON.stringify([
    sessionKey(), info()?.directory, info()?.workspaceID, sharingEnabled(),
  ]))
  const hasReview = () => !!params.id
  const normalizeTab = (tab: string) => {
    if (!tab.startsWith("file://")) return tab
    return file.tab(tab)
  }
  const tabState = createSessionTabs({
    tabs,
    pathFromTab: file.pathFromTab,
    normalizeTab,
    review: actions.review,
    hasReview,
    fileBrowser: actions.fileBrowser,
  })
  const activeFileTab = tabState.activeFileTab
  const closableTab = tabState.closableTab
  const shown = settings.visibility.fileTree

  const messages = () => {
    const id = params.id
    if (!id) return []
    return sync().data.message[id] ?? []
  }
  const userMessages = () => messages().filter((m) => m.role === "user") as UserMessage[]
  const visibleUserMessages = () => {
    const revert = info()?.revert?.messageID
    if (!revert) return userMessages()
    return userMessages().filter((m) => m.id < revert)
  }

  const showAllFiles = () => {
    if (layout.fileTree.tab() !== "changes") return
    layout.fileTree.setTab("all")
  }

  const selectionPreview = (path: string, selection: FileSelection) => {
    const content = file.get(path)?.content?.content
    if (!content) return undefined
    return previewSelectedLines(content, { start: selection.startLine, end: selection.endLine })
  }

  const addSelectionToContext = (path: string, selection: FileSelection) => {
    const preview = selectionPreview(path, selection)
    prompt.context.add({ type: "file", path, selection, preview })
  }

  const canAddSelectionContext = () => {
    const tab = activeFileTab()
    if (!tab) return false
    const path = file.pathFromTab(tab)
    if (!path) return false
    return file.selectedLines(path) != null
  }

  const navigateMessageByOffset = actions.navigateMessageByOffset
  const focusInput = actions.focusInput

  const sessionCommand = withCategory(language.t("command.category.session"))
  const fileCommand = withCategory(language.t("command.category.file"))
  const contextCommand = withCategory(language.t("command.category.context"))
  const viewCommand = withCategory(language.t("command.category.view"))
  const terminalCommand = withCategory(language.t("command.category.terminal"))
  const mcpCommand = withCategory(language.t("command.category.mcp"))
  const permissionsCommand = withCategory(language.t("command.category.permissions"))

  const isAutoAcceptActive = () => {
    const sessionID = params.id
    if (sessionID) return permission.isAutoAccepting(sessionID, sdk().directory)
    return permission.isAutoAcceptingDirectory(sdk().directory)
  }
  const writeShareLink = async (value: string) => {
    try {
      if (copyTextUsingSelection(value)) return true
      const clipboard = navigator.clipboard
      if (!clipboard?.writeText) return false
      await clipboard.writeText(value)
      return true
    } catch {
      return false
    }
  }

  const copyShare = async (url: string, existing: boolean, current: () => boolean) => {
    const copied = await writeShareLink(url)
    if (!current()) return
    if (!copied) {
      showToast({ title: language.t("toast.session.share.copyFailed.title"), variant: "error" })
      return
    }

    showToast({
      title: existing ? language.t("session.share.copy.copied") : language.t("toast.session.share.success.title"),
      description: language.t("toast.session.share.success.description"),
      variant: "success",
    })
  }

  let pendingShareAction: string | undefined
  const runShareAction = async (kind: "share" | "unshare", copyOnly = false) => {
    const session = info()
    if (!session || !sharingEnabled()) return
    const owner = shareOwnership.capture()
    if (pendingShareAction === owner.key) return
    const client = sdk().client.session
    const scoped = { sessionID: session.id, directory: session.directory, workspace: session.workspaceID }
    pendingShareAction = owner.key
    try {
      let existing: string | undefined
      try {
        existing = await readSessionShare(client, session)
      } catch {
        owner.run(() => showToast({ title: language.t("session.share.readFailed"), variant: "error" }))
        return
      }
      if (!owner.current()) return
      if (!existing && (kind === "unshare" || copyOnly)) {
        showToast({ title: language.t("session.share.noLink") })
        return
      }
      if (kind === "share") {
        const url = existing || (await client.share(scoped)).data?.share?.url
        if (!url) throw new Error("Missing share link")
        if (owner.current()) await copyShare(url, !!existing, owner.current)
        return
      }
      await client.unshare(scoped)
      owner.run(() => showToast({
        title: language.t("toast.session.unshare.success.title"),
        description: language.t("toast.session.unshare.success.description"),
        variant: "success",
      }))
    } catch (error) {
      owner.run(() => showToast({
        title: language.t(`toast.session.${kind}.failed.title`),
        description: language.t(isSessionShareUnavailable(error, kind)
          ? `session.${kind}.unavailable` : `toast.session.${kind}.failed.description`),
        variant: "error",
      }))
    } finally {
      if (pendingShareAction === owner.key) pendingShareAction = undefined
    }
  }

  const openFile = () => {
    const owner = sessionOwnership.capture()
    void import("@/components/dialog-select-file").then(({ DialogSelectFile }) =>
      startTransition(() => owner.run(() => {
        fileDialog = dialog.showScoped(() => <DialogSelectFile onOpenFile={showAllFiles} />)
      })),
    )
  }

  const closeTab = () => {
    const tab = closableTab()
    if (!tab) return
    tabs().close(tab)
  }

  const addSelection = () => {
    const tab = activeFileTab()
    if (!tab) return

    const path = file.pathFromTab(tab)
    if (!path) return

    const range = file.selectedLines(path) as SelectedLineRange | null | undefined
    if (!range) {
      showToast({
        title: language.t("toast.context.noLineSelection.title"),
        description: language.t("toast.context.noLineSelection.description"),
      })
      return
    }

    addSelectionToContext(path, selectionFromLines(range))
  }

  const openTerminal = () => {
    const panel = view().terminal
    runTerminalNewShortcut({
      count: terminal.all().length,
      opened: panel.opened(),
      pending: terminal.pending,
      create: (options) => terminal.new(options),
      requestFocus: () => terminal.requestFocus(),
      open: () => panel.open(),
    })
  }

  const closeTerminal = () => {
    const id = terminal.active()
    if (!id) return
    if (terminalPanelOperationPending(terminal.pending, "close", id)) return
    // The panel observes the acknowledged PTY removal; failures keep it visible.
    void terminal.bind().close(id)
  }

  const chooseMcp = () => {
    void openDialog(
      () => import("@/components/dialog-select-mcp"),
      (x) => dialog.show(() => <x.DialogSelectMcp />),
    )
  }

  const toggleAutoAccept = () => {
    const sessionID = params.id
    if (sessionID) permission.toggleAutoAccept(sessionID, sdk().directory)
    else permission.toggleAutoAcceptDirectory(sdk().directory)

    const active = sessionID
      ? permission.isAutoAccepting(sessionID, sdk().directory)
      : permission.isAutoAcceptingDirectory(sdk().directory)
    showToast({
      title: active
        ? language.t("toast.permissions.autoaccept.on.title")
        : language.t("toast.permissions.autoaccept.off.title"),
      description: active
        ? language.t("toast.permissions.autoaccept.on.description")
        : language.t("toast.permissions.autoaccept.off.description"),
    })
  }

  const undo = async () => {
    const sessionID = params.id
    if (!sessionID) return
    const owner = sessionOwnership.capture()
    const source = sdk()
    const server = serverSDK()
    const revert = info()?.revert?.messageID
    const messages = userMessages()
    const message = findLast(messages, (x) => !revert || x.id < revert)
    if (!message) return
    try {
      if (sync().data.session_working(sessionID)) {
        await source.api.session.interrupt({ sessionID })
      }
      // The stop may finish after the user leaves this session. Do not start a
      // history operation after the original view has been retired.
      if (!owner.current()) return
      const result = await requestSessionRevert({
        options: controlOptions,
        api: server.operationsApi,
        server: server.scope,
        project: source.directory,
        location: { directory: source.directory },
        sessionID,
        messageID: message.id,
      })
      if (owner.current() && result.state === "status") {
        showControlOperationStatusNotice(result.status, (key) => language.t(key), controlApproval.open)
      }
    } catch (error) {
      if (!owner.current()) return
      showToast({
        variant: "error",
        title: language.t("common.requestFailed"),
        description: formatServerError(error, language.t),
      })
    }
  }

  const redo = async () => {
    const sessionID = params.id
    if (!sessionID) return
    const messages = userMessages()

    const revertMessageID = info()?.revert?.messageID
    if (!revertMessageID) return

    const next = messages.find((x) => x.id > revertMessageID)
    try {
      const common = {
        options: controlOptions,
        api: serverSDK().operationsApi,
        server: serverSDK().scope,
        project: sdk().directory,
        location: { directory: sdk().directory },
        sessionID,
      }
      const result = next
        ? await requestSessionRevert({ ...common, messageID: next.id })
        : await requestSessionUnrevert(common)
      if (result.state === "status") {
        showControlOperationStatusNotice(result.status, (key) => language.t(key), controlApproval.open)
      }
    } catch (error) {
      showToast({
        variant: "error",
        title: language.t("common.requestFailed"),
        description: formatServerError(error, language.t),
      })
    }
  }

  const compact = async () => {
    const sessionID = params.id
    if (!sessionID) return

    const model = local.model.current()
    if (!model) {
      showToast({
        title: language.t("toast.model.none.title"),
        description: language.t("toast.model.none.description"),
      })
      return
    }

    await sdk().api.session.compact({
      sessionID,
      model: { providerID: model.provider.id, modelID: model.id, variant: local.model.variant.current() },
    })
  }

  const fork = () => {
    void openDialog(
      () => import("@/components/dialog-fork"),
      (x) => dialog.show(() => <x.DialogFork />),
    )
  }

  const shareCmds = () => {
    if (!sharingEnabled()) return []
    const hasShareLink = !!info()?.share?.url
    return [
      sessionCommand({
        id: "session.share",
        title: hasShareLink ? language.t("session.share.copy.copyLink") : language.t("command.session.share"),
        description: hasShareLink
          ? language.t("toast.session.share.success.description")
          : language.t("command.session.share.description"),
        slash: "share",
        disabled: !info(),
        onSelect: () => runShareAction("share", hasShareLink),
      }),
      sessionCommand({
        id: "session.unshare",
        title: language.t("command.session.unshare"),
        description: language.t("command.session.unshare.description"),
        slash: "unshare",
        disabled: !info(),
        onSelect: () => runShareAction("unshare"),
      }),
    ]
  }

  const sessionCmds = () => [
    sessionCommand({
      id: "session.new",
      title: language.t("command.session.new"),
      keybind: "mod+shift+s",
      slash: "new",
      onSelect: (source) => {
        if (settings.general.newLayoutDesigns()) {
          command.trigger("tab.new", source)
          return
        }
        navigate(`/${params.dir}/session`)
      },
    }),
    sessionCommand({
      id: "session.undo",
      title: language.t("command.session.undo"),
      description: language.t("command.session.undo.description"),
      slash: "undo",
      disabled: !params.id || visibleUserMessages().length === 0,
      onSelect: undo,
    }),
    sessionCommand({
      id: "session.redo",
      title: language.t("command.session.redo"),
      description: language.t("command.session.redo.description"),
      slash: "redo",
      disabled: !params.id || !info()?.revert?.messageID,
      onSelect: redo,
    }),
    sessionCommand({
      id: "session.compact",
      title: language.t("command.session.compact"),
      description: language.t("command.session.compact.description"),
      slash: "compact",
      disabled: !params.id || visibleUserMessages().length === 0,
      onSelect: compact,
    }),
    sessionCommand({
      id: "session.fork",
      title: language.t("command.session.fork"),
      description: language.t("command.session.fork.description"),
      slash: "fork",
      disabled: !params.id || visibleUserMessages().length === 0,
      onSelect: fork,
    }),
  ]

  const fileCmds = () => {
    const tab = closableTab()
    return [
      fileCommand({
        id: "file.open",
        title: language.t("command.file.open"),
        description: language.t("palette.search.placeholder"),
        keybind: "mod+p",
        slash: "open",
        onSelect: openFile,
      }),
      tab &&
        fileCommand({
          id: "tab.close",
          title: language.t("command.tab.close"),
          keybind: "mod+w",
          onSelect: closeTab,
        }),
    ].filter((v) => !!v)
  }

  const contextCmds = () => [
    contextCommand({
      id: "context.addSelection",
      title: language.t("command.context.addSelection"),
      description: language.t("command.context.addSelection.description"),
      keybind: "mod+shift+l",
      disabled: !canAddSelectionContext(),
      onSelect: addSelection,
    }),
  ]

  const viewCmds = () => [
    viewCommand({
      id: "terminal.toggle",
      title: language.t("command.terminal.toggle"),
      keybind: "ctrl+`",
      slash: "terminal",
      onSelect: () => {
        if (view().terminal.opened()) {
          terminal.cancelFocus()
          view().terminal.close()
          return
        }
        terminal.requestFocus(terminal.active())
        view().terminal.open()
      },
    }),
    viewCommand({
      id: "review.toggle",
      title: language.t("command.review.toggle"),
      keybind: "mod+shift+r",
      onSelect: () => view().reviewPanel.toggle(),
    }),
    ...(shown()
      ? [
          viewCommand({
            id: "fileTree.toggle",
            title: language.t("command.fileTree.toggle"),
            keybind: "mod+\\",
            onSelect: () => layout.fileTree.toggle(),
          }),
        ]
      : []),
    viewCommand({
      id: "input.focus",
      title: language.t("command.input.focus"),
      keybind: "ctrl+l",
      onSelect: focusInput,
    }),
  ]

  const terminalCmds = () => [
    terminalCommand({
      id: "terminal.close",
      title: language.t("terminal.close"),
      keybind: "mod+w",
      hidden: true,
      when: (event) => event.target instanceof Element && !!event.target.closest('[data-component="terminal"]'),
      onSelect: closeTerminal,
    }),
    terminalCommand({
      id: "terminal.new",
      title: language.t("command.terminal.new"),
      description: language.t("command.terminal.new.description"),
      keybind: "ctrl+alt+t",
      onSelect: openTerminal,
    }),
  ]

  const messageCmds = () => [
    sessionCommand({
      id: "message.previous",
      title: language.t("command.message.previous"),
      description: language.t("command.message.previous.description"),
      keybind: "mod+alt+[",
      disabled: !params.id,
      onSelect: () => navigateMessageByOffset(-1),
    }),
    sessionCommand({
      id: "message.next",
      title: language.t("command.message.next"),
      description: language.t("command.message.next.description"),
      keybind: "mod+alt+]",
      disabled: !params.id,
      onSelect: () => navigateMessageByOffset(1),
    }),
  ]

  const mcpCmds = () => [
    mcpCommand({
      id: "mcp.toggle",
      title: language.t("command.mcp.toggle"),
      description: language.t("command.mcp.toggle.description"),
      keybind: "mod+;",
      slash: "mcp",
      onSelect: chooseMcp,
    }),
  ]

  const permissionsCmds = () => [
    permissionsCommand({
      id: "permissions.autoaccept",
      title: isAutoAcceptActive()
        ? language.t("command.permissions.autoaccept.disable")
        : language.t("command.permissions.autoaccept.enable"),
      keybind: "mod+shift+a",
      disabled: false,
      onSelect: toggleAutoAccept,
    }),
  ]

  command.register("session", () => [
    ...sessionCmds(),
    ...shareCmds(),
    ...fileCmds(),
    ...contextCmds(),
    ...viewCmds(),
    ...terminalCmds(),
    ...messageCmds(),
    ...mcpCmds(),
    ...permissionsCmds(),
  ])
}
