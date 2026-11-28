const editableFields = ["name", "cron", "timezone", "prompt", "recurring", "enabled"] as const

/** The local trigger endpoint returns a schedule snapshot with read-only fields. */
export function editableLocalTrigger(snapshot: Readonly<Record<string, unknown>>) {
  return Object.fromEntries(editableFields.flatMap((key) => {
    const value = snapshot[key]
    return value === undefined ? [] : [[key, value] as const]
  }))
}
