# 底座成效验证 App 需求规格说明书（IT 设备领用与轻量工单）

## 1. 目标与范围

本规格定义一个 **1–2 天可交付** 的纯 OLTP 试点应用 `it-asset-desk`（IT 设备领用与轻量工单），在 `/factory-create` 建仓完成后立即落地，用来端到端压测 `enterprise-app-base` Phase 1 Golden Path 的全部核心能力，并沉淀下一阶段演进的实证依据。

- **域标识**：`it-asset-desk`（纯 OLTP，**零 DuckDB / 零 Parquet / 零 ETL 批处理**）
- **周期预算**：1–2 人日（脚手架 + 数据建模 + API/MCP + 前端页面 + 验收记录）
- **核心验证目标**：
  1. 默认脚手架开箱即用，生成 `< 1,000` LOC 的 `oltp-starter` 业务域；
  2. 两张强关系业务实体通过 `defineDomainEntity` 一体化承载 Drizzle/PG Schema、SQL 下推 V3 RLS、乐观锁 `409 Conflict`、软删除与事务型 PG Outbox；
  3. `router.typedRoute` 自动产出 `/api/openapi.json` 并通过 `app-mcp-bridge` 暴露 MCP 工具；
  4. 前端严格遵循 `build-on-app-base` 与 `design-a-customer-app` 规范，零重复 `permissions` 导航项，全量 `zh`/`en` 双语；
  5. 以真实建造摩擦点驱动 Phase 2 / Phase 3 路线图优先级，而非凭空设计抽象。

---

## 2. 脚手架初始化

通过默认 `pnpm run scaffold:domain` 创建业务域（零额外 flags，默认生成 `oltp-starter`）：

```bash
pnpm run scaffold:domain -- --id it-asset-desk --name "IT 设备领用" --name-en "IT Asset Desk"
```

验收要求：
- 初始生成代码量 `< 1,000` LOC；
- 不生成 `etl/`、DuckDB 适配器、Parquet 清单或无用占位模块；
- 生成后 `pnpm run verify:spi` 与 `pnpm run check:boundaries` 直接通过。

---

## 3. 数据模型（`defineDomainEntity`）

两张关联实体表均位于业务 schema（受 `app_domain_rw` 最小权限角色约束），由 `defineDomainEntity` 声明，自动启用：
- **Drizzle / PostgreSQL** 强类型表定义与可重入幂等迁移；
- **SQL 下推 V3 RLS**（按 `owner_user_id` / `dept_id` / `tenant` 隔离，禁止内存全表拉取过滤）；
- **乐观锁并发控制**（`version` 整数列，更新携带 `expectedVersion`，版本冲突返回 HTTP `409 Conflict`）；
- **软删除**（`deleted_at` 时间戳，默认查询过滤已删除记录，保留审计追溯）；
- **事务型 PG Outbox**（状态变更与 Outbox 事件同一数据库事务写入，避免双写不一致）。

### 3.1 `assets`（IT 设备台账）

| 字段 | 类型 | 约束 / 说明 |
| --- | --- | --- |
| `id` | `uuid` | 主键 |
| `asset_tag` | `text` | 唯一资产编号（如 `IT-2026-0001`） |
| `name` | `text` | 设备型号/名称 |
| `category` | `text` | `laptop` \| `monitor` \| `peripheral` \| `phone` |
| `status` | `text` | `available` \| `assigned` \| `maintenance` \| `retired` |
| `dept_id` | `text` | 所属部门 ID（V3 RLS 维度） |
| `custodian_user_id` | `text` | 当前保管人 ID（可空） |
| `purchased_at` | `date` | 购入日期 |
| `warranty_until` | `date` | 保修截止日期（可空） |
| `notes` | `text` | 备注（可空） |
| `version` | `integer` | 乐观锁版本号，默认 `1` |
| `created_at` / `updated_at` / `deleted_at` | `timestamptz` | 审计与软删除时间戳 |

### 3.2 `asset_requests`（领用 / 归还工单）

| 字段 | 类型 | 约束 / 说明 |
| --- | --- | --- |
| `id` | `uuid` | 主键 |
| `request_no` | `text` | 唯一工单号（如 `REQ-2026-0001`） |
| `request_type` | `text` | `checkout`（领用）\| `return`（归还） |
| `asset_id` | `uuid` | 外键 -> `assets.id` |
| `requester_user_id` | `text` | 申请人 ID（V3 RLS 维度） |
| `dept_id` | `text` | 申请部门 ID（V3 RLS 维度） |
| `approver_user_id` | `text` | 审批人 ID（可空） |
| `status` | `text` | 简化状态机：`submitted` \| `approved` \| `fulfilled` \| `rejected` |
| `reason` | `text` | 领用/归还说明 |
| `reject_reason` | `text` | 驳回原因（仅 `rejected` 时必填） |
| `version` | `integer` | 乐观锁版本号，默认 `1` |
| `created_at` / `updated_at` / `deleted_at` | `timestamptz` | 审计与软删除时间戳 |

### 3.3 简化状态机与事务联动

```text
submitted -> approved -> fulfilled
submitted -> rejected
```

- 仅允许上述显式转移；非法转移返回 HTTP `409 Conflict` 或 `422 Unprocessable Entity`；
- `approve` / `reject` / `fulfill` 必须校验角色权限（申请人仅可提交与查看本人/本部门范围；IT 管理员可审批与履约）；
- `fulfill` 在同一 PostgreSQL 事务中原子更新：
  1. `asset_requests.status = 'fulfilled'`；
  2. `assets.status`（领用 -> `assigned` 并写入 `custodian_user_id`；归还 -> `available` 并清空 `custodian_user_id`）；
  3. 写入事务型 PG Outbox 事件（驱动站内 SSE 通知推送）。

---

## 4. Typed API、OpenAPI 与 MCP 暴露

所有业务接口均通过 `router.typedRoute` 注册在 `/api/domain/it-asset-desk/*` 下，严格经过平台认证、CSRF、V3 RBAC/RLS 与审计中间件：

| 方法与路径 | 说明 | 关键校验 |
| --- | --- | --- |
| `GET /api/domain/it-asset-desk/assets` | 查询设备台账 | V3 RLS 下推过滤，支持分类/状态/部门/关键词 |
| `POST /api/domain/it-asset-desk/assets` | 新增设备 | IT 管理员权限，`asset_tag` 唯一性 |
| `PATCH /api/domain/it-asset-desk/assets/:id` | 行内编辑设备 | `expectedVersion` 乐观锁，冲突返回 `409` |
| `DELETE /api/domain/it-asset-desk/assets/:id` | 软删除设备 | 仅 `available`/`retired` 且无未结工单 |
| `GET /api/domain/it-asset-desk/requests` | 查询领用/归还工单 | V3 RLS 下推过滤 |
| `POST /api/domain/it-asset-desk/requests` | 提交工单 | 创建时校验 `asset_id` 合法性并写入 Outbox |
| `POST /api/domain/it-asset-desk/requests/:id/transition` | 推进工单状态 | `expectedVersion` + 状态机白名单 + 同事务联动设备状态与 Outbox |

自动化契约输出：
- `/api/openapi.json` 自动包含上述路由的请求/响应 Schema、状态码与权限说明；
- 通过 `app-mcp-bridge` 自动映射只读与受控写入 MCP 工具（如 `list_assets`、`get_asset_request`、`submit_asset_request`、`transition_asset_request`），复用同一套服务端鉴权与 RLS 策略。

---

## 5. 前端界面与交互规范

严格遵循 `build-on-app-base` 与 `design-a-customer-app` Skill 规范：

- **导航与信息架构**：
  - 侧边栏一级菜单严格精简（`<= 4` 个中文字符，每项独立图标）：`设备台账`、`领用工单`；
  - **禁止**在业务域导航中重复声明 `permissions` 菜单项（统一由平台底座入口托管）；
  - 全量文案、状态标签、按钮、表头与空态支持 `zh` / `en` 双语切换。
- **台账列表页（设备台账 / 领用工单）**：
  - 使用 `DataTablePageLayout` + `InteractiveDataEngine`；
  - 客户端 `< 50ms` 即时筛选、排序、列显隐与行内编辑（编辑提交携带 `version`，遇 `409` 提示刷新并保留用户输入）；
  - 所有表格单元格遵守单行规范（`SingleLineCell` / `EntityRefCell`），禁止多行堆叠与未授权 `cellSub`。
- **工单详情页**：
  - 使用 `EntityDetailPageLayout` 展示设备引用信息、状态操作按钮组与 **活动时间线**（创建、审批、驳回、履约记录）；
  - 敏感操作（驳回、删除设备）配备明确理由输入或二次确认。
- **实时通知**：
  - 复用 `usePlatformInbox()` 订阅平台 SSE 通知铃铛；
  - 工单在 `submitted` / `approved` / `fulfilled` / `rejected` 状态流转后，由 PG Outbox 推送通知至申请人与审批人，铃铛角标实时更新且支持点击跳转详情。

---

## 6. 验收清单

| 维度 | 验收项 | 通过标准 |
| --- | --- | --- |
| 脚手架 | `pnpm run scaffold:domain` 默认生成 | `< 1,000` LOC，`oltp-starter`，零 DuckDB/Parquet 文件 |
| 边界门禁 | `pnpm run check:boundaries` | 9 项门禁全部 EXIT 0（含泄漏检查、SPI、滚动条、单行单元格、UI 分层、设计 Token、i18n、文案导航、洁净度） |
| 底座一致性 | 15 目录 base parity `diff -rq` | 与 `enterprise-app-base` 对比 `0` diff |
| 冷启动与包体积 | Vercel / API 纯 OLTP 启动 | 无 DuckDB / WASM 依赖加载，API 冷启动可独立运行 |
| 开发体验 | `pnpm run dev:all` 一键启动 | 单命令拉起 API 与 Web，默认域名可用，`Ctrl+C` 无残留孤儿进程 |
| 核心业务流 | 并发冲突与事务一致性 | 并发更新触发 `409 Conflict`；`fulfill` 原子更新工单、设备与 Outbox |
| 实时通知 | `usePlatformInbox()` SSE | 状态变更后铃铛实时收到未读提醒，刷新页面仍可查 |
| OpenAPI / MCP | 自动契约暴露 | `/api/openapi.json` 包含 7 条路由；`app-mcp-bridge` 可完成列表查询与受控状态流转 |
| 双语与规范 | `zh`/`en` 与单行表格 | 无硬编码 locale，无 AI 套话，无重复 `permissions` 导航项 |

---

## 7. 底座摩擦点与 Phase 2 优先级记录表

在 1–2 天开发过程中实时记录遇到的每一处摩擦点，完成后据此排序 Phase 2 / Phase 3 底座改造投入：

| 编号 | 阶段 | 摩擦点描述 | 影响范围 | 耗时（分钟） | 临时绕过方案 | Phase 2 建议方案 | 优先级（P0/P1/P2） |
| --- | --- | --- | --- | --- | --- | --- | --- |
| F-01 | 脚手架 | （待实测填写） | 域初始化 | — | — | — | — |
| F-02 | 数据模型 / RLS | （待实测填写） | `defineDomainEntity` / 迁移 | — | — | — | — |
| F-03 | 乐观锁 / Outbox | （待实测填写） | 并发控制 / 事务事件 | — | — | — | — |
| F-04 | Typed API / OpenAPI | （待实测填写） | `router.typedRoute` | — | — | — | — |
| F-05 | MCP Bridge | （待实测填写） | 工具暴露 / 鉴权透传 | — | — | — | — |
| F-06 | 前端数据表 / 详情页 | （待实测填写） | `DataTablePageLayout` / `InteractiveDataEngine` | — | — | — | — |
| F-07 | 实时通知 SSE | （待实测填写） | `usePlatformInbox()` | — | — | — | — |
| F-08 | 本地开发 / CI | （待实测填写） | `dev:all` / 测试 / 构建 | — | — | — | — |

---

## 8. 退出标准

试点完成后满足以下条件即可宣布 Phase 1 底座闭环验证通过：
1. 第 6 节全部 9 项验收项打勾留证；
2. 第 7 节至少完成一轮真实摩擦点复盘，所有 P0/P1 问题已回流至 `enterprise-app-base` 问题单；
3. 业务域代码中零绕过底座的安全补丁，零对共享 `src` 目录的私有分叉。
