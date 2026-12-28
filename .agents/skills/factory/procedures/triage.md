# triage：收件与分诊

输入来自手动 `/factory`、常驻队列或已接入机器人的真实消息。`/factory` 先按 [../references/entry-sop.md](../references/entry-sop.md) 判定三类内部动作，本规程只处理**动作 B（有界任务）**，并为**动作 C（预设节点）**核对既有节点身份。

- **动作 A（入驻）不在这里建单**：先把持久身份绑定到当前会话并区分 readiness，再按 [serve-turn.md](serve-turn.md) 推进；持续职责不提前固化为普通 Issue。
- **动作 C 不重新分诊**：已有真实 `run` / `node` / `action` / `rev` 时按 [../references/prompt-contracts.md](../references/prompt-contracts.md) §2 的预设节点契约执行，只核对节点、pinned head 与必要上游产物；不重选 workflow、不扩权。
- **配置与帮助**：首次接入与调整配置分别复用 `/factory-create`、`/factory-setup`；`/factory help` 恒只读。

分诊不等于开发，也不一律建单。集合展开、单 owner、滚动调度与交接统一执行 [orchestrate.md](orchestrate.md)；本规程只决定意图、路径与所选 workflow。

## 1. 识别意图与上下文

- **显式帮助意图**：明确请求 `/factory help` 或解释用法时只读返回帮助与项目现状，不建单、不启动运行。任务正文提到 `help`（例如修复 help 命令）不改变其任务意图。
- **空参数输入**：先结合当前有效会话上下文判断。
  - 上下文已有明确在途任务、接续要求或持续职责时，按上下文意图继续推进；
  - 上下文无明确任务与职责时，恒只读，返回用法与项目现状（`context`、`status`），零写入。
- **普通对话**：不自动进入分诊或建单。
- **先辨别查询与控制**：查询某个 service 的状态不等于执行该职责；任务正文出现 `service`、`issue` 或 `alert` 等词也不单独决定路由。结合请求是否持续、实际目标、已有职责和授权判断。
- **上岗 ≠ 执行任务**：「以后负责这个项目」「上岗」「接管」首先是一次持久身份上岗：核实本机、AMG 加载权限、项目范围与固定身份目录，再按宿主能力决定人机通道（[human-channel.md](../references/human-channel.md)）。本步不建 Linear 单、不启动 runtime run；只有明确进入开发执行才产生唯一 Task Owner。有限的「开始做某个任务」仍走分支 B，不因上岗未完成就拒绝已授权任务，但要如实列出缺项。

## 2. 意图分级：只读结论 vs 实施

路由到分支之前先判定请求要的是结论还是改动，以及是否已有实测授权：

- **只读结论**：明确要求调研、解释、可行性或取舍时，产出结论与依据；可以读代码、配置、文档与只读运行状态。结合请求目标、上下文与已有授权判断，不能仅凭「能不能」「问一下」等问句措辞认定只读。
- **明确实施请求就是授权**：「能不能帮我修复这个 bug」「可以加上这个功能吗」这类带明确改动目标的请求，按已授权实施处理，进入分支 B；不因它是问句再问一次能否动手。既有授权在接续请求中继续有效。
- **只读结论的边界**：纯调查请求不部署、不改配置、不起或重启服务、不写任务与仓库、不跑会改变外部状态的命令；依赖实际运行才能成立的判断标注为待验证假设。确需超出既有授权的实测时，先说明动作、范围与影响，取得授权后执行。
- **混合请求**：「先看看并顺便改掉」同时授权调查与该范围内修复，按顺序完成；只有改动目标或必要的高代价取舍未明确时才询问对应缺项，不把已有实施授权重新变成等待题。

## 3. 意图分诊：持续职责 vs 普通有限任务 vs 控制

请求的实际目标是创建或维护目标项目已有的 verify/operate 能力资产时，路由到 [factory-maintain](../../factory-maintain/SKILL.md)，不先派泛化技能编写任务。默认分别处理两类，显式指定能力时只处理该项，某项阻塞不丢弃另一项。仍遵守 §2 的只读与写入授权；只是任务正文提到这些名称、或开发 Factory 本身的功能，不因此误路由。

### 分支 A：持续职责（Service 意图）

命中特征：开放职责、持续关注、巡检、监控（如“一直关注 error log/alert”、“持续处理新 issue”、“持续检查 PR”），或显式提供已声明的 service 名。

- **关键约束：持续意图绝不能先通过 `task correlate` 或 `task create` 提前固化为普通单一 Issue。**
- **流程**：
  1. 先定位请求对应的真实项目，用 `context --json` 读取实际绑定，再用 `service list/show/plan` 核对定义与在途记录。按目的、对象范围、workflow、触发条件、权限和执行位置判断是否匹配；项目只有一个 service 不等于它匹配所有请求。
  2. **唯一匹配 → 复用**：复用该 service 定义及在途运行，展示当前状态并推进一轮。
  3. **实质歧义 → 只问差异**：多个候选或规则冲突时只问影响行为的具体差异，不机械确认。
  4. **无匹配但职责与权限明确 → 直接按 setup 写入点创建**：如果用户已明确处理对象、触发条件、动作与停止方式，直接按 [setup.md](setup.md) 写入点创建配置；可无 task 绑定（如本机日志巡检），不伪造 issue；信息不足或缺少授权时才发起确认。
  5. **推进单轮**：交由 [serve-turn.md](serve-turn.md) 执行一轮。**循环由用户/harness负责**，不宣称 Agent 自主开启持续 loop；无 loop 时明确说明后续轮次需外部唤醒。

### 分支 B：普通有限任务（Manual 意图）

命中特征：明确有限边界的工作（开发新功能、修缺陷、重构、性能问题、只读调查、文档、skill 或特定 issue/URL）。

- **关键约束：即使当前调用发生在外层 loop 之中，普通有限任务也绝不强制转化为 service！普通完整 workflow 不被拆碎，已交付任务不重复执行。**
- **流程**：交由 [manual.md](manual.md) 处理。
  - 已有 issue 读取 `task get`；外部 URL 核对来源后 `task correlate`。
  - 自然语言有限任务：仅在已绑定 task provider 时才 `task correlate` 查重，确实没有才串行 `task create`；未绑定 task provider 时直接以原始请求执行，不伪造 issue。
  - 只读调查：直接输出诊断证据，不强制建单，不强制产生 PR；只读结论的边界见 §2。
  - 集合请求：label、project、milestone、provider 原生筛选与用户自然语言列出的成员走同一展开算法（[orchestrate.md](orchestrate.md) §2），逐项列清成员、依赖、已有产物与未交付项。
  - 集合成员各自分诊：展开后每个成员回到本规程 §2–§4 单独判断类型、选择 workflow 并记录（目标、类型、改动面、裸 id 与理由），派发时只带该成员选中的流程；用户不需要在请求里点名 orchestrate，也不需要为每个成员手写 worker prompt。

### 分支 C：控制与查询（Control 意图）

命中特征：查询进度、继续任务、补充批准或要求、暂停/取消。
- 交由 [control.md](control.md) 处理。停止 loop / 停止接单与取消 worker 分开。
- 查询只读：按原地址读回事实后回复，不启动、不催问、不向在途 worker 索要状态摘要。
- 任务处于暂停范围时不因普通轮次恢复；只有用户明确的继续指令才接续，且先按原地址对账写者。

## 4. 判断目标与选择 workflow（任务类型表正本）

每个成员单独判断类型，按目标与本次实际改动面定性，不按项目名、示例或历史用法定性。新行为或新能力是 Feature，即使没有 UI；既有行为的缺陷是 Bug fix；只产出证据报告是 Investigation。保持原请求的目标，不把只读调查改成修复，不把行为保持的重构改成新功能。

workflow 用**裸 id** 引用：`workflow list --json` 看实际可用项，`workflow resolve --input '{"id":"<id>"}' --json` 读完整定义。内置正文在 `skills/factory/workflows/<id>.md`，全局与项目层按 id 覆盖；没有 provider 前缀，也没有绑定步骤。下表是本仓库唯一的任务类型映射，其他文档只引用它，不各自维护第二套。

| 任务类型 | 默认 workflow 与验收证据 |
| --- | --- |
| 新功能或行为改变（含无 UI 的新行为） | `autopilot-full`（验证新行为与相关回归） |
| 已知缺陷 | `autopilot-full`（保留缺陷复现与修复后同路径的结果） |
| 行为保持的重构 | `autopilot-full`（写明并验证保持的行为） |
| 性能问题的修复 | `autopilot-full`（真实基线、可重跑的对照命令与结果） |
| 提交仓库改动的文档、skill 与其他作者工作 | `autopilot-full`（验证变更内容与相关使用入口） |
| 只读调查、解释或方案评估 | `investigation` |
| 运行时 / 调用链取证 | `runtime-forensics`、`trace-forensics` |
| 原型、阶段计划、评测 | `prototype`、`multi-phase-plan`、`eval` |
| 开 PR、合并收尾、看守、暂停、清理工作树 | `opening-a-pr`、`shipping`、`babysit`、`pause-safely`、`worktree-cleanup` |
| 接管已有会话、视觉对齐 | `session-pickup`、`visual-parity` |
| 专门的自主推进 | `autonomous-run`、`hillclimb`、`autopilot-stack` |

按 [orchestrate.md](orchestrate.md) §9 的统一顺序选择。类型表用于默认匹配，显式选用 `feature`、`bug-fix`、`refactoring`、`perf-issue` 或 `authoring-a-skill` 时仍按所选完整流程执行。PR-only 与 design-only 限制随任务保留。

每个成员只选**一份完整方法**：不把多个候选、其他成员的选择或项目的全部阶段拼进同一份派发，也不为同一成员并行铺开可选流程。全量 22 份正文由 `workflows/` 提供，这里只给类型入口，不在派发里转述它们的正文。

类型信息不足时先用工具补齐：读任务原文、关联仓库、既有 PR 与 diff、只读运行状态，再定性。只有真实的未决偏好、权限边界或高成本取舍才向人确认；可观察的信息不转成提问，也不因信息暂缺把成员丢出清单。

UI 先行的项目流程只用于确实改 UI/交互 surface 且符合该流程条件的成员；其余成员继续按统一顺序匹配。

已有运行先按原地址对账，不另起写者；在途 `ExecutionInput` 冻结，配置或流程定义更新只影响下一次已确认允许的派发。

## 5. Hornet 标准分诊流程与分诊 Subagent（`hornet-triage`）

当 Hornet 在 `agy`（或其它支持子代理的宿主）接到新请求时，**禁止直接在 Luna 的 Swarm 内 `swarm add` 执行业务任务**；应先走标准只读分诊流程（或通过 `invoke_subagent` 派生只读 `hornet-triage` subagent，环境/基建诊断可按需调用 Tier-3 共享子代理 `operator`）：

1. **输入**：原始用户/Luna 请求、稳定 `request_id`、目标项目路径（`--project`）。
2. **只读核查动作**（严格零写入：不改业务代码、不跑写命令、不建新运行、不在 Luna Swarm 内 `swarm add` 派生业务 Task Owner）：
   - 按 §1–§4 判定意图类别（`research` / `manual` / `service` / `control`）与是否已获实施授权；
   - 查询现有 PR（`gh pr list`）、已绑定任务（`task correlate`）与在途运行（`reconcile` / `status`），确认是否已有可复用的运行、分支或 PR；
   - 调用 `workflow resolve --input '{"id":"<id>"}' --json` 解析唯一裸 id workflow 及其 `requires`/`forbids`。
3. **标准输出**：返回结构化分诊包：`intent_kind`、`authorized`、`workflow_id`、`existing_run_or_pr`、`repo`、`needs_wt`（修改类任务为 `true`）、`missing_facts`。
4. **分诊后路由**：
   - 纯调研/问答：直接在会话内（或由该只读 subagent）返回结论，不建单、不派 Task Owner；
   - 正式实施任务：Hornet 按 [manual.md](manual.md) + [dispatch.md](dispatch.md) 走 `/factory` 标准派发——用 `wt`（Worktrunk）准备独立 linked worktree，并在**独立 Task Owner 会话**启动整任务（必须显式配置 harness 与 model，绝不裸起无模型的 `omp`）：支持 `agy`（`plain` / `swarm` / `teamwork`，经 Tern `agy` 启动器或 `amg_task_create` 派给 `agent:agy` / `agent:agy-swarm` / `agent:agy-teamwork`，附 `{ request_id, issue, workflow_id, repo, worktree, branch, authorization }`）以及带显式模型的 `omp`（经绑定 Tern runtime `runtime start` 派发）。复杂任务由该独立 Task Owner 在自己的会话内 orchestrate，不占用 Luna 的项目管理 Swarm。

## 回复

逐成员说明意图分诊结论、对应任务/服务、选用的裸 id workflow、复用了什么，以及哪些信息仍缺失；集合请求逐项列出，不合并成一句概括。
