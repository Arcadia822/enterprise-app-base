import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { EngineError, TERMINAL_KINDS } from './schema.mjs';
import { defaultStateDir } from './store.mjs';

export const JOURNAL_NOTE = 'Auto-appended by engine on terminal run states; zero-model projection.';
const MONTH_FILE_PATTERN = /^(\d{4}-\d{2})\.md$/;
const ENTRY_LINE_PATTERN =
  /^- \[([^\]]+)\] \[([^\]]+)\] \*\*([^*]+)\*\* `([^`]+)` \(([^)]*)\) — (.*?) <!-- key:([^ >]+) -->$/;

/**
 * Resolve `<repo>/.factory-state/journal` for a project root.
 */
export function projectJournalDir(repo) {
  return join(dirname(defaultStateDir(repo)), 'journal');
}

/**
 * Derive the journal directory from an engine run `stateDir` without leaving
 * the owning `.factory-state` root (or temp stateDir in isolated tests).
 */
export function journalDirFromStateDir(stateDir) {
  const abs = resolve(stateDir);
  if (basename(abs) === 'runs') {
    const parent = dirname(abs);
    if (basename(dirname(parent)) === 'workspaces') {
      return join(dirname(dirname(parent)), 'journal');
    }
    return join(parent, 'journal');
  }
  return join(abs, 'journal');
}

/**
 * Normalize an arbitrary value into a single safe Markdown line fragment.
 */
export function sanitizeField(value, { maxLen = 240, fallback = '-' } = {}) {
  if (value === null || value === undefined) return fallback;
  const cleaned = String(value)
    .replace(/<!--|-->/g, ' ')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/`+/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return fallback;
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxLen - 3)).trimEnd()}...`;
}

function monthFromIso(iso) {
  const match = typeof iso === 'string' ? iso.match(/^(\d{4}-\d{2})-/) : null;
  if (match) return match[1];
  return new Date().toISOString().slice(0, 7);
}

/**
 * Build a deterministic, idempotent key for a terminal run snapshot.
 */
export function journalEntryKey(run) {
  const runId = sanitizeField(run?.run_id, { maxLen: 120, fallback: 'unknown' });
  const rev = Number.isInteger(run?.rev) ? run.rev : 0;
  const status = sanitizeField(run?.status, { maxLen: 40, fallback: 'unknown' });
  return `${runId}@r${rev}:${status}`;
}

function resolveRunSummary(run, explicitSummary) {
  if (typeof explicitSummary === 'string' && explicitSummary.trim() !== '') {
    return sanitizeField(explicitSummary);
  }
  if (typeof run?.anomaly?.message === 'string' && run.anomaly.message.trim() !== '') {
    return sanitizeField(run.anomaly.message);
  }
  const history = Array.isArray(run?.history) ? run.history : [];
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const step = history[i];
    if (typeof step?.summary === 'string' && step.summary.trim() !== '') {
      return sanitizeField(step.summary);
    }
    const nodeSummary = step?.node_id ? run?.vars?.[step.node_id]?.summary : null;
    if (typeof nodeSummary === 'string' && nodeSummary.trim() !== '') {
      return sanitizeField(nodeSummary);
    }
  }
  if (typeof run?.last_outcome === 'string' && run.last_outcome.trim() !== '') {
    return sanitizeField(`outcome=${run.last_outcome}`);
  }
  return sanitizeField(run?.status ?? 'terminal');
}

/**
 * Format one terminal run snapshot as a single Markdown journal bullet.
 */
export function formatJournalEntry(run, { summary = null, timestamp = null } = {}) {
  const ts = sanitizeField(timestamp ?? run?.updated_at ?? run?.created_at ?? new Date().toISOString(), {
    maxLen: 64,
    fallback: new Date().toISOString(),
  });
  const month = monthFromIso(ts);
  const key = journalEntryKey(run);
  const status = sanitizeField(run?.status, { maxLen: 32, fallback: 'unknown' });
  const workflowId = sanitizeField(run?.workflow_id, { maxLen: 80, fallback: 'unknown' });
  const runId = sanitizeField(run?.run_id, { maxLen: 100, fallback: 'unknown' });
  const rev = Number.isInteger(run?.rev) ? run.rev : 0;
  const taskKey = typeof run?.task_key === 'string' && run.task_key.trim() !== ''
    ? sanitizeField(run.task_key, { maxLen: 80 })
    : null;
  const nodeId = sanitizeField(run?.current_node, { maxLen: 80, fallback: '-' });
  const detail = resolveRunSummary(run, summary);

  const meta = [`rev=${rev}`, `node=${nodeId}`];
  if (taskKey) meta.push(`task=${taskKey}`);
  const line = `- [${ts}] [${status}] **${workflowId}** \`${runId}\` (${meta.join(', ')}) — ${detail} <!-- key:${key} -->`;
  return { month, key, timestamp: ts, line };
}

function monthHeader(month) {
  return `# Project Delivery Journal (${month})\n\n> ${JOURNAL_NOTE}\n\n`;
}

/**
 * Append a run snapshot line into `<journalDir>/YYYY-MM.md`, deduplicating by key.
 */
export function appendJournalEntry({ journalDir, run, summary = null, timestamp = null }) {
  if (!journalDir || typeof journalDir !== 'string') {
    throw new EngineError('invalid_journal_dir', 'journalDir must be a non-empty path');
  }
  const formatted = formatJournalEntry(run, { summary, timestamp });
  const filePath = join(resolve(journalDir), `${formatted.month}.md`);
  mkdirSync(resolve(journalDir), { recursive: true });
  try {
    writeFileSync(filePath, monthHeader(formatted.month), { encoding: 'utf8', flag: 'wx' });
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
  }

  const existing = readFileSync(filePath, 'utf8');
  const marker = `<!-- key:${formatted.key} -->`;
  if (existing.includes(marker)) {
    return {
      appended: false,
      deduplicated: true,
      path: filePath,
      month: formatted.month,
      key: formatted.key,
      line: formatted.line,
    };
  }

  const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
  appendFileSync(filePath, `${prefix}${formatted.line}\n`, 'utf8');
  return {
    appended: true,
    deduplicated: false,
    path: filePath,
    month: formatted.month,
    key: formatted.key,
    line: formatted.line,
  };
}

/**
 * Record a run into `<repo>/.factory-state/journal/YYYY-MM.md` iff it reached a terminal status.
 */
export function recordTerminalRunJournal(stateDir, run, { journalDir = null, summary = null } = {}) {
  if (!run || !TERMINAL_KINDS.has(run.status)) {
    return { appended: false, deduplicated: false, skipped: 'non_terminal' };
  }
  const dir = journalDir ? resolve(journalDir) : journalDirFromStateDir(stateDir);
  return appendJournalEntry({ journalDir: dir, run, summary });
}

function parseMetaParts(metaStr) {
  const out = { rev: null, node_id: null, task_key: null };
  for (const part of metaStr.split(',')) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const k = trimmed.slice(0, eq).trim();
    const v = trimmed.slice(eq + 1).trim();
    if (k === 'rev') {
      const parsed = Number.parseInt(v, 10);
      if (Number.isFinite(parsed)) out.rev = parsed;
    } else if (k === 'node') {
      out.node_id = v;
    } else if (k === 'task') {
      out.task_key = v;
    }
  }
  return out;
}

/**
 * Strictly read-only diff over `<repo>/.factory-state/journal/YYYY-MM.md`.
 * Never creates directories or files when missing.
 */
export function readJournalDiff(
  repoOrDir,
  { sinceKey = null, sinceDate = null, limit = 50, isJournalDir = false } = {},
) {
  const journalDir = isJournalDir ? resolve(repoOrDir) : projectJournalDir(repoOrDir);
  if (!existsSync(journalDir)) {
    return {
      journal_dir: journalDir,
      exists: false,
      files: [],
      total: 0,
      entries: [],
      cursor_matched: sinceKey ? false : null,
      latest_key: null,
      latest_at: null,
      truncated: false,
    };
  }

  const files = readdirSync(journalDir)
    .filter((name) => MONTH_FILE_PATTERN.test(name))
    .sort((a, b) => a.localeCompare(b));

  const all = [];
  for (const file of files) {
    const month = file.slice(0, 7);
    const fullPath = join(journalDir, file);
    const content = readFileSync(fullPath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      const match = rawLine.match(ENTRY_LINE_PATTERN);
      if (!match) continue;
      const meta = parseMetaParts(match[5]);
      all.push({
        month,
        timestamp: match[1],
        status: match[2],
        workflow_id: match[3],
        run_id: match[4],
        rev: meta.rev,
        node_id: meta.node_id,
        task_key: meta.task_key,
        summary: match[6],
        key: match[7],
      });
    }
  }

  let filtered = all;
  let cursorMatched = null;
  if (typeof sinceKey === 'string' && sinceKey !== '') {
    const idx = all.findLastIndex((entry) => entry.key === sinceKey);
    if (idx >= 0) {
      cursorMatched = true;
      filtered = all.slice(idx + 1);
    } else {
      cursorMatched = false;
    }
  }

  if (cursorMatched !== true && typeof sinceDate === 'string' && sinceDate.trim() !== '') {
    const sinceMs = Date.parse(sinceDate);
    if (Number.isFinite(sinceMs)) {
      filtered = filtered.filter((entry) => {
        const entryMs = Date.parse(entry.timestamp);
        return Number.isFinite(entryMs) && entryMs > sinceMs;
      });
    }
  }

  const safeLimit = Number.isInteger(limit) && limit > 0 ? limit : 50;
  const truncated = filtered.length > safeLimit;
  const sliced = truncated ? filtered.slice(filtered.length - safeLimit) : filtered;
  const last = all[all.length - 1] ?? null;

  return {
    journal_dir: journalDir,
    exists: true,
    files: files.map((name) => join(journalDir, name)),
    total: filtered.length,
    entries: sliced,
    cursor_matched: cursorMatched,
    latest_key: last ? last.key : null,
    latest_at: last ? last.timestamp : null,
    truncated,
  };
}
