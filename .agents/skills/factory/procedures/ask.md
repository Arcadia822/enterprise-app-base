# ask：请求具体决策

以软件开发过程自动运行为目标，非必要不 handoff 人。owner 与协调者先结合上下文、已有事实、可用工具和项目规范消解常规问题；不能 worker 一报 HANDOFF 就机械把所有问题推给人类。

只有真正涉及用户方向决策、权限边界变更、不可逆架构取舍、尚未授权的外部运维/发布动作或高成本开销等必须由人类授权的事项，或 workflow 明确要求的人审 checkpoint，才向用户提交具体问题。已有授权内直接推进。协调纪律见 [orchestrate.md](orchestrate.md)。

## 确定 checkpoint 路由

本任务用户明确指定的 handoff 方式优先；否则依次取当前 `service.run.handoff_policy`、顶层 `handoff_policy.default`，均未设置时为 `direct`。手动任务跳过 service 配置。`handoff[]` 是独立配置，不参与此优先级。将解析后的 `direct` 或 `coordinator` 及本任务覆盖来源写入派发上下文，接续时保留；用户后续明确调整时更新。

- **direct**：owner 通过本任务已授权的人类通道直接提交具体 checkpoint，包含事实、现有产物、需决定的问题、选项与影响；协调者只接收状态、产物/消息链接及真实答复来源，用于对账与调度，不重复发送 checkpoint。没有已授权可达通道时报告该缺项，不把该偏好当成新增发送权限。
- **coordinator**：owner 把同一 checkpoint 和证据交给协调者；协调者先依据现有授权、项目约定或只读调查消解常规问题，只把剩下的真实决定整理成具体问题提交给人。owner 不另向人重复发送 checkpoint。

上述配置只决定 checkpoint 的沟通路径，不迁移父会话的统筹权、权限边界或单写者责任，也不改变 worker 的执行模式。

派发时同时固定**真实收件地址**与**当前控制权**：地址必须是本次实际可达的会话或已授权通道，控制权默认留在发起父会话。没有可达地址时只写报告并说明缺项，不编造会话、消息 id 或"稍后转发"。接管 checkpoint 相关运行前，先按 [receive.md](receive.md)「移交与收回」清点旧回执（原运行状态、已发 checkpoint、真实答复与批准来源），清点完成后才产生新 writer。

## worker 执行模式

- **silent**：worker 不调用阻塞式向人提问的工具，不轮询等人。需要人决定时先写 HANDOFF（问题、已尝试动作、产物、选项与所需授权）并结束本轮；`direct` 可通过已授权通道非阻塞发送具体 checkpoint，记录真实消息链接后结束，答复另轮接续。`coordinator` 由协调者按上述路由处理。
- **interactive takeover**：仅在用户选择该模式、实际 runtime/harness 支持交互接管且已核实可见会话与真实续行入口时启用。`direct` owner 可在该可见会话展示 checkpoint 并等待人输入；`coordinator` owner 把 checkpoint 交给协调者，协调者整理后通过约定通道提问，真实答复再回到原会话。等待中仍只有原 writer，不因 HANDOFF 报告另开运行或复制 checkpoint。
- **派发前检查**：验证实际选择的模式、runtime/harness 能力、可见入口与继续/控制权移交方式，以及 prompt/`ExecutionInput` 中要求的行为。silent 输入若要求阻塞等待就改为 HANDOFF 收尾；交互能力不足时报告缺项，不静默降级。工具清单存在 ask 工具或 prompt 提及 ask/HANDOFF 本身均不是拒绝派发的理由，不按关键词或工具是否可用判定模式。

## 记录与提问

1. 按已解析路由，由 owner 或协调者向人提交具体 checkpoint；`coordinator` 必须先消解常规问题。只把未决的真实决定与 workflow 人审交给人，不逐步骤转述 worker 消息。
2. 在约定的已授权通道向实际调用者提出具体问题；只有外部交接接口确实需要时才按真实成员身份填写 `from`、`complete` 与 `approve_from`。批准类问题不配超时自动批准。
3. 只有已绑定 task 且存在真实任务时才用 `task handoff-record` 保存并读回，按约定更新 handoff 状态。否则保留原问题、方案、报告及真实工具/会话句柄，不造外部任务、身份或等待记录。
4. 手动 `/factory` 会话可在当前调用会话展示具体问题；飞书机器人使用已接入且获授权的真实会话回复。没有绑定 Factory channel 不阻碍在当前会话展示，也不为提问启动 service。direct owner 无法到达该通道时保留缺项，由父会话安排已授权的交接。
5. 使用 `channel ask` 时先核对真实 provider 字段、阻塞语义与当前执行模式。当前 AMG adapter 支持 registry 描述的 `ask get` / `close`，但只读本地 durable 记录；卡片点击回执不等于批准，不假造 ask id 或关闭回执。已授权的原生非阻塞消息工具可发送 checkpoint，必须保留真实 message id；silent worker 取得发送回执后结束，不等待人类答复。

## 接受答复

从当前用户会话或原系统读回真实答复。引用被批准的具体方案与来源，不把机器人身份、收到请求、计数满足或超时当作人类批准。

用户通过 `/factory 继续 <任务>，<答复>` 或约定的交互会话回复时，先核对待答问题、答复来源与原写者。原交互 writer 仍持有控制权时仅通过已核实的实际输入/续行入口继续；不得启动第二个 writer。需要 resume 或新运行时，先确认实际 writer 已退出或已有可核验的控制权移交，再将真实答复放入原生上下文或外部 `ExecutionInput.answers`，接续已有分支与 PR。否决、含糊或互相冲突的答复不授权继续。

`feature` 等实现类流程只在涉及未决架构取舍、尚未授权的运维或发布动作、额外成本、授权变化这类真实决定时提交 HANDOFF；silent worker 随即结束，已核实的 interactive takeover 可在原会话等待。普通低风险任务直接实施，不等计划批准。已有明确方案的实际批准可以复用，不能把初始任务委托伪造成该批准。
项目 workflow 声明的人审检查点按原样执行，不叠加例行 verify 或第二次人审：例如 FactoryIO 两阶段流程在原型与接口设计后只做一次人审，批准后开发到 PR、统一 verify。verification 与 CI 在交付 head 上都通过、无未解决阻塞且本次任务已授权时直接合并并读回；没有授权就不合并，也不为合并另发一次提问。已给出的批准不重复索取。

## 回复

说明问题、方案、答复来源、任务状态和下一步。答复收齐后按 [orchestrate.md](orchestrate.md) 的验收与交付规则推进，不把中间步骤再转成人工确认。
