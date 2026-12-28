# Factory skill 维护契约

## 目的与触发

`/factory` 是统一任务与职责入口，接受 issue ID、URL、自然语言、任务集合、状态查询、继续执行，以及持续职责（service）的匹配与推进。意图首先在入口进行分诊，再决定按普通即时任务还是持续职责执行。原公共 `/factory-serve` 已退役并完全并入本入口。`disable-model-invocation: true` 保留，普通聊天不自动开工。

技能类型为 workflow-process。主要形态为 argument-driven，按请求与上下文类型路由到对应 procedure。

入口分工由 `skillset.json` 声明：`/factory-create` 首次接入，`/factory-setup` 调整已有接入，`/factory-maintain` 创建或维护项目验证与运维技能，`/factory-help` 提供只读帮助；本 skill 负责即时任务、持续职责、查询与接续。
## 业务阶段与当前实现

Factory 内置协调规程负责单任务与任意任务集合的对账、依赖调度和 owner 生命周期；每份 workflow 负责一个任务内部的开发、审批、验证与授权落地。阶段不是核心枚举，没有独立 meta workflow 对象或本地协调数据库。

workflow 不再是 provider 模型：正常命令只用裸 id（`workflow list --json`、`workflow resolve --input '{"id":"feature"}' --json`、`workflow import --from <路径> --layer global|project`），按 `<factory skill>/workflows/`、`~/.factory/workflows/`、`<repo>/.factory/workflows/` 三层合并（项目 > 全局 > 内置），覆盖保留 provenance、版本与内容哈希。只有显式 `base` 才继承，`requires`/`forbids` 取并集、权限只能收紧。内置 22 份正文是 `workflows/` 下的唯一正本，本 skill 只做选择与派发。每项任务按目标与实际改动 surface 选择唯一一份完整 workflow 后逐项派发；项目定义只是 `when` 命中或用户明确选择时的可选流程，不是全局或整批任务的默认。五业务循环仍是[规划视图](../../docs/design/program-orchestration.md)，不能把项目内的步骤解释为已实现独立的五阶段服务。

## 输入与输出

- 显式 help 恒只读，只返回用法和项目现状；空输入结合有效上下文，有明确目标按上下文推进，无明确目标只返回用法与状态，零写入。
- 入口先判定三类内部动作：入驻持久身份到当前会话、有界任务、已授权的预设节点；持续职责是已入驻身份按轮次推进的能力，不是第四类动作。判定、readiness 与会话脚本以 [references/entry-sop.md](references/entry-sop.md) 为正本。
- Persist 冷启动允许没有项目 checkout；在原 session 取得并显式绑定项目，持久身份目录与项目检出独立。跨宿主按受权 AMG 路由和真实 run/progress/result 对账，不依赖共享文件或原生会话。接入、执行与唤醒分开核验；见 [references/continuity.md](references/continuity.md)。
- 两类派发契约分离：整任务使用完整 workflow 与整任务契约；预设节点由 `dispatch` 注入 `<node-contract>`（`run`/`node`/`action`/`rev`、pinned head、受限动作、允许 outcome、幂等返回），不重新分诊、不新开 workflow、不扩权。字段见 [references/prompt-contracts.md](references/prompt-contracts.md)。
- 持续职责不通过 `task correlate` 或 `task create` 提前固化为普通 Issue；先通过 `service list/show/plan` 匹配现有定义，唯一匹配复用，实质歧义只问差异，明确职责与权限直接按 setup 写入点创建。每轮按 `serve-turn.md` 执行，loop 由用户/harness负责，无 loop 时说明需外部唤醒。
- 普通有限任务即使在 loop 中也不强制变成 service；完整 workflow 不被拆碎，已交付任务不重复执行；只读调查（Investigation）只产出证据报告，不强制 PR 或外部任务。
- 查询已有任务只读。任务明确时复用真实任务；自然语言工作先查重再建单。
- 单任务与任务集合都先核对前置任务的原生状态与产物。集合可来自自然语言清单或外部筛选，不以 milestone 为前提。按实际容量滚动调度就绪项，不静默丢项，不因旧 delivered=false 永久阻塞，也不提前执行仍有未完成依赖的任务。
- 新派发记录本次目标、类型、surface、裸 id workflow 与选择理由，并返回 task、workflow、原 `RunAddress`（外部运行）与查询方式；Tern entry 仅在对收件人可用时返回。派发时同时固定真实收件地址、有效 `handoff_policy` 及来源、当前控制权与完整输入；只派该成员选中的一份完整方法。
- 完成时返回实际产物、当前 SHA 与验证（含复用来源）。首次接入默认使用交互式 Tern worker，由 Hornet 处理需要人的 HANDOFF。只有核实入口能接收输入时才报告可接手。

## 运行契约

项目使用 v2 配置与已安装 integrations。持久会话上岗、人机通道验证、团队启动、三层通信与单写者执行规则均以 [references/rules.md](references/rules.md)、[references/continuity.md](references/continuity.md) 及 [references/human-channel.md](references/human-channel.md) 为正本，本契约只记录关键工程边界：

- `onboarding select-target` 在准备 worktree 前报告目标机可用性；`runtime start` 按目标 `capacity` 限制并发槽位。
- 新会话通过项目级 `assign-<role>`（`<repo>/.agents/skills/assign-<role>/`）上岗并运行只读 `onboarding bootstrap`，由 `onboarding enroll` 独占 `session` 块写入（`identity-save` 仅写 `cursor`/`payload`/`asset`）。
- 已绑定 runtime 时，任务经 `ExecutionInput` 在独立会话与 `wt` worktree 中由单个 Task Owner 执行并完成合并与 `/wrap-up`；未绑定 runtime 才按 `dispatch.md` 降级并在报告中标明。
- 进度块不写已退役的 `phase`、`stage`、`service_logic_sha` 或 `service_scans`；同地址同 `execution_digest` 幂等重放/复用，不同输入报 `run_id_conflict`。

## 结构与依据

`SKILL.md` 负责路由。`procedures/orchestrate.md` 为共享协调规程，manual 与 serve-turn 调用它；dispatch、receive、ask 承担派发、收件和真实人工边界。`references/brief.md` 定义执行输入，progress-block 与 report 定义记录和证据。

行为依据是 CLI registry、workflow 解析 facade、Tern adapter 与 `workflows/` 下的内置定义。Poteto Mode 只是分诊、人工检查点、完整执行与验证写法的参考，不是可调用的隐式依赖。

维护时直接读取以下实现。

- `scripts/lib/registry.ts` 的命令和输入字段。
- `scripts/lib/service.ts` 的 `computeExecutionDigest`。
- workflow 解析 facade 与 `workflows/` 目录（三层合并、`base`、依赖根与哈希）。
- `integrations/tern/adapter.ts` 的 worker prompt、多根依赖校验、启动和结果读取。

## 验证

结构检查覆盖 frontmatter、相对链接与技能清单。真实本机运行证明无 service 元数据的 worker 可经 Factory CLI 与 Tern 启动，原输入复用，产物与报告可读回。该冒烟不修改业务 issue，不证明飞书机器人已经部署。

行为用例包括以下请求。

| 请求 | 预期 |
| --- | --- |
| `/factory help` | 显式 help，只读帮助与状态，零写入 |
| `/factory 一直关注 error log/alert` | 持续职责意图，分流至 service 匹配/复用/创建，单轮推进，不先建普通 Issue |
| `/factory 只调查一次当前错误`（loop中） | 普通有限任务，即使在 loop 中也保持 manual Investigation，产出证据报告，不强制 PR 或伪造 service |
| `/factory`（有持续上下文） | 沿用有效上下文中的持续意图推进一轮，先对账不重复调查已记录事件 |
| `/factory`（无上下文） | 无目标输入，只读用法与项目现状，零写入 |
| `/factory TACO-87` | 先取任务与已有交付，不能重开已交付工作 |
| `/factory 修复登录超时` | 有 task 绑定时查重或建单，分诊 Bug fix，直接派发或提出具体缺项 |
| `/factory 调查启动慢的原因` | Investigation，直接输出证据报告，不强制 PR |
| `/factory 处理 M1` | 解析实际筛选并逐项列出依赖和结果 |
| `/factory 查看任务进度` | 不创建或启动运行 |
| `/factory 继续任务，批准上述方案` | 核对真实待答方案，已结束后带 answers 续派 |
| 重复发起、已有 service 认领或 unknown | 对账与复用，不另起写者 |
| 命中 when 的项目两阶段 UI 流程 | 原型与接口设计后只等人审，不执行 verify；真实答复后同一任务继续开发到 PR，再集中验证，按既有授权落地 |
| 无可见 UI 的纯 API、权限或后端功能 | 按新行为选 `feature`；不进入 UI Lab 原型流程，不要求 UI 人审 |
| 已有相同提交、范围与环境的有效验证 | 核对并复用（`reused: true` + 来源）；变更只使受影响的检查失效，新提交仍需覆盖它的结论；不重复截图 |
| 稳定机械回归 | 交给仓库 CI；本地不重跑 CI 已覆盖范围。verification 与 CI 在交付 head 都通过且本次任务已授权时直接合并并读回 |
| 同地址同 digest 重放 / 不同 digest | 同 digest 幂等重放或复用，不产生第二个 worker；已成功退出并自行关闭 pane 的 worker 报 `run_finished`（有报告）或 `run_state_unreadable`（无报告），不重开；不同 digest 报 `run_id_conflict`，先修输入或对账，不换 id 绕过 |
| 配置或 workflow 定义更新时的在途运行 | 按原地址继续，不因摘要变化开新 run；确认终态后才用新输入与新序号接续 |
| 项目层与内置同名定义 | 项目覆盖内置并保留 `shadowed`；`base` 写裸 id，`requires`/`forbids` 并集，权限只能收紧 |

## 已知边界

跨入口认领没有事务锁，手动与自动范围重叠必须先明确分工。协调规程依赖当前 harness 的实际能力，不保证常驻唤醒或无人值守。AMG channel 的默认人机通道是 `bot_channel`：用 `lark_reply` 在同一条飞书私聊里回复真人来信；`lark_thread_open` 的 per-session 线程只是临时工作 lane，卡片仍只在线程 lane 发出。`supported` / `bound` / `verified` 三级事实分开报告，绑定或仅出站发送都不算已验证；没有 inbound event 时不静默开线程充作回复。`channel_mode: thread` 只在明确要求时使用。新环境需安装 AMG 依赖并通过真实 runtime 检查，结构检查不证明业务任务已执行。
