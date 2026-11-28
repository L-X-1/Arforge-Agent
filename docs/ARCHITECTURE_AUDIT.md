# Arforge 当前架构、启用状态与清理审查

审查基线为 2026-11-23 的本地工作树，Git 基点 `92b769b9`。工作树还包含未提交的源码和文档，本报告描述的是这一份工作树。运行过程与接口看[系统设计](SYSTEM_DESIGN.md)，完整目录清单看[仓库结构](REPOSITORY_STRUCTURE.md)。本文说明哪些模块处于当前运行路径、哪些需要特定条件、哪些可以考虑清理。

## 1. 按运行入口理解整个项目

| 部分 | 入口、归属和依赖方向 |
| --- | --- |
| Web 工作台 | `packages/app/index.html` 挂载 Solid 应用，浏览器通过 HTTP 调用后端，以 SSE 接收会话事件，终端等能力另有 WebSocket 通道。浏览器入口已有 `platform: "web"`。 [Web 入口](../packages/app/src/entry.tsx) · [事件协议](../packages/protocol/src/groups/event.ts) · [终端协议](../packages/protocol/src/groups/pty.ts) |
| 桌面工作台 | Electron 加载同一 App，注入原生文件选择、窗口、内嵌网页工作台等能力，并启动本机 TypeScript 后端进程。桌面壳与 Web 构建分别有入口。 [桌面渲染器](../packages/desktop/src/renderer/index.tsx) · [后台子进程](../packages/desktop/src/main/sidecar.ts) |
| 产品 CLI 与 HTTP 装配 | 根脚本进入 `packages/arforge/src/index.ts`。`serve` 将实例路由和 `packages/server` 的类型化处理器装配到同一个服务，正式会话路径使用 `SessionExecutionFormal`。另有供 SDK 和预览 CLI 使用的嵌入式装配，绑定 Core 的 `SessionExecutionLocal`。 [根入口](../package.json) · [实例 HTTP 装配](../packages/arforge/src/server/routes/instance/httpapi/server.ts) · [嵌入装配](../packages/server/src/routes.ts) · [SDK 调用方](../packages/sdk-next/src/arforge.ts) · [预览 CLI](../packages/cli/src/commands/handlers/serve.ts) |
| 业务运行与数据 | Core 管理会话接纳、Session Runner、消息和事件投影、工具权限及持久化。`llm` 管理模型协议与请求传输。`schema` 定义数据，`protocol` 定义公开 API，两者由服务端与客户端共同消费。 [会话](../packages/core/src/session.ts) · [Runner](../packages/core/src/session/runner/index.ts) · [工具注册](../packages/core/src/tool/registry.ts) · [数据库](../packages/core/src/database/database.ts) · [数据与部署设计](DATA_AND_DEPLOYMENT_DESIGN.md) |
| Python 兼容和工程工具 | 根 `arforge/` 提供旧入口转发、兼容模块、数据迁移和相关验证。根目录的 `script/`、`scripts/`、`tests/` 各自包含工程工具与测试，根据交付方式选择依赖。 [Python CLI 桥](../arforge/cli_bridge.py) · [Python 兼容入口](../arforge/cli_compat.py) · [CI](../.github/workflows/ci.yml) |

由根包的 workspace 模式实际匹配到 **27 个包清单**，`packages/` 有 **32 个一级目录**。以 App 和产品 `arforge` 为根，只沿包清单中 `dependencies`、`optionalDependencies` 和 `peerDependencies` 的 `workspace:` 边计算，共到达 **20 个包**。这描述当前声明关系，提取 Web 版还需核对开发依赖、构建和代码生成、动态加载及本地文件归档。例如 Arforge 将 Core 声明在 `devDependencies`，但源码运行直接引用它。 [根工作区清单](../package.json) · [App 清单](../packages/app/package.json) · [Arforge 清单](../packages/arforge/package.json) · [CLI 源码入口](../packages/arforge/src/index.ts)

## 2. 哪些架构未启用、受限或保留兼容

| 模块或能力 | 核实状态 | 整理方式 |
| --- | --- | --- |
| 控制中心的定制清单、定制预览和单独的计划预览 | **界面与接口的可用状态不一致。** App 仍挂载相关面板并发送请求，服务端的 `customizationList`、`customizationRender`、`planPreview` 固定返回已退役错误。工作流预览有自己仍在运行的接口。 [控制中心](../packages/app/src/components/control-center/dialog-control-center.tsx) · [扩展面板](../packages/app/src/components/control-center/agent-extension-insights.tsx) · [计划表单](../packages/app/src/components/control-center/agent-deep-diagnostics.tsx) · [服务端](../packages/server/src/handlers/agent-capability.ts) | Web 首版应按实际能力隐藏入口或显示不可用原因。旧 API 的错误响应先保留，待 SDK 和兼容调用方确认。 |
| 工作区根的信任和增删写入 | **生产写入显式禁用。** 只读检查、计划和共享网关存在，Core 聚合判断为 `keep-disabled`、`ready: false`，还需满足持久写入、恢复和审计等条件。 [写入就绪条件](../packages/core/src/workspace-roots.ts) · [共享网关](../packages/arforge/src/workspace-root-control-gateway.ts) | 保留读取和检查。Web 演示用服务端预置项目，前端项目列表由后端授权约束。 |
| `features` 命令 | **查询已实现，写入未启用。** `list` 读策略，`set/clear/refresh` 拒绝写入。部分旧 CLI 命令也显式拒绝而仍有读侧 API，例如 `cost-optimization`、`file-state`。 [功能命令](../packages/arforge/src/cli/cmd/features.ts) · [旧命令处理](../packages/arforge/src/cli-main.ts) · [读侧诊断](../packages/server/src/handlers/agent-capability.ts) | 可展示诊断数据。启用写入前先明确唯一存储与迁移路径。 |
| Code Mode、工作区全目录监听 | **有运行入口，由配置启用。** Code Mode 在实验开关开启时通过动态导入进入注册器。有版本控制的工作区需要开启 `ARFORGE_EXPERIMENTAL_FILEWATCHER` 才启用全目录订阅。Git 元数据监听还有独立分支。 [Code Mode 开关](../packages/arforge/src/effect/runtime-flags.ts) · [动态注册](../packages/arforge/src/tool/registry.ts) · [监听器](../packages/core/src/filesystem/watcher.ts) | Web 首版可按需配置。测试与配置仍有用途。 |
| 桌面自动更新和官网公开下载 | **代码有入口，当前发布路径关闭。** 桌面更新适配传入 `enabled: false`，相关 IPC 和禁用提示仍工作。官网 Windows 下载清单为 `available: false`。签名工作流定义了受保护的候选构建。 [桌面更新适配](../packages/desktop/src/main/updater.ts) · [IPC](../packages/desktop/src/main/ipc.ts) · [下载清单](../packages/website/public/releases/windows.json) · [签名候选工作流](../.github/workflows/desktop-signed-candidate.yml) | 保留当前禁用反馈。签名、下载与公共可用性需有对应版本的发布证据。 |
| 旧工作流和会话兼容执行 | **旧表执行器退出主链路，仍有共享代码。** 当前服务使用 `DurableWorkflowGraphRuntime`，以 DurableRun 检查点保存节点进度。旧 `WorkflowGraphRuntime` 的构造点在回归测试，旧文件同时提供现行运行时使用的定义解析、类型及迁移入口。V1 `summarize` 仍调用自己的兼容压缩路径。 [当前工作流](../packages/core/src/analysis/durable-workflow.ts) · [旧工作流](../packages/core/src/analysis/workflow-graph.ts) · [旧数据导入](../scripts/import_workflow_graph_sqlite.py) · [V1 处理器](../packages/arforge/src/server/routes/instance/httpapi/handlers/session.ts) | 先拆清共享定义和旧执行器，再核查历史记录导入。旧表与旧压缩都需单独评估。 |
| 旧版 UI 与旧版服务协议 | **生命周期不同。** 常规 UI 切换入口按客户端本地时间于 2026-09-14 日落，旧布局渲染和设置迁移仍在。App 的协议探测仍会识别 V2、过渡 V1 与兼容服务。 [布局规则](../packages/app/src/context/settings.tsx) · [布局渲染](../packages/app/src/app.tsx) · [协议选择](../packages/app/src/utils/server-protocol.ts) | 旧布局可建退役任务，先验证旧配置升级和 Web/桌面路由。保留有消费者的协议适配。 |
| Python 旧 CLI、旧镜像、独立集成 | **有保留用途。** 旧 Python CLI API 有冻结的定义清单和显式兼容测试。预览 `lildax` 仍提供 daemon，Slack 可单独启动，Astro 官网单独构建。`tauri-linux` 仍被手工镜像构建脚本选中。 [兼容清单](../script/arforge-cli-compat-inventory.ts) · [预览 CLI 清单](../packages/cli/package.json) · [Slack 入口](../packages/slack/src/index.ts) · [官网入口说明](../packages/website/README.md) · [镜像脚本](../packages/containers/script/build.ts) | 排除在 Web 毕设交付物之外。是否退役取决于各自的使用者、迁移和 CI 约定。 |

## 3. 可清理项和需要保留的输入

**代码清理候选。** 下面各定义经语法树筛选，进一步核对了模块内引用。按小范围变更处理，并保留同文件的活跃代码。

| 候选 | 证据和范围 |
| --- | --- |
| App 的 `LayoutCompatibility` | 私有组件只有定义，既未挂载也未导出。清理范围限这个组件。 [定义与布局](../packages/app/src/app.tsx#L433) |
| App 的 `isHumanAction`、`showPopover`、`showErrors` | 均无可执行的引用。`showErrors` 在同文件另有一段被注释掉的调用，变更时一并核对仅由该函数使用的导入，保留活跃的启动逻辑和事件呈现。 [演进时间线](../packages/app/src/components/control-center/evolution-timeline.tsx#L27) · [帮助组件](../packages/app/src/components/help-button.tsx#L12) · [初始化](../packages/app/src/context/global-sync/bootstrap.ts#L113) |
| 服务端 `isArforgeReleaseWorkspace`、会话重试的 `num` | 均为未导出的私有函数，无引用。保留服务端其他文件检查和重试计算。 [服务端](../packages/server/src/handlers/agent-capability.ts#L539) · [重试](../packages/arforge/src/session/retry.ts#L117) |
| 两份 `McpRequest` 辅助定义 | 各自模块中只有声明。可以在现有测试覆盖下清理这两个定义，工具协议与实际请求构造另外核对。 [Core 定义](../packages/core/src/tool/websearch.ts#L143) · [产品包定义](../packages/arforge/src/tool/mcp-websearch.ts#L67) |
| 审计脚本的 `lineNumberAt` | 私有且无引用。单独调整时核对脚本测试和既有审计输出格式。 [定义](../script/arforge-python-consumer-audit.ts#L187) |
| 产品会话模块里的 `SessionExecutionLocal` 导入 | 本文件无引用。仅这个导入可清理，Server 和 SDK 的嵌入装配仍使用 Local 实现。 [闲置导入](../packages/arforge/src/session/session.ts#L18) · [实际接入](../packages/server/src/routes.ts#L92) |

**文件清理候选。**

- `packages/desktop/resources/agent-python-dist` 与 `resources/.agent-python-build` 是 Git 忽略的旧桌面构建输出。Electron 打包及溯源规则明确排除这两处，共约 **322.1 MiB**。批准后先复核本机验收证据的引用，再按两个精确路径处理。 [打包规则](../packages/desktop/electron-builder.config.ts) · [溯源规则](../packages/desktop/scripts/usage-provenance.ts) · [忽略规则](../packages/desktop/.gitignore)
- 本机的 `packages/agent-python` 只有 Turbo 文件，`packages/artifacts` 为空，两处均无受跟踪文件。整理时与根目录的 Python 源码 `arforge/`、含检索基线的 `artifacts/` 分开处理。 [根目录说明](REPOSITORY_STRUCTURE.md)
- `cwd.ts` 和 `plugin.test.ts` 是零字节的已跟踪文件，当前移除收益很小。两处都出现在历史源码快照和依赖基线中，宜等基线刷新和消费者核对完成再决定。 [TUI 文件](../packages/tui/src/component/prompt/cwd.ts) · [测试文件](../packages/arforge/test/config/plugin.test.ts) · [源码快照](evidence/implementation/source-snapshot.v1.json)

**容易误删的文件。** App 实际使用固定的客户端归档、SDK V2 和 SDK Next 远程入口，Client Next 另有浏览器打包边界。Ghostty 的 `dist` 由终端组件动态加载，GitLab Provider 的 `dist` 由提供商包导出并被 Core 消费。`test_agent_stream_contract.py` 中 `raise` 之后的 `yield` 让测试方法保持生成器语义。 [App 客户端绑定](../packages/app/src/utils/server.ts) · [Client Next 打包测试](../packages/client/test/import-boundaries.test.ts) · [终端](../packages/app/src/components/terminal.tsx) · [GitLab 动态加载](../packages/core/src/plugin/provider/gitlab.ts) · [Python 流式测试](../tests/test_agent_stream_contract.py)

## 4. Web 毕设交付的整理顺序

1. **先使 Web 有可重复的部署入口。** 开发模式默认连本机 4096 端口，生产前端默认同源。直接从源码运行 `serve` 时，工作台需要内嵌资源或显式的 Web 上游。产品构建脚本会构建并嵌入 App，也可以部署静态 App 并分别转发 API、SSE、WebSocket。根 Dockerfile 当前启动可选的 Python 模型代理；其中 `COPY . .` 配合缺少 Docker 忽略文件的本地工作树，可能把私有配置、缓存和 Git 目录带进镜像。应为 Web 交付定义明确的构建输入。 [Web 地址规则](../packages/app/src/entry.tsx) · [静态资源服务](../packages/arforge/src/server/shared/ui.ts) · [产品构建](../packages/arforge/script/build.ts) · [根 Dockerfile](../Dockerfile) · [Python 模型代理](../arforge/api_service.py)
2. **再明确浏览器能使用的项目与权限。** Web 目录选择走服务端文件接口，Electron 本机原生选择和原生网页工作台具有单独的平台实现。毕设首版宜从服务器预置的获准项目开始，验证角色访问、工具拒绝与确认、刷新后的历史恢复。计划开放独立账号时，还需专项检查私有运维概览，处理器会读取服务器宿主备份和任务状态，内部未见单独的管理员判断。 [目录选择策略](../packages/app/src/components/directory-picker-policy.ts) · [文件处理器](../packages/arforge/src/server/routes/instance/httpapi/handlers/file.ts) · [运维概览](../packages/server/src/handlers/private-operation.ts) · [账号与租户](USER_AUTH_AND_TENANCY.md)
3. **最后缩减交付范围。** 在保留原仓库的前提下，先定义 Web 服务、静态资源、共享包、依赖与配置清单。CI 现有类型检查、官网构建和桌面验收等任务。Web 毕设需要用自己的回归验证覆盖浏览器登录、获准项目、模型流式输出、工具审批和历史恢复。这条链路跑通后，再决定是否提取为独立仓库。 [CI](../.github/workflows/ci.yml) · [官网 CI](../.github/workflows/website-ci.yml) · [桌面候选工作流](../.github/workflows/desktop-internal-alpha.yml) · [App 测试脚本](../packages/app/package.json)

## 5. 本轮证据与仍需核实的事项

| 检查 | 结果 |
| --- | --- |
| 语法树与未使用绑定 | 枚举 Git 跟踪及未被忽略的文件，解析 **4,563 个 JS/TS 文件、827 个 Python 文件**，均可解析。JS/TS 查找同一块中紧跟无条件终止语句的代码和只出现于自身定义的私有顶层函数，另核对引用、包清单和入口。Python 只命中上述生成器测试中的不可达语句。该规则看不到动态注册、外部调用或所有控制流，无引用结论应以表中逐项复核的范围为准。 |
| 产品启动、会话和旧 CLI | `audit:ts-boot` 通过，保留 Python 工程工具提示。`audit:session-owner` 检查 30 处会话挂载点，无发现。`arforge-cli-compat-inventory.ts --check` 通过，记录 106 个冻结定义。`audit:python-consumers` 只审查 `arforge.trust_screen` 与 `arforge.workspace_roots` 两处候选，未找到消费方。 [TS 启动审计](../script/arforge-ts-boot-gate.ts) · [会话审计](../script/arforge-session-execution-topology.ts) · [Python 消费审计](../script/arforge-python-consumer-audit.ts) |
| 工具拓扑 | `audit:tool-pipeline` **失败**，唯一 `ATP-001` 来自本地附件读取使用的 `Tool.make` 超出脚本的预期构造位置。实际调用从 Runner 进入附件载体，重新核对资源和读权限，经注册表结算。应核对静态门禁对这一类临时工具载体的约束以及相关测试。 [拓扑门禁](../script/arforge-tool-pipeline-topology.ts) · [附件实现](../packages/core/src/session/runner/file-attachments.ts) · [注册表](../packages/core/src/tool/registry.ts) |
| 迁移证据新鲜度 | `audit:migration-freshness` **失败**。Python 能力、测试、依赖清单和 TS 装配报告与当前工作树有差异。单独复跑源码快照检查复现 Windows `EMFILE` 文件句柄限制。能力链接在组合检查中报错，单独复跑通过。先解决快照读取的并发限制，再对照当前代码评审清单漂移。 [迁移审计](../script/arforge-migration-freshness.ts) · [快照生成与核验](../script/arforge-source-snapshot.ts) |
| 定向测试 | **186 项通过**。App 协议、发送、目录和布局 126 项，Core 新旧工作流 22 项，Server SSE 和运维投影 31 项，官网下载规则及 Client Next 打包边界 7 项。当前工作树未执行实际浏览器部署、真实模型调用、实库恢复、签名发布或全量回归。 |

处理顺序建议为 **Web 部署与不可用入口 → 审计门禁 → 小范围死代码和旧产物 → 兼容架构退役**。本轮仅调整文档和运行上述静态检查、定向测试。
