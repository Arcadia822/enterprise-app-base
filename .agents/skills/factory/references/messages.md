# notify 与 ask 消息

Channel provider 按本文件的约定渲染消息。可直接填充的通知、提问与卡片样例见[消息模板](message-templates.md)。

## notify

用于交付通知、状态变化、进度汇报、讨论汇总。一张卡只讲一件事；多个结论就发多次，或合并成同一 Task 线程里的一条。通道声明卡片能力时，交付、进度里程碑与待决策用卡片同步（见下节）；短问答用文本。

## 通信边界

- 主动外发只在四类事件上发消息：真实阻塞、需要人决定、交付结果、真实合同差量（范围、授权、输入变化）。进度播报、状态催问、"还在跑"和重复确认自己刚报过的内容都不发。
- 人主动发来的消息不属于播报，**必须在同一轮回复**：要么直接给结论/事实，要么给派发结果（owner、run 引用、预期产物）。没有可做的事也回一句已核实的现状；不能看到了就静默。
- 回复真人来信走 channel mode：`channel listen` 给出的每条消息带 `event_id`。在飞书通道回复或主动通知卡片时，通过 `amg_send` 传 `card_spec`（或在 CLI 中使用 `channel notify --format card --transport amg_send [--event-id <event_id>]`）；单行纯文本回信走 `channel notify --task <键> --event reply --message <正文> --event-id <event_id>`（或 `amg_send` `render_mode: "text"`）。`message_id` 是平台消息 id，不是回信地址；纯文本缺 `event_id` 时 adapter 报 `channel_reply_required`，不会静默改成开线程。
- 收件地址必须真实可达：当前会话、已核实的交互入口，或派发时已授权的通道。不编造会话、消息 id 或"稍后转发"；没有地址就写报告并说明缺项。
- 状态是只读事实：需要知道进度就按原地址读回（任务、运行、报告、PR），不向在途 worker 索要摘要，也不因它没回报就判定失败。
- 接管、换宿主或回收运行前，先清点旧回执（原运行状态、已发 checkpoint、真实答复与批准来源），再决定是否发新消息。

## ask

- `from`（计票范围）与 `approve_from`（谁的回答构成批准）**分开**：在 `from` 内但不在 `approve_from` 的人只计票。
- 带 `approve_from` 的 ask **不写自动默认动作**；计数满足而批准未决时保持待决。
- 把问题问全：人不需要回翻上下文就能回答。

## 调用形态

| 动作 | CLI | input 键 |
|---|---|---|
| 通知 | `channel notify` | `{channel, task, event, message?, event_id?}`：`message` 是渲染好的正文，`event` 标明这类通知（交付、进度、讨论汇总等）；回复真人来信时 `event_id` 必填（见下） |
| 提问 | `channel ask` | `{channel, task, question, options[], default?, from[], complete, approve_from?, on_timeout?, sla?}` |
| 收发件 | `channel listen` | `{channel, since?}`：`since` 是该 provider 的增量 token；每条消息带 `id`（平台消息 id）与 `event_id`（AMG 事件 id） |
| 读回 / 关闭 | `channel ask` | `{op: "get" \| "close", ask_id: "<ASK_ID>"}` |

位置参数同样可用（如 `channel ask get ASK-1`）。键名以该动词的 `--help` 为准。

provider 自己负责把正文与目标地址交给外部系统（聊天 id、分页 token、时间窗等），这些是 provider 的内部细节：**核心不建模跨系统统一游标**。凭据只从 env 取（`app_id_env` / `app_secret_env` 或 `access_token_env`）。

卡片不改变上面的语义，只影响呈现。发卡片仍走 `channel notify` / `channel ask`；`format: card` 或 provider 自己的 `card` 规格只影响呈现；provider 没有卡片能力时如实报告并退回文本。卡片按钮到达后先成为 **durable receipt**，不是答复、批准或命令：只有真实身份、原始 ask 记录和完成规则都对上，调用方才计票；批准类 ask 的点击本身永远不能置 `approval`。没有事件订阅的 provider 必须如实报告 `card_actions.available: false`，由可信宿主把回调投给 provider 的 ingress，不能用轮询聊天历史冒充点击。

## 卡片（provider 声明 `cards` 能力时）

卡片与文本分离。飞书通道的所有通知、进度汇报、待接手决策与任务清单均通过 `amg_send` 传单一标准 `card_spec`（或 `channel notify --format card --transport amg_send`），单行短确认使用 `render_mode: "text"` / `format: text`。卡片渲染失败时返回明确错误。AMG 的接入规格见 [AMG integration](../integrations/amg/README.md)，完整字段与样例见 [消息模板](message-templates.md)。

- 唯一标准 `card_spec`（单行头部，无副标题/无标签）：进展汇报卡组合 `title?`、`status?`（`active|done|blocked|error`）、`template?`、`revision?`、`resolved?`、`summary?`、`epics[]`（配色 + 图标 + 百分比，不用进度条）、`other_tasks?`（零散任务，无百分比/无进度条）、`body?`、`blockers?`（仅非空时渲染，严禁输出「阻塞 · 无」）、`tasks[]`（默认折叠，严格单行）；待接手卡聚焦单数 `handoff`（每卡最多 1 项，不混入 `epics`/`other_tasks`，自动加专用前缀与配色，选项纯中文不露 `opt.id`，仅留实际操作按钮与可选外链）。
- `tasks[]` 严格每条单行、按接手紧迫度排序（`waiting → blocked → running → queued → paused → backlog → done`），且默认折叠（`expanded: false`，仅显式 `tasks_expanded: true` 展开）；绝不输出 `env`/`harness`/`model` 等机器或运行时标签，严禁在卡片中透出内部 ID（`tsk*`/`evt_*`/`tmr_*`/`sub_*`/`om_*`/`tern-*`）。
- 原地刷新与已处理锁定走 `amg_send` `mode: "update"` + `message_id`；`resolved` 在顶部渲染唯一灰色已处理横幅、禁用回调按钮并保留 `open_url` 链接可点。

## 收到的消息里要读什么

`channel listen` 返回**真实作者身份**：`author: {id, type, id_type}`。分诊与计数都基于它：

1. 用 `author.id`（配合 `id_type`）对照 `members[].identities`，判断这是谁：名单内的人、名单外的群成员，还是外部系统。
2. 只有 `members` 里的人在 `from` 范围内才能计票；只有 `approve_from` 内的人的肯定回答才是批准。
3. 认不出身份的消息按"名单外讨论"处理：可以参与讨论，不计票、不构成批准、也不作为控制请求的执行依据。

Channel provider 只负责收发消息与线程，**完成规则与去重计数在 CLI 核心**：provider 声明自己具备哪些能力（身份、状态、制品、线程），做不到的那项就是不可用并在每轮报告里点名。没有线程概念的 IM 仍能 ask 与 notify：把一条消息关联到 Task 即可。
