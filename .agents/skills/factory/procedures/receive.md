# receive：收取运行结果

service 宿主和手动 `/factory` 会话共用本规程。报告中的业务状态与进程状态分开解释。
协调纪律（owner、容量、停滞与交接）见 [orchestrate.md](orchestrate.md)；本规程只按真实报告分流并核对交付。

## 降级执行对账（未绑定 runtime）

只有项目未绑定 runtime 时才走本段；项目绑定 runtime 时任务在 runtime 上，按下一节的 `RunAddress` 对账，不用会话内句柄冒充。从当前会话读取真实工具句柄、原始请求与报告位置，用该工具的查询或完成回执对账。降级执行里同步完成的工作直接收取真实结果；只有报告不能证明仍在运行或已结束，缺少活跃证据时保留未知，不新开写者，也不重启暂停范围。interactive takeover 的等待 checkpoint 可以在原 writer 活跃时收取并记录，保持原会话和真实控制入口，不把 HANDOFF 当作进程终态。不构造 `RunAddress`，不调用 `runtime status/result`；没有 task 绑定时也不调用任务接口。随后使用下文共同的报告分流和产物核验。

## 外部 runtime 对账

1. 从进度块读取原 `RunAddress`。CLI 查询使用 `runtime status --input '{"id":"<id>","target":"<target>"}' --json`，结果读取使用同样地址的 `runtime result`。
2. 原 provider 与当前绑定不同且没有可用查询通道时，报告无法对账，不把新绑定的 not found 当成旧运行未启动。
3. starting 或 running 时保留原运行。已核实的 interactive takeover 可从原会话收取等待中的 checkpoint；按实际控制入口与已解析路由处理，不另派 writer，也不把业务 HANDOFF 视为运行终态。unknown、读取失败或启动结果未确认时先读原系统，不派第二个运行。终态结果只在确认实际进程结束后处理。
4. 运行结束时读取真实 `report.json`。进程退出不代表业务完成，没有报告时返回 UNREPORTED，保留诊断事实，不自动重派。
5. 磁盘上的 record 只描述上次写入的事实，不是活句柄的证据：判断存活以目标机树、进程退出码与真实报告为准。
6. 结果被引擎 collect（显式 `collect` 或 heartbeat）真正应用后，引擎自动调用 `runtime release` 交回该 action 的 pane：完成的任务不再占 Tern tab，最后一个 pane 关掉时 tab 消失。release 不改记录与 `report.json`，`runtime status` 仍按树与报告回答；失败只留下残留 pane，不撤销已应用结果。把残留 pane 当成「还在跑」是误判——存活以树、退出码与报告为准。

## 移交与收回：先清点旧回执

接管运行、换 launcher、换执行面、取消后重派之前，先把旧地址的账点清；清点不做完就不产生新写者：

- 原运行状态（starting / running / finished / failed / unknown）与它的真实句柄；
- 已收报告、产物、PR 与当前 head；
- 已发出的 checkpoint、真实答复与批准来源（消息 id、评论链接、会话回执）；
- 未应用的请求、未关闭的阻塞，以及原 writer 是否仍持有控制权。

逐条核对归属：属于本任务的才沿用，不属于的留着不动。控制权默认留在发起父会话；只有用户明确要求才迁移，迁移时把上述清单一起交接，并说明新 owner 从哪一条事实接着做。

## 按报告处理

| 业务结果 | 动作 |
| --- | --- |
| `READY` | 核对本次交付边界内的产物和验证。授权合并的交付需要 `merged`、merge commit、适用的任务状态读回和 `/wrap-up` 清理事实；缺项退回现有 owner 补齐 |
| `HANDOFF` | 保存具体 checkpoint、方案、问题、产物与真实消息/会话链接。按本任务用户明确覆盖 > 当前 `service.run.handoff_policy` > 顶层 `handoff_policy.default` > `direct` 处理（手动跳过 service，`handoff[]` 无关）：direct 已由 owner 经授权通道提交时，协调者只收状态与链接，不重复提问；coordinator 由协调者先消解常规问题、整理真实决定再提交。silent writer 应结束本轮；已核实的 interactive takeover 可在原可见会话等待并由原 writer 继续。详见 [ask.md](ask.md) |
| `BLOCKED` | 记录缺项与已尝试动作，继续其他独立任务 |
| `FAILED`、`ERROR`、`UNREPORTED` | 记录原始失败，按明确授权与项目约定决定是否另派，不自动重试 |
| `CANCELLED` | 核对取消来源，保留已有分支与 PR，不自行恢复 |

`READY` 表示本次完整 workflow 到达约定的最终边界。默认开发交付以合并、适用的任务状态读回与 `/wrap-up` 为准；明确的设计、PR-only 或只读请求按各自约定核对产物。配置了任务提供方且当前任务有真实记录时，才要求外部状态读回。

## 核对交付

代码任务核对实际 PR、当前提交及验证证据。绑定 repository 时用 `repository find/head/checks`；未绑定时使用该 workflow 已授权的原生仓库工具读取真实 PR，没有可用通道就报告验证缺项，不调用未绑定接口或伪造 PR。只读调查或文档审阅按其验收核对报告，不要求无关 PR。

证据判定以 verification 与 CI 为主（复用规则、head 失效与针对性复核边界见 [../references/rules.md](../references/rules.md) #14，未运行项写未验证）。

记录真实产物关联：仅在绑定 task 且存在真实外部任务时由 owner 写入状态并读回（不写 `phase: delivered`）；runtime 任务保留 `RunAddress` 与报告，降级执行保留会话句柄并标明降级。

继续或接管时先确认原 writer 状态与真实答复来源：interactive takeover 在原会话入口继续（不启第二个写者）；silent 终态 HANDOFF 由新 run id 携带原分支、报告与答复接续（[../references/rules.md](../references/rules.md) #16）。

PR 合并、任务状态更新与 `/wrap-up`（含 `teardown-check` / `wt` worktree 清理）由同一个 Task Owner 在交付授权内完成并回执（[../references/rules.md](../references/rules.md) #15），协调者仅在 owner 失败或已结束时补偿并记录原因。发布、部署与回滚按各自明确授权执行。

## 回复

返回任务、实际工具句柄或外部运行地址、报告结论、产物、当前 SHA 与验证。明确区分"已启动""等待答复"和"已交付"。集合请求逐项列出结果与未完成项。

手动会话返回后没有默认回调。再次 `/factory 查看 <任务> 的进度` 时执行本规程；再次 `/factory 继续 <任务>` 时先完成本次对账，再决定是否派发。
