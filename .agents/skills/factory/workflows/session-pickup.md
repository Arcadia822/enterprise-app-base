---
id: session-pickup
title: Session pickup
when: 需要接续另一个会话或上一次运行留下的在途工作（同一任务、分支或 PR），先认清已到哪一步再继续时
version: 1.0.0
requires: []
forbids: ["merge", "publish"]
files: ["references/report.md", "references/continuity.md"]
tools: ["git"]
---

# Session pickup

**你负责接手点。先读既有轨迹，不要重做。**

## 1. 找到轨迹

按场景区分两类接手：

- **任务 / Task Owner 接手**：按可信度排序读取本次运行报告（`report.json`）、已推送分支与 PR、任务的原生状态与进度块、当前工作区内的会话记录（只看本次工作区，不跨项目目录扫别人的会话；长记录交子代理提炼，主线程只留时间线与结论）。
- **持久角色会话接手（`luna` / `hornet` / `watcher`）**：
  1. 先执行 `onboarding enroll --identity <role> --json` → `onboarding bootstrap --identity <role> --asset <charter> --json` → `onboarding reconcile --identity <role> --apply --json`。
  2. 逐项核对启动包与对账结果：`orders`（`.factory/standing-orders.md` 基线 + `.factory-state/local-orders.md` 运行期本地覆盖与 `conflicts`，本地覆盖优先）、`watchers_health`、`reconcile_preview.unmanaged`（未纳管 Inbox / 订阅 / 定时器漂移）、活跃 `amg_tasks` / `runs.in_flight` 以及 `journal` 增量。
  3. 对持有飞书等人机通道的 Luna，必须按时间戳回扫 `last_replied_event_at` 之后的近期入站事件，**切勿仅凭 `unread_count == 0` 判定没有漏读消息**。

## 2. 重建运行状态

分支与工作树、已经落地的提交（`git log`、相对 base 的 `git diff`）、未完成项、已做出的决策。既有轨迹是权威输入，压住"从头再验一遍"的冲动。

## 3. 分清已完成与待办

对照计划与实际交付，指出接手点。已有复现、已有截图、已在当前 head 跑过的检查都属于已完成工作：

- 同一 head、同一范围、同一环境下已通过的检查直接复用。
- head 变了才重跑受影响的部分，并把旧结论标为不再覆盖新提交。
- 不重跑已完成的复现，不重复启动同一范围的验证。

## 4. 路由剩余工作并给出结论类型

四选一：继续执行、交付已完成的建议、确认或推翻前一个结论、对失败做复盘。pickup 到此结束，剩下由被路由的流程负责（feature、bug-fix、investigation、opening-a-pr 等）。

## 5. 对原始目标核对继承来的说法

继承的报告、注释与自述都是待核对的输入。用真实产物验证关键结论：PR 是否真的存在且对应当前 head、改动是否真的解决了原始症状、验证是否真的跑过。通过的旧报告不等于当前证据。

## 边界与报告

- 只做接手与核对：除为验证所必需的最小动作外不改代码；不合并，不发布；需要执行的分支改动交给被路由的流程。
- 不重写已推送历史，不重建已存在的 PR，不换分支绕开原 PR。
- 报告写：前一个执行者停在哪、继承了哪些结论、重做了什么（理想为零）、接手点、路由到哪个流程、以及核对中发现的不一致。
