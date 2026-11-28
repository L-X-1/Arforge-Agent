import { useConfirmAction, confirmationSnapshot } from "@/components/confirm-action"
import { bindManagementApi, createManagementScope, loadManagementPartition } from "@/components/settings-v2/management-async"
import { ManagementStatus } from "@/components/settings-v2/management-status"
import "@/components/settings-v2/management-review.css"
import { isConflictError, isMessageNotFoundError } from "@arforge-ai/client/promise"
import { EditRequestID } from "@arforge-ai/schema/session-input"
import { Button } from "@arforge-ai/ui/button"
import { TextField } from "@arforge-ai/ui/text-field"
import { For, Show, onCleanup, onMount } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { useServerSDK } from "@/context/server-sdk"
import { isTransientBootstrapReadError } from "@/context/global-sync/bootstrap-read"
import type { OperationsApi } from "@/utils/server"
import { queuedActionReview, queuedEditReview } from "@/utils/queued-edit-review"
import { queuedEditReceiptText, queuedRemovalText, readQueuedActionReceipt, readQueuedEditReceipt } from "@/utils/queued-action-receipt"
import { useLanguage } from "@/context/language"
import { useSessionOperationsText } from "./session-operations-text"
import { useSessionOperationsAuxText } from "./session-operations-aux-text"

type QueueItem = Awaited<ReturnType<OperationsApi["sessions"]["promptQueueList"]>>[number]
type PendingEdit = { item: QueueItem; editRequestID: string }

export function SessionPromptQueueControl(props: { sessionID: string; disabled?: boolean }) {
  const serverSDK = useServerSDK()
  const confirmAction = useConfirmAction()
  const confirmCurrent = (message: string) => {
    const snapshot = confirmationSnapshot(state)
    if (snapshot === undefined) return Promise.resolve(false)
    return confirmAction(message, { isCurrent: () => !blocked() && confirmationSnapshot(state) === snapshot })
  }
  const language = useLanguage()
  const c = useSessionOperationsText()
  const aux = useSessionOperationsAuxText()
  const [state, setState] = createStore({
    loading: true,
    fresh: false,
    saving: false,
    checkingEdit: false,
    error: undefined as unknown,
    notice: "",
    items: [] as QueueItem[],
    editingItem: undefined as QueueItem | undefined,
    editingText: "",
    pendingEdit: undefined as PendingEdit | undefined,
    pendingRemoval: undefined as QueueItem | undefined,
  })
  const source = serverSDK()
  const sessionID = props.sessionID
  const scope = createManagementScope(source, sessionID, () => ({ source: serverSDK(), sessionID: props.sessionID }))
  onCleanup(scope.dispose)
  const scopedAPI = bindManagementApi(source.operationsApi.sessions, scope)
  const api = () => scopedAPI
  const working = () => state.saving || state.checkingEdit
  const blocked = () => !scope.live() || !!props.disabled || working() || state.loading || !state.fresh
  const refresh = () => loadManagementPartition(scope, "queue",
    () => api().promptQueueList({ sessionID }), {
      start: () => setState({ loading: true, fresh: false, error: "" }),
      commit: (items) => setState({ items: [...items], fresh: true }),
      fail: (error) => setState("error", error),
      finish: () => setState("loading", false),
    })
  const cancelEdit = () => setState({ editingItem: undefined, editingText: "", pendingEdit: undefined })
  const missingQueueItem = (error: unknown, item: QueueItem) =>
    isMessageNotFoundError(error) && error.sessionID === sessionID && error.messageID === item.id
  const edit = (item: QueueItem) => setState({ editingItem: item, editingText: item.prompt.text })
  const sameAdmission = (left: QueueItem, right: QueueItem) => left.id === right.id && left.admittedSeq === right.admittedSeq
  const editCopy = () => queuedEditReceiptText(language.locale())
  const canSaveEdit = () => {
    const item = state.editingItem
    return !blocked() && !state.pendingEdit && !!item && !!state.editingText.trim() &&
      state.items.some((queued) => sameAdmission(queued, item))
  }
  const checkEdit = async ({ item, editRequestID }: PendingEdit) => {
    setState({ checkingEdit: true, error: "" })
    try {
      const committed = await readQueuedEditReceipt(api(), {
        sessionID,
        messageID: item.id,
        expectedAdmittedSeq: item.admittedSeq,
        editRequestID,
      })
      if (!scope.live() || committed === undefined) return

      if (committed) {
        cancelEdit()
        setState("notice", editCopy().confirmed)
        await refresh()
        return
      }

      if (!await refresh() || !scope.live()) return
      const latest = state.items.find((queued) => sameAdmission(queued, item))
      setState("pendingEdit", undefined)
      if (latest) setState("editingItem", reconcile(latest))
      setState("notice", latest ? editCopy().review : editCopy().unavailable)
    } finally {
      if (scope.live()) setState("checkingEdit", false)
    }
  }
  const retryEditCheck = () => {
    const pending = state.pendingEdit
    if (!pending || working() || state.loading || !scope.live()) return
    void checkEdit(pending)
  }
  const saveEdit = async () => {
    const item = state.editingItem
    const text = state.editingText.trim()
    if (!item || !canSaveEdit()) return
    const editRequestID = EditRequestID.create()
    setState({ saving: true, error: "", notice: "" })
    try {
      const updated = await api().promptQueueUpdate({
        sessionID,
        messageID: item.id,
        expectedAdmittedSeq: item.admittedSeq,
        expectedEditRevision: item.editRevision,
        editRequestID,
        prompt: { ...item.prompt, text },
      })
      setState("items", (items) => items.map((candidate) => (candidate.id === updated.id ? updated : candidate)))
      cancelEdit()
      setState("notice", editCopy().saved)
    } catch (error) {
      if (!scope.live()) return
      if (isTransientBootstrapReadError(error)) {
        const pending = { item, editRequestID }
        setState("pendingEdit", pending)
        await checkEdit(pending)
        return
      }
      if (missingQueueItem(error, item)) {
        if (await refresh() && scope.live()) setState("notice", queuedActionReview(language.locale()))
        return
      }
      if (isConflictError(error) && await refresh() && scope.live()) {
        const saved = state.items.find((queued) => sameAdmission(queued, item))
        if (saved?.editRevision && saved.editRevision !== item.editRevision) {
          setState("editingItem", reconcile(saved))
          setState("notice", queuedEditReview(language.locale(), saved.prompt.text))
          return
        }
      }
      if (scope.live()) setState({ error, fresh: false })
    } finally {
      if (scope.live()) setState("saving", false)
    }
  }
  const removalTarget = (item: QueueItem) => ({
    sessionID,
    messageID: item.id,
    expectedAdmittedSeq: item.admittedSeq,
    expectedEditRevision: item.editRevision,
  })
  const removalCopy = () => queuedRemovalText(language.locale())
  const settleRemoval = (item: QueueItem) => {
    setState("items", (items) => items.filter((candidate) => !sameAdmission(candidate, item)))
    if (state.editingItem && sameAdmission(state.editingItem, item)) cancelEdit()
    setState({ notice: removalCopy().confirmed, pendingRemoval: undefined })
  }
  const retryRemoval = async () => {
    const item = state.pendingRemoval
    if (!item || working() || state.loading || !scope.live()) return
    setState("saving", true)
    try {
      if (await readQueuedActionReceipt(api(), removalTarget(item), "delete") && scope.live()) settleRemoval(item)
    } finally {
      if (scope.live()) setState("saving", false)
    }
  }
  const remove = async (item: QueueItem) => {
    if (blocked()) return
    const target = removalTarget(item)
    if (!await confirmCurrent(`Remove queued prompt “${item.prompt.text.slice(0, 80)}”?`)) return
    setState({ saving: true, error: "", notice: "", pendingRemoval: undefined })
    try {
      await api().promptQueueRemove(target)
      if (scope.live()) settleRemoval(item)
    } catch (error) {
      if (!scope.live()) return
      if (item.editRevision !== undefined && isTransientBootstrapReadError(error)) {
        const committed = await readQueuedActionReceipt(api(), target, "delete")
        if (!scope.live()) return
        if (committed) settleRemoval(item)
        else {
          setState("pendingRemoval", item)
          await refresh()
        }
        return
      }
      if (isConflictError(error) || missingQueueItem(error, item)) {
        const refreshed = await refresh()
        if (scope.live() && refreshed) setState("notice", queuedActionReview(language.locale()))
        return
      }
      if (scope.live()) setState({ error, fresh: false })
    } finally {
      if (scope.live()) setState("saving", false)
    }
  }

  onMount(() => void refresh())
  onCleanup(source.event.listen(({ details }) => {
    const event = details.current
    if (!scope.live() || working()) return
    if (details.type === "server.connected" || (event?.type === "session.next.rewind.recorded" && event.data.sessionID === sessionID)) {
      void refresh()
    }
  }))

  return (
    <section
      id="session-followup-queue"
      class="flex flex-col gap-3 border-t border-border-weak-base pt-5"
      aria-labelledby="session-followup-queue-title"
      aria-busy={state.loading || working()}
    >
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 id="session-followup-queue-title" class="text-14-medium text-text-strong">
            {c().promptQueue}
          </h2>
          <p class="mt-1 text-12-regular text-text-weak">{c().queueDescription}</p>
        </div>
        <Button size="small" variant="ghost" disabled={state.loading || working()} onClick={() => void refresh()}>
          {language.t("controlCenter.m020")}
        </Button>
      </div>
      <ManagementStatus
        loading={state.loading}
        refreshing={state.checkingEdit}
        saving={state.saving && !state.checkingEdit}
        error={state.error}
        notice={state.notice}
        onRetry={() => void refresh()}
      />
      <Show when={state.pendingRemoval}>
        <div class="flex flex-wrap items-center justify-between gap-2 text-12-regular text-text-weak">
          <span role="status">{removalCopy().pending}</span>
          <Button type="button" size="small" variant="ghost" disabled={state.loading || working()} onClick={() => void retryRemoval()}>
            {removalCopy().retry}
          </Button>
        </div>
      </Show>
      <Show when={state.editingItem}>
        <div class="flex flex-col gap-3 rounded-md border border-border-weak-base p-3">
          <TextField
            label={editCopy().draft}
            multiline
            value={state.editingText}
            onChange={(value) => setState("editingText", value)}
            disabled={!scope.live()}
            readOnly={working() || !!state.pendingEdit}
          />
          <Show when={state.pendingEdit}>
            <p role="status" class="text-12-regular text-text-weak">{editCopy().pending}</p>
          </Show>
          <div class="flex flex-wrap gap-2">
            <Show when={state.pendingEdit} fallback={
              <Button type="button" size="small" variant="secondary" disabled={!canSaveEdit()} onClick={() => void saveEdit()}>
                {language.t("common.save")}
              </Button>
            }>
              <Button type="button" size="small" variant="secondary" disabled={state.loading || working()} onClick={retryEditCheck}>
                {editCopy().retry}
              </Button>
            </Show>
            <Button type="button" size="small" variant="ghost" disabled={working()} onClick={cancelEdit}>
              {language.t("common.cancel")}
            </Button>
          </div>
        </div>
      </Show>
      <For each={state.items}>
        {(item, index) => (
          <article class="flex flex-wrap items-start justify-between gap-3 rounded-md border border-border-weak-base p-3">
            <div class="min-w-0 flex-1">
              <div class="text-10-regular text-text-weak">
                #{index() + 1} · {aux().admittedSequence} {item.admittedSeq} · {item.delivery}
              </div>
              <p class="mt-1 whitespace-pre-wrap break-words text-12-regular text-text-strong">{item.prompt.text}</p>
            </div>
            <div class="flex gap-2">
              <Button size="small" variant="ghost" disabled={blocked() || !!state.editingItem} onClick={() => edit(item)}>
                {language.t("common.edit")}
              </Button>
              <Button size="small" variant="ghost" disabled={blocked() || !!state.pendingEdit} onClick={() => void remove(item)}>
                {language.t("common.delete")}…
              </Button>
            </div>
          </article>
        )}
      </For>
      <Show when={!state.loading && !state.error && state.items.length === 0}>
        <p class="text-12-regular text-text-weak">{aux().noQueuedPrompts}</p>
      </Show>
    </section>
  )
}
