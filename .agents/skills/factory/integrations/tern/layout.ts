/**
 * Factory terminal layout for Tern (and a multiplexer exposing the same
 * session -> tab -> pane levels).
 *
 * Three levels, each addressed independently and each guarded by one atomic
 * claim on the target:
 *
 *   session  `<ABBR>-Roles` for persistent roles,
 *            `<ABBR>-Tasks` for formal tasks
 *   tab      exactly one per persistent role, exactly one per task
 *   pane     exactly one per logical action, inside the action's task tab
 *
 * A claim is a directory created with `mkdir` (atomic on POSIX, local or over
 * the existing provider transport) that holds `claim.json`. The internal
 * address (claim key) and the visible title are separate: renaming a task or
 * updating an issue title never changes which pane an action owns, and an
 * in-flight creator blocks a second create instead of duplicating one.
 *
 * Nothing here knows how to run `tern`; the adapter supplies the executor.
 */
import { createHash } from 'node:crypto';
import { basename } from 'node:path';

export class Failure extends Error {
  constructor(public code: string, message: string, public outcome: 'none' | 'unknown' = 'none') {
    super(message);
  }
}

export interface LayoutExec { stdout: string; stderr: string; exitCode: number }

/** The target-side operations the claim protocol needs; the adapter binds them to one executor. */
export interface LayoutIo {
  exec(argv: string[], opts?: { stdin?: string; timeoutMs?: number }, writing?: boolean): Promise<LayoutExec>;
  readFile(path: string): Promise<string | null>;
  writeFile(path: string, content: string): Promise<void>;
  remove(path: string): Promise<void>;
  sleep(ms: number): Promise<void>;
  join(...parts: string[]): string;
  /** Coordination hostname; a claim's pid is only meaningful on the host that wrote it. */
  hostname: string;
  nowIso(): string;
  pidAlive(pid: number): boolean;
}

export type LayoutShape = 'task' | 'role';
// Layout ownership lives inside the unified project state directory, beside
// the Tern run records FAC-448 introduced.
export const LAYOUT_DIR_NAME = '.factory-state/layout';
const CLAIM_SCHEMA = 1;
const CLAIM_POLL_MS = 100;
const CLAIM_POLL_TRIES = 40;
const STALE_GRACE_MS = 30_000;
const TITLE_MAX = 72;
const SHORT_MAX = 44;
const LAYOUT_SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ROLE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const PROJECT_ABBR = /^[A-Z][A-Z0-9]{2,3}$/;

export interface LayoutRequest {
  shape: LayoutShape;
  /** The real external issue id, or the real local task id when none exists. */
  issue: string | null;
  taskTitle: string | null;
  role: string | null;
  title: string | null;
  /** Stable per-instance name override; the bound project name always wins. */
  instance: string | null;
  /** Logical action inside the tab; one pane per action, reused on retry. */
  action: string;
}

const text = (value: unknown, key: string, max = 200): string | null => {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new Failure('input', `session_launch.layout.${key} must be a string`);
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > max) throw new Failure('input', `session_launch.layout.${key} is longer than ${max} characters`);
  if (/[\u0000-\u001f\u007f]/.test(trimmed))
    throw new Failure('input', `session_launch.layout.${key} must not contain control characters`);
  return trimmed;
};

/** Validate the layout request carried by `session_launch.layout`. */
export function parseLayoutRequest(raw: unknown): LayoutRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Failure('input', 'session_launch.layout must be an object');
  const source = raw as Record<string, unknown>;
  const shape = source.shape;
  if (shape !== 'task' && shape !== 'role')
    throw new Failure('input', 'session_launch.layout.shape must be "task" or "role"');
  const action = text(source.action, 'action', 120);
  if (action === null) throw new Failure('input', 'session_launch.layout.action must be a non-empty string');
  if (shape === 'task') {
    const issue = text(source.issue, 'issue', 64);
    if (issue === null) throw new Failure('input', 'session_launch.layout.issue must be a non-empty string for a task');
    return {
      shape, issue, taskTitle: text(source.task_title, 'task_title', 200),
      role: null, title: null, instance: text(source.instance, 'instance', 64), action,
    };
  }
  const role = text(source.role, 'role', 40);
  if (role === null || !ROLE_ID.test(role))
    throw new Failure('input', 'session_launch.layout.role must match ' + ROLE_ID.source);
  return {
    shape, issue: null, taskTitle: null, role,
    title: text(source.title, 'title', 200), instance: text(source.instance, 'instance', 64), action,
  };
}

const compact = (value: string, max: number): string => {
  const flat = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max).trimEnd();
  return `${cut}…`;
};

/** The visible tab title. Task tabs lead with the real issue id and never invent one. */
export function layoutTitle(request: LayoutRequest): string {
  if (request.shape === 'role') return compact(request.title ?? request.role ?? 'role', TITLE_MAX);
  const issue = request.issue as string;
  const short = request.taskTitle ? compact(request.taskTitle, SHORT_MAX) : '';
  return short ? `${issue} · ${short}`.slice(0, TITLE_MAX) : issue;
}

/** Project identity: a bound factory name wins, then an explicit instance, then the project directory. */
export function resolveInstance(configured: string | null, requested: string | null, projectDir: string | null): string {
  for (const candidate of [configured, requested, projectDir ? basename(projectDir) : null]) {
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    const safe = trimmed.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
    if (safe) return safe.slice(0, 40);
  }
  throw new Failure('config', 'cannot derive a Factory instance name; set the project name or pass layout.instance');
}

function deriveProjectAbbr(raw: string): string | null {
  const segments = raw.split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (segments.length === 0) return null;
  const first = segments[0]!;
  let candidate: string;
  if (first.length >= 3 && first.length <= 4) {
    candidate = first.toUpperCase();
  } else if (first.length > 4) {
    candidate = first.slice(0, 3).toUpperCase();
  } else {
    let acc = first;
    for (let i = 1; i < segments.length && acc.length < 3; i += 1) {
      acc += segments[i]!;
    }
    candidate = (acc.length > 4 ? acc.slice(0, 3) : acc).toUpperCase();
  }
  if (!PROJECT_ABBR.test(candidate)) {
    const letters = segments.join('').replace(/^[^A-Za-z]+/, '').toUpperCase();
    if (letters.length >= 3) {
      candidate = letters.slice(0, letters.length <= 4 ? letters.length : 3);
    }
  }
  return PROJECT_ABBR.test(candidate) ? candidate : null;
}

export interface ProjectAbbrInput {
  shortName?: string | null;
  instance?: string | null;
  factoryName?: string | null;
  projectDir?: string | null;
}

/**
 * Deterministic 3–4 uppercase project abbreviation for Tern session names
 * (`<ABBR>-Tasks` / `<ABBR>-Roles`).
 *
 * Priority:
 *  1. Explicit `short_name` (`^[A-Z][A-Z0-9]{2,3}$`).
 *  2. Explicit `layout.instance` normalized to 3–4 uppercase alphanumeric chars.
 *  3. Derived from `factory.name` or `basename(projectDir)`.
 *  4. Fallback `'FAC'`.
 */
export function resolveProjectAbbr({ shortName, instance, factoryName, projectDir }: ProjectAbbrInput): string {
  if (typeof shortName === 'string' && shortName.trim().length > 0) {
    const trimmed = shortName.trim();
    if (!PROJECT_ABBR.test(trimmed)) {
      throw new Failure('config', `short_name ${JSON.stringify(trimmed)} must match ${PROJECT_ABBR.source}`);
    }
    return trimmed;
  }
  for (const candidate of [instance, factoryName, projectDir ? basename(projectDir) : null]) {
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    const derived = deriveProjectAbbr(trimmed);
    if (derived) return derived;
  }
  return 'FAC';
}

export interface LayoutNames {
  shape: LayoutShape;
  instance: string;
  session: string;
  /** Internal tab key: the issue id for a task, the role id for a role tab. */
  tabKey: string;
  tabTitle: string;
}

export function layoutNames(request: LayoutRequest, instance: string): LayoutNames {
  if (!LAYOUT_SAFE.test(instance))
    throw new Failure('config', `instance ${JSON.stringify(instance)} is not a safe session segment`);
  const abbr = PROJECT_ABBR.test(instance) ? instance : resolveProjectAbbr({ instance });
  const shape = request.shape;
  const session = shape === 'role' ? `${abbr}-Roles` : `${abbr}-Tasks`;
  const tabKey = shape === 'role' ? `role:${request.role}` : `issue:${request.issue}`;
  return { shape, instance: abbr, session, tabKey, tabTitle: layoutTitle(request) };
}

export type ClaimKind = 'session' | 'tab' | 'pane';
export type ClaimPhase = 'prepare' | 'creating' | 'running' | 'unknown';

export interface LayoutClaim {
  schema: number;
  kind: ClaimKind;
  key: string;
  target: string;
  host: string;
  instance: string;
  session: string;
  tab_key: string | null;
  tab_title: string | null;
  tab: string | null;
  block: string | null;
  /** The block later actions split from inside an existing tab. */
  anchor: string | null;
  /** Display identity of the claim's creator, kept apart from the internal key. */
  issue: string | null;
  run: string | null;
  action: string;
  phase: ClaimPhase;
  owner: { pid: number; host: string; started_at: string };
  created_at: string;
  updated_at: string;
}

const hashKey = (key: string): string => createHash('sha256').update(key).digest('hex').slice(0, 24);

export const claimsRoot = (io: LayoutIo, root: string): string => io.join(root, LAYOUT_DIR_NAME, 'claims');

export const claimDir = (io: LayoutIo, root: string, kind: ClaimKind, key: string): string =>
  io.join(claimsRoot(io, root), `${kind}-${hashKey(key)}`);

export async function readClaim(io: LayoutIo, root: string, kind: ClaimKind, key: string): Promise<LayoutClaim | null> {
  const raw = await io.readFile(io.join(claimDir(io, root, kind, key), 'claim.json'));
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as LayoutClaim;
  } catch {
    return null;
  }
}

const validClaim = (claim: unknown, kind: ClaimKind, key: string): LayoutClaim => {
  if (!claim || typeof claim !== 'object') throw new Failure('provider', `layout claim ${kind} ${key} is unreadable`, 'unknown');
  const c = claim as LayoutClaim;
  if (c.schema !== CLAIM_SCHEMA || c.kind !== kind || c.key !== key)
    throw new Failure('provider', `layout claim ${kind} ${key} has an unexpected shape`, 'unknown');
  return c;
};

export async function writeClaim(io: LayoutIo, root: string, claim: LayoutClaim): Promise<void> {
  const next: LayoutClaim = { ...claim, updated_at: io.nowIso() };
  await io.writeFile(io.join(claimDir(io, root, claim.kind, claim.key), 'claim.json'), `${JSON.stringify(next, null, 2)}\n`);
}

export async function removeClaim(io: LayoutIo, root: string, kind: ClaimKind, key: string): Promise<void> {
  await io.remove(claimDir(io, root, kind, key));
}

const ownerDead = (io: LayoutIo, claim: LayoutClaim): boolean =>
  claim.owner?.host === io.hostname && Number.isInteger(claim.owner?.pid) && !io.pidAlive(claim.owner.pid);

/**
 * A claim may be dropped only when its writer provably never reached the
 * provider: it published `prepare` (not `creating`/`unknown`), its pid is gone
 * on the same host, and it is older than the grace window. Anything else is an
 * unknown outcome and stays put for a human.
 */
const clearable = (io: LayoutIo, claim: LayoutClaim): boolean => {
  if (claim.phase !== 'prepare') return false;
  if (!ownerDead(io, claim)) return false;
  const age = Date.parse(claim.updated_at);
  if (!Number.isFinite(age)) return false;
  return Date.now() - age > STALE_GRACE_MS;
};

export interface ClaimResult { claim: LayoutClaim; acquired: boolean }

/**
 * Take or observe one claim. `template` supplies the immutable ownership
 * fields; its `phase` is written as the initial phase.
 */
export async function acquireClaim(
  io: LayoutIo, root: string, kind: ClaimKind, key: string, template: Omit<LayoutClaim, 'schema' | 'kind' | 'key' | 'created_at' | 'updated_at'>,
): Promise<ClaimResult> {
  const dir = claimDir(io, root, kind, key);
  const parent = await io.exec(['mkdir', '-p', claimsRoot(io, root)]);
  if (parent.exitCode !== 0)
    throw new Failure('provider', `could not create the layout claim store: ${parent.stderr.trim()}`, 'unknown');
  const made = await io.exec(['mkdir', dir], undefined, true);
  if (made.exitCode !== 0) {
    const present = await io.exec(['test', '-d', dir]);
    if (present.exitCode !== 0)
      throw new Failure('provider', `could not create the layout claim ${kind} ${key}: ${made.stderr.trim()}`, 'unknown');
  }
  if (made.exitCode === 0) {
    const stamp = io.nowIso();
    const claim: LayoutClaim = { schema: CLAIM_SCHEMA, kind, key, ...template, created_at: stamp, updated_at: stamp };
    try {
      await writeClaim(io, root, claim);
    } catch (error) {
      await io.remove(dir).catch(() => undefined);
      throw error;
    }
    return { claim, acquired: true };
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const existing = await readClaim(io, root, kind, key);
    if (existing) {
      const claim = validClaim(existing, kind, key);
      if (attempt === 0 && clearable(io, claim)) {
        await removeClaim(io, root, kind, key);
        const retry = await io.exec(['mkdir', dir], undefined, true);
        if (retry.exitCode === 0) {
          const stamp = io.nowIso();
          const fresh: LayoutClaim = { schema: CLAIM_SCHEMA, kind, key, ...template, created_at: stamp, updated_at: stamp };
          await writeClaim(io, root, fresh);
          return { claim: fresh, acquired: true };
        }
        continue;
      }
      return { claim, acquired: false };
    }
    // The directory exists without a claim body: another writer is inside the
    // critical step. Wait for its publication instead of creating a second one.
    for (let poll = 0; poll < CLAIM_POLL_TRIES; poll += 1) {
      await io.sleep(CLAIM_POLL_MS);
      const claim = await readClaim(io, root, kind, key);
      if (claim) return { claim: validClaim(claim, kind, key), acquired: false };
    }
  }
  const existing = await readClaim(io, root, kind, key);
  if (existing) return { claim: validClaim(existing, kind, key), acquired: false };
  throw new Failure('layout_pending',
    `layout claim ${kind} ${key} is held by another writer that has not published yet; inspect it before retrying`, 'unknown');
}

/** Mark the claim just before the native create; a dead writer from here on is an unknown outcome. */
export async function markClaimPhase(io: LayoutIo, root: string, claim: LayoutClaim, phase: ClaimPhase): Promise<LayoutClaim> {
  const next = { ...claim, phase };
  await writeClaim(io, root, next);
  claim.phase = phase;
  claim.updated_at = next.updated_at;
  return claim;
}

/** Record the provider objects a running claim owns. */
export async function bindClaim(
  io: LayoutIo, root: string, claim: LayoutClaim,
  binding: { tab?: string | null; block?: string | null; anchor?: string | null; tab_title?: string | null },
): Promise<LayoutClaim> {
  const next: LayoutClaim = {
    ...claim,
    phase: 'running',
    ...(binding.tab !== undefined ? { tab: binding.tab } : {}),
    ...(binding.block !== undefined ? { block: binding.block } : {}),
    ...(binding.anchor !== undefined ? { anchor: binding.anchor } : {}),
    ...(binding.tab_title !== undefined ? { tab_title: binding.tab_title } : {}),
  };
  await writeClaim(io, root, next);
  return next;
}
