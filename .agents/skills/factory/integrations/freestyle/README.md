# Freestyle Compute

显式配置 `bind.compute: freestyle`，`integrations.freestyle.vms` 列出已获授权的 VM `{id, project?}`。`project` 默认 factory.name，用于核对 provider 原生 metadata.project。CLI 默认 `npx -y freestyle@latest`，也可通过 `command` argv 指向已安装版本。

- `compute list` / live check 只读 `vm list --output json`，仅返回白名单内 VM，并报告缺失项，不唤醒机器。
- `compute acquire` 输入 `{id, claim}`。先读 VM 原生状态和 metadata，拒绝其他项目、其他工厂或其他 claim。仅获取 paused VM，或复用自己同一 claim 的 running VM。claim 记录在原生 `factory_owner/factory_claim` metadata；确认 running 后返回。多个工厂不能共享这批 VM 的单写者权限，metadata 不是跨进程 CAS 锁。
- `compute release` 输入相同 `{id, claim}`，必须匹配原生 claim。协调者先确认对应 Runtime 已结束；provider 从宿主执行 pause，再用 get 确认 paused 后清空 claim。不会用 VM exec 检查暂停，不删除 VM。

未知结果不自动重试或清除 claim，先读原生状态对账。写操作 dry-run 允许读 VM 状态，但不改 metadata、不 start、不 pause。无需把真实 GitHub/Linear/模型密钥写进 VM；延续宿主 Edge 注入与固定池纪律。白名单本身不允许接管已有工作负载。

已验证 CLI 接口为 `freestyle vm <list|get|update|start|pause> ... --output json`；实际 VM 使用须遵循 `freestyle-dev`，完成、阻塞和退出前从外部确认 paused。当前任务只做只读池查询，不启动生产 VM。
