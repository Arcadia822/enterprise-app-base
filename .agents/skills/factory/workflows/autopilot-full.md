---
id: autopilot-full
title: Autopilot full
when: 普通仓库实现的默认流程，涵盖功能、修复、重构、性能改进和提交到仓库的文档或 skill；按本次授权推进验证、合并与收尾
version: 1.0.0
requires: [subagents]
forbids: []
files: ["references/report.md", "references/continuity.md", "references/workflows.md", "references/testing-rules.md", "references/formal-verification.md", "workflows/opening-a-pr.md", "workflows/babysit.md", "workflows/shipping.md"]
tools: ["git"]
---

# Autopilot full

**同一个 Task Owner 在原运行会话推进实现、当前 head 的验证与评审、获授权后的合并、状态读回和 `/wrap-up`。**

判决覆盖一个补丁，CI 绿覆盖一个 head。全量验证在 code-ready head 上跑一次，只有出现新行为、重设计或大改时才再跑。head 一变，它自己的 CI 必须重新绿。

**调度边界（不可越界）：** 任务集合的发现、依赖排序、派发、启动、唤醒与 owner 生命周期归 Factory 协调者（[../procedures/orchestrate.md](../procedures/orchestrate.md)）。本流程只定义单个 PR 的生命周期与判决契约：不新建编排器、不建第二套任务队列、不自行拉起定时器或看门狗、不因为"看起来该并发"就自行扩员。需要的 owner 由协调者按本流程的生命周期派发。

## 1. 操作者的闸门优先

普通仓库实现交付请求在任务范围内含合并授权，按 [协调规程](../procedures/orchestrate.md) §5 及派发中记录的权限执行。遵守项目 workflow 的闸门、service 权限以及用户明确的 PR-only、design-only 或待审边界；仅要求设计时在设计交付处停止。授权范围内的操作直接推进，无需第二次例行确认。

## 独立上下文与任务内委派

有实质架构设计时，先让独立架构子代理阅读相关代码、原始需求与约束，产出接口、边界、备选方案和风险。独立的设计探索可以并行。Task Owner 综合方案、明确决策和验收，再启动依赖该设计的 coding。单纯机械改动直接实施。

Task Owner 可以把具体 coding 交给子代理。任务简报包含原始意图、已定设计、可写路径、工作区、验收标准及回传产物。独立范围并行，共享写入按依赖顺序交接。Task Owner 检查 diff、接入上游改动并负责最终集成。

有代码改动时，由没写该 diff 的只读 CR 子代理独立审查待交付 revision。给它原始需求、验收、base、head、diff 和测试证据，收取带位置与影响的 findings 或明确 verdict。**注释即决策记录，借口型注释即 defect**：注释只记录代码本身无法表达的设计决策或边界约束；新增重复代码或叙述来历的注释应清理，而用注释替快捷方式/绕过开脱时，真正的缺陷是该快捷方式本身（绝不能只删注释了事）。同时核查 [testing-rules.md](../references/testing-rules.md) 与 [formal-verification.md](../references/formal-verification.md) 六项审查条件。Task Owner 处理有效 findings，改动影响审查范围时复核受影响部分。已有覆盖同一 revision 与范围的独立 CR 结论可以复用。架构产物、实现改动与 CR 都回到 Task Owner，由其继续完成交付。

## 2. 每个 PR 一个 owner，工作要能被替换者接手

Task Owner 在自己的运行会话完成实现并提交本任务改动，按 [opening-a-pr](opening-a-pr.md) 开 PR，在实际产物上证明改动，参照 [babysit](babysit.md) 的检查与评审分诊方法跟进当前 head 的 required checks 与 required review。合并由同一 owner 按本流程第 4、5 条执行；进入合并队列后持续跟进到实际落地或真实阻塞。合并后读回 `merged` 与落地提交 SHA；已绑定任务提供方时按项目约定更新并读回状态，验收与合并完成后才将交付任务标为 Done。然后执行 `/wrap-up`：按项目规则在安全检出同步 base，移除本任务拥有的 worktree，清理本任务拥有且已合并的本地及远程分支，执行 `git fetch --prune`，报告实际回执。保留用户或其他任务的检出、分支及改动。

- 按项目规则早开 Draft；成组完成可审阅改动后推送，由 CI 与 verification 执行机械检查，不为微小编辑反复推送或重复全量验证。
- 只有实际 base 变化影响补丁、检查范围或产生冲突时才更新分支，再让检查覆盖当前代码。
- 新 head 与证据写入报告或台账；仅阻塞、真实决定、交付或有效合同差量才主动通知，不逐提交催问或重复上报。
- 修复轮留在同一个 base 上，除非 trunk 冲突、trunk 把 CI 弄红，或已知的并发改动落在同一批文件——每次 rebase 都会重启 CI。
- 每个已完成的单元在开始下一个之前先落地到分支。

开工按项目规则保留分支与必要决策，记录真实子任务句柄和恢复入口，让接手者能对账。推送后不自行重写历史；当前任务明确允许改基或重写时，才对自己持有的分支使用 `--force-with-lease` 并核对原远端 SHA。发现非本任务写入时保留现场并报告，不覆盖对方工作。

协调者核对回执。显式 PR-only 到请求约定的 PR 和证据为止；确需合并但授权缺失时保留 merge-ready，报告实际缺口。遇到真实人工闸门按派发合同交接，运行失败后按协调规程恢复。

## 3. owner 之间并行在 trunk 上，不叠栈

每个 PR 从 trunk 出，各自独立落地。叠栈是 [autopilot-stack](autopilot-stack.md) 的例外，不在本流程的默认里。

## 4. 全量验证只跑一次（遵循严谨度与测试规则）

按 [workflows.md](../references/workflows.md) 的严谨度等级推进：在 `careful` 严谨度下先让独立只读 CR 清零，再在过审提交上**一次性**运行最终验证与 live proof，不在 CR 修复轮次反复烧高成本验证。

新增或修改任何测试都必须遵守 [testing-rules.md](../references/testing-rules.md)（Intent / Fixture / Failure / Layer / Owner / Gate 六原则）：严禁从被测代码推导期望值、严禁 mock 自证、严禁使用 `retry`/`sleep` 遮盖 flake；提交交付前必须记录 **Break check**（故意破坏生产代码见测试失败再还原）与编辑测试的重复去抖轮次（单测/E2E 连续 10x，集成/设备 3x）。涉及六类全称不变量时遵守 [formal-verification.md](../references/formal-verification.md)。

在最终交付 head 收取 verification 与 CI 结果，复用有效证据。只有新增行为、依赖或环境变化、具体失败或覆盖缺口时才补受影响验证；改基、小修和新 SHA 本身不要求另派 verifier。需要真实 UI 或终端交互时才驱动对应 surface。验证报告须显式填报 [report.md](../references/report.md) 的 `rigor_level`、`standIns`、`unproven` 与 `inconclusive`：未运行、缺失访问、替身、采样或豁免项绝不记为完全通过。

按 [分诊类型](../procedures/triage.md) §4 保留对应证明：功能验证新行为与回归；缺陷记录修复前复现与修复后同路径的结果；重构验证被保留的行为；性能改进记录真实基线、对照命令和结果；仓库文档或 skill 验证内容和相关使用入口。

只把实际执行和可读回的结论当证据；未运行、空跑或范围不符不能记通过。

项目闸门、当前 head 的 required checks 与未解决的 required review 必须满足。非必需检查按证据判断是否影响本次交付；用实际失败、行为回归或文档错误说明阻塞及其与本改动的关系。

机械回归交给 CI：同一 head 上同一范围的绿结果直接复用，不让不同角色各自重跑一遍同样的闸门；只在 head 变化或失败诊断时才重跑受影响部分。

## 5. owner 只合并你验证过、且在落地那个 trunk 上测过的提交

合并授权按第 1 条核对；CI 与 READY 提供验证证据。满足授权和闸门时直接落地。

合并前核对当前 head、base 关联性、verification、CI、required review 和 `mergeable`，解决冲突与未关闭的阻塞。按需转 Ready，使用 forge 支持的方式确保合并的仍是已核验 head。

真要在合并前 fetch trunk，只问一件事：它的变化会不会影响这个补丁。为此给每次 trunk 移动都 rebase 是永远不会结束的。

- 会落地的代码从未被测过（冲突、双方都改过的文件、影响该 PR 跑哪些检查的改动）→ rebase 并等 CI。
- 双方都改过 lockfile：在合并结果上跑一次 frozen install，且该 PR 涉及的包在合并结果上解析结果与 head 一致时，不需要 rebase；install 失败说明 rebase 必须修它。
- trunk 改了这个补丁的调用方或它依赖的东西（被调代码、依赖版本）→ 在合并结果上跑该补丁的检查，通过才合。
- 其余情况直接合，不为了仪式 rebase。

合并不产生 merge commit：提交能独立讲清时用 rebase 合并，只有临时、杂乱的提交历史才 squash。合并后按第 2 条的收尾链读回 merged 事实与任务系统状态、完成清理，不只报「已合并」。

## 6. 根层职责

放松闸门的动作（调高预算、加 allowlist 条目）需要 verifier 的证明，再加你的当次副签，因为 owner 天然想让它变绿。授权覆盖审批时，这个副签就是审批，owner 的记录要指向它以便复核。被禁用或软失败的检查一律要恢复，因为它在保护所有情形。forge 自己强制的审批永远不能给也不能绕，副签不覆盖它。

由外部真实事件触发接续，每轮只读新增回执和有效状态变化。状态查询不向 owner 发催问。只有已证实卡住或失败才恢复；先核对旧运行、控制权与收件地址，活跃或 unknown 时不另启写者，不凭暂时没有推送就换人。流程、范围或权限变化才重读相关合同。

## 7. 操作者叫停就立刻停

停令以零写入指令下达到每个 owner。各自报告当前站位，保留自己的任务直到被释放。

## 报告

给操作者一份对齐视图：每个 PR 的状态与判决、已合并的内容、副签及其理由、仍在等操作者的闸门、被搁置的后续项，附 PR 与台账链接。合并授权范围外的条目只在报告里出现，不产生动作。
