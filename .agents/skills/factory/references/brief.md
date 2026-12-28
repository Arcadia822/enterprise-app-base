# ExecutionInput：完整 workflow 的派发输入

`runtime start --input` 接收完整 JSON。不要包成 `{input: ...}`，不要传旧的 brief 字符串。运行输入与摘要在一次派发内固定，继续工作时在原运行结束后创建下一次输入。

## 两种派发契约

- **整任务**：派发一个完整 workflow 给一个逻辑 owner。先把 [prompt-contracts.md](prompt-contracts.md) §1 的字段写全：`intent`（用户原文，不改写）、`objective`、`non_goals`、`authority` 与 checkpoint、`worktree`、`upstream` 证据、稳定 `return`、以及 blocked 时的处理方式。`context` 再补任务原文、既有分支/PR、上次报告与分诊结论；两者不互相替代。
- **预设节点**：已有运行中的单个 pending action 使用 `<node-contract>`（[prompt-contracts.md](prompt-contracts.md) §2），由 `dispatch` 按 `run`/`node`/`action`/`rev`、pinned head、受限动作与允许的 outcome 组成。预设节点不写整任务契约，也不因角色章程自行重新选路。

两种契约不混用；整任务 owner 仍按本文件组装 `ExecutionInput`，预设节点执行者只返回该节点的一个结果。

## 降级执行的原生工具输入

只有项目**未绑定 runtime** 时才走这里；项目绑定 runtime 时任务一律经 `runtime start` 由 Task Owner 占独立 session/slot 执行，不用本段代替。降级执行使用当前 harness 的真实工具上下文，不经过 `runtime start`，不新增 CLI 对象或伪 provider。传入完整 `workflow` 及依赖闭包、任务原文、`goal`、`scope`、`context`、`acceptance`、`verification`、`params`、`answers`、`standing`、独占输出位置、报告路径与权限边界。涉及项目修改时使用独立检出；只读工作可直接读取已确认的原路径。

外部任务键只在真实存在时附上，否则保留原始自然语言请求。模型沿用当前 harness；workflow 内部角色的模型只按 owner 与 harness 已支持的配置选择，报告实际使用值，不承诺会话内自动换模型。报告路径使用本次已确认的实际位置，不要求 target root 或 `.factory-state/tern/`。不填 `RunAddress`、runtime target、manifest、`operation_key` 或 `execution_digest`；这些只属于下文的外部 runtime 输入。报告必须写明这是降级执行、没有 runtime 运行记录。派发后记录工具实际返回的句柄，按 [receive.md](../procedures/receive.md) 的原生分支收件；需要人决定时按 [ask.md](../procedures/ask.md) 交接。


## 外部 runtime 字段来源

| 字段 | 来源与要求 |
| --- | --- |
| `run` | `{provider, target, id}`，target 是配置中真实存在的执行目标 |
| `operation_key` | 启动前固定的稳定操作键，可用 `runtime.start:<provider>:<target>:<id>`；必须先设置，再计算执行摘要 |
| `task` | 已读取或创建的外部任务键，用于追溯 |
| `execution_digest` | 调用 `scripts/lib/service.ts` 导出的 `computeExecutionDigest` 计算，不手写另一套哈希规则 |
| `service` | 自动派发填 `{name, version}`，来自当前 service plan；手动派发省略，不伪造服务 |
| `goal` | 本次运行结束时应成立的可判断结果 |
| `scope` | 允许修改的仓库、路径与边界 |
| `context` | 任务原文、既有分支与 PR、上次报告，以及本次分诊结论 |
| `acceptance` | 可观察的验收条件数组 |
| `verification` | workflow 在最终边界执行的验证命令数组；原型或设计评审等中间检查点不执行 |
| `params` | workflow 声明的参数，补全其必填项 |
| `answers` | `{question, answer, source}` 数组；首次通常为空，只写真实答复，`source` 保留批准原文所在的真实消息 id、评论链接或会话回执 |
| `workflow` | `workflow resolve` 返回的完整 `WorkflowDefinition`：裸 id、layer、version、`source`（含 `kind`/`root_id`/`path`/`sha256`）、组合后的正文与哈希、`requires`/`forbids`、多根依赖与 `shadowed`；不再有 provider 前缀或 `source_uri` 字符串 |
| `standing` | 本次读取的 standing orders 原文 |
| `output` | `{dir, branch, base}`，目标机上的独占检出与真实工作分支 |
| `report` | `{path, schema_version: 1}`，path 为 target root 下 `.factory-state/tern/<run.id>/report.json` |
| `agent` | `{member, model, model_by_stage, control_version, roles}`，取实际成员、模型、已接入 Agent 版本与角色映射；`model_by_stage` 是可选的「workflow 阶段 → 模型」映射 |
| `stage` | 可选的 workflow 阶段名。本次启动按 `agent.model_by_stage[stage]` 选模型；不限定阶段枚举，不是 task provider 的状态字段，不触发正在运行的会话切换模型 |
| `interactive` | 可选布尔。本次显式值覆盖 runtime 的开发默认值；`true` 要求 `capabilities.runtime` 声明 `interactive_session`。人类接手还需 `human_takeover` 与实际可继续输入的入口证据 |
| `handoff_policy` | 可选 `direct` 或 `coordinator`。派发者按本次任务显式要求、service 覆盖、项目默认、`direct` 的优先级解析后填入；在计算 digest 前固定 |
| `constraints` | `{max_timebox_s, forbidden, env_names}`，正数时间上限、禁止动作与凭据环境变量名 |

`ExecutionInput.service` 只是自动派发的溯源信息，runtime 不根据它启动宿主或计算归属。手动运行保留外部 `task` 与 `run`，不创建同名 service。`service plan` 的 `data.host` 保留宿主 `RunAddress`，`data.worker` 提供 `{target, model, model_by_stage, roles, handoff_policy}`；派发者把 worker 目标、阶段模型映射与有效交接偏好复制到完整输入，再计算摘要。runtime 不在哈希完成后悄悄注入偏好或模型字段。

## 组装检查

1. 读取 workflow 的 `requires`，与 runtime manifest 的 `capabilities.worker` 字符串数组比较。`host`、`worker`、`runtime` 是各自独立的 trait 数组，不是布尔开关；缺能力时报具体差集，不换成别的 workflow 冒充执行。
2. 在明确启动本次运行时按 `agent.model_by_stage[stage]` 选模型；省略 `stage` 或未命中时回落 `agent.model`。service 的配置来源是 `run.model_by_stage`。这不实现同一运行中的自动阶段切换；workflow 内角色模型由 owner/harness 控制，并报告实际使用值。交互与接手按 `capabilities.runtime` 和实际入口核实，未声明所需能力就报告缺项，不静默降级为静默运行。
3. 检查依赖闭包对应的多个安装根与文件哈希：`dependencies.roots[]` 给出这次真正用到的根（`factory`/`global`/`project`），`files[]` 每项带 `root`、相对该根的 `path` 与 `sha256`。目标机必须为每个被文件用到的 root 提供映射（Tern 是 `integrations.tern.install_roots.<id>`），缺一个是 `dependency_override_unverifiable`；不能删除依赖数组或改写 `root` 绕过检查。流程根与安装根是两件事，不按 workflow 所在目录展开依赖。
4. 为所有必填 workflow 参数写入真实值。`scope`、`context`、输出路径与验证条件必须足以让 worker 独立执行。
5. `constraints.forbidden` 合并项目 standing、本次授权、所用 service 的权限限制，以及 workflow 的 `forbids`。手动入口不继承无关 service 的接单或运行配置。
6. 先固定完整对象和 `operation_key`，再计算 digest，随后通过 argv 数组把 `JSON.stringify(execution)` 交给 CLI。CLI 在缺少操作键时会自动补入该字段，而 runtime 将它计入摘要；先算摘要再让 CLI 补键会得到 `digest_mismatch`。参数中的 `$()`、引号与换行仍是数据，不经 shell 插值。

需要本地临时 JSON 文件时，只作单次调用的输入暂存，用后删除。任务状态与运行事实仍分别保存在任务 provider 和 runtime，不建立本地协调数据库。

## 项目 workflow 与接续

- 按裸 id 解析得到的 `WorkflowDefinition` 直接写入 `ExecutionInput.workflow`（含 `body`、`body_sha256`、`params`、`requires`、`forbids`、依赖与 provenance）；有 `base` 时不手工拼接正文或改写哈希。
- 交接策略（`explicit > service.run.handoff_policy > handoff_policy.default > direct`）、证据复用、条件式合并、HANDOFF 接续与交互运行约束见 [rules.md](rules.md) 与 [../procedures/receive.md](../procedures/receive.md)。

## 结果

`runtime start` 成功只说明运行已启动或复用。报告按 [report.md](report.md) 解释，收取步骤见 [../procedures/receive.md](../procedures/receive.md)。
