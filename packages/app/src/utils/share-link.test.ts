import { expect, test } from "bun:test"
import { openShareLink } from "./share-link"

test("hands the complete share address to the browser", async () => {
  const url = "https://example.invalid/share?lang=zh&ref=%E7%A4%BA%E4%BE%8B#history"
  const calls: string[] = []
  expect(await openShareLink({ openLink(value) { calls.push(value); return true } }, url)).toBe(true)
  expect(calls).toEqual([url])
})

test("reports a refused or rejected browser handoff", async () => {
  const url = "https://example.invalid/share"
  const openLink = () => { throw new Error("unexpected fallback browser handoff") }
  expect(await openShareLink({ openLink, tryOpenLink: () => false }, url)).toBe(false)
  expect(await openShareLink({ openLink, tryOpenLink: () => Promise.reject(new Error("browser unavailable")) }, url)).toBe(false)
})

test("invalid share addresses never reach the browser", async () => {
  let calls = 0
  const platform = { openLink() { calls++; return true } }
  for (const url of ["not-a-url", "mailto:share@example.invalid", "https://name@example.invalid/share"]) {
    expect(await openShareLink(platform, url)).toBe(false)
  }
  expect(calls).toBe(0)
})
