/**
 * One-shot workflow import.
 *
 * A source directory (or a single file) of Markdown workflows is copied into a
 * project or global layer. Nothing is linked and nothing is read from the
 * source at run time: after `--apply` the destination file is the whole truth.
 *
 * Import accepts *native* files only. A raw upstream method that still points
 * at its own provider, loop mechanism or upstream skill paths is rejected with
 * the reasons listed, rather than copied and presented as a successful
 * migration — adaptation happens in setup, before import.
 *
 * The import is three-way: the previously imported hash (recorded in
 * `<dest>/.imports.json`), the current local file, and the incoming source.
 * A local file that drifted from the record is a conflict and is never
 * overwritten — the operator merges it or removes it and imports again.
 */
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { CliError, EXIT } from './errors.ts';
import { factoryHome, parseWorkflowSource, workflowRoots, type WorkflowLayer } from './workflows.ts';

export type ImportState = 'create' | 'update' | 'identical' | 'conflict' | 'rejected' | 'skipped';

export interface ImportItem {
  id: string;
  state: ImportState;
  source_path: string;
  source_version: string | null;
  source_commit: string | null;
  source_sha256: string;
  dest_path: string;
  dest_sha256: string | null;
  diff: string[];
  /** Why a source is not native yet; empty unless `state === 'rejected'`. */
  reasons: string[];
}

export interface ImportResult {
  data: {
    dry_run: boolean;
    layer: WorkflowLayer;
    dest: string;
    source: { path: string; kind: 'dir' | 'file'; version: string | null; commit: string | null; files: number };
    counts: Record<ImportState, number>;
    items: ImportItem[];
    written: { id: string; path: string; sha256: string }[];
    conflicts: string[];
  };
  lines: string[];
  exitCode: number;
}

interface ImportOptions {
  from: string;
  layer: WorkflowLayer;
  ids?: readonly string[];
  id?: string;
  apply: boolean;
  /** Adaptation note stored with the import record. */
  note?: string;
}

interface ImportRecord {
  source_path: string;
  source_sha256: string;
  source_version: string | null;
  source_commit: string | null;
  dest_sha256: string;
  imported_at: string;
  adaptation?: string;
}

const RECORD_FILE = '.imports.json';
/** Runtime worker capabilities tern can actually honor today. */
const RUNTIME_CAPABILITY: Record<string, true> = { subagents: true, role_models: true, ui_control: true };
/** Frontmatter every imported file must declare explicitly (defaults are not an adaptation). */
const REQUIRED_FRONTMATTER = ['title', 'when'];
/** Upstream traces that mean the text still depends on a source Factory will not read. */
const UPSTREAM_TRACES: { pattern: RegExp; reason: string }[] = [
  { pattern: /pstack/i, reason: '正文引用了 Pstack（运行时不再读取该来源）' },
  { pattern: /poteto-mode/i, reason: '正文引用了上游 poteto-mode 目录' },
  { pattern: /playbooks\.yaml/i, reason: '正文引用了上游 playbooks.yaml 清单' },
  { pattern: /(^|[\s`'"(])(~|\/Users|\/home)\/[^\s`'")]*skills/i, reason: '正文含上游 skills 绝对路径' },
  { pattern: /\b(builtin|project|pstack)\s*\/\s*[a-z0-9][a-z0-9-]*/i, reason: '正文含 <provider>/<id> 旧引用（应为裸 id）' },
  { pattern: /<provider>|<workflow-root>/i, reason: '正文含未替换的占位符' },
];

function sha256(text: string): string {
  return new Bun.CryptoHasher('sha256').update(text).digest('hex');
}

function inside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel.length > 0 && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** `Feature Note.md` → `feature-note`; an imported file must become a legal workflow id. */
export function normalizeWorkflowId(raw: string): string | null {
  const slug = raw
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return /^[a-z0-9][a-z0-9-]*$/.test(slug) ? slug : null;
}

function gitCommit(dir: string): string | null {
  try {
    const result = Bun.spawnSync(['git', '-C', dir, 'rev-parse', 'HEAD'], { stdout: 'pipe', stderr: 'pipe' });
    if (result.exitCode !== 0) return null;
    const sha = result.stdout.toString().trim();
    return sha.length === 40 ? sha : null;
  } catch {
    return null;
  }
}

/** A destination directory must be a real directory inside its container, not a symlink elsewhere. */
function ensureDirectory(dir: string, container: string): void {
  let realContainer: string;
  try {
    realContainer = realpathSync(container);
  } catch {
    throw new CliError('invalid_project', `目标容器不存在: ${container}`, { exitCode: EXIT.usage });
  }
  let existing = '';
  try {
    existing = realpathSync(dir);
  } catch {
    existing = '';
  }
  if (existing.length > 0) {
    if (!statSync(existing).isDirectory()) throw new CliError('workflow_path_escape', `${dir} 不是目录`, {});
    if (!inside(realContainer, existing)) {
      throw new CliError('workflow_path_escape', `${dir} 指向 ${realContainer} 之外: ${existing}`, {});
    }
    return;
  }
  // Nothing exists yet, so no symlink can already be in the way: a plain mkdir is safe.
  mkdirSync(dir, { recursive: true });
  if (!inside(realContainer, realpathSync(dir))) {
    throw new CliError('workflow_path_escape', `${dir} 指向 ${realContainer} 之外`, {});
  }
}

interface RecordState {
  path: string;
  records: Record<string, ImportRecord>;
  /** Set when the record file cannot be trusted as a write target. */
  problem: string | null;
}

/**
 * The record file is bookkeeping, never a link and never outside the layer:
 * writing through a symlink would modify a file the operator did not name.
 * An untrusted file is not read either, so a stale pointer cannot seed records;
 * the caller decides whether that is fatal (it is, whenever anything is written).
 */
function recordState(dir: string, container: string): RecordState {
  const path = join(dir, RECORD_FILE);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) return { path, records: {}, problem: `${path} 是软链：拒绝经链接写入` };
  if (stat !== undefined) {
    if (!stat.isFile()) return { path, records: {}, problem: `${path} 不是文件` };
    const real = realpathSync(path);
    if (!inside(realpathSync(container), real)) {
      return { path, records: {}, problem: `${path} 真实位置在 ${container} 之外: ${real}` };
    }
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return {
      path,
      records: typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, ImportRecord>) : {},
      problem: null,
    };
  } catch {
    return { path, records: {}, problem: null };
  }
}

/** LCS diff over lines; small files, deterministic output, no external binary. */
export function diffLines(before: string[], after: string[]): string[] {
  const rows = before.length;
  const cols = after.length;
  const table: number[][] = Array.from({ length: rows + 1 }, () => new Array<number>(cols + 1).fill(0));
  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = cols - 1; j >= 0; j -= 1) {
      table[i]![j] = before[i] === after[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
  }
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < rows && j < cols) {
    if (before[i] === after[j]) {
      i += 1;
      j += 1;
    } else if (table[i + 1]![j]! >= table[i]![j + 1]!) {
      out.push(`-${before[i]!}`);
      i += 1;
    } else {
      out.push(`+${after[j]!}`);
      j += 1;
    }
  }
  for (; i < rows; i += 1) out.push(`-${before[i]!}`);
  for (; j < cols; j += 1) out.push(`+${after[j]!}`);
  return out;
}

interface SourceFile {
  path: string;
  name: string;
  text: string;
}

function readSourceFiles(from: string): { root: string; kind: 'dir' | 'file'; files: SourceFile[] } {
  const absolute = resolve(from);
  let stat;
  try {
    stat = statSync(absolute, { throwIfNoEntry: false });
  } catch {
    stat = undefined;
  }
  if (stat === undefined) throw new CliError('file_not_found', `导入源不存在: ${absolute}`, { exitCode: EXIT.usage });
  if (stat.isFile()) {
    return {
      root: absolute,
      kind: 'file',
      files: [{ path: absolute, name: absolute.slice(absolute.lastIndexOf(sep) + 1), text: readFileSync(absolute, 'utf8') }],
    };
  }
  if (!stat.isDirectory()) throw new CliError('invalid_input', `导入源必须是目录或 .md 文件: ${absolute}`, { exitCode: EXIT.usage });
  const real = realpathSync(absolute);
  const files: SourceFile[] = [];
  for (const entry of readdirSync(real, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || !entry.name.endsWith('.md')) continue;
    const path = join(real, entry.name);
    if (!statSync(path, { throwIfNoEntry: false })?.isFile()) continue;
    files.push({ path, name: entry.name, text: readFileSync(path, 'utf8') });
  }
  return { root: real, kind: 'dir', files: files.sort((a, b) => a.name.localeCompare(b.name)) };
}

function frontmatterOf(text: string): string | null {
  const match = /^---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m.exec(text);
  return match ? match[1]! : null;
}

function sourceId(file: SourceFile, override?: string): string {
  if (override !== undefined) {
    const id = normalizeWorkflowId(override);
    if (id === null) throw new CliError('invalid_workflow', `--id 不合法: ${override}`, { exitCode: EXIT.usage });
    return id;
  }
  const frontmatter = frontmatterOf(file.text);
  const declared = frontmatter === null ? null : /^id\s*:\s*["']?([^"'\s#]+)["']?\s*$/m.exec(frontmatter)?.[1] ?? null;
  const id = normalizeWorkflowId(declared ?? file.name.slice(0, -3));
  if (id === null) {
    throw new CliError('invalid_workflow', `源文件 ${file.name} 无法得到合法 workflow id（需要 ^[a-z0-9][a-z0-9-]*$），请用 --id 指定`, {
      exitCode: EXIT.usage,
    });
  }
  return id;
}

/** A single-token frontmatter value (`version: 1.0.0`, `id: feature`). */
function declaredField(frontmatter: string | null, key: string): string | null {
  if (frontmatter === null) return null;
  return new RegExp(`^${key}\\s*:\\s*["']?([^"'\\s#]+)["']?\\s*$`, 'm').exec(frontmatter)?.[1] ?? null;
}

/** Presence of a key, whatever its value: titles and `when` sentences contain spaces. */
function hasField(frontmatter: string, key: string): boolean {
  return new RegExp(`^${key}\\s*:`, 'm').test(frontmatter);
}

/** Everything that makes a file non-native, in operator language. */
export function nativeReadiness(id: string, text: string, frontmatter: string | null, requires: readonly string[]): string[] {
  const reasons: string[] = [];
  if (frontmatter === null) return ['缺少 frontmatter：需要先按原生合同适配（id/title/when/version/requires/forbids/files/tools）'];
  for (const key of REQUIRED_FRONTMATTER) {
    if (!hasField(frontmatter, key)) reasons.push(`frontmatter 缺少 ${key}：默认值不是适配`);
  }
  const unsupported = requires.filter((ability) => RUNTIME_CAPABILITY[ability] !== true);
  if (unsupported.length > 0) {
    reasons.push(`requires 含运行时无法兑现的能力: ${unsupported.join(', ')}（可用: ${Object.keys(RUNTIME_CAPABILITY).join(', ')}）`);
  }
  for (const trace of UPSTREAM_TRACES) {
    if (trace.pattern.test(text)) reasons.push(trace.reason);
  }
  if (reasons.length > 0) reasons.unshift(`源文件不是原生可执行方法（${id}）`);
  return reasons;
}

export function importWorkflows(project: string, options: ImportOptions): ImportResult {
  if (options.layer !== 'project' && options.layer !== 'global') {
    throw new CliError('invalid_input', `--layer 只能是 project 或 global（当前 ${String(options.layer)}）`, { exitCode: EXIT.usage });
  }
  const projectRoot = resolve(project);
  const roots = workflowRoots(projectRoot);
  const layerRoot = options.layer === 'project' ? roots.project : roots.global;
  const container = options.layer === 'project' ? projectRoot : factoryHome();
  const source = readSourceFiles(options.from);
  const record = recordState(layerRoot, container);
  const wanted = options.ids === undefined ? null : new Set(options.ids.map((id) => id.trim()).filter((id) => id.length > 0));
  const commit = gitCommit(source.kind === 'dir' ? source.root : dirname(source.root));

  const items: ImportItem[] = [];
  let sourceVersion: string | null = null;

  for (const file of source.files) {
    const id = sourceId(file, options.id !== undefined && source.files.length === 1 ? options.id : undefined);
    if (wanted !== null && !wanted.has(id)) continue;
    const frontmatter = frontmatterOf(file.text);
    const version = declaredField(frontmatter, 'version');
    if (sourceVersion === null) sourceVersion = version;
    const destPath = join(layerRoot, `${id}.md`);
    const textSha = sha256(file.text);
    const base: Omit<ImportItem, 'state' | 'diff' | 'reasons'> = {
      id,
      source_path: file.path,
      source_version: version,
      source_commit: commit,
      source_sha256: textSha,
      dest_path: destPath,
      dest_sha256: null,
    };

    let parsed: { meta: { requires: string[] }; body: string } | null = null;
    let reasons: string[];
    try {
      parsed = parseWorkflowSource(id, file.text);
      reasons = nativeReadiness(id, file.text, frontmatter, parsed.meta.requires);
    } catch (error) {
      reasons = [error instanceof CliError ? `${error.code}: ${error.message}` : String(error)];
    }
    if (reasons.length > 0) {
      items.push({ ...base, state: 'rejected', diff: [], reasons });
      continue;
    }

    let destText: string | null = null;
    // lstat, not stat: a symlink is a conflict even when it points at a file.
    const destStat = lstatSync(destPath, { throwIfNoEntry: false });
    const destIsLink = destStat?.isSymbolicLink() === true;
    if (!destIsLink && destStat?.isFile()) destText = readFileSync(destPath, 'utf8');
    const destSha = destText === null ? null : sha256(destText);
    const previous = record.records[id];
    let state: ImportState;
    if (destIsLink) state = 'conflict';
    else if (destText === null) state = 'create';
    else if (destSha === textSha) state = 'identical';
    else if (previous !== undefined && previous.dest_sha256 === destSha) state = 'update';
    else state = 'conflict';

    items.push({
      ...base,
      state,
      dest_sha256: destSha,
      reasons: [],
      diff: state === 'create'
        ? parsed.body.split('\n').map((line) => `+${line}`)
        : state === 'identical' || destText === null
          ? []
          : diffLines(destText.split('\n'), file.text.split('\n')),
    });
  }




  // Two different files can normalize to one id (`Feature Note.md` and
  // `feature-note.md`); writing both would silently keep whichever came last.
  const idCounts = new Map<string, number>();
  for (const item of items) idCounts.set(item.id, (idCounts.get(item.id) ?? 0) + 1);
  for (const item of items) {
    if ((idCounts.get(item.id) ?? 0) < 2 || item.state === 'rejected') continue;
    item.state = 'rejected';
    item.diff = [];
    item.reasons = [`多个源文件映射到同一目标 id '${item.id}'：拒绝写入，请用 --id 或改名后重试`];
  }
  const counts: Record<ImportState, number> = { create: 0, update: 0, identical: 0, conflict: 0, rejected: 0, skipped: 0 };
  for (const item of items) counts[item.state] += 1;

  const written: { id: string; path: string; sha256: string }[] = [];
  const willWrite = counts.create > 0 || counts.update > 0;
  // Conflicts and rejections are history, not errors to erase: the previous
  // import record stays byte-identical, so a later attempt can still tell
  // «untouched since import» from «edited locally». Only a real create/update
  // writes files and its own record.
  if (options.apply && willWrite) {
    if (record.problem !== null) throw new CliError('workflow_path_escape', record.problem, {});
    ensureDirectory(layerRoot, container);
    const nextRecords: Record<string, ImportRecord> = { ...record.records };
    for (const item of items) {
      if (item.state !== 'create' && item.state !== 'update') continue;
      const incoming = source.files.find((file) => item.source_path === file.path)!;
      writeFileSync(item.dest_path, incoming.text);
      written.push({ id: item.id, path: item.dest_path, sha256: item.source_sha256 });
      nextRecords[item.id] = {
        source_path: item.source_path,
        source_sha256: item.source_sha256,
        source_version: item.source_version,
        source_commit: item.source_commit,
        dest_sha256: item.source_sha256,
        imported_at: new Date().toISOString(),
        ...(options.note === undefined ? {} : { adaptation: options.note }),
      };
    }
    writeFileSync(record.path, `${JSON.stringify(nextRecords, null, 2)}\n`);
  }

  const conflicts = items.filter((item) => item.state === 'conflict').map((item) => item.id);
  const rejected = items.filter((item) => item.state === 'rejected');
  const data: ImportResult['data'] = {
    dry_run: !options.apply,
    layer: options.layer,
    dest: layerRoot,
    source: { path: source.root, kind: source.kind, version: sourceVersion, commit, files: items.length },
    counts,
    items,
    written,
    conflicts,
  };
  const lines = [
    `source: ${data.source.path}（${data.source.kind}，${data.source.files} 个 workflow；version ${sourceVersion ?? '-'}；commit ${commit ?? '-'}）`,
    `dest: ${layerRoot}（layer ${options.layer}）`,
    `dry_run: ${data.dry_run}${data.dry_run ? '（未写入任何文件；确认后加 --apply）' : ''}`,
    `counts: create ${counts.create} / update ${counts.update} / identical ${counts.identical} / conflict ${counts.conflict} / rejected ${counts.rejected}`,
  ];
  for (const item of items) {
    lines.push(`- ${item.id}: ${item.state}${item.dest_sha256 === null ? '' : ` (${item.dest_sha256.slice(0, 12)} → ${item.source_sha256.slice(0, 12)})`}`);
    if (item.state === 'rejected') {
      for (const reason of item.reasons) lines.push(`    ! ${reason}`);
      continue;
    }
    if (item.diff.length > 0 && item.state !== 'create') {
      for (const line of item.diff.slice(0, 20)) lines.push(`    ${line}`);
      if (item.diff.length > 20) lines.push(`    … 另有 ${item.diff.length - 20} 行差异`);
    }
  }
  if (rejected.length > 0) {
    lines.push('', `rejected: ${rejected.map((item) => item.id).join(', ')}——这些源文件还不是原生方法；先在 setup 里适配 frontmatter 与自足正文，再导入。`);
  }
  if (conflicts.length > 0) {
    lines.push('', `conflicts: ${conflicts.join(', ')}——本地内容与上次导入记录不一致，未覆盖；请手工合并或删除目标文件后重新导入。`);
  }
  return { data, lines, exitCode: conflicts.length === 0 && rejected.length === 0 ? EXIT.ok : EXIT.error };
}
