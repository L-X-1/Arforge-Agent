# Arforge Agent 系统设计

Arforge Agent 面向有代码仓库、工作目录和本机工具的开发者。以“根据 README 和启动入口解释项目怎样运行”为例，系统需要确定用户指定的目录，决定可以提供哪些读取工具，让模型基于读取结果作答，并把过程保存为可重访的会话。同一次任务可以从桌面、Web 或 CLI 发起。本文以当前源码中的集成运行路径为准，说明各层如何共同完成这件事。功能启用条件、保留接口和清理候选见[当前架构与清理审查](ARCHITECTURE_AUDIT.md)。

## 一、系统由哪些部分组成

```mermaid
flowchart TD
    Desktop["Electron 主进程"] --> Local["本机 TS 服务进程"]
    Desktop --> Renderer["桌面渲染器"]
    Renderer --> App["Solid 工作台"]
    Browser["浏览器"] --> App
    App -->|HTTP 请求与 SSE 订阅| HTTP["集成 HTTP 路由"]
    Local -->|装配| HTTP
    Python["Python CLI 兼容入口"] --> CLI["TypeScript CLI"]
    CLI -->|进程内 fetch 或连接已有服务| HTTP
    HTTP -->|当前接口或兼容接口| Session["会话输入与执行协调"]
    Session --> Runner["Core SessionRunner"]
    Runner --> LLM["LLM 客户端与模型提供商"]
    Runner --> Tools["工具注册、权限与动作执行"]
    Tools --> Workspace["受策略约束的工作区和外部工具"]
    Session --> Data["产品数据库与持久事件"]
    Runner --> Data
    Data -->|已提交事件的通知| Stream["服务端事件订阅"]
    Stream --> App
```

图中的 HTTP 路由代表同一套服务代码。桌面本机使用时它运行在 Electron 启动的子进程里；浏览器可以连接已有服务；本地 CLI 的 `run` 命令可以直接在进程内派发 HTTP 请求。这些入口因此可以共享协议和执行逻辑，同时保留各自的启动方式。[桌面启动](../packages/desktop/src/main/server.ts) · [CLI 的本地和连接模式](../packages/arforge/src/cli/cmd/run.ts) · [服务端装配](../packages/arforge/src/server/routes/instance/httpapi/server.ts)

| 层次 | 职责及修改边界 | 查阅入口 |
| --- | --- | --- |
| 用户界面 | Web 入口挂载 Solid 应用，Electron 渲染器复用同一工作台并注入桌面平台能力。输入框持有草稿，记录发送目标，显示接收、执行和失败状态。 | [Web 入口](../packages/app/src/entry.tsx) · [Electron 渲染器](../packages/desktop/src/renderer/index.tsx) · [输入提交](../packages/app/src/components/prompt-input/submit.ts) |
| 宿主与产品装配 | Electron 主进程管理窗口、监听地址、子进程就绪和退出。产品包 `packages/arforge` 注册 CLI 命令，装配 HTTP 服务、既有工具及兼容接口。目录名相近的根 `arforge/` 则是 Python 包。 | [桌面生命周期](../packages/desktop/src/main/index.ts) · [子进程入口](../packages/desktop/src/main/sidecar.ts) · [CLI 注册](../packages/arforge/src/cli-main.ts) · [Python 兼容桥](../arforge/cli_bridge.py) |
| 契约与 HTTP 服务 | `schema` 定义消息、会话和事件等数据形状。`protocol` 定义路径、请求和响应。`server` 把当前 API 请求映射为 Core 服务调用；`arforge` 将这些处理器和实例兼容路由装配在同一个监听器上。 | [会话结构](../packages/schema/src/session.ts) · [协议](../packages/protocol/src/groups/session.ts) · [当前处理器](../packages/server/src/handlers/session.ts) · [兼容处理器](../packages/arforge/src/server/routes/instance/httpapi/handlers/session.ts) |
| 会话与动作 | `core` 负责接纳输入、判断重发、协调执行、构造模型请求、调度工具、记录结果。集成运行时通过 `SessionExecutionFormal` 接入当前工作目录的上下文和工具集合。 | [会话服务](../packages/core/src/session.ts) · [集成执行适配](../packages/arforge/src/session/execution-formal.ts) · [模型执行循环](../packages/core/src/session/runner/llm.ts) |
| 外部依赖和持久化 | 模型目录、凭据与变体由后端解析，`llm` 处理模型调用。工具可能访问文件或外部服务。Core 的数据库服务统一提供事务和访问主体上下文。 | [模型解析](../packages/core/src/session/runner/model.ts) · [LLM 客户端](../packages/llm/src/route/client.ts) · [数据库服务](../packages/core/src/database/database.ts) |

## 二、一次读取工作区的对话

以下以已有会话、当前协议和可用模型为前提。示例中的文件读取取决于模型返回的工具调用和工作区策略；一次运行可调用零个或多个工具。

```mermaid
sequenceDiagram
    participant UI as 桌面或 Web 工作台
    participant API as HTTP 服务
    participant Core as Core 会话与执行器
    participant Model as 模型提供商
    participant Tool as 工具注册表与动作网关
    UI->>API: 订阅 GET /api/event
    UI->>API: POST /api/session/:sessionID/prompt
    API->>Core: 校验并持久接纳带消息 ID 的输入
    Core-->>API: 已接纳的输入记录
    API-->>UI: HTTP 接纳回执
    Note over UI,Core: 接纳回执和运行事件通过两条通道传递，抵达先后可能不同
    Core->>Model: 发送上下文与可用工具定义
    opt 模型请求使用工具
        Model-->>Core: 工具名、调用标识和参数
        Core->>Tool: 检查权限并处理工具请求
        Tool-->>Core: 工具结果或错误
        Core->>Model: 需要继续推理时提交工具结果
    end
    Model-->>Core: 文本或终止事件
    Core-->>API: 发布会话事件
    API-->>UI: SSE 推送增量或状态更新
```

1. **提交时固定目标。** 用户在工作台中输入“读取 README，找出启动入口”。输入层捕获当前服务连接、会话、消息 ID、模型及文本或附件。界面可以先画出一条待确认的用户消息。切换窗口或目录时，原请求仍使用提交时捕获的连接。[提交与确认逻辑](../packages/app/src/components/prompt-input/submit.ts)
2. **后端接纳输入。** 当前客户端将输入发到 `POST /api/session/:sessionID/prompt`。服务端按契约解析参数和负载，在请求主体及会话位置上下文中调用 `SessionV2.prompt`。Core 校验会话与所选路由，将输入交给 `SessionInput.admit`，需要执行时唤醒协调器。响应包含服务端接纳的输入记录；此时模型可能尚未生成第一段文本。[客户端绑定](../packages/app/src/utils/server.ts) · [端点](../packages/protocol/src/groups/session.ts) · [接纳流程](../packages/core/src/session.ts) · [输入记录](../packages/core/src/session/input.ts)
3. **构造这一轮模型能看到的内容。** 集成执行适配按会话所在目录取得上下文和工具来源并进入 Core Runner。Runner 读取历史和本轮路由，解析提供商凭据、模型与变体，组装系统上下文、按需选取的记忆与技能，以及本次有资格提供给模型的工具定义。作用域和预算在此刻确定，同名工具在不同工作区的可用性可以不同。[执行适配](../packages/arforge/src/session/execution-formal.ts) · [历史处理](../packages/core/src/session/runner/history.ts) · [请求构造](../packages/core/src/session/runner/llm.ts)
4. **接收文本或工具调用。** Runner 把准备好的请求交给 LLM 客户端并消费返回流。如果模型请求读取文件，工具注册表定位该轮已装配的工具，工具管线执行输入及策略检查。动作网关绑定动作身份，按策略直接放行、等待确认或阻止操作。通过检查后才调用工具实现，结果或具体错误再进入本轮记录，供后续模型步骤使用。模型返回纯文本时省略工具步骤。[工具来源适配](../packages/arforge/src/tool/core-bridge.ts) · [工具注册表](../packages/core/src/tool/registry.ts) · [工具管线](../packages/core/src/tool/pipeline.ts) · [动作网关](../packages/core/src/action-gateway.ts)
5. **更新界面并保留可重读的结果。** 模型事件发布器把文本增量、工具调用、成功、失败等转换成会话事件。持久事件由 Core 写入数据库，事务提交后通知订阅方。当前服务通过 `GET /api/event` 发送 SSE；App 合并短时间内到达的事件并更新会话视图。用户重新打开对话时，App 还可按页读取消息历史并与已收到的实时更新合并。[模型事件转换](../packages/core/src/session/runner/publish-llm-event.ts) · [持久事件](../packages/core/src/event.ts) · [事件端点](../packages/server/src/handlers/event.ts) · [前端订阅](../packages/app/src/context/server-sdk.tsx) · [历史合并](../packages/app/src/context/server-session.ts)

### 三种容易混淆的成功状态

| 观察到的现象 | 可以判断什么 | 后续处理 |
| --- | --- | --- |
| 输入框出现刚发送的消息 | 客户端已经发起提交 | 等待接纳响应。发生暂时性连接错误时，使用原会话和消息 ID 回查服务器；确实无法确认时保留草稿及重试身份。 |
| 收到输入接纳记录 | 后端已接受这份输入 | 根据 `delivery` 和 `resume` 决定排队或唤醒。相同 ID、相同输入可对应原记录；同一 ID 与已存内容冲突时，服务端返回冲突错误。 |
| 工具结果或回复已经出现 | 对应的动作或文本有了结果 | 分别检查工具的成功或失败以及本轮终态。权限拒绝、模型流失败和连接中断有不同含义。 |

上述区别影响重试策略。回执在网络中丢失时，盲目生成新的消息 ID 可能重复提交。工具已经产生副作用时，动作网关还要检查已有动作身份和结算状态，决定复用结果、报告进行中或要求恢复处理。输入重发和工具恢复各自有独立的判定依据。[发送回执回归测试](../packages/app/src/components/prompt-input/submit.test.ts) · [服务端冲突映射](../packages/server/src/handlers/session.ts) · [工具执行与重入处理](../packages/core/src/tool/registry.ts)

## 三、数据模型和信任边界

| 对象 | 标识与关系 | 归属和用途 |
| --- | --- | --- |
| 项目与会话 | 会话有 `id`、`projectID`、`location`，还可记录 `parentID`、Agent、模型和归档时间。 | 项目描述工作来源，会话保存对话范围；位置决定应加载哪个目录及其工作区服务。[会话模型](../packages/schema/src/session.ts) |
| 用户输入与消息 | 一次提交带会话 ID 和消息 ID；提示内容可携带文本、附件和路由选择。排队输入有自己的接纳、编辑和提升过程。 | 会话输入服务保存接纳事实，工作台从服务端读取历史，同时维护草稿及待确认显示。[输入服务](../packages/core/src/session/input.ts) · [工作台会话状态](../packages/app/src/context/server-session.ts) |
| 执行与动作 | 会话执行可以包含多个步骤，一个工具动作绑定调用身份、输入及策略版本。 | 执行状态决定可否继续；单个动作的授权和结算决定可否产生或重复产生副作用。[持久运行](../packages/core/src/runtime/durable-run.ts) · [动作网关](../packages/core/src/action-gateway.ts) |
| 事件与界面投影 | 持久事件包含聚合标识及序号；用于流式显示的短时增量另有生命周期。 | 数据库支持重读持久事实；SSE 提供实时通知。历史分页、实时事件和界面中的待确认消息在展示层汇合。[事件存储](../packages/core/src/event.ts) · [SSE 输出](../packages/server/src/native-event-stream.ts) · [会话事件归并](../packages/app/src/context/server-session-v2-reducer.ts) |

**谁有权发起请求。** HTTP 身份中间件依据服务器的认证模式建立访问主体。Core 数据库服务接收租户、用户等请求上下文；PostgreSQL 路径提供事务级主体绑定，SQLite 路径通过 Effect 上下文传递主体。此处解决的是“谁在访问哪些数据”。[授权中间件](../packages/server/src/middleware/authorization.ts) · [事务与访问主体](../packages/core/src/database/database.ts) · [用户与租户](USER_AUTH_AND_TENANCY.md)

**谁有权操作工作区。** 登录、会话可见性和工具动作授权分别有自己的检查点。模型输出工具名称和参数后，后端仍需结合当前工作区、策略、输入及确认状态处理动作。检索到的记忆进入模型上下文时被标记为不受信任的内容，不能凭其中的文字替用户授权。[模型上下文构造](../packages/core/src/session/runner/llm.ts) · [权限管线](../packages/core/src/tool/registry.ts)

**数据写去哪里。** Core 可连接 SQLite 或 PostgreSQL，实际选择应同时核对配置加载、方言选择和进程启动配置。Core 的 SQLite 产品库路径支持 `ARFORGE_DB`，并可随安装渠道变化；Python 兼容层的学习库、桥接状态和历史迁移另有路径。排查“历史记录不见了”时，应先确认所连服务、用户、工作区和数据库模式。[数据库方言](../packages/core/src/database/dialect.ts) · [产品库路径](../packages/core/src/database/database.ts) · [部署与恢复](DATABASE_DEPLOYMENT.md)

## 四、核心循环如何接入其他能力

| 需求 | 接入位置和协作方式 | 实现 |
| --- | --- | --- |
| 从 VS Code 使用项目 | 扩展先检查工作区信任，再启动配置的桥接命令，默认是 `arforge bridge`。扩展通过标准输入输出传递逐行 JSON，请求与异步事件各有标识。桥接端调用会话客户端，因此编辑器可以创建会话、发送任务和取消操作。 | [扩展入口](../ide/vscode/extension.js) · [编辑器桥客户端](../ide/vscode/bridgeClient.js) · [TS 桥处理器](../packages/arforge/src/bridge/jsonl.ts) |
| 按任务选择技能和历史经验 | 技能服务发现技能并生成带摘要的快照。Runner 按当前请求准备技能、记忆和学习内容，再结合上下文预算构造模型输入，记录所采用的快照或上下文摘要。 | [技能快照](../packages/core/src/skill.ts) · [技能指引](../packages/core/src/skill/guidance.ts) · [回合构造](../packages/core/src/session/runner/llm.ts) |
| 编排多节点任务 | 工作流运行时根据图定义组织步骤、依赖、审核和恢复。图及节点进展保存在运行检查点；运行状态、预算、租约和恢复由 `DurableRun` 负责。旧表驱动工作流实现保留迁移用途。 | [持久工作流](../packages/core/src/analysis/durable-workflow.ts) · [运行状态](../packages/core/src/runtime/durable-run.ts) · [旧工作流说明](../packages/core/src/analysis/workflow-graph.ts) |
| 协调子任务 | 子代理控制接口按父运行、子运行和调用方的作用域处理引导、跟进、等待与取消。接口显式区分请求冲突、已结束运行和越出控制范围等情况。 | [子代理控制](../packages/core/src/runtime/subagent-control.ts) · [作用域检查](../packages/core/src/runtime/subagent-control-access.ts) |

## 五、设计取舍及适用范围

| 设计 | 收益 | 成本或限制 |
| --- | --- | --- |
| 桌面与 Web 共用工作台，桌面注入平台能力 | 模型选择、消息列表和工具卡片共用同一套交互实现 | 文件选择、进程启停、原生窗口等仍须在 Electron 单独验证。[桌面渲染入口](../packages/desktop/src/renderer/index.tsx) |
| 接纳、执行、显示分开 | 请求中断后可以区分“服务器是否收到了输入”和“任务执行到了哪一步” | 必须维护稳定的消息身份、处理回执遗失，并合并历史与流式增量。[会话服务](../packages/core/src/session.ts) · [前端输入](../packages/app/src/components/prompt-input/submit.ts) |
| 当前契约与兼容适配共同运行 | 已有 CLI 客户端和不同协议版本的服务器仍可工作，核心执行与工具治理可以共用 | 阅读代码时需先定位协议版本。当前 App 的原生 prompt 路径使用 `/api/session/…/prompt`，旧协议可走 `prompt_async`，其 HTTP 返回语义也不同。[协议选择](../packages/app/src/utils/server-compat.ts) · [兼容请求处理](../packages/arforge/src/server/routes/instance/httpapi/handlers/session.ts) |
| 用事件记录执行，用工具网关约束副作用 | 可以追溯请求、动作与可见结果，在安全条件满足时恢复 | 事务顺序、动作身份以及断线后的历史读取都需要测试；仅凭一次流式显示无法证明崩溃恢复正确。[持久运行恢复测试](../packages/core/test/durable-run-recovery.test.ts) · [动作网关测试](../packages/core/test/action-gateway.test.ts) |

答辩演示时先用会话 ID 定位这次任务，再用用户消息 ID 对照客户端提交、服务端接纳与回查。定位工具事件时，继续查看助手消息 ID 和工具调用 ID，同一轮可有多个工具调用。演示真实模型需要可用的模型服务和对应凭据。记录流或测试替身适合验证事件与工具协议，展示结果时应注明测试条件。[发送回归测试](../packages/app/src/components/prompt-input/submit.test.ts) · [工具事件与消息标识](../packages/core/src/session/runner/publish-llm-event.ts) · [记录流运行器测试](../packages/core/test/session-runner-recorded.test.ts)
