import { expect, mock, spyOn, test } from "bun:test"
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query"
import type { Project } from "@arforge-ai/sdk/v2/client"
import { createComponent, createRoot } from "solid-js"
import { createStore } from "solid-js/store"

const conn = { type: "http", http: { url: "https://projects.example.test" } } as const
const project = { id: "repo-id", worktree: "/repo/packages/app", expanded: true, name: "Original" }
const metadata: Project = {
  ...project,
  worktree: "/repo",
  sandboxes: [],
  time: { created: 1, updated: 1 },
}
const rows = [{ worktree: project.worktree }]
let dialogID: string | undefined
let source: ReturnType<typeof fixture>["source"]
const ownerSDK = Object.assign(() => source.sdk, { isAlive: () => true })
const closed: string[] = []

await mock.module("@arforge-ai/ui/context/dialog", () => ({
  useDialog: () => ({
    get active() {
      return dialogID ? { id: dialogID } : undefined
    },
    close() {
      if (dialogID) closed.push(dialogID)
      dialogID = undefined
    },
  }),
}))
await mock.module("@/context/global", () => ({
  useGlobal: () => ({ ensureServerCtx: () => source, servers: { list: () => [conn] } }),
}))
await mock.module("@/context/server", () => ({
  ServerConnection: { key: (connection: typeof conn) => connection.http.url },
  useServer: () => ({ projects: { forServer: () => ({ list: () => rows }) } }),
}))
await mock.module("@/context/server-sdk", () => ({ useServerSDK: () => ownerSDK }))

const { createEditProjectModel } = await import("./edit-project")

function fixture() {
  const [data, set] = createStore({ project: [metadata] })
  const patches: unknown[] = []
  const icons: [string, string | undefined][] = []
  const firstRequest = Promise.withResolvers<void>()
  const firstResult = Promise.withResolvers<Project>()
  return {
    source: {
      sdk: {
        api: {
          project: {
            update(input: Pick<Project, "name" | "icon" | "commands">) {
              patches.push(input)
              if (patches.length === 1) {
                firstRequest.resolve()
                return firstResult.promise
              }
              const current = data.project[0] ?? metadata
              return Promise.resolve({
                ...current,
                name: input.name ?? current.name,
                icon: input.icon ? { ...current.icon, ...input.icon } : current.icon,
                commands: input.commands ?? current.commands,
                time: { created: 1, updated: 3 },
              })
            },
          },
        },
      },
      sync: {
        data,
        set,
        captureRequestLifetime: () => () => true,
        project: { icon: (directory: string, icon: string | undefined) => icons.push([directory, icon]) },
      },
    },
    data,
    set,
    firstRequest,
    firstResult,
    patches,
    icons,
  }
}

function mountModel(queryClient: QueryClient, editing: Parameters<typeof createEditProjectModel>[0]["project"] = project) {
  let model!: ReturnType<typeof createEditProjectModel>
  const dispose = createRoot((dispose) => {
    createComponent(QueryClientProvider, {
      client: queryClient,
      get children() {
        model = createEditProjectModel({ project: editing, server: conn })
        return null
      },
    })
    return dispose
  })
  return { model, dispose }
}

function nextMutationResult(queryClient: QueryClient, outcome: "success" | "error" = "success") {
  return new Promise<void>((resolve) => {
    const unsubscribe = queryClient.getMutationCache().subscribe((event) => {
      if (event.type !== "updated" || event.action.type !== outcome) return
      unsubscribe()
      resolve()
    })
  })
}

test("a delayed save leaves a replacement dialog and its local icon cache alone", async () => {
  closed.length = 0
  const f = fixture()
  source = f.source
  const queryClient = new QueryClient()
  dialogID = "first"
  const first = mountModel(queryClient)
  first.model.setStore("name", "Retired")
  first.model.setStore("iconOverride", "old icon")
  const firstSettled = nextMutationResult(queryClient)
  first.model.submit(new SubmitEvent("submit", { cancelable: true }))
  await f.firstRequest.promise

  dialogID = "reopened"
  const reopened = mountModel(queryClient)
  try {
    reopened.model.setStore("name", "Fresh draft")
    reopened.model.setStore("iconOverride", "fresh icon")
    f.firstResult.resolve({ ...metadata, name: "Retired", time: { created: 1, updated: 2 } })
    await firstSettled
    expect(f.data.project[0]?.name).toBe("Original")
    expect(reopened.model.store.name).toBe("Fresh draft")
    expect(dialogID).toBe("reopened")
    expect(f.icons).toEqual([])
    expect(closed).toEqual([])

    const reopenedSettled = nextMutationResult(queryClient)
    reopened.model.submit(new SubmitEvent("submit", { cancelable: true }))
    await reopenedSettled
    expect(f.patches).toEqual([
      {
        projectID: project.id,
        directory: "/repo",
        name: "Retired",
        icon: { override: "old icon" },
      },
      {
        projectID: project.id,
        directory: "/repo",
        name: "Fresh draft",
        icon: { override: "fresh icon" },
      },
    ])
    expect(f.data.project[0]?.name).toBe("Fresh draft")
    expect(f.icons).toEqual([[project.worktree, "fresh icon"]])
    expect(closed).toEqual(["reopened"])
  } finally {
    reopened.dispose()
    first.dispose()
    queryClient.clear()
  }
})

test("a superseded edit closes the current dialog without applying its submitted icon", async () => {
  closed.length = 0
  const f = fixture()
  source = f.source
  const queryClient = new QueryClient()
  dialogID = "current"
  const dialog = mountModel(queryClient)
  try {
    dialog.model.setStore("iconOverride", "older icon")
    const settled = nextMutationResult(queryClient)
    dialog.model.submit(new SubmitEvent("submit", { cancelable: true }))
    await f.firstRequest.promise
    f.set("project", [
      { ...metadata, name: "newer", icon: { override: "newer icon" }, time: { created: 1, updated: 3 } },
    ])
    f.firstResult.resolve({ ...metadata, icon: { override: "older icon" }, time: { created: 1, updated: 2 } })
    await settled

    expect(f.data.project[0]).toMatchObject({ name: "newer", icon: { override: "newer icon" } })
    expect(f.icons).toEqual([])
    expect(closed).toEqual(["current"])
  } finally {
    dialog.dispose()
    queryClient.clear()
  }
})

test("a successful save preserves changes entered while the submitted draft was pending", async () => {
  closed.length = 0
  const f = fixture()
  source = f.source
  const queryClient = new QueryClient()
  dialogID = "current"
  const dialog = mountModel(queryClient)
  try {
    dialog.model.setStore("name", "Submitted")
    const firstSettled = nextMutationResult(queryClient)
    dialog.model.submit(new SubmitEvent("submit", { cancelable: true }))
    await f.firstRequest.promise
    dialog.model.setStore("name", "New draft")
    dialog.model.setStore("startup", "echo ready")
    dialog.model.setStore("color", "mint")
    f.firstResult.resolve({ ...metadata, name: "Submitted", time: { created: 1, updated: 2 } })
    await firstSettled

    expect(dialog.model.hasNewerChanges()).toBe(true)
    expect(dialog.model.store).toMatchObject({ name: "New draft", startup: "echo ready", color: "mint" })
    expect(f.data.project[0]?.name).toBe("Submitted")
    expect(f.patches).toEqual([{ projectID: project.id, directory: "/repo", name: "Submitted" }])
    expect(closed).toEqual([])

    const secondSettled = nextMutationResult(queryClient)
    dialog.model.submit(new SubmitEvent("submit", { cancelable: true }))
    await secondSettled
    expect(f.patches).toHaveLength(2)
    expect(f.patches[1]).toMatchObject({ name: "New draft", icon: { color: "mint" }, commands: { start: "echo ready" } })
    expect(f.data.project[0]?.name).toBe("New draft")
    expect(closed).toEqual(["current"])
  } finally {
    dialog.dispose()
    queryClient.clear()
  }
})

test("only edited project fields are saved and an explicit clear is sent", async () => {
  closed.length = 0
  const f = fixture()
  source = f.source
  const queryClient = new QueryClient()
  const editing = { ...project, commands: { start: "echo original" }, icon: { color: "mint", override: "old icon" } }
  dialogID = "rename"
  const rename = mountModel(queryClient, editing)
  try {
    rename.model.setStore("name", "Named project")
    const renamed = nextMutationResult(queryClient)
    rename.model.submit(new SubmitEvent("submit", { cancelable: true }))
    await f.firstRequest.promise
    const peerIcon = { color: "cyan", override: "peer icon" }
    const persisted = {
      ...metadata, name: "Named project", commands: { start: "echo peer" }, icon: peerIcon,
      time: { created: 1, updated: 2 },
    }
    f.firstResult.resolve(persisted)
    await renamed
    expect(f.patches).toEqual([{ projectID: project.id, directory: "/repo", name: "Named project" }])
    expect(f.data.project[0]).toMatchObject({ name: "Named project", commands: { start: "echo peer" }, icon: peerIcon })

    dialogID = "clear"
    const clear = mountModel(queryClient, { ...editing, ...persisted, worktree: editing.worktree })
    try {
      clear.model.setStore("startup", "")
      const cleared = nextMutationResult(queryClient)
      clear.model.submit(new SubmitEvent("submit", { cancelable: true }))
      await cleared
      expect(f.patches[1]).toEqual({ projectID: project.id, directory: "/repo", commands: { start: "" } })
      expect(f.data.project[0]).toMatchObject({ name: "Named project", commands: { start: "" }, icon: peerIcon })
    } finally {
      clear.dispose()
    }
  } finally {
    rename.dispose()
    queryClient.clear()
  }
})

test("a rejected save retains the draft for an explicit retry", async () => {
  closed.length = 0
  const f = fixture()
  source = f.source
  const queryClient = new QueryClient()
  dialogID = "current"
  const dialog = mountModel(queryClient)
  try {
    dialog.model.setStore("name", "Unsaved name")
    dialog.model.setStore("iconOverride", "Unsaved icon")
    const failed = nextMutationResult(queryClient, "error")
    dialog.model.submit(new SubmitEvent("submit", { cancelable: true }))
    await f.firstRequest.promise
    f.firstResult.reject(new Error("Project metadata is unavailable"))
    await failed

    expect(dialog.model.save.isError).toBe(true)
    expect(dialog.model.store).toMatchObject({ name: "Unsaved name", iconOverride: "Unsaved icon" })
    expect(f.data.project[0]?.name).toBe("Original")
    expect(f.patches).toHaveLength(1)
    expect(closed).toEqual([])

    const saved = nextMutationResult(queryClient)
    dialog.model.submit(new SubmitEvent("submit", { cancelable: true }))
    await saved
    expect(f.patches).toHaveLength(2)
    expect(f.patches[1]).toEqual(f.patches[0])
    expect(f.data.project[0]?.name).toBe("Unsaved name")
    expect(closed).toEqual(["current"])
  } finally {
    dialog.dispose()
    queryClient.clear()
  }
})

test("a save receipt cannot close while a newer project icon is still being read", async () => {
  closed.length = 0
  const f = fixture()
  source = f.source
  const queryClient = new QueryClient()
  dialogID = "current"
  const dialog = mountModel(queryClient)
  let reader: FileReader | undefined
  const read = spyOn(FileReader.prototype, "readAsDataURL").mockImplementation(function (this: FileReader) {
    reader = this
  })
  const decoded = Promise.withResolvers<void>()
  const decode = spyOn(HTMLImageElement.prototype, "decode").mockReturnValue(decoded.promise)
  try {
    dialog.model.setStore("name", "Submitted")
    const firstSettled = nextMutationResult(queryClient)
    dialog.model.submit(new SubmitEvent("submit", { cancelable: true }))
    await f.firstRequest.promise

    const input = document.createElement("input")
    input.type = "file"
    const transfer = new DataTransfer()
    transfer.items.add(new File(["owned fixture"], "owned.png", { type: "image/png" }))
    input.files = transfer.files
    input.addEventListener("change", dialog.model.inputChange)
    input.dispatchEvent(new Event("change"))
    expect(reader).toBeDefined()
    f.firstResult.resolve({ ...metadata, name: "Submitted", time: { created: 1, updated: 2 } })
    await firstSettled
    expect(closed).toEqual([])
    expect(dialog.model.hasNewerChanges()).toBe(true)
    expect(dialog.model.saveDisabled()).toBe(true)

    const icon = "data:image/png;base64,b3duZWQ="
    if (!reader) throw new Error("Expected the fixture icon reader")
    Object.defineProperty(reader, "result", { value: icon })
    reader.dispatchEvent(new Event("loadend"))
    expect(dialog.model.saveDisabled()).toBe(true)
    decoded.resolve()
    await decoded.promise
    expect(dialog.model.store.iconOverride).toBe(icon)
    expect(dialog.model.saveDisabled()).toBe(false)
    expect(f.patches).toHaveLength(1)

    const secondSettled = nextMutationResult(queryClient)
    dialog.model.submit(new SubmitEvent("submit", { cancelable: true }))
    await secondSettled
    expect(f.patches[1]).toMatchObject({ icon: { override: icon } })
    expect(closed).toEqual(["current"])
  } finally {
    decode.mockRestore()
    read.mockRestore()
    dialog.dispose()
    queryClient.clear()
  }
})

test("an undecodable replacement keeps the current project icon and a later valid image clears the error", async () => {
  source = fixture().source
  const queryClient = new QueryClient()
  dialogID = "icon-preview"
  const original = "data:image/png;base64,original"
  const dialog = mountModel(queryClient, { ...project, icon: { override: original } })
  const broken = Promise.withResolvers<void>()
  const valid = Promise.withResolvers<void>()
  const decode = spyOn(HTMLImageElement.prototype, "decode")
    .mockReturnValueOnce(broken.promise)
    .mockReturnValueOnce(valid.promise)
  const read = spyOn(FileReader.prototype, "readAsDataURL").mockImplementation(function (this: FileReader, file: File) {
    Object.defineProperty(this, "result", { value: "data:image/png;base64," + file.name })
    this.dispatchEvent(new Event("loadend"))
  })
  const input = document.createElement("input")
  input.type = "file"
  input.addEventListener("change", dialog.model.inputChange)
  const choose = (name: string) => {
    const transfer = new DataTransfer()
    transfer.items.add(new File(["fixture"], name, { type: "image/png" }))
    input.files = transfer.files
    input.dispatchEvent(new Event("change"))
  }
  try {
    choose("broken.png")
    expect(dialog.model.saveDisabled()).toBe(true)
    broken.reject(new Error("Image decoding failed"))
    await broken.promise.catch(() => {})
    expect(dialog.model.store.iconReadFailed).toBe(true)
    expect(dialog.model.store.iconOverride).toBe(original)
    expect(dialog.model.saveDisabled()).toBe(false)

    choose("replacement.png")
    valid.resolve()
    await valid.promise
    expect(dialog.model.store.iconReadFailed).toBe(false)
    expect(dialog.model.store.iconOverride).toBe("data:image/png;base64,replacement.png")
    expect(dialog.model.saveDisabled()).toBe(false)
  } finally {
    decode.mockRestore()
    read.mockRestore()
    dialog.dispose()
    queryClient.clear()
  }
})
