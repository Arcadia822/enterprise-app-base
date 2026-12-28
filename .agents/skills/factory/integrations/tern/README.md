# Tern Integration

Tern 运行时提供方：经本机统一执行函数操作目标机的 `tern` CLI，承载受控 Harness（`agy`、`omp`、`codex`、`claude-code`）宿主与 Worker 执行。远端 target 走 `ssh -o BatchMode=yes -o ConnectTimeout=5 -- <host> '<tern 命令>'`；`host: 'local'` 直接调本机 tern。

## 配置键

位于 `factory.yaml` 的 `integrations.tern`：

- `targets`: 目标机列表，每项包含：
  - `id`: 目标机标识（如 `host-c1`）
  - `host`: 执行通道（`local` 表示本机；否则为 ssh 目标，如 `root@100.123.118.1`）
  - `root`: 运行记录根目录，只承载 `<root>/.factory-state/tern/<id>/`。显式值原样保留，不做覆盖或清理；省略时按目标机自己的 home 生成 `<目标机 home>/.factoryio/<项目名>`（项目名取配置 `name`，是项目身份而非带 worktree 后缀的目录名）。生成规则只接受单个路径段，结果不会逃出 `<目标机 home>/.factoryio`；远端 home 从远端读取，不用协调机的 home 冒充。worker 检出目录仍由 `ExecutionInput.output.dir` 决定，与本项无关。
  - `tern_host`: 远端 target 必填——本机 `tern remote hosts` 第二列的 Tern host 名（如 `root@host-c1`），用于生成入口命令
  - `tern_socket`: 可选，执行 target 上的绝对 daemon socket 路径。远端值属于远端机器，经 SSH 命令内部 `env TERN_DAEMON_SOCKET=...` 设置；不会转发调用方本机的环境 socket。
  - `capacity`: 可选正整数，限制该项目在此 target 上同时运行的 worker 数。选择目标时略过满载机器，创建 worker 时在目标端加锁并复查槽位。复用原运行、启动协调宿主或持久角色无需新 worker 槽位。
  - `install_roots`: 可选，target 级依赖根映射，覆盖顶层 `install_roots`（多机跨不同用户主目录时必须按 target 分开配置）。
  - `skill_dirs`: 可选，target 级技能扫描根数组，覆盖顶层 `skill_dirs`。
- `install_roots`: 共用的依赖根映射（`<root_id>: <目标机绝对路径>`）。target 可按 `root_id` 覆盖。`runtime start` 按生效映射逐个核对 `dependencies.files[].sha256`，缺少所需映射会返回 `dependency_override_unverifiable`。
- `skill_dirs`: 可选，worker 技能扫描根的绝对路径数组（作为 target 未单独声明 `skill_dirs` 时的默认值）。非空时 overlay 把 `skills.customDirectories` 设为这些目录并给 omp 传 `--no-extensions`；为空时不写 `skills:` 段，worker 沿用目标机既有技能来源。父根即包含 `factory/` 等技能目录的那一层，例如 `$SKILLS_DIR`，不是 `$SKILLS_DIR/factory`。路径可以是多个，重复项自动去重。
- `tern_path`: 可选，自定义 `tern` 二进制路径（默认 `tern`）
- `omp_path`: 可选，自定义 `omp` 二进制路径（默认 `omp`）
- `agy_path`: 可选，自定义 `agy` 二进制路径（默认 `agy`，一等支持 `plain` / `swarm` / `teamwork` 模式）
- `codex_path`: 可选，自定义 `codex` 二进制路径（默认 `codex`，用于 `codex` harness）
- `claude_path`: 可选，自定义 `claude` 二进制路径（默认 `claude`，用于 `claude-code` harness）
- `options`: 可选，开发期选项：
  - `options.development.target`: 可选固定目标 ID。省略时 `onboarding select-target --json` 从健康且有空位的候选目标中随机选择。
  - `options.development.targets`: 可选目标 ID 数组。省略时使用已配置的所有目标。
  - `options.development.interactive`: 布尔，worker 默认是否以交互式会话启动（`/factory-create` 默认 `true`，见「交互式开发运行」）。
  - `options.client`: 可选，独立本地 Tern 的地址对；配置时 `daemon_socket` 和 `control` 都必填，必须是两个不同的本机绝对 socket 文件路径（不允许 `/`、相对路径、`.` / `..` 路径段或控制字符）。`daemon_socket` 是本地后台 daemon，`control` 是连接该 daemon 的图形客户端控制端点；二者均与远端执行 socket 分开。
  - `options`、`development`、`client` 及 target 层出现未知键一律报配置错误；选项类型、socket 路径与目标 ID 严格校验。local target 如显式设置 `tern_socket`，必须等于 `options.client.daemon_socket`；省略时运行使用配置的独立本地 daemon。

```yaml
integrations:
  tern:
    targets:
      - id: host-c1
        host: root@100.123.118.1
        # 省略 root：默认使用目标机的 <home>/.factoryio/<项目名>
        tern_host: root@host-c1
    # 依赖哈希根（目标机路径）；只在 workflow 声明了该 root 时才需要
    install_roots:
      factory: /data/taco/.agents/skills/factory
      project: /data/taco/project
    # worker 的技能扫描根（父根，含 factory/ 子目录）
    skill_dirs:
      - /data/taco/.agents/skills
```

```yaml
integrations:
  tern:
    options:
      client:
        daemon_socket: /tmp/factory-dev-daemon.sock
        control: /tmp/factory-dev-client.sock
      development:
        target: host-c1
        interactive: false
```

## 独立本地 daemon / client 生命周期

`options.client` 把本地展示客户端与执行 target 分开。实际 start 先验证输入、阶段模型、digest 和依赖，再通过 `lsof -n -P -t -- <control>` 定位唯一拥有者，并用 `ps eww -p <pid> -o command=` 核对 Tern 程序、精确 `--control` 参数及 `TERN_DAEMON_SOCKET` 环境。错误端点报 `client_endpoint_mismatch`；不会接管、关闭或重启其他客户端。

启用 `options.client` 时本机需要 `lsof` 与 `ps`。拥有者进程环境只用于内存中的端点 / daemon socket 匹配；不会写入记录、错误或返回值。start 先只读运行记录并拒绝已知的 digest 冲突，再只读核对 control 端点归属，随后读取执行 target 的 Tern 树完成预检。归属不明的运行仍会在确保 daemon 或改变 client route 前拒绝；拿到运行锁后再次核对运行状态。

没有拥有者时，start 在任何 `tern ls` 调用之前报 `client_setup_required` 并返回可执行的准备命令；即使配置的 daemon socket 尚不存在，也能得到此准备指引。这次请求不启动 daemon / client，也不写运行目录。Setup 必须先切换到显示器 1 / 桌面 4，再执行：

```sh
env TERN_DAEMON_SOCKET=/tmp/factory-dev-daemon.sock tern daemon --socket /tmp/factory-dev-daemon.sock --login
env TERN_DAEMON_SOCKET=/tmp/factory-dev-daemon.sock tern --control /tmp/factory-dev-client.sock
```

第二条是持久图形进程：Setup 应以脱离调用会话的方式启动并保留真实进程句柄，确认窗口位于指定桌面后，再读取 `tern ctl --control /tmp/factory-dev-client.sock state`。运行时没有桌面切换能力，因而只挂接该已准备的精确端点，不声称自己打开或确认了 GUI 可见性。

已验证客户端的真实 start 调用 `tern daemon --socket <daemon_socket> --login`，随后以同一本地 socket 读取 `tern inspect --json` 和 scoped `ctl state`。`--login` 仅确保该配置 socket 的 daemon；不会执行全局 restart。若启动后的读回失败，错误保留 `outcome: unknown` 并说明该 daemon 可能仍在运行。Tern 没有已核实的 daemon-stop 命令；cancel 仅取消本次运行，不停止展示客户端或 daemon。Setup 清理客户端时只使用自己保留的进程句柄；关闭客户端不代表远端任务退出。

远端使用 `tern ctl --control <control> remote switch <tern_host>` 连接，再以执行 host 的真实窗口 key 创建会话；key 必须由 Setup 从实际独立客户端与远端树读回，不能复用调用方的本地 `TERN_WINDOW_KEY`。成功时返回 `client`（配置 socket、control、PID、`daemon_ensured: true`、`attached: true`、`opened: false`）。`dry_run` 只读状态并返回计划命令，不调用 daemon / client 启动或修改控制路由，也不创建文件。

控制状态按 0.9.11 的实际 `ctl state` 协议核对：`hosts.current` 指向 `hosts.hosts[]` 的 host 名；选中 host 必须为 `Connected`，远端的 `name` 或 `address` 必须精确命中 `tern_host`（本地 host 的 `address` 为空）。会话切换后核对 `sessions[]` 中同名项的 `current: true`；focus 后核对 `focused.id` 是本次 owned block。执行 host 上的 focus 与 scoped client 的状态读回共同确认入口，没有从状态中虚构 daemon socket 或 window 字段。

切换动作每次发送一次，之后只做有界状态观察（最多 12 次、5 秒内，每次读回最多 1 秒）。超时或路由不匹配报 `client_route_unverified`、`outcome: unknown`。创建成功的运行先保存 owned handle 到 `record.json`，再切换展示入口；展示失败重试会复用同一 worker。错误保留精确端点并要求先读 runtime status，不另造写者。

## 运行安放 placement

`runtime start` 的输入（ExecutionInput / HostInput）可带一个可选的 `placement` 对象，判别联合：

```jsonc
// 默认：在调用方父 pane 的同一个 Tab 里，父 block 旁开一个新 block
{ "kind": "block", "session": "FactoryIO", "block": "129815386522006", "window": "" }
// 在父 session 里新开一个 Tab
{ "kind": "tab", "session": "FactoryIO", "window": "" }
// 仅显式请求时使用：run.id 命名的独立 session（同一地址一个 session）
{ "kind": "session" }
```

- `session` / `block` 是**已核实的父坐标**：adapter 会先在目标机 `tern ls --json` 树里核对；不存在或父 block 已退出即 `placement_unverified`，不写任何东西。
- `window` 是 Tern 的窗口 key；`""` 是 Tern 的“首窗口”（一个真实取值，与“未知”不同）。远端 target 的显式 placement 必须提供实际远端 `window`；不会继承调用方本机窗口。local target 省略时按本机父 pane 解析。
- **省略 `placement` 时默认按父 pane 推导 `kind:"block"`**：取 `TERN_PANE`（block id 与 pane id 相同），在目标树中核对它存在且在运行，父 session 即该 block 所在 session。`tern whoami --json` 只用于核对身份链（pane 是否在本机），不提供布局。窗口 key 取 `TERN_WINDOW_KEY`（该变量被定义即为权威窗口 key，空串代表首窗口）。
- 推导失败必须报缺项，**不降级为独立 session**：
  - `placement_context_missing`：没有 `placement` 且 `TERN_PANE` 未设置（只有窗口 key 不足以确定父 block）、`whoami` 无法确认 pane，或远端 target 的默认推导（父 pane 属于本机 daemon）。
  - `placement_identity_mismatch`：pane 的身份链不是本机（例如 pane 在 ssh/远端 host 上），而 target 是 `local`。
  - `placement_unverified`：给出的坐标/`TERN_PANE` 不在目标机的 `tern ls --json` 树里，或父 block 已退出。
- 不按全局焦点猜父位置，不使用未核实的 JSON 字段；`@focused` 不参与。

## 终端布局：session / tab / pane

`session_launch.layout` 是显式的布局地址；省略它时沿用上面的 per-run 地址，旧记录与已有会话保持不变。

```jsonc
// 正式任务：一项 task 一个 tab；一个逻辑 action 是 tab 里的一个 pane
{"shape":"task","issue":"FAC-441","task_title":"终端工作区布局","action":"implement:1","instance":"skillset"}
// 持久角色：<ABBR>-Roles 里该角色唯一的 tab
{"shape":"role","role":"hornet","title":"Hornet","action":"hornet","instance":"skillset"}
```

- 项目缩写 `<ABBR>`（3–4 位大写字母/数字，匹配 `^[A-Z][A-Z0-9]{2,3}$`）按以下确定性优先级解析：`.factory/factory.yaml` 显式 `short_name` → 调用方 `layout.instance` 归一化 → `factory.name` / 项目根目录名首段推导（3–4 位直接大写如 `amg`→`AMG`、`taco`→`TACO`；>4 位取前 3 位大写如 `factory-io-mono`→`FAC`、`skillset`→`SKI`；<3 位拼接后续段至 3–4 位，兜底 `FAC`）。不取当前焦点窗口，也不取可随时改的展示标签。
- session：正式任务统一 `<ABBR>-Tasks`（如 `FAC-Tasks`），持久角色统一 `<ABBR>-Roles`（如 `FAC-Roles`）。只有真正运行在终端里的 agent 才占 tab；原生宿主（如 Cindy）不在这里伪开终端。
- tab：一个 task 一个 tab，可见名 `<真实 issue ID> · <简短任务名>`；没有外部 issue 时用真实本地任务标识，不伪造 Linear ID。一个持久角色一个 tab，可见名是角色名（资产 `title`，没有时用角色 id）。
- pane：一个逻辑 action 一个 pane。新 action（`split <session>/<block> right`，左右分屏）在所属 tab 内开出，不新建顶级 session 或 task tab。同一逻辑 action（同一 run 记录 + action）重连复用原 pane。tab 里没有可 split 的 pane 时报 `tern_tab_closed`，不会替它新开 tab。
- 标题与身份分开：内部幂等键仍是引擎给的哈希 id（`record.json` 目录与 `reattach_key`）；展示名只通过 `tern rename <session>/<block>` 写 tab 名。issue 标题变化只改 tab 名，不改 pane/session 归属，也不进执行摘要。
- `tern rename` 改的是 tab 名而不是 block 标题，所以子 pane 或 OSC 自动标题不会覆盖 task tab。
- 不传 `--keep-open`：Tern 在块的程序以 0 退出时关闭该块，于是一个跑完的 action 自己收走 pane；它是 tab 里最后一个块时整个 task tab 随之关闭。非 0 退出保留块供人读。也从不传 `--end-on-success`：那会结束共享 session，而不是只关这一块。

### 布局所有权与并发

claim 存在目标机的 `<root>/.factory-state/layout/claims/`，每层一个 `mkdir` 原子目录，内含 `claim.json`：

```jsonc
{"schema":1,"kind":"pane","key":"SKI-Tasks|issue:FAC-441|run:FAC-441|implement:1",
 "target":"host-c1","host":"root@host-c1","instance":"SKI","session":"SKI-Tasks",
 "tab_key":"issue:FAC-441","tab_title":"FAC-441 · 终端工作区布局","tab":"150199301308418","block":"150199301308419",
 "anchor":"150199301308419","issue":"FAC-441","run":"FAC-441","action":"implement:1","phase":"running",
 "owner":{"pid":123,"host":"box-a1","started_at":"..."}}
```

- 三阶段：`prepare` → `creating`（即将调用 `tern new/split`）→ `running`；失败写 `unknown`。
- 并发进程看到已存在的 claim 时等待树里出现对应对象，绝不第二次创建。同名 session 只在正是本实例命名（`<ABBR>-Tasks` / `<ABBR>-Roles`）时沿用；不按当前焦点窗口猜父 session。
- 只有 `prepare` 阶段、同机 owner 进程已消失、超过宽限期、且树里没有对应对象时，才回收该 claim。`creating` / `unknown` 永不自动回收：结果未知就交给人看树，宁可停住也不重复创建。
- task tab 优先按 claim 的 tab id 定位，其次按 issue ID 前缀（`FAC-441 · …`）匹配，所以 issue 标题更新不会产生重复 tab。
- 最后一个 pane 结束（成功退出或被取消）后 tab 随之关闭：空 tab 不再作为宿主（CLI 不能往空 tab 里加 block）。下一次 action 发现 claim 记的 tab 已不在存活的 session 里，就释放这条 tab claim 并重开同名 tab；session 也不见了则仍是 `layout_conflict`，交人看。取消时释放 pane 与已空的 tab claim，自行关闭的 tab 由下一次 action 回收。
- 取消只 `close` 本 action 的 pane 并释放该 pane 的 claim；session、task tab 与其他 action 的 pane 原样保留，永不 `kill session`。

### 远端 target

布局地址可以落在远端 target 上，选择与执行都复用项目既有的 `integrations.tern.targets[]`：

- `id`：`run.target` / `--target` 选中的目标。
- `host`：**传输**。`local` 或既有的 `ssh -o BatchMode=yes` 目标；远端文件、claim、记录、`tern` 命令全部经它执行。
- `tern_host`：本机 Tern 已登记的远端名（`tern remote hosts` 里那个）。它是身份/展示信息，不是传输；布局路径不调用 `ctl remote switch`，也不要求再次 setup/trust。
- `root`：目标机上的记录/claim 容器；省略时按目标机自己的 HOME 推导。`tern_socket` 也是目标机上的路径。

远端布局的执行前提（缺一即报错，不回落本机）：

1. 既有 SSH 传输可用。**Tern 已登记不等于 SSH 授权**：探测失败报 `remote_transport_unavailable`，并说明需要项目既有的 BatchMode SSH，而不是新建并行配置。
2. 目标机上有 `git` 与 `tern`（以及所选 harness 可执行文件，如 `agy`、`omp`、`codex` 或 `claude`）。缺工具报 `target_tool_missing`。
3. `session_launch.cwd`（worktree）与 `session_launch.repo`（repo）是目标机上的绝对路径。目标机验证两者存在、repo 是 git 顶层、worktree 是同一仓库的 linked worktree；角色要求 repo 与 cwd 是同一个项目根。不一致报 `target_workspace_mismatch`、`target_repo_missing`、`target_worktree_missing`。
4. 引擎侧用 `start --target <id> --target-worktree <远端路径> --target-repo <远端路径>`（或 `dispatch --launch` 的同名覆盖）把远端路径与协调机自己的 checkout 分开：协调机继续跑本地 workflow 步骤，pane 在目标机跑。没有 `--target` 时行为与以前完全一致（本机 linked worktree gate）。

远端路径隔离：

- 不使用协调机的 `realpath`/`lstat` 去判断远端路径；不把本机 HOME、`TERN_DAEMON_SOCKET`、窗口 key 或 pane id 发给远端。`window` 缺省 `""` 表示**远端**首窗口，不是本机当前窗口。
- 记录（`record.json`）、生命周期锁、claim 全在目标机 `<root>` 下，经同一传输用 `tee` + `mv` 原子发布；`tern ls` 读目标机的树。
- 不驱动、不切换本机展示客户端：远端不调用 `ensureClient` / `routeClient` / `lsof` / `ctl`，也不 focus 本机窗口。返回的 `focus` 只是目标机上的地址（ssh 包装），由人决定是否使用。

- 协调机本地 workflow 步骤（如 prepare 的本地 `workspace-check`）仍在本机执行，不因 `--target` 变成远端步骤；Tern 之外未接入其他 multiplexer 后端。

## 交互式开发运行

worker 默认是 print 模式：`omp -p --mode text --max-time <s> --auto-approve --model <m> --session-dir <dir> --config <overlay> [--no-extensions] <prompt>`，一轮结束进程自行退出。`--no-extensions` 只在配置了 `skill_dirs` 时出现。`options.development.interactive: true`（或单次 `runtime start` 的 `input.interactive: true`）把 worker 切到交互式 TUI：argv 去掉 `-p`、`--mode text`、`--max-time`，保留 `--auto-approve`、`--model`、`--session-dir`、`--config` 与同样的条件 `--no-extensions`，prompt 仍是最后一个位置参数。人在同一个 block 里接手输入，适用于必须边看边改的开发阶段。

- 新运行的模式优先级：`input.interactive`（布尔）> `options.development.interactive` > `false`。`input.interactive` 不是布尔时报 `input` 错误，不按真值猜。模式写入运行记录；同一输入复用运行时沿用已启动的模式，修改配置默认值不会替换或关闭原 worker，也不会把已有 print worker 描述成人可接手的交互会话。显式修改 `input.interactive` 仍改变 digest，同地址报 `run_id_conflict`。
- **已知代价**：交互式 worker 不会像 print 模式那样在报告写完后自动进入终态，`runtime status` 可能长期停在 `running`。`runtime result` 在 `report.json` 已落盘时应优先采信报告，进程状态只作辅助。这不是缺陷，是交互式的固有取舍：进程要活到人接手为止。
- 交互式只在声明了 `runtime.interactive_session` 的 runtime 上成立（本集成在 `integration.yaml` 的 `capabilities.runtime` 里声明）。不声明该 trait 的 provider 不要配置 `interactive: true`。
- 交互式 worker 在检查点先写 `report.json`、结束当前 turn 并保留会话以供人接手；禁止强制退出 harness。silent worker 写出 HANDOFF 后结束运行。两种方式均没有 dispatcher 提供的实时答案通道，不调用 `amg_ask` 等阻塞等待工具。
- `input.handoff_policy` 是派发前已解析并参与 digest 的 `direct` / `coordinator`：前者准备直接交给主人，后者先交协调者审阅。运行时将该策略渲染到 worker prompt，默认 direct，不在计算 digest 后改写输入。
- `runtime start` 返回 `interactive`、`interactive_evidence`、`stage`、请求模型 `model`、`actual_model` 和 `model_evidence`。新运行记录并返回实际启动模式，`interactive_evidence: "launch_argv"`；复用（含竞态复用）、status / result 从记录返回模式，证据为 `"recorded_launch_argv"`。旧记录无布尔模式时返回 `interactive: null`、`interactive_evidence: "unavailable"`，不会用当前默认值补猜。dry-run 新运行的模式证据为 `"planned_argv"`，dry-run 复用沿用记录证据。
- 新运行优先读回 block argv 的模型，不能读回时标明 launch argv；复用优先读当前 block argv，其次已记录的启动证据，旧记录均无证据时 `actual_model: null`。dry-run 保留请求 `model`，额外返回 `planned_model` 并令 `actual_model: null`。status / result 同样提供可获得的运行模型证据。

## 可接手的交互会话（`session.mjs`）

`session.mjs` 为 Node ESM 调用方提供 `await startTernSession({ id, cwd, command, args, prompt, reattachKey, project, root, config, target, window, factory })`。入口用 PATH 上的 `bun` 调用同目录 `adapter.ts`；Node 不需要加载 TypeScript。`id` 是调用方为同一次派发分配的稳定 key（1–128 个 ASCII 字母、数字、点、下划线、连字符，首字符必须是字母或数字）。调用方负责验证 `cwd` 是目标仓库的 linked worktree；本入口仅在本机规范化绝对目录路径，不创建或切换 worktree。`command` 可以指定 OMP 可执行文件；`args` 是 OMP 参数的字符串数组，`prompt` 是可选的最后一个字面参数，不接受 OMP 选项或 `@file`。不启用 `-p`、`--print` 或 `--mode`，也不允许覆盖既有的 `--session-dir`。`--keep-open` 仅保留终端，不是交互能力的来源。

调用方可从**首次**派发起提供稳定的 `reattachKey`（如 action 对应的 `id`）；同一合同的 prompt 即使因回调更新而变化，也能只读接回原 pane。校验使用首次启动 argv 的摘要及原工作目录、命令、参数和 Tern 范围，不会运行新的 prompt。未提供稳定 key 时仍要求原 prompt 对应的启动摘要匹配。

`project` 指向原项目仓库而非 worker 的 worktree。若存在 `.factory/factory.yaml`，使用现有配置加载器校验（含 `.factory/local.yaml` 本地覆盖），要求 `bind.runtime: tern` 并使用绑定的 `integrations.tern`（`tern_path`、`omp_path`、`agy_path`、`codex_path`、`claude_path`、target 的 root/socket、`options.client` 等）。配置中的对应 harness 路径优先于泛指命令名。项目配置存在时不允许传 `config`、`root` 或 `factory` 覆盖；不支持远端 target，有多个 target 时必须显式选择本地 `target`，不会隐式挑选。只有未提供项目或不存在该 YAML 时，才使用独立引擎默认的本地 target，或使用调用方传入的 `config`/`root`/`factory`。无显式 root 时由 `factory.name` 推导至 `~/.factoryio/<name>`（独立引擎的默认 `name` 为 `factory-engine`）。

`window` 是精确的 native window key，默认 `""`（首窗口），不跟随调用进程当前 pane。重复请求须使用同一个记录根、运行 ID、Tern socket 和窗口；不要改变 scope 尝试重派。

返回 `{ status: 'created' | 'reused', session, block, window, cwd, focus }`；`block` 是字符串，`focus` 是可直接执行的 argv（包括精确窗口和必要的 socket 环境变量）。在该 pane 中可直接键入接手，不会开第二个 OMP，也不会再次发送启动 prompt。启动或复用还要求 Tern 树读回的 cwd 和 argv 与派发一致；如果交互中已经切换目录，入口不再声称会话仍绑定原 cwd。

本机 Tern 0.9.27 没有可传入的原子幂等 key：顺序重名创建会报错，但并行 `tern new session NAME` 实测可以同时成功、返回不同 ID，而 `ls` 只看到一个。`--keep-open` 停留的块即使 `live: true`，`exited` 非 `null` 也不能接手；会话结束并从列表移除后，Tern 原生允许再用同名。`ls` 的 cwd 也可能先显示符号链接拼写、再更新为实际目录，因此启动统一使用 realpath。

新建仅在**已有** provider 的 `<root>/.factory-state/tern/<id>/lifecycle.lock/` 内进行，不依赖 `ls` 与 `new` 原子化。`record.json` 的 `starting` 和 `running` 两次发布都用同目录临时文件再 rename；不新增状态库、锁域或持久 sidecar。有记录的重试只读查询原块，不重写记录、不自动 focus、更不会偷锁；即使原 writer 死亡留下锁，也可在证据完整时接手。如果原块无法确认，不可再次 `new`。跨记录根的调用或直接使用裸 `tern new` 不参与此互斥，不承诺 Tern 全局唯一。`run_locked` 可在持有者完成后同参重试；`run_id_conflict`、`tern_session_conflict`、`tern_session_ended` 或 `tern_session_unknown` 都不应被自动改名或改 ID 重派。对未知结果先检查 Tern 树和现有记录；若没有可恢复的活块，只有人工确认原派发已停止并明确选择新派发，才应使用新的 action ID。

## Worker prompt 与依赖校验

prompt 由 `ExecutionInput` 确定性渲染，摘要计算后不再改写。通信纪律、收件地址固定、`handoff_policy` 传递与验证合并闭环遵循 [rules.md](../../references/rules.md) 与 [prompt-contracts.md](../../references/prompt-contracts.md)。`report.json` 字段规范见 [report.md](../../references/report.md)。

依赖校验作用于 `workflow.dependencies`：`roots[]` 给出被引用的根（`factory` / `global` / `project`），`files[]` 每项带 `root`、相对该根的 `path` 与 `sha256`。每个被文件用到的 root 都要在 `install_roots` 里有映射，且路径必须是相对的、不含 `.`/`..`；任一文件缺失或哈希不符即 `dependency_mismatch`。`dependencies.tools` 只声明需求，tern 不做远端工具探测，版本要求由派发方核对。

## 按阶段选择模型

`runtime start` 的 `input.stage` 与 `agent.model_by_stage` 共同决定 worker 的 `--model`：stage 若提供，必须为非空字符串；stage 在 map 中有同名键时用该模型，否则用 `agent.model`。map 必须为对象，键为无首尾空白的非空 stage 名，值为非空模型字符串。stage、整张 map 与 interactive 均在复用判定、启动 daemon 和任何运行目录写入之前校验，错误不会静默回落。

## 动词与对应 Tern 命令

| 动词 | 动作说明 | 调用的命令 |
|---|---|---|
| `runtime start`（block 默认） | 在父 block 右侧开新 block 承载 Worker/宿主 | `tern split <session>/<block> right --cwd <dir> --json --window <key> -- omp ...` |
| `runtime start`（tab） | 在父 session 新 Tab 承载 | `tern new tab <session> --cwd <dir> --json --window <key> -- omp ...` |
| `runtime start`（session） | 独立 session（`run.id`）承载 | `tern new session <id> --cwd <dir> --json --window <key> -- omp ...` |
| `runtime start`（host） | 启动交互宿主并注入循环 | 同上三种之一加 omp 交互 argv；约 5 秒后 `tern send <session>/<block> text '/loop <entry>'` 与 `tern send <session>/<block> keys Enter` |
| `runtime status` | 按记录句柄查询块状态与宿主轮次 | `tern ls --json [--window <key>]`；宿主轮次从 `sess/*.jsonl` 解析 |
| `runtime result` | 获取执行结论 | 读取 `<root>/.factory-state/tern/<id>/report.json` |
| `runtime cancel` | 按句柄终止本次运行 | block/tab：`tern close <session>/<block> --json`；session：`tern kill session <id>` |
| `runtime release` | 收下结果后交回本 action 的 pane：关块、释放 pane/tab claim，不改运行结论 | `tern close <session>/<block> --json`；记录与 `report.json` 原样保留，重复调用无操作 |
| `integration check` | 环境自检，只报告缺什么 | `tern --version`、`omp --version`、`omp models ls <model> --json`、探测 root 写入权限；不自动安装或修复 |
`runtime start` 成功返回 `entry` 命令数组。配置了 client 时，展示命令均带 `tern ctl --control <control>`，先切实际 remote（local 切 `local`），再切实际 session；focus 经执行 target 的通道调用，并携带该 target 的 socket 和已核实 `--window`。远端 focus 因此是 SSH 命令数组，不会误把远端 block ID 交给本机 daemon。entry 只返回给人，不代表已验证人工输入；实际挂接/会话切换由 start 的 scoped endpoint 生命周期执行，接手前仍须核验运行中的 harness 和输入能力。

结果被 collect（显式 `collect` 或 heartbeat）真正应用后，引擎按同一 action 地址（`runtimeIdFor`）调用 `runtime release`：该 action 的 pane 关闭，tab 里最后一个 pane 关掉时整个 task tab 消失。release 失败只留下残留 pane，不会撤销已应用的结果；这与 `cancel` 不同——cancel 会把记录写成 `status: cancelled`，release 不改记录与报告，`runtime status` 仍按树与 `report.json` 回答。

## 运行记录位置

每个运行存放在对应 target root 的私有目录下；未配置 `targets[].root` 时，`root` 即 `<目标机 home>/.factoryio/<项目名>`：

`<root>/.factory-state/tern/<id>/`

- `record.json`: 运行元数据（`id`、`execution_digest`、`kind`、`generation`、`status`、句柄等）
- `overlay.yml`: OMP 配置覆盖层（关闭向导与更新检查，映射角色模型与技能目录）
- `prompt.txt`: Worker 确定性提示词（仅 Worker）
- `sess/`: OMP 会话与轮次记录目录（含 `*.jsonl`）
- `report.json`: Worker 产出的执行报告
- `lifecycle.lock/`: 单次运行的生命周期互斥目录，只在 start/cancel 改动该运行期间存在；`holder.json` 记录持有者（`token`/`pid`/`host`/`acquired_at`）。它由 `mkdir` 原子创建，存在即代表有写方在临界区。

已有 `<root>/.factory-runs/<id>/` 记录原地续用，不搬迁；同一 ID 在两处都有状态时拒绝操作。target 上允许配置的 root 本身是指向现有目录的符号链接，但不允许在 root 以下通过符号链接访问上述新旧运行目录；`integration check` 检查两套目录前缀后才写探针。

**安装前必须协调切换同一 target 的全部启动方。** 暂停所有共用该 target 的启动方并等待在途生命周期操作结束，再统一替换（包括其他机器和自动化调用方），全部切换后才恢复派发。旧 adapter 不遵守新版锁，不能安全混用；保留旧记录用于续用不等于支持旧版启动方。

`record.json` 中与定位有关的新字段：

```jsonc
{
  "placement 之外的键保持不变": "...",
  "handle": { "kind": "block", "session": "FactoryIO", "block": "129815386533001", "tab": "129815386522007" },
  "window": "",                              // 未知时省略；"" 表示 Tern 首窗口
  "parent": { "pane": "129815386522006", "identity": { "hops": [] } },   // 仅默认推导时写入
  "session": "FactoryIO",                    // 持有本次 block 的 session
  "block": 129815386533001                   // 本次运行拥有的 block id
}
```

- `handle.kind` 区分 `block` / `tab` / `session`；`handle.session` 是**持有本次 block 的 session**（block/tab 布局下是父 session，session 布局下是 `run.id`），`handle.block` 是本次运行拥有的 block id。
- 旧记录（没有 `handle` 键）继续可读：视为 `kind:"session"`，session 名取 `session` 或 `run.id`，block 取 `block`。
- 归属取自启动参数 `--session-dir` 的精确值。Tern 以 `zsh -c` 包装时，只解析命令的带引号字面参数，不执行变量替换、命令替换或 shell 运算符；prompt 中提到其他运行路径不算归属。创建前在相关 target 树中检查当前及旧版会话目录标记；缺失匹配记录的旧 pane 会阻止创建，不按名称猜测接手。cancel 只关闭精确命中的块。
- 生命周期互斥：新版 `runtime start`（含原位重建）与 `runtime cancel` 都在选中的运行目录下原子创建 `lifecycle.lock/`（`mkdir`，已存在即失败），从读状态、决定动作到写 `record.json` 全程持有，结束释放。共享同一 target root 的新版调用方同样互斥；这是 per-run 锁，**不做全局串行化**。
- 拿不到锁即 `run_locked`，返回持有者（`pid`/`host`/`acquired_at`）与锁路径，且什么都不写：不把陈旧锁当成“写方已死”，不抢占、不自动清理。中断或状态不明的锁会挡住新的写方，而不是制造第二个写方；确认没有写方在跑（`tern ls --json`、`runtime status`）后由人删除该目录。
- 同一地址 + 同一 `execution_digest` 按记录句柄复用（`reused: true`，不依赖 session 名，也不需要父 pane 上下文：安放只在新开运行时才决策）。从未真正启动过的同 digest 请求就是对同一对象的幂等重放，不是第二次派发；不同 digest 报 `run_id_conflict`，它表示“这里的地址已被占用”，不能靠换地址或换 id 绕过，先核对输入差异与原运行。宿主在原地址已结束（`exited` 非空）时按 generation+1 原位重建；worker 结束后同一 digest 仍按原块复用，**不会**因为运行终态自动开新 run——决定用新 `run.id` 续跑是派发方在确认旧运行终态后的动作。worker 成功退出时块已自行关闭（没有 `--keep-open`），此时同一 digest 不会重开：有 `report.json` 就报 `run_finished`（读 `runtime result`），没有报告就报 `run_state_unreadable`，交人核对后先 cancel。复用（含竞态复用）返回的 `session`/`block`/`entry` 取自**核对到的块**：父 session 被改名后返回的是当前可用的坐标，不是记录里的旧名。

## 取消半径

`runtime cancel` 只终止本次运行自己拥有的对象：

- `handle.kind === "session"` 且 session 名等于 `run.id`（即本运行自己的 session）时执行 `tern kill session <run.id>`；session 名不是本运行地址时拒绝执行并报 `run_state_unreadable`。
- `handle.kind === "block"` / `"tab"` 时只 `tern close <session>/<block>`，**永不** `kill session`，父 workspace 的其余 block/Tab/session 原样保留；返回里带 `session_present` 作为父 session 仍存在的证据。
- 记录缺失但标记命中块时，只关闭这些块并写入 `status:"cancelled"` 记录。
- `runtime cancel` 与 `runtime start` 共用同一把 per-run 锁：并发的 start/cancel 只有一方进入临界区，另一方报 `run_locked`，不会出现一方刚建的块被另一方关掉。

## 边界说明

- 本适配器通过 fixture 与真实本机 `tern` 覆盖单机/远端命令树与生命周期锁语义；真实 SSH 目标写入与跨主机 GUI 接手需在目标环境单独实测。
- 缺少可核验 argv 时保留 `unknown`，不用宽泛字符串匹配猜归属。
