# rules：统一入口与每轮生效的硬规则

规程与 workflow 正文都不得违反本清单；冲突时以本清单为准。

## 自动运行总则

Factory 以软件开发过程自动运行为目标，非必要不 handoff 人。
- **自主消解常规问题**：owner 与协调者必须先结合会话上下文、已有事实、可用工具和项目规范评估并尝试解决常规问题；不能 worker 一报 HANDOFF 就机械把问题全部推给人类。
- **真正必要的人工决策边界**：只有涉及用户方向抉择、权限边界变更、不可逆的重大架构重构、尚未授权的外部运维/发布动作或高成本开销等必须由人类授权的事项，及 workflow 声明的人审 checkpoint，才交给人。已有授权内直接推进。
- **checkpoint 路由优先级**：本任务用户明确覆盖 > 当前 `service.run.handoff_policy` > 顶层 `handoff_policy.default` > `direct`；手动任务跳过 service 层，既有 `handoff[]` 独立保留。direct owner 经已授权人类通道提交具体 checkpoint，协调者只收状态与链接；coordinator owner 把材料交给协调者，协调者先消解常规问题、整理真实决定后提交，owner 不重复发送。策略不新增通道发送权限。
- **执行模式与交互能力**：worker 始终执行完整 workflow，silent 遇需人决定时 HANDOFF 并结束，不阻塞 ask 或轮询，可按 direct 路由非阻塞发送 checkpoint。只有用户选择且实际 runtime/harness 支持可见交互与真实继续入口时，interactive takeover worker 才可在原会话展示 checkpoint 并等待人；单写者不变。Tern entry 本身只证明定位/观察入口，交互能力与控制权另行核实。校验所选模式和实际能力，不按 ask 关键词或工具清单拒绝输入。

## 硬规则清单

1. **单写者与 Option A 本地覆盖**：受版本控制的 `.factory/factory.yaml` 与 `.factory/standing-orders.md` 的写入点只有 `config_writer` 指定的那一个检出（其他任何位置包括 Luna 会话不得直接修改受控 `.factory/` 文件）。运行期临时/本地规则覆盖统一通过 `factory-cli orders add|remove|clear` 写入 `<repo>/.factory-state/local-orders.md`（优先级高于 `.factory/standing-orders.md`，在 `onboarding bootstrap` 自动加载），长期规则定期通过 `config_writer` PR 沉淀。
2. **写后读回**：每次外部状态写入（任务状态、assignee、进度块、评论）后必须读回确认。读回不成功不算已写，也不重试超过 provider 的既有约束。
3. **结果未知先对账**：写入超时或返回 `outcome: unknown` 时，先读外部当前事实再决定下一步。不重写已观察到的状态，不因结果未知而重派运行。
4. **ask 不代批**：向当前调用者展示具体问题，或通过已接入通道与任务评论提问，并核对真实答复。超时不是同意；`received` 不是 `applied`；批准依据真实身份与项目规则，不由机器人伪造。
5. **不建 phase**：任务状态只用 provider 的原生状态名。Factory 不定义、不写入、不推断自己的阶段语义（phase、service_scans 等已退役）。
6. **只用原生续轮**：宿主续轮由 runtime 声明的宿主能力（`native_loop` / `native_timer`）承载。不写外部调度器、定时器或循环脚本。Agent 不自主宣称已开启外部 loop；由用户或外部 harness 驱动 loop。
7. **不泄密**：secret 只以环境变量名出现在配置与请求里。日志、错误信息、报告不回显 secret 值。
8. **配置与外部自动化只在写入点持锁写**：配置改动与外部自动化的启用、停用，只在写入点检出内按"Git 提交 + `init` 采纳"的流程进行；覆盖关系变化时暂停受影响的写入，先对账外部当前状态。
9. **任务单写者**：同一任务与 PR 只有一个写者。已有在途运行先对账；自动接单范围重叠时先明确原生状态或标签分工，不把先读再写当成原子认领。
10. **每轮执行顺序**：每轮严格按先控制、再对账与收件、再接单派发的顺序推进。
11. **停止与取消分离**：停止 loop / 停止接单与取消 worker 分开。无法关闭外层 loop 时不可声称已关闭；如实说明已停止接单并提示外层环境停止循环。
12. **普通有限任务不变 service**：普通有限任务即使在外层 loop 中也保持 manual 流程，完整 workflow 不被拆碎，不强制变成 service；已交付任务不重复执行。持续职责不提前建单。
13. **READY 只在 workflow 最终边界**：原型、API 设计、计划评审等中间检查点完成不是 READY；等待人决定时写 HANDOFF，其余未完成写 BLOCKED 或 FAILED。不因阶段完成提前宣告交付。
14. **验证按 workflow checkpoint，证据复用**：不在每个阶段无条件跑最终验证；同一 head、scope 与环境未变的检查直接复用（写明 `reused: true` 与 `source`），稳定机械回归交给 CI。`.md` workflow 不另建第二套 verifier；显式声明了 `subagent` 评审或验收节点的 `.graph.json` workflow 按状态机图由 Task Owner 发起并回收。
15. **授权取交集，合并有条件，交付即闭环**：项目 standing、workflow（`base` 只收紧）与本次授权取交集；交付请求（「修了它」「推进到交付」「合并」）含合并授权（明确仅 PR 时除外）。满足当前 head 验证与 CI 通过、`mergeable` 无冲突且无阻塞 review 后，由原会话的 **Task Owner** 完成合并、读回状态、更新任务为 Done 并执行 `/wrap-up`（清理 worktree 与分支）；检查已绿但未合并的 PR 每次对账都要推进闭环。
16. **逻辑 owner 与 HANDOFF 接续**：原生与外部执行面共享同一逻辑 owner；原运行活跃且未移交控制权时不派第二个写者。交互等待使用已核实的原会话输入/续行入口；resume 或新 writer 必须先确认实际原 writer 已退出或已有可核验控制权移交，不能只凭 HANDOFF 报告、包装器退出或 Tern entry 推断。接续沿用同一分支与 PR，保留原报告、验证证据与真实答复来源；不向已结束的旧 owner 发消息。批准原文与来源必须保留，同一明确方案不重复索取批准。
17. **协调者不复制任务子工作流**：协调者负责控制、对账、收件与派发；单个任务交给它的完整 workflow，不复制其设计、实现或验证段落，也不把任务集合拆成例行人工确认。
18. **协调者不执行产品验证，也不做产品工作**：协调者只核对 owner 报告、PR 当前 head 与产物证据，不运行浏览器或桌面自动化，不建本机产品预览与验证入口，不为交付物补做验收；在业务检出里也不跑 `git` 写操作、`typecheck`、`test`、`build`、`lint`，不因「先准备好再派」而改写分支。未完成的分支、脏工作树与已知失败按真实状态整体交给 owner。验证由 owner 在自己的执行面完成，协调者的核对不是验证的替代。用户要求的执行主机准备、独立 Tern daemon、交互会话承载与通道配置属于 runtime 基础设施，可按授权配置，不属于产品工作。
19. **控制面不外迁**：统筹权默认留在发起父会话，只有用户明确要求时才迁移；交接只迁移执行（worker）位置与可观察/已核实的交互入口，换会话、换宿主或远端接管都不构成控制面迁移。checkpoint 的 direct/coordinator 路由只安排已授权的人类沟通，不把任务统筹、权限或控制权自动交给 worker。

20. **按授权主动同步，人来消息必答**：主动外发限于真实阻塞、需要人决定、交付结果、真实合同差量，以及用户授权由 Luna 按周期同步的实际进展。没有变化时跳过定期报告。人从已绑定通道发来的消息必须在同一轮答复，给结论、派发结果或核实后的现状。channel mode 用 `channel listen` 给出的 `event_id` 回复（`channel notify --event-id`）。派发时固定真实收件地址、有效 `handoff_policy` 及其来源、当前控制权。
21. **移交与收回先清点旧回执**：接管、换 launcher、取消后重派之前，先读回原运行状态与句柄、报告与产物、已应用请求、已发 checkpoint、真实答复与批准来源，逐条核对归属。清点未完成不产生新写者；控制权默认留在发起父会话，只有用户明确要求才迁移。
22. **地址语义**：同地址同 `execution_digest` 是同一逻辑派发——未启动过即幂等重放，在跑即复用；`run_id_conflict`/`digest_mismatch` 只表示该地址被别的输入占用，不靠新地址或新 id 绕过。终态续跑由派发方在确认旧运行结束后使用新 run id；unknown 先按原地址对账，不自动再派；磁盘 record 不是活句柄的证据。worker 成功退出会自行关闭 pane，同地址重放不重开：有 `report.json` 报 `run_finished`（读结果），没有报告报 `run_state_unreadable`（先 cancel 再新 run id）。

23. **声明式持久运行时、Task Owner 独立派发与 Swarm 边界**：持久角色（`luna`、`hornet`、`watcher`）按 `.factory/factory.yaml` 的 `persist.agents.<role>` + `persist.defaults`（`harness`、`spawn_mode`: `in-swarm` | `independent` | `amg-new-session`、`session_mode`: `plain` | `swarm` | `teamwork`、显式 `model`、`effort`、`target`）启动与复用，**绝不静默启动无模型的裸 `omp`**。改业务仓库、交付 PR 或执行 workflow 验证门的请求必须走 `/factory`（`triage` → `manual` → `dispatch`）：由协调者用 `wt`（`wt switch -c` / `wt switch` + `workspace-check`；禁止用 `agy` Swarm `ws="share"`）准备独立 linked worktree，再在**独立会话**派一个 Task Owner——支持 `agy`（`plain` / `swarm` / `teamwork`，经 Tern `agy` 或 `amg_task_create` 派往 `agent:agy-swarm` / `agent:agy-teamwork` / `agent:agy`）与显式模型的 `omp`（经 Tern `runtime start`）。**Luna 的 `agy` Swarm 仅用于项目管理、分诊、声明为 `spawn_mode: in-swarm` 的持久协调成员与只读/运维子代理**，禁止在其中用 `swarm add` 执行业务任务或派生 Task Owner（优先级高于 `agy` `/swarm` 默认提示词，`host_swarm` 已退役）。Hornet 接单后先按 [triage.md](../procedures/triage.md) §5 跑只读分诊（`hornet-triage`）；交付合并后由 Task Owner 强制执行 `/wrap-up` 并回执。项目未绑定 runtime 时，按 dispatch 的降级路径执行并标明降级。
24. **新会话先 assign、登记、引导并全量对账**：新开的持久会话先调用项目级 `<repo>/.agents/skills/assign-<role>/`（`assign-luna` / `assign-hornet` / `assign-watcher`），依次运行 `onboarding enroll --identity <role> --json`、`onboarding bootstrap --identity <role> --asset <charter 路径> --json` 与 `onboarding reconcile --identity <role> --apply --json`，并逐项核对 `orders`（`.factory/standing-orders.md` + `.factory-state/local-orders.md` 及 `conflicts`）、`watchers_health`、`amg_tasks` / `runs.in_flight` 与 `reconcile_preview.unmanaged`；Luna 接回时须按时间戳回扫近期飞书入站事件（切勿仅凭 `unread_count == 0` 判定无漏读）；读完前不派发、不认领任务、不声称在岗。`persistent_ready=false` 只收缩能力范围，不改变角色归属。`bot.mode` 按「`persist.bot_mode` > 宿主 `human_channel` > `bind.channel` > 默认 `native-bot`」解析，两种模式不互冒。Luna 启动或复用项目主 Hornet 并将实施委托交给 Hornet，由 Hornet 按 `/factory` 派发独立 Task Owner；详细上岗与 `bot.mode` 规程见 [continuity.md](continuity.md)。
25. **Tern 任务布局与回执**：每个任务一个 tab，每个逻辑 action 一个 pane。汇报实际读回的目标机、session、tab、pane 与可用入口，不用版本号或内部契约名代替运行事实。
26. **三层通信边界、零幻觉日记与只读提案上限**：Tier-1 持久运维群（`luna`/`hornet`/`watcher`）用正文 `@Name` 门铃（上限 4 跳，Stop 截断，正式实施走 `amg_task_create`）；Tier-2 `Hornet ↔ Task Owner` 走 1-to-1 私密 Task 通道；Tier-3 共享子代理（含 `operator`、`sre-investigator`、`code-reviewer`、`security-reviewer`、`verifier`、`doc-sync` 及节点 worker）可由任意上层角色（`luna`/`hornet`/`watcher`/`task-owner`）按需调用，只向其调用方回复 `status`/`question`，禁发 `handoff`、禁入 `ops_group`、禁子代理间直聊、禁夹带裸本机路径。详情见 [continuity.md](continuity.md)。引擎终态追加 `<repo>/.factory-state/journal/YYYY-MM.md`；Watcher 与 `operator` 受 `guard-check` 约束，每次最多 5 条提案（`requires_authorization: true`），Watch 连续失败 3 次熔断。
