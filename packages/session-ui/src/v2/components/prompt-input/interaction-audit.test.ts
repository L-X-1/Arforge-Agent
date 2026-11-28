import { describe, expect, spyOn, test } from "bun:test"
import { createEffect, createMemo, createRoot, createSignal } from "solid-js"
import { createStore } from "solid-js/store"
import { createPromptInputV2Controller } from "./interaction"
import type { PromptInputV2PersistedState } from "./types"

const makeDraft = (text: string) => createStore<PromptInputV2PersistedState>({
  prompt: [{ type: "text", content: text, start: 0, end: text.length }], cursor: text.length, context: { items: [] },
})

describe("V2 composer asynchronous attachment ownership", () => {
  test("a browser file chooser stays on its opener draft until its change event", async () => {
    let dispose!: () => void
    const a = makeDraft("draft A")
    const b = makeDraft("draft B")
    let active = a
    const controller = createRoot((cleanup) => {
      dispose = cleanup
      return createPromptInputV2Controller({
        store: () => active, commands: () => [], context: () => [], searchContextFiles: () => [],
        view: { submit: { stopping: () => false, onSubmit() {}, onStop() {} } },
        attachments: { directory: () => "fixture", isDialogActive: () => false, warn() {}, onError(error) { throw error } },
      })
    })
    controller.setEditor(document.createElement("div"))
    controller.setFileInput(document.createElement("input"))
    controller.attach()
    active = b
    await controller.addAttachments([new File(["isolated"], "browser.txt", { type: "text/plain" })])
    try {
      expect(a[0].prompt.filter((part) => part.type === "image").map((part) => part.filename)).toEqual(["browser.txt"])
      expect(b[0].prompt).toEqual([{ type: "text", content: "draft B", start: 0, end: 7 }])
    } finally { dispose() }
  })
  test("overlapping attachment reads guard direct submit on the captured draft across switches and remount", async () => {
    const a = makeDraft("draft A")
    const b = makeDraft("draft B")
    const [active, setActive] = createSignal(a)
    const submitted: string[] = []
    let stopped = 0
    const mount = () => createRoot((dispose) => {
      const controller = createPromptInputV2Controller({
        store: active, commands: () => [], context: () => [], searchContextFiles: () => [],
        view: { submit: {
          stopping: () => true,
          onSubmit() { submitted.push(controller.value()) },
          onStop() { stopped++ },
        } },
        attachments: { directory: () => "fixture", isDialogActive: () => false, warn() {}, onError(error) { throw error } },
      })
      controller.setEditor(document.createElement("div"))
      return { controller, canSubmit: createMemo(controller.canSubmit), dispose }
    })
    const heldFile = (name: string) => {
      const file = new File(["isolated"], name)
      const sample = file.slice()
      const gate = Promise.withResolvers<ArrayBuffer>()
      sample.arrayBuffer = () => gate.promise
      file.slice = () => sample
      return { file, release: () => gate.resolve(new ArrayBuffer(0)) }
    }
    const first = heldFile("first.txt")
    const second = heldFile("second.txt")
    const original = mount()
    const firstBatch = original.controller.addAttachments([first.file])
    const secondBatch = original.controller.addAttachments([second.file])
    original.dispose()
    const remounted = mount()
    const { controller, canSubmit } = remounted
    try {
      expect(controller.attachmentsPending()).toBe(true)
      expect(canSubmit()).toBe(false)
      controller.submit()
      controller.stop()
      expect(submitted).toEqual([])
      expect(stopped).toBe(1)
      setActive(b)
      expect(canSubmit()).toBe(true)
      controller.submit()
      setActive(a)
      first.release()
      await firstBatch
      expect(canSubmit()).toBe(false)
      controller.submit()
      expect(submitted).toEqual(["draft B"])
      second.release()
      await secondBatch
      expect(canSubmit()).toBe(true)
      expect(submitted).toEqual(["draft B"])
      controller.submit()
      expect(submitted).toEqual(["draft B", "draft A"])
      expect(a[0].prompt.filter((part) => part.type === "image").map((part) => part.filename)).toEqual(["first.txt", "second.txt"])
      expect(b[0].prompt).toEqual([{ type: "text", content: "draft B", start: 0, end: 7 }])
    } finally {
      first.release()
      second.release()
      await Promise.all([firstBatch, secondBatch])
      remounted.dispose()
    }
  })

  test("a native picker callback stays on the draft where the picker opened", async () => {
    let dispose!: () => void
    const a = makeDraft("draft A")
    const b = makeDraft("draft B")
    const [active, setActive] = createSignal(a)
    const pickedFile = Promise.withResolvers<File>()
    const callbackComplete = Promise.withResolvers<void>()
    const readsSettled = Promise.withResolvers<void>()
    let returned = false
    const controller = createRoot((cleanup) => {
      dispose = cleanup
      const controller = createPromptInputV2Controller({
        store: active, commands: () => [], context: () => [], searchContextFiles: () => [],
        view: { submit: { stopping: () => false, onSubmit() {}, onStop() {} } },
        attachments: {
          directory: () => "fixture", isDialogActive: () => false, warn() {}, onError(error) { throw error },
          picker: async (_options, onFile) => {
            await onFile(await pickedFile.promise)
            callbackComplete.resolve()
          },
        },
      })
      createEffect(() => {
        if (active() === a && !controller.attachmentsPending() && returned) readsSettled.resolve()
      })
      return controller
    })
    controller.setEditor(document.createElement("div"))
    controller.attach()
    try {
      expect(controller.attachmentsPending()).toBe(true)
      setActive(b)
      expect(controller.attachmentsPending()).toBe(false)
      pickedFile.resolve(new File(["isolated"], "picked.txt", { type: "text/plain" }))
      await callbackComplete.promise
      returned = true
      setActive(a)
      await readsSettled.promise
      expect(controller.attachmentsPending()).toBe(false)
      expect(a[0].prompt.filter((part) => part.type === "image").map((part) => part.filename)).toEqual(["picked.txt"])
      expect(b[0].prompt).toEqual([{ type: "text", content: "draft B", start: 0, end: 7 }])
    } finally { dispose() }
  })

  test("FileReader error and abort release the batch and preserve text and completed files", async () => {
    const draft = makeDraft("keep this draft")
    const errors: string[] = []
    let warnings = 0
    let submitted = 0
    const { controller, dispose } = createRoot((dispose) => {
      const controller = createPromptInputV2Controller({
        store: draft, commands: () => [], context: () => [], searchContextFiles: () => [],
        view: { submit: { stopping: () => false, onSubmit() { submitted++ }, onStop() {} } },
        attachments: {
          directory: () => "fixture", isDialogActive: () => false,
          warn() { warnings++ },
          onError(error) { errors.push(error instanceof Error ? error.message : String(error)) },
        },
      })
      createEffect(controller.publishAttachmentReadIssues)
      return { controller, dispose }
    })
    const read = FileReader.prototype.readAsDataURL
    const reader = spyOn(FileReader.prototype, "readAsDataURL").mockImplementation(function (this: FileReader, file: File) {
      if (file.name === "error.png" || file.name === "abort.png") {
        this.dispatchEvent(new Event(file.name === "error.png" ? "error" : "abort"))
        return
      }
      read.call(this, file)
    })
    try {
      controller.setEditor(document.createElement("div"))
      const files = ["complete.png", "error.png", "abort.png"].map(name => new File(["fixture"], name, { type: "image/png" }))
      const binary = (name: string) => new File([new Uint8Array([0])], name, { type: "application/octet-stream" })
      const pending = controller.addAttachments([binary("first.bin"), ...files, binary("last.bin")])
      expect(controller.canSubmit()).toBe(false)
      controller.submit()
      await pending
      expect(controller.canSubmit()).toBe(true)
      expect(controller.value()).toBe("keep this draft")
      expect(controller.attachments().map(part => part.filename)).toEqual(["complete.png"])
      expect(errors).toEqual(["Could not read attachment.", "Could not read attachment."])
      expect(warnings).toBe(1)
      expect(submitted).toBe(0)
      await controller.addAttachments([binary("unsupported.bin")])
      expect(warnings).toBe(2)
      expect(errors).toHaveLength(2)
    } finally {
      reader.mockRestore()
      dispose()
    }
  })

  test.each(["same draft", "different draft"])("a FileReader failure survives a remount on the %s", async (remountOn) => {
    const a = makeDraft("draft A")
    const b = makeDraft("draft B")
    const [active, setActive] = createSignal(a)
    const reported: { composer: string; value: string; message: string }[] = []
    const mount = (composer: string) => createRoot((dispose) => {
      const controller = createPromptInputV2Controller({
        store: active, commands: () => [], context: () => [], searchContextFiles: () => [],
        view: { submit: { stopping: () => false, onSubmit() {}, onStop() {} } },
        attachments: {
          directory: () => "fixture", isDialogActive: () => false, warn() {},
          onError(error) {
            reported.push({ composer, value: controller.value(), message: error instanceof Error ? error.message : String(error) })
          },
        },
      })
      controller.setEditor(document.createElement("div"))
      createEffect(controller.publishAttachmentReadIssues)
      return { controller, dispose }
    })
    const started = Promise.withResolvers<FileReader>()
    const reader = spyOn(FileReader.prototype, "readAsDataURL").mockImplementation(function (this: FileReader) {
      started.resolve(this)
    })
    const original = mount("original")
    const pending = original.controller.addAttachments([new File(["fixture"], "error.png", { type: "image/png" })])
    const reading = await started.promise
    original.dispose()
    if (remountOn === "different draft") setActive(b)
    const remounted = mount("remounted")
    try {
      expect(reported).toEqual([])
      reading.dispatchEvent(new Event("error"))
      await pending
      if (remountOn === "different draft") {
        expect(reported).toEqual([])
        setActive(a)
      }
      expect(remounted.controller.canSubmit()).toBe(true)
      expect(remounted.controller.value()).toBe("draft A")
      const expected = [{ composer: "remounted", value: "draft A", message: "Could not read attachment." }]
      expect(reported).toEqual(expected)
      setActive(b)
      setActive(a)
      expect(reported).toEqual(expected)
    } finally {
      remounted.dispose()
      reader.mockRestore()
    }
  })
})
