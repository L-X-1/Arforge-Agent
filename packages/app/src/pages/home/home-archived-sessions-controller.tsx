import { type GlobalSession } from "@arforge-ai/sdk/v2/client"
import { useDialog } from "@arforge-ai/ui/context/dialog"
import { ButtonV2 } from "@arforge-ai/ui/v2/button-v2"
import { DialogFooter, DialogHeader, DialogTitleGroup, DialogV2 } from "@arforge-ai/ui/v2/dialog-v2"
import { useQuery, useQueryClient } from "@tanstack/solid-query"
import { createEffect, createMemo, createSignal, on, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { isTransientBootstrapReadError } from "@/context/global-sync/bootstrap-read"
import { homeArchivedSessionsKey, refreshHomeArchiveQueries } from "@/context/global-sync/home-archive-queries"
import { useLanguage } from "@/context/language"
import { ServerConnection } from "@/context/server"
import { errorMessage } from "@/pages/layout/helpers"
import { pathKey } from "@/utils/path-key"
import { createScopeRequestGuard, type ScopeRequestToken } from "@/utils/scope-request"
import { readSessionDeletionStatus } from "@/utils/session-deletion-status"
import { sessionTitle } from "@/utils/session-title"
import { showToast } from "@/utils/toast"
import type { HomeController } from "./home-controller"
import {
  buildHomeArchivedSessionRecords,
  filterHomeArchivedSessionRecords,
  type HomeArchivedSessionRecord,
  unarchiveSessionTime,
} from "./home-archived-sessions-model"

type NullableArchiveTime = { archived: number | null }

type ArchiveAction = "restore" | "delete"
type ArchiveCheck = {
  action: ArchiveAction
  session: GlobalSession
  scope: ScopeRequestToken
}

/**
 * The server accepts `time.archived: null` as the unarchive operation. The
 * generated SDK declaration has not yet reflected that nullable field, so
 * keep the compatibility boundary here rather than changing the payload to
 * `undefined` (which would omit the operation entirely).
 */
function updateSessionArchiveTime(
  update: (input: { sessionID: string; directory: string; time: { archived?: number } }) => Promise<unknown>,
  input: { sessionID: string; directory: string; time: NullableArchiveTime },
) {
  return update(input as { sessionID: string; directory: string; time: { archived?: number } })
}

export function createHomeArchivedSessionsController(home: HomeController) {
  const language = useLanguage()
  const dialog = useDialog()
  const queryClient = useQueryClient()
  const [query, setQuery] = createSignal("")
  const [state, setState] = createStore<{
    pending?: { id: string; action: ArchiveAction }
    checks: ArchiveCheck[]
  }>({ checks: [] })
  const guard = createScopeRequestGuard(() => String(home.server.healthScope()))
  let confirmation: ReturnType<typeof dialog.showScoped> | undefined
  createEffect(
    on(home.server.healthScope, () => {
      guard.current()
      setState({ checks: [], pending: undefined })
      confirmation?.discard()
    }, { defer: true }),
  )
  onCleanup(() => {
    guard.invalidate()
    confirmation?.discard()
  })

  const load = useQuery(() => {
    const ctx = home.server.focusedContext()
    const source = ctx ? ServerConnection.key(ctx.sdk.server) : home.selection.value().server
    return {
      queryKey: homeArchivedSessionsKey(source),
      enabled: !!ctx,
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        if (!ctx) return []
        const result = await ctx.sdk.client.experimental.session.list(
          { roots: true, archived: true, limit: 5_000 },
          { signal },
        )
        return buildHomeArchivedSessionRecords(result.data ?? [])
      },
      retry: false,
      staleTime: 15_000,
      refetchOnMount: true,
      refetchOnReconnect: true,
    }
  })
  const records = createMemo(() => load.data ?? [])
  const filtered = createMemo(() => filterHomeArchivedSessionRecords(records(), query()))
  const checkFor = (id: string) => state.checks.find((check) => check.session.id === id)
  const actionDisabled = (session: GlobalSession) => !!state.pending || !!checkFor(session.id)

  const fail = (cause: unknown, title: string) =>
    showToast({
      title,
      description: errorMessage(cause, title),
    })

  const isRestored = async (
    ctx: NonNullable<ReturnType<HomeController["server"]["focusedContext"]>>,
    check: ArchiveCheck,
  ) => {
    const { id, directory, workspaceID } = check.session
    const { data } = await ctx.sdk.client.session.get(
      { sessionID: id, directory, workspace: workspaceID },
      { throwOnError: false },
    )
    if (
      !data || data.id !== id || pathKey(data.directory) !== pathKey(directory) ||
      data.workspaceID !== workspaceID || !data.time
    ) throw new Error("Could not identify the restored session")
    const archived = data.time.archived
    if (archived != null && typeof archived !== "number") throw new Error("Invalid archive timestamp")
    return archived == null
  }

  const verifyAction = async (check: ArchiveCheck) => {
    const ctx = home.server.focusedContext()
    if (!ctx || !guard.isCurrent(check.scope)) return
    const { id } = check.session
    const current = () => guard.isCurrent(check.scope)
    try {
      const done = check.action === "delete"
        ? await readSessionDeletionStatus(ctx.sdk, check.session, current) === "deleted"
        : await isRestored(ctx, check)
      if (!current()) return
      const source = ServerConnection.key(ctx.sdk.server)
      setState("checks", (checks) => checks.filter((value) => value.session.id !== id))
      await refreshHomeArchiveQueries(queryClient, source)
      if (!guard.isCurrent(check.scope)) return
      const title = check.action === "delete"
        ? done ? "home.archived.deleted" : "home.archived.deleteStillExists"
        : done ? "home.archived.restored" : "home.archived.restoreStillArchived"
      showToast({ title: language.t(title), variant: done ? "success" : undefined })
    } catch {
      if (guard.isCurrent(check.scope) && !checkFor(id)) setState("checks", (checks) => [...checks, check])
    }
  }

  const retryCheck = async (id: string) => {
    const check = checkFor(id)
    if (!check || state.pending || !guard.isCurrent(check.scope)) return
    setState("pending", { id, action: check.action })
    try {
      await verifyAction(check)
    } finally {
      if (guard.isCurrent(check.scope)) setState("pending", undefined)
    }
  }

  const restore = async (record: HomeArchivedSessionRecord) => {
    if (actionDisabled(record.session)) return
    const ctx = home.server.focusedContext()
    if (!ctx) return
    const source = ServerConnection.key(ctx.sdk.server)
    const scope = guard.capture()
    setState("pending", { id: record.session.id, action: "restore" })
    try {
      await updateSessionArchiveTime(ctx.sdk.client.session.update.bind(ctx.sdk.client.session), {
        sessionID: record.session.id,
        directory: record.session.directory,
        time: unarchiveSessionTime,
      })
      await refreshHomeArchiveQueries(queryClient, source)
      if (guard.isCurrent(scope)) showToast({ title: language.t("home.archived.restored"), variant: "success" })
    } catch (cause) {
      if (!guard.isCurrent(scope)) return
      if (isTransientBootstrapReadError(cause)) await verifyAction({ action: "restore", session: record.session, scope })
      else fail(cause, language.t("home.archived.restoreFailed"))
    } finally {
      if (guard.isCurrent(scope)) setState("pending", undefined)
    }
  }

  const remove = async (record: HomeArchivedSessionRecord, scope: ScopeRequestToken, close: () => void) => {
    if (!guard.isCurrent(scope) || actionDisabled(record.session)) return
    const ctx = home.server.focusedContext()
    if (!ctx) return
    const source = ServerConnection.key(ctx.sdk.server)
    setState("pending", { id: record.session.id, action: "delete" })
    try {
      const result = await ctx.sdk.client.session.delete({
        sessionID: record.session.id,
        directory: record.session.directory,
        workspace: record.session.workspaceID,
      })
      close()
      if (result.data !== true) {
        if (guard.isCurrent(scope)) await verifyAction({ action: "delete", session: record.session, scope })
        return
      }
      await refreshHomeArchiveQueries(queryClient, source)
      if (guard.isCurrent(scope)) showToast({ title: language.t("home.archived.deleted"), variant: "success" })
    } catch (cause) {
      if (!guard.isCurrent(scope)) return
      if (isTransientBootstrapReadError(cause)) {
        close()
        await verifyAction({ action: "delete", session: record.session, scope })
      } else fail(cause, language.t("session.delete.failed.title"))
    } finally {
      if (guard.isCurrent(scope)) setState("pending", undefined)
    }
  }

  const confirmRemove = (record: HomeArchivedSessionRecord) => {
    if (actionDisabled(record.session)) return
    const name = sessionTitle(record.session.title) || record.session.id
    const scope = guard.capture()
    let handle: ReturnType<typeof dialog.showScoped>
    const close = () => handle.close()
    handle = dialog.showScoped(() => (
      <DialogV2 fit>
        <DialogHeader hideClose>
          <DialogTitleGroup
            title={language.t("home.archived.delete.title")}
            description={language.t("home.archived.delete.confirm", { name })}
          />
        </DialogHeader>
        <DialogFooter>
          <ButtonV2 variant="ghost" onClick={close}>
            {language.t("common.cancel")}
          </ButtonV2>
          <ButtonV2 variant="danger" disabled={actionDisabled(record.session)} onClick={() => void remove(record, scope, close)}>
            {language.t("home.archived.delete.button")}
          </ButtonV2>
        </DialogFooter>
      </DialogV2>
    ), () => { if (confirmation === handle) confirmation = undefined })
    confirmation = handle
  }

  return {
    copy: { language },
    data: {
      records,
      filtered,
      count: () => records().length,
      hasSnapshot: () => load.data !== undefined,
      fetching: () => load.isFetching,
      loading: () => load.isLoading,
      error: () => load.isError,
      retry: () => {
        if (!load.isError || load.isFetching || !home.server.focusedContext()) return
        void load.refetch({ cancelRefetch: false })
      },
    },
    query: {
      value: query,
      set: setQuery,
    },
    session: {
      actionDisabled,
      checks: () => state.checks,
      checkBusy: () => !!state.pending,
      retryCheck,
      pending: (session: GlobalSession, action?: ArchiveAction) => {
        const current = state.pending
        return current?.id === session.id && (!action || current.action === action)
      },
      restore,
      confirmRemove,
    },
  }
}

export type HomeArchivedSessionsController = ReturnType<typeof createHomeArchivedSessionsController>
