# Arforge Agent 文档目录

第一次接触项目，先读[项目说明](PROJECT_GUIDE.md)，照其中的仓库检索示例跑一次。了解这次调用跨过哪些包，再读[系统设计](SYSTEM_DESIGN.md)。准备修改代码时，从[仓库结构](REPOSITORY_STRUCTURE.md)找到负责模块及其测试。

| 阅读目的 | 文档 | 适用范围 |
| --- | --- | --- |
| 写毕设与准备演示 | [项目说明、需求与验证](PROJECT_GUIDE.md) | 功能与源码对应、可复现实验、答辩演示和证据边界 |
| 理解运行过程 | [系统架构与详细设计](SYSTEM_DESIGN.md) | 当前入口、进程、接口、会话和工具调用顺序 |
| 理解项目结构 | [仓库结构与代码地图](REPOSITORY_STRUCTURE.md) | 根目录、包清单、测试位置、证据、持久数据与生成物 |
| 审查启用状态和清理范围 | [当前架构与清理审查](ARCHITECTURE_AUDIT.md) | 实际入口、禁用和兼容能力、死代码与产物候选、Web 交付边界 |
| 理解数据与部署 | [数据与部署设计](DATA_AND_DEPLOYMENT_DESIGN.md) · [用户与租户](USER_AUTH_AND_TENANCY.md) | 数据实体、存储选择、身份、运行拓扑和恢复 |
| 实际使用 | [用户指南](USER_GUIDE.md) · [非交互输出模式](PRINT_MODE.md) | 源码启动、桌面配置、执行记录和 CLI 自动化 |
| 开发与设计变更 | [开发 Agent 规范](../AGENTS.md) · [开发者上手](DEVELOPER_ONBOARDING.md) · [产品交互规范](product-interaction.md) | 项目约定、包级规则、变更入口与验证方式 |
| 扩展与专项实现 | [工作流](WORKFLOW_GRAPHS.md) · [插件](PLUGIN_MANAGEMENT.md) · [HTML 元素选择](html-element-selection.md) · [预览资源服务](preview-resource-service.md) | 按功能查接口、运行条件、交互和实现限制 |
| 查早期设计与演进 | [Architecture V3](ARCHITECTURE_V3.md) · [Memory OS](MEMORY_OS.md) · [上下文设计](CONTEXT_OS.md) · [受控演进](CONTROLLED_EVOLUTION.md) · [历史子代理设计](SUBAGENT-UNIFIED-ARCHITECTURE.md) | 理解原始设计问题及演进。子代理文档描述 Python 路径；当前产品调用关系见系统设计 |
| 执行运维 | [Core PostgreSQL 手册](CORE_POSTGRES_RELEASE_RUNBOOK.md) · [数据库部署与恢复](DATABASE_DEPLOYMENT.md) · [桌面恢复](desktop-postgres-recovery.md) · [私有 HTTPS](PRIVATE_HTTPS_DEPLOYMENT.md) | 按实际运行模式选择步骤，区分应用角色、管理员与恢复环境 |
| 准备评测和发布 | [评测与 staging](EVAL-STAGING-CI-OPERATIONS.md) · [发布操作](RELEASE_OPERATIONS_RUNBOOK.md) · [事故处理](INCIDENT_RESPONSE_RUNBOOK.md) · [依赖归属](DEPENDENCY_ATTRIBUTION_POLICY.md) | 手册列出流程与所需证据；某个版本的结论取决于该版本的实际运行记录 |

`specs/` 存放契约和阶段设计，`openspec/` 存放提案及规格。`docs/rfc/` 记录设计讨论，`docs/implementation/` 记录专项实施，`docs/evidence/` 与 `docs/ui-redesign/` 中的材料有各自的采集范围。查“当前怎么工作”时，从实现和测试反查；查“为什么这样设计”时，再结合当时的提案和评审记录。[规格目录](../specs/) · [OpenSpec](../openspec/) · [RFC](rfc/) · [实施记录](implementation/)

在仓库根目录执行 `bun test ./script` 可以检查迁移账本、运行器归属和源码快照。命令行迁移审查使用当前工作树的文件和 Git 状态。先运行 `bun script/arforge-migration-freshness.ts generate-source-snapshot --root . --write` 生成本地快照，再运行 `bun run audit:migration-freshness`。源码快照绑定生成时的 HEAD，仅用于对应工作树的复核。
