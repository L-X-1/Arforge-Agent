const key = "arforge.file-editor.reload"
type StorageAccess = Pick<Storage, "getItem" | "setItem" | "removeItem">
type Source = { route: string; fileIdentity: string }

export function prepareEditorReload(source: Source, storage: StorageAccess = window.sessionStorage) {
  const value = JSON.stringify({ ...source, expiresAt: Date.now() + 5 * 60_000 })
  storage.setItem(key, value)
  return () => {
    if (storage.getItem(key) === value) storage.removeItem(key)
  }
}

export function takeEditorReload(source: Source, storage?: StorageAccess) {
  try {
    const target = storage ?? window.sessionStorage
    const value = target.getItem(key)
    if (!value) return false
    const intent: unknown = JSON.parse(value)
    if (
      !intent ||
      typeof intent !== "object" ||
      !("expiresAt" in intent) ||
      typeof intent.expiresAt !== "number" ||
      intent.expiresAt <= Date.now()
    ) {
      target.removeItem(key)
      return false
    }
    if (!("route" in intent) || intent.route !== source.route) return false
    if (!("fileIdentity" in intent) || intent.fileIdentity !== source.fileIdentity) return false
    target.removeItem(key)
    return true
  } catch {
    return false
  }
}
