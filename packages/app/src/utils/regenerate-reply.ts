import type { OperationsApi } from "./server"
import type { ReplyRewindCondition } from "./server-compat"
import { isTransientBootstrapReadError } from "@/context/global-sync/bootstrap-read"

type Sessions = Pick<OperationsApi["sessions"], "rewindPreview" | "rewindApply">
type Preview = Awaited<ReturnType<Sessions["rewindPreview"]>>
type Receipt = Awaited<ReturnType<Sessions["rewindApply"]>>

export type RegenerateReplyRecovery = {
  readonly stage: "rewind" | "submit" | "refresh"
  readonly admitted: boolean
  readonly error?: unknown
  readonly ready: () => boolean
  readonly retry?: () => Promise<RegenerateReplyOutcome>
}

type RegenerateReplyOutcome = "admitted" | "cancelled" | "stale" | "superseded" | RegenerateReplyRecovery

/** Preview/cancel are read-only. Only an acknowledged conversation archive permits resending. */
export async function regenerateConversationReply(input: {
  readonly api: Sessions
  readonly target: { readonly sessionID: string; readonly messageID: string; readonly expectedDirectory: string }
  readonly receiptLookup?: { readonly requestID: string; readonly read: () => Promise<Receipt | null> }
  readonly current: () => boolean
  /** Admission requires idle state; a new Run becoming busy after its receipt is expected. */
  readonly ready?: () => boolean
  readonly confirm: (preview: Preview) => Promise<boolean>
  readonly rewindRead: (revision?: string) => () => Promise<unknown>
  readonly replacementVisible?: () => boolean
  readonly submit: (condition: ReplyRewindCondition) => Promise<unknown>
}): Promise<RegenerateReplyOutcome> {
  const canWrite = () => input.current() && (input.ready?.() ?? true)
  if (!canWrite()) return "stale" as const
  const preview = await input.api.rewindPreview(input.target)
  if (!canWrite()) return "stale" as const
  if (!preview.expectedRevision || preview.continuationSupported !== true)
    throw new Error("Update this connection's server to use reply regeneration safely.")
  if (!await input.confirm(preview)) return "cancelled" as const
  if (!canWrite()) return "stale" as const
  const lookup = preview.receiptSupported === true ? input.receiptLookup : undefined
  const awaitingReceipt = (error?: unknown): RegenerateReplyRecovery => ({
    stage: "rewind",
    admitted: false,
    error,
    ready: input.current,
    retry: async () => {
      if (!lookup || !input.current()) return "stale"
      let receipt: Receipt | null
      try {
        receipt = await lookup.read()
      } catch (error) {
        return input.current() ? awaitingReceipt(error) : "stale"
      }
      return receipt ? continueWithReceipt(receipt) : input.current() ? awaitingReceipt() : "stale"
    },
  })

  let receipt: Receipt
  try {
    receipt = await input.api.rewindApply({
      ...input.target, expectedLastSequence: preview.expectedLastSequence, expectedRevision: preview.expectedRevision,
      ...(lookup ? { requestID: lookup.requestID } : {}),
    })
  } catch (error) {
    if (!lookup || !isTransientBootstrapReadError(error)) throw error
    return input.current() ? awaitingReceipt(error) : "stale"
  }
  return continueWithReceipt(receipt)

  async function continueWithReceipt(receipt: Receipt): Promise<RegenerateReplyOutcome> {
    if (!input.current()) return "stale"
    if (receipt.checkpoint.sessionID !== input.target.sessionID || receipt.checkpoint.id !== preview.checkpoint.id)
      throw new Error("The rewind receipt did not match the approved conversation archive.")
    const read = input.rewindRead(receipt.afterRewind?.expectedRevision)
    const refresh = async (next: "admitted" | "superseded" | RegenerateReplyRecovery): Promise<RegenerateReplyOutcome> => {
      if (!input.current()) return next === "admitted" ? next : "stale"
      try {
        await read()
        return next
      } catch (error) {
        if (!input.current()) return "stale"
        if (error instanceof DOMException && error.name === "AbortError") return "superseded"
        return { stage: "refresh", admitted: next === "admitted", error, ready: input.current, retry: () => refresh(next) }
      }
    }
    const condition = receipt.afterRewind
    if (!condition || condition.checkpointID !== receipt.checkpoint.id || !/^[a-f0-9]{64}$/.test(condition.expectedRevision)) {
      return refresh({
        stage: "submit",
        admitted: false,
        error: new Error("The rewind receipt did not include a valid continuation."),
        ready: () => false,
      })
    }
    const send = async (manual = false): Promise<RegenerateReplyOutcome> => {
      if (!input.current()) return "stale"
      // A manual retry reuses the captured id and payload without applying another rewind.
      const retry = (error?: unknown): RegenerateReplyRecovery => ({
        stage: "submit",
        admitted: false,
        error,
        ready: canWrite,
        retry: () => send(true),
      })
      let next: "admitted" | RegenerateReplyRecovery = retry()
      if (manual) {
        const checked = await refresh(next)
        if (typeof checked === "string" || checked.stage !== "submit") return checked
        if (input.replacementVisible?.()) return "admitted"
      }
      if (canWrite()) {
        try {
          await input.submit(condition)
          next = "admitted"
        } catch (error) {
          const body = error instanceof Error && error.cause && typeof error.cause === "object" && "body" in error.cause
            ? error.cause.body
            : error
          if (body && typeof body === "object" && "_tag" in body && body._tag === "ConflictError" &&
              "resource" in body && body.resource === condition.checkpointID) {
            return refresh("superseded")
          }
          next = retry(error)
        }
      }
      // A first-prompt rewind can empty the timeline. Send before replacing the snapshot
      // when possible, but reconcile after every confirmed archive, even if send fails.
      return refresh(next)
    }
    return send()
  }
}
