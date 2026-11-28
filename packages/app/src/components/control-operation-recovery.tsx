import { createEffect, onCleanup } from "solid-js"
import { useControlApprovalLauncher } from "@/components/control-approval/control-approval-center"
import { useGlobal } from "@/context/global"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { principalStorage } from "@/utils/persist"
import { authTokenFromCredentials } from "@/utils/server"
import { showControlOperationStatusNotice } from "@/utils/control-operation-notice"
import { controlOperationLocationKey } from "@/utils/control-operation-intent"
import {
  startControlOperationRecovery,
  type ControlOperationRecoveryTarget,
  type ControlOperationStatusLookup,
} from "@/utils/control-operation-recovery"

function statusLookup(input: {
  readonly baseUrl: string
  readonly username?: string
  readonly password?: string
  readonly signal: AbortSignal
}): ControlOperationStatusLookup {
  return async (request) => {
    const url = new URL(`/experimental/control-operation/${encodeURIComponent(request.requestID)}`, input.baseUrl)
    url.searchParams.set("directory", request.location)
    url.searchParams.set("operation", request.operation)
    const response = await fetch(url, {
      signal: input.signal,
      credentials: "include",
      headers: input.password
        ? { Authorization: `Basic ${authTokenFromCredentials({ username: input.username, password: input.password })}` }
        : undefined,
    })
    if (!response.ok) throw new Error("Control operation status is unavailable")
    return response.json()
  }
}

/**
 * App-root recovery host. It intentionally lives outside either layout and
 * reports server-backed phase for every configured server, not just the
 * selected one. It never resumes or mutates from a browser intent.
 */
export function ControlOperationRecovery() {
  const global = useGlobal()
  const language = useLanguage()
  const approval = useControlApprovalLauncher()
  const storage = principalStorage(usePlatform())
  const announced = new Set<string>()

  createEffect(() => {
    const controller = new AbortController()
    onCleanup(() => controller.abort())
    const targets = global.servers.list().map((connection) => {
      const sdk = global.ensureServerCtx(connection).sdk
      return {
        scope: sdk.scope,
        sdk,
        lookup: statusLookup({ baseUrl: connection.http.url, ...connection.http, signal: controller.signal }),
      } satisfies ControlOperationRecoveryTarget & { sdk: typeof sdk }
    })

    void startControlOperationRecovery(targets, { storage, signal: controller.signal })
      .then(async ({ corruptKeys, unavailableServerScopes, blockedServerScopes, statuses }) => {
        if (controller.signal.aborted) return
        if (corruptKeys.length > 0) {
          console.warn("Corrupt control-operation intents require user cleanup", { keys: corruptKeys })
        }
        if (unavailableServerScopes.length > 0) {
          console.warn("Control-operation intents are waiting for unavailable configured servers", {
            scopes: unavailableServerScopes,
          })
        }
        if (blockedServerScopes.length > 0) {
          console.warn("Control-operation recovery is blocked until an authoritative run status is available", {
            scopes: blockedServerScopes,
          })
        }
        if (statuses.length > 0) {
          for (const { scope, location, sessionID, status } of statuses) {
            const key = JSON.stringify([scope, status.requestID, status.phase])
            if (announced.has(key)) continue
            let openApprovals: (() => void) | undefined
            const source = targets.find((target) => target.scope === scope)
            if (source && sessionID && (status.canApprove || status.phase === "preparing")) {
              // Stored intents normalize Windows paths for hashing. Approval reads
              // use the Session's actual directory spelling on this connection.
              const session = await source.sdk.operationsApi.sessions.get({ sessionID }, { signal: controller.signal })
                .catch(() => undefined)
              if (controller.signal.aborted) return
              if (session?.id === sessionID && controlOperationLocationKey(session.location.directory) === location) {
                approval.registerLocation(session.location.directory, source.scope)
                openApprovals = approval.open
              }
            }
            announced.add(key)
            showControlOperationStatusNotice(status, (message) => language.t(message), openApprovals)
          }
          console.info("Control-operation recovery loaded server-backed phases", {
            statuses: statuses.map(({ scope, status }) => ({
              scope,
              requestID: status.requestID,
              operation: status.operation,
              phase: status.phase,
            })),
          })
        }
      })
      .catch((error) => {
        if (!controller.signal.aborted) console.warn("Control-operation recovery could not start", error)
      })
  })

  return null
}
