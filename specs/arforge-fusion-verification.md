# Arforge 融合验收状态

验收日期：2026-07-28  
唯一目标源码：`<arforge-checkout>`  
状态：当前工程范围内的代码、CLI、Desktop、数据库和全量回归均已通过

## 1. 当前结论

成熟 TypeScript/Bun 框架已经进入本仓库，并与 Python 特色能力建立受类型约束的
适配边界。Desktop、CLI、Server 和 PostgreSQL 已形成真实可运行纵向链路；旧
Tauri/Python 产品入口已在等价审计、数据恢复和所有者批准后可恢复退役。

发布、签名、安装器、官网、公共仓库和公共托管不在本阶段范围。外部参考工程不再
参与运行，也不允许成为数据写入者。

## 2. 已验证事实

| 验证面 | 当前新鲜证据 |
| --- | --- |
| TypeScript 工作区 | 根类型检查 `23/23` 任务通过 |
| App 全量回归 | `686 passed / 0 failed / 1,798 assertions`，覆盖 102 个文件 |
| Core 全量回归 | `1,116 passed / 7 conditional skips / 0 failed`，覆盖 161 个文件 |
| Python 全量回归 | `2,973 passed / 7 conditional skips / 0 failed` |
| Python 静态检查 | Ruff 全范围 `All checks passed` |
| Desktop 启动 | Tier 2 后从 `<arforge-checkout>` 冷启动成功；Electron、5173 渲染器和 9222 CDP 均就绪，无错误覆盖层 |
| Desktop 原生交互 | CDP 原生鼠标打开模型菜单；DeepSeek V4 Pro 选中，输入和发送按钮可用 |
| Desktop 模型链路 | 新消息约 7.1 秒返回 `ARFORGE_DESKTOP_OK_0728`；16 个 HTTP 响应均为 2xx，0 个运行时异常和 0 个日志错误 |
| 模型链路 | 最终 CLI 指定 `deepseek/deepseek-v4-pro`，正常返回 `ARFORGE_OK` |
| CLI/Desktop 一致性 | CLI 创建并完成测试会话，Desktop 读取到同一标题、请求和回复 |
| PostgreSQL | 主库 48 表、Workflow Graph 3/3；独立 `arforge_ma` 3 表并保留 23 条任务、48 条对话 |
| 灾备 | 主库 48 表、多智能体库 3 表分别隔离恢复，逐表行数差异均为 0，临时库均清理 |
| 最终态备份 | CLI 验收后主库 872,742 字节、多智能体库 24,611 字节，目录校验均通过 |
| 私有 HTTPS | 原生 TLS + Internal/Public Caddy 配置；3/3 配置安全契约通过 |
| 品牌 | 严格品牌门禁 0 命中 |
| 参考路径 | 最终融合审计 0 命中；扫描到的 Reparse Point 为 0 |
| 运行进程 | Desktop 当前只从 `<arforge-checkout>` 运行，未发现外部参考工程进程 |
| 旧发布文档 | 3 份已过期文档按所有者批准移入 Windows 回收站；SHA-256 清单可恢复 |
| 根许可证 | 目标仓库根 `LICENSE` 不存在，构建脚本不再复制根产品许可证 |
| LICENSE 文件分类 | 1,643 个：`node_modules` 1,422、`.venv` 200、下载的 Go 工具链 21、第一方源码 0 |
| 框架逐文件对账 | 4,914 个非许可源文件：4,696 一致、174 融合修改、44 按非运行范围排除 |
| 图标 | 10 个产品 ICO 与用户原始 ICO SHA-256 完全一致；运行时和打包器均显式使用 |

全量代码回归、最终 Desktop 重启和真实模型交互均已通过。发布安装包、签名和
公共部署继续不在本阶段范围。

## 3. 统一架构不变量

1. 会话、消息、权限和工具注册由 TypeScript Core 负责。
2. CLI、Desktop 和 Web 通过同一 Server/Protocol 与 PostgreSQL 交互。
3. Python 只提供特色算法和能力，不建立第二套产品会话或绕过审批的写路径。
4. 显式进程环境优先；否则 CLI/Desktop 在导入数据库模块前读取同一个用户私有
   配置文件。
5. 应用角色不执行 DDL；管理角色只在迁移和隔离恢复演练中临时使用。

## 4. 已知剩余项

按重要性排序：

1. 当前开发 Electron 依赖本仓库本地工具链；非发布阶段不制作安装包。
2. HTTPS 域名、证书和外部部署未执行，符合“本阶段不完善发布”的范围约束。
3. 第三方依赖和工具链内的许可证不得按品牌清理处理；交付时应通过依赖清单或
   SBOM 管理，而不是逐个删除。

## 5. 完成判定

只有以下条件全部成立才可把整体目标标记为完成：

- 旧入口去留清单有逐项等价证据；
- 全量回归在当前源码上通过；
- 品牌、来源、绝对路径和根许可证门禁保持通过；
- Desktop 与 CLI 再次完成冷启动和同会话验收；
- PostgreSQL 备份恢复证据仍有效；
- 没有未说明的运行时双写或外部参考目录依赖。

上述当前工程范围内条件已经全部成立。外部域名、签名与发布属于后续独立阶段，
不会反向阻塞本次融合重构的完成判定。
