# create：首次接入当前项目

入口 `/factory-create`。目标是把**当前 repo** 接入 Factory，使原目录立刻能用 `/factory` 接受即时委托。持续自动处理（service）是可选延伸，不是创建成功的前提。

先读 [../references/rules.md](../references/rules.md) 与 [../references/factory-yaml.md](../references/factory-yaml.md)。配置的写入点、落盘提交与证据判据复用 [setup.md](setup.md) 的 §0「共用机械步骤」；本规程只定义首次接入的旅程、人与系统的分工和完成判据。

`<factory>` 解析优先级：**优先使用项目内建 `.agents/skills/factory`**，不存在时回退至 `~/.agents/skills/factory`。
`<CLI>` = `bun <factory>/scripts/factory-cli.ts --project <repo>`。

> **Agent 自主入职优先**：首次接入时，由入职 Agent 主动执行前置依赖检查与安装——若本机缺少 `amg`（且未显式选择轻量无 AMG 模式），应主动协助安装 `amg` 与宿主 AMG 插件（如 `agy-amg`），并完成 AMG 通道 / Vault 绑定与 `.factory/local.yaml` 生成（参考 `.factory/local.yaml.example` 或分角色模板 `.factory/local.<role>.yaml.example`；若运行在自带人机 IM 的三方宿主如 `hermes` / `openclaw` / `grokbot`，设置 `persist.bot_mode: assistant` 即可跳过外部 IM 通道配置与探测；无需在 `.env` 中配置任何内部 `AMG_*` 环境变量）。**非 `assistant` 模式下，人类仅需在提示时提供飞书 App ID / App Secret（或扫码授权）与汇报群 / 私聊目标**（详见 [setup.md](setup.md) 与 [../references/human-channel.md](../references/human-channel.md)）。

## 0. 入口目标

- 请求里带了后续任务（例如「创建后帮我处理某个任务」）→ 记录原目标原文与已给授权，创建完成后按该授权接续，不要求用户重述，也不把同一任务变成新的委托。
- 只要求创建 → 完成后给一个适合当前项目的 `/factory` 示例，不自动认领、不启动开发、不建 service。

## 1. 识别项目（只读）

`<CLI> onboarding inspect --json` 读取当前 repo、已有 `.factory` 配置（及可选的 `.factory/local.yaml` 覆盖）、项目规范、可用集成与本机已登录模型/宿主能力。它不要求已有配置，保证零写入（只做 `Bun.which`、只读 git 查询和本地只读模型配置探测），不 spawn adapter，也不启动新的 Agent 会话或 Tern workspace。返回的 `config.valid` 在无配置时是 `null`；**inspect 里没有任何就绪字段，它从不声称接入已可用**。

- 有界只读检查，不猜别的项目当候选，也不问用户“当前目录是哪个项目”。
- 用同一份 `onboarding inspect` 的 `project_process` 按 [setup.md](setup.md) §0.2 核对项目要求。确认接入建议前给出冲突与处置选项。
- 正常路径只展示一句进展，例如「我会为 <项目名> 创建 Factory，先识别项目现有工具与已登录模型；默认在本机执行，任务改动使用独立工作目录」。
- 独立工作目录、现有模型路由、4 档模型策略和执行偏好按默认值采用，完成时告知。主干名、worktree 路径、模型和状态映射放在详细设置里。
- 例外（无 repo、多个无法确定的目标、项目已创建过）走 §6。

## 2. 给出接入建议（固定 5 模块 + 4 档模型策略）

按 inspect 返回的 `categories[]` 展示建议，**固定 5 个模块按顺序展示，每个集成单独一行**。将每行的检测、支持、选择和推荐状态译成用户可读说明，并区分检测到没有、当前项目是否适用、是否推荐选用；不要原样输出内部 JSON、role 枚举或 missing token。只有解决实际缺项时才解释对应技术细节。

- **5 个模块顺序固定**：
  1. 代码仓库（`repository`）
  2. 任务管理（`task`）
  3. 执行（`execution`）
  4. 消息通知（`channel`）
  5. 凭据管理（`secrets`）
- **workflow 不是待绑定的 provider 类别**：内置流程恒可用，项目可在 `.factory/workflows/<id>.md` 按裸 id 覆盖或新增，接入时不询问、不配置。
- **`execution` 是单一模块（受管执行底座 + 订阅搭配 + 可选扩展）**：由 `envctl` 统一部署与巡检，受管栈为 `tern` 终端承载 + 按订阅探测结果推荐的 Harness 组合（`server_resources.managed_stack = ['tern', ...recommended_harnesses]`）：
  - **Antigravity (`agy`) 订阅**：推荐 `agy + omp`（两者额度独立，高难走 `agy` `swarm` `neon`+`hydrogen`，日常/跨家族子代理可分流至 `omp`）。
  - **Claude 订阅**（无已登录 `agy` 且检测到已登录 `claude`）：推荐 `claude-code + omp`（Claude 订阅走官方 `claude-code`，其他模型与补充路由走 `omp`）。
  - **Codex / 其他模型**：仅需 `omp`（Codex 不限制三方 harness 使用，全 4 档可由 `omp` 承担，`codex` CLI 保持可选扩展而不默认推荐）。
  `Hermes (hermes)` 为可分离持久角色宿主（仅在检测到或配置于 `persist.agents` 时展示）；另含计算资源（`freestyle`）以及真实检测到但尚无 adapter 的工具，**没有单列的「远端计算资源」category**；`role` 只出现在执行行，取值 `harness`、`terminal`、`sandbox`、`compute`。
- **移除 `当前 harness`（`native`）行，还原 `agy` 一等支持**：不得生成「当前 harness / native」抽象占位行。必须列出具体检测到的 harness：`Antigravity (agy)`（支持 `plain`、`swarm`、`teamwork`）、`OMP (omp)`（支持 `plain`，在 3 类订阅组合中均推荐）、`Claude Code (claude)`（Claude 订阅时推荐与 `omp` 搭配，否则可选）、`Codex (codex)`（可选扩展，不默认推荐），以及仅在检测到或配置于 `persist.agents` 时展示 `Hermes (hermes)`（可分离持久宿主）。
- **`secrets` 模块**：包含 `1password`（`op` CLI，在 `.factory/factory.yaml` 仅保存 `op://` 引用）与 `dotenv`（本地 `.env` 文件，由 `init` 自动加入 `.gitignore` 防止误提交）。绝不在配置文件中写入任何明文密钥。
- 同一模块可以有多个集成行，不是互斥单选槽；行之间可以组合同用（例如 `agy` / `omp` / `codex` / `claude-code` 在 `tern` 承载中运行，或独立 `hermes` 宿主协调远端 Linux `tern` 上的 `agy`）。用户不需要先理解底层承载结构。
- `detected` 表示可执行文件在当前环境可解析（或通过只读本地配置文件核实）；`supported: false` 表示检测到工具但**当前没有 adapter**（标「尚未支持」），不推荐为可用、不自动安装；`selected` 表示本次配置里已绑定；`recommended` 是注册表策略，`!supported` 或已 `selected` 时为 false。
- adapter 行始终列出，`detected: false` 的行写「未检测到」；只有真实存在 adapter 的候选才可能被推荐（`tern` 与 `tmux` 均具备完整 runtime adapter；未安装 `tern` 且检测到 `tmux` 时推荐 `tmux`）。无 adapter 的候选（herdr、e2b、cursor 等）只在真实检测到时出现，**不得声称它们已安装或已支持**。
- `missing` 是稳定 token 数组：`bin:<可执行文件>`、`verb:<动词>`、`no_adapter`；行可用时为空数组。
- 未登录的候选写「待连接」，不显示成已接入。没被选中的 provider 不探问凭据。
- 默认开发 workflow 为 `autopilot-full`。与任务条件匹配的已选项目流程可以覆盖默认值；明确只要方案或 PR 时，到请求指定的交付边界。
- 消息通知（`channel`）按运行模式决定：
  - **三方自带人机 IM 的宿主（`hermes` / `openclaw` / `grokbot`）**：推荐 `persist.bot_mode: assistant`，跳过外部人机 IM 配置与探测，不产生缺失通道告警，AMG 严格用于内部 A2A / Inbox / `amg_task_*` 协作。
  - **原生宿主自带通道**：沿用宿主原生用户通道（`native-bot`）。
  - **需要外部飞书 / IM 通道**：任一持久角色（不限于 `luna`，含 `hornet` / `watcher` 及项目在 `.factory/agents/persistent/` 声明的 `im_binding: optional` 角色）均可按需选用 AMG `bot_channel`（`lark_reply` 回复原私聊，卡片与 `mode: "update"` 走 `amg_send` `card_spec`）。**选定 AMG 飞书时主通道恒为 `bot_channel`，严禁因 `amg_channels` 探测为空或提到 thread 汇报就将主通道降级为 `thread`**；`lark_thread_open` 只是卡片与临时任务 lane。绑定、已验证与「人机通道就绪」不是同一件事，见 §3.1。

### 2.1 输出模板：按模块接入建议

向用户展示时必须使用紧凑、对齐的 Markdown 表格，严格按 5 个模块顺序排列并清晰标注 `**推荐**` / `已选` / `可选` / `暂不选用` / `未检测到` / `尚未支持`（表格内容必须对应 `onboarding inspect --json` 实测结果，以下为标准版式示例）：

```markdown
### 按模块接入建议

| 模块 | 集成 | 状态 | 建议 | 说明 |
| --- | --- | --- | --- | --- |
| 代码仓库 | GitHub (`gh`) | 已检测到 | **推荐** | 关联 `<owner/repo>`，主干 `<base>` |
| 任务管理 | Linear (`linctl`) | 已检测到 | **推荐** | 绑定团队 `<team>` 并映射任务状态 |
| 执行 | Antigravity (`agy`) | 已检测到 | **推荐** | Antigravity 订阅主选：4 档主执行（`swarm`/`plain`），与 `omp` 额度独立 |
| 执行 | OMP (`omp`) | 已检测到 | **推荐** | 与 `agy` 搭配（额度独立）：承担伴随分流、备用及跨家族子代理 |
| 执行 | Codex (`codex`) | 已检测到 | 可选 | 可选扩展 CLI（Codex 不限制三方 harness，推荐直接走 `omp`） |
| 执行 | Claude Code (`claude`) | 未检测到 | 未检测到 | 可选扩展 Harness（仅 Claude 订阅时推荐与 `omp` 搭配） |
| 执行 | Hermes (`hermes`) | 已检测到 | 可选 | 可分离持久宿主（如独立运行 `luna`），仅检测到或配置时展示 |
| 执行 | Tern (`tern`) | 已检测到 | **推荐** | 受管终端与多机任务隔离承载，支撑 `hornet` 与 Task Owner |
| 执行 | tmux (`tmux`) | 已检测到 | 可选 | 标准终端复用承载（macOS / Linux 开箱即用，未装 `tern` 时推荐） |
| 执行 | Freestyle (`freestyle`) | 未检测到 | 暂不选用 | 可选远端沙箱计算资源 |
| 消息通知 | AMG (`amg`) | 已检测到 | **推荐** | 主通道 `bot_channel`（`lark_reply`）与项目讨论组 |
| 凭据管理 | 1Password (`op`) | 已检测到 | **推荐** | 使用 `op://` 引用注入环境变量，不落盘明文 |
| 凭据管理 | 本地文件 (`.env`) | 可用 | 可选 | 本地 `.env` 存放密钥，自动加入 `.gitignore` |
```

### 2.2 输出模板：模型与执行策略（4 档）

紧接着按本机已登录模型探测结果展示 4 档策略表，覆盖 `极难 (extreme)`、`困难 (hard)`、`普通 (normal)`、`简单 (simple)`：

```markdown
### 模型与执行策略（4 档）

| 任务难度 | Harness | Mode | 主模型 / 协作模型 | 推理强度 | 适用场景 |
| --- | --- | --- | --- | --- | --- |
| 极难 (`extreme`) | `agy` | `swarm` | `neon` / `hydrogen` | `xhigh` | 跨模块架构重构、高风险并发或疑难排障 |
| 困难 (`hard`) | `agy` | `swarm` | `neon` / `hydrogen` | `high` | 标准功能开发、多文件缺陷修复与完整评审 |
| 普通 (`normal`) | `agy` | `plain` | `hydrogen` | `medium` | 日常单模块开发、常规修复与默认任务档位 |
| 简单 (`simple`) | `agy` | `plain` | `hydrogen` | `low` | 文档修订、小范围改动与只读调查 |
```

- **模型与订阅搭配推荐规则**：只从本机已登录/已配置的模型中选择真实模型 ID（不猜不存在的模型，不启动 LLM 会话），并在 4 档表下附带一行订阅搭配说明：
  - **Antigravity (`agy`) 订阅（`subscription_profile: agy`，推荐 `agy + omp`）**：`agy` 与 `omp` 额度独立；`极难` / `困难` 优先 `agy` `swarm` + `neon` 主模型 + `hydrogen` 协作模型（`worker_model`），`普通` / `简单` 优先 `agy` `plain` + `hydrogen`；日常或跨家族子代理可分流至 `omp`。
  - **Claude 订阅（`subscription_profile: claude`，推荐 `claude-code + omp`）**：Claude 订阅走官方 `claude-code` CLI 映射 `opus` / `sonnet` / `haiku`（`plain` 模式），其他模型与补充路由/跨家族子代理走 `omp`。
  - **Codex / 其他模型（`subscription_profile: omp-only`，仅需 `omp`）**：Codex 及其他三方模型不限制三方 harness 使用，由 `omp` 单独覆盖全 4 档，不额外强制推荐 `codex` CLI。
  - `swarm` / `teamwork` 仅 `agy` 可用；其余 harness 降级为 `plain` 模式。确认后的 4 档策略写入 `.factory/factory.yaml` 的 `model_policy`（`default_tier: normal` + `tiers.{extreme,hard,normal,simple}`）。

### 2.3 部署形态（本机单机 vs 远端 Linux 服务器拆分部署）

在建议中说明当前适用的部署形态（默认**本机单机**；检测到或指定远端服务器 / 独立 `hermes` 协调者时推荐**远端 Linux 服务器拆分部署**）：

- **本机单机（`deployment.mode: local`）**：协调者与 Task Owner 运行在同一台本机。
- **远端 Linux 服务器拆分部署（`deployment.mode: split-server`）**：例如独立 `hermes` 运行 `luna`（负责对人通道与统筹），远端 Linux 服务器运行 `tern` + `agy` 承载 `hornet` 与 Task Owners。
- **Git 受控资源 vs 本机忽略文件边界**：
  - **提交进 Git（跨机器共享的 server-side 配置与资源）**：`.factory/factory.yaml`、`.factory/standing-orders.md`、`.factory/workflows/`、`.agents/skills/assign-*`、`.factory/server/{skills-manifest.json, amg-client.json, envctl.json, bootstrap.sh}`。
  - **仅留本机（自动加入 `.gitignore`）**：`.factory/local.yaml`（本机 target 路径、本机 `tern_socket`、`options.client` 等本地覆盖）、`.env`（选用 `dotenv` 时）与 `.factory-state/`（运行态与本地临时规则）。

建议末尾只问一次：按这份接入方案与 4 档模型策略创建，还是调整其中任意一行。

## 3. 一次确认

这次确认同时核对项目关联与集成选择；之后不再重复问「是否允许写配置」。

- 用户选择调整时只讨论被调整项（例如只改通知渠道，就不重问仓库、团队与本机执行方式）。
- 调整造成新的范围或授权影响时，展示变化后的结果再确认。
- 有明确任务、仓库或 provider 指定时直接反映到方案，不重复询问已经决定的事项。
- 「确认」指等待真实答复：超时、跳过或未回复都不代表同意；未确认前不启用任何集成，也不创建 service。

### 3.1 执行与交接偏好（首次接入）

先从 `onboarding inspect --json` 的 `categories` 中选择真实支持的 runtime，再读 `runtime_candidates` 对应 provider 的 traits、targets、options；已绑定 runtime 的当前事实在 `runtime_traits`、`runtime_targets`、`runtime_options`。不能把检测到但无 adapter 的工具选成可用 runtime，也不声称 herdr 或 multica 已有 adapter。能力来自所选 manifest，不硬编码 provider 名。`handoff_policy` 给出当前项目默认与显式 service 覆盖；已有有效偏好直接沿用。

以下偏好**全部采用默认配置并在完成摘要中明示**，详细字段与 `options.client` GUI 启动流程见 [setup.md](setup.md) §1.1–1.2：

1. **开发资源、Harness、4 档模型策略与部署形态**：单目标直接采用；多目标写入 `targets[]`，手动任务在准备 `wt` 前由 `onboarding select-target --json` 选择。多机不同 home 时在各 target 下分别配置 `install_roots` / `skill_dirs`。按具体可用 harness（`agy` 支持 `plain` / `swarm` / `teamwork`、`omp` 需显式模型、`codex`、`claude-code`、`hermes`）写入 4 档 `model_policy`，并在需要持久团队时写入 `persist.defaults` / `persist.agents.<role>`（`harness`、`spawn_mode`、`session_mode`、`model`、`effort`、`target`），避免留空导致运行时模型漂移。选定 `secrets`（`1password` 或 `dotenv`）与 `deployment`（`local` 或 `split-server`）时同步落盘配置与服务端资源包。
2. **交互式开发（`options.development.interactive`）**：支持 `interactive_session` 时默认 `true`。
3. **handoff 默认偏好（`handoff_policy.default`）**：默认设为 `coordinator`（保留既有 `handoff[]`）。
4. **独立本机展示（`options.client`）**：默认不启用；显式启用时的 socket 与实时桌面验证见 [setup.md](setup.md) §1.2（持久化的 `defaults export com.apple.spaces` 不作位置证据）。
5. **通道模式**：AMG 主通道默认 `bot_channel`（`lark_reply` 回复原私聊，卡片与 `mode: "update"` 见 [amg/README.md](../integrations/amg/README.md)）。

已写入 `runtime_options` 的值由后续 `/factory-setup` 沿用。

## 4. 连接、写配置、真实校验

用户确认后自动完成选中集成的连接检查、必要的项目设置、写入点内的配置变更，以及从原始入口读取设置的验证。进展只显示结果导向的一句话，例如「接入方案已确认，正在连接 <provider> 并验证当前项目能否直接使用」；不逐条直播 CLI、配置字段、SHA 或预检输出。

- Linear 先读取实际 team 状态，再映射 `queued`、`running`、`handoff`、`done`。如果团队没有 `In Review`，按团队现有状态和交付条件落配置。

缺项处理：

- 唯一明确的 team 直接使用，不再问范围；存在两个真实候选时才问「任务使用哪个团队」，并附能区分的项目或仓库证据。
- 选中某 provider 但未登录：说清缺什么（例如「还需要连接 Linear 才能读取任务」），提供当前工具实际支持的登录入口。不索要明文凭据，不在确认前替其他 provider 触发登录。
- 连接失败：保留已确认方案与已完成步骤，修复后从失败位置继续，不重开整套 create。
- 可选集成失败：说明缺失能力，允许回到基础接入；必需能力失败：明确未完成，不静默更换 provider，不冒充成功。
- 所选执行方式若无法满足任务，说明具体缺项并给可行建议。新增 Tern、远端资源或付费能力属方案变化，不能当隐藏 fallback 自动启用。

写入、提交与提交后读回按 [setup.md](setup.md) §0。校验用 `<CLI> onboarding verify --json`，它读取本次确认的真实配置与绑定并运行选中 provider 的 `integration check`（能力探针边界见 setup §0.6），**不创建 service、不启动宿主、不写任务或仓库**：

- `configured` 与 `ready` 是两个独立的顶层布尔，沿用 doctor 的 static/live 分离。`configured:false` 时 `checks` 为空且 `ready:false`。
- 就绪真值取自 provider 自己的报告（`ready` 或 `live_ready`）。**未绑定的能力不是 blocker**：只有原生手动配置（没有 task、repository、runtime 绑定，workflow 恒由内置提供）也可以真的 `configured:true`、`ready:true`，这种情况下报「已可用」是正确结论。
- AMG 私聊检查单独展示。`assign-luna` 在新的上岗会话核实接收与回复，因此 create 无需等待该会话的私聊验证。
- 阻塞项在顶层 `blocked[]`（`{scope, reason}`，与 doctor 同形），警告在 `warnings[]`；`next_action` 是唯一可执行步骤，`kind: none` 表示已就绪无需动作，`kind: human` 说明谁要做什么，`blocked_by` 列出对应 scope。**不编造 shell 命令。**
- 退出码：配置缺失 exit 2 `config_missing`；`configured:false` 或 `ready:false` exit 1；只有 `ready:true` 才 exit 0。

## 5. 按使用路径判定完成

检查的是「下一步是否真的可以用」，不是「配置文件是否写好」：

- 所选 task、repository 能完成本次接入所需的读取或解析；`workflow list` 能列出内置流程，项目层文件（若有）按裸 id 解析。
- 实际执行方式可用，且没有制造无用途的 Agent 或临时 workspace。
- 原 repo 与当前会话能发现本次生效的配置；配置若只存在于未合并分支，**不显示原目录已可用**。
- 配置写入**当前 repo** 下的 `.factory/`，不切换原 repo 的分支。可先用 `<CLI> init --scaffold [--with <providers>] --dry-run --json` 生成骨架再按实测字段补齐。选用 `split-server` 或需要生成远端 Linux 服务器资源时，运行 `<CLI> onboarding bundle --write --json` 生成 `.factory/server/*` 并确认 `/.factory/local.yaml` 已加入 `.gitignore`；选用 `dotenv` 时确认 env 文件已加入 `.gitignore`。若某项项目规则要求配置合并后才生效，就在独立 worktree 里准备该提交，并且**不用未合并的配置证明原目录已可用**。
- 用户主检出的分支与已有未提交工作保持不变。
- 手动使用不依赖 service 定义、控制任务或宿主健康轮次。
- **配置与验证优先收口**：先完成 `.factory/` 落盘与 `onboarding verify --json`，如实汇报接入状态、已应用的默认配置（多机调度策略、`interactive: true`、`handoff_policy: coordinator`、未开独立 client、`bot_channel`）和任何阻塞项；若用户同时授权清理仓库内冲突文档并提 PR，在汇报初始化结果之后再在独立 worktree 执行，不让文档 PR 阻塞初始化反馈。

这些检查自动完成，不再向用户发「请确认检查结果」或「是否继续生成配置」。只有确实无法自行处理的事项才交接。

## 6. 例外流程

| 情况 | 用户看到 | 系统如何继续 |
| --- | --- | --- |
| 项目已接入且健康 | 「这个项目已接入，可以直接使用 `/factory`；调整设置使用 `/factory-setup`。」 | 不覆盖、不重建、不重复确认全部集成 |
| 有中断的创建 | 已确认方案与唯一未完成步骤 | 对账后续做该步骤，不重复资源与问题 |
| 多个候选 repo 或团队 | 可区分的候选及影响 | 只等目标选择，然后回到原流程 |
| 用户取消 | 已保留的进度与下次恢复入口 | 不新增连接或服务，不覆盖已存在资源 |
| 必需连接失败 | 当前不可用的能力、已完成部分、准确恢复动作 | 不报成功、不换 provider、不要求重来 |
| 可选能力失败 | 已可用的基础能力与受限项 | 用户可略过可选项，结束时明确实际连接状态 |
| 仓库规则要求合并后生效 | 「配置已准备，待合并后生效」及对应 PR | 不显示已可用；实际生效后才给成功 summary |

## 7. 回复：简短 summary + 一个下一步

成功回复固定回答四个问题：哪个项目可用了、接了哪些能力、默认如何工作、现在该做什么。

- 只汇总**实际启用**的集成与关键默认，不重复整份候选清单。
- 只给**一个**下一步，且从原始意图生成，不固定打印一整页命令：
  - 原始请求已带后续任务且已授权继续 → 简短说明接入完成并接续处理，不再次问是否开始。
  - 只要求创建 → 提示在项目内执行 `assign-luna`，由 Luna 组织持久团队。
  - **存量项目（`project_kind: existing`）** → 在 `/factory-create` 完成后，明确建议执行 `/factory-maintain`，并向用户说明其作用：为存量项目创建或维护真实验证技能 `verify-<repo>`、运维技能 `operate-<repo>`、按需建立形式化验证技能，并对账项目级上岗技能 `assign-*`。
  - 需要合并配置或补认证才能使用时 → 显示「待完成」，只给阻塞当前目标的动作，不同时推荐尚不能使用的 `/factory` 命令。
- 主 summary 用人能直接理解的状态与动作，不展示内部校验字段、SHA、YAML、状态映射、doctor、adoption、控制记录、模型或安装路径。详细证据保留可查询入口，用户要求或实际排障时再展开。

## 8. 可选延伸：持续自动处理


持续监控由 Luna 在上岗后与用户确认。create 请求里已明确授权的后续工作按第 7 节接续。
