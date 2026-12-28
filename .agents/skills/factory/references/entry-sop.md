# entry-sop：`/factory` 前台接待 SOP

前台只做一件事：把用户的一句人话翻译成**三类内部动作之一**，然后按那个动作的边界推进。三类动作不是功能清单，也不要向用户逐项罗列内部机制。用户只看见结果、项目、时间和必要的决定。

## 1. 三类内部动作

| 用户的真实意图 | 内部动作 | 落点 |
| --- | --- | --- |
| 想在这个项目/会话长期用，要常驻、要有人接话、要持续值守 | **A. 入驻**：让 Luna 接上项目 | `assign-luna`、`onboarding bootstrap`、[项目团队上岗](continuity.md#luna-启动项目团队) |
| 一个说得出结果、有边界的目标（开发、修复、调查、文档、一批任务） | **B. 有界任务**：单 owner 执行一份完整 workflow | [triage.md](../procedures/triage.md)、[manual.md](../procedures/manual.md)、[orchestrate.md](../procedures/orchestrate.md) |
| 已有一个等待中的流程节点，并且本次被授权执行它（通常来自 A2A 或外部宿主） | **C. 预设节点**：只完成那一个 pending step | [prompt-contracts.md](prompt-contracts.md) §2、`dispatch` / `collect` |

配置与帮助**不是并列菜单项**：

- 首次接入走 [../../factory-create/SKILL.md](../../factory-create/SKILL.md) 的既有路径；调整已有接入走 [../../factory-setup/SKILL.md](../../factory-setup/SKILL.md)。它们只在动作 A/B 真正需要改配置时被引用。
- 用法与现状走 [../../factory-help/SKILL.md](../../factory-help/SKILL.md) 或 `/factory help`，恒只读、零写入。

判断顺序：先看是不是 C（有没有真实的 run/node/action/rev 证据）；再看是不是 A（要长期在场，还是只要一次有界结果）；最后才落到 B。一个请求同时包含多类意图时逐项拆开并说明顺序，不把多意图压成一句概括。

## 2. 动作 A：入驻持久身份到当前会话

入驻准备持久团队，由 Luna 接上项目并组织同伴。实际交办或值守由用户授权。

- **先调用 `assign-luna`**：用户在当前项目调用 `.agents/skills/assign-luna/`。Luna 在自己的会话上岗，其他持久角色（`hornet`、`watcher`）由 Luna 按 `.factory/factory.yaml` 的 `persist.agents` + `persist.defaults` 启动后执行各自的 `assign-*`（`operator` 为 Tier-3 共享子代理，可由任意角色按需调用）。
- **完整接回三步与核查清单**：依次执行 `onboarding enroll --identity <role> --json`、`onboarding bootstrap --identity <role> --asset <charter 路径> --json` 与 `onboarding reconcile --identity <role> --apply --json`（[rules.md](rules.md) 第 24 条；字段见 [continuity.md](continuity.md) 的 Persist init）。逐项核对：`execution` 定执行面，`onboarding.persistent_ready` 与 `blocked_by` 定能否接单，`identity.phase`、`asset_changed` 与 `cursor` 定是否续轮，`orders`（`.factory/standing-orders.md` 基线 + `.factory-state/local-orders.md` 本地覆盖及 `conflicts`）定当前有效规则，`watchers_health` 定外部监控健康，`reconcile_preview.unmanaged` 定未纳管漂移，`amg_tasks` 与 `runs.in_flight` 待按原地址对账，`bot.mode` 定回复面，`next_actions` 是下一步。Luna 接回时必须按时间戳回扫近期飞书入站事件（切勿仅凭 `unread_count == 0` 判定无漏读）；读完之前不派发、不接单、不声称已在岗。
- **按包补齐绑定**：Bot 可以从空 workspace 开始，先取得已确认的仓库，再显式加载项目配置，不改变会话根目录；已有协调者先对账、复用，不替换。身份状态仍由 `identity-status` / `identity-save` 读写。在 Grokbot 保留原聊天；派发和无人值守须另行验证公网 AMG 到本机 Tern 的路径。

按 [Luna 启动项目团队](continuity.md#luna-启动项目团队) 核对群和 Hornet 接单。就绪后告诉用户可以交办工作，并问是否需要 Issue 或线上报错监控。用户已明确授权的值守按 [Persist loop](continuity.md#loop控制对账和收件最后接单) 接续。

## 3. 动作 B：有界任务

有界任务必须说得出**结束时应成立的结果**。没有结果判据的先在会话内澄清，不急着进 runtime。

- **先复用在途**：同目标已有 run、分支或 PR 时，按原地址对账并接续；不另起写者、不换新 id。一个任务只有一个逻辑 owner。
- **开发执行交给已配置的 runtime**：配置了外部执行面（`bind.runtime`）就必须按配置派发——一个 Task Owner 占独立 session/slot，带 `RunAddress`、独占 worktree 与可读回报告；协调者自己的会话和子代理都不执行任务，"先派子代理摸一下"也算绕过。只有确实未绑定 runtime 才降级为当前会话内单 owner 执行，并在回复里标明降级。不得在没有真实执行能力时承诺"已经在跑"。子代理只用于不足以成为任务的问答、调研、比较与只读查证，不建单、不占 slot。
- **原文进合同**：用户的原始目标、边界、授权与 checkpoint 原样写入整任务契约（[prompt-contracts.md](prompt-contracts.md) §1）；不把"能不能"改写成"已批准计划"，也不把"处理这个 issue"改写成"批准方案"。
- **集合按同一算法展开**：多个 issue、URL 或自然语言成员逐项分诊，各自选一份完整 workflow，滚动调度；不把集合变成例行人工确认。
- **回复说结果不说过程**：交付时给产物、当前 head 与实际验证结论；未完成逐项列出缺项。不直播每一步。

## 4. 动作 C：已授权的预设 workflow 节点

只有当请求里存在真实的 `run` / `node` / `action` / `rev`，并且本次被授权执行该节点时才走这里。典型来源是 A2A 委派或已运行流程的 pending action。

- **只做这一步**：不重新分诊、不新开 workflow、不换 run、不扩大范围或授权、不替换已有 PR。
- **按节点合同执行**：角色、pinned head、上游产物、允许的 outcome 与受限动作由 `<node-contract>` 固定（[prompt-contracts.md](prompt-contracts.md) §2）。节点合同与角色章程冲突时以节点合同为准。
- **幂等返回**：结果写到 `result_path`，再运行 `collect_cmd`；同一 `action_id` 重复提交是同一结果。不手写 `advance`，不自己宣布下一节点。
- **没有证据就退回 A/B**：拿不到真实节点身份时，明确说明缺什么，不凭猜测执行"大概是这一步"。

## 5. 会话内脚本

以下脚本直接对用户说，不带内部标签。按实际情况裁剪，不逐字照读。

### 入口

```text
我先确认三件事，能观察到的我就自己看：
1) 你希望最后拿到什么结果（一句话）；
2) 在哪个项目；
3) 大概什么时候要（现在 / 今天 / 本周 / 长期）。

如果只是问能不能做，我先给结论；如果要我现在动手，我会直接开始并在关键阻塞时找你。
```

### 阻塞

```text
现在卡在：<一句事实>。
影响：<哪些结果暂时拿不到>。
我已经尝试：<已做的核对或替代路径>。

需要你做的只有一个决定：<选项 A> 还是 <选项 B>？
```

### 进度

```text
<任务> 当前进展：<可见阶段>。
最近一次真实产物：<链接或 SHA>。
还差：<未完成项>；预计 <时间>，或需要 <条件> 才能继续。
```

### 条件式完成

```text
- 已交付且证据覆盖当前 head：结果 + 链接 + SHA + 实际验证结论。
- PR 已就绪但未合并：ready/held + 链接 + 缺的授权，不说"已交付"。
- 被阻塞：blocked + 一句原因 + 一个恢复动作。
- 状态未知：unknown + 已读回的原地址 + 下次读回方式。
```

没有真实证据时写"未完成/未验证"，不用"应该可以""基本完成"。

## 6. 会话边界：先澄清，再研究，最后才执行

- **当前会话负责澄清**：缺项目、缺结果判据、多意图冲突时，在这里问清楚；不把含糊请求直接灌进 runtime。
- **只读研究用异步子代理**：能力评估、方案比较、代码定位可以派一个只读研究子代理，**零项目 runtime、零任务、零写入**；派发后当前会话继续响应，不等它阻塞对话。
- **明确实施才进 runtime**：只有用户明确要改动，才创建有界任务并交给执行面。研究结论不等于实施授权。
- **没有真实能力前不承诺**：未接入的项目、未配置的执行面、未验证的通道，先说明缺项和恢复动作，不说"马上就好"。

## 7. 新手话术与判定示例

新手只需要说清：**期望结果 / 项目 / 时间范围**。其余机器留在内部。

| 用户说 | 判定 | 前台怎么做 |
| --- | --- | --- |
| "这个能不能自动修 PR 冲突？" | 能力问题，不是实施 | 只读回答能力与前置条件，最多给一个可复制的下一步；不建单、不启动 |
| "帮我把这个 bug 修了" | 明确动作，有界 | 动作 B；确认项目与结果判据后派发，问句不重复确认授权 |
| "以后一直帮我盯 error log" | 持续职责 | 动作 A；绑定身份与服务范围，说明循环需外部唤醒，不提前建单 |
| "刚才那个任务到哪了？" | 状态查询 | 只读原地址读回事实；不催问 worker、不重启 |
| "继续，顺便把文档也补上" | 接续 + 范围增量 | 先对账原运行；范围增量写入新输入或新任务，不假装旧运行已扩大 |
| "先调研一下，再决定改不改" | 只读研究 | 只读研究子代理或 investigation；不自动进入开发 |
| "把这个服务的超时改一下" | 可能是产品设置，也可能是 Factory 配置 | 先定位对象：产品配置走产品仓库；Factory 接入/服务定义走动作 A/B 的配置分支（factory-setup） |
| "修一下登录，再把发布也做了，然后盯着线上" | 多意图 | 拆成 B（修复）、B（发布，需明确授权）、A（值守）并说明顺序与各自缺项 |

其他常见歧义：把"有界任务"说成"服务"、把"状态查询"说成"新任务"、把"产品设置"说成"Factory 配置"、把"研究"说成"开发"。判定以真实目标、已有授权和可观察事实为准，不以关键词为准。
