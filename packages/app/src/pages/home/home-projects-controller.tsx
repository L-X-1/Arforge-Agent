import { useDirectoryPicker } from "@/components/directory-picker"
import { useServerManagementController } from "@/components/dialog-select-server"
import { useSettingsCommand } from "@/components/settings-dialog"
import { DialogServerV2 } from "@/components/settings-v2/dialog-server-v2"
import { type LocalProject } from "@/context/layout"
import { useLanguage } from "@/context/language"
import { useNotification } from "@/context/notification"
import { usePlatform } from "@/context/platform"
import { captureProjectMetadata } from "@/context/project-metadata"
import { ServerConnection, useServer } from "@/context/server"
import { closeHomeProject, errorMessage, homeProjectDirectories } from "@/pages/layout/helpers"
import { Persist, persisted } from "@/utils/persist"
import { pathKey } from "@/utils/path-key"
import { createScopeRequestGuard } from "@/utils/scope-request"
import { showToast } from "@/utils/toast"
import { feedbackUrl } from "@/utils/external-links"
import { useDialog } from "@arforge-ai/ui/context/dialog"
import { createEffect, createResource, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import type { HomeController } from "./home-controller"

export function createHomeProjectsController(home: HomeController) {
  const platform = usePlatform()
  const pickDirectory = useDirectoryPicker()
  const dialog = useDialog()
  const language = useLanguage()
  const notification = useNotification()
  const server = useServer()
  const openSettings = useSettingsCommand()
  const serverManagement = useServerManagementController({ navigateOnAdd: false })
  let disposed = false
  let editRun = 0
  const reopening = new Set<string>()
  const reopenGuard = createScopeRequestGuard(() => JSON.stringify([home.server.healthScope(), home.selection.value()]))
  createEffect(() => { reopenGuard.current() })
  onCleanup(() => { disposed = true })
  const [_state, setState, _, ready] = persisted(
    Persist.global("home.servers", ["home.servers.v1"]),
    createStore({ collapsed: {} as Record<string, boolean> }),
  )
  const [state] = createResource(
    () => ready.promise ?? Promise.resolve(),
    (promise) => promise.then(() => _state),
    { initialValue: _state },
  )
  function directories(project: LocalProject) {
    return [project.worktree, ...(project.sandboxes ?? [])]
  }

  function canRevealProject(conn: ServerConnection.Any) {
    return platform.platform === "desktop" && !!platform.openPath && ServerConnection.local(conn)
  }

  async function reopenProject(conn: ServerConnection.Any, directory: string, onOpened?: () => void) {
    if (home.server.health(conn)?.healthy === false) return
    const key = ServerConnection.key(conn)
    const path = pathKey(directory)
    const source = home.server.context(conn)
    const scope = reopenGuard.capture()
    const request = JSON.stringify([scope.generation, key, path])
    const current = () =>
      !disposed &&
      reopenGuard.isCurrent(scope) &&
      home.server.list().some((item) => ServerConnection.key(item) === key && home.server.context(item) === source) &&
      source.projects.recentlyClosed().some((project) => pathKey(project.worktree) === path)
    if (reopening.has(request) || !current()) return
    reopening.add(request)
    try {
      const access = source.sync.directoryAccess
      await access.check(directory, { force: true })
      if (!current()) return
      if (access.get(directory)?.status === "ready") {
        home.project.add(conn, [directory])
        onOpened?.()
        return
      }
      showToast({
        title: language.t("dialog.directory.readError"),
        description: directory,
        variant: "error",
        actions: [{
          label: language.t("common.retry"),
          onClick: () => { if (current()) void reopenProject(conn, directory, onOpened) },
        }],
      })
    } finally {
      reopening.delete(request)
    }
  }

  return {
    copy: {
      language,
    },
    selection: {
      value: home.selection.value,
    },
    server: {
      list: home.server.list,
      health: home.server.health,
      projects: home.project.forServer,
      recentlyClosed: (conn: ServerConnection.Any) => home.server.context(conn).projects.recentlyClosed(),
      collapsed: (conn: ServerConnection.Any) => state().collapsed[ServerConnection.key(conn)] ?? false,
      toggleCollapsed: (conn: ServerConnection.Any) => {
        const key = ServerConnection.key(conn)
        setState("collapsed", key, !state().collapsed[key])
      },
      canDefault: serverManagement.canDefault,
      defaultKey: serverManagement.defaultKey,
      setDefault: (conn: ServerConnection.Any | undefined) =>
        serverManagement.setDefault(conn ? ServerConnection.key(conn) : null),
      remove: (conn: ServerConnection.Any) => serverManagement.handleRemove(ServerConnection.key(conn)),
      edit: (conn: ServerConnection.Http) => dialog.show(() => <DialogServerV2 mode="edit" server={conn} />),
      focus: home.selection.focusServer,
    },
    project: {
      list: home.project.list,
      recentlyClosed: home.project.recentlyClosed,
      homedir: home.project.homedir,
      select: home.project.select,
      add: home.project.add,
      reopen: reopenProject,
      openNewSession: home.project.openProjectNewSession,
      edit: (conn: ServerConnection.Any, project: LocalProject) => {
        const key = ServerConnection.key(conn)
        const source = home.server.context(conn)
        const activeDialogID = dialog.active?.id
        const { url, username, password } = conn.http
        const origin = captureProjectMetadata(source, server.projects.forServer(key).list, project, () => {
          if (disposed || dialog.active?.id !== activeDialogID) return false
          const registered = server.list.find((item) => ServerConnection.key(item) === key)
          return (
            registered?.type === conn.type &&
            registered.http.url === url &&
            registered.http.username === username &&
            registered.http.password === password &&
            home.server.context(registered) === source
          )
        })
        if (!origin?.current()) return
        const run = ++editRun
        void import("@/components/dialog-edit-project-v2").then(({ DialogEditProjectV2 }) => {
          if (run !== editRun || !origin.current()) return
          dialog.showScoped(() => <DialogEditProjectV2 server={conn} project={project} />)
        })
      },
      unseenCount: (conn: ServerConnection.Any, project: LocalProject) => {
        const state = notification.ensureServerState(ServerConnection.key(conn))
        return directories(project).reduce((total, directory) => total + state.project.unseenCount(directory), 0)
      },
      clearNotifications: (conn: ServerConnection.Any, project: LocalProject) => {
        const state = notification.ensureServerState(ServerConnection.key(conn))
        directories(project)
          .filter((directory) => state.project.unseenCount(directory) > 0)
          .forEach((directory) => state.project.markViewed(directory))
      },
      choose: (conn: ServerConnection.Any) => {
        if (home.server.health(conn)?.healthy === false) return
        pickDirectory({
          server: conn,
          title: language.t("command.project.open"),
          multiple: true,
          onSelect: (result) => home.project.add(conn, homeProjectDirectories(result)),
        })
      },
      close: (conn: ServerConnection.Any, directory: string) => {
        const next = closeHomeProject(
          home.selection.value(),
          ServerConnection.key(conn),
          home.server.context(conn).projects,
          directory,
        )
        if (next) home.selection.set(next)
      },
      move: (conn: ServerConnection.Any, worktree: string, index: number) => {
        home.server.context(conn).projects.move(worktree, index)
      },
      canReveal: canRevealProject,
      reveal: (conn: ServerConnection.Any, project: LocalProject) => {
        if (!platform.openPath || !canRevealProject(conn)) return
        platform.openPath(project.worktree).catch((cause: unknown) =>
          showToast({
            title: language.t("common.requestFailed"),
            description: errorMessage(cause, language.t("common.requestFailed")),
          }),
        )
      },
    },
    utility: {
      settings: openSettings,
      help: () => {
        if (feedbackUrl) return platform.openLink(feedbackUrl)
        showToast({ title: "Feedback unavailable", description: "Configure VITE_ARFORGE_FEEDBACK_URL." })
      },
    },
  }
}

export type HomeProjectsController = ReturnType<typeof createHomeProjectsController>
