# Arforge Agent — Agent 入口

先读根目录的 [ARFORGE.md](ARFORGE.md)，确认行为准则、指令优先级和技能路由，再读本文件及目标目录下适用的 `AGENTS.md`。本文件面向维护项目的开发者与编码 Agent。产品在会话中发现项目指令文件的行为见 [InstructionContext](packages/core/src/instruction-context.ts)。

## 设计或修改一个功能

1. **写清用例。** 说明使用者从哪个入口开始、给什么输入、能观察到什么结果。为涉及写入、调用模型、取消或权限确认的功能，列出相应失败或拒绝时的预期状态。
2. **定位负责模块。** 从真实调用方追到实现和测试。先查工作树里的现有改动；在已有接口和状态存储上扩展，避免重复注册命令、执行工具或写入同一业务状态。[系统设计](docs/SYSTEM_DESIGN.md) · [仓库结构](docs/REPOSITORY_STRUCTURE.md)
3. **确定契约。** 给跨层变更列出请求、事件、持久化和界面各受何影响。新增字段要说明历史记录和旧客户端如何读取；带副作用的请求要说明重复提交、拒绝和中断的处理。涉及数据库时分别检查 SQLite 和 PostgreSQL 的 schema、迁移和测试。[数据与部署设计](docs/DATA_AND_DEPLOYMENT_DESIGN.md)
4. **从最小范围验证。** 先跑直接覆盖改动的用例，再做包级类型检查和跨层集成验证。界面行为应通过对应的 Web 或桌面入口复核。使用临时工作区、临时用户配置与测试凭据，记录命令、预期、实际结果和验证范围。

| 变更类型 | 从哪里开始 | 与谁对齐 |
| --- | --- | --- |
| CLI 命令或 Python 启动兼容 | [TS 命令注册](packages/arforge/src/cli-main.ts)、[命令实现](packages/arforge/src/cli/cmd/)、[Python 转发](arforge/cli_bridge.py) | 产品命令在 TS 注册。Windows 入口经 [Node 启动器](bin/arforge.js) 进入同一 CLI |
| 会话、模型与工具 | [Session Runner](packages/core/src/session/runner/)、[模型适配层](packages/llm/src/)、[工具规范](packages/core/src/tool/AGENTS.md) | 工具注册、授权和执行沿现有调用路径；保留失败和中断事件的语义 |
| 接口和数据 | [公开数据形状](packages/schema/src/)、[HTTP 协议](packages/protocol/src/)、[服务处理](packages/server/src/)、[Core 数据库](packages/core/src/database/) | 核对实例路由、客户端、旧数据和实际消费者。生成文件要追到输入或生成器 |
| Web 或桌面交互 | [App 规则](packages/app/AGENTS.md)、[Desktop 规则](packages/desktop/AGENTS.md)、[交互规范](docs/product-interaction.md) | 共享交互在 App，原生能力通过 preload/IPC 暴露；同时检查桌面宿主和浏览器的差异 |
| 毕设文档与演示证据 | [文档目录](docs/README.md)、[项目导读](docs/PROJECT_GUIDE.md) | 用源码和可复现实验支撑技术结论，标明设计提案、历史记录、回放与实测各自适用的范围 |

## 开发规范

### Python（仓库根目录执行）

```powershell
.venv\Scripts\python.exe -m pytest tests/          # Python 测试套件
.venv\Scripts\python.exe -m pytest tests/<文件> -q  # 单文件快速验证
.venv\Scripts\python.exe -m ruff check arforge/ tests/
```

### TypeScript（在各包目录内执行 `bun run <script>` 或 `bun test`）

| 包 | 测试 | 静态检查 |
|---|---|---|
| `core` | `bun test` | `bun run typecheck` |
| `server` | `bun test` | `bun run typecheck` |
| `desktop` | `bun run test`（按包脚本选择配置和源码测试） | `bun run typecheck` |
| `app` | `bun run test:unit`；`test:browser` 使用 happy-dom；真实浏览器 E2E 用 `bun run test:e2e` | `bun run typecheck` |
| `schema` | `bun test ./test`（数据形状与兼容契约） | `bun run typecheck` |
| `protocol` | `bun test ./test`（API 契约） | `bun run typecheck` |
| `llm` | `bun test` | `bun run typecheck` |

首次运行在仓库根目录使用 Bun 1.3.14 执行 `bun install --frozen-lockfile`。根包的 `test` 脚本会提示改在包内执行。Core 和 LLM 的 `bun run test` 使用 `--only-failures`，Bun 仍运行选中的测试，只隐藏通过项的输出。在对应包内运行 `bun test` 可查看通过项，运行 `bun test ./test/具体文件.test.ts` 可缩小范围。CI 的分组、环境与集成要求见 [ci.yml](.github/workflows/ci.yml)。

### 提交约定

- 遵循仓库现有风格（`feat(scope): 描述` / `fix(scope): 描述` / `docs:`）
- 提交前运行受影响包的相关测试与静态检查
- 不修改 git 配置、不跳过 hooks、不强制推送
- **验证优先级**: 任何改动先跑最小范围的测试与 typecheck，再扩大到全量

## 规范分层

| 文档 | 定位 |
|---|---|
| `ARFORGE.md` | 行为准则（Agent 执行规则，权威） |
| `AGENTS.md`（本文件） | 开发规范入口（构建/测试/检查/提交约定） |
| `packages/*/AGENTS.md` | 包级规范（desktop、app、schema、llm 等，见各包目录） |
| `docs/product-interaction.md` | 产品交互设计规范（面向开发者） |

## Skills

任务匹配技能描述时，开发技能按 `grill-me → OpenSpec → Trellis → Superpowers`
关系路由（详见 ARFORGE.md 第六节）。在 Arforge 运行时由 `SkillGuidance` 自动注入，
无需手动加载；在 opencode 等外部工具语境下，用其 skill 工具加载匹配的技能。
