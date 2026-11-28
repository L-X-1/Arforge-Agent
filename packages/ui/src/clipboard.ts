export function copyTextUsingSelection(text: string, container?: HTMLElement): boolean {
  if (typeof document === "undefined" || !document.body || typeof document.execCommand !== "function") return false
  const parent = container ?? document.body
  if (!parent.isConnected) return false

  const previous = document.activeElement
  const textarea = document.createElement("textarea")
  textarea.value = text
  textarea.readOnly = true
  textarea.tabIndex = -1
  Object.assign(textarea.style, { position: "fixed", top: "0", left: "0", opacity: "0", pointerEvents: "none" })
  textarea.addEventListener("copy", (event) => {
    if (!event.clipboardData) return
    // The textarea selection itself normalizes line endings.
    event.clipboardData.setData("text/plain", text)
    event.preventDefault()
  })
  parent.appendChild(textarea)
  try {
    textarea.focus({ preventScroll: true })
    textarea.select()
    return document.execCommand("copy")
  } catch {
    return false
  } finally {
    textarea.remove()
    if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true })
  }
}
