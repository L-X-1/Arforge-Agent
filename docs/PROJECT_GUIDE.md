# Arforge Agent 项目说明与毕设导读

Arforge Agent 面向在本地代码仓库中工作的开发者。用户在桌面、浏览器或终端描述任务，系统把工作区上下文和可用工具交给选定的模型。模型可以请求读文件、搜索或修改内容；运行时根据工具声明、目标资源和权限规则决定怎样执行，把结果写入会话，并在界面中显示执行记录。

本项目适合围绕一个工程问题展开毕设：**怎样让一次模型驱动的开发任务具有明确的操作边界、可追踪的执行过程，以及可以重复验证的结果？** “面向开发工作区的本地优先 AI 智能体系统设计与实现”可作为题目草案。本文以当前工作树为准，根包标识为 `1.0.0-test.1`。答辩使用的源码、安装包和实验数据应各自注明版本。[根包清单](../package.json)

## 读者导航

| 你现在要回答的问题 | 阅读入口 |
| --- | --- |
| 项目解决什么问题，哪些功能可以实际演示？ | 本文的功能表、演示与验证 |
| 一条提示如何经过界面、服务、模型和工具，再回到界面？ | [系统架构与详细设计](SYSTEM_DESIGN.md) |
| 会话、消息、事件和凭据由谁保存？换库、迁移和恢复有什么条件？ | [数据与部署设计](DATA_AND_DEPLOYMENT_DESIGN.md) |
| 克隆仓库后先读哪个包？测试、脚本、历史资料放在哪里？ | [仓库结构与代码地图](REPOSITORY_STRUCTURE.md) |
| 怎样配置模型、打开工作区、查看记录？ | [用户指南](USER_GUIDE.md) |
| 改一个功能如何定位代码并运行验证？ | [开发者上手指南](DEVELOPER_ONBOARDING.md) · [开发 Agent 规范](../AGENTS.md) |
| 想继续查工作流、记忆、安全、发布或历史设计？ | [文档目录](README.md) |

## 使用者与范围

**开发者**关心工作结果。他选择项目和模型，提出任务，查看助手读了哪些文件、调用了什么工具，再决定是否允许需要确认的操作。**维护者**关心这个结果从哪里来。他需要从界面找到对应的请求、执行代码和回归测试。**私有部署管理员**管理数据库角色、迁移、备份和恢复。最后一项还涉及宿主机授权，和普通会话中的文件操作是不同的职责。

“本地优先”指工作区访问、桌面宿主和可选的本地存储部署。选择远程模型时，请求所需的上下文会送到相应服务商；连接配置、网络可用性和服务商额度都会影响现场演示。可在离线条件下演示的仓库检索、录制回放和权限规则测试见下文。[用户操作与服务商配置](USER_GUIDE.md) · [数据与部署设计](DATA_AND_DEPLOYMENT_DESIGN.md)

## 功能与实现对应

| 需求或使用场景 | 系统怎样处理 | 可以检查的实现或证据 |
| --- | --- | --- |
| 在不同入口使用同一项目 | 桌面壳加载共享 App 并管理后端进程；Web 可连接独立启动的服务；CLI `run` 可本地执行或连接已有服务 | [桌面后端进程](../packages/desktop/src/main/sidecar.ts) · [CLI run](../packages/arforge/src/cli/cmd/run.ts) |
| 选择模型并发送多轮消息 | App 管理选择和展示，运行时构造请求，模型适配层处理协议与流式结果；会话保留输入、助手消息和相关事件 | [Core 会话执行](../packages/core/src/session/runner/index.ts) · [模型协议](../packages/llm/src/protocols/) · [模型选择测试](../packages/app/src/components/dialog-select-model-integration.test.ts) |
| 根据工作区事实回答问题 | 可用本地仓库检索定位文件，再由具备权限的工具读取内容；限定返回条数和扫描文件数有助于控制工作量 | [CLI 仓库检索](../packages/arforge/src/cli/cmd/repo-scale.ts) · [扫描与排序](../packages/core/src/analysis/repo-scale.ts) |
| 对有副作用的动作作出决定 | 工具声明输入、输出和副作用；运行时检查权限；具体工具核对解析后的资源。用户可以允许或拒绝需要确认的操作 | [工具执行规范](../packages/core/src/tool/AGENTS.md) · [权限测试](../packages/core/test/permission.test.ts) |
| 知道一次执行成功、失败还是中断 | Core 发布可区分的工具事件，界面按会话显示证据；大输出可以通过回执引用。失败或中断不能被显示成成功 | [工具事件测试](../packages/core/test/session-runner-tool-events.test.ts) · [用户指南](USER_GUIDE.md) |
| 把复杂任务拆成可恢复的步骤 | 工作流描述节点依赖、审批和检查点，调度层选择下一步；需要模型的节点再进入 Agent 执行。可从仓库内的交付工作流阅读具体定义 | [持久工作流实现](../packages/core/src/analysis/durable-workflow.ts) · [示例定义](../.arforge/workflows/engineering_delivery.json) · [Core 工作流测试](../packages/core/test/durable-workflow.test.ts) |
| 跨会话保留经过治理的知识，或接入外部能力 | 记忆维护候选项、审核与修订；技能、插件和 MCP 连接有各自的配置及生命周期。接入新能力时仍要明确执行授权 | [记忆实现](../packages/core/src/memory-kernel.ts) · [插件管理](PLUGIN_MANAGEMENT.md) · [MCP 使用说明](USER_GUIDE.md) |

毕设现场可以选“打开项目 → 发送任务 → 查看工具记录 → 重新打开会话”作为主线。工作流、记忆与团队部署可各选一个用例深入解释。实现情况、设计意图和本人完成的工作应分别给出依据。

## 技术选型如何支撑这些需求

| 技术 | 在项目中负责什么 | 带来的工程约束 |
| --- | --- | --- |
| TypeScript、Bun、Effect | Bun 管理工作区及开发命令，TypeScript 描述跨包接口，Effect 组合会话、权限、模型等服务和错误处理 | 修改共享契约时，需要检查服务端、客户端和测试；桌面后端打包后运行在 Electron 的 Node 环境，依赖的 API 需兼容该环境。[包清单](../package.json) · [桌面后端](../packages/desktop/src/main/sidecar.ts) |
| Solid、Vite、Electron | Solid 实现共享工作台，Vite 构建前端，Electron 管理桌面窗口并通过 preload 提供原生能力 | 消息展示可以共用；窗口关闭、进程退出、系统文件选择等仍需在桌面验证。[Web 入口](../packages/app/src/entry.tsx) · [桌面入口](../packages/desktop/src/main/index.ts) |
| 类型化 HTTP API、SSE | 客户端用请求提交动作和查询历史，用持续的事件流更新进行中的会话 | 界面要区分输入已接纳、任务已完成和连接已中断，重连后用服务端状态核对。[会话协议](../packages/protocol/src/groups/session.ts) · [事件流](../packages/server/src/native-event-stream.ts) |
| Drizzle、SQLite、PostgreSQL | Core 定义业务表和迁移；SQLite 便于单机和隔离测试，PostgreSQL 支持独立服务与租户数据管理 | 后端选择、权限和迁移需要分别验证，备份需通过恢复验证可用性。[数据与部署设计](DATA_AND_DEPLOYMENT_DESIGN.md) |
| Python、pytest | 支持旧入口转发、保留的 Python 模块、迁移和工程验证 | Python 用例可以证明兼容契约；产品会话的结论还需检查 TS 执行路径。[兼容桥](../arforge/cli_bridge.py) · [Python 测试](../tests/) |

## 从零运行及最小演示

从仓库根目录执行下列命令。源码使用 Bun 1.3.14；Windows 的 `arforge.cmd` 经 Node 启动器进入 TypeScript CLI。维护 Python 兼容层时再按上手指南安装 Python 3.10 或更高版本及相应依赖。[启动器](../arforge.cmd) · [Python 包清单](../pyproject.toml) · [开发环境](DEVELOPER_ONBOARDING.md)

```powershell
bun --version
bun install --frozen-lockfile
bun run cli --help
bun run cli repo-scale buildRepoScaleReport --path packages/core/src/analysis --limit 3 --json
```

最后一条命令可在安装依赖后离线演示。查看 JSON 的 `scan.total`、`search.total` 和 `search.items`，打开结果中的文件和行号，对照实际函数。该例展示的是确定性的本地检索；下面的回放用例才会经过模型请求和会话处理链。

**桌面演示**用 `bun run dev:desktop` 启动。选择一个只含演示资料的工作区，放入写有两三个功能名的 `README.md`。配置可用模型连接并新建会话，输入“请读取 README.md，列出其中的功能和依据”。对照原文检查答案，展开执行记录核对实际工具名、读取结果和最终状态。如果模型没有调用读取工具，应将这一轮记录为“未观察到读取”。再要求将摘要写入 `summary.md`。在配置为需要确认的环境中先拒绝，检查文件状态；再次发起并批准后，核对文件内容与对应回执。已有会话可从历史记录重新打开。[桌面操作指南](USER_GUIDE.md)

**Web 开发**使用两个终端。在根目录运行 `bun run cli serve --hostname 127.0.0.1 --port 4096`，另一个终端在 `packages/app` 运行 `bun run dev --host 127.0.0.1 --port 4444`。浏览器打开 `http://127.0.0.1:4444`，确认工作台连接的是本机 4096 端口的后端。桌面版自行管理本地后端生命周期。[App 开发约定](../packages/app/AGENTS.md) · [服务入口](../packages/arforge/src/cli/cmd/serve.ts)

### Windows 使用版与临时文件

从仓库根目录调用 `packages/desktop/scripts/build-usage-win.ps1`，用 `-OutputRoot` 指定使用版的绝对路径。脚本在打包成功和失败后都回收本次暂存目录。失败时也会回收本次发布的半成品。成功后，验收从成品目录读取 `source-manifest.json`、`local-delivery.json` 和待验收回执。

完成实际运行验收并更新桌面快捷方式后，调用下列命令预览清理范围。去掉 `-WhatIf` 即可执行。命令会核验快捷方式目标、通过的验收回执和当前包的关键文件，再处理同一使用版目录内早于当前版本的旧成品。

```powershell
./packages/desktop/scripts/prune-usage-versions-win.ps1 -OutputRoot 'E:\APPS\Arforge' -ActiveShortcutPath (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Arforge 使用版.lnk') -WhatIf
```

`scripts/run_final_acceptance_suite.ps1` 为每次测试创建独立临时目录，等子进程退出后回收，结果 JSON 和日志留在指定结果目录。桌面验收在关停自己启动的程序和服务后回收临时工作区和用户配置。需要复查配置时可显式设置 `ARFORGE_KEEP_ACCEPTANCE_PROFILE=1`。桌面浏览器冒烟测试用 `bun packages/desktop/scripts/run-browser-smoke.ts embed` 或 `bun packages/desktop/scripts/run-browser-smoke.ts workbench` 启动，会等 Electron 退出后回收测试包和配置。验收报告与截图写入对应证据目录。

## 验证设计与证据

| 要检验的性质 | 操作或条件 | 判定依据 |
| --- | --- | --- |
| 模型响应可以重放 | 使用仓库内已录制的 HTTP 交互运行 V2 会话测试 | 固定输入经请求构造、传输回放和会话处理后得到测试所断言的结果。现场应保持 `RECORD` 未设置。[回放测试](../packages/core/test/session-runner-recorded.test.ts) |
| 高风险动作的授权有效 | 分别设置允许、拒绝、需要询问，并重试已保存过许可的 L3 动作 | 验证该次调用的决定、是否再次询问，以及其他待审批项是否受到影响。[权限测试](../packages/core/test/permission.test.ts) |
| 执行状态可信 | 向事件发布器输入成功、二进制读取失败和中断的工具结果 | 检查失败事件、成功事件的缺席以及输出回执；旧版事件仍能解码。[工具事件测试](../packages/core/test/session-runner-tool-events.test.ts) |
| 界面状态可重复 | 切换模型选择范围，并让旧回执迟到 | 检查旧回执被忽略，当前选择维持；浏览器呈现与桌面交互还应分别观察。[App 测试](../packages/app/src/components/dialog-select-model-integration.test.ts) |

以下 PowerShell 命令可从仓库根目录运行。Core 测试的预加载器建临时用户目录并使用内存测试库，录制包以仓库内样本重放。

```powershell
Push-Location packages/core
bun test ./test/session-runner-recorded.test.ts ./test/session-runner-tool-events.test.ts ./test/permission.test.ts --timeout 30000
Pop-Location
Push-Location packages/app
bun test --conditions=browser --preload ./happydom.ts ./src/components/dialog-select-model-integration.test.ts
Pop-Location
```

2026-11-23 在 Windows 工作树以 Bun 1.3.14 实测，上述 Core 29 项、App 8 项全部通过；本地检索示例命中 `repo-scale.ts`。这些结果覆盖表中的四类自动化检查。本轮验证范围未包含付费模型调用、完整浏览器与桌面演示、PostgreSQL 恢复和发布。若用于论文，可记录源码版本与本地改动、操作系统、运行命令、样本和原始输出。测量首个可见响应耗时或任务成功率时，写明模型、样本数量、计时起止点与失败判据，保留失败样本。[Core 测试隔离实现](../packages/core/test/preload.ts) · [CI 定义](../.github/workflows/ci.yml)

## 毕设报告如何使用这些材料

| 章节 | 可以写清楚的内容 | 可提交的材料 |
| --- | --- | --- |
| 需求分析 | 开发者、维护者、管理员的任务；读取、写入、拒绝和失败的可观察结果 | 选定用例、输入输出、验收条件 |
| 总体与详细设计 | 端与进程如何划分，一条请求经过哪些模块，哪个模块有权写状态 | [系统设计与时序图](SYSTEM_DESIGN.md) · [数据设计与部署边界](DATA_AND_DEPLOYMENT_DESIGN.md) |
| 关键实现 | 选两三条可追踪的源码路径，解释接口、状态变化和失败处理 | 源码路径、对应测试、本人实现或修改的提交或差异 |
| 系统测试 | 将上述需求映射到离线回放、真实界面操作和按需进行的数据库集成测试 | 命令、环境、期望与实际结果、脱敏的失败记录 |
| 工程边界与改进 | 说明本地和远程部分、历史兼容成本、测试覆盖边界，以及尚待测量的性能 | 已复现实验清单、局限、下一步可检验的假设 |

说明个人贡献时，逐项区分采用的现成框架及依赖、接手时已有的功能、自己完成的设计或改动、自己执行的验证。一个能复现的例子比仓库代码行数更能说明贡献。仓库中的阶段审计、设计提案和运维手册分别记录不同时间与范围，引用时应注明其性质。[依赖归属说明](DEPENDENCY_ATTRIBUTION_POLICY.md) · [文档目录](README.md)
