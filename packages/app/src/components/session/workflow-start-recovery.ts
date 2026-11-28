import { Schema } from "effect"
import { pathKey } from "@/utils/path-key"
import { ScopedKey, type ServerScope } from "@/utils/server-scope"

const Receipt = Schema.Struct({
  path: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(1_000)),
  runID: Schema.String.check(Schema.isPattern(/^run_workflow_[0-9a-f]{32}$/)),
  permissionMode: Schema.Literals(["plan", "acceptEdits", "fullAccess"]),
  maxParallel: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 })),
})
const decodeReceipts = Schema.decodeUnknownSync(Schema.Array(Receipt))
export type WorkflowStartReceipt = typeof Receipt.Type

export function createWorkflowStartRecovery(
  source: { server: ServerScope; account: string; directory: string; workspace?: string; sessionID?: string },
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> | undefined,
) {
  const key = "arforge.workflow-start.v1:" + encodeURIComponent(
    ScopedKey.from(source.server, source.account, pathKey(source.directory), source.workspace ?? "", source.sessionID ?? ""),
  )
  const list = () => {
    try {
      const value = storage?.getItem(key)
      return value ? decodeReceipts(JSON.parse(value)) : []
    } catch {
      return []
    }
  }
  const save = (receipts: readonly WorkflowStartReceipt[]) => {
    try {
      if (receipts.length) storage?.setItem(key, JSON.stringify(receipts))
      else storage?.removeItem(key)
    } catch {
      // Keep the mounted panel usable when the browser blocks session storage.
    }
  }
  return {
    list,
    remember({ path, runID, permissionMode, maxParallel }: WorkflowStartReceipt) {
      save([...list().filter((item) => item.path !== path), { path, runID, permissionMode, maxParallel }])
    },
    forget(path: string, runID: string) {
      const receipts = list()
      const remaining = receipts.filter((item) => !(item.path === path && item.runID === runID))
      if (remaining.length !== receipts.length) save(remaining)
    },
  }
}
