# 消息模板

按实际收件通道选择**唯一标准 `card_spec` 卡片**或纯文本。用已核实的事实填充，省略不适用的字段；**严禁**透出内部 ID（`tsk*`、`evt_*`、`tmr_*`、`sub_*`、`om_*`、`tern-*`、session UUID、worktree 路径）和机器/运行时名（`box-c1`、`本机`、`host-*`、`env`/`harness`/`model`），只保留业务可见编号（如 `FAC-*`、`PR #*`）与人话结论。

## 飞书通道（`amg_send` + 单一标准 `card_spec`）

发往飞书资源（`feishu_*`）的所有汇报、进展同步与待接手决策均使用同一套标准 `card_spec`（Feishu Schema 2.0，不含 v1 `config.update_multi`）。单行短确认使用 `render_mode: "text"`；原地刷新或锁定已处理卡片使用 `mode: "update"` + `message_id`。

```json
{
  "format": "amg.message.v1",
  "target": "<feishu_resource_id>",
  "mode": "reply",
  "reply_to_event_id": "<event_id>",
  "card_spec": { "...": "..." }
}
```

### 标准 `card_spec` 字段（唯一模板）

- **单行头部（无副标题、无标签）**：`header` 只有 1 行 `title`（最多 80 字符）和极性颜色 `template`（不渲染 `subtitle` 或 `tags`）。
  - 进展汇报卡：`title?`（缺省 `📋 进展汇报`）、`status?`（`active | done | blocked | error`）、`template?`（缺省 `error`→红、`blocked`/非空 `blockers`→橙、`done`→绿、默认→蓝）。
  - 接手卡（含 `handoff`）：自动加专用前缀与颜色——`decision` 为橙色 `🙋 待你决策 · …`，`action` 为橙色 `🛠 待你操作 · …`，`error` 为红色 `⛔ 异常待处理 · …`，已处理为灰色 `☑️ 已处理 · …`。
- **`revision?`**：顶部灰色更新行（`mode: "update"` 时使用，如 `"17:30 · 第 2 次更新"`）。
- **`resolved?`**：顶部**唯一一条**灰色已处理横幅（`☑️ <文案>`，绝不重复渲染），自动置灰接手框、禁用回调按钮、去掉 `confirm`，并保留 `open_url` 外链按钮可点击。
- **`summary?`**：1 句结论先行人话摘要（可选）。
- **`epics[]`**：按 Epic 分组的进展段落，`{title, progress?, color?, icon?, summary}`。
  - 渲染为 `<font color='<color>'><icon> **<title> · <progress>**</font>：<summary>`（数值如 `85` 自动格式化为 `85%`，省略 `progress` 时不显示百分比）；未指定 `color`/`icon` 时自动轮换配色 `['purple','blue','indigo','turquoise','wathet','orange']` 与图标 `['🔑','📊','🚀','🧩','⚙️','📌']`。
  - **不使用进度条**（仅用百分比数字与人话进展）。
- **`other_tasks?`**：不属于任何 Epic 的零散任务，与 `epics[]` 并列；支持字符串或 `{title?, icon?, color?, summary}`（默认 `<font color='grey'>📌 **其他任务**</font>：<summary>`）。**不加百分比、不加进度条**，为空时省略。
- **`body?`**：可选补充正文（字符串或字符串数组），用于临时通知或简短补充说明。
- **`blockers?`**：阻塞项（字符串或字符串数组）。**仅在确实存在阻塞时填写，无阻塞时必须省略，严禁输出「阻塞 · 无」**。非空时渲染 `<font color='red'>🚧 **阻塞**</font>：…`，并将默认头部极性升为 `orange`。
- **`handoff?`**（单数优先；兼容 `handoffs` 最多 1 项，二者不可同传）：**每张卡最多 1 个待接手事项**（多个接手事项分开发卡），且**接手卡保持聚焦，不得混入 `epics` / `other_tasks`**。
  - 支持 `decision` / `action` / `error`；字段含 `issue?|id?`、`title`、`task?`、`key?`、`waiting?`、`snoozed?`、`resolved?`、`if_ignored?`、`detail?`（字符串或数组）、`steps?`（字符串或数组）、`link?`。
  - `decision` 的 `options[]`（至少 2 项 `{id, label, button_label?, effect, recommended?}`）：**`label` 与 `button_label` 必须是简明中文用户文案**（严禁英文 slug 或命令字符串），`id` 仅写入回调 payload，**绝不显示在选项标题或按钮文案中**；`recommended: true` 标注 `(推荐)` 并用主按钮样式。
  - 按钮区**只保留真实操作按钮**（选项 / `我已完成` / `重启 worker`）与可选 `open_url` 外链按钮，**不渲染「稍后提醒」和「刷新」按钮**。
- **`tasks[]`**：任务清单，每项 `{issue?, id?, title?, state?, progress?, note?}`，`state` 为 `waiting | blocked | running | queued | paused | backlog | done`（至少提供 `issue`/`id`/`title` 之一）。
  - 严格**每条单行**（`• <状态>  **<编号>** <标题>  <灰色进度/说明>`），按接手紧迫度排序（`waiting → blocked → running → queued → paused → backlog → done`）。
  - **绝不输出机器名或运行时标签**（不填/不渲染 `env`/`harness`/`model`）。
  - **默认折叠**（`expanded: false`），仅显式传 `tasks_expanded: true` 时展开；头部摘要自动省略计数为 0 的状态。
- 至少提供一项内容字段（`summary` / `epics` / `other_tasks` / `body` / `blockers` / `handoff` / `tasks` / `resolved`）。

### 标准样例 1：常规进度汇报（单行标题 + Epic 分组 + 默认折叠任务清单）

```json
{
  "title": "17:30 研发进度汇报",
  "status": "active",
  "summary": "两条主线推进顺利，BYOK 即将提 PR 合并，BI 核心模块均在独立审查与联调中。",
  "epics": [
    {
      "title": "租户 BYOK",
      "progress": 85,
      "color": "purple",
      "icon": "🔑",
      "summary": "静态检查、单测与真实浏览器端到端验收全部通过，正在提交代码并进入独立代码审查，马上可提 PR 合并。"
    },
    {
      "title": "Enterprise App Base",
      "progress": 25,
      "color": "blue",
      "icon": "📊",
      "summary": "BI 模板仓 PR #3 已合入主分支，正在回填主仓；特性图谱（FAC-531）与用户侧 CLI（FAC-574）进入独立代码审查，多租户底座（FAC-568）与环境契约（FAC-589）稳步推进。"
    }
  ],
  "other_tasks": "线上监控链路已对齐，当前无异常告警。",
  "tasks": [
    {"issue": "BYOK", "title": "租户自定义模型与供应商接入（FAC-591～594）", "state": "running", "progress": "85%", "note": "全量验证通过，进入独立 CR"},
    {"issue": "FAC-531", "title": "特性分类与 Hover 飞线图谱", "state": "running", "progress": "80%", "note": "45 项 E2E 通过，独立 CR 中"},
    {"issue": "FAC-573", "title": "BI 基础应用外壳（模板仓 PR #3 已合入）", "state": "running", "progress": "70%", "note": "同步摘要回主仓"},
    {"issue": "FAC-568", "title": "多租户底座与会话私有化", "state": "running", "progress": "60%", "note": "后端已完，改前端与 UI Lab"},
    {"issue": "FAC-574", "title": "用户侧 CLI 与设备委托授权", "state": "running", "progress": "45%", "note": "一期测试通过，独立 CR 中"},
    {"issue": "FAC-589", "title": "应用环境与发布身份契约", "state": "running", "progress": "40%", "note": "契约开发中"}
  ]
}
```

### 标准样例 2：聚焦待接手卡（单卡 1 项 `handoff`，不混入 `epics`/`other_tasks`）

```json
{
  "title": "发布策略确认",
  "handoff": {
    "type": "decision",
    "issue": "FAC-145",
    "title": "是否立即切流",
    "task": "FAC-145",
    "key": "ask_cutover",
    "question": "预发回归已绿，是否立即切换 10% 流量？",
    "detail": "已通过全量回归测试，回滚开关就绪。",
    "options": [
      {"id": "canary_10", "label": "立即灰度 10%", "button_label": "灰度 10%", "effect": "先放量观察 30 分钟", "recommended": true},
      {"id": "defer_morning", "label": "暂缓到明早", "effect": "保持当前版本不变"}
    ],
    "if_ignored": "保持等待，不自动切流",
    "link": {"label": "查看 PR", "url": "https://github.com/org/repo/pull/45"}
  }
}
```

### 标准样例 3：原地更新与已处理锁定（`mode: "update"`，顶部唯一已处理横幅）

```json
{
  "title": "发布策略确认",
  "revision": "14:25 · 已确认灰度 10%",
  "resolved": "已选择「立即灰度 10%」· 14:25",
  "handoff": {
    "type": "decision",
    "issue": "FAC-145",
    "title": "是否立即切流",
    "task": "FAC-145",
    "key": "ask_cutover",
    "question": "预发回归已绿，是否立即切换 10% 流量？",
    "options": [
      {"id": "canary_10", "label": "立即灰度 10%", "button_label": "灰度 10%", "effect": "先放量观察 30 分钟", "recommended": true},
      {"id": "defer_morning", "label": "暂缓到明早", "effect": "保持当前版本不变"}
    ],
    "link": {"label": "查看 PR", "url": "https://github.com/org/repo/pull/45"}
  }
}
```

## 纯文本回退（非卡片通道或单行短确认）

### 通知与状态答复

```text
<结论一句话>

<证据或链接，一行一个>

<需要收件人执行的下一步，若有>
```

### 待决策

```text
<问题一句话>

选项：
1. <选项 A>
2. <选项 B>

批准人：<approve_from 名单>
截止：<SLA 与超时动作>
上下文：<Task 键> · <相关链接>
```

需要批准时使用真实批准人，超时转升级处理。只有非批准类问题可以标注默认动作。
