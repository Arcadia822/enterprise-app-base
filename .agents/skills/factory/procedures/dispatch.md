# dispatch：派发完整 workflow

手动入口和 service 宿主共用本规程。调用者准备任务、目标与输出检出，本规程只派一次完整 workflow，不拆成阶段 brief。checkpoint 路由按本任务用户明确覆盖 > 当前 `service.run.handoff_policy` > 顶层 `handoff_policy.default` > `direct` 解析；手动任务跳过 service 层，既有 `handoff[]` 不参与。将有效策略**及其来源层**带入完整派发上下文，供 owner 与协调者一致执行。
协调纪律见 [orchestrate.md](orchestrate.md)：一个任务/PR 只有一个逻辑 owner，阶段变化在 owner 内部完成，不按阶段拆派；集合按实际容量滚动补位。

先核对原运行并选择执行路径。**任务默认且必须走已绑定的 runtime**：一次派发创建一个 Task Owner，在独立 session/slot 上执行（本机 target 或远端 target），带 `RunAddress`、独占 worktree 与可读回的报告；协调者自己的会话与子代理都不是候选执行面。已有在途外部运行先按**原地址**接续。只有项目从未绑定 runtime 时才降级为同一会话内的单 owner 原生执行（见「未绑定 runtime 时的降级执行」），并在报告里标明这是降级。有无 task provider 独立判断：未绑定 task 时，不调用其认领或进度接口；未绑定 repository 时，不查询外部 PR。

## 派发合同（每次派发都要固定）

一次派发必须同时明确四件事，缺任一项就先补，不带着缺口启动：

1. **真实收件地址**：worker 的报告路径与回信入口必须是本次实际可达的地址（当前会话、已核实的交互入口，或已授权的真实消息通道）。没有就写报告并结束，禁止编造会话、消息 id 或"稍后转发"的承诺。
2. **有效 `handoff_policy` 与来源**：写明 `direct` 或 `coordinator`，以及它来自本任务用户覆盖、service 覆盖、项目默认还是兜底。运行不重新推导该值。
3. **当前控制权**：谁是这次运行的控制方（默认是发起派发的会话/宿主），只有一个 writer。派发对象、分支/PR 与输出目录都属于它；其他上下文不接管。
4. **完整输入与摘要**：本次 `ExecutionInput` 一次成型，摘要覆盖最终对象；派发后不追加字段。

## 两种合同，不混用

- **整任务**：本节与 [../references/brief.md](../references/brief.md) 描述的完整 `ExecutionInput`，加 [../references/prompt-contracts.md](../references/prompt-contracts.md) §1 的整任务契约。owner 拿到原文意图、目标/非目标、授权与 checkpoint、独立检出、上游证据、稳定回执与 blocked 处理方式；之后由 owner 在自己内部推进 workflow。
- **预设节点**：已有运行中的单个 pending action。派发时以 `dispatch` 生成的 `<node-contract>` 为准（`run`/`node`/`action`/`rev`、角色、pinned head、必要上游、受限动作、允许 outcome、幂等返回）；不再走一遍整任务分诊，也不按角色章程重新选 workflow。

## 派发

1. 读取任务、进度块、已有 PR 与所有关联运行。发现 starting、running 或 unknown 时按原地址对账，不新建运行；处于暂停范围时不重启、不认领。确认本次调用者是唯一写者。
   手动派发的新 Tern 任务按 [manual.md](manual.md) §4 先选择目标再准备 worktree。service 使用 `service plan` 中的 worker target。开始运行后以记录中的 `RunAddress` 为准。
2. 按 [orchestrate.md](orchestrate.md) §9 为当前成员选定的唯一 workflow，用 `workflow resolve --input '{"id":"<id>"}' --json` 读取完整定义，保留依赖闭包（含 `dependencies.roots`、`files`、`tools`）、`requires`、`forbids` 与 provenance。裸 id 由项目 > 全局 > 内置合并解析；项目 workflow 也是同一个裸 id，不再需要显式绑定。核对 runtime worker 能力、目标机依赖根与 workflow 参数，缺项直接报告。
3. 按 [../references/brief.md](../references/brief.md) 组装 `ExecutionInput`。显式写入有效 `ExecutionInput.handoff_policy` 并保留来源；service plan 的 `worker.handoff_policy` 是 service 的解析结果，本任务用户明确覆盖优先。用 `interactive` 表达用户选择的 silent / interactive takeover，未指定时沿用 runtime provider 默认值；交互模式须核实可见会话、实际支持与真实输入/续行入口。service 宿主填 `service` 名与版本，手动入口省略。按 [orchestrate.md](orchestrate.md) §5 将当前任务的交付边界、实际授权、项目闸门、类型对应的验收证据与 `/wrap-up` 要求写进同一份输入。service 派发同时受其已声明权限约束。派发后输入冻结，已给出的交付授权无需例行再次确认。
4. 确认 `output.dir` 在目标机存在且为本次 worker 独占。已有 PR 接续原分支（在 `wt` 仓库上用 `wt switch <branch>`），其他工作使用独立 linked worktree（在 `wt` 仓库上必须通过 `wt switch -c <branch>` 创建并用 `workspace-check` 核验，**不得**用 `agy` Swarm 的 `ws="share"` 替代 `wt`）。需要 compute 时按真实 provider 的输入获取资源，获取结果未确认就不派发。容量按实际可用（真实独占检出、运行槽位与当前 harness 并发）；`run.capacity` 只是声明上限，不据此超卖。
5. 使用固定 `run.id`，首次手动运行取 `manual.<任务键>.1`。先查原记录及其真实 session/block 句柄；同 workspace 的运行不能按 run.id 猜 session 名。从未启动须同时确认原记录、目录与实际 owned block 不存在；读取失败或存在残留先对账。只有原运行结束且已决定接续才增加序号。
6. 先固定 `operation_key`，例如 `runtime.start:<provider>:<target>:<id>`，并在调用现有 `computeExecutionDigest` 前完成有效 `handoff_policy` 的解析与 `ExecutionInput.handoff_policy` 写入；显式交互选择也须在此之前写入输入。摘要必须覆盖最终派发对象，runtime prompt 消费该显式 policy，不在摘要计算后才补入策略。
   - **标准 Tern runtime 路径（支持 `agy` 与 `omp`）**：把同一完整对象作为 `runtime start --input` 的 JSON 参数传入，不让 CLI 自动补键改变摘要。Tern 按 `services.<name>.run` / 路由策略支持 `omp`（必须带显式 `--model`，绝不静默启动无模型的裸 `omp`）以及 `agy`（支持 `session_mode`: `plain` | `swarm` | `teamwork` 及显式 `model` / `effort`）。不要传 `brief`、不要另包一层 `input`，不要直接调用 Tern 绕过 runtime 记录。
   - **AMG Task `new-session` 路径（`agy` `plain` / `swarm` / `teamwork`）**：先按第 4 步用 `wt`（`workspace-prepare` / `wt switch -c <branch>` + `workspace-check`）准备好独立 linked worktree，再通过 `amg_task_create` 按目标 `session_mode` 派给对应 receiver：`swarm` -> `receiver: "agent:agy-swarm"`、`teamwork` -> `receiver: "agent:agy-teamwork"`、`plain` -> `receiver: "agent:agy"`（附 `title`、`instruction` 与结构化 `data`: `{ request_id, issue, workflow_id, repo, worktree, branch, authorization, model, effort }`），由 AMG `new-session` 订阅拉起全新独立 `agy` Task Owner 会话，随后通过一对一 AMG Task 通道（`amg_task_message` / `amg_task_update`）跟进进度、阻塞与 `/wrap-up` 交付回执。
7. 读回返回的 `run`、`reused`、`entry`，再用 `runtime status --input '{"id":"<run.id>","target":"<run.target>"}' --json` 核对。CLI 的查询字段是 `id` 与 `target`，不是仅有嵌套 `run` 的对象。
8. `task progress-set` 追加 `runs[]` 并读回。每条含 `address: <RunAddress>`，自动派发再含 `service`。不要写 `phase`、`stage` 或退役的顶层服务归属字段。原生执行不写伪造的 `RunAddress`（见下节）。格式见 [../references/progress-block.md](../references/progress-block.md)。

## 只派该成员选中的 workflow

派发对象是该成员在 [orchestrate.md](orchestrate.md) §9 与 [triage.md](triage.md) §4 下选出的唯一完整 workflow。`ExecutionInput.workflow`（降级路径是子代理输入里的同一 workflow 对象）只放这个定义解析出来的正文、哈希、参数、依赖闭包、`requires`/`forbids` 与 provenance；`context` 记录本次分诊结论（目标、类型、改动面、选择理由）。不把其他候选 workflow、其他成员的选择或项目的全部阶段拼进同一份输入，也不为同一成员并行铺开多个可选流程。集合在协调层展开，不进入单个 worker 的 prompt。

定义解析失败（`workflow_not_found`、`invalid_workflow`、`workflow_base_missing`、`workflow_cycle`）或能力不足时不派发，报告具体缺项；不改用不存在的 id 冒充，也不宣称已执行未安装的流程。集合中各成员各自按自己的选择派发，不继承其他成员的流程或阶段。

## 未绑定 runtime 时的降级执行

只有项目确实没有 `bind.runtime`（也没有可用的 runtime target）时才走这里；已绑定 runtime 的项目不得用本段替代任务派发。降级执行仍是**一个逻辑 owner**，但它没有独立 session、slot 与 `RunAddress`，报告必须如实写明「降级执行，无 runtime 运行记录」：

1. 先 `workflow resolve` 取得完整定义与依赖闭包，再核对实际 Task Owner 的 harness 能力。`requires` 包含 `subagents` 时，必须确认该 owner 的上下文能启动独立子代理。若外层子代理无法嵌套，而当前 harness 能派独立上下文，当前会话担任降级 owner。若两者都无法满足，报告 `workflow_capability_unsupported`，说明缺少哪项能力。受支持的降级 owner 取得完整 workflow、任务验收、独占输出目录、报告路径与权限边界。
2. 报告与进度只来自真实工具句柄与它返回的报告；**不把磁盘上的 record 当作仍活着**。缺少活跃证据时保留 `unknown`，在当前 parent 会话用真实工具查询/对账。
3. 不 `runtime start`、不写可被 `runtime status` 查询的假地址；进度块只记录真实得到的产物与关联，不填伪造的 `RunAddress`。
4. `runtime start/status` 在未绑定 runtime 时仍准确失败 `capability_not_bound`，不返回假宿主或假运行；不得因为本段的存在就把降级执行说成任务运行。
5. 降级 owner 同样按 workflow 取得独立 CR，再复用覆盖同一 head、scope 与环境的 verification 和 CI 证据。额外验收依仓库 required review、用户要求或具体风险执行。

## 中断、重放与冲突

同一地址和 digest 是同一逻辑派发：从未启动过就是幂等重放，已在跑就是复用，不产生第二个 worker。`run_id_conflict` 表示该地址已被别的输入占用，不是换地址或换 id 重试的理由，先核对输入差异与原运行。`digest_mismatch` 同理：先修输入，不用新 id 绕过。

start 或记账结果未知时，返回原地址及未知项，先查询 runtime 与任务记录（`runtime status`、`result`、真实工具句柄），不另派。**配置或流程定义变更导致的摘要变化不会把在途运行变成新 run**：旧地址活跃或 unknown 时先对账，只有确认旧运行终态且决定接续，下一次派发才使用新输入与新序号。在途 `ExecutionInput` 保持冻结，不重启、不改写。

重复请求不得同时写同一任务或 PR。外部状态写入不具有跨系统事务保证，不把先读再写描述成原子认领。

## 返回

交付责任在 Task Owner。对已授权交付，owner 留在原运行会话，跟进当前 head 的 verification、required checks 和 required review，解决阻塞后合并并读回 `merged` 与落地 SHA，更新及读回已绑定任务提供方的状态，再完成 `/wrap-up`。清理限于本任务拥有的 worktree 和已合并分支，并报告实际结果。owner 按有效策略递交声明的 checkpoint 与审查材料：`direct` 走已授权的人类通道，协调者收状态和链接；`coordinator` 由协调者整理剩余真实决定，owner 不重复向人发送。策略不授予新通道发送权限。协调者核对产物、当前 head 的证据和交付回执；产品验证、合并、状态更新与清理由 owner 执行，失败或交接按 [receive.md](receive.md) 对账。用户要求的主机、Tern daemon 与交互承载准备仍属 runtime 基础设施。

派发前核对所选模式与实际行为。silent worker 需要人决定时写 HANDOFF 并结束，可按 direct 策略非阻塞发送具体 checkpoint，不调用阻塞 ask 或轮询等人。已支持并核实的 interactive takeover worker 可在可见会话展示 checkpoint、等待真实输入并沿实际控制入口继续；单写者及父会话统筹权不变。检查 prompt、`ExecutionInput` 与 runtime/harness 的能力是否匹配；不因工具清单含 ask 工具、关键词出现或工具可用就拒绝整个输入。缺少交互能力时报告缺项，不擅自改成后台模式；silent 中的阻塞等待要求改写为 HANDOFF 收尾。

启动成功后，silent 返回后台地址与后续查询方式；interactive takeover 返回实际可见会话位置、运行状态与已核实的输入/续行入口，不只给后台句柄。宿主在下一轮收件；手动会话由本轮继续读取结果或再次 `/factory` 接续。不承诺没有调用者时仍有结果回调。

派发后只发四类消息：真实阻塞、需要人决定、交付结果、真实合同差量。启动回执不算交付，也不追加"仍在运行"的状态播报。

运行结束或已核实的交互会话提交 checkpoint 时执行 [receive.md](receive.md)，按实际运行状态与报告分流核对产物及验证证据；复核结论的复用与作废条件见该规程。
