import { SessionOrganization } from "@arforge-ai/schema/session-organization"
import { Schema } from "effect"

const { normalizeTag, sameTags } = SessionOrganization
const validTags = Schema.is(SessionOrganization.Tags)

export function canSaveTags(tags: readonly string[]) {
  return validTags(tags) && new Set(tags.map(normalizeTag)).size === tags.length
}

export function parseTagDraft(value: string) {
  return value.split(",").map((tag) => tag.trim()).filter(Boolean)
}

export function rebaseTagDraft(original: readonly string[], text: string, latest: readonly string[]) {
  if (text === original.join(", ")) return latest.join(", ")
  if (sameTags(original, latest)) return text

  const draft = parseTagDraft(text)
  if (sameTags(original, draft)) return latest.join(", ")
  const previous = new Map(original.map((tag) => [normalizeTag(tag), tag]))
  const edited = new Map(draft.map((tag) => [normalizeTag(tag), tag]))
  // Retain invalid or ambiguous text so the user can resolve it in the editor.
  if (edited.size !== draft.length || [...original, ...latest].some((tag) => tag.includes(","))) return text

  const combined = new Map(latest.map((tag) => [normalizeTag(tag), tag]))
  for (const key of previous.keys()) {
    if (!edited.has(key)) combined.delete(key)
  }
  for (const [key, tag] of edited) {
    if (tag !== previous.get(key)) combined.set(key, tag)
  }

  const appendedOrder = [
    ...[...previous.keys()].filter((key) => edited.has(key)),
    ...[...edited.keys()].filter((key) => !previous.has(key)),
  ]
  if (sameTags([...edited.keys()], appendedOrder)) return [...combined.values()].join(", ")

  const order = new Set([...edited.keys(), ...combined.keys()])
  return [...order].flatMap((key) => {
    const tag = combined.get(key)
    return tag === undefined ? [] : [tag]
  }).join(", ")
}
