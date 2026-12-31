# Enterprise App Base — Next-Phase Architecture Roadmap

> 架构演进规划（Deferred Capabilities Roadmap）
> Status: Planned (Post-Platform-Modernization)
> 数据模型契约基准：[`packages/data-model/`](../../packages/data-model/src/index.ts)
> 现有控制面与领域 Schema 基准：[`packages/platform-core/src/control-plane/schema/`](../../packages/platform-core/src/control-plane/schema/index.ts)

本文档整理在当前底座现代化阶段（多引擎 `@local-bi/data-core`、独立 `locks` 拓扑门禁、双库事务型 Outbox + Event Bus + Inbox SSE、`@local-bi/notifications`、`dlt` 格式中立 ETL 与 `@local-bi/data-model` 契约包）落地之后，明确延后至下一阶段实施的 **6 条演进轨道**，避免范围蔓延并保持清晰的技术契约边界。

---

## 1. Enterprise Data Model Evolution（通用企业数据模型演进）

数据模型契约与运行时动态 Schema 注册表已先期沉淀在 [`packages/data-model/`](../../packages/data-model/src/index.ts)，现有已落地的 35 张 PostgreSQL 控制面与领域表定义位于 [`packages/platform-core/src/control-plane/schema/`](../../packages/platform-core/src/control-plane/schema/index.ts)。下一阶段将按增量迁移方式逐步补齐规划中的 Schema：

- **身份与组织目录彻底解耦（`auth.*` ≠ `directory.*`）**
  - 落地 `auth.principals`（携带可空 `person_id`）与独立的 `directory.persons`、`directory.org_units`、`directory.person_org_memberships`、`directory.groups`、`directory.oncall_schedules`，完整支持「底座全具备、按需装配」四支柱能力矩阵（Identity / Directory Sync / Roles & Groups / Authz PDP）。
- **共享协作与实体注册表（`core.*`）**
  - 落地 `core.workspaces`、`core.entity_registry`、`core.entity_links`（含历史快照 `snapshot_json`）、`core.comments`、`core.attachments` 与 `core.entity_sequences`，确保跨流程共享业务主数据以独立关系表作为唯一真相源。
- **持久化动态 Schema 存储**
  - 将 `packages/data-model/src/dynamic-registry.ts` 中的内存级 `DynamicSchemaRegistry` 接入 PostgreSQL 持久化与版本历史审计，支撑下文多维表格与插件热加载两条轨道。

---

## 2. Bitable Write & Bidirectional Sync（多维表格写入与双向同步）

当前底座已具备格式中立 `dlt` 只读拉取、可选 `feishu-bitable` 连接器与多引擎查询能力；下一阶段补齐在线编辑与双向同步闭环：

- **Editable Grid & Cell-Level Concurrency（可编辑表格与单元格并发控制）**
  - 基于乐观锁（`expectedVersion`）与批量写入事务接口（`batchWrite` + `idempotencyKey`）防止并发覆盖；前端提供虚拟滚动可编辑网格原语（内联编辑、剪贴板粘贴、撤销/重做栈与冲突提示）。
- **Live Dynamic Table & Field Builder（运行时动态建表与字段演进）**
  - 基于 `@local-bi/data-model` 的 `DynamicSchemaRegistry`，支持在线建表、增删改字段（不可变 `fieldId` 抵抗展示名修改、软弃用不删历史键）、实时编译 Zod 校验器并投影 `.d.ts`。
- **Formula / Relation / Rollup Engine（公式、关联与汇总计算引擎）**
  - 确定性安全表达式求值器（禁止任意 `eval`），支持跨表关联（Relation）与增量重算汇总（Rollup）。
- **Bidirectional TypeScript Feishu Bitable Sync（TS 双向飞书多维表格同步）**
  - 基于 `domain_oltp.event_outbox` 与增量游标实现双向同步，内置冲突解决策略（LWW / 字段级合并 / 死信队列）与速率退避。
- **Object Storage Presigned URLs & `deleteObject`**
  - 扩展 `ObjectStorageAdapter` SPI，补齐 `getPresignedUploadUrl`、`getPresignedDownloadUrl` 与 `deleteObject`，为附件直传与生命周期清理提供支撑。

---

## 3. AI-Native Lightweight ESM Workflow Engine & Ticketing（AI 原生轻量 ESM 流程引擎与工单体系）

完整架构设计见专题 RFC：[**AI-Native 轻量 ESM 流程引擎架构方案（RFC v2）**](./esm-workflow-engine-rfc.md)。核心落地内容包括：

- **独立编译器包 `packages/esm-compiler`**：隔离 ESLint 9 + `vtsls` + `ts-morph`，基于 `DynamicSchemaRegistry.emitTableDts()` 实现 Schema-as-Types、Policy-as-Lint（`esm/single-flat-workflow-entry`、`ctx.step.forEachApproval`）与静态 CFG（`graph_json`）提取。
- **可插拔执行器与安全网桥**：落地 `WorkflowExecutorProvider`（Zero-Docker `local-vm` + 生产多副本 `windmill`）、per-run `callbackToken`、运行态 `allowedTables` / `allowedActions` 强校验、周期感知幂等键 `${ticketId}:${cycle}:${stepId}:${phase}` 与 `onCancel` Saga 补偿。
- **4 对象工单持久化与状态感知授权**：落地 `workflow.*` 迁移（契约见 [`packages/data-model/src/workflow.ts`](../../packages/data-model/src/workflow.ts)）、两阶段资源预留与 `withTransactionLock` 防竞态，并扩展 V3 PDP / Cerbos 支持 ReBAC、职责分离（SoD）与字段级写入安全（FLS）。

---

## 4. Service Accounts & Scoped API Keys（服务账号与细粒度 API Key）

配合已在 `db/migrations/0013_platform_events_and_leases.sql` 中扩展的 `'SERVICE_ACCOUNT'` 与 `'AUTOMATION'` 审计通道：

- **Non-Human Identity Lifecycle（非人类身份生命周期）**
  - 支持创建域级/平台级 `service_account` 主体（`AuthPrincipal.kind = 'service_account'`，`personId = null`），绑定最小权限角色与明确过期时间，支持密钥双活轮换（Key Rotation）与一键吊销。
- **Scoped API Keys & Rate Limiting（作用域限定密钥与限流）**
  - 前缀标识 + 高熵随机密钥（仅存不可逆哈希，创建时展示一次），支持按 Scope（如 `events:write`、`analytics:read`、`domain:orders:create`）、IP 白名单与令牌桶限流。
- **Unified Audit Attribution（统一审计归因）**
  - 所有服务账号与自动化任务请求自动写入 `SERVICE_ACCOUNT` / `AUTOMATION` 审计通道并关联 `actorUserId = sa:<id>`。

---

## 5. Multi-Domain Hosting & Multi-Tenancy（单集群多域托管与多租户隔离）

- **Multi-Domain API Hosting（单实例多业务域托管）**
  - 支持单个 `apps/api` 实例同时挂载多个 `ApiDomainExtension`（按 `/api/domains/:domainId/*` 与 Host/Header 路由分流），并统一聚合各自 OpenAPI 3.1 文档与 MCP 工具命名空间。
- **Tenant Isolation & Quotas（租户级隔离与配额治理）**
  - 引入租户级 `tenant_id` 数据隔离策略（PostgreSQL RLS / 分区键、独立密钥信封加密与租户配额治理），支持 SaaS 与集团多子公司部署形态。

---

## 6. ZIP Plugin Hot-Loading（ZIP 插件热加载与多副本同步）

面向运行时免重启扩展与动态发布场景，结合 `@local-bi/data-model` 的插件 Schema 注册与软停用能力（`registerPluginSchema` / `deactivatePluginSchemas`）：

- **Import Map & Sandboxed Module Resolution（浏览器 Import Map 与受控模块解析）**
  - 通过标准浏览器 Import Map 向动态加载的前端插件暴露固定版本的 `@local-bi/ui-kit`、`@local-bi/app-shell`、`@local-bi/contracts` 与 React 运行时，避免重复打包与全局污染。
- **Ed25519 Cryptographic Signature Verification（Ed25519 制品签名验签）**
  - 所有插件 ZIP 包及 manifest 清单必须附带离线私钥签发的 Ed25519 签名与 SHA-256 摘要，加载前由平台 fail-closed 验签，拒绝未签名或被篡改的插件包。
- **Object Storage Release Pointer（对象存储不可变发布指针）**
  - 复用 `ObjectStorageAdapter` 与不可变版本指针（`promote` / `rollback` / 历史审计表），实现插件版本原子切换与秒级回滚；卸载或回滚时仅软停用插件 Schema，严禁删除历史业务数据。
- **Event Bus Multi-Replica Sync（基于 Event Bus 的多副本热同步）**
  - 插件发布/回滚通过 `control.event_outbox` + `PlatformEventBus`（及 PG `NOTIFY platform_events`）广播至所有 API 副本，触发路由表、动态 Schema 注册表、权限目录与前端 Import Map 清单的一致性热刷新。

---

## Phase Sequencing Summary

| Phase | Track Scope | Prerequisite from Current Delivery |
| :--- | :--- | :--- |
| **Phase N+1** | Track 1 (`auth.principals` / `directory.*` / `core.*`) + Track 4 (Service Accounts & Scoped API Keys) | [`packages/data-model/`](../../packages/data-model/src/index.ts), `SERVICE_ACCOUNT` / `AUTOMATION` audit channels, `packages/platform-core/src/locks/` |
| **Phase N+2** | Track 2 (Bitable Write, Persistent `DynamicSchemaRegistry`, Formula/Rollup, Presigned Object Storage) | `DynamicSchemaRegistry` contract, `domain_oltp.event_outbox`, OpenAPI unified domain `typedRoute` |
| **Phase N+3** | Track 3 ([ESM Workflow Engine RFC v2](./esm-workflow-engine-rfc.md), `packages/esm-compiler`, Ticketing, ReBAC / SoD / FLS) | `PlatformEventBus`, `Inbox` + `SseHub`, `WORKFLOW` audit channel, `@local-bi/notifications`, `locks/` |
| **Phase N+4** | Track 5 (Multi-Domain Hosting & Multi-Tenancy RLS) + Track 6 (ZIP Plugin Hot-Loading) | Domain-scoped outbox, `control.distributed_leases`, `PlatformEventBus`, `DynamicSchemaRegistry` plugin lifecycle |
