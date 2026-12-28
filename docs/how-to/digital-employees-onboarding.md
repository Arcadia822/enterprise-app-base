# Enterprise App Base 数字员工新机入职与部署手册

本仓库已实现 **100% 自包含（Self-Contained）**：克隆 `enterprise-app-base`（或基于本底座派生的领域应用）后，所有数字员工基础技能、内建 Factory 运行时、长期工程铁律与本地覆盖模板均随仓库就绪，无需额外手工拼装外部规则或复制私有配置。

## 仓库内建数字员工资产一览

| 资产路径 | 作用 |
| --- | --- |
| `.agents/skills/build-on-app-base/` | 基于 `enterprise-app-base` 开发领域页面的硬性架构、布局、导航与文案标准 |
| `.agents/skills/factory/` | 仓库内建 Factory IO 核心技能（**优先于** `~/.agents/skills/factory` 解析），原生内置 **`tmux`** 与 **`tern`** 双终端运行时适配器 |
| `.agents/skills/assign-{luna,hornet,watcher}/` | 自动生成的持久角色上岗技能（**严禁手改**，由 `assign-skills.ts --check` 校验） |
| `.factory/factory.yaml` | 项目共享 Factory 基线配置（不含个人 IM 绑定或明文密钥） |
| `.factory/local.yaml.example` | 机器本地覆盖模板（复制为 `.factory/local.yaml`，已 `.gitignore`） |
| `.factory/standing-orders.md` | 沉淀的长期架构与工程铁律（无临时噪声、无 PII） |
| `scripts/setup-digital-employees.sh` | macOS / Linux 一键幂等前置检查与安装脚本 |

---

## 两条入职路径（按需选择）

### 路径 A：轻量零 AMG 模式（推荐个人快速上手 / 无 IM 机器人）

无需安装 AMG 或配置 IM 机器人，直接在本地 Coding Agent（如 Antigravity `agy` 等）中使用项目内建技能：

1. **检查基础依赖（跳过 AMG）**：
   ```bash
   ./scripts/setup-digital-employees.sh --no-amg --check-only
   # 若缺少 bun / wt / tmux，去掉 --check-only 自动安装（或先 --dry-run 预览）：
   ./scripts/setup-digital-employees.sh --no-amg
   ```
2. **安装项目依赖并验证基线**：
   ```bash
   pnpm install --frozen-lockfile
   pnpm run verify:foundation
   ```
3. **按规范开发或脚手架新领域**：
   - 加载 `.agents/skills/build-on-app-base/SKILL.md` 并遵守 `pnpm run check:boundaries` 与 `pnpm run audit:cleanliness`。

---

### 路径 B：完整持久 Factory 模式（Luna + Hornet + Watcher）

适用于希望在新机器（Linux 或 macOS）运行完整持久化软件工厂、通过 `tmux`（或 `tern`）隔离派发 Task Owner 并接入个人或团队 IM / AMG 通道的场景。

#### 第 1 步：一键安装前置依赖

```bash
# 安全铁律：脚本不默认下载任何第三方命名空间二进制；安装 AMG 必须显式指定可信源与 64 位 SHA-256 校验值。
# 先预览安装动作（不修改环境）：
AMG_MIRROR_URL="https://mirrors.example.internal/amg" \
AMG_SHA256="<64-hex-sha256-of-amg_os_arch.tar.gz>" \
  ./scripts/setup-digital-employees.sh --dry-run

# 正式执行（检查/安装 bun、wt、tmux，并校验 SHA-256 后安装 amg + agy-amg 插件与校验 assign-skills）：
AMG_MIRROR_URL="https://mirrors.example.internal/amg" \
AMG_SHA256="<64-hex-sha256-of-amg_os_arch.tar.gz>" \
  ./scripts/setup-digital-employees.sh

# 如通过自建 GitHub Release 仓库安装，改用 AMG_REPO + AMG_VERSION + AMG_SHA256：
AMG_REPO="your-trusted-org/amg" AMG_VERSION="v1.0.0" AMG_SHA256="<64-hex-sha256>" \
  ./scripts/setup-digital-employees.sh
```

#### 第 2 步：创建本机覆盖配置 `.factory/local.yaml`

**不要直接修改已提交的 `.factory/factory.yaml`**。将模板复制为 gitignored 的 `.factory/local.yaml`：

```bash
cp .factory/local.yaml.example .factory/local.yaml
```

按你的机器环境修改 `.factory/local.yaml`：
- **运行时选择（推荐新机器使用 `tmux`）**：设置 `bind.runtime: tmux` 与 `integrations.tmux`；若本机已安装 `tern`，可切换 `bind.runtime: tern` 并配置 `integrations.tern.targets`。
- **仓库 / 任务范围**：覆盖 `repository.scope`、`task.scope`，或将未使用的绑定设为 `null`（例如 `bind: { task: null }` 且 `task: null`）。
- **IM / AMG 通道**：填入你自己的 AMG `resource_id` 与群组 `chat_id`（严禁将真实 Token、App Secret 或 `ou_*` 员工 Open ID 写入任何配置文件）。

#### 第 3 步：运行 `/factory-setup` 并核验就绪

在你的 Agent 会话中执行 `/factory-setup`，或手动通过项目内建 Factory CLI 执行只读探测与校验：

```bash
# 1. 只读探测：确认 tmux 已出现在 runtime_candidates 且 supported: true
bun .agents/skills/factory/scripts/factory-cli.ts --project . onboarding inspect --json

# 2. 校验合并后的配置与绑定（.factory/factory.yaml + .factory/local.yaml）
bun .agents/skills/factory/scripts/factory-cli.ts --project . doctor --json
bun .agents/skills/factory/scripts/factory-cli.ts --project . onboarding verify --json

# 3. 确认项目级上岗技能无漂移
bun .agents/skills/factory/scripts/assign-skills.ts --project . --check
```

#### 第 4 步：启动持久团队

- **启动主管 Luna**：在会话中调用 `assign-luna`（完成 `onboarding enroll` -> `bootstrap` -> `reconcile --apply`）。
- **启动研发主管 Hornet**：由 Luna 或独立会话调用 `assign-hornet`；Hornet 将自动在独立 `wt` worktree 中通过你配置的 `tmux` 或 `tern` 派发 Task Owner。
- **使用 `tmux` 接手交互任务**：当 Task Owner 运行在 `tmux` 窗口中时，可执行命令查看或接手：
  ```bash
  tmux ls
  tmux attach-session -t factory-app-base
  ```

---

## 关键安全与协作红线（所有路径均强制生效）

1. **Base-First 10 目录 0-diff**：`packages/{contracts,platform-core,analytics-core,mcp-bridge,ui-kit,bi-shell,app-shell}/src` 与 `apps/{api,web,status-page}/src` 必须先在 `enterprise-app-base` 修改、通过独立空白 CR 后再 0-diff 正向同步至下游领域仓库。
2. **禁止手改 `assign-*`**：`.agents/skills/assign-{luna,hornet,watcher}/SKILL.md` 为确定性生成产物，任何时候必须保持 `assign-skills.ts --project . --check` 退出码 `0`。
3. **隔离 `wt` worktree**：禁止在主检出目录直接开发或修改代码；`tmux` 与 `tern` 运行时均对任务派发强制校验 linked worktree 隔离。
4. **`bi-prod` 双门禁不可豁免**：任何对 `bi-prod` 的发布、升级或切流必须同时满足 **Gate 1（全量自动化校验 + 独立空白 CR `APPROVE` + `bi-preview` 健康）** 与 **Gate 2（人工验收 `bi-preview` 后明确签字批准）**。
5. **零明文密钥与零真实 PII**：本机 `.env`、`.env.local`、`.factory/local.yaml` 与 `.factory-state/` 均已加入 `.gitignore`，严禁提交至 Git。
