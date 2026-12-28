# 宿主一轮

每个 service 的内部执行入口。先读取 `../references/rules.md` 和本次 `service plan`，按实际执行方式选择下面一个分支。它不是新宿主的启动器。
协调纪律（单 owner、集合算法、滚动调度、验收复用、停滞与交接）统一执行 [orchestrate.md](orchestrate.md)；本规程只负责单轮顺序。

`<CLI>` 是 `bun <factory>/scripts/factory-cli.ts --project <project root>`。

## 未绑定 runtime 时的原生一轮

**身份轮次的边界**：按 [Persist SOP](../references/continuity.md#persistinit--respond--loop) 从明确的身份状态根读取绑定与游标，本轮结束前写回同一位置。项目从绑定的 checkout 读取，不从 `cwd` 推断。service、业务任务与 run 状态仍归各自 provider。若跨宿主前台不持有接单/运行权限，由受权执行侧跑本规程；前台只收件、对账和回报。

本分支只适用于**项目确实没有 `bind.runtime`** 的 service（例如本机日志巡检）：此时不调用 `service start`、`runtime status` 或 `runtime cancel`，也不构造 HostInput、宿主地址或 factory-turn 采纳标记，报告里标明「降级执行，无 runtime 运行记录」。已绑定 runtime 时必须走下面的外部 runtime 分支：Task Owner 在 runtime 上占独立 session/slot，协调者会话与子代理都不执行任务。存在 `bind.runtime` 也不应因规划 `mode: "armed"` 就宣称 loop 已在当前会话自主启用。已有外部运行先按原地址接续。

每轮严格按**先控制 → 再对账与收件 → 再接单派发**的顺序推进：

1. **读取职责定义**：读取 service 的目的、范围、workflow、运行方式和权限。只查询职责需要且已选用的能力；不把读取定义当成已开始处理输入。
2. **第一步：处理控制**：
   - 已绑定 task 且有真实 `control_task` 时，读取 `task requests` 与已应用的 `request_ids`；无 task 时从当前用户会话收取真实控制要求。
   - **停止与取消分离**：停止 loop / 停止接单 与 取消 worker 是两件事。收到 stop 时，标记停止接单，当前单轮在此结束，不再认领或派发；若要求取消运行中的 worker，显式取消对应句柄并读回。
   - **外层 loop 责任**：循环由用户或外层 harness 驱动。若无法直接关闭外层宿主 loop，不可声称已关闭外层 loop，必须准确说明已停止当前职责接单，并提示外层环境或用户停止循环。确认停止后记录应用并读回，失败或未知不标 applied。
3. **第二步：对账与收件**：
   - 核对已有工具句柄、在途运行与报告：在途复用，缺少活跃证据保留未知。
   - **重复轮次复用**：同一职责在途或目标未变化（例如日志未产生新错误）时不重复开工，不建立第二个写者。
   - 运行已结束的按 `receive.md` 处理。遇到 worker 报告 HANDOFF 时，协调者先利用上下文与规范自主判断，非必要不推给人类。
   - **暂停与未知**：暂停范围不重启、不认领；状态 unknown 先按原地址读回，不换 run id 重派。
4. **第三步：接单与派发**：
   - 只有确认前序控制与收件完毕、且尚有实际容量和未处理工作时才派发新工作：依赖已完成、无在途写者的成员先派，一个运行结束就补下一个，不等整批。
   - 绑定 task 的队列职责先用 `service claimable` 读取实际候选，再核对任务原文、依赖与既有交付，按 `intake.claim` 认领并读回；自动化负责认领时只核验其结果。不接管其他职责已持有的任务，不把先读再写宣称为原子认领。成员来源是 label、project、milestone 或原生筛选时都按同一展开算法处理。
   - 未绑定 task 时，按职责直接读取真实日志、告警记录或选中的仓库对象，不拉任务队列、不写控制 issue。依据已收取报告核对新增或变化的输入，没有新工作就结束本轮。
   - 按 [orchestrate.md](orchestrate.md) §9 在本 service 声明的 `workflows` 集合内为每个成员选择一份完整方法。集合外流程先按 setup 更新 service 并重新取得 plan、版本与采纳证据。
   - 通过 `workflow resolve --input '{"id":"<id>"}' --json` 读取所选完整定义（裸 id，项目层按 id 覆盖），按真实输入形成验收、输出位置和权限边界，交由当前 harness 的真实子代理或工具执行。项目绑定 runtime 时使用下方外部 runtime 分支，由 Task Owner 占独立 session/slot 执行。
   - 只有绑定了 task 且存在真实任务才写原生任务状态与进度；无 task 绑定的服务（如本机日志巡检）直接保留实际工具句柄、报告与产物，不伪造外部任务。
5. **报告与后续说明**：
   - 单轮完成后报告本轮实际结果、工具句柄与证据，说明本轮推进结束。
   - **不宣称自主持续运行**：循环由用户或外部 harness 负责；不带外层 loop 时，如实说明后续轮次需要外部唤醒或外层 loop 驱动。
## 外部 runtime 宿主一轮

仅适用于 `service plan` 返回真实 `host` 地址且配置已绑定外部 runtime 的服务。读取与提示相同的宿主地址，不从 service 名猜运行 ID。

1. 只在项目约定需要同步且不存在用户未提交工作的专用宿主检出里 `git pull --ff-only`。失败报告具体阻断，不切换或覆盖用户主检出。
2. 调用 `service plan` 核对 host 地址与当前版本。地址不一致时先对账，不再启动第二个写者。
3. 有 task 绑定且存在真实 `control_task` 时读取控制请求。stop 请求先记应用，再取消本宿主的真实运行地址；配置请求交给实际写者。没有相应绑定时不创建控制记录填空。
4. 逐个读取本服务的真实外部运行地址，使用 `runtime status/result` 对账。结果未知不重复派发；已结束的运行按 `receive.md` 核对报告和产物。
5. task 队列服务使用 `service claimable`，按实际 intake 认领并读回。其他职责按自身目标从已绑定的真实来源读取工作，不伪造任务。别的服务已持有的工作不接管。
6. 按 [orchestrate.md](orchestrate.md) §9 在本 service 声明的 `workflows` 集合内选择并解析完整 workflow，按 [dispatch.md](dispatch.md) 派发，带当前 service 名与版本。新增运行只追加真实关联，不重写旧报告、不伪造 RunAddress。
7. 最后一行输出 `factory-turn {"service":"<真实服务名>","version":"<plan返回版本>","host":"<真实host.id>"}`。它仅证明本外部宿主本轮按该版本运行，不能替代业务产物验证。

## 共同边界

不写 phase、service_scans 或第二套调度状态，不建本地账本、数据库或守护进程。业务完成以产物与回执为准。verification 与 CI 已覆盖同一 head、scope、环境时直接复用结论；稳定机械回归交给 CI。service 范围与当前任务均授权交付时，由同一个 Task Owner 在原执行会话按 [dispatch.md](dispatch.md) 跟进当前 head 的 required checks 与 required review，解决阻塞后合并并读回，更新并读回已绑定任务提供方的状态，再完成 `/wrap-up`。职责或任务的授权限制、项目闸门及显式 PR-only / design-only 约束照常执行；发布与部署仍需明确授权。只把真实决策与真实阻塞交给人，不催问状态、不重复索取已给出的批准；单轮汇报只在交付、阻塞或用户查询时发生。
