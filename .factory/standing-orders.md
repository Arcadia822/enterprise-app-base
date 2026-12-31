# Enterprise App Base Standing Orders

以下为 `enterprise-app-base` 沉淀的长期架构、数据、性能、UI 与协作铁律（由 `.factory/factory.yaml` 配合本机 `.factory/local.yaml` 生效）。

## 1. 底座纯净度与 Base-First 边界
- **Base-First 15 个共享源码目录 0-diff 铁律**：`packages/{contracts,logs,notifications,i18n,platform-core,data-core,analytics-core,data-model,mcp-bridge,ui-kit,bi-shell,app-shell}/src`（12 个包）与 `apps/{api,web,status-page}/src`（3 个应用）这 15 个共享源码目录是下游领域应用的统一上游基线；任何平台级能力与缺陷修复必须先在 `enterprise-app-base` 实现、验证并通过独立空白 CR，再正向 0-diff 同步至下游应用，严禁下游反向污染底座。
- **底座与业务严格分层**：`packages/*`、`apps/*`、`services/*`、`db/*`、`policies/cerbos/*`、`deploy/*`、`infra/*` 严禁包含任何具体组织/业务词汇或反向导入 `domains/*`（由 `pnpm run check:boundaries` 与 `pnpm run audit:cleanliness` 强制门禁，命中必须为 `0`）。
- **隔离 `wt` worktree 与并发推进**：修改仓库代码的任务必须在独立 linked `wt` worktree 中执行，不在主检出目录直接改动；合入前必须通过 `pnpm run verify:foundation`、`pnpm run check:boundaries` 与 `pnpm run audit:cleanliness`。
- **项目内建 Factory 优先**：`<factory>` 优先解析项目内建 `.agents/skills/factory`（缺失时回退 `~/.agents/skills/factory`）；严禁手改生成的 `.agents/skills/assign-{luna,hornet,watcher}/SKILL.md`，必须保证 `bun .agents/skills/factory/scripts/assign-skills.ts --project . --check` 退出码 `0`。

## 2. 角色职责、发布与数据安全红线
- **受控发布与双门禁**：构建、语义化发版与 K8s 部署统一通过 `scripts/cbictl` 受控执行（默认只读与 `--dry-run`）；生产环境（`bi-prod`）任何部署、升级或蓝绿切流必须同时满足 **Gate 1**（全量自动化门禁 PASS + 独立空白 CR `APPROVE` + `bi-preview` 验收通过）与 **Gate 2**（人工确认签字批准）。
- **数据卫生与零明文密钥**：研发与工程测试默认使用合成假数据（`is_synthetic = true`）；严禁提交、打印或记录明文密钥、Token、DSN、本机绝对路径（`/Users/...`、`/home/...`）或真实员工 PII（`ou_*`）；`.env`、`.env.local`、`.factory/local.yaml`、`.factory-state/`、`domains/*/etl/data/` 必须保持在 `.gitignore` 中。

## 3. 模型路由与独立空白 Code Review
- **开发与编排**：默认使用 `agy` + `gemini-4-neon-high`（`effort: high`）；低复杂度任务可使用 `omp` + `deepseek-4.1-flash-1214`。
- **独立空白分级 CR（严禁自审）**：高复杂度/高风险改动默认使用独立空白 `agy --model claude-opus-5-5-high --effort high`（遇 HTTP 429 `RESOURCE_EXHAUSTED` 留证后回退独立空白 `agy --model gemini-4-neon-high --effort high`），直至最终 `HEAD` 获得 `VERDICT: APPROVE`。

## 4. 湖仓压缩、全球加速与前端组件规范
- **Parquet 压缩 + 分片裁剪 + DuckDB-WASM 分页**：默认开启 Parquet `gzip` 压缩，支持废弃明细切片去重标记与 Gate 1/3 冷启动抗误报；`event/record` 表默认聚焦当天（`latestBusinessDay`），超本地窗口透明降级服务端分页。
- **全球 DCDN 与区域 POP 预热**：边缘 Worker 与预热框架原生支持 SEA / MEA / HMT / CN 区域 POP 路由与 `CDN-Cache-Control` 不可变缓存策略，对 `/api/*`、`/mcp`、`/agent-guide` 与携带认证头的请求严格 fail-closed `private, no-store`。
- **统一布局块、单行单元格与标准滚动条**：数据表/透视/漏斗页统一使用底座布局块与标准 `ScrollArea`（`pnpm run lint:scrollbars`）；表格单元格严格单行对齐（`pnpm run lint:single-line-cells`），实体字段通过声明式 `entityRef` 渲染。
- **权限体系 V3 与会话持久化**：内置「成员」（`__default__`）角色默认零权限（fail-closed）；策略变更热重载原子同步 `policyRevision` 与 `permHash`，不误踢出在线用户。
