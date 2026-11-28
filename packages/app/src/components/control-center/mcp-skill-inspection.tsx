import { For, Show, createEffect, on, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { ButtonV2 } from "@arforge-ai/ui/v2/button-v2"
import type { Mcp } from "@arforge-ai/schema/mcp"
import { useLanguage } from "@/context/language"
import { useServerSDK } from "@/context/server-sdk"
import { pathKey } from "@/utils/path-key"
import { createScopeRequestGuard } from "@/utils/scope-request"
import type { OperationsApi } from "@/utils/server"
import { ManagementStatus } from "../settings-v2/management-status"

export function McpSkillInspection(props: {
  api: () => { mcp: Pick<OperationsApi["mcp"], "listSkills" | "previewSkill"> }
  location: () => { location: { directory: string; workspace?: string } }
  server: string
  ready: () => boolean
}) {
  const language = useLanguage()
  const source = useServerSDK()
  const t = (en: string, zh: string) => language.locale().startsWith("zh") ? zh : en
  const [state, setState] = createStore<{
    catalog?: Mcp.SkillCatalog
    catalogBusy: boolean
    catalogError: boolean
    selected?: string
    preview?: Mcp.SkillPreview
    previewBusy: boolean
    previewError: boolean
  }>({ catalogBusy: false, catalogError: false, previewBusy: false, previewError: false })
  const key = () => JSON.stringify([source().scope, props.server, props.location().location, props.ready()])
  const guard = createScopeRequestGuard(key)
  let catalogRequest: AbortController | undefined
  let previewRequest: AbortController | undefined
  const clearPreview = () => {
    previewRequest?.abort()
    previewRequest = undefined
    setState({ selected: undefined, preview: undefined, previewBusy: false, previewError: false })
  }
  const reset = () => {
    guard.invalidate()
    catalogRequest?.abort()
    catalogRequest = undefined
    clearPreview()
    setState({ catalog: undefined, catalogBusy: false, catalogError: false })
  }
  createEffect(on(() => [key(), source()], reset, { defer: true }))
  onCleanup(reset)

  const matchesLocation = (
    response: { directory: string; workspaceID?: string },
    expected: { directory: string; workspace?: string },
  ) => pathKey(response.directory) === pathKey(expected.directory) && response.workspaceID === expected.workspace

  const loadCatalog = async () => {
    if (!props.ready() || state.catalogBusy) return
    clearPreview()
    const token = guard.capture(), owner = source(), server = props.server, location = { ...props.location().location }
    const controller = new AbortController()
    catalogRequest = controller
    const current = () => !controller.signal.aborted && props.ready() && source() === owner && guard.isCurrent(token)
    setState({ catalogBusy: true, catalogError: false, catalog: undefined })
    try {
      const result = await props.api().mcp.listSkills({ server, location }, { signal: controller.signal })
      if (!current()) return
      if (result.data.server !== server || !matchesLocation(result.location, location)) throw new Error("Skill source changed")
      setState("catalog", result.data)
    } catch {
      if (current()) setState("catalogError", true)
    } finally {
      if (current()) setState("catalogBusy", false)
    }
  }

  const inspect = async (skill: Mcp.Skill) => {
    const catalog = state.catalog
    if (!props.ready() || catalog?.status !== "available" || catalog.generation === undefined) return
    clearPreview()
    const token = guard.capture(), owner = source(), server = props.server, location = { ...props.location().location }
    const generation = catalog.generation
    const { uri, manifestSha256, proof } = skill
    const controller = new AbortController()
    previewRequest = controller
    const current = () => !controller.signal.aborted && props.ready() && source() === owner && guard.isCurrent(token)
    setState({ selected: uri, previewBusy: true })
    try {
      const result = await props.api().mcp.previewSkill({ server, location, generation, uri, manifestSha256, proof },
        { signal: controller.signal })
      if (!current()) return
      const data = result.data
      if (!matchesLocation(result.location, location) || data.server !== server || data.generation !== generation ||
        data.uri !== uri || data.manifestSha256 !== manifestSha256) throw new Error("Skill selection changed")
      setState("preview", data)
    } catch {
      if (current()) setState("previewError", true)
    } finally {
      if (current()) setState("previewBusy", false)
    }
  }

  return (
    <section class="arforge-management-task-form min-w-0" aria-busy={state.catalogBusy || state.previewBusy}
      aria-label={t("Remote skills", "远程技能")} data-testid="mcp-skill-inspection">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h4 class="text-13-medium text-text-strong">{t("Remote skills", "远程技能")}</h4>
        <ButtonV2 variant="ghost" disabled={!props.ready() || state.catalogBusy} onClick={() => void loadCatalog()}>
          {state.catalogBusy ? t("Reading…", "正在读取…") : state.catalog
            ? t("Refresh skills", "刷新技能") : t("Read skills", "读取技能")}
        </ButtonV2>
      </div>
      <p class="text-12-regular text-text-weak">
        {t("Read the skill file and check its source and fingerprint.", "只读查看服务提供的技能文件，并核对来源和摘要。")}
      </p>
      <ManagementStatus error={state.catalogError ? t("Unable to read remote skills. Check the connection and try again.",
        "暂时读不到远程技能，请检查服务连接后重试。") : undefined} />
      <Show when={state.catalog?.status === "unsupported"}>
        <p role="status">{t("This server does not offer a skills list.", "此服务没有提供远程技能列表。")}</p>
      </Show>
      <Show when={state.catalog?.status === "unavailable"}>
        <p role="status">{t("Skills are unavailable on this connection. Refresh or reconnect to try again.",
          "当前连接暂时无法读取技能。请刷新列表或重新连接。")}</p>
      </Show>
      <Show when={state.catalog?.status === "available" && state.catalog.skills.length === 0}>
        <p role="status">{t("The server has no skill files available for verification.", "此服务暂无可验证的技能文件。")}</p>
      </Show>
      <Show when={state.catalog?.status === "available" && state.catalog.skills.length > 0}>
        <ul class="flex min-w-0 flex-col gap-2">
          <For each={state.catalog?.skills}>
            {(skill) => <li class="flex flex-wrap items-start justify-between gap-2 rounded-md border border-border-weak-base p-3">
              <div class="min-w-0 flex-1 basis-44">
                <p class="break-words text-12-medium text-text-strong">{skill.name}</p>
                <p class="break-words text-12-regular text-text-weak">{skill.description}</p>
              </div>
              <ButtonV2 variant="neutral" disabled={!props.ready() || (state.selected === skill.uri && state.previewBusy)}
                aria-pressed={state.selected === skill.uri}
                aria-label={`${t("Preview", "预览")} ${skill.name}`} onClick={() => void inspect(skill)}>
                {t("Preview file", "预览文件")}
              </ButtonV2>
            </li>}
          </For>
        </ul>
      </Show>
      <Show when={state.previewBusy}>
        <p role="status">{t("Verifying the skill file…", "正在核对技能文件…")}</p>
      </Show>
      <ManagementStatus error={state.previewError ? t(
        "Unable to verify this file on the current connection. Refresh the skills list and try again.",
        "当前连接无法核对这个文件。请刷新技能列表后重试。",
      ) : undefined} />
      <Show when={state.preview}>
        {(preview) => <div class="min-w-0 rounded-md border border-border-weak-base p-3" data-testid="mcp-skill-preview">
          <p role="status" class="text-12-medium text-text-strong">
            {t("File matches the server manifest", "文件已核对，与服务清单一致")}
          </p>
          <dl class="mt-2 text-11-regular text-text-weak">
            <dt>{t("Source service", "来源服务")}</dt><dd class="break-words">{preview().server}</dd>
            <dt class="mt-1">{t("Source file", "来源文件")}</dt><dd class="break-all"><code>{preview().uri}</code></dd>
            <dt class="mt-1">SHA-256</dt><dd class="break-all"><code>{preview().manifestSha256}</code></dd>
            <dt class="mt-1">{t("Connection generation", "连接批次")}</dt><dd class="break-all"><code>{preview().generation}</code></dd>
          </dl>
          <pre class="mt-2 max-h-72 overflow-auto whitespace-pre-wrap rounded-md bg-background-stronger p-3 text-12-regular"
            style={{ "overflow-wrap": "anywhere" }}>{preview().text}</pre>
        </div>}
      </Show>
    </section>
  )
}
