# AMG Channel

由 `bind.channel: amg` 选择。Factory 不持有飞书 app、tenant token、chat id 或事件订阅，也不直接调用 `open.feishu.cn`。所有发送与回调都走已登记的 AMG lark App：

- 回复真人来信（**channel mode**）：`amg tool lark_reply`，输入 `event_id` 与 `content`；Core 先预检 owner 绑定、该事件确实唤醒过本 session、且是私聊，任一项不满足即拒绝，且不发生平台调用。
- 交互卡片与原地更新（**amg_send**）：`amg_send`（`format: "amg.message.v1"`）通过 `card_spec`（推荐）或 Schema 2.0 `card` 支持主动外发（`mode: "send"`）、回复入站事件（`mode: "reply"` + `reply_to_event_id`）及原地 PATCH 更新已发卡片（`mode: "update"` + `message_id`）；单行纯文本确认使用 `render_mode: "text"`。卡片严格遵循 Feishu Schema 2.0（不含 v1 的 `config.update_multi`）。
- 线程消息与卡片（**thread mode**）：`amg tool lark_thread_open`（可选 `card`），AMG 把消息或卡片回复到本会话自己的 thread。
- 收回调：AMG 的 `card.action` 事件，由可信宿主交给 `receive.ts` 校验。
- 凭据、owner DM、lane 单写者、平台幂等键都在 AMG；Factory 只提供文本/卡片内容和稳定的 `--operation-id`。

没有直连 fallback。AMG 缺少 `card` 或 `card_message_id` 时，适配器返回 `amg_card_unsupported`，不会降级成文本或飞书直连。

## 通道模式（channel mode / thread mode）

人机之间有两条不同的 AMG 通道，用途不互换：

- **channel mode** = AMG `bot_channel`：用 `lark_reply` 在**同一条飞书私聊会话**里回复唤醒了本 session 的那条真人来信。这是人对人（编排、持续职责、checkpoint、阻塞决策）的默认通道。
- **thread mode** = `lark_thread_open` 建立的 per-session 线程：只是**临时工作 lane**（阶段进展、工作记录、卡片），不是「我回复了你」。

默认与边界：

- 编排、持续职责与 checkpoint 的人对人回复默认走 channel mode（`channel_mode: bot_channel`）。纯文本回复走 `lark_reply`（需带真实 `event_id`）；交互卡片与原地更新（`mode: "update"`）走 `amg_send`（`format: "amg.message.v1"`, `render_mode: "card"`，遵循 Feishu Schema 2.0，禁传 v1 `config.update_multi`）。
- 没有 inbound event 时不得静默开线程充作回复；`channel_mode: thread` 与 `lark_thread_open` 仅作临时工作 lane，且只在明确要求或 workflow 允许时使用。
- 三级事实分开报告，从不合并：`supported`（App manifest 声明 `bot_channel`）、`bound`（资源以 `explicit-owner` 绑定到 owner）、`verified`（Core 记录了真人入站唤醒 + 同一会话的发送回执）。只读事实来自 `amg tool amg_channels`。
- 宿主选择：已有原生用户通道时默认沿用；没有原生通道或用户明确指定飞书时选 AMG `bot_channel`。跳过 IM 不阻断内部 AMG Task 与群组通信。

## 配置

```yaml
bind: {channel: amg}
integrations:
  amg:
    session_env: AMG_SESSION_ID   # 可选，默认 AMG_SESSION_ID
    channel_mode: bot_channel     # bot_channel | thread；缺省 bot_channel，thread 只在明确要求时使用
    # session_id: <显式 session id> # 与 session_env 二选一
    resource_id: <AMG lark App 的具体资源 id>  # 用于跨资源回调校验；也是 channel mode 选定 bot_channel 资源的依据
    cards_dir: .factory-state/cards            # 可选
    allowed_operators: [ou_...]               # 可选；与 members[].identities 合并
    ingress_host: amg                          # 可选，默认 amg
    ingress_secret_env: FACTORY_CARD_INGRESS_SECRET  # 可选；设置后回调必须 HMAC
    timeout_ms: 60000
```

`session_id` / `AMG_SESSION_ID` 是调用 AMG tool 的主体（`agy` 宿主未导出 `AMG_SESSION_ID` 时，适配器自动回退读取 `ANTIGRAVITY_CONVERSATION_ID`）；`channel notify/ask` 必须在有该 session 的宿主里运行。没有 session 时返回 `amg_session_required`，不尝试其它发送方式。

旧项目 `bind.channel: feishu` 已退役，`factory-cli migrate --apply` 会改写为 `amg`，删除 `integrations.feishu`（包括 `chat_id` / `app_id_env` / `app_secret_env`），并补上 `integrations.amg.session_env`。迁移后仍需在 AMG 里确认对应 lark 资源已登记、已绑定。

迁移：已有 `bind.channel: amg` 项目在 AMG 尚未提供 `amg_channels` / `lark_reply` 时，先显式设置 `channel_mode: thread` 保持旧行为；缺省值不会静默回退，check 会报 `amg_channels unavailable`。升级 AMG 并完成一次真实双向收发后再切回 `bot_channel`。

## CLI 映射

| 动词 | 核心字段 | AMG 行为 |
| --- | --- | --- |
| `listen` | `channel`、`since?`、`limit?` | `amg tool amg_app` 读 lark 事件；文本消息映射为 `messages`，每条带 `id`（平台消息 id）与 `event_id`（AMG 事件 id，`notify` 回复时要带的就是它）；载荷缺失的事件先用 `amg_open` 补全；`card.action` 单独计入 `card_actions`，不混进聊天历史 |
| `notify` | `channel`、`task`、`event`、`message?`、`format?`、`title?`、`card?`、`event_id?`、`message_id?`、`transport?` | 默认 `format: text`：`channel_mode: bot_channel`（缺省）且带真实 `event_id` 时用 `lark_reply`，在同一私聊里发普通文本，结果带 `mode: "bot_channel"`、`conversation_id` 与 `verified`（未通过核对时原样透出 `verification_problem`，仍不重发）；缺 `event_id` 报 `channel_reply_required`（`outcome: none`，不发生任何工具调用）。`format: card` 带 `transport: amg_send` 时经 `amg_send` 直发/回复并写入 `FileCardStore`（支持后续回调校验）；带 `message_id` 时经 `amg_send` `mode: "update"` 原地更新；默认不传 `transport` 时走线程 lane（`lark_thread_open`），返回 `mode: "thread"` 与 `lane_note`，要求返回 `card_message_id` |
| `ask` send | `op: send`、`task`、`question`、`option[]`、`from[]`、`complete`、`approve_from?`、`sla?`、`format?`、`transport?`、`event_id?` | 默认 `format: card`；卡片选项带 Factory 回调 value 并写入 `FileCardStore`。`transport` 默认 `thread`（线程 lane），传 `transport: amg_send`（可选 `event_id`）时走 `amg_send` DM 卡片并沿用同一 `FileCardStore` 与回调校验契约 |
| `ask` get/close | `op`、`ask_id` | 只读/关闭本地 durable ask 记录；`approval` 恒为 `false` |

`--dry-run` 只渲染计划，不调用 AMG、不写 store、不发送。`notify` 文本路径保留；卡片失败时明确报错，不改写为文本。

channel 的 check 输出（`integration check`、`doctor --live`、`onboarding verify` 各自读取的同一份事实）按下面字段报告，不合并成一个布尔：

- `channel_mode`：当前配置的通道模式。
- `bot_channel`：`supported` / `bound` / `verified` / `owner_id`，分别对应 App 声明、显式 owner 绑定与 Core 记录的双向证据。
- `text_contract`：`{tool: "lark_reply", requires: "event_id"}`；`card_contract` 仍是 `lark_thread_open`。
- `checks[0].ok`：channel mode 要求 `supported && bound && verified`；thread mode 退回「lark app 已启用」。`amg_channels` 不可用时 `ok: false`、`live_ready: false`、`detail: "amg_channels unavailable"`，不抛错。
- `next_action`：只有未就绪时出现，`kind: human | config` 指明谁要做什么；仅 `bound` 或仅出站发送都不算就绪。
- `channel_reply_required`：线程消息、卡片与仅出站发送都不会让 check 报就绪；`notify` 在 bot_channel 模式缺 `event_id` 时抛这个错误（见上表），补上 `event_id` 才可能产生一次 channel 回复。

## 卡片模板（`cards.ts`）

纯函数实现单一标准 `card_spec` 契约，不依赖 Feishu/AMG SDK，也不含 operator 专属命令、内部 ID、路径、机器名或链接：

- 唯一标准形态（单行头部无副标题/无标签，无多套 `kind` 分支）：进度汇报卡组合 `title?`、`status?`（`active | done | blocked | error`）、`template?`、`revision?`、`resolved?`、`summary?`、`epics[]`（每项含 `title`/`progress?`/`color?`/`icon?`/`summary`，自动轮换配色与图标，百分比数字不画进度条）、`other_tasks?`（零散任务，无百分比/无进度条）、`body?`、`blockers?`（仅非空时渲染并升级头部为 `orange`，绝不输出「阻塞 · 无」）、`tasks[]`；待接手卡聚焦单数 `handoff`（兼容 `handoffs` 最多 1 项，不混入 `epics`/`other_tasks`），头部自动加专用前缀与颜色（`🙋 待你决策 · ` / `🛠 待你操作 · ` / `⛔ 异常待处理 · ` / `☑️ 已处理 · `），`decision` 选项纯中文展示（支持 `button_label`、`recommended`，绝不显示 `opt.id`），`detail` 与 `steps` 均支持字符串或字符串数组，按钮区只保留实际操作按钮与可选 `open_url` 外链（无「稍后提醒」/「刷新」）。
- `tasks[]` 仅接受业务字段（`issue`/`id`/`title`/`state`/`progress`/`note`），含 `backlog` 状态，**绝不渲染 `env`/`harness`/`model` 机器或运行时标签**；每条严格单行渲染、按接手紧迫度排序（`waiting → blocked → running → queued → paused → backlog → done`），且**默认折叠**（`expanded: false`），仅显式 `tasks_expanded: true` 时展开。需要人接手的事项通过独立聚焦的 `handoff` 卡呈现。
- `resolved`（或 `handoff.resolved`）只在正文顶部渲染唯一一条灰色已处理横幅、置灰接手框并禁用回调按钮，同时**保留 `open_url` 超链接按钮可点击**；收到 `card.action` 后通过 `amg_send` `mode: "update"` 原地锁定原卡片按钮。元素预算 190、负载预算 24000，超限报错不截断。
- Schema 2.0 约束：不传 v1 `config.update_multi`（否则飞书返回 `200621`），`header.title` 必须为 `{tag: "plain_text", content}` 对象。
- 固定中文文案保留竖屏排版；Epic、任务、阻塞、问题、选项与链接全部由调用方提供。

## 发送、ACK 与去重

1. 渲染卡片，生成 `card_id` / `nonce`。
2. 在 `<project>/.factory-state/cards/issued/` 写入 `sending` 记录。
3. 用稳定的 `--operation-id` 调用 `amg tool lark_thread_open`，参数含 `content`、`title`、`card`。这是 thread lane 的卡片发送流程；channel mode 的纯文本回复走 `lark_reply`，不经这里。
4. AMG 返回 `card_message_id`、`message_id`、`thread_id`、`chat_id`；只有拿到 `card_message_id` 才把记录转 `issued`。缺失就是 `amg_card_unsupported`，不是成功。
5. 发送失败或输出不可读时记录 `unknown`，要求对账；不自动重试、不直接重发。

AMG 自己持有平台 uuid/幂等键；Factory 的 `--operation-id` 让同一逻辑调用在 AMG 侧可去重。

## 回调：AMG event → durable receipt

AMG lark App 把按钮回调归一化为 `card.action` 事件。Factory 不轮询聊天历史冒充点击：

```bash
bun skills/factory/integrations/amg/receive.ts --project <repo> < envelope.json
```

信封：

```json
{
  "event": {
    "type": "card.action",
    "resource_id": "<AMG lark resource id>",
    "data": {
      "operator": "ou_…",
      "message_id": "om_…",
      "chat_id": "oc_…",
      "action": "{\"v\":1,\"card\":\"hc_…\",\"nonce\":\"…\",\"op\":\"decision.choose\",\"task\":\"FAC-2\",\"key\":\"ask_…\",\"opt\":\"1\"}"
    }
  },
  "ingress": {
    "host": "amg",
    "event_id": "evt_…",
    "received_at": "…",
    "operator": {"id": "ou_…", "type": "user", "id_type": "open_id"},
    "message_id": "om_…",
    "resource": {"instance": "<AMG lark resource id>", "chat_id": "oc_…"},
    "attestation": {"alg": "hmac-sha256", "signature": "<hex>"}
  }
}
```

回调默认必须带 HMAC：`ingress_secret_env`（默认 `FACTORY_CARD_INGRESS_SECRET`）未设置时 `receive.ts` 返回 `ingress_secret_required`；签名对象是 `attestationPayload(envelope)`（键排序的 `{event, ingress}`，去掉 `attestation`）。签名不符直接拒绝。只有显式 `allow_unverified: true` 才允许写 `unverified` 回执，且**不计票、不算批准、不可执行**。`ingress.host` 必须是配置的 `ingress_host`（默认 `amg`），事件 `resource_id` 必须等于 `resource_id`。

校验顺序：

1. 事件类型必须是 `card.action`；AMG 文本消息不是点击。
2. operator 必须在 `allowed_operators` / `members[].identities` 名单内，类型为 `user`（App/bot 拒绝）。
3. 按钮 value 必须是白名单字段；`verified`、`approve`、`authority`、`command`、`operator` 等注入直接拒绝。
4. card 必须是本 store 发出的、`status: issued`、有 AMG ACK `message_id`；事件 `message_id` 必须一致。
5. `resource.instance` / `chat_id` 必须与发出时记录一致；跨资源拒绝。
6. `task` / `key` / `opt` 必须命中原卡片的 handoff 与选项；已 resolved、已关闭的 ask 拒绝。
7. 同一 `(card, op, task, key, opt, message, operator)` 只有一个 receipt；`O_EXCL` claim 保证并发只有一个写者，重复点击返回原 receipt。

**点击不是批准。** receipt 恒定 `authority:false`、`approval:false`；`counts_toward` / `eligible_approver` 只在 ingress attested 时可能为真。计票、完成规则与批准仍由 caller 依据原始 ask 记录判定。

## 回执与执行分离

`receive.ts` **不执行任何命令**。它只写 durable receipt，并返回 `execution: {status: "unsupported"}`。执行必须由宿主代码显式提供 `CardExecutor` 并调用 `executeReceipt(store, receipt, executor)`；receipt 必须是 `attested`。没有 executor、op 不支持、receipt 未认证时都明确 `unsupported`，不会跑 shell。

## 共享契约

```ts
import { renderCard, type CardSpec } from '<factory>/integrations/amg/cards.ts';
import { decodeAction, parseCallbackEvent, recordClick, executeReceipt } from '<factory>/integrations/amg/actions.ts';
import { FileCardStore, resolveCardsDir } from '<factory>/integrations/amg/store.ts';
```

`adapter.ts`（AMG 发送）与 `receive.ts`（AMG 回调）是两个真实调用方，共用同一模板、store、按钮编码与校验，没有第二套实现。

## 边界与验证状态

- **Offline verified (`adapter.ts` / `receive.ts` / `cards.ts`)**：AMG tool 参数与 ACK、`amg_card_unsupported` 拒绝、文本与卡片发送、callback 校验、重复/跨资源/注入拒绝、HMAC attestation、receipt 与执行分离。
- **Live runtime dependencies**：真实 AMG gateway 需启用 `bot_channel` / `lark_reply` / `amg_send`（Schema 2.0 卡片与 `mode: "update"` PATCH）及 `card.action` 投递；若适配器 `notify` 走 `channel_mode: thread` 或 `format: card`，仍经 `lark_thread_open` 进线程 lane。
- **Trust boundary**：`verified` 由 AMG Core 记录，Factory 只透传，不自行判定；按钮回调只以卡片/nonce/operator/message/resource 绑定与 attestation 校验，不将 `source.verified` 当作授权。
