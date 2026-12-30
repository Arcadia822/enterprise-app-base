# setup：配置写入的共用步骤与更新分支

两个入口共用本文件：**首次接入**用 [`/factory-create`](create.md)，**调整已有接入**用 `/factory-setup`。先读 [../references/rules.md](../references/rules.md)。§0 是两者共用的机械步骤，§1 是更新分支。

`<factory>` 解析优先级：**优先使用项目内建 `.agents/skills/factory`**，不存在时回退至 `~/.agents/skills/factory`。
`<CLI>` = `bun <factory>/scripts/factory-cli.ts --project <repo>`。

## 前置依赖自检（Pre-Flight）与 Agent 自主入职优先原则

在新机器上首次运行 `/factory-setup` 或 `/factory-create` 前，**由入职 Agent 主动承担全部机械安装与配置工作**，而非把命令丢给人类手工复制粘贴：

1. **自动依赖安装与 AMG 补齐**：先检查必备 CLI（`bun`、`wt`、`tmux` 或 `tern`，完整持久模式还需 `amg` 与宿主 AMG 插件）。当本机未检测到 `amg`（或缺失 `~/.gemini/config/plugins/amg` 插件），且用户**未显式选择**轻量无 AMG 模式时，setup 流程应主动完成 `amg` CLI 安装、`agy plugin install`（Antigravity `agy-amg` 插件）与 `amg setup omp`（如本机安装了 `omp`）配置，或调用项目内已有的引导脚本。
2. **自动绑定 AMG 通道 / Vault 与生成 `.factory/local.yaml`**：由入职 Agent 按运行模式自动完成配置——若目标宿主自带人机 IM（如 `hermes` / `openclaw` / `grokbot`），直接启用 `persist.bot_mode: assistant`（跳过外部人机 IM 配置与探测，AMG 仅用于内部 A2A / Inbox 协作）；若需要外部飞书通道，由入职 Agent 主动引导 `amg lark setup`（或 `amg vault put lark app_id|app_secret`）并绑定 `amg_resource_bind`。按主机承载形态从 `.factory/local.yaml.example` 或分角色模板（`.factory/local.<role>.yaml.example`）生成本机 gitignored 的 `.factory/local.yaml`（所有持久角色均默认支持 `tmux` + `spawn_mode: independent` 独立启动，**不强依赖 `/swarm` 或 Luna**，`in-swarm` 与外部 IM 绑定均为可选项）。
3. **人类只需提供最小必要输入**：整个入职过程中，AMG 的安装、注册与配置全部由工具链与 Agent 自主完成（无需人类在 `.env` 中手填任何内部 `AMG_*` 环境变量）；仅在启用外部飞书通道且提示时请人类提供飞书 App ID / App Secret（或扫码授权完成 `amg lark setup`）以及汇报群 / 私聊目标（`chat_id`），其余检查、安装、绑定与配置落盘均由 Agent 自动收口。

> 持久角色上岗、通道模式与 `.factory/local.yaml` 覆盖规则见 [../references/human-channel.md](../references/human-channel.md) 与 [../references/factory-yaml.md](../references/factory-yaml.md)。机器本地覆盖（`tmux`/`tern` 选择、`persist.bot_mode: assistant`、本机路径、可选外部 IM 通道与 Watcher 订阅绑定）请使用 `.factory/local.yaml`（已 gitignore），可参考 `.factory/local.yaml.example` 或分角色模板 `.factory/local.<role>.yaml.example`。

## 0. 共用机械步骤

### 0.1 写入点与锁

首次本机接入的活动写入点是本次确认的原 repo。已有外部配置写者时按 `config_writer` 指定检出处理，只有一个 service 或没有 service 时可省略。先核对是否有其他配置写者，写入结果未知时对账，不启动第二个写者。未绑定 task 的本机配置不要求控制 issue；有外部写者且已绑定 task 时，其他位置提交真实配置请求，不直接覆盖。

### 0.2 读事实，不读用户

逐项从仓库与本机读，记下「看到什么、结论是什么」：Task 系统形态、`git remote -v` 与主干、可用 runtime target 与 `secrets` 配置（`1password` 的 `op://` 引用或 `dotenv` 相对路径）、`model_policy` 4 档本机可用模型、`deployment` 形态（`local` 或 `split-server`）及 `.factory/local.yaml` 本地覆盖、成员与批准人。workflow 不需要选择或绑定：`workflow list --json` 列出内置定义，项目层文件按裸 id 覆盖。执行认证 CLI 的身份在实际执行面里核验，不把单个执行面的认证失败当成全局未登录。

只问无法查到、也无法按现有授权或默认值确定的必需信息，一次列清缺项。执行与交接偏好按 §1.1 采用并告知。

#### 项目流程核对（首次接入与调整都执行）

在建议或写入前运行 `<CLI> onboarding inspect --json`。读取 `project_process.sources` 指向的项目 `AGENTS.md`、流程文档和技能，按文件的适用目录、触发条件及明确引用判断实际生效范围。跟进明确引用且仍在项目内的流程要求。将这些文件作为评审材料，扫描阶段不调用其中的命令或技能。结合选定的 Factory 流程、项目 standing 及实际仓库规则，检查是否有条款要求另建队列、重复派发 owner、强制额外人工审批、改变验证或合并条件，或把合并、任务状态和收尾交给其他会话。通用代码规范和有效的仓库保护规则继续适用。报告 `project_process.warnings` 和其他未核实范围。

有冲突时在本轮报告中逐项给出 `路径:行号`、触发范围、与哪条 Factory 规则冲突以及对任务的影响。按条建议将仍需要的步骤整理成 `.factory/workflows/<id>.md` 下的自定义 workflow（可用 `base: autopilot-full` 并声明适用条件和依赖），或从原文移除已经退役、重复的要求。属于长期通用规范且与流程无关的条款保留原处。没有冲突时说明已核对范围；发现候选文件本身不算冲突。

普通开发默认使用 `autopilot-full`。在汇报默认 workflow 可用前，确认所选 Task Owner 的执行面有独立子代理能力。无 runtime 的项目按 [dispatch.md](dispatch.md) 核对实际 harness；只完成配置验证时，只报告绑定和配置已经可用。

迁移前给用户看具体条款和差异，按用户已选定的方式处置。纳入自定义 workflow 后，用 `workflow resolve --input '{"id":"<id>"}' --json` 读回正文、来源、继承与依赖；核对原条件确实选中新流程。若规则适用于持续职责，还要核对该 service 的 `workflows`、匹配条件及新版本的生效证据。确认原适用范围都有替代流程后，才在已授权范围清理重复条款。已确认但未处置的冲突按适用范围标为待处理，独立的配置工作照常继续。

### 0.3 写配置、落盘与提交

按 [../references/factory-yaml.md](../references/factory-yaml.md) 写真实配置：

- 只写本次明确选用的绑定及其真实配置。**不写 `bind.workflow`**（已退役，出现即为待清理的旧配置）；未选择的 task、repository、runtime、channel、compute、secrets 均省略，其 scope 与 provider 配置也不填。
- `services` 按需，首次接入默认不写。用户选择持续自动处理后才新增完整的 `purpose`、`workflows`、`run` 与项目规则。只有绑定 task 的队列 service 才写真实 `intake` 和 `control_task`；没有 task 绑定时不造控制 issue。
- 不留占位、不填假资源、不写密钥。`secrets` 只写 `1password`（`op://` 引用）或 `dotenv`（相对路径，自动写入 `.gitignore`）。需要真实 `control_task` 时先查同用途记录再创建或复用。
  - **存量凭据零明文导入守则（`bring-secrets`）**：迁移存量 `.env`、macOS Keychain 或 Vault 凭据时，Agent 全程不得看到、打印、导出或回传任何明文秘钥值：
    1. 严禁对秘钥源执行 `cat`、`grep`、`head`、`source`、编辑器打开、`security ... -w/-g`、`printenv`/`env` 或 `inject ... -- echo` 等明文读值命令；
    2. 仅允许用 `test -f <path>` 确认文件存在，或调用工具自带的「仅列名称（names-only）」命令（绝不搜索整盘找 `.env`/秘钥文件）；加密 `.env`（如 `dotenvx`/`sops`）直接报告不可直读；
    3. 配置中只写 `op://` 引用或环境变量名，不保留源头外泄路径，也不删除、重命名或覆盖源工具/源文件中的存量条目；需要输入或确认值时交由工具原生交互确认或人工完成。
- **Git 提交内容 vs 本机忽略文件**：`.factory/factory.yaml`、`.factory/standing-orders.md`、`.factory/workflows/`、`.agents/skills/assign-*` 与 `.factory/server/*` 随项目提交到 Git；`.factory/local.yaml`（机器本地覆盖）、`.env`（使用 `dotenv` 时）与 `.factory-state/` 保留在本机并加入 `.gitignore`。选用 `deployment.mode: split-server` 时运行 `<CLI> onboarding bundle --write --json` 生成 `.factory/server/{skills-manifest.json, amg-client.json, envctl.json, bootstrap.sh}` 并确保 `/.factory/local.yaml` 已加入 `.gitignore`。
- 写 runtime target 的 `root` 时：能从目标执行面读到真实 home 就直接写该绝对路径（本机可用本机 home，远端必须远端 home）；读不到就省略，由 runtime 在目标上解析为 `<目标机 home>/.factoryio/<项目名>`。项目名用 `defaults.name`，不用带 worktree 后缀的目录名。已有显式 `root` 原样保留，不改写、不清理；`root` 只放运行记录，`output.dir` 与 host cwd 独立。

仅含内置流程与本地具体 harness（未绑定外部 task / repository / runtime）的确认方案不需要源码调查或另派配置研究任务。直接用 `onboarding inspect` 的 `defaults.name` 作为 `name`，生成 `{version: 2, name, members: [{id: <所选具体 harness 名，如 agy/omp/codex/claude-code/hermes>, kind: "agent"}]}`。`members[].id` 使用实际检测并选中的具体 harness ID，**绝不使用「当前 harness」或 `native` 占位名**，模型与外部账号按 `model_policy` 或按需补齐。先用 `init --from <输入文件> --dry-run --json` 校验，再实际 `init`，最后从原目录运行 `onboarding verify --json`。这些结构字段留在工具输入中，不要求用户填写；不补 task、repository、runtime、service 或 config_writer。仅所选 provider 的额外要求才继续查对应文档。

用 `factory-cli init --from <YAML>` 将确认的配置落到原 repo 的 `.factory/`，随后从这个原目录校验。不得为创建或维护配置切换用户主检出分支，也不直接提交或推送用户的主干。需要按项目规则共享配置时，在独立 worktree 准备提交与 PR；只有本地活动配置确实可用时才报已接入，只有未合并 PR 时报告待完成。

### 0.4 静态检查

`<CLI> doctor --json` 静态读 `config_valid`、`integrations.<name>.{verbs_available, verbs_missing, bins_ok, check}`、`blocked[]`。static 下 `live_ready` 为 `null`、`services_live` 为空，**配置有效不等于就绪**。

### 0.5 live 检查与采纳证据

`<CLI> doctor --live --json`：对每个绑定 provider 跑 `integration check`，对每个已定义 service 读 `services_live.<name>.{address, adoption}`。分开判定：每个 `integrations.<name>.check.ok` 为真、`blocked[]` 为空才叫 provider 可读；`adoption.ready` 需要当前 `service_version` 至少两个不同的健康轮次且最新一轮健康。**没有 service 定义时不存在采纳判据，不因此判定接入失败。**

### 0.6 首次接入校验（create 用）

`<CLI> onboarding verify --json` 读取本次确认的真实配置与绑定并运行选中 provider 的 `integration check`，区分顶层 `configured` 与 `ready`，阻塞在 `blocked[]`、警告在 `warnings[]`，`next_action` 是唯一可执行步骤。provider check 可能执行其能力探针（例如 Tern 目标的临时文件写入检查）；它不创建 service、不启动宿主、不写任务或仓库，也不要求先跑完整 doctor 才给结论。两处结论不一致时以能复现命令的一方为准并如实报告。退出码：配置缺失 exit 2 `config_missing`；`configured:false` 或 `ready:false` exit 1；只有 `ready:true` 才 exit 0。详细字段见 [create.md](create.md) §4。

## 1. 更新分支（`/factory-setup`）

适用：项目已有 `.factory/factory.yaml`。**不重派已有 run，不替换已有 PR，不重启历史运行。**

1. **读现状。** 按 §0.2 运行 `onboarding inspect` 并核对项目流程。再用 `<CLI> doctor --json` 与 `doctor --live --json`，逐项判断 `blocked[]` 归属：能自行修复的配置与引用问题，或需要人处理的授权、资源与不可逆取舍。
2. **按需读历史。** 有 task 绑定与真实 `control_task` 时才读控制请求；有外部 runtime 才读运行状态。原生会话对账真实工具句柄与报告，不因没有服务控制记录就创建 issue。
3. **按写入点更新。** 本机模式直接用确认的活动配置与 init 的幂等校验更新，不切用户分支。已有远端配置写者时只提交真实的配置请求，由写者落盘并读回；只有实际请求存在时才记录 Factory-Request 与 applied，received 不等于 applied。存在 §1.1 的缺项时先问完再一并写入。
4. **按使用方式验证。** 无 service 或原生当前会话模式执行 `onboarding verify`，不要求宿主采纳。外部 service 才核对新版本的健康轮次。更新不重启在途 run、不替换已有 PR，在途输入保持不变。
5. **维护巡检。** 引用完整性：规程与 references 互相引用的文件都存在；`workflow list --json` 能列出每层定义，service 的 `workflows[].ref` 是能解析的裸 id。检查 `.factory-state/local-orders.md`（`factory-cli orders list --json`）中的运行期本地覆盖，将已稳定的长期约束沉淀进 `.factory/standing-orders.md`（每条一行、可执行）并清理已合入的本地项。运行 `bun <factory>/scripts/assign-skills.ts --project <repo> --check`（漂移时 `--write`，生成全部内置与 `.factory/agents/persistent/` 持久角色的 `assign-<role>` 并清理无章程的冗余目录），并运行 `bun <factory>/scripts/sync-subagents.ts --project <repo> --check`（或 `<CLI> onboarding subagents --check --json`；漂移时 `--write`，默认同步 `.agents/agents/` 与 `.omp/agents/`，Claude 订阅可用 `--targets claude-code,omp`，仅清理含托管标记的废弃文件而不触碰用户手写自定义子代理）。当 `deployment.mode: split-server` 或已存在 `.factory/server/` 时，运行 `<CLI> onboarding bundle --check --json` 检查服务端资源漂移（漂移时执行 `<CLI> onboarding bundle --write --json` 重新生成并确认 `.factory/local.yaml` 处于 `.gitignore`）。代码化候选（输入稳定、步骤机械、验证便宜、已跑熟）作为普通任务走完整流程，不为「以后可能用到」提前做。

### 1.0 旧 provider 迁移与一次性导入（只在显式选择时）

配置里仍有 `bind.workflow`、`workflow.routes` 或只为提供 workflow 而存在的 `integrations.<name>`（如旧的 pstack 段）时，它们都已退役。迁移只在用户明确选择时执行一次，运行期不读取旧 provider：

1. 先 `migrate --json`（默认 dry-run）读差异，保留原定义来源路径、源版本或 commit、内容哈希与适配说明；确认后再 `migrate --apply`。它做机械替换：删 `bind.workflow` 与旧 provider 段、service ref 归一裸 id、项目 workflow 补原生 frontmatter 并把 `base:` 归一裸 id、把旧的依赖根改名到 `factory`/`global`/`project`，并补 `integrations.tern.skill_dirs`。**不碰 targets，不碰任何 run record 或在途输入。**
2. 需要把旧目录的流程正文带进新目录时，用 `workflow import --from <原 source_dir> --layer global --ids <实际引用的 id> --dry-run --json` 先看清单，再实际导入。导入记录源路径、源版本或 commit、源哈希与适配说明；不软链、不静默覆盖同名文件。
3. 升级已导入的定义时展示差异与冲突：源与本地都被改过就停下来让人选择保留哪份，不自动合并。
4. 迁移与导入都只影响下一次已确认允许的派发；在途运行按原地址与冻结输入继续，配置变化不会被当成新 run。

### 1.1 执行与交接偏好

沿用 §0.2 取得的 `<CLI> onboarding inspect --json`。从 `categories` 中真实支持的 runtime 行（当前原生支持 `tern` 与 `tmux`）选择候选，并读取 `runtime_candidates` 对应 provider 的 manifest traits、已有 targets 与 options；已绑定 runtime 的当前事实仍在 `runtime_traits`、`runtime_targets`、`runtime_options`。在未安装 `tern` 的新机器（macOS / Linux）上可直接选择 `tmux` 作为交互式本地执行承载（支持 `start`/`status`/`result`/`send`/`capture`/`cancel`/`release`、`interactive_session`、`human_takeover` 与 `wt` 隔离校验）。只凭已检测到可执行文件、没有 adapter 的候选（如 `herdr`、`multica`）不能选为 runtime。能力来自所选 manifest，不按 provider 名硬编码。`handoff_policy` 展示当前项目默认与显式 service 覆盖。已知的有效偏好直接沿用，只在用户要求调整时重问。

1. **开发资源、Harness 与 4 档模型策略（`agy` / `omp` / `codex` / `claude-code` / `hermes`）。** 沿用已配置的目标；具体执行 harness 包含一等支持的 `agy`（支持 `plain`、`swarm`、`teamwork` 模式）、`omp`（强制显式模型）、`codex`、`claude-code`，以及适合作为独立协调宿主的 `hermes`。4 档 `model_policy`（`extreme` / `hard` / `normal` / `simple`）决定默认与分难度路由（`agy` 下 `extreme`/`hard` 优先 `swarm` + `neon` 主模型 + `hydrogen` 协作模型，`normal`/`simple` 优先 `plain` + `hydrogen`；其他 harness 按能力档位自动降级/类推）。多机手动派发在准备 worktree 前运行 `onboarding select-target --json`，从健康且有空位的目标随机选一台；本机与服务器差异路径可写入 gitignored `.factory/local.yaml` 覆盖，而不污染 `.factory/factory.yaml`。固定目标时写 `options.development.target`。不同机器的绝对路径写入各自的 `install_roots` 与 `skill_dirs`，并按需配置 `capacity`。持久角色（内置 `luna` / `hornet` / `watcher` 及项目在 `.factory/agents/persistent/` 定义的持久角色）的默认与分角色运行时写入 `persist.defaults` 与 `persist.agents.<role>`（`harness`、`spawn_mode`、`session_mode`、`model`、`effort`、`target`、`im_binding`、`channel`、`subscriptions`），三方自带 IM 宿主可设置 `persist.bot_mode: assistant`，外部监控写入 `persist.watchers[]`；service 的 `run.{target, host_target, harness, spawn_mode, session_mode, model, effort}` 各自沿用。
2. **交互式开发会话（`options.development.interactive`）。** 所选 runtime manifest 的 `capabilities.runtime` 含 `interactive_session` 时默认 `true`（可接手交互会话），只在用户明确要求改为静默（`false`）或不支持时调整。
3. **handoff 默认偏好（`handoff_policy.default`）。** 首次接入默认写入 `coordinator`（通过协调者 Hornet 中转），仅在用户明确要求调整时改写顶层 `handoff_policy.default` 或单 service 的 `run.handoff_policy`。有效顺序固定为本次任务显式要求 > service 覆盖 > 项目默认 > `direct`。`handoff` 数组仍是渠道路由规则，与本项无关，不改动。
4. **独立本机展示（`options.client`）。** 默认不启用（直接复用当前 Tern），只在用户明确要求或已有 `options.client` 需要调整时配置 `daemon_socket` 与 `control` 并核实显示器 1、桌面 4 归属。

### 1.2 Tern 专用本机 client 的接入前置

配置 `options.client` 时，`daemon_socket` 与 `control` 必须一起提供，为两个不同的本机绝对 socket 路径。runtime 用 `tern daemon --socket <daemon_socket> --login` 建立专用 daemon 并通过 inspect 读回；图形 client 必须由能确认本机桌面位置的 setup 执行面建立。runtime 返回 `client_setup_required` 时，按下面步骤补齐已有接入，不另起任务或改成其他 target：

1. 切换到显示器 1、桌面 4，确认有权在该处打开本机窗口；实际环境缺少此位置时报告精确前置缺项。
2. 用返回的真实 launch argv 启动 detached 本机 client，并保存进程句柄。argv 形态为 `['env', 'TERN_DAEMON_SOCKET=<daemon_socket>', <实际 tern 路径>, '--control', <control>]`；环境只传给该子进程，不改当前协调者环境。detach 后继续读取原句柄，不在阻塞等待中重新启动 client。
3. 用实际、实时的 Space 与窗口归属读回确认专用 client 确实在显示器 1、桌面 4，再运行 `tern ctl --control <control> state` 核对准确端点、配置的本机 daemon socket 与实际远端路由。`defaults export com.apple.spaces` 是可能过期的持久化状态，切桌面快捷键 exit 0、窗口 bounds 或启动参数也不能单独证明位置；即使预先切到桌面 4，新进程仍可能恢复到旧桌面。位置读回不符时，只关闭本次拥有的 client，报告 GUI setup blocked 并继续非 GUI 检查；不能复用错误 Space 的现有端点，也不能宣称接手入口可见。client 创建成功或仅有 daemon inspect 都不足以证明任务已可接手。
4. 远端任务经这个专用 client 连接真实远端后，从对应远端 daemon 的 inspect 树取得该 client 的实际远端 window key，显式传入 `ExecutionInput.placement.window`；不能复用本机协调者的 `TERN_WINDOW_KEY`、其他 client 坐标或历史 window id。保留实际 endpoint 路径，沿既有任务地址核对 block、进程与交互入口，交付真实接手位置。

## Reply

调整了哪些能力、当前是否可用、项目流程冲突及建议处置、必要阻塞与一个下一步。SHA、请求应用和宿主采纳证据保留在详细记录，只有影响用户下一步时才展开。
