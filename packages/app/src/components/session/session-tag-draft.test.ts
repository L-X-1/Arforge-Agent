import { expect, test } from "bun:test"
import { canSaveTags, parseTagDraft, rebaseTagDraft } from "./session-tag-draft"

test("merges independent removals and additions without restoring a deleted tag", () => {
  expect(rebaseTagDraft(["triage", "reference"], "reference, mine", ["triage", "peer"])).toBe("peer, mine")
})

test("shows latest tags when clean and leaves an unchanged-source draft intact", () => {
  expect(rebaseTagDraft(["draft"], "draft", ["latest"])).toBe("latest")
  expect(rebaseTagDraft(["draft"], "  draft, new ", ["draft"])).toBe("  draft, new ")
})

test("keeps deliberate ordering and matches a tag across case and Unicode width", () => {
  expect(rebaseTagDraft(["Draft", "next"], "next, Ｄｒａｆｔ, mine", ["draft", "next", "peer"])).toBe(
    "next, Ｄｒａｆｔ, mine, peer",
  )
})

test("preserves drafts that contain normalized duplicate tags for manual review", () => {
  expect(rebaseTagDraft(["draft"], "draft, DRAFT", ["latest"])).toBe("draft, DRAFT")
})

test("keeps both edits visible if the merged draft exceeds the tag limit", () => {
  const original = Array.from({ length: 15 }, (_, index) => "tag-" + index)
  const combined = parseTagDraft(rebaseTagDraft(original, [...original, "mine"].join(", "), [...original, "peer"]))
  expect(combined).toEqual([...original, "peer", "mine"])
  expect(canSaveTags(combined)).toBe(false)
  expect(canSaveTags(combined.slice(1))).toBe(true)
  expect(canSaveTags(["Ａ", "a"])).toBe(false)
})
