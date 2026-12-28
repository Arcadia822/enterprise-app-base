# 进度块：任务描述中的 `## factory`

任务状态来自 task provider。进度块只保存运行、PR、已应用请求与必要说明，不定义第二套阶段。

## 字段

| 字段 | 内容 |
| --- | --- |
| `version` | provider 保留的记录版本 |
| `runs` | 追加的运行记录，每条含 `address: {provider, target, id}` |
| `runs[].service` | 自动派发时的真实 service 名；手动派发省略 |
| `prs` | 已读回的 PR 标识列表 |
| `request_ids` | 已应用的控制请求 ID；收到但未应用的不写 |
| `note` | 补充说明，不能代替原生状态或运行事实 |
| `updated_at` | provider 写入的更新时间 |

手动运行写入形态如下。执行时使用实际任务键和运行地址。

```json
{
	"key": "TACO-87",
	"progress": {
		"runs": [{"address": {"provider": "tern", "target": "host-c1", "id": "manual.TACO-87.1"}}]
	}
}
```

这是格式示例，不是重开已交付 TACO-87 的指令。

## 写入规则

任务当前的入口会话负责进度块，worker 不写。手动任务由调用 `/factory` 的会话负责，自动任务由所属 service 宿主负责；两者不能同时接管同一任务。

`progress-set` 保留标题以上的人类正文。`runs[]` 与已有运行记录合并，不因遗漏删除历史。写后用 `progress-get` 读回确认，跨系统写入没有原子事务。

已绑定 runtime 的任务追加真实 `RunAddress`，不写伪造地址。只有未绑定 runtime 的降级执行才不写 `RunAddress`，改为在当前会话保留真实工具句柄、报告路径与产物关联，并标明降级。两者使用同一逻辑 owner（任务当前写者），切换执行面不创建第二个 owner，也不擦除原记录。

禁止写入退役字段 `phase`、`stage`、`service`、`service_logic_sha`、`service_scans` 与 `verdicts`，也不新增阶段字段、状态枚举或第二套 owner 记录。顶层 `service` 已退役，`runs[].service` 仍表示自动运行的来源，两者不要混用。

任务完成按项目约定通过原生状态映射处理。交付 PR 不自动等于原生 Done，空 Draft 和缺少产物的报告不算交付。

## 恢复

先按原地址读取 runtime，再核对关联 PR 的当前提交；已启动但记账未确认时保留原地址（含 `manual.<任务键>.<序号>`）。地址幂等、结果未知对账及 HANDOFF 接续（先清点旧回执、确认原运行终态后再递增 run id）遵循 [rules.md](rules.md)（#21–#22）与 [../procedures/receive.md](../procedures/receive.md)。
