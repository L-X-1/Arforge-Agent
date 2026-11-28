import { onMount } from "solid-js"
import { makeEventListener } from "@solid-primitives/event-listener"
import type { PromptInputV2AttachmentReadIssue, PromptInputV2Store } from "./store"
import type { PromptInputV2Attachment, PromptInputV2Prompt } from "./types"

const accepted = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "application/pdf",
  "text/*",
  "application/json",
  "application/ld+json",
  "application/toml",
  "application/x-toml",
  "application/x-yaml",
  "application/xml",
  "application/yaml",
  ".c",
  ".cc",
  ".cjs",
  ".conf",
  ".cpp",
  ".css",
  ".csv",
  ".cts",
  ".env",
  ".go",
  ".gql",
  ".graphql",
  ".h",
  ".hh",
  ".hpp",
  ".htm",
  ".html",
  ".ini",
  ".java",
  ".js",
  ".json",
  ".jsx",
  ".log",
  ".md",
  ".mdx",
  ".mjs",
  ".mts",
  ".py",
  ".rb",
  ".rs",
  ".sass",
  ".scss",
  ".sh",
  ".sql",
  ".toml",
  ".ts",
  ".tsx",
  ".txt",
  ".xml",
  ".yaml",
  ".yml",
  ".zsh",
]

type PromptTarget = ReturnType<PromptInputV2Store["capture"]>
const attachmentReadFailure = "Could not read attachment."

export type PromptInputV2AttachmentConfig = {
  picker?: (
    options: { defaultPath?: string; multiple?: boolean; accept?: string[] },
    onFile: (file: File) => Promise<unknown>,
  ) => Promise<void>
  directory: () => string
  isDialogActive: () => boolean
  warn: () => void
  onError: (error: unknown) => void
  readClipboardImage?: () => Promise<File | null>
  getPathForFile?: (file: File) => string
}

export function createPromptInputV2Attachments(
  input: PromptInputV2AttachmentConfig & {
    capture: () => PromptTarget
    editor: () => HTMLElement | undefined
    focusEditor: () => void
    addPart: (part: PromptInputV2Prompt[number]) => boolean
    setDraggingType: (type: "image" | "@mention" | null) => void
  },
) {
  const capture = () => input.editor() ? input.capture() : undefined
  let pickerTarget: ReturnType<typeof capture>
  const add = async (file: File, target: PromptTarget) => {
    let attachment: PromptInputV2Attachment
    try {
      const mime = await attachmentMime(file)
      if (!mime) return "unsupported"
      const url = await dataUrl(file, mime)
      attachment = {
        type: "image",
        id: globalThis.crypto?.randomUUID?.() ?? Math.random().toString(16).slice(2),
        filename: file.name,
        sourcePath: input.getPathForFile?.(file) || undefined,
        mime,
        dataUrl: url,
      }
    } catch {
      target.queueAttachmentReadIssue("read-failed")
      return "failed"
    }
    // File reads can finish after the user moves the caret or adds more text.
    target.set([...target.current(), attachment])
    return "added"
  }
  const addOne = async (file: File, target: PromptTarget) => {
    if (await add(file, target) === "unsupported") target.queueAttachmentReadIssue("unsupported")
  }
  const readBatch = (target: PromptTarget, read: () => Promise<void>) =>
    target.trackAttachmentRead(async () => {
      try {
        await read()
      } catch {
        target.queueAttachmentReadIssue("read-failed")
      }
    })
  const addAttachments = (files: File[], target = capture()) => {
    if (!target || files.length === 0) return
    return readBatch(target, async () => {
      let hasUnsupported = false
      for (const file of files) {
        if (await add(file, target) === "unsupported") hasUnsupported = true
      }
      if (hasUnsupported) target.queueAttachmentReadIssue("unsupported")
    })
  }
  const handlePaste = async (event: ClipboardEvent) => {
    const clipboardData = event.clipboardData
    if (!clipboardData) return
    const target = capture()
    if (!target) return
    event.preventDefault()
    event.stopPropagation()
    const files = Array.from(clipboardData.items).flatMap((item) => {
      if (item.kind !== "file") return []
      const file = item.getAsFile()
      return file ? [file] : []
    })
    if (files.length > 0) {
      await addAttachments(files, target)
      return
    }
    const plainText = clipboardData.getData("text/plain") ?? ""
    const readClipboardImage = input.readClipboardImage
    if (readClipboardImage && !plainText) {
      await readBatch(target, async () => {
        const file = await readClipboardImage()
        if (file) await addOne(file, target)
      })
      return
    }
    if (!plainText) return
    const text = plainText.includes("\r") ? plainText.replace(/\r\n?/g, "\n") : plainText
    const put = () => {
      if (input.addPart({ type: "text", content: text, start: 0, end: 0 })) return true
      input.focusEditor()
      return input.addPart({ type: "text", content: text, start: 0, end: 0 })
    }
    if (text.includes("\n") || largePaste(text)) {
      put()
      return
    }
    if (typeof document.execCommand === "function" && document.execCommand("insertText", false, text)) return
    put()
  }
  const handleDrop = async (event: DragEvent) => {
    if (input.isDialogActive()) return
    event.preventDefault()
    input.setDraggingType(null)
    const plainText = event.dataTransfer?.getData("text/plain")
    if (plainText?.startsWith("file:")) {
      const path = plainText.slice("file:".length)
      input.focusEditor()
      input.addPart({ type: "file", path, content: `@${path}`, start: 0, end: 0 })
      return
    }
    const files = event.dataTransfer?.files
    if (files) await addAttachments(Array.from(files))
  }

  onMount(() => {
    makeEventListener(document, "dragover", (event) => {
      if (input.isDialogActive()) return
      event.preventDefault()
      if (event.dataTransfer?.types.includes("Files")) input.setDraggingType("image")
      else if (event.dataTransfer?.types.includes("text/plain")) input.setDraggingType("@mention")
    })
    makeEventListener(document, "dragleave", (event) => {
      if (!input.isDialogActive() && !event.relatedTarget) input.setDraggingType(null)
    })
    makeEventListener(document, "drop", handleDrop)
  })

  return {
    publishReadIssue(issue: PromptInputV2AttachmentReadIssue) {
      if (issue === "unsupported") input.warn()
      else input.onError(new Error(attachmentReadFailure))
    },
    addPickedAttachments(files: File[]) {
      const target = pickerTarget ?? capture()
      pickerTarget = undefined
      return addAttachments(files, target)
    },
    cancelPicker() { pickerTarget = undefined },
    handlePaste,
    handleDrop,
    pick(fallback: () => void) {
      const target = capture()
      if (!target) return
      const picker = input.picker
      if (!picker) {
        pickerTarget = target
        fallback()
        return
      }
      // The native picker reads each selected file before invoking its callback.
      void readBatch(target, () =>
        picker({ defaultPath: input.directory(), multiple: true, accept: accepted }, (file) => addOne(file, target)),
      )
    },
  }
}

function dataUrl(file: File, mime: string) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    const fail = () => reject(new Error(attachmentReadFailure))
    reader.addEventListener("error", fail)
    reader.addEventListener("abort", fail)
    reader.addEventListener("load", () => {
      const value = typeof reader.result === "string" ? reader.result : ""
      if (!value) return fail()
      const index = value.indexOf(",")
      resolve(index === -1 ? value : `data:${mime};base64,${value.slice(index + 1)}`)
    })
    reader.readAsDataURL(file)
  })
}

const imageMimes = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"])
const imageExtensions = new Map([
  ["gif", "image/gif"],
  ["jpeg", "image/jpeg"],
  ["jpg", "image/jpeg"],
  ["png", "image/png"],
  ["webp", "image/webp"],
])
const textMimes = new Set([
  "application/json",
  "application/ld+json",
  "application/toml",
  "application/x-toml",
  "application/x-yaml",
  "application/xml",
  "application/yaml",
])

async function attachmentMime(file: File) {
  const type = file.type.split(";", 1)[0]?.trim().toLowerCase() ?? ""
  if (imageMimes.has(type) || type === "application/pdf") return type
  const index = file.name.lastIndexOf(".")
  const suffix = index === -1 ? "" : file.name.slice(index + 1).toLowerCase()
  const fallback = imageExtensions.get(suffix) ?? (suffix === "pdf" ? "application/pdf" : undefined)
  if ((!type || type === "application/octet-stream") && fallback) return fallback
  if (type.startsWith("text/") || textMimes.has(type) || type.endsWith("+json") || type.endsWith("+xml")) {
    return "text/plain"
  }
  const bytes = new Uint8Array(await file.slice(0, 4096).arrayBuffer())
  if (bytes.some((byte) => byte === 0)) return
  const control = bytes.filter((byte) => byte < 9 || (byte > 13 && byte < 32)).length
  if (bytes.length > 0 && control / bytes.length > 0.3) return
  return "text/plain"
}

function largePaste(text: string) {
  if (text.length >= 8000) return true
  return text.split("\n").length - 1 >= 120
}
