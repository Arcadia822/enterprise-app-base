/**
 * Native workflow resolution.
 *
 * A workflow is one Markdown file, looked up by bare id across three layers —
 * builtin (`<factory>/workflows`), global (`$FACTORY_HOME/.factory/workflows`)
 * and project (`<repo>/.factory/workflows`) — with project winning over global
 * and global winning over builtin. Every hit records its provenance (layer,
 * path, raw-file hash) and every shadowed source of the same id.
 *
 * Inheritance is explicit only: a file that names `base` gets that base's body
 * appended and merges its `requires` / `forbids` / `files` / `tools`. A wrapper
 * can add a restriction but can never drop one the base declares.
 *
 * The workflow root (where the source file lives) and the dependency roots
 * (where `files` entries live) are different things: dependency paths resolve
 * against the install root they name, never against the workflow's directory.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { factoryRoot } from './integrations.ts';
import { CliError, EXIT } from './errors.ts';
import { isPlainObject } from './types.ts';

export type WorkflowLayer = 'builtin' | 'global' | 'project';
/** `files` may name one of these roots; a bare path means `factory`. */
export type DependencyRoot = 'factory' | 'global' | 'project';

export interface WorkflowRoot {
  layer: WorkflowLayer;
  /** Directory holding `<id>.md` for this layer. */
  path: string;
}

export interface WorkflowSourceRef {
  kind: WorkflowLayer;
  root_id: string;
  path: string;
  /** sha256 of the raw source file (frontmatter included). */
  sha256: string;
}

export interface WorkflowDependencyRootInfo {
  id: DependencyRoot;
  kind: DependencyRoot;
  /** Absolute path of the install root on this machine. */
  path: string;
}

export interface WorkflowDependencyFile {
  root: DependencyRoot;
  path: string;
  sha256: string;
}

export interface WorkflowDefinition {
  id: string;
  title: string;
  when: string;
  /** `<layer>@<frontmatter version>`, e.g. `builtin@1.0.0`. */
  version: string;
  base?: string;
  body: string;
  body_sha256: string;
  source: WorkflowSourceRef;
  shadowed: WorkflowSourceRef[];
  requires: string[];
  forbids: string[];
  files: string[];
  tools: string[];
  dependencies: {
    roots: WorkflowDependencyRootInfo[];
    files: WorkflowDependencyFile[];
    tools: string[];
  };
  /** Flat projection of the merged requires/forbids for existing consumers. */
  host_requirements: { requires: string[]; forbids: { action: string; source_line: number }[] };
  /** The workflow root this definition came from. */
  root: { id: string; kind: WorkflowLayer; path: string };
}

export interface WorkflowSummary {
  id: string;
  title: string;
  when: string;
  version: string;
  base?: string;
  source: WorkflowSourceRef;
  shadowed: WorkflowSourceRef[];
  requires: string[];
  forbids: string[];
  supported?: boolean;
  missing_capabilities?: string[];
  error?: string;
}

export interface WorkflowRoots {
  builtin: string;
  global: string;
  project: string;
  /** Roots that `files` entries resolve against, keyed by id. */
  dependency: Record<DependencyRoot, string>;
}

export interface ResolveOptions {
  /** Runtime worker capabilities (`subagents`, `role_models`, `ui_control`, …). */
  runtimeCapabilities?: readonly string[] | null;
  /** Root overrides; tests and embedded callers use these instead of the real layers. */
  roots?: WorkflowRoots;
}

export interface IndexedWorkflow {
  id: string;
  source: WorkflowSourceRef;
  /** Raw source text, so one index serves list and resolve without re-reading. */
  text: string;
  shadowed: WorkflowSourceRef[];
}

export interface WorkflowIndex {
  roots: WorkflowRoots;
  entries: Map<string, IndexedWorkflow>;
}

export interface ResolvedRefSummary {
  ref: string;
  version: string;
  body_sha256: string;
  dependencies_sha256: string;
  host_requirements: unknown;
}

const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const VERSION_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$/;
const DEPENDENCY_ROOT_PATTERN = /^(factory|global|project):/;
const FRONTMATTER_KEYS: Record<string, true> = {
  id: true,
  title: true,
  when: true,
  version: true,
  base: true,
  requires: true,
  forbids: true,
  files: true,
  tools: true,
};
const BASE_MARKER = (id: string) => `<!-- base: ${id} -->`;

type BunYamlApi = { YAML: { parse: (text: string) => unknown } };

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function inside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel.length > 0 && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function failure(code: string, message: string): CliError {
  return new CliError(code, message, { exitCode: EXIT.error });
}

function union(...lists: readonly (readonly string[])[]): string[] {
  const out = new Set<string>();
  for (const list of lists) for (const item of list) out.add(item);
  return [...out].sort();
}

/** `$FACTORY_HOME` (default `~`) holds the global layer; tests point it somewhere disposable. */
export function factoryHome(): string {
  const override = process.env.FACTORY_HOME;
  return resolve(override && override.trim().length > 0 ? override : homedir());
}

export function assertWorkflowId(value: unknown, path = 'id'): string {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
    throw new CliError('invalid_workflow', `${path} 必须匹配 ^[a-z0-9][a-z0-9-]*$（当前 ${JSON.stringify(value)}）`, {
      exitCode: EXIT.usage,
    });
  }
  return value;
}

/** The three layers and the three `files` roots, resolved against this machine. */
export function workflowRoots(project: string): WorkflowRoots {
  const projectRoot = resolve(project);
  const factory = factoryRoot(projectRoot);
  const home = factoryHome();
  return {
    builtin: join(factory, 'workflows'),
    global: join(home, '.factory', 'workflows'),
    project: join(projectRoot, '.factory', 'workflows'),
    dependency: {
      factory,
      global: join(home, '.factory'),
      project: projectRoot,
    },
  };
}

export function sourceRoots(roots: WorkflowRoots): WorkflowRoot[] {
  return [
    { layer: 'builtin', path: roots.builtin },
    { layer: 'global', path: roots.global },
    { layer: 'project', path: roots.project },
  ];
}

function layerContainer(layer: WorkflowLayer, roots: WorkflowRoots): string {
  return roots.dependency[layer === 'builtin' ? 'factory' : layer];
}

/**
 * macOS `/tmp` is a symlink to `/private/tmp`, so containment must compare
 * resolved paths: realpath when it exists, the plain absolute path otherwise.
 */
function resolvedPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * A layer directory is usable only when it is a real directory inside its own
 * container; a symlinked `.factory/workflows` pointing elsewhere is an escape,
 * not a convenience. Missing is an empty layer, not an error.
 */
function readLayerDir(layer: WorkflowLayer, roots: WorkflowRoots): { dir: string; ids: string[] } | null {
  const root = sourceRoots(roots).find((item) => item.layer === layer)!;
  const container = resolvedPath(layerContainer(layer, roots));
  let stat;
  try {
    stat = statSync(root.path);
  } catch (error) {
    if (isMissing(error)) return null;
    throw failure('workflow_file_missing', `无法读取 ${root.path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!stat.isDirectory()) throw failure('workflow_path_escape', `${root.path} 不是目录`);
  const real = realpathSync(root.path);
  if (!inside(container, real)) {
    throw failure('workflow_path_escape', `${root.path} 指向 ${container} 之外: ${real}`);
  }
  const ids: string[] = [];
  for (const entry of readdirSync(real, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || !entry.name.endsWith('.md')) continue;
    const id = entry.name.slice(0, -3);
    if (ID_PATTERN.test(id)) ids.push(id);
  }
  return { dir: real, ids: ids.sort() };
}

/** One source file: `<dir>/<id>.md`, a regular file that really lives in the layer. */
function readSource(dir: string, id: string): { path: string; text: string } | null {
  const candidate = join(dir, `${id}.md`);
  let real: string;
  try {
    if (!statSync(candidate).isFile()) throw failure('workflow_file_missing', `${candidate} 不是文件`);
    real = realpathSync(candidate);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error instanceof CliError
      ? error
      : failure('workflow_file_missing', `${candidate} 无法读取: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!inside(dir, real)) throw failure('workflow_path_escape', `${candidate} 指向 ${dir} 之外: ${real}`);
  return { path: real, text: readFileSync(real, 'utf8') };
}

/**
 * Merge the three layers by id: project > global > builtin. Reading stops at
 * the first hit (resolve never needs the others), but provenance records every
 * shadowed source, which is what makes an override auditable.
 */
export function readWorkflowIndex(project: string, roots?: WorkflowRoots): WorkflowIndex {
  const resolvedRoots = roots ?? workflowRoots(project);
  const entries = new Map<string, IndexedWorkflow>();
  for (const layer of ['project', 'global', 'builtin'] as const) {
    const found = readLayerDir(layer, resolvedRoots);
    if (found === null) continue;
    for (const id of found.ids) {
      const file = readSource(found.dir, id);
      if (file === null) continue;
      const ref: WorkflowSourceRef = { kind: layer, root_id: layer, path: file.path, sha256: sha256(file.text) };
      const existing = entries.get(id);
      if (existing) existing.shadowed.push(ref);
      else entries.set(id, { id, source: ref, text: file.text, shadowed: [] });
    }
  }
  return { roots: resolvedRoots, entries };
}

interface WorkflowMeta {
  id: string;
  title: string;
  when: string;
  version: string;
  base?: string;
  requires: string[];
  forbids: string[];
  files: string[];
  tools: string[];
}

interface ParsedSource {
  meta: WorkflowMeta;
  body: string;
  /** 1-based line of each action declared under `forbids`. */
  forbidLines: Map<string, number>;
}

function stringList(value: unknown, key: string, id: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.trim().length === 0)) {
    throw failure('invalid_workflow', `workflow '${id}' 的 ${key} 必须是字符串数组（无需求写 []）`);
  }
  return (value as string[]).map((item) => item.trim());
}

function splitFrontmatter(id: string, text: string): { yaml: string | null; body: string } {
  const opening = /^---[ \t]*\r?\n/.exec(text);
  if (!opening) return { yaml: null, body: text };
  const rest = text.slice(opening[0].length);
  const closing = /^---[ \t]*(?:\r?\n|$)/m.exec(rest);
  if (!closing) throw failure('invalid_workflow', `workflow '${id}' 的 frontmatter 未闭合`);
  return { yaml: rest.slice(0, closing.index), body: rest.slice(closing.index + closing[0].length) };
}

function parseSource(id: string, text: string): ParsedSource {
  const { yaml, body } = splitFrontmatter(id, text);
  let raw: unknown = {};
  if (yaml !== null) {
    try {
      raw = (Bun as unknown as BunYamlApi).YAML.parse(yaml) ?? {};
    } catch (cause) {
      throw failure('invalid_workflow', `workflow '${id}' 的 frontmatter 不是合法 YAML: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }
  if (!isPlainObject(raw)) throw failure('invalid_workflow', `workflow '${id}' 的 frontmatter 必须是映射`);
  const unknownKeys = Object.keys(raw).filter((key) => FRONTMATTER_KEYS[key] !== true);
  if (unknownKeys.length > 0) {
    throw failure(
      'invalid_workflow',
      `workflow '${id}' 的 frontmatter 含未知字段: ${unknownKeys.join(', ')}（只接受 ${Object.keys(FRONTMATTER_KEYS).join('/')}）`,
    );
  }

  const declaredId = raw.id === undefined ? id : raw.id;
  if (typeof declaredId !== 'string' || declaredId !== id) {
    throw failure('invalid_workflow', `workflow '${id}' 的 frontmatter id 必须与文件名一致（当前 ${JSON.stringify(declaredId)}）`);
  }
  const title = raw.title === undefined ? id : raw.title;
  const when = raw.when === undefined ? title : raw.when;
  if (typeof title !== 'string' || title.trim().length === 0) {
    throw failure('invalid_workflow', `workflow '${id}' 的 title 必须是非空字符串`);
  }
  if (typeof when !== 'string' || when.trim().length === 0) {
    throw failure('invalid_workflow', `workflow '${id}' 的 when 必须是非空字符串`);
  }
  const version = raw.version === undefined ? '1.0.0' : raw.version;
  if (typeof version !== 'string' || !VERSION_PATTERN.test(version)) {
    throw failure('invalid_workflow', `workflow '${id}' 的 version 必须是 1.0.0 形式（当前 ${JSON.stringify(version)}）`);
  }
  let base: string | undefined;
  if (raw.base !== undefined) {
    if (typeof raw.base !== 'string' || !ID_PATTERN.test(raw.base)) {
      throw failure('invalid_workflow', `workflow '${id}' 的 base 必须是裸 workflow id（当前 ${JSON.stringify(raw.base)}）`);
    }
    base = raw.base;
  }

  // Frontmatter line 1 is the opening `---`, so a YAML line index i is line i + 2.
  const forbidLines = new Map<string, number>();
  const lines = yaml === null ? [] : yaml.split('\n');
  let inForbids = false;
  lines.forEach((line, index) => {
    if (/^\s*forbids\s*:/.test(line)) {
      inForbids = true;
      return;
    }
    if (/^\S/.test(line)) {
      inForbids = false;
      return;
    }
    const match = inForbids ? /^\s*-\s*["']?([A-Za-z0-9_.:-]+)["']?\s*$/.exec(line) : null;
    if (match) forbidLines.set(match[1]!, index + 2);
  });

  const trimmedBody = body.replace(/^\r?\n+/, '').trimEnd();
  if (trimmedBody.length === 0) throw failure('invalid_workflow', `workflow '${id}' 的正文为空：正文必须给出可执行方法`);

  return {
    meta: {
      id,
      title: title.trim(),
      when: when.trim(),
      version,
      ...(base === undefined ? {} : { base }),
      requires: stringList(raw.requires, 'requires', id),
      forbids: stringList(raw.forbids, 'forbids', id),
      files: stringList(raw.files, 'files', id),
      tools: stringList(raw.tools, 'tools', id),
    },
    body: trimmedBody,
    forbidLines,
  };
}

/** Parse and validate one source text; import and resolution share this shape. */
export function parseWorkflowSource(id: string, text: string): { meta: WorkflowMeta; body: string } {
  const parsed = parseSource(id, text);
  return { meta: parsed.meta, body: parsed.body };
}

/** `root:path` prefix; a bare path resolves under the Factory skill root. */
export function parseDependencyPath(declared: string): { root: DependencyRoot; path: string } {
  const match = DEPENDENCY_ROOT_PATTERN.exec(declared);
  const root = (match ? match[1] : 'factory') as DependencyRoot;
  const path = (match ? declared.slice(match[0].length) : declared).replace(/^\/+/, '');
  if (path.length === 0) throw failure('invalid_workflow', `依赖文件路径为空: ${JSON.stringify(declared)}`);
  if (isAbsolute(path) || path.split('/').includes('..')) {
    throw failure('workflow_path_escape', `依赖文件路径必须是相对路径且不能越根: ${declared}`);
  }
  return { root, path };
}

function dependencyClosure(
  declared: readonly string[],
  roots: WorkflowRoots,
): { roots: WorkflowDependencyRootInfo[]; files: WorkflowDependencyFile[] } {
  const used = new Map<DependencyRoot, WorkflowDependencyRootInfo>();
  const files: WorkflowDependencyFile[] = [];
  for (const entry of declared) {
    const parsed = parseDependencyPath(entry);
    const rootPath = resolvedPath(roots.dependency[parsed.root]);
    const absolute = resolve(rootPath, parsed.path);
    if (!inside(rootPath, absolute)) throw failure('workflow_path_escape', `依赖文件越出 ${parsed.root} 根: ${entry}`);
    let real: string;
    try {
      real = realpathSync(absolute);
      if (!statSync(real).isFile()) throw failure('workflow_dependency_missing', `依赖不是文件: ${entry}`);
    } catch (error) {
      if (error instanceof CliError) throw error;
      throw failure(
        'workflow_dependency_missing',
        `依赖文件${isMissing(error) ? '不存在' : '无法读取'}: ${entry}（${absolute}）`,
      );
    }
    if (!inside(rootPath, real)) throw failure('workflow_path_escape', `依赖文件指向 ${parsed.root} 根之外: ${entry}`);
    used.set(parsed.root, { id: parsed.root, kind: parsed.root, path: rootPath });
    files.push({ root: parsed.root, path: parsed.path, sha256: sha256(readFileSync(real, 'utf8')) });
  }
  return {
    roots: [...used.values()].sort((a, b) => a.id.localeCompare(b.id)),
    files: files.sort((a, b) => (a.root === b.root ? a.path.localeCompare(b.path) : a.root.localeCompare(b.root))),
  };
}

function composeBody(wrapper: string, baseId: string, baseBody: string): string {
  return `${wrapper}\n\n${BASE_MARKER(baseId)}\n${baseBody.trim()}\n`;
}

export function resolveWorkflow(project: string, id: string, options: ResolveOptions = {}): WorkflowDefinition {
  return resolveFromIndex(readWorkflowIndex(project, options.roots), id, options);
}

/**
 * Resolve one id through the merged index, following explicit `base` only.
 * `chain` detects a cycle before it recurses forever.
 */
export function resolveFromIndex(index: WorkflowIndex, id: string, options: ResolveOptions = {}): WorkflowDefinition {
  const resolveNode = (current: string, chain: string[]): { definition: WorkflowDefinition; forbidLines: Map<string, number> } => {
    assertWorkflowId(current);
    const entry = index.entries.get(current);
    if (!entry) {
      const searched = sourceRoots(index.roots).map((root) => root.path).join(', ');
      throw failure('workflow_not_found', `找不到 workflow '${current}'（已查找: ${searched}）`);
    }
    if (chain.includes(current)) {
      throw failure('workflow_base_cycle', `workflow 继承成环: ${[...chain, current].join(' -> ')}`);
    }
    const parsed = parseSource(current, entry.text);
    const own = parsed.meta;
    let body = parsed.body;
    const requires = [...own.requires];
    const forbids = [...own.forbids];
    const files = [...own.files];
    const tools = [...own.tools];
    let forbidLines = new Map(parsed.forbidLines);
    if (own.base !== undefined) {
      const base = resolveNode(own.base, [...chain, current]);
      body = composeBody(body, own.base, base.definition.body);
      requires.push(...base.definition.requires);
      forbids.push(...base.definition.forbids);
      files.push(...base.definition.files);
      tools.push(...base.definition.tools);
      // Keep the base's line for every action it declared; own declarations win.
      forbidLines = new Map([...base.forbidLines, ...forbidLines]);
    }
    const closure = dependencyClosure(files, index.roots);
    const mergedRequires = union(requires);
    const mergedForbids = union(forbids);
    const definition: WorkflowDefinition = {
      id: own.id,
      title: own.title,
      when: own.when,
      version: `${entry.source.kind}@${own.version}`,
      ...(own.base === undefined ? {} : { base: own.base }),
      body,
      body_sha256: sha256(body),
      source: entry.source,
      shadowed: [...entry.shadowed],
      requires: mergedRequires,
      forbids: mergedForbids,
      files: union(files),
      tools: union(tools),
      dependencies: { roots: closure.roots, files: closure.files, tools: union(tools) },
      host_requirements: {
        requires: mergedRequires,
        forbids: mergedForbids.map((action) => ({ action, source_line: forbidLines.get(action) ?? 1 })),
      },
      root: { id: entry.source.kind, kind: entry.source.kind, path: dirname(entry.source.path) },
    };
    return { definition, forbidLines };
  };
  return resolveNode(id, []).definition;
}

/**
 * Every effective workflow, one entry per id after layer merge. A workflow that
 * fails to resolve is reported in place (`error`, `supported: false`) instead of
 * hiding the rest of the list.
 */
export function listWorkflows(project: string, options: ResolveOptions = {}): WorkflowSummary[] {
  const index = readWorkflowIndex(project, options.roots);
  return [...index.entries.keys()].sort().map((id) => {
    const entry = index.entries.get(id)!;
    try {
      const definition = resolveFromIndex(index, id, options);
      const missing = options.runtimeCapabilities == null
        ? []
        : definition.requires.filter((ability) => !options.runtimeCapabilities!.includes(ability));
      return {
        id,
        title: definition.title,
        when: definition.when,
        version: definition.version,
        ...(definition.base === undefined ? {} : { base: definition.base }),
        source: entry.source,
        shadowed: [...entry.shadowed],
        requires: definition.requires,
        forbids: definition.forbids,
        ...(options.runtimeCapabilities == null
          ? {}
          : { supported: missing.length === 0, missing_capabilities: missing }),
      };
    } catch (error) {
      return {
        id,
        title: id,
        when: '',
        version: `${entry.source.kind}@invalid`,
        source: entry.source,
        shadowed: [...entry.shadowed],
        requires: [],
        forbids: [],
        supported: false,
        missing_capabilities: [],
        error: error instanceof CliError ? `${error.code}: ${error.message}` : String(error),
      };
    }
  });
}

/** Resolve service references without throwing: unsupported refs are reported by ref. */
export function resolveRefs(
  project: string,
  refs: readonly string[],
  options: ResolveOptions = {},
): { resolved: ResolvedRefSummary[]; unsupported: { ref: string; reason: string }[]; definitions: WorkflowDefinition[] } {
  const index = readWorkflowIndex(project, options.roots);
  const resolved: ResolvedRefSummary[] = [];
  const unsupported: { ref: string; reason: string }[] = [];
  const definitions: WorkflowDefinition[] = [];
  for (const ref of refs) {
    try {
      const definition = resolveFromIndex(index, ref, options);
      resolved.push({
        ref,
        version: definition.version,
        body_sha256: definition.body_sha256,
        dependencies_sha256: sha256(stableJson(definition.dependencies)),
        host_requirements: definition.host_requirements,
      });
      definitions.push(definition);
    } catch (error) {
      unsupported.push({
        ref,
        reason: error instanceof CliError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { resolved, unsupported, definitions };
}

/** Deterministic JSON with sorted keys: digests never depend on key order. */
export function stableJson(value: unknown): string {
  const walk = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(walk);
    if (!isPlainObject(input)) return input;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(input).sort()) out[key] = walk(input[key]);
    return out;
  };
  return JSON.stringify(walk(value));
}
