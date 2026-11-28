import { Identifier } from "./id"

type ForkStorage = {
  getItem(key: string): string | null | Promise<string | null>
  setItem(key: string, value: string): void | Promise<void>
  removeItem(key: string): void | Promise<void>
}
type LegacyForkStorage = Pick<Storage, "getItem" | "removeItem">

export class SessionForkStorageError extends Error {
  constructor(cause: unknown) {
    super("Could not access the saved branch request", { cause })
  }
}

async function readStoredBranch(storage: Pick<ForkStorage, "getItem">, key: string) {
  const value = await storage.getItem(key)
  if (value !== null && !/^ses_[0-9a-z]{26}$/i.test(value)) throw new Error("Invalid stored branch ID")
  return value
}

/** A retry keeps the branch ID until its creation has been acknowledged. */
export function createSessionForkRequests(resolveStorage?: () => ForkStorage, resolveLegacyStorage?: () => LegacyForkStorage) {
  const pending = new Map<string, string>()
  return async <Result>(
    target: readonly string[],
    fork: (branchID: string) => Promise<Result>,
    acknowledge?: (result: Result) => boolean,
  ) => {
    const key = `arforge-session-fork:v1:${JSON.stringify(target)}`
    let storage: ForkStorage | undefined
    let legacy: LegacyForkStorage | undefined
    let branchID: string
    try {
      storage = resolveStorage?.()
      legacy = resolveLegacyStorage?.()
      const previous = storage ? await readStoredBranch(storage, key) : pending.get(key)
      const migrated = !previous && legacy ? await readStoredBranch(legacy, key) : undefined
      branchID = previous ?? migrated ?? Identifier.descending("session")
      if (!previous) {
        if (storage) await storage.setItem(key, branchID)
        else pending.set(key, branchID)
      }
    } catch (cause) {
      throw new SessionForkStorageError(cause)
    }
    const result = await fork(branchID)
    if (!(acknowledge?.(result) ?? true)) return result
    try {
      if (storage) {
        if (await readStoredBranch(storage, key) === branchID) {
          if (legacy?.getItem(key) === branchID) legacy.removeItem(key)
          await storage.removeItem(key)
        }
      } else if (pending.get(key) === branchID) pending.delete(key)
    } catch (cause) {
      throw new SessionForkStorageError(cause)
    }
    return result
  }
}
