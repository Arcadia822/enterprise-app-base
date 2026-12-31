# AI-Native 轻量 ESM 流程引擎架构方案（RFC v2）

> Status: Proposed RFC v2 (Post-Platform-Modernization)
> 数据模型契约基准：[`packages/data-model/`](../../packages/data-model/src/index.ts)
> 现有控制面与领域 Schema 基准：[`packages/platform-core/src/control-plane/schema/`](../../packages/platform-core/src/control-plane/schema/index.ts)

---

## 1. 背景与核心设计理念

企业在建设 IT 服务管理（ITSM）、采购审批、资产领用、变更发布等工单流程应用时，传统 BPMN / 低代码流程引擎通常面临三类痛点：

1. **XML / 专有 JSON DSL 对 AI 极不友好**：LLM 生成大段 BPMN XML 或嵌套 JSON 节点配置时极易产生孤立边、非法字段引用与隐式状态漂移，缺少编译期类型与静态规则反馈闭环。
2. **重型运行态基础设施**：引入独立 Java/Go 工作流编排集群会破坏 `enterprise-app-base` 的 **Zero-Docker 单节点开箱即用** 与 **PostgreSQL 单一事务真相源** 原则。
3. **业务数据与流程状态割裂**：很多工单系统把主数据（如资产、合同、客户）复制进工单表单里，导致并发审批覆盖主数据或退回重提时产生脏状态。

本方案提出 **AI-Native 轻量 ESM（Enterprise Service Management）流程引擎 v2**，核心设计理念如下：

- **Workflow-as-Constrained-TypeScript**：流程定义本身是受约束的 TypeScript 文件（而非专有 JSON/XML DSL）。字段结构与业务实体的 Schema 直接投影为 `.d.ts`（**Schema-as-Types**），安全与图结构约束编译为自定义 ESLint 规则（**Policy-as-Lint**）。AI 编码助手或低代码编译器可即时获取类型与规则诊断并自修复。
- **底座能力最大化复用**：不重复造锁、事件总线、站内信、通知或前端基础组件，全部直接挂载在已落地的 `packages/platform-core/src/locks/`、`packages/platform-core/src/events/`、`@local-bi/notifications`、`@local-bi/data-core` 与 `@local-bi/ui-kit` 之上。
- **单一数据源与事务一致性**：所有流程元数据、工单主干、审批任务与活动流水遵循 [`packages/data-model/`](../../packages/data-model/src/index.ts) 中定义的 4 对象元模型（`WorkflowDefinition`、`WorkflowWorkItem`、`WorkflowApprovalTask`、`WorkflowActivity`），与共享业务实体和 `domain_oltp.event_outbox` 在同一 PostgreSQL 事务内提交。

---

## 2. 总体分层架构

系统划分为构建态（Compiler）、Host Bridge 安全网关、可插拔运行态执行器（Executor）、事务存储与事件层，以及前端双视图工作台：

```text
+-----------------------------------------------------------------------------+
|  前端双视图工作台 (@local-bi/app-shell + @local-bi/ui-kit + @local-bi/data-core) |
|  - 业务视角：静态 CFG 流程图 (graph_json) + 运行态多轮次轨迹高亮 + 审批抽屉       |
|  - 工程视角：受控 TS 流程代码 + 实时诊断 (vtsls + ESLint 9) + 版本 Diff          |
+--------------------------------------+--------------------------------------+
                                       | HTTP / OpenAPI / Inbox SSE
+--------------------------------------v--------------------------------------+
|  构建态工具链                                                                 |
|  - Stage 3A (默认): 复用仓内 oxlint + tsc，从声明式步骤定义直接产出 graph_json      |
|  - Stage 3B (按单触发): 独立隔离包 packages/esm-compiler (ESLint 9+vtsls+ts-morph)|
+--------------------------------------+--------------------------------------+
                                       | 发布不可变 WorkflowDefinition 版本
+--------------------------------------v--------------------------------------+
|  Host Bridge 安全边界 (@local-bi/platform-core)                              |
|  - Per-run callbackToken (ticketId, workflowVersionId, runId, jti)          |
|  - 运行态强校验 allowedTables / allowedActions (纵深防御，不只依赖静态检查)     |
|  - 周期感知幂等键 ${ticketId}:${cycle}:${stepId}:${phase}                     |
|  - 外部 SaaS 调用透传 Idempotency-Key + SSRF 校验                             |
+--------------------------------------+--------------------------------------+
                                       | WorkflowExecutorProvider SPI
          +----------------------------+----------------------------+
          | Stage 3A (Git 受信任模块)                                | Stage 3B (按单触发 / 多副本)
+---------v-----------------------+                       +---------v-----------------------+
| TrustedModuleWorkflowExecutor   |                       | Isolated / Windmill Executor    |
| (直接加载 domains/<id>/workflows)|                       | (子进程/容器, QuickJS-WASM,     |
|                                 |                       |  isolated-vm 或 Windmill 池)    |
+---------+-----------------------+                       +---------+-----------------------+
          +----------------------------+----------------------------+
                                       | 统一事务提交 (withTransactionLock + expected_version)
+--------------------------------------v--------------------------------------+
|  PostgreSQL 事务与事件底座 (packages/platform-core)                           |
|  - 锁/租约: packages/platform-core/src/locks/ (postgres | file | memory)     |
|  - 事件: domain_oltp.event_outbox -> OutboxRelay -> PlatformEventBus         |
|  - 投递: Inbox API + SseHub (/api/inbox/stream) + @local-bi/notifications    |
+-----------------------------------------------------------------------------+
```

### 与已落地底座模块的映射关系（强加固 #7）

| ESM 流程引擎职责 | 复用的已落地底座模块 | 说明 |
| --- | --- | --- |
| 并发审批与实体写入互斥 | `packages/platform-core/src/locks/` (`PostgresLockManager` / `FileLockManager` / `MemoryLockManager`) | 使用 `withTransactionLock("ticket:<id>")` 与 `withTransactionLock("entity:<type>:<id>")`，并受 `DEPLOYMENT_TOPOLOGY` fail-closed 拓扑门禁保护 |
| SLA 超时扫描与定时调度 | `packages/platform-core/src/locks/` (`DistributedLeaseManager.withLease`) | 多副本环境下基于 `control.distributed_leases` 争抢租约，防止重复触发超时升级 |
| 事务型事件发布与消费幂等 | `packages/platform-core/src/events/` (`PostgresEventOutboxStore` / `OutboxRelay` / `PlatformEventBus`) | 领域工单状态变更写入 `domain_oltp.event_outbox`，通过 `control.event_consumer_dedup` 保证消费者幂等 |
| 待办审批实时推送 | `packages/platform-core/src/events/` (`InboxProjector` / `SseHub` / `GET /api/inbox/stream`) | 审批任务投影至 `control.inbox_items`，通过 SSE `Last-Event-ID` 断点续传与 PG `LISTEN platform_events` 多副本广播 |
| 外部消息触达（飞书/邮件/Webhook） | `packages/notifications` (`@local-bi/notifications`) | 统一走内置 SSRF 防护、密钥脱敏与指数退避重试，不再自建 HTTP 投递逻辑 |
| 工单列表与分析报表 | `packages/data-core` (`@local-bi/data-core`) | 工单操作视图走零 WASM `InteractiveDataEngine`；SLA 统计与漏斗分析走懒加载 `LocalOlapDataEngine` 或 `POST /api/analytics/query` |
| 数据模型契约与动态 Schema | `packages/data-model` (`@local-bi/data-model`) | 复用 4 对象流程契约与 `DynamicSchemaRegistry`（支持实时 `.d.ts` 生成与软弃用） |
| 流程审批抽屉、表格与时间线组件 | `packages/ui-kit` + `packages/app-shell` | 严格遵循 3 层 UI 边界与设计令牌静态检查 |

---

## 3. 构建态设计：Schema-as-Types 与 Policy-as-Lint

### 3.1 分阶段静态分析策略：Stage 3A 复用 `oxlint` + `tsc`，Stage 3B 按单引入 `packages/esm-compiler`

主仓已统一使用高速 `oxlint` 和 `tsc`。不要仅为提取静态流程图而在仓库内长期维护双套静态分析工具链。

- **Stage 3A（默认推进，Code-First）**：流程脚本作为 Git 评审后的 TypeScript 模块存放在 `domains/<id>/workflows/*.ts`，直接复用现有 `oxlint`、`tsc` 与单元测试。静态流程图 `graph_json` 由声明式步骤定义（`defineWorkflow` / `ctx.step.*` 注册表）在构建或注册阶段直接产出，无需引入 ESLint 9、`vtsls` 或 `ts-morph`。
- **Stage 3B（按单启动，客户自助在线编排）**：仅在出现“终端客户需在浏览器内自助编写并发布复杂流程”的明确商业订单后，再引入完全隔离的独立工作区包 `packages/esm-compiler`（ESLint 9 + `vtsls` + `ts-morph`），并保证其不污染根目录 `oxlint` 配置或拖慢主仓 `pnpm run lint:ox`。

3.2 与 3.3 节描述的 `.d.ts` 投影与 ESLint 9 规则均属于 Stage 3B 目标能力；Stage 3A 可先通过 TypeScript 类型约束与 Host Bridge 运行态白名单实现等效防越权保障。

### 3.2 Schema-as-Types：动态字段实时投影 `.d.ts`

当管理员在运行时通过 [`DynamicSchemaRegistry`](../../packages/data-model/src/dynamic-registry.ts) 新增自定义字段、修改展示名或软弃用枚举值时，编译器调用 `emitTableDts(tableId)` 生成只读 TypeScript 类型声明注入虚拟工作区：

- **字段展示名改名不破坏脚本**：字段底层绑定不可变 `fieldId` 与稳定 `key`，JSDoc 中保留展示名注释；修改展示名不会导致已发布流程脚本编译失败。
- **枚举与字段只弃用不物理删除**：`deprecateField` / `deprecateEnumOption` 将旧项标记为 `deprecated`，新写入受严格字面量联合类型约束，历史工单读取保持兼容。

### 3.3 Policy-as-Lint：可静态提取的受控 TS 子集（强加固 #6）

为了保证任意通过编译的流程脚本都能 100% 确定性地提取出可视化流程图（CFG `graph_json`），`packages/esm-compiler` 强制执行以下 ESLint 9 规则：

1. **`esm/single-flat-workflow-entry`**：每个流程模块只能导出唯一默认入口 `defineWorkflow({ id, allowedTables, allowedActions, run, onCancel })`，禁止在 `run` 中将 `ctx.step.*` 传入动态高阶函数、禁止 `eval` / `new Function` / 动态 `import()` / 非受控 `while (true)`。
2. **结构化动态循环原语 `ctx.step.forEachApproval`**：禁止手写不可静态展开的 `for`/`while` 嵌套审批调用；多级会签或动态串行审批必须使用声明式 `ctx.step.forEachApproval(stepId, resolveListExpr, options)`，使 AST 提取器能够稳定生成带循环折叠标记的图节点。
3. **无副作用纯决策约束**：所有外部写操作、数据库更新和通知必须通过 `ctx.step.*` / `ctx.db.*` / `ctx.notify.*` 发起，禁止直接访问 `fetch`、`process`、`fs` 或全局可变状态。
4. **表与动作静态白名单预检**：ESLint 静态核对 `ctx.db.*` 目标表是否在 `allowedTables` 声明范围内，提前在编辑态拦截越权代码（运行态由 Host Bridge 二次强制拦截）。

### 3.4 修正后的两阶段资源预留与并发控制流程示例（强加固 #2、#3、#6）

下面示例展示了一个完整的 IT 资产领用流程，体现了：
- **两阶段资源预留（`RESERVED`）** 与审批后条件更新（`withTransactionLock` + `expectedVersion`），杜绝两张工单同时抢占同一台设备；
- **周期感知幂等键**（通过 `ctx.cycle` 自动拼接 `${ticketId}:${cycle}:${stepId}:${phase}`），支持驳回退回申请人修改后重新提交；
- **`onCancel` Saga 补偿钩子**，在审批拒绝、撤单或超时取消时原子释放已预留资源。

```typescript
import { defineWorkflow } from '@local-bi/esm-sdk';
import type { ItAssetRecord, AssetCheckoutForm } from './.generated/schema.d.ts';

export default defineWorkflow<AssetCheckoutForm>({
  id: 'it_asset_checkout',
  allowedTables: ['domain_it.assets'],
  allowedActions: ['asset.reserve', 'asset.assign', 'asset.release'],

  async run(ctx) {
    // 阶段 1：在共享实体锁 + 乐观锁保护下，将资产原子预留为 RESERVED
    const reservation = await ctx.step.run('reserve_asset', async () => {
      return ctx.db.withEntityLock<ItAssetRecord>('asset', ctx.form.asset_id, async (tx, current) => {
        if (current.status !== 'AVAILABLE') {
          throw new Error(`ASSET_UNAVAILABLE:${current.status}`);
        }
        return tx.conditionalUpdate('domain_it.assets', current.id, {
          expectedVersion: current.version,
          patch: {
            status: 'RESERVED',
            reserved_by_ticket_id: ctx.ticketId,
            reserved_cycle: ctx.cycle,
          },
          auditAction: 'asset.reserve',
        });
      });
    });

    // 阶段 2：动态解析直属主管或审批组，挂起等待人工审批
    const approval = await ctx.step.forEachApproval(
      'manager_and_it_review',
      {
        mode: 'sequential',
        targets: ['manager:requester', 'group:it_asset_admins'],
        slaHours: 24,
        onTimeout: 'escalate',
      },
      {
        summary: `领用资产 ${reservation.asset_tag}（第 ${ctx.cycle} 轮）`,
      },
    );

    if (approval.outcome === 'returned') {
      // 退回申请人修改：释放本轮预留，工单进入 returned，重提时 cycle + 1
      await ctx.step.run('release_on_return', async () => {
        await ctx.db.withEntityLock<ItAssetRecord>('asset', ctx.form.asset_id, async (tx, current) => {
          if (current.reserved_by_ticket_id === ctx.ticketId) {
            await tx.conditionalUpdate('domain_it.assets', current.id, {
              expectedVersion: current.version,
              patch: { status: 'AVAILABLE', reserved_by_ticket_id: null },
              auditAction: 'asset.release',
            });
          }
        });
      });
      return ctx.returnToRequester({ reason: approval.comment });
    }

    if (approval.outcome === 'rejected') {
      return ctx.reject({ reason: approval.comment });
    }

    // 阶段 3：审批通过后再次在实体锁 + 乐观锁下校验归属并完成正式领用
    await ctx.step.run('commit_assign', async () => {
      await ctx.db.withEntityLock<ItAssetRecord>('asset', ctx.form.asset_id, async (tx, current) => {
        if (current.status !== 'RESERVED' || current.reserved_by_ticket_id !== ctx.ticketId) {
          throw new Error('RESERVATION_LOST');
        }
        await tx.conditionalUpdate('domain_it.assets', current.id, {
          expectedVersion: current.version,
          patch: {
            status: 'ASSIGNED',
            holder_principal_id: ctx.requesterPrincipalId,
            reserved_by_ticket_id: null,
          },
          auditAction: 'asset.assign',
        });
      });
    });

    await ctx.step.notify('notify_requester', {
      recipientPrincipalIds: [ctx.requesterPrincipalId],
      channel: 'feishu',
      idempotencyKey: `${ctx.ticketId}:${ctx.cycle}:notify_requester:send`,
      title: `资产 ${reservation.asset_tag} 领用已批准`,
    });

    return ctx.complete();
  },

  // Saga 补偿钩子：工单被撤回、拒绝或强行终止时释放预留资产
  async onCancel(ctx) {
    await ctx.step.run('compensate_release_asset', async () => {
      await ctx.db.withEntityLock<ItAssetRecord>('asset', ctx.form.asset_id, async (tx, current) => {
        if (current.status === 'RESERVED' && current.reserved_by_ticket_id === ctx.ticketId) {
          await tx.conditionalUpdate('domain_it.assets', current.id, {
            expectedVersion: current.version,
            patch: { status: 'AVAILABLE', reserved_by_ticket_id: null },
            auditAction: 'asset.release',
          });
        }
      });
    });
  },
});
```

---

## 4. 运行态设计：可插拔执行器与现有 PG 接通方案

### 4.1 可插拔 `WorkflowExecutorProvider` SPI（强加固 #1）

运行态通过 `WorkflowExecutorProvider` 抽象执行引擎，严格区分受信任的 Git 代码与不可信的租户动态脚本：

> **安全红线**：不要依赖 `node:vm` 实现安全隔离。Node.js 官方明确说明 `node:vm` 不具备安全沙箱能力，不可执行不可信代码。

| 阶段 / Provider ID | `topologyScope` | 适用场景 | 执行机制 |
| --- | --- | --- | --- |
| Stage 3A `trusted-local` | `single-process` 或 `multi-node` | Git 评审发布的受信任流程模块（`domains/<id>/workflows/*.ts`） | 直接作为普通 TypeScript 编译产物加载执行，复用 `tsc`、单测、代码评审与 Git 发布流程，无 `node:vm` 伪沙箱 |
| Stage 3B `isolated-sandbox`（按需） | `multi-node` | 客户在线自助提交的不可信动态脚本 | 必须运行在独立子进程/容器、`QuickJS-WASM` 或 `isolated-vm` 强隔离边界内 |
| Stage 3B `windmill`（按需） | `multi-node` | 需要长周期 Suspend/Resume 与在线编排 Worker 池的商业订单 | 复用 Windmill Worker 池执行隔离脚本，通过签名回调与 Host Bridge 通信 |

与 `LockProviderRegistry` 一致，多副本部署（`DEPLOYMENT_TOPOLOGY=multi-replica`）下任何依赖本地进程内存态的调度状态必须 fail-closed 拒绝启动，统一使用 PostgreSQL 持久化与 `control.distributed_leases`。

### 4.2 周期感知幂等键（强加固 #2）

人工审批工单天然存在**退回修改 → 重新提交（Return & Resubmit）**的环路。若仅使用 `${ticketId}:${stepId}` 作为步骤去重键，第二轮重新提交时会误命中第一轮的缓存结果，直接跳过审批或重复执行旧副作用。

本方案将工单的 `cycle`（初始为 `1`，每次退回重提递增）纳入全部步骤缓存与活动流水主键：

```text
idempotencyKey = `${ticketId}:${cycle}:${stepId}:${phase}`
```

其中 `phase` 区分 `enter`、`commit`、`send`、`compensate` 等子阶段。重入同一轮次的同一阶段严格幂等返回缓存结果；进入新一轮 `cycle + 1` 后天然开启全新执行上下文，并在 `workflow.activities` 中保留完整多轮次审计记录。

### 4.3 Host Bridge 纵深防御（强加固 #4）

静态 ESLint 规则只是第一道防线，运行态所有副作用均须经由 Host Bridge 网关，执行三层纵深防御：

1. **Per-run `callbackToken`**：每次发起或恢复执行时，平台签发短生命周期一次性令牌，载荷绑定 `{ ticketId, workflowVersionId, runId, cycle, jti }`。工单取消、退回或发起新 `runId` 时立即将旧 `jti` 加入撤销表，防止延迟回调污染新状态。
2. **运行态二次白名单强校验**：Host Bridge 根据已发布的 `WorkflowDefinition.allowedTables` 与 `allowedActions` 校验每一次 `ctx.db.*` 与 `ctx.action.*` 调用，禁止越权访问未声明的表或动作，且仅使用最小权限角色 `app_domain_rw`。
3. **外部 SaaS 幂等透传**：调用第三方系统（飞书审批、ERP、邮件网关等）时，Host Bridge 自动生成并透传 HTTP Header `Idempotency-Key: ${ticketId}:${cycle}:${stepId}:send`，并复用 `@local-bi/notifications` 的 SSRF 域名解析防护与响应体大小上限控制。

### 4.4 单事务接通现有 PostgreSQL 底座

任何修改共享实体的流程步骤，都在 Host Bridge 内部合并为单个 PostgreSQL 事务执行：

1. 获取事务级咨询锁 `withTransactionLock("entity:<type>:<id>")`（复用 `PostgresLockManager`）。
2. 校验主实体 `expected_version`，以条件更新写入新状态并递增 `version`；冲突则返回 `409 CONFLICT`。
3. 同一事务内更新 `workflow.work_items`、追加 `workflow.activities`（含 `field_diffs` 与周期感知 `idempotency_key`），并写入 `domain_oltp.event_outbox`。
4. 事务提交后，由现有 `OutboxRelay` → `PlatformEventBus` 异步投影至 `control.inbox_items`、推送 `SseHub` 并触发 `@local-bi/notifications`。

---

## 5. 组织架构与人员动态流转设计

### 5.1 解耦的 `directory.*` 模型与 Zero-HRIS 降级（强加固 #5）

身份认证主体（`auth.principals`）与组织人员目录（`directory.*`）严格解耦，详细接口契约定义见 [`packages/data-model/src/identity-directory.ts`](../../packages/data-model/src/identity-directory.ts)：

- 核心表结构规划：`directory.persons`、`directory.org_units`、`directory.person_org_memberships`、`directory.groups`、`directory.oncall_schedules`。
- `AuthPrincipal.personId` 允许为 `null`：当客户未接入 HRIS 或关闭组织同步（`DirectorySyncMode = 'disabled'`）时，系统无需空转组织同步即可正常运行工单流程。
- **`RoleResolver` Zero-HRIS 降级策略**：
  - 支持多类解析表达式：`manager:requester`、`org_leader:requester`、`oncall:<scheduleKey>`、`role:<roleKey>`、`group:<groupKey>`、`field:<formFieldKey>`。
  - 当 `directorySync === 'disabled'` 或 `personId === null` 时，`RoleResolver` 对 `role:*`、`group:*`、`field:*` 正常解析至 `principalId`；对依赖汇报线的 `manager:*` / `org_leader:*` 触发显式配置的兜底策略（如回退至 `group:default_approvers` 或转交人工分派队列），绝不静默跳过审批。

### 5.2 并发审批点击与 SLA 超时升级防竞态（强加固 #5）

人工点击"通过/驳回"与后台 SLA 超时扫描 Cron 可能在同一毫秒操作同一张工单。防护机制如下：

1. **统一工单事务锁**：审批提交接口与 SLA 超时升级处理器在写库前均必须获取 `withTransactionLock("ticket:<workItemId>")`（复用 `packages/platform-core/src/locks/`）。
2. **条件状态机校验**：在锁内查询 `workflow.approval_tasks` 与 `workflow.work_items`，仅当任务仍为 `decision = 'pending'` 且 `cycle` 匹配当前轮次时才允许落库；后到达的操作看到任务已非 `pending` 时返回幂等/已处理状态，避免既被通过又被超时升级的双重分叉。
3. **多副本扫描防重复**：SLA 扫描器通过 `DistributedLeaseManager.withLease("workflow:sla-scanner", ...)` 争抢 `control.distributed_leases` 租约，确保多副本集群同一窗口只有一个节点触发扫描。

---

## 6. 前端双视图可视化方案

### 6.1 编译态静态图与运行态多轮次轨迹分离（强加固 #6）

为了避免退回重提导致的环路把流程图画乱，前端明确分离两份数据：

- **编译态静态 CFG（`WorkflowDefinition.graphJson`）**：在 Stage 3A 中直接由 `defineWorkflow` 的声明式步骤定义导出，在 Stage 3B 中也可由 `packages/esm-compiler` 从受控 AST 确定性提取。该图只描述节点拓扑、条件分支与 `forEachApproval` 循环块，版本发布后不可变。
- **运行态多轮次执行轨迹（`WorkflowActivity[]` 按 `cycle` 分组）**：工单详情页提供轮次选择器（如「第 1 轮（已退回）」/「第 2 轮（进行中）」），选中某一轮次时，将对应 `cycle` 的节点状态（已完成、进行中、已驳回、已补偿）叠加高亮到静态 CFG 上，并在侧栏展示该轮次的精确 `fieldDiffs` 时间线。

### 6.2 业务视角与工程视角双视图

- **业务视角（面向业务管理员与审批人）**：基于 `@local-bi/app-shell/layouts` 与 `@local-bi/ui-kit` 渲染工单队列、只读/高亮流程图、审批动作条与历史字段对比；所有列表与审批操作严格走 `@local-bi/data-core` 的 `InteractiveDataEngine` 与 `/api/inbox/stream` SSE 增量刷新。
- **工程视角（Stage 3A 为本地 IDE + Git，Stage 3B 按单提供在线编辑器）**：Stage 3A 流程开发者与 AI 助手直接在仓库内编写 `domains/<id>/workflows/*.ts`，复用 `oxlint`、`tsc` 与单元测试回放。进入 Stage 3B 后，再内嵌受控 TypeScript 编辑器连接 `packages/esm-compiler`，实时返回 `vtsls` 类型错误、ESLint 9 策略错误与 `graph_json` 预览。

---

## 7. 落地路线：Stage 3A 先行与 Stage 3B 按单启动

### Stage 3A 最小可行 POC（Zero-Docker 验证）

| 阶段 | 目标与交付物 | 验收标准 |
| --- | --- | --- |
| **Day 1：声明式 SDK 与 `graph_json`** | 定义 `defineWorkflow` 运行时 SDK 与 `domains/<id>/workflows/*.ts` 示例，直接从声明式步骤产出静态 `graph_json`，复用现有 `oxlint` + `tsc` | 资产领用示例通过 `oxlint`、`tsc` 并输出合法 `graph_json`；未安装 ESLint 9、`vtsls` 或 `ts-morph` |
| **Day 2：运行态与 Host Bridge** | 实现 `trusted-local` 受信任模块执行器、per-run `callbackToken` 校验、周期感知幂等键及 `withTransactionLock` 并发测试 | 单测验证两张工单并发抢占同一资产仅 1 张成功，退回重提 `cycle = 2` 不命中旧缓存，取消触发 `onCancel` 释放资源 |
| **Day 3：Inbox 投影与审批联调** | 接通 `domain_oltp.event_outbox` → `PlatformEventBus` → `Inbox` SSE，前端渲染静态 CFG + 轮次轨迹高亮与审批抽屉 | Zero-Docker 模式下完整跑通「提交 → 审批挂起 → 退回修改 → 第 2 轮重提 → 审批通过 → 资产状态变更为 `ASSIGNED`」闭环 |

### 后续演进规划

1. **Stage 3A（Roadmap Phase 3）**：补齐 `workflow.*` 4 对象表 PostgreSQL 迁移与存储层，落地 `withEntityLock`、Zero-HRIS 审批解析降级、SLA 租约扫描、SoD（申请人不可自批）与节点级 FLS 字段可写白名单。
2. **Stage 3B（Roadmap Phase 4，按明确商业单启动）**：仅当客户合同要求在线自助编排流程时，再引入隔离包 `packages/esm-compiler`（ESLint 9 + `vtsls` + `ts-morph`）、强隔离租户脚本执行器（独立子进程/容器、`QuickJS-WASM` 或 `isolated-vm`）与 `WindmillWorkflowExecutor`。
