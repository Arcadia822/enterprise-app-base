# orchestrate：协调推进单任务与任务集合

`/factory` 的内置协调纪律，手动会话与 service 轮次共用。它不新增 meta workflow 对象、本地账本、数据库或守护进程：每个任务仍由一个 owner 按一份完整 workflow 执行，协调者只负责准入、派发、对账与汇报。纪律借鉴 Poteto orchestrate 的协调部分，不搬它的 orch store。

## 1. 逻辑 owner 与完整 workflow

- 每个任务只有一个逻辑 Task Owner，按一份完整 workflow 在自己的运行会话推进。需要架构设计时由 owner 派独立架构子代理探索；coding 可按写入范围委派；代码 CR 由独立上下文审查。Task Owner 收取设计、diff 与 findings，做取舍与集成，持有当前 head 验证、获授权后的合并、任务状态读回和 `/wrap-up`。
- 协调者不写产品代码、不改产品分支，也不把自己的核对当成独立验收：不执行产品验证，不驱动浏览器或桌面自动化，不建本机产品预览、演示或验证入口，不为交付物补做验收；核对范围限于 owner 报告、PR 当前 head 与产物证据（[../references/rules.md](../references/rules.md) 第 18 条）。用户要求的执行主机准备、独立 Tern daemon 和交互会话承载属于 runtime 基础设施，可按授权配置，不属于产品验证。冲突、rebase、CI 修复与返工都回原 owner；只有 owner 结束或已有可核验控制权移交后才出现新写者，接手时显式交接（§8）。
- 会话面分工：没有 luna 时，绑定的人类通道就是协调者的对话面，回复、派发与对账在同一会话完成，执行全部交给 owner。协调者不因为「先准备好再派」而在业务检出里跑 `git` 写操作（`rebase`、`commit`、`push`、`checkout`、`reset`）、`typecheck`、`test`、`build`、`lint` 或浏览器/桌面自动化；未完成的分支、脏工作树和失败的检查按真实状态整体移交给 owner。工厂与通道配置（AMG 订阅、bot 绑定、身份状态、owner 需要的 worktree/runtime）不属于产品工作，仍由协调者处理。
- 项目自建 workflow 仍是完整 workflow，正文可以声明自己的阶段与人工检查点（例如 FactoryIO 的 UI Lab 原型与接口设计 → 人审 → 开发到 PR → 统一 verify → 按授权合并）。协调者只执行 workflow 声明过的检查点，不额外加例行审批。
- 权限取交集：项目 workflow 继承 base 的 `forbids`、本次约束与项目 standing，只能收紧不能放宽；`base` 不得指向自身或形成环。

## 2. 集合展开：同一算法

集合来源可以是 label、project、milestone、provider 原生筛选，或用户自然语言列出的成员。一律走同一算法：

1. 解析实际成员，保留真实键、来源与顺序；tie-break 按项目约定，不依赖 API 返回顺序。
2. 逐项读取原生状态、依赖、已有运行与产物（PR/报告）。`task ready` 只作初筛，完成条件按 workflow 与项目约定的事实判断。
3. 输出一份成员清单：可派发、blocked（含原因）、已交付。没有 task 绑定时不虚构外部队列，成员只来自用户给出的名单。

未完成依赖、没有容量或处于暂停范围的成员留在清单中，不删除、不改写范围。

## 3. 滚动调度与实际容量

- 只派发依赖已完成、没有在途写者、未被暂停的成员。一个运行结束或容量释放就补下一个，不等整批完成。
- 容量按实际可用：真实独占检出、运行槽位与当前 harness 实际能承载的并发。`run.capacity` 是声明上限，当前核心尚未强制限流；实际不足时降为串行，不超卖，也不把闲置检出当成空闲算力。
- 依赖在每轮按原生事实重算，blocked 成员附上证据继续等待，不用本地进度推断放行。
- **先证明模式再扩展**：新的 workflow、新的合并/发布授权、未验证的 UI 或接口流程，先用一个成员走通并核对证据，之后再扩展；第一个成员就是该模式的验证成本上限。

## 4. 事实与对账

- canonical 事实只有 task provider 的原生状态与依赖、runtime 的运行状态与报告、repository 的 PR/head/checks。worker 总结、消息序列、本地缓存、进度块 note 与磁盘上的 record 都不是活跃证据。
- 每次进入都先对账，不按上一轮快照推进；已有在途复用原地址。状态 unknown 时保留 unknown 并按原地址读回（`runtime status`、真实工具句柄、目标机树），不换 run id 重派。
- 同一地址同一 digest 是同一逻辑派发：未启动过即幂等重放，在跑即复用。`run_id_conflict`/`digest_mismatch` 只说明该地址被别的输入占用，不用换地址或换 id 绕过。
- 暂停范围不重启、不认领；只有用户明确的继续指令才恢复，且恢复前先确认没有第二个写者。
- 派发前确认单写者：已有 service 认领、在途 owner 或打开的 PR 都先读回。写后读回，`received` 不等于 `applied`，启动回执不等于交付。
- 配置或流程定义更新只影响下一次已确认允许的派发；在途 `ExecutionInput` 冻结，不重启、不改写。

## 5. 验收：核对产物，复用有效结论

- owner 报 READY 后，协调者核对实际产物：PR 当前 head 与 diff、checks、报告与命令输出。不只读摘要。
- 默认证据是 verification 与 CI：同一 head、scope、环境已有结论时直接复用，不重跑同范围验收，也不重复截图；head 前进、范围变化或 provenance 无法确认时结论作废，按 workflow 要求重验受影响项。稳定机械的回归交给仓库 CI，本地不重跑 CI 已覆盖的范围。
- 独立 CR 属于 Task Owner 的 workflow。协调者复用覆盖当前 head 和范围的审查证据，额外验收仅按仓库 required review、用户要求或具体风险补充。审查证据标明 head、scope 与环境。
- 只要求人审的阶段（例如原型与接口设计）按 workflow 停下来等人回答，不再叠加 verify；实现完成后统一 verify。
- 普通仓库实现按 §9 选择 `autopilot-full`，默认推进到合并和收尾。普通实现交付请求在任务范围内含合并授权；显式 PR-only、design-only、项目闸门和 service 权限继续约束执行。Task Owner 留在原运行会话跟进 verification、当前 head 的 required checks 与 required review。消除合并冲突和阻塞后按需转 Ready，直接合并并读回 `merged` 与 merge commit，再按项目约定更新并读回已绑定任务提供方的状态，最后完成 `/wrap-up`。协调者核对回执；授权内仍开着的绿 PR 继续由当前 owner 处理，失败恢复按 §7–§8。READY 和 CI 绿只提供验证证据。

## 6. 人工往来与汇报

- checkpoint 路由按本任务用户明确覆盖 > 当前 `service.run.handoff_policy` > 顶层 `handoff_policy.default` > `direct`，手动任务跳过 service 层，既有 `handoff[]` 不参与。该路由独立于 silent / interactive takeover 模式，不迁移统筹权；派发时把策略与来源一起固定。
- 只把真实决策、权限与授权变更、不可逆取舍、未获授权的外部动作、真实外部阻塞和 workflow 人审交给人。实现细节、已有授权内的重试、rebase、CI flake、review 分诊先自主处理；不把这些事项逐步加入人工队列。
- 主动外发只在四类事件上发消息：真实阻塞、需要人决定、交付结果、真实合同差量（范围、授权、输入变化）。不播报进度，不催问状态，不索要自己刚报过的内容的确认。人主动发来的消息不属于播报，必须在同一轮回复（结论、派发结果或读回的事实），不能看到了就静默。
- 收件地址必须是真实可达的那个（当前会话、已核实的交互入口或已授权通道）；不编造会话、消息 id 或"稍后转发"。
- `direct` 时 owner 通过本任务已授权的人类通道提交具体 checkpoint 和审查材料，协调者只收状态与链接用于调度；`coordinator` 时 owner 把材料交给协调者，协调者消解常规问题、整理剩余真实决定后向人提交。每个 checkpoint 只有约定的一方发送，另一方不重复转发；没有已授权通道时报告缺项，不自动取得对外发送权限。
- silent worker 遇需人决定的事项写 HANDOFF 并结束，可按 direct 路由非阻塞发送 checkpoint，不能阻塞 ask 或轮询答复。用户选择且实际 runtime/harness 已支持可见交互和真实续行的 takeover worker，可在原会话展示 checkpoint 并等待人；原 writer 活跃时不另开 writer，不因报告 HANDOFF 就假定进程已结束。派发校验模式与能力，不按 ask 关键词或工具清单判定。
- 已给出的批准与授权不重复索取：两阶段流程的第一阶段人审通过后，第二阶段不再例行请人审。`已收到`、计数满足、超时都不是批准。
- 最终汇报给出：结论、任务键、workflow（裸 id）、PR/运行地址与 head、实际验证与复用来源、未完成项与下一步。集合请求逐项列出各成员结果。
- 回复面是绑定的人类通道或当前前台会话：派发后立即给出 run 引用、owner 与预期产物；执行耗时不等于可以不回复，也不把内容只留在终端日志里。

## 7. 停滞、重试与替换

- 停滞按真实活动判断：新提交、PR 更新、运行状态变化、报告或工具产物。不看状态文本、会话存在或"仍在运行"的声称，也不把磁盘 record 当活进程。
- 按原因重试：连接或超时用同一输入（同地址同 digest 的重放，不新开 run）；上下文、内存或资源不足缩小范围；工具或模型错误换模型。次数按项目约定，默认最多 2 次。
- 结果 unknown 先按原地址对账，不自动再派。确认原运行已终止且原因已修正后才重试；不能用新 id 或新地址绕过占用冲突。
- 替换前必须确认旧运行已终止（取消并读回）或已有可核验的交接，并按 §8 清点旧回执。未终止不启第二个写者；迟到的旧结果先对当前状态核对，只吸收仍有效的发现。
- 有界重试耗尽后把任务保留为 blocked，附已尝试动作、证据与所需决定。不删除成员、不缩范围、不把 blocked 报成完成。

## 8. 启动者交接（launcher handover）

- 会话结束、宿主更换或外部终端接管时做显式交接：任务键、owner、workflow 裸 id、运行地址、分支/PR/head、已收报告、已发 checkpoint 与真实答复、未完成项、下一步与所需授权。
- 交接或收回前先按原地址清点旧回执：原运行状态与句柄、报告与产物、已应用请求、未关闭阻塞、原 writer 是否仍持有控制权。逐条核对归属，属于本任务的才沿用；清点未完成不产生新写者（[receive.md](receive.md)「移交与收回」）。
- silent 外部运行进入终态后的 HANDOFF 由新的运行在同一分支继续，携带原报告与真实答复；不承诺原地址复活。interactive takeover 只使用实际 runtime/harness 已核实的原会话输入或 resume 控制入口，原 writer 活跃时继续使用原 writer；若 resume 将启动 writer，先证明原 writer 已退出或已有可核验控制权移交。
- 新 launcher 从 canonical 事实重建在途窗口，不重启已暂停任务，也不把「换了会话」当成新授权。
- launcher handover 只迁移执行位置与观察/已核实的交互入口，不改变控制面归属：统筹权默认留在发起父会话，只有用户明确要求时才迁移；换会话、换宿主或远端接管不等于把统筹权交给远端。人类 checkpoint 仍按 §6 的 direct/coordinator 路由发送，不重复转发（[../references/rules.md](../references/rules.md) 第 19 条）。

## 9. workflow 选择：每个成员按目标与实际改动面选

本节是 workflow 选择顺序的正本，manual、service 与集合展开都引用它。任务类型到默认裸 id 与验收证据的映射以 [triage.md](triage.md) §4 为准。

- **只用裸 id**：`workflow list --json` 列出按 id 合并后的可用项（含 `layer`、`version`、`source`、`shadowed`），`workflow resolve --input '{"id":"<id>"}' --json` 读完整定义。没有 provider 前缀，没有 `bind.workflow`，没有 `--provider` 选择器；出现旧 provider 写法时按错配置处理，不自动换算。
- **三层目录，按 id 合并**：内置 `<factory skill>/workflows/<id>.md` < 全局 `~/.factory/workflows/<id>.md` < 项目 `<repo>/.factory/workflows/<id>.md`。高优先层覆盖同名低层定义，被覆盖的源保留在 `shadowed`；`files` 的路径按各自声明的安装根解析，不按 workflow 所在目录统一展开。
- **选择顺序**（每个成员独立计算）：
  1. 本次请求/任务明确指定的 workflow。保留该指定带来的授权与检查点；指定与该成员的真实目标或改动面冲突时先说明冲突与可行替代，经确认再换，不静默替换。
  2. 与该成员条件相符的项目 standing 映射，或项目 workflow 的 `when`。映射只在条件成立时生效，不因为项目里存在映射就套给整批成员。
  3. [triage.md](triage.md) §4 的内置类型匹配：普通仓库实现用 `autopilot-full`，只读与专项请求用对应流程；没有专用定义时用最接近的完整流程并说明理由。
- **每个成员只选一份完整方法**：不把多个候选、项目的全部阶段或其他成员的选择拼进一次派发，也不为同一成员并行铺开可选流程。全量正文由 `workflows/` 提供，协调者不转述。
- **按目标与改动面判断类型**：新行为或新能力是 Feature，即使没有任何 UI；既有行为的缺陷是 Bug fix；只产出结论是 Investigation。纯 API、后端、权限、CI、文档与 skill 任务不因为要写接口设计就命中 UI 原型流程；只有确实改 UI/交互 surface 的成员才进入声明了原型人审的项目 workflow。
- **base 继承**：`base` 写裸 id，按同一查找顺序解析（排除自身），也可以是显式钉层的引用；正文为主。继承 base 的 `params`、`requires`、`forbids`、`tools` 与依赖闭包：`requires` 与 `forbids` 取并集，权限只能收紧；`base` 指向自身或形成环时拒绝。未知 frontmatter 键拒绝。
- **能力与权限**：`requires` 只允许 runtime 声明过的 worker 能力（`subagents`、`role_models`、`ui_control`），缺能力报 `workflow_capability_unsupported`；`forbids` 是动作名，出现时必须由当前任务授权覆盖，不是永远禁止。
- **service 范围**：候选限于当前 service 声明的 `workflows`。依次采用集合内的显式指定、匹配的项目 mapping/`when`、匹配的 service 条目 `when`，再采用集合内的类型默认。显式指定在集合外或没有可用匹配时报告限制；采用集合外流程须先按既有配置写入规程更新 service，再重新取得 plan、版本与采纳证据。选择过程保留原 allowlist。
- 不把 Pstack 或其他 provider 的全文当成项目隐式 workflow，也不假定本机安装的 skill 已可派发；未解析到的 id 就是缺项。

## 10. 边界

- 可选绑定按实际存在使用：未绑定 task、repository 或 runtime 时不调用其接口，也不把缺失写成完成。已绑定 runtime 时任务一律由 Task Owner 在该 runtime 上占独立 session/slot 执行；协调者自己的会话与子代理只承载不足以成为任务的问答、调研与只读查证。只有项目未绑定 runtime 才降级为同会话单 owner 执行并标明降级；已有外部运行按原地址接续。
- 不写 `phase`、`stage`、`service_scans`；Task 业务态归任务提供方，步骤状态机与运行态归外置 Node.js 引擎（`skills/factory/scripts/engine/cli.mjs`）而非写入 `SKILL.md` 正文。
- 停止接单与取消 worker 分开；无法关闭外层 loop 时如实说明，不宣称已关闭。
- 合并执行遵循 §5 的任务授权与检查；发布、部署和对外发送沿用各自的授权边界。
