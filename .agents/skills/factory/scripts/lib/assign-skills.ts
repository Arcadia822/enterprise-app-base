/**
 * Per-role project-level `assign-<id>` skills, generated into
 * `<project>/.agents/skills/assign-<id>/` from the canonical persistent
 * charters under `<factory>/assets/agents/persistent/` (and optional
 * `<project>/.factory/agents/persistent/` overrides or extensions).
 *
 * Output is deterministic (no timestamps, no absolute paths) so `--check` can
 * detect charter or template drift cleanly.
 */
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPlainObject } from './types.ts';

export const ASSIGN_PREFIX = 'assign-';

const FACTORY_CHARTERS = 'assets/agents/persistent';
const PROJECT_CHARTERS = '.factory/agents/persistent';
const PROJECT_SKILLS = '.agents/skills';
const FACTORY_CONFIG = '.factory/factory.yaml';
const MESSAGE_TEMPLATES = 'references/message-templates.md';

async function isDir(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/**
 * Default factory skill directory holding `assets/agents/persistent/`:
 * prefers project-local `<project>/.agents/skills/factory` first, then the
 * running script's package root, then global `~/.agents/skills/factory`.
 */
export function defaultFactoryDir(projectRoot?: string): string {
  if (typeof projectRoot === 'string' && projectRoot.trim().length > 0) {
    const localCandidate = join(resolve(projectRoot), PROJECT_SKILLS, 'factory');
    if (existsSync(join(localCandidate, FACTORY_CHARTERS))) {
      return localCandidate;
    }
  }
  const selfRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  if (existsSync(join(selfRoot, FACTORY_CHARTERS))) {
    return selfRoot;
  }
  const globalCandidate = join(homedir(), '.agents', 'skills', 'factory');
  if (existsSync(join(globalCandidate, FACTORY_CHARTERS))) {
    return globalCandidate;
  }
  return selfRoot;
}

/** Resolves and validates the factory skill directory containing persistent charters. */
export async function resolveFactoryDir(factoryDir?: string, projectRoot?: string): Promise<string> {
  const dir = resolve(factoryDir ?? defaultFactoryDir(projectRoot));
  if (!(await isDir(join(dir, FACTORY_CHARTERS)))) {
    throw new Error(`找不到 factory 持久化角色章程目录：${join(dir, FACTORY_CHARTERS)}`);
  }
  return dir;
}

export interface PersistentCharter {
  id: string;
  title: string;
  job: string;
  antiJobs: string[];
  /** Relative reference placed in the generated SKILL.md (`<factory>/...` or `.factory/...`). */
  charterRef: string;
  source: 'factory' | 'project';
  /** Optional IM binding capability declared in `<id>.json` (e.g. `optional`). */
  imBinding?: string;
}

export interface AssignSkillFile {
  /** Project-root-relative POSIX path, so drift output is portable. */
  path: string;
  /** Null removes an obsolete generated file. */
  content: string | null;
}

export interface AssignDrift {
  path: string;
  reason: 'missing' | 'changed' | 'extra';
}

export interface AssignPlan {
  factoryDir: string;
  projectRoot: string;
  projectName: string | null;
  ids: string[];
  files: AssignSkillFile[];
}

export interface AssignWriteResult {
  written: string[];
  removed: string[];
}

export interface AssignSkillOptions {
  factoryDir?: string;
}

export interface RenderAssignOptions {
  hasMessageTemplates?: boolean;
  projectName?: string | null;
}

function requireText(value: unknown, field: string, id: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${id}.json 缺少字符串字段 ${field}`);
  }
  return value;
}

async function listCharterIds(dir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
    throw error;
  }
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => entry.name.slice(0, -'.md'.length));
}

/**
 * Persistent roles are discovered from built-in factory charters merged with
 * optional project-level `.factory/agents/persistent/` charters. Sorted by code
 * unit so output is deterministic.
 */
export async function persistentRoleIds(factoryDir: string, projectRoot: string): Promise<string[]> {
  const ids = [
    ...new Set([
      ...(await listCharterIds(join(factoryDir, FACTORY_CHARTERS))),
      ...(await listCharterIds(join(projectRoot, PROJECT_CHARTERS))),
    ]),
  ].sort();
  if (ids.length === 0) {
    throw new Error(`${join(factoryDir, FACTORY_CHARTERS)} 下没有章程`);
  }
  return ids;
}

async function readCharterJson(factoryDir: string, projectRoot: string, id: string): Promise<string> {
  const projectJson = join(projectRoot, PROJECT_CHARTERS, `${id}.json`);
  try {
    return await readFile(projectJson, 'utf8');
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
  return await readFile(join(factoryDir, FACTORY_CHARTERS, `${id}.json`), 'utf8');
}

/** Reads one charter pair; project `.factory/agents/persistent/<id>.*` overrides built-in. */
export async function readCharter(
  factoryDir: string,
  projectRoot: string,
  id: string,
): Promise<PersistentCharter> {
  const hasProjectMd = await isFile(join(projectRoot, PROJECT_CHARTERS, `${id}.md`));
  const source: 'factory' | 'project' = hasProjectMd ? 'project' : 'factory';
  const charterRef = hasProjectMd
    ? `${PROJECT_CHARTERS}/${id}.md`
    : `<factory>/${FACTORY_CHARTERS}/${id}.md`;
  const raw = await readCharterJson(factoryDir, projectRoot, id);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${id}.json 不是合法 JSON`);
  }
  if (!isPlainObject(parsed)) throw new Error(`${id}.json 必须是对象`);
  const antiJobs = parsed.anti_jobs;
  if (!Array.isArray(antiJobs) || antiJobs.length === 0) {
    throw new Error(`${id}.json 缺少非空 anti_jobs 数组`);
  }
  const declared = parsed.id;
  if (declared !== undefined && declared !== id) {
    throw new Error(`${id}.json 的 id 是 ${String(declared)}`);
  }
  const imBinding = typeof parsed.im_binding === 'string' && parsed.im_binding.trim().length > 0
    ? parsed.im_binding.trim()
    : undefined;
  return {
    id,
    title: requireText(parsed.title, 'title', id),
    job: requireText(parsed.job, 'job', id),
    antiJobs: antiJobs.map((entry, index) => requireText(entry, `anti_jobs[${index}]`, id)),
    charterRef,
    source,
    ...(imBinding ? { imBinding } : {}),
  };
}

/** Reads declared project name from `<project>/.factory/factory.yaml` when present. */
export async function readProjectName(projectRoot: string): Promise<string | null> {
  try {
    const raw = await readFile(join(projectRoot, FACTORY_CONFIG), 'utf8');
    const match = /^name:\s*["']?([^"'\n#]+?)["']?\s*$/m.exec(raw);
    const name = match?.[1]?.trim();
    return name && name.length > 0 ? name : null;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
}

/** Bot mode comes from the packet; it is never negotiated inside the session. */
const BOT_MODE_LINES = [
  '- `native-bot` 在当前会话回复；`assistant` 沿用三方宿主自带人机 IM 通道（不配置/不探测外部 IM，AMG 仅用于内部 A2A / Inbox 协作）；`external-bot` 使用已授权的外部入口，按四事件与同轮回复规则处理。读取 packet 的 `bot.mode`。',
];

/**
 * Renders one project-level `assign-<id>/SKILL.md`. Chinese body, English
 * frontmatter description, deterministic output within the 50-line budget.
 */
export function renderAssignSkill(
  charter: PersistentCharter,
  options: RenderAssignOptions = {},
): string {
  const hasMessageTemplates = options.hasMessageTemplates ?? false;
  const projectName = options.projectName ?? null;
  const { id, title, job, antiJobs, charterRef } = charter;
  const name = `${ASSIGN_PREFIX}${id}`;
  const description =
    `Assign this session the ${title} (${id}) persistent role — run the Factory session bootstrap, ` +
    `adopt the charter, then act only inside that role. ` +
    (id === 'luna'
      ? 'Use when the user runs assign-luna or asks Factory to take over this project.'
      : `Use when starting or restoring the ${id} session independently or from Luna for this project.`);
  const supportsOptionalIm = charter.imBinding === 'optional' || charter.imBinding === 'required';
  const lines = [
    '---',
    `name: ${name}`,
    `description: ${description}`,
    '---',
    '',
    `# ${name}`,
    '',
    '## 生效',
    '',
    `- 调用本技能即把 \`${title}\`（\`${id}\`）这个持久角色分配给当前会话，立刻生效；启动事实只决定你能做什么，不改变你是谁，不要在会话里重新谈判角色、职责或边界。`,
    '',
    '## 登记与启动事实',
    '',
    `- 所属项目：${projectName ? `\`${projectName}\`` : '当前项目'}（项目级技能，位于 \`.agents/skills/${name}/\`，随项目生成与维护）。`,
    '- `<factory>` 优先解析项目内建 `.agents/skills/factory`，其次回退至 `~/.agents/skills/factory`，`<repo>` 是当前项目根目录。先登记当前会话，再读取启动事实。首次上岗与接回使用同一条登记命令。',
    '- agy 宿主自动读取 `ANTIGRAVITY_CONVERSATION_ID`；若宿主既未注入该变量也未导出 `AMG_SESSION_ID`，先用 `amg_session_facts` 取 ID 并以 `AMG_SESSION_ID=<ID>` 前缀运行下方命令。',
    '```bash',
    `bun <factory>/scripts/factory-cli.ts --project <repo> onboarding enroll --identity ${id} --json &&`,
    `bun <factory>/scripts/factory-cli.ts --project <repo> onboarding bootstrap --identity ${id} --asset ${charterRef} --json &&`,
    `bun <factory>/scripts/factory-cli.ts --project <repo> onboarding reconcile --identity ${id} --apply --json`,
    '```',
    '',
    '- `execution` 给出执行通道，`identity` 给出身份状态（含 `cursor` / `payload`），`persist_declarations` 给出 `.factory/factory.yaml`（含本机覆盖层 `.factory/local.yaml`）外置声明，`orders` 合并 `.factory/standing-orders.md` 基线与 `.factory-state/local-orders.md` 运行时本地覆盖（本地覆盖优先；核对 `conflicts`），`watchers_health` 给出监控健康，`amg_tasks` 与 `runs.in_flight` 给出在飞任务，`reconcile_preview.unmanaged` 给出未纳管漂移。逐项核查并处理 `next_actions`。',
    '- `persistent_ready=false` 只限制你能做什么，不改变角色；`runs.in_flight` 与 `amg_tasks` 先按原运行地址（RunAddress）对账，再派发任何新任务。',
    '- 登记有 `persist.agents` 映射时先向 AMG 接入配置的 Agent（接管时沿用 AMG 迁移的订阅）；随后 `onboarding reconcile --identity ' + id + ' --apply --json` 按 `.factory/factory.yaml`（合并 `.factory/local.yaml`）幂等补齐缺失的具名 Inbox、入站订阅与定时任务，并核对 `watchers_health` 与 `unmanaged` 漂移。登记失败时报告阻塞。',
    ...(id === 'luna' || supportsOptionalIm
      ? [
          '- 若本角色处于 `external-bot` 模式且绑定了外部飞书通道，接回或启动后按时间戳回扫近期飞书入站事件（`last_replied_event_at` 之后），**切勿仅凭 `unread_count == 0` 判断无漏读消息**。',
        ]
      : []),
    '',
    '## 通道模式（bot mode）',
    '',
    ...(id === 'luna'
      ? BOT_MODE_LINES
      : supportsOptionalIm
        ? [
            ...BOT_MODE_LINES,
            '- 支持独立启动（`spawn_mode: independent`）并按需可选绑定外部 IM 通道（`persist.agents.' + id + '.channel` / `subscriptions`）；未配置外部通道或处于 `assistant` 模式时仅使用内部 AMG（A2A / Inbox / 项目持久讨论组）协作，不强制依赖 Luna 或外部 IM。',
          ]
        : ['- 通过 Luna 发来的项目持久讨论组邀请入组，按章程核实项目与身份；本角色仅使用内部协作入口。']),
    ...(id === 'luna'
      ? [
          '- 有已授权的人机通道时按 `<factory>/references/human-channel.md` §3.2 接回；`assistant` 模式下由宿主自带 IM 通道、AMG 仅做内部 A2A/Inbox；未配置时在当前会话与用户沟通。',
          '- 按 `<factory>/references/continuity.md` 的「Luna 启动项目团队」创建或复用持久讨论组，按 `.factory/factory.yaml`（及本机覆盖 `.factory/local.yaml`）的 `persist.agents` + `persist.defaults` + `model_policy`（`harness`/`spawn_mode`/`session_mode`/`model`/`effort`/`target`，绝不裸起无模型的 `omp`）启动或复用 Hornet 与其他已声明持久角色；运维/环境/RSI 检查亦可按需调用 Tier-3 共享子代理 `operator`。',
          '- **本地临时规则（Option A）**：禁止 Luna 直接修改受版本控制的 `.factory/standing-orders.md` 或 `.factory/factory.yaml`；用户新增或变更临时/运行时规则时，立即用 `bun <factory>/scripts/factory-cli.ts --project <repo> orders add --key <key> --text "<规则>"` 写入 `.factory-state/local-orders.md`（覆盖 `.factory/standing-orders.md` 且 `onboarding bootstrap` 自动加载，不留在会话上下文中），定期通过 `config_writer` PR 沉淀为长期规则与 `persist.*` 配置。',
        ]
      : []),
    ...(hasMessageTemplates
      ? [
          `- 飞书通道（\`feishu_*\`）统一使用单一标准 \`card_spec\`（经 \`amg_send\`，Schema 2.0 无 \`config.update_multi\`，单行头部无副标题）：进度卡用 \`epics[]\` 配色+图标+百分比（不用进度条）、零散放 \`other_tasks\`、无阻塞禁写「阻塞 · 无」、\`tasks[]\` 单行默认折叠；接手卡聚焦单数 \`handoff\`（每卡 1 项不混入 \`epics\`/\`other_tasks\`，选项纯中文不露 \`opt.id\`，无「稍后提醒」/「刷新」按钮）；严禁内部 ID 与机器名；原地刷新用 \`mode: "update"\`，仅单行短确认用 \`render_mode: "text"\`。发送前读取[消息模板](${MESSAGE_TEMPLATES})。`,
        ]
      : []),
    '',
    '## 角色',
    '',
    `- 章程正本 \`${charterRef}\`：读全文并照做，本技能不复述它。`,
    `- 职责：${job}`,
    '',
    '## 硬边界',
    '',
    ...antiJobs.map((entry) => `- ${entry}`),
    '- 任务永远不在本会话或其子代理中执行：执行走 `/factory` + `wt` 独立会话，见 `<factory>/references/rules.md`。',
    '',
    '## 收尾',
    '',
    `- 收尾前用 \`node <factory>/scripts/engine/cli.mjs identity-save --identity ${id}\` 只写 cursor/payload（不写 session）；报告：角色、项目、执行通道、在飞运行。`,
    '',
  ];
  return lines.join('\n');
}

/** Project-root-relative path of one assign dir, e.g. `.agents/skills/assign-luna`. */
export function assignDirPath(idOrName: string): string {
  const dir = idOrName.startsWith(ASSIGN_PREFIX) ? idOrName : `${ASSIGN_PREFIX}${idOrName}`;
  return `${PROJECT_SKILLS}/${dir}`;
}

/** Project-root-relative path of one generated SKILL.md, e.g. `.agents/skills/assign-watcher/SKILL.md`. */
export function assignSkillPath(id: string): string {
  return `${assignDirPath(id)}/SKILL.md`;
}

async function readMessageTemplates(factoryDir: string): Promise<string | null> {
  try {
    const text = await readFile(join(factoryDir, MESSAGE_TEMPLATES), 'utf8');
    return text.trim() ? text : null;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
}

const HUMAN_CHANNEL_ROLES = new Set(['luna', 'hornet']);

function receivesMessageTemplates(charter: PersistentCharter): boolean {
  if (charter.imBinding === 'none') return false;
  return HUMAN_CHANNEL_ROLES.has(charter.id) || charter.imBinding === 'optional' || charter.imBinding === 'required';
}

/**
 * Plans the project-level `.agents/skills/assign-<id>/` tree from factory
 * charters (plus optional `.factory/agents/persistent/` overrides).
 */
export async function planAssignSkills(
  projectRoot: string,
  options: AssignSkillOptions = {},
): Promise<AssignPlan> {
  const resolvedProject = resolve(projectRoot);
  if (!(await isDir(resolvedProject))) {
    throw new Error(`项目目录不存在：${resolvedProject}`);
  }
  const factoryDir = await resolveFactoryDir(options.factoryDir, resolvedProject);
  const ids = await persistentRoleIds(factoryDir, resolvedProject);
  const projectName = await readProjectName(resolvedProject);
  const files: AssignSkillFile[] = [];
  for (const id of ids) {
    const charter = await readCharter(factoryDir, resolvedProject, id);
    const templates = receivesMessageTemplates(charter)
      ? {
          path: `${assignDirPath(id)}/${MESSAGE_TEMPLATES}`,
          content: await readMessageTemplates(factoryDir),
        }
      : null;
    if (templates && templates.content !== null) files.push(templates);
    files.push({
      path: assignSkillPath(id),
      content: renderAssignSkill(charter, {
        hasMessageTemplates: templates?.content != null,
        projectName,
      }),
    });
    if (templates && templates.content === null) files.push(templates);
  }
  return { factoryDir, projectRoot: resolvedProject, projectName, ids, files };
}

/** Assign dirs under `<project>/.agents/skills/` that no charter owns. */
async function extraAssignDirs(projectRoot: string, ids: string[]): Promise<string[]> {
  const owned = new Set(ids.map((id) => `${ASSIGN_PREFIX}${id}`));
  let entries;
  try {
    entries = await readdir(join(projectRoot, PROJECT_SKILLS), { withFileTypes: true });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
    throw error;
  }
  return entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(ASSIGN_PREFIX) && !owned.has(entry.name))
    .map((entry) => entry.name)
    .sort();
}

export async function checkAssignSkills(
  projectRoot: string,
  options: AssignSkillOptions = {},
): Promise<AssignDrift[]> {
  const plan = await planAssignSkills(projectRoot, options);
  const drift: AssignDrift[] = [];
  for (const file of plan.files) {
    let current: string | undefined;
    try {
      current = await readFile(join(plan.projectRoot, file.path), 'utf8');
    } catch {
      if (file.content !== null) drift.push({ path: file.path, reason: 'missing' });
      continue;
    }
    if (file.content === null) drift.push({ path: file.path, reason: 'extra' });
    else if (current !== file.content) drift.push({ path: file.path, reason: 'changed' });
  }
  for (const name of await extraAssignDirs(plan.projectRoot, plan.ids)) {
    drift.push({ path: assignDirPath(name), reason: 'extra' });
  }
  return drift;
}

/** Regenerates `<project>/.agents/skills/assign-<id>/` and removes obsolete assign dirs. */
export async function writeAssignSkills(
  projectRoot: string,
  options: AssignSkillOptions = {},
): Promise<AssignWriteResult> {
  const plan = await planAssignSkills(projectRoot, options);
  const written: string[] = [];
  const removed: string[] = [];
  for (const file of plan.files) {
    const target = join(plan.projectRoot, file.path);
    if (file.content === null) {
      if (await isFile(target)) {
        await rm(target, { force: true });
        removed.push(file.path);
      }
      continue;
    }
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, file.content, 'utf8');
    written.push(file.path);
  }
  // A renamed or dropped role must not leave an installable skill behind.
  for (const name of await extraAssignDirs(plan.projectRoot, plan.ids)) {
    await rm(join(plan.projectRoot, PROJECT_SKILLS, name), { recursive: true, force: true });
    removed.push(assignDirPath(name));
  }
  return { written, removed };
}
