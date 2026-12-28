import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { collectReadyResults } from './collect.mjs';
import { resultPathFor } from './runtime.mjs';
import { buildContextInjection, listPendingCallbacks } from './context.mjs';
import { reconcileRuns } from './reconcile.mjs';
import { defaultStateDir, writeJsonAtomic } from './store.mjs';

export const BACKOFF_TICKS = 3;
export const MAX_ALERTS_PER_STALL = 3;
export const DORMANT_IDLE_TICKS = 5;
export const DEFAULT_STALE_CALLBACK_MS = 1_800_000;

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function escapeXml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function monitorStatePathFor({ repo = null, stateDirs = [] } = {}) {
  if (typeof repo === 'string' && repo.trim() !== '') {
    return join(dirname(defaultStateDir(repo)), 'heartbeat-monitor.json');
  }
  const first = stateDirs[0];
  if (typeof first === 'string' && first.trim() !== '') {
    const abs = resolve(first);
    if (basename(abs) === 'runs') {
      const parent = dirname(abs);
      if (basename(dirname(parent)) === 'workspaces') {
        return join(dirname(dirname(parent)), 'heartbeat-monitor.json');
      }
      return join(parent, 'heartbeat-monitor.json');
    }
    return join(abs, 'heartbeat-monitor.json');
  }
  return join(dirname(defaultStateDir(process.cwd())), 'heartbeat-monitor.json');
}

export function defaultMonitorState() {
  return {
    schema: 'factory.heartbeat_monitor.v1',
    dormant: false,
    idle_ticks: 0,
    dormant_since: null,
    woke_at: null,
    last_tick_at: null,
    total_ticks: 0,
    stalls: {},
  };
}

/**
 * Read `<repo>/.factory-state/heartbeat-monitor.json` strictly without writes.
 */
export function readMonitorState(monitorPath) {
  if (!monitorPath || !existsSync(monitorPath)) return defaultMonitorState();
  try {
    const parsed = JSON.parse(readFileSync(monitorPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return defaultMonitorState();
    return {
      ...defaultMonitorState(),
      ...parsed,
      stalls: parsed.stalls && typeof parsed.stalls === 'object' ? parsed.stalls : {},
    };
  } catch {
    return defaultMonitorState();
  }
}

export function writeMonitorStateAtomic(monitorPath, state) {
  writeJsonAtomic(monitorPath, state);
}

export function anomalyFingerprint(item) {
  if (item.kind === 'invalid_result') {
    return `invalid_result:${item.run_id}:${item.action_id}`;
  }
  if (item.kind === 'stale_callback') {
    return `stale_callback:${item.id}`;
  }
  if (item.kind === 'suspended_anomaly') {
    return `suspended_anomaly:${item.run_id}:${item.node_id ?? ''}:${item.code ?? ''}:${item.observed_at ?? ''}`;
  }
  return `${item.kind}:${item.run_id}:${item.node_id ?? ''}:${item.status ?? ''}`;
}

/**
 * Pure monitor tick evaluator enforcing:
 * - 3-tick backoff (alert on occurrence 1, 4, 7, ...)
 * - hard cap MAX_ALERTS_PER_STALL (3) per unchanged stall fingerprint
 * - DORMANT_IDLE_TICKS (5) idle ticks to auto-dormant + automatic wake when work arrives.
 */
export function evaluateMonitorTick(
  prevState,
  {
    anomalous = [],
    active = 0,
    pendingCallbacks = 0,
    collectedCount = 0,
    invalidCount = 0,
    nowIso = new Date().toISOString(),
    backoffTicks = BACKOFF_TICKS,
    maxAlerts = MAX_ALERTS_PER_STALL,
    dormantIdleTicks = DORMANT_IDLE_TICKS,
  } = {},
) {
  const prev = prevState && typeof prevState === 'object' ? { ...defaultMonitorState(), ...prevState } : defaultMonitorState();
  const isIdle =
    active === 0 &&
    pendingCallbacks === 0 &&
    collectedCount === 0 &&
    invalidCount === 0 &&
    anomalous.length === 0;

  if (isIdle) {
    const idleTicks = (prev.idle_ticks ?? 0) + 1;
    const dormant = idleTicks >= dormantIdleTicks;
    return {
      nextState: {
        ...prev,
        schema: 'factory.heartbeat_monitor.v1',
        dormant,
        idle_ticks: idleTicks,
        dormant_since: dormant ? prev.dormant_since ?? nowIso : null,
        last_tick_at: nowIso,
        total_ticks: (prev.total_ticks ?? 0) + 1,
        stalls: {},
      },
      emit: [],
      suppressed: [],
      dormant,
      woke_from_dormant: false,
    };
  }

  const wokeFromDormant = prev.dormant === true;
  const prevStalls = prev.stalls && typeof prev.stalls === 'object' ? prev.stalls : {};
  const nextStalls = {};
  const emit = [];
  const suppressed = [];

  for (const item of anomalous) {
    const fp = anomalyFingerprint(item);
    const prevEntry = prevStalls[fp] ?? null;
    const occurrences = (prevEntry?.occurrences ?? 0) + 1;
    const prevAlerts = prevEntry?.alerts_sent ?? 0;
    const dueByBackoff = occurrences === 1 || (occurrences - 1) % backoffTicks === 0;
    const shouldEmit = dueByBackoff && prevAlerts < maxAlerts;
    const alertsSent = shouldEmit ? prevAlerts + 1 : prevAlerts;

    nextStalls[fp] = {
      fingerprint: fp,
      run_id: item.run_id ?? null,
      kind: item.kind,
      stall_class: item.stall_class ?? null,
      recommended_target: item.recommended_target ?? null,
      occurrences,
      alerts_sent: alertsSent,
      first_seen_at: prevEntry?.first_seen_at ?? nowIso,
      last_seen_at: nowIso,
      last_alert_at: shouldEmit ? nowIso : prevEntry?.last_alert_at ?? null,
      capped: alertsSent >= maxAlerts && !shouldEmit,
    };

    const annotated = { ...item, alert_count: alertsSent, occurrences, fingerprint: fp };
    if (shouldEmit) emit.push(annotated);
    else suppressed.push(annotated);
  }

  return {
    nextState: {
      schema: 'factory.heartbeat_monitor.v1',
      dormant: false,
      idle_ticks: 0,
      dormant_since: null,
      woke_at: wokeFromDormant ? nowIso : prev.woke_at ?? null,
      last_tick_at: nowIso,
      total_ticks: (prev.total_ticks ?? 0) + 1,
      stalls: nextStalls,
    },
    emit,
    suppressed,
    dormant: false,
    woke_from_dormant: wokeFromDormant,
  };
}

function renderWakePacket({ reconcile, callbacks, injectionText, runDirs, repo, invalidResults = [], staleCallbacks = [] }) {
  const cliPath = resolve(import.meta.dirname, 'cli.mjs');
  const absRepo = repo ? resolve(repo) : null;

  const lines = [
    `<factory-heartbeat-wake checked="${reconcile.checked}" active="${reconcile.active}" anomalies="${reconcile.anomalous.length}" pending_callbacks="${callbacks.length}">`,
  ];

  if (reconcile.anomalous.length > 0) {
    lines.push('anomalies:');
    for (const item of reconcile.anomalous) {
      const code = item.code ? ` (${escapeXml(item.code)})` : '';
      const triage = item.stall_class ? ` [${escapeXml(item.stall_class)} -> ${escapeXml(item.recommended_target ?? 'hornet')}]` : '';
      const alertTag = Number.isInteger(item.alert_count) ? ` (alert #${item.alert_count})` : '';
      lines.push(`- [${escapeXml(item.kind)}] run=${escapeXml(item.run_id)} node=${escapeXml(item.node_id)}${code}${triage}${alertTag}: ${escapeXml(item.message)}`);
      const baseParts = [
        'node',
        shellQuote(cliPath),
        'recover',
        ...(absRepo ? ['--repo', shellQuote(absRepo)] : []),
        '--state-dir',
        shellQuote(resolve(runDirs.get(item.run_id))),
        '--run',
        shellQuote(item.run_id),
      ];
      lines.push(`  recover_hint: ${baseParts.join(' ')} --action <retry|goto|fail> [--target <node>] --reason "<reason>"`);
    }
  }

  if (staleCallbacks.length > 0) {
    lines.push('stale_callbacks (unacked past timeout):');
    for (const cb of staleCallbacks) {
      lines.push(`- id=${escapeXml(cb.id)} target=${escapeXml(cb.target ?? 'hornet')} run=${escapeXml(cb.run_id ?? '-')}`);
    }
  }

  if (invalidResults.length > 0) {
    lines.push('invalid_results (action still pending; have the worker rewrite its result file):');
    for (const item of invalidResults) {
      const path = resultPathFor(runDirs.get(item.run_id), item.run_id, item.action_id);
      lines.push(
        `- run=${escapeXml(item.run_id)} action=${escapeXml(item.action_id)}: ${escapeXml(item.message)} (rewrite ${escapeXml(path)})`,
      );
    }
  }

  if (injectionText) {
    lines.push('');
    lines.push(injectionText);
  }

  lines.push('</factory-heartbeat-wake>');
  return lines.join('\n');
}

async function postWebhook(webhookUrl, payload, timeoutMs = 3000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    return { pushed: res.ok, status: res.status, ...(res.ok ? {} : { error: `HTTP ${res.status}` }) };
  } catch (err) {
    return { pushed: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

export function reconcileRunDirs(stateDirs, { nowMs = Date.now(), runDirs = null, humanGateStaleMs = null } = {}) {
  const summary = { healthy: true, checked: 0, active: 0, anomalous: [] };
  for (const stateDir of stateDirs) {
    const result = reconcileRuns({ stateDir, nowMs, humanGateStaleMs });
    summary.checked += result.checked;
    summary.active += result.active;
    for (const item of result.anomalous) {
      summary.anomalous.push(item);
      runDirs?.set(item.run_id, stateDir);
    }
  }
  summary.healthy = summary.anomalous.length === 0;
  if (stateDirs.length > 1) summary.anomalous.sort((a, b) => a.run_id.localeCompare(b.run_id));
  return summary;
}

export async function runHeartbeat({
  stateDir,
  stateDirs = [stateDir],
  repo = null,
  nowMs = Date.now(),
  webhookUrl = null,
  maxChars = 4000,
  amgUrl = '',
  stateful = false,
  monitorPath = null,
  staleCallbackMs = DEFAULT_STALE_CALLBACK_MS,
  humanGateStaleMs = null,
} = {}) {
  const collected = [];
  const invalid = [];
  const runDirs = new Map();
  for (const dir of stateDirs) {
    const results = await collectReadyResults({ stateDir: dir, repo, amgUrl });
    for (const { run_id, action_id, outcome } of results.collected) collected.push({ run_id, action_id, outcome });
    for (const item of results.invalid) {
      invalid.push(item);
      runDirs.set(item.run_id, dir);
    }
  }
  const reconcile = reconcileRunDirs(stateDirs, { nowMs, runDirs, humanGateStaleMs });
  const callbacks = listPendingCallbacks(stateDirs);
  const staleCallbacks = callbacks.filter((c) => {
    const createdMs = Date.parse(c.created_at ?? '');
    return Number.isFinite(createdMs) && nowMs - createdMs > staleCallbackMs;
  });
  const idle =
    reconcile.active === 0 &&
    callbacks.length === 0 &&
    collected.length === 0 &&
    invalid.length === 0 &&
    reconcile.anomalous.length === 0;

  let activeAnomalies = reconcile.anomalous;
  let suppressed = [];
  let monitor = null;

  if (stateful) {
    const resolvedMonitorPath = monitorPath ?? monitorStatePathFor({ repo, stateDirs });
    const prevMonitor = readMonitorState(resolvedMonitorPath);
    const evaluated = evaluateMonitorTick(prevMonitor, {
      anomalous: reconcile.anomalous,
      active: reconcile.active,
      pendingCallbacks: callbacks.length,
      collectedCount: collected.length,
      invalidCount: invalid.length,
      nowIso: new Date(nowMs).toISOString(),
    });
    writeMonitorStateAtomic(resolvedMonitorPath, evaluated.nextState);
    activeAnomalies = evaluated.emit;
    suppressed = evaluated.suppressed;
    monitor = evaluated.nextState;
  }

  const wake = activeAnomalies.length > 0 || callbacks.length > 0 || invalid.length > 0;

  if (!wake) {
    const reason = monitor?.dormant
      ? 'dormant_idle'
      : suppressed.length > 0
        ? 'anomalies_suppressed'
        : 'healthy_noop';
    return {
      wake: false,
      reason,
      idle,
      collected,
      invalid_results: [],
      checked: reconcile.checked,
      active: reconcile.active,
      anomalous: [],
      suppressed,
      pending_callbacks: [],
      stale_callbacks: staleCallbacks.map((c) => c.id),
      monitor,
      packet: '',
      webhook_push: null,
    };
  }

  const wakeReconcile = { ...reconcile, anomalous: activeAnomalies };
  const injection = buildContextInjection({ stateDirs, repo, maxChars });
  const packet = renderWakePacket({
    reconcile: wakeReconcile,
    callbacks,
    injectionText: injection.text,
    runDirs,
    repo,
    invalidResults: invalid,
    staleCallbacks,
  });

  let webhookPush = null;
  if (typeof webhookUrl === 'string' && webhookUrl.trim() !== '') {
    webhookPush = await postWebhook(webhookUrl.trim(), {
      source: 'factory-heartbeat',
      wake: true,
      checked: reconcile.checked,
      active: reconcile.active,
      anomalies: activeAnomalies,
      pending_callbacks: callbacks,
      stale_callbacks: staleCallbacks.map((c) => c.id),
      context_packet: packet,
    });
  }

  return {
    wake: true,
    reason: activeAnomalies.length > 0
      ? 'anomaly_detected'
      : invalid.length > 0
        ? 'invalid_results'
        : 'pending_callbacks',
    idle,
    collected,
    invalid_results: invalid,
    checked: reconcile.checked,
    active: reconcile.active,
    anomalous: activeAnomalies,
    suppressed,
    pending_callbacks: callbacks.map((c) => c.id),
    stale_callbacks: staleCallbacks.map((c) => c.id),
    monitor,
    packet,
    webhook_push: webhookPush,
  };
}
