import { TERMINAL_KINDS } from './schema.mjs';
import { isRunLockAlive, listRunStates } from './store.mjs';

function escapeXml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}
export const DEFAULT_WAIT_LEASE_MS = 1_800_000;
export const DEFAULT_HUMAN_GATE_STALE_MS = null;

const HUMAN_CODE_PATTERN = /human|approval|permission|auth|credential|token|missing_config/i;
const INFRA_CODE_PATTERN = /runtime|provider|harness|adapter|amg|transport|env|binary|cli_missing/i;

/**
 * Map a raw anomalous run condition into one of the 5 stall triage classes
 * and determine the recommended escalation target.
 */
export function classifyStall({ kind, status = null, code = null } = {}) {
  if (kind === 'crashed_mid_step') {
    return { stall_class: 'mid_step_crash', recommended_target: 'hornet' };
  }
  if (kind === 'stale_human_gate') {
    return { stall_class: 'human_gate_blocked', recommended_target: 'human' };
  }
  if (kind === 'stale_lease') {
    if (status === 'waiting_subagent') {
      return { stall_class: 'subagent_timeout', recommended_target: 'task-owner' };
    }
    if (status === 'waiting_human') {
      return { stall_class: 'human_gate_blocked', recommended_target: 'human' };
    }
    return { stall_class: 'agent_lease_expired', recommended_target: 'hornet' };
  }
  const codeText = String(code ?? '');
  if (HUMAN_CODE_PATTERN.test(codeText)) {
    return { stall_class: 'human_gate_blocked', recommended_target: 'human' };
  }
  if (INFRA_CODE_PATTERN.test(codeText)) {
    return { stall_class: 'runtime_anomaly', recommended_target: 'hornet', recommended_subagent: 'operator' };
  }
  return { stall_class: 'runtime_anomaly', recommended_target: 'hornet' };
}

export function reconcileRuns({
  stateDir,
  nowMs = Date.now(),
  defaultWaitLeaseMs = DEFAULT_WAIT_LEASE_MS,
  humanGateStaleMs = DEFAULT_HUMAN_GATE_STALE_MS,
}) {
  const runs = listRunStates(stateDir);
  const anomalous = [];
  let active = 0;

  for (const run of runs) {
    if (TERMINAL_KINDS.has(run.status)) continue;
    active += 1;

    if (run.status === 'suspended_anomaly') {
      const code = run.anomaly?.code ?? 'unknown_anomaly';
      const triage = classifyStall({ kind: 'suspended_anomaly', status: run.status, code });
      anomalous.push({
        run_id: run.run_id,
        workflow_id: run.workflow_id,
        task_key: run.task_key ?? null,
        kind: 'suspended_anomaly',
        ...triage,
        node_id: run.current_node,
        code,
        message: run.anomaly?.message ?? 'workflow suspended in anomaly state',
        observed_at: run.anomaly?.observed_at ?? run.updated_at,
        recent_history: (run.history ?? []).slice(-3),
      });
      continue;
    }

    if (run.status === 'running') {
      if (isRunLockAlive(stateDir, run.run_id)) {
        continue;
      }
      const triage = classifyStall({ kind: 'crashed_mid_step', status: run.status });
      anomalous.push({
        run_id: run.run_id,
        workflow_id: run.workflow_id,
        task_key: run.task_key ?? null,
        kind: 'crashed_mid_step',
        ...triage,
        node_id: run.current_node,
        message: 'run left in "running" state with no active step lock',
        observed_at: run.updated_at,
        recent_history: (run.history ?? []).slice(-3),
      });
      continue;
    }

    const fallbackLease =
      run.status === 'waiting_agent' || run.status === 'waiting_subagent'
        ? defaultWaitLeaseMs
        : run.status === 'waiting_human' && typeof humanGateStaleMs === 'number'
          ? humanGateStaleMs
          : undefined;
    const leaseMs = run.pending_action?.lease_timeout_ms ?? fallbackLease;
    const startedAtMs = Date.parse(run.pending_action?.started_at ?? (run.status === 'waiting_human' ? run.updated_at : '') ?? '');
    if (typeof leaseMs === 'number' && Number.isFinite(startedAtMs)) {
      const elapsedMs = nowMs - startedAtMs;
      if (elapsedMs > leaseMs) {
        const kind = run.status === 'waiting_human' ? 'stale_human_gate' : 'stale_lease';
        const triage = classifyStall({ kind, status: run.status });
        anomalous.push({
          run_id: run.run_id,
          workflow_id: run.workflow_id,
          task_key: run.task_key ?? null,
          kind,
          ...triage,
          node_id: run.current_node,
          status: run.status,
          elapsed_ms: elapsedMs,
          lease_timeout_ms: leaseMs,
          message: `waiting node "${run.current_node}" exceeded lease timeout (${elapsedMs}ms > ${leaseMs}ms)`,
          recent_history: (run.history ?? []).slice(-3),
        });
      }
    }
  }

  return {
    healthy: anomalous.length === 0,
    checked: runs.length,
    active,
    anomalous,
  };
}

export function renderTodo(state, graph) {
  const completedNodes = new Set();
  for (const item of state.history ?? []) {
    if (item.status === 'ok') completedNodes.add(item.node_id);
  }

  const lines = [];
  const taskAttr = state.task_key ? ` task="${state.task_key}"` : '';
  lines.push(`<factory-todo-progress run="${state.run_id}" workflow="${state.workflow_id}" status="${state.status}"${taskAttr}>`);

  const orderedIds = Object.keys(graph.nodes);
  for (const nodeId of orderedIds) {
    const node = graph.nodes[nodeId];
    const isCurrent = state.current_node === nodeId && !TERMINAL_KINDS.has(state.status);
    let mark = '[ ]';
    let suffix = '';
    if (isCurrent && state.status === 'suspended_anomaly') {
      mark = '[!]';
      suffix = ` <-- anomaly: ${escapeXml(state.anomaly?.code ?? 'unknown')}`;
    } else if (isCurrent) {
      mark = '[>]';
      const route = state.pending_action?.resolved_route;
      const routeTag = route ? ` (${route.runtime_provider}/${route.harness}/${route.model})` : '';
      suffix = ` <-- current${routeTag}`;
    } else if (completedNodes.has(nodeId) || (state.current_node === nodeId && TERMINAL_KINDS.has(state.status))) {
      mark = '[x]';
    }
    lines.push(`${mark} ${nodeId}: ${escapeXml(node.title)}${suffix}`);
  }

  const findingsCount = Array.isArray(state.vars?.last_findings) ? state.vars.last_findings.length : 0;
  const loopsSummary = Object.entries(state.loop_counts ?? {})
    .map(([edge, n]) => `${edge}=${n}`)
    .join(',');
  lines.push(`findings: ${findingsCount}${loopsSummary ? ` | loops: ${loopsSummary}` : ''}`);
  if (state.anomaly) {
    lines.push(`anomaly: ${escapeXml(state.anomaly.code)} - ${escapeXml(state.anomaly.message)}`);
  }
  const pendingActionId = state.pending_action?.action_id;
  const rejected = (state.rejected_results ?? []).find((r) => r.action_id === pendingActionId);
  if (rejected) {
    lines.push(`rejected_result: ${escapeXml(rejected.code)} - ${escapeXml(rejected.message)}`);
  }
  lines.push('</factory-todo-progress>');
  return lines.join('\n');
}
