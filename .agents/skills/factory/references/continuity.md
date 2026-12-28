# 持续唤醒与远端运行（continuity）

唤醒与执行是两件事：唤醒由用户或 harness 的 loop 等机制驱动，`/factory` 按有效提示词和会话上下文分诊，复用 `serve-turn.md` 执行持续职责的一轮；有限任务仍按完整 workflow 交付，不因 loop 重复执行。任务执行面见下一段的绑定规则，对账用该执行面的真实事实（runtime 的 `RunAddress`/报告，或降级执行的工具句柄），不创建外部 host 地址或 `factory-turn` 标记。没有持续唤醒能力时，仍可执行有限任务或当前一轮，不因此阻断项目接入；不能宣称会自动再次执行。

任务执行面按绑定选择：项目绑定 runtime 时，任务一律经该 runtime 由 Task Owner 在独立 session/slot 上执行（本机或远端 target），协调者会话与子代理都不执行任务；只有未绑定 runtime 的项目才走会话内单 owner 的降级执行，并在报告里标明降级。持续职责的宿主能力也走 runtime：Tern 的 `service start` 组装 `HostInput` 经 `runtime start` 启动或复用宿主；宿主每轮执行 [`../procedures/serve-turn.md`](../procedures/serve-turn.md)，结束时输出 `factory-turn {"service":…,"version":…,"host":…}`。下文的宿主采纳与 `adoption.ready` 判据只适用于 runtime 路径，不作为降级 `/factory` 的可用前提。

**不安装外部 systemd timer、cron 或轮询调度守护进程。** 使用目标 harness 真实支持的原生唤醒入口，由用户或已授权的宿主驱动；不要求 Agent 自主开启 loop，不用 `run.wake`、`mode: armed` 或注入过文本证明循环已生效。当前 Tern 只声明 `native_loop`，无 `native_timer`；外部 `wake: timer` 而宿主不声明该能力时，`service plan`/`start` 报 `host_unsupported`。`service plan --once` 只返回 `mode: turn`，不执行实际轮次。

## 逻辑 owner 与接续

runtime 运行与降级执行只是执行面，不决定业务 owner：切换执行面时逻辑 owner 不变，已有报告、分支与验证证据原样保留。地址幂等、HANDOFF 接续、旧回执清点与证据复用遵循 [rules.md](rules.md) 及 [../procedures/receive.md](../procedures/receive.md)。

## 工作流状态目录

- 协调机在 `<repo>/.factory-state/runs/` 保存 run、锁、回调和 worker 结果。显式 `--state-dir` 仍以给定位置为准。
- 旧 `<repo>/.factory-runs/` 的 run 按原路径接续，不搬动状态、回执或 worker 输出。同一 run ID 存在于两处时，用 `--state-dir` 明确选址，不合并或覆盖两份状态。
- Tern 自己的执行记录写在目标机的 `<root>/.factory-state/tern/<id>/`；旧 `<root>/.factory-runs/<id>/` 原址保留。协调机与目标机不是同一个状态写入点。

## 持久身份的持久化状态

持久身份（Tier-1 三角色：`luna`、`hornet`、`watcher`）的状态一律外置，不留在会话上下文、宿主进程或某个 IM 通道里（原 `operator` 已降级为 Tier-3 共享子代理 `assets/agents/subagents/operator.md`，可由任意角色按需调用，不持有持久会话）：

- **位置**：运行游标与身份事实位于 `<项目根>/.factory-state/identities/<id>.json`（显式 `--repo`，未指定用当前目录；`--state-dir` 可改根）；持久角色运行时与映射、入站订阅、具名 Inbox 监控源、外部 Watcher 与定时任务声明全部外置在 `<项目根>/.factory/factory.yaml` 的 `persist` 段（`persist.defaults`、`persist.agents`、`persist.inboxes`、`persist.schedules`、`persist.watchers`），机器本地路径或 target 覆盖写在 `.gitignore` 忽略的 `<项目根>/.factory/local.yaml`（由 CLI 自动深合并）。跨机器服务端引导包由 `onboarding bundle --write --json` 生成至 `<项目根>/.factory/server/`（含 `skills-manifest.json`、`amg-client.json`、`envctl.json`、`bootstrap.sh`）。规则采用 **Option A 分层模型**：受版本控制的基线规则保存在 `<项目根>/.factory/standing-orders.md`（仅 `config_writer` / PR 更新），运行期本地临时覆盖规则写入 `<项目根>/.factory-state/local-orders.md`（通过 `factory-cli orders add|remove|clear` 管理，优先级高于 `.factory/standing-orders.md`，在 `onboarding bootstrap` 与上下文注入中自动加载）。与 `.factory-state/runs/` 内的工作流进度分开。
- **内容**：`session`（稳定 AMG owner 与 Luna 的通道资源）、`cursor`（上轮时间、在办任务键、未闭环 checkpoint，**禁写 `phase` 字段**）、`payload`（项目群 ID 等身份事实，由 `onboarding bootstrap` 原样读回）、`asset`（charter 路径与 sha256）。`session`/`asset` 整块替换，`cursor`/`payload` 合并一层；省略的块沿用原值。保存稳定地址，当前 Session ID、订阅 ID 与凭据留在接入时的实时事实里。
- **配置与本地规则即时落盘原则（Option A）**：持久会话（如 Luna）**禁止直接修改**受版本控制的 `.factory/standing-orders.md` 或 `.factory/factory.yaml`。每当用户提出临时偏好、执行拓扑/并发调整或升级覆盖规则，立即通过 `bun <factory>/scripts/factory-cli.ts --project <repo> orders add --key <key> --text "<规则>"` 写入 `.factory-state/local-orders.md`（不留在会话上下文中）；需要长期固化的规则以及 `persist.*` 结构变更（持久角色、具名 Inbox、Watcher、定时任务），定期通过受权 `config_writer` PR（或授权写入点的 `/factory-setup`）沉淀回 `.factory/`。
- **写入与瘦身**：`identity-save`，原子写（临时文件 + rename），每轮结束前写一次；同一份 state 只有一个写者。写入时 `cursor.active_tasks` 中的终态任务自动归档至 `<repo>/.factory-state/journal/YYYY-MM.md`；历史遗留膨胀文件或需裁剪 `completed_research` / 已锁定决策卡时执行 `node <factory>/scripts/engine/cli.mjs identity-prune --identity <id> [--strip-forbidden]`。长会话经历多次上下文压缩（如 ≥3 次）后应在安全节点完成 `identity-save` / `identity-prune` 并主动建议开启新会话接续，避免路径记忆与角色边界退化。
- **恢复**：在任意新会话、同一路径下用 `identity-status --identity <id> [--asset <charter>]` 读回；未写过时给出 `enroll_hint`，先走 `onboarding enroll`。`asset_changed` 为真时先重读 charter 再继续。换会话后依次运行 `onboarding enroll --identity <id> --json`、`onboarding bootstrap --identity <id> --asset <charter> --json` 与 `onboarding reconcile --identity <id> --apply --json`，自动加载 `orders`（基线 + 本地覆盖与冲突提示）、评估 `watchers_health`、暴露 `reconcile_preview.unmanaged` 漂移与活跃 `amg_tasks`，并幂等恢复 `.factory/factory.yaml` 声明的全部订阅（含飞书、具名 Inbox 等）、具名 Inbox 与定时任务（替换绑定陈旧会话的定时器并保留 `timezone`/`data`）。Luna 接回后还须按时间戳回扫近期飞书入站事件（切勿仅凭 `unread_count == 0` 判定无漏读消息）。
- **重启语义**：新会话不假设自己续着旧上下文；它按 state 里的 cursor 与 `payload`、`persist` 外置声明对账（`onboarding reconcile --apply`、回调、在办任务）后才推进下一轮。旧会话仍在跑时，先按上面的「逻辑 owner 与接续」清点，再决定是否接管，不产生第二个写者。
- **人机通道随身份恢复，不随会话漂移**：持久人类可达性属于身份与项目绑定，不属于某个 Session。新会话按 [human-channel.md](human-channel.md) 读回 `amg_channels`：只有 `verified` 才能说这条通道已双向验证；`supported` 或 `bound` 不得升级成「已就绪」。绑定仍指向原 owner 时才对其生效；换 owner 需重新显式绑定，不因登录或收件自动接管。对 executor 的内部联络始终走 AMG，与是否具备持久 IM 无关。
- **入驻不等于接单**：按下文绑定身份与项目。已有协调者先按原地址对账与复用；入驻不认领队列、不建任务、不启第二个协调者。

## Persist：init / respond / loop

### Init：在原会话接上项目

1. **先 assign 角色，再登记、读启动事实并对账外置持久配置。** 新会话调用项目级 `assign-<role>` 技能，按 [human-channel.md](human-channel.md) 依次运行：
   ```bash
   bun <factory>/scripts/factory-cli.ts --project <repo> onboarding enroll --identity <role> --json &&
   bun <factory>/scripts/factory-cli.ts --project <repo> onboarding bootstrap --identity <role> --asset <charter 路径> --json &&
   bun <factory>/scripts/factory-cli.ts --project <repo> onboarding reconcile --identity <role> --apply --json
   ```
   - `onboarding enroll` 接管旧会话时会返回 `taken_over_sessions`、`migrated_subscriptions` 与 `cancelled_subscriptions`（并跳过/清理已终结的 `task.rcpt.*` 陈旧回执订阅）；启动包 `onboarding bootstrap` 自动加载 `.factory/factory.yaml` 与 `.factory/local.yaml` 合并后的配置，提供 `project`、`onboarding`、`execution`、`identity`（含 `cursor` 与 `payload`）、`orders`（`.factory/standing-orders.md` 基线 + `.factory-state/local-orders.md` 本地覆盖及 `conflicts`）、`persist_declarations`、`watchers_health`、`reconcile_preview`（含 `unmanaged` 漂移计数）、`amg_tasks`、`runs.in_flight`、`journal`（`.factory-state/journal/YYYY-MM.md` 的零模型增量 diff）与 `next_actions`（含近期飞书入站时间戳回扫提示）；读完并核对上述各项前不派发、不认领任务、不声称已在岗。
   - `onboarding reconcile --identity <role> --apply --json` 按 `.factory/factory.yaml`（含 `.factory/local.yaml` 覆盖）中该角色的 `persist.agents.<role>.subscriptions`、`persist.inboxes`、`persist.schedules` 与 `persist.watchers` 幂等恢复具名 Inbox（含重复 Inbox 检测与 `source`/`policy` 透出）、所有入站订阅（不止飞书私聊，不重复建未过滤 `lark` 订阅）以及定时任务（透传 `timezone`/`data` 并替换陈旧会话绑定），同时汇报 `watchers_health` 与 `unmanaged` 漂移；不带 `--apply` 时为只读漂移预览。
   - 选用 `deployment.mode: split-server` 时，用 `onboarding bundle --check --json`（漂移时 `--write --json`）维护 `.factory/server/` 资源包，确保远端 Linux 服务器通过 `.factory/server/bootstrap.sh` 与本地校验一致。
   - Luna 接回时必须按时间戳回扫上次回复（`last_replied_event_at`）以来的近期飞书入站事件，**不能只看 `amg_apps` `unread_count == 0`**。
   - `bot.mode` 决定回复面：Luna 的 `native-bot` 在当前会话回复，`external-bot` 走已核实外部入口；其他角色在项目持久讨论组协同。
   - 全局进展可只读运行 `node <factory>/scripts/engine/cli.mjs overview --repo <repo>`（或 AMG `factory_overview`）查看 Outcome Threads 与 `Needs You`。
2. **定位项目，再读 `.factory`。** 用已核实的仓库关联确定仓库（启动包 `project.root` 可直接采用）。无 checkout 时在专用目录 clone；无 `.factory` 时走 [factory-create](../../factory-create/SKILL.md)。
3. **显式绑定项目和身份。** 保存规范仓库标识、配置 checkout、采纳 commit 与真实收发地址；多实例使用独立状态路径或实例 ID。写入游标用 `identity-save --identity <实例 ID> --state-dir <根> --asset <章程绝对路径>`（只写 `cursor`/`payload`/`asset`，`session` 块归 `onboarding enroll`）。
4. **分别验证配置、执行与唤醒。** 用 `onboarding verify --identity <role>` 核对持久身份、入站订阅与执行条件。

### Luna 启动项目团队

用户在项目内执行 `assign-luna`。Luna 在自己的会话内完成以下步骤。

1. **确认回复入口。** 核实项目和当前 AMG owner。只有 Luna 接项目的对人通道。使用现有已授权的通道，未配置时在当前会话直接回复。若旧 Hornet 持有该飞书入口，先通过受信管理入口完成授权交接，确认旧入站不再可接收及回复，读回资源归属后再启用 Luna 的私聊订阅。交接未完成时，Luna 在当前会话沟通。
2. **创建或复用持久讨论组。** 从已核实的仓库标识取 `project_key`（provider 加仓库全名，跨 checkout 相同）。Luna 用已授权的 AMG 工具（`amg_group_list` / `amg_group_create`）或管理接口 `PUT /api/v1/groups` 创建或复用项目群（兼容旧版网关 `/api/v1/ops-groups`），再用 `amg_group_members` / `GET /api/v1/groups/{id}` 核实成员映射，保存群 ID 和项目键到 Luna 身份的 `payload.project_group`（`id` 与 `project_key`）。写入结果未知时用项目键查询；缺接口时报告网关版本。
3. **按声明式运行时启动或复用主 Hornet 与其他持久角色。** 读取 `.factory/factory.yaml`（含 `.factory/local.yaml` 合并覆盖）的 `persist.agents.<role>` + `persist.defaults`（`harness`：`agy | omp | codex | claude-code | hermes`、`spawn_mode`: `in-swarm` | `independent` | `amg-new-session`、`session_mode`: `plain` | `swarm` | `teamwork`、显式 `model`、`effort`、`target`，并遵守 `.factory-state/local-orders.md` 的本地覆盖；解析失败时显式报错，**绝不静默启动无模型的裸 `omp`**）：
   ```bash
   node <factory>/scripts/engine/cli.mjs role --repo <配置检出> --role hornet \
     [--target <控制目标>] [--cwd <目标机项目检出>] [--group-id <AMG group ID>] \
     [--harness <agy|omp|codex|claude-code|hermes>] [--spawn-mode <in-swarm|independent|amg-new-session>] \
     [--session-mode <plain|swarm|teamwork>] [--model <model>] [--effort <effort>]
   ```
   - `spawn_mode: in-swarm`：返回结构化 `swarm_add` 计划（含配置的 `model`/`effort`/`prompt`），由 Luna 在自己的 `agy` Swarm 内以指定模型挂载 Hornet（或配置的持久协调成员）；**业务任务与 Task Owner 仍严禁在 Luna Swarm 内用 `swarm add` 执行**。
   - `spawn_mode: independent`：典型用于独立 `hermes` Luna 协调远端 Linux 服务器（`tern` + `agy`）上的 Hornet，或在本机/远端目标上独立启动协调者。经绑定 Tern 按 harness 命令表（`agy` 支持 `plain`/`swarm`/`teamwork`，`omp` 强制显式 `--model`，`codex`/`claude-code` 经对应路径启动）启动独立会话；启动器从群成员映射取得 AMG owner，首条提示含群邀请。
   - `spawn_mode: amg-new-session`：返回结构化 AMG `new-session` 派发计划（`swarm` -> `agent:agy-swarm`，`teamwork` -> `agent:agy-teamwork`，`plain` -> `agent:agy`）。
   已在运行的角色沿用其会话，由 Luna 用 `amg_group_post`（或同 Swarm 面板）发送入组/对账请求。启动结果未知先按原地址查证。Task Owner 由 Hornet 按正式实施委托及 `model_policy`（4 档）另行派发，支持一等支持的 `agy`（`plain` / `swarm` / `teamwork`，经 Tern `agy` 或 `amg_task_create` 派往 `agent:agy-swarm` / `agent:agy-teamwork` / `agent:agy`）、带显式模型的 `omp`、`codex` 与 `claude-code`（经 Tern `runtime start`）。
4. **验收入组与接单。** 独立会话角色执行自己的 `assign-*`，用当前会话的 `amg_session_facts` 及群成员映射核实 owner，并用 `amg_group_messages` 读群；通过 `amg_group_post` 向 Luna 确认入组；Hornet 还要用 `amg_subscriptions` 读回当前会话的 `task.assigned` 入站订阅（`in-session`、`enable-notify: true`，按 `type` 和已授权的 `data.caller.owner_id` 过滤）再发接单回执（`in-swarm` 模式则通过 Swarm 面板确认就绪）。Luna 核对这些回执；pane 的启动回执只说明会话已打开。落盘保留群 ID 和稳定 owner。
5. **向用户交接。** 群已可用且 Hornet 已确认接单后，在选定的人机通道告诉用户可以交办工作，并问是否希望监控 Issue 或线上报错。确认监控源与范围后，按需启动或复用 Watcher（或在 `persist.watchers` 声明外部监控源），并确认源订阅与健康检查实际生效。

### 角色间通信

- **三层通信拓扑**：
  1. **Tier-1 持久运维群（`luna` / `hornet` / `watcher`）**：三角色在同一项目持久运维群内协同与对账。跨角色门铃仅使用 Markdown 正文中的 `@Luna` / `@Hornet` / `@Watcher`（自动忽略代码块、引用、URL 与邮箱中的 `@`），单链最多跳 `4` 跳（`MAX_GROUP_HOPS`），人类发送 Stop 立即截断后续交接（可用 `cli.mjs group-mentions` 校验）。正式实施委托仍必须通过 `amg_task_create`（或 `in-swarm` 托管的等价受控委托，均带稳定 `request_id`）交给已核实的 Hornet，不以群聊消息代替正式工单或授权证明。
  2. **Tier-2 Hornet ↔ Task Owner 一对一私聊**：每个 Task Owner 与 Hornet 之间保持严格一对一私有 Task 通道（不使用群聊或广播）。
  3. **Tier-3 共享子代理 ↔ 调用方（Hub-and-Spoke）**：Tier-3 子代理（包括 `operator`、`code-reviewer`、`security-reviewer`、`verifier`、`sre-investigator`、`doc-sync` 及工作流节点 worker）可由任意上层调用方（`luna`、`hornet`、`watcher` 或 `task-owner`）按需调用；子代理只能向其调用方回复类型化的 `status` 或 `question`，**禁止发起 `handoff`、禁止进入 `ops_group`、禁止子代理之间直接点对点对话或直连人类**。站立健康检查计划（`transcript-healthcheck`、`routine-healthcheck`）归属 `hornet` 或 `luna` 的 `persist.schedules`，触发时调用 `operator` 子代理执行。
- **类型化同伴消息与可移植引用**：同伴消息限定为 `status` / `question` / `handoff` 三类（可用 `cli.mjs message-check` 校验）；跨会话/跨主机交接传递项目相对路径、run/task ID、branch/SHA 与调用方可达链接，不在正文夹带仅本机有效的裸路径（如 `/Users/...`、`/tmp/...`）。
- **只读监视防线、提案配额与健康状态机**：Watcher 与被调用的 `operator` 子代理在执行只读命令前应满足 `cli.mjs guard-check`；结构化提案写入 `<repo>/.factory-state/proposals/<source>.json`（每批 `<= 5` 条，强制 `requires_authorization: true`），待人类拍板前进入 `Needs You`。后台心跳在 `<repo>/.factory-state/heartbeat-monitor.json` 维护 5 类阻塞分级（其中基础设施异常路由给 `hornet` 并附 `recommended_subagent: "operator"`）、3-tick 退避、最多 3 次重复告警与 5-tick 空闲自动休眠/新任务唤醒；Watcher 连续失败 3 次自动触发 `<repo>/.factory-state/watch-circuit.json` 熔断（`cli.mjs watch-circuit`）。
- 已入组角色用 `amg_group_messages` 按自己的消息游标读回，使用 `amg_group_post` 向已登记同伴发只读查询、状态或交接。存储 `seq` 游标，按原地址对账。成员与门铃投递由 AMG 按稳定 owner 解析。
- 任何角色有实施委托时都交给已核实的 Hornet，发送一次带稳定请求 ID 的 `amg_task_create`，附项目、原始意图、授权范围、验收和已知产物。Hornet 验证 caller、范围和授权并按请求 ID 对账，只有 Hornet 派发 Task Owner。`operator` 子代理的维护建议和 Watcher 的信号提案单独标明为提案，等待实施授权。发布结果未知时查原回执，确认后按原 Task 用 `amg_task_message` / `amg_task_update` 继续。

### Respond：只走已验证的入口

- 查询按原任务与运行地址读取 Linear、GitHub、运行状态和报告；找不到引擎事实就只陈述已验证的 PR、CI 等事实。调研按 [入口 SOP](entry-sop.md) 只读处理；没有异步子代理时不为此建单或启动项目 runtime。
- 实施才传整任务意图。保留人类原文、授权、范围、验收、仓库、采纳 commit、已有任务或 PR、可重复识别的请求 ID 和真实返回地址。配置 checkout 不是开发现场；由执行端选定 target、创建并核验 linked worktree，再补全[整任务契约](prompt-contracts.md)。运行输入冻结，新配置只影响后续派发。
- 人工决定携带原 `run / node / action / rev`、原文和可核实的来源交回原执行端。只有当地引擎核对真实 gate 与授权后才应用；已变更的 gate 先读回，不把「继续」解释成批准。

### Luna 的定期进度同步

- Luna 接起已授权的周期汇报触发；每轮按上次确认送达的游标读项目交付日记、实际运行与待决定事项，仅报告有变化的进度、阻塞、决定与交付。
- 卡片与回复规范见 [amg/README.md](../integrations/amg/README.md)（Schema 2.0、收到 `card.action` 后立即 `mode: "update"` 锁定按钮）；确认送达后再推进游标。

### Loop：控制、对账和收件、最后接单

- 外部唤醒确认后只跑一轮；先停收或暂停，再查原任务与运行，最后处理新输入。配置更新仅安全快进配置 checkout；校验失败不接新单。
- 回调只是通知，漏收时按原地址读回；结果未知保留 `unknown`，不换 ID 重派。

### 独立 Hermes Luna + 远端 Linux Tern / `agy` + 公网 AMG（`split-server`）

- **放置与连接**：独立 `hermes` 宿主运行 `luna`（负责飞书等对人通道与项目统筹），远端 Linux 服务器通过 `tern` + `agy` 运行 `hornet` 与 Task Owners（`deployment.mode: split-server`，各视角 checkout 互不假设直接可见）。服务器侧先由 `onboarding bundle --write --json` 在 Git 中产出 `.factory/server/{skills-manifest.json, amg-client.json, envctl.json, bootstrap.sh}` 并运行 `bootstrap.sh` 完成环境、技能与 `onboarding verify` 自检；机器独有路径与 socket 留在 `.gitignore` 的 `.factory/local.yaml`。两侧用受信 HTTPS 接入同一 AMG（`amg connect <HTTPS URL> --token-file <文件>`），凭据通过 `secrets`（`1password` `op://` 或本机 `.env`）提供，不公网开放 Tern/shell/引擎状态。
- **收件与派发**：Luna 通过项目讨论组和 `amg_task_create` 将带稳定 `request_id` 的实施委托交给远端 Linux 服务器上的 Hornet；Hornet 验证并接受委托后，在服务器本机按 `model_policy`（4 档）经 `/factory` + `wt` + Tern 派发独立 `agy`（`swarm` / `plain`）或 `omp`/`codex`/`claude-code` Task Owner；已接受任务通过 `amg_task_message` / `amg_task_update` 回传状态与可移植引用（不发裸本机路径）。重启后通过 `onboarding enroll` / `bootstrap` / `reconcile` 与已验证的 Hornet 入口只读对账，不重新提交原开发任务。

## 宿主能力、证据分级与已知边界

1. **配置采纳与轮次健康（不等于业务推进）：** 读 `doctor --live --json` 的 `services_live.<name>.adoption.ready`（当前 `service_version` 至少 2 个不同健康轮次且最新一轮健康）及每个 `integrations.<name>.check.ok`，且 `blocked[]` 为空。会话存活、进程存在、`--once` 成功或单个 `check.ok` 不证明业务推进。
2. **原生持续能力：** Tern 仅声明 `native_loop`（无 `native_timer`）；`service plan --once` 只返回 `mode: turn`，`service start --once` 忽略 `--once`。源码无 `host_live`，`service owner/claimable` 的 `included` 恒为空，`services_live` 不包含进度段（进度在任务块 `runs[]`）。
3. **退役项：** `integrations/omp/terminal.py`、`coordinator.probe`、`service_scans`、v1 `phase` 与 `persist.execution_policy`（`host_swarm` / `share`）均已退役，不作为机制或就绪判据。
4. **不满足时的停止位置：** 缺任一能力或 `adoption.ready` 为 false 时如实报 `blocked`，给出验证命令、返回事实与所需授权，不代为猜测或伪造持续唤醒承诺。
