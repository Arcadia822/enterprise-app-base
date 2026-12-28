import { CliError, EXIT, truncate } from './errors.ts';
import { factoryRoot } from './integrations.ts';
import { isPlainObject, type AdapterOutcome, type AdapterRequest, type AdapterResponse, type FactoryConfig, type IntegrationManifest } from './types.ts';

export const DEFAULT_TIMEOUT_SECONDS = 120;

export interface AdapterRun {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
  spawnError: string | null;
}

/**
 * One spawn per call: optional stdin text, stdout/stderr captured, hard
 * timeout with SIGKILL, never retried.
 */
export async function runProcess(
  cmd: string[],
  cwd: string,
  timeoutMs: number,
  stdinText?: string,
): Promise<AdapterRun> {
  const started = Date.now();
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') env[key] = value;
  }
  env.FACTORY_ROOT = factoryRoot(cwd);
  env.FACTORY_PROJECT = cwd;

  let proc: Bun.Subprocess<'pipe', 'pipe', 'pipe'>;
  try {
    proc = Bun.spawn({
      cmd,
      cwd,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      env,
    });
  } catch (cause) {
    return {
      exitCode: null,
      stdout: '',
      stderr: '',
      timedOut: false,
      durationMs: Date.now() - started,
      spawnError: truncate(String(cause)),
    };
  }

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill(9);
    } catch {
    }
  }, timeoutMs);

  let stdout = '';
  let stderr = '';
  try {
    try {
      if (stdinText !== undefined) proc.stdin.write(stdinText);
      await proc.stdin.end();
    } catch {
      // process died before reading stdin (timeout kill or early exit)
    }
    const [out, err] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    stdout = out;
    stderr = err;
    await proc.exited;
  } finally {
    clearTimeout(timer);
  }

  return {
    exitCode: proc.exitCode,
    stdout,
    stderr,
    timedOut,
    durationMs: Date.now() - started,
    spawnError: null,
  };
}

/** Runs an integration entrypoint with an AdapterRequest on stdin. */
export async function runAdapter(
  command: string,
  request: AdapterRequest,
  cwd: string,
  timeoutMs: number,
): Promise<AdapterRun> {
  return runProcess(['bun', command], cwd, timeoutMs, JSON.stringify(request));
}

function isAdapterResponse(value: unknown): value is AdapterResponse {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as { ok?: unknown; data?: unknown; error?: unknown };
  if (candidate.ok === true) return true;
  if (candidate.ok !== false) return false;
  return typeof candidate.error === 'object' && candidate.error !== null;
}

/**
 * stdout must carry exactly one JSON result. A trailing newline or a single
 * diagnostic line before it is tolerated; anything else is unparseable.
 */
export function parseAdapterResponse(stdout: string): AdapterResponse | null {
  const trimmed = stdout.trim();
  const candidates = [trimmed];
  if (trimmed.includes('\n')) {
    const lines = trimmed.split('\n').filter((line) => line.trim().length > 0);
    if (lines.length > 1) candidates.push(lines[lines.length - 1]!);
  }
  for (const candidate of candidates) {
    if (candidate.length === 0) continue;
    try {
      const parsed = JSON.parse(candidate);
      if (isAdapterResponse(parsed)) return parsed;
    } catch {
    }
  }
  return null;
}

export interface AdapterInvocation {
  manifest: IntegrationManifest;
  /** Absolute path of the script to run. */
  command: string;
  object: string;
  verb: string;
  request: AdapterRequest;
  /** Write verbs turn an unreadable result into `unknown` instead of `none`. */
  write: boolean;
  label: string;
  timeoutSeconds: number;
}

export async function invokeAdapter(inv: AdapterInvocation): Promise<unknown> {
  const run = await runAdapter(inv.command, inv.request, inv.request.project, inv.timeoutSeconds * 1000);
  const tail = run.stderr.trim().length > 0 ? `\n[stderr] ${truncate(run.stderr, 400)}` : '';
  const fail = (code: string, message: string, outcome: AdapterOutcome): never => {
    throw new CliError(code, message, {
      exitCode: outcome === 'unknown' ? EXIT.unknown : EXIT.error,
      outcome,
    });
  };

  if (run.timedOut) {
    return fail('adapter_timeout', `${inv.label} 超过 ${inv.timeoutSeconds}s 未返回；不自动重试${tail}`, inv.write ? 'unknown' : 'none');
  }
  if (run.spawnError) return fail('adapter_spawn_failed', `${inv.label} 无法启动: ${run.spawnError}`, 'none');

  const response = parseAdapterResponse(run.stdout);
  if (!response) {
    return fail(
      'adapter_output_invalid',
      `${inv.label} 的 stdout 不是一条 AdapterResponse JSON（exit ${run.exitCode ?? 'null'}）${tail}`,
      inv.write ? 'unknown' : 'none',
    );
  }
  if (response.ok) return response.data;

  const outcome: AdapterOutcome = response.error.outcome ?? (inv.write ? 'unknown' : 'none');
  return fail(response.error.code || 'adapter_error', `${inv.label}: ${response.error.message || 'provider 报告失败'}${tail}`, outcome);
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value === 'object' && value !== null) {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) out[key] = canonical(source[key]);
    return out;
  }
  return value;
}

/** Key-sorted JSON: stable comparison and hashing of nested structures. */
export function stableJson(value: unknown): string {
  return JSON.stringify(canonical(value));
}

/**
 * Deterministic content hash of one logical request. Adapters may use it as a
 * provider-side dedup marker; replaying the same logical call yields the same
 * key. It never changes what the CLI sends as `input` fields.
 */
export function operationKey(object: string, verb: string, project: string, input: Record<string, unknown>): string {
  const hasher = new Bun.CryptoHasher('sha256');
  hasher.update(stableJson({ protocol: 1, object, verb, project, input }));
  return hasher.digest('hex').slice(0, 24);
}

/** The one request document an adapter receives for a provider call. */
export function requestFor(
  config: FactoryConfig,
  project: string,
  object: string,
  verb: string,
  input: Record<string, unknown>,
  dryRun: boolean,
  integrationName?: string,
): AdapterRequest {
  const providerConfig = integrationName ? config.integrations?.[integrationName] : undefined;
  return {
    protocol: 1,
    object,
    verb,
    input,
    dry_run: dryRun,
    project,
    config: isPlainObject(providerConfig) ? providerConfig : {},
    factory: config,
  };
}

/** A provider's check reply folded into one readable line for a blocked reason. */
export function summarizeCheck(data: unknown): string {
  if (isPlainObject(data)) {
    const nextAction = isPlainObject(data.next_action) ? data.next_action : null;
    if (nextAction && typeof nextAction.detail === 'string' && nextAction.detail.trim().length > 0) {
      return truncate(nextAction.detail.trim(), 400);
    }
    if (Array.isArray(data.checks)) {
      const failed = data.checks
        .filter((item): item is Record<string, unknown> => isPlainObject(item) && item.ok === false)
        .map((item) => {
          const label = typeof item.name === 'string'
            ? item.name
            : typeof item.target === 'string'
              ? item.target
              : null;
          const detail = typeof item.detail === 'string' && item.detail.trim().length > 0
            ? item.detail.trim()
            : Array.isArray(item.errors) && item.errors.length > 0
              ? item.errors.map(String).join(', ')
              : null;
          return label && detail ? `${label}: ${detail}` : detail;
        })
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
      if (failed.length > 0) return truncate(failed.join('; '), 400);
    }
    const blocked = data.blocked;
    if (Array.isArray(blocked) && blocked.length > 0) {
      return truncate(blocked.map((item) => (typeof item === 'string' ? item : stableJson(item))).join('; '), 400);
    }
    if (typeof data.detail === 'string') return truncate(data.detail, 400);
  }
  return truncate(stableJson(data), 400);
}
