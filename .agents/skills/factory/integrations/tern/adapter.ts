/**
 * Factory IO integration: tern — runtime (start / status / result / cancel).
 *
 * One AdapterRequest JSON on stdin, exactly one AdapterResponse JSON on stdout.
 * `object:'runtime'` verbs drive OMP workers and native-loop hosts through the
 * `tern` CLI of the target machine; `object:'integration', verb:'check'` is the
 * read-only probe `factory-cli doctor` calls.
 *
 * Every tern call and every file operation on a target funnels through ONE
 * executor function: `exec(target, argv, opts) -> {stdout, stderr, exitCode}`.
 * The concrete transport (local spawn vs remote) lives in
 * `defaultTargetExecutor` and is the single swap point; all other logic only
 * knows the executor signature.
 *
 * Placement. A run is placed beside the caller's Tern pane by default: the
 * parent block comes from `TERN_PANE`, is verified against the target's
 * `tern ls --json` tree, and owns one new block in the same tab
 * (`tern split <session>/<block> right`, a left/right split). `input.placement`
 * may pin the parent coordinates (`kind:'block'`), a new tab in the parent
 * session (`kind:'tab'`), or — explicitly only — a separate session named after
 * the run (`kind:'session'`). A missing or unverifiable parent is an error; it
 * is never downgraded to a separate session.
 *
 * New records live on the target under `<root>/.factory-state/tern/<run.id>/`.
 * Existing `<root>/.factory-runs/<run.id>/` state stays in place, with the same layout:
 *   record.json    provider-owned run record (digest, generation, handle, ...)
 *   lifecycle.lock per-run guard held while a verb mutates this run (mkdir, atomic)
 *   overlay.yml    omp config overlay (wizard suppression, roles, skill roots)
 *   prompt.txt     worker prompt rendered deterministically from ExecutionInput
 *   sess/          omp --session-dir (session jsonl; host turns are parsed here)
 *   report.json    the worker's report: {status, prs, checks, blockers, ...}
 *
 * The record's `handle` is the address every later verb uses: the exact
 * session plus the block this run owns. Cancelling a block/tab-placed run
 * closes that block and never kills the parent session. Records without a
 * handle (written before placement existed) are read as session handles.
 *
 * Idempotency: same address + same execution_digest returns the original
 * record (`reused: true`) located by its handle, not by session name, and the
 * coordinates it reports are the reconciled block's — a parent session may have
 * been renamed since the record was written. A different digest is a
 * `run_id_conflict`. A block whose argv carries this run's `--session-dir` value
 * without a readable record is `run_state_unreadable`: the adapter refuses to
 * create a second one. A finished host at the same address is rebuilt in place
 * with generation+1. Unreadable state is an error, never a guess.
 *
 * Mutual exclusion: every mutating verb (start, cancel, and the rebuild /
 * duplicate cleanup they drive) runs under one per-run lifecycle lock on the
 * target, whose atomic step is `mkdir <selected run directory>/lifecycle.lock`.
 * Separate processes, controllers and machines therefore cannot both write one
 * run. A held lock is reported as `run_locked` with its holder and is never
 * cleared or stolen; an interrupted holder needs a human decision.
 */
import { randomBytes } from 'node:crypto';
import { lstat, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import { hostname } from 'node:os';
import { TURN_MARKER_PREFIX, computeExecutionDigest, type RuntimeTurn } from '../../scripts/lib/service.ts';
import { stableJson } from '../../scripts/lib/adapter.ts';
import { configPathFor, loadConfigFile } from '../../scripts/lib/config.ts';
import { isPlainObject } from '../../scripts/lib/types.ts';
// Failure is shared with the layout claim protocol so one error class reaches
// every caller; the claim module never imports the adapter.
import {
  Failure, acquireClaim, bindClaim, claimDir, layoutNames, markClaimPhase, parseLayoutRequest,
  readClaim, removeClaim, resolveProjectAbbr,
  type LayoutIo, type LayoutNames, type LayoutRequest,
} from './layout.ts';
type Obj = Record<string, unknown>;

const str = (v: unknown, key: string): string => {
  if (typeof v !== 'string' || !v.trim()) throw new Failure('input', `${key} must be a non-empty string`);
  return v;
};

const strArray = (v: unknown, key: string): string[] => {
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x.trim()))
    throw new Failure('input', `${key} must be an array of non-empty strings`);
  return v as string[];
};

/** A tern id: the daemon hands them out as integers, argv and JSON carry both forms. */
const idText = (v: unknown, key: string): string => {
  if (typeof v === 'string' && v.trim()) return v.trim();
  if (typeof v === 'number' && Number.isSafeInteger(v)) return String(v);
  throw new Failure('input', `${key} must be a tern id (integer or non-empty string)`);
};

const idTextOrNull = (v: unknown): string | null => {
  if (typeof v === 'string' && v.trim()) return v.trim();
  if (typeof v === 'number' && Number.isSafeInteger(v)) return String(v);
  return null;
};

// ------------------------------------------------------------- execution seam

export interface ExecResult { stdout: string; stderr: string; exitCode: number }
export type TargetExecutor = (
  target: TernTarget,
  argv: string[],
  opts?: { stdin?: string; timeoutMs?: number },
) => Promise<ExecResult>;

export interface TernTarget {
  id: string;
  host: string;
  /**
   * Records container on the target (`<root>/.factory-state/tern/<id>/`). An explicit
   * value always wins. Absent means `<target home>/.factoryio/<project name>`:
   * the home is read from the target itself, never from the coordinator.
   */
  root?: string;
  tern_host?: string;
  tern_socket?: string;
  /** Optional concurrent worker slot limit for this target. */
  capacity?: number;
  /** Optional per-target override for dependency hash roots (`install_roots`). */
  install_roots?: Record<string, string>;
  /** Optional per-target override for worker skill scan roots (`skill_dirs`). */
  skill_dirs?: string[];
}
interface TernDevelopmentOptions {
  target?: string;
  targets?: string[];
  interactive?: boolean;
}
interface TernClientOptions { daemon_socket: string; control: string }
interface TernOptions { development: TernDevelopmentOptions; client?: TernClientOptions }
interface TernConfig {
  targets: TernTarget[];
  /** Dependency root id -> absolute path on the target; one entry per declared root. */
  installRoots: Record<string, string>;
  /** Skill directories exposed to the worker's skill loader; independent of dependency roots. */
  skillDirs: string[];
  ternPath: string;
  ompPath: string;
  agyPath: string;
  codexPath: string;
  claudePath: string;
  options: TernOptions;
}

const TIMEOUT_QUICK = 20_000;
const TIMEOUT_CREATE = 60_000;
const HOST_SEND_DELAY_MS = 5_000;

async function runProcess(argv: string[], opts?: { stdin?: string; timeoutMs?: number }): Promise<ExecResult> {
  const proc = Bun.spawn(argv, {
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: opts?.stdin !== undefined ? 'pipe' : 'ignore',
  });
  let timedOut = false;
  const timer: ReturnType<typeof setTimeout> | undefined = opts?.timeoutMs ? setTimeout(() => { timedOut = true; proc.kill(); }, opts.timeoutMs) : undefined;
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

/**
 * The transport decision point. `host: 'local'` runs argv directly on this
 * machine; anything else goes through `ssh -o BatchMode=yes -o ConnectTimeout=5`
 * to the target's tern daemon (user-confirmed). Each argv element is
 * single-quote escaped for the remote shell.
 */
export const defaultTargetExecutor: TargetExecutor = (target, argv, opts) => {
  if (target.host === 'local') {
    const sock = target.tern_socket ?? process.env.TERN_DAEMON_SOCKET;
    return runProcess(sock ? ['env', `TERN_DAEMON_SOCKET=${sock}`, ...argv] : argv, opts);
  }
  // A target socket belongs to the execution host. Never forward the caller's
  // ambient local daemon socket across SSH.
  const scoped = target.tern_socket ? ['env', `TERN_DAEMON_SOCKET=${target.tern_socket}`, ...argv] : argv;
  const remote = scoped.map(shellQuote).join(' ');
  return runProcess(['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '--', target.host, remote], opts);
};

// ------------------------------------------------------------------- runtime turns

// RuntimeTurn is imported from ../../scripts/lib/service.ts — one shared shape.

const TOOL_USE_STOP_REASONS: Record<string, true> = { tooluse: true, tool_use: true, toolcalls: true, tool_calls: true };
const CLEAN_STOP_REASONS: Record<string, true> = { stop: true, end_turn: true };
const TOOL_CALL_PART_TYPES: Record<string, true> = { toolcall: true, tool_call: true, toolcalls: true, tool_calls: true, tooluse: true };

function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content))
    return content
      .filter((p) => isPlainObject(p) && typeof p.text === 'string')
      .map((p) => p.text)
      .join('\n');
  return '';
}

function hasContentOutput(content: unknown): boolean {
  if (typeof content === 'string') return content.trim().length > 0;
  if (!Array.isArray(content)) return false;
  for (const part of content) {
    if (!isPlainObject(part)) {
      if (part !== null && part !== '' && !(Array.isArray(part) && part.length === 0)) return true;
      continue;
    }
    const text = part.text;
    if (typeof text === 'string') {
      if (text.trim()) return true;
      continue;
    }
    for (const [key, value] of Object.entries(part)) {
      if (key === 'type') continue;
      if (value !== null && value !== '' && !(Array.isArray(value) && value.length === 0)) return true;
    }
  }
  return false;
}

function hasToolCall(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  for (const part of content) {
    if (!isPlainObject(part)) continue;
    const t = part.type;
    if (typeof t === 'string' && TOOL_CALL_PART_TYPES[t.trim().toLowerCase()] === true) return true;
  }
  return false;
}

export function classifyTurnState(t: {
  stop: string; hasError: boolean; hasOutput: boolean; hasTool: boolean; text: string;
}): string {
  if (t.stop === 'aborted') return 'aborted';
  if (t.hasError) return 'error';
  if (TOOL_USE_STOP_REASONS[t.stop] === true || t.hasTool) return 'tool_use';
  if (CLEAN_STOP_REASONS[t.stop] === true && (t.hasOutput || t.text)) return 'stop';
  return 'unproven';
}

/**
 * Parse omp session jsonl files into RuntimeTurn[] for evaluateAdoption.
 * Healthy = clean stop with real output and no error (terminal.py `completed`).
 * marker_lines are the raw message lines starting with the marker prefix,
 * returned verbatim and never interpreted.
 */
export function parseSessionTurns(
  files: { path: string; text: string }[],
  prefix: string = TURN_MARKER_PREFIX,
): RuntimeTurn[] {
  const turns: RuntimeTurn[] = [];
  for (const file of files) {
    let index = 0;
    for (const line of file.text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let event: unknown;
      try { event = JSON.parse(trimmed); } catch { continue; }
      index += 1;
      if (!isPlainObject(event) || event.type !== 'message') continue;
      const msg = isPlainObject(event.message) ? event.message : {};
      if (msg.role !== 'assistant') continue;
      const content = msg.content;
      const text = messageText(content);
      const stop = typeof msg.stopReason === 'string' ? msg.stopReason.trim().toLowerCase() : '';
      const errorText = typeof msg.errorMessage === 'string' ? msg.errorMessage : '';
      const hasError = stop === 'error' || errorText.trim().length > 0 || Boolean(msg.errorId);
      const state = classifyTurnState({
        stop,
        hasError,
        hasOutput: hasContentOutput(content),
        hasTool: hasToolCall(content),
        text,
      });
      const markerLines = text
        .split('\n')
        .filter((l) => l.trimStart().startsWith(prefix));
      turns.push({
        id: typeof event.id === 'string' && event.id ? event.id : `${file.path}#${index}`,
        completed_at: typeof event.timestamp === 'string' ? event.timestamp : '',
        healthy: state === 'stop',
        state,
        marker_lines: markerLines,
      });
    }
  }
  return turns.sort((a, b) => a.completed_at.localeCompare(b.completed_at));
}

// ----------------------------------------------------------------- config / paths

const RUN_DIR_NAME = '.factory-state/tern';
const LEGACY_RUN_DIR_NAME = '.factory-runs';
const SESSION_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const WORKER_CAPABILITIES: Record<string, true> = { subagents: true, role_models: true, ui_control: true };
const BUSINESS_STATUSES: Record<string, true> = { READY: true, HANDOFF: true, BLOCKED: true, FAILED: true, CANCELLED: true, ERROR: true };

async function probeRuntimeDirs(
  exec: TargetExecutor, target: TernTarget & { root: string }, current: string, legacy: string,
  id?: string, checkWritable = false,
): Promise<string> {
  // Require an explicit response from the target, not a nonzero exit that
  // could also come from the transport. Check searchable parents before
  // classifying a failed existence test as absence.
  const probe = `probe() {
  parent=\${1%/*}; [ -n "$parent" ] || parent=/
  if [ "$1" != / ]; then
    parent_state=$(probe "$parent") || return 2
    if [ "$parent_state" = absent ]; then printf absent; return; fi
  fi
  case "$1" in
    "$runtime_prefix"*) [ ! -L "$1" ] || return 2 ;;
  esac
  if [ -L "$1" ] && [ ! -e "$1" ]; then return 2; fi
  if [ -d "$1" ] && [ -x "$1" ]; then printf present
  elif [ ! -e "$1" ]; then printf absent
  else return 2; fi
}
runtime_prefix="\${3%/}/"
current=$(probe "$1") && legacy=$(probe "$2") || exit 2
if [ "$4" = run ]; then
  for dir in "$1" "$2"; do
    probe "$dir/sess" >/dev/null && probe "$dir/lifecycle.lock" >/dev/null || exit 2
    for file in record.json overlay.yml prompt.txt report.json lifecycle.lock/holder.json; do
      [ ! -L "$dir/$file" ] || exit 2
    done
  done
fi
if [ "$4" = select ]; then
  parent="$1"
  while [ ! -d "$parent" ]; do parent=\${parent%/*}; [ -n "$parent" ] || parent=/; done
  [ -w "$parent" ] || exit 2
fi
printf '%s %s' "$current" "$legacy"`;
  const mode = id !== undefined ? 'run' : checkWritable ? 'select' : 'check';
  const result = await execOn(exec, target, ['sh', '-c', probe, 'tern-state', current, legacy, target.root, mode], { timeoutMs: TIMEOUT_QUICK });
  if (result.exitCode === 0 && /^(present|absent) (present|absent)$/.test(result.stdout)) return result.stdout;
  throw new Failure('run_state_unreadable', `Cannot verify runtime directories${id === undefined ? '' : ` for ${id}`} on ${target.id}`, 'unknown');
}

async function resolveRunDir(exec: TargetExecutor, target: TernTarget & { root: string }, id: string): Promise<string> {
  const current = joinPath(target.root, RUN_DIR_NAME, id);
  const legacy = joinPath(target.root, LEGACY_RUN_DIR_NAME, id);
  switch (await probeRuntimeDirs(exec, target, current, legacy, id)) {
    case 'present absent':
    case 'absent absent': return current;
    case 'absent present': return legacy;
    default:
      throw new Failure('run_state_dir_conflict', `Run ${id} has state in both ${current} and ${legacy} on ${target.id}`, 'unknown');
  }
}

async function verifyLockedRunDir(exec: TargetExecutor, target: TernTarget & { root: string }, id: string, runDir: string): Promise<void> {
  if (await resolveRunDir(exec, target, id) !== runDir)
    throw new Failure('run_state_dir_conflict', `Run ${id} changed state directories on ${target.id}`, 'unknown');
}

const OPTION_KEYS: Record<string, true> = { development: true, client: true };
const DEVELOPMENT_OPTION_KEYS: Record<string, true> = { target: true, targets: true, interactive: true };
const CLIENT_OPTION_KEYS: Record<string, true> = { daemon_socket: true, control: true };
const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

function absoluteSocket(value: unknown, key: string): string {
  if (typeof value !== 'string' || !value.startsWith('/') || value === '/'
    || value.trim() !== value || /[\u0000\r\n]/.test(value) || value.includes('//')
    || value.split('/').some((part) => part === '.' || part === '..') || value.endsWith('/'))
    throw new Failure('config', `${key} must be an absolute socket file path without dot segments`);
  return value;
}

/** An absolute directory path without `/`, empty, or dot segments. */
function containedPath(value: unknown, key: string): string {
  if (typeof value !== 'string') throw new Failure('config', `${key} must be an absolute contained path`);
  const path = value.replace(/\/+$/, '');
  if (!path.startsWith('/') || path === '/' || /[\u0000\r\n]/.test(path)
    || path.split('/').some((part) => part === '.' || part === '..'))
    throw new Failure('config', `${key} must be an absolute contained path`);
  return path;
}

/**
 * `integrations.tern.options`. An unknown key is a config error, not a silent
 * no-op: a typo in `interactive` would otherwise launch a print worker and only
 * fail later as "the run never returns from the TUI".
 */
function parseInstallRoots(raw: unknown, prefix: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (raw === undefined) return out;
  if (!isPlainObject(raw)) throw new Failure('config', `${prefix} must be a mapping of root_id to absolute path`);
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== 'string' || !v.startsWith('/'))
      throw new Failure('config', `${prefix}.${k} must be an absolute path`);
    out[k] = v;
  }
  return out;
}

function parseSkillDirs(raw: unknown, prefix: string): string[] {
  const out: string[] = [];
  if (raw === undefined) return out;
  if (!Array.isArray(raw)) throw new Failure('config', `${prefix} must be an array of absolute paths`);
  for (const [i, v] of raw.entries()) {
    const dir = typeof v === 'string' ? v.replace(/\/+$/, '') : '';
    if (!dir.startsWith('/') || dir === '/' || /[\u0000\r\n]/.test(dir) || dir.split('/').some((part) => part === '.' || part === '..'))
      throw new Failure('config', `${prefix}[${i}] must be an absolute contained path`);
    if (!out.includes(dir)) out.push(dir);
  }
  return out;
}

/**
 * `integrations.tern.options`. An unknown key is a config error, not a silent
 * no-op: a typo in `interactive` would otherwise launch a print worker and only
 * fail later as "the run never returns from the TUI".
 */
function parseOptions(raw: unknown, targets: TernTarget[]): TernOptions {
  const development: TernDevelopmentOptions = {};
  if (raw === undefined) return { development };
  if (!isPlainObject(raw)) throw new Failure('config', 'integrations.tern.options must be a mapping');
  for (const key of Object.keys(raw))
    if (OPTION_KEYS[key] !== true) throw new Failure('config', `integrations.tern.options.${key} is not a known option`);
  const dev = raw.development;
  if (dev !== undefined) {
    if (!isPlainObject(dev)) throw new Failure('config', 'integrations.tern.options.development must be a mapping');
    for (const key of Object.keys(dev))
      if (DEVELOPMENT_OPTION_KEYS[key] !== true)
        throw new Failure('config', `integrations.tern.options.development.${key} is not a known option`);
    const target = dev.target;
    if (target !== undefined) {
      if (typeof target !== 'string' || !target.trim())
        throw new Failure('config', 'integrations.tern.options.development.target must be a non-empty target id');
      if (!targets.some((t) => t.id === target.trim()))
        throw new Failure('config', `integrations.tern.options.development.target ${target.trim()} is not a configured target id`);
      development.target = target.trim();
    }
    const devTargets = dev.targets;
    if (devTargets !== undefined) {
      if (!Array.isArray(devTargets) || devTargets.length === 0)
        throw new Failure('config', 'integrations.tern.options.development.targets must be a non-empty array of target ids');
      const seen = new Set<string>();
      const parsedTargets: string[] = [];
      for (const [i, item] of devTargets.entries()) {
        if (typeof item !== 'string' || !item.trim())
          throw new Failure('config', `integrations.tern.options.development.targets[${i}] must be a non-empty target id`);
        const id = item.trim();
        if (!targets.some((t) => t.id === id))
          throw new Failure('config', `integrations.tern.options.development.targets[${i}] ${id} is not a configured target id`);
        if (!seen.has(id)) {
          seen.add(id);
          parsedTargets.push(id);
        }
      }
      development.targets = parsedTargets;
    }
    const interactive = dev.interactive;
    if (interactive !== undefined) {
      if (typeof interactive !== 'boolean')
        throw new Failure('config', 'integrations.tern.options.development.interactive must be a boolean');
      development.interactive = interactive;
    }
  }
  let client: TernClientOptions | undefined;
  if (raw.client !== undefined) {
    if (!isPlainObject(raw.client)) throw new Failure('config', 'integrations.tern.options.client must be a mapping');
    for (const key of Object.keys(raw.client))
      if (CLIENT_OPTION_KEYS[key] !== true) throw new Failure('config', `integrations.tern.options.client.${key} is not a known option`);
    client = {
      daemon_socket: absoluteSocket(raw.client.daemon_socket, 'integrations.tern.options.client.daemon_socket'),
      control: absoluteSocket(raw.client.control, 'integrations.tern.options.client.control'),
    };
    if (client.daemon_socket === client.control)
      throw new Failure('config', 'options.client daemon_socket and control must be distinct paths');
    for (const target of targets) {
      if (target.host === 'local' && target.tern_socket !== undefined && target.tern_socket !== client.daemon_socket)
        throw new Failure('config', `local target ${target.id}.tern_socket contradicts options.client.daemon_socket`);
    }
  }
  return { development, ...(client ? { client } : {}) };
}

export function parseConfig(raw: unknown): TernConfig {
  if (!isPlainObject(raw)) throw new Failure('config', 'integrations.tern must be a mapping');
  const cfg = raw;
  const known: Record<string, true> = {
    targets: true,
    install_roots: true,
    skill_dirs: true,
    tern_path: true,
    omp_path: true,
    agy_path: true,
    codex_path: true,
    claude_path: true,
    options: true,
  };
  for (const key of Object.keys(cfg))
    if (known[key] !== true) throw new Failure('config', `integrations.tern.${key} is not a known option`);
  const targetsRaw = cfg.targets;
  if (!Array.isArray(targetsRaw) || targetsRaw.length === 0)
    throw new Failure('config', 'integrations.tern.targets must be a non-empty array');
  const targets: TernTarget[] = targetsRaw.map((t, i) => {
    if (!isPlainObject(t)) throw new Failure('config', `targets[${i}] must be an object`);
    for (const key of Object.keys(t)) {
      if (!['id', 'host', 'root', 'tern_host', 'tern_socket', 'capacity', 'install_roots', 'skill_dirs'].includes(key))
        throw new Failure('config', `targets[${i}].${key} is not a known option`);
    }
    const id = str(t.id, `targets[${i}].id`);
    const host = str(t.host, `targets[${i}].host`);
    const root = t.root === undefined ? undefined : containedPath(t.root, `targets[${i}].root`);
    if (t.tern_host !== undefined && (typeof t.tern_host !== 'string' || !t.tern_host.trim()))
      throw new Failure('config', `targets[${i}].tern_host must be a non-empty string`);
    const ternHost = typeof t.tern_host === 'string' ? t.tern_host.trim() : undefined;
    if (host !== 'local' && !ternHost)
      throw new Failure('config', `targets[${i}].tern_host is required for remote targets (the name shown in local \`tern remote hosts\`)`);
    const ternSocket = t.tern_socket === undefined ? undefined : absoluteSocket(t.tern_socket, `targets[${i}].tern_socket`);
    let capacity: number | undefined;
    if (t.capacity !== undefined) {
      if (typeof t.capacity !== 'number' || !Number.isInteger(t.capacity) || t.capacity < 1)
        throw new Failure('config', `targets[${i}].capacity must be a positive integer`);
      capacity = t.capacity;
    }
    const targetInstallRoots = t.install_roots === undefined ? undefined : parseInstallRoots(t.install_roots, `targets[${i}].install_roots`);
    const targetSkillDirs = t.skill_dirs === undefined ? undefined : parseSkillDirs(t.skill_dirs, `targets[${i}].skill_dirs`);
    return {
      id,
      host,
      ...(root !== undefined ? { root } : {}),
      ...(ternHost ? { tern_host: ternHost } : {}),
      ...(ternSocket ? { tern_socket: ternSocket } : {}),
      ...(capacity !== undefined ? { capacity } : {}),
      ...(targetInstallRoots ? { install_roots: targetInstallRoots } : {}),
      ...(targetSkillDirs ? { skill_dirs: targetSkillDirs } : {}),
    };
  });
  if (new Set(targets.map((target) => target.id)).size !== targets.length)
    throw new Failure('config', 'integrations.tern.targets ids must be unique');
  const installRoots = parseInstallRoots(cfg.install_roots, 'install_roots');
  const skillDirs = parseSkillDirs(cfg.skill_dirs, 'skill_dirs');
  for (const key of ['tern_path', 'omp_path', 'agy_path', 'codex_path', 'claude_path']) {
    if (cfg[key] !== undefined && (typeof cfg[key] !== 'string' || !(cfg[key] as string).trim() || /[\u0000\r\n]/.test(cfg[key] as string)))
      throw new Failure('config', `${key} must be a non-empty executable path or name`);
  }
  const ternPath = typeof cfg.tern_path === 'string' ? cfg.tern_path.trim() : 'tern';
  const ompPath = typeof cfg.omp_path === 'string' ? cfg.omp_path.trim() : 'omp';
  const agyPath = typeof cfg.agy_path === 'string' ? cfg.agy_path.trim() : 'agy';
  const codexPath = typeof cfg.codex_path === 'string' ? cfg.codex_path.trim() : 'codex';
  const claudePath = typeof cfg.claude_path === 'string' ? cfg.claude_path.trim() : 'claude';
  const options = parseOptions(cfg.options, targets);
  return { targets, installRoots, skillDirs, ternPath, ompPath, agyPath, codexPath, claudePath, options };
}

const joinPath = (...parts: string[]): string => parts.join('/');

const DEFAULT_ROOT_DIR_NAME = '.factoryio';

/**
 * The bucket under `<target home>/.factoryio`. It is the configured factory
 * project name (the existing project identity), never a directory name: a
 * worktree checkout must not split one project into several record stores.
 */
function projectBucket(factory: unknown): string {
  const name = isPlainObject(factory) && typeof factory.name === 'string' ? factory.name.trim() : '';
  if (!name) throw new Failure('config', 'targets[].root is required when the config names no project (factory.name)');
  if (name === '.' || name === '..' || /[\/\\\u0000\r\n]/.test(name))
    throw new Failure('config', `factory.name ${JSON.stringify(name)} is not a single path segment; set targets[].root explicitly`);
  return name;
}

/** The target's own home; a remote target's home never comes from the coordinator. */
async function targetHome(exec: TargetExecutor, target: TernTarget): Promise<string> {
  const home = await execOn(exec, target, ['printenv', 'HOME'], { timeoutMs: TIMEOUT_QUICK });
  if (home.exitCode !== 0 || !home.stdout.trim())
    throw new Failure('config', `targets[].root is required: HOME is not readable on ${target.host} (target ${target.id})`);
  return containedPath(home.stdout.trim(), `HOME on ${target.host}`);
}

/**
 * Omitted target root -> `<target home>/.factoryio/<project name>`. An explicit
 * root is returned untouched: existing custom locations are never rewritten or
 * cleaned up.
 */
async function resolveRoot(exec: TargetExecutor, target: TernTarget, factory: unknown): Promise<string> {
  if (target.root !== undefined) return target.root;
  const bucket = projectBucket(factory);
  const scope = `${await targetHome(exec, target)}/${DEFAULT_ROOT_DIR_NAME}`;
  const root = `${scope}/${bucket}`;
  // The bucket is one validated segment; keep the containment true by construction.
  if (!root.startsWith(`${scope}/`))
    throw new Failure('config', `derived root ${root} escapes ${scope}; set targets[].root explicitly`);
  return root;
}

async function targetFor(exec: TargetExecutor, cfg: TernConfig, run: Obj, factory: unknown): Promise<TernTarget & { root: string }> {
  const configured = cfg.targets.find((t) => t.id === run.target);
  if (!configured) throw new Failure('target', `no tern target configured for run.target ${String(run.target)}`);
  const target = configured.host === 'local' && cfg.options.client
    ? { ...configured, tern_socket: cfg.options.client.daemon_socket }
    : configured;
  return { ...target, root: await resolveRoot(exec, target, factory) };
}

function validateRunId(id: string): void {
  if (!SESSION_NAME_RE.test(id))
    throw new Failure('input', `run.id ${JSON.stringify(id)} must match ${SESSION_NAME_RE}`);
}

// --------------------------------------------------------------- executor helpers

async function execOn(
  exec: TargetExecutor, target: TernTarget, argv: string[],
  opts?: { stdin?: string; timeoutMs?: number }, writing = false,
): Promise<ExecResult> {
  try {
    return await exec(target, argv, opts);
  } catch (e) {
    throw new Failure(
      'provider',
      `${argv[0]} failed on ${target.id}: ${e instanceof Error ? e.message : String(e)}`,
      writing ? 'unknown' : 'none',
    );
  }
}

async function ternOn(
  exec: TargetExecutor, target: TernTarget, cfg: TernConfig, args: string[],
  opts?: { stdin?: string; timeoutMs?: number }, writing = false,
): Promise<ExecResult> {
  const r = await execOn(exec, target, [cfg.ternPath, ...args], opts, writing);
  if (r.exitCode !== 0)
    throw new Failure('provider', `tern ${args[0]} exited ${r.exitCode}: ${r.stderr.trim() || r.stdout.trim()}`, writing ? 'unknown' : 'none');
  return r;
}

async function ternJson(exec: TargetExecutor, target: TernTarget, cfg: TernConfig, args: string[], timeoutMs = TIMEOUT_QUICK): Promise<Obj> {
  const r = await ternOn(exec, target, cfg, args, { timeoutMs });
  try {
    const parsed = JSON.parse(r.stdout);
    if (!isPlainObject(parsed)) throw new Error('not an object');
    return parsed;
  } catch {
    throw new Failure('protocol', `tern ${args[0]} returned non-JSON output`);
  }
}

async function readFileOn(exec: TargetExecutor, target: TernTarget, path: string): Promise<string | null> {
  const r = await execOn(exec, target, ['cat', path], { timeoutMs: TIMEOUT_QUICK });
  return r.exitCode === 0 ? r.stdout : null;
}

async function readJsonOn(exec: TargetExecutor, target: TernTarget, path: string): Promise<Obj | null> {
  const text = await readFileOn(exec, target, path);
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function writeFileOn(exec: TargetExecutor, target: TernTarget, path: string, content: string): Promise<void> {
  const dir = path.slice(0, path.lastIndexOf('/'));
  const mkdir = await execOn(exec, target, ['mkdir', '-p', dir], { timeoutMs: TIMEOUT_QUICK });
  if (mkdir.exitCode !== 0)
    throw new Failure('provider', `mkdir ${dir} exited ${mkdir.exitCode}: ${mkdir.stderr.trim()}`);
  let r: ExecResult;
  try {
    r = await exec(target, ['tee', path], { stdin: content, timeoutMs: TIMEOUT_QUICK });
  } catch (e) {
    throw new Failure('provider', `write ${path} failed: ${e instanceof Error ? e.message : String(e)}`, 'unknown');
  }
  if (r.exitCode !== 0)
    throw new Failure('provider', `write ${path} exited ${r.exitCode}: ${r.stderr.trim()}`, 'unknown');
}

async function shaOn(exec: TargetExecutor, target: TernTarget, path: string): Promise<string | null> {
  const r = await execOn(exec, target, ['sha256sum', path], { timeoutMs: TIMEOUT_QUICK });
  if (r.exitCode !== 0) return null;
  return r.stdout.trim().split(/\s+/)[0] ?? null;
}

// ----------------------------------------------------------------- lifecycle guard

const LOCK_DIR_NAME = 'lifecycle.lock';

/** Held for the whole of one mutating verb on one run. */
interface RunLock { dir: string; runDir: string; token: string }

const holderNote = (holder: Obj | null): string => {
  if (!holder) return ' (holder record unreadable)';
  const pid = typeof holder.pid === 'number' ? String(holder.pid) : '?';
  const host = typeof holder.host === 'string' && holder.host ? holder.host : '?';
  const at = typeof holder.acquired_at === 'string' && holder.acquired_at ? holder.acquired_at : '?';
  return ` (pid ${pid} on ${host}, since ${at})`;
};

/**
 * The per-run lifecycle lock. One atomic step on the target — `mkdir` of the lock
 * directory, which fails when it already exists — makes it mutual exclusion that
 * holds across processes, controllers and machines sharing that target root. A
 * held lock is never taken as proof the holder died and never stolen: the next
 * writer gets `run_locked` carrying the recorded holder instead.
 */
async function acquireRunLock(
  exec: TargetExecutor, target: TernTarget, runDir: string, runId: string,
): Promise<RunLock> {
  const dir = joinPath(runDir, LOCK_DIR_NAME);
  const parent = await execOn(exec, target, ['mkdir', '-p', runDir], { timeoutMs: TIMEOUT_QUICK }, true);
  if (parent.exitCode !== 0)
    throw new Failure('provider', `mkdir ${runDir} exited ${parent.exitCode}: ${parent.stderr.trim()}`);
  const mk = await execOn(exec, target, ['mkdir', dir], { timeoutMs: TIMEOUT_QUICK }, true);
  if (mk.exitCode !== 0) {
    const isDir = await execOn(exec, target, ['test', '-d', dir], { timeoutMs: TIMEOUT_QUICK });
    if (isDir.exitCode !== 0)
      throw new Failure('provider', `mkdir ${dir} exited ${mk.exitCode}: ${mk.stderr.trim()}`);
    const holder = await readJsonOn(exec, target, joinPath(dir, 'holder.json'));
    throw new Failure('run_locked',
      `run ${runId} already has a lifecycle operation in flight${holderNote(holder)}; it holds ${dir} and nothing was written. ` +
      'Retry once it finishes; a held lock is never cleared or stolen, so after verifying no writer is running ' +
      `(\`tern ls --json\`, runtime status) remove ${dir} yourself.`);
  }
  const token = randomBytes(16).toString('hex');
  try {
    await writeFileOn(exec, target, joinPath(dir, 'holder.json'),
      stableJson({ token, pid: process.pid, host: hostname(), acquired_at: new Date().toISOString() }));
  } catch (error) {
    // Holding a lock nobody can identify would block the next writer for good.
    await execOn(exec, target, ['rm', '-rf', dir], { timeoutMs: TIMEOUT_QUICK }, true).catch(() => undefined);
    throw error;
  }
  return { dir, runDir, token };
}

/**
 * Releases only this holder's lock: a lock cleared and re-taken in the meantime is
 * left to its new owner, and a foreign or missing holder record is never forced
 * away — the failure says the run state has to be re-read.
 */
async function releaseRunLock(
  exec: TargetExecutor, target: TernTarget, lock: RunLock, runId: string,
): Promise<void> {
  const holder = await readJsonOn(exec, target, joinPath(lock.dir, 'holder.json'));
  if (holder === null) return;
  if (holder.token !== lock.token)
    throw new Failure('run_locked',
      `the lifecycle lock of run ${runId} at ${lock.dir} now belongs to another writer${holderNote(holder)}; re-read the run before trusting its state`,
      'unknown');
  const rm = await execOn(exec, target, ['rm', '-rf', lock.dir], { timeoutMs: TIMEOUT_QUICK }, true);
  if (rm.exitCode !== 0)
    throw new Failure('provider',
      `run ${runId} finished its lifecycle step but the lock ${lock.dir} could not be released (rm exited ${rm.exitCode})`, 'unknown');
  await execOn(exec, target, ['rmdir', lock.runDir], { timeoutMs: TIMEOUT_QUICK }, true);
}

/**
 * Runs one mutating verb under the run's lifecycle guard. The guard is released on
 * both paths; a failing verb reports its own error, and a lock that could not be
 * released is what the next attempt reports instead of masking that error.
 */
async function withRunLock<T>(
  exec: TargetExecutor, target: TernTarget, runDir: string, runId: string, body: () => Promise<T>,
): Promise<T> {
  const lock = await acquireRunLock(exec, target, runDir, runId);
  let value: T;
  try {
    value = await body();
  } catch (error) {
    try { await releaseRunLock(exec, target, lock, runId); } catch { /* the next attempt reports the held lock */ }
    throw error;
  }
  await releaseRunLock(exec, target, lock, runId);
  return value;
}

// --------------------------------------------------------------------- tern tree

/** One `tern ls --json` block; `id` doubles as the pane id (verified on 0.9.8). */
interface LsBlock {
  id: number;
  session: string;
  tab: number | null;
  /** The tab's visible name; null until it is renamed. */
  tabName: string | null;
  title: string;
  program: string;
  args: string[];
  command: string | null;
  cwd: string | null;
  /** Exit code, or null while the program still runs. */
  exited: number | null;
  live: boolean;
}

interface LsTab { id: number | null; name: string | null; blocks: LsBlock[] }
interface LsSession { name: string; tabs: LsTab[]; blocks: LsBlock[] }
interface TernTree { sessions: LsSession[]; blocks: LsBlock[] }

/**
 * parse the documented shape `{sessions:[{name,tabs:[{id,name,blocks:[...]}]}],detached}`.
 * The tab name is kept: it is the visible task/role title, separate from the
 * block title an OSC escape can overwrite.
 */
export function parseTree(data: Obj): TernTree {
  const sessions: LsSession[] = [];
  const blocks: LsBlock[] = [];
  const rawSessions = Array.isArray(data.sessions) ? data.sessions : [];
  for (const rawSession of rawSessions) {
    if (!isPlainObject(rawSession)) continue;
    const name = typeof rawSession.name === 'string' ? rawSession.name : '';
    const own: LsBlock[] = [];
    const ownTabs: LsTab[] = [];
    const tabs = Array.isArray(rawSession.tabs) ? rawSession.tabs : [];
    for (const rawTab of tabs) {
      if (!isPlainObject(rawTab)) continue;
      const tab = typeof rawTab.id === 'number' ? rawTab.id : null;
      const tabName = typeof rawTab.name === 'string' && rawTab.name.trim() ? rawTab.name : null;
      const tabBlocks: LsBlock[] = [];
      const rawBlocks = Array.isArray(rawTab.blocks) ? rawTab.blocks : [];
      for (const rawBlock of rawBlocks) {
        if (!isPlainObject(rawBlock) || typeof rawBlock.id !== 'number') continue;
        const block: LsBlock = {
          id: rawBlock.id,
          session: name,
          tab,
          tabName,
          title: typeof rawBlock.title === 'string' ? rawBlock.title : '',
          program: typeof rawBlock.program === 'string' ? rawBlock.program : '',
          args: Array.isArray(rawBlock.args) ? rawBlock.args.filter((a): a is string => typeof a === 'string') : [],
          command: typeof rawBlock.command === 'string' ? rawBlock.command : null,
          cwd: typeof rawBlock.cwd === 'string' ? rawBlock.cwd : null,
          exited: typeof rawBlock.exited === 'number' ? rawBlock.exited : null,
          live: rawBlock.live === true,
        };
        tabBlocks.push(block);
      }
      own.push(...tabBlocks);
      ownTabs.push({ id: tab, name: tabName, blocks: tabBlocks });
    }
    sessions.push({ name, tabs: ownTabs, blocks: own });
    blocks.push(...own);
  }
  return { sessions, blocks };
}

const findBlockById = (tree: TernTree, id: string): LsBlock | null =>
  tree.blocks.find((b) => String(b.id) === id) ?? null;

const sessionByName = (tree: TernTree, name: string): LsSession | null =>
  tree.sessions.find((s) => s.name === name) ?? null;

const windowFlag = (window: string | null): string[] => (window === null ? [] : ['--window', window]);

const blockLocator = (session: string, block: string): string => `${session}/${block}`;

async function readTree(
  exec: TargetExecutor, target: TernTarget, cfg: TernConfig, window: string | null,
): Promise<TernTree> {
  return parseTree(await ternJson(exec, target, cfg, ['ls', '--json', ...windowFlag(window)]));
}

/** A read-back after a write: losing it leaves the provider outcome unknown. */
async function readTreeAfterWrite(
  exec: TargetExecutor, target: TernTarget, cfg: TernConfig, window: string | null, what: string,
): Promise<TernTree> {
  try {
    return await readTree(exec, target, cfg, window);
  } catch (e) {
    throw new Failure('provider', `${what}: tern ls could not be read back (${e instanceof Error ? e.message : String(e)})`, 'unknown');
  }
}

/**
 * The launch argv carries `--session-dir <root>/.factory-state/tern/<id>/sess`: this run's
 * ownership marker. Only the value of that flag counts, so a block that merely
 * mentions this path — in its prompt, in another flag's value — is never attributed
 * to this run, never closed and never adopted on its behalf.
 */
const SESSION_DIR_FLAG = '--session-dir';
const SESSION_DIR_ENV = 'FACTORY_TERN_SESSION_DIR';
const TERMINAL_RECORD_STATUSES = new Set(['cancelled', 'completed', 'failed']);

function isTerminalRecordStatus(status: unknown): boolean {
  return typeof status === 'string' && TERMINAL_RECORD_STATUSES.has(status);
}

/** Decode only literal shell words; never evaluate substitutions or operators. */
function* literalShellWords(command: string): Generator<string> {
  let quote = '';
  let word = '';
  let started = false;
  for (let i = 0; i < command.length; i += 1) {
    const c = command[i]!;
    if (quote === "'") {
      if (c === "'") quote = '';
      else word += c;
      continue;
    }
    if (c === '\\') {
      const next = command[i + 1];
      if (next === undefined) return;
      if (quote === '"' && !'$`"\\\n'.includes(next)) {
        word += c;
      } else {
        i += 1;
        if (next !== '\n') word += next;
      }
      started = true;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = '';
      else if (c === '$' || c === '`') return;
      else word += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      started = true;
    } else if (' \t\n'.includes(c)) {
      if (started) { yield word; word = ''; started = false; }
    } else {
      if (';&|<>()$`'.includes(c) || (c === '#' && !started)) return;
      word += c;
      started = true;
    }
  }
  if (quote === '' && started) yield word;
}

function modelArg(block: LsBlock): string | null {
  const args = /(?:^|\/)(?:sh|bash|zsh|dash|ksh)$/.test(block.program)
    && block.args.length === 2 && (block.args[0] === '-c' || block.args[0] === '-lc')
    ? literalShellWords(block.args[1]!) : block.args;
  let next = false;
  for (const arg of args) {
    if (next) return arg || null;
    if (arg === '--model') next = true;
    else if (arg.startsWith('--model=')) return arg.slice('--model='.length) || null;
  }
  return null;
}

function reusedModelFacts(block: LsBlock | null, record: Obj | null): Obj {
  const observed = block ? modelArg(block) : null;
  const recorded = record && typeof record.actual_model === 'string' ? record.actual_model : null;
  return { actual_model: observed ?? recorded, model_evidence: observed ? 'block_argv' : recorded ? 'recorded_launch_argv' : 'unavailable' };
}

/** Reuse reports the launched mode; changed defaults cannot make an existing worker interactive. */
function reusedInteractiveFacts(record: Obj | null): Obj {
  const interactive = record && typeof record.interactive === 'boolean' ? record.interactive : null;
  return { interactive, interactive_evidence: interactive === null ? 'unavailable' : 'recorded_launch_argv' };
}

function sessionDirArg(block: Pick<LsBlock, 'program' | 'args'>): string | null {
  const words = Array.from(
    /(?:^|\/)(?:sh|bash|zsh|dash|ksh)$/.test(block.program)
      && block.args.length === 2 && (block.args[0] === '-c' || block.args[0] === '-lc')
      ? literalShellWords(block.args[1]!) : [block.program, ...block.args],
  );
  if (words.length > 0 && (words[0] === 'env' || words[0]!.endsWith('/env'))) {
    for (let i = 1; i < words.length; i += 1) {
      const word = words[i]!;
      if (word.startsWith(`${SESSION_DIR_ENV}=`)) {
        const value = word.slice(SESSION_DIR_ENV.length + 1);
        return value === '' ? null : value;
      }
      if (!/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) break;
    }
  }
  let valueNext = false;
  for (const arg of words) {
    if (valueNext) return arg === '' ? null : arg;
    if (arg === SESSION_DIR_FLAG) {
      valueNext = true;
      continue;
    }
    if (arg.startsWith('--session-dir=')) {
      const value = arg.slice(SESSION_DIR_FLAG.length + 1);
      return value === '' ? null : value;
    }
  }
  return null;
}

const markerMatches = (tree: TernTree, sessDir: string): LsBlock[] =>
  tree.blocks.filter((b) => sessionDirArg(b) === sessDir);

const dedupeBlocks = (blocks: LsBlock[]): LsBlock[] => {
  const seen = new Set<number>();
  const out: LsBlock[] = [];
  for (const block of blocks) {
    if (seen.has(block.id)) continue;
    seen.add(block.id);
    out.push(block);
  }
  return out;
};

/** Prefer a running block, then the earliest: duplicates of one run converge on one owner. */
function pickLiveBlock(blocks: LsBlock[]): LsBlock | null {
  const live = blocks.filter((b) => b.exited === null);
  const pool = live.length > 0 ? live : blocks;
  return pool.slice().sort((a, b) => a.id - b.id)[0] ?? null;
}

function pickSessionBlock(blocks: LsBlock[], preferId: string | null): LsBlock | null {
  if (preferId !== null) {
    const hit = blocks.find((b) => String(b.id) === preferId);
    if (hit) return hit;
  }
  const omp = blocks.find((b) => /(^|\/)omp$/.test(b.program));
  return omp ?? pickLiveBlock(blocks);
}

// ---------------------------------------------------------------------- placement

const PLACEMENT_KINDS: Record<string, true> = { block: true, tab: true, session: true };

interface RunPlacement {
  kind: 'block' | 'tab' | 'session';
  /** null = no window key known; "" is tern's first window. */
  window: string | null;
  /** Parent session for block/tab; the run's own session name for session. */
  session: string | null;
  /** Parent block for block placement. */
  block: string | null;
}

export interface PaneContext { pane: string | null; window: string | null }

/** The pane this process runs in; a defined-but-empty TERN_WINDOW_KEY is tern's first window. */
export function paneContext(env: Record<string, string | undefined> = process.env): PaneContext {
  const raw = env.TERN_PANE;
  return {
    pane: typeof raw === 'string' && raw.trim() ? raw.trim() : null,
    window: env.TERN_WINDOW_KEY === undefined ? null : env.TERN_WINDOW_KEY,
  };
}

export function parsePlacement(input: Obj): RunPlacement | null {
  const raw = input.placement;
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw)) throw new Failure('input', 'input.placement must be an object');
  const kind = str(raw.kind, 'placement.kind');
  if (PLACEMENT_KINDS[kind] !== true)
    throw new Failure('input', `placement.kind must be "block", "tab" or "session", got ${JSON.stringify(kind)}`);
  let window: string | null = null;
  if (raw.window !== undefined && raw.window !== null) {
    if (typeof raw.window !== 'string')
      throw new Failure('input', 'placement.window must be a string ("" names tern\'s first window)');
    window = raw.window;
  }
  if (kind === 'session') return { kind, window, session: null, block: null };
  const session = str(raw.session, 'placement.session');
  if (kind === 'tab') return { kind, window, session, block: null };
  return { kind, window, session, block: idText(raw.block, 'placement.block') };
}

interface PlacementResolution {
  placement: RunPlacement;
  /** Present when the parent came from this process's pane instead of an explicit placement. */
  parent: Obj | null;
  window: string | null;
}

/** Explicit coordinates are trusted only after the target's own tree shows them. */
function verifyPlacement(
  placement: RunPlacement, tree: TernTree, runId: string, target: TernTarget,
): RunPlacement {
  if (placement.kind === 'session') return { ...placement, session: runId };
  const session = sessionByName(tree, placement.session ?? '');
  const scope = placement.window === null ? '' : ` (window ${JSON.stringify(placement.window)})`;
  if (!session)
    throw new Failure('placement_unverified', `placement.session ${JSON.stringify(placement.session)} is not in target ${target.id}'s tern tree${scope}`);
  if (placement.kind === 'tab') return placement;
  const block = session.blocks.find((b) => String(b.id) === placement.block);
  if (!block)
    throw new Failure('placement_unverified', `placement.block ${String(placement.block)} is not a block of session ${String(placement.session)} in target ${target.id}'s tree${scope}`);
  if (block.exited !== null)
    throw new Failure('placement_unverified', `placement.block ${String(placement.block)} already exited with ${block.exited}; place the run beside a live block`);
  return placement;
}

async function readPaneIdentity(exec: TargetExecutor, target: TernTarget, cfg: TernConfig): Promise<Obj> {
  try {
    const who = await ternJson(exec, target, cfg, ['whoami', '--json']);
    if (!Array.isArray(who.hops) || who.hops.length === 0)
      throw new Failure('placement_context_missing', 'tern whoami returned no identity chain for this pane');
    return who;
  } catch (e) {
    if (e instanceof Failure && e.code === 'placement_context_missing') throw e;
    throw new Failure('placement_context_missing', `tern whoami could not confirm the pane identity: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Default placement: the block holding this process's pane. Identified by id in
 * the target's tree (never by focus or by the first window), then by identity
 * chain so a pane on another machine cannot silently adopt a local target.
 */
async function derivePlacement(
  exec: TargetExecutor, cfg: TernConfig, target: TernTarget, tree: TernTree, env: PaneContext, runId: string,
): Promise<PlacementResolution> {
  if (target.host !== 'local')
    throw new Failure('placement_context_missing',
      `the default placement needs the Tern daemon of the machine this process runs on, but target ${target.id} is remote; pass input.placement (kind "block"/"tab" with coordinates from that machine, or "session")`);
  if (env.pane === null)
    throw new Failure('placement_context_missing',
      `no verified Tern parent for run ${runId}: TERN_PANE is unset${env.window === null ? '' : ` (only window ${JSON.stringify(env.window)} is known)`} and input.placement is missing; the adapter does not guess a parent block from the first window nor fall back to a separate session — pass placement {kind:"block"|"tab"|"session"}`);
  if (!Number.isSafeInteger(Number(env.pane)))
    throw new Failure('placement_context_missing', `TERN_PANE ${JSON.stringify(env.pane)} is not a tern block id`);
  const identity = await readPaneIdentity(exec, target, cfg);
  const hops = Array.isArray(identity.hops) ? identity.hops.filter(isPlainObject) : [];
  if (!(hops.length === 1 && hops[0].method === 'local'))
    throw new Failure('placement_identity_mismatch',
      `the pane running this process is not on target ${target.id}'s machine (identity chain ${stableJson(identity)}); pass input.placement explicitly`);
  const block = findBlockById(tree, env.pane);
  if (!block)
    throw new Failure('placement_unverified',
      `TERN_PANE ${env.pane} is not a block in target ${target.id}'s tern tree${env.window === null ? '' : ` (window ${JSON.stringify(env.window)})`}; the pane belongs to another window or daemon — pass input.placement explicitly`);
  if (block.exited !== null)
    throw new Failure('placement_unverified', `the pane's block ${env.pane} already exited with ${block.exited}; place the run beside a live block`);
  return {
    placement: { kind: 'block', window: env.window, session: block.session, block: String(block.id) },
    parent: { pane: env.pane, identity },
    window: env.window,
  };
}

// -------------------------------------------------------------------- prompt/overlay

const yamlScalar = (v: string): string => `'${v.replace(/'/g, "''")}'`;

/** Worker config overlay: role models plus the configured skill roots (dependency roots stay out of it). */
export function buildOverlay(roles: Record<string, string>, skillDirs: string[] = []): string {
  const lines: string[] = ['setupVersion: 1000', 'startup:', '  setupWizard: false', '  checkUpdate: false'];
  const roleKeys = Object.keys(roles);
  if (roleKeys.length > 0) {
    lines.push('task:', '  agentModelOverrides:');
    for (const role of roleKeys) lines.push(`    ${role}: ${yamlScalar(roles[role])}`);
  }
  if (skillDirs.length > 0) {
    lines.push(
      'skills:',
      '  enableAgentsUser: false',
      '  enablePiUser: false',
      '  enableClaudeUser: false',
      '  enableClaudeProject: false',
      '  enablePiProject: false',
      '  enableAgentsProject: false',
      '  customDirectories:',
      ...skillDirs.map((dir) => `    - ${yamlScalar(dir)}`),
    );
  }
  return lines.join('\n') + '\n';
}

export interface WorkerPromptInput {
  runId: string;
  task: string;
  goal: string;
  scope: string;
  context: string;
  acceptance: string[];
  verification: string[];
  params: Record<string, string>;
  answers: { question: string; answer: string; source: string }[];
  workflow: {
    id: string;
    version: string;
    source: { kind: string; root_id: string; path: string };
    body: string;
  };
  standing: string;
  output: { dir: string; branch: string; base: string };
  forbidden: string[];
  reportPath: string;
  /** true when the worker runs as an interactive session a human can join. */
  interactive: boolean;
  handoffPolicy: 'direct' | 'coordinator';
}

/** Deterministic worker prompt from ExecutionInput — contract §5.3. */
export function buildWorkerPrompt(i: WorkerPromptInput): string {
  const L: string[] = [];
  L.push(`# Factory worker run: ${i.runId}`, `task: ${i.task}`, '');
  L.push('## Goal', i.goal, '');
  L.push('## Scope', i.scope, '');
  L.push('## Context', i.context, '');
  L.push('## Acceptance criteria');
  L.push('## Communication');
  L.push(
    'Report to the dispatcher only for a real blocker, a decision that needs a human, a delivered result, or a real contract delta (scope, authorization or input changed). No progress narration, no status pings, no "still working" updates.',
    'Never ask the dispatcher to confirm what you already reported, and never poll for status: a run is observed through its record, artifacts and report, not through messages.',
    'Do not invent a recipient address, conversation or message id. This prompt names no channel beyond the report path; send a human message only when your workflow and the authorization in Context name a real, reachable one.',
    'Report observed outcomes and verified addresses. For Tern placement use the actual task tab and pane, without layout version labels.',
    'Resolve every other problem yourself inside the authorization you were given.',
    '',
  );
  L.push('## Delegation inside this task');
  L.push(
    'You are the Task Owner. Follow the selected workflow for architecture and independent code review: use a separate subagent context for design and a read-only reviewer that did not write the change for CR. You may delegate coding within an explicit file or worktree scope.',
    'Give each delegate the original intent, scope, acceptance criteria, workspace or pinned revision, and evidence to return. Parallelize disjoint writes and sequence shared writes. Synthesize design output, integrate changes, and address review findings yourself. You own the PR, merge, task state and wrap-up in this session.',
    '',
  );
  L.push('## Verification (workflow checkpoint only)');
  L.push(
    'Run the commands below only at the verification checkpoint the workflow body names, and only for the stage this run reaches. A stage awaiting human review, such as a prototype or API design, is not verified.',
    'Reuse a check already recorded at the same head, scope and environment instead of rerunning it; a reviewer verdict must cover the current head. Do not repeat screenshots or captures whose subject and state did not change.',
    'Stable mechanical regression belongs to CI: do not duplicate a CI-covered check locally, and read the CI result for the delivered head rather than rerunning it.',
  );
  for (const v of i.verification) L.push(`- ${v}`);
  L.push('');
  L.push('## Parameters');
  for (const [k, v] of Object.entries(i.params)) L.push(`- ${k}: ${v}`);
  L.push('');
  L.push('## Answers from the dispatcher');
  if (i.answers.length === 0) L.push('(none)');
  for (const a of i.answers) L.push(`- Q: ${a.question}`, `  A: ${a.answer} (source: ${a.source})`);
  L.push('');
  const source = `${i.workflow.source.kind}:${i.workflow.source.root_id}:${i.workflow.source.path}`;
  L.push(`## Workflow: ${i.workflow.id} ${i.workflow.version} (${source})`, i.workflow.body, '');
  L.push('## Standing orders (adopted at dispatch)', i.standing, '');
  L.push('## Output', `- working directory: ${i.output.dir}`, `- branch: ${i.output.branch} (base: ${i.output.base})`, '');
  L.push('## Forbidden');
  if (i.forbidden.length === 0) L.push('(none)');
  for (const f of i.forbidden) L.push(`- ${f}`);
  L.push('');
  L.push('## Human handoff');
  L.push(
    `Effective handoff_policy: ${i.handoffPolicy}. The dispatcher resolved it and fixed it in this input before the digest; this run does not re-derive it.`,
    i.handoffPolicy === 'coordinator'
      ? 'At a human decision checkpoint, write HANDOFF and let the coordinator remove routine noise before anything reaches a human. Do not send it yourself.'
      : 'At a human decision checkpoint, prepare the checkpoint for the requester. If no real channel is named above, write HANDOFF to the report and end.',
    `Control: run ${i.runId} belongs to the dispatcher that started it. Keep one writer for its branch and PR; never resume, restart or create another run, never take over a run you did not start, and never treat a run record on disk as a live process.`,
    'An approval already present under Answers is reused as-is; do not request it again. A timeout, a bot receipt, a received/acknowledged status or a request count is not an approval.',
    '',
  );
  L.push('## Delivery and merge');
  L.push(
    'You own delivery end to end: the merge, the task-provider state and the cleanup are yours, not the coordinator.',
    'Deliver the artifact the workflow names: a PR, a report, or both. READY and green CI are not merge authorization on their own.',
    'A request to deliver ("fix it", "take this over", "drive it to delivery", "merge") already carries merge authorization for this task, and the dispatcher passes it in this contract. Proceed through the authorized delivery steps in this session without asking again.',
    'Honor an explicit PR-only, design-only or human-review boundary. If the workflow requires a merge and the contract genuinely carries no authorization for it, write HANDOFF once asking for the missing decision.',
    'Merge when the workflow allows it, `merge` is not listed under Forbidden, authorization applies, and current-head verification, CI, and all required review pass, including independent CR when the workflow calls for it. Resolve conflicts and blockers before merging. Read back `merged` and the merge commit.',
    'Delivery includes the task provider: move the tracked issue (for example Linear) to its agreed Done state only after the acceptance and merge are real, then read the state back. Never claim a state the provider read-back does not show.',
    'Delivery cleanup covers only this task’s worktree and owned merged branches. Preserve the user’s active checkout, unrelated changes and other tasks’ branches.',
    'Deferring the merge or the task-state update to the coordinator is an unfinished delivery. The coordinator only verifies your receipts (merged commit, state read-back, cleanup facts) and compensates a step you genuinely could not do, recording why.',
    'Publishing, deploying and rollback always need authorization from the current task; never infer one from an earlier workflow step.',
    '',
  );
  L.push('## Wrap-up (your job)');
  L.push(
    'Own /wrap-up in this same task session. Use the harness command only after checking that its source matches this checklist and respects the task boundaries. Otherwise run these steps directly. Confirm completed steps by read-back, and apply merge and cleanup only within the authorized delivery boundary.',
    '1. Classify workspace changes by diff, not by filename: commit only the hunks this task owns and leave foreign or unrelated changes untouched.',
    '2. CI must be green on the delivered head before the merge.',
    '3. Merge without a merge commit: rebase when the branch carries clean semantic commits; squash only messy temporary history.',
    '4. Switch to the base branch and pull it from a safe checkout that this task is authorized to update.',
    '5. Remove the task worktree only after confirming the task is merged and no unlanded or unrelated changes would be discarded.',
    '6. Delete the merged local branch.',
    '7. Delete the remote branch if it still exists and is owned by this merged task.',
    '8. Run `git fetch --prune`.',
    '9. Sync the task provider state (for example Linear to Done) and read it back.',
    '',
  );
  L.push(
    '## Report',
    `When done (or blocked), write ${i.reportPath} containing one JSON object:`,
    `{"status": "READY|HANDOFF|BLOCKED|FAILED", "prs": ["url", ...], "checks": [{"name": "...", "status": "pass|fail", "url": "..."}], "blockers": ["..."]}`,
    'Optional keys: change, branch, head_sha, artifacts, verification, commands, deviations, handoff, summary, permissions, unknowns, merge, cleanup, task_state.',
    'A finished delivery reports facts, not prose: merge ({merged, commit, method}), task_state ({provider, value, read_back}) and cleanup ({worktree_removed, branch_deleted_local, branch_deleted_remote, pruned}).',
    'READY only when the entire workflow reaches its final boundary; an intermediate checkpoint awaiting human review is HANDOFF. verification entries carry command, status, head_sha, scope, environment and verifier; a reused result also carries reused: true and source (run id, report path or URL) instead of a fresh command. approval evidence in handoff carries the exact answer and its source.',
    'permissions records the authorizations actually relied on and any action skipped for lack of one; unknowns lists what the report does not establish. handoff or BLOCKED requires non-empty blockers.',
    'Never call a tool that blocks until a person answers, such as amg_ask: a worker has no live answer channel. At a human decision checkpoint, write HANDOFF with the question in blockers and end the current turn.',
    ...(i.interactive
      ? [`This run is interactive: write the report to ${i.reportPath} before yielding at a checkpoint. Keep the session available for human takeover; do not exit the harness or force termination. The dispatcher does not relay live answers into this session.`]
      : ['This run is silent: after writing HANDOFF, end this run. Do not wait for a live answer or continue past the checkpoint.']),
    '',
  );
  return L.join('\n');
}

// -------------------------------------------------------------------- input shapes

interface RunAddress { provider: string; target: string; id: string; [key: string]: string }

function parseRunAddress(input: Obj): RunAddress {
  const run = isPlainObject(input.run) ? input.run : null;
  if (!run) throw new Failure('input', 'input.run is required');
  const provider = str(run.provider, 'run.provider');
  if (provider !== 'tern') throw new Failure('input', `run.provider must be "tern", got ${provider}`);
  const target = str(run.target, 'run.target');
  const id = str(run.id, 'run.id');
  validateRunId(id);
  return { provider, target, id };
}

/** Worker capabilities a resolved workflow requires; `requires` is the definition's own list. */
function checkCapabilities(host: Obj | null, workflow: Obj): void {
  if (host) {
    if (host.wake !== 'native_loop')
      throw new Failure('host_unsupported', `host.wake must be "native_loop", got ${String(host.wake)}`);
    return;
  }
  const requires = Array.isArray(workflow.requires) ? workflow.requires : [];
  const missing = requires.filter((c) => typeof c === 'string' && WORKER_CAPABILITIES[c] !== true);
  if (missing.length > 0)
    throw new Failure('workflow_capability_unsupported', `workflow requires unsupported worker capabilities: ${missing.join(', ')}`);
}

/**
 * Every declared dependency file must match on the target. Roots are resolved by
 * `install_roots.<root id>`: a definition can mix the factory skill root with the
 * global and project roots, so a single root id cannot vouch for the closure.
 */
async function verifyDependencies(
  exec: TargetExecutor, target: TernTarget, cfg: TernConfig, workflow: Obj,
): Promise<void> {
  const deps = isPlainObject(workflow.dependencies) ? workflow.dependencies : {};
  const files = Array.isArray(deps.files) ? deps.files : [];
  if (files.length === 0) return;
  const declaredRoots = Array.isArray(deps.roots) ? deps.roots : [];
  const rootIds = new Set<string>();
  for (const root of declaredRoots) {
    if (!isPlainObject(root) || typeof root.id !== 'string' || !root.id)
      throw new Failure('dependency_override_unverifiable', 'dependencies.roots entries must be {id, kind, path}');
    rootIds.add(root.id);
  }
  for (const f of files) {
    if (!isPlainObject(f) || typeof f.path !== 'string' || typeof f.sha256 !== 'string' || typeof f.root !== 'string' || !f.root)
      throw new Failure('dependency_mismatch', 'dependencies.files entries must be {root, path, sha256}');
    if (!rootIds.has(f.root))
      throw new Failure('dependency_override_unverifiable', `dependency file ${f.path} names root ${f.root}, which dependencies.roots does not declare`);
  }
  // Every declared root this run actually reads must be mapped on the target.
  const usedRoots = [...new Set(files.map((f) => (f as Obj).root as string))];
  const effectiveInstallRoots = { ...cfg.installRoots, ...(target.install_roots ?? {}) };
  const rootPaths = new Map<string, string>();
  for (const rootId of usedRoots) {
    const rootPath = effectiveInstallRoots[rootId];
    if (!rootPath)
      throw new Failure('dependency_override_unverifiable', `no install_roots mapping for root_id ${rootId}`);
    rootPaths.set(rootId, rootPath.replace(/\/+$/, ''));
  }
  for (const f of files) {
    const file = f as Obj;
    const rel = file.path as string;
    if (!rel || rel.startsWith('/') || rel.split('/').some((part: string) => part === '..' || part === '.'))
      throw new Failure('dependency_mismatch', `dependency path must be relative and contained: ${rel}`);
    const rootPath = rootPaths.get(file.root as string) as string;
    const actual = await shaOn(exec, target, `${rootPath}/${rel}`);
    if (actual === null || actual !== (file.sha256 as string).toLowerCase())
      throw new Failure('dependency_mismatch', `dependency file missing or hash mismatch: ${file.root}:${rel}`);
  }
}

// ------------------------------------------------------------------- run handles

/** What this run owns; every verb addresses the run through it. */
interface RunHandle {
  kind: 'block' | 'tab' | 'session';
  /** The session holding the owned block: the parent session for block/tab, the run's own for session. */
  session: string;
  block: string | null;
  tab: string | null;
}

function handleOf(record: Obj, runId: string): RunHandle {
  const raw = isPlainObject(record.handle) ? record.handle : null;
  if (raw) {
    const kind = typeof raw.kind === 'string' && PLACEMENT_KINDS[raw.kind] === true ? raw.kind as RunHandle['kind'] : null;
    if (!kind) throw new Failure('run_state_unreadable', `run record ${String(record.id)} has an unreadable handle.kind`);
    const session = typeof raw.session === 'string' && raw.session ? raw.session : runId;
    return { kind, session, block: idTextOrNull(raw.block), tab: idTextOrNull(raw.tab) };
  }
  // Records written before placement existed own exactly one session named after the run.
  const session = typeof record.session === 'string' && record.session ? record.session : runId;
  return { kind: 'session', session, block: idTextOrNull(record.block), tab: null };
}

const assertOwnSession = (runId: string, handle: RunHandle): void => {
  if (handle.kind === 'session' && handle.session !== runId)
    throw new Failure('run_state_unreadable',
      `run ${runId} claims session ${handle.session}; refusing to kill a session that is not the run's own address`);
};

/**
 * A verb reports the reconciled block's coordinates, never the record's: a session
 * can be renamed after the record was written, and ownership follows the block id.
 */
function handleFromBlock(kind: RunHandle['kind'], block: LsBlock): RunHandle {
  return { kind, session: block.session, block: String(block.id), tab: block.tab === null ? null : String(block.tab) };
}

interface Reconciled { owned: LsBlock | null; strays: LsBlock[] }

/**
 * Find what this run owns in the tree. Only a record handle or the run's own
 * session address yields `owned`; anything else carrying this run's launch
 * marker is a stray, which blocks a second create instead of duplicating it.
 */
function reconcile(
  tree: TernTree, handle: RunHandle | null, runId: string, sessDir: string,
): Reconciled {
  const markers = markerMatches(tree, sessDir);
  if (handle !== null && handle.block !== null) {
    const owned = findBlockById(tree, handle.block);
    if (owned) {
      const sameAddress = handle.kind === 'session' ? sessionByName(tree, runId)?.blocks ?? [] : [];
      return { owned, strays: dedupeBlocks([...markers, ...sameAddress]).filter((b) => b.id !== owned.id) };
    }
    return { owned: null, strays: dedupeBlocks(markers) };
  }
  if (handle === null) {
    const session = sessionByName(tree, runId);
    const blocks = session ? session.blocks : [];
    return { owned: null, strays: dedupeBlocks(blocks.length > 0 ? blocks : markers) };
  }
  if (handle.kind === 'session') {
    const blocks = sessionByName(tree, runId)?.blocks ?? [];
    const owned = pickSessionBlock(blocks, null);
    if (owned) return { owned, strays: dedupeBlocks([...blocks, ...markers]).filter((b) => b.id !== owned.id) };
  }
  return { owned: null, strays: dedupeBlocks(markers) };
}

function decideStart(
  record: Obj | null, owned: LsBlock | null, strays: LsBlock[], digest: string, isHost: boolean,
): 'reuse' | 'rebuild' | 'create' | 'conflict' | 'unreadable' {
  // A terminal record (cancelled/completed/failed) with no live panes may be cleanly replaced.
  if (record && isTerminalRecordStatus(record.status) && !owned && strays.length === 0)
    return 'create';
  // A cancelled run that never had a record keeps an empty digest: it claims nothing.
  if (record && typeof record.execution_digest === 'string' && record.execution_digest && record.execution_digest !== digest)
    return 'conflict';
  if (owned) return isHost && owned.exited !== null ? 'rebuild' : 'reuse';
  if (strays.length > 0) return 'unreadable';
  return 'create';
}

async function closeBlocks(
  exec: TargetExecutor, target: TernTarget, cfg: TernConfig, window: string | null, blocks: LsBlock[],
): Promise<string[]> {
  const closed: string[] = [];
  for (const block of dedupeBlocks(blocks)) {
    await ternOn(exec, target, cfg,
      ['close', blockLocator(block.session, String(block.id)), '--json', ...windowFlag(window)],
      { timeoutMs: TIMEOUT_QUICK }, true);
    closed.push(blockLocator(block.session, String(block.id)));
  }
  return closed;
}

/**
 * Duplicate blocks of one run (a concurrent start lost the race): closing them
 * converges on a single owned block. A failure here must not fail a run that
 * already started, so it is counted for the caller to report.
 */
async function closeDuplicates(
  exec: TargetExecutor, target: TernTarget, cfg: TernConfig, window: string | null, blocks: LsBlock[],
): Promise<{ closed: number; failed: number }> {
  let closed = 0;
  let failed = 0;
  for (const block of dedupeBlocks(blocks)) {
    try {
      await ternOn(exec, target, cfg,
        ['close', blockLocator(block.session, String(block.id)), '--json', ...windowFlag(window)],
        { timeoutMs: TIMEOUT_QUICK }, true);
      closed += 1;
    } catch {
      failed += 1;
    }
  }
  return { closed, failed };
}

function executionCommand(target: TernTarget, cfg: TernConfig, args: string[]): string[] {
  const socket = target.tern_socket ?? (target.host === 'local' ? cfg.options.client?.daemon_socket : undefined);
  const argv = socket ? ['env', `TERN_DAEMON_SOCKET=${socket}`, cfg.ternPath, ...args] : [cfg.ternPath, ...args];
  return target.host === 'local' ? argv
    : ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '--', target.host, argv.map(shellQuote).join(' ')];
}

function clientCommand(cfg: TernConfig, args: string[]): string[] {
  const client = cfg.options.client;
  return [cfg.ternPath, 'ctl', ...(client ? ['--control', client.control] : []), ...args];
}

function entryCommands(target: TernTarget, cfg: TernConfig, handle: RunHandle, window: string | null): string[][] {
  const entry: string[][] = [];
  if (target.host !== 'local' && target.tern_host) entry.push(clientCommand(cfg, ['remote', 'switch', target.tern_host]));
  else if (cfg.options.client) entry.push(clientCommand(cfg, ['remote', 'switch', 'local']));
  entry.push(clientCommand(cfg, ['session', 'switch', handle.session]));
  if (handle.block !== null)
    entry.push(executionCommand(target, cfg, ['focus', blockLocator(handle.session, handle.block), ...windowFlag(window)]));
  return entry;
}
interface ClientOwnership { daemon_socket: string; control: string; pid: number }
interface ClientAttachment extends ClientOwnership { daemon_ensured: boolean }

function clientSetupCommands(cfg: TernConfig): string[][] {
  const client = cfg.options.client!;
  return [
    ['env', `TERN_DAEMON_SOCKET=${client.daemon_socket}`, cfg.ternPath, 'daemon', '--socket', client.daemon_socket, '--login'],
    ['env', `TERN_DAEMON_SOCKET=${client.daemon_socket}`, cfg.ternPath, '--control', client.control],
  ];
}

function clientLocalTarget(cfg: TernConfig): TernTarget {
  return { id: 'tern-client', host: 'local', root: '/', tern_socket: cfg.options.client!.daemon_socket };
}

/** Read-only ownership check, usable even when the dedicated daemon is absent. */
async function probeClient(exec: TargetExecutor, cfg: TernConfig): Promise<ClientOwnership | null> {
  const client = cfg.options.client;
  if (!client) return null;
  const local = clientLocalTarget(cfg);
  const owners = await execOn(exec, local, ['lsof', '-n', '-P', '-t', '--', client.control], { timeoutMs: TIMEOUT_QUICK });
  const pids = [...new Set(owners.stdout.trim().split(/\s+/).filter((pid) => /^\d+$/.test(pid)))];
  if (owners.exitCode !== 0 || pids.length === 0)
    throw new Failure('client_setup_required', `No client owns configured local control endpoint ${client.control}. Setup must switch to display 1 / desktop 4, start the dedicated daemon and detach the graphical client using these argv arrays, retain its process handle, and verify its window there: ${JSON.stringify(clientSetupCommands(cfg))}. No daemon or client was started by this attempt.`);
  if (pids.length !== 1)
    throw new Failure('client_endpoint_mismatch', `Control endpoint ${client.control} has multiple owners; refusing to attach or restart any process`);
  const pid = pids[0]!;
  const process = await execOn(exec, local, ['ps', 'eww', '-p', pid, '-o', 'command='], { timeoutMs: TIMEOUT_QUICK });
  const escapeRe = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const command = process.stdout.trim();
  const endpoint = new RegExp(`(?:^|\\s)--control(?:=|\\s+)${escapeRe(client.control)}(?=\\s|$)`);
  const daemon = new RegExp(`(?:^|\\s)TERN_DAEMON_SOCKET=${escapeRe(client.daemon_socket)}(?=\\s|$)`);
  const executable = command.split(/\s+/, 1)[0]?.split('/').pop();
  const expected = cfg.ternPath.split('/').pop();
  if (process.exitCode !== 0 || executable !== expected || !endpoint.test(command) || !daemon.test(command))
    throw new Failure('client_endpoint_mismatch', `Owner ${pid} of ${client.control} is not the configured Tern client launched with TERN_DAEMON_SOCKET=${client.daemon_socket}; refusing to route another client. Reopen only this dedicated client using setup's recorded process handle.`);
  return { ...client, pid: Number(pid) };
}

/** Setup owns GUI placement. Runtime ensures only the verified client's daemon. */
async function ensureClient(
  exec: TargetExecutor, cfg: TernConfig, owner: ClientOwnership | null,
): Promise<ClientAttachment | null> {
  if (!owner) return null;
  const client = cfg.options.client!;
  const local = clientLocalTarget(cfg);
  // --login is idempotent and addresses only this configured daemon socket.
  await ternOn(exec, local, cfg, ['daemon', '--socket', client.daemon_socket, '--login'], { timeoutMs: TIMEOUT_QUICK }, true);
  try {
    const inspected = await ternJson(exec, local, cfg, ['inspect', '--json']);
    if (!Array.isArray(inspected.clients)) throw new Failure('protocol', 'dedicated daemon inspect must return clients');
    const state = await ternJson(exec, local, cfg, ['ctl', '--control', client.control, 'state']);
    if (state.ok !== true || !isPlainObject(state.hosts) || !Array.isArray(state.hosts.hosts) || !Array.isArray(state.sessions))
      throw new Failure('protocol', 'configured client state is missing hosts/sessions readback');
  } catch (error) {
    throw new Failure('client_unavailable', `Configured daemon ${client.daemon_socket} was ensured with --login and may remain running; client ${client.control} readback failed: ${error instanceof Error ? error.message : String(error)}. No global daemon was restarted or stopped.`, 'unknown');
  }
  return { ...owner, daemon_ensured: true };
}

async function routeClient(
  exec: TargetExecutor, cfg: TernConfig, target: TernTarget,
  session?: string, block?: string | null, window: string | null = null,
): Promise<void> {
  const client = cfg.options.client;
  if (!client) return;
  const local = clientLocalTarget(cfg);
  try {
    await ternOn(exec, local, cfg, ['ctl', '--control', client.control, 'remote', 'switch', target.host === 'local' ? 'local' : target.tern_host!], { timeoutMs: TIMEOUT_QUICK }, true);
    if (session !== undefined)
      await ternOn(exec, local, cfg, ['ctl', '--control', client.control, 'session', 'switch', session], { timeoutMs: TIMEOUT_QUICK }, true);
    if (session !== undefined && block != null)
      await ternOn(exec, target, cfg, ['focus', blockLocator(session, block), ...windowFlag(window)], { timeoutMs: TIMEOUT_QUICK }, true);
    // UI actions may settle asynchronously. Repeat only this bounded observation;
    // the host/session switch and focus commands above are each sent once.
    const deadline = Date.now() + 5_000;
    let readError: unknown;
    for (let attempt = 0; attempt < 12 && Date.now() < deadline; attempt += 1) {
      try {
        const state = await ternJson(exec, local, cfg, ['ctl', '--control', client.control, 'state'], Math.max(1, Math.min(1_000, deadline - Date.now())));
        const hosts = isPlainObject(state.hosts) ? state.hosts : {};
        const selected = Array.isArray(hosts.hosts)
          ? hosts.hosts.find((row) => isPlainObject(row) && row.name === hosts.current) : null;
        const correctHost = isPlainObject(selected) && selected.state === 'Connected'
          && (target.host === 'local' ? selected.address === ''
            : selected.name === target.tern_host || selected.address === target.tern_host);
        const correctSession = session === undefined || (Array.isArray(state.sessions)
          && state.sessions.some((row) => isPlainObject(row) && row.name === session && row.current === true));
        const correctBlock = block == null || (isPlainObject(state.focused) && idTextOrNull(state.focused.id) === block);
        if (state.ok === true && correctHost && correctSession && correctBlock) return;
      } catch (error) { readError = error; }
      const pause = Math.min(200, deadline - Date.now());
      if (attempt < 11 && pause > 0) {
        const wait = Promise.withResolvers<void>();
        setTimeout(wait.resolve, pause);
        await wait.promise;
      }
    }
    throw new Failure('client_route_unverified', `Scoped client did not read back connected target ${target.tern_host ?? target.id}${session === undefined ? '' : `, session ${session}`}${block == null ? '' : `, block ${block}`} within the bounded observation window${readError instanceof Error ? `: ${readError.message}` : ''}`);
  } catch (error) {
    throw new Failure('client_route_unverified', `Client ${client.control} route readback failed: ${error instanceof Error ? error.message : String(error)}. Dedicated daemon ${client.daemon_socket} remains managed by Tern; this request may already have started its run. Read runtime status before retrying. No client or daemon was killed.`, 'unknown');
  }
}

function resolveHandoffPolicy(input: Obj): 'direct' | 'coordinator' {
  const policy = input.handoff_policy;
  if (policy === undefined) return 'direct';
  if (policy !== 'direct' && policy !== 'coordinator')
    throw new Failure('input', 'input.handoff_policy must be direct or coordinator');
  return policy;
}

// ------------------------------------------------------------------------- start

interface LaunchPaths {
  sessDir: string;
  overlayPath: string;
  promptPath: string;
  reportPath: string;
  workflow: Obj;
  runId: string;
}

interface Launch {
  ternArgv: string[];
  ternCwd: string;
  overlay: string;
  promptText: string | null;
  markerPrefix: string | undefined;
  maxTimebox: number | undefined;
}

/** `input.stage` when it is a usable stage name; a non-string stage is an input error. */
function stageOf(input: Obj): string | null {
  const stage = input.stage;
  if (stage === undefined) return null;
  if (typeof stage !== 'string' || !stage.trim()) throw new Failure('input', 'input.stage must be a non-empty string when present');
  return stage.trim();
}

/**
 * The worker model: a stage the caller names in `agent.model_by_stage` wins over
 * `agent.model`. A malformed table is an input error, never a silent fallback to
 * the default model — that would run the stage on the wrong model.
 */
function modelForStage(agent: Obj, stage: string | null): string {
  const base = str(agent.model, 'agent.model');
  const byStage = agent.model_by_stage;
  if (byStage !== undefined && !isPlainObject(byStage))
    throw new Failure('input', 'agent.model_by_stage must be a mapping of stage to model string');
  if (!isPlainObject(byStage)) return base;
  for (const [name, model] of Object.entries(byStage)) {
    if (!name.trim() || name !== name.trim())
      throw new Failure('input', 'agent.model_by_stage keys must be non-empty stage names without surrounding whitespace');
    if (typeof model !== 'string' || !model.trim())
      throw new Failure('input', `agent.model_by_stage.${name} must be a non-empty model string`);
  }
  return stage !== null && Object.hasOwn(byStage, stage) ? (byStage[stage] as string).trim() : base;
}

/**
 * Print worker (one-shot, ends by itself) or interactive worker (a TUI a human
 * can join). An explicit `input.interactive` wins over the integration default;
 * anything but a boolean is an input error rather than a truthy guess.
 */
function resolveInteractive(input: Obj, cfg: TernConfig): boolean {
  const asked = input.interactive;
  if (asked !== undefined) {
    if (typeof asked !== 'boolean') throw new Failure('input', 'input.interactive must be a boolean');
    return asked;
  }
  return cfg.options.development.interactive ?? false;
}

/**
 * Worker argv. Print mode is one-shot text output gated by `--max-time`;
 * interactive mode drops `-p --mode text --max-time` and leaves the TUI
 * running, so the prompt is the last positional argument in both modes.
 */
function workerArgv(cfg: TernConfig, input: Obj, opts: {
  sessDir: string; overlayPath: string; promptText: string; skillDirs: string[]; maxTimebox: number;
  model: string; interactive: boolean;
}): { omp: string[]; cwd: string } {
  const output = isPlainObject(input.output) ? input.output : {};
  const dir = typeof output.dir === 'string' && output.dir.trim() ? output.dir.trim() : '';
  if (!dir) throw new Failure('input', 'output.dir is required for a worker run');
  const shared = [
    '--auto-approve',
    '--model', opts.model,
    '--session-dir', opts.sessDir,
    '--config', opts.overlayPath,
    ...(opts.skillDirs.length > 0 ? ['--no-extensions'] : []),
    opts.promptText,
  ];
  const omp = opts.interactive
    ? [cfg.ompPath, ...shared]
    : [cfg.ompPath, '-p', '--mode', 'text', '--max-time', String(opts.maxTimebox), ...shared];
  return { omp, cwd: dir };
}

function hostArgv(cfg: TernConfig, host: Obj, opts: { sessDir: string; overlayPath: string; cwd: string }): string[] {
  const model = str(host.model, 'host.model');
  return [
    cfg.ompPath,
    '--config', opts.overlayPath,
    '--model', model,
    '--cwd', opts.cwd,
    '--session-dir', opts.sessDir,
  ];
}

/**
 * The tern command that creates the block/tab/session this placement asks for.
 * `--keep-open` is deliberately absent: Tern closes a block whose program
 * exits 0, so a finished worker takes its own pane (and an emptied task tab)
 * with it, while a non-zero exit leaves the block to read. `--end-on-success`
 * would end the whole shared session instead and is never passed.
 */
function placementArgv(
  cfg: TernConfig, placement: RunPlacement, window: string | null, cwd: string, ompArgv: string[],
): string[] {
  const launch = ['--cwd', cwd, '--json', ...windowFlag(window), '--', ...ompArgv];
  if (placement.kind === 'block')
    return [cfg.ternPath, 'split', blockLocator(String(placement.session), String(placement.block)), 'right', ...launch];
  if (placement.kind === 'tab')
    return [cfg.ternPath, 'new', 'tab', String(placement.session), ...launch];
  return [cfg.ternPath, 'new', 'session', String(placement.session), ...launch];
}

function renderLaunch(
  cfg: TernConfig, input: Obj, host: Obj | null, placement: RunPlacement, window: string | null,
  paths: LaunchPaths, tolerantPrompt: boolean, target?: TernTarget,
): Launch {
  let ompArgv: string[];
  let ternCwd: string;
  let markerPrefix: string | undefined;
  let maxTimebox: number | undefined;
  let overlay: string;
  let promptText: string | null = null;
  if (host) {
    const cwd = str(host.cwd, 'host.cwd');
    markerPrefix = typeof host.marker_prefix === 'string' && host.marker_prefix ? host.marker_prefix : undefined;
    ompArgv = hostArgv(cfg, host, { sessDir: paths.sessDir, overlayPath: paths.overlayPath, cwd });
    ternCwd = cwd;
    overlay = buildOverlay({});
  } else {
    const agent = isPlainObject(input.agent) ? input.agent : {};
    const stage = stageOf(input);
    const model = modelForStage(agent, stage);
    const interactive = resolveInteractive(input, cfg);
    const roles: Record<string, string> = {};
    if (isPlainObject(agent.roles)) {
      for (const [role, model] of Object.entries(agent.roles)) {
        if (typeof model !== 'string') throw new Failure('input', `agent.roles.${role} must be a model string`);
        roles[role] = model;
      }
    }
    const constraints = isPlainObject(input.constraints) ? input.constraints : {};
    if (typeof constraints.max_timebox_s !== 'number' || constraints.max_timebox_s <= 0)
      throw new Failure('input', 'constraints.max_timebox_s must be a positive number');
    maxTimebox = constraints.max_timebox_s;
    let prompt: string;
    try {
      prompt = workerPromptFromInput(input, paths.runId, paths.reportPath, interactive);
    } catch (e) {
      if (!tolerantPrompt) throw e;
      prompt = `@${paths.promptPath}`;
    }
    promptText = prompt;
    const effectiveSkillDirs = target?.skill_dirs ?? cfg.skillDirs;
    const w = workerArgv(cfg, input, {
      sessDir: paths.sessDir, overlayPath: paths.overlayPath, promptText: prompt, skillDirs: effectiveSkillDirs, maxTimebox,
      model, interactive,
    });
    ompArgv = w.omp;
    ternCwd = w.cwd;
    overlay = buildOverlay(roles, effectiveSkillDirs);
  }
  return {
    ternArgv: placementArgv(cfg, placement, window, ternCwd, ompArgv),
    ternCwd, overlay, promptText, markerPrefix, maxTimebox,
  };
}

interface CreatedClaim { owned: LsBlock; strays: LsBlock[] }

/** Read back the tree and claim exactly one block: reported id first, then this run's marker. */
function claimCreated(
  tree: TernTree, opts: { placement: RunPlacement; runId: string; sessDir: string; reportedBlock: string | null },
): CreatedClaim {
  const { placement, runId, sessDir, reportedBlock } = opts;
  if (placement.kind === 'session') {
    const session = sessionByName(tree, runId);
    const pool = session ? session.blocks : [];
    const owned = pickSessionBlock(pool, reportedBlock);
    if (!owned)
      throw new Failure('provider', `tern new session reported success but session ${runId} has no block to own`, 'unknown');
    return { owned, strays: pool.filter((b) => b.id !== owned.id) };
  }
  const pool = markerMatches(tree, sessDir);
  const owned = reportedBlock === null ? null : pool.find((b) => String(b.id) === reportedBlock) ?? null;
  const chosen = owned ?? pickLiveBlock(pool);
  if (!chosen)
    throw new Failure('provider',
      `tern ${placement.kind === 'tab' ? 'new tab' : 'split'} reported success but no block carrying ${sessDir} could be read back; the run state is unknown`,
      'unknown');
  if (placement.session !== null && chosen.session !== placement.session)
    throw new Failure('provider',
      `the created block ${chosen.id} is in session ${chosen.session}, not the parent session ${placement.session}; the run state is unknown`,
      'unknown');
  return { owned: chosen, strays: pool.filter((b) => b.id !== chosen.id) };
}

/**
 * One reading of the target's state; a real start takes it with the guard held.
 * `finished` is a worker whose pane closed itself after a successful exit: that
 * run is over, so the same address is answered from its record and report
 * instead of starting a second writer in a file-less tab.
 */
interface StartPlan {
  record: Obj | null;
  handle0: RunHandle | null;
  owned: LsBlock | null;
  strays: LsBlock[];
  decided: 'reuse' | 'rebuild' | 'create' | 'conflict' | 'unreadable' | 'finished';
  generation: number;
  rebuilt: boolean;
  reportPresent: boolean;
  lookupWindow: string | null;
  callerWindow: string | null;
  resolvePlacement: () => Promise<PlacementResolution>;
}

type LaunchHarness = 'omp' | 'agy' | 'codex' | 'claude-code';

interface LaunchSpec {
  rawCwd: string;
  /** Absolute repo path on the execution target; null when the caller has none. */
  repo: string | null;
  harness: LaunchHarness;
  command: string;
  args: string[];
  model?: string;
  prompt: string | undefined;
  window: string;
  reattachKey: string | undefined;
  ownerId: string | undefined;
  layout: unknown;
}

function resolveLaunchHarness(cfg: TernConfig, command: string): LaunchHarness | null {
  if (/[\u0000\r\n]/.test(command)) return null;
  if (command === cfg.ompPath || command === 'omp' || (isAbsolute(command) && basename(command) === 'omp')) return 'omp';
  if (command === cfg.agyPath || command === 'agy' || (isAbsolute(command) && basename(command) === 'agy')) return 'agy';
  if (command === cfg.codexPath || command === 'codex' || (isAbsolute(command) && basename(command) === 'codex')) return 'codex';
  if (command === cfg.claudePath || command === 'claude' || command === 'claude-code'
    || (isAbsolute(command) && (basename(command) === 'claude' || basename(command) === 'claude-code'))) return 'claude-code';
  return null;
}

function hasModelFlag(args: string[]): boolean {
  return args.some((arg) => arg === '--model' || arg.startsWith('--model='));
}

function buildInteractiveArgv(opts: {
  harness: LaunchHarness;
  command: string;
  args: string[];
  model?: string;
  prompt: string | undefined;
  sessDir: string;
  ownerId?: string;
}): string[] {
  const { harness, command, args, model, prompt, sessDir, ownerId } = opts;
  const modelArgs = model && !hasModelFlag(args) ? ['--model', model] : [];
  if (harness === 'agy') {
    return [
      'env',
      ...(ownerId === undefined ? [] : [`AMG_AGENT_ID=${ownerId}`]),
      `${SESSION_DIR_ENV}=${sessDir}`,
      command,
      ...modelArgs,
      ...args,
      ...(prompt ? ['-i', prompt] : []),
    ];
  }
  if (harness === 'codex' || harness === 'claude-code') {
    return [
      'env',
      ...(ownerId === undefined ? [] : [`AMG_AGENT_ID=${ownerId}`]),
      `${SESSION_DIR_ENV}=${sessDir}`,
      command,
      ...modelArgs,
      ...args,
      ...(prompt ? [prompt] : []),
    ];
  }
  return [
    ...(ownerId === undefined ? [] : ['env', `AMG_AGENT_ID=${ownerId}`]),
    command,
    SESSION_DIR_FLAG,
    sessDir,
    ...modelArgs,
    ...args,
    ...(prompt ? [prompt] : []),
  ];
}

/** The interactive launch contract shared by the per-run address and the layout address. */
function validateSessionLaunch(cfg: TernConfig, launch: unknown): LaunchSpec {
  if (!isPlainObject(launch)) throw new Failure('input', 'session_launch must be an object');
  const rawCwd = str(launch.cwd, 'session_launch.cwd');
  if (!isAbsolute(rawCwd) || /[\u0000\r\n]/.test(rawCwd)) throw new Failure('input', 'session_launch.cwd must be absolute');
  const repo = launch.repo === undefined || launch.repo === null ? null : str(launch.repo, 'session_launch.repo');
  if (repo !== null && (!isAbsolute(repo) || /[\u0000\r\n]/.test(repo)))
    throw new Failure('input', 'session_launch.repo must be an absolute path on the execution target');
  const command = str(launch.command, 'session_launch.command');
  const harness = resolveLaunchHarness(cfg, command);
  if (harness === null)
    throw new Failure('input', 'session_launch.command must be the configured OMP/AGY/Codex/Claude executable, omp, agy, codex, claude, or an absolute path to one');
  const args = launch.args;
  if (!Array.isArray(args) || !args.every((arg): arg is string => typeof arg === 'string' && !arg.includes('\u0000')))
    throw new Failure('input', `session_launch.args must be literal ${harness.toUpperCase()} arguments`);
  if (harness === 'omp') {
    if (args.some((arg) => arg === '--' || /^-[^-]/.test(arg) || /^--(?:print|mode|session-dir|no-session)(?:=|$)/.test(arg)))
      throw new Failure('input', 'session_launch.args may not override the interactive mode or provider session directory; use long options');
  } else if (harness === 'agy') {
    if (args.some((arg) => arg === '--' || /^-[^-]/.test(arg) || /^--(?:print|prompt|prompt-interactive|input-format|output-format|print-timeout)(?:=|$)/.test(arg)))
      throw new Failure('input', 'session_launch.args may not override interactive AGY mode; use long options');
  } else if (harness === 'claude-code') {
    if (args.some((arg) => arg === '--' || /^-[^-]/.test(arg) || /^--(?:print|output-format|input-format)(?:=|$)/.test(arg)))
      throw new Failure('input', 'session_launch.args may not override interactive Claude Code mode; use long options');
  } else {
    if (args.some((arg) => arg === '--' || /^-[^-]/.test(arg) || /^--(?:print|quiet)(?:=|$)/.test(arg)))
      throw new Failure('input', 'session_launch.args may not override interactive Codex mode; use long options');
  }
  let model: string | undefined;
  if (launch.model !== undefined) {
    if (typeof launch.model !== 'string' || !launch.model.trim() || /[\u0000\r\n]/.test(launch.model))
      throw new Failure('input', 'session_launch.model must be a non-empty model string');
    model = launch.model.trim();
  }
  const prompt = launch.prompt;
  if (harness === 'omp') {
    if (prompt !== undefined && (typeof prompt !== 'string' || /^[\s]*[-@]/.test(prompt) || prompt.includes('\u0000')))
      throw new Failure('input', 'session_launch.prompt must be literal text, not an OMP flag or @file argument');
  } else {
    if (prompt !== undefined && (typeof prompt !== 'string' || prompt.includes('\u0000')))
      throw new Failure('input', 'session_launch.prompt must be literal text');
  }
  const window = launch.window === undefined ? '' : launch.window;
  if (typeof window !== 'string' || /[\u0000\r\n]/.test(window))
    throw new Failure('input', 'session_launch.window must be an exact Tern window key');
  const reattachKey = launch.reattach_key;
  if (reattachKey !== undefined && (typeof reattachKey !== 'string' || !reattachKey.trim() || reattachKey.includes('\u0000')))
    throw new Failure('input', 'session_launch.reattach_key must be a non-empty string');
  const ownerId = launch.owner_id;
  if (ownerId !== undefined && (typeof ownerId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(ownerId)
    || !isPlainObject(launch.layout) || launch.layout.shape !== 'role'))
    throw new Failure('input', 'session_launch.owner_id must be a stable AMG Agent identity for a role launch');
  return { rawCwd, repo, harness, command, args, ...(model ? { model } : {}), prompt, window, reattachKey, ownerId, layout: launch.layout };
}

/**
 * Resolve the worktree/project directory on the execution target. A local path
 * is canonicalized on this machine; a remote one is verified and canonicalized
 * there, never against the coordinator's filesystem.
 */
async function resolveLaunchCwd(exec: TargetExecutor, target: TernTarget, rawCwd: string): Promise<string> {
  if (target.host === 'local') {
    try {
      const cwd = await realpath(rawCwd);
      if (!(await stat(cwd)).isDirectory()) throw new Error('not a directory');
      return cwd;
    } catch (e) {
      throw new Failure('input', `session_launch.cwd does not resolve to a directory: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const dir = await execOn(exec, target, ['test', '-d', rawCwd]);
  if (dir.exitCode !== 0)
    throw new Failure('target_worktree_missing',
      `session_launch.cwd ${rawCwd} is not a directory on ${target.id} (${target.host}); nothing was created and the launch does not fall back to this machine`);
  const real = await execOn(exec, target, ['realpath', rawCwd]);
  return real.exitCode === 0 && real.stdout.trim() ? real.stdout.trim() : rawCwd;
}

/**
 * Verify the repo/worktree on the target itself, over the same transport every
 * other step uses. A task needs a linked worktree of the repo; a persistent
 * role works in the project root, so its repo must be that same directory.
 */
async function verifyTargetWorkspace(
  exec: TargetExecutor, target: TernTarget, repo: string, worktree: string, shape: 'task' | 'role',
): Promise<{ repo: string; worktree: string }> {
  const run = async (argv: string[], label: string): Promise<string> => {
    let r;
    try {
      r = await execOn(exec, target, argv);
    } catch (e) {
      throw new Failure('target_tool_missing', `cannot run ${argv[0]} on ${target.id} (${target.host}) to verify the target workspace: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (r.exitCode !== 0) {
      const detail = r.stderr.trim() || `exit ${r.exitCode}`;
      if (r.exitCode === 127 || /not found|No such file/i.test(detail))
        throw new Failure('target_tool_missing', `${argv[0]} is required on ${target.id} (${target.host}) to verify the target workspace: ${detail}`);
      throw new Failure('target_workspace_mismatch', `${label} on ${target.id}: ${detail}; nothing was created and no local path is assumed`);
    }
    return r.stdout.trim();
  };
  for (const [path, label, code] of [
    [repo, 'target repo', 'target_repo_missing'],
    [worktree, 'target worktree', 'target_worktree_missing'],
  ] as const) {
    const probe = await execOn(exec, target, ['test', '-d', path]);
    if (probe.exitCode !== 0)
      throw new Failure(code, `${label} ${path} is not a directory on ${target.id} (${target.host}); nothing was created and the launch does not fall back to this machine`);
  }
  const real = async (path: string): Promise<string> => {
    const r = await execOn(exec, target, ['realpath', path]);
    return r.exitCode === 0 && r.stdout.trim() ? r.stdout.trim() : path;
  };
  const resolveDir = (base: string, path: string): string =>
    path.startsWith('/') ? path : joinPath(base, path.replace(/^\.\//, ''));
  const repoReal = await real(repo);
  const worktreeReal = await real(worktree);
  if (shape === 'role') {
    if (repoReal !== worktreeReal)
      throw new Failure('target_workspace_mismatch',
        `a persistent role runs in its project root, but repo ${repoReal} and cwd ${worktreeReal} differ on ${target.id}`);
    return { repo: repoReal, worktree: worktreeReal };
  }
  const repoTop = await run(['git', '-C', repo, 'rev-parse', '--show-toplevel'], 'git rev-parse --show-toplevel');
  const wtTop = await run(['git', '-C', worktree, 'rev-parse', '--show-toplevel'], 'git rev-parse --show-toplevel');
  const repoCommon = await run(['git', '-C', repo, 'rev-parse', '--git-common-dir'], 'git rev-parse --git-common-dir');
  const wtCommon = await run(['git', '-C', worktree, 'rev-parse', '--git-common-dir'], 'git rev-parse --git-common-dir');
  const wtGitDir = await run(['git', '-C', worktree, 'rev-parse', '--absolute-git-dir'], 'git rev-parse --absolute-git-dir');
  const repoTopReal = await real(repoTop);
  const wtTopReal = await real(wtTop);
  const commonReal = await real(resolveDir(repo, repoCommon));
  const wtCommonReal = await real(resolveDir(worktree, wtCommon));
  const wtGitDirReal = await real(resolveDir(worktree, wtGitDir));
  const issues: string[] = [];
  if (repoTopReal !== repoReal) issues.push(`repo ${repoReal} is not its git top-level ${repoTopReal}`);
  if (wtTopReal !== worktreeReal) issues.push(`worktree ${worktreeReal} is not its git top-level ${wtTopReal}`);
  if (wtCommonReal !== commonReal)
    issues.push(`worktree ${worktreeReal} does not belong to repo ${repoReal} (git common dir ${wtCommonReal} != ${commonReal})`);
  if (wtGitDirReal === wtCommonReal) issues.push(`worktree ${worktreeReal} is the primary checkout, not a linked worktree`);
  if (issues.length > 0)
    throw new Failure('target_workspace_mismatch',
      `${issues.join('; ')}; nothing was created and the launch does not fall back to this machine`);
  return { repo: repoReal, worktree: worktreeReal };
}

/**
 * The lifecycle record store. Local runs keep the atomic node write; a remote
 * run uses only the target transport (`tee` then `mv`), so the coordinator's
 * filesystem and paths never stand in for the target's.
 */
function launchRecordStore(exec: TargetExecutor, target: TernTarget, recordPath: string, runId: string) {
  const unknown = (message: string) => new Failure('tern_session_unknown', message, 'unknown');
  if (target.host === 'local') {
    return {
      read: async (): Promise<Obj | null> => {
        try {
          if (!(await lstat(recordPath)).isFile()) throw unknown(`run ${runId} record is not a regular file`);
          const record: unknown = JSON.parse(await readFile(recordPath, 'utf8'));
          if (isPlainObject(record)) return record;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
        }
        throw unknown(`run ${runId} has an unreadable lifecycle record`);
      },
      publish: async (record: Obj): Promise<void> => {
        const temporary = `${recordPath}.${randomBytes(16).toString('hex')}.tmp`;
        try {
          await writeFile(temporary, stableJson(record), { flag: 'wx', mode: 0o600 });
          await rename(temporary, recordPath);
        } catch {
          await rm(temporary, { force: true }).catch(() => undefined);
          throw unknown(`could not atomically publish the lifecycle record for run ${runId}`);
        }
      },
    };
  }
  return {
    read: async (): Promise<Obj | null> => {
      const there = await execOn(exec, target, ['test', '-e', recordPath]);
      if (there.exitCode !== 0) return null;
      const file = await execOn(exec, target, ['test', '-f', recordPath]);
      if (file.exitCode !== 0) throw unknown(`run ${runId} record is not a regular file on ${target.id}`);
      const text = await readFileOn(exec, target, recordPath);
      if (text === null) throw unknown(`run ${runId} has an unreadable lifecycle record on ${target.id}`);
      try {
        const parsed: unknown = JSON.parse(text);
        if (isPlainObject(parsed)) return parsed;
      } catch { /* unreadable */ }
      throw unknown(`run ${runId} has an unreadable lifecycle record on ${target.id}`);
    },
    publish: async (record: Obj): Promise<void> => {
      const temporary = `${recordPath}.${randomBytes(16).toString('hex')}.tmp`;
      try {
        await writeFileOn(exec, target, temporary, stableJson(record));
        const moved = await execOn(exec, target, ['mv', '-f', temporary, recordPath], { timeoutMs: TIMEOUT_QUICK }, true);
        if (moved.exitCode !== 0) throw new Error(`mv exited ${moved.exitCode}: ${moved.stderr.trim()}`);
      } catch (e) {
        await execOn(exec, target, ['rm', '-f', temporary], { timeoutMs: TIMEOUT_QUICK }, true).catch(() => undefined);
        throw unknown(`could not atomically publish the lifecycle record for run ${runId} on ${target.id}${e instanceof Error ? `: ${e.message}` : ''}`);
      }
    },
  };
}

/** The argv Tern actually exposes for a block, unwrapped from a literal shell one-liner. */
function observedLaunchArgv(block: LsBlock): string[] {
  return /(?:^|\/)(?:sh|bash|zsh|dash|ksh)$/.test(block.program)
    && block.args.length === 2 && (block.args[0] === '-c' || block.args[0] === '-lc')
    ? [...literalShellWords(block.args[1]!)] : [block.program, ...block.args];
}

/** A layout launch passes an already verified local worktree, not a workflow to render. */
async function startInteractiveSession(
  deps: AdapterDeps, cfg: TernConfig, target: TernTarget & { root: string }, run: RunAddress, input: Obj,
  context: { factory: unknown; project: string | null } = { factory: null, project: null },
): Promise<Obj> {
  const { exec } = deps;
  // A layout address verifies and runs on its selected target (local or
  // remote); the legacy per-run address stays local-only.
  if (isPlainObject(input.session_launch) && input.session_launch.layout !== undefined && input.session_launch.layout !== null)
    return startLayoutSession(deps, cfg, target, run, input, context);
  if (target.host !== 'local') throw new Failure('input', 'interactive launch requires a locally verified worktree');
  const spec = validateSessionLaunch(cfg, input.session_launch);
  const { command, args, model, prompt, window, reattachKey } = spec;
  const cwd = await resolveLaunchCwd(exec, target, spec.rawCwd);

  // Pin the socket for native commands, digest and returned focus argv.
  target = { ...target, tern_socket: target.tern_socket ?? process.env.TERN_DAEMON_SOCKET };
  const marker = 'session_launch_v2';
  const scope = { cwd, command, args, ...(model ? { model } : {}), window, socket: target.tern_socket };
  const digest = computeExecutionDigest({ [marker]: { ...scope, prompt } });
  const runDir = await resolveRunDir(exec, target, run.id);
  const sessDir = joinPath(runDir, 'sess');
  const recordPath = joinPath(runDir, 'record.json');
  const reattachDigest = reattachKey === undefined ? undefined : computeExecutionDigest({
    reattach: { ...scope, key: reattachKey, target: target.id, sess_dir: sessDir, tern_path: cfg.ternPath },
  });
  const ompArgv = buildInteractiveArgv({ harness: spec.harness, command, args, model, prompt, sessDir });
  const argvDigest = computeExecutionDigest({ omp_argv: ompArgv });
  const ternArgv = placementArgv(cfg, { kind: 'session', session: run.id, block: null, window }, window, cwd, ompArgv);
  const unknown = (message: string) => new Failure('tern_session_unknown', message, 'unknown');
  const ended = () => new Failure('tern_session_ended', `run ${run.id} has no live interactive OMP block; it will not be restarted`);
  const inspect = async (): Promise<TernTree> => {
    const raw = await ternJson(exec, target, cfg, ['ls', '--json', ...windowFlag(window)]);
    if (!Array.isArray(raw.sessions)) throw unknown('Tern did not return its session tree');
    return parseTree(raw);
  };

  const readRecord = async (): Promise<Obj | null> => {
    try {
      if (!(await lstat(recordPath)).isFile()) throw unknown(`run ${run.id} record is not a regular file`);
      const record: unknown = JSON.parse(await readFile(recordPath, 'utf8'));
      if (isPlainObject(record)) return record;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    }
    throw unknown(`run ${run.id} has an unreadable lifecycle record`);
  };
  const publish = async (record: Obj): Promise<void> => {
    const temporary = `${recordPath}.${randomBytes(16).toString('hex')}.tmp`;
    try {
      await writeFile(temporary, stableJson(record), { flag: 'wx', mode: 0o600 });
      await rename(temporary, recordPath);
    } catch {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw unknown(`could not atomically publish the lifecycle record for run ${run.id}`);
    }
  };
  const locate = (tree: TernTree, record: Obj, reportedBlock: string | null = null): LsBlock => {
    const recordedBlock = record.status === 'running' ? idTextOrNull(record.block) : null;
    if (record.status === 'running' && recordedBlock === null) throw unknown(`run ${run.id} is missing its recorded block ID`);
    const expectedBlock = recordedBlock ?? reportedBlock;
    const pool = markerMatches(tree, sessDir);
    const owned = expectedBlock === null ? pool[0] : findBlockById(tree, expectedBlock);
    const named = tree.sessions.filter((session) => session.name === run.id);
    if (pool.length > 1 || named.length > 1 || (named.length === 1 && named[0]?.name !== owned?.session)
      || (pool.length === 1 && pool[0] !== owned))
      throw unknown(`run ${run.id} has ambiguous Tern ownership; refusing to start or focus a block`);
    if (!owned) {
      if (recordedBlock !== null && !named.length) throw ended();
      throw unknown(`run ${run.id} has a launch intent but no visible block; a second launch is unsafe`);
    }
    const observed = /(?:^|\/)(?:sh|bash|zsh|dash|ksh)$/.test(owned.program)
      && owned.args.length === 2 && (owned.args[0] === '-c' || owned.args[0] === '-lc')
      ? [...literalShellWords(owned.args[1]!)] : [owned.program, ...owned.args];
    // Old records can attach only with the prompt-inclusive digest. New
    // records bind independently to the argv that Tern originally received.
    if (pool[0] !== owned || (recordedBlock === null && owned.session !== run.id)
      || computeExecutionDigest({ omp_argv: observed }) !== (record.launch_argv_digest ?? argvDigest))
      throw unknown(`run ${run.id} does not match the original Tern launch argv or session name`);
    if (owned.exited !== null || !owned.live) throw ended();
    if (owned.cwd !== cwd) throw unknown(`run ${run.id} did not report the expected worktree cwd`);
    return owned;
  };
  const sessionResult = (status: 'created' | 'reused', owned: LsBlock): Obj => {
    const session = owned.session;
    const block = String(owned.id);
    const focus = executionCommand(target, cfg, ['focus', blockLocator(session, block), ...windowFlag(window)]);
    return { status, session, block, window, cwd, focus };
  };
  const reattach = async (record: Obj): Promise<Obj> => {
    const sameContract = reattachDigest !== undefined && reattachDigest === record.reattach_digest
      && typeof record.launch_argv_digest === 'string';
    if (record.id !== run.id || record.target !== target.id || record.cwd !== cwd || record.window !== window
      || record.launch_contract !== marker || (record.execution_digest !== digest && !sameContract)
      || (reattachDigest !== undefined && record.reattach_digest !== undefined && !sameContract))
      throw new Failure('run_id_conflict', `run ${run.id} is already bound to a different launch contract or execution_digest`);
    if (record.status === 'cancelled') throw ended();
    if (record.status !== 'starting' && record.status !== 'running')
      throw unknown(`run ${run.id} has an unrecognized lifecycle state`);
    // Read-only: do not acquire/clear the previous writer's lock or focus.
    return sessionResult('reused', locate(await inspect(), record));
  };

  const existing = await readRecord();
  if (existing && !isTerminalRecordStatus(existing.status)) return reattach(existing);
  if (runDir === joinPath(target.root, LEGACY_RUN_DIR_NAME, run.id))
    throw unknown(`run ${run.id} has a legacy state directory but no lifecycle record; refusing to launch`);
  try {
    const create = async (previous: Obj | null = null) => {
      await ensureClient(exec, cfg, await probeClient(exec, cfg));
      await routeClient(exec, cfg, target);
      const before = await inspect();
      if (sessionByName(before, run.id) || markerMatches(before, sessDir).length
        || markerMatches(before, joinPath(target.root, LEGACY_RUN_DIR_NAME, run.id, 'sess')).length)
        throw new Failure('tern_session_conflict', `run ${run.id} has a same-name session or ownership marker without a matching run record`);
      const mk = await execOn(exec, target, ['mkdir', '-p', sessDir], { timeoutMs: TIMEOUT_QUICK }, true);
      if (mk.exitCode !== 0) throw new Failure('provider', `could not create the session directory for run ${run.id}`);
      const pending: Obj = {
        id: run.id, provider: 'tern', target: target.id, kind: 'worker', launch_contract: marker,
        execution_digest: digest, launch_argv_digest: argvDigest, reattach_digest: reattachDigest,
        status: 'starting', cwd, window, interactive: true, interactive_evidence: 'launch_argv',
        generation: Number(previous?.generation ?? 0) + 1, created_at: new Date().toISOString(),
      };
      // Atomic publication before native new; ambiguous results cannot erase intent.
      await publish(pending);
      let reportedBlock: string;
      let after: TernTree;
      try {
        const r = await execOn(exec, target, ternArgv, { timeoutMs: TIMEOUT_CREATE }, true);
        if (r.exitCode !== 0) {
          if (/a session is already called/i.test(r.stderr))
            throw new Failure('tern_session_conflict', `Tern already has a session named ${run.id}`);
          throw unknown(`Tern new session for run ${run.id} exited ${r.exitCode}; inspect Tern before taking further action`);
        }
        const result: unknown = JSON.parse(r.stdout);
        const block = isPlainObject(result) ? idTextOrNull(result.block) : null;
        if (block === null) throw unknown(`Tern new session for run ${run.id} did not report a block ID`);
        reportedBlock = block;
        after = await inspect();
      } catch (e) {
        if (e instanceof Failure && (e.code === 'tern_session_conflict' || e.code === 'tern_session_unknown')) throw e;
        throw unknown(`Could not confirm the native launch of run ${run.id}; retry only to read back an existing block`);
      }
      const owned = locate(after, pending, reportedBlock);
      const handle = handleFromBlock('session', owned);
      await publish({ ...pending, status: 'running', handle, session: handle.session, block: owned.id });
      await routeClient(exec, cfg, target, handle.session, handle.block, window);
      return sessionResult('created', owned);
    };
    return await withRunLock(exec, target, runDir, run.id, async () => {
      await verifyLockedRunDir(exec, target, run.id, runDir);
      const raced = await readRecord();
      if (raced) {
        if (isTerminalRecordStatus(raced.status)) {
          const tree = await inspect();
          const block = idTextOrNull(raced.block);
          const noLive = (block === null || !findBlockById(tree, block))
            && markerMatches(tree, sessDir).length === 0
            && !sessionByName(tree, run.id);
          if (noLive) return withTargetStartGuard(exec, cfg, target, true, () => create(raced));
        }
        return reattach(raced);
      }
      return withTargetStartGuard(exec, cfg, target, true, () => create(null));
    });
  } catch (e) {
    // The first read may race publication by the lock holder. Try readback
    // once, never steal or wait on its lock.
    if (e instanceof Failure && e.code === 'run_locked') {
      await verifyLockedRunDir(exec, target, run.id, runDir);
      const raced = await readRecord();
      if (raced) return reattach(raced);
    }
    throw e;
  }
}

// --------------------------------------------------------------- terminal layout

function hostPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Bind the layout claim protocol to this request's single target executor. */
function layoutIo(deps: AdapterDeps, target: TernTarget): LayoutIo {
  const { exec } = deps;
  return {
    exec: (argv, opts, writing) => execOn(exec, target, argv, opts, writing === true),
    readFile: (path) => readFileOn(exec, target, path),
    writeFile: (path, content) => writeFileOn(exec, target, path, content),
    remove: async (path) => {
      const r = await execOn(exec, target, ['rm', '-rf', path], { timeoutMs: TIMEOUT_QUICK }, true);
      if (r.exitCode !== 0) throw new Failure('provider', `could not remove ${path}: ${r.stderr.trim()}`, 'unknown');
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    join: joinPath,
    hostname: hostname(),
    nowIso: () => new Date().toISOString(),
    pidAlive: hostPidAlive,
  };
}

const tabById = (session: LsSession | null, tab: string | number | null): LsTab | null => {
  if (session === null || tab === null) return null;
  return session.tabs.find((candidate) => candidate.id !== null && String(candidate.id) === String(tab)) ?? null;
};

/**
 * A task tab is found by identity first, then by the issue id it always leads
 * with. An empty tab is not a host any more (its last pane was cancelled and
 * the CLI cannot add a block to it): the next action opens a fresh tab.
 */
function layoutTabOf(session: LsSession | null, names: LayoutNames, issue: string | null): LsTab | null {
  if (session === null) return null;
  const usable = session.tabs.filter((tab) => tab.blocks.length > 0);
  const exact = usable.find((tab) => tab.name === names.tabTitle);
  if (exact) return exact;
  if (names.shape === 'task' && issue !== null) {
    const lead = `${issue} · `;
    const byIssue = usable.find((tab) => tab.name !== null && (tab.name === issue || tab.name.startsWith(lead)));
    if (byIssue) return byIssue;
  }
  if (names.shape === 'role') {
    const roleId = names.tabKey.slice('role:'.length);
    return usable.find((tab) => tab.name === roleId) ?? null;
  }
  return null;
}

/**
 * The layout address: one task tab per issue in `<ABBR>-Tasks`
 * (or one role tab per persistent agent in `<ABBR>-Roles`), one pane per
 * logical action inside its tab. The per-action record stays keyed by the
 * engine's internal id, so a display title never becomes an idempotency key.
 */
async function startLayoutSession(
  deps: AdapterDeps, cfg: TernConfig, target: TernTarget & { root: string }, run: RunAddress, input: Obj,
  context: { factory: unknown; project: string | null; verifyWorkspace?: boolean },
): Promise<Obj> {
  const { exec } = deps;
  const spec = validateSessionLaunch(cfg, input.session_launch);
  const request: LayoutRequest = parseLayoutRequest(spec.layout);
  const remote = target.host !== 'local';
  const cwd = await resolveLaunchCwd(exec, target, spec.rawCwd);
  if (context.verifyWorkspace === true) {
    if (spec.repo === null)
      throw new Failure('target_repo_required',
        'an explicitly selected target needs the absolute repo path on that target (session_launch.repo); no local path is assumed');
    await verifyTargetWorkspace(exec, target, spec.repo, cwd, request.shape);
  }
  const configuredName = isPlainObject(context.factory) && typeof context.factory.name === 'string' ? context.factory.name : null;
  const configuredShortName = isPlainObject(context.factory) && typeof context.factory.short_name === 'string' ? context.factory.short_name : null;
  const abbr = resolveProjectAbbr({
    shortName: configuredShortName,
    instance: request.instance,
    factoryName: configuredName,
    projectDir: context.project ?? cwd,
  });
  const names = layoutNames(request, abbr);
  const { command, args, model, prompt, window, reattachKey, ownerId } = spec;

  // Pin the socket for native commands, digest and returned focus argv. A local
  // ambient socket belongs to this machine and is never forwarded to a target.
  target = {
    ...target,
    tern_socket: target.tern_socket ?? (remote ? undefined : process.env.TERN_DAEMON_SOCKET),
  };
  const io = layoutIo(deps, target);
  const contract = 'session_launch_v2_layout';
  const scope = {
    cwd, command, args, ...(model ? { model } : {}), window, socket: target.tern_socket,
    ...(ownerId === undefined ? {} : { ownerId }),
    // The visible title is deliberately absent: an issue title may change
    // without changing which session, tab and pane this action owns.
    layout: {
      shape: names.shape, instance: names.instance, session: names.session,
      tab_key: names.tabKey, action: request.action,
    },
  };
  const digest = computeExecutionDigest({ [contract]: { ...scope, prompt } });
  // A run that already exists keeps its original directory (worker result
  // paths, callback receipts and reattach keys depend on it).
  const runDir = await resolveRunDir(exec, target, run.id);
  const sessDir = joinPath(runDir, 'sess');
  const recordPath = joinPath(runDir, 'record.json');
  const reattachDigest = reattachKey === undefined ? undefined : computeExecutionDigest({
    reattach: { ...scope, key: reattachKey, target: target.id, sess_dir: sessDir, tern_path: cfg.ternPath },
  });
  const ompArgv = buildInteractiveArgv({ harness: spec.harness, command, args, model, prompt, sessDir, ownerId });
  const argvDigest = computeExecutionDigest({ omp_argv: ompArgv });
  // No --keep-open: success closes this pane and, when it was the tab's last,
  // the task tab; a non-zero exit keeps the block for reading.
  const launchTail = ['--cwd', cwd, '--json', ...windowFlag(window), '--', ...ompArgv];
  const unknown = (message: string) => new Failure('tern_session_unknown', message, 'unknown');
  const ended = () => new Failure('tern_session_ended',
    `run ${run.id} has no live interactive OMP pane in ${names.session}; it will not be restarted`);

  const inspect = async (): Promise<TernTree> => {
    const raw = await ternJson(exec, target, cfg, ['ls', '--json', ...windowFlag(window)]);
    if (!Array.isArray(raw.sessions)) throw unknown('Tern did not return its session tree');
    return parseTree(raw);
  };
  // The record lives on the target: local writes here, target-transport writes
  // for a remote run. No coordinator path stands in for the target's.
  const store = launchRecordStore(exec, target, recordPath, run.id);
  const readRecord = (): Promise<Obj | null> => store.read();
  const publish = (record: Obj): Promise<void> => store.publish(record);

  const layoutRecord = {
    shape: names.shape, instance: names.instance, session: names.session, tab_key: names.tabKey,
    tab_title: names.tabTitle, action: request.action, issue: request.issue, task_title: request.taskTitle,
    role: request.role, title: request.title,
    tab_claim_key: `${names.session}|${names.tabKey}`,
    // The run id is part of the pane address: a retry of this run+action reuses
    // its pane, while a separate run is a separate logical action.
    pane_key: `${names.session}|${names.tabKey}|${run.id}|${request.action}`,
  };

  const result = (status: 'created' | 'reused', owned: LsBlock, extras: Obj = {}): Obj => ({
    status,
    session: owned.session,
    tab: owned.tab === null ? null : String(owned.tab),
    block: String(owned.id),
    window,
    cwd,
    instance: names.instance,
    action: request.action,
    issue: request.issue,
    role: request.role,
    tab_title: names.tabTitle,
    focus: executionCommand(target, cfg, ['focus', blockLocator(owned.session, String(owned.id)), ...windowFlag(window)]),
    ...extras,
  });

  /** Locate the pane this action already owns; never adopt a foreign one. */
  const locate = (tree: TernTree, record: Obj, reportedBlock: string | null = null): LsBlock => {
    const recordedBlock = record.status === 'running' ? idTextOrNull(record.block) : null;
    if (record.status === 'running' && recordedBlock === null) throw unknown(`run ${run.id} is missing its recorded block ID`);
    const expected = recordedBlock ?? reportedBlock;
    const pool = markerMatches(tree, sessDir);
    const owned = expected === null ? pool[0] : findBlockById(tree, expected);
    const named = tree.sessions.filter((session) => session.name === names.session);
    if (pool.length > 1 || named.length > 1)
      throw unknown(`run ${run.id} has ambiguous Tern ownership in ${names.session}`);
    if (!owned) {
      if (recordedBlock !== null) throw ended();
      throw unknown(`run ${run.id} has a launch intent but no visible pane in ${names.session}`);
    }
    if (owned.session !== names.session)
      throw unknown(`run ${run.id} owns a pane in ${owned.session}, not ${names.session}`);
    const recordedTab = idTextOrNull(record.tab);
    if (recordedTab !== null && owned.tab !== null && String(owned.tab) !== recordedTab)
      throw unknown(`run ${run.id} is in tab ${String(owned.tab)}, not its recorded tab ${recordedTab}`);
    if (computeExecutionDigest({ omp_argv: observedLaunchArgv(owned) }) !== (record.launch_argv_digest ?? argvDigest))
      throw unknown(`run ${run.id} does not match the original Tern launch argv`);
    if (owned.exited !== null || !owned.live) throw ended();
    if (owned.cwd !== cwd) throw unknown(`run ${run.id} did not report the expected worktree cwd`);
    return owned;
  };

  /** Keep the tab's visible title on the current issue/task identity; never touches the pane identity. */
  const syncTitle = async (tree: TernTree, owned: LsBlock): Promise<{ tree: TernTree; synced: boolean; error: string | null }> => {
    const session = tree.sessions.find((s) => s.name === owned.session) ?? null;
    const tab = tabById(session, owned.tab);
    if (!session || !tab) return { tree, synced: false, error: 'tab is not readable' };
    if (tab.name === names.tabTitle) return { tree, synced: true, error: null };
    try {
      await ternOn(exec, target, cfg,
        ['rename', blockLocator(owned.session, String(owned.id)), names.tabTitle, '--json', ...windowFlag(window)],
        { timeoutMs: TIMEOUT_QUICK }, true);
    } catch (e) {
      // The pane and its record are real; a title write is retried on the next
      // start instead of failing a launch that already happened.
      return { tree, synced: false, error: e instanceof Error ? e.message : String(e) };
    }
    const after = await inspect();
    const tabAfter = tabById(after.sessions.find((s) => s.name === owned.session) ?? null, owned.tab);
    const ok = tabAfter?.name === names.tabTitle;
    return { tree: after, synced: ok, error: ok ? null : `tab title read back as ${JSON.stringify(tabAfter?.name ?? null)}` };
  };

  const reattach = async (record: Obj): Promise<Obj> => {
    const sameContract = reattachDigest !== undefined && reattachDigest === record.reattach_digest
      && typeof record.launch_argv_digest === 'string';
    if (record.id !== run.id || record.target !== target.id || record.cwd !== cwd || record.window !== window
      || record.launch_contract !== contract || (record.execution_digest !== digest && !sameContract)
      || (reattachDigest !== undefined && record.reattach_digest !== undefined && !sameContract))
      throw new Failure('run_id_conflict', `run ${run.id} is already bound to a different launch contract or execution_digest`);
    if (record.status === 'cancelled') throw ended();
    if (record.status !== 'starting' && record.status !== 'running')
      throw unknown(`run ${run.id} has an unrecognized lifecycle state`);
    const tree = await inspect();
    const owned = locate(tree, record);
    if (record.status !== 'running') return result('reused', owned, { title_synced: false });
    // A moved issue title changes the tab's visible name, not the pane's identity.
    if (record.tab_title !== names.tabTitle || record.title_synced !== true) {
      const synced = await syncTitle(tree, owned);
      await publish({ ...record, tab_title: names.tabTitle, title_synced: synced.synced, ...(synced.error ? { title_error: synced.error } : {}) });
      return result('reused', owned, { title_synced: synced.synced, ...(synced.error ? { title_error: synced.error } : {}) });
    }
    return result('reused', owned, { title_synced: true });
  };

  const existing = await readRecord();
  if (existing && request.shape !== 'role' && !isTerminalRecordStatus(existing.status)) return reattach(existing);
  if (runDir === joinPath(target.root, LEGACY_RUN_DIR_NAME, run.id))
    throw unknown(`run ${run.id} has a legacy state directory but no lifecycle record; refusing to launch`);

  const owner = { pid: process.pid, host: hostname(), started_at: new Date().toISOString() };
  const claimTemplate = (tabKey: string | null) => ({
    target: target.id, host: target.host, instance: names.instance, session: names.session,
    tab_key: tabKey, tab_title: names.tabTitle, tab: null, block: null, anchor: null,
    issue: request.issue, run: run.id, action: request.action,
    phase: 'prepare' as const, owner,
  });

  try {
    const create = async (previous: Obj | null = null) => {
      // Local runs share this machine's display client. A remote run must not
      // switch or focus the coordinator's current client window at all.
      if (!remote) {
        await ensureClient(exec, cfg, await probeClient(exec, cfg));
        await routeClient(exec, cfg, target);
      }
      let tree = await inspect();
      // A pane from either this run's current or legacy directory is already a
      // launch outcome; a second create would duplicate it.
      const legacySessDir = joinPath(target.root, LEGACY_RUN_DIR_NAME, run.id, 'sess');
      if (markerMatches(tree, sessDir).length > 0 || markerMatches(tree, legacySessDir).length > 0)
        throw new Failure('tern_session_conflict',
          `action ${run.id} already has a pane in Tern without a matching run record; inspect it before dispatching again`);

      const wait = async <T,>(what: string, read: () => Promise<T | null>): Promise<T> => {
        for (let i = 0; i < 50; i += 1) {
          const value = await read();
          if (value !== null) return value;
          await io.sleep(100);
        }
        throw new Failure('layout_pending', `${what} is being created by another action; inspect Tern before retrying`, 'unknown');
      };

      // Session: one per instance and shape; an existing one is adopted, never killed.
      let sessionClaim = await acquireClaim(io, target.root, 'session', names.session, claimTemplate(null));
      let session = tree.sessions.find((s) => s.name === names.session) ?? null;
      if (!session && !sessionClaim.acquired && sessionClaim.claim.phase === 'running') {
        // The claim and the tree are read separately; refresh once before
        // calling a running claim's object missing.
        tree = await inspect();
        session = tree.sessions.find((s) => s.name === names.session) ?? null;
        if (!session && request.shape === 'role') {
          await removeClaim(io, target.root, 'session', names.session);
          sessionClaim = await acquireClaim(io, target.root, 'session', names.session, claimTemplate(null));
        }
        if (!session && !sessionClaim.acquired)
          throw new Failure('layout_conflict',
            `layout claim for session ${names.session} is running but Tern shows no such session; inspect the target or clear ${claimDir(io, target.root, 'session', names.session)}`, 'unknown');
      }
      if (!session && !sessionClaim.acquired) {
        session = await wait(`session ${names.session}`, async () =>
          (await inspect()).sessions.find((s) => s.name === names.session) ?? null);
        tree = await inspect();
      } else if (session && (sessionClaim.acquired || sessionClaim.claim.phase === 'running')) {
        await bindClaim(io, target.root, sessionClaim.claim, {});
      }

      // Tab: exactly one per task (or per persistent role).
      const tabClaimKey = `${names.session}|${names.tabKey}`;
      let tabClaim = await acquireClaim(io, target.root, 'tab', tabClaimKey, claimTemplate(names.tabKey));
      let tab = layoutTabOf(session, names, request.issue);
      if (!tab && tabClaim.claim.tab) tab = tabById(session, tabClaim.claim.tab);
      if (!tab && !tabClaim.acquired && tabClaim.claim.phase === 'running' && tabClaim.claim.tab !== null) {
        tree = await inspect();
        const sessionLive = tree.sessions.some((s) => s.name === names.session);
        session = tree.sessions.find((s) => s.name === names.session) ?? session;
        tab = tabById(session, tabClaim.claim.tab) ?? layoutTabOf(session, names, request.issue);
        if (!tab && (sessionLive || request.shape === 'role')) {
          // The claimed tab is gone from a session that still exists: its panes
          // ended and Tern closed it, so the same task reopens a fresh tab
          // instead of blocking on a claim whose object no longer exists. A
          // vanished session is a different, unknown failure and stays put.
          await removeClaim(io, target.root, 'tab', tabClaimKey);
          tabClaim = await acquireClaim(io, target.root, 'tab', tabClaimKey, claimTemplate(names.tabKey));
        } else if (!tab) {
          throw new Failure('layout_conflict',
            `layout claim for tab ${JSON.stringify(names.tabTitle)} records tab ${tabClaim.claim.tab}, which Tern no longer shows in ${names.session}; inspect the target or clear ${claimDir(io, target.root, 'tab', tabClaimKey)}`, 'unknown');
        }
      }
      if (!tab && !tabClaim.acquired) {
        tab = await wait(`tab ${names.tabTitle}`, async () => {
          const next = await inspect();
          const nextSession = next.sessions.find((s) => s.name === names.session) ?? null;
          return layoutTabOf(nextSession, names, request.issue) ?? tabById(nextSession, tabClaim.claim.tab);
        });
        tree = await inspect();
        session = tree.sessions.find((s) => s.name === names.session) ?? session;
      }

      // Pane: one per logical action; a retry reuses the pane it created.
      const paneKey = String(layoutRecord.pane_key);
      const previousBlock = idTextOrNull(previous?.block);
      const previousTerminal = previous !== null && isTerminalRecordStatus(previous.status);
      if (previousBlock !== null || previousTerminal) {
        const claim = await readClaim(io, target.root, 'pane', paneKey);
        if (claim && (claim.block === previousBlock || (previousTerminal && (claim.block === null || !findBlockById(tree, claim.block))))) {
          await removeClaim(io, target.root, 'pane', paneKey);
        }
      }
      const paneClaim = await acquireClaim(io, target.root, 'pane', paneKey, claimTemplate(names.tabKey));
      const findPane = (scope: TernTree, within: LsTab | null): LsBlock | null => {
        if (paneClaim.claim.block) {
          const hit = findBlockById(scope, paneClaim.claim.block);
          if (hit) return hit;
        }
        const marked = markerMatches(scope, sessDir);
        if (within !== null && within.id !== null)
          return marked.find((block) => block.tab !== null && String(block.tab) === String(within.id)) ?? null;
        return marked[0] ?? null;
      };
      let owned = findPane(tree, tab);
      if (!owned && !paneClaim.acquired && paneClaim.claim.phase === 'running' && paneClaim.claim.block !== null) {
        tree = await inspect();
        session = tree.sessions.find((s) => s.name === names.session) ?? session;
        tab = layoutTabOf(session, names, request.issue) ?? tabById(session, paneClaim.claim.tab) ?? tab;
        owned = findPane(tree, tab);
        if (!owned)
          throw new Failure('layout_conflict',
            `layout claim for action ${request.action} records pane ${paneClaim.claim.block}, which Tern no longer shows; inspect the target or clear ${claimDir(io, target.root, 'pane', paneKey)}`, 'unknown');
      }
      if (!owned && !paneClaim.acquired) {
        owned = await wait(`pane for ${request.action}`, async () => {
          const next = await inspect();
          const nextSession = next.sessions.find((s) => s.name === names.session) ?? null;
          return findPane(next, layoutTabOf(nextSession, names, request.issue) ?? tabById(nextSession, paneClaim.claim.tab));
        });
        tree = await inspect();
        session = tree.sessions.find((s) => s.name === names.session) ?? session;
        tab = layoutTabOf(session, names, request.issue) ?? tabById(session, paneClaim.claim.tab) ?? tab;
      }
      if (owned) {
        if (sessionDirArg(owned) !== sessDir)
          throw unknown(`pane ${owned.id} in ${names.session} is not this action's pane`);
        if (owned.exited !== null || !owned.live) throw ended();
      }

      let createdBy: 'session' | 'tab' | 'split' | null = null;
      if (!owned) {
        if (!session) createdBy = 'session';
        else if (!tab) createdBy = 'tab';
        else createdBy = 'split';
        const anchor = tab ? (pickLiveBlock(tab.blocks) ?? tab.blocks[0] ?? null) : null;
        if (createdBy === 'split' && anchor === null)
          throw new Failure('tern_tab_closed',
            `tab ${JSON.stringify(names.tabTitle)} has no pane to split; another action never opens a new task tab`);
        await markClaimPhase(io, target.root, paneClaim.claim, 'creating');
        if (createdBy !== 'split') await markClaimPhase(io, target.root, tabClaim.claim, 'creating');
        if (createdBy === 'session') await markClaimPhase(io, target.root, sessionClaim.claim, 'creating');
        const argv = createdBy === 'session'
          ? [cfg.ternPath, 'new', 'session', names.session, ...launchTail]
          : createdBy === 'tab'
            ? [cfg.ternPath, 'new', 'tab', names.session, ...launchTail]
            : [cfg.ternPath, 'split', blockLocator(names.session, String(anchor!.id)), 'right', ...launchTail];
        let after: TernTree;
        let reported: string | null = null;
        try {
          const r = await execOn(exec, target, argv, { timeoutMs: TIMEOUT_CREATE }, true);
          if (r.exitCode !== 0)
            throw unknown(`tern ${argv[1]} for ${run.id} exited ${r.exitCode}; inspect Tern before taking further action`);
          const parsed: unknown = JSON.parse(r.stdout);
          reported = isPlainObject(parsed) ? idTextOrNull(parsed.block) : null;
          if (reported === null) throw unknown(`tern ${argv[1]} for ${run.id} did not report a block ID`);
          after = await inspect();
        } catch (e) {
          await markClaimPhase(io, target.root, paneClaim.claim, 'unknown').catch(() => undefined);
          throw e instanceof Failure ? e
            : unknown(`Could not confirm the native launch of ${run.id}; retry only to read back the existing pane`);
        }
        const pool = markerMatches(after, sessDir);
        const block = findBlockById(after, reported) ?? pickLiveBlock(pool);
        if (!block)
          throw unknown(`tern ${argv[1]} reported success but no pane with this action's session directory is visible`);
        if (block.session !== names.session)
          throw unknown(`the created pane ${block.id} is in session ${block.session}, not ${names.session}`);
        if (tab !== null && tab.id !== null && block.tab !== null && String(block.tab) !== String(tab.id))
          throw unknown(`the created pane ${block.id} is in tab ${String(block.tab)}, not its task tab ${String(tab.id)}`);
        owned = block;
        tree = after;
        session = after.sessions.find((s) => s.name === names.session) ?? session;
        tab = tabById(session, block.tab) ?? tab;
      }

      const tabId = owned.tab === null ? null : String(owned.tab);
      const blockId = String(owned.id);
      if (sessionClaim.acquired) await bindClaim(io, target.root, sessionClaim.claim, {});
      if (tabClaim.acquired) await bindClaim(io, target.root, tabClaim.claim, { tab: tabId, anchor: blockId, tab_title: names.tabTitle });
      await bindClaim(io, target.root, paneClaim.claim, { tab: tabId, block: blockId, anchor: blockId });

      const handle: RunHandle = { kind: 'block', session: owned.session, block: blockId, tab: tabId };
      const pending: Obj = {
        id: run.id, provider: 'tern', target: target.id, kind: 'worker', launch_contract: contract,
        execution_digest: digest, launch_argv_digest: argvDigest, reattach_digest: reattachDigest,
        status: 'running', cwd, window, interactive: true, interactive_evidence: 'launch_argv',
        generation: Number(previous?.generation ?? 0) + 1, created_at: new Date().toISOString(),
        layout: layoutRecord, handle, session: handle.session, block: owned.id, tab: tabId,
      };
      await publish(pending);
      const synced = await syncTitle(await inspect(), owned);
      const finalized: Obj = {
        ...pending, tab_title: names.tabTitle, title_synced: synced.synced,
        ...(synced.error ? { title_error: synced.error } : {}),
      };
      await publish(finalized);
      if (!remote) await routeClient(exec, cfg, target, handle.session, handle.block, window);
      return result(createdBy === null ? 'reused' : 'created', owned, {
        title_synced: synced.synced, ...(synced.error ? { title_error: synced.error } : {}),
      });
    };
    return await withRunLock(exec, target, runDir, run.id, async () => {
      await verifyLockedRunDir(exec, target, run.id, runDir);
      const raced = await readRecord();
      if (request.shape !== 'role') {
        if (raced) {
          if (isTerminalRecordStatus(raced.status)) {
            const tree = await inspect();
            const block = idTextOrNull(raced.block);
            const noLivePane = (block === null || !findBlockById(tree, block)) && markerMatches(tree, sessDir).length === 0;
            if (noLivePane && raced.id === run.id) {
              return withTargetStartGuard(exec, cfg, target, true, () => create(raced));
            }
          }
          return reattach(raced);
        }
        return withTargetStartGuard(exec, cfg, target, true, () => create(null));
      }
      const roleGroupKey = new Bun.CryptoHasher('sha256').update(names.session).digest('hex');
      const roleGroupLock = await resolveRunDir(exec, target, `.role-groups/${roleGroupKey}`);
      return withRunLock(exec, target, roleGroupLock, names.session, async () => {
        if (raced) {
          const tree = await inspect();
          const { panes } = await ternJson(exec, target, cfg, ['inspect', '--json']);
          if (!Array.isArray(panes) || panes.some((pane) => !isPlainObject(pane) ||
            typeof pane.pane !== 'number' || typeof pane.program !== 'string' || !Array.isArray(pane.args))) {
            throw unknown(`run ${run.id} cannot be replaced without a complete Tern pane inventory`);
          }
          const recordLayout = isPlainObject(raced.layout) ? raced.layout : {};
          const block = idTextOrNull(raced.block);
          const isTerminal = isTerminalRecordStatus(raced.status);
          const stillPresent = panes.some((pane) => String(pane.pane) === block || sessionDirArg(pane) === sessDir);
          if (stillPresent && (block === null || !findBlockById(tree, block))) {
            throw new Failure('tern_role_other_window', `role ${run.id} still has a pane outside the selected Tern window`);
          }
          const noLivePane = !stillPresent && (block === null || !findBlockById(tree, block)) && markerMatches(tree, sessDir).length === 0;
          const canReplaceTerminal = isTerminal && noLivePane && raced.id === run.id && recordLayout.shape === 'role';
          const daemonMatches = reattachDigest === raced.reattach_digest || (ownerId !== undefined && reattachKey !== undefined &&
            computeExecutionDigest({ reattach: { ...scope, ownerId: undefined, key: reattachKey,
              target: target.id, sess_dir: sessDir, tern_path: cfg.ternPath } }) === raced.reattach_digest);
          const canReplaceClosed = !isTerminal && raced.status === 'running' && block !== null && noLivePane && daemonMatches &&
            raced.id === run.id && raced.target === target.id && raced.cwd === cwd && raced.window === window &&
            raced.launch_contract === contract && recordLayout.shape === 'role' &&
            recordLayout.session === names.session && recordLayout.tab_key === names.tabKey;
          if (!canReplaceTerminal && !canReplaceClosed) return reattach(raced);
        }
        return withTargetStartGuard(exec, cfg, target, false, () => create(raced));
      });
    });
  } catch (e) {
    if (e instanceof Failure && e.code === 'run_locked') {
      await verifyLockedRunDir(exec, target, run.id, runDir);
      const raced = await readRecord().catch(() => null);
      if (raced) return reattach(raced);
    }
    throw e;
  }
}

/**
 * Tern's remote registration names a host in the local client; it is not an SSH
 * grant. Prove the configured transport before any target path or record work.
 */
async function assertRemoteTransport(
  exec: TargetExecutor, cfg: TernConfig, target: TernTarget, what: string,
): Promise<void> {
  try {
    const probe = await execOn(exec, target, [cfg.ternPath, '--version'], { timeoutMs: TIMEOUT_QUICK });
    if (probe.exitCode !== 0) throw new Error(probe.stderr.trim() || `exit ${probe.exitCode}`);
  } catch (e) {
    throw new Failure('remote_transport_unavailable',
      `target ${target.id} is registered in the local Tern${target.tern_host ? ` as ${target.tern_host}` : ''}, but ${what} cannot run commands on it: ${e instanceof Error ? e.message : String(e)}. ` +
      `Registration alone is not SSH authorization; this path needs the project's existing BatchMode SSH transport, a readable project root, and git plus ${cfg.ternPath} on that host. ` +
      'Nothing was created and the launch never falls back to this machine.',
      'none');
  }
}

/**
 * The Tern configuration one request runs against: a bound project's
 * `.factory/factory.yaml` when the caller passes `project`, otherwise the
 * explicit config. A bound project owns the factory name as well.
 */
async function resolveRequestConfig(
  req: Obj, localRole = false,
): Promise<{ cfg: TernConfig; factory: unknown; bound: boolean; project: string | null }> {
  let config: unknown = req.config ?? { targets: [{ id: 'local', host: 'local' }] };
  let factory = req.factory ?? { name: 'factory-engine' };
  let bound = false;
  let project: string | null = null;
  if (req.project !== undefined) {
    project = str(req.project, 'project');
    try {
      await lstat(configPathFor(project));
      bound = true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
        throw new Failure('config', 'Could not check the project Factory configuration');
    }
    if (bound) {
      if (req.config !== undefined || req.factory !== undefined || req.root !== undefined)
        throw new Failure('config', 'Explicit config, factory, or root cannot replace a bound project configuration');
      let loaded;
      try { loaded = await loadConfigFile(project); } catch {
        throw new Failure('config', 'Could not load a valid project Factory configuration');
      }
      if (localRole && loaded.bind?.runtime === undefined) {
        config = { targets: [{ id: 'local', host: 'local', root: project }] };
      } else {
        if (loaded.bind?.runtime !== 'tern' || !isPlainObject(loaded.integrations?.tern))
          throw new Failure('config', 'Project Factory configuration must bind runtime to tern and define integrations.tern');
        config = loaded.integrations.tern;
      }
      factory = { name: loaded.name, ...(loaded.short_name !== undefined ? { short_name: loaded.short_name } : {}) };
    }
  }
  if (!isPlainObject(config)) throw new Failure('config', 'Tern configuration must be a mapping');
  let cfg: TernConfig;
  try { cfg = parseConfig(config); } catch (e) {
    if (bound) throw new Failure('config', 'Invalid project integrations.tern configuration');
    throw e;
  }
  return { cfg, factory, bound, project };
}

/** `ls` is window-scoped. `inspect` reports the daemon's panes across windows. */
async function countUsedSlots(
  exec: TargetExecutor, cfg: TernConfig, target: TernTarget & { root: string },
): Promise<number> {
  try {
    const { panes } = await ternJson(exec, target, cfg, ['inspect', '--json']);
    if (!Array.isArray(panes)) throw new Error('Tern did not return a pane inventory');

    const current = joinPath(target.root, RUN_DIR_NAME) + '/';
    const legacy = joinPath(target.root, LEGACY_RUN_DIR_NAME) + '/';
    const seen = new Set<number>();
    const workers = new Map<string, boolean>();
    let used = 0;
    for (const pane of panes) {
      if (!isPlainObject(pane) || typeof pane.pane !== 'number'
        || (pane.exited !== null && typeof pane.exited !== 'number')
        || typeof pane.program !== 'string' || !Array.isArray(pane.args)
        || !pane.args.every((arg) => typeof arg === 'string'))
        throw new Error('Tern returned an unreadable pane');
      if (pane.exited !== null || seen.has(pane.pane)) continue;
      seen.add(pane.pane);
      const sessionDir = sessionDirArg({ program: pane.program, args: pane.args });
      if (sessionDir === null || !sessionDir.endsWith('/sess')) continue;
      const prefix = sessionDir.startsWith(current) ? current : sessionDir.startsWith(legacy) ? legacy : null;
      if (prefix === null) continue;
      const id = sessionDir.slice(prefix.length, -'/sess'.length);
      if (!SESSION_NAME_RE.test(id)) continue;
      let worker = workers.get(sessionDir);
      if (worker === undefined) {
        const dir = await resolveRunDir(exec, target, id);
        if (joinPath(dir, 'sess') !== sessionDir) throw new Error(`run ${id} has no matching state directory`);
        const record = await readJsonOn(exec, target, joinPath(dir, 'record.json'));
        if (record?.id !== id || record.provider !== 'tern' || typeof record.target !== 'string'
          || (record.kind !== 'host' && record.kind !== 'worker'))
          throw new Error(`run ${id} has no readable ownership record`);
        const role = isPlainObject(record.layout) && record.layout.shape === 'role';
        worker = record.target === target.id && record.kind === 'worker' && !role;
        workers.set(sessionDir, worker);
      }
      if (worker) used += 1;
    }
    return used;
  } catch (error) {
    throw new Failure('target_capacity_unreadable',
      `Cannot read worker slots on ${target.id}: ${error instanceof Error ? error.message : String(error)}`, 'unknown');
  }
}

async function withTargetStartGuard<T>(
  exec: TargetExecutor, cfg: TernConfig, target: TernTarget & { root: string }, worker: boolean, body: () => Promise<T>,
): Promise<T> {
  const capacity = target.capacity;
  if (capacity === undefined) return body();
  const targetKey = new Bun.CryptoHasher('sha256').update(target.id).digest('hex');
  const lockDir = await resolveRunDir(exec, target, `.capacity/${targetKey}`);
  return withRunLock(exec, target, lockDir, `capacity:${target.id}`, async () => {
    // Host and role starts also publish pane ownership under this guard so a
    // worker cannot count a newly visible pane before its record is ready.
    if (worker) {
      const used = await countUsedSlots(exec, cfg, target);
      if (used >= capacity)
        throw new Failure('target_capacity_full', `Tern target ${target.id} is full (${used}/${capacity} worker slots in use)`);
    }
    return body();
  });
}

async function startSessionLaunch(deps: AdapterDeps, req: Obj, input: Obj): Promise<Obj> {
  if (req.dry_run) throw new Failure('input', 'a layout launch stops at the engine launch plan; no dry-run here');
  const launch = input.session_launch;
  const rawRun = input.run;
  if (!isPlainObject(launch) || !isPlainObject(rawRun))
    throw new Failure('input', 'session_launch and run must be objects');
  const localRole = (rawRun.target == null || rawRun.target === 'local') && isPlainObject(launch.layout) && launch.layout.shape === 'role';
  const { cfg, factory, bound } = await resolveRequestConfig(req, localRole);
  // The caller has already picked the worktree. Keep its target, or resolve a
  // legacy omitted address only when configuration identifies one destination.
  const wantsLayout = launch.layout !== undefined && launch.layout !== null;
  const eligible = wantsLayout ? cfg.targets : cfg.targets.filter((target) => target.host === 'local');
  const targetId = rawRun.target == null
    ? cfg.options.development.target ?? (cfg.targets.length === 1 ? cfg.targets[0]!.id : null)
    : str(rawRun.target, 'run.target');
  const selected = eligible.find((entry) => entry.id === targetId);
  if (selected === undefined)
    throw new Failure('config', wantsLayout
      ? 'Select exactly one configured Tern target for the verified worktree'
      : 'Select exactly one configured local Tern target for the verified worktree');
  if (req.root !== undefined) {
    const root = containedPath(req.root, 'root');
    cfg.targets = cfg.targets.map((entry) => entry.id === targetId ? { ...entry, root } : entry);
  }
  if (bound && launch.command !== undefined
    && launch.command !== 'omp' && launch.command !== cfg.ompPath
    && launch.command !== 'agy' && launch.command !== cfg.agyPath
    && launch.command !== 'codex' && launch.command !== cfg.codexPath
    && launch.command !== 'claude' && launch.command !== 'claude-code' && launch.command !== cfg.claudePath)
    throw new Failure('config', 'An explicit harness command cannot replace the bound project executable');
  const run = parseRunAddress({ run: { ...rawRun, target: selected.id } });
  if (wantsLayout && selected.host !== 'local') await assertRemoteTransport(deps.exec, cfg, selected, 'its configured transport');
  const target = await targetFor(deps.exec, cfg, run, factory);
  const command = launch.command === undefined || (bound && launch.command === 'omp')
    ? cfg.ompPath
    : (bound && launch.command === 'agy')
      ? cfg.agyPath
      : (bound && launch.command === 'codex')
        ? cfg.codexPath
        : (bound && (launch.command === 'claude' || launch.command === 'claude-code'))
          ? cfg.claudePath
          : (!bound && launch.command === 'claude-code')
            ? cfg.claudePath
            : launch.command;
  return startInteractiveSession(deps, cfg, target, run, { session_launch: { ...launch, command } }, {
    factory,
    project: typeof req.project === 'string' ? req.project : null,
    // An explicit target moves the repo/worktree proof to that target, and a
    // remote target is always proved there. Without either, the engine already
    // proved the local linked worktree.
    verifyWorkspace: rawRun.target != null || selected.host !== 'local',
  });
}

async function startRun(deps: AdapterDeps, req: Obj): Promise<Obj> {
  const { exec } = deps;
  const input = isPlainObject(req.input) ? req.input : {};
  if (input.session_launch !== undefined) return startSessionLaunch(deps, req, input);
  const cfg = parseConfig(req.config);
  const run = parseRunAddress(input);
  const target = await targetFor(exec, cfg, run, req.factory);

  const host = isPlainObject(input.host) ? input.host : null;
  const isHost = host !== null;
  if (!isHost && isPlainObject(input.output) && typeof input.output.dir === 'string'
    && input.output.dir.includes('/.gemini/antigravity-cli/worktrees/')) {
    throw new Failure('input', 'ephemeral agy Swarm worktree is forbidden for runtime workers; create a linked wt worktree');
  }
  // Echoed with every worker start so the caller and doctor can check what the
  // block actually runs with; resolved before any write, so a bad value fails fast.
  const workerFacts: Obj = isHost ? {} : {
    interactive: resolveInteractive(input, cfg), interactive_evidence: 'launch_argv', stage: stageOf(input),
    actual_model: modelForStage(isPlainObject(input.agent) ? input.agent : {}, stageOf(input)),
    model_evidence: 'launch_argv',
  };
  if (!isHost) workerFacts.model = workerFacts.actual_model;
  resolveHandoffPolicy(input);
  const digest = computeExecutionDigest(input);
  const claimed = typeof input.execution_digest === 'string' ? input.execution_digest : '';
  if (!claimed || claimed !== digest)
    throw new Failure('digest_mismatch', `execution_digest mismatch: recomputed ${digest}, input ${claimed || '(missing)'}`);

  const workflow = isPlainObject(input.workflow) ? input.workflow : {};
  checkCapabilities(host, workflow);
  if (!isHost) await verifyDependencies(exec, target, cfg, workflow);

  const runDir = await resolveRunDir(exec, target, run.id);
  const sessDir = joinPath(runDir, 'sess');
  const overlayPath = joinPath(runDir, 'overlay.yml');
  const promptPath = joinPath(runDir, 'prompt.txt');
  const recordPath = joinPath(runDir, 'record.json');
  // Resolve all prompt/launch input before daemon startup or run-lock writes.
  if (isHost) {
    hostArgv(cfg, host!, { sessDir, overlayPath, cwd: str(host!.cwd, 'host.cwd') });
    str(host!.entry, 'host.entry');
  } else {
    renderLaunch(cfg, input, null, { kind: 'session', session: run.id, block: null, window: null }, null,
      { sessDir, overlayPath, promptPath, reportPath: joinPath(runDir, 'report.json'), workflow, runId: run.id }, false, target);
  }
  const reportPath = joinPath(runDir, 'report.json');

  const declared = parsePlacement(input);
  if (target.host !== 'local' && declared && declared.window === null)
    throw new Failure('placement_context_missing', 'remote placement.window must be the exact execution-host window key read from the configured client; a local window key is not forwarded');
  const env = target.host === 'local' ? deps.env() : { pane: null, window: null };
  const paths: LaunchPaths = { sessDir, overlayPath, promptPath, reportPath, workflow, runId: run.id };

  /**
   * Read this run's state on the target and decide. Real starts do this with the
   * lifecycle guard held: the decision and the write it leads to must come from one
   * reading, or two starts of one run id both decide `create`.
   */
  const readStartPlan = async (knownRecord?: Obj | null): Promise<StartPlan> => {
    const record = knownRecord === undefined ? await readJsonOn(exec, target, recordPath) : knownRecord;
    if (!record && runDir === joinPath(target.root, LEGACY_RUN_DIR_NAME, run.id))
      throw new Failure('run_state_unreadable', `Run ${run.id} has no readable legacy record; refusing to start`, 'unknown');
    const recordedWindow = record && typeof record.window === 'string' ? record.window : null;
    // Where the run's handle lives: a recorded run keeps its own window.
    const lookupWindow = declared ? declared.window : recordedWindow ?? env.window;
    // Where a new block goes: the caller's window.
    const callerWindow = declared ? declared.window : env.window;
    const tree = await readTree(exec, target, cfg, lookupWindow);
    const handle0 = record ? handleOf(record, run.id) : null;
    const { owned, strays } = reconcile(tree, handle0, run.id, sessDir);
    const legacySessDir = joinPath(target.root, LEGACY_RUN_DIR_NAME, run.id, 'sess');
    let decided = decideStart(record, owned, strays, digest, isHost);
    // A worker that exited 0 closed its own pane, so its record now points at no
    // block. That run is finished, not missing: relaunching the same digest
    // would hand the address to a second writer. A host keeps restarting in
    // place, because a supervisor's pane may also be closed by hand.
    const workerGone = !isHost && record !== null && record.status === 'running'
      && owned === null && strays.length === 0;
    const reportPresent = workerGone
      && (await readFileOn(exec, target, joinPath(runDir, 'report.json'))) !== null;
    if (decided === 'create' && workerGone) decided = 'finished';
    const checkLegacyMarker = (scope: TernTree): void => {
      if ((decided === 'create' || decided === 'rebuild') && sessDir !== legacySessDir
        && markerMatches(scope, legacySessDir).length)
        throw new Failure('run_state_unreadable', `Run ${run.id} has a legacy Tern ownership marker without matching state; refusing to launch`, 'unknown');
    };
    checkLegacyMarker(tree);
    // Placement is resolved only when something must be created; a recorded run keeps its handle.
    let resolved: PlacementResolution | null = null;
    const resolvePlacement = async (): Promise<PlacementResolution> => {
      if (resolved !== null) return resolved;
      const scope = callerWindow === lookupWindow ? tree : await readTree(exec, target, cfg, callerWindow);
      if (scope !== tree) checkLegacyMarker(scope);
      resolved = declared
        ? { placement: verifyPlacement(declared, scope, run.id, target), parent: null, window: callerWindow }
        : await derivePlacement(exec, cfg, target, scope, env, run.id);
      return resolved;
    };
    return {
      record, handle0, owned, strays, lookupWindow, callerWindow, resolvePlacement,
      decided,
      generation: record && typeof record.generation === 'number' ? record.generation + 1 : 1,
      rebuilt: record !== null && record.execution_digest === digest,
      reportPresent,
    };
  };

  /** Refuse a start this plan cannot honor, before any client or tree mutation. */
  const assertStartable = (plan: StartPlan): void => {
    if (plan.decided === 'conflict')
      throw new Failure('run_id_conflict', `run ${run.id} already exists with a different execution_digest`);
    if (plan.decided === 'unreadable')
      throw new Failure('run_state_unreadable',
        `a Tern object for run ${run.id} already exists but its run record is missing or unreadable; refusing to start a second one — read it back with runtime status or close it with runtime cancel`);
    if (plan.decided !== 'finished') return;
    if (plan.reportPresent)
      throw new Failure('run_finished',
        `run ${run.id} already finished: its pane closed on success and ${paths.reportPath} is the report; read it with runtime result instead of starting a second worker`, 'none');
    throw new Failure('run_state_unreadable',
      `run ${run.id} has no pane and no readable report; its outcome is unknown — inspect Tern and cancel the run before dispatching a new one`, 'unknown');
  };

  // ---- dry run: read-only validation plus the commands that would run
  if (req.dry_run === true) {
    const plan = await readStartPlan();
    const capacity = !isHost && plan.decided === 'create' ? target.capacity : undefined;
    const usedSlots = capacity === undefined ? undefined : await countUsedSlots(exec, cfg, target);
    let commands: string[] = [];
    let placementKind = plan.handle0 ? plan.handle0.kind : null;
    if (plan.decided === 'create' || plan.decided === 'rebuild') {
      const planned = (await plan.resolvePlacement()).placement;
      placementKind = planned.kind;
      commands = renderLaunch(cfg, input, host, planned, plan.callerWindow, paths, true, target).ternArgv;
    }
    return {
      dry_run: true, operation: 'start', kind: isHost ? 'host' : 'worker', run, ...workerFacts,
      ...(!isHost ? { actual_model: null, planned_model: workerFacts.model, model_evidence: 'planned_argv' } : {}),
      ...(!isHost ? plan.decided === 'reuse' ? reusedInteractiveFacts(plan.record) : { interactive_evidence: 'planned_argv' } : {}),
      ...(placementKind !== null ? { placement: placementKind } : {}),
      ...(plan.lookupWindow !== null ? { window: plan.lookupWindow } : {}),
      ...(plan.owned ? { handle: { kind: plan.handle0?.kind ?? placementKind, session: plan.owned.session, block: String(plan.owned.id) } } : {}),
      would: plan.decided, commands: { tern: commands },
      ...(capacity !== undefined ? { capacity, used_slots: usedSlots } : {}),
      note: plan.decided === 'finished'
        ? `dry-run: nothing was written; this run already finished (block gone${plan.reportPresent ? ', report present' : ', no report'}), so runtime result answers it`
        : 'dry-run: nothing was written and no process was started',
    };
  }

  // Reject a known digest conflict before probing presentation prerequisites.
  // Probe endpoint ownership before reading a tree that may need an absent daemon.
  // No presentation mutations occur until the full read-only plan is accepted.
  const preflightRecord = await readJsonOn(exec, target, recordPath);
  if (preflightRecord && !isTerminalRecordStatus(preflightRecord.status)
    && typeof preflightRecord.execution_digest === 'string'
    && preflightRecord.execution_digest && preflightRecord.execution_digest !== digest)
    throw new Failure('run_id_conflict', `run ${run.id} already exists with a different execution_digest`);
  const clientOwner = await probeClient(exec, cfg);
  const preflight = await readStartPlan(preflightRecord);
  assertStartable(preflight);
  const client = await ensureClient(exec, cfg, clientOwner);
  await routeClient(exec, cfg, target);

  const reuse = async (plan: StartPlan): Promise<Obj> => {
    // Coordinates come from the reconciled block: the record's session can be stale.
    const base = plan.handle0 ?? handleOf(plan.record!, run.id);
    const handle = plan.owned ? handleFromBlock(base.kind, plan.owned) : base;
    const duplicates = handle.kind === 'session'
      ? { closed: 0, failed: 0 }
      : await closeDuplicates(exec, target, cfg, plan.lookupWindow, plan.strays);
    await routeClient(exec, cfg, target, handle.session, handle.block, plan.lookupWindow);
    return {
      run, kind: isHost ? 'host' : 'worker', placement: handle.kind, ...workerFacts,
      ...(!isHost ? { ...reusedModelFacts(plan.owned, plan.record), ...reusedInteractiveFacts(plan.record) } : {}),
      ...(client ? { client: { ...client, attached: true, opened: false } } : {}),
      session: handle.session, block: handle.block,
      ...(plan.lookupWindow !== null ? { window: plan.lookupWindow } : {}),
      generation: plan.record && typeof plan.record.generation === 'number' ? plan.record.generation : 1,
      reused: true,
      ...(duplicates.closed > 0 ? { duplicates_closed: duplicates.closed } : {}),
      ...(duplicates.failed > 0 ? { duplicates_failed: duplicates.failed } : {}),
      entry: entryCommands(target, cfg, handle, plan.lookupWindow),
    };
  };

  const create = async (plan: StartPlan): Promise<Obj> => {
    const resolution = await plan.resolvePlacement();
    const placement = resolution.placement;
    const createWindow = resolution.window;

    if (plan.decided === 'rebuild' && plan.owned) {
      const handle = plan.handle0 ?? handleOf(plan.record!, run.id);
      if (handle.kind === 'session') {
        assertOwnSession(run.id, handle);
        await ternOn(exec, target, cfg, ['kill', 'session', handle.session, ...windowFlag(plan.lookupWindow)], { timeoutMs: TIMEOUT_QUICK }, true);
      } else {
        await closeBlocks(exec, target, cfg, plan.lookupWindow, [plan.owned]);
      }
      await closeDuplicates(exec, target, cfg, plan.lookupWindow, plan.strays);
    }

    // ---- render artifacts, create the block/tab/session, then claim it
    const launch = renderLaunch(cfg, input, host, placement, createWindow, paths, false, target);
    await execOn(exec, target, ['mkdir', '-p', sessDir], { timeoutMs: TIMEOUT_QUICK }, true);
    await writeFileOn(exec, target, overlayPath, launch.overlay);
    if (launch.promptText !== null) await writeFileOn(exec, target, promptPath, launch.promptText);

    let reportedBlock: string | null = null;
    try {
      const r = await execOn(exec, target, launch.ternArgv, { timeoutMs: TIMEOUT_CREATE }, true);
      if (r.exitCode !== 0) {
        if (/a session is already called/.test(r.stderr)) return await reuseAfterRace(deps, req, run, digest, createWindow);
        throw new Failure('provider', `tern ${launch.ternArgv[1]} exited ${r.exitCode}: ${r.stderr.trim()}`, 'unknown');
      }
      let parsed: unknown = null;
      try { parsed = JSON.parse(r.stdout); } catch { parsed = null; }
      reportedBlock = isPlainObject(parsed) ? idTextOrNull(parsed.block) : null;
    } catch (e) {
      if (e instanceof Failure && /a session is already called/.test(e.message))
        return await reuseAfterRace(deps, req, run, digest, createWindow);
      throw e;
    }

    const after = await readTreeAfterWrite(exec, target, cfg, createWindow, `tern ${launch.ternArgv[1]} succeeded but the tree could not be read back`);
    const created = claimCreated(after, { placement, runId: run.id, sessDir, reportedBlock });
    if (placement.kind !== 'session') await closeDuplicates(exec, target, cfg, createWindow, created.strays);
    if (!isHost) {
      const observed = modelArg(created.owned);
      workerFacts.actual_model = observed ?? workerFacts.model;
      workerFacts.model_evidence = observed ? 'block_argv' : 'launch_argv';
    }

    const handle = handleFromBlock(placement.kind, created.owned);
    const newRecord: Obj = {
      id: run.id,
      provider: 'tern',
      target: target.id,
      kind: isHost ? 'host' : 'worker',
      execution_digest: digest,
      generation: plan.generation,
      status: 'running',
      ...workerFacts,
      created_at: new Date().toISOString(),
      handle,
      session: handle.session,
      block: created.owned.id,
      ...(createWindow !== null ? { window: createWindow } : {}),
      ...(resolution.parent ? { parent: resolution.parent } : {}),
      ...(launch.markerPrefix ? { marker_prefix: launch.markerPrefix } : {}),
      ...(launch.maxTimebox ? { max_timebox_s: launch.maxTimebox } : {}),
      ...(launch.ternCwd ? { cwd: launch.ternCwd } : {}),
    };
    try {
      await writeFileOn(exec, target, recordPath, stableJson(newRecord));
    } catch (e) {
      throw new Failure('provider', `run started but record write failed: ${e instanceof Error ? e.message : String(e)}`, 'unknown');
    }

    if (host) {
      const entryPrompt = str(host.entry, 'host.entry');
      const sendGate = Promise.withResolvers<void>();
      setTimeout(sendGate.resolve, deps.hostSendDelayMs);
      await sendGate.promise;
      const locator = blockLocator(handle.session, String(handle.block));
      await ternOn(exec, target, cfg, ['send', locator, 'text', `/loop ${entryPrompt}`, ...windowFlag(createWindow)], { timeoutMs: TIMEOUT_QUICK }, true);
      await ternOn(exec, target, cfg, ['send', locator, 'keys', 'Enter', ...windowFlag(createWindow)], { timeoutMs: TIMEOUT_QUICK }, true);
    }
    await routeClient(exec, cfg, target, handle.session, handle.block, createWindow);

    return {
      run, kind: isHost ? 'host' : 'worker', placement: handle.kind, ...workerFacts,
      ...(client ? { client: { ...client, attached: true, opened: false } } : {}),
      session: handle.session, block: handle.block,
      ...(createWindow !== null ? { window: createWindow } : {}),
      generation: plan.generation, reused: false, rebuilt: plan.rebuilt,
      entry: entryCommands(target, cfg, handle, createWindow),
    };
  };

  // Decide and write under the same run guard so starts and cancels cannot race.
  return await withRunLock(exec, target, runDir, run.id, async () => {
    await verifyLockedRunDir(exec, target, run.id, runDir);
    const plan = await readStartPlan();
    assertStartable(plan);
    return plan.decided === 'reuse' ? reuse(plan) : withTargetStartGuard(exec, cfg, target, !isHost, () => create(plan));
  });
}

/** Where the resolved definition came from: layer kind, install root id, path inside that root. */
function workflowSource(workflow: Obj): { kind: string; root_id: string; path: string } {
  const source = isPlainObject(workflow.source) ? workflow.source : {};
  return {
    kind: str(source.kind, 'workflow.source.kind'),
    root_id: str(source.root_id, 'workflow.source.root_id'),
    path: str(source.path, 'workflow.source.path'),
  };
}


function workerPromptFromInput(input: Obj, runId: string, reportPath: string, interactive: boolean): string {
  const workflow = isPlainObject(input.workflow) ? input.workflow : {};
  const output = isPlainObject(input.output) ? input.output : {};
  const constraints = isPlainObject(input.constraints) ? input.constraints : {};
  const params: Record<string, string> = {};
  if (isPlainObject(input.params)) {
    for (const [k, v] of Object.entries(input.params)) params[k] = String(v);
  }
  const answers = Array.isArray(input.answers)
    ? input.answers.filter(isPlainObject).map((a) => ({
        question: String(a.question ?? ''),
        answer: String(a.answer ?? ''),
        source: String(a.source ?? ''),
      }))
    : [];
  return buildWorkerPrompt({
    runId,
    task: str(input.task, 'input.task'),
    goal: str(input.goal, 'input.goal'),
    scope: str(input.scope, 'input.scope'),
    context: str(input.context, 'input.context'),
    acceptance: strArray(input.acceptance, 'input.acceptance'),
    verification: strArray(input.verification, 'input.verification'),
    params,
    answers,
    workflow: {
      id: str(workflow.id, 'workflow.id'),
      version: str(workflow.version, 'workflow.version'),
      source: workflowSource(workflow),
      body: str(workflow.body, 'workflow.body'),
    },
    standing: typeof input.standing === 'string' ? input.standing : '',
    output: {
      dir: str(output.dir, 'output.dir'),
      branch: str(output.branch, 'output.branch'),
      base: str(output.base, 'output.base'),
    },
    forbidden: Array.isArray(constraints.forbidden)
      ? constraints.forbidden.map(String)
      : [],
    reportPath,
    interactive,
    handoffPolicy: resolveHandoffPolicy(input),
  });
}

/** A concurrent start created this run first: adopt its record, never a second block. */
async function reuseAfterRace(
  deps: AdapterDeps, req: Obj, run: RunAddress, digest: string, window: string | null,
): Promise<Obj> {
  const cfg = parseConfig(req.config);
  const target = await targetFor(deps.exec, cfg, run, req.factory);
  const input = isPlainObject(req.input) ? req.input : {};
  const runDir = await resolveRunDir(deps.exec, target, run.id);
  const record = await readJsonOn(deps.exec, target, joinPath(runDir, 'record.json'));
  if (!record)
    throw new Failure('run_state_unreadable',
      `tern reports run ${run.id} as existing but its record.json cannot be read; refusing to guess`, 'unknown');
  if (record.execution_digest !== digest)
    throw new Failure('run_id_conflict', `run ${run.id} already exists with a different execution_digest`);
  const recorded = handleOf(record, run.id);
  const tree = await readTree(deps.exec, target, cfg, window);
  const { owned } = reconcile(tree, recorded, run.id, joinPath(runDir, 'sess'));
  if (!owned)
    throw new Failure('run_state_unreadable',
      `run ${run.id} has a record but its ${recorded.kind} ${recorded.block ?? recorded.session} is not in the tern tree; refusing to guess`, 'unknown');
  // Live coordinates, not the record's: the parent session can have been renamed.
  const handle = handleFromBlock(recorded.kind, owned);
  await routeClient(deps.exec, cfg, target, handle.session, handle.block, window);
  const isHost = isPlainObject(input.host);
  return {
    run, kind: isHost ? 'host' : 'worker', placement: handle.kind,
    ...(isHost ? {} : {
      ...reusedInteractiveFacts(record), stage: stageOf(input),
      ...reusedModelFacts(owned, record),
      model: modelForStage(isPlainObject(input.agent) ? input.agent : {}, stageOf(input)),
    }),
    session: handle.session, block: handle.block,
    ...(window !== null ? { window } : {}),
    generation: typeof record.generation === 'number' ? record.generation : 1,
    reused: true, entry: entryCommands(target, cfg, handle, window),
  };
}

// ----------------------------------------------------------------------- status

function resolveWindow(record: Obj | null, env: PaneContext, target: TernTarget): string | null {
  if (record && typeof record.window === 'string') return record.window;
  return target.host === 'local' ? env.window : null;
}

function deriveState(record: Obj | null, owned: LsBlock | null, reportPresent: boolean): string {
  if (record && record.status === 'cancelled') return 'cancelled';
  if (owned) return owned.exited === null ? 'running' : owned.exited === 0 ? 'finished' : 'failed';
  if (reportPresent) return 'finished';
  if (record && record.status === 'finished') return 'finished';
  if (record && record.status === 'failed') return 'failed';
  return 'unknown';
}

async function statusRun(deps: AdapterDeps, req: Obj): Promise<Obj> {
  const { exec } = deps;
  const cfg = parseConfig(req.config);
  const input = isPlainObject(req.input) ? req.input : {};
  const run = parseRunAddress(input);
  const target = await targetFor(exec, cfg, run, req.factory);
  const runDir = await resolveRunDir(exec, target, run.id);
  const record = await readJsonOn(exec, target, joinPath(runDir, 'record.json'));
  const handle = record ? handleOf(record, run.id) : null;
  const window = resolveWindow(record, deps.env(), target);
  const reportText = await readFileOn(exec, target, joinPath(runDir, 'report.json'));
  const reportPresent = reportText !== null && reportText.trim().length > 0;
  const tree = await readTree(exec, target, cfg, window);
  const { owned } = reconcile(tree, handle, run.id, joinPath(runDir, 'sess'));
  const state = deriveState(record, owned, reportPresent);

  const kind = record && typeof record.kind === 'string' ? record.kind : null;
  const wantTurns = kind === 'host' || (kind === null && owned !== null);
  let turns: RuntimeTurn[] | undefined;
  if (wantTurns) {
    const sessDir = joinPath(runDir, 'sess');
    const prefix = record && typeof record.marker_prefix === 'string' && record.marker_prefix
      ? record.marker_prefix
      : TURN_MARKER_PREFIX;
    turns = await collectTurns(exec, target, sessDir, prefix);
  }
  return {
    run, state,
    placement: handle ? handle.kind : null,
    session: owned ? owned.session : null,
    block: owned ? String(owned.id) : null,
    ...(window !== null ? { window } : {}),
    generation: record && typeof record.generation === 'number' ? record.generation : undefined,
    report_present: reportPresent,
    ...(kind === 'worker' ? { ...reusedModelFacts(owned, record), ...reusedInteractiveFacts(record) } : {}),
    ...(turns !== undefined ? { turns } : {}),
  };
}

async function collectTurns(
  exec: TargetExecutor, target: TernTarget, sessDir: string, prefix: string,
): Promise<RuntimeTurn[]> {
  const find = await execOn(exec, target, ['find', sessDir, '-maxdepth', '2', '-type', 'f', '-name', '*.jsonl'], { timeoutMs: TIMEOUT_QUICK });
  if (find.exitCode !== 0) return [];
  const paths = find.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  const files: { path: string; text: string }[] = [];
  for (const path of paths) {
    const text = await readFileOn(exec, target, path);
    if (text !== null) files.push({ path, text });
  }
  return parseSessionTurns(files, prefix);
}

// ----------------------------------------------------------------------- result

async function resultRun(deps: AdapterDeps, req: Obj): Promise<Obj> {
  const { exec } = deps;
  const cfg = parseConfig(req.config);
  const input = isPlainObject(req.input) ? req.input : {};
  const run = parseRunAddress(input);
  const target = await targetFor(exec, cfg, run, req.factory);
  const runDir = await resolveRunDir(exec, target, run.id);
  const record = await readJsonOn(exec, target, joinPath(runDir, 'record.json'));
  const report = await readJsonOn(exec, target, joinPath(runDir, 'report.json'));

  let business: string;
  if (report) {
    const s = typeof report.status === 'string' ? report.status.toUpperCase() : '';
    business = BUSINESS_STATUSES[s] === true ? s : 'ERROR';
  } else if (record && record.status === 'cancelled') {
    business = 'CANCELLED';
  } else {
    const handle = record ? handleOf(record, run.id) : null;
    const window = resolveWindow(record, deps.env(), target);
    const tree = await readTree(exec, target, cfg, window);
    const { owned } = reconcile(tree, handle, run.id, joinPath(runDir, 'sess'));
    business = owned && owned.exited !== null ? 'UNREPORTED' : 'UNKNOWN';
  }
  return { run, business_status: business, report: report ?? null,
    ...(record?.kind === 'worker' ? { ...reusedModelFacts(null, record), ...reusedInteractiveFacts(record) } : {}),
  };
}


/**
 * A layout-placed run owns exactly its pane: release that claim, never the
 * shared session another action still uses. A tab that is now empty is released
 * too, so its next action opens the tab again instead of blocking.
 */
async function releaseLayoutClaims(
  deps: AdapterDeps, exec: TargetExecutor, cfg: TernConfig, target: TernTarget & { root: string },
  record: Obj | null, window: string | null, closedIds: Set<string>,
): Promise<void> {
  if (!record || !isPlainObject(record.layout)) return;
  const paneKey = typeof record.layout.pane_key === 'string' ? record.layout.pane_key : null;
  const tabClaimKey = typeof record.layout.tab_claim_key === 'string' ? record.layout.tab_claim_key : null;
  if (!paneKey) return;
  const io = layoutIo(deps, target);
  const claim = await readClaim(io, target.root, 'pane', paneKey);
  if (!claim || claim.block === null || !closedIds.has(claim.block)) return;
  await removeClaim(io, target.root, 'pane', paneKey).catch(() => undefined);
  if (!tabClaimKey) return;
  const session = typeof record.session === 'string' ? record.session : null;
  const tabId = idTextOrNull(record.tab);
  const remaining = session === null ? [] : parseTree(await ternJson(exec, target, cfg, ['ls', '--json', ...windowFlag(window)]))
    .sessions.find((s) => s.name === session)?.blocks.filter((b) => tabId !== null && b.tab !== null && String(b.tab) === tabId) ?? [];
  if (remaining.length === 0) await removeClaim(io, target.root, 'tab', tabClaimKey).catch(() => undefined);
}

// ----------------------------------------------------------------------- cancel

async function cancelRun(deps: AdapterDeps, req: Obj): Promise<Obj> {
  const { exec } = deps;
  const cfg = parseConfig(req.config);
  const input = isPlainObject(req.input) ? req.input : {};
  const run = parseRunAddress(input);
  const target = await targetFor(exec, cfg, run, req.factory);
  const runDir = await resolveRunDir(exec, target, run.id);
  const recordPath = joinPath(runDir, 'record.json');
  // Owning and closing objects happens under the same per-run guard as start: a cancel
  // neither races a start into closing a block it just created nor writes a cancelled
  // record from a reading that start has already invalidated.
  return await withRunLock(exec, target, runDir, run.id, async () => {
    await verifyLockedRunDir(exec, target, run.id, runDir);
    const record = await readJsonOn(exec, target, recordPath);
    const handle = record ? handleOf(record, run.id) : null;
    const window = resolveWindow(record, deps.env(), target);
    const tree = await readTree(exec, target, cfg, window);
    const { owned, strays } = reconcile(tree, handle, run.id, joinPath(runDir, 'sess'));
    if (!record && owned === null && strays.length === 0)
      throw new Failure('not_found', `nothing to cancel at run ${run.id}`);

    const closed: string[] = [];
    let killed: string | null = null;
    let sessionPresent = false;

    if (handle && handle.kind === 'session') {
      assertOwnSession(run.id, handle);
      if (sessionByName(tree, handle.session)) {
        await ternOn(exec, target, cfg, ['kill', 'session', handle.session, ...windowFlag(window)], { timeoutMs: TIMEOUT_QUICK }, true);
        killed = handle.session;
        const after = await readTree(exec, target, cfg, window);
        const still = sessionByName(after, handle.session);
        if (still && still.blocks.length > 0)
          throw new Failure('provider', `tern kill session ${handle.session} left ${still.blocks.length} block(s) running`, 'unknown');
      }
      sessionPresent = false;
    } else {
      // A block/tab-placed run owns blocks only: closing them never touches the parent session.
      closed.push(...await closeBlocks(exec, target, cfg, window, [...(owned ? [owned] : []), ...strays]));
      const after = await readTree(exec, target, cfg, window);
      const stillThere = [...(owned ? [owned] : []), ...strays].filter((b) => findBlockById(after, String(b.id)));
      if (stillThere.length > 0)
        throw new Failure('provider',
          `tern close left ${stillThere.map((b) => blockLocator(b.session, String(b.id))).join(', ')} in place`, 'unknown');
      const parentSession = owned?.session ?? strays[0]?.session ?? handle?.session ?? null;
      sessionPresent = parentSession !== null && sessionByName(after, parentSession) !== null;
    }

    await releaseLayoutClaims(deps, exec, cfg, target, record, window,
      new Set([...(owned ? [String(owned.id)] : []), ...strays.map((b) => String(b.id))]));

    const cancelledRecord: Obj = {
      ...(record ?? {
        id: run.id,
        provider: 'tern',
        target: target.id,
        kind: 'unknown',
        created_at: new Date().toISOString(),
        ...(strays[0]
          ? { session: strays[0].session, block: strays[0].id, handle: handleFromBlock('block', strays[0]) }
          : {}),
        ...(window !== null ? { window } : {}),
      }),
      execution_digest: record && typeof record.execution_digest === 'string' ? record.execution_digest : '',
      status: 'cancelled',
      cancelled_at: new Date().toISOString(),
    };
    await writeFileOn(exec, target, recordPath, stableJson(cancelledRecord));

    const placement = handle?.kind ?? 'block';
    return {
      run, accepted: true, placement,
      // The closed block's session is the live one: the record's can have been renamed.
      session: owned?.session ?? strays[0]?.session ?? handle?.session ?? null,
      closed,
      ...(killed !== null ? { killed_session: killed } : {}),
      session_present: sessionPresent,
      note: killed !== null
        ? `killed the run's own session ${killed}`
        : closed.length > 0
          ? `closed ${closed.join(', ')}; the parent session was left running`
          : 'nothing was running; the run record is marked cancelled',
    };
  });
}

// ---------------------------------------------------------------------- release

/**
 * Give back the pane a finished run held, without changing what it reported:
 * `runtime status`/`result` keep answering from the tree and `report.json`.
 * This is what closes a task tab once its last action has been collected; it
 * never kills the shared session, and a repeat call has nothing left to do.
 */
async function releaseRun(deps: AdapterDeps, req: Obj): Promise<Obj> {
  const { exec } = deps;
  // The CLI sends the project's own `integrations.tern` section the way it does
  // for status/result/cancel; the engine sends `project` and no config. Both
  // address the same target, and a release only closes a pane, so the explicit
  // section wins instead of being rejected as an override.
  const explicit = isPlainObject(req.config) && Object.keys(req.config).length > 0 ? req.config : null;
  const { cfg, factory } = explicit !== null
    ? { cfg: parseConfig(explicit), factory: req.factory ?? { name: 'factory-engine' } }
    : await resolveRequestConfig({ ...req, config: undefined, factory: undefined });
  const input = isPlainObject(req.input) ? req.input : {};
  const rawRun = isPlainObject(input.run) ? input.run : null;
  if (!rawRun) throw new Failure('input', 'input.run is required');
  const id = str(rawRun.id, 'run.id');
  validateRunId(id);
  // A release may omit the target: the run id is unique per target root, so the
  // record itself names the one target that holds this run.
  const declaredTarget = typeof rawRun.target === 'string' && rawRun.target.trim() ? rawRun.target.trim() : null;
  let target: TernTarget & { root: string };
  if (declaredTarget !== null) {
    target = await targetFor(exec, cfg, { provider: 'tern', target: declaredTarget, id }, factory);
  } else {
    const holders: (TernTarget & { root: string })[] = [];
    for (const entry of cfg.targets) {
      const candidate = { ...entry, root: await resolveRoot(exec, entry, factory) };
      const record = await readFileOn(exec, candidate, joinPath(candidate.root, RUN_DIR_NAME, id, 'record.json'))
        ?? await readFileOn(exec, candidate, joinPath(candidate.root, LEGACY_RUN_DIR_NAME, id, 'record.json'));
      if (record !== null) holders.push(candidate);
    }
    const only = holders.length === 1 ? holders[0] : undefined;
    if (!only)
      throw new Failure(holders.length === 0 ? 'not_found' : 'run_state_unreadable',
        holders.length === 0
          ? `no configured target holds a run record for ${id}`
          : `run ${id} has records on ${holders.map((h) => h.id).join(', ')}; pass run.target instead of guessing`,
        holders.length === 0 ? 'none' : 'unknown');
    target = only;
  }
  const run: RunAddress = { provider: 'tern', target: target.id, id };
  const runDir = await resolveRunDir(exec, target, id);
  return await withRunLock(exec, target, runDir, id, async () => {
    await verifyLockedRunDir(exec, target, id, runDir);
    const record = await readJsonOn(exec, target, joinPath(runDir, 'record.json'));
    const handle = record ? handleOf(record, id) : null;
    const window = resolveWindow(record, deps.env(), target);
    const tree = await readTree(exec, target, cfg, window);
    const { owned, strays } = reconcile(tree, handle, id, joinPath(runDir, 'sess'));
    const blocks = [...(owned ? [owned] : []), ...strays];
    const closed = await closeBlocks(exec, target, cfg, window, blocks);
    const sessionName = owned?.session ?? strays[0]?.session
      ?? (handle?.kind === 'session' ? handle.session : record && typeof record.session === 'string' ? record.session : null);
    await releaseLayoutClaims(deps, exec, cfg, target, record, window,
      new Set([...(owned ? [String(owned.id)] : []), ...strays.map((b) => String(b.id))]));
    return {
      run,
      released: closed,
      session_present: sessionName !== null && sessionByName(tree, sessionName) !== null,
      note: closed.length > 0
        ? `released ${closed.join(', ')}; the run record and report stay`
        : 'the pane was already gone; nothing to release',
    };
  });
}

// ------------------------------------------------------------------------ check

async function checkAll(deps: AdapterDeps, req: Obj): Promise<Obj> {
  const { exec } = deps;
  const cfg = parseConfig(req.config);
  const input = isPlainObject(req.input) ? req.input : {};
  const select = input.select_development_target === true;
  const { target: pinned, targets: pool } = cfg.options.development;
  const eligible: string[] = [];
  const checks: Obj[] = [];
  for (const configured of cfg.targets) {
    const target = configured.host === 'local' && cfg.options.client
      ? { ...configured, tern_socket: cfg.options.client.daemon_socket }
      : configured;
    const problems: string[] = [];
    let root: string | null = target.root ?? null;
    if (root === null) {
      try {
        root = await resolveRoot(exec, target, req.factory);
      } catch (e) { problems.push(`root: ${e instanceof Error ? e.message : String(e)}`); }
    }
    let ternVersion = '';
    let ompVersion = '';
    try {
      ternVersion = (await ternOn(exec, target, cfg, ['--version'], { timeoutMs: TIMEOUT_QUICK })).stdout.trim();
    } catch (e) { problems.push(`tern: ${e instanceof Error ? e.message : String(e)}`); }
    try {
      const r = await execOn(exec, target, [cfg.ompPath, '--version'], { timeoutMs: TIMEOUT_QUICK });
      if (r.exitCode !== 0) problems.push(`omp: exited ${r.exitCode}`);
      else ompVersion = r.stdout.trim();
    } catch (e) { problems.push(`omp: ${e instanceof Error ? e.message : String(e)}`); }
    if (root !== null) {
      try {
        await probeRuntimeDirs(exec, { ...target, root }, joinPath(root, RUN_DIR_NAME), joinPath(root, LEGACY_RUN_DIR_NAME), undefined, select);
        if (!select) {
          const probe = joinPath(root, RUN_DIR_NAME, `.check-${randomBytes(16).toString('hex')}`);
          await writeFileOn(exec, target, probe, 'probe\n');
          await execOn(exec, target, ['rm', '-f', probe], { timeoutMs: TIMEOUT_QUICK });
        }
      } catch (e) { problems.push(`root: ${e instanceof Error ? e.message : String(e)}`); }
    }
    let usedSlots: number | null = null;
    if (target.capacity !== undefined && root !== null && problems.length === 0) {
      try {
        usedSlots = await countUsedSlots(exec, cfg, { ...target, root });
      } catch (e) { problems.push(`capacity: ${e instanceof Error ? e.message : String(e)}`); }
    }
    if (select && target.capacity === undefined && problems.length === 0) {
      try {
        const { panes } = await ternJson(exec, target, cfg, ['inspect', '--json']);
        if (!Array.isArray(panes)) throw new Error('Tern did not return a pane inventory');
      } catch (error) {
        problems.push(`daemon: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const requestedModels = Array.isArray(input.models) ? input.models.map(String) : [];
    const modelChecks: { model: string; available: boolean }[] = [];
    for (const model of requestedModels) {
      let available = false;
      try {
        const r = await execOn(exec, target, [cfg.ompPath, 'models', 'ls', model, '--json'], { timeoutMs: TIMEOUT_QUICK });
        if (r.exitCode === 0) {
          const parsed: unknown = JSON.parse(r.stdout);
          const models = isPlainObject(parsed) && Array.isArray(parsed.models) ? parsed.models : [];
          available = models.some((m) => isPlainObject(m)
            && (m.selector === model || m.id === model || `${m.provider}/${m.id}` === model));
        }
      } catch { available = false; }
      modelChecks.push({ model, available });
      if (!available) problems.push(`model: ${model} is not in the omp model catalog on ${target.id}`);
    }
    checks.push({
      target: target.id, host: target.host, root, ok: problems.length === 0,
      tern_version: ternVersion || null, omp_version: ompVersion || null,
      ...(target.capacity !== undefined ? { capacity: target.capacity, used_slots: usedSlots } : {}),
      ...(requestedModels.length > 0 ? { models: modelChecks } : {}),
      ...(problems.length ? { errors: problems } : {}),
    });
    if (select && problems.length === 0 && (pinned ? target.id === pinned : !pool || pool.includes(target.id))
      && (target.capacity === undefined || (usedSlots !== null && usedSlots < target.capacity)))
      eligible.push(target.id);
  }
  return {
    checks, ready: checks.every((c) => c.ok === true),
    ...(select ? { selected_target: eligible[Math.floor(Math.random() * eligible.length)] ?? null } : {}),
  };
}

// ----------------------------------------------------------------------- wiring

interface AdapterDeps {
  exec: TargetExecutor;
  hostSendDelayMs: number;
  /** Where the parent pane context comes from; tests inject it, production reads the process env. */
  env: () => PaneContext;
}

export function createAdapter(overrides: Partial<AdapterDeps> = {}): { handle: (req: Obj) => Promise<Obj> } {
  const deps: AdapterDeps = {
    exec: overrides.exec ?? defaultTargetExecutor,
    hostSendDelayMs: overrides.hostSendDelayMs ?? HOST_SEND_DELAY_MS,
    env: overrides.env ?? (() => paneContext()),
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
    const e = error instanceof Failure ? error : new Failure('adapter', error instanceof Error ? error.message : 'Adapter failed');
    console.log(JSON.stringify({ ok: false, error: { code: e.code, message: e.message, outcome: e.outcome } }));
    process.exitCode = 1;
  }
}
