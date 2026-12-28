import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { EngineError } from './schema.mjs';

export const SAFE_RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

export function defaultStateDir(repo) {
  return join(resolve(repo), '.factory-state', 'runs');
}

function legacyStateDir(repo) {
  return join(resolve(repo), '.factory-runs');
}

function runExists(stateDir, runId) {
  // A writer publishes state before releasing its lock.
  return existsSync(lockDirPath(stateDir, runId)) || existsSync(stateFilePath(stateDir, runId));
}

function runStateDirConflict(runId, current, legacy) {
  return new EngineError('run_state_dir_conflict', `run "${runId}" exists in both ${current} and ${legacy}; select the intended directory with --state-dir`);
}

// Check both states and in-flight starts before a caller processes either root.
// Callback-only callers can discover stores without making any run selection.
export function projectRunStateDirs(repo, { checkRunConflicts = true } = {}) {
  const current = defaultStateDir(repo);
  const legacy = legacyStateDir(repo);
  if (!statSync(legacy, { throwIfNoEntry: false })?.isDirectory()) return [current];
  if (checkRunConflicts && existsSync(current)) {
    // Take the lock listing first so a handoff cannot fall between listings.
    const locks = readdirSync(legacy).filter((entry) => entry.endsWith('.lock'));
    const states = readdirSync(legacy).filter((entry) => entry.endsWith('.state.json'));
    for (const entry of [...locks, ...states]) {
      const runId = entry.replace(/(?:\.state\.json|\.lock)$/, '');
      if (runId && SAFE_RUN_ID.test(runId) && runExists(current, runId)) {
        throw runStateDirConflict(runId, current, legacy);
      }
    }
  }
  return [current, legacy];
}

// Keep an existing run in its original directory: worker result paths, callback
// receipts and runtime reattach keys all depend on that directory's identity.
export function projectRunStateDir(repo, runId) {
  const current = defaultStateDir(repo);
  if (runId == null) return current;
  const legacy = legacyStateDir(repo);
  if (!runExists(legacy, runId)) return current;
  if (runExists(current, runId)) throw runStateDirConflict(runId, current, legacy);
  return legacy;
}

export function assertRunId(runId) {
  if (typeof runId !== 'string' || !SAFE_RUN_ID.test(runId)) {
    throw new EngineError('invalid_run_id', `run_id must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$: ${JSON.stringify(runId)}`);
  }
  return runId;
}

export function stateFilePath(stateDir, runId) {
  assertRunId(runId);
  return join(resolve(stateDir), `${runId}.state.json`);
}

function lockDirPath(stateDir, runId) {
  assertRunId(runId);
  return join(resolve(stateDir), `${runId}.lock`);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function tryClearDeadOwnerLock(lockDir) {
  const ownerPath = join(lockDir, 'owner.json');
  if (!existsSync(ownerPath)) return false;
  let owner;
  try {
    owner = JSON.parse(readFileSync(ownerPath, 'utf8'));
  } catch {
    return false;
  }
  if (!owner || typeof owner.pid !== 'number') return false;
  if (owner.pid === process.pid || isPidAlive(owner.pid)) return false;
  rmSync(lockDir, { recursive: true, force: true });
  return true;
}

export function isRunLockAlive(stateDir, runId) {
  const lockDir = lockDirPath(resolve(stateDir), runId);
  if (!existsSync(lockDir)) return false;
  const ownerPath = join(lockDir, 'owner.json');
  if (!existsSync(ownerPath)) return false;
  try {
    const owner = JSON.parse(readFileSync(ownerPath, 'utf8'));
    return typeof owner?.pid === 'number' && isPidAlive(owner.pid);
  } catch {
    return false;
  }
}

export function withRunLock(stateDir, runId, fn) {
  const dir = resolve(stateDir);
  mkdirSync(dir, { recursive: true });
  const lockDir = lockDirPath(dir, runId);
  try {
    mkdirSync(lockDir);
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      if (tryClearDeadOwnerLock(lockDir)) {
        try {
          mkdirSync(lockDir);
        } catch (retryErr) {
          if (retryErr && retryErr.code === 'EEXIST') {
            throw new EngineError('run_locked', `run "${runId}" is locked by another writer (${lockDir})`);
          }
          throw retryErr;
        }
      } else {
        throw new EngineError('run_locked', `run "${runId}" is locked by another writer (${lockDir})`);
      }
    } else {
      throw err;
    }
  }
  try {
    writeFileSync(
      join(lockDir, 'owner.json'),
      JSON.stringify({ pid: process.pid, started_at: new Date().toISOString() }),
      'utf8',
    );
    return fn();
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }
}

export function readRunState(stateDir, runId) {
  const path = stateFilePath(stateDir, runId);
  if (!existsSync(path)) {
    throw new EngineError('run_not_found', `run "${runId}" not found at ${path}`);
  }
  const raw = readFileSync(path, 'utf8');
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new EngineError('corrupt_run_state', `${path}: invalid JSON (${err.message})`);
  }
}

export function writeJsonAtomic(filePath, data) {
  const target = resolve(filePath);
  const dir = dirname(target);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${basename(target)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  renameSync(tmp, target);
  return target;
}

export function writeRunStateAtomic(stateDir, state) {
  return writeJsonAtomic(stateFilePath(resolve(stateDir), state.run_id), state);
}

export function listRunStates(stateDir) {
  const dir = resolve(stateDir);
  if (!existsSync(dir)) return [];
  const runs = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.state.json')) continue;
    const runId = entry.name.slice(0, -'.state.json'.length);
    if (!SAFE_RUN_ID.test(runId)) continue;
    runs.push(readRunState(dir, runId));
  }
  return runs.sort((a, b) => a.run_id.localeCompare(b.run_id));
}
