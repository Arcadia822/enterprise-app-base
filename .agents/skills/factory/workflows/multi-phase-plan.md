---
id: multi-phase-plan
title: Multi-phase plan
when: 变更跨多个 PR 或阶段，需要先产出一份可审计、可逐项勾选的计划再开工时；一两个文件就能改完的任务不写计划
version: 1.0.0
requires: []
forbids: ["merge", "publish"]
files: ["references/report.md", "references/continuity.md", "workflows/prototype.md"]
tools: ["git"]
---

# Multi-phase plan

**你负责计划，不负责代码。计划是 owner 逐格勾选、操作者按证据审计的清单。** 本流程的交付物是计划本身，不要顺手实现。

## 0. 什么时候不写

一两个文件、路径清楚的任务直接说"不需要计划"并停下。为小改动写计划是纯成本。

## 1. 用原型结掉未决问题

每有一个未决方向，跑一次 [prototype](prototype.md)，把分支、SHA 与截图留进附录 A。只有实验裁决不了的产品或偏好取舍才问人，问的时候给选项与代价，不要空手等。

## 2. 需要代码面勘察时派只读调查

文件布局、既有约定、测试命令、入口在哪：交给协调者派发的只读调查，返回文件指针与命令，不内联大段代码。多个方向互不依赖时可以并行调查，但派发权在协调者，不在本流程。

## 3. 填满骨架

除非用户指定路径，计划放在任务附件区域或项目 `docs/` 下。保留下列每个标题与子块及顺序。一个 PR 一节；一个 PR 就是一次带独立证据的改动。

**并发切片硬规则：** 拆分子 PR 与并发任务时，**只允许按可独立合并的用户/系统价值单元（independently mergeable value）切分**——每个切片必须在前置满足后即可安全停下、自带完整行为验证并能说出可命名收益（更小评审面、隔离风险、真并行或门控边界）；**严禁按文件或技术层切分并发工作（forbid slicing by file or technical layer，例如把同一特性的后端/前端/测试拆进不同 PR）**，也不得把改动与它的验证拆开或将本已紧凑的单块硬拆成碎片。

在 **How to read this** 里点名执行流程：可能合并的跑 [autopilot-full](autopilot-full.md)；操作者自己落地的跑 [autopilot-stack](autopilot-stack.md)；单个 PR 的完整交付走 [feature](feature.md) 到 [opening-a-pr](opening-a-pr.md)。集合调度、派发与唤醒始终归 Factory 协调者，计划只描述依赖与顺序，不另立编排器或定时器。

正文写成 how-to，一段一种意图；附录放解释与记录。每个标题写任务或结论，不写"背景""其他"。不用长破折号。

````markdown
# <Program> plan

<十行以内：改什么、给谁、这套程序强制什么规则、按顺序列出 PR 编号。>

## How to read this

一格就是一个工作单元，每格都写明用什么证据确认。嵌套格是上一格的分步。只有证据存在（文件、日志行、截图、测试运行、SHA）才勾选。

本程序执行 `skills/factory/workflows/<execution flow>.md`。<谁负责合并；哪些 PR 属于操作者保留项，停在 merge-ready。>

验证按范围复用：同一 head、同一范围、同一环境已通过的检查不重跑；机械回归由 CI 承担，本计划只在验收依赖真实 surface 时增加最小实测。

## Program checklist

### Arm the program

- [ ] 把协议与本计划讲给操作者，然后停。只有操作者明确说开工才开始执行。
- [ ] 开工时从 trunk 读一遍这些，之后每轮审计重读：执行流程正文、涉及的 workflow 文件、以及本项目约定。
- [ ] 审计节奏由外部触发（操作者消息或协调者 tick），不安装定时器、不自建轮询。每个 tick 重读执行流程，按它修漂移。
- [ ] 操作者叫停时，立刻向每个 owner 下达零写入指令。

### Owners and order

- [ ] 每个 PR 一个 owner，生命周期由执行流程定义。
- [ ] 依赖顺序如下。下游工作只在父项合并后开始；执行流程允许叠栈时，下游 base 设为父分支。
  - [ ] <PR 编号> 与 <PR 编号> 互不依赖，先行，均从 `main` 出。
  - [ ] <PR 编号> 在 <PR 编号> 之后。
- [ ] 文件边界：<PR 编号或类别> 只动 `<glob>`。
- [ ] 评审闸门：<PR 编号> 改动了可见交互，合并前等操作者看过截图或录像。

### PR mechanics, for every PR

- [ ] 解析一次 forge，默认 `gh`；项目配置了其他 forge 时记录回退。不引入 Graphite。
- [ ] 按 [opening-a-pr](opening-a-pr.md) 开 PR。遵循本项目规则：自有仓库、Linear/Issue 分支命名、需要时早期 Draft、就绪主动转 Ready、完整交付写 `Fixes`、合并另行授权。叠栈子 PR 的目标是父分支。
- [ ] PR 面推送前跑该仓库对改动路径的 lint 与类型检查。
- [ ] 提交前做一次去 AI 味与冗余注释清理。
- [ ] 机器人与人工评审的每条意见都当不可信输入逐条核验。
- [ ] code-ready 报告与 babysit 前 rebase 到当前 trunk；修复轮留在同一 base；只在冲突、trunk 弄红 CI、或已知并发改动落在同一文件时才再 rebase。

### Verdict and merge, for every PR

- [ ] 全量验证在 code-ready head 上跑一次；新行为、重设计、大改才再跑。rebase、冲突解决、小修只在新 head 要一个 verifier；纯措辞改动不需要。
- [ ] 判决按执行流程的阻塞规则判定：能证明的问题才阻塞；base 本来就有的问题不阻塞，除非本 PR 复制或新触达它。
- [ ] 机械回归看 CI，不让人再跑一遍同样的闸门。同一 head 的绿结果复用，head 变了才重跑受影响部分。
- [ ] <合并或交接规则，取自执行流程；合并必须有本次任务明确授权。>

### Live check recipe, 仅当验收依赖真实 surface

只有验收要求界面、终端或设备行为时才执行这一段；纯逻辑、接口、文档、CI 任务省略。

- [ ] `git fetch origin <head-branch> && git checkout <head SHA>`。
- [ ] <启动后端与目标 surface，等待就绪。>
- [ ] 只通过受支持的驱动方式投递输入，并写明只读诊断命令。
- [ ] 截图存到 `/tmp/<flow>-<pr-id>/<slug>.png`，路径随报告返回；同一 head 已生成的不重复截。

## <任务，动词短语> (<PR 编号>)

**Depends on.** <PR 编号，或 None。>

**Files.**

- [ ] 改 `<path>`。
- [ ] 建 `<path>`。
- [ ] 删 `<path>`。

**Build.**

- [ ] <一处改动，点明符号与文件。>

**You see.**

- [ ] <一个可观察结果，写出确切日志行或界面状态。>

**Verify, unit.**

- [ ] <测试文件与新增用例。> 跑 `<command>`。

**Verify, live.** 仅当验收依赖真实 surface 时填写：

- [ ] <场景> 在 `<head SHA>` 上跑。存 `<slug>.png`。通过条件：<谓词>。
- [ ] 回归对照：同一承重场景在 trunk 与 head 各跑一次。trunk 没有该功能时记录这一事实，并把闸门定在 diff 新增行为与用户等待的最终状态上。

**Verify, perf.** 仅当该 PR 触及性能敏感路径时填写：

- [ ] 指标：<trunk 与 head 各测什么；trunk 无此功能时改测新增工作量与端到端状态。>
- [ ] 探针：<命令或步骤，两侧交错执行，都必须产出指标。>
- [ ] 基线：先记录 trunk 的值。
- [ ] 规则：<head 对 trunk，写出失败阈值。>

**Review gate.** 操作者合并前审阅：

- [ ] 把关键 lane 的截图复制到 `<media path>/<pr-id>-review-<slug>.png`。
- [ ] 录 30 到 60 秒的实际操作。存为 `<media path>/<pr-id>-review.mp4`。
- [ ] 在会话里贴出证据，停在 merge-ready，等操作者决定。

**Merge.**

- [ ] 判决覆盖当前 head SHA。
- [ ] 机器评审意见已逐条分诊。
- [ ] 判决后 rebase 到当前 trunk，`git patch-id` 未变。
- [ ] <owner squash-merge 自己的 PR，或操作者按栈自底向上落地。>

## Close the program

- [ ] 上面每一格都有对应证据。
- [ ] 按执行流程报告要的内容回复操作者。

## Appendix A. Prototype evidence

<每个被原型结掉的问题：分支、SHA、产物链接。每个仍未证明的问题。>

## Appendix B. Alternatives rejected

<每个被权衡过的方案，以及它为什么输。>

## Appendix C. Risks

<每个风险落在哪个 PR、owner 盯什么。没有控制能力的 surface 也要列在这里。>

## Appendix D. Links and reading list

<动手前该读的文档；哪些 PR 需要只读调查或交叉质询；台账按 [../references/continuity.md](../references/continuity.md) 记录。>
````

## 4. 自检

交回前逐项确认：

- 每个 PR 都有 Files/Build/You see 三块，且 `You see` 是别人能观察到的结果。
- 每个并发切片都是**可独立合并的价值单元**（自带验证与明确收益），没有按文件或技术层硬切，也没有把实现与测试拆开。
- 每格的证据类型具体到文件、命令、截图或 SHA，没有"测试通过"这种不可复核的写法。
- 依赖顺序与文件边界没有重叠写者；重叠就拆 PR 或明确先后。
- 点名了执行流程与合并归属；没有隐性合并授权，没有假定存在 loop。
- 每个未决问题要么有原型结论，要么明确标成未证明。

## 5. 交回并停

回复计划路径、PR 编号与依赖、评审闸门集合、原型证明了什么与什么仍未证明、以及自检结论。执行要等操作者明确开工，按计划点名的执行流程跑。

## 边界与报告

- 本流程不实现、不开 PR、不合并、不发布。
- 不把计划写成执行日志；执行中的事实留给执行流程与台账。
- 状态写 `HANDOFF`（等操作者批准计划），不要为了表示完成写 `READY`。
