# Arforge Agent 数据与部署设计

Arforge 把产品状态交给 TypeScript Core 管理。桌面和 Web 界面可以呈现同一段历史，前提是它们连接同一服务，并有权读取同一项目。切换数据库、用户配置目录或租户，都会改变可见的数据。本文以「打开项目，提交任务，关闭后再查看结果」为例，说明这段历史落在哪里、谁能读它，以及换机后怎样验证恢复结果。

## 1. 数据存在哪里

| 场景 | 存储选择 | 适用条件 |
|---|---|---|
| 个人桌面、离线开发 | Core 用文件型 SQLite。默认文件随安装渠道命名，例如 `arforge.db` 或 `arforge-<channel>.db`。 | 单用户持有自己的配置目录。写连接启用 WAL、外键和有限等待时间，正常启动会应用本地迁移。 |
| 自动化测试 | Core 支持用 `ARFORGE_DB=:memory:` 或独立 SQLite 文件覆盖默认位置。 | 内存数据库的生命周期限于相应连接，跨进程、重启恢复等测试使用专用文件或测试服务。 |
| 私有 PostgreSQL、团队服务 | Core 在 `ARFORGE_DB` 未设置且 `ARFORGE_DB_URL` 为 PostgreSQL URL 时选择 PostgreSQL。 | 应用使用最小权限账号。选定 PostgreSQL 后，连接或必要迁移失败会中止这条数据库路径。 |
| Python 兼容模块 | Python 自行校验 `ARFORGE_DATABASE_MODE`。本地模式的学习库和多智能体库默认是 `learning.db`、`multiagent.db`。 | 检查历史数据、迁移或维护相应模块时使用。对于当前产品会话，应查看 Core 库和 TypeScript 迁移账本。 |

Core 在模块加载时根据 URL 协议和覆盖项选择方言。只设置 `ARFORGE_DATABASE_MODE=server` 不足以让 Core 接入 PostgreSQL。SQLite 的绝对路径直接使用，相对路径从 `Global.Path.data` 解析。指定 `ARFORGE_HOME` 会改变 Core 的数据根目录，否则按照 XDG 数据目录解析。定位「重启后找不到会话」时，先比对启动入口、配置目录、数据库目标和账号，再决定是否需要恢复备份。[数据库选择](../packages/core/src/database/dialect.ts) · [路径与连接](../packages/core/src/database/database.ts) · [全局目录](../packages/core/src/global.ts) · [Python 数据库配置](../arforge/database/config.py)

## 2. 一次任务在库中的形状

下图画出核心表中显式声明的部分外键。每个项目可以有多个工作区和会话。一次业务会话可以有多条输入、消息和目标；`identity_session` 则记录用户的登录状态。两种“会话”有各自的主键和生命周期。

```mermaid
erDiagram
    project ||--o{ workspace : "project_id"
    project ||--o{ session : "project_id"
    session ||--o{ session_input : "session_id"
    session ||--o{ session_message : "session_id"
    session ||--o{ goal : "session_id"
    session ||--o{ message : "session_id"
    message ||--o{ part : "message_id"
    identity_user ||--o{ identity_tenant_member : "user_id"
    identity_tenant ||--o{ identity_tenant_member : "tenant_id"
    identity_user ||--o{ identity_session : "user_id"
    identity_tenant ||--o{ identity_session : "tenant_id"
```

| 开发或答辩时的问题 | 关键表和字段 | 设计含义 |
|---|---|---|
| 同一个项目有多个目录或工作区，怎样区分？ | `project.id`、`project_directory(project_id, directory)`、`workspace.project_id`、`session.project_id` | 项目记录工作树，目录映射有自己的复合键。会话可另带 `workspace_id`、`parent_id`，字段被用作业务关联时，应按表定义区分外键和普通索引。[项目](../packages/core/src/project/sql.ts) · [工作区](../packages/core/src/control-plane/workspace.sql.ts) |
| 用户按下发送，队列与聊天历史有什么区别？ | `session_input.id`、`admitted_seq`、`promoted_seq`；`session_message(session_id, seq)` | 输入表区分进入队列和被提升处理的顺序；消息表以会话内序号唯一约束维护有序历史。兼容的 `message`、`part` 用于另一种消息表示。Core 投影器根据事件更新相应读取模型。[会话表](../packages/core/src/session/sql.ts) · [投影器](../packages/core/src/session/projector.ts) |
| 任务为什么处于等待状态？ | `goal.session_id`、`task_graph_task.id`、`task_graph_edge(blocker_id, blocked_id)`；工作流运行 ID 与检查点 | 目标记录要达成什么，任务边描述谁阻塞谁。当前工作流把图定义、节点进度和工作流事件保存在运行检查点，租约和恢复由 DurableRun 管理。旧 `workflow_graph_*` 表保留为迁移输入。[目标](../packages/core/src/goal/sql.ts) · [任务依赖](../packages/core/src/task-graph/sql.ts) · [工作流检查点](../packages/core/src/analysis/durable-workflow.ts) |
| 一次运行执行了什么，消耗多少？ | `event(aggregate_id, seq)`、`session_run`、`session_run_usage`、`audit_entry` | 聚合内的事件顺序有唯一约束；运行表记录开始、结束和错误；用量行带服务商、模型及计量来源；审计行另记操作者、动作和哈希。流式界面显示出的片段数不能代替模型用量。[事件表](../packages/core/src/event/sql.ts) · [运行、用量与审计](../packages/core/src/runtime/sql.ts) |
| 一条反馈会永久进入记忆吗？ | `feedback.session_id`、`learning_outcome_id`、`memory_candidate`、`memory`、`memory_revision` | 反馈可以只属于工作区，也可以关联会话和学习结果。候选、正式记忆与修订各有记录，查询时要说明所看的阶段。[反馈](../packages/core/src/feedback/sql.ts) · [学习结果](../packages/core/src/learning/sql.ts) · [记忆与修订](../packages/core/src/memory/sql.ts) |

一个便于演示的检查方法是记下会话 ID，在同一配置下重启，重新打开同一会话，核对消息次序、工具结果和任务状态。若要解释顺序，引用输入的接纳序号或消息序号；若要解释失败，引用运行记录及对应事件。界面截图、测试日志和数据库记录分别回答“用户看到了什么”“测试执行了什么”“系统保存了什么”。

## 3. 用户、租户和凭据

**身份。** 私有模式可配置服务端共享身份，适合受控的单用户服务。`ARFORGE_AUTH_MODE=users` 启用独立账号、邮箱验证、登录会话和租户成员关系。成员表使用 `(tenant_id, user_id)` 复合主键；一个人可加入多个租户。生产用户模式要求 PostgreSQL、有效的认证密钥和非回环地址上的 HTTPS。认证中间件核验 Cookie 和修改请求的来源，再把用户、租户带到处理器。回环测试有单独的开发配置。[身份表](../packages/core/src/identity/sql.ts) · [认证配置与登录](../packages/server/src/user-auth.ts) · [请求授权](../packages/server/src/middleware/authorization.ts)

**数据访问。** 在 PostgreSQL 下，Core 为非默认身份的数据库操作建立短事务，用事务局部设置传递租户与用户。这样模型流式输出期间无需一直占用数据库连接。启用了行级安全策略的业务表在数据库端检查租户成员关系、行归属，并按具体表增加项目或会话访问检查；反馈的可选会话关系就有专门策略。应用账号还须满足无超级用户、无绕过行级安全权限等部署条件。[身份与事务](../packages/core/src/database/database.ts) · [租户策略迁移](../packages/core/src/database/postgres-migrations/20260802050000_identity_and_tenant_rls/migration.sql) · [反馈策略](../packages/core/src/database/postgres-migrations/20260814091000_feedback_owner_check_rls/migration.sql)

**模型服务商凭据。** 进入 Core `credential` 存储的凭据按租户和所有者查询。密文使用 AES-256-GCM，并将租户、所有者、用途和密钥版本纳入认证数据；记录另存指纹和密钥版本。租户密钥本身经 `SecretProvider` 保护。Windows 可使用当前用户的 DPAPI，其他生产主机需要配置相应主密钥。因此，搬迁数据库后，还要验证目标主机能解封原密钥；数据库可连接和凭据可解密是两项独立检查。环境变量直接供给的模型密钥另属启动环境配置。[凭据读写](../packages/core/src/credential.ts) · [租户加密](../packages/core/src/tenant-platform.ts) · [主机密钥保护](../packages/core/src/secret-provider.ts)

**主机信息的边界。** 私有运维概览会读取宿主机备份文件和 Windows 计划任务状态。行级安全控制数据库行；文件和操作系统状态的可见性还取决于接口授权。当前概览处理器中没有显式管理员角色检查。开放多用户实例前，应以普通成员、租户管理员、主机运维身份分别核对该接口的可见范围。[运维概览处理器](../packages/server/src/handlers/private-operation.ts) · [主机状态读取](../packages/server/src/private-operation-projection.ts)

## 4. 从源码到可运行实例

| 运行方式 | 进程和依赖 | 入口 |
|---|---|---|
| Windows 桌面开发或演示 | Electron 主进程管理窗口，启动独立的 TypeScript 服务子进程，渲染器访问回环服务。桌面打包规则会排除已退役的 Python 服务构建目录。 | 源码安装锁定版本依赖后，在根目录运行 `bun run dev:desktop`。[桌面启动](../packages/desktop/src/main/index.ts) · [服务子进程](../packages/desktop/src/main/sidecar.ts) |
| Web 工作台与独立服务 | `dev:web` 启动前端开发服务器。后端可由统一 CLI 的 `serve` 启动，浏览器连接可访问的后端。远程私有部署可由反向代理终止 TLS，后端监听回环地址，代理转发流式响应和 WebSocket。 | 已配置私有认证与数据库后，在仓库根运行 `bun run cli serve --hostname 127.0.0.1 --port 4096`；单独开发前端使用 `bun run dev:web`。[命令入口](../package.json) · [后台服务](../packages/arforge/src/cli/cmd/serve.ts) · [HTTPS 部署](PRIVATE_HTTPS_DEPLOYMENT.md) |
| Windows 桌面打包 | `packages/desktop` 的 `build` 经 electron-vite 生成输出，`package:win` 由 electron-builder 按配置封装可执行程序和资源。安装包、用户工作区、数据库与密钥的生命周期各自独立。 | 按目标渠道准备工具和资源，在该包运行 `bun run build`、`bun run package:win`。渠道签名和发布有单独验收条件。[打包脚本](../packages/desktop/package.json) · [打包内容](../packages/desktop/electron-builder.config.ts) |

## 5. 升级、故障与恢复

1. **决定数据库目标。** 对 PostgreSQL 使用专用应用账号和独立管理员连接；在配置好测试目标和 PostgreSQL 客户端工具后，可于仓库根运行 `bun run db:topology:preflight` 读取拓扑。Python 兼容库另有自己的后端选择与迁移，新增产品字段应从相应 Core 表和迁移入手。[拓扑预检](../script/postgres-topology-preflight.ts) · [PostgreSQL 发布手册](CORE_POSTGRES_RELEASE_RUNBOOK.md)
2. **按后端升级。** SQLite 使用 `migration` 账本。PostgreSQL 使用 `arforge_schema_migration`，以事务级 advisory lock 串行化竞争的迁移进程。有待执行迁移而日常应用账号缺少建表权限时，正常启动报错。已备份并配置同一目标的 `ARFORGE_DB_ADMIN_URL` 后，可在源码仓库根运行 `bun --cwd packages/core run db:migrate:postgres`；已安装 Windows 桌面端则可在关闭普通实例后运行 `Arforge.exe --migrate-postgres`。维护模式使用安装包内的 Electron 工具进程。[本地迁移](../packages/core/src/database/migration.ts) · [Core 数据库与迁移](../packages/core/src/database/database.ts) · [已安装桌面端恢复](desktop-postgres-recovery.md)
3. **记录备份内容。** Windows 的 PostgreSQL 备份脚本生成加密归档、SHA-256 和清单。数据库转储覆盖库内对象；源码、工作区文件、环境配置、凭据解封所需材料及备份恢复密钥应按各自位置保存。SQLite 使用 WAL 时，复制一份正在写入的主库文件不足以证明快照一致；演示可先正常关闭持有该配置的进程，再保存完整配置副本并用副本复验。[备份脚本](../script/postgres-backup.ps1) · [备份加密](../script/postgres-backup-crypto.ps1)
4. **用恢复结果验证。** PostgreSQL 演练脚本验证加密文件和解密转储的摘要，在临时库恢复，并与演练时的源库快照逐表核对行数和内容。报告提供差异表与行数。备份后的更新也可能产生差异。答辩可同时展示清单和同一份归档对应的演练报告，再用示例账号读取已知会话。引用演示结果时应记录版本、数据集和演练时间。[恢复演练](../script/postgres-recovery-drill.ps1) · [发布与回滚顺序](CORE_POSTGRES_RELEASE_RUNBOOK.md)

## 6. 毕设验证记录

| 要验证的设计 | 在哪里做 | 应保留的证据 |
|---|---|---|
| SQLite 会话可恢复 | 独立演示配置目录，使用持久 SQLite 文件；写一条消息后正常重启 | 测试版本、同一会话 ID、重开前后顺序与结果 |
| 迁移计算可重复 | 已安装仓库依赖，运行 Core 的数据库迁移契约测试；需要验证实际 DDL 时另用专用 PostgreSQL 测试库 | 契约测试输出；实库另外记录迁移前后账本和重复执行的待迁移数。[契约测试](../packages/core/test/database-postgres-contract.test.ts) |
| 账号和租户隔离 | PostgreSQL 隔离实例，两个不同租户的测试账号；通过 API 核对各自项目，再核对行级安全和数据库账号权限 | 同账号可读、另一账号无法看到受限记录的观测结果，以及对应账号角色与数据库版本。[用户与租户验证](USER_AUTH_AND_TENANCY.md) |
| 换机或事故后可恢复 | 临时数据库与测试密钥，执行备份恢复演练，对已知会话和测试服务商凭据做功能复验 | 归档摘要、清单、恢复行数差异、抽样会话与凭据复验结果。演示材料只保留脱敏标识。 |

源码契约测试、独立数据库演练和实际部署的验收记录回答不同的问题。以上是可复现的验证方法；部署状态、签名或上线结论需要相应环境的实测记录。
