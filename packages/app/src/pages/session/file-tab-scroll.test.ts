import { describe, expect, test } from "bun:test"
import { createFileTabListSync, nextTabListScrollLeft } from "./file-tab-scroll"

describe("nextTabListScrollLeft", () => {
  test("does not scroll when width shrinks", () => {
    const left = nextTabListScrollLeft({
      prevScrollWidth: 500,
      scrollWidth: 420,
      clientWidth: 300,
      prevContextOpen: false,
      contextOpen: false,
    })

    expect(left).toBeUndefined()
  })

  test("scrolls to start when context tab opens", () => {
    const left = nextTabListScrollLeft({
      prevScrollWidth: 400,
      scrollWidth: 500,
      clientWidth: 320,
      prevContextOpen: false,
      contextOpen: true,
    })

    expect(left).toBe(0)
  })

  test("scrolls to right edge for new file tabs", () => {
    const left = nextTabListScrollLeft({
      prevScrollWidth: 500,
      scrollWidth: 780,
      clientWidth: 300,
      prevContextOpen: true,
      contextOpen: true,
    })

    expect(left).toBe(480)
  })
})

describe("file tab close pointer focus", () => {
  function fixture() {
    const host = document.createElement("div")
    host.innerHTML = '<textarea></textarea><div role="tablist"><div data-slot="tabs-trigger-wrapper"><button role="tab">file.txt</button><div data-slot="tabs-trigger-close-button"><button aria-label="Close tab"><svg><use></use></svg></button></div></div></div>'
    document.body.append(host)
    const editor = host.querySelector("textarea")!
    const list = host.querySelector<HTMLDivElement>('[role="tablist"]')!
    const tab = list.querySelector<HTMLButtonElement>('[role="tab"]')!
    const close = list.querySelector<HTMLButtonElement>('[aria-label="Close tab"]')!
    const icon = close.querySelector("use")!
    const stop = createFileTabListSync({ el: list, contextOpen: () => false })
    // Kobalte's collection restores the selected tab and scroll position on
    // entry from the editor. Native evidence shows this moves the close icon
    // between mousedown and mouseup; Happy DOM needs the default focus modeled.
    list.addEventListener("focusin", () => {
      if (document.activeElement !== close) return
      tab.focus()
      list.scrollLeft = 0
    })
    editor.focus()
    list.scrollLeft = 57
    const down = (target: Element, button = 0) => {
      const event = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button })
      if (target.dispatchEvent(event) && button === 0) target.closest("button")?.focus()
      return event
    }
    return { editor, list, tab, close, icon, down, stop, dispose: () => { stop(); host.remove() } }
  }

  test("close icon keeps editor focus and scroll until the subsequent click", () => {
    const f = fixture()
    try {
      let closes = 0
      f.close.addEventListener("click", () => closes++)
      expect(f.down(f.icon).defaultPrevented).toBe(true)
      expect(document.activeElement).toBe(f.editor)
      expect(f.list.scrollLeft).toBe(57)
      expect(closes).toBe(0)
      f.icon.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0 }))
      f.icon.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }))
      expect(closes).toBe(1)
    } finally { f.dispose() }
  })

  test("ordinary tab focus, middle button and keyboard activation stay available", () => {
    const f = fixture()
    try {
      expect(f.down(f.tab).defaultPrevented).toBe(false)
      expect(document.activeElement).toBe(f.tab)
      expect(f.down(f.icon, 1).defaultPrevented).toBe(false)
      let keys = 0
      f.list.addEventListener("keydown", () => keys++)
      const key = new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true })
      f.tab.dispatchEvent(key)
      expect(key.defaultPrevented).toBe(false)
      expect(keys).toBe(1)
      let closes = 0
      f.close.addEventListener("click", () => closes++)
      f.close.click() // Keyboard activation arrives as a click without mousedown.
      expect(closes).toBe(1)
    } finally { f.dispose() }
  })

  test("disposal removes the close focus protection", () => {
    const f = fixture()
    try {
      expect(f.down(f.icon).defaultPrevented).toBe(true)
      f.stop()
      expect(f.down(f.icon).defaultPrevented).toBe(false)
      expect(document.activeElement).toBe(f.tab)
      expect(f.list.scrollLeft).toBe(0)
    } finally { f.dispose() }
  })
})
