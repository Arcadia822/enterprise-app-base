# `.factory/factory.yaml` 配置参考

CLI 读取 `version: 2` 的项目配置。结构校验以 `scripts/lib/config.ts` 的 `validateConfig` 与 `scripts/lib/service.ts` 的 `parseService` 为准。

`.factory/standing-orders.md` 保存受版本控制的长期基线规则原文（仅 `config_writer` 或 PR 修改）；运行期本地临时覆盖规则写入 `.factory-state/local-orders.md`（通过 `factory-cli orders list|add|remove|clear` 管理，优先级高于 `.factory/standing-orders.md`，且在 `onboarding bootstrap` 与上下文注入中自动合并加载）。`standing_orders` 只作为 init 的输入，写入独立文件后不保留在 YAML 中。配置中的密钥只能使用环境变量名引用。

把可共享的项目配置、流程定义与服务端引导资源提交到 `.factory/`（包括 `.factory/factory.yaml`、`.factory/standing-orders.md`、`.factory/workflows/`、`.agents/skills/assign-*` 与 `.factory/server/*`）；不要提交凭据、个人机器覆盖或运行记录。`init` 默认将 `/.factory-state/` 加入 `.gitignore`；选用 `secrets.provider: dotenv` 时自动将 `/<secrets.file>`（默认 `/.env`）加入 `.gitignore`；选用 `deployment.mode: split-server`、`--server-bundle` 或 `onboarding bundle --write` 时自动将 `/.factory/local.yaml` 加入 `.gitignore`，不会变更 Git 索引。已有的 `.factory/` 忽略规则仍由项目维护者决定如何调整。

## 项目字段

| 字段 | 要求与含义 |
| --- | --- |
| `version` | 必须为 `2` |
| `name` | 真实项目名，用于地址和报告 |
| `short_name` | 可选，3–4 位大写字母/数字项目缩写（匹配 `^[A-Z][A-Z0-9]{2,3}$`，如 `FAC`、`AMG`、`TACO`），用于 Tern 共享会话命名（`<ABBR>-Tasks` / `<ABBR>-Roles`）；省略时按 `name` 确定性推导 |
| `bind.task`、`bind.repository`、`bind.runtime` | 已安装 provider 名，**可选**。未绑定的能力不可用，调用其动词会 exit 2 `capability_not_bound`；绑定时其 scope 与 provider 一致性仍必须完整（`task.scope.team`、`repository.scope{repo,base}`） |
| `bind.workflow` | **已退役**。workflow 不再需要绑定，出现该键是待清理的旧配置（doctor 报 warning）。引用一律使用裸 id，项目定义放在 `.factory/workflows/<id>.md` 并自动参与合并 |
| `bind.channel`、`bind.compute` | 可选 provider 绑定 |
| `task.scope`、`task.states` | 绑定 `task` 时提供：真实 team 标识（必须）与可选 project 标识，以及四个语义槽位到原生状态的映射 |
| `repository.scope` | 绑定 `repository` 时提供：真实 `repo` 与主干 `base` |
| `members` | 真实成员列表，区分 human 与 agent，按需记录系统身份与模型 |
| `services` | 名称到 service 定义的映射，**可选**。缺省或空映射 `{}` 表示没有持续服务；非映射形态（例如数组）非法。给出每项时必须是完整定义，首次接入默认不写 |
| `config_writer` | 配置写者 service；只在存在 service 或显式给出时校验。没有 service 时 `context` 把该字段显示为 null，而不是「唯一 service」 |
| `handoff_policy.default` | 可选 `direct` 或 `coordinator`，`/factory-create` 首次接入默认写入 `coordinator`（通过 Hornet 中转）；未显式配置时按既有默认 `direct` 解析 |
| `handoff` | 既有的提问与渠道路由规则数组，独立于交付偏好，配置 handoff_policy 时保留 |
| `integrations` | 每个 provider 自己的非密钥配置 |
| `secrets` | 可选凭据管理配置：`{provider: "1password" \| "dotenv", vault?, item?, refs?, file?, example?, required_env?}`。`1password` 仅保存 `op://...` 引用；`dotenv` 指向相对路径 `.env` 并自动写入 `.gitignore` |
| `model_policy` | 可选 4 档模型与执行策略：`{default_tier?, tiers?: {extreme?, hard?, normal?, simple?}}`，按任务难度声明 `harness`、`mode`、`model`、`worker_model` 与 `effort` |
| `deployment` | 可选部署形态配置：`{mode?: "local" \| "split-server", server_target?, envctl_template?, server_resources?}`，区分本机单机与远端 Linux 服务器拆分部署 |
| `integration_dirs` | 可选的自定义 integration 目录 |
| `standing_orders` | 仅 init 输入，写入 standing-orders.md |
| `persist.bot_mode` | 可选 `native-bot`、`external-bot` 或 `assistant`，决定持久会话的人机通道策略：`native-bot` 用当前宿主自己的对话；`external-bot` 用绑定 IM 的收发工具；`assistant` 面向自带人机 IM 的三方宿主（如 `hermes` / `openclaw` / `grokbot`），不配置、不要求也不探测外部 IM 通道，不产生缺失通道告警或阻塞 `onboarding`/`doctor`/`setup`，AMG 严格用于内部 A2A / Inbox / `amg_task_*` 协作。解析顺序：这里显式值 > 宿主声明（`onboarding host-declare` 报 `human_channel`）> `bind.channel` > 默认 `native-bot`；`onboarding bootstrap` 的 `bot` 字段给出结果与来源 |
| `persist.defaults` | 可选持久角色运行时默认值：`{harness?, spawn_mode?, session_mode?, model?, effort?, target?}`。供 `persist.agents.<role>` 缺省继承；解析优先级为 CLI 显式参数 > `persist.agents.<role>` > `persist.defaults` > 显式 `inherit` > 显式报错（绝不静默启动无模型的裸 `omp`） |
| `persist.agents` | 可选的持久角色映射（支持内置 `luna` / `hornet` / `watcher` 与项目在 `.factory/agents/persistent/` 声明的自定义持久角色），同时兼容旧字符串形式（`luna: my-project.luna`）与结构化对象形式（`{amg_agent, harness?, spawn_mode?, session_mode?, model?, effort?, target?, im_binding?, channel?, subscriptions?}`）。`harness` 取 `agy \| omp \| claude-code \| codex \| hermes \| inherit`；`spawn_mode` 取 `in-swarm \| independent \| amg-new-session`；`session_mode` 取 `plain \| swarm \| teamwork`；`effort` 取 `low \| medium \| high \| xhigh \| max`；`im_binding` 取 `optional \| required \| none`；`channel` 支持 `"none"` / provider 字符串或 `{provider?, resource_id?, channel_mode?}`。任意持久角色均支持独立启动（`spawn_mode: independent`）与可选外部 IM 绑定；未配置外部通道时平滑以内部协作模式运行。`onboarding enroll` 将当前在线会话接到 `amg_agent` 并报告接管与订阅迁移事实，`onboarding reconcile` 按 `subscriptions` 幂等恢复入站订阅（`assistant` 模式下自动跳过外部人机 IM 订阅，保留内部 `inbox` 订阅）（注：`persist.execution_policy` 含 `host_swarm`/`share` 已退役，校验报错） |
| `persist.inboxes` | 可选具名 Inbox 声明数组：`{name, owner, id?, source?, policy?}`。`name` 唯一非空；`owner` 为持久角色名（配置了 `persist.agents` 时须在其中声明）。`onboarding reconcile --apply` 幂等复用或创建 Inbox、检测同名重复 Inbox、透出 `source`/`policy` 并为 owner 补齐 `in-session` 订阅 |
| `persist.schedules` | 可选周期定时任务声明数组：`{id, owner, cron?, every?, timezone?, note, enabled?, data?}`。`id` 唯一非空；`cron` 与 `every` 必须二选一；`enabled` 默认 `true`；`onboarding reconcile --apply` 透传 `timezone` 与 `data`（含 `schedule_key === id`），幂等创建、校验绑定会话与替换陈旧会话定时器或停用 AMG 定时器。站立健康检查（如 `transcript-healthcheck` / `routine-healthcheck`）由 `hornet` 或 `luna` 的 schedule 持有并调用 Tier-3 共享子代理 `operator` |
| `persist.watchers` | 可选外部监控/守护声明数组：`{id, type, label?, owner?, inbox?, health_cmd?, log_path?, enabled?}`。`type` 取 `launchd \| systemd \| agent \| command`；`onboarding bootstrap` 与 `reconcile` 评估监控健康并在 `watchers_health` 中汇报 |

当前手动入口复用 v2 项目配置，但没有 service 定义同样是完整接入：不要求启动宿主，`/factory` 直接从成员与 runtime targets 选择本次执行上下文。已绑定 runtime 时任务由 Task Owner 在该 runtime 上占独立 session/slot 执行；只有未绑定 `runtime` 时才降级为当前 harness 的会话内执行，并在报告里标明降级。有 service 定义也不要求启动该宿主；未绑定 `runtime` 时 `service start` 仍会准确失败 `capability_not_bound`，不伪造宿主。

## Service 字段

| 字段 | 要求与含义 |
| --- | --- |
| `purpose` | 非空目的说明 |
| `intake.select` | task provider 原生筛选对象 |
| `intake.claim` | `{by: agent, state: <原生状态>}` 或 `{by: automation}` |
| `workflows` | 非空 `{ref, when}` 列表，ref 为裸 id（如 `feature`），不写 provider 前缀 |
| `run.wake` | loop、timer 或 manual，实际能力由 runtime 决定 |
| `run.every` | wake 为 timer 时必填 |
| `run.target` | 真实开发/worker runtime target id，可为远端；与宿主执行位置分开 |
| `run.host_target` | 可选宿主/协调者的真实 runtime target id；缺省沿用 `run.target`。远端开发且协调者留本机时必须显式填写本机 target，不随 worker 移动协调权 |
| `run.harness` | 可选 worker harness（如 `agy`、`omp`、`claude-code`、`codex`、`hermes`） |
| `run.spawn_mode` | 可选启动方式（`independent`、`amg-new-session`、`in-swarm`） |
| `run.session_mode` | 可选 `agy` 会话模式（`plain`、`swarm`、`teamwork`） |
| `run.effort` | 可选推理强度（`low`、`medium`、`high`、`xhigh`、`max`） |
| `run.capacity` | 正整数 |
| `run.model` | 真实可用的宿主模型 |
| `run.roles` | 可选的角色到模型映射 |
| `run.model_by_stage` | 可选阶段名到模型的映射；本次 `ExecutionInput.stage` 命中时覆盖 worker 默认模型，否则使用 `run.model`。阶段选模型与 `run.roles` 的角色选模型分别配置 |
| `run.handoff_policy` | 可选 `direct` 或 `coordinator`，仅用于这个 service 的有意覆盖；省略时动态继承项目默认 |
| `control_task` | 真实存在的服务控制任务键 |
| `conventions` | 项目约定列表 |
| `permissions.forbid` | 从默认动作授权中移除的动作列表 |

service 名匹配 `^[a-z][a-z0-9-]{0,31}$`。`workflows[].ref` 用裸 id，解析不到就是配置错误；不要求任何 workflow 绑定。`intake.claim.state` 使用原生状态名，不是 state-set 的语义槽位。

`intake.select`、`intake.claim` 与真实 `control_task` 只在 `bind.task` 存在时要求，缺少其中必填字段会导致配置错误。未绑定 task 时不写 `intake` 或 `control_task`；这种 service 用 `purpose`、`workflows`、`run` 与项目规则定义职责。没有外部 runtime 时 `service plan` 返回 `mode: "turn"` 与 `host: null`，当前 harness 按真实能力执行；`service start` 仍准确失败 `capability_not_bound`，不能用它伪造原生宿主。

交付偏好的有效顺序固定为：本次任务显式要求 > service 的 `run.handoff_policy` > 项目 `handoff_policy.default` > `direct`。`direct` 由 owner 自验后直接交给用户；`coordinator` 由协调者先核对、整理再统一转述。选择开发资源或任务承载方式不会改变此顺序，也不会转移协调者权限。

Tern 当前支持 native_loop，不支持原生 timer。manual wake 表示当前会话的一轮模式，不应把它当作新的定时器。

## Tern 与 workflow 安装根

`integrations.tern.targets` 每项必须有非空 `id` 与 `host`；`root` 可省略，支持可选 `capacity`（正整数并发槽位上限）、target 级 `install_roots` 与 `skill_dirs`（覆盖顶层同名配置）。`root` 只是运行记录容器（记录在 `<root>/.factory-state/tern/<id>/`），显式值原样保留，不做覆盖或删除；省略时用目标机 home 生成 `<目标机 home>/.factoryio/<项目名>`，项目名取配置 `name`（项目身份，不用带 worktree 后缀的目录名），生成的路径不会逃出 `<目标机 home>/.factoryio`。写配置时若已能从目标执行面读到真实 home，直接写该绝对路径；读不到就省略 `root`，由 runtime 在目标上解析，不把协调机 home 当远端 home。**多台 target 跨不同用户主目录时，须在各 target 下分别配置 `install_roots`，不要把单机绝对路径放在顶层。** `host: local` 在本机执行；远端 target 还需 `tern_host`（本机 `tern remote hosts` 中的真实名称）。缺失 host 的项是无效配置，onboarding 不把它列为远端候选。`output.dir` 必须在对应执行机器上存在，worker 检出与 host cwd 都不由 `root` 推导。每个 target 可用 `tern_socket` 指定执行机器上的 daemon socket；本机路径在本机解析，远端路径在远端解析，不把当前协调者的环境 socket 转发到远端。

`integrations.tern.install_roots` 是 `root_id -> 目标机绝对路径` 的依赖哈希根，id 与 workflow 的 `dependencies.roots[].id` 一致：内置流程用 `factory`（指向目标机 `<SKILLS_DIR>/factory`），全局声明用 `global`（`$FACTORY_HOME/.factory`），项目声明用 `project`（项目检出根）。只声明实际用到的根也要能解析，缺任一映射就拒绝启动；不能为了启动删掉依赖文件。

`integrations.tern.skill_dirs` 是 worker 的技能扫描根（绝对路径数组，通常是包含 `factory/` 子目录的那一层），与 `install_roots` 分开：前者决定 worker 能加载哪些技能，后者只用于依赖文件校验，两者不要互相推导。为空时不覆盖目标机既有技能来源。

`tern_path`、`omp_path`、`agy_path`、`codex_path` 与 `claude_path` 可覆盖可执行文件路径。Tern 支持 `agy`（一等支持，`plain` / `swarm` / `teamwork`）、`omp`、`codex` 与 `claude-code`（对应 `claude` 二进制）等受控 worker 命令；`omp` 模型必须显式配置且在目标执行环境可用（绝不静默回退到无模型的裸 `omp`）。详细行为见 [../integrations/tern/README.md](../integrations/tern/README.md)。

当前 Tern options（位于 `integrations.tern.options`）：

| 字段 | 含义 |
| --- | --- |
| `development.target` | 可选固定目标 ID。省略时从 `development.targets` 或全部配置目标中选择 |
| `development.targets` | 可选目标 ID 数组，限定新手动任务的候选机器。`onboarding select-target` 从健康且有空位的候选机中随机选择 |
| `development.interactive` | 可选 boolean，`/factory-create` 默认写入 `true`（可接手交互会话），`false` 为静默执行 |
| `client.daemon_socket` | `client` 可省略；提供时本字段必填，为专用本机 daemon socket 的绝对路径，区别于 execution target 的 `tern_socket` |
| `client.control` | 提供 `client` 时必填，为专用本机图形 client 的 control socket 绝对路径，必须不同于 daemon_socket；两者从实际 setup 保存 |

首次接入默认保存 `development.interactive: true`。有多台已核实的目标时可省略固定 `development.target`。`onboarding select-target --json` 在准备 worktree 前返回建议目标及各机器的检查结果。派发后按记录的 `RunAddress` 接续。

独立本机 daemon 与远端开发是两层配置：`options.client.daemon_socket` 对应专用本机 `tern daemon`，`options.client.control` 对应专用图形 client 的 `--control` 入口（区别于 `targets[].tern_socket`）。GUI 启动与 `client_setup_required` 恢复步骤见 [setup.md](../procedures/setup.md) §1.2。远端 `ExecutionInput.placement.window` 必须显式使用远端 inspect 树中的实际 window key。

## 项目 workflow

项目 workflow 位于 `.factory/workflows/<id>.md`，与其他层一样按裸 id 合并：项目优先于全局，全局优先于内置；同名内置定义被覆盖后保留在 `shadowed`。文件是完整 workflow，frontmatter 接受 `id`、`title`、`when`、`version`、`base`、`requires`、`forbids`、`files`、`tools`；未知键、损坏的 YAML 与越界 id 都是配置错误。

- `base` 写裸 id（同层或跨层按 id 解析，排除自身）；指向自身或形成环时报 `workflow_cycle`，声明了但解析不到报 `workflow_base_missing`。
- 有 base 时继承 `params`、依赖闭包、`requires`、`forbids`、`tools`，取并集且权限只能收紧；正文以项目文件为主、base 为从。
- 没有 base 时依赖只包含本文件声明的 `files`；要在目标机校验项目文件，需在 `integrations.tern.install_roots` 提供 `project` 根，指向项目检出根，使 `project:.factory/...` 可读且哈希一致。
- 合并权限不来自项目 workflow；仍只由本次任务授权与 standing 的交集决定。verification 与 CI 通过且本次任务已授权时合并，否则不合并。

## 原生任务状态与范围

任务 provider 在配置的 team（以及可选 project）范围内查询。额外 filter 只能收窄范围；物理 milestone 使用真实 uuid，不使用显示名，且需要配置 project。

`task.states` 为 CLI 的语义槽位映射，不是 Factory 阶段。进度块只保存运行与产物关联，见 [progress-block.md](progress-block.md)。交付 PR 的完成映射按项目约定决定，不自动等于原生 Done。

人工交接必须能在原生任务与真实对话中追溯。channel 可选，手动会话可以向当前调用者展示具体问题，不为提问伪造群或用户身份。

## 配置写入与采纳

首次接入走 [../procedures/create.md](../procedures/create.md)，调整设置走 [../procedures/setup.md](../procedures/setup.md)。确认后用 init 将活动配置写入原 repo，不切用户分支。需要共享配置时在独立 worktree 准备 PR；已有外部配置写者时按真实控制请求处理，不覆盖在途工作。未绑定 task 或没有 service 时不创建控制记录。

`init --from` 校验并写入文件，不代表资源已创建或宿主已就绪。`doctor --live` 的 provider 检查与 `services_live.<name>.adoption` 分开读取。当前 service 版本的健康轮次来自 runtime 的 factory-turn 标记，不再使用 coordinator.probe 或 service_scans。

手动派发省略 `ExecutionInput.service`，不输出宿主采纳标记，也不为执行任务改写项目 service 配置。

## 凭据管理（`secrets`）

`secrets` 声明项目所需环境变量的供给方式，严禁在 `.factory/factory.yaml` 或 `.factory/local.yaml` 的任何键中写入明文密钥（`sk-...`、`ghp_...`、JWT、PEM 私钥等均会被 `checkSecrets` 拒绝）：

- **`provider: 1password`**：
  - `vault`（可选）：1Password vault 名称。
  - `item`（可选）：1Password 条目名称。
  - `refs`（可选）：`ENV_NAME -> op://<vault>/<item>/<field>` 映射；键必须符合环境变量名规则，值**必须以 `op://` 开头**（非 `op://` 值一律按潜在密钥泄漏拒绝）。
  - `required_env`（可选）：启动与校验前必须存在的环境变量名数组。
  - `doctor` 静态/实时检查会确认 `op` CLI 在 `PATH` 上可用。
- **`provider: dotenv`**：
  - `file`（可选，默认 `.env`）：相对项目根的路径，不得包含 `..` 或使用绝对路径；`init` 会将该路径幂等写入 `.gitignore`。
  - `example`（可选）：相对项目根的非敏感模板路径（如 `.env.example`），不得包含 `..`。
  - `required_env`（可选）：所需环境变量名数组；`dotenv` 模式不使用 `refs`。
  - `doctor` 会校验 `.gitignore` 已保护对应的 `file`。

## 模型与执行策略（`model_policy`）

`model_policy` 为 4 档任务难度提供统一的默认执行路由（与 `skills/factory/assets/policies/routing.json` 对齐并可在项目级覆盖）：

- `default_tier`：默认档位，取值为 `extreme` | `hard` | `normal` | `simple`（通常为 `normal`）。
- `tiers.<tier>`：支持 `extreme`（极难）、`hard`（困难）、`normal`（普通）、`simple`（简单），每档包含：
  - `harness`（必填）：`agy` | `omp` | `codex` | `claude-code` | `hermes`（不含 `inherit`）。
  - `mode`（可选）：`plain` | `swarm` | `teamwork`（**仅 `harness: agy` 允许 `swarm` 或 `teamwork`**；其他 harness 只能使用 `plain` 或省略）。
  - `model`（必填）：非空、非占位符的主模型标识。
  - `worker_model`（可选）：非空、非占位符的协作者模型标识（典型配置为 `agy` `swarm` 下主模型 `neon` + 协作模型 `hydrogen`）。
  - `effort`（可选）：`low` | `medium` | `high` | `xhigh` | `max`。

**订阅到 Harness 搭配规则（`onboarding inspect` 自动探测，并决定 `server_resources.managed_stack`）**：

- **Antigravity (`agy`) 订阅**：推荐 `agy + omp`（两者额度独立；高难走 `agy` `swarm` `neon` 主模型 + `hydrogen` 协作模型 `xhigh`/`high`，日常 `normal`/`simple` 走 `agy` `plain` `hydrogen` `medium`/`low`，并可将部分任务或跨家族子代理分流至 `omp`）。
- **Claude 订阅**：推荐 `claude-code + omp`（无已登录 `agy` 且检测到已登录 `claude` 时，Claude 订阅走官方 `claude-code` 覆盖全 4 档 `opus`/`sonnet`/`haiku`，其他模型与补充路由走 `omp`）。
- **Codex / 其他模型**：仅需 `omp`（Codex 及三方模型不限制三方 harness 使用，由 `omp` 单独承担全 4 档；`codex` CLI 保持可选而不默认推荐）。
- 当目标环境使用 `omp` / `claude-code` / `codex` 时，均按能力档位使用 `plain` 模式（`swarm` / `teamwork` 仅 `agy` 可用）。

## 部署形态与本机覆盖（`deployment` 与 `.factory/local.yaml`）

`deployment` 区分两类运行拓扑，并界定 Git 受控配置与机器本地文件：

- `mode`：`local`（本机单机）或 `split-server`（远端 Linux 服务器拆分部署，例如独立 `hermes` 运行 `luna`，远端 Linux 服务器运行 `tern` + `agy` 承载 `hornet` 与 Task Owners）。
- `server_target`（可选）：承担远端服务端执行的 `integrations.tern.targets[].id`（若配置了 `targets`，应命中其中真实 ID）。
- `envctl_template`（可选，默认 `headless-runner`）：供 `onboarding bundle` 生成 `.factory/server/envctl.json` 时使用的工具链基线模板。
- `server_resources`（可选）：相对路径映射 `{ skills?, amg_client?, envctl?, bootstrap? }`（不含 `..`），默认指向 `.factory/server/{skills-manifest.json, amg-client.json, envctl.json, bootstrap.sh}`。

**`.factory/local.yaml` 本机覆盖合并语义**：

- `.factory/local.yaml` 保存每台机器独有的非共享覆盖（如本机 `integrations.tern.targets` 路径、`tern_socket`、`options.client` 或本机 `persist.agents.<role>.target`），**必须保留在 `.gitignore` 中，绝不提交到 Git**。
- `loadConfigFile` / `loadMergedConfigRaw` 在读取受版本控制的 `.factory/factory.yaml` 后，若 `.factory/local.yaml` 存在，会先校验其结构，再执行 `mergeConfigOverlay(base, local)`：
  1. 普通对象（plain objects）递归深度合并，本地键覆盖基础键；
  2. `integrations.tern.targets` 数组按 `target.id` 合并：同 `id` 的本地 target 字段覆盖基础 target 的对应字段，新增 `id` 的本地 target 追加到数组末尾；
  3. 仅需校验受提交配置原文件时，通过 `parseYamlFile` 读取 `.factory/factory.yaml` 原文件。

## 完整配置示例（GitHub + Linear + Tern 多机调度 + AMG）

用当前环境核实的仓库、团队、资源 ID 和路径替换示例值。

```yaml
version: 2
name: my-project
bind:
  repository: github
  task: linear
  runtime: tern
  channel: amg
repository:
  scope:
    repo: owner/my-project
    base: main
task:
  scope:
    team: <linear-team-uuid>
  states:
    queued: Todo
    running: In Progress
    handoff: Handoff
    done: Done
members:
  - id: maintainer
    kind: human
  - id: omp
    kind: agent
handoff_policy:
  default: coordinator
integrations:
  tern:
    targets:
      - id: remote
        host: worker@host.example
        tern_host: worker@build-host
        root: /home/worker/.factoryio/my-project
        capacity: 4
        install_roots:
          factory: /home/worker/.agents/skills/factory
          project: /home/worker/repos/my-project
      - id: local
        host: local
        root: /Users/developer/.factoryio/my-project
        capacity: 2
        install_roots:
          factory: /Users/developer/.agents/skills/factory
          project: /Users/developer/repos/my-project
    options:
      development:
        interactive: true
  amg:
    channel_mode: bot_channel
    resource_id: <amg-feishu-resource-id>
```

## 持久配置外置（`persist`）与本地覆盖（Option A）

持久角色（Tier-1：`luna`、`hornet`、`watcher`）的运行时参数、AMG 身份、入站订阅、具名 Inbox 监控源、外部 Watcher 健康声明与定时任务全部外置在 `.factory/factory.yaml` 的 `persist` 段。受版本控制的长期运行策略写在 `.factory/standing-orders.md`（仅 `config_writer` 或 PR 更新）；运行期临时/本地用户规则通过 `factory-cli orders add` 写入 `.factory-state/local-orders.md`（优先级高于 `.factory/standing-orders.md`，绝不让 Luna 直接改写受控仓库文件），新会话通过 `onboarding bootstrap` 与 `onboarding reconcile --identity <role> --apply --json` 自动加载规则并幂等恢复全量状态。

- `persist.defaults`：可选持久角色默认运行时 `{ harness?, spawn_mode?, session_mode?, model?, effort?, target? }`。
- `persist.agents.<role>` 支持两种等价写法：
  - 简写字符串（100% 兼容旧配置）：`watcher: my-project.watcher`
  - 结构化对象：`amg_agent`（必填非空）、可选 `harness`（`agy | omp | claude-code | codex | hermes | inherit`）/ `spawn_mode`（`in-swarm | independent | amg-new-session`）/ `session_mode`（`plain | swarm | teamwork`）/ `model` / `effort`（`low | medium | high | xhigh | max`）/ `target`、可选 `subscriptions[]`（每项含必填 `app`，可选 `resource_id` / `channel` / `inbox` / `filter` / `enable_notify`，`enable_notify` 默认 `true`）。
- `persist.inboxes[]`：`name`（必填唯一）、`owner`（必填，有 `persist.agents` 时须匹配其中的角色键）、可选 `id` / `source` / `policy`。`reconcile --apply` 自动匹配或创建 Inbox、检测重名 Inbox 并补齐 owner 的 `in-session` 订阅。
- `persist.schedules[]`：`id`（必填唯一，写入定时器 `data.schedule_key`）、`owner`（必填，匹配角色键）、`cron` 或 `every`（二选一）、`note`（必填非空）、可选 `timezone` / `enabled`（默认 `true`）/ `data`（普通对象）。`reconcile --apply` 校验 `timezone`、`data` 与当前 `session_id` 绑定，陈旧会话定时器自动替换。
- `persist.watchers[]`：`id`（必填唯一）、`type`（`launchd | systemd | agent | command`）、可选 `label` / `owner` / `inbox` / `health_cmd` / `log_path` / `enabled`。`onboarding bootstrap` 与 `reconcile` 在 `watchers_health` 报告实测健康状态。

```yaml
persist:
  bot_mode: external-bot
  defaults:
    harness: agy
    session_mode: plain
    effort: high
    target: local
  agents:
    luna:
      amg_agent: my-project.luna
      harness: agy
      session_mode: swarm
      model: gemini-4-hydrogen-high
      target: local
      subscriptions:
        - app: lark
          resource_id: feishu_proj_main
          enable_notify: true
        - app: inbox
          inbox: observability-alerts
          enable_notify: true
    hornet:
      amg_agent: my-project.hornet
      harness: agy
      spawn_mode: in-swarm
      model: gemini-4-neon-high
      target: local
  inboxes:
    - name: observability-alerts
      owner: luna
      id: inb_6374de88534ab02d
      source: host-c2-obs-monitor
      policy: P0/P1 阻塞立即飞书升级；非阻塞进入 12h 摘要
  schedules:
    - id: daily-12h-observability-digest
      owner: luna
      cron: "0 5,17 * * *"
      timezone: Asia/Shanghai
      note: "daily-12h-observability-digest"
      enabled: true
      data:
        report: observability
  watchers:
    - id: obs-amg-monitor
      type: launchd
      label: io.factory.obs-amg-monitor
      owner: luna
      inbox: observability-alerts
      log_path: /tmp/obs-amg-monitor.log
      enabled: true
```

## 完整配置示例（`split-server`：Hermes Luna + Linux Server Tern/`agy` + 4 档 `model_policy` + `secrets`）

以下示例展示独立 `hermes` 宿主运行 `luna`，配合远端 Linux 服务器（`tern` + `agy`）承载 `hornet` 与 Task Owners 的拆分部署（`.factory/factory.yaml` 提交到 Git；每台机器差异化路径放进 `.gitignore` 里的 `.factory/local.yaml`）：

```yaml
version: 2
name: my-project
short_name: MYP
bind:
  repository: github
  task: linear
  runtime: tern
  channel: amg
repository:
  scope:
    repo: owner/my-project
    base: main
task:
  scope:
    team: <linear-team-uuid>
  states:
    queued: Todo
    running: In Progress
    handoff: Handoff
    done: Done
members:
  - id: maintainer
    kind: human
  - id: agy
    kind: agent
  - id: hermes
    kind: agent
handoff_policy:
  default: coordinator
secrets:
  provider: 1password
  vault: Engineering
  item: my-project-factory
  refs:
    AMG_GATEWAY_TOKEN: op://Engineering/my-project-factory/amg_gateway_token
    LINEAR_API_KEY: op://Engineering/my-project-factory/linear_api_key
  required_env:
    - AMG_GATEWAY_URL
    - AMG_GATEWAY_TOKEN
    - LINEAR_API_KEY
# 若改用本地 dotenv：
# secrets:
#   provider: dotenv
#   file: .env
#   example: .env.example
#   required_env:
#     - AMG_GATEWAY_URL
#     - AMG_GATEWAY_TOKEN
deployment:
  mode: split-server
  server_target: linux-server
  envctl_template: headless-runner
  server_resources:
    skills: .factory/server/skills-manifest.json
    amg_client: .factory/server/amg-client.json
    envctl: .factory/server/envctl.json
    bootstrap: .factory/server/bootstrap.sh
model_policy:
  default_tier: normal
  tiers:
    extreme:
      harness: agy
      mode: swarm
      model: gemini-4-neon-xhigh
      worker_model: gemini-4-hydrogen-high
      effort: xhigh
    hard:
      harness: agy
      mode: swarm
      model: gemini-4-neon-high
      worker_model: gemini-4-hydrogen-high
      effort: high
    normal:
      harness: agy
      mode: plain
      model: gemini-4-hydrogen-high
      effort: medium
    simple:
      harness: agy
      mode: plain
      model: gemini-4-hydrogen-medium
      effort: low
integrations:
  tern:
    targets:
      - id: linux-server
        host: worker@linux-srv.example
        tern_host: worker@linux-srv
        root: /home/worker/.factoryio/my-project
        capacity: 6
        install_roots:
          factory: /home/worker/.agents/skills/factory
          project: /home/worker/repos/my-project
        skill_dirs:
          - /home/worker/.agents/skills
    agy_path: agy
    codex_path: codex
    claude_path: claude
    options:
      development:
        target: linux-server
        interactive: true
  amg:
    channel_mode: bot_channel
    resource_id: <amg-feishu-resource-id>
persist:
  bot_mode: external-bot
  defaults:
    harness: agy
    session_mode: plain
    effort: high
    target: linux-server
  agents:
    luna:
      amg_agent: my-project.luna
      harness: hermes
      spawn_mode: independent
      subscriptions:
        - app: lark
          resource_id: feishu_proj_main
          enable_notify: true
        - app: inbox
          inbox: observability-alerts
          enable_notify: true
    hornet:
      amg_agent: my-project.hornet
      harness: agy
      spawn_mode: independent
      session_mode: swarm
      model: gemini-4-neon-high
      effort: high
      target: linux-server
  inboxes:
    - name: observability-alerts
      owner: luna
      source: linux-server-obs-monitor
      policy: P0/P1 阻塞立即飞书升级；非阻塞进入 12h 摘要
  schedules:
    - id: daily-12h-observability-digest
      owner: luna
      cron: "0 5,17 * * *"
      timezone: Asia/Shanghai
      note: "daily-12h-observability-digest"
      enabled: true
  watchers:
    - id: obs-amg-monitor
      type: systemd
      label: factory-obs-amg-monitor.service
      owner: luna
      inbox: observability-alerts
      enabled: true
```
