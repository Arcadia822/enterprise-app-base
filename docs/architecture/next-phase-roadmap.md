# Enterprise App Base — Next-Phase Architecture Roadmap

> 架构演进规划（Deferred Capabilities Roadmap）
> Status: Planned (Post-Event-Bus / Outbox / Inbox SSE Foundation)

本文档记录在当前底座演进（多副本分布式租约、审计通道扩展、OpenAPI 领域路由统一、Event In/Out 事务型 Outbox + Event Bus + Inbox SSE）落地之后，明确延后至下一阶段实施的四大能力域，避免范围蔓延同时保持清晰的技术契约边界。

---

## 1. (B) Bitable 写入与双向同步能力（Bitable Write & Bidirectional Sync）

当前底座已具备只读多维表格拉取与 DuckDB/Lakehouse 分析能力；下一阶段将补齐完整的在线编辑与双向同步闭环：

- **Editable Grid & Cell-Level Concurrency（可编辑表格与单元格并发控制）**
  - 基于乐观锁（`expectedVersion` / 行级或单元格级版本号）与批量写入事务接口（`batchWrite` + `idempotencyKey`），防止多用户并发覆盖。
  - 前端提供虚拟滚动可编辑网格原语（支持内联编辑、剪贴板粘贴、撤销/重做栈与冲突提示）。
- **Dynamic Schema Registry（动态元数据 Schema 注册中心）**
  - 在 `domain_oltp` / `control` 之间建立清晰边界的动态字段类型注册表（单选/多选/人员/日期/附件/超链接/公式），支持在线增删改列并自动生成校验器与审计事件。
- **Formula / Relation / Rollup Engine（公式、关联与汇总计算引擎）**
  - 确定性安全表达式求值器（禁止任意 `eval`），支持跨表关联（Relation）与增量重算汇总（Rollup）。
- **Bidirectional TypeScript Feishu Bitable Sync（TS 双向飞书多维表格同步）**
  - 基于 `domain_oltp.event_outbox` 与增量拉取游标实现双向同步，内置冲突解决策略（LWW / 字段级合并 / 死信队列）与速率限制退避。
- **Object Storage Presigned URLs & `deleteObject`（对象存储预签名上传与删除）**
  - 扩展 `ObjectStorageAdapter` SPI，补齐 `getPresignedUploadUrl`、`getPresignedDownloadUrl` 与 `deleteObject`，为附件字段与导出归档提供直传与生命周期清理能力。

---

## 2. (C) 轻量服务端工作流引擎、工单原语与状态感知授权（Workflow Engine, Ticketing & State-Aware Authz）

基于本阶段落地的 `control.event_outbox`、`PlatformEventBus`、`Inbox` 与 `WORKFLOW` 审计通道，下一阶段将构建业务流程自动化层：

- **Lightweight Server Workflow Engine（轻量服务端工作流引擎）**
  - 声明式状态机 / DAG 定义与持久化实例表（`workflow_definitions`、`workflow_instances`、`workflow_step_runs`、`workflow_approvals`）。
  - 支持事件触发（由 `PlatformEventBus` 驱动）、人工审批节点（投影至 `Inbox` + 飞书交互卡片）、条件分支、定时器超时升级与失败补偿重试。
- **Visual DAG Designer & Execution Viewer（可视化 DAG 设计器与执行视图）**
  - 面向业务管理员的低代码画布：节点编排、表单字段映射、运行态节点高亮与审计回放。
- **Ticketing Primitives（通用工单与任务原语）**
  - 标准化单据生命周期（草稿 → 待审批 → 处理中 → 已完成 / 已驳回 / 已关闭）、SLA 计时器、评论与转派，复用于采购、报销、变更审批等企业业务域。
- **ReBAC / State-Aware Authorization, SoD & FLS（关系型/状态感知鉴权、职责分离与字段级安全）**
  - 扩展 PDP/Cerbos 策略输入：引入资源归属关系（创建人/当前审批人/部门主管）、单据当前状态（如“已归档不可编辑”）、职责分离（SoD：申请人不可审批本人单据）以及写入场景的字段级权限控制（FLS：按角色/状态限制可写字段集合）。

---

## 3. (SA) 服务账号与细粒度 API Key（Service Accounts & Scoped API Keys）

配合本阶段在 `auth.auth_perm_audit_log` 中新增的 `'SERVICE_ACCOUNT'` 与 `'AUTOMATION'` 审计通道：

- **Non-Human Identity Lifecycle（非人类身份生命周期）**
  - 支持创建域级/平台级 `service_account` 实体，绑定最小权限角色与明确过期时间，支持密钥双活轮换（Key Rotation）与一键吊销。
- **Scoped API Keys & Rate Limiting（作用域限定密钥与限流）**
  - 前缀标识 + 高熵随机密钥（仅存不可逆哈希，创建时展示一次），支持按 Scope（如 `events:write`, `analytics:read`, `domain:orders:create`）、IP 白名单与令牌桶限流。
- **Unified Audit Attribution（统一审计归因）**
  - 所有服务账号与自动化任务请求自动写入 `SERVICE_ACCOUNT` / `AUTOMATION` 审计通道并关联 `actorUserId = sa:<id>`。

---

## 4. 组织架构模型扩展与多域托管 / 多租户（Org Model Extensions & Multi-Domain / Multi-Tenancy）

- **Organization Model Extensions（组织模型增强）**
  - 在 `auth.org_user` 扩展直属上级 `manager_user_id`（支持向上逐级审批链解析）。
  - 新增静态/动态审批组（Approval Groups / Functional Roles），解耦组织汇报线与业务审批组（如财务复核组、法务评审组）。
- **Multi-Domain Hosting & Multi-Tenancy（单集群多业务域托管与多租户隔离）**
  - 支持单个 API 实例挂载多个 `ApiDomainExtension`（按 `/api/domains/:domainId/*` 与 Host/Header 路由分流），并统一聚合各自 OpenAPI 文档。
  - 引入租户级 `tenant_id` 数据隔离策略（PostgreSQL RLS / 分区键、独立密钥信封加密与租户配额治理），支持 SaaS 与集团多子公司部署形态。

---

## 5. (P) ZIP 插件热加载与多副本同步（ZIP Plugin Hot-Loading）

面向运行时免重启扩展与多域动态发布场景，后续将引入受控、可验证的 ZIP 插件热加载机制：

- **Import Map & Sandboxed Module Resolution（浏览器 Import Map 与受控模块解析）**
  - 通过标准浏览器 Import Map 向动态加载的前端插件暴露固定版本的 `@local-bi/ui-kit`、`@local-bi/app-shell`、`@local-bi/contracts` 与 React 运行时，避免重复打包与全局污染。
- **Ed25519 Cryptographic Signature Verification（Ed25519 制品签名验签）**
  - 所有插件 ZIP 包及 manifest 清单必须附带离线私钥签发的 Ed25519 签名与 SHA-256 摘要，加载前由平台 fail-closed 验签，拒绝未签名或被篡改的插件包。
- **Object Storage Release Pointer（对象存储不可变发布指针）**
  - 复用 `ObjectStorageAdapter` 与不可变版本指针（`promote` / `rollback` / 历史审计表），实现插件版本原子切换与秒级回滚。
- **Event Bus Multi-Replica Sync（基于 Event Bus 的多副本热同步）**
  - 插件发布/回滚通过 `control.event_outbox` + `PlatformEventBus`（及 PG `NOTIFY platform_events`）广播至所有 API 副本，触发路由表、权限目录与前端 Import Map 清单的一致性热刷新。

---

## Phase Sequencing Summary

| Phase | Scope | Prerequisite from Current Delivery |
| :--- | :--- | :--- |
| **Phase N+1** | (SA) Service Accounts + Org `manager_user_id` / Approval Groups | `SERVICE_ACCOUNT` / `AUTOMATION` audit channels, pluggable `DistributedLeaseManager` |
| **Phase N+2** | (B) Bitable Write, Dynamic Schema, Formula/Rollup, Presigned Object Storage | `domain_oltp.event_outbox`, OpenAPI unified domain `typedRoute` |
| **Phase N+3** | (C) Workflow Engine, Visual DAG, Ticketing, ReBAC / SoD / FLS | `PlatformEventBus`, `Inbox` + SSE Hub, `WORKFLOW` audit channel, Event In/Out |
| **Phase N+4** | Multi-Domain Hosting, Multi-Tenancy (RLS) & (P) ZIP Plugin Hot-Loading | Domain-scoped outbox, `control.distributed_leases`, `PlatformEventBus`, Release Pointer SPI |
