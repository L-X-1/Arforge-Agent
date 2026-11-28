import { operationIndex } from "@arforge-ai/sdk-next/remote"
import { Button } from "@arforge-ai/ui/button"
import { TextInputV2 } from "@arforge-ai/ui/v2/text-input-v2"
import { For, Show, createMemo, createSignal } from "solid-js"
import { capabilityMappingId, CONTROL_CENTER_CAPABILITY_MAP, type CapabilityMapping } from "@/capabilities/control-center-map"
import { uiCapabilityReviewFor } from "@/capabilities/ui-capability-review"
import { useLanguage } from "@/context/language"
import { sessionSettingsTab, type SessionSettingsValue } from "../session/session-settings-navigation"
import { useSessionOperationsText } from "../session/session-operations-text"
import { useControlCenterText } from "./control-center-text"
import { ManagementCollection } from "./management-collection"
import { ARFORGE_SETTINGS_TABS, type ArforgeSettingsValue } from "./navigation"

type Feature = (typeof CONTROL_CENTER_CAPABILITY_MAP)[number]["feature"]
const destinations: Partial<Record<Feature, ArforgeSettingsValue | SessionSettingsValue>> = {
  "system-overview": "arforge-overview",
  "providers-models-integrations": "arforge-integrations",
  "saved-permission-governance": "arforge-permissions",
  "experience-and-skill-lifecycle-governance": "arforge-evolution",
  "agent-diagnostics-and-runs": "arforge-diagnostics",
  "runtime-insight": "arforge-runtime",
  "artifact-receipts-and-audit": "arforge-runtime",
  "runtime-insight-recovery-review": "arforge-runtime",
  "mcp-capability-observability": "arforge-extensions",
  "workflow-plugin-skill-mcp": "arforge-extensions",
  "private-operations-overview": "arforge-operations",
  "goal-lifecycle": "session-goal-task",
  "personal-background-jobs": "session-automation",
  "team-and-subagent": "session-team",
  "workspace-snapshots": "arforge-workspace",
}

const methodCount = Object.keys(operationIndex).length

function useCoverageCopy() {
  const language = useLanguage()
  return (en: string, zh: string, zht: string) => language.locale() === "zh" ? zh : language.locale() === "zht" ? zht : en
}

export function CapabilityCoverage(props: { onNavigate?: (value: string) => void; hasSession?: boolean }) {
  const ui = useCoverageCopy()
  const t = useControlCenterText()
  const sessionText = useSessionOperationsText()
  const label = () => ui("Capabilities and API mapping", "能力与接口映射", "能力與介面對照")
  const destination = (feature: Feature) => {
    const value = destinations[feature]
    if (!value) return
    const session = sessionSettingsTab(value)
    if (session) return props.hasSession ? { value, title: sessionText()[session.label] } : undefined
    const global = ARFORGE_SETTINGS_TABS.find(item => item.value === value)
    return global && { value, title: t(global.label) }
  }
  const title = (entry: (typeof CONTROL_CENTER_CAPABILITY_MAP)[number]) => {
    if (entry.feature === "personal-background-jobs") return ui("Personal background jobs", "个人后台任务", "個人背景任務")
    if (entry.feature === "experience-and-skill-lifecycle-governance")
      return ui("Experience and skill lifecycle", "经验与技能生命周期", "經驗與技能生命週期")
    return destination(entry.feature)?.title ?? entry.feature.replaceAll("-", " ")
  }
  const boundary = (risk: CapabilityMapping["risk"]) => ({
    read: ui("Reading and monitoring", "查询与查看", "查詢與檢視"),
    write: ui("Includes changes", "含修改操作", "含修改操作"),
    confirm: ui("Includes confirmation", "含确认操作", "含確認操作"),
    "preview-confirm": ui("Includes preview or confirmation", "含预览或确认", "含預覽或確認"),
    internal: ui("Internal", "内部", "內部"),
  })[risk]
  const surface = (value: CapabilityMapping["surface"]) => ({
    "global-control-center": ui("Settings", "设置", "設定"),
    "session-control-center": ui("Current session", "当前会话", "目前會話"),
    "workspace-surface": ui("Workspace", "工作区", "工作區"),
    "transport-internal": ui("Internal transport", "内部传输", "內部傳輸"),
  })[value]
  return (
    <section class="flex flex-col gap-4" data-testid="control-center-coverage">
      <p class="arforge-management-search-scope">
        {ui(
          `Search ${methodCount} registered APIs by SDK name or HTTP path. Source review is independent of runtime verification.`,
          `可按 SDK 方法名或 HTTP 路径搜索 ${methodCount} 个已登记接口。源码复核和运行验证分别取证。`,
          `可按 SDK 方法名稱或 HTTP 路徑搜尋 ${methodCount} 個已登錄介面。原始碼複核與執行驗證分別取證。`,
        )}
      </p>
      <ManagementCollection
        label={label()}
        scope="static-capability-map"
        items={CONTROL_CENTER_CAPABILITY_MAP}
        identity={capabilityMappingId}
        title={title}
        description={(entry) => `${boundary(entry.risk)} · ${entry.methods.length} · ${entry.feature}`}
        searchText={(entry) => entry.methods.map((method) => {
          const operation = operationIndex[method]
          return `${method} ${operation?.method ?? ""} ${operation?.path ?? ""}`
        }).join(" ")}
      >
        {(entry) => (
          <Show when={entry} keyed>
            {(current) => (
              <div class="flex flex-col gap-3">
                <p class="arforge-management-search-scope">{surface(current.surface)} · {boundary(current.risk)} · {current.methods.length}</p>
                <Show when={props.onNavigate && destination(current.feature)}>
                  {(target) => (
                    <Button size="small" variant="secondary" class="self-start" onClick={() => props.onNavigate?.(target().value)}>
                      {ui(`Open ${target().title}`, `打开「${target().title}」`, `開啟「${target().title}」`)}
                    </Button>
                  )}
                </Show>
                <CapabilityMethods methods={current.methods} />
              </div>
            )}
          </Show>
        )}
      </ManagementCollection>
    </section>
  )
}

function CapabilityMethods(props: { methods: readonly string[] }) {
  const ui = useCoverageCopy()
  const [query, setQuery] = createSignal("")
  const filterLabel = () => ui("Filter methods in this group", "筛选本组方法", "篩選此組方法")
  const methods = createMemo(() => {
    const words = query().trim().toLowerCase().split(/\s+/)
    return props.methods.filter((method) => {
      const operation = operationIndex[method]
      const text = `${method} ${operation?.method ?? ""} ${operation?.path ?? ""}`.toLowerCase()
      return words.every(word => text.includes(word))
    })
  })
  const disposition = (method: string) => ({
    mapped: ui("Mapped · no separate review", "已登记，未独立复核", "已登錄，尚未獨立複核"),
    "semantic-ui": ui("Existing UI or adapter", "已有界面或适配器", "已有介面或配接器"),
    "transport-internal": ui("Internal transport", "传输内部接口", "傳輸內部介面"),
    "automation-internal": ui("Internal automation", "自动流程内部接口", "自動流程內部介面"),
    "ui-gap": ui("UI gap", "待补界面", "待補介面"),
  })[uiCapabilityReviewFor(method)?.disposition ?? "mapped"]
  return (
    <div class="flex min-w-0 flex-col gap-2">
      <Show when={props.methods.length > 8}>
        <TextInputV2 type="search" appearance="base" aria-label={filterLabel()}
          placeholder={filterLabel()} value={query()} onInput={(e) => setQuery(e.currentTarget.value)} />
      </Show>
      <For each={methods()} fallback={<p role="status">{ui("No matching methods", "没有匹配的方法", "沒有相符的方法")}</p>}>
        {(method) => {
          const operation = operationIndex[method]
          const review = uiCapabilityReviewFor(method)
          return (
            <details class="arforge-management-raw-details min-w-0" data-capability-method={method}>
              <summary class="wrap-anywhere">
                <code>{method}</code>{" · "}{disposition(method)}
              </summary>
              <div class="flex min-w-0 flex-col gap-2">
                <Show when={operation}>
                  {(value) => (
                    <code dir="ltr" class="select-text wrap-anywhere text-text-strong" data-testid="capability-http-route">
                      {value().method} {value().path}
                    </code>
                  )}
                </Show>
                <Show when={review} fallback={<p>{ui("See the generated API contract for this method.", "此接口以生成的 API 契约为准。", "此介面以產生的 API 契約為準。")}</p>}>
                  {(item) => (
                    <div>
                      <p class="wrap-anywhere">{item().rationale}</p>
                      <p>{ui("Source references", "源码依据", "原始碼依據")}</p>
                      <ul>
                        <For each={item().evidence}>{file => <li><code class="select-text wrap-anywhere">{file}</code></li>}</For>
                      </ul>
                    </div>
                  )}
                </Show>
              </div>
            </details>
          )
        }}
      </For>
    </div>
  )
}
