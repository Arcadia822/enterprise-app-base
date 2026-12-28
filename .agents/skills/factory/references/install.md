# 安装与部署

公共 skill 由 `skills/factory/skillset.json` 声明，包含 `factory`、`factory-create`、`factory-setup`、`factory-maintain` 与 `factory-help`；`deploy.sh` 按清单同步到本机与远端的 skill 扫描根，并清理已声明退役项（`factory-serve` 已退役，由 `deploy.sh` 自动清理）。目标与路径由 `config.env` 定义。workflow 不随安装注册 provider：内置正文与外置 BPMN-lite 状态机图（`*.graph.json`）随 `factory` skill 一起部署到 `skills/factory/workflows/`，全局与项目覆盖分别放在 `~/.factory/workflows/` 与 `<repo>/.factory/workflows/`。

| 变量 | 含义 |
|---|---|
| `HOST` | 目标机 ssh 别名 |
| `PROJECT_ROOT` | 目标机项目根 |
| `SKILLS_DIR` | 目标机 skill 扫描根 |
| `LOCAL_SKILLS_DIR` | 本机 skill 扫描根 |

## 标准安装

`deploy.sh skill` 同步的是 `skillset.json` 声明的全部目录，清单是唯一真源。安装后只检查本次使用的入口：

```bash
# 本机：CLI 能起来
bun "$LOCAL_SKILLS_DIR/factory/scripts/factory-cli.ts" --help

# 远端：配置校验（static）与探活（--live，会执行绑定 provider 的 check）
ssh "$HOST" "bun '$SKILLS_DIR/factory/scripts/factory-cli.ts' --project '$PROJECT_ROOT' doctor --json"
ssh "$HOST" "bun '$SKILLS_DIR/factory/scripts/factory-cli.ts' --project '$PROJECT_ROOT' doctor --live --json"
```

读 `doctor` 输出时按扁平的判定字段读，把 **static 与 live 分开**：

| 字段 | 含义 |
|---|---|
| `config_valid` | 配置本身是否合法（scope、services 定义、占位值、裸 secret 都会让它为 false） |
| `live_ready` | 探活结论；**没给 `--live` 时是 `null`**，不是 false。无 `--live` 时 `services_live` 为空 |
| `services_live.<NAME>.adoption` | 该 service 当前 `service_version` 的健康轮次数与最新轮次状态；`ready` 需要两个不同健康轮次且最新一轮健康。没有 service 定义时不存在此项 |
| `blocked[]` | 阻断项，每条带 `scope` 与 `reason`；原样列进报告 |
| `warnings[]` | 不阻断但要注意的项 |

**`config_valid` 为 true 只证明配置与入口可用**：`live_ready` 才证明各 provider 的凭据与连通性，`services_live.<NAME>.adoption.ready` 才证明该宿主按某版本正常跑过若干轮。任何一项没到就写 `blocked`，不写就绪。

## 仅本机安装

沿用同一安装器，不另建 tar、复制或目录清单：

```bash
./deploy.sh skill --local-only
# 需要独立扫描根时显式指定，常用于隔离验证：
./deploy.sh skill --local-only --local-skills-dir /absolute/skill-scan-root
```

项目技能维护入口为 `/factory-maintain [repo]`，四能力方法来自同一安装包，运行时不要求 Pstack 或 Smart Router 安装。

## 远端运行前提

- 远端要有 Bun（CLI 由它运行）与绑定 provider 在 `requires.bins` 里声明的可执行文件。
- 远端环境独立持有运行所需的授权；工作不依赖个人电脑保持开机。
- OMP / `agy` 目标使用目标机自己的模型配置；通过 `.factory/factory.yaml` 的 `persist.defaults` / `persist.agents.<role>`、`services.<name>.run`、`members[].model`（派发时传 `--agent`）或 `runtime start --model` 明确选择已配置模型（绝不静默回退到无模型的裸 `omp`）。本机默认模型不会随 SSH 传过去。
- 找得到 OMP 二进制不代表模型可用。接入时在实际目标上执行隔离 brief，读回报告并核对产物；依赖个人电脑上的模型网关或代理时，不能宣称关闭电脑后仍可工作。
- 远端项目目录里要有 `.factory/factory.yaml`（`/factory-create` 写入并随交付同步过去）。
- Channel 凭据以 env 引用落在远端环境，配置里不写密钥。
- 就绪证据来自 runtime 的 `factory-turn` 轮次标记，按 `doctor --live` 的 `services_live.<name>.adoption` 读；已退役的 `coordinator.probe` 与 `service_scans` 不再作为判据。
- 配置与采纳版本：远端协调者执行时必须基于 Git remote 中已提交并采纳的 commit SHA 运行，不使用主机特有的独立配置文件作为配置真源。

- 远端执行还要让目标机上的两个根可读：`integrations.tern.install_roots` 提供 workflow 依赖文件的哈希根（内置流程是 `<SKILLS_DIR>/factory`；需要项目文件时再给 `project` 指向检出根），`integrations.tern.skill_dirs` 提供 worker 的技能扫描根（通常是 `<SKILLS_DIR>`）。二者语义不同，缺任一被声明的 root 映射时 `runtime start` 会拒绝启动而不是降级。
- 远端没有 `.factory/workflows/` 时只是没有项目层覆盖，不影响内置流程；不要把内部定义复制到目标机假装成项目层。

## CI 执行面与 runner 身份

仓库的 CI 跑在哪台机器、用哪个池，不写在仓库里，写在那台机器的 runner 协调器上。接管一台机器（或把某个仓库的 CI 迁过去）时，**同时维护三处身份**，缺一处 job 就不会启动：

1. **仓库登记**：该仓库出现在协调器配置的仓库列表里（这台机器上由 `runner-up` 的 `github.repos` 决定，配置在 `/root/.config/runner-up/config.json`）。
2. **池标签**：workflow 的 `runs-on` 等于协调器声明的池标签（如 `fio-ci-light`），不是托管镜像名。标签对不上时 job 会一直排队，没有任何报错指向配置。
3. **启动证据**：重启协调器后，日志里必须出现该仓库的 `scale set session open target=<owner/repo> pool=<label>`；`runner-up status` 显示各 place 的空闲/占用与排队任务。没有这两条就不算接管完成。

改动这台机器上的协调器按「备份 → 改 → `runner-up check-config` → 重启 → 读回日志」走，备份沿用同一目录里的 `config.before-<变更>.json` 命名。

镜像里有什么同样要核，别假定托管镜像的预设：

- 工具缺失在 workflow 里显式安装或断言（例如镜像带 node/pnpm/python，但可能没有 bun），不依赖市场 action 的默认行为。
- 布局命令按最小宿主写（`tar`/`cp`/`find`），不假定 `rsync` 在场；`deploy.sh` 在有 `rsync` 时走 `rsync --delete`，没有时回退到删目标再 `cp -a`。
- `artifact` 上传属于账号计费状态：配额用尽时只应降级为「证据留在日志」，不能因此把一次通过的 harness 判红。

托管 runner 的预算用尽时，job 会在启动前被拒（`0` 秒失败、没有任何 step、注释写 Actions budget）。这不是代码问题，也不是把 `runs-on` 改成别的托管镜像能解决的；要么补预算，要么按上面三步把仓库接到已有协调器上。

## 项目侧目录布局

```text
<项目>/.factory/
  factory.yaml            # 绑定、可选 services、config_writer、members 与 persist
  standing-orders.md      # 受版本控制的长期基线规则（仅 config_writer / PR 修改）
  workflows/              # 可选：按裸 id 覆盖同名 workflow
<项目>/.factory-state/    # 运行期与持久身份状态（含 local-orders.md 本地规则覆盖；已入 .gitignore，不提交 Git）
```

业务与变更事实仍归各自外部系统（Task / Repository / Runtime / Compute / Channel provider），不另建影子业务数据库。
