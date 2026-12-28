---
id: worktree-cleanup
title: Worktree cleanup
when: 需要回收磁盘（worktree、模拟器、派生数据、包缓存），且必须避免删掉在用工作或未提交改动时
version: 1.0.0
requires: []
forbids: []
files: []
tools: ["git"]
---

# Worktree cleanup

**你负责在不丢工作的前提下回收空间。** 这是唯一会删除用户状态、且没有代码评审兜底的流程，下面的闸门就是评审。

## 1. 先快照再审计

先固定用户授权的仓库与回收范围，记录 `df -h /`，用项目 Worktrunk 或 `git worktree list` 读取真实路径。只对候选项收集是否合并、未提交改动、关联 PR 和真实活跃会话；不用猜测路径或仅靠时间把目录判为可删。

## 2. 分桶只是建议，不是许可

按"已合并且干净""有未提交改动""在用""未知"分桶，然后逐条确认。用户固定或正在使用的集合优先级最高，可以推翻任何"安全"标记；这份集合从用户或实际会话状态获取，不由脚本推断。

## 3. 删除前核实是否在用

对任何可疑项，读它的分支、PR 与相关会话状态，确认没有正在进行的运行。一个固定会话可能把实验树与复现树开在相邻 worktree 里，这些即使从没出现在列表上也仍在用。

- **反 PID 复用校验**：若涉及停止仍在运行的关联进程，动手前**必须**使用 `ps -p <pid> -o lstart=,command=` 核对进程的启动时间（`lstart`）与可执行命令（`command`）；发现 PID 已被复用或身份变化时**立即跳过并保留**，报告原因。
- **严禁宽泛杀进程**：绝不使用 `pkill`、`killall`、通配符或一键关闭整套运行时；只允许使用该精确身份的优雅停止命令或已核实的单 PID。

## 4. 不可逆损失前停下

- `wip:N` 表示 N 个已跟踪文件有未提交改动：先展示 diff，取得明确决定再动。删掉干净的 worktree 可以从分支恢复，未提交的改动不能。
- 未跟踪文件不自动等于 scratch：逐项核对来源与当前任务归属，未经确认不删用户或其他任务的文件。
- 只有"已合并 + 干净 + 确认不在用"三者同时成立才可直接执行；`wip` 与在用一律停下等决定。

## 5. 按确认集合清理

项目使用 Worktrunk 时按其规则 `wt remove <branch>`，否则使用不带 `--force` 的 `git worktree remove <path>`。删除遇到未提交、未跟踪或未知残留时保留现场，先核对具体文件与权限；不以强制删除或 `rm -rf` 绕过保护。分支引用只按已确认范围处理。

**删除前非符号链接校验：** 每次删除目录前，必须再次核实目标路径确实仍是原目录而非符号链接（macOS 下使用 `stat -f %HT` 确认输出为 `Directory`）；若已变为 symlink、路径缺失或归属/大小显著变化，立即停下并报告，绝不通过链接穿透删除。

## 6. 模拟器与其他回收

只有用户明确把机器空间清理纳入范围时，才考虑模拟器、Xcode 产物与缓存；纯 worktree 回收不扩展到这些目录。仍逐项核实是否在用、是否可恢复及授权范围，不按“旧”或“不可用”标签直接删除。

- **macOS TCC 受保护目录跳过清单**：测量磁盘空间时，**严禁将 macOS 受保护目录或其父目录传给列举命令**，也不得触发系统授权弹窗（遇拒绝直接跳过并标为 `not measured`）：`Desktop`、`Documents`、`Downloads`、`Pictures`、`Movies`、`Music`、`Library/Mobile Documents`（iCloud Drive）、`Mail`、`Messages`、`Safari`、`Library/Containers`、`Library/Group Containers`，以及同步云盘目录（`Library/CloudStorage`、Dropbox、OneDrive、Google Drive）。

## 7. 收尾核对

再次 `df -h /` 与 `git worktree list`，确认回收量与实际剩余。

## 边界与报告

- 不删除任何未确认的分支引用，不 `git branch -D` 未合并分支，不碰远程。
- 不把清理与业务改动混在同一提交或 PR 里。
- 报告写：`df -h /` 前后与回收空间、已清理的 worktree、每个被保留项的一行原因（被哪个会话在用 / 有未提交改动 / 分支未合并）。
