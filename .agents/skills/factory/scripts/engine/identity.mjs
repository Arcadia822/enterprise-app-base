import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { appendJournalEntry } from './journal.mjs';
import { EngineError, isPlainObject } from './schema.mjs';
import { writeJsonAtomic } from './store.mjs';

/**
 * Persistent identity state lives outside any session: next to the process
 * that runs it, in `.factory-state/identities/<id>.json`. A restarted session
 * in the same path resumes from this file instead of from its own context.
 */
export const SAFE_IDENTITY_ID = /^[a-z][a-z0-9-]{0,39}$/;
export const IDENTITY_STATE_SCHEMA = 1;
export const TERMINAL_TASK_STATUSES = new Set(['done', 'completed', 'cancelled', 'failed', 'handed_back_to_user']);
const BLOCKS = ['session', 'cursor', 'payload'];
const ALLOWED_KEYS = ['identity', 'updated_at', 'schema', 'asset', ...BLOCKS];

export function defaultIdentityStateDir(cwd = process.cwd()) {
  return join(resolve(cwd), '.factory-state');
}

export function assertIdentityId(identity) {
  if (typeof identity !== 'string' || !SAFE_IDENTITY_ID.test(identity)) {
    throw new EngineError(
      'invalid_identity',
      `identity must match ${SAFE_IDENTITY_ID.source}: ${JSON.stringify(identity)}`,
    );
  }
  return identity;
}

export function identityDir(stateDir) {
  return join(resolve(stateDir), 'identities');
}

export function identityStatePath(stateDir, identity) {
  assertIdentityId(identity);
  return join(identityDir(stateDir), `${identity}.json`);
}

export function sha256File(path) {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex');
  } catch {
    return null;
  }
}

/** Returns the stored state, or null when this identity has not been written yet. */
export function readIdentityState(stateDir, identity) {
  const path = identityStatePath(stateDir, identity);
  if (!existsSync(path)) return null;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new EngineError('corrupt_identity_state', `${path}: invalid JSON (${err.message})`);
  }
  if (!isPlainObject(parsed) || parsed.identity !== identity) {
    throw new EngineError('corrupt_identity_state', `${path}: expected an object with identity "${identity}"`);
  }
  return parsed;
}

function assertBlocks(data) {
  if (!isPlainObject(data)) {
    throw new EngineError('invalid_identity_state', '--data must be a JSON object');
  }
  const unknown = Object.keys(data).filter((key) => !ALLOWED_KEYS.includes(key));
  if (unknown.length > 0) {
    throw new EngineError(
      'invalid_identity_state',
      `unsupported field(s) ${unknown.join(', ')}; allowed: ${ALLOWED_KEYS.join(', ')}`,
    );
  }
  for (const key of ['asset', ...BLOCKS]) {
    if (data[key] !== undefined && !isPlainObject(data[key])) {
      throw new EngineError('invalid_identity_state', `${key} must be a JSON object`);
    }
  }
}

function assertNoForbiddenFields(data) {
  const cursor = data?.cursor;
  if (!isPlainObject(cursor)) return;
  if (Object.hasOwn(cursor, 'phase') && cursor.phase !== undefined) {
    throw new EngineError('forbidden_field', 'cursor.phase is forbidden (rules.md #5: do not invent phase fields)');
  }
  if (isPlainObject(cursor.active_tasks)) {
    for (const [taskKey, task] of Object.entries(cursor.active_tasks)) {
      if (isPlainObject(task) && Object.hasOwn(task, 'phase') && task.phase !== undefined) {
        throw new EngineError('forbidden_field', `cursor.active_tasks.${taskKey}.phase is forbidden (rules.md #5: do not invent phase fields)`);
      }
    }
  }
}

function archiveTerminalActiveTasks(stateDir, nextState) {
  const activeTasks = nextState?.cursor?.active_tasks;
  if (!isPlainObject(activeTasks)) return [];
  const journalDir = join(resolve(stateDir), 'journal');
  const archived = [];
  for (const [taskKey, task] of Object.entries(activeTasks)) {
    if (!isPlainObject(task) || typeof task.status !== 'string') continue;
    if (!TERMINAL_TASK_STATUSES.has(task.status.toLowerCase())) continue;
    const workflowId = typeof task.swarm_worker === 'string' && task.swarm_worker.trim() ? 'host-swarm' : 'task';
    const linearIssue = typeof task.linear_issue === 'string' && task.linear_issue.trim() ? task.linear_issue.trim() : taskKey;
    const updatedAt = task.merged_at ?? task.beta_verified_at ?? nextState.updated_at;
    const summary = typeof task.summary === 'string' && task.summary.trim()
      ? task.summary.trim()
      : (task.pr !== undefined ? `PR #${task.pr} (${task.status})` : task.status);
    appendJournalEntry({
      journalDir,
      run: {
        run_id: taskKey,
        rev: 1,
        status: task.status,
        workflow_id: workflowId,
        task_key: linearIssue,
        current_node: task.pr !== undefined ? `pr#${task.pr}` : '-',
        updated_at: updatedAt,
      },
      summary,
      timestamp: updatedAt,
    });
    delete activeTasks[taskKey];
    archived.push(taskKey);
  }
  return archived;
}

function writeIdentityFileAtomic(stateDir, identity, next) {
  writeJsonAtomic(join(identityDir(stateDir), `${identity}.json`), next);
  return next;
}

/**
 * Writes identity state atomically. `session` and `asset` are replaced when
 * passed; `cursor` and `payload` merge one level, so a round can move its
 * cursor without restating everything the previous session knew. Fields you
 * omit keep what is already on disk.
 */
export function writeIdentityState(stateDir, identity, data = {}, options = {}) {
  assertIdentityId(identity);
  assertBlocks(data);
  assertNoForbiddenFields(data);
  const previous = readIdentityState(stateDir, identity) ?? {};
  const next = {
    schema: IDENTITY_STATE_SCHEMA,
    identity,
    updated_at: new Date().toISOString(),
    ...(previous.asset ? { asset: previous.asset } : {}),
    ...(previous.session ? { session: previous.session } : {}),
    ...(previous.cursor ? { cursor: previous.cursor } : {}),
    ...(previous.payload ? { payload: previous.payload } : {}),
  };
  for (const key of ['asset', ...BLOCKS]) {
    if (data[key] === undefined) continue;
    const merges = key === 'cursor' || key === 'payload';
    next[key] = merges && isPlainObject(next[key]) ? { ...next[key], ...data[key] } : data[key];
  }
  if (options.pruneTerminal !== false) {
    archiveTerminalActiveTasks(stateDir, next);
  }
  return writeIdentityFileAtomic(stateDir, identity, next);
}

/**
 * Prunes terminal `cursor.active_tasks` entries into `<stateDir>/journal/YYYY-MM.md`,
 * caps `cursor.completed_research`, cleans resolved decision cards, and optionally
 * strips legacy forbidden `phase` fields.
 */
export function pruneIdentityState(
  stateDir,
  identity,
  { maxCompletedResearch = 10, stripForbidden = false } = {},
) {
  assertIdentityId(identity);
  const path = identityStatePath(stateDir, identity);
  const existing = readIdentityState(stateDir, identity);
  if (!existing) {
    return { found: false, identity, state_path: path };
  }
  const next = structuredClone(existing);
  next.updated_at = new Date().toISOString();
  const archivedTasks = archiveTerminalActiveTasks(stateDir, next);
  const remainingActiveTasks = isPlainObject(next.cursor?.active_tasks)
    ? Object.keys(next.cursor.active_tasks).length
    : 0;

  const strippedForbiddenFields = [];
  if (stripForbidden && isPlainObject(next.cursor)) {
    if (Object.hasOwn(next.cursor, 'phase')) {
      delete next.cursor.phase;
      strippedForbiddenFields.push('cursor.phase');
    }
    if (isPlainObject(next.cursor.active_tasks)) {
      for (const [taskKey, task] of Object.entries(next.cursor.active_tasks)) {
        if (isPlainObject(task) && Object.hasOwn(task, 'phase')) {
          delete task.phase;
          strippedForbiddenFields.push(`cursor.active_tasks.${taskKey}.phase`);
        }
      }
    }
  }

  let trimmedResearch = 0;
  if (isPlainObject(next.cursor) && Array.isArray(next.cursor.completed_research) &&
    Number.isInteger(maxCompletedResearch) && maxCompletedResearch >= 0 &&
    next.cursor.completed_research.length > maxCompletedResearch) {
    trimmedResearch = next.cursor.completed_research.length - maxCompletedResearch;
    next.cursor.completed_research = next.cursor.completed_research.slice(trimmedResearch);
  }

  const prunedDecisionCards = [];
  const activeCards = next.payload?.card_preferences?.active_decision_cards;
  if (isPlainObject(activeCards)) {
    for (const [cardKey, card] of Object.entries(activeCards)) {
      if (isPlainObject(card) && (card.status === 'resolved' || card.locked === true)) {
        delete activeCards[cardKey];
        prunedDecisionCards.push(cardKey);
      }
    }
  }

  writeIdentityFileAtomic(stateDir, identity, next);
  return {
    found: true,
    identity,
    state_path: path,
    archived_tasks: archivedTasks,
    remaining_active_tasks: remainingActiveTasks,
    trimmed_research: trimmedResearch,
    stripped_forbidden_fields: strippedForbiddenFields,
    pruned_decision_cards: prunedDecisionCards,
  };
}

export function listIdentityStates(stateDir) {
  const dir = identityDir(stateDir);
  if (!existsSync(dir)) return [];
  const entries = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const identity = name.slice(0, -'.json'.length);
    if (!SAFE_IDENTITY_ID.test(identity)) continue;
    try {
      const state = readIdentityState(stateDir, identity);
      if (state) {
        entries.push({
          identity,
          updated_at: state.updated_at,
          session: state.session ?? null,
          cursor: state.cursor ?? null,
        });
      }
    } catch {
      entries.push({ identity, updated_at: null, error: 'corrupt_identity_state' });
    }
  }
  return entries.sort((a, b) => a.identity.localeCompare(b.identity));
}

/**
 * Read path for a restarted session: what this identity left behind, where it
 * lives, and whether its charter changed since the state was written.
 */
export function resumeIdentity({ stateDir, identity, assetPath = null }) {
  assertIdentityId(identity);
  const path = identityStatePath(stateDir, identity);
  const state = readIdentityState(stateDir, identity);
  const result = {
    found: Boolean(state),
    identity,
    state_path: path,
    identity_dir: identityDir(stateDir),
    available: listIdentityStates(stateDir).map((entry) => entry.identity),
  };
  if (!state) {
    result.enroll_hint = `bun skills/factory/scripts/factory-cli.ts --project <repo> onboarding enroll --identity ${identity} --json`;
    return result;
  }
  result.state = state;
  if (assetPath) {
    const current = sha256File(assetPath);
    const recorded = state.asset?.sha256 ?? null;
    result.asset_path = resolve(assetPath);
    result.asset_changed = Boolean(recorded && current && recorded !== current);
    result.asset_sha256 = current;
  }
  return result;
}
