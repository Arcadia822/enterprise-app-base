#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { existsSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';

const MAX_TITLE_CODEPOINTS = 40;
const MAX_BODY_CODEPOINTS = 120;
const ALLOWED_TYPES = new Set([
  'factory.step_waiting',
  'factory.subagent_findings',
  'factory.run_anomaly',
  'factory.human_gate',
  'factory.run_completed',
]);

const CREDENTIAL_MARKERS = [
  'signature',
  'secret',
  'token',
  'authorization',
  'cookie',
  'credential',
  'api-key',
  'apikey',
  'bearer',
];

function truncateCodepoints(str, max) {
  const chars = Array.from(String(str ?? ''));
  return chars.length <= max ? chars.join('') : chars.slice(0, max).join('');
}

function safeHeaders(headers) {
  if (!headers || typeof headers !== 'object') return undefined;
  const out = {};
  let hasAny = false;
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (CREDENTIAL_MARKERS.some((marker) => lower.includes(marker))) continue;
    out[k] = String(v);
    hasAny = true;
  }
  return hasAny ? out : undefined;
}

function headerValue(headers, name) {
  if (!headers || typeof headers !== 'object') return null;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target && typeof v === 'string' && v.trim() !== '') {
      return v.trim();
    }
  }
  return null;
}

function parseInbound(body) {
  let payload = body;
  if (typeof body === 'string') {
    payload = JSON.parse(body);
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return null;
  }
  if (payload.source !== 'factory-engine') return null;
  if (typeof payload.type !== 'string' || !ALLOWED_TYPES.has(payload.type)) return null;
  if (!payload.data || typeof payload.data !== 'object' || typeof payload.data.run_id !== 'string' || payload.data.run_id === '') {
    return null;
  }
  return payload;
}

function recognizeEvent(headers, body) {
  let payload;
  try {
    payload = parseInbound(body);
  } catch {
    return null;
  }
  if (!payload) return null;

  const now = new Date().toISOString();
  return {
    app_id: 'factory',
    type: payload.type,
    occurred_at: typeof payload.occurred_at === 'string' ? payload.occurred_at : now,
    received_at: now,
    data: payload.data,
    source: {
      platform: 'factory',
      verified: false,
      headers: safeHeaders(headers),
    },
  };
}

function normalizeEvent(event) {
  const data = event?.data;
  if (!data || typeof data !== 'object' || typeof data.run_id !== 'string' || data.run_id === '') {
    throw new Error('factory event missing data.run_id');
  }
  if (typeof event.type !== 'string' || !ALLOWED_TYPES.has(event.type)) {
    throw new Error(`unsupported factory event type: ${String(event.type)}`);
  }

  const deliveryId =
    headerValue(event.source?.headers, 'Factory-Delivery') ??
    headerValue(event.source?.headers, 'Request-ID');

  const shortType = event.type.replace(/^factory\./, '');
  const taskTag = data.task_key ? `${data.task_key} ` : '';
  const rawTitle = `[Factory] ${taskTag}${shortType} ${data.run_id}`;
  const rawBody =
    (typeof data.summary === 'string' && data.summary.trim() !== '' ? data.summary.trim() : null) ??
    `${data.workflow_id ?? 'workflow'} @ ${data.node_id ?? 'unknown'} (${data.status ?? 'unknown'})`;

  return {
    ...event,
    app_id: 'factory',
    merge_key: `factory:run:${data.run_id}`,
    dedup_key: deliveryId
      ? `factory:run:${data.run_id}:delivery:${deliveryId}`
      : typeof event.dedup_key === 'string'
        ? event.dedup_key
        : '',
    summary: {
      title: truncateCodepoints(rawTitle, MAX_TITLE_CODEPOINTS),
      body: truncateCodepoints(rawBody, MAX_BODY_CODEPOINTS),
    },
  };
}

const manifestPath = join(import.meta.dirname, 'plugin.json');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

// ---------------------------------------------------------------------------
// App tools. The Factory engine stays the only owner of run state; the App is
// the AMG-facing surface that reads it, acknowledges callbacks and binds the
// caller session to Factory events so delivery uses AMG's own context
// injection instead of appended messages.
// ---------------------------------------------------------------------------

const ENGINE_DIR = resolve(
  process.env.FACTORY_ENGINE_DIR && process.env.FACTORY_ENGINE_DIR.trim() !== ''
    ? process.env.FACTORY_ENGINE_DIR.trim()
    : join(import.meta.dirname, '..', '..', 'scripts', 'engine'),
);

let enginePromise = null;
function loadEngine() {
  if (!enginePromise) {
    const mod = (name) => import(pathToFileURL(join(ENGINE_DIR, name)).href);
    enginePromise = Promise.all([
      mod('context.mjs'),
      mod('heartbeat.mjs'),
      mod('store.mjs'),
      mod('reconcile.mjs'),
      mod('collect.mjs'),
      mod('amg-emit.mjs'),
      mod('overview.mjs'),
    ]).then(([context, heartbeat, store, reconcile, collect, amgEmit, overview]) => ({
      context,
      heartbeat,
      store,
      reconcile,
      collect,
      amgEmit,
      overview,
    }));
    enginePromise.catch(() => {
      enginePromise = null;
    });
  }
  return enginePromise;
}

class ToolError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const REPO_PROP = {
  type: 'string',
  description: 'Absolute path of the repository whose Factory run state should be used',
};
const RUN_ID_PROP = { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$' };

export const TOOLS = [
  {
    app: 'factory',
    name: 'factory_progress',
    description:
      'Render Factory run progress and pending callbacks for a repository. Returns the text block plus injected_callback_ids (exactly what the text shows) and omitted_callback_ids (cut by the budget, still pending).',
    input_schema: {
      type: 'object',
      additionalProperties: false,
      required: ['repo'],
      properties: {
        repo: REPO_PROP,
        run_id: { ...RUN_ID_PROP, description: 'Limit to one run; omit for every active run' },
        max_chars: { type: 'integer', minimum: 200, maximum: 8000, description: 'Text budget, default 4000' },
      },
    },
  },
  {
    app: 'factory',
    name: 'factory_ack',
    description:
      'Acknowledge Factory callbacks the caller has handled. Pass only ids from injected_callback_ids of the progress the caller actually read; omitted callbacks must stay pending.',
    input_schema: {
      type: 'object',
      additionalProperties: false,
      required: ['repo', 'event_ids'],
      properties: {
        repo: REPO_PROP,
        event_ids: {
          type: 'array',
          minItems: 1,
          maxItems: 50,
          uniqueItems: true,
          items: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$' },
        },
      },
    },
  },
  {
    app: 'factory',
    name: 'factory_watch',
    description:
      'Subscribe the calling session to Factory workflow events (in-session, notifications on), so run transitions and findings reach it through AMG context injection. Optionally narrow by run_id, task_key or event types.',
    input_schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        run_id: RUN_ID_PROP,
        task_key: { type: 'string', minLength: 1, maxLength: 80 },
        types: {
          type: 'array',
          minItems: 1,
          uniqueItems: true,
          items: { type: 'string', enum: [...ALLOWED_TYPES] },
        },
      },
    },
  },
  {
    app: 'factory',
    name: 'factory_heartbeat_repos',
    description:
      'List, add or remove the repositories the background Factory heartbeat reconciles. The list lives in the App state; with no call arguments it only lists.',
    input_schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        add: { type: 'array', maxItems: 20, uniqueItems: true, items: REPO_PROP },
        remove: { type: 'array', maxItems: 20, uniqueItems: true, items: { type: 'string' } },
      },
    },
  },
  {
    app: 'factory',
    name: 'factory_heartbeat',
    description:
      'Run the deterministic Factory heartbeat for a repository: reconcile run leases and pending callbacks without a model. wake=false means everything is healthy and nothing needs attention.',
    input_schema: {
      type: 'object',
      additionalProperties: false,
      required: ['repo'],
      properties: { repo: REPO_PROP },
    },
  },
  {
    app: 'factory',
    name: 'factory_overview',
    description:
      'Read-only project Outcome Threads and Needs You projection (runs, pending proposals, watch circuit, monitor state, recent delivery journal) without mutating state.',
    input_schema: {
      type: 'object',
      additionalProperties: false,
      required: ['repo'],
      properties: { repo: REPO_PROP },
    },
  },
];

function requireRepo(input) {
  const repo = input?.repo;
  if (typeof repo !== 'string' || repo.trim() === '' || !isAbsolute(repo)) {
    throw new ToolError('invalid_input', 'repo must be an absolute path');
  }
  const dir = resolve(repo);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new ToolError('repo_not_found', `repository directory does not exist: ${dir}`);
  }
  return dir;
}

async function toolProgress(input) {
  const repo = requireRepo(input);
  const { context, store } = await loadEngine();
  const maxChars = Number.isInteger(input.max_chars) ? input.max_chars : 4000;
  const runId = typeof input.run_id === 'string' ? input.run_id : null;
  const stateDir = runId === null ? undefined : store.projectRunStateDir(repo, runId);
  const stateDirs = store.projectRunStateDirs(repo, { checkRunConflicts: runId === null });
  const res = context.buildContextInjection({ stateDir, stateDirs, repo, runId, maxChars });
  return {
    text: res.text,
    runs_included: res.runs_included,
    injected_callback_ids: res.injected_callback_ids,
    omitted_callback_ids: res.omitted_callback_ids,
    chars: res.chars,
  };
}

async function toolAck(input) {
  const repo = requireRepo(input);
  const ids = input.event_ids;
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new ToolError('invalid_input', 'event_ids must be a non-empty array');
  }
  const { context, store } = await loadEngine();
  const stateDirs = store.projectRunStateDirs(repo, { checkRunConflicts: false });
  // Locate receipts before acknowledging anything; an ID in both queues
  // cannot be resolved by the caller's existing event_ids input.
  const locations = ids.map((id) => context.callbackStateDir(stateDirs, id));
  const acked = [];
  const alreadyAcked = [];
  const missing = [];
  for (const [index, id] of ids.entries()) {
    const stateDir = locations[index];
    if (!stateDir) {
      missing.push(id);
      continue;
    }
    try {
      const res = context.ackCallback(stateDir, id);
      (res.already_acked ? alreadyAcked : acked).push(id);
    } catch (err) {
      if (err && err.code === 'callback_not_found') {
        missing.push(id);
        continue;
      }
      throw err;
    }
  }
  return { acked, already_acked: alreadyAcked, missing };
}

export function buildWatchSubscription(input = {}) {
  const filters = [];
  if (typeof input.run_id === 'string') {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(input.run_id)) {
      throw new ToolError('invalid_input', 'run_id is not a valid run id');
    }
    filters.push({ path: 'data.run_id', op: 'eq', value: input.run_id });
  }
  if (typeof input.task_key === 'string' && input.task_key !== '') {
    filters.push({ path: 'data.task_key', op: 'eq', value: input.task_key });
  }
  if (Array.isArray(input.types) && input.types.length > 0) {
    for (const t of input.types) {
      if (!ALLOWED_TYPES.has(t)) throw new ToolError('invalid_input', `unknown factory event type: ${t}`);
    }
    filters.push({ path: 'type', op: 'in', value: [...new Set(input.types)] });
  }
  return { mode: 'in-session', app: 'factory', filters, 'enable-notify': true };
}

async function toolWatch(input, call) {
  const subscription = buildWatchSubscription(input);
  if (typeof call.scope_id !== 'string' || call.scope_id === '') {
    throw new ToolError('scope_missing', 'factory_watch needs a host-bound tool scope');
  }
  const created = await hostRequest('ctx.subscribe', {
    scope_id: call.scope_id,
    app_id: 'factory',
    input: subscription,
  });
  return { subscription_id: created?.id ?? null, filters: subscription.filters, mode: subscription.mode };
}

async function toolHeartbeat(input) {
  const repo = requireRepo(input);
  const { heartbeat, store } = await loadEngine();
  const res = await heartbeat.runHeartbeat({ stateDirs: store.projectRunStateDirs(repo), repo, amgUrl: '' });
  return {
    wake: res.wake,
    reason: res.reason,
    checked: res.checked,
    active: res.active,
    anomalous: res.anomalous,
    pending_callbacks: res.pending_callbacks,
    packet: res.packet,
  };
}

async function toolOverview(input) {
  const repo = requireRepo(input);
  const { overview } = await loadEngine();
  return overview.buildProjectOverview({ repo });
}

const TOOL_HANDLERS = {
  factory_progress: toolProgress,
  factory_ack: toolAck,
  factory_watch: toolWatch,
  factory_heartbeat: toolHeartbeat,
  factory_heartbeat_repos: toolHeartbeatRepos,
  factory_overview: toolOverview,
};

async function callTool(params) {
  if (params?.app_id !== 'factory') {
    throw new ToolError('unknown_app', `factory plugin does not own app ${String(params?.app_id)}`);
  }
  const handler = TOOL_HANDLERS[params?.name];
  if (!handler) throw new ToolError('unknown_tool', `unknown factory tool ${String(params?.name)}`);
  const input = params.input && typeof params.input === 'object' && !Array.isArray(params.input) ? params.input : {};
  return handler(input, params);
}

// ---------------------------------------------------------------------------
// Background heartbeat. On activation the App registers one interval schedule
// under a stable operation id (the gateway converges a re-registration on the
// same schedule, so restarts never pile up schedules). Each fire runs the
// zero-model reconcile over the configured repositories and publishes
// factory.run_anomaly only for runs that need attention. A healthy fire
// publishes nothing and wakes nobody.
// ---------------------------------------------------------------------------

const HEARTBEAT_PAYLOAD_KIND = 'factory.heartbeat';
const MIN_HEARTBEAT_MS = 60_000;
const backgroundScopes = new Map(); // app_id -> scope_id

export function parseInterval(raw) {
  const text = typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : '5m';
  const match = /^(\d+)(s|m|h)$/.exec(text);
  if (!match) throw new Error(`invalid FACTORY_HEARTBEAT_INTERVAL "${text}"; use forms like 5m or 1h`);
  const ms = Number(match[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[match[2]];
  if (ms < MIN_HEARTBEAT_MS) throw new Error(`FACTORY_HEARTBEAT_INTERVAL "${text}" is below the 1m minimum`);
  return { text, ms };
}

const HEARTBEAT_DOC = 'heartbeat';
const MAX_HEARTBEAT_REPOS = 50;

export function normalizeRepoList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const p of list) {
    if (typeof p === 'string' && isAbsolute(p) && !out.includes(resolve(p))) out.push(resolve(p));
  }
  return out;
}

async function readHeartbeatRepos(scopeId) {
  const doc = await hostRequest('ctx.state.read', { scope_id: scopeId, app_id: 'factory', input: { doc: HEARTBEAT_DOC } });
  return { revision: String(doc?.revision ?? '0'), repos: normalizeRepoList(doc?.payload?.repos) };
}

async function toolHeartbeatRepos(input, call) {
  if (typeof call.scope_id !== 'string' || call.scope_id === '') {
    throw new ToolError('scope_missing', 'factory_heartbeat_repos needs a host-bound tool scope');
  }
  const add = Array.isArray(input.add) ? input.add.map((repo) => requireRepo({ repo })) : [];
  const remove = Array.isArray(input.remove) ? input.remove.map((p) => resolve(String(p))) : [];
  // Compare-and-set: a concurrent writer makes the commit fail, so retry on a fresh read.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const current = await readHeartbeatRepos(call.scope_id);
    if (add.length === 0 && remove.length === 0) return { repos: current.repos, changed: false };
    const next = current.repos.filter((r) => !remove.includes(r));
    for (const r of add) if (!next.includes(r)) next.push(r);
    if (next.length > MAX_HEARTBEAT_REPOS) {
      throw new ToolError('too_many_repos', `heartbeat watches at most ${MAX_HEARTBEAT_REPOS} repositories`);
    }
    if (next.length === current.repos.length && next.every((r, i) => r === current.repos[i])) {
      return { repos: next, changed: false };
    }
    try {
      await hostRequest('ctx.state.commit', {
        scope_id: call.scope_id,
        app_id: 'factory',
        input: { doc: HEARTBEAT_DOC, expected: current.revision, payload: { repos: next } },
      });
      return { repos: next, changed: true };
    } catch (err) {
      if (attempt === 2 || !/conflict/i.test(err.message)) throw err;
    }
  }
  throw new ToolError('state_conflict', 'heartbeat repository list kept changing; retry');
}

export function buildHeartbeatScheduleRequest(interval) {
  // pkg/model.ScheduleRequest has no json tags: field names are Go names and
  // Every is a time.Duration in nanoseconds.
  return {
    Kind: 'interval',
    Every: interval.ms * 1_000_000,
    Payload: { kind: HEARTBEAT_PAYLOAD_KIND },
    OperationID: `factory.heartbeat.every-${interval.text}`,
  };
}

function log(message) {
  process.stderr.write(`[factory-plugin] ${message}\n`);
}

async function ensureHeartbeatSchedule(appId, scopeId) {
  let interval;
  try {
    interval = parseInterval(process.env.FACTORY_HEARTBEAT_INTERVAL);
  } catch (err) {
    log(`heartbeat disabled: ${err.message}`);
    return;
  }
  try {
    const receipt = await hostRequest('ctx.schedule', {
      scope_id: scopeId,
      app_id: appId,
      input: buildHeartbeatScheduleRequest(interval),
    });
    log(`heartbeat every ${interval.text}, schedule ${receipt?.ID ?? 'unknown'}`);
  } catch (err) {
    log(`heartbeat schedule registration failed: ${err.message}`);
  }
}

export function anomalyEvent(anomaly, repo, dueAt, { alertCount = 1 } = {}) {
  const marker = anomaly.observed_at ?? anomaly.code ?? anomaly.kind;
  const status = anomaly.kind === 'suspended_anomaly' ? 'suspended_anomaly' : anomaly.status ?? 'running';
  const suffix = Number.isInteger(alertCount) && alertCount > 1 ? `:alert-${alertCount}` : '';
  return {
    app_id: 'factory',
    type: 'factory.run_anomaly',
    occurred_at: typeof dueAt === 'string' && dueAt !== '' ? dueAt : new Date().toISOString(),
    // Backoff + capped dedup key: alert #1 preserves original dedup key; re-alerts (#2, #3) include alert count.
    dedup_key: `factory:heartbeat:${anomaly.run_id}:${anomaly.kind}:${marker}${suffix}`,
    data: {
      run_id: anomaly.run_id,
      workflow_id: anomaly.workflow_id ?? null,
      node_id: anomaly.node_id ?? null,
      status,
      task_key: anomaly.task_key ?? null,
      summary: anomaly.message ?? anomaly.kind,
      findings_count: 0,
      anomaly_code: anomaly.code ?? anomaly.kind,
      stall_class: anomaly.stall_class ?? null,
      recommended_target: anomaly.recommended_target ?? null,
      alert_count: alertCount,
      repo,
      detected_by: 'heartbeat',
    },
  };
}

async function onScheduleFire(params) {
  if (params?.app_id !== 'factory') {
    throw new ToolError('unknown_app', `factory plugin does not own app ${String(params?.app_id)}`);
  }
  const fire = params.fire ?? {};
  const payload = typeof fire.Payload === 'string' ? safeJson(fire.Payload) : fire.Payload;
  if (payload?.kind !== HEARTBEAT_PAYLOAD_KIND) return { handled: false };
  const scopeId = typeof params.scope_id === 'string' && params.scope_id !== '' ? params.scope_id : backgroundScopes.get('factory');
  const { context, heartbeat, reconcile, store, collect, amgEmit } = await loadEngine();
  const published = [];
  const errors = [];
  const nowIso = typeof fire.DueAt === 'string' && fire.DueAt !== '' ? fire.DueAt : new Date().toISOString();
  const nowParsed = Date.parse(nowIso);
  const nowMs = Number.isFinite(nowParsed) ? nowParsed : Date.now();
  const publish = async (event, ctx) => {
    try {
      const accepted = await hostRequest('ctx.publish', { scope_id: scopeId, app_id: 'factory', input: event });
      published.push(accepted?.id ?? event.dedup_key);
    } catch (err) {
      errors.push({ ...ctx, error: err.message });
    }
  };

  const { repos } = await readHeartbeatRepos(scopeId);
  for (const repo of repos) {
    let stateDirs;
    try {
      stateDirs = store.projectRunStateDirs(repo);
    } catch (err) {
      errors.push({ repo, code: err?.code, error: err instanceof Error ? err.message : String(err) });
      continue;
    }

    const repoAnomalies = [];
    let repoActive = 0;
    let repoCollectedCount = 0;
    let repoInvalidCount = 0;

    for (const stateDir of stateDirs) {
      // Apply results workers already wrote; the state transition is announced
      // with the same delivery identity the engine's own webhook push uses.
      let results = { collected: [], invalid: [] };
      try {
        results = await collect.collectReadyResults({ stateDir, repo, amgUrl: '' });
      } catch (err) {
        errors.push({ repo, error: err instanceof Error ? err.message : String(err) });
      }
      repoCollectedCount += results.collected.length;
      repoInvalidCount += results.invalid.length;

      for (const item of results.collected) {
        const ev = amgEmit.buildFactoryEvent(item.state, item.prev_status);
        await publish(
          {
            app_id: 'factory',
            type: ev.type,
            occurred_at: ev.occurred_at,
            dedup_key: `factory:run:${item.run_id}:delivery:factory-${item.run_id}-rev-${item.state.rev ?? 1}`,
            data: { ...ev.data, repo, detected_by: 'heartbeat' },
          },
          { repo, run_id: item.run_id },
        );
      }
      for (const bad of results.invalid) {
        await publish(
          {
            app_id: 'factory',
            type: 'factory.run_anomaly',
            occurred_at: nowIso,
            dedup_key: `factory:heartbeat:${bad.run_id}:invalid_result:${bad.action_id}`,
            data: {
              run_id: bad.run_id,
              summary: bad.message,
              anomaly_code: bad.code,
              findings_count: 0,
              repo,
              detected_by: 'heartbeat',
            },
          },
          { repo, run_id: bad.run_id },
        );
      }

      try {
        const res = reconcile.reconcileRuns({ stateDir, nowMs });
        repoActive += res.active;
        for (const a of res.anomalous) repoAnomalies.push(a);
      } catch (err) {
        errors.push({ repo, error: err instanceof Error ? err.message : String(err) });
      }
    }

    const pendingCallbacks = context.listPendingCallbacks(stateDirs).length;
    const monitorPath = heartbeat.monitorStatePathFor({ repo });
    const prevMonitor = heartbeat.readMonitorState(monitorPath);
    const evaluated = heartbeat.evaluateMonitorTick(prevMonitor, {
      anomalous: repoAnomalies,
      active: repoActive,
      pendingCallbacks,
      collectedCount: repoCollectedCount,
      invalidCount: repoInvalidCount,
      nowIso,
    });
    heartbeat.writeMonitorStateAtomic(monitorPath, evaluated.nextState);

    for (const anomaly of evaluated.emit) {
      await publish(
        anomalyEvent(anomaly, repo, nowIso, { alertCount: anomaly.alert_count }),
        { repo, run_id: anomaly.run_id },
      );
    }
  }
  for (const e of errors) log(`heartbeat: ${JSON.stringify(e)}`);
  return { handled: true, published, errors: errors.length };
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Bidirectional stdio JSON-RPC: host requests are served concurrently, and a
// tool may issue reverse requests (ctx.subscribe) whose responses arrive on
// the same stdin. The two id spaces are independent.
// ---------------------------------------------------------------------------

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

const reversePending = new Map();
let nextReverseId = 1;
const REVERSE_TIMEOUT_MS = 10_000;

function hostRequest(method, params) {
  const id = nextReverseId++;
  return new Promise((resolveReq, rejectReq) => {
    const timer = setTimeout(() => {
      reversePending.delete(id);
      rejectReq(new ToolError('host_timeout', `${method} got no response`));
    }, REVERSE_TIMEOUT_MS);
    reversePending.set(id, (msg) => {
      clearTimeout(timer);
      if (msg.error) {
        rejectReq(new ToolError('host_error', msg.error.message ?? `${method} failed`));
      } else {
        resolveReq(msg.result);
      }
    });
    send({ jsonrpc: '2.0', id, method, params });
  });
}

async function handleRequest(req) {
  switch (req.method) {
    case 'initialize':
      return { protocol_version: manifest.protocol_version, plugin_id: manifest.id, capabilities: {} };
    case 'apps':
      return manifest.apps;
    case 'app.tools':
      return { tools: TOOLS };
    case 'app.tool.call':
      return callTool(req.params);
    case 'recognize': {
      const event = recognizeEvent(req.params?.headers ?? {}, req.params?.body);
      return event ? { recognized: true, event } : { recognized: false };
    }
    case 'normalize':
      return { event: normalizeEvent(req.params?.event) };
    case 'ctx.activate': {
      const appId = req.params?.app_id;
      const scopeId = req.params?.scope_id;
      if (appId === 'factory' && typeof scopeId === 'string' && scopeId !== '') {
        backgroundScopes.set(appId, scopeId);
        // Register after this response: the host finishes activation first.
        setImmediate(() => {
          ensureHeartbeatSchedule(appId, scopeId);
        });
      }
      return {};
    }
    case 'ctx.deactivate':
      if (backgroundScopes.get(req.params?.app_id) === req.params?.scope_id) {
        backgroundScopes.delete(req.params.app_id);
      }
      return {};
    case 'app.schedule.fire':
      return onScheduleFire(req.params);
    default: {
      const err = new Error('method not found');
      err.rpcCode = -32601;
      throw err;
    }
  }
}

function errorPayload(err) {
  if (err instanceof ToolError) {
    return { code: -32000, message: `${err.code}: ${err.message}`, data: { code: err.code } };
  }
  if (err && err.rpcCode) return { code: err.rpcCode, message: err.message };
  const code = err && typeof err.code === 'string' ? err.code : null;
  const message = err instanceof Error ? err.message : String(err);
  return code ? { code: -32000, message: `${code}: ${message}`, data: { code } } : { code: -32603, message };
}

function onLine(line) {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
    return;
  }
  if (typeof msg.method !== 'string') {
    const waiter = reversePending.get(msg.id);
    if (waiter) {
      reversePending.delete(msg.id);
      waiter(msg);
    }
    return;
  }
  if (msg.id === undefined || msg.id === null) return; // notification (ctx.cancel): nothing in flight to stop
  if (msg.method === 'shutdown') {
    // Answer every request that arrived before shutdown, then exit.
    Promise.allSettled([...inflight]).then(() => {
      send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
      process.exit(0);
    });
    return;
  }
  const task = Promise.resolve()
    .then(() => handleRequest(msg))
    .then(
      (result) => send({ jsonrpc: '2.0', id: msg.id, result }),
      (err) => send({ jsonrpc: '2.0', id: msg.id, error: errorPayload(err) }),
    )
    .finally(() => inflight.delete(task));
  inflight.add(task);
}

const inflight = new Set();

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename);
if (isMain) {
  createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', onLine);
}
