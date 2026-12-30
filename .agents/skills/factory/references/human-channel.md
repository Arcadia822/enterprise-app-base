# 持久 Agent 的上岗、人机通道与恢复

本文规定所有持久角色（内置 `luna` / `hornet` / `watcher` 以及项目在 `.factory/agents/persistent/` 声明的自定义持久角色）如何独立上岗、按需选择可选外部 IM 通道或运行在 `assistant` 模式，以及如何完成跨会话恢复。有限任务继续按所选 workflow 执行。

## 1. 入口：负责项目 ≠ 执行任务

- **「以后负责这个项目」「上岗」「接管这个项目」**：进入上岗流程。先核实事实、确定身份与通道，经用户确认后才写配置或绑定；本步**不建 Linear 单、不启动 runtime run、不派 worker**。
- **「开始执行某个任务」「修这个 bug」「做这个需求」**：有限任务，按 [triage.md](../procedures/triage.md) 选 workflow 并交付；上岗未完成不阻断已明确授权的任务，但要如实说明缺项。
- 只读查询（项目现状、通道状态）恒只读，零写入。

## 2. 上岗前必须核实的本机与权限事实

逐项用最小只读操作核实，读不到就记缺项，不猜：

1. **自己的电脑与工作目录**：当前进程的真实 cwd 可写且持久；身份状态目录默认 `<cwd>/.factory-state`，不是仓库、不是 skill 目录、也不是运行状态目录。
2. **AMG 的安装与加载权限**：能加载 AMG 工具/CLI 并读到真实会话身份。缺少加载权限时明确报告「AMG 未加载」，不把能执行 CLI 当成已接入。
3. **项目范围**：项目 checkout、身份目录与 worker worktree 是三件不同的事。worker 只在隔离 worktree 内改代码；身份目录只放 `identities/<id>.json` 等状态。
4. **声明需要的集成**：例如 Linear。只在**真实的 harness 环境**里做最小只读查询验证，不落盘凭据、不复制真实 token；只读成功才算「可读」，写权限另行确认。
5. **固定身份状态**：用 `identity-status --identity <id> --asset <charter>` 读回；未写过是 fresh start，按 `enroll_hint` 运行 `onboarding enroll`；`asset_changed` 先重读 charter。每轮结束前用 `identity-save` 仅写回 `cursor`/`payload`。
6. **记录 enrollment 并对账外置持久声明**。调用 `assign-<role>` 后先为当前会话运行 `onboarding enroll --identity <role>`，再跑只读 `onboarding bootstrap`，随后运行 `onboarding reconcile --identity <role> --apply --json`。`.factory/factory.yaml`（合并本机覆盖 `.factory/local.yaml`）的 `persist` 段支持 `persist.bot_mode`（`external-bot` | `native-bot` | `assistant`）、`persist.defaults`（`{harness?, spawn_mode?, session_mode?, model?, effort?, target?}`）、`persist.agents.<role>`（兼容旧字符串与结构化对象 `{amg_agent, harness?, spawn_mode?, session_mode?, model?, effort?, target?, im_binding?, channel?, subscriptions?}`）、`persist.inboxes[]`、`persist.schedules[]` 与 `persist.watchers[]`。登记先核实当前会话在线，再从受信任的管理入口接入该 Agent，返回 `taken_over_sessions`、`migrated_subscriptions` 与 `cancelled_subscriptions`（跳过陈旧的 `task.rcpt.*` 终态回执订阅），并用有效 `owner_id` 写入身份状态。角色没有映射时使用当前会话 owner，已有登记要求 owner 一致。
   ```bash
   bun <factory>/scripts/factory-cli.ts --project <repo> onboarding enroll \
     --identity <role> \
     [--channel-provider <provider> --channel-resource <resource-id>]
   # -> data.state_path + data.enrollment（readEnrollment 事实）
   ```
   `session` 块保存稳定 owner 与该角色可选绑定的通道资源，重新登记会清除旧 `session_id`，并保留 `cursor`、`payload`、`asset`。首次上岗与接回均走同一登记流程。**任意持久角色**均可通过 `assign-<role>` + `spawn_mode: independent` 独立启动，并在需要时通过 `persist.agents.<role>.channel` / `subscriptions` 或 `--channel-provider` / `--channel-resource` 绑定外部 IM 通道（`im_binding: optional`）；未配置外部通道的非 `luna` 角色平滑以 `internal` 仅内部协作运行，零报错、零阻塞。当 `persist.bot_mode: assistant` 时，登记与对账**不配置、不要求、也不探测任何外部人机 IM 通道**，AMG 严格用于内部 A2A / Inbox / `amg_task_*` 协作。`enroll`、`bootstrap`、`reconcile` 与 `verify` 都可用 `--identity <role>` 明确指定角色。
   agy 宿主已导出 `ANTIGRAVITY_CONVERSATION_ID` 时，CLI 与 AMG 适配器会自动解析当前会话 ID；若宿主既未提供该变量也未导出 `AMG_SESSION_ID`，先用 `amg_session_facts` 取 `session.id` 并以 `AMG_SESSION_ID=<当前 ID>` 作为单次命令前缀。`assign-<role>` 即刻赋予对应 Factory 持久角色。
   在非 `assistant` / 非 `native-bot` 模式下，角色配置了 `persist.agents.<role>.channel` 或非 `inbox` 外部订阅（或 Luna 在 `bind.channel: amg` + `channel_mode: bot_channel` 下配置了 `integrations.amg.resource_id`）时，`enroll` 会在接入 Agent 后核实该资源确实绑定到返回的 owner，并自动登记该资源；显式通道参数优先。自动核实没有匹配时，保留现有记录，按第 3 节核实资源。

## 3. 人机通道按宿主实际能力、角色配置与 `bot_mode` 选择

任意持久角色均可独立启动并按需选择人机入口（`im_binding: optional`）：非 `luna` 角色默认仅内部协作（`internal`），在 `.factory/factory.yaml` 或 `.factory/local.yaml` 中显式配置 `persist.agents.<role>.channel` / 外部 `subscriptions`（或通过 `onboarding enroll --identity <role> --channel-provider ... --channel-resource ...`）后才启用独立外部 IM 通道。未配置外部通道时，Luna 可在当前会话直接沟通，其他角色通过 AMG A2A / Inbox / 项目持久讨论组协作。

- **原生 `assistant` 模式（`persist.bot_mode: assistant`）**：适用于自带人机 IM 通道的三方宿主（如 `hermes`、`openclaw`、`grokbot`）。启用 `persist.bot_mode: assistant` 后：
  - `onboarding inspect` 返回 `recommendation: assistant_host`，**不要求、不配置也不探测**飞书 / Telegram 等外部人机通道；
  - `onboarding verify`、`doctor`、`doctor --live`、`onboarding enroll` 与 `onboarding reconcile` 均跳过外部人机 IM 探测与订阅（`persistent.channel.state = assistant_delegated`，零缺失通道告警、零阻塞）；
  - AMG 严格收敛于内部 A2A / 具名 Inbox / `amg_task_*` 协作与周期定时器。

- **宿主已有原生用户通道**（例如宿主自己的聊天面）：默认沿用，不另绑 IM。证据只来自**当前对话宿主自己**的声明，且由真实命令产生，不手写环境变量：
  ```bash
  # 原生宿主的启动路径执行，并 eval 它的 export
  bun skills/factory/scripts/factory-cli.ts --project <repo> onboarding host-declare \
    --integration <宿主集成名> --export
  # -> export FACTORY_HOST_INTEGRATION='<宿主集成名>'
  ```
  `host-declare` 只读该集成**真实 manifest** 的 `capabilities.host`，返回 `declared / traits / human_channel / env / export_lines`；集成名不存在时报 `unknown_integration`，不会凭空声明。不带 `--integration` 时它返回 `declared: false` 和一句注释——这正是普通终端/无宿主路径的形态，`FACTORY_HOST_INTEGRATION` 不设置。宿主也可以直接给 `FACTORY_HOST_CAPABILITIES`（逗号分隔 traits），但那是同一份宿主声明的另一种输入，仍然只代表宿主自己。`factory-cli onboarding inspect` 的 `human_channel.native`（`source` = `host_integration` / `host_capabilities` / `none`，`evidence` 恒为 `host_supplied`）给出这条证据；`FACTORY_HOST_INTEGRATION` 指名了不存在的集成时，它不静默当成「没有原生通道」，而是给出 `config_error: unknown_integration` 与 `detail`（其余事实照常返回）。`bind.runtime` 绑定的执行 runtime **不是**当下宿主，同一 checkout 在原生聊天宿主与普通 OMP 终端必须得到不同建议。
- **项目侧声明不是通道证据**：`bind.channel` 的适配器 manifest 里写了 `capabilities.host: [human_channel]`，在 `human_channel.configured` 里只报 `declared_trait: true` / `kind: declared_only`，**永远不进 `native`，也不算已授权的持久人机通道**。适配器不能替宿主声明宿主能力。
- **项目已绑定 `bind.channel` 且要沿用**：只有 AMG 记录**该 provider 的一个 bound 资源**、其 `owner_id` 等于 identity 状态里记录的 **enrollment owner**，且当前宿主能真的探测 AMG，才判 `kind: amg_owner_bound` / `keep_configured`。依据是 `amg_channels` 的只读结果（与 inspect/verify 用的是同一个探测），不是适配器自己的说法。群通知适配器（例如内置飞书群集成）是 `notification_adapter`，单向出站，**不算**持久人机通道，不抑制 `bot_channel` 建议。AMG 探测不到时该事实是 `unverified`，按未核实报告，不假设已绑定。
- **记录所选通道**：选定 provider 与具体资源后，用第 2 节第 6 步的 `onboarding enroll --channel-provider <provider> --channel-resource <resource-id>` 把这条选择写进身份状态；`keep_configured` 判定的 enrollment owner 与通道资源都来自这份记录，不是适配器或会话里的临时说法。
- **没有配置持久通道**：Luna 可以立即在当前会话沟通。只有用户希望加持久 IM 时，才发现并核实 AMG `bot_channel`。
- **用户明确指定某个具体 IM**：按用户选择走 AMG `bot_channel`（不是 Factory 的 `bind.channel` 群通知适配器）；仍需用户确认后才绑定或安装。
- 未获授权不绑定、不安装、不发第一条消息。发现结果不是授权。

### 3.1 发现：不硬编码 provider

- AMG 工具 `amg_channels`（或 `GET /api/v1/channels`）只读返回每个 App 的 `bot_channel` 能力与具体资源。provider 名单由 AMG 的 manifest 决定，skill 不写死任何厂商名。
- 输出把三层事实分开，永远不要合并成「已就绪」：
  1. `supported`：提供方声明了 `bot_channel`（能力事实）。
  2. `bound`：该具体资源经受信任管理入口绑定到当前 owner（绑定事实；绑定本身不建订阅、不选 runtime）。
  3. `verified`：AMG 记录了真实的双向交换：入站事件**真的唤醒过**该 Session（AMG 只在实时投递边界写 `wake_delivered`：端点帧在交给当前 endpoint generation 之前写入、写失败就撤销，长轮询在把通知交还调用方时写入；入队本身、通知意图、DND 抑制、未关闭的窗口、被替换的 generation 与手动补读都不算），且同一工具作用域用同一 App 的具体资源在原对话回复；发送前 AMG 已为这条事件写入独占认领、持久化要发送的正文，并给出稳定的幂等键。

### 3.2 上岗与换会话时恢复外置订阅、具名 Inbox 与定时任务

每次首次上岗、换会话、宿主重启或接回时检查。`native-bot` 沿用当前会话对人回复，但仍须恢复本角色在 `.factory/factory.yaml` 中声明的所有外部订阅、具名 Inbox 与定时任务。`bootstrap` 与 `verify` 保持只读，`enroll` 登记稳定 owner 与所选资源并报告迁移事实，`reconcile --apply` 负责幂等恢复外置声明。

1. **核实会话与通道。** 读取当前 `amg_session_facts`，确认 `status: active`、端点在线且租约未过期。Luna 使用外部人机通道时，用 `amg_channels` 核对 enrollment 记录的 App 和具体资源，要求其声明 `core`、资源已显式绑定且 owner 与当前会话一致；只有当前角色已获授权接收该资源的真人私聊时才继续。换会话先按第 5 节对账，已有另一位活跃的人机入口时先处理交接。
2. **用 `onboarding reconcile` 对账全部外置订阅、Inbox 与定时器（含宿主重启自检）。** 在项目根运行：
   ```bash
   bun <factory>/scripts/factory-cli.ts --project <repo> onboarding reconcile --identity <role> --apply --json
   ```
   该命令读取 `.factory/factory.yaml` 中该角色的 `persist.agents.<role>.subscriptions`、`persist.inboxes`（`owner == <role>`）、`persist.schedules`（`owner == <role>`）与 `persist.watchers`，幂等执行：
   - **具名 Inbox**：先查 `amg_inbox_list`（旧网关回退 `/api/v1/apps`），按 `id` 或 `name` 复用已有 Inbox，缺失时调用 `amg_inbox_create`，检测同名重复 Inbox、透出 `source`/`policy` 并解析规范 `channel`（`inbox.<id>`）。
   - **全部 `in-session` 订阅**：核对 `amg_subscriptions`，正确匹配已迁移订阅（不重复新建未过滤的 `lark` `filters: []` 订阅），清理陈旧终态 `task.rcpt.*` 回执订阅，为声明订阅补齐缺失的 `in-session` 订阅（默认 `enable-notify: true`）；**每次宿主重启或跨会话恢复后都必须重新运行**，防止热重启或接管后订阅静默失效。
   - **周期定时任务**：先查 `amg_timer_list`（旧网关缺该工具时报告 `timer_list_unsupported`，绝不盲目重复建定时器），按 `data.schedule_key === schedule.id`（或 `note` + `cron`/`every` 回退）校验 `timezone`、`data` 与当前 `session_id` 绑定，自动替换绑定陈旧会话的定时器、创建缺失项或停用（`enabled: false`）定时器。
   - **外部 Watcher 健康与未纳管漂移**：评估 `persist.watchers[]` 并在 `watchers_health` 中回报；暴露 `unmanaged` 的 Inbox / 订阅 / 定时器漂移计数供人工或后续收敛。
3. **本地临时规则与未外置配置的落盘（Option A）。** 若当前项目尚未在 `.factory/factory.yaml` 中声明该订阅（例如首次接飞书私聊），在当前会话按 `amg_channels` 声明的参数调用 `amg_subscribe`（显式填 `app`、`resource_id`、`mode: in-session`、`enable-notify: true`；飞书私聊按需过滤 `type`、`data.chat_type`、`data.sender_type` 并保留 `card.action` 回调），用 `amg_subscriptions` 读回确认。**禁止 Luna 直接改写受版本控制的 `.factory/standing-orders.md` 或 `.factory/factory.yaml`**：运行期本地/临时规则立即通过 `bun <factory>/scripts/factory-cli.ts --project <repo> orders add --key <key> --text "<规则>"` 写入 `.factory-state/local-orders.md`（自动覆盖 `.factory/standing-orders.md` 并在 `onboarding bootstrap` 加载），而需要长期固化的 `persist.*` 声明与基线规则定期经由 `config_writer` PR（或授权写入点的 `/factory-setup`）合并回 `.factory/`，确保下一次换会话可由 `onboarding reconcile --apply` 自动恢复。
4. **先确认可接收，再验证双向与卡片闭环（Luna 人机通道）。** 订阅生效后才请用户在原私聊发一条新消息。收到真实唤醒后，从原会话用 `amg_send` 传单一标准 `card_spec`（`format: "amg.message.v1"`、`mode: "reply"`、`reply_to_event_id`，Schema 2.0 且不含 v1 `config.update_multi`，单行头部无副标题；进度卡按 `epics[]` 配色+图标+百分比汇报、零散任务放 `other_tasks`、无阻塞禁写「阻塞 · 无」、任务清单 `tasks[]` 单行且默认折叠；接手卡聚焦单数 `handoff` 且不混入 `epics`/`other_tasks`，选项纯中文不露 `opt.id`，无「稍后提醒」/「刷新」按钮；严禁内部 ID 与机器名；仅单行短确认用 `render_mode: "text"` 或 `lark_reply`）应答，再读 `amg_channels` 确认该资源的 `verification.session_id` 是当前会话。收到 `card.action` 回调后，通过 `amg_send` `mode: "update"` 传带 `resolved` 的 `card_spec` 原地锁定非外链按钮（顶部唯一已处理横幅，保留 `open_url` 链接按钮可点击）。已有当前会话的有效验证时可复用，仍须核对订阅。上岗分别报告身份登记、入站订阅/Inbox/定时器对账结果和本会话双向验证。前置条件缺失时给具体阻塞，等订阅生效后再请用户发消息。

### 3.3 什么才算通过证据

- 通过需要**同一条具体通道**上的双向事实：活动 Session 被普通来信唤醒（不是线程、不是保留事件的手动补读），并用同一 bot 在原对话回复；群聊事件不是一对一通道，不能被授权回复。
- **不能作为证据**：单向通知、临时线程（如 `lark_thread_open`）、手动读取 retained 历史、只有 provider 声明、只有 owner 绑定、只有一次发送、只用群通知适配器发出的消息。
- 同一事件只允许一个 Session 回复。认领是有状态的（`in_flight` / `unsent` / `ambiguous` / `completed`）：一次进行中的发送会挡住所有其他 Session；超过尝试租约仍无回执的发送记为结果未知，只在提供方声明的去重窗口内、用**同一请求与同一幂等键**重发，窗口之外绝不重发。接管还要求原 Session 经 AMG **不可达**（无 endpoint 租约、也没有停着的长轮询），仅有会话记录不算存活。App 证明「肯定没有发出」时可释放认领；已接受消息的事件再次预检返回 `replay`，直接给出既有 message id 而不再发送。
- 真实 IM 收发必须由**已授权的真实应用**验收：重启或换 Session 后重复收发，确认不重复回复、不出现双 owner、用户不用换聊天。本地隔离夹具只能证明判定逻辑；不能把它报告成真实通道已通过。

### 3.4 上岗核验：`onboarding verify` 的 persistent 段

`bun skills/factory/scripts/factory-cli.ts onboarding verify --json` 的 `ready` 只回答有限任务执行；持久 Agent 还要看独立的 `persistent_ready` 与 `persistent`。**非空 `AMG_SESSION_ID` 本身不是证据**：`persistent_ready` 只在下述事实全部成立时为真。

- `persistent.amg.session_facts`：来自只读工具 `amg tool amg_session_facts`（从 `PATH` 解析 `amg`），该工具只认证**调用方本会话**，返回 `{"session":{"id","kind","owner_id","status","endpoint_online","lease_expires_at","registered_at"}}`。`persistent.amg.facts` 是它报出的原值；`endpoint_usable` 要求 `endpoint_online: true` 且（有 lease 时）`lease_expires_at` 在未来，`lease_state` ∈ `none / active / expired / unknown`。AMG 没有提供该工具（或本机 `PATH` 未找到 `amg` / 未注入 `AMG_SESSION_ID`）时，结论记为 `amg.session_facts_unavailable`，**绝不推断**会话或 endpoint 事实。
- `persistent.enrollment`：从 `.factory-state/identities/<id>.json` 读稳定 `owner_id` 及 Luna 的通道资源。缺 owner 记 `amg.enrollment`，owner 不一致记 `amg.owner_id`。旧 Session ID 不参与判定。
- `persistent.project`：`cwd_is_project`（当前进程目录就是项目根，而不是 skill 目录或状态目录）、`identity_dir` = `<repo>/.factory-state/identities` 是否存在且可写。可写的 checkout 根目录不算可写的身份目录。
- `persistent.integrations`：每个已绑定集成在**当前 harness 进程**里只读应答的结果（`harness_local: true`）。例如 Linear token 只在交互 shell 可用时，这里会失败并给出原因。
- `persistent.channel`：`state` ∈ `unknown / not_configured / assistant_delegated / supported / bound / verified_historic / verified_current`。`assistant_delegated` 表示 `persist.bot_mode: assistant` 下外部人机通道交由宿主自带 IM、已跳过外部探测；`historic` 的 `verified` 来自**更早的 Session**，替换 Session 不能据此宣称自己已双向可用；只有 `verified_current`（证据里的 `session_id` 等于当前 Session）才算自己的证据。IM/通道是**独立的、非阻塞的**结论，不参与 `persistent_ready`。


## 4. 面向用户的项目 orchestrator 保持双工

- 聊天里的调研、查证、方案比较：异步派**会话内 subagent**，主会话继续可回复第二条消息；此步不建 Linear 单、不启动项目 runtime。这条分支不是文字约定，而是 `skills/factory/scripts/engine/luna.mjs` 里的路由内核：`node skills/factory/scripts/engine/cli.mjs luna-route --intent research --intent-id <id> --message <text> --dispatch-cmd <宿主 effect>` 只调用一次注入的 dispatch effect 并立即返回（child 仍 pending）；内核没有任何 issue 或 runtime 能力。这条 subagent 分支只回答对话，不承载任何 workflow。
- 只有已获授权的实施意图才派发 Task Owner。`luna-route --intent implementation --owner-cmd <transport>` 通过该项目已核实的 AMG 路由把委托交给 Hornet。由 Hornet 对账并派发，transport 返回的 `address` 用于复用同一意图。AMG 接单回执和 Task Owner 的实际 `RunAddress` 分开记录。`--intent status` 恒只读。见 [角色间通信](continuity.md#角色间通信)。
- 不给 watcher 等其他角色扩权，也不因新增通道改变它们的权限。

## 5. 恢复：按事实对账，防止重复派发

新会话不假设自己续着旧上下文。按以下顺序对账后才推进（命令都在项目根执行）：

1. `onboarding enroll --identity <role> --json` → `onboarding bootstrap --identity <role> --asset <charter> --json` → `onboarding reconcile --identity <role> --apply --json`：登记当前会话、读回 `identity`（`cursor` / `payload` / `asset_changed`）、加载 `orders`（`.factory/standing-orders.md` 基线 + `.factory-state/local-orders.md` 本地覆盖及 `conflicts`）、核查 `watchers_health`、`reconcile_preview.unmanaged` 与活跃 `amg_tasks` / `runs.in_flight`；`asset_changed` 为真时先重读 charter。
2. `node skills/factory/scripts/engine/cli.mjs status --run <id> --raw` 与 `todo --run <id> --raw` 读回在途 run 与当前节点；`reconcile` 对齐磁盘事实与运行事实，同时核对 `amg_tasks` 中的活跃 A2A 任务。
3. 读回待处理回调（`callbacks/` 或 AMG 回调事件）并**按时间戳回扫近期飞书入站事件**（从 `last_replied_event_at` 之后分页检查，**切勿仅凭 `amg_apps` 的 `unread_count == 0` 或空 `amg_notifications` 判定无漏读消息**），逐条确认归属与是否已处理。
4. 只有确认原运行不存在或已到终态，才按原地址接续；同地址同输入是幂等重放，不换新 id、不另派第二个写者。
5. 按第 2 节登记当前会话，再跑 `bun skills/factory/scripts/factory-cli.ts onboarding verify --json`，以 `persistent_ready` 与 `persistent` 确认本会话：
   - `persistent.amg.facts` 必须来自 `amg_session_facts` 且 `id` 等于本会话 `AMG_SESSION_ID`、`status: active`、`endpoint_usable: true`、`lease_state` 不是 `expired`；缺失或不一致就报缺项（`amg.session_facts_unavailable`、`amg.session_facts.session_id`、`amg.session_facts.status`、`amg.endpoint`、`amg.lease_expired`），不继承旧会话的 `loaded`。
   - 接回使用第 2 节的 `onboarding enroll --identity <role>`。配置了 AMG Agent 名称时，将当前会话接到该名称并记录 AMG 返回的 owner。未配置名称时，当前会话 owner 必须与已有登记一致。以 `verify` 读回的当前会话和登记事实确认结果。
   - `persistent.project.cwd_is_project` 必须为真，`identity_dir`（`.factory-state/identities`）存在且可写；换了路径或只有 checkout 可写，都不是同一个稳定工作区。
   - `persistent.channel.state` 为 `verified_historic` 时，只能说「历史上验证过（Session <id>）」，不能说这条通道在当前 Session 已双向可用；必须用本会话自己的收发再验一次。旧会话留下的绑定不会自动转移给新会话的 owner，除非绑定记录仍指向同一 owner。
   - 每条已绑定集成都要能从当前 harness 只读应答；只有交互 shell 才有凭据时按缺项报告。
   - 按 §3.2 运行 `onboarding reconcile --identity <role> --apply --json` 核对并恢复当前会话的全部外置订阅（含飞书、具名 Inbox 等）、具名 Inbox 与定时任务。端点可用、AMG 自动迁移与旧会话已有验证仍须经过这一步对账。

## 6. 停止位置与报告

- 任何一项核实失败：报告哪一项、用什么命令试过、返回了什么、需要谁提供什么；结论是 **blocked**，不是「大致可用」。
- 通道只到 `supported` 或 `bound`：如实写「提供方支持 / 已绑定，尚未双向验证」。
- 不安装外部 timer/cron/守护进程，不伪造持续唤醒，不把「发了一条消息」说成「已授权持续运行」。
