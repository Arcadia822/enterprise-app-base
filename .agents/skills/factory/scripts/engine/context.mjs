import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { renderTodo } from './reconcile.mjs';
import { EngineError, isPlainObject, loadWorkflowGraph, TERMINAL_KINDS } from './schema.mjs';
import { defaultStateDir, listRunStates, projectRunStateDir, projectRunStateDirs, readRunState, withRunLock } from './store.mjs';

const SAFE_EVENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const MAX_SINGLE_CALLBACK_SUMMARY = 240;

function callbacksPendingDir(stateDir) {
  return join(resolve(stateDir), 'callbacks', 'pending');
}

function callbacksAckedDir(stateDir) {
  return join(resolve(stateDir), 'callbacks', 'acked');
}

export function assertEventId(id) {
  if (typeof id !== 'string' || !SAFE_EVENT_ID.test(id)) {
    throw new EngineError('invalid_event_id', `event id must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$: ${JSON.stringify(id)}`);
  }
  return id;
}

// A receipt can be pending or already acked. Both count as ownership when
// finding a callback by id, so a duplicate is never silently acknowledged.
export function callbackStateDir(stateDirs, eventId) {
  assertEventId(eventId);
  const file = `${eventId}.json`;
  let found = null;
  for (const dir of stateDirs) {
    if (!existsSync(join(callbacksPendingDir(dir), file)) && !existsSync(join(callbacksAckedDir(dir), file))) continue;
    if (found !== null) {
      throw new EngineError('callback_state_dir_conflict', `callback "${eventId}" exists in both ${found} and ${dir}; select the intended directory with --state-dir`);
    }
    found = dir;
  }
  return found;
}

export function enqueueProjectCallback(repo, event) {
  const eventId = callbackEventId(event);
  // Lock the event before discovering its receipt or choosing a root for it.
  return withRunLock(join(defaultStateDir(repo), 'callbacks', 'locks'), eventId, () => {
    const dirs = projectRunStateDirs(repo, { checkRunConflicts: false });
    const stateDir = callbackStateDir(dirs, eventId)
      ?? projectRunStateDir(repo, typeof event.run_id === 'string' ? event.run_id : null);
    return enqueueCallback(stateDir, { ...event, id: eventId });
  });
}

function callbackEventId(event) {
  if (!isPlainObject(event)) {
    throw new EngineError('invalid_callback_event', 'callback event must be a JSON object');
  }
  return assertEventId(event.id ?? `evt-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
}

export function enqueueCallback(stateDir, event) {
  const eventId = callbackEventId(event);
  const dir = callbacksPendingDir(stateDir);
  mkdirSync(dir, { recursive: true });
  const target = join(dir, `${eventId}.json`);
  const acked = join(callbacksAckedDir(stateDir), `${eventId}.json`);
  // Check pending before acked so a concurrent rename cannot hide the receipt.
  const pending = existsSync(target);
  const acknowledged = existsSync(acked);
  if (pending || acknowledged) {
    return { id: eventId, deduplicated: true, path: acknowledged ? acked : target };
  }
  const record = {
    id: eventId,
    source: typeof event.source === 'string' ? event.source : 'amg',
    kind: typeof event.kind === 'string' ? event.kind : 'task.update',
    run_id: typeof event.run_id === 'string' ? event.run_id : null,
    task_key: typeof event.task_key === 'string' ? event.task_key : null,
    summary: typeof event.summary === 'string' ? event.summary : '',
    created_at: typeof event.created_at === 'string' ? event.created_at : new Date().toISOString(),
  };
  const tmp = `${target}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  if (existsSync(acked)) {
    rmSync(tmp, { force: true });
    return { id: eventId, deduplicated: true, path: acked };
  }
  renameSync(tmp, target);
  if (existsSync(acked)) {
    rmSync(target, { force: true });
    return { id: eventId, deduplicated: true, path: acked };
  }
  return { id: eventId, deduplicated: false, path: target, event: record };
}

function readPendingCallbacks(stateDir) {
  const dir = callbacksPendingDir(stateDir);
  if (!existsSync(dir)) return [];
  const ackedDir = callbacksAckedDir(stateDir);
  const items = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    if (existsSync(join(ackedDir, entry.name))) continue;
    let raw;
    try {
      raw = readFileSync(join(dir, entry.name), 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      throw err;
    }
    try {
      items.push(JSON.parse(raw));
    } catch {
      continue;
    }
  }
  return items;
}

export function listPendingCallbacks(stateDir) {
  const items = Array.isArray(stateDir) ? stateDir.flatMap(readPendingCallbacks) : readPendingCallbacks(stateDir);
  return items.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)) || String(a.id).localeCompare(String(b.id)));
}

export function ackCallback(stateDir, eventId) {
  assertEventId(eventId);
  const src = join(callbacksPendingDir(stateDir), `${eventId}.json`);
  const ackDir = callbacksAckedDir(stateDir);
  const dst = join(ackDir, `${eventId}.json`);
  if (!existsSync(src)) {
    if (existsSync(dst)) return { id: eventId, already_acked: true };
    throw new EngineError('callback_not_found', `pending callback "${eventId}" not found`);
  }
  mkdirSync(ackDir, { recursive: true });
  try {
    renameSync(src, dst);
    return { id: eventId, already_acked: false, acked_path: dst };
  } catch (err) {
    if (err && err.code === 'ENOENT' && existsSync(dst)) {
      return { id: eventId, already_acked: true };
    }
    throw err;
  }
}

function escapeXml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function clipLine(text, maxChars) {
  if (text.length <= maxChars) return text;
  if (maxChars <= 16) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 14)}...(truncated)`;
}

function renderCallbacksBlock(callbacks, budget) {
  if (callbacks.length === 0 || budget < 64) return { text: '', includedIds: [] };
  const header = `<factory-callbacks count="${callbacks.length}">`;
  const footer = '</factory-callbacks>';
  const lines = [header];
  const includedIds = [];
  let used = header.length + footer.length + 2;

  for (const cb of callbacks) {
    const scope = cb.run_id ? ` run=${escapeXml(cb.run_id)}` : cb.task_key ? ` task=${escapeXml(cb.task_key)}` : '';
    const summary = clipLine(escapeXml(cb.summary ?? ''), MAX_SINGLE_CALLBACK_SUMMARY);
    const line = `- [${escapeXml(cb.id)}] (${escapeXml(cb.source)}:${escapeXml(cb.kind)}${scope}) ${summary}`;
    if (used + line.length + 1 > budget) {
      const remaining = callbacks.length - includedIds.length;
      const omitNote = `- ...(${remaining} more callback(s) omitted)`;
      if (used + omitNote.length + 1 <= budget) {
        lines.push(omitNote);
      }
      break;
    }
    lines.push(line);
    includedIds.push(cb.id);
    used += line.length + 1;
  }
  lines.push(footer);
  return { text: lines.join('\n'), includedIds };
}

function readThinSdlcContext(repo, budget) {
  if (!repo || budget < 64) return '';
  const ctxPath = join(resolve(repo), '.factory', 'context.md');
  if (!existsSync(ctxPath)) return '';
  const content = readFileSync(ctxPath, 'utf8').trim();
  if (!content) return '';
  const openTag = '<sdlc-context path=".factory/context.md">\n';
  const closeTag = '\n</sdlc-context>';
  const bodyBudget = Math.min(800, budget - openTag.length - closeTag.length);
  if (bodyBudget < 20) return '';
  return `${openTag}${clipLine(escapeXml(content), bodyBudget)}${closeTag}`;
}

function readBoundedOrdersBlock(filePath, openTag, closeTag, budget, maxBody = 800) {
  if (!filePath || budget < 64 || !existsSync(filePath)) return '';
  const content = readFileSync(filePath, 'utf8').trim();
  if (!content) return '';
  const bodyBudget = Math.min(maxBody, budget - openTag.length - closeTag.length);
  if (bodyBudget < 20) return '';
  return `${openTag}${clipLine(escapeXml(content), bodyBudget)}${closeTag}`;
}

function readOrdersContextBlocks(repo, budget) {
  if (!repo || budget < 64) return [];
  const root = resolve(repo);
  const blocks = [];
  let left = budget;

  // Local runtime overlay takes precedence over repo baseline standing orders,
  // so allocate its budget first under tight maxChars caps.
  const localPath = join(root, '.factory-state', 'local-orders.md');
  const localOpen = '<factory-local-orders path=".factory-state/local-orders.md" precedence="overrides-standing-orders">\n# Note: Local runtime overrides take precedence over .factory/standing-orders.md.\n';
  const localClose = '\n</factory-local-orders>';
  const localBlock = readBoundedOrdersBlock(localPath, localOpen, localClose, left);
  if (localBlock) {
    blocks.push(localBlock);
    left -= localBlock.length;
  }

  const standingPath = join(root, '.factory', 'standing-orders.md');
  const standingSep = blocks.length > 0 ? 2 : 0;
  const standingOpen = '<factory-standing-orders path=".factory/standing-orders.md" role="baseline">\n';
  const standingClose = '\n</factory-standing-orders>';
  const standingBlock = readBoundedOrdersBlock(standingPath, standingOpen, standingClose, left - standingSep);
  if (standingBlock) {
    blocks.push(standingBlock);
  }
  return blocks;
}

export function buildContextInjection({ stateDir, stateDirs = [stateDir], repo = null, runId = null, maxChars = 4000 }) {
  let runs;
  if (runId) {
    runs = [readRunState(stateDir, runId)];
  } else {
    runs = stateDirs.flatMap(listRunStates).filter((r) => !TERMINAL_KINDS.has(r.status));
    runs.sort((a, b) => {
      const aScore = a.status === 'suspended_anomaly' ? 0 : 1;
      const bScore = b.status === 'suspended_anomaly' ? 0 : 1;
      return aScore - bScore || String(b.updated_at).localeCompare(String(a.updated_at)) || a.run_id.localeCompare(b.run_id);
    });
  }

  const callbacks = listPendingCallbacks(stateDirs);
  const sections = [];
  let remaining = maxChars;
  const runsIncluded = [];
  const injectedCallbackIds = [];
  let omittedCallbackIds = [];

  for (const run of runs) {
    let todoBlock;
    try {
      const loaded = loadWorkflowGraph(run.workflow_path ?? run.workflow_id, { repo: run.repo ?? repo ?? process.cwd() });
      todoBlock = renderTodo(run, loaded.graph);
    } catch {
      todoBlock = `<factory-todo-progress run="${run.run_id}" workflow="${run.workflow_id}" status="${run.status}">\ncurrent: ${run.current_node}\n</factory-todo-progress>`;
    }
    const separator = sections.length > 0 ? 2 : 0;
    if (todoBlock.length + separator <= remaining) {
      sections.push(todoBlock);
      runsIncluded.push(run.run_id);
      remaining -= todoBlock.length + separator;
    }
  }

  if (callbacks.length > 0) {
    const sep = sections.length > 0 ? 2 : 0;
    const cbBudget = remaining - sep;
    const rendered = renderCallbacksBlock(callbacks, cbBudget);
    if (rendered.text) {
      sections.push(rendered.text);
      remaining -= rendered.text.length + sep;
    }
    injectedCallbackIds.push(...rendered.includedIds);
    omittedCallbackIds = callbacks.slice(rendered.includedIds.length).map((c) => c.id);
  }

  const effectiveRepo = repo ?? runs[0]?.repo ?? null;
  const sdlcSep = sections.length > 0 ? 2 : 0;
  const sdlcText = readThinSdlcContext(effectiveRepo, remaining - sdlcSep);
  if (sdlcText) {
    sections.push(sdlcText);
    remaining -= sdlcText.length + sdlcSep;
  }

  const ordersSep = sections.length > 0 ? 2 : 0;
  const orderBlocks = readOrdersContextBlocks(effectiveRepo, remaining - ordersSep);
  for (const block of orderBlocks) {
    const sep = sections.length > 0 ? 2 : 0;
    if (block.length + sep <= remaining) {
      sections.push(block);
      remaining -= block.length + sep;
    }
  }

  const combined = sections.join('\n\n');
  return {
    text: combined,
    runs_included: runsIncluded,
    pending_callbacks: callbacks.map((c) => c.id),
    injected_callback_ids: injectedCallbackIds,
    omitted_callback_ids: omittedCallbackIds,
    chars: combined.length,
  };
}
