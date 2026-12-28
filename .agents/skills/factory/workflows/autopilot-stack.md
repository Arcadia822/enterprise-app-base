---
id: autopilot-stack
title: Autopilot stack
when: 一批 PR 已获执行授权但用户要自己落地，且其中确有 PR 建立在前一个 PR 之上、需要按栈推进到各自 verified 时
version: 1.0.0
requires: []
forbids: ["merge"]
files: ["references/report.md", "references/continuity.md", "workflows/autopilot-full.md", "workflows/opening-a-pr.md", "workflows/babysit.md", "workflows/shipping.md"]
tools: ["git"]
---

# Autopilot stack

按 [autopilot-full](autopilot-full.md) 执行，但不合并。本流程只到 verified，落地由用户决定。

## 1. 用"停在 verified"替换它的第 5 条

每个 PR 在当前 head 上 verified 且绿即停，然后把 PR 交给操作者。交接之后，没有操作者的许可谁都不再 push。每轮审计的提示里都要点名本文件，让每一轮都看见"不合并"这条规则，而不是靠记忆。

不合并是硬约束，不是默认值：条件式合并授权也只在下游 [shipping](shipping.md) 或 [autopilot-full](autopilot-full.md) 里生效，不能从本流程借道执行。

## 2. 只有真的建立在另一个 PR 上时才叠栈

这是 autopilot-full 第 3 条唯一允许的例外。判断标准是代码依赖：被叠的 PR 如果 solo 落不了地（缺下层代码就编译不过或行为不成立），才把 base 设成下层分支；否则仍从 trunk 出。

- 栈根的 base 是 trunk，其他 PR 的 base 是各自父 PR 的分支。
- 叠栈时替换 autopilot-full 第 2 条的"rebase 到 trunk"：每个 PR rebase 到它父 PR 的分支。
- 下层 PR 出现新 head 时，上面的 PR 要 restack；restack 后 `git patch-id` 未变的 PR 保留原判决，变了的按 autopilot-full 第 4 条重新验证。
- 每层的生命周期、台账、卡住探测与替换规则与 autopilot-full 相同；调度、派发与唤醒仍归 Factory 协调者，本流程不新建编排器，也不自行安装定时器。

## 3. 交接要够用

交接给操作者时逐层列出：PR、base、head SHA、判决与出具人、CI 状态、patch-id 是否与判决时一致、以及按什么顺序落地。操作者需要重新验证时，指出现有证据的覆盖范围，避免重跑同一 head 上已通过的检查。

## 报告

逐层列出每个 PR 的判决与当前 head，替代 autopilot-full 报告里"已合并"那一栏；并说明哪些层是独立分支、哪些是叠栈、以及 Restack 后沿用判决的依据。
