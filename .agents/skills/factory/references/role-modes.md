# 角色与模式

角色是 **workflow 的运行职责配置**：按什么角色章程履职、跑哪个 workflow、用哪个 Agent、权限到哪。
责任边界、对话对象与反职责以 [prompt-contracts.md](prompt-contracts.md) §4 为正本；编排、验证复用与交接策略以 [rules.md](rules.md) 与 [orchestrate.md](../procedures/orchestrate.md) 为正本。

## 三层角色模型

1. **Tier-1 持久角色（内置 `assets/agents/persistent/` 与项目扩展 `.factory/agents/persistent/`）**：内置 `luna`、`hornet`、`watcher`，项目可在 `.factory/agents/persistent/<role>.{md,json}` 扩展项目专属持久角色。会话级注入通过项目级 `assign-<role>` 完成；所有持久角色均支持独立启动（`spawn_mode: independent`）与可选外部 IM 绑定（`im_binding: optional`），亦支持 `persist.bot_mode: assistant`（三方宿主自带人机 IM，AMG 仅用于内部 A2A / Inbox）；运行时参数由 `.factory/factory.yaml`（合并 `.factory/local.yaml`）的 `persist.defaults` + `persist.agents.<role>` 声明式决定，绝不静默启动无模型的裸 `omp`。
2. **Tier-2 任务负责人（Task Owner，`assets/agents/task-owner.{json,md}`）**：每个逻辑任务一个独立会话与 `wt` worktree，与 `hornet` 保持 1-to-1 私有通道，支持 `agy`（`plain`、`swarm`、`teamwork`）与显式模型的 `omp` 运行时，负责实现、验证、合并与 `/wrap-up` 闭环。
3. **Tier-3 共享子代理（内置 10 个：`assets/agents/subagents/`；项目特定领域子代理可扩展于 `.factory/agents/subagents/`）**：
   - **只读设计与调研**：`architect`（`tier: hard`，模块边界、接口/数据契约、不变量与并行单写者文件划分，不改代码、不嵌套派发）、`researcher`（`tier: normal`，代码与 git 历史溯源及方案对比，只读引述 `file:line`）、`sre-investigator`（运维/CI/异常根因溯源）、`operator`（envctl/配置/doctor/SSH/Tailscale/proxy/RSI/bot-smith 运维诊断）。
   - **受限写者**：`dev`（`tier: normal`，严格在调用方指定的目录/文件边界内实现代码与单元测试，单写者）。
   - **独立审查与验证门禁**：`code-reviewer`（跨模型家族代码审查）、`security-reviewer`（权限/秘钥/输入边界安全审计）、`verifier`（跨模型家族真实构建产物行为验证）、`formal-verifier`（`tier: extreme` + `cross-family`，针对状态机/并发/幂等重试/原子切换/权限撤销/账务平衡等高成本不变量执行 TLA+/SMT/prover/属性验证，TLA+ 引用 `/statechart`，证明损坏变体可被检出）、`doc-sync`（`tier: simple`，变更文档与真实路径/符号/CLI 事实对齐）。
   - **项目扩展**：项目特定领域子代理可按项目放入 `.factory/agents/subagents/<name>.md`。
   - **硬边界**：无持久会话与 AMG owner，可由**任意角色**（`luna`、`hornet`、`watcher` 或 `task-owner`）按需调用，只向其调用方回复 `status`/`question`（或预设节点结果）；禁止直接联系人类或发 `handoff`、禁止进入运维群或子代理间直聊、禁止自我审查或越权合并/发布、`dev` 严禁越界写文件；原 `operator` 的站立健康检查计划（`transcript-healthcheck` / `routine-healthcheck`）归属 `hornet` 或 `luna` 的 `persist.schedules` 并调用 `operator` 执行。

## 模型分工与分片

- **角色与执行者分离**：持久角色章程在 `assets/agents/persistent/`（或项目覆盖 `.factory/agents/persistent/`），运行时由 `persist.defaults` / `persist.agents.<role>` 与 `services.<name>.run` 绑定。
- **阶段级模型分工**：同一任务不同阶段需要不同模型时通过 `service.run.model_by_stage` 或 `agent.model_by_stage` 表达，不为阶段新增持久角色。
- **多实例分片**：同类任务按服务、群或仓库分片隔离，不在同一运行共享写状态。
