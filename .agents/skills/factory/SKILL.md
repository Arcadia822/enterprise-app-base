---
name: factory
description: Use for explicitly requested Factory IO work through /factory, including finite tasks, issue IDs, URLs, task collections, continuous ticket/log/alert duties, progress queries, and continuation or control requests. Not for unrelated conversation.
disable-model-invocation: true
icon: factory
color: cyan
---

# Factory IO

把任务与职责分诊并推进到交付，返回真实运行地址与交付证据。`/factory` 是统一入口，先判定属于三类内部动作中的哪一类，再决定按普通即时任务还是持续职责执行。

## 输入与路由

```text
/factory [--project <项目检出路径>] <自然语言目标、issue、URL 或任务集合>
/factory [--project <项目检出路径>] <持续职责：长期值守、持续处理队列、指定 service>
/factory 查看 <任务或职责> 的进度
/factory 继续 <任务或职责>，补充要求或批准内容
/factory help
```

`--project` 是交给 Agent 的项目选择参数，不是新的 shell 命令。
- **显式 help**：恒只读，只返回用法说明与项目现状（`context`、`status`），不建单、不启动运行。
- **无参数输入**：先结合当前有效会话上下文判断。若上下文中已有明确在途任务、接续要求或持续职责，按该上下文意图推进；若无明确任务与上下文，恒只读，只显示用法与项目现状，不创建任务或启动运行。
- 普通对话不自动进入本流程。
- **新会话先 assign、登记、引导并全量对账**：新开的持久会话第一步调用该项目下的项目级 `assign-<role>`（`<repo>/.agents/skills/assign-<role>/`，涵盖内置 `luna`/`hornet`/`watcher` 与项目在 `.factory/agents/persistent/` 定义的持久角色；同时 `.agents/agents/operator.md` 仍保留 Tier-3 共享子代理），依次运行 `onboarding enroll`、`onboarding bootstrap` 与 `onboarding reconcile --identity <role> --apply --json`，核对 `orders`（`.factory/standing-orders.md` 基线 + `.factory-state/local-orders.md` 本地覆盖及冲突）、`watchers_health`、`amg_tasks` / `runs.in_flight` 与 `reconcile_preview.unmanaged`（处于 `external-bot` 且绑定外部飞书通道的角色接回还须按时间戳回扫近期飞书入站事件，勿仅看 `unread_count == 0`）；读完前不派发、不接单、不声称在岗（[references/rules.md](references/rules.md) 第 24 条）。这份包同时给出本会话的 `bot.mode`：`native-bot` 在宿主自己的对话面回复、不额外走外部 IM；`assistant` 面向自带人机 IM 的三方宿主（如 `hermes` / `openclaw` / `grokbot`），不配置、不要求也不探测外部 IM 通道，AMG 仅用于内部 A2A / Inbox / `amg_task_*` 协作；`external-bot` 用已绑定的 IM 收发工具并在四类事件与同轮回信义务内自行决定何时发送；非 `luna` 持久角色支持独立启动（`spawn_mode: independent`）与可选外部 IM 绑定（`im_binding: optional`），未绑定外部通道时回退内部协作模式（`internal`），各模式不互相冒充。

入口只区分三类内部动作，不向用户罗列功能菜单：

| 内部动作 | 命中 | 执行入口 |
| --- | --- | --- |
| **A. 入驻**：把持久身份绑定到当前会话 | 要长期在场、常驻接话、持续值守，或明确提供 service 名；首次没有项目 checkout 也走这里 | [references/entry-sop.md](references/entry-sop.md) §2、[Persist init / respond / loop](references/continuity.md#persistinit--respond--loop)；上岗核实、人机通道选择与恢复见 [references/human-channel.md](references/human-channel.md)（宿主能力由 `onboarding host-declare --integration <name> --export` 从真实 manifest 产生 `FACTORY_HOST_INTEGRATION`；项目适配器自己的声明不算） |
| **B. 有界任务**：单 owner 执行一份完整 workflow | 说得出结果与边界的开发、修复、调查、文档、skill、issue/URL 或任务集合 | [procedures/manual.md](procedures/manual.md)、[procedures/triage.md](procedures/triage.md)（即使在外层 loop 中也保持为有限任务，不强制变成 service） |
| **C. 预设节点**：只完成一个已授权的 pending step | 已有真实 run/node/action/rev，通常来自 A2A 或外部宿主 | [references/prompt-contracts.md](references/prompt-contracts.md) §2、`dispatch` / `collect` |

三类动作的判定、入驻边界、会话内脚本与新手话术以 [references/entry-sop.md](references/entry-sop.md) 为正本。配置与帮助不是并列菜单项：首次接入复用 [../factory-create/SKILL.md](../factory-create/SKILL.md)，调整已有接入复用 [../factory-setup/SKILL.md](../factory-setup/SKILL.md)；用法与现状复用 [../factory-help/SKILL.md](../factory-help/SKILL.md) 或 `/factory help`，恒只读、零写入。项目验证与运维技能的创建、维护走 [../factory-maintain/SKILL.md](../factory-maintain/SKILL.md)。查询、继续、暂停与取消走 [procedures/control.md](procedures/control.md)。

动作 B 首先执行 [procedures/triage.md](procedures/triage.md)，按用户意图和当前有效上下文选择路径。普通有限任务即使在 loop 中也保持原范围，已交付任务不重复执行；持续职责先匹配 service，不提前建单。只询问影响结果且无法观察的缺项。

`/factory TASK1 TASK2` 这类列表不需要用户额外指定协调规程或手写 worker prompt：入口自动展开成员、逐成员分诊并为每个成员选中**唯一一份完整 workflow**，再按 orchestrate 滚动调度，由单 owner 执行选中的流程。成员可以是不同类型（无 UI 的新增功能、Bug fix、Investigation、真正改 UI 的任务），各自只走自己的流程。

选路后统一执行 [procedures/orchestrate.md](procedures/orchestrate.md)：单任务与任意任务集合共用同一套协调纪律（单 owner、滚动调度、事实对账、验收复用、停滞恢复与启动者交接）。

## Workflow：裸 id 与三层目录

workflow 不再是 provider 提供方模型。正常命令只用**裸 id**：`workflow list --json`、`workflow resolve --input '{"id":"feature"}' --json`、`workflow import --from <路径> --layer global|project`。没有 `bind.workflow`，没有 provider 前缀，也没有 `--provider` 选择器。

目录按 id 合并，项目 > 全局 > 内置：内置 `<factory skill>/workflows/<id>.md`（或外置状态机图 `<id>.graph.json`，通过 `node <factory skill>/scripts/engine/cli.mjs` 驱动），全局 `~/.factory/workflows/`，项目 `<repo>/.factory/workflows/`。覆盖保留 provenance、版本与内容哈希；只有显式 `base` 才继承，权限取交集，覆盖不能放宽 base。内置流程是 `workflows/` 下的唯一正本，本 skill 只负责选择与派发，不复制它们的正文，也不把候选清单塞进每个派发。

## 执行约束

所有硬规则以 [references/rules.md](references/rules.md) 为唯一正本（单写者、写后读回、逻辑 owner 接续、证据复用、Task Owner 合并与 `/wrap-up` 闭环、Luna Swarm 与业务执行面隔离）。核心约束：

- **只走 `/factory` + 独立 Task Owner**：修改类任务用 `wt` 准备独立 linked worktree，由协调者在独立会话（Tern `agy` [`plain`/`swarm`/`teamwork`] 或显式模型 `omp`，以及 AMG `new-session` `agent:agy` / `agent:agy-swarm` / `agent:agy-teamwork`）派一个 Task Owner 携带完整 `ExecutionInput` 执行；协调者自身与子代理只做只读问答、分诊或运维诊断（如调用 Tier-3 共享子代理 `operator`），不运行产品验证或写业务代码。
- **单写者与原地址对账**：在途、暂停或 `unknown` 先按原 `RunAddress` 对账，不换 ID 重派；先控制、再对账与收件、最后接单。
- **条件式闭环与极简汇报**：仅在真实阻塞、需人决定、交付结果或合同差量时发消息；满足当前 head 验证与 CI 后，由原 Task Owner 合并、更新任务状态并完成 `/wrap-up`。

## 业务流程与 workflow 职责

design → develop → verify → release → operate 是人类讨论业务进展的视图。普通开发默认由 `autopilot-full` 在同一个 Task Owner 会话完成实现、验证、合并与收尾；只读调查交付证据报告。明确选择的 workflow、匹配的项目流程和实际授权决定阶段与检查点。核心解析并派发所选 workflow。

一个完整 workflow 即一份可执行方法，由它声明执行小步骤与检查点；核心提供解析（三层目录、显式 `base`、多安装根依赖）、派发与事实读回。滚动调度按实际容量控制并发，`run.capacity` 只是声明上限，核心尚未强制限流。

项目 workflow 是按需选择的项目支持，不是全局或整批默认：只在本次请求明确要求、或条件相符的 standing 映射与 `when` 命中、且该成员确实覆盖对应 surface 时使用；其余成员按任务类型选内置流程。选择顺序以 [procedures/orchestrate.md](procedures/orchestrate.md) §9 为正本，示例与项目名都不构成默认。

## 按需读取

| 需要做什么 | 读取 |
| --- | --- |
| `/factory` 三类内部动作、入驻边界、会话内脚本与新手话术 | [references/entry-sop.md](references/entry-sop.md) |
| Bot 冷启动、身份状态、跨宿主派发、回传与恢复 | [references/continuity.md](references/continuity.md) 的 Persist SOP |
| 整任务与预设节点的两种派发契约、责任与对话矩阵 | [references/prompt-contracts.md](references/prompt-contracts.md) |
| 单任务与任务集合的协调纪律（owner、容量、停滞、交接） | [procedures/orchestrate.md](procedures/orchestrate.md) |
| 手动请求、对账、启动与接续 | [procedures/manual.md](procedures/manual.md) |
| 识别已有任务、自然语言建单与集合展开 | [procedures/triage.md](procedures/triage.md) |
| 解析并派发完整 workflow | [procedures/dispatch.md](procedures/dispatch.md) |
| 处理结果、交接与人工决策 | [procedures/receive.md](procedures/receive.md)、[procedures/ask.md](procedures/ask.md) |
| 提交控制请求 | [procedures/control.md](procedures/control.md) |
| 组装 `ExecutionInput` | [references/brief.md](references/brief.md) |
| 保存运行与 PR 关联 | [references/progress-block.md](references/progress-block.md) |
| 读取报告字段与证据复用 | [references/report.md](references/report.md) |
| workflow 裸 id、三层目录、`base` 与依赖根 | [references/workflows.md](references/workflows.md) |
| 首次接入当前项目 | [procedures/create.md](procedures/create.md) |
| 持久 Agent 上岗、人机通道选择（`onboarding host-declare`、`persistent_ready`）、双向验证与恢复对账 | [references/human-channel.md](references/human-channel.md) |
| 配置写入的共用步骤与更新分支 | [procedures/setup.md](procedures/setup.md) |
| 项目验证与运维技能的创建、维护 | [../factory-maintain/SKILL.md](../factory-maintain/SKILL.md) |
| 常驻服务的一轮 | [procedures/serve-turn.md](procedures/serve-turn.md) |
| 安装、部署与目标机根目录 | [references/install.md](references/install.md) |

## 回复

逐成员说明请求对应的任务、选用的裸 id workflow、复用了什么或启动了什么。后台启动返回真实运行引用与查询方式；Tern entry 只有对收件人确实可用时才提供。任务完成时按条件式完成回复：已交付且证据覆盖当前 head 时给产物、当前 SHA 与实际验证结果；PR 就绪未合并写 ready/held 与所缺授权，不写已交付；被阻塞给一句原因与一个恢复动作；状态未知写 unknown 与读回方式。问题、缺项与未完成任务逐项列出。只在真实交付、真实阻塞或用户查询时汇报，集合请求逐项列出成员结果，不逐步骤直播。
