import { ProjectID } from "@arforge-ai/schema/project-id"
import { getFilename } from "@arforge-ai/core/util/path"
import { useDialog } from "@arforge-ai/ui/context/dialog"
import { useMutation } from "@tanstack/solid-query"
import { createMemo, createSignal, onCleanup, untrack } from "solid-js"
import { createStore } from "solid-js/store"
import { useGlobal } from "@/context/global"
import { type LocalProject } from "@/context/layout"
import { captureProjectMetadata, resolveProjectMetadataID, updateProjectMetadata } from "@/context/project-metadata"
import { ServerConnection, useServer } from "@/context/server"
import { useServerSDK } from "@/context/server-sdk"

export function createEditProjectModel(props: { project: LocalProject; server: ServerConnection.Any }) {
  const dialog = useDialog()
  const global = useGlobal()
  const server = useServer()
  const ownerSDK = useServerSDK()
  const selectedSDK = ownerSDK()
  const conn = props.server
  const key = ServerConnection.key(conn)
  const source = global.ensureServerCtx(conn)
  const origin = captureProjectMetadata(
    source,
    server.projects.forServer(key).list,
    props.project,
    () =>
      ownerSDK.isAlive() &&
      ownerSDK() === selectedSDK &&
      global.servers.list().some((item) => ServerConnection.key(item) === key) &&
      global.ensureServerCtx(conn) === source,
  )
  const folderName = createMemo(() => getFilename(props.project.worktree))
  const defaultName = createMemo(() => props.project.name || folderName())
  const [store, setStore] = createStore({
    name: defaultName(),
    color: props.project.icon?.color,
    iconOverride: props.project.icon?.override,
    startup: props.project.commands?.start ?? "",
    dragOver: false,
    iconHover: false,
    iconReadFailed: false,
  })
  const draft = () => {
    const name = store.name.trim()
    return {
      name: name === folderName() ? "" : name,
      start: store.startup.trim(),
      color: store.color || "",
      override: store.iconOverride || "",
    }
  }
  type Draft = ReturnType<typeof draft>
  const initialDraft = untrack(draft)
  const [savedDraft, setSavedDraft] = createSignal<Draft>()
  const [iconReader, setIconReader] = createSignal<FileReader>()
  const hasNewerChanges = createMemo(() => {
    const saved = savedDraft()
    if (!saved) return false
    const next = draft()
    return (
      !!iconReader() ||
      saved.name !== next.name ||
      saved.start !== next.start ||
      saved.color !== next.color ||
      saved.override !== next.override
    )
  })

  function finishSave(input: Draft) {
    setSavedDraft(input)
    if (!hasNewerChanges()) dialog.close()
  }

  let iconInput: HTMLInputElement | undefined

  function retireIconReader() {
    const reader = iconReader()
    setIconReader(undefined)
    reader?.abort()
  }

  async function previewIcon(reader: FileReader) {
    if (iconReader() !== reader) return
    const url = reader.result
    try {
      if (typeof url !== "string" || !url) {
        setStore("iconReadFailed", true)
        return
      }
      const image = new Image()
      image.src = url
      await image.decode()
      if (iconReader() === reader) setStore({ iconOverride: url, iconHover: false })
    } catch {
      if (iconReader() === reader) setStore("iconReadFailed", true)
    } finally {
      if (iconReader() === reader) setIconReader(undefined)
    }
  }

  function selectFile(file: File) {
    retireIconReader()
    const isImage = file.type.startsWith("image/")
    setStore("iconReadFailed", !isImage)
    if (!isImage) return
    const reader = new FileReader()
    setIconReader(reader)
    reader.onloadend = () => void previewIcon(reader)
    reader.readAsDataURL(file)
  }

  onCleanup(retireIconReader)

  function drop(event: DragEvent) {
    event.preventDefault()
    setStore("dragOver", false)
    const file = event.dataTransfer?.files[0]
    if (file) selectFile(file)
  }

  function dragOver(event: DragEvent) {
    event.preventDefault()
    setStore("dragOver", true)
  }

  function dragLeave() {
    setStore("dragOver", false)
  }

  function inputChange(event: Event) {
    const input = event.currentTarget as HTMLInputElement
    const file = input.files?.[0]
    input.value = ""
    if (file) selectFile(file)
  }

  function iconClick() {
    if (store.iconOverride && store.iconHover) {
      retireIconReader()
      setStore({ iconOverride: "", iconReadFailed: false })
      return
    }
    iconInput?.click()
  }

  const save = useMutation(() => ({
    mutationFn: async (input: Draft & { dialogID: string }) => {
      if (!origin) return
      const { dialogID, ...changes } = input
      const { name, start, color, override } = changes
      const base = savedDraft() ?? initialDraft
      const current = () => dialog.active?.id === dialogID && origin.current()
      if (!current()) return
      const nameChanged = name !== base.name
      const startChanged = start !== base.start
      const colorChanged = color !== base.color
      const overrideChanged = override !== base.override
      if (!nameChanged && !startChanged && !colorChanged && !overrideChanged) {
        finishSave(changes)
        return
      }
      const request = { ...origin, current }
      const id = request.id ?? (await resolveProjectMetadataID(request))
      if (!id || !current()) return

      // The draft may predate another window's changes. Omitted fields preserve
      // the latest saved values, while an explicit empty value clears a field.
      const empty = ProjectID.isGlobal(id) ? undefined : ""
      const patch = {
        ...(nameChanged ? { name } : {}),
        ...(startChanged ? { commands: { start: start || empty } } : {}),
        ...(colorChanged || overrideChanged ? {
          icon: {
            ...(colorChanged ? { color: color || empty } : {}),
            ...(overrideChanged ? { override: override || empty } : {}),
          },
        } : {}),
      }

      if (!ProjectID.isGlobal(id)) {
        const result = await updateProjectMetadata({ ...request, id }, patch)
        if (!result || !current()) return
        if (result === "saved") {
          const cached = origin.sync.data.project.find((item) => item.id === id)
          const savedOverride = cached ? cached.icon?.override : override
          origin.sync.project.icon(origin.worktree, savedOverride || undefined)
        }
        if (current()) finishSave(changes)
        return
      }

      origin.sync.project.meta(origin.worktree, patch)
      if (current()) finishSave(changes)
    },
  }))

  const saveDisabled = () => save.isPending || !!iconReader()

  function submit(event: SubmitEvent) {
    event.preventDefault()
    const active = dialog.active
    if (saveDisabled() || !active || !origin?.current()) return
    save.mutate({ dialogID: active.id, ...draft() })
  }

  return {
    store,
    setStore,
    folderName,
    defaultName,
    save,
    saveDisabled,
    hasNewerChanges,
    submit,
    drop,
    dragOver,
    dragLeave,
    inputChange,
    iconClick,
    close() {
      dialog.close()
    },
    setIconInput(input: HTMLInputElement) {
      iconInput = input
    },
  }
}
