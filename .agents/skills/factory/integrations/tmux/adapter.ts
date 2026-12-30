/**
 * Factory IO integration: tmux — runtime (start / status / result / send / capture / cancel / release).
 *
 * One AdapterRequest JSON on stdin, exactly one AdapterResponse JSON on stdout.
 * Every tmux command and target file operation funnels through ONE injectable
 * executor (`exec(target, argv, opts)`) using direct argv arrays — zero shell
 * interpolation or shell injection.
 *
 * State layout on target (parity with Tern):
 *   <root>/.factory-state/tmux/<run.id>/
 *     record.json      provider-owned run record (digest, generation, session/window/pane ids)
 *     lifecycle.lock/  atomic mkdir per-run guard with holder.json
 *     prompt.txt       rendered prompt passed to the worker
 *     report.json      worker output report read by `result` / `status`
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { stableJson } from '../../scripts/lib/adapter.ts';
import { configPathFor, loadMergedConfigRaw } from '../../scripts/lib/config.ts';
import { isPlainObject } from '../../scripts/lib/types.ts';
import { requireIsolatedWorkspace } from '../../scripts/engine/workspace.mjs';

type Obj = Record<string, unknown>;

export class Failure extends Error {
  readonly code: string;
  readonly outcome: 'none' | 'unknown';
  constructor(code: string, message: string, outcome: 'none' | 'unknown' = 'none') {
    super(message);
    this.name = 'Failure';
    this.code = code;
    this.outcome = outcome;
  }
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type TargetExecutor = (
  target: TmuxTarget,
  argv: string[],
  opts?: { stdin?: string; timeoutMs?: number },
) => Promise<ExecResult>;

export interface TmuxTarget {
  id: string;
  host: string;
  root?: string;
  session?: string;
  socket_name?: string;
  socket_path?: string;
  capacity?: number;
}

export interface TmuxDevelopmentOptions {
  target?: string;
  targets?: string[];
  interactive?: boolean;
}

export interface TmuxConfig {
  targets: TmuxTarget[];
  session?: string;
  tmuxPath: string;
  agyPath: string;
  ompPath: string;
  codexPath: string;
  claudePath: string;
  options: { development: TmuxDevelopmentOptions };
}

export interface RunAddress {
  provider: 'tmux';
  target: string;
  id: string;
}

export interface TmuxPaneInfo {
  session: string;
  windowId: string;
  paneId: string;
  dead: boolean;
  deadStatus: number | null;
  pid: number | null;
  currentCommand: string;
  currentPath: string;
  factoryRunId: string | null;
  factoryGeneration: number | null;
}

export interface AdapterDeps {
  exec: TargetExecutor;
  requireIsolatedWorktree: (opts: { repo: string; worktree: string; purpose: string }) => void;
}

const TIMEOUT_QUICK = 20_000;
const TIMEOUT_CREATE = 60_000;
const RUN_DIR_NAME = '.factory-state/tmux';
const DEFAULT_ROOT_DIR_NAME = '.factoryio';
const LOCK_DIR_NAME = 'lifecycle.lock';
const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SESSION_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const TARGET_PANE_RE = /^%[0-9]+$/;
const TARGET_WINDOW_RE = /^@[0-9]+$/;

const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

const str = (v: unknown, key: string): string => {
  if (typeof v !== 'string' || !v.trim()) throw new Failure('input', `${key} must be a non-empty string`);
  return v.trim();
};

function assertSafeArg(value: unknown, key: string): string {
  if (typeof value !== 'string' || value.length === 0 || /[\u0000]/.test(value)) {
    throw new Failure('input', `${key} must be a non-empty string without NUL bytes`);
  }
  return value;
}

function assertContainedPath(value: unknown, key: string): string {
  if (typeof value !== 'string') throw new Failure('config', `${key} must be an absolute contained path`);
  const cleaned = value.replace(/\/+$/, '');
  if (
    !cleaned.startsWith('/')
    || cleaned === '/'
    || /[\u0000\r\n]/.test(cleaned)
    || cleaned.split('/').some((part) => part === '.' || part === '..')
  ) {
    throw new Failure('config', `${key} must be an absolute contained path`);
  }
  return cleaned;
}

function validateRunId(id: string): void {
  if (!RUN_ID_RE.test(id)) {
    throw new Failure('input', `run.id ${JSON.stringify(id)} must match ${RUN_ID_RE}`);
  }
}

function sanitizeSessionName(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  if (!cleaned || !SESSION_NAME_RE.test(cleaned)) {
    return 'factory-session';
  }
  return cleaned;
}

function sanitizeWindowName(raw: string): string {
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 48);
  return cleaned || 'worker';
}

function joinPath(...parts: string[]): string {
  return parts.join('/');
}

async function runLocalProcess(argv: string[], opts?: { stdin?: string; timeoutMs?: number }): Promise<ExecResult> {
  const proc = Bun.spawn(argv, {
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: opts?.stdin !== undefined ? 'pipe' : 'ignore',
  });
  let timedOut = false;
  const timer = opts?.timeoutMs
    ? setTimeout(() => {
        timedOut = true;
        try {
          proc.kill();
        } catch {
          // ignore
        }
      }, opts.timeoutMs)
    : undefined;
  try {
    if (opts?.stdin !== undefined && proc.stdin) {
      proc.stdin.write(opts.stdin);
      proc.stdin.end();
    }
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (timedOut) throw new Failure('provider', `command timed out after ${opts?.timeoutMs}ms: ${argv[0]}`);
    return { stdout, stderr, exitCode };
  } finally {
    clearTimeout(timer);
  }
}

export const defaultTargetExecutor: TargetExecutor = (target, argv, opts) => {
  if (target.host === 'local') {
    return runLocalProcess(argv, opts);
  }
  const remote = argv.map(shellQuote).join(' ');
  return runLocalProcess(['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '--', target.host, remote], opts);
};

// ----------------------------------------------------------------- config

function parseOptions(raw: unknown, targets: TmuxTarget[]): { development: TmuxDevelopmentOptions } {
  const development: TmuxDevelopmentOptions = {};
  if (raw === undefined) return { development };
  if (!isPlainObject(raw)) throw new Failure('config', 'integrations.tmux.options must be a mapping');
  for (const key of Object.keys(raw)) {
    if (key !== 'development') throw new Failure('config', `integrations.tmux.options.${key} is not a known option`);
  }
  const dev = raw.development;
  if (dev !== undefined) {
    if (!isPlainObject(dev)) throw new Failure('config', 'integrations.tmux.options.development must be a mapping');
    for (const key of Object.keys(dev)) {
      if (!['target', 'targets', 'interactive'].includes(key)) {
        throw new Failure('config', `integrations.tmux.options.development.${key} is not a known option`);
      }
    }
    if (dev.target !== undefined) {
      const id = str(dev.target, 'integrations.tmux.options.development.target');
      if (!targets.some((t) => t.id === id)) {
        throw new Failure('config', `integrations.tmux.options.development.target ${id} is not a configured target id`);
      }
      development.target = id;
    }
    if (dev.targets !== undefined) {
      if (!Array.isArray(dev.targets) || dev.targets.length === 0) {
        throw new Failure('config', 'integrations.tmux.options.development.targets must be a non-empty array');
      }
      const parsed: string[] = [];
      for (const [i, item] of dev.targets.entries()) {
        const id = str(item, `integrations.tmux.options.development.targets[${i}]`);
        if (!targets.some((t) => t.id === id)) {
          throw new Failure('config', `integrations.tmux.options.development.targets[${i}] ${id} is not a configured target id`);
        }
        if (!parsed.includes(id)) parsed.push(id);
      }
      development.targets = parsed;
    }
    if (dev.interactive !== undefined) {
      if (typeof dev.interactive !== 'boolean') {
        throw new Failure('config', 'integrations.tmux.options.development.interactive must be a boolean');
      }
      development.interactive = dev.interactive;
    }
  }
  return { development };
}

export function parseConfig(raw: unknown): TmuxConfig {
  const cfg = isPlainObject(raw) ? raw : {};
  const known = new Set([
    'targets',
    'session',
    'tmux_path',
    'agy_path',
    'omp_path',
    'codex_path',
    'claude_path',
    'options',
  ]);
  for (const key of Object.keys(cfg)) {
    if (!known.has(key)) throw new Failure('config', `integrations.tmux.${key} is not a known option`);
  }
  const targetsRaw = cfg.targets ?? [{ id: 'local', host: 'local' }];
  if (!Array.isArray(targetsRaw) || targetsRaw.length === 0) {
    throw new Failure('config', 'integrations.tmux.targets must be a non-empty array');
  }
  const targets: TmuxTarget[] = targetsRaw.map((entry, idx) => {
    if (!isPlainObject(entry)) throw new Failure('config', `targets[${idx}] must be an object`);
    for (const key of Object.keys(entry)) {
      if (!['id', 'host', 'root', 'session', 'socket_name', 'socket_path', 'capacity'].includes(key)) {
        throw new Failure('config', `targets[${idx}].${key} is not a known option`);
      }
    }
    const id = str(entry.id, `targets[${idx}].id`);
    const host = str(entry.host, `targets[${idx}].host`);
    if (/[\s\u0000-\u001f\u007f]/.test(host)) {
      throw new Failure('config', `targets[${idx}].host must not contain whitespace or control characters`);
    }
    const root = entry.root === undefined ? undefined : assertContainedPath(entry.root, `targets[${idx}].root`);
    const session = entry.session === undefined ? undefined : sanitizeSessionName(str(entry.session, `targets[${idx}].session`));
    const socketName = entry.socket_name === undefined ? undefined : str(entry.socket_name, `targets[${idx}].socket_name`);
    if (socketName && !/^[A-Za-z0-9._-]+$/.test(socketName)) {
      throw new Failure('config', `targets[${idx}].socket_name must match ^[A-Za-z0-9._-]+$`);
    }
    const socketPath = entry.socket_path === undefined ? undefined : assertContainedPath(entry.socket_path, `targets[${idx}].socket_path`);
    if (socketName && socketPath) {
      throw new Failure('config', `targets[${idx}] cannot set both socket_name and socket_path`);
    }
    let capacity: number | undefined;
    if (entry.capacity !== undefined) {
      if (typeof entry.capacity !== 'number' || !Number.isInteger(entry.capacity) || entry.capacity < 1) {
        throw new Failure('config', `targets[${idx}].capacity must be a positive integer`);
      }
      capacity = entry.capacity;
    }
    return {
      id,
      host,
      ...(root !== undefined ? { root } : {}),
      ...(session !== undefined ? { session } : {}),
      ...(socketName !== undefined ? { socket_name: socketName } : {}),
      ...(socketPath !== undefined ? { socket_path: socketPath } : {}),
      ...(capacity !== undefined ? { capacity } : {}),
    };
  });
  if (new Set(targets.map((t) => t.id)).size !== targets.length) {
    throw new Failure('config', 'integrations.tmux.targets ids must be unique');
  }
  const session = cfg.session === undefined ? undefined : sanitizeSessionName(str(cfg.session, 'integrations.tmux.session'));
  for (const key of ['tmux_path', 'agy_path', 'omp_path', 'codex_path', 'claude_path']) {
    const val = cfg[key];
    if (val !== undefined && (typeof val !== 'string' || !val.trim() || /[\u0000\r\n=]/.test(val))) {
      throw new Failure('config', `${key} must be a non-empty executable path or name without "=" or control characters`);
    }
  }
  return {
    targets,
    ...(session !== undefined ? { session } : {}),
    tmuxPath: typeof cfg.tmux_path === 'string' ? cfg.tmux_path.trim() : 'tmux',
    agyPath: typeof cfg.agy_path === 'string' ? cfg.agy_path.trim() : 'agy',
    ompPath: typeof cfg.omp_path === 'string' ? cfg.omp_path.trim() : 'omp',
    codexPath: typeof cfg.codex_path === 'string' ? cfg.codex_path.trim() : 'codex',
    claudePath: typeof cfg.claude_path === 'string' ? cfg.claude_path.trim() : 'claude',
    options: parseOptions(cfg.options, targets),
  };
}

async function resolveRequestConfig(req: Obj): Promise<{ cfg: TmuxConfig; factory: Obj }> {
  const explicit = isPlainObject(req.config) && Object.keys(req.config).length > 0 ? req.config : null;
  if (explicit !== null) {
    return {
      cfg: parseConfig(explicit),
      factory: isPlainObject(req.factory) ? req.factory : { name: 'factory-engine' },
    };
  }
  const project = typeof req.project === 'string' && req.project.trim() ? req.project.trim() : null;
  if (project !== null && existsSync(configPathFor(project))) {
    const merged = await loadMergedConfigRaw(project);
    if (isPlainObject(merged)) {
      const integrations = isPlainObject(merged.integrations) ? merged.integrations : {};
      const tmuxCfg = isPlainObject(integrations.tmux) ? integrations.tmux : {};
      return { cfg: parseConfig(tmuxCfg), factory: merged };
    }
  }
  return {
    cfg: parseConfig({}),
    factory: isPlainObject(req.factory) ? req.factory : { name: 'factory-engine' },
  };
}

function projectBucket(factory: unknown): string {
  const name = isPlainObject(factory) && typeof factory.name === 'string' ? factory.name.trim() : '';
  if (!name) return 'factory-engine';
  if (name === '.' || name === '..' || /[\/\\\u0000\r\n]/.test(name)) {
    throw new Failure('config', `factory.name ${JSON.stringify(name)} is not a single path segment; set targets[].root explicitly`);
  }
  return name;
}

async function targetHome(exec: TargetExecutor, target: TmuxTarget): Promise<string> {
  if (target.host === 'local') {
    const localHome = process.env.HOME?.trim() || homedir();
    if (localHome) return assertContainedPath(localHome, 'HOME');
  }
  const res = await execOn(exec, target, ['printenv', 'HOME'], { timeoutMs: TIMEOUT_QUICK });
  if (res.exitCode !== 0 || !res.stdout.trim()) {
    throw new Failure('config', `targets[].root is required: HOME is not readable on ${target.host}`);
  }
  return assertContainedPath(res.stdout.trim(), `HOME on ${target.host}`);
}

async function resolveRoot(
  exec: TargetExecutor,
  target: TmuxTarget,
  factory: unknown,
  explicitRoot?: string,
): Promise<string> {
  if (explicitRoot !== undefined) return assertContainedPath(explicitRoot, 'root');
  if (target.root !== undefined) return target.root;
  const bucket = projectBucket(factory);
  const scope = `${await targetHome(exec, target)}/${DEFAULT_ROOT_DIR_NAME}`;
  return `${scope}/${bucket}`;
}

async function targetFor(
  exec: TargetExecutor,
  cfg: TmuxConfig,
  rawTarget: unknown,
  factory: unknown,
  explicitRoot?: string,
): Promise<TmuxTarget & { root: string }> {
  const id = typeof rawTarget === 'string' && rawTarget.trim()
    ? rawTarget.trim()
    : (cfg.options.development.target ?? cfg.targets[0]!.id);
  const configured = cfg.targets.find((t) => t.id === id);
  if (!configured) throw new Failure('target', `no tmux target configured for run.target ${JSON.stringify(id)}`);
  return { ...configured, root: await resolveRoot(exec, configured, factory, explicitRoot) };
}

// ----------------------------------------------------------------- exec & fs helpers

async function execOn(
  exec: TargetExecutor,
  target: TmuxTarget,
  argv: string[],
  opts?: { stdin?: string; timeoutMs?: number },
  writing = false,
): Promise<ExecResult> {
  try {
    return await exec(target, argv, opts);
  } catch (error) {
    throw new Failure(
      'provider',
      `${argv[0]} failed on ${target.id}: ${error instanceof Error ? error.message : String(error)}`,
      writing ? 'unknown' : 'none',
    );
  }
}

function tmuxArgv(cfg: TmuxConfig, target: TmuxTarget, args: string[]): string[] {
  const prefix: string[] = [cfg.tmuxPath];
  if (target.socket_name) prefix.push('-L', target.socket_name);
  else if (target.socket_path) prefix.push('-S', target.socket_path);
  return [...prefix, ...args];
}

async function tmuxOn(
  exec: TargetExecutor,
  target: TmuxTarget,
  cfg: TmuxConfig,
  args: string[],
  opts?: { stdin?: string; timeoutMs?: number },
  writing = false,
): Promise<ExecResult> {
  const res = await execOn(exec, target, tmuxArgv(cfg, target, args), opts, writing);
  if (res.exitCode !== 0) {
    throw new Failure(
      'provider',
      `tmux ${args[0]} exited ${res.exitCode}: ${res.stderr.trim() || res.stdout.trim()}`,
      writing ? 'unknown' : 'none',
    );
  }
  return res;
}

async function readFileOn(exec: TargetExecutor, target: TmuxTarget, path: string): Promise<string | null> {
  const res = await execOn(exec, target, ['cat', path], { timeoutMs: TIMEOUT_QUICK });
  return res.exitCode === 0 ? res.stdout : null;
}

async function readJsonOn(exec: TargetExecutor, target: TmuxTarget, path: string): Promise<Obj | null> {
  const text = await readFileOn(exec, target, path);
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function writeFileOn(exec: TargetExecutor, target: TmuxTarget, path: string, content: string): Promise<void> {
  const dir = path.slice(0, path.lastIndexOf('/'));
  const mk = await execOn(exec, target, ['mkdir', '-p', dir], { timeoutMs: TIMEOUT_QUICK }, true);
  if (mk.exitCode !== 0) {
    throw new Failure('provider', `mkdir ${dir} exited ${mk.exitCode}: ${mk.stderr.trim()}`, 'unknown');
  }
  const tmpPath = `${path}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  const wr = await execOn(exec, target, ['tee', tmpPath], { stdin: content, timeoutMs: TIMEOUT_QUICK }, true);
  if (wr.exitCode !== 0) {
    await execOn(exec, target, ['rm', '-f', tmpPath], { timeoutMs: TIMEOUT_QUICK }, true).catch(() => undefined);
    throw new Failure('provider', `write ${path} exited ${wr.exitCode}: ${wr.stderr.trim()}`, 'unknown');
  }
  const mv = await execOn(exec, target, ['mv', '-f', tmpPath, path], { timeoutMs: TIMEOUT_QUICK }, true);
  if (mv.exitCode !== 0) {
    await execOn(exec, target, ['rm', '-f', tmpPath], { timeoutMs: TIMEOUT_QUICK }, true).catch(() => undefined);
    throw new Failure('provider', `rename ${tmpPath} -> ${path} exited ${mv.exitCode}: ${mv.stderr.trim()}`, 'unknown');
  }
}

// ----------------------------------------------------------------- per-run lock

interface RunLock {
  dir: string;
  token: string;
}

async function acquireRunLock(exec: TargetExecutor, target: TmuxTarget, runDir: string, runId: string): Promise<RunLock> {
  const dir = joinPath(runDir, LOCK_DIR_NAME);
  const mkParent = await execOn(exec, target, ['mkdir', '-p', runDir], { timeoutMs: TIMEOUT_QUICK }, true);
  if (mkParent.exitCode !== 0) {
    throw new Failure('provider', `mkdir ${runDir} exited ${mkParent.exitCode}: ${mkParent.stderr.trim()}`);
  }
  const mk = await execOn(exec, target, ['mkdir', dir], { timeoutMs: TIMEOUT_QUICK }, true);
  if (mk.exitCode !== 0) {
    const holder = await readJsonOn(exec, target, joinPath(dir, 'holder.json'));
    const who = holder
      ? ` (pid ${String(holder.pid ?? '?')} on ${String(holder.host ?? '?')}, since ${String(holder.acquired_at ?? '?')})`
      : '';
    throw new Failure('run_locked', `run ${runId} already has a lifecycle operation in flight${who}; lock at ${dir}`);
  }
  const token = randomBytes(16).toString('hex');
  try {
    await writeFileOn(
      exec,
      target,
      joinPath(dir, 'holder.json'),
      stableJson({ token, pid: process.pid, host: hostname(), acquired_at: new Date().toISOString() }),
    );
  } catch (error) {
    await execOn(exec, target, ['rm', '-rf', dir], { timeoutMs: TIMEOUT_QUICK }, true).catch(() => undefined);
    throw error;
  }
  return { dir, token };
}

async function releaseRunLock(exec: TargetExecutor, target: TmuxTarget, lock: RunLock, runId: string): Promise<void> {
  const holder = await readJsonOn(exec, target, joinPath(lock.dir, 'holder.json'));
  if (holder === null) return;
  if (holder.token !== lock.token) {
    throw new Failure('run_locked', `lifecycle lock for ${runId} changed owner at ${lock.dir}`, 'unknown');
  }
  await execOn(exec, target, ['rm', '-rf', lock.dir], { timeoutMs: TIMEOUT_QUICK }, true);
}

async function withRunLock<T>(
  exec: TargetExecutor,
  target: TmuxTarget,
  runDir: string,
  runId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const lock = await acquireRunLock(exec, target, runDir, runId);
  try {
    const out = await fn();
    await releaseRunLock(exec, target, lock, runId);
    return out;
  } catch (error) {
    try {
      await releaseRunLock(exec, target, lock, runId);
    } catch {
      // preserve original error
    }
    throw error;
  }
}

// ----------------------------------------------------------------- tmux inspection

const PANE_FORMAT = '#{session_name}\t#{window_id}\t#{pane_id}\t#{pane_dead}\t#{pane_dead_status}\t#{pane_pid}\t#{pane_current_command}\t#{pane_current_path}\t#{@factory_run_id}\t#{@factory_generation}';

export function parsePaneList(stdout: string): TmuxPaneInfo[] {
  const panes: TmuxPaneInfo[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split('\t');
    if (parts.length < 6) continue;
    const [
      session,
      windowId,
      paneId,
      deadRaw,
      deadStatusRaw,
      pidRaw,
      currentCommand = '',
      currentPath = '',
      runIdRaw = '',
      genRaw = '',
    ] = parts;
    if (!session || !windowId || !paneId) continue;
    const dead = deadRaw === '1';
    const parsedDeadStatus = dead && deadStatusRaw !== undefined && deadStatusRaw !== ''
      ? Number.parseInt(deadStatusRaw, 10)
      : null;
    const parsedPid = pidRaw ? Number.parseInt(pidRaw, 10) : null;
    const parsedGen = genRaw ? Number.parseInt(genRaw, 10) : null;
    panes.push({
      session,
      windowId,
      paneId,
      dead,
      deadStatus: parsedDeadStatus !== null && Number.isFinite(parsedDeadStatus) ? parsedDeadStatus : null,
      pid: parsedPid !== null && Number.isFinite(parsedPid) ? parsedPid : null,
      currentCommand,
      currentPath,
      factoryRunId: runIdRaw ? runIdRaw : null,
      factoryGeneration: parsedGen !== null && Number.isFinite(parsedGen) ? parsedGen : null,
    });
  }
  return panes;
}

function isNoServerError(stderr: string): boolean {
  const lower = stderr.toLowerCase();
  return (
    lower.includes('no server running')
    || lower.includes('failed to connect to server')
    || lower.includes('error connecting to')
    || lower.includes('no such file or directory')
    || lower.includes("can't find session")
  );
}

async function listPanes(exec: TargetExecutor, target: TmuxTarget, cfg: TmuxConfig): Promise<TmuxPaneInfo[]> {
  const res = await execOn(exec, target, tmuxArgv(cfg, target, ['list-panes', '-a', '-F', PANE_FORMAT]), {
    timeoutMs: TIMEOUT_QUICK,
  });
  if (res.exitCode !== 0) {
    if (isNoServerError(`${res.stderr}\n${res.stdout}`)) return [];
    throw new Failure('provider', `tmux list-panes exited ${res.exitCode}: ${res.stderr.trim() || res.stdout.trim()}`);
  }
  return parsePaneList(res.stdout);
}

async function hasSession(exec: TargetExecutor, target: TmuxTarget, cfg: TmuxConfig, session: string): Promise<boolean> {
  const res = await execOn(exec, target, tmuxArgv(cfg, target, ['has-session', '-t', `=${session}`]), {
    timeoutMs: TIMEOUT_QUICK,
  });
  return res.exitCode === 0;
}

function findOwnedPane(panes: TmuxPaneInfo[], record: Obj | null): TmuxPaneInfo | null {
  if (!record) return null;
  const recordId = typeof record.id === 'string' && record.id.trim() ? record.id.trim() : null;
  const recordSession = typeof record.session === 'string' && record.session.trim() ? record.session.trim() : null;
  const recordPaneId = typeof record.pane_id === 'string' && TARGET_PANE_RE.test(record.pane_id) ? record.pane_id : null;
  if (!recordId || !recordSession || !recordPaneId) return null;
  const recordGen = typeof record.generation === 'number' && Number.isInteger(record.generation) ? record.generation : null;

  const match = panes.find(
    (p) =>
      p.paneId === recordPaneId
      && p.session === recordSession
      && p.factoryRunId === recordId
      && (recordGen === null || p.factoryGeneration === null || p.factoryGeneration === recordGen),
  );
  return match ?? null;
}

function computeDigest(payload: unknown): string {
  return createHash('sha256').update(stableJson(payload)).digest('hex');
}

function buildAttachCmd(cfg: TmuxConfig, target: TmuxTarget, session: string, windowId?: string | null): string[] {
  if (windowId) {
    return tmuxArgv(cfg, target, ['select-window', '-t', windowId, ';', 'attach-session', '-t', `=${session}`]);
  }
  return tmuxArgv(cfg, target, ['attach-session', '-t', `=${session}`]);
}

/** Escape standalone ";" and trailing-";" tokens so tmux argv parsing never splits them as command separators. */
function escapeTmuxArg(arg: string): string {
  if (arg === ';') return '\\;';
  if (arg.endsWith(';')) return `${arg.slice(0, -1)}\\;`;
  return arg;
}

function resolveLaunchSpec(input: Obj, cfg: TmuxConfig): {
  cwd: string;
  repo: string | null;
  command: string;
  args: string[];
  prompt: string;
  promptMode: 'argv' | 'send-keys' | 'file-only';
  sessionOverride: string | null;
  windowName: string | null;
  layout: Obj | null;
  ownerId: string | null;
  allowPrimary: boolean;
  explicitDigest: string | null;
} {
  const sessionLaunch = isPlainObject(input.session_launch) ? input.session_launch : null;
  const workspace = isPlainObject(input.workspace) ? input.workspace : null;
  const agent = isPlainObject(input.agent) ? input.agent : null;
  const host = isPlainObject(input.host) ? input.host : null;

  const cwd = sessionLaunch
    ? assertContainedPath(sessionLaunch.cwd, 'session_launch.cwd')
    : workspace?.path
      ? assertContainedPath(workspace.path, 'workspace.path')
      : host?.cwd
        ? assertContainedPath(host.cwd, 'host.cwd')
        : '';
  if (!cwd) throw new Failure('input', 'start requires session_launch.cwd, workspace.path, or host.cwd');

  const rawRepo = sessionLaunch?.repo ?? workspace?.repo ?? null;
  const repo = typeof rawRepo === 'string' && rawRepo.trim() ? assertContainedPath(rawRepo.trim(), 'repo') : null;

  let command: string;
  let args: string[];
  let prompt: string;
  if (sessionLaunch) {
    command = assertSafeArg(sessionLaunch.command, 'session_launch.command');
    if (command.includes('=')) {
      throw new Failure('input', 'session_launch.command must not contain "=" (invalid executable name for env)');
    }
    args = Array.isArray(sessionLaunch.args)
      ? sessionLaunch.args.map((a, i) => assertSafeArg(a, `session_launch.args[${i}]`))
      : [];
    prompt = typeof sessionLaunch.prompt === 'string' ? sessionLaunch.prompt : '';
  } else if (agent || host) {
    const harness = typeof agent?.harness === 'string' ? agent.harness : 'agy';
    const model = typeof agent?.model === 'string' ? agent.model.trim() : '';
    const effort = typeof agent?.effort === 'string' ? agent.effort.trim() : '';
    if (harness === 'omp') {
      command = cfg.ompPath;
      args = model ? ['--model', model] : [];
    } else if (harness === 'claude-code') {
      command = cfg.claudePath;
      args = [...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : [])];
    } else if (harness === 'codex') {
      command = cfg.codexPath;
      args = model ? ['--model', model] : [];
    } else {
      command = cfg.agyPath;
      args = [...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : [])];
    }
    prompt = typeof input.prompt === 'string'
      ? input.prompt
      : typeof host?.entry === 'string'
        ? host.entry
        : '';
  } else {
    throw new Failure('input', 'start requires session_launch, agent, or host payload');
  }

  const rawPromptMode = sessionLaunch?.prompt_mode ?? input.prompt_mode ?? 'argv';
  if (rawPromptMode !== 'argv' && rawPromptMode !== 'send-keys' && rawPromptMode !== 'file-only') {
    throw new Failure('input', `prompt_mode must be argv | send-keys | file-only (got ${JSON.stringify(rawPromptMode)})`);
  }
  const layout = isPlainObject(sessionLaunch?.layout) ? sessionLaunch.layout : null;
  const rawOwnerId = sessionLaunch?.owner_id;
  let ownerId: string | null = null;
  if (rawOwnerId !== undefined) {
    if (
      typeof rawOwnerId !== 'string'
      || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(rawOwnerId)
      || layout?.shape !== 'role'
    ) {
      throw new Failure('input', 'session_launch.owner_id must be a stable AMG Agent identity for a role launch');
    }
    ownerId = rawOwnerId;
  }
  const sessionOverride = typeof sessionLaunch?.session === 'string' && sessionLaunch.session.trim()
    ? sanitizeSessionName(sessionLaunch.session.trim())
    : null;
  const rawWindowName = sessionLaunch?.window_name
    ?? (typeof layout?.issue === 'string' ? layout.issue : null)
    ?? (typeof layout?.role === 'string' ? `role-${layout.role}` : null);
  const windowName = typeof rawWindowName === 'string' && rawWindowName.trim() ? sanitizeWindowName(rawWindowName) : null;
  const allowPrimary = sessionLaunch?.allow_primary === true || layout?.shape === 'role' || host !== null;
  const explicitDigest = typeof input.execution_digest === 'string' && input.execution_digest.trim()
    ? input.execution_digest.trim()
    : null;

  return {
    cwd,
    repo,
    command,
    args,
    prompt,
    promptMode: rawPromptMode,
    sessionOverride,
    windowName,
    layout,
    ownerId,
    allowPrimary,
    explicitDigest,
  };
}

// ----------------------------------------------------------------- verbs

async function startRun(deps: AdapterDeps, req: Obj): Promise<Obj> {
  const { exec } = deps;
  const { cfg, factory } = await resolveRequestConfig(req);
  const input = isPlainObject(req.input) ? req.input : {};
  const rawRun = isPlainObject(input.run) ? input.run : null;
  if (!rawRun) throw new Failure('input', 'input.run is required');
  const id = str(rawRun.id, 'run.id');
  validateRunId(id);

  const explicitRoot = typeof req.root === 'string' && req.root.trim() ? req.root.trim() : undefined;
  const target = await targetFor(exec, cfg, rawRun.target, factory, explicitRoot);
  const run: RunAddress = { provider: 'tmux', target: target.id, id };
  const launch = resolveLaunchSpec(input, cfg);

  // Enforce linked worktree isolation for task runs on local targets (fail closed).
  if (target.host === 'local' && !launch.allowPrimary) {
    const repoPath = launch.repo ?? (typeof req.project === 'string' && req.project.trim() ? resolve(req.project.trim()) : null);
    if (!repoPath) {
      throw new Failure(
        'workspace_not_isolated',
        'tmux runtime start refused: repo or project path is required to verify isolated linked worktree placement',
      );
    }
    try {
      deps.requireIsolatedWorktree({ repo: repoPath, worktree: launch.cwd, purpose: 'tmux runtime start' });
    } catch (error) {
      throw new Failure(
        'workspace_not_isolated',
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  const session = launch.sessionOverride
    ?? target.session
    ?? cfg.session
    ?? sanitizeSessionName(`factory-${projectBucket(factory)}`);
  const windowName = launch.windowName ?? sanitizeWindowName(id);
  const runDir = joinPath(target.root, RUN_DIR_NAME, id);
  const recordPath = joinPath(runDir, 'record.json');
  const promptPath = joinPath(runDir, 'prompt.txt');
  const reportPath = joinPath(runDir, 'report.json');
  const digest = launch.explicitDigest ?? computeDigest({
    target: target.id,
    session,
    cwd: launch.cwd,
    command: launch.command,
    args: launch.args,
    prompt: launch.prompt,
    prompt_mode: launch.promptMode,
    ...(launch.ownerId ? { owner_id: launch.ownerId } : {}),
  });

  if (req.dry_run === true) {
    return {
      status: 'dry_run',
      run,
      session,
      window_name: windowName,
      cwd: launch.cwd,
      command: launch.command,
      args: launch.args,
      run_dir: runDir,
      report_path: reportPath,
      execution_digest: digest,
    };
  }

  return withRunLock(exec, target, runDir, id, async () => {
    const existing = await readJsonOn(exec, target, recordPath);
    const panes = await listPanes(exec, target, cfg);
    const existingPane = findOwnedPane(panes, existing);

    if (existing && existingPane && !existingPane.dead) {
      if (existing.execution_digest === digest) {
        return {
          status: 'reused',
          reused: true,
          run,
          session: existingPane.session,
          window_id: existingPane.windowId,
          pane_id: existingPane.paneId,
          pane_pid: existingPane.pid,
          run_dir: runDir,
          report_path: reportPath,
          attach_cmd: buildAttachCmd(cfg, target, existingPane.session, existingPane.windowId),
        };
      }
      throw new Failure(
        'run_id_conflict',
        `run ${id} is already running in tmux pane ${existingPane.paneId} with a different execution digest`,
      );
    }

    // Clean up residual dead pane before rebuilding with generation+1.
    if (existingPane && existingPane.dead) {
      await execOn(exec, target, tmuxArgv(cfg, target, ['kill-pane', '-t', existingPane.paneId]), {
        timeoutMs: TIMEOUT_QUICK,
      }, true);
    }

    const generation = typeof existing?.generation === 'number' && Number.isInteger(existing.generation)
      ? existing.generation + 1
      : 1;

    await writeFileOn(exec, target, promptPath, launch.prompt);

    // Always pass >= 5 tokens via `env -- VAR=VAL ... <cmd> ...` so:
    // 1) tmux unconditionally uses execvp() and never falls back to `/bin/sh -c`
    // 2) POSIX/BSD/GNU `env` receives `--` BEFORE `NAME=VALUE` assignments
    const cmdArgv: string[] = [
      'env',
      '--',
      ...(launch.ownerId ? [`AMG_AGENT_ID=${launch.ownerId}`] : []),
      `FACTORY_RUN_ID=${id}`,
      `FACTORY_GENERATION=${generation}`,
      launch.command,
      ...launch.args,
      ...(launch.promptMode === 'argv' && launch.prompt.length > 0 ? [launch.prompt] : []),
    ].map(escapeTmuxArg);

    const safeWindowName = escapeTmuxArg(windowName);
    const safeCwd = escapeTmuxArg(launch.cwd);
    const sessionExists = await hasSession(exec, target, cfg, session);
    const createFormat = '#{session_name}\t#{window_id}\t#{pane_id}\t#{pane_pid}';
    // Set remain-on-exit atomically on the exact newly created pane in the same
    // tmux RPC (`-a -t =<session>:{end}` appends deterministically at `{end}`),
    // never mutating unrelated windows and avoiding fast-exit races before tagging.
    const tmuxArgs = sessionExists
      ? [
          'new-window', '-d', '-a', '-t', `=${session}:{end}`, '-n', safeWindowName, '-c', safeCwd, '-P', '-F', createFormat, '--', ...cmdArgv,
          ';', 'set-option', '-p', '-t', `=${session}:{end}`, 'remain-on-exit', 'on',
        ]
      : [
          'new-session', '-d', '-s', session, '-n', safeWindowName, '-c', safeCwd, '-P', '-F', createFormat, '--', ...cmdArgv,
          ';', 'set-option', '-p', '-t', `=${session}:{end}`, 'remain-on-exit', 'on',
        ];

    const created = await tmuxOn(exec, target, cfg, tmuxArgs, { timeoutMs: TIMEOUT_CREATE }, true);
    const firstLine = created.stdout.trim().split(/\r?\n/).find((l) => l.trim().length > 0) ?? '';
    const [createdSession, windowId, paneId, pidRaw] = firstLine.split('\t');
    if (!createdSession || !windowId || !paneId) {
      throw new Failure('protocol', `tmux returned unexpected pane coordinates: ${JSON.stringify(created.stdout.trim())}`, 'unknown');
    }
    const panePid = pidRaw ? Number.parseInt(pidRaw, 10) : null;

    const now = new Date().toISOString();
    const record: Obj = {
      id,
      provider: 'tmux',
      target: target.id,
      session: createdSession,
      window_name: windowName,
      window_id: windowId,
      pane_id: paneId,
      pane_pid: panePid !== null && Number.isFinite(panePid) ? panePid : null,
      cwd: launch.cwd,
      ...(launch.repo ? { repo: launch.repo } : {}),
      ...(launch.ownerId ? { owner_id: launch.ownerId } : {}),
      command: launch.command,
      args: launch.args,
      prompt_mode: launch.promptMode,
      ...(launch.layout ? { layout: launch.layout } : {}),
      execution_digest: digest,
      generation,
      status: 'running',
      created_at: typeof existing?.created_at === 'string' ? existing.created_at : now,
      updated_at: now,
    };

    try {
      // Tag the pane with ownership metadata and remain-on-exit so status/cancel/release
      // never collide with recycled pane IDs after a tmux server restart.
      await tmuxOn(exec, target, cfg, [
        'set-option', '-p', '-t', paneId, 'remain-on-exit', 'on',
        ';', 'set-option', '-p', '-t', paneId, '@factory_run_id', id,
        ';', 'set-option', '-p', '-t', paneId, '@factory_generation', String(generation),
      ], { timeoutMs: TIMEOUT_QUICK }, true);

      // Persist record BEFORE optional send-keys so an error never leaves an untracked orphan pane.
      await writeFileOn(exec, target, recordPath, stableJson(record));
    } catch (error) {
      await execOn(exec, target, tmuxArgv(cfg, target, ['kill-pane', '-t', paneId]), { timeoutMs: TIMEOUT_QUICK }, true).catch(() => undefined);
      throw error;
    }

    if (launch.promptMode === 'send-keys' && launch.prompt.length > 0) {
      try {
        await tmuxOn(exec, target, cfg, ['send-keys', '-t', paneId, '-l', '--', escapeTmuxArg(launch.prompt)], {
          timeoutMs: TIMEOUT_QUICK,
        }, true);
        await tmuxOn(exec, target, cfg, ['send-keys', '-t', paneId, 'Enter'], {
          timeoutMs: TIMEOUT_QUICK,
        }, true);
      } catch (error) {
        await execOn(exec, target, tmuxArgv(cfg, target, ['kill-pane', '-t', paneId]), { timeoutMs: TIMEOUT_QUICK }, true).catch(() => undefined);
        await writeFileOn(exec, target, recordPath, stableJson({ ...record, status: 'failed', updated_at: new Date().toISOString() })).catch(() => undefined);
        throw error;
      }
    }

    return {
      status: 'created',
      reused: false,
      run,
      session: createdSession,
      window_id: windowId,
      pane_id: paneId,
      pane_pid: record.pane_pid,
      generation,
      run_dir: runDir,
      report_path: reportPath,
      attach_cmd: buildAttachCmd(cfg, target, createdSession, windowId),
    };
  });
}

async function resolveTargetForExistingRun(
  exec: TargetExecutor,
  cfg: TmuxConfig,
  rawRun: Obj,
  factory: unknown,
  explicitRoot?: string,
): Promise<{ target: TmuxTarget & { root: string }; id: string; runDir: string }> {
  const id = str(rawRun.id, 'run.id');
  validateRunId(id);
  const declaredTarget = typeof rawRun.target === 'string' && rawRun.target.trim() ? rawRun.target.trim() : null;
  if (declaredTarget !== null) {
    const target = await targetFor(exec, cfg, declaredTarget, factory, explicitRoot);
    return { target, id, runDir: joinPath(target.root, RUN_DIR_NAME, id) };
  }
  if (cfg.targets.length === 1) {
    const target = await targetFor(exec, cfg, cfg.targets[0]!.id, factory, explicitRoot);
    return { target, id, runDir: joinPath(target.root, RUN_DIR_NAME, id) };
  }
  const holders: (TmuxTarget & { root: string })[] = [];
  for (const entry of cfg.targets) {
    const candidate = { ...entry, root: await resolveRoot(exec, entry, factory, explicitRoot) };
    const record = await readFileOn(exec, candidate, joinPath(candidate.root, RUN_DIR_NAME, id, 'record.json'));
    if (record !== null) holders.push(candidate);
  }
  if (holders.length === 1) {
    return { target: holders[0]!, id, runDir: joinPath(holders[0]!.root, RUN_DIR_NAME, id) };
  }
  if (holders.length === 0) {
    throw new Failure('not_found', `no configured tmux target holds a run record for ${id}`);
  }
  throw new Failure('run_state_unreadable', `run ${id} has records on multiple targets; pass run.target`, 'unknown');
}

async function statusRun(deps: AdapterDeps, req: Obj): Promise<Obj> {
  const { exec } = deps;
  const { cfg, factory } = await resolveRequestConfig(req);
  const input = isPlainObject(req.input) ? req.input : {};
  const rawRun = isPlainObject(input.run) ? input.run : null;
  if (!rawRun) throw new Failure('input', 'input.run is required');
  const explicitRoot = typeof req.root === 'string' && req.root.trim() ? req.root.trim() : undefined;
  const { target, id, runDir } = await resolveTargetForExistingRun(exec, cfg, rawRun, factory, explicitRoot);
  const run: RunAddress = { provider: 'tmux', target: target.id, id };

  const record = await readJsonOn(exec, target, joinPath(runDir, 'record.json'));
  const report = await readJsonOn(exec, target, joinPath(runDir, 'report.json'));
  const panes = await listPanes(exec, target, cfg);
  const pane = findOwnedPane(panes, record);
  const live = pane !== null && !pane.dead;

  let state: 'running' | 'completed' | 'exited' | 'cancelled' | 'missing';
  if (live) {
    state = 'running';
  } else if (record?.status === 'cancelled') {
    state = 'cancelled';
  } else if (report !== null) {
    state = 'completed';
  } else if (pane !== null && pane.dead) {
    state = 'exited';
  } else if (record !== null) {
    state = 'exited';
  } else {
    state = 'missing';
  }

  return {
    run,
    state,
    live,
    session: pane?.session ?? (typeof record?.session === 'string' ? record.session : null),
    window_id: pane?.windowId ?? (typeof record?.window_id === 'string' ? record.window_id : null),
    pane_id: pane?.paneId ?? (typeof record?.pane_id === 'string' ? record.pane_id : null),
    pane_pid: pane?.pid ?? (typeof record?.pane_pid === 'number' ? record.pane_pid : null),
    pane_dead: pane ? pane.dead : null,
    exit_code: pane?.dead ? pane.deadStatus : null,
    report_present: report !== null,
    report_status: typeof report?.status === 'string' ? report.status : null,
    run_dir: runDir,
  };
}

async function resultRun(deps: AdapterDeps, req: Obj): Promise<Obj> {
  const { exec } = deps;
  const { cfg, factory } = await resolveRequestConfig(req);
  const input = isPlainObject(req.input) ? req.input : {};
  const rawRun = isPlainObject(input.run) ? input.run : null;
  if (!rawRun) throw new Failure('input', 'input.run is required');
  const explicitRoot = typeof req.root === 'string' && req.root.trim() ? req.root.trim() : undefined;
  const { target, id, runDir } = await resolveTargetForExistingRun(exec, cfg, rawRun, factory, explicitRoot);
  const run: RunAddress = { provider: 'tmux', target: target.id, id };
  const reportPath = joinPath(runDir, 'report.json');
  const rawText = await readFileOn(exec, target, reportPath);
  const status = await statusRun(deps, req);

  if (rawText === null) {
    return {
      run,
      available: false,
      report: null,
      report_path: reportPath,
      state: status.state,
      live: status.live,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Failure('report_invalid', `${reportPath} is not valid JSON`, 'unknown');
  }
  if (!isPlainObject(parsed)) {
    throw new Failure('report_invalid', `${reportPath} must be a JSON object`, 'unknown');
  }
  return {
    run,
    available: true,
    report: parsed,
    report_path: reportPath,
    state: status.state,
    live: status.live,
  };
}

async function sendRun(deps: AdapterDeps, req: Obj): Promise<Obj> {
  const { exec } = deps;
  const { cfg, factory } = await resolveRequestConfig(req);
  const input = isPlainObject(req.input) ? req.input : {};
  const rawRun = isPlainObject(input.run) ? input.run : null;
  if (!rawRun) throw new Failure('input', 'input.run is required');
  if (typeof input.text !== 'string') throw new Failure('input', 'input.text must be a string');
  if (/[\u0000]/.test(input.text)) throw new Failure('input', 'input.text must not contain NUL bytes');
  const enter = input.enter !== false;
  if (input.text.length === 0 && !enter) {
    throw new Failure('input', 'send requires non-empty text or enter: true');
  }

  const explicitRoot = typeof req.root === 'string' && req.root.trim() ? req.root.trim() : undefined;
  const { target, id, runDir } = await resolveTargetForExistingRun(exec, cfg, rawRun, factory, explicitRoot);
  const run: RunAddress = { provider: 'tmux', target: target.id, id };
  const record = await readJsonOn(exec, target, joinPath(runDir, 'record.json'));
  if (!record) throw new Failure('not_found', `no tmux run record found for ${id}`);

  const panes = await listPanes(exec, target, cfg);
  const pane = findOwnedPane(panes, record);
  if (!pane || pane.dead) {
    throw new Failure('pane_not_running', `tmux pane for run ${id} is not running`);
  }

  if (input.text.length > 0) {
    await tmuxOn(exec, target, cfg, ['send-keys', '-t', pane.paneId, '-l', '--', escapeTmuxArg(input.text)], {
      timeoutMs: TIMEOUT_QUICK,
    }, true);
  }
  if (enter) {
    await tmuxOn(exec, target, cfg, ['send-keys', '-t', pane.paneId, 'Enter'], {
      timeoutMs: TIMEOUT_QUICK,
    }, true);
  }
  return {
    run,
    session: pane.session,
    window_id: pane.windowId,
    pane_id: pane.paneId,
    sent: true,
    enter,
  };
}

async function captureRun(deps: AdapterDeps, req: Obj): Promise<Obj> {
  const { exec } = deps;
  const { cfg, factory } = await resolveRequestConfig(req);
  const input = isPlainObject(req.input) ? req.input : {};
  const rawRun = isPlainObject(input.run) ? input.run : null;
  if (!rawRun) throw new Failure('input', 'input.run is required');

  let lines = 200;
  if (input.lines !== undefined) {
    if (typeof input.lines !== 'number' || !Number.isInteger(input.lines) || input.lines < 1 || input.lines > 10_000) {
      throw new Failure('input', 'input.lines must be an integer between 1 and 10000');
    }
    lines = input.lines;
  }

  const explicitRoot = typeof req.root === 'string' && req.root.trim() ? req.root.trim() : undefined;
  const { target, id, runDir } = await resolveTargetForExistingRun(exec, cfg, rawRun, factory, explicitRoot);
  const run: RunAddress = { provider: 'tmux', target: target.id, id };
  const record = await readJsonOn(exec, target, joinPath(runDir, 'record.json'));
  if (!record) throw new Failure('not_found', `no tmux run record found for ${id}`);

  const panes = await listPanes(exec, target, cfg);
  const pane = findOwnedPane(panes, record);
  if (!pane) {
    throw new Failure('pane_not_found', `tmux pane for run ${id} no longer exists`);
  }

  const res = await tmuxOn(exec, target, cfg, ['capture-pane', '-p', '-t', pane.paneId, '-S', `-${lines}`], {
    timeoutMs: TIMEOUT_QUICK,
  });
  return {
    run,
    session: pane.session,
    window_id: pane.windowId,
    pane_id: pane.paneId,
    live: !pane.dead,
    lines,
    output: res.stdout,
  };
}

async function cancelRun(deps: AdapterDeps, req: Obj): Promise<Obj> {
  const { exec } = deps;
  const { cfg, factory } = await resolveRequestConfig(req);
  const input = isPlainObject(req.input) ? req.input : {};
  const rawRun = isPlainObject(input.run) ? input.run : null;
  if (!rawRun) throw new Failure('input', 'input.run is required');
  const explicitRoot = typeof req.root === 'string' && req.root.trim() ? req.root.trim() : undefined;
  const { target, id, runDir } = await resolveTargetForExistingRun(exec, cfg, rawRun, factory, explicitRoot);
  const run: RunAddress = { provider: 'tmux', target: target.id, id };
  const recordPath = joinPath(runDir, 'record.json');

  return withRunLock(exec, target, runDir, id, async () => {
    const record = await readJsonOn(exec, target, recordPath);
    const panes = await listPanes(exec, target, cfg);
    const pane = findOwnedPane(panes, record);
    const closed: string[] = [];

    if (pane) {
      const kill = await execOn(exec, target, tmuxArgv(cfg, target, ['kill-pane', '-t', pane.paneId]), {
        timeoutMs: TIMEOUT_QUICK,
      }, true);
      if (kill.exitCode === 0) closed.push(pane.paneId);
    }

    const sessionName = pane?.session ?? (typeof record?.session === 'string' ? record.session : null);
    const sessionPresent = sessionName !== null ? await hasSession(exec, target, cfg, sessionName) : false;

    const now = new Date().toISOString();
    const cancelledRecord: Obj = {
      ...(record ?? {
        id,
        provider: 'tmux',
        target: target.id,
        created_at: now,
      }),
      status: 'cancelled',
      cancelled_at: now,
      updated_at: now,
    };
    await writeFileOn(exec, target, recordPath, stableJson(cancelledRecord));

    return {
      run,
      accepted: true,
      session: sessionName,
      closed,
      session_present: sessionPresent,
      note: closed.length > 0
        ? `closed tmux pane ${closed.join(', ')}; shared session preserved`
        : 'no live pane was running; run record marked cancelled',
    };
  });
}

async function releaseRun(deps: AdapterDeps, req: Obj): Promise<Obj> {
  const { exec } = deps;
  const { cfg, factory } = await resolveRequestConfig(req);
  const input = isPlainObject(req.input) ? req.input : {};
  const rawRun = isPlainObject(input.run) ? input.run : null;
  if (!rawRun) throw new Failure('input', 'input.run is required');
  const explicitRoot = typeof req.root === 'string' && req.root.trim() ? req.root.trim() : undefined;
  const { target, id, runDir } = await resolveTargetForExistingRun(exec, cfg, rawRun, factory, explicitRoot);
  const run: RunAddress = { provider: 'tmux', target: target.id, id };

  return withRunLock(exec, target, runDir, id, async () => {
    const record = await readJsonOn(exec, target, joinPath(runDir, 'record.json'));
    const panes = await listPanes(exec, target, cfg);
    const pane = findOwnedPane(panes, record);
    const released: string[] = [];

    if (pane) {
      const kill = await execOn(exec, target, tmuxArgv(cfg, target, ['kill-pane', '-t', pane.paneId]), {
        timeoutMs: TIMEOUT_QUICK,
      }, true);
      if (kill.exitCode === 0) released.push(pane.paneId);
    }

    const sessionName = pane?.session ?? (typeof record?.session === 'string' ? record.session : null);
    const sessionPresent = sessionName !== null ? await hasSession(exec, target, cfg, sessionName) : false;

    return {
      run,
      released,
      session_present: sessionPresent,
      note: released.length > 0
        ? `released tmux pane ${released.join(', ')}; run record and report preserved`
        : 'pane was already gone; nothing to release',
    };
  });
}

async function checkAll(deps: AdapterDeps, req: Obj): Promise<Obj> {
  const { exec } = deps;
  const { cfg, factory } = await resolveRequestConfig(req);
  const input = isPlainObject(req.input) ? req.input : {};
  const select = input.select_development_target === true;
  const { target: pinned, targets: pool } = cfg.options.development;
  const eligible: string[] = [];
  const checks: Obj[] = [];

  for (const target of cfg.targets) {
    const problems: string[] = [];
    let tmuxVersion = '';
    try {
      const res = await execOn(exec, target, [cfg.tmuxPath, '-V'], { timeoutMs: TIMEOUT_QUICK });
      if (res.exitCode !== 0 || !res.stdout.trim()) {
        problems.push(`tmux: exited ${res.exitCode}`);
      } else {
        tmuxVersion = res.stdout.trim();
      }
    } catch (error) {
      problems.push(`tmux: ${error instanceof Error ? error.message : String(error)}`);
    }

    let root: string | null = target.root ?? null;
    try {
      root = await resolveRoot(exec, target, factory);
      if (!select) {
        const probe = joinPath(root, RUN_DIR_NAME, `.check-${randomBytes(12).toString('hex')}`);
        await writeFileOn(exec, target, probe, 'probe\n');
        await execOn(exec, target, ['rm', '-f', probe], { timeoutMs: TIMEOUT_QUICK });
      }
    } catch (error) {
      problems.push(`root: ${error instanceof Error ? error.message : String(error)}`);
    }

    let usedSlots: number | null = null;
    if (target.capacity !== undefined && problems.length === 0) {
      try {
        const panes = await listPanes(exec, target, cfg);
        const sessionFilter = target.session ?? cfg.session ?? sanitizeSessionName(`factory-${projectBucket(factory)}`);
        usedSlots = panes.filter((p) => !p.dead && p.session === sessionFilter).length;
      } catch (error) {
        problems.push(`capacity: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    checks.push({
      target: target.id,
      host: target.host,
      root,
      ok: problems.length === 0,
      tmux_version: tmuxVersion || null,
      ...(target.capacity !== undefined ? { capacity: target.capacity, used_slots: usedSlots } : {}),
      ...(problems.length > 0 ? { errors: problems } : {}),
    });

    if (
      select
      && problems.length === 0
      && (pinned ? target.id === pinned : !pool || pool.includes(target.id))
      && (target.capacity === undefined || (usedSlots !== null && usedSlots < target.capacity))
    ) {
      eligible.push(target.id);
    }
  }

  return {
    checks,
    ready: checks.every((c) => c.ok === true),
    ...(select ? { selected_target: eligible[Math.floor(Math.random() * eligible.length)] ?? null } : {}),
  };
}

// ----------------------------------------------------------------- wiring

export function createAdapter(overrides: Partial<AdapterDeps> = {}): { handle: (req: Obj) => Promise<Obj> } {
  const deps: AdapterDeps = {
    exec: overrides.exec ?? defaultTargetExecutor,
    requireIsolatedWorktree: overrides.requireIsolatedWorktree ?? ((opts) => {
      requireIsolatedWorkspace(opts);
    }),
  };
  return {
    async handle(req: Obj): Promise<Obj> {
      const object = String(req.object ?? '');
      const verb = String(req.verb ?? '');
      if (object === 'integration' && verb === 'check') return checkAll(deps, req);
      if (object !== 'runtime') throw new Failure('unsupported', `Unsupported object ${object}`);
      switch (verb) {
        case 'start': return startRun(deps, req);
        case 'status': return statusRun(deps, req);
        case 'result': return resultRun(deps, req);
        case 'send': return sendRun(deps, req);
        case 'capture': return captureRun(deps, req);
        case 'cancel': return cancelRun(deps, req);
        case 'release': return releaseRun(deps, req);
        default: throw new Failure('unsupported', `Unsupported runtime verb ${verb}`);
      }
    },
  };
}

if (import.meta.main) {
  try {
    const req = (await Bun.stdin.json()) as Obj;
    if (req.protocol !== 1) throw new Failure('protocol', 'Expected adapter protocol 1');
    console.log(JSON.stringify({ ok: true, data: await createAdapter().handle(req) }));
  } catch (error) {
    const e = error instanceof Failure
      ? error
      : new Failure('adapter', error instanceof Error ? error.message : 'Adapter failed');
    console.log(JSON.stringify({ ok: false, error: { code: e.code, message: e.message, outcome: e.outcome } }));
    process.exitCode = 1;
  }
}
