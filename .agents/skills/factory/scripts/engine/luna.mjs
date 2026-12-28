import { spawn, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { readIdentityState, writeIdentityState } from './identity.mjs';
import { EngineError, isPlainObject } from './schema.mjs';

/**
 * Luna's routing kernel.
 *
 * It answers one question per human message: is this research, an explicit
 * implementation request, or a status query? The answer decides *what the
 * kernel is allowed to do*, and that is all it decides:
 *
 * - `research` starts exactly one in-session research dispatch through the
 *   injected effect and returns while the child is still pending. The human's
 *   turn is never blocked by the research, so a second message can be
 *   answered before the first answer lands.
 * - `status` is read-only: it reads the recorded task-owner addresses and
 *   calls no effect at all.
 * - `implementation` creates exactly one Task Owner by calling the injected
 *   transport once, then persists `{intent_id, address, created_at}` in the
 *   identity state. Any later call for the same intent — including after a
 *   restart — reuses that recorded address instead of creating another.
 *
 * The kernel has no issue and no runtime capability at all: there is no effect
 * it could call to open an issue or start a project run, in any branch.
 */

export const LUNA_INTENTS = ['research', 'implementation', 'status'];

/** ITEM ids the humans use (TACO-12, FAC-439) and free-form intent keys both fit. */
const SAFE_INTENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;

function assertIntentId(intentId) {
  if (typeof intentId !== 'string' || !SAFE_INTENT_ID.test(intentId)) {
    throw new EngineError('invalid_intent_id', `intent id must match ${SAFE_INTENT_ID.source}: ${JSON.stringify(intentId)}`);
  }
  return intentId;
}

function payloadOf(state) {
  return isPlainObject(state?.payload) ? state.payload : {};
}

/** Every Task Owner this identity ever recorded, oldest first. */
export function listTaskOwners(stateDir, identity) {
  const state = readIdentityState(resolve(stateDir), identity);
  const map = isPlainObject(payloadOf(state).task_owners) ? payloadOf(state).task_owners : {};
  return Object.values(map)
    .filter(isPlainObject)
    .map((entry) => ({
      intent_id: String(entry.intent_id),
      address: String(entry.address),
      created_at: String(entry.created_at),
    }))
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
}

function findTaskOwner(stateDir, identity, intentId) {
  return listTaskOwners(stateDir, identity).find((entry) => entry.intent_id === intentId) ?? null;
}

/**
 * Persists one address. `writeIdentityState` merges `payload` one level, so the
 * whole map is restated: a second writer would otherwise drop the first intent.
 */
function recordTaskOwner(stateDir, identity, record) {
  const dir = resolve(stateDir);
  const state = readIdentityState(dir, identity);
  const map = isPlainObject(payloadOf(state).task_owners) ? payloadOf(state).task_owners : {};
  writeIdentityState(dir, identity, { payload: { task_owners: { ...map, [record.intent_id]: record } } });
  return record;
}

/** The address a transport returned, in any of the shapes a transport may use. */
function addressOf(result) {
  if (typeof result === 'string' && result.trim() !== '') return result.trim();
  if (isPlainObject(result) && typeof result.address === 'string' && result.address.trim() !== '') {
    return result.address.trim();
  }
  return null;
}

/**
 * Route one human message.
 *
 * `effects.dispatchResearch(envelope)` starts the in-session research child; it
 * may return a promise that settles when the child is done, and the kernel
 * never awaits it. `effects.createTaskOwner(envelope)` is the Task Owner
 * transport and must resolve the address. Nothing else is consulted, so an
 * injected `createIssue` / `startRuntime` spy can only ever observe zero calls.
 */
export async function routeLunaIntent({
  intent,
  intentId,
  message = '',
  stateDir,
  identity = 'luna',
  effects = {},
}) {
  if (!LUNA_INTENTS.includes(intent)) {
    throw new EngineError('invalid_intent', `intent must be one of ${LUNA_INTENTS.join(', ')}: ${JSON.stringify(intent)}`);
  }
  const dir = resolve(stateDir);
  const id = assertIntentId(intentId);
  const text = typeof message === 'string' ? message : String(message ?? '');
  const envelope = {
    intent,
    intent_id: id,
    message: text,
    created_at: new Date().toISOString(),
  };

  if (intent === 'status') {
    return {
      intent,
      intent_id: id,
      read_only: true,
      effects_called: false,
      task_owners: listTaskOwners(dir, identity),
    };
  }

  if (intent === 'research') {
    if (typeof effects.dispatchResearch !== 'function') {
      throw new EngineError('dispatch_unavailable', 'research needs an injected in-session dispatch effect');
    }
    const started = effects.dispatchResearch(envelope);
    if (started !== null && typeof started === 'object' && typeof started.then === 'function') {
      // Deliberately not awaited: the human turn returns while the child runs.
      started.catch(() => {});
      return {
        intent,
        intent_id: id,
        pending: true,
        task_owner_created: false,
        dispatch: { started: true, awaited: false, in_session: true },
      };
    }
    const reported = isPlainObject(started) ? started : {};
    return {
      intent,
      intent_id: id,
      pending: reported.started !== false,
      task_owner_created: false,
      dispatch: { started: reported.started !== false, awaited: false, in_session: true, ...reported },
    };
  }

  const recorded = findTaskOwner(dir, identity, id);
  if (recorded) {
    return {
      intent,
      intent_id: id,
      created: false,
      reused: true,
      address: recorded.address,
      recorded_at: recorded.created_at,
      task_owner_created: false,
    };
  }
  if (typeof effects.createTaskOwner !== 'function') {
    throw new EngineError('transport_unavailable', 'implementation needs an injected Task Owner transport');
  }
  const address = addressOf(await effects.createTaskOwner(envelope));
  if (address === null) {
    throw new EngineError('task_owner_address_missing', 'the Task Owner transport returned no address; nothing was recorded');
  }
  const record = recordTaskOwner(dir, identity, { intent_id: id, address, created_at: new Date().toISOString() });
  return {
    intent,
    intent_id: id,
    created: true,
    reused: false,
    address: record.address,
    recorded_at: record.created_at,
    task_owner_created: true,
  };
}

/**
 * The CLI's research effect. Starts the injected command with the envelope on
 * stdin and returns immediately: the child is never awaited, and the parent
 * process does not keep the event loop alive for it.
 */
export function startInSessionDispatch(command, envelope, cwd) {
  let child;
  try {
    child = spawn(command, [], { cwd, stdio: ['pipe', 'ignore', 'ignore'] });
  } catch (err) {
    return { started: false, reason: `dispatch_spawn_failed: ${err.message}` };
  }
  try {
    child.stdin.end(`${JSON.stringify(envelope)}\n`);
  } catch {
    // The child may exit before reading; the dispatch is still its own problem.
  }
  child.on('error', () => {});
  child.unref();
  return child.pid === undefined
    ? { started: false, reason: 'dispatch_spawn_failed' }
    : { started: true, pid: child.pid };
}

/**
 * The CLI's Task Owner effect. Calls the injected transport exactly once, hands
 * it the envelope on stdin, and expects the address back as JSON on stdout.
 */
export function callTaskOwnerTransport(command, envelope, cwd, timeoutMs = 30_000) {
  const done = spawnSync(command, [], {
    cwd,
    input: `${JSON.stringify(envelope)}\n`,
    encoding: 'utf8',
    timeout: timeoutMs,
  });
  if (done.error) throw new EngineError('transport_failed', `Task Owner transport failed: ${done.error.message}`);
  if (done.status !== 0) {
    const tail = (done.stderr ?? '').trim().split('\n').pop() ?? '';
    throw new EngineError('transport_failed', `Task Owner transport exit ${done.status ?? 'null'}${tail ? `: ${tail}` : ''}`);
  }
  const line = (done.stdout ?? '').trim().split('\n').filter((entry) => entry.trim() !== '').pop() ?? '';
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new EngineError('transport_invalid_output', 'Task Owner transport did not print a JSON address');
  }
  return parsed;
}
