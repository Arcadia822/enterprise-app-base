# 运行报告

worker 将一次完整 workflow 的结果写入运行目录的 `report.json`，调用者通过 `runtime result` 读取。调用者可以是 service 宿主，也可以是手动 `/factory` 会话。

## 字段

| 字段 | 内容 |
| --- | --- |
| `status` | READY、HANDOFF、BLOCKED、FAILED；provider 也接受 CANCELLED、ERROR |
| `summary` | 结果与范围 |
| `prs` | 真实 PR 链接 |
| `change`、`branch`、`head_sha` | 代码改动与当前提交；代码任务的 `head_sha` 是验证结论对应的提交 |
| `artifacts` | 实际产物路径或链接 |
| `verification` | 按检查点记录的验证证据，见下 |
| `rigor_level` | 本次执行的严谨度等级：`quick` \| `default` \| `careful` |
| `standIns` | 验证中使用的替身/模拟器/mock/脚本化模型清单（无替身时显式记 `[]`） |
| `unproven` | 在所宣称边界内尚未被证明的行为或场景清单（全实证时显式记 `[]`） |
| `inconclusive` | 是否存在未完成、缺失权限、被跳过或超时未决的检查（`true` \| `false` 及缺口说明） |
| `commands` | 可复现的检查命令 |
| `blockers` | 阻塞或失败原因 |
| `handoff` | 需要用户决定的问题、方案与已获得的批准原文/来源 |
| `deviations` | 与本次执行输入的偏差 |
| `permissions` | 本次实际依据的授权，以及因为没有授权而跳过的动作 |
| `unknowns` | 报告未能确认的事实（不要用推测补齐） |

沿用 `report.schema_version: 1`，不新增阶段字段或状态枚举。证据放进已有的可扩展字段：

- `verification` 每项至少写 `command`、`status`、`head_sha`、`scope`、`environment` 与 `verifier`（执行者身份）。`observed` 记录实际输出或结论；没有运行的检查只能写 `not_run` 或未验证。复用既有结论而不重跑时写 `reused: true` 与 `source`（原 run id、报告路径或 URL），不要编造一条新命令。

## 结构化验证契约（Verification Contract）

报告的顶层或 `verification` 条目必须显式落盘 `rigor_level`、`standIns`、`unproven` 与 `inconclusive`，确保调用方无需翻找日志即可看清边界：

- `rigor_level`：按 [workflows.md](workflows.md) 记录本次命中的严谨度（`quick` / `default` / `careful`）。
- `standIns`：列出验证中用到的所有替身（模拟器、stub、mock、脚本化模型等）及其不能覆盖的维度；真机或真实服务全实证时写 `[]`。
- `unproven`：列出在宣称边界内尚未被真实证明的部分；**绝不为了凑通过而清空真实存在的 `unproven` 项**。
- `inconclusive`：任何未运行、缺失访问能力、被跳过、受限时中断或未决的检查，必须记为 `INCONCLUSIVE` 并在顶层/条目注明（含 `attempted` 与 `missingCapability`）。**严禁将替身验证、人工豁免（accepted gap）、抽样属性测试或 `INCONCLUSIVE` 检查记为完全通过（full pass）。**
- 测试证据与高风险不变量表述同步遵守 [testing-rules.md](testing-rules.md) 与 [formal-verification.md](formal-verification.md)。
- `commands` 写可复现的完整命令；`artifacts` 指向真实日志、receipts、截图或批准凭证。
- `handoff` 写问题、选项与决策边界；已有真实批准时附答复原文、来源（消息 id、评论链接或会话回执）与批准人身份。不要用摘要代替原文。
- `deviations` 记录与执行输入的偏差。权限取交集后收紧或从 base 继承的约束也在其中说明。`permissions` 与 `unknowns` 只描述事实，不改变状态枚举。

## 结果解释

`READY` 只在完整 workflow 到达最终边界时成立：代码任务有真实改动、PR 与当前 head 的验证证据；调查任务有证据与报告。原型、API 设计或计划评审等中间检查点完成不是 READY；等待人评审时写 HANDOFF，其余未完成写 BLOCKED 或 FAILED。`READY` 本身不授权合并或发布。

HANDOFF 需要具体方案、问题和待批准内容；BLOCKED 需要缺项与已尝试动作；FAILED 需要原始失败与诊断事实。

运行退出与业务结果分别读取。退出后没有报告时业务状态为 UNREPORTED；仍在运行不能当作失败。unknown 先按原地址对账，不自动重派。

## 证据复用与复核

`runtime result` 返回报告事实，不提供独立验收；调用者核对产物、PR 当前 head 与 receipts。证据复用（`reused: true` + `source`）、不重跑 CI 范围、HANDOFF 接续及条件式合并规则见 [rules.md](rules.md)（#14–#16）与 [../procedures/receive.md](../procedures/receive.md)。未运行过的检查一律写未验证。
