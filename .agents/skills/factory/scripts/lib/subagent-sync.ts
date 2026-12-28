/**
 * Syncs canonical Tier-3 subagent charters from `<factory>/assets/agents/subagents/*.md`
 * (merged with optional `<project>/.factory/agents/subagents/*.md` overrides/extensions)
 * into harness-specific subagent definitions:
 * - `agy` -> `<project>/.agents/agents/<id>.md`
 * - `omp` -> `<project>/.omp/agents/<id>.md`
 * - `claude-code` -> `<project>/.claude/agents/<id>.md`
 *
 * Output is deterministic (no timestamps, no absolute paths) and embeds
 * `<!-- factory-managed: subagent-sync -->` so `--check` detects missing/changed/extra
 * managed files and `--write` removes obsolete Factory-generated files without
 * ever touching user-authored custom agent files that lack the marker.
 */
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { defaultFactoryDir } from './assign-skills.ts';
import { CliError, EXIT } from './errors.ts';
import { isPlainObject } from './types.ts';

export type SubagentTarget = 'agy' | 'omp' | 'claude-code';

export const DEFAULT_SUBAGENT_TARGETS: readonly SubagentTarget[] = ['agy', 'omp'];
export const ALL_SUBAGENT_TARGETS: readonly SubagentTarget[] = ['agy', 'omp', 'claude-code'];
export const SUBAGENT_MANAGED_MARKER = '<!-- factory-managed: subagent-sync -->';

/** Built-in Antigravity agent names that subagent ids must not collide with. */
export const AGY_BUILTIN_AGENT_NAMES = new Set([
  'self',
  'browser',
  'research',
  'deepagent',
  'review-agent',
  'image-generator',
]);

const FACTORY_SUBAGENTS_DIR = 'assets/agents/subagents';
const PROJECT_SUBAGENTS_DIR = '.factory/agents/subagents';
const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

export const SUBAGENT_TARGET_DIRS: Record<SubagentTarget, string> = {
  agy: '.agents/agents',
  omp: '.omp/agents',
  'claude-code': '.claude/agents',
};

const CANONICAL_TO_AGY: Record<string, readonly string[]> = {
  read: ['read_file'],
  grep: ['read_file'],
  glob: ['read_file'],
  edit: ['edit_file'],
  write: ['write_file'],
  bash: ['run_command', 'manage_task'],
  web: ['search_web'],
  search: ['search_web'],
};
const AGY_TOOL_ORDER = [
  'read_file',
  'edit_file',
  'write_file',
  'run_command',
  'manage_task',
  'search_web',
] as const;

const CANONICAL_TO_OMP: Record<string, readonly string[]> = {
  read: ['read'],
  edit: ['edit'],
  write: ['write'],
  grep: ['grep'],
  glob: ['find'],
  bash: ['bash'],
  web: ['web_search'],
  search: ['web_search'],
};
const OMP_TOOL_ORDER = ['read', 'edit', 'write', 'grep', 'find', 'bash', 'web_search'] as const;

const CANONICAL_TO_CLAUDE: Record<string, readonly string[]> = {
  read: ['Read'],
  edit: ['Edit'],
  write: ['Write'],
  grep: ['Grep'],
  glob: ['Glob'],
  bash: ['Bash'],
  web: ['WebSearch'],
  search: ['WebSearch'],
};
const CLAUDE_TOOL_ORDER = ['Read', 'Edit', 'Write', 'Grep', 'Glob', 'Bash', 'WebSearch'] as const;

type BunYamlApi = { YAML: { parse: (text: string) => unknown } };

export interface SubagentCharter {
  id: string;
  description: string;
  tools: string[];
  tier?: string;
  modelStrategy?: string;
  model?: string;
  body: string;
  source: 'factory' | 'project';
  charterRef: string;
}

export interface SubagentSyncFile {
  /** Project-root-relative POSIX path, e.g. `.agents/agents/architect.md`. */
  path: string;
  target: SubagentTarget;
  id: string;
  content: string;
}

export interface SubagentDrift {
  path: string;
  target: SubagentTarget;
  reason: 'missing' | 'changed' | 'extra';
}

export interface SubagentSyncPlan {
  factoryDir: string;
  projectRoot: string;
  targets: SubagentTarget[];
  ids: string[];
  files: SubagentSyncFile[];
}

export interface SubagentWriteResult {
  targets: SubagentTarget[];
  ids: string[];
  written: string[];
  unchanged: string[];
  removed: string[];
}

export interface SubagentSyncOptions {
  factoryDir?: string;
  targets?: readonly SubagentTarget[];
  /** Explicit per-subagent model overrides (applied to `omp` / `claude-code`, never `agy`). */
  models?: Record<string, string>;
}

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

export async function resolveSubagentFactoryDir(factoryDir?: string, projectRoot?: string): Promise<string> {
  const dir = resolve(factoryDir ?? defaultFactoryDir(projectRoot));
  if (!(await isDir(join(dir, FACTORY_SUBAGENTS_DIR)))) {
    throw new CliError('subagent_dir_missing', `找不到 factory 子代理章程目录：${join(dir, FACTORY_SUBAGENTS_DIR)}`, {
      exitCode: EXIT.error,
    });
  }
  return dir;
}

/** Parses and validates target names (defaults to `['agy', 'omp']`). */
export function parseSubagentTargets(raw?: string | readonly string[]): SubagentTarget[] {
  if (raw === undefined) return [...DEFAULT_SUBAGENT_TARGETS];
  const tokens = (Array.isArray(raw) ? raw : [raw])
    .flatMap((item) => item.split(','))
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (tokens.length === 0) {
    throw new CliError('usage', `--targets 不能为空（可用: ${ALL_SUBAGENT_TARGETS.join(', ')}）`, {
      exitCode: EXIT.usage,
    });
  }
  const out: SubagentTarget[] = [];
  const seen = new Set<SubagentTarget>();
  for (const token of tokens) {
    if (token !== 'agy' && token !== 'omp' && token !== 'claude-code') {
      throw new CliError('usage', `未知 target '${token}'（可用: ${ALL_SUBAGENT_TARGETS.join(', ')}）`, {
        exitCode: EXIT.usage,
      });
    }
    if (!seen.has(token)) {
      seen.add(token);
      out.push(token);
    }
  }
  return out;
}

async function listSubagentFiles(dir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
    throw error;
  }
  return entries
    .filter((entry) => entry.isFile() && !entry.name.startsWith('.') && entry.name.endsWith('.md'))
    .map((entry) => entry.name.slice(0, -'.md'.length))
    .sort();
}

/**
 * Discovers canonical subagent IDs from `<factory>/assets/agents/subagents/*.md`
 * merged with `<project>/.factory/agents/subagents/*.md`, sorted deterministically.
 */
export async function subagentIds(factoryDir: string, projectRoot: string): Promise<string[]> {
  const ids = [
    ...new Set([
      ...(await listSubagentFiles(join(factoryDir, FACTORY_SUBAGENTS_DIR))),
      ...(await listSubagentFiles(join(projectRoot, PROJECT_SUBAGENTS_DIR))),
    ]),
  ].sort();
  if (ids.length === 0) {
    throw new CliError('subagent_empty', `${join(factoryDir, FACTORY_SUBAGENTS_DIR)} 下没有子代理章程`, {
      exitCode: EXIT.error,
    });
  }
  for (const id of ids) {
    if (!ID_PATTERN.test(id)) {
      throw new CliError('invalid_subagent', `子代理文件名 id '${id}' 必须匹配 ${ID_PATTERN.source}`, {
        exitCode: EXIT.error,
      });
    }
  }
  return ids;
}

function splitFrontmatter(id: string, text: string): { yaml: string; body: string } {
  const opening = /^---[ \t]*\r?\n/.exec(text);
  if (!opening) {
    throw new CliError('invalid_subagent', `子代理 ${id}.md 缺少 YAML frontmatter`, { exitCode: EXIT.error });
  }
  const rest = text.slice(opening[0].length);
  const closing = /^---[ \t]*(?:\r?\n|$)/m.exec(rest);
  if (!closing) {
    throw new CliError('invalid_subagent', `子代理 ${id}.md 的 frontmatter 未闭合`, { exitCode: EXIT.error });
  }
  return {
    yaml: rest.slice(0, closing.index),
    body: rest.slice(closing.index + closing[0].length),
  };
}

function parseTools(rawTools: unknown, id: string): string[] {
  let items: string[];
  if (rawTools === undefined) {
    return [];
  } else if (typeof rawTools === 'string') {
    items = rawTools.split(',').map((item) => item.trim()).filter((item) => item.length > 0);
  } else if (Array.isArray(rawTools)) {
    items = rawTools.map((item, idx) => {
      if (typeof item !== 'string' || item.trim().length === 0) {
        throw new CliError('invalid_subagent', `子代理 ${id}.md 的 tools[${idx}] 必须是非空字符串`, {
          exitCode: EXIT.error,
        });
      }
      return item.trim();
    });
  } else {
    throw new CliError('invalid_subagent', `子代理 ${id}.md 的 tools 必须是逗号分隔字符串或数组`, {
      exitCode: EXIT.error,
    });
  }

  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const key = item.toLowerCase();
    if (!Object.hasOwn(CANONICAL_TO_AGY, key)) {
      throw new CliError(
        'invalid_subagent',
        `子代理 ${id}.md 包含未知 canonical tool '${item}'（支持: ${Object.keys(CANONICAL_TO_AGY).join(', ')}）`,
        { exitCode: EXIT.error },
      );
    }
    if (!seen.has(key)) {
      seen.add(key);
      normalized.push(key);
    }
  }
  return normalized;
}

/** Reads and parses one canonical subagent charter; project override wins over factory built-in. */
export async function readSubagentCharter(
  factoryDir: string,
  projectRoot: string,
  id: string,
): Promise<SubagentCharter> {
  const projectPath = join(projectRoot, PROJECT_SUBAGENTS_DIR, `${id}.md`);
  const factoryPath = join(factoryDir, FACTORY_SUBAGENTS_DIR, `${id}.md`);
  const hasProject = await isFile(projectPath);
  const source: 'factory' | 'project' = hasProject ? 'project' : 'factory';
  const charterRef = hasProject
    ? `${PROJECT_SUBAGENTS_DIR}/${id}.md`
    : `<factory>/${FACTORY_SUBAGENTS_DIR}/${id}.md`;
  const text = await readFile(hasProject ? projectPath : factoryPath, 'utf8');
  const { yaml, body } = splitFrontmatter(id, text);

  let raw: unknown;
  try {
    raw = (Bun as unknown as BunYamlApi).YAML.parse(yaml) ?? {};
  } catch (cause) {
    throw new CliError(
      'invalid_subagent',
      `子代理 ${id}.md 的 frontmatter 不是合法 YAML: ${cause instanceof Error ? cause.message : String(cause)}`,
      { exitCode: EXIT.error },
    );
  }
  if (!isPlainObject(raw)) {
    throw new CliError('invalid_subagent', `子代理 ${id}.md 的 frontmatter 必须是映射`, { exitCode: EXIT.error });
  }
  if (raw.name !== undefined && raw.name !== id) {
    throw new CliError(
      'invalid_subagent',
      `子代理 ${id}.md 的 frontmatter name (${String(raw.name)}) 必须与文件名一致`,
      { exitCode: EXIT.error },
    );
  }
  if (typeof raw.description !== 'string' || raw.description.trim().length === 0) {
    throw new CliError('invalid_subagent', `子代理 ${id}.md 缺少非空 description`, { exitCode: EXIT.error });
  }

  const tools = parseTools(raw.tools, id);
  const tier = typeof raw.tier === 'string' && raw.tier.trim().length > 0 ? raw.tier.trim() : undefined;
  const modelStrategy =
    typeof raw.model_strategy === 'string' && raw.model_strategy.trim().length > 0
      ? raw.model_strategy.trim()
      : undefined;
  const model = typeof raw.model === 'string' && raw.model.trim().length > 0 ? raw.model.trim() : undefined;

  const trimmedBody = body.replace(/^(?:\r?\n)+/, '').replace(/\r\n/g, '\n').replace(/\s+$/, '');
  return {
    id,
    description: raw.description.trim(),
    tools,
    ...(tier ? { tier } : {}),
    ...(modelStrategy ? { modelStrategy } : {}),
    ...(model ? { model } : {}),
    body: trimmedBody,
    source,
    charterRef,
  };
}

function mapTools(
  canonicalTools: readonly string[],
  mapping: Record<string, readonly string[]>,
  order: readonly string[],
): string[] {
  const mapped = new Set<string>();
  for (const tool of canonicalTools) {
    const targets = mapping[tool];
    if (!targets) continue;
    for (const t of targets) mapped.add(t);
  }
  return order.filter((tool) => mapped.has(tool));
}

function yamlScalar(value: string): string {
  if (
    value.length === 0 ||
    /[\r\n]/.test(value) ||
    /^[ \t]|[ \t]$/.test(value) ||
    /^[-?:,\[\]{}#&*!|>'"%@`]/.test(value) ||
    /(?::\s|#)/.test(value) ||
    /^(?:true|false|null|yes|no|on|off|~)$/i.test(value) ||
    /^-?\d+(?:\.\d+)?$/.test(value)
  ) {
    return JSON.stringify(value);
  }
  return value;
}

export function renderAgySubagent(charter: SubagentCharter): string {
  if (AGY_BUILTIN_AGENT_NAMES.has(charter.id)) {
    throw new CliError(
      'subagent_builtin_collision',
      `子代理 id '${charter.id}' 与 agy 内置代理重名（禁止使用: ${[...AGY_BUILTIN_AGENT_NAMES].join(', ')}）`,
      { exitCode: EXIT.error },
    );
  }
  const agyTools = mapTools(charter.tools, CANONICAL_TO_AGY, AGY_TOOL_ORDER);
  const routingParts: string[] = [];
  if (charter.tier) routingParts.push(`tier=${charter.tier}`);
  if (charter.modelStrategy) routingParts.push(`model_strategy=${charter.modelStrategy}`);

  const lines = [
    '---',
    `name: ${charter.id}`,
    `description: ${yamlScalar(charter.description)}`,
    'subagent: true',
    'mainAgent: false',
    `tools: [${agyTools.join(', ')}]`,
    '---',
    '',
    SUBAGENT_MANAGED_MARKER,
    ...(routingParts.length > 0 ? [`<!-- factory-routing: ${routingParts.join('; ')} -->`] : []),
    ...(charter.body.length > 0 ? ['', charter.body] : []),
    '',
  ];
  return lines.join('\n');
}

export function renderOmpSubagent(charter: SubagentCharter, explicitModel?: string): string {
  const ompTools = mapTools(charter.tools, CANONICAL_TO_OMP, OMP_TOOL_ORDER);
  const model = explicitModel?.trim() || charter.model;
  const lines = [
    '---',
    `name: ${charter.id}`,
    `description: ${yamlScalar(charter.description)}`,
    ...(ompTools.length > 0 ? [`tools: ${ompTools.join(', ')}`] : []),
    ...(model ? [`model: ${yamlScalar(model)}`] : []),
    '---',
    '',
    SUBAGENT_MANAGED_MARKER,
    ...(charter.body.length > 0 ? ['', charter.body] : []),
    '',
  ];
  return lines.join('\n');
}

export function renderClaudeSubagent(charter: SubagentCharter, explicitModel?: string): string {
  const claudeTools = mapTools(charter.tools, CANONICAL_TO_CLAUDE, CLAUDE_TOOL_ORDER);
  const model = explicitModel?.trim() || charter.model;
  const lines = [
    '---',
    `name: ${charter.id}`,
    `description: ${yamlScalar(charter.description)}`,
    ...(claudeTools.length > 0 ? [`tools: ${claudeTools.join(', ')}`] : []),
    ...(model ? [`model: ${yamlScalar(model)}`] : []),
    '---',
    '',
    SUBAGENT_MANAGED_MARKER,
    ...(charter.body.length > 0 ? ['', charter.body] : []),
    '',
  ];
  return lines.join('\n');
}

/** Reads optional explicit per-subagent model overrides from `.factory/factory.yaml` (`subagents.models`). */
async function readProjectSubagentModels(projectRoot: string): Promise<Record<string, string>> {
  const configPath = join(projectRoot, '.factory', 'factory.yaml');
  try {
    const raw = await readFile(configPath, 'utf8');
    const parsed = (Bun as unknown as BunYamlApi).YAML.parse(raw);
    if (!isPlainObject(parsed) || !isPlainObject(parsed.subagents)) return {};
    const models = parsed.subagents.models;
    if (!isPlainObject(models)) return {};
    const out: Record<string, string> = {};
    for (const [id, model] of Object.entries(models)) {
      if (typeof model === 'string' && model.trim().length > 0) {
        out[id] = model.trim();
      }
    }
    return out;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return {};
    return {};
  }
}

/** Plans deterministic subagent adapter files across the selected targets without writing to disk. */
export async function planSubagentSync(
  projectRoot: string,
  options: SubagentSyncOptions = {},
): Promise<SubagentSyncPlan> {
  const resolvedProject = resolve(projectRoot);
  if (!(await isDir(resolvedProject))) {
    throw new CliError('invalid_project', `项目目录不存在：${resolvedProject}`, { exitCode: EXIT.usage });
  }
  const factoryDir = await resolveSubagentFactoryDir(options.factoryDir, resolvedProject);
  const targets = options.targets ? parseSubagentTargets(options.targets) : [...DEFAULT_SUBAGENT_TARGETS];
  const ids = await subagentIds(factoryDir, resolvedProject);
  const projectModels = await readProjectSubagentModels(resolvedProject);
  const explicitModels = { ...projectModels, ...(options.models ?? {}) };

  const files: SubagentSyncFile[] = [];
  for (const target of targets) {
    const dir = SUBAGENT_TARGET_DIRS[target];
    for (const id of ids) {
      const charter = await readSubagentCharter(factoryDir, resolvedProject, id);
      const explicitModel = explicitModels[id];
      let content: string;
      if (target === 'agy') {
        content = renderAgySubagent(charter);
      } else if (target === 'omp') {
        content = renderOmpSubagent(charter, explicitModel);
      } else {
        content = renderClaudeSubagent(charter, explicitModel);
      }
      files.push({
        path: `${dir}/${id}.md`,
        target,
        id,
        content,
      });
    }
  }

  return {
    factoryDir,
    projectRoot: resolvedProject,
    targets,
    ids,
    files,
  };
}

/**
 * Finds `.md` files inside a target's agent directory that carry our managed marker
 * but are no longer backed by any canonical or project-override subagent charter.
 * User-authored files without `SUBAGENT_MANAGED_MARKER` are never reported or touched.
 */
async function extraManagedSubagents(
  projectRoot: string,
  target: SubagentTarget,
  ownedIds: readonly string[],
): Promise<string[]> {
  const dirRel = SUBAGENT_TARGET_DIRS[target];
  const dirAbs = join(projectRoot, dirRel);
  const owned = new Set(ownedIds);
  let entries;
  try {
    entries = await readdir(dirAbs, { withFileTypes: true });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
    throw error;
  }
  const extra: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || entry.name.startsWith('.') || !entry.name.endsWith('.md')) continue;
    const id = entry.name.slice(0, -'.md'.length);
    if (owned.has(id)) continue;
    const content = await readFile(join(dirAbs, entry.name), 'utf8');
    if (content.includes(SUBAGENT_MANAGED_MARKER)) {
      extra.push(`${dirRel}/${entry.name}`);
    }
  }
  return extra.sort();
}

/** Checks target directories for missing, changed, or obsolete Factory-managed subagent files. */
export async function checkSubagentSync(
  projectRoot: string,
  options: SubagentSyncOptions = {},
): Promise<SubagentDrift[]> {
  const plan = await planSubagentSync(projectRoot, options);
  const drift: SubagentDrift[] = [];
  for (const file of plan.files) {
    let current: string;
    try {
      current = await readFile(join(plan.projectRoot, file.path), 'utf8');
    } catch {
      drift.push({ path: file.path, target: file.target, reason: 'missing' });
      continue;
    }
    if (current !== file.content) {
      drift.push({ path: file.path, target: file.target, reason: 'changed' });
    }
  }
  for (const target of plan.targets) {
    for (const extraPath of await extraManagedSubagents(plan.projectRoot, target, plan.ids)) {
      drift.push({ path: extraPath, target, reason: 'extra' });
    }
  }
  return drift;
}

/** Writes synced subagent files idempotently and removes obsolete Factory-managed files. */
export async function writeSubagentSync(
  projectRoot: string,
  options: SubagentSyncOptions = {},
): Promise<SubagentWriteResult> {
  const plan = await planSubagentSync(projectRoot, options);
  const written: string[] = [];
  const unchanged: string[] = [];
  const removed: string[] = [];

  for (const file of plan.files) {
    const abs = join(plan.projectRoot, file.path);
    let existing: string | null = null;
    try {
      existing = await readFile(abs, 'utf8');
    } catch {
      existing = null;
    }
    if (existing === file.content) {
      unchanged.push(file.path);
      continue;
    }
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, file.content, 'utf8');
    written.push(file.path);
  }

  for (const target of plan.targets) {
    for (const extraPath of await extraManagedSubagents(plan.projectRoot, target, plan.ids)) {
      await rm(join(plan.projectRoot, extraPath), { force: true });
      removed.push(extraPath);
    }
  }

  return {
    targets: plan.targets,
    ids: plan.ids,
    written,
    unchanged,
    removed,
  };
}
