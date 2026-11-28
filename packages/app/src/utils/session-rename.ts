import { isConflictError } from "@arforge-ai/client/promise"
import { isTransientBootstrapReadError } from "@/context/global-sync/bootstrap-read"
import type { ServerSDK } from "@/context/server-sdk"
import { pathKey } from "./path-key"

type SessionSource = { id: string; directory: string; workspaceID?: string }
type RenameSDK = Pick<ServerSDK, "protocol" | "createClient">

class RenameReceiptError extends Error {
  constructor(readonly savedTitle: string | undefined, cause: unknown) {
    super("The session rename result could not be confirmed", { cause })
  }
}

async function readSessionTitle(sdk: RenameSDK, origin: SessionSource, current: () => boolean) {
  const protocol = await sdk.protocol
  if (!current()) return
  const client = sdk.createClient({
    directory: origin.directory,
    experimental_workspaceID: origin.workspaceID,
    throwOnError: true,
  })
  const target = { sessionID: origin.id }
  const matches = (session: SessionSource & { title: string }) =>
    session.id === origin.id &&
    pathKey(session.directory) === pathKey(origin.directory) &&
    session.workspaceID === origin.workspaceID
  if (protocol === "v2") {
    const saved = (await client.v2.session.get(target)).data?.data
    if (saved && matches({ id: saved.id, ...saved.location, title: saved.title })) return saved.title
    return
  }
  const saved = (await client.session.get(target)).data
  if (saved && matches(saved)) return saved.title
}

export async function renameSessionWithReceipt(
  sdk: RenameSDK,
  origin: SessionSource,
  title: string,
  current: () => boolean,
  rename: () => Promise<unknown>,
) {
  try {
    await rename()
  } catch (error) {
    if (!current() || !isTransientBootstrapReadError(error)) throw error
    const saved = await readSessionTitle(sdk, origin, current).catch(() => undefined)
    if (!current()) throw error
    if (saved === title) return
    throw new RenameReceiptError(saved, error)
  }
}

export async function readRenameConflict(
  error: unknown,
  sdk: RenameSDK,
  origin: SessionSource,
  expectedTitle: string,
  current: () => boolean,
) {
  if (!(error instanceof RenameReceiptError) && !isConflictError(error)) return
  const saved = error instanceof RenameReceiptError
    ? error.savedTitle
    : await readSessionTitle(sdk, origin, current).catch(() => undefined)
  if (current() && saved !== expectedTitle) return saved
}

export function renameReceiptNotice(error: unknown, locale: string) {
  if (!(error instanceof RenameReceiptError)) return
  if (error.savedTitle === undefined) {
    if (locale === "zh") return "暂时无法确认名称是否已保存。请检查当前名称后再重试。"
    if (locale === "zht") return "暫時無法確認名稱是否已儲存。請檢查目前名稱後再重試。"
    return "Could not confirm whether the name was saved. Check the current name before retrying."
  }
  if (locale === "zh") return "服务器上的名称仍为原名。可以重新保存。"
  if (locale === "zht") return "伺服器上的名稱仍為原名。可以重新儲存。"
  return "The saved name is unchanged. You can save again."
}

export function renameConflictNotice(locale: string, current: string) {
  if (locale === "zh") return `当前名称为「${current}」。请检查你的修改，再确认保存。`
  if (locale === "zht") return `目前名稱為「${current}」。請檢查你的修改，再確認儲存。`
  return `The current name is “${current}”. Review your changes before saving again.`
}
