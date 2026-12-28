import { listRunStates } from '../engine/store.mjs';

export function loadRunsForRsi(stateDir, { sinceMs = null } = {}) {
  const runs = listRunStates(stateDir);
  if (sinceMs === null) return runs;
  return runs.filter((run) => {
    const ts = Date.parse(run.updated_at ?? run.created_at ?? '');
    return Number.isFinite(ts) && ts >= sinceMs;
  });
}

function isFailedStep(step) {
  return (
    step.status === 'failed' ||
    step.status === 'anomaly' ||
    step.outcome === 'fail' ||
    step.outcome === 'blocked'
  );
}

export const MAX_RSI_SUGGESTIONS = 5;

export function buildRsiSuggestions(analysis, { maxSuggestions = MAX_RSI_SUGGESTIONS } = {}) {
  const suggestions = [];
  const push = (item) => {
    if (suggestions.length >= maxSuggestions) return;
    suggestions.push({
      id: `rsi-${suggestions.length + 1}`,
      requires_authorization: true,
      status: 'pending_human_approval',
      ...item,
    });
  };

  for (const a of analysis.anomalies ?? []) {
    push({
      title: `Resolve anomaly ${a.code}`,
      category: 'anomaly',
      severity: a.count >= 2 ? 'high' : 'medium',
      target: a.code,
      summary: `Investigate and fix repeated anomaly "${a.code}" (count=${a.count}, latest=${a.latest_message}).`,
      evidence: [`anomaly:${a.code}`, `count=${a.count}`],
    });
  }

  for (const f of analysis.friction_signals ?? []) {
    push({
      title: `Reduce ${f.kind} on ${f.workflow_id}`,
      category: 'friction',
      severity: 'high',
      target: f.workflow_id,
      summary: `Workflow "${f.workflow_id}" run "${f.run_id}" hit ${f.kind} (${f.detail}); tighten step instructions or acceptance gates.`,
      evidence: [`run:${f.run_id}`, f.detail],
    });
  }

  for (const w of analysis.waste_signals ?? []) {
    push({
      title: `Address ${w.kind} on ${w.target}`,
      category: 'waste',
      severity: w.kind === 'node_failures' ? 'high' : 'medium',
      target: w.target,
      summary: `Optimize ${w.target} (${w.detail}).`,
      evidence: [`target:${w.target}`, w.detail],
    });
  }

  return suggestions;
}

export function analyzeRuns(runs, { frictionLoopThreshold = 2, slowNodeMs = 300_000, maxSuggestions = MAX_RSI_SUGGESTIONS } = {}) {
  const totals = {
    runs: runs.length,
    completed: 0,
    failed: 0,
    cancelled: 0,
    active: 0,
    anomalous: 0,
    first_pass_runs: 0,
    first_pass_rate: 0,
    total_loops: 0,
  };

  const byWorkflow = Object.create(null);
  const byNode = Object.create(null);
  const byRoute = Object.create(null);
  const anomalies = Object.create(null);
  const frictionSignals = [];
  const wasteSignals = [];

  for (const run of runs) {
    const wfId = run.workflow_id ?? 'unknown';
    if (!Object.hasOwn(byWorkflow, wfId)) {
      byWorkflow[wfId] = { runs: 0, completed: 0, failed: 0, anomalous: 0, total_duration_ms: 0 };
    }
    byWorkflow[wfId].runs += 1;

    if (run.status === 'completed') {
      totals.completed += 1;
      byWorkflow[wfId].completed += 1;
    } else if (run.status === 'failed') {
      totals.failed += 1;
      byWorkflow[wfId].failed += 1;
    } else if (run.status === 'cancelled') {
      totals.cancelled += 1;
    } else if (run.status === 'suspended_anomaly') {
      totals.anomalous += 1;
      byWorkflow[wfId].anomalous += 1;
    } else {
      totals.active += 1;
    }

    const loopEntries = Object.entries(run.loop_counts ?? {});
    const runLoops = loopEntries.reduce((acc, [, n]) => acc + (typeof n === 'number' ? n : 0), 0);
    totals.total_loops += runLoops;

    const history = Array.isArray(run.history) ? run.history : [];
    const hadAnyFailureOrRework =
      runLoops > 0 ||
      history.some(
        (step) =>
          isFailedStep(step) ||
          step.kind === 'recovery' ||
          step.outcome === 'findings' ||
          step.outcome === 'rejected',
      );

    if (run.status === 'completed' && !hadAnyFailureOrRework) {
      totals.first_pass_runs += 1;
    }

    if (run.status === 'suspended_anomaly') {
      const code = run.anomaly?.code ?? 'unknown_anomaly';
      const key = `${code}@${run.current_node}`;
      if (!Object.hasOwn(anomalies, key)) {
        anomalies[key] = { code, node_id: run.current_node, count: 0, run_ids: [] };
      }
      anomalies[key].count += 1;
      anomalies[key].run_ids.push(run.run_id);
      frictionSignals.push({
        kind: 'anomaly',
        run_id: run.run_id,
        workflow_id: wfId,
        detail: `${code} at ${run.current_node}: ${run.anomaly?.message ?? ''}`,
      });
    }

    for (const [edge, count] of loopEntries) {
      if (count >= frictionLoopThreshold) {
        frictionSignals.push({
          kind: 'high_loop',
          run_id: run.run_id,
          workflow_id: wfId,
          detail: `edge ${edge} looped ${count} times`,
        });
      }
    }

    for (const step of history) {
      const durationMs = typeof step.duration_ms === 'number' ? step.duration_ms : 0;
      byWorkflow[wfId].total_duration_ms += durationMs;

      const nodeKey = `${wfId}:${step.node_id}`;
      if (!Object.hasOwn(byNode, nodeKey)) {
        byNode[nodeKey] = {
          workflow_id: wfId,
          node_id: step.node_id,
          kind: step.kind,
          count: 0,
          failures: 0,
          findings: 0,
          total_duration_ms: 0,
          avg_duration_ms: 0,
        };
      }
      const nStat = byNode[nodeKey];
      nStat.count += 1;
      nStat.total_duration_ms += durationMs;
      nStat.avg_duration_ms = Math.round(nStat.total_duration_ms / nStat.count);
      if (isFailedStep(step)) {
        nStat.failures += 1;
        frictionSignals.push({
          kind: 'step_failure',
          run_id: run.run_id,
          workflow_id: wfId,
          detail: `node ${step.node_id} (${step.kind}) outcome=${step.outcome ?? step.status}`,
        });
      }
      if (step.outcome === 'findings') nStat.findings += 1;

      if (step.kind === 'recovery') {
        frictionSignals.push({
          kind: 'recovery',
          run_id: run.run_id,
          workflow_id: wfId,
          detail: `heartbeat recovery (${step.outcome}) at ${step.node_id}: ${step.summary ?? ''}`,
        });
      }

      if (step.route) {
        const r = step.route;
        const routeKey = `${r.runtime_provider}/${r.harness}/${r.model}`;
        if (!Object.hasOwn(byRoute, routeKey)) {
          byRoute[routeKey] = {
            runtime_provider: r.runtime_provider,
            harness: r.harness,
            model: r.model,
            family: r.family ?? null,
            count: 0,
            pass: 0,
            findings: 0,
            fail: 0,
            total_duration_ms: 0,
            avg_duration_ms: 0,
          };
        }
        const rStat = byRoute[routeKey];
        rStat.count += 1;
        rStat.total_duration_ms += durationMs;
        rStat.avg_duration_ms = Math.round(rStat.total_duration_ms / rStat.count);
        if (step.outcome === 'pass' || step.outcome === 'approved') rStat.pass += 1;
        else if (step.outcome === 'findings') rStat.findings += 1;
        else if (step.outcome === 'fail' || step.outcome === 'blocked') rStat.fail += 1;
      }
    }
  }

  totals.first_pass_rate =
    totals.completed > 0 ? Number((totals.first_pass_runs / totals.completed).toFixed(3)) : 0;

  for (const nStat of Object.values(byNode)) {
    if (nStat.avg_duration_ms >= slowNodeMs || nStat.failures > 0) {
      wasteSignals.push({
        kind: nStat.failures > 0 ? 'node_failures' : 'slow_node',
        target: `${nStat.workflow_id}:${nStat.node_id}`,
        detail: `count=${nStat.count}, failures=${nStat.failures}, avg_ms=${nStat.avg_duration_ms}`,
      });
    }
  }

  for (const [routeKey, rStat] of Object.entries(byRoute)) {
    if (rStat.fail > 0 || (rStat.count >= 2 && rStat.findings / rStat.count >= 0.5)) {
      wasteSignals.push({
        kind: 'route_rework',
        target: routeKey,
        detail: `count=${rStat.count}, findings=${rStat.findings}, fail=${rStat.fail}, avg_ms=${rStat.avg_duration_ms}`,
      });
    }
  }

  const baseAnalysis = {
    totals,
    by_workflow: byWorkflow,
    by_node: byNode,
    by_route: byRoute,
    anomalies: Object.values(anomalies),
    friction_signals: frictionSignals,
    waste_signals: wasteSignals,
  };
  return {
    ...baseAnalysis,
    suggestions: buildRsiSuggestions(baseAnalysis, { maxSuggestions }),
  };
}

export function renderRsiReport(analysis, { mode = 'summary' } = {}) {
  const suggestions = Array.isArray(analysis.suggestions) ? analysis.suggestions.slice(0, MAX_RSI_SUGGESTIONS) : [];
  if (mode === 'transcript-healthcheck') {
    if (analysis.friction_signals.length === 0) {
      return { quiet: true, text: '', suggestions };
    }
    const lines = [
      `# Transcript Healthcheck (${analysis.totals.runs} runs, ${analysis.friction_signals.length} friction signals)`,
      '',
      ...analysis.friction_signals.map((s) => `- [${s.kind}] ${s.run_id} (${s.workflow_id}): ${s.detail}`),
    ];
    if (suggestions.length > 0) {
      lines.push('', '## Suggestions (requires human approval)');
      for (const s of suggestions) lines.push(`- [${s.severity}] ${s.title}: ${s.summary}`);
    }
    return { quiet: false, text: lines.join('\n'), suggestions };
  }

  if (mode === 'routine-healthcheck') {
    if (analysis.waste_signals.length === 0) {
      return { quiet: true, text: '', suggestions };
    }
    const lines = [
      `# Routine Healthcheck (${analysis.totals.runs} runs, first_pass_rate=${analysis.totals.first_pass_rate})`,
      '',
      ...analysis.waste_signals.map((s) => `- [${s.kind}] ${s.target}: ${s.detail}`),
    ];
    if (suggestions.length > 0) {
      lines.push('', '## Suggestions (requires human approval)');
      for (const s of suggestions) lines.push(`- [${s.severity}] ${s.title}: ${s.summary}`);
    }
    return { quiet: false, text: lines.join('\n'), suggestions };
  }

  const lines = [
    '# RSI Summary',
    `- runs: ${analysis.totals.runs} (completed=${analysis.totals.completed}, anomalous=${analysis.totals.anomalous}, active=${analysis.totals.active})`,
    `- first_pass_rate: ${analysis.totals.first_pass_rate}, total_loops: ${analysis.totals.total_loops}`,
    `- friction_signals: ${analysis.friction_signals.length}, waste_signals: ${analysis.waste_signals.length}`,
  ];
  if (suggestions.length > 0) {
    lines.push('', '## Suggestions (requires human approval)');
    for (const s of suggestions) lines.push(`- [${s.severity}] ${s.title}: ${s.summary}`);
  }
  return { quiet: false, text: lines.join('\n'), suggestions };
}
