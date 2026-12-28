import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { recordTerminalRunJournal } from './journal.mjs';
import { resolveNodeRoute } from './routing.mjs';
import { EngineError, isPlainObject, TERMINAL_KINDS } from './schema.mjs';
import { readRunState, stateFilePath, withRunLock, writeRunStateAtomic } from './store.mjs';
import { requireIsolatedWorkspace } from './workspace.mjs';

const MAX_SYNC_STEPS_PER_TICK = 100;
const MAX_PROCESSED_KEYS = 50;

function nowIso() {
  return new Date().toISOString();
}

function getByPath(obj, path) {
  if (typeof path !== 'string' || path === '') return undefined;
  let cur = obj;
  for (const part of path.split('.')) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

function evaluateGateway(node, state) {
  let candidate;
  if (isPlainObject(node.expr)) {
    const scope = { ...state.vars, outcome: state.last_outcome };
    const val = getByPath(scope, node.expr.field);
    switch (node.expr.op) {
      case 'eq':
        candidate = val === node.expr.value ? 'true' : 'false';
        break;
      case 'gt':
        candidate = typeof val === 'number' && val > node.expr.value ? 'true' : 'false';
        break;
      case 'lt':
        candidate = typeof val === 'number' && val < node.expr.value ? 'true' : 'false';
        break;
      case 'truthy':
        candidate = Boolean(val) ? 'true' : 'false';
        break;
      case 'falsy':
        candidate = !Boolean(val) ? 'true' : 'false';
        break;
      default:
        return { matched: null, error: `unsupported gateway op: ${node.expr.op}` };
    }
  } else {
    candidate = typeof state.last_outcome === 'string' ? state.last_outcome : '';
  }

  const branch =
    node.branches.find((br) => br.when === candidate) ??
    node.branches.find((br) => br.when === 'default');

  if (!branch) {
    return { matched: null, error: `no gateway branch matches "${candidate}"` };
  }
  return { matched: branch, error: null };
}

function makeAnomaly(state, code, message, details = undefined) {
  state.status = 'suspended_anomaly';
  state.pending_action = null;
  state.anomaly = {
    code,
    message,
    node_id: state.current_node,
    observed_at: nowIso(),
    ...(details === undefined ? {} : { details }),
  };
  state.updated_at = nowIso();
  return state;
}

function pushHistory(state, entry) {
  const seq = state.history.length + 1;
  state.history.push({ seq, ...entry });
}

/** The directory a script node would actually run in. */
export function scriptExecutionPath(node, state) {
  return node?.cwd === 'worktree' && state?.worktree ? state.worktree : state.repo;
}

function runScriptNode(nodeId, node, state) {
  const cwd = scriptExecutionPath(node, state);
  const startedAt = Date.now();
  const startedIso = new Date(startedAt).toISOString();
  const res = spawnSync('sh', ['-lc', node.cmd], {
    cwd,
    encoding: 'utf8',
    timeout: node.timeout_ms ?? 120_000,
    env: {
      ...process.env,
      FACTORY_RUN_ID: state.run_id,
      FACTORY_WORKFLOW_ID: state.workflow_id,
      FACTORY_NODE_ID: nodeId,
      FACTORY_REPO: state.repo,
      ...(state.worktree ? { FACTORY_WORKTREE: state.worktree } : {}),
      ...(state.task_key ? { FACTORY_TASK_KEY: state.task_key } : {}),
    },
  });

  const endedAt = Date.now();
  const exitCode = res.status !== null ? res.status : 1;
  const stdout = (res.stdout ?? '').trim();
  const stderr = (res.stderr ?? '').trim();

  if (res.status === 0 && res.signal === null && !res.error) {
    if (stdout.startsWith('{') || stdout.startsWith('[')) {
      try {
        state.vars[nodeId] = JSON.parse(stdout);
      } catch {
        state.vars[nodeId] = { stdout };
      }
    } else if (stdout.length > 0) {
      state.vars[nodeId] = { stdout };
    }
    state.last_outcome = 'pass';
    pushHistory(state, {
      node_id: nodeId,
      kind: 'script',
      status: 'ok',
      outcome: 'pass',
      started_at: startedIso,
      ended_at: new Date(endedAt).toISOString(),
      duration_ms: endedAt - startedAt,
    });
    return { ok: true, nextNode: node.next };
  }

  const errMsg = res.error
    ? res.error.message
    : res.signal
      ? `terminated by signal ${res.signal}`
      : stderr.slice(-400) || `exit code ${exitCode}`;
  pushHistory(state, {
    node_id: nodeId,
    kind: 'script',
    status: 'failed',
    outcome: 'fail',
    summary: errMsg,
    started_at: startedIso,
    ended_at: new Date(endedAt).toISOString(),
    duration_ms: endedAt - startedAt,
  });
  state.last_outcome = 'fail';
  if (node.on_fail) {
    return { ok: true, nextNode: node.on_fail };
  }
  return {
    ok: false,
    code: 'script_failed',
    message: `script node "${nodeId}" failed with no on_fail target: ${errMsg}`,
    details: { exitCode, signal: res.signal ?? null, stderr: stderr.slice(-400) },
  };
}

export function stepUntilWait(state, graph, options = {}) {
  let steps = 0;
  while (state.status === 'running') {
    steps += 1;
    if (steps > MAX_SYNC_STEPS_PER_TICK) {
      return makeAnomaly(
        state,
        'sync_step_limit_exceeded',
        `exceeded ${MAX_SYNC_STEPS_PER_TICK} synchronous steps in one tick at node "${state.current_node}"`,
      );
    }

    const nodeId = state.current_node;
    const node = graph.nodes[nodeId];
    if (!node) {
      return makeAnomaly(state, 'unknown_node', `node "${nodeId}" missing from workflow graph`);
    }

    if (node.kind === 'script') {
      // A graph script may write, so it must run in an isolated linked worktree
      // of the run's repo. Refused before it starts, never after.
      requireIsolatedWorkspace({
        repo: state.repo,
        worktree: scriptExecutionPath(node, state),
        purpose: `script node "${nodeId}"`,
      });
      if (options.stateDir) {
        writeRunStateAtomic(options.stateDir, state);
      }
      const res = runScriptNode(nodeId, node, state);
      if (!res.ok) {
        return makeAnomaly(state, res.code, res.message, res.details);
      }
      state.current_node = res.nextNode;
      state.updated_at = nowIso();
      continue;
    }

    if (node.kind === 'gateway') {
      const startedIso = nowIso();
      const { matched, error } = evaluateGateway(node, state);
      if (!matched) {
        pushHistory(state, {
          node_id: nodeId,
          kind: 'gateway',
          status: 'anomaly',
          summary: error,
          started_at: startedIso,
          ended_at: startedIso,
          duration_ms: 0,
        });
        return makeAnomaly(state, 'undefined_transition', `gateway "${nodeId}": ${error}`);
      }
      const isLoopEdge = matched.max_visits !== undefined || state.history.some((h) => h.node_id === matched.target);
      const edgeKey = `${nodeId}->${matched.target}`;
      const visits = (state.loop_counts[edgeKey] ?? 0) + 1;
      if (isLoopEdge) {
        state.loop_counts[edgeKey] = visits;
      }
      if (matched.max_visits !== undefined && visits > matched.max_visits) {
        pushHistory(state, {
          node_id: nodeId,
          kind: 'gateway',
          status: 'anomaly',
          summary: `loop limit ${matched.max_visits} exceeded on ${edgeKey}`,
          started_at: startedIso,
          ended_at: startedIso,
          duration_ms: 0,
        });
        return makeAnomaly(
          state,
          'loop_limit_exceeded',
          `gateway "${nodeId}" exceeded max_visits (${matched.max_visits}) to "${matched.target}"`,
          { edgeKey, visits, max_visits: matched.max_visits },
        );
      }
      pushHistory(state, {
        node_id: nodeId,
        kind: 'gateway',
        status: 'ok',
        outcome: matched.when,
        summary: `routed -> ${matched.target}`,
        started_at: startedIso,
        ended_at: startedIso,
        duration_ms: 0,
      });
      state.current_node = matched.target;
      state.updated_at = nowIso();
      continue;
    }

    if (node.kind === 'agent' || node.kind === 'subagent') {
      const route = resolveNodeRoute(options.routingPolicy, {
        workflowId: graph.id,
        nodeId,
        node,
        vars: state.vars,
      });
      state.status = node.kind === 'agent' ? 'waiting_agent' : 'waiting_subagent';
      state.pending_action = {
        action_id: `${nodeId}:${state.rev}`,
        node_id: nodeId,
        kind: node.kind,
        title: node.title,
        ...(node.subagent ? { subagent: node.subagent } : {}),
        ...(node.strategy ? { strategy: node.strategy } : {}),
        prompt: node.prompt,
        resolved_route: route,
        started_at: nowIso(),
        ...(node.lease_timeout_ms ? { lease_timeout_ms: node.lease_timeout_ms } : {}),
      };
      state.updated_at = nowIso();
      return state;
    }

    if (node.kind === 'human_gate') {
      state.status = 'waiting_human';
      state.pending_action = {
        action_id: `${nodeId}:${state.rev}`,
        node_id: nodeId,
        kind: 'human_gate',
        title: node.title,
        ask: node.ask,
        options: [...node.options],
        started_at: nowIso(),
        ...(node.lease_timeout_ms ? { lease_timeout_ms: node.lease_timeout_ms } : {}),
      };
      state.updated_at = nowIso();
      return state;
    }

    if (node.kind === 'end') {
      const ts = nowIso();
      state.status = node.terminal;
      state.pending_action = null;
      pushHistory(state, {
        node_id: nodeId,
        kind: 'end',
        status: node.terminal,
        outcome: node.terminal,
        started_at: ts,
        ended_at: ts,
        duration_ms: 0,
      });
      state.updated_at = ts;
      return state;
    }

    return makeAnomaly(state, 'unsupported_node_kind', `unknown node kind "${node.kind}"`);
  }
  return state;
}

export function startRun({
  graph,
  source,
  repo,
  worktree = null,
  taskKey = null,
  taskTitle = null,
  instance = null,
  target = null,
  targetRepo = null,
  targetWorktree = null,
  runId,
  stateDir,
  routingPolicy = null,
  initialVars = {},
}) {
  const absRepo = resolve(repo);
  const absWorktree = worktree ? resolve(worktree) : null;
  const targetPath = stateFilePath(stateDir, runId);
  if (existsSync(targetPath)) {
    throw new EngineError('run_id_conflict', `run "${runId}" already exists at ${targetPath}`);
  }

  return withRunLock(stateDir, runId, () => {
    if (existsSync(targetPath)) {
      throw new EngineError('run_id_conflict', `run "${runId}" already exists at ${targetPath}`);
    }
    const ts = nowIso();
    const state = {
      run_id: runId,
      workflow_id: graph.id,
      workflow_version: graph.version,
      workflow_sha256: source?.sha256 ?? null,
      workflow_layer: source?.layer ?? null,
      workflow_path: source?.path ?? null,
      repo: absRepo,
      worktree: absWorktree,
      task_key: taskKey,
      task_title: taskTitle,
      instance,
      target,
      target_repo: targetRepo,
      target_worktree: targetWorktree,
      status: 'running',
      current_node: graph.start,
      pending_action: null,
      loop_counts: {},
      vars: isPlainObject(initialVars) ? { ...initialVars } : {},
      last_outcome: null,
      anomaly: null,
      history: [],
      processed_keys: [],
      rev: 1,
      created_at: ts,
      updated_at: ts,
    };
    stepUntilWait(state, graph, { routingPolicy, stateDir });
    writeRunStateAtomic(stateDir, state);
    recordTerminalRunJournal(stateDir, state);
    return state;
  });
}

export function advanceRun({
  stateDir,
  graph,
  runId,
  outcome,
  data = null,
  summary = null,
  option = null,
  idempotencyKey = null,
  by = null,
  expectedNode = null,
  expectedRev = null,
  actionId = null,
  routingPolicy = null,
}) {
  return withRunLock(stateDir, runId, () => {
    const state = readRunState(stateDir, runId);

    if (idempotencyKey && Array.isArray(state.processed_keys) && state.processed_keys.includes(idempotencyKey)) {
      return { state, deduplicated: true };
    }

    if (TERMINAL_KINDS.has(state.status) || state.status === 'suspended_anomaly' || state.status === 'running') {
      throw new EngineError(
        'invalid_run_state',
        `cannot advance run "${runId}" from status "${state.status}" (use recover for suspended_anomaly)`,
      );
    }

    if (expectedNode && state.current_node !== expectedNode) {
      throw new EngineError(
        'stale_callback',
        `expected node "${expectedNode}", but run "${runId}" is at "${state.current_node}"`,
      );
    }
    if (typeof expectedRev === 'number' && Number.isFinite(expectedRev) && state.rev !== expectedRev) {
      throw new EngineError(
        'stale_callback',
        `expected rev ${expectedRev}, but run "${runId}" is at rev ${state.rev}`,
      );
    }
    if (actionId && state.pending_action?.action_id !== actionId) {
      throw new EngineError(
        'stale_callback',
        `expected action_id "${actionId}", but pending action is "${state.pending_action?.action_id ?? 'none'}"`,
      );
    }

    const nodeId = state.current_node;
    const node = graph.nodes[nodeId];
    if (!node) {
      makeAnomaly(state, 'unknown_node', `node "${nodeId}" missing from graph during advance`);
      state.rev += 1;
      writeRunStateAtomic(stateDir, state);
      return { state, deduplicated: false };
    }

    const startedIso = state.pending_action?.started_at ?? nowIso();
    const endedIso = nowIso();
    const durationMs = Math.max(0, Date.parse(endedIso) - Date.parse(startedIso) || 0);
    const route = state.pending_action?.resolved_route ?? null;

    let nextNode = null;
    if (node.kind === 'agent') {
      if (outcome === 'pass') nextNode = node.next;
      else if (outcome === 'fail' && node.on_fail) nextNode = node.on_fail;
      else if (outcome === 'blocked' && node.on_blocked) nextNode = node.on_blocked;
    } else if (node.kind === 'subagent') {
      if (outcome === 'pass') nextNode = node.next;
      else if (outcome === 'findings') nextNode = node.on_findings ?? node.next;
      else if (outcome === 'fail' && node.on_fail) nextNode = node.on_fail;
    } else if (node.kind === 'human_gate') {
      if (option && isPlainObject(node.next_by_option) && node.next_by_option[option]) {
        nextNode = node.next_by_option[option];
      } else if (outcome === 'approved' || outcome === 'pass') {
        nextNode = node.next;
      } else if ((outcome === 'rejected' || outcome === 'fail') && node.on_reject) {
        nextNode = node.on_reject;
      }
    }

    if (isPlainObject(data)) {
      state.vars[nodeId] = data;
      if (typeof data.model_family === 'string' && node.kind === 'agent') {
        state.vars.implementer_family = data.model_family;
      }
      if (Array.isArray(data.findings)) {
        state.vars.last_findings = data.findings;
      }
      if (typeof data.pr_url === 'string') state.vars.pr_url = data.pr_url;
      if (typeof data.head_sha === 'string') state.vars.head_sha = data.head_sha;
    }

    state.last_outcome = outcome;
    if (idempotencyKey) {
      state.processed_keys = [...(state.processed_keys ?? []), idempotencyKey].slice(-MAX_PROCESSED_KEYS);
    }

    if (!nextNode) {
      pushHistory(state, {
        node_id: nodeId,
        kind: node.kind,
        status: 'anomaly',
        outcome,
        ...(option ? { option } : {}),
        ...(by ? { by } : {}),
        ...(route ? { route } : {}),
        summary: `no transition for outcome="${outcome}"${option ? ` option="${option}"` : ''}`,
        started_at: startedIso,
        ended_at: endedIso,
        duration_ms: durationMs,
      });
      makeAnomaly(
        state,
        'undefined_transition',
        `node "${nodeId}" (${node.kind}) has no transition for outcome="${outcome}"${option ? ` option="${option}"` : ''}`,
        { outcome, option, data },
      );
      state.rev += 1;
      writeRunStateAtomic(stateDir, state);
      return { state, deduplicated: false };
    }

    const stepSummary =
      typeof summary === 'string' && summary.trim() !== ''
        ? summary
        : isPlainObject(data) && typeof data.summary === 'string' && data.summary.trim() !== ''
          ? data.summary
          : null;

    pushHistory(state, {
      node_id: nodeId,
      kind: node.kind,
      status: 'ok',
      outcome,
      ...(stepSummary ? { summary: stepSummary } : {}),
      ...(option ? { option } : {}),
      ...(by ? { by } : {}),
      ...(route ? { route } : {}),
      started_at: startedIso,
      ended_at: endedIso,
      duration_ms: durationMs,
    });

    state.pending_action = null;
    state.status = 'running';
    state.current_node = nextNode;
    state.rev += 1;
    state.updated_at = endedIso;

    stepUntilWait(state, graph, { routingPolicy, stateDir });
    writeRunStateAtomic(stateDir, state);
    recordTerminalRunJournal(stateDir, state, { summary: stepSummary });
    return { state, deduplicated: false };
  });
}

export function recoverRun({
  stateDir,
  graph,
  runId,
  action,
  targetNode = null,
  reason,
  patchVars = null,
  routingPolicy = null,
}) {
  if (typeof reason !== 'string' || reason.trim() === '') {
    throw new EngineError('recovery_reason_required', 'recover requires a non-empty reason');
  }
  return withRunLock(stateDir, runId, () => {
    const state = readRunState(stateDir, runId);
    if (TERMINAL_KINDS.has(state.status)) {
      throw new EngineError('invalid_run_state', `cannot recover terminal run "${runId}" (${state.status})`);
    }
    const ts = nowIso();
    if (isPlainObject(patchVars)) {
      Object.assign(state.vars, patchVars);
    }

    if (action === 'fail' || action === 'cancel') {
      state.status = action === 'fail' ? 'failed' : 'cancelled';
      state.pending_action = null;
      state.anomaly = null;
      pushHistory(state, {
        node_id: state.current_node,
        kind: 'recovery',
        status: state.status,
        outcome: action,
        summary: reason,
        started_at: ts,
        ended_at: ts,
        duration_ms: 0,
      });
      state.rev += 1;
      state.updated_at = ts;
      writeRunStateAtomic(stateDir, state);
      recordTerminalRunJournal(stateDir, state);
      return state;
    }

    if (action === 'goto') {
      if (!targetNode || !graph.nodes[targetNode]) {
        throw new EngineError('invalid_recovery_target', `target node "${targetNode}" not found in graph`);
      }
      state.current_node = targetNode;
    } else if (action !== 'retry') {
      throw new EngineError('invalid_recovery_action', `unsupported recovery action "${action}"`);
    }

    state.anomaly = null;
    state.pending_action = null;
    state.status = 'running';
    pushHistory(state, {
      node_id: state.current_node,
      kind: 'recovery',
      status: 'ok',
      outcome: action,
      summary: reason,
      started_at: ts,
      ended_at: ts,
      duration_ms: 0,
    });
    state.rev += 1;
    state.updated_at = ts;

    stepUntilWait(state, graph, { routingPolicy, stateDir });
    writeRunStateAtomic(stateDir, state);
    recordTerminalRunJournal(stateDir, state);
    return state;
  });
}
