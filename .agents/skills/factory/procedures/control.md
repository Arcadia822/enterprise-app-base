# control：查询与调整已有任务

手动入口执行查询、继续、取消和修改要求时，先读取任务与原运行。已有 service 写者时只提交控制请求，不接管其任务。
协调纪律与暂停/交接语义见 [orchestrate.md](orchestrate.md)；控制请求只改变状态，不替代对账。

## 定位写者

先判断执行路径。已绑定 runtime 时任务一律按原 `RunAddress` 读取 `runtime status/result` 与运行记录；协调者会话与子代理不持有任务句柄。只有项目未绑定 runtime 的降级执行才从当前会话读取真实工具句柄、报告与产物，原生取消也只作用这类已确认属于本任务的句柄，停止后读回，不停止父会话。有真实外部任务且已绑定 task 时再读 `task get`、`runs[]` 和关联 PR；`runs[].service` 表示自动运行来源，不读取退役的 `coordinator.session`。

纯查询只读并回复：按原地址读回原生状态、运行记录、报告与 PR 后回答，不启动、不改写、不向在途 worker 索要进度摘要，也不催问；worker 不回报状态不构成失败。手动运行由当前 `/factory` 会话在原地址对账；已有 service 在途运行则向目标任务提交请求，由原宿主按实际支持的动作处理。需要控制整个服务时读取其真实 `control_task`。
接管或收回运行的 writer 之前，先按 [receive.md](receive.md)「移交与收回」清点旧回执：原运行状态与句柄、报告与产物、已应用请求、未发出的 checkpoint、真实答复与批准来源。清点完成才产生新 writer；控制权默认留在发起父会话。

## 提交与读回

`task request` 输入为 `{key, request:{kind, body?, payload?, request_id?}}`。不要传 `author`，作者来自真实 provider 评论。提交后用 `task requests` 读回。

请求存在只表示 received。应用完成并把请求 ID 写入 `request_ids` 后才表示 applied。格式见 [../references/control-requests.md](../references/control-requests.md)。

## 执行动作

| 意图 | 动作 |
| --- | --- |
| 查看进度 | 按 [receive.md](receive.md) 查询任务、运行和产物，不启动工作；只回答被问到的状态，不追加催促 |
| 继续执行 | 先确认原运行结束，读取报告与新要求，按 [manual.md](manual.md) 接续；暂停范围只在用户明确要求继续时恢复 |
| 修改需求 | 保留原分支和打开的 PR；在途时先记录要求，不另起写者 |
| 停止职责或接单 | 标记停止接单，当前单轮结束，不再认领新任务；与取消 worker 分开。无法关闭外层 loop 时不可声称已关闭，应如实说明已停止接单并提示外层环境 |
| 取消运行 | 显式取消运行中的 worker：原生执行用实际工具取消句柄并读回；外部 runtime 对原 `id` 与 `target` 调用 `runtime cancel`，随后读回真实状态。取消只停 writer，不做收尾 |
| 暂停或调整集合 | 明确实际成员与当前写者，只应用已支持的控制动作，不假定存在全局优先级调度器 |
| 恢复暂停 | 只有用户明确的继续指令；派发前确认原写者已结束或已交接，不因「继续」自动重启其他暂停任务 |

停止服务接单与取消 worker 分离；取消后保留已有分支与 PR。收尾（commit、合并、任务状态更新、worktree 与分支清理）由该任务的 owner 执行：协调者取消的只是 writer，绝不自行拆除 owner 的 worktree、删除它的分支或代改任务状态；只有 owner 已结束或失败时才按授权补偿，并记录原因。任务原生状态如何更新由项目约定决定，不写 `phase: cancelled`，也不向 `state-set` 传未注册的 cancelled 状态。替换运行前必须确认旧运行已终止（取消并读回）或已有可核验交接，并清点旧回执；未终止不启第二个写者。取消或接管后不因「继续」自动换地址：需要接续时按 [dispatch.md](dispatch.md) 用新输入与新序号，未确认旧运行终态前保持原地址。
手动请求的具体答复可以在当前会话收取。需要批准时执行 [ask.md](ask.md)，控制请求本身不代表批准。无法观察到应用时，明确回复“已收到，尚未应用”。
