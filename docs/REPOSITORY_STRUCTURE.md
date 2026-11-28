# Arforge Agent 仓库结构

从命令进入系统，先看 `packages/arforge`；从桌面操作进入，先看 `packages/desktop` 和 `packages/app`；要知道一条消息怎样执行和保存，继续看 `packages/core/src/session`。下面的目录以仓库根目录为起点。项目目标与演示见[项目说明](PROJECT_GUIDE.md)，请求的运行过程见[系统设计](SYSTEM_DESIGN.md)，启动环境与开发命令见[开发者上手指南](DEVELOPER_ONBOARDING.md)。

<a id="durable-source"></a>

## 从入口读到业务代码

| 想回答的问题 | 阅读顺序 |
| --- | --- |
| 输入 `bun run cli` 后先执行什么？ | [根脚本](../package.json) → [CLI 入口](../packages/arforge/src/index.ts) → [子命令](../packages/arforge/src/cli/cmd/)。例如 `serve` 在自己的处理函数中加载服务器并开始监听。 |
| 桌面和浏览器如何共用界面？ | [Electron 主进程](../packages/desktop/src/main/)负责窗口与本地后端，[preload](../packages/desktop/src/preload/)提供宿主桥接。[桌面渲染入口](../packages/desktop/src/renderer/index.tsx)从 [App 公共导出](../packages/app/src/index.ts)取得 `AppInterface` 等组件，页面在 [App 源码](../packages/app/src/)中维护。 |
| API 的约定和执行代码分别在哪？ | 从[会话端点定义](../packages/protocol/src/groups/session.ts)看请求和响应，再看[服务端会话处理器](../packages/server/src/handlers/session.ts)如何调用 Core。排查 CLI 启动的实例路由时，从 [serve 命令](../packages/arforge/src/cli/cmd/serve.ts)追到[实例服务](../packages/arforge/src/server/routes/instance/httpapi/)。 |
| 会话、权限和工具的事实在哪里？ | 从 [Core 会话执行](../packages/core/src/session/execution.ts)进入，查[会话存储](../packages/core/src/session/store.ts)、[权限](../packages/core/src/permission.ts)和[工具注册](../packages/core/src/tool/registry.ts)。前端显示的执行证据可继续追到[会话事件](../packages/core/src/session/event.ts)和[会话界面组件](../packages/session-ui/src/components/)。 |
| Python 或 Node 启动器最终运行哪份代码？ | [Python 入口](../main.py)调用[兼容桥](../arforge/cli_bridge.py)，[Node 启动器](../bin/arforge.js)定位 Bun 和统一 CLI。Python 兼容与迁移代码仍由自己的测试覆盖。 |

<a id="typescript-package-map"></a>

## `packages/` 下的模块

根清单用 `packages/*` 匹配工作区，另列 `packages/sdk/js` 和 `packages/slack`。判断一个目录能否作为 Bun 包引用，要看它是否有 `package.json` 以及其中的 `name`、`exports`、`bin`。本地工作树可见 32 个一级目录，其中有 SDK 父目录、资源目录和本地残留目录。[工作区定义](../package.json)

打包 Web 时，从 App 和产品服务入口核对共享依赖、动态资源和生成文件。目录表以下按职责查找代码，独立交付的边界和可清理项以[当前架构与清理审查](ARCHITECTURE_AUDIT.md)为准。

| 目录（相对 `packages/`） | 职责及阅读入口 |
| --- | --- |
| [arforge](../packages/arforge/) | 产品 CLI 与应用装配。命令、Provider、实例 HTTP 服务、工具及会话适配在 `src/` 中；`src/session/prompt.ts` 接入 Core 的会话与工具契约。 |
| [core](../packages/core/) | 多入口共享的会话执行、工具授权、记忆、工作流、数据库访问等。按业务域读 `src/session/`、`src/tool/`、`src/runtime/` 和 `src/database/`。 |
| [server](../packages/server/) | 组装类型化 HTTP API、身份与授权中间件及处理器。API 形状从 `src/api.ts` 查起，行为从 `src/handlers/` 查起。 |
| [schema](../packages/schema/)、[protocol](../packages/protocol/) | Schema 定义各端共享的数据类型和校验结构。Protocol 用这些类型描述端点组、错误、中间件以及传输契约。 |
| [llm](../packages/llm/) | 模型消息、流事件、模型路由、传输和供应商适配。差异化实现集中在 `src/providers/` 和 `src/route/`。 |
| [app](../packages/app/)、[desktop](../packages/desktop/) | App 提供 Solid 工作台、页面、上下文和交互。Desktop 是 Electron 宿主，处理窗口、系统能力、本地服务生命周期及打包。 |
| [ui](../packages/ui/)、[session-ui](../packages/session-ui/)、[tui](../packages/tui/) | UI 包提供可复用组件、样式与资源；Session UI 负责会话消息、差异和执行记录等呈现；TUI 提供终端交互界面。 |
| [cli](../packages/cli/) | 独立命令行包，清单公开 `lildax` 二进制启动器。根目录的 `bun run cli` 由上面的 `packages/arforge` 提供。 |
| [sdk](../packages/sdk/)、[client](../packages/client/)、[sdk-next](../packages/sdk-next/) | `sdk/` 保存 OpenAPI 描述，实际的 `@arforge-ai/sdk` 在 [sdk/js](../packages/sdk/js/)。`client/` 的包名为 `@arforge-ai/client-next`，生成 Promise 和 Effect 客户端。SDK Next 可在进程内挂载服务端路由，也有远端入口。 |
| [plugin](../packages/plugin/)、[codemode](../packages/codemode/) | Plugin 定义插件接口、工具与 TUI 扩展入口；CodeMode 通过受约束的解释器执行调用已声明工具的代码。 |
| [effect-drizzle-sqlite](../packages/effect-drizzle-sqlite/)、[effect-sqlite-node](../packages/effect-sqlite-node/) | 支撑 SQLite 路径的底层适配，前者连接 Effect 与 Drizzle，后者提供 Node 侧 SQLite 接口。数据库业务模型和迁移入口仍在 Core。 |
| [gitlab-ai-provider](../packages/gitlab-ai-provider/)、[ghostty-web](../packages/ghostty-web/) | 前者提供 GitLab Duo 模型适配，后者提供 Web 终端库及 WASM。两者的包清单直接导出随仓库保存的 `dist` 文件。 |
| [httpapi-codegen](../packages/httpapi-codegen/)、[http-recorder](../packages/http-recorder/) | 根据类型化 HTTP API 生成客户端，或在测试中记录与回放 HTTP 交互。查生成接口差异可从前者入手，排查回放用例可从后者入手。 |
| [slack](../packages/slack/)、[website](../packages/website/) | 分别为 Slack 集成和 Astro 网站。开发 Web 工作台从 `app` 启动，开发项目网站从 `website` 启动。 |
| [script](../packages/script/)、[storybook](../packages/storybook/) | 可导入的仓库脚本支持包（版本、渠道等），以及共享组件的 Storybook 预览环境。 |
| [containers](../packages/containers/)、[identity](../packages/identity/)、[docs](../packages/docs/) | CI 镜像配方及构建脚本、品牌图形、文档图标资源。这三个目录均无顶层包清单。面向读者的工程文档放在仓库根的 `docs/`。 |
| `agent-python/`、`artifacts/` | 本地工作树里没有这两个目录的包清单或受 Git 跟踪的源码。Python 实现见根目录的 `arforge/`，验收材料见根目录的 `artifacts/`。新检出的仓库可能看不到这两个目录。 |

**客户端依赖的一个例外。** App 显式依赖的 `@arforge-ai/client` 取自本地归档 `vendor/arforge-ai-client-1.17.13.tgz`，与工作区内的 `@arforge-ai/client-next` 是两个包名。修改客户端前先核对调用文件的实际 import 和应用声明的版本。[App 依赖](../packages/app/package.json) · [Client Next 说明](../packages/client/README.md)

## 仓库根目录怎么分工

| 位置 | 保存内容 |
| --- | --- |
| [arforge/](../arforge/)、[tests/](../tests/)、[examples/](../examples/) | Python 兼容桥、迁移保留能力及测试辅助；根测试覆盖 Python 和跨栈契约；示例展示用法。TypeScript 测试通常随包放在 `src/` 或 `test/`，App 的端到端场景在 [e2e/](../packages/app/e2e/)。 |
| [bin/](../bin/)、[scripts/](../scripts/)、[script/](../script/) | `bin/` 提供兼容启动入口。`scripts/` 放直接供使用者或运维执行的启动、备份、恢复、迁移脚本，开发辅助脚本见 `scripts/dev/`。`script/` 承担仓库工具链、代码审计、发布和证据校验。两处都可能有 PowerShell 或 Python 文件，应按调用者和现有脚本归属定位。 |
| [ide/](../ide/)、[sdks/vscode/](../sdks/vscode/) | `ide/` 有 VS Code、JetBrains 的 Bridge 集成；另一个 `sdks/vscode/` 项目从编辑器快捷键打开 CLI 终端、传入选择和文件引用，有自己的清单、锁文件与调试说明。 |
| [specs/](../specs/)、[openspec/](../openspec/)、[docs/](./) | `specs/` 保存跨栈契约、能力矩阵和可机读的验收策略；OpenSpec 保存变更提案与行为场景；`docs/` 供人阅读，含架构、使用、部署与运维文档。 |
| [deploy/](../deploy/)、[.github/workflows/](../.github/workflows/)、[Dockerfile](../Dockerfile) | `deploy/private-https/` 保存私有 HTTPS 部署配置，GitHub 工作流负责 CI 与发布任务。根 Dockerfile 启动 [Python FastAPI 服务](../arforge/api_service.py)，提供需显式启用的模型对话代理。要部署含工作区会话和工具的 TypeScript 后端，从 `bun run cli serve` 和[数据与部署设计](DATA_AND_DEPLOYMENT_DESIGN.md)开始。 |
| [assets/](../assets/)、[icons/](../icons/)、[design-system/](../design-system/)、[patches/](../patches/) | 品牌素材、图标、界面设计说明与包管理补丁。补丁对应根包清单的 `patchedDependencies`，属于可复现安装的输入。 |
| [memory-vault/](../memory-vault/)、[perf/](../perf/) | 项目维护的知识文档与性能测试说明。运行时使用的业务记忆可以从 [Core 的记忆模块](../packages/core/src/memory.ts)另行追踪。 |
| [AGENTS.md](../AGENTS.md)、[ARFORGE.md](../ARFORGE.md)、`.trellis/`、`.agents/`、`.codex/` | 前两份是开发入口和项目行为规则；其余目录保存开发流程、任务记录、技能和工具配置。包内 `AGENTS.md` 进一步约定该模块的开发方式。 |
| [package.json](../package.json)、[bun.lock](../bun.lock)、[turbo.json](../turbo.json)、[pyproject.toml](../pyproject.toml) | JavaScript/TypeScript 工作区、依赖版本与任务编排，以及 Python 包、入口和工具配置。Python 安装与构建还使用根目录的 `requirements*.txt`、`.in`、`.lock` 等文件。 |

<a id="evidence"></a>

## 源码、证据和本地数据的区别

同一个目录有时同时存放受版本控制的输入和一次运行产生的文件。查归属时可从仓库根执行 `git ls-files -- <路径>` 查看已跟踪文件，以 `git check-ignore -v -- <路径>` 确定未跟踪文件命中了哪条忽略规则。[仓库忽略规则](../.gitignore)

| 类型 | 路径或例子 | 维护方式 |
| --- | --- | --- |
| 测试输入、固定基线 | 各包测试夹具、数据库迁移、根 `artifacts/external-query-sets/` 下的[检索基线](../artifacts/external-query-sets/beir-scifact/baseline-recall-at-10.json) | 源码检出时应能取得的输入随版本维护。测试行为变化时同时说明基线变化的原因。 |
| 验收与历史资料 | [docs/evidence/](evidence/)、[docs/implementation/](implementation/)、`docs/ui-redesign/`、根 `artifacts/` 与本地 Trellis 任务记录 | 区分可分享的报告和原始截图、录屏、浏览器配置、回放轨迹、构建副本。对外提供报告时保留适用版本和复现方法，将账号、地址、请求上下文和服务商错误中的私人内容替换为合成值。备份清单、恢复演练原件、任务调度记录等随私有运维数据保管。 |

<a id="local-persistent-state"></a>

**需要保留的运行状态。** `.env` 与私有 `.env.*`、`.arforge/`、`data/`、`workspace/`、数据库、导出和备份可能含密钥、用户文件或不可重建的数据。仓库提交的配置模板为 [.env.example](../.env.example)；项目内 `.arforge/` 还包含一个受跟踪的[示例工作流](../.arforge/workflows/engineering_delivery.json)。

<a id="local-only-scratch-and-analysis-data"></a>

**临时工作区。** `.tmp/`、`tmp/`、`.arforge-run/`、`.codex-tmp/`、`.codex-analysis/` 等可同时含数据库快照、调试日志、视频分析帧、复现脚本和验收原件。由使用者确认用途后，按具体产物整理。Git 忽略规则本身不表达文件的保留期限。

<a id="rebuildable-local-state"></a>

**依赖与构建产物。** `node_modules/`、`.bun/`、`.venv/` 可按锁文件与安装步骤重建。常见输出包括 Desktop 的 `out/`、打包目录、测试报告、Playwright 临时目录、JetBrains 的 Gradle 缓存，以及编译或测试缓存。清理前确认进程、快捷方式及验收引用。目录名存在例外，例如 [ghostty-web 包清单](../packages/ghostty-web/package.json)和 [GitLab Provider 包清单](../packages/gitlab-ai-provider/package.json)都指向受跟踪的发布文件，App 的本地客户端归档也是构建输入。

<a id="placement-rules"></a>

## 修改功能时的落点

| 改动场景 | 源码与验证一起放在哪里 |
| --- | --- |
| 为会话 API 增加返回字段 | 查 Schema 的数据类型、Protocol 的端点类型、Server 的映射、实际 SDK 和界面消费者。通过[协议契约](../packages/protocol/src/api.ts)和[客户端生成说明](../packages/client/README.md)核对传输层；新字段若要持久化，再检查 Core 的数据库迁移和历史数据读取。 |
| 修改工具运行或授权 | 从 [Core 工具目录](../packages/core/src/tool/)和[工具开发约定](../packages/core/src/tool/AGENTS.md)定位注册、授权和执行。将断言落在[工具与会话运行器集成测试](../packages/core/test/session-runner-tool-registry.test.ts)，并检查实际 CLI 适配是否使用该路径。 |
| 修改聊天中的展示或交互 | 先查共用的 App 与 Session UI。涉及平台能力或窗口生命周期再查 Electron 主进程和 preload 接口。通过组件附近的测试和 [App 端到端场景](../packages/app/e2e/)覆盖操作入口。 |
| 修改备份或恢复状态展示 | 从[备份脚本](../scripts/postgres_private_backup.py)查运维数据来源，从[服务器状态投影](../packages/server/src/private-operation-projection.ts)查返回形状，再定位 App 消费方。将可执行流程放入脚本，人工步骤和恢复说明放在 `docs/`。 |

新增业务逻辑优先随现有负责该行为的模块放置，新增跨栈契约进入 `specs/` 或相应协议包。可复用的夹具靠近消费它的测试。需要保留的验收材料注明产生方式和使用它的验收项；新增工具产生的缓存采用范围明确的忽略规则。
