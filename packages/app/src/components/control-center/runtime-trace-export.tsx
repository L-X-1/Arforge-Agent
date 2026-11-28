import { Show, createEffect, on, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { ButtonV2 } from "@arforge-ai/ui/v2/button-v2"
import { useLanguage } from "@/context/language"
import { downloadText } from "@/utils/download-text"
import type { OperationsApi } from "@/utils/server"

type Input = Parameters<OperationsApi["runtimeInsight"]["runTrace"]>[0]
type Output = Awaited<ReturnType<OperationsApi["runtimeInsight"]["runTrace"]>>

const copy = {
  en: {
    button: "Export trace JSON",
    detail: "Download a trace reconstructed from this run's records for OpenTelemetry tools. The file contains timing, status and generated IDs.",
    pending: "The run needs a recorded finish time before it can be exported.",
    failed: "Could not export this run. Refresh the records and try again.",
    done: (actions: number) => `Download started · ${actions} action spans`,
    omitted: (actions: number) => `${actions} actions lacked an observation interval within this run.`,
    cap: "The export inspected the 100 most recent action proposals for this run.",
  },
  zh: {
    button: "导出追踪 JSON",
    detail: "从这次运行的记录重建追踪，下载后可在 OpenTelemetry 工具中查看。文件包含时序、状态和生成的标识。",
    pending: "有结束时间的运行可以导出。",
    failed: "这次运行暂时无法导出。请刷新运行记录后重试。",
    done: (actions: number) => `已发起下载 · ${actions} 条动作跨度`,
    omitted: (actions: number) => `${actions} 条动作缺少落在该运行内的观察区间。`,
    cap: "本次导出检查了该运行最近的 100 条动作提议。",
  },
  zht: {
    button: "匯出追蹤 JSON",
    detail: "從這次執行的記錄重建追蹤，下載後可在 OpenTelemetry 工具中檢視。檔案包含時序、狀態和產生的識別碼。",
    pending: "有結束時間的執行可以匯出。",
    failed: "這次執行暫時無法匯出。請重新整理執行記錄後重試。",
    done: (actions: number) => `已開始下載 · ${actions} 條動作跨度`,
    omitted: (actions: number) => `${actions} 條動作缺少落在該執行內的觀察區間。`,
    cap: "這次匯出檢查了該執行最近的 100 條動作提議。",
  },
}

export function RuntimeTraceExportPanel(props: {
  api: () => OperationsApi
  input: () => Input
  ready: () => boolean
  finished: boolean
}) {
  const language = useLanguage()
  const c = () => language.locale() === "zh" ? copy.zh : language.locale() === "zht" ? copy.zht : copy.en
  const [state, setState] = createStore({ busy: false, error: false, receipt: undefined as Omit<Output, "document"> | undefined })
  let request: AbortController | undefined
  const source = () => {
    const { location, runID, sessionID } = props.input()
    return JSON.stringify([location?.directory, location?.workspace, sessionID, runID, props.ready(), props.finished])
  }
  const retire = () => {
    request?.abort()
    request = undefined
  }
  createEffect(on([props.api, source], () => {
    retire()
    setState({ busy: false, error: false, receipt: undefined })
  }))
  onCleanup(retire)

  const download = async () => {
    if (!props.ready() || !props.finished || request) return
    const api = props.api()
    const key = source()
    const pending = new AbortController()
    const current = () => request === pending && !pending.signal.aborted && props.api() === api && source() === key
    request = pending
    setState({ busy: true, error: false, receipt: undefined })
    try {
      const { document, ...receipt } = await api.runtimeInsight.runTrace(props.input(), { signal: pending.signal })
      if (!current()) return
      downloadText(`arforge-trace-${receipt.traceID}.json`, "application/json", JSON.stringify(document, null, 2) + "\n")
      setState("receipt", receipt)
    } catch {
      if (current()) setState("error", true)
    } finally {
      if (request === pending) {
        request = undefined
        setState("busy", false)
      }
    }
  }

  return (
    <section class="min-w-0 grid gap-2 rounded-md border border-border-weak-base p-2 arforge-management-copy"
      data-testid="runtime-trace-export" aria-busy={state.busy}>
      <p class="text-text-weak">{c().detail}</p>
      <div class="flex flex-wrap items-center gap-2">
        <ButtonV2 size="small" variant="neutral" disabled={state.busy || !props.ready() || !props.finished}
          onClick={() => void download()}>{c().button}</ButtonV2>
        <Show when={!props.finished}><span class="text-text-weak">{c().pending}</span></Show>
      </div>
      <Show when={state.error}><p role="alert" class="text-text-danger">{c().failed}</p></Show>
      <Show when={state.receipt}>{(receipt) => (
        <div class="min-w-0 text-text-weak" role="status">
          <p class="text-text-strong">{c().done(receipt().actionSpans)}</p>
          <code class="break-all">{receipt().traceID}</code>
          <Show when={receipt().omittedActions > 0}><p>{c().omitted(receipt().omittedActions)}</p></Show>
          <Show when={receipt().capped}><p>{c().cap}</p></Show>
        </div>
      )}</Show>
    </section>
  )
}
