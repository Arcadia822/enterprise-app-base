/**
 * One-shot migration from the retired workflow-provider model to native files.
 *
 * It touches exactly two kinds of file, and only when `--apply` is given:
 * `.factory/factory.yaml` (bind.workflow, service refs, workflow-only provider
 * blocks, tern install roots) and the project's own
 * `.factory/workflows/*.md` (native frontmatter, bare `base`). It never reads
 * or rewrites a run record: in-flight ExecutionInput stays frozen.
 */
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { configPathFor } from './config.ts';
import { CliError, EXIT } from './errors.ts';
import { isPlainObject } from './types.ts';
import { assertWorkflowId, parseWorkflowSource } from './workflows.ts';

type Obj = Record<string, unknown>;

export interface FileReport {
  path: string;
  changes: string[];
  wrote: boolean;
  blocked: string[];
}

export interface MigrationResult {
  data: {
    dry_run: boolean;
    applied: boolean;
    changed: boolean;
    config: FileReport | null;
    workflows: FileReport[];
    tern: string[];
  };
  lines: string[];
  exitCode: number;
}

/** Old provider ids and retired builtin ids map onto native bare ids. */
const LEGACY_IDS: Record<string, string> = {
  develop: 'feature',
  investigate: 'investigation',
};

const FRONTMATTER_DEFAULTS: { key: string; value: string }[] = [
  { key: 'version', value: '1.0.0' },
  { key: 'requires', value: '[]' },
  { key: 'forbids', value: '[]' },
  { key: 'files', value: '[]' },
  { key: 'tools', value: '[]' },
];

export function nativeIdOf(raw: string): string {
  const value = raw.trim().replace(/^["']|["']$/g, '');
  const bare = value.includes('/') ? value.slice(value.lastIndexOf('/') + 1) : value;
  return LEGACY_IDS[bare] ?? bare;
}

function splitFrontmatter(text: string): { yaml: string | null; body: string } {
  const opening = /^---[ \t]*\r?\n/.exec(text);
  if (!opening) return { yaml: null, body: text };
  const rest = text.slice(opening[0].length);
  const closing = /^---[ \t]*(?:\r?\n|$)/m.exec(rest);
  if (!closing) return { yaml: null, body: text };
  return { yaml: rest.slice(0, closing.index), body: rest.slice(closing.index + closing[0].length) };
}

/** Rewrite one workflow file to the native frontmatter contract; body untouched. */
function migrateWorkflowText(id: string, text: string): { text: string; changes: string[] } {
  const changes: string[] = [];
  const { yaml, body } = splitFrontmatter(text);
  if (yaml === null) {
    const header = [
      '---',
      `id: ${id}`,
      `title: ${id}`,
      `when: ${id}`,
      'version: 1.0.0',
      'requires: []',
      'forbids: []',
      'files: []',
      'tools: []',
      '---',
      '',
    ].join('\n');
    changes.push('frontmatter: 缺失，补写最小原生 frontmatter（title/when 暂用 id，请人工改写）');
    return { text: `${header}${text.replace(/^\r?\n+/, '')}`, changes };
  }

  // The captured frontmatter usually ends with a blank line from `---\n`;
  // dropping it keeps appended keys inside the same block, not after a gap.
  const lines = yaml.split('\n');
  while (lines.length > 0 && lines[lines.length - 1]!.trim().length === 0) lines.pop();
  const has = (key: string) => lines.some((line) => new RegExp(`^${key}\\s*:`).test(line));
  if (!has('id')) {
    lines.unshift(`id: ${id}`);
    changes.push(`frontmatter.id: 补 ${id}`);
  }
  if (!has('title')) {
    lines.push(`title: ${id}`);
    changes.push('frontmatter.title: 补（暂用 id，请人工改写）');
  }
  if (!has('when')) {
    lines.push(`when: ${id}`);
    changes.push('frontmatter.when: 补（暂用 id，请人工改写）');
  }
  for (const entry of FRONTMATTER_DEFAULTS) {
    if (has(entry.key)) continue;
    lines.push(`${entry.key}: ${entry.value}`);
    changes.push(`frontmatter.${entry.key}: 补 ${entry.value}`);
  }
  const rewritten = lines.map((line) => {
    const match = /^base\s*:\s*["']?([^"'\s#]+)["']?\s*$/.exec(line);
    if (!match) return line;
    const native = nativeIdOf(match[1]!);
    if (native === match[1]) return line;
    changes.push(`frontmatter.base: ${match[1]} → ${native}`);
    return `base: ${native}`;
  });
  return { text: `---\n${rewritten.join('\n')}\n---\n${body}`, changes };
}

function leadingComments(text: string): string {
  const lines = text.split('\n');
  const kept: string[] = [];
  for (const line of lines) {
    if (line.startsWith('#') || line.trim().length === 0) kept.push(line);
    else break;
  }
  while (kept.length > 0 && kept[kept.length - 1]!.trim().length === 0) kept.pop();
  return kept.length === 0 ? '' : `${kept.join('\n')}\n`;
}

interface TernMigration {
  changed: boolean;
  changes: string[];
}

/**
 * `install_roots` keyed by root id must cover `dependencies.roots[]`; the old
 * `pstack` key was the builtin dependencies root, which is now `factory`.
 * Worker skill scanning is a separate concern, so it gets `skill_dirs`.
 */
function migrateTern(config: Obj): TernMigration {
  const changes: string[] = [];
  const integrations = isPlainObject(config.integrations) ? config.integrations : null;
  const tern = integrations !== null && isPlainObject(integrations.tern) ? (integrations.tern as Obj) : null;
  if (tern === null) return { changed: false, changes };
  const roots = isPlainObject(tern.install_roots) ? (tern.install_roots as Obj) : null;
  if (roots === null || !('pstack' in roots)) return { changed: false, changes };
  const legacy = roots.pstack;
  if (typeof legacy !== 'string' || legacy.trim().length === 0) {
    delete roots.pstack;
    changes.push('integrations.tern.install_roots.pstack: 值不可用，删除（请手工配置 factory root）');
  } else if (!('factory' in roots)) {
    const value = legacy.replace(/\/+$/, '');
    roots.factory = value.endsWith('/factory') ? value : `${value}/factory`;
    delete roots.pstack;
    changes.push(`integrations.tern.install_roots: pstack → factory=${roots.factory}（按旧 skills 根派生，请核对目标机实际路径）`);
  } else {
    delete roots.pstack;
    changes.push('integrations.tern.install_roots.pstack: 删除（factory 已存在）');
  }
  if (tern.skill_dirs === undefined) {
    tern.skill_dirs = [legacy.replace(/\/+$/, '')];
    changes.push(`integrations.tern.skill_dirs: 补 [${legacy.replace(/\/+$/, '')}]（worker skill 扫描根，由旧 skills 根派生，请核对）`);
  }
  return { changed: changes.length > 0, changes };
}

interface ConfigMigration {
  serialized: string | null;
  changes: string[];
  blocked: string[];
  tern: string[];
}

function migrateConfigText(text: string): ConfigMigration {
  const blocked: string[] = [];
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(text);
  } catch (cause) {
    return { serialized: null, changes: [], blocked: [`不是合法 YAML: ${cause instanceof Error ? cause.message : String(cause)}`], tern: [] };
  }
  if (!isPlainObject(parsed)) {
    return { serialized: null, changes: [], blocked: ['配置必须是映射（key: value）'], tern: [] };
  }
  const config = parsed as Obj;
  const changes: string[] = [];

  const bind = isPlainObject(config.bind) ? (config.bind as Obj) : null;
  let retiredProviders: string[] = [];
  if (bind !== null && bind.workflow !== undefined) {
    const raw = bind.workflow;
    retiredProviders = (Array.isArray(raw) ? raw : [raw]).filter((name): name is string => typeof name === 'string');
    delete bind.workflow;
    changes.push(`bind.workflow: 删除（${retiredProviders.join(', ') || '空'}）——workflow 是 Factory 原生文件，不再绑定 provider`);
  }

  if (bind !== null && bind.channel === 'feishu') {
    bind.channel = 'amg';
    changes.push('bind.channel: feishu → amg——Factory 不再直连飞书，channel 发送/回调统一由已登记 AMG lark 承载');
    if (isPlainObject(config.integrations)) {
      const integrations = config.integrations as Obj;
      if (integrations.feishu !== undefined) {
        delete integrations.feishu;
        changes.push('integrations.feishu: 删除（含 chat_id / app_id_env / app_secret_env；AMG 自己持有飞书凭据）');
      }
      const amg = isPlainObject(integrations.amg) ? integrations.amg as Obj : {};
      if (amg.session_env === undefined) amg.session_env = 'AMG_SESSION_ID';
      integrations.amg = amg;
    }
  }

  if (isPlainObject(config.services)) {
    for (const [name, service] of Object.entries(config.services)) {
      if (!isPlainObject(service) || !Array.isArray(service.workflows)) continue;
      service.workflows.forEach((entry, index) => {
        if (!isPlainObject(entry) || typeof entry.ref !== 'string') return;
        const native = nativeIdOf(entry.ref);
        if (native === entry.ref) return;
        changes.push(`services.${name}.workflows[${index}].ref: ${entry.ref} → ${native}`);
        entry.ref = native;
      });
    }
  }

  const tern = migrateTern(config);
  changes.push(...tern.changes);

  if (isPlainObject(config.integrations)) {
    const stillBound = new Set<string>();
    if (bind !== null) {
      for (const value of Object.values(bind)) {
        if (typeof value === 'string') stillBound.add(value);
        else if (Array.isArray(value)) for (const item of value) if (typeof item === 'string') stillBound.add(item);
      }
    }
    for (const name of retiredProviders) {
      if (stillBound.has(name)) continue;
      if (!(name in config.integrations)) continue;
      delete (config.integrations as Obj)[name];
      changes.push(`integrations.${name}: 删除（只服务已退役的 workflow provider）`);
    }
  }

  if (changes.length === 0) return { serialized: null, changes, blocked, tern: tern.changes };
  const serialized = `${leadingComments(text)}${Bun.YAML.stringify(config, null, 2)}`;
  return { serialized, changes, blocked, tern: tern.changes };
}

function workflowFiles(project: string): string[] {
  const dir = join(resolve(project), '.factory', 'workflows');
  let stat;
  try {
    stat = statSync(dir);
  } catch {
    return [];
  }
  if (!stat.isDirectory()) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => !entry.name.startsWith('.') && entry.name.endsWith('.md') && entry.isFile())
    .map((entry) => join(dir, entry.name))
    .sort();
}

function realOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function inside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel.length > 0 && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * A migration write must land inside the project's real tree. A symlinked
 * `.factory`, workflows directory, config file or workflow file is refused
 * instead of followed. An explicit `--from` file is the operator's own target,
 * so only a symlink there is refused — never a path reached through a link.
 */
function writeBoundary(projectRoot: string, target: string, explicit: boolean): string | null {
  const root = realOrSelf(projectRoot);
  const parent = dirname(target);
  const parentStat = lstatSync(parent, { throwIfNoEntry: false });
  if (parentStat?.isSymbolicLink()) return `${parent} 是软链：拒绝经链接写入`;
  if (parentStat !== undefined && !parentStat.isDirectory()) return `${parent} 不是目录`;
  if (parentStat !== undefined && !explicit && !inside(root, realOrSelf(parent))) {
    return `${parent} 真实位置在项目之外: ${realOrSelf(parent)}`;
  }
  const own = lstatSync(target, { throwIfNoEntry: false });
  if (own?.isSymbolicLink()) return `${target} 是软链：拒绝经链接写入`;
  if (own !== undefined && !explicit && !inside(root, realOrSelf(target))) {
    return `${target} 真实位置在项目之外: ${realOrSelf(target)}`;
  }
  return null;
}

export function migrateProject(project: string, options: { apply: boolean; from?: string }): MigrationResult {
  const projectRoot = resolve(project);
  const configPath = options.from === undefined ? configPathFor(projectRoot) : resolve(options.from);
  const workflows: FileReport[] = [];
  let config: FileReport | null = null;
  let ternChanges: string[] = [];

  // A symlinked `.factory` or `workflows` directory makes the whole target tree
  // untrustworthy: fail closed, so migration never writes a partial result half
  // inside and half outside the project.
  const factoryDir = join(projectRoot, '.factory');
  const workflowDir = join(factoryDir, 'workflows');
  const dirProblem = [factoryDir, workflowDir]
    .map((dir) => (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink() ? `${dir} 是软链：拒绝经链接遍历或写入` : null))
    .find((problem): problem is string => problem !== null);

  let configText: string | null = null;
  try {
    configText = readFileSync(configPath, 'utf8');
  } catch {
    configText = null;
  }
  if (configText === null) {
    config = { path: configPath, changes: [], wrote: false, blocked: ['配置文件不存在'] };
  } else {
    const migration = migrateConfigText(configText);
    ternChanges = migration.tern;
    config = { path: configPath, changes: migration.changes, wrote: false, blocked: migration.blocked };
    if (dirProblem !== undefined) config.blocked.push(dirProblem);
    if (migration.serialized !== null && options.apply && migration.blocked.length === 0 && dirProblem === undefined) {
      const problem = writeBoundary(projectRoot, configPath, options.from !== undefined);
      if (problem !== null) config.blocked.push(problem);
      else {
        writeFileSync(configPath, migration.serialized);
        config.wrote = true;
      }
    }
  }

  if (dirProblem !== undefined) {
    workflows.push({ path: workflowDir, changes: [], wrote: false, blocked: [dirProblem] });
  } else {
    for (const path of workflowFiles(projectRoot)) {
      const raw = readFileSync(path, 'utf8');
      const id = path.slice(path.lastIndexOf('/') + 1, -3);
      const migrated = migrateWorkflowText(id, raw);
      const report: FileReport = { path, changes: migrated.changes, wrote: false, blocked: [] };
      if (migrated.changes.length > 0) {
        try {
          assertWorkflowId(id);
          const parsed = parseWorkflowSource(id, migrated.text);
          if (parsed.body.trim().length === 0) report.blocked.push('正文为空，拒绝写入');
        } catch (error) {
          report.blocked.push(error instanceof CliError ? `${error.code}: ${error.message}` : String(error));
        }
      }
      if (report.blocked.length === 0 && options.apply && migrated.changes.length > 0) {
        const problem = writeBoundary(projectRoot, path, false);
        if (problem !== null) report.blocked.push(problem);
        else {
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path, migrated.text);
          report.wrote = true;
        }
      }
      workflows.push(report);
    }
  }


  const reports = [config, ...workflows].filter((report): report is FileReport => report !== null);
  const changed = reports.some((report) => report.changes.length > 0);
  const blocked = reports.some((report) => report.blocked.length > 0);
  const data: MigrationResult['data'] = {
    dry_run: !options.apply,
    applied: options.apply,
    changed,
    config,
    workflows,
    tern: ternChanges,
  };
  const lines = [`project: ${projectRoot}`, `config: ${configPath}${options.apply ? '' : '（dry-run，未写入）'}`];
  for (const report of reports) {
    lines.push('', `${report.path}`);
    if (report.changes.length === 0 && report.blocked.length === 0) lines.push('  （无需迁移）');
    for (const change of report.changes) lines.push(`  - ${change}`);
    for (const problem of report.blocked) lines.push(`  ! ${problem}`);
    if (report.wrote) lines.push('  → 已写入');
  }
  lines.push(
    '',
    '迁移只改配置与 workflow 文件；在途 run 的 ExecutionInput 保持原样，不重启、不改写。',
    options.apply ? '已应用。' : '确认后加 --apply 写入。',
  );
  return { data, lines, exitCode: blocked ? EXIT.error : EXIT.ok };
}
