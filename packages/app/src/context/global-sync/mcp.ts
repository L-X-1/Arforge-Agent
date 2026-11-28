import type { McpServer } from "@arforge-ai/client/promise"
import { onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { isTransientBootstrapReadError } from "./bootstrap-read"
import type { McpConnectionStatus } from "./types"

export async function toggleMcp(input: {
  status: McpServer["status"]["status"] | "needs_approval"
  connect: () => Promise<void>
  disconnect: () => Promise<void>
  authenticate: () => Promise<void>
  refresh?: () => Promise<void>
}) {
  if (input.status === "pending") return
  await {
    connected: input.disconnect,
    needs_auth: input.authenticate,
    needs_approval: input.connect,
    disabled: input.connect,
    failed: input.connect,
    needs_client_registration: input.connect,
  }[input.status]()
  await input.refresh?.()
}

type Status = McpConnectionStatus["status"]
type StatusCheck = { name: string; previous: Status }

export function createMcpQuickToggle(input: {
  status: (name: string) => Status | undefined
  toggle: (name: string) => Promise<void>
  read: () => Promise<Record<string, McpConnectionStatus>>
}) {
  const [state, setState] = createStore<{
    busy: boolean
    check?: StatusCheck
    confirmed?: StatusCheck & { actual: Status | undefined }
  }>({ busy: false })
  let live = true
  onCleanup(() => {
    live = false
  })

  const read = async (check: StatusCheck, showResult: boolean) => {
    try {
      const status = await input.read()
      if (!live) return
      setState({
        check: undefined,
        confirmed: showResult
          ? { ...check, actual: Object.hasOwn(status, check.name) ? status[check.name]?.status : undefined }
          : undefined,
      })
    } catch {
      if (live) setState("check", check)
    }
  }

  return {
    state,
    async toggle(name: string) {
      const previous = input.status(name)
      if (!live || state.busy || state.check || !previous || previous === "pending") return
      setState({ busy: true, confirmed: undefined })
      try {
        let uncertain = false
        try {
          await input.toggle(name)
        } catch (error) {
          if (!live) return
          if (!isTransientBootstrapReadError(error)) throw error
          uncertain = true
        }
        if (live) await read({ name, previous }, uncertain)
      } finally {
        if (live) setState("busy", false)
      }
    },
    async check() {
      const check = state.check
      if (!live || state.busy || !check) return
      setState("busy", true)
      try {
        await read(check, true)
      } finally {
        if (live) setState("busy", false)
      }
    },
  }
}
