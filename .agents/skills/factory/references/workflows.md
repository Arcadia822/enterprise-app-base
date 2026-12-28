# Workflow：裸 id、三层目录与依赖

workflow 是一次完整执行的方法。它不再是 provider 提供的对象：正常引用只用**裸 id**，按项目 > 全局 > 内置三层目录合并，由 Factory 解析后交给 worker。service 与手动入口共用这条派发路径。任务类型到 id 的映射见 [../procedures/triage.md](../procedures/triage.md) §4，选择顺序见 [../procedures/orchestrate.md](../procedures/orchestrate.md) §9。

## 与业务阶段的关系

人类业务视图按 design → develop → verify → release → operate 五阶段循环，见 [program-orchestration 设计](../../../docs/design/program-orchestration.md)。阶段不是 workflow 的分类核心：任何阶段的工作都以完整 workflow 派发，一份 workflow 就是一次完整执行。review、合并等小步骤由 workflow 正文与项目 conventions 组装，不是核心默认。

阶段先后与每个检查点何时向人确认由 workflow 正文定义。项目可以写自己的阶段时序，但那是该项目在命中条件时的可选 workflow，不是全局或整批任务的默认；即使在同一项目内，不同任务也各自选择匹配的完整 workflow。例如 FactoryIO 的可见 UI 任务选择 UI Lab 项目 workflow 时才先交付原型与 API 设计供人评审，再开发到 PR，最后统一验证；纯 API、权限、后端、CI、文档或 skill 任务仍走内置流程。核心不新增阶段字段或枚举。

## 三层目录与合并

| 层 | 位置 | 说明 |
| --- | --- | --- |
| 内置 `builtin` | `<factory skill>/workflows/<id>.md` | 随 skill 安装；22 份流程正文的唯一正本 |
| 全局 `global` | `$FACTORY_HOME/.factory/workflows/<id>.md`（默认 `~/.factory`） | 本机跨项目定义 |
| 项目 `project` | `<repo>/.factory/workflows/<id>.md` | 项目自有定义，可覆盖同名内置流程 |

- 按 id 合并，优先级 项目 > 全局 > 内置；返回项保留命中层的 `source`，被覆盖的同名定义出现在 `shadowed` 里，不隐藏。
- `workflow list --json` 输出合并后的行（`id`、`layer`、`title`、`when`、`version`、`source`、`shadowed`）。没有 `--provider` 选择器；出现 provider 前缀的引用就是错配置。
- `workflow resolve --input '{"id":"<id>"}' --json` 返回 `WorkflowDefinition`，`ExecutionInput.workflow` 直接放这个对象，不再做二次换算。
- 只发现目录里的直接文件，不递归；id 匹配 `^[a-z0-9][a-z0-9-]*$`，拒绝绝对路径、`..` 与逃出该层的符号链接。

## frontmatter

```yaml
---
id: feature                  # 必须等于文件名
title: Feature
when: 开发新功能、扩展能力或改变既有行为
version: 1.0.0
base: investigation          # 可选，裸 id
requires: [subagents]        # 可选，只用 runtime 声明的 worker 能力
forbids: [deploy]            # 可选，动作名，出现时需当前任务授权覆盖
files: [references/spine.md] # 可选，依赖文件，相对各自安装根
tools: []                    # 可选，工具名数组；runtime 不代验版本
---
```

- `id`、`title`、`when`、`version` 必填；`requires`、`forbids`、`files`、`tools` 是 inline 字符串数组，空的写 `[]`。
- `requires` 只收 `subagents`、`role_models`、`ui_control`；出现别的词就是能力不支持，runtime 在启动前报 `workflow_capability_unsupported`。
- `forbids` 是动作名（`merge`、`deploy`、`publish` 等）。它不是永久禁令，而是"本次任务必须明确授权覆盖才能做"；没有覆盖就按禁止处理。
- 正文必须是可直接执行的方法；链接用仓库真实相对路径，不写"去读某个外部 provider 的全文"。
- 未知键、非字符串、损坏的 YAML 或未闭合块都是 `invalid_workflow`，清单里该项以错误呈现，不静默跳过。

## 版本与 provenance

每个定义带 `version`（`<kind>@<semver>`，来自命中的文件）、`source`（`{kind, root_id, path, sha256}`）与 `body_sha256`。覆盖发生时，被覆盖层的 `kind`、`root_id`、`path`、`sha256` 保留在 `shadowed`。这三项构成 provenance：派发记录用它们说明"执行的是哪一层、哪份内容"。

## base 继承

- `base` 写裸 id，按同一查找顺序解析（排除自身）；也可以显式钉层。指向自身或形成环时拒绝（`workflow_cycle`），声明了但解析不到时报 `workflow_base_missing`。
- 组合后 `requires`、`forbids`、`tools` 与依赖闭包取并集：权限只能收紧，wrapper 不能放宽 base 的禁止项；正文以 wrapper 为主，base 补它负责的方法，不从 base 的第一个标题重新开始整套流程。
- `body_sha256` 覆盖组合后的完整正文；`base` 或 wrapper 任一变化都会得到新哈希。
- 项目 workflow 不嵌入另一个项目 workflow 的同名递归；需要复用项目内的东西时把方法写进正文或依赖文件，不靠 `base` 绕层。

## 依赖与安装根

`dependencies` 记录这次执行真正用到的多个安装根，不是"workflow 所在目录展开"：

```jsonc
{
  "roots": [
    { "id": "factory", "kind": "factory", "path": "<本机 factory skill 根>" },
    { "id": "project", "kind": "project", "path": "<项目检出根>" }
  ],
  "files": [
    { "root": "factory", "path": "references/spine.md", "sha256": "…" },
    { "root": "project", "path": ".factory/workflows/notes.md", "sha256": "…" }
  ],
  "tools": []
}
```

- root id 只有 `factory`、`global`、`project`；`files[].path` 相对该 root，禁止绝对路径与 `..`。声明写作 `references/x.md`（默认 `factory`）、`global:workflows/x.md`、`project:.factory/x.md`。
- 目标机路径由 runtime 配置提供（Tern 是 `integrations.tern.install_roots.<id>`）。缺任一被用到的 root 映射就是 `dependency_override_unverifiable`，文件缺失或哈希不符是 `dependency_mismatch`。
- 流程根与 skill 安装根分开：workflow 文件位于各层 workflows 目录，`files` 却可能来自 factory skill 根或项目根；不要把依赖按 workflow 所在目录统一展开。
- 不能为了启动删掉依赖数组或改写 `root` 绕过校验。`tools` 只声明需求，版本由派发方核对，runtime 不做远端工具探测。

## 派发检查

保留 resolve 返回的 `body`、`body_sha256`、`version`、`requires`、`forbids`、依赖闭包与 provenance。把 `requires` 与 runtime 的 worker 能力比较，缺能力就报缺项；`forbids` 与本次授权取交集，没有覆盖的动作不执行。项目层已按 id 覆盖，不能在本层再手工拼接正文或改写哈希。

workflow 只能收紧本次授权，不能扩大禁止动作或延长调用者给定的时间范围。`ExecutionInput` 见 [brief.md](brief.md)；验证证据复用、人审批准来源、HANDOFF 接续、条件式合并与 `/wrap-up` 闭环遵循 [rules.md](rules.md) 及 [../procedures/receive.md](../procedures/receive.md)。

- 只读 `investigation` 产出带证据报告，不开无关 PR。
- `READY` 只在完整 workflow 到达最终边界时成立，中间检查点完成不是 `READY`。

## 严谨度等级（Rigor levels）

每次 workflow 派发按任务风险与用户/项目要求确定严谨度等级，并在报告的 `rigor_level` 字段落盘（见 [report.md](report.md)）：

| 等级 | 适用范围 | 代码评审与验证门禁 |
| --- | --- | --- |
| `quick` | 低风险、范围单一、结果直观可逆的小改动（如纯文案、局部显式修正） | 执行最小必要检查并核对结果即可，不强加额外长链路 |
| `default` | 常规功能开发、缺陷修复、重构（未显式声明其他等级时的默认值） | 按对应 workflow 执行检查、独立代码评审与同表面验证 |
| `careful` | 高风险改动（权限、状态机、账务、并发、数据迁移、多模块协调或显式指定 Careful） | 强制执行**两阶段 Careful 门禁**：先过独立代码评审，再一次性跑昂贵最终实证 |

### 两阶段 Careful 规则（Two-Stage Careful Gate）

在 `careful` 模式下，**代码评审（CR）先清零，再运行昂贵的最终 live proof**：

1. **阶段一（实现与独立 CR，不跑昂贵 live proof）**：
   - 实现与修改阶段只跑快速聚焦检查（focused checks），把改动提交到工作分支。
   - 提交后**先由独立只读 Code Reviewer**（以及涉及不变量时的 Formal Verifier）审查差异、测试有效性（[testing-rules.md](testing-rules.md)）、注释决策性与不变量；在 CR 给出 `clear` / `pass` 前，**不推送远端、不开最终合并门，也不反复重跑高成本端到端/真机/实网 live proof**。
   - 评审发现问题后在本地提交修复，仅重跑受影响的聚焦检查并交回复审。
2. **阶段二（CR 清零后一次性跑最终实证）**：
   - 当 CR 对当前待交付提交通过后，才在该已过审提交上**一次性**运行完整的最终验证与 live proof（含新增/编辑测试的 Break check 与 `10x` / `3x` 重复去抖轮次，见 [testing-rules.md](testing-rules.md)），记录真实证据并交独立 Verifier 核对后，再推送、开 PR 或进入合并门。
   - 若实证后仅追加不影响验证场景的纯文档/注释/措辞提交，经评审确认未触及任何场景后可保留既有 proof；若新增或修改了代码，仅重审该差异并重跑受其影响的场景。
   - 若任务在执行中途从 `quick`/`default` 升格为 `careful`，必须补全当前提交上的独立 CR 与完整结构化验证记录（`rigor_level`、`standIns`、`unproven`、`inconclusive`），不复用未覆盖当前提交的旧结论。
