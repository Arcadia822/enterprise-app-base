---
id: pause-safely
title: Pause safely
when: 用户明确要求现在停下、收尾或明天继续，需要留下一个冷启动可接手的检查点时；"继续""别停"不属于本流程
version: 1.0.0
requires: []
forbids: ["merge", "publish"]
files: ["references/progress-block.md"]
tools: ["git"]
---

# Pause safely

**你负责一次干净的停。留下一个冷启动能接着跑的检查点。** 只有用户明确要求暂停时执行；"继续干""我去睡了你也继续""别停"都不是暂停指令。

## 1. 停在安全边界

把当前原子步骤做完，或完整回退这一步。不启动新步骤，不展开新分支方向，取消仍在跑的嵌套子代理。

## 2. 暂停不做不可逆动作

不新开 PR，不为了"保存"而 push。已经有在途 PR 时保持原样，不追加提交去制造动静。

## 3. 让工作落盘

未提交的改动合成一个 `wip:` 提交，放在当前分支上，提交信息一句话说清停在哪。树本身就是坏的（有冲突、有半写文件）时照样提交，并在提交正文里一行说明坏在哪。

## 4. 把接手笔记与状态写到上下文之外

- **任务 / Task Owner 接手笔记**：落在项目运行状态目录内（例如 `<repo>/.factory-state/handoffs/<slug>-resume.md` 或已绑定任务的进度块，**不要写到 `/tmp/` 等仅本机临时路径，也不要留在对话记忆中**）。内容：
  - 意图与本次目标；
  - 停之前正在做的事；
  - 已完成与已验证的具体项（附命令与结果，不写"看起来没问题"）；
  - 当前状态：分支、head、工作树是否干净、在途 PR 与 CI 状态；
  - 下一步的第一动作；
  - 关键文件、环境前置与踩过的坑。
- **持久角色会话暂停 / 轮换（`luna` / `hornet` / `watcher`）**：
  - 将本会话内尚未落盘的临时/本地用户规则通过 `bun <factory>/scripts/factory-cli.ts --project <repo> orders add --key <key> --text "<规则>"` 写入 `<repo>/.factory-state/local-orders.md`（不直接修改受版本控制的 `.factory/standing-orders.md`）；
  - 运行只读 `onboarding reconcile --identity <role> --json` 核查 `unmanaged` 定时器/订阅/Inbox 漂移与 `watchers_health`，记录待处理异常；
  - 运行 `node <factory>/scripts/engine/cli.mjs identity-save --identity <role>` 保存精简 `cursor` / `payload`（含最近回复事件时间戳 `last_replied_event_at`，不写 `session`），必要时执行 `identity-prune` 瘦身。

已有决策日志或证据台账时，指过去而不是复制一份。

## 5. 报告

写清停在循环的哪一步、盘上有什么（路径，不贴 diff）、提交了哪些、树是否干净、恢复时的第一动作。这是暂停报告，不是最终交付报告；状态用 `HANDOFF` 或 `BLOCKED`，不要为提高完成度写 `READY`。
