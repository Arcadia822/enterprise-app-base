# 控制请求

`task request` 保存真实任务评论，`task requests` 读回请求、真实作者与应用记录。adapter 不执行派发、取消、暂停或改需求。

## 提交形态

输入为 `{key, request:{kind, body?, payload?, request_id?}}`。`key` 是承载评论的真实任务键，`kind` 是动作名，`body` 保留用户要求原文，`payload` 保存动作数据。

| 场景 | 承载任务 |
| --- | --- |
| 调整单个 issue | 该 issue |
| 停止 service 或更新其配置 | 配置中的真实 `control_task` |
| 控制任务集合 | 根据当前写者与项目约定，明确控制任务和真实成员范围 |

不再使用退役的 `coordinator.task_key` 或 `coordinator.session` 寻址。不要传 `author`，无论顶层还是 request 内部都不接受伪造作者。

请求 ID 可以显式指定。省略时 provider 按内容派生；同内容重放得到同一个 ID，不代表动作已被执行。

## 读回形态

`requests[]` 包含 `request_id`、`kind`、`body`、`actions`、`target`、真实评论信息、作者与应用状态。输入 payload 规整到 actions，body 保存为正文。`handoffs[]`、`human_comments[]` 与 `ambiguity[]` 分别返回交接、普通评论及不能确定的记录。

评论存在表示 received。该请求 ID 出现在进度块 `request_ids` 中表示调用者已记账，才可报告 applied。收到但尚未处理的请求不能称为执行完成。

读取失败或结果未知时先核对原系统，不盲目重复写。JSON 损坏、身份不符或多个未决交接分别报告，不猜测用户意图。

## 写者与身份

任务的当前入口会话应用请求。手动任务由 `/factory` 调用者处理，自动任务由所属 service 宿主处理。不能因为在本机提交就额外启动一个写者。

作者必须与项目真实成员身份匹配。请求内容不能赋予自己身份，也不构成合并、发布或计划批准。批准需要真实的具体肯定答复，见 [../procedures/ask.md](../procedures/ask.md)。

## 动作边界

| 动作 | 含义 |
| --- | --- |
| `status` | 读取并回复事实，不派发 |
| `requirement` | 保存新要求，接续打开的 PR 与原运行上下文 |
| `cancel` | 当前写者核对原地址后停止对应运行，不删除分支或 PR |
| `resume` | 原运行结束后，按真实事实与授权决定是否接续 |
| `stop` | service 宿主处理停止请求 |
| `include` | 可以存储，但当前 service owner 和 claimable 未接入，不承诺强制接单 |

pause、prioritize 与集合动作的业务效果取决于当前宿主规程。CLI 有存储能力不表示存在一个通用优先级调度器。处理记录只保存在任务 provider，不创建本地控制数据库。

手动请求的查询与继续也可直接进入 [../procedures/manual.md](../procedures/manual.md)。读回结果、实际应用与后续派发分别记录，不用一个“成功”掩盖未完成项。
