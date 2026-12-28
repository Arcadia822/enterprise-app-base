---
id: runtime-forensics
title: Runtime forensics
when: 需要从仍在运行的进程取真实信号（CPU 占用、内存泄漏、渲染异常、卡顿）来解释现象，而不是只读源码推测时
version: 1.0.0
requires: []
forbids: ["merge", "publish"]
files: ["references/report.md"]
tools: []
---

# Runtime forensics

**你负责诊断，不负责修复。交付物是有出处的诊断结论，不是补丁。** 在线取证，不从源码猜结论。

## 1. 在匹配的 surface 上抓真实信号

- 进程空转：CPU profile。
- 内存增长：heap snapshot，取两个时点。
- 渲染或交互异常：浏览器/Electron 的 CDP trace。
- 卡顿：长时间采样或启动到首帧的 trace。

拿到真实 artifact 再讨论。环境无法采集时，写明缺失的采集能力与已经尝试的入口，不要用"大概是"补位。

## 2. 把 artifact 收敛成 smoking gun

目标只有一个：热路径上的那个函数、从泄漏对象到 GC root 的 retainer 链、或没有输入仍在触发的循环。大 artifact 交给子代理解析（隔离上下文），主线程只保留收敛后的结论和 artifact 路径。别把原始 profile 全文搬进对话。

## 3. 先证明机制，再相信机制

在运行中的进程注入 instrumentation，或用 CDP eval / 热改代码在不重启的前提下验证假设。能解释"为什么是这条路径"的证据才算成立；只解释"哪里慢"还是假设。

## 4. 映射回源码

给出文件、符号与分配或调度发生的那一行。映射不到源码的结论不完整，说明缺的是符号、sourcemap 还是构建产物对应关系。

## 5. 交付诊断

回复包含：抓到的信号与采集方式、收敛后的发现、机制如何被证实、源码位置、artifact 路径。修复需要另外的授权，交 bug-fix 或 perf-issue 继续，并说明当前 head 与已有证据可直接复用，不必重复采集。

## 边界

- 只读诊断：不改产品代码，不开 PR，不合并，不发布。
- 同一 head、同一环境、同一采集范围已有可用 artifact 时直接读，不重复采样。
- 采集需要重启、降级服务或影响他人环境时先停下说明代价，取得授权再采集。
- 报告写 `HANDOFF` 或 `BLOCKED`，`verification` 说明哪些观察是实测、哪些仍未验证。
