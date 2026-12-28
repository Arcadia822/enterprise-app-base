import { isPlainObject } from './schema.mjs';

/** First non-empty value wins; a set-but-empty override must not mask the next one. */
export function amgUrlFromEnv(env = process.env) {
  for (const key of ['AMG_FACTORY_WEBHOOK_URL', 'AMG_URL']) {
    const value = env[key];
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return '';
}

function truncateCodepoints(str, max) {
  const chars = Array.from(String(str ?? ''));
  return chars.length <= max ? chars.join('') : chars.slice(0, max).join('');
}

function justFinishedSubagentWithFindings(state, prevStatus) {
  if (prevStatus !== 'waiting_subagent') return false;
  const history = Array.isArray(state.history) ? state.history : [];
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const entry = history[i];
    if (entry.kind === 'gateway') continue;
    return entry.kind === 'subagent' && entry.outcome === 'findings';
  }
  return false;
}

export function buildFactoryEvent(state, prevStatus = null) {
  let type = 'factory.step_waiting';
  if (state.status === 'suspended_anomaly') {
    type = 'factory.run_anomaly';
  } else if (state.status === 'waiting_human') {
    type = 'factory.human_gate';
  } else if (state.status === 'completed' || state.status === 'failed' || state.status === 'cancelled') {
    type = 'factory.run_completed';
  } else if (justFinishedSubagentWithFindings(state, prevStatus)) {
    type = 'factory.subagent_findings';
  }

  const findingsCount = Array.isArray(state.vars?.last_findings) ? state.vars.last_findings.length : 0;
  let summary = `${state.workflow_id} @ ${state.current_node} (${state.status})`;
  if (type === 'factory.run_anomaly' && state.anomaly) {
    summary = `${state.anomaly.code}: ${state.anomaly.message}`;
  } else if (type === 'factory.human_gate' && state.pending_action?.ask) {
    summary = state.pending_action.ask;
  } else if (type === 'factory.subagent_findings') {
    summary = `${findingsCount} finding(s) returned for ${state.current_node}`;
  } else if (type === 'factory.run_completed') {
    summary = state.vars?.pr_url
      ? `${state.status}: ${state.vars.pr_url}`
      : `${state.workflow_id} ${state.status}`;
  }

  return {
    source: 'factory-engine',
    type,
    occurred_at: state.updated_at ?? new Date().toISOString(),
    data: {
      run_id: state.run_id,
      workflow_id: state.workflow_id,
      node_id: state.current_node,
      status: state.status,
      task_key: state.task_key ?? null,
      summary,
      findings_count: findingsCount,
      anomaly_code: state.anomaly?.code ?? null,
      rev: state.rev ?? 1,
      pr_url: typeof state.vars?.pr_url === 'string' ? state.vars.pr_url : null,
      head_sha: typeof state.vars?.head_sha === 'string' ? state.vars.head_sha : null,
    },
  };
}

export async function emitToAmg({
  state,
  prevStatus = null,
  amgUrl,
  mode = 'webhook',
  timeoutMs = 3000,
}) {
  if (typeof amgUrl !== 'string' || amgUrl.trim() === '') {
    return { emitted: false, skipped: true, reason: 'amg_url_unset' };
  }
  const baseUrl = amgUrl.replace(/\/+$/, '');
  const payload = buildFactoryEvent(state, prevStatus);
  const deliveryId = `factory-${state.run_id}-rev-${state.rev ?? 1}`;

  const url = mode === 'events' ? `${baseUrl}/api/v1/events` : `${baseUrl}/webhook`;
  const body =
    mode === 'events'
      ? {
          app_id: 'factory',
          type: payload.type,
          merge_key: `factory:run:${state.run_id}`,
          dedup_key: `factory:run:${state.run_id}:delivery:${deliveryId}`,
          occurred_at: payload.occurred_at,
          data: payload.data,
          summary: {
            title: truncateCodepoints(`[Factory] ${payload.type.replace(/^factory\./, '')} ${state.run_id}`, 40),
            body: truncateCodepoints(payload.data.summary, 120),
          },
          source: {
            platform: 'factory',
            verified: false,
            headers: {
              'Request-ID': deliveryId,
              'Factory-Delivery': deliveryId,
            },
          },
        }
      : payload;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Request-ID': deliveryId,
        'Factory-Delivery': deliveryId,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
    if (!res.ok) {
      return {
        emitted: false,
        status: res.status,
        event_type: payload.type,
        error: isPlainObject(parsed) ? JSON.stringify(parsed) : `HTTP ${res.status}`,
      };
    }
    return {
      emitted: true,
      status: res.status,
      event_type: payload.type,
      delivery_id: deliveryId,
      response: parsed,
    };
  } catch (err) {
    return {
      emitted: false,
      event_type: payload.type,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}
