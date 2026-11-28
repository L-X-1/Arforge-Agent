import { expect, test } from "bun:test"
import { copyTextUsingSelection } from "./copy-text-selection"

test("writes the original multiline text and restores focus after each copy attempt", () => {
  const originalCommand = Object.getOwnPropertyDescriptor(document, "execCommand")
  const dialog = document.createElement("div")
  dialog.setAttribute("role", "dialog")
  const button = document.createElement("button")
  dialog.appendChild(button)
  document.body.appendChild(dialog)
  button.focus()
  const before = document.querySelectorAll("textarea").length
  const text = "line one\r\n第二行 😀\r\nlast line"
  let mode: "copy" | "deny" | "throw" = "copy"
  let copied: string | undefined
  let parent: HTMLElement = document.body

  Object.defineProperty(document, "execCommand", {
    configurable: true,
    value: (command: string) => {
      expect(command).toBe("copy")
      const field = document.activeElement
      if (!(field instanceof HTMLTextAreaElement)) throw new Error("Expected the copy field to own focus")
      expect(field.parentElement).toBe(parent)
      expect(field.selectionStart).toBe(0)
      expect(field.selectionEnd).toBe(field.value.length)
      if (mode === "throw") throw new Error("Platform rejected copy")
      if (mode === "deny") return false
      const event = new Event("copy", { cancelable: true })
      Object.defineProperty(event, "clipboardData", {
        value: {
          setData(type: string, value: string) {
            expect(type).toBe("text/plain")
            copied = value
          },
        },
      })
      field.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(true)
      return true
    },
  })

  try {
    expect(copyTextUsingSelection(text)).toBe(true)
    expect(copied).toBe(text)
    expect(document.activeElement).toBe(button)
    expect(document.querySelectorAll("textarea")).toHaveLength(before)
    parent = dialog
    expect(copyTextUsingSelection(text, dialog)).toBe(true)
    expect(document.activeElement).toBe(button)
    expect(document.querySelectorAll("textarea")).toHaveLength(before)
    parent = document.body
    mode = "deny"
    expect(copyTextUsingSelection(text)).toBe(false)
    expect(document.activeElement).toBe(button)
    mode = "throw"
    expect(copyTextUsingSelection(text)).toBe(false)
    expect(document.activeElement).toBe(button)
    expect(document.querySelectorAll("textarea")).toHaveLength(before)
  } finally {
    if (originalCommand) Object.defineProperty(document, "execCommand", originalCommand)
    else Reflect.deleteProperty(document, "execCommand")
    dialog.remove()
  }
})
