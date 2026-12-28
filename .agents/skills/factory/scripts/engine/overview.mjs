import { listPendingCallbacks } from './context.mjs';
import {
  DEFAULT_STALE_CALLBACK_MS,
  monitorStatePathFor,
  readMonitorState,
  reconcileRunDirs,
} from './heartbeat.mjs';
import { readJournalDiff } from './journal.mjs';
import { listProposals, readWatchCircuit } from './readonly-guard.mjs';
import { TERMINAL_KINDS } from './schema.mjs';
import { listRunStates, projectRunStateDirs } from './store.mjs';

function summarizeRun(run) {
  const history = Array.isArray(run?.history) ? run.history : [];
  const last = history[history.length - 1];
  if (typeof run?.anomaly?.message === 'string' && run.anomaly.message.trim() !== '') {
    return run.anomaly.message.trim();
  }
  if (typeof last?.summary === 'string' && last.summary.trim() !== '') {
    return last.summary.trim();
  }
  return `node=${run?.current_node ?? '-'} status=${run?.status ?? 'unknown'}`;
}

function classifyBucket(runs, anomaliesByRun, callbacksByRun) {
  const blockerAnomaly = anomaliesByRun.find((a) => a.recommended_target === 'human');
  if (blockerAnomaly) {
    return {
      owner_bucket: 'needs_you',
      recommended_target: 'human',
      stall_class: blockerAnomaly.stall_class,
      summary: blockerAnomaly.message,
    };
  }
  const waitingHuman = runs.find((r) => r.status === 'waiting_human');
  if (waitingHuman) {
    return {
      owner_bucket: 'needs_you',
      recommended_target: 'human',
      stall_class: 'human_gate_blocked',
      summary: summarizeRun(waitingHuman),
    };
  }

  const activeRuns = runs.filter((r) => !TERMINAL_KINDS.has(r.status));
  if (activeRuns.length > 0 || anomaliesByRun.length > 0 || callbacksByRun.length > 0) {
    const primaryAnomaly = anomaliesByRun[0] ?? null;
    const primaryRun = activeRuns[0] ?? runs[0];
    return {
      owner_bucket: 'waiting_coordinator',
      recommended_target: primaryAnomaly?.recommended_target ?? 'hornet',
      stall_class: primaryAnomaly?.stall_class ?? null,
      summary: primaryAnomaly ? primaryAnomaly.message : summarizeRun(primaryRun),
    };
  }

  const latest = runs[0];
  return {
    owner_bucket: 'settled',
    recommended_target: null,
    stall_class: null,
    summary: summarizeRun(latest),
  };
}

/**
 * Build a strictly read-only Outcome Threads & Needs You overview for a repo.
 */
export function buildProjectOverview({
  repo,
  stateDirs = null,
  nowMs = Date.now(),
  journalLimit = 10,
  staleCallbackMs = DEFAULT_STALE_CALLBACK_MS,
  humanGateStaleMs = null,
} = {}) {
  const dirs = stateDirs ?? projectRunStateDirs(repo, { checkRunConflicts: true });
  const runs = [];
  for (const dir of dirs) {
    for (const run of listRunStates(dir)) runs.push(run);
  }
  runs.sort((a, b) => String(b.updated_at ?? '').localeCompare(String(a.updated_at ?? '')));

  const reconcile = reconcileRunDirs(dirs, { nowMs, humanGateStaleMs });
  const callbacks = listPendingCallbacks(dirs);
  const journal = readJournalDiff(repo, { limit: journalLimit });
  const proposalList = listProposals(repo);
  const watchCircuit = readWatchCircuit(repo);
  const monitorPath = monitorStatePathFor({ repo, stateDirs: dirs });
  const monitor = readMonitorState(monitorPath);

  const anomaliesByRun = new Map();
  for (const item of reconcile.anomalous) {
    const list = anomaliesByRun.get(item.run_id) ?? [];
    list.push(item);
    anomaliesByRun.set(item.run_id, list);
  }

  const callbacksByRun = new Map();
  let staleCallbacks = 0;
  for (const cb of callbacks) {
    const createdMs = Date.parse(cb.created_at ?? '');
    if (Number.isFinite(createdMs) && nowMs - createdMs > staleCallbackMs) {
      staleCallbacks += 1;
    }
    const key = cb.run_id ?? '__unscoped__';
    const list = callbacksByRun.get(key) ?? [];
    list.push(cb);
    callbacksByRun.set(key, list);
  }

  const threadGroups = new Map();
  for (const run of runs) {
    const threadId = typeof run.task_key === 'string' && run.task_key.trim() !== '' ? run.task_key.trim() : run.run_id;
    const list = threadGroups.get(threadId) ?? [];
    list.push(run);
    threadGroups.set(threadId, list);
  }

  const threads = [];
  for (const [threadId, groupRuns] of threadGroups.entries()) {
    const threadAnomalies = [];
    const threadCallbacks = [];
    for (const r of groupRuns) {
      for (const a of anomaliesByRun.get(r.run_id) ?? []) threadAnomalies.push(a);
      for (const c of callbacksByRun.get(r.run_id) ?? []) threadCallbacks.push(c);
    }
    const latest = groupRuns[0];
    const bucket = classifyBucket(groupRuns, threadAnomalies, threadCallbacks);
    threads.push({
      thread_id: threadId,
      task_key: latest.task_key ?? null,
      workflow_id: latest.workflow_id ?? null,
      latest_run_id: latest.run_id,
      status: latest.status,
      node_id: latest.current_node ?? null,
      owner_bucket: bucket.owner_bucket,
      recommended_target: bucket.recommended_target,
      stall_class: bucket.stall_class,
      runs_count: groupRuns.length,
      active_count: groupRuns.filter((r) => !TERMINAL_KINDS.has(r.status)).length,
      anomalies_count: threadAnomalies.length,
      pending_callbacks_count: threadCallbacks.length,
      summary: bucket.summary,
      updated_at: latest.updated_at ?? latest.created_at ?? null,
    });
  }

  const pendingProposals = proposalList.proposals.filter((p) => p.status === 'pending_human_approval');
  const needsYou = [];
  for (const t of threads) {
    if (t.owner_bucket !== 'needs_you') continue;
    needsYou.push({
      kind: t.status === 'waiting_human' ? 'human_gate' : 'blocked_run',
      thread_id: t.thread_id,
      run_id: t.latest_run_id,
      workflow_id: t.workflow_id,
      node_id: t.node_id,
      stall_class: t.stall_class,
      summary: t.summary,
      updated_at: t.updated_at,
    });
  }
  for (const p of pendingProposals) {
    needsYou.push({
      kind: 'proposal_authorization',
      id: p.id,
      source: p.source,
      severity: p.severity,
      target: p.target,
      summary: `${p.title}: ${p.summary}`,
    });
  }
  if (watchCircuit.tripped) {
    needsYou.push({
      kind: 'watch_circuit_tripped',
      consecutive_failures: watchCircuit.consecutive_failures,
      last_error: watchCircuit.last_error,
      summary: watchCircuit.disabled_reason ?? 'watch circuit tripped after consecutive failures',
    });
  }

  const waitingCoordinator = threads.filter((t) => t.owner_bucket === 'waiting_coordinator');
  const settled = threads.filter((t) => t.owner_bucket === 'settled');
  const counts = {
    total_runs: runs.length,
    active_runs: runs.filter((r) => !TERMINAL_KINDS.has(r.status)).length,
    completed_runs: runs.filter((r) => r.status === 'completed').length,
    failed_runs: runs.filter((r) => r.status === 'failed').length,
    cancelled_runs: runs.filter((r) => r.status === 'cancelled').length,
    threads: threads.length,
    needs_you: needsYou.length,
    waiting_coordinator: waitingCoordinator.length,
    settled: settled.length,
    anomalies: reconcile.anomalous.length,
    pending_callbacks: callbacks.length,
    stale_callbacks: staleCallbacks,
    pending_proposals: pendingProposals.length,
    watch_circuit_tripped: watchCircuit.tripped === true,
  };

  let headline;
  if (needsYou.length > 0) {
    headline = `Needs You: ${needsYou.length} item(s) waiting for human decision or authorization`;
  } else if (waitingCoordinator.length > 0) {
    headline = `In progress: ${waitingCoordinator.length} active thread(s), 0 human blockers`;
  } else {
    headline = `All clear: no active threads (${counts.total_runs} recorded runs)`;
  }

  return {
    schema: 'factory.overview.v1',
    repo: repo ?? null,
    read_only: true,
    headline,
    counts,
    needs_you: needsYou,
    waiting_coordinator: waitingCoordinator,
    threads: [...threads.filter((t) => t.owner_bucket === 'needs_you'), ...waitingCoordinator, ...settled],
    pending_proposals: pendingProposals,
    recent_journal: journal.entries,
    watch_circuit: watchCircuit,
    monitor,
  };
}

/**
 * Render a human-friendly Markdown view of the read-only project overview.
 */
export function renderOverviewMarkdown(overview) {
  const lines = [
    `# Project Overview`,
    '',
    `**${overview.headline}**`,
    '',
    `- active runs: ${overview.counts.active_runs} / total: ${overview.counts.total_runs}`,
    `- needs you: ${overview.counts.needs_you} · waiting coordinator: ${overview.counts.waiting_coordinator} · settled: ${overview.counts.settled}`,
    `- pending callbacks: ${overview.counts.pending_callbacks} (stale: ${overview.counts.stale_callbacks}) · pending proposals: ${overview.counts.pending_proposals}`,
    `- monitor: ${overview.monitor.dormant ? `dormant (idle_ticks=${overview.monitor.idle_ticks})` : `active (idle_ticks=${overview.monitor.idle_ticks})`} · watch circuit: ${overview.watch_circuit.tripped ? 'TRIPPED' : 'ok'}`,
  ];

  lines.push('', '## Needs You');
  if (overview.needs_you.length === 0) {
    lines.push('- (none)');
  } else {
    for (const item of overview.needs_you) {
      const ref = item.thread_id ?? item.id ?? item.kind;
      lines.push(`- [${item.kind}] \`${ref}\`: ${item.summary}`);
    }
  }

  lines.push('', '## Waiting Coordinator');
  if (overview.waiting_coordinator.length === 0) {
    lines.push('- (none)');
  } else {
    for (const item of overview.waiting_coordinator) {
      lines.push(
        `- [${item.status}] \`${item.thread_id}\` (run=${item.latest_run_id}, node=${item.node_id}, target=${item.recommended_target}): ${item.summary}`,
      );
    }
  }

  lines.push('', '## Recent Journal');
  if (overview.recent_journal.length === 0) {
    lines.push('- (empty)');
  } else {
    for (const entry of overview.recent_journal) {
      lines.push(`- [${entry.timestamp}] [${entry.status}] **${entry.workflow_id}** \`${entry.run_id}\` — ${entry.summary}`);
    }
  }

  return `${lines.join('\n')}\n`;
}
