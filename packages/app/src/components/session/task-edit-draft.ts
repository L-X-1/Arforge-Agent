type TaskFields = {
  title: string
  description: string
  blockedBy: readonly string[]
}

export function rebaseTaskDraft(
  original: TaskFields,
  draft: TaskFields,
  latest: TaskFields,
  availableTaskIDs: ReadonlySet<string>,
) {
  const originalBlockers = new Set(original.blockedBy)
  const draftBlockers = new Set(draft.blockedBy)
  const blockedBy = new Set(latest.blockedBy.filter((id) => !originalBlockers.has(id) || draftBlockers.has(id)))
  for (const id of draftBlockers) {
    if (!originalBlockers.has(id)) blockedBy.add(id)
  }
  return {
    title: draft.title.trim() === original.title ? latest.title : draft.title,
    description: draft.description.trim() === original.description ? latest.description : draft.description,
    blockedBy: [...blockedBy].filter((id) => availableTaskIDs.has(id)),
  }
}

export function taskEditPatch(original: TaskFields, draft: TaskFields) {
  const title = draft.title.trim()
  const description = draft.description.trim()
  const previousBlockers = new Set(original.blockedBy)
  const blockersChanged =
    draft.blockedBy.length !== previousBlockers.size ||
    draft.blockedBy.some((id) => !previousBlockers.has(id))
  return {
    ...(title !== original.title ? { title } : {}),
    ...(description !== original.description ? { description } : {}),
    ...(blockersChanged ? { blockedBy: [...draft.blockedBy] } : {}),
  }
}
