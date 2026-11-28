import { ManagementTasks, type ManagementTask } from "./management-tasks"
import { ManagementStatus } from "../settings-v2/management-status"
import { useLanguage } from "@/context/language"
import { useControlCenterText } from "@/components/control-center/control-center-text"
import { Button } from "@arforge-ai/ui/button"
import { TextField } from "@arforge-ai/ui/text-field"
import { For, Show, createEffect, on, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import type { OperationsApi } from "@/utils/server"
import { createScopeRequestGuard, type ScopeRequestToken } from "@/utils/scope-request"
import { agentExtensionPublicError, isRetiredAgentCapabilityError } from "./agent-extension-error"
type LocationInput = {
  location: {
    directory: string
    workspace?: string
  }
}
type Customizations = Awaited<ReturnType<OperationsApi["agentCapabilities"]["customizationList"]>>["data"]
type SkillRead = Awaited<ReturnType<OperationsApi["agentCapabilities"]["skillRead"]>>["data"]
type SkillRoute = Awaited<ReturnType<OperationsApi["agentCapabilities"]["skillRoute"]>>["data"]
type SkillPreview = "skill" | "route"
const emptyPreviewStatus = () => ({ loading: false, error: "", notice: "" })
type WorkflowEvents = Awaited<ReturnType<OperationsApi["agentCapabilities"]["workflowRunEvents"]>>["data"]
const workflowEventPageSize = 200
export function AgentExtensionInsights(props: {
  api: () => OperationsApi
  location: () => LocationInput
  ready: () => boolean
}) {
  const t = useControlCenterText()
  const language = useLanguage()
  const [state, setState] = createStore({
    loading: false,
    error: "",
    notice: "",
    customizations: undefined as Customizations | undefined,
    skillID: "",
    skill: undefined as SkillRead | undefined,
    routeRequest: "",
    route: undefined as SkillRoute | undefined,
    skillPreviewStatus: { skill: emptyPreviewStatus(), route: emptyPreviewStatus() },
    commandName: "",
    commandArgs: "",
    rendered: "",
    workflowRunID: "",
    workflowEvents: undefined as WorkflowEvents | undefined,
    workflowEventsLoading: false,
    workflowEventsError: "",
    workflowEventsMore: false,
  })
  const locationScopeKey = () => {
    const value = props.location().location
    return value.directory + "\u0000" + (value.workspace ?? "")
  }
  const scopeGuard = createScopeRequestGuard(locationScopeKey)
  const skillPreviewReads: Partial<Record<SkillPreview, AbortController>> = {}
  const retireSkillPreview = (key: SkillPreview) => {
    skillPreviewReads[key]?.abort()
    delete skillPreviewReads[key]
  }
  const resetSkillPreview = (key: SkillPreview) => {
    retireSkillPreview(key)
    setState(key, undefined)
    setState("skillPreviewStatus", key, emptyPreviewStatus())
  }
  onCleanup(() => {
    retireSkillPreview("skill")
    retireSkillPreview("route")
  })
  let workflowEventRead: AbortController | undefined
  const retireWorkflowEventRead = () => {
    workflowEventRead?.abort()
    workflowEventRead = undefined
  }
  onCleanup(retireWorkflowEventRead)
  const resetWorkflowEvents = () => {
    retireWorkflowEventRead()
    setState({ workflowEvents: undefined, workflowEventsLoading: false, workflowEventsError: "", workflowEventsMore: false })
  }
  const changeWorkflowRunID = (value: string) => {
    if (value.trim() !== state.workflowRunID.trim()) resetWorkflowEvents()
    setState("workflowRunID", value)
  }
  const action = async (
    run: (location: LocationInput, request: ScopeRequestToken) => Promise<void>,
    notice: string,
    unavailable?: string,
  ) => {
    if (state.loading || !props.ready()) return
    const request = scopeGuard.capture()
    const requestedLocation = props.location()
    setState({ loading: true, error: "", notice: "" })
    try {
      await run(requestedLocation, request)
      if (scopeGuard.isCurrent(request)) setState("notice", notice)
    } catch (error) {
      if (scopeGuard.isCurrent(request)) {
        if (unavailable && isRetiredAgentCapabilityError(error)) {
          setState("notice", unavailable)
        } else {
          setState("error", agentExtensionPublicError(error, t("Unknown Agent extension error")))
        }
      }
    } finally {
      if (scopeGuard.isCurrent(request)) setState("loading", false)
    }
  }
  const loadCustomizations = () =>
    action(
      async (location, request) => {
        const result = await props.api().agentCapabilities.customizationList(location)
        if (scopeGuard.isCurrent(request)) setState("customizations", result.data)
      },
      t("\u81EA\u5B9A\u4E49\u547D\u4EE4\u548C Hook \u6E05\u5355\u5DF2\u5237\u65B0\u3002"),
      t("当前运行时不提供自定义命令和钩子（Hook）检查；技能（Skill）与工作流（Workflow）功能仍可正常使用。"),
    )
  const previewSkill = async <T,>(
    key: SkillPreview,
    read: (api: OperationsApi, location: LocationInput, signal: AbortSignal) => Promise<{ data: T }>,
    commit: (value: T) => void,
    notice: string,
  ) => {
    if (skillPreviewReads[key] || !props.ready()) return
    const source = props.api()
    const request = scopeGuard.capture()
    const controller = new AbortController()
    skillPreviewReads[key] = controller
    const current = () => skillPreviewReads[key] === controller && props.ready() && props.api() === source &&
      scopeGuard.isCurrent(request)
    setState("skillPreviewStatus", key, { loading: true, error: "", notice: "" })
    try {
      const { data } = await read(source, props.location(), controller.signal)
      if (current()) {
        commit(data)
        setState("skillPreviewStatus", key, "notice", notice)
      }
    } catch (error) {
      if (current())
        setState("skillPreviewStatus", key, "error", agentExtensionPublicError(error, t("Unknown Agent extension error")))
    } finally {
      if (skillPreviewReads[key] === controller) {
        delete skillPreviewReads[key]
        setState("skillPreviewStatus", key, "loading", false)
      }
    }
  }
  const changeSkillID = (value: string) => {
    if (value.trim() !== state.skillID.trim()) resetSkillPreview("skill")
    setState("skillID", value)
  }
  const changeRouteRequest = (value: string) => {
    if (value.trim() !== state.routeRequest.trim()) resetSkillPreview("route")
    setState("routeRequest", value)
  }
  const readSkill = async () => {
    const skillID = state.skillID.trim()
    if (!skillID) return
    await previewSkill("skill", async (api, location, signal) => {
      const response = await api.agentCapabilities.skillRead({ ...location, skillID, maxChars: 60_000 }, { signal })
      if (response.data.ok && response.data.manifest.id.toLowerCase() !== skillID.toLowerCase())
        throw new Error("Skill content was returned for a different ID")
      return response
    }, (data) => setState("skill", data), t("Skill 内容已通过只读边界加载。"))
  }
  const routeSkills = async () => {
    const request = state.routeRequest.trim()
    if (!request) return
    await previewSkill(
      "route",
      (api, location, signal) => api.agentCapabilities.skillRoute({ ...location, request }, { signal }),
      (data) => setState("route", data),
      t("Skill 路由预览已生成；没有执行任何 Skill。"),
    )
  }
  const renderCommand = () =>
    action(async (location, request) => {
      const result = await props.api().agentCapabilities.customizationRender({
        ...location,
        name: state.commandName.trim(),
        args: state.commandArgs,
      })
      if (scopeGuard.isCurrent(request)) setState("rendered", result.data.rendered)
    }, t("\u81EA\u5B9A\u4E49\u547D\u4EE4\u6A21\u677F\u5DF2\u53EA\u8BFB\u6E32\u67D3\u3002"))
  const loadWorkflowEvents = async (append = false) => {
    const runID = state.workflowRunID.trim()
    if (!runID || workflowEventRead || !props.ready()) return
    const previous = append ? state.workflowEvents : undefined
    if (append && (!state.workflowEventsMore || previous?.run_id !== runID)) return
    const after = previous?.next_after ?? 0
    const source = props.api()
    const request = scopeGuard.capture()
    const read = new AbortController()
    workflowEventRead = read
    const current = () => workflowEventRead === read && props.ready() && props.api() === source &&
      state.workflowRunID.trim() === runID && scopeGuard.isCurrent(request)
    setState({ workflowEventsLoading: true, workflowEventsError: "" })
    try {
      const { data } = await source.agentCapabilities.workflowRunEvents(
        { ...props.location(), runID, after, limit: workflowEventPageSize },
        { signal: read.signal },
      )
      if (!current()) return
      if (data.run_id !== runID || data.next_after !== (data.items.at(-1)?.sequence ?? after) ||
        data.items.some((item, index) => item.sequence <= (data.items[index - 1]?.sequence ?? after)))
        throw new Error("Workflow event page does not match the selected run or cursor")
      const items = previous ? [...previous.items, ...data.items] : data.items
      setState({
        workflowEvents: { ...data, items, count: items.length },
        workflowEventsMore: data.items.length === workflowEventPageSize,
      })
    } catch (error) {
      if (current()) setState("workflowEventsError", agentExtensionPublicError(error, t("Unknown Agent extension error")))
    } finally {
      if (workflowEventRead === read) {
        workflowEventRead = undefined
        setState("workflowEventsLoading", false)
      }
    }
  }
  let previousScopeKey: string | undefined
  createEffect(
    on(
      () => (props.ready() ? "ready" : "not-ready") + "\u0000" + locationScopeKey(),
      (scopeKey) => {
        scopeGuard.current()
        const scopeChanged = previousScopeKey !== undefined && previousScopeKey !== scopeKey
        previousScopeKey = scopeKey
        if (scopeChanged) {
          resetWorkflowEvents()
          resetSkillPreview("skill")
          resetSkillPreview("route")
        }
        if (!props.ready()) return
        if (scopeChanged) {
          setState({
            loading: false,
            error: "",
            notice: "",
            customizations: undefined,
            rendered: "",
          })
        }
        void loadCustomizations()
      },
    ),
  )
  const taskCopy = () =>
    language.locale().startsWith("zh")
      ? { loaded: "已读取当前来源的结果", readonly: "只读查询与预览；保留原权限与来源" }
      : {
          loaded: "Results from the current source",
          readonly: "Read-only query and preview; existing permission and source rules apply",
        }
  const eventCopy = () => {
    const locale = language.locale()
    if (locale === "zh") return { more: "加载更多事件", count: (count: number) => `已加载 ${count} 条事件` }
    if (locale === "zht") return { more: "載入更多事件", count: (count: number) => `已載入 ${count} 條事件` }
    return { more: "Load more events", count: (count: number) => `${count} events loaded` }
  }
  const tasks: ManagementTask[] = [
    {
      id: "read-skill",
      title: () => t("读取 Skill"),
      description: () => (state.skill ? taskCopy().loaded : taskCopy().readonly),
      render: () => (
        <div class="arforge-management-task-form">
          <h3 class="text-13-medium text-text-strong">{t("\u8BFB\u53D6 Skill")}</h3>
          <TextField
            label={t("Skill ID")}
            value={state.skillID}
            onChange={changeSkillID}
            placeholder="superpowers"
          />
          <div>
            <Button
              size="small"
              variant="secondary"
              disabled={!props.ready() || state.skillPreviewStatus.skill.loading || !state.skillID.trim()}
              onClick={readSkill}
            >
              {t("\u53EA\u8BFB\u52A0\u8F7D")}
            </Button>
          </div>
          <ManagementStatus
            loading={state.skillPreviewStatus.skill.loading}
            error={state.skillPreviewStatus.skill.error}
            notice={state.skill?.ok ? state.skillPreviewStatus.skill.notice : undefined}
          />
          <Show when={state.skill}>
            {(value) => (
              <Show when={value().ok} fallback={<p class="text-12-regular text-text-danger">{skillError(value())}</p>}>
                <pre class="max-h-72 overflow-auto whitespace-pre-wrap rounded-md bg-background-stronger p-3 text-11-regular">
                  {skillContent(value())}
                </pre>
              </Show>
            )}
          </Show>
        </div>
      ),
    },
    {
      id: "route-skills",
      title: () => t("Skill 路由预览"),
      description: () => (state.route ? taskCopy().loaded : taskCopy().readonly),
      render: () => (
        <div class="arforge-management-task-form">
          <h3 class="text-13-medium text-text-strong">{t("Skill \u8DEF\u7531\u9884\u89C8")}</h3>
          <textarea
            class="min-h-24 resize-y rounded-md border border-border-weak-base bg-background-base p-3 text-12-regular text-text-strong"
            value={state.routeRequest}
            onInput={(event) => changeRouteRequest(event.currentTarget.value)}
            placeholder={t(
              "\u7C98\u8D34\u4E00\u6BB5\u771F\u5B9E\u4EFB\u52A1\uFF1B\u8FD9\u91CC\u53EA\u8BA1\u7B97\u5E94\u8BE5\u4F7F\u7528\u54EA\u4E9B Skill\u3002",
            )}
          />
          <div>
            <Button
              size="small"
              variant="secondary"
              disabled={!props.ready() || state.skillPreviewStatus.route.loading || !state.routeRequest.trim()}
              onClick={routeSkills}
            >
              {t("\u9884\u89C8\u8DEF\u7531")}
            </Button>
          </div>
          <ManagementStatus {...state.skillPreviewStatus.route} />
          <Show when={state.route}>{(value) => <JsonPreview value={value()} />}</Show>
        </div>
      ),
    },
    {
      id: "commands",
      title: () => t("自定义命令 / Hook"),
      description: () => (state.customizations ? taskCopy().loaded : taskCopy().readonly),
      render: () => (
        <div class="arforge-management-task-form">
          <div class="flex items-center justify-between gap-3">
            <h3 class="text-13-medium text-text-strong">{t("\u81EA\u5B9A\u4E49\u547D\u4EE4 / Hook")}</h3>
            <Button size="small" variant="ghost" disabled={state.loading} onClick={loadCustomizations}>
              {t("\u5237\u65B0")}
            </Button>
          </div>
          <Show when={state.customizations}>
            {(value) => (
              <>
                <div class="flex flex-wrap gap-2">
                  <For each={value().commands.items}>
                    {(command) => (
                      <Button size="small" variant="ghost" onClick={() => setState("commandName", command.name)}>
                        /{command.name}
                      </Button>
                    )}
                  </For>
                </div>
                <p class="text-11-regular text-text-weak">
                  {value().commands.count}
                  {t("\u4E2A\u547D\u4EE4 \u00B7")}
                  {value().hooks.count}
                  {t("\u4E2A Hook\uFF1BHook \u5728\u8FD9\u91CC\u53EA\u8BFB\u5C55\u793A\uFF0C\u4E0D\u6267\u884C\u3002")}
                </p>
              </>
            )}
          </Show>
          <TextField
            label={t("\u547D\u4EE4\u540D")}
            value={state.commandName}
            onChange={(value) => setState("commandName", value)}
            placeholder={t("review")}
          />
          <TextField
            label={t("\u6A21\u677F\u53C2\u6570")}
            value={state.commandArgs}
            onChange={(value) => setState("commandArgs", value)}
            placeholder={t("src/server.ts")}
          />
          <div>
            <Button
              size="small"
              variant="secondary"
              disabled={state.loading || !state.commandName.trim()}
              onClick={renderCommand}
            >
              {t("\u6E32\u67D3\u4F46\u4E0D\u6267\u884C")}
            </Button>
          </div>
          <Show when={state.rendered}>
            <pre class="max-h-48 overflow-auto whitespace-pre-wrap rounded-md bg-background-stronger p-3 text-11-regular">
              {state.rendered}
            </pre>
          </Show>
        </div>
      ),
    },
    {
      id: "workflow-events",
      title: () => t("Workflow 事件"),
      description: () => (state.workflowEvents ? taskCopy().loaded : taskCopy().readonly),
      render: () => (
        <div class="arforge-management-task-form">
          <h3 class="text-13-medium text-text-strong">{t("Workflow \u4E8B\u4EF6")}</h3>
          <TextField
            label={t("Workflow Run ID")}
            value={state.workflowRunID}
            onChange={changeWorkflowRunID}
            placeholder="run_..."
          />
          <div class="flex flex-wrap items-center gap-2">
            <Button
              size="small"
              variant="secondary"
              disabled={!props.ready() || state.workflowEventsLoading || !state.workflowRunID.trim()}
              onClick={() => void loadWorkflowEvents()}
            >
              {t("\u52A0\u8F7D\u4E8B\u4EF6\u9875")}
            </Button>
            <Show when={state.workflowEventsMore}>
              <Button
                size="small"
                variant="secondary"
                disabled={!props.ready() || state.workflowEventsLoading}
                onClick={() => void loadWorkflowEvents(true)}
              >
                {eventCopy().more}
              </Button>
            </Show>
            <Show when={state.workflowEvents}>
              {(result) => <span class="text-text-weak">{eventCopy().count(result().count)}</span>}
            </Show>
          </div>
          <ManagementStatus loading={state.workflowEventsLoading} error={state.workflowEventsError} />
          <Show when={state.workflowEvents}>{(value) => <JsonPreview value={value()} />}</Show>
        </div>
      ),
    },
  ]
  return (
    <section class="flex flex-col gap-4" data-testid="agent-extension-insights" aria-busy={state.loading}>
      <ManagementStatus
        loading={state.loading}
        initialLoading={!state.customizations}
        error={state.error}
        notice={state.notice}
      />
      <ManagementTasks
        label={t("Agent 扩展语义层")}
        scope={locationScopeKey()}
        scopeLabel={props.location().location.directory}
        tasks={tasks}
      />
    </section>
  )
}
function JsonPreview(props: { value: unknown }) {
  const language = useLanguage()
  return (
    <details class="arforge-management-raw-details">
      <summary>{language.t("controlApproval.technicalDetails")}</summary>
      <pre>{JSON.stringify(props.value, null, 2)}</pre>
    </details>
  )
}
function skillContent(value: SkillRead) {
  return value.ok ? value.content : ""
}
function skillError(value: SkillRead) {
  return value.ok ? "" : value.error
}
