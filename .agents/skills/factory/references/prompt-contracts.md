# prompt-contracts：整任务与预设节点两种派发契约

派发只使用两种契约，不新增第二套 schema，也不把两种契约混在一份提示里。整任务契约描述"一个 owner 要把什么交付出来"；预设节点契约描述"一个已经存在的流程里，这一步只允许做什么"。

## 1. 整任务契约（whole task）

用于 `/factory` 的有界任务：一份完整 workflow 交给一个逻辑 owner，owner 可以在内部再派子代理。

Task Owner 在自己的任务上下文管理专业子代理。架构设计和代码审查分别使用独立上下文；coding 可委派，按文件或隔离工作区划定单写者范围。子代理收到与本步相关的原始意图、验收、固定版本或工作区、允许动作及回传格式，产物和 findings 直接回到 Task Owner。Task Owner 综合设计、审阅和集成 diff、修复 findings，持有工作树、PR、任务状态及完整 `/wrap-up` 的交付责任。具体启用条件由选定 workflow 决定。

| 字段 | 内容 | 要求 |
| --- | --- | --- |
| `intent` | 用户原始目标 | 逐字保留；不改写成计划或批准 |
| `objective` | 结束时必须成立、可判断的结果 | 一句话；能被证据验证 |
| `non_goals` | 本次明确不做的事 | 防止范围漂移；没有就写"无额外限制" |
| `authority` | 允许动作、人类 checkpoint、禁止动作 | 项目 standing、workflow `forbids` 与本次授权取交集 |
| `worktree` | 仓库、独立检出路径、工作分支、基线 | 修改类任务必须用 `wt`（Worktrunk：`wt switch -c` / `wt switch`）创建的独立 linked worktree 并经 `workspace-check` 核验（不用 `agy` Swarm `ws="share"` 替代）；只读可读已确认原路径 |
| `upstream` | 已有 issue/PR/报告/日志与真实 id、URL | 不伪造链接、消息 id 或任务键 |
| `return` | 报告路径、稳定回调地址（run 或 task 键）、结果结构 | 同一地址同一 digest 是同一逻辑派发 |
| `delivery` | 本次交付边界、实际授权与合并条件 | 普通实现交付请求（「修了它」「推进到交付」「合并」）在任务范围内含合并授权；保留 PR-only、design-only、项目闸门及 service 权限。由原会话的 Task Owner 核对当前 head 的 verification、required checks、required review 和 `mergeable`，解决阻塞后合并并读回 |
| `wrap_up` | 交付后的收尾动作与回执 | 交付合并后**必须**执行 `/wrap-up`：合并前提交并验证本任务剩余改动，按项目规则无 merge commit 合并；合并后更新已绑定任务提供方状态并读回，用 `wt remove` / `git worktree` 清理本任务拥有的 worktree 和已合并的本地/远端分支并 `fetch --prune`；回执写落地提交、读回状态与 `/wrap-up` 清理事实（不得仅关闭会话或 `swarm kill`） |
| `blocked` | 何时停、写什么、交给谁 | 真实阻塞与需人决定才停；能自主消解的常规问题先自行处理 |

整任务契约不包含节点身份、`rev` 或 `allowed_outcomes`：这些属于预设节点。

同一 Task Owner 在原会话完成 `delivery` 与 `wrap_up` 并回执；已经给出的授权无需例行确认。协调者只核对回执，实际失败或交接按接收规程处理。预设节点契约仍按各自的 `restricted` 列表执行（含「不越过 gate 合并或发布」），代跑者的动作范围以该节点契约为准。

## 2. 预设节点契约（preset node）

用于已经运行的 workflow 中被派发的单个节点。节点身份由引擎固定，不由执行者推断。`dispatch` 会把下列内容渲染为 `<node-contract>`；手写派发也必须包含同样字段。

| 字段 | 内容 | 要求 |
| --- | --- | --- |
| `run` / `workflow` | 真实 run id 与 workflow id | 取自运行状态，不猜 |
| `node` / `action` / `rev` | 当前节点、action id 与修订号 | 与 `pending_action` 完全一致 |
| `role` | 本次执行角色或子代理 | 与节点声明一致；不临场换角色 |
| `pinned_head` | 本步骤针对的提交 | 取 `prepare` 记录的 head；缺失写 `unknown`，不臆造 |
| `upstream` | 完成本步必需的上游产物与结论 | 只给必要项，不倾倒全部历史 |
| `restricted` | 本步禁止的动作 | 不重新分诊、不新开 workflow、不扩权、不自我批准、不越过 gate 合并或发布、worker 不发 `handoff` 且不夹带裸本机路径 |
| `allowed_outcomes` | 本步接受的 outcome 列表 | 与 `collect` 校验一致；列表外一律无效 |
| `return` | `result_path`、`collect_cmd` 与幂等键 | 写一个 JSON 结果并 collect；重复提交同一 action 是同一结果 |

预设节点契约不包含"再选一个 workflow""重新评估任务类型"这类指令。执行者只完成这一步，并如实返回 `pass` / `fail` / `blocked` / `findings` 中允许的那一个。

## 3. 组合规则与冲突

实际派发按以下顺序组合，后项不得推翻前项：

```text
<node-contract>（仅预设节点）
节点任务说明（node.prompt）
角色章程（<role-charter>）
运行上下文（<factory-todo-progress>、<factory-callbacks>、<sdlc-context>）
<active-findings>（如有）
<factory-result>
```

- **契约优先**：角色章程里"重新分诊""启动一个新 workflow""扩大范围"一类措辞，在预设节点中一律不生效；节点合同是唯一权威。
- **不合并两种契约**：预设节点不是整任务，不享受整任务的重新选路自由；整任务 owner 也不假冒某个节点去绕过 gate。
- **不新增字段体系**：节点合同只是提示层的事实摘要，运行状态、`pending_action` 与 `collect` 校验仍是唯一事实源。

## 4. 责任、对话对象与反职责

| 角色 | 对谁说话 | 职责 | 反职责 |
| --- | --- | --- | --- |
| 人类前台协调者（luna 或当前会话） | 用户、运维群（`hornet`/`watcher`）、调用 Tier-3 子代理 | 把意图翻成三类动作；给结果、进度、阻塞与条件式完成；通过 `factory-cli orders add` 落盘临时本地规则 | 不写业务代码、不直接修改受控 `.factory/`、不把内部标签或原始日志倒给用户、不承诺未核实的 ready |
| Task Owner | 协调者（1-to-1 私聊）、评审/验证节点、内部/共享 Tier-3 子代理 | 整任务时对交付负责，合并、任务状态更新与读回、收尾清理都由它执行；预设节点时只执行该节点 | 不自我批准 `independent_review` / `verifier`；预设节点中不越过 gate 合并或发布；预设节点中不重新选路；不把整任务的合并与状态更新推给协调者；不拉进持久运维群或与其他 Task Owner 群聊 |
| 非阻塞研究员 | 发起它的会话 | 只读调研、定位与方案比较，异步返回结论 | 零项目 runtime、零任务、零写入；不把研究结论当实施授权 |
| Worker / Tier-3 共享子代理（内置 10 角色） | 发起本次调用的上层角色（Task Owner 或持久角色 `luna`/`hornet`/`watcher`） | 10 个内置角色：`architect`（只读架构/契约/并行划分）、`researcher`（只读代码与 git 历史调研）、`dev`（受限路径代码与单测）、`code-reviewer`、`security-reviewer`、`verifier`、`formal-verifier`（高成本不变量形式化验证，TLA+ 引用 `/statechart`）、`doc-sync`、`sre-investigator`、`operator`；按节点合同或调用请求完成单步并仅向调用方回复 `status`/`question` | 仅向调用方回复，不直接联系人类或发 `handoff`；不自我审查或自批门禁；不越权合并或发布；不重分诊、不新开 workflow、不扩权、不手写 `advance`、不进 `ops_group`、不与其他子代理直聊；`dev` 不越界写路径，只读子代理不改业务代码 |
| Reviewer / Verifier | Task Owner | 在 pinned head 上给独立结论或 findings | 不改代码、不自我批准、不扩大接受标准 |
| Hornet | 绑定的人类通道、运维群（`luna`/`watcher`）、每个 Task Owner（1-to-1）、调用 Tier-3 子代理 | 接单、调度、恢复异常、维护单写者、按需调用 `operator` 处理基建异常与站立健康检查；没有 luna 时它就是人类界面 | 不执行实现与产品验证（不跑 typecheck/test/build、不写业务分支）；不启第二个协调者；不把原始日志倒给用户；不给多个 Task Owner 建群广播 |
| Watcher | 持久运维群（`hornet`/`luna`）、调用 Tier-3 子代理 | 只读监控外部信号并提交 `<= 5` 条有证据的提案（`requires_authorization: true`） | 不改代码、不开 PR、不直接派 worker、不自行对外发言、不绕过只读命令守卫、连续失败 3 次即停机熔断 |
| Operator（Tier-3 共享子代理，`assets/agents/subagents/operator.md`） | 仅回复本次调用它的上层角色（`luna` / `hornet` / `watcher` / `task-owner`，`status`/`question`） | 按需执行 `envctl`/配置/doctor/SSH/Tailscale/proxy/bot-smith 与 RSI 健康检查诊断，有实质发现时产出 `<= 5` 条提案 | 无持久会话与 AMG owner；不进 `ops_group`、不发 `handoff`、不调用 `amg_task_create`、不与其他子代理直聊；不削弱治理与合并授权；无发现时保持静默 |

同一逻辑任务只有一个 owner、一个写者。评审与验证结论回到 owner；owner 决定修订或交付；只有真实人类决定才回到前台。项目特定领域子代理（例如用于零真实数据脱敏与 PII 剥离的 `data-sanitizer`）可按项目放在 `.factory/agents/subagents/` 下，遵循相同的 Tier-3 硬边界。

协调者兼任前台时，对话与派发同属职责：派发后在原通道给出 run 引用、owner 与预期产物，执行耗时不等于可以不回复。

## 5. 与既有文档的关系

- 运行输入字段与外部 runtime 组装见 [brief.md](brief.md)；本文件只定义两种提示契约的边界，不复制字段来源表。
- 角色 schema、模式与并发见 [role-modes.md](role-modes.md)；本文件不新增角色类型。
- 硬规则、单写者与合并授权见 [rules.md](rules.md)；冲突时以 `rules.md` 为准。
