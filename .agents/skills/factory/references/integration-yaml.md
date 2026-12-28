# integration 清单与适配器协议

一个 integration 是一项目能力的提供方。核心只有几个抽象（task、repository、runtime、channel、compute）与一组已注册动词；provider 名只出现在 `integration.yaml`、`factory.yaml` 的绑定值与 integration 自己的文档里。**workflow 不是 integration 抽象**：它是 core 对象，由内置 / 全局 / 项目三层目录按裸 id 解析，integration 不提供、也不绑定 workflow。

## 包内目录

```text
integrations/<name>/
  integration.yaml     # 清单：提供哪些动词、入口文件在哪、怎么 check
  entrypoint 文件       # 由 Bun 运行；stdout 只写一条 JSON 结果，stderr 写诊断
```

## `integration.yaml`

```yaml
name: <provider 名>                    # 必须与目录名一致，也是 factory.yaml 里的绑定值
provides:                              # 抽象 -> 该 provider 负责的动词数组
  task: [get, list, create, correlate, ready, states, state-set, progress-get, progress-set, handoff-get, handoff-record, request, requests]
entrypoint: <相对路径>                  # 相对本 integration 目录
check: check                           # 可选，默认 check；doctor 用它探活
requires:
  bins: [<可执行名>]                    # 可选
```

- `provides` 的键是对象名，值是动词名数组。一个 integration 可以提供多个对象的动词。
- **一个动词只能有一个提供方。** 同一动词绑定到两个 integration 时配置即错误。
- `entrypoint` 与 `check` 的路径必须解析后仍在本 integration 目录内；越界的路径直接判为配置错误。
- 包的 `integrations/` 是内置提供方；项目可用 `integration_dirs` 显式追加自定义目录，路径解析与限制规则相同。
- 引用，不复制：provider 的具体操作方法写它自己的文档或它引用的外部 skill，核心文档不复述。

workflow 相关字段不出现在 `provides` 里，也不需要 `provider` 绑定；`capabilities.worker` 仍声明 worker 能承载的能力，workflow 的 `requires` 与它求差。

## runtime 能力声明

`provides` 声明可调用动词；`capabilities` 声明这些调用可承载的能力。后者是「桶名 → trait 字符串数组」，不能用布尔值代替数组。约定的三个桶分别用于宿主、workflow worker 与 runtime 承载；未知桶名可保留，不因此推导新 adapter 已实现。

```yaml
capabilities:
  host: [native_loop]
  worker: [subagents, role_models, ui_control]
  runtime: [interactive_session, human_takeover, remote_execution]
```

示例只说明 schema，各 provider 仅列出自己真实支持的 traits。`host` 用于宿主循环能力判断，`worker` 与 workflow 的能力要求求差，`runtime` 供 setup 与派发选择承载方式：

| runtime trait | setup 与派发含义 |
| --- | --- |
| `remote_execution` | 可询问是否使用远端资源，并选择真实存在的目标；不证明目标在线或已获授权 |
| `interactive_session` | 可询问静默运行还是交互会话；运行输入的 `interactive: true` 需具备此能力 |
| `human_takeover` | 可提供人类接手选项；仍须核实会话位置、实际状态和可继续输入的入口 |
| `human_channel`（`host` 桶） | 宿主自带持久的原生人机通道：上岗时沿用宿主通道，不另绑 IM；缺省表示当前宿主没有，`onboarding inspect` 的 `human_channel.recommendation` 才建议发现 AMG `bot_channel` |

setup 读取所选候选的 manifest 后按 traits 提问；未绑定候选的声明不等于已启用。`onboarding inspect` 的 `runtime_candidates` 保留已安装 runtime 候选的声明与已有配置；绑定后的 `runtime_traits`、`runtime_targets`、`runtime_options` 是配置事实，不是 live 证明。未提供的能力要报具体缺项，不能从工具检测结果推导出不存在的 provider 或伪造能力。

## 调用协议

CLI 每次调用一个动词，把请求作为 JSON 传给 `entrypoint`。

```jsonc
// AdapterRequest
{
  "protocol": 1,
  "object": "task",              // 对象名
  "verb": "create",              // 动词名
  "input": { },                  // 用户给的参数，键名以该动词的 --help 为准
  "dry_run": false,              // --dry-run 时 true
  "project": "<仓库路径>",
  "config": { },                 // factory.integrations[<provider 名>]，非 secret
  "factory": { }                 // 完整非 secret 配置
}
```

```jsonc
// AdapterResponse
{"ok": true,  "data": { }}
{"ok": false, "error": {"code": "…", "message": "…", "outcome": "none"}}
```

- stdout **只有一条** JSON 结果。诊断、日志、进度一律写 stderr。
- `outcome` 省略视为 `none`（确定没有副作用）；`unknown` 表示副作用可能已发生。
- secret 只从 env 引用，配置里不放密钥；`config` 与 `factory` 都按此约定构造。

## 调用规则

1. **只有三者交集可调用**：CLI 已注册动词 × 绑定 provider 的 `provides` × 该 provider 的 `entrypoint`。**未知动词立即失败**，不落到别的 provider。
2. **不支持的操作不得假成功。** 没有 provider 提供某动词时，CLI 报错并说明缺哪项能力；不允许返回空成功或静默降级。
3. **每个 adapter 只执行一次。** 超时或 stdout 不可解析时，结果按 `unknown` 处理，**禁止自动重试**；由 Agent 重读 provider 事实对账（[procedures/receive.md](../procedures/receive.md)）。
4. **`--dry-run` 不得修改文件或 provider 侧对象。** 允许做只读查验（如列出将要创建的对象）。
5. 写操作要幂等：同一输入重复调用不产生重复对象（例如重复的关联 ref、重复的 ask 消息）。
6. `check` 不作为用户命令暴露。`doctor` 按绑定的 provider 逐个调用 `object: "integration"`, `verb: "check"`。
7. **纯配置通过不等于 live 就绪。** `doctor` 报告必须把 static 与 live 分开，并显式给出 `blocked` 与 `ready`：只读查验得出的结论不能写成 live 就绪。
