import { expect, test } from "bun:test"
import { rebaseTaskDraft, taskEditPatch } from "./task-edit-draft"

const original = { title: "Original", description: "Original notes", blockedBy: ["a", "b"] }

test("retains the local title and brings in untouched fields from the saved revision", () => {
  const draft = { ...original, title: "My title", blockedBy: ["b", "a"] }
  const latest = { title: "Other title", description: "New notes", blockedBy: ["c"] }
  expect(rebaseTaskDraft(original, draft, latest, new Set(["a", "b", "c"]))).toEqual({ ...latest, title: "My title" })
})

test("merges independent prerequisite changes and keeps an explicitly cleared description", () => {
  const draft = { ...original, description: "", blockedBy: ["a", "d"] }
  const latest = { ...original, description: "New notes", blockedBy: ["b", "c", "d"] }
  expect(rebaseTaskDraft(original, draft, latest, new Set(["a", "b", "c", "d"]))).toEqual({
    title: original.title,
    description: "",
    blockedBy: ["c", "d"],
  })
})

test("drops removed prerequisites from a rebased local draft and retains the rest", () => {
  const draft = { ...original, blockedBy: ["a", "b", "deleted", "available"] }
  const latest = { ...original, blockedBy: ["a", "peer"] }
  expect(rebaseTaskDraft(original, draft, latest, new Set(["a", "peer", "available"])).blockedBy).toEqual([
    "a", "peer", "available",
  ])
})

test("only sends changed fields while preserving explicit empty values", () => {
  expect(taskEditPatch(original, { ...original, title: " New title ", blockedBy: ["b", "a"] })).toEqual({
    title: "New title",
  })
  expect(taskEditPatch(original, { ...original, description: " ", blockedBy: [] })).toEqual({
    description: "", blockedBy: [],
  })
})
