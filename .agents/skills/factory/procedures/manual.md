# manual：执行手动任务

收到 `/factory` 的明确有限任务时执行。本次会话负责分诊、派发与记账，worker 执行完整 workflow。无需常驻 service，也不要求任务先变为 Todo。**即使当前调用发生在外层 loop 之中，普通有限任务也保持 manual 流程，不强制拆碎或转化为 service；已交付任务不重复执行。**
协调纪律（单 owner、集合展开、滚动调度、验收复用、停滞与交接）统一执行 [orchestrate.md](orchestrate.md)；本规程只负责手动入口的定位、对账、派发与接续。

`<CLI>` 是 `bun <factory skill>/scripts/factory-cli.ts --project <项目检出>`。参数通过 argv 传递，不把用户文本拼成 shell 命令。
先用 `context --json` 确认本项目实际绑定。下面的 `task`、`repository`、`runtime` 操作只适用于已绑定的能力；未选择的能力不探问配置，也不调用它的 CLI。没有 task 绑定时（例如纯本地项目或本机日志分析），自然语言请求就是本次任务原文，不查重建单、不认领、不造 issue 键；已绑定 runtime 时仍按 runtime 运行地址查询与接续，只有未绑定 runtime 的降级执行才使用当前对话、真实工具句柄和已存在的报告。只读调查直接产出诊断证据报告，不强制建单，不强制产生 PR。给了外部 issue ID 却未绑定对应 task provider 时，只说明所需连接并等用户选择，不自动接入。

## 1. 定位项目与任务

1. 优先使用请求明确指定的项目。否则读取当前仓库的配置与 remote，核对 issue 所属项目和代码仓库。跨项目或仍有多个候选时，展示已确认事实并询问项目选择。
2. 调用 `context --json`，读取绑定、任务范围与成员，再读取 `.factory/factory.yaml` 中的 runtime targets 与安装根。context 不展开全部 target 配置。查询请求遇到未接入项目时只报告缺项，不自动写配置；需要接入时走 `/factory-create`（首次）或 `/factory-setup`（调整已有接入）。不伪造 team、仓库、模型或 service。
3. 读 [triage.md](triage.md)。有 task 绑定时先取 issue 原文，自然语言任务先 `task correlate` 再按授权建单；没有绑定时直接保留真实请求和验收。外部来源保留真实 URL 或 message id，机器人不伪造人类身份。
4. 对任务集合，无论来源是 label、project、milestone、provider 原生筛选还是用户自然语言列出的成员，都按 [orchestrate.md](orchestrate.md) §2 的同一算法展开：先列清成员与验收，逐项读取真实依赖、前置任务状态和交付证据。`task ready` 仅作初筛，不用退役的 delivered 布尔值代替完成证据。没有 task 绑定时按用户给出的成员和依赖执行，不假装存在外部任务队列。未确认容量时逐个执行，不静默丢项。

## 2. 先对账，再选择动作

按实际绑定读取任务、已有 PR 和运行。只有 task 绑定才读 `task get/progress-get`，只有 repository 绑定才查询 PR，只有外部 runtime 地址才调 `runtime status/result`。降级执行（项目未绑定 runtime）才用当前 harness 的真实工具句柄与报告对账；没有活跃证据保留 unknown，不从文件存在推断仍在运行，也不把磁盘 record 当活进程。

单个任务也要核对 `dependencies.blocked_by`。依赖关系、完成状态和交付证据以原系统为准，不补写 phase 让旧分类器放行。前置任务未完成时不派发，证据明确表明已完成时不因旧 delivered 标志为 false 而永久阻塞。

- 只问状态时，只读并回复，不建单、不认领、不派发、不催问在途 writer。
- 已有 starting/running、结果未知、暂停范围、service 认领、已结束接续与地址幂等（`RunAddress`、冻结 `ExecutionInput`）遵循 [../references/rules.md](../references/rules.md)（#9、#16、#21–#22）与 [receive.md](receive.md)。
- 任务已交付且无新要求时直接返回产物；PR 已合并或关闭时为新要求建新工作分支，不假装更新已合入 PR。

## 3. 分诊并选择完整 workflow

以任务目标与本次实际改动面逐成员判断类型，说明选择依据。类型到裸 id 的映射只以 [triage.md](triage.md) §4 为正本，本文件不另立第二张表。

```bash
<CLI> workflow list --json
<CLI> workflow resolve --input '{"id":"<id>"}' --json
```

- 引用一律是裸 id；没有 provider 前缀，也不需要 `bind.workflow`。项目自建的 `.factory/workflows/<id>.md` 与其他层一样按 id 合并、按需覆盖。
- 每个成员只选**一份完整方法**，不把多个候选、项目的全部阶段或其他成员的选择拼进同一次派发。
- 统一按 [orchestrate.md](orchestrate.md) §9 选择：本次明确指定优先，其次是条件相符的项目 mapping/`when`，最后是 [triage.md](triage.md) §4 的默认匹配。
- 解析失败（未找到、frontmatter 非法、base 缺失或成环、路径越界）时报告缺项并走既有配置流程；不改用不存在的 id，也不宣称未安装的流程已执行。

集合请求逐成员执行本节：每个成员单独定性、选择并记录裸 id 与理由，派发时只带该成员选中的流程。用户不需要额外指定协调规程，也不需要为每个成员手写 worker prompt；不同成员可用不同 workflow，不为整批套同一个项目阶段。

复杂任务先在本会话形成可审阅的范围、方案与验收。仅在用户方向、授权边界或高成本取舍需要确认时等待；其他独立任务继续。简单且返工成本低的任务直接推进。所选 workflow 自身按风险要求的决定（例如架构、运维或授权取舍）不能用这条简化规则绕过。

## 4. 确定执行上下文

0. **任务走 runtime**：项目已绑定 runtime 时，每次派发都在该 runtime 上创建一个 Task Owner，占独立 session/slot（本机或 target），带 `RunAddress`、独占 worktree 与可读回报告。协调者不在自己的会话里执行，也不用自己的子代理执行任务；"先让子代理摸一下再补建任务"同样算绕过。已有在途运行按原地址接续。只有项目确实未绑定 runtime 时才降级为当前会话内的单 owner 执行，并在报告里标明降级。不新造 CLI 启动器、不伪造 provider 或可由 `runtime status` 查询的原生地址。所有权、worktree 与模型选择仍按下面各条执行。
1. 接续已有运行时取其 `RunAddress`。对新任务，用户显式选择优先。绑定 Tern 且用户未指定目标时，先运行 `<CLI> onboarding select-target --json`，取 `selected_target` 后才准备该目标上的工作树。没有候选机时按逐目标检查定位缺项或等待空位。其他 runtime 按自身能力选择目标；原生执行沿用当前 harness。
2. 外部 runtime 从已确认的配置选择实际可用模型；降级路径沿用当前 harness 既有模型路由。不从人类成员推断模型，不为普通委托增加模型选择题。
3. 用 `wt`（Worktrunk：`workspace-prepare --repo <repo> --branch <branch>` / `wt switch -c <branch>`，已有 PR 用 `wt switch <branch>`，禁止使用 `agy` Swarm `ws="share"`）为 worker 准备独占 linked worktree，经 `workspace-check` 核验。准备只到「可检出、可认领」，分支冲突与检查归 owner。
4. 读取 standing orders 原文，固定验收、输出位置与权限边界后按 [../references/brief.md](../references/brief.md) 组装 `ExecutionInput`（手动派发省略 `service`）。

容量按实际可用（真实独占检出与当前 harness 并发）；`run.capacity` 只是声明上限，不据此超卖。新模式先用一个任务走通再扩展。

## 5. 派发与记账

按 [dispatch.md](dispatch.md) 执行，并在派发时固定四件事：真实收件地址、有效 `handoff_policy` 与来源、当前控制权、完整输入与摘要。只有已绑定 task provider 才按项目约定认领并读回；已绑定 runtime 时任务一律经 runtime 创建 Task Owner，不用子代理代替；只有未绑定 runtime 的降级路径才用当前 harness 的真实工具执行，并在报告里标明降级、不创建 service。

外部运行首次地址用 `manual.<任务键>.1`，启动前核对确定地址和既有进度，仅在原运行结束且决定接续时递增。成功后追加真实 `RunAddress` 并读回，记账失败不另派。降级执行保留工具实际返回的句柄、任务原文和报告位置；不造 issue 键、宿主地址或可由 runtime 查询的 run。父会话不可达且运行状态未明时保留未知，不能盲目另起写者。

派发后只在阻塞、需要决定、交付与真实合同差量时发言；不追加"仍在运行"的状态播报。
派发前的准备不包含产品工作：「先准备好再派」不能变成本会话跑 `git` 写操作、`typecheck`、`test`、`build` 或改业务文件。检出未就绪、分支落后或有已知失败时，把真实状态作为输入整体交给 owner，由它在自己的 workflow 内收尾。

## 6. 返回与接续

在本会话收取真实报告并独立核对产物。需要让用户接手时只给实际入口与状态；runtime 任务给 run 与 Tern entry，只有降级执行才给真实工具句柄和报告。后台启动回执不等于交付，当前会话离开后也不虚构自动回调。

`/factory 查看 <任务> 的进度` 走只读分支；`/factory 继续 <任务>，<答复或新要求>` 走对账与接续分支。需要人工确认时返回具体方案，不把“已收到”当作批准。

收到 READY 后按 [receive.md](receive.md) 核对 PR、当前提交、复用证据及 Task Owner 的合并、状态读回与 `/wrap-up` 收尾回执。授权、范围与项目闸门按 [orchestrate.md](orchestrate.md) §5 执行；已经给出的授权无需例行确认。

## 7. 外置工作流引擎（`.graph.json` 路径）

需要持久化步骤状态机与跨模型族独立评审时（如 `delivery-strict`、`feature`、`bug-fix`、`investigation`），使用零依赖 Node.js 引擎（`skills/factory/scripts/engine/cli.mjs`）：

1. **隔离校验**：执行前先运行 `workspace-check --repo <repo> --worktree <wt>` 验证隔离 worktree 与主检出无 tangle；回收前运行 `teardown-check`。
2. **启动与步进**：Task Owner 用 `start --workflow <id> --repo <repo> --worktree <wt> --run <id>` 启动。`dispatch --run <id> --launch` 由 Tern 集成创建或复用可交互会话；需要人接手时，使用返回的 `launch.focus` 参数聚焦原终端块，不再开第二个执行者。agent 与 subagent 把结果写到 `result_path`，由 `collect` 幂等提交；心跳补收已写结果、报告租约超时或非法结果，不以终端关闭作为完成信号。只有人工门仍用 `advance`；`inject --raw` 读取进度与回调。
3. **心跳对账**：定时执行 `reconcile` 零 Token 预检；发现 `suspended_anomaly` 或 `stale_lease` 时再唤醒调度者用 `recover` 临机处理。
