import type { OperationsApi } from "./server"
import {
  beginControlOperation,
  runControlOperation,
  settleControlOperation,
  validateServerControlOperationStatus,
  type ControlOperationRunResult,
  type ControlOperationOptions,
  type ControlOperationSpec,
} from "./control-operation-intent"
import { pathKey } from "./path-key"

type Location = { readonly directory: string; readonly workspace?: string }

type Common = {
  readonly api: OperationsApi
  readonly server: string
  readonly project: string
  readonly location: Location
  readonly sessionID: string
  readonly options: ControlOperationOptions
}

type HistoryChange =
  | Pick<Extract<ControlOperationSpec, { kind: "session.revert" }>, "kind" | "input">
  | Pick<Extract<ControlOperationSpec, { kind: "session.unrevert" }>, "kind" | "input">

async function requestHistoryChange(
  input: Common,
  change: HistoryChange,
): Promise<ControlOperationRunResult<true>> {
  const spec: ControlOperationSpec = {
    ...change,
    server: input.server,
    project: input.project,
    location: input.location.directory,
  }
  const operations = input.api.controlledSessions
  let intent = await beginControlOperation(spec, input.options)
  if (intent.existing) {
    // An unreadable receipt may mean the original request never arrived.
    // In that case only the original alias can be presented again.
    const receipt = await operations.status({
      ...input.location,
      requestID: intent.requestID,
      operation: change.kind,
    }).catch(() => undefined)
    if (receipt !== undefined) {
      const status = validateServerControlOperationStatus(receipt, {
        requestID: intent.requestID,
        operation: change.kind,
      })
      if (status.result) {
        const session = await input.api.sessions.get({ sessionID: input.sessionID })
        if (
          session.id !== input.sessionID ||
          pathKey(session.location.directory) !== pathKey(input.location.directory) ||
          (input.location.workspace !== undefined && session.location.workspaceID !== input.location.workspace)
        ) {
          throw new Error("The session state does not match the original history operation")
        }
        const alreadyApplied = change.kind === "session.revert"
          ? session.revert?.messageID === change.input.messageID && session.revert.partID === change.input.partID
          : !session.revert
        settleControlOperation(intent, input.options)
        if (alreadyApplied) return { state: "completed", value: true }
      } else if (status.phase === "cancelled" && status.recovery === "none") {
        settleControlOperation(intent, input.options)
      } else {
        return { state: "status", status }
      }
      intent = await beginControlOperation(spec, input.options)
    }
  }
  return runControlOperation<true>(intent, (requestID) => {
    const request = { ...input.location, requestID }
    return change.kind === "session.revert"
      ? operations.revert({ ...request, ...change.input })
      : operations.unrevert({ ...request, ...change.input })
  }, input.options)
}

export function requestSessionRevert(input: Common & { readonly messageID: string; readonly partID?: string }) {
  return requestHistoryChange(input, {
    kind: "session.revert",
    input: { sessionID: input.sessionID, messageID: input.messageID, partID: input.partID },
  })
}

export function requestSessionUnrevert(input: Common) {
  return requestHistoryChange(input, { kind: "session.unrevert", input: { sessionID: input.sessionID } })
}
