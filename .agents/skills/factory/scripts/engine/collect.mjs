import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { amgUrlFromEnv, emitToAmg } from './amg-emit.mjs';
import { loadRoutingPolicy } from './routing.mjs';
import { advanceRun } from './runner.mjs';
import { releaseRuntime, resultPathFor } from './runtime.mjs';
import { EngineError, isPlainObject, loadWorkflowGraph, sha256 } from './schema.mjs';
import { listRunStates, readRunState, withRunLock, writeRunStateAtomic } from './store.mjs';

const MAX_FINDINGS = 100;
const MAX_RESULT_BYTES = 256 * 1024;
const MAX_REJECTED_RESULTS = 10;

function alreadyReported(run, actionId, digest) {
  return (run.rejected_results ?? []).some((r) => r.action_id === actionId && r.sha256 === digest);
}

/** Remembers one rejected result on the run so the same file is not re-reported. */
function recordRejection(stateDir, runId, entry) {
  return withRunLock(stateDir, runId, () => {
    const state = readRunState(stateDir, runId);
    const entries = Array.isArray(state.rejected_results) ? state.rejected_results : [];
    const next = entries.filter((e) => !(e.action_id === entry.action_id && e.sha256 === entry.sha256));
    next.push(entry);
    state.rejected_results = next.slice(-MAX_REJECTED_RESULTS);
    writeRunStateAtomic(stateDir, state);
    return state.rejected_results;
  });
}

/** Outcomes a node accepts; the same rule dispatch tells the worker. */
export function allowedOutcomesForNode(node) {
  if (!node) return ['pass', 'fail'];
  if (node.kind === 'subagent') {
    return ['pass', ...(node.on_findings ? ['findings'] : []), ...(node.on_fail ? ['fail'] : [])];
  }
  return ['pass', ...(node.on_fail ? ['fail'] : []), ...(node.on_blocked ? ['blocked'] : [])];
}

export function loadGraphForRun(state, { repo = null, allowWorkflowDrift = false } = {}) {
  const wfRef = state.workflow_path ?? state.workflow_id;
  const loaded = loadWorkflowGraph(wfRef, { repo: state.repo ?? repo ?? process.cwd() });
  if (!allowWorkflowDrift && state.workflow_sha256 && loaded.source?.sha256 && state.workflow_sha256 !== loaded.source.sha256) {
    throw new EngineError(
      'workflow_hash_mismatch',
      `workflow "${loaded.graph.id}" changed since run "${state.run_id}" started (${state.workflow_sha256} != ${loaded.source.sha256})`,
    );
  }
  return loaded;
}

/**
 * Validates a worker result against the node contract. Returns
 * `{ outcome, data }` or throws `invalid_result` with the reason.
 */
export function parseActionResult(raw, allowedOutcomes) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new EngineError('invalid_result', `result is not valid JSON: ${err.message}`);
  }
  if (!isPlainObject(parsed)) throw new EngineError('invalid_result', 'result must be a JSON object');
  const { outcome, ...data } = parsed;
  if (typeof outcome !== 'string' || !allowedOutcomes.includes(outcome)) {
    throw new EngineError(
      'invalid_result',
      `outcome ${JSON.stringify(outcome)} is not one of ${allowedOutcomes.join(', ')}`,
    );
  }
  if (data.findings !== undefined) {
    if (!Array.isArray(data.findings)) throw new EngineError('invalid_result', 'findings must be an array');
    if (data.findings.length > MAX_FINDINGS) {
      throw new EngineError('invalid_result', `at most ${MAX_FINDINGS} findings are accepted`);
    }
    data.findings.forEach((f, i) => {
      if (!isPlainObject(f) || typeof f.issue !== 'string' || f.issue.trim() === '') {
        throw new EngineError('invalid_result', `findings[${i}] must be an object with a non-empty issue`);
      }
    });
  }
  if (outcome === 'findings' && (!Array.isArray(data.findings) || data.findings.length === 0)) {
    throw new EngineError('invalid_result', 'outcome "findings" requires a non-empty findings array');
  }
  if (outcome === 'pass' && Array.isArray(data.findings) && data.findings.length > 0) {
    throw new EngineError('invalid_result', 'outcome "pass" cannot carry findings; report outcome "findings"');
  }
  return { outcome, data };
}

/**
 * Collects the result file of one dispatched action and advances the run with
 * it. Safe to call any number of times: a result already applied, an action no
 * longer pending and a result not yet written are reported, never re-applied.
 */
export async function collectActionResult({
  stateDir,
  runId,
  actionId,
  repo = null,
  allowWorkflowDrift = false,
  amgUrl = amgUrlFromEnv(),
  by = 'factory-collect',
  // Test seam: the provider release that hands a finished action's pane back.
  release = releaseRuntime,
}) {
  if (typeof actionId !== 'string' || actionId === '') {
    throw new EngineError('invalid_flag', 'collect requires an action id');
  }
  const state = readRunState(stateDir, runId);
  const idempotencyKey = `${runId}:${actionId}`;
  if (Array.isArray(state.processed_keys) && state.processed_keys.includes(idempotencyKey)) {
    return { collected: false, reason: 'already_applied', state };
  }
  if (state.pending_action?.action_id !== actionId) {
    return { collected: false, reason: 'action_not_pending', state };
  }

  const resultPath = resultPathFor(stateDir, runId, actionId);
  if (!existsSync(resultPath)) {
    return { collected: false, reason: 'no_result', result_path: resultPath, state };
  }
  const raw = readFileSync(resultPath, 'utf8');
  if (Buffer.byteLength(raw, 'utf8') > MAX_RESULT_BYTES) {
    throw new EngineError('invalid_result', `result exceeds ${MAX_RESULT_BYTES} bytes`);
  }

  const loaded = loadGraphForRun(state, { repo, allowWorkflowDrift });
  const node = loaded.graph.nodes[state.pending_action.node_id];
  const { outcome, data } = parseActionResult(raw, allowedOutcomesForNode(node));
  const { policy } = loadRoutingPolicy({ repo: state.repo ?? repo ?? process.cwd() });
  const prevStatus = state.status;
  const res = advanceRun({
    stateDir,
    graph: loaded.graph,
    runId,
    outcome,
    data,
    idempotencyKey,
    by,
    expectedNode: state.pending_action.node_id,
    expectedRev: state.rev,
    actionId,
    routingPolicy: policy,
  });
  if (res.deduplicated) return { collected: false, reason: 'already_applied', state: res.state };
  const amgEmit = amgUrl ? await emitToAmg({ state: res.state, prevStatus, amgUrl }) : null;
  // An agent action is over: hand its pane back so a finished task stops holding
  // a Tern tab. Only a project bound to a runtime has a pane to release, and the
  // result is already applied, so a failure here never fails the collect.
  const projectRepo = state.repo ?? repo ?? null;
  const released = node?.kind === 'agent' && projectRepo !== null
    && existsSync(join(projectRepo, '.factory', 'factory.yaml'))
    ? await release({
      stateDir, runId, actionId, repo: projectRepo,
      target: typeof state.target === 'string' && state.target ? state.target : null,
    })
    : null;
  return {
    collected: true, outcome, result_path: resultPath, state: res.state,
    ...(amgEmit ? { amg_emit: amgEmit } : {}),
    ...(released !== null && released.error?.code !== 'not_found' ? { release: released } : {}),
  };
}

/**
 * Collects every waiting action whose worker has already written a result.
 * This is the heartbeat's view of task progress: it looks only at reported
 * results, never at processes. An action with no result is left to its lease
 * timeout; an invalid result stays pending and is reported once per distinct
 * result file, so an untouched bad result does not wake the scheduler on
 * every tick.
 */
export async function collectReadyResults({ stateDir, repo = null, amgUrl = '' }) {
  const collected = [];
  const invalid = [];
  for (const run of listRunStates(stateDir)) {
    if (run.status !== 'waiting_agent' && run.status !== 'waiting_subagent') continue;
    const actionId = run.pending_action?.action_id;
    if (!actionId) continue;
    const resultPath = resultPathFor(stateDir, run.run_id, actionId);
    if (!existsSync(resultPath)) continue;
    let digest = null;
    try {
      digest = sha256(readFileSync(resultPath, 'utf8'));
    } catch {
      digest = null;
    }
    if (digest && alreadyReported(run, actionId, digest)) continue;
    try {
      const res = await collectActionResult({ stateDir, runId: run.run_id, actionId, repo, amgUrl, by: 'factory-heartbeat' });
      if (res.collected) {
        collected.push({
          run_id: run.run_id, action_id: actionId, outcome: res.outcome, prev_status: run.status, state: res.state,
          ...(res.release ? { release: res.release } : {}),
        });
      }
    } catch (err) {
      const entry = {
        action_id: actionId,
        sha256: digest,
        code: err?.code ?? 'collect_failed',
        message: err instanceof Error ? err.message : String(err),
        reported_at: new Date().toISOString(),
      };
      try {
        recordRejection(stateDir, run.run_id, entry);
      } catch {
        // A busy run simply reports again next tick; the bad result is never lost.
      }
      invalid.push({ run_id: run.run_id, action_id: actionId, code: entry.code, message: entry.message });
    }
  }
  return { collected, invalid };
}
