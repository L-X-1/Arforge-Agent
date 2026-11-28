import { onCleanup } from "solid-js"
import { useLanguage } from "@/context/language"
import { useSync } from "@/context/sync"
import { showToast } from "@/utils/toast"

export function useMcpToggle() {
  const sync = useSync()
  const language = useLanguage()

  let live = true
  onCleanup(() => {
    live = false
  })

  return {
    get state() {
      return sync().mcp.quick.state
    },
    get blocked() {
      const state = sync().mcp.quick.state
      return state.busy || !!state.check
    },
    mutate(name: string) {
      const source = sync()
      void source.mcp.quick.toggle(name).catch((error: unknown) => {
        if (!live || sync() !== source) return
        showToast({
          variant: "error",
          title: language.t("common.requestFailed"),
          description: error instanceof Error ? error.message : String(error),
        })
      })
    },
    check() {
      void sync().mcp.quick.check()
    },
  }
}
