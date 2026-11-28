import { AgentCapability } from "@arforge-ai/schema/agent-capability"
import { Button } from "@arforge-ai/ui/button"
import { useUIPresentation } from "@arforge-ai/ui/context/presentation"
import { Schema } from "effect"
import { Show, createEffect, on, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/context/language"
import type { OperationsApi } from "@/utils/server"

const maxFileBytes = 1024 * 1024
const filename = "arforge-evolution-audit-checkpoint.json"
const decodeCheckpoint = Schema.decodeUnknownSync(AgentCapability.EvolutionAuditCheckpoint)

type Checkpoint = AgentCapability.EvolutionAuditCheckpoint
type Result = AgentCapability.EvolutionAuditCheckpointResult
type LocationInput = { location: { directory: string; workspace?: string } }

export function EvolutionAuditCheckpointPanel(props: {
  api: () => OperationsApi
  location: () => LocationInput
  ready: () => boolean
  download: (name: string, format: string, content: string) => void
  onResult: (result: Result) => void
}) {
  const language = useLanguage()
  const presentation = useUIPresentation()
  const ui = (en: string, zh: string, zht: string) => language.locale() === "zh" ? zh : language.locale() === "zht" ? zht : en
  const [state, setState] = createStore({
    busy: false,
    error: "",
    result: undefined as Result | undefined,
    captured: undefined as Checkpoint | undefined,
  })
  let generation = 0
  const blocked = () => !props.ready() || state.busy
  const sourceKey = () => {
    const { directory, workspace } = props.location().location
    return JSON.stringify([directory, workspace])
  }
  createEffect(on(() => [props.api(), sourceKey(), props.ready()], () => {
    generation++
    setState({ busy: false, error: "", result: undefined, captured: undefined })
  }))
  onCleanup(() => { generation++ })

  const submit = async (file?: File) => {
    if (!props.ready() || state.busy) return
    const token = ++generation
    const api = props.api()
    const location = props.location()
    const source = sourceKey()
    const current = () => token === generation && props.ready() && props.api() === api && source === sourceKey()
    setState({ busy: true, error: "", result: undefined })
    try {
      let checkpoint: Checkpoint | undefined
      if (file) {
        try {
          if (file.size > maxFileBytes) throw new Error("File too large")
          checkpoint = decodeCheckpoint(JSON.parse(await file.text()))
          if (new Set(checkpoint.heads.map(head => head.aggregate_key)).size !== checkpoint.heads.length)
            throw new Error("Duplicate checkpoint entries")
        } catch {
          if (current()) setState("error", ui(
            "Choose a valid Arforge audit checkpoint JSON file up to 1 MB.",
            "请选择有效的 Arforge 审计基准 JSON 文件，大小不超过 1 MB。",
            "請選擇有效的 Arforge 稽核基準 JSON 檔案，大小不超過 1 MB。",
          ))
          return
        }
      }
      if (!current()) return
      const { data } = await api.agentCapabilities.evolutionAuditCheckpoint({
        ...location,
        ...(checkpoint ? { checkpoint } : {}),
      })
      if (!current()) return
      setState("result", data)
      if (data.status === "captured") setState("captured", data.checkpoint)
      props.onResult(data)
    } catch {
      if (current()) setState("error", ui(
        "The current server could not complete the audit checkpoint check. Try again when it is available.",
        "当前服务器未能完成审计基准操作。请在连接恢复后重试。",
        "目前的伺服器未能完成稽核基準操作。請在連線恢復後重試。",
      ))
    } finally {
      if (current()) setState("busy", false)
    }
  }

  const outcome = (result: Result): string => {
    switch (result.status) {
      case "captured": return ui(
        "Checkpoint ready. Download its JSON and keep it independently of the database.",
        "基准已生成。请下载 JSON，并与数据库分开保存。",
        "基準已產生。請下載 JSON，並與資料庫分開保存。",
      )
      case "matched": return ui("The current audit matches this checkpoint.", "当前审计记录与基准一致。", "目前的稽核記錄與基準一致。")
      case "extended": return ui(
        "All prior records are preserved. Additional records were found.",
        "基准中的记录均保留，当前有新增记录。",
        "基準中的記錄均保留，目前有新增記錄。",
      )
      case "mismatch": return ui(
        `Checkpoint mismatch. Chains missing a saved record: ${result.missing_heads}. Chains with a changed digest: ${result.changed_heads}.`,
        `审计记录与基准不符。找不到基准记录的审计链有 ${result.missing_heads} 条，摘要不同的有 ${result.changed_heads} 条。`,
        `稽核記錄與基準不符。找不到基準記錄的稽核鏈有 ${result.missing_heads} 條，摘要不同的有 ${result.changed_heads} 條。`,
      )
      case "different_scope": return ui("This checkpoint belongs to a different account scope.", "这份基准来自另一个账户范围。", "這份基準來自另一個帳戶範圍。")
      case "invalid_chain": return ui("The current records failed their hash check.", "现存记录的哈希校验失败。", "現存記錄的雜湊驗證失敗。")
      case "empty": return ui("There are no audit records to capture yet.", "有审计记录后才能生成基准。", "有稽核記錄後才能產生基準。")
      case "too_large": return ui("The audit exceeds the supported checkpoint size.", "记录链数量超出当前基准文件的上限。", "記錄鏈數量超出目前基準檔案的上限。")
    }
    return ui("The server returned an unsupported result.", "服务器返回了无法识别的核验结果。", "伺服器傳回無法識別的驗證結果。")
  }
  const reportedCounts = () => {
    const result = state.result
    return result && "expected_events" in result ? result : undefined
  }
  const failure = () => state.result && ["mismatch", "different_scope", "invalid_chain"].includes(state.result.status)
  return (
    <section class="min-w-0 rounded-md border border-border-weak-base p-3 flex flex-col gap-3"
      data-testid="evolution-audit-checkpoint" aria-labelledby="evolution-audit-checkpoint-title" aria-busy={state.busy}>
      <h4 id="evolution-audit-checkpoint-title" class="arforge-management-section-title text-text-strong">
        {ui("Audit checkpoint", "审计基准", "稽核基準")}
      </h4>
      <p class="arforge-management-copy text-text-weak">
        {ui("Compare against a checkpoint you previously saved. This checks that earlier records are still present and unchanged.",
          "用以前单独保存的基准核验，确认当时记录仍然存在且内容一致。",
          "用以前單獨保存的基準核驗，確認當時記錄仍然存在且內容一致。")}
      </p>
      <div class="flex flex-wrap items-center gap-2">
        <Button size="small" variant="secondary" disabled={blocked()} onClick={() => void submit()}>
          {ui("Generate checkpoint", "生成审计基准", "產生稽核基準")}
        </Button>
        <label data-component="button" data-size="small" data-variant="secondary" data-presentation={presentation()}
          class="relative focus-within:ring-2 focus-within:ring-border-focus"
          classList={{ "opacity-60": blocked() }}>
          {ui("Choose checkpoint file", "选择基准文件核验", "選擇基準檔案核驗")}
          <input class="absolute inset-0 h-full w-full cursor-pointer opacity-0" type="file"
            disabled={blocked()} accept=".json,application/json" data-testid="evolution-audit-checkpoint-input"
            onChange={(event) => {
              const file = event.currentTarget.files?.[0]
              event.currentTarget.value = ""
              if (file) void submit(file)
            }} />
        </label>
        <Show when={state.captured}>
          {(data) => <Button size="small" variant="ghost" disabled={blocked()}
            onClick={() => props.download(filename, "application/json", JSON.stringify(data(), null, 2) + "\n")}>
            {ui("Download checkpoint JSON", "下载基准 JSON", "下載基準 JSON")}
          </Button>}
        </Show>
      </div>
      <Show when={state.error}><p role="alert" class="text-text-danger arforge-management-copy">{state.error}</p></Show>
      <Show when={state.result}>
        {(result) => <div classList={{ "text-text-danger": failure(), "text-text-strong": !failure() }} class="arforge-management-copy">
          <p class="font-medium" role="status" data-checkpoint-status={result().status}>{outcome(result())}</p>
          <Show when={reportedCounts()}>
            {(counts) => <p class="text-text-weak">{ui(
              `Checkpoint ${counts().expected_events} records · current ${counts().current_events} records`,
              `基准 ${counts().expected_events} 条 · 当前 ${counts().current_events} 条`,
              `基準 ${counts().expected_events} 條 · 目前 ${counts().current_events} 條`,
            )}</p>}
          </Show>
        </div>}
      </Show>
    </section>
  )
}
