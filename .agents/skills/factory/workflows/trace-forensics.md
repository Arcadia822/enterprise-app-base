---
id: trace-forensics
title: Trace forensics
when: 采集产物已经存在（cpuprofile、trace json.gz、spindump、heapsnapshot 等），需要从这个固定数据集定位原因，且不应重跑现场时
version: 1.0.0
requires: []
forbids: ["merge", "publish"]
files: ["references/report.md"]
tools: []
---

# Trace forensics

**你负责从 artifact 得出诊断。** 与 runtime-forensics 的区别很硬：那边在线插桩，这边采集已经结束，artifact 是不可变的固定数据集。读它，不要重跑它。

## 1. 认清格式，用对应工具打开

cpuprofile / `trace.json.gz` 用 trace 解析器，spindump 用文本工具与它的调用栈结构，heapsnapshot 用堆分析工具。格式错配的解析结果一律不可信。大 artifact 交子代理解析，主线程只保留收敛结论。

## 2. 先转成可查询形态，再读

把 sample、frame、node 落成 sqlite（一行一个采样或节点），之后靠 SQL 收窄，不靠肉眼扫 JSON。查询面建好之前不要开始读原始文件。

## 3. 收窄到原因

- 性能：按累计时间取最热的帧，沿调用树走到热路径。
- 泄漏：按对象类型取增长最多的节点，沿 retainer 链走到 GC root。
- spindump：找占满 CPU 的线程或阻塞线程，读它的 wait reason。

## 4. 归因到源码

用 artifact 自带的符号把热帧映射到文件、符号、行号。映射不到就不是诊断：要么补齐符号/sourcemap 后重解析，要么明确写出该 artifact 不含符号，别用猜测填这一格。

## 5. 有配对采集就对照

同一场景的前后两份 artifact 做 diff，能确认是本次改动引入还是既有基线问题。没有配对采集时，把结论标成"该 artifact 支持的最强假设"，不写成已确认原因。

## 6. 交付诊断

回复包含：artifact 与格式、收敛后的发现、源码位置、artifact 路径、是否由配对采集确认。修复需要另外的授权，交 bug-fix 或 perf-issue。

## 边界

- 只读：不改产品代码，不开 PR，不合并，不发布，不重跑原始采集。
- artifact 缺失或损坏时报告缺项与可替代的采集方式，不要用源码阅读冒充 trace 证据。
- 报告 `verification` 区分"artifact 直接支持"与"仍属假设"两类结论。
