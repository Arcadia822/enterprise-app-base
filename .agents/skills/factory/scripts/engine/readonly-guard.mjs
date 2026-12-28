import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { EngineError, isPlainObject } from './schema.mjs';
import { defaultStateDir, writeJsonAtomic } from './store.mjs';

function factoryStateDir(repo) {
  return dirname(defaultStateDir(repo));
}

export const MAX_PROPOSALS_PER_BATCH = 5;
export const WATCH_CIRCUIT_BREAK_FAILURES = 3;

const SAFE_SOURCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ENV_ASSIGN_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=/;

const READONLY_SIMPLE_CMDS = new Set([
  'ls',
  'cat',
  'head',
  'tail',
  'wc',
  'sort',
  'uniq',
  'cut',
  'tr',
  'grep',
  'rg',
  'ag',
  'ack',
  'stat',
  'file',
  'du',
  'df',
  'readlink',
  'realpath',
  'dirname',
  'basename',
  'pwd',
  'which',
  'ps',
  'pgrep',
  'uptime',
  'date',
  'uname',
  'env',
  'printenv',
  'id',
  'whoami',
  'diff',
  'cmp',
  'shasum',
  'sha256sum',
  'md5',
  'jq',
  'echo',
  'printf',
  'true',
  'false',
]);

const GIT_READONLY_SUBCMDS = new Set([
  'status',
  'log',
  'diff',
  'show',
  'rev-parse',
  'describe',
  'ls-files',
  'ls-tree',
  'blame',
  'shortlog',
  'grep',
  'check-ignore',
]);

const ENGINE_READONLY_CMDS = new Set([
  'validate',
  'list-workflows',
  'status',
  'todo',
  'reconcile',
  'route',
  'workspace-check',
  'teardown-check',
  'identity-status',
  'journal',
  'overview',
  'guard-check',
  'watch-circuit',
  'message-check',
  'group-mentions',
]);

/**
 * Tokenize a single shell line without executing a shell. Rejects unclosed
 * quotes and command substitutions (`$(...)` / backticks).
 */
export function tokenizeSafeWords(command) {
  if (typeof command !== 'string' || command.trim() === '') {
    return { ok: false, reason: 'empty_command', tokens: [] };
  }
  const tokens = [];
  let cur = '';
  let inToken = false;
  let quote = null;

  const pushWord = () => {
    if (inToken) {
      tokens.push({ type: 'word', value: cur });
      cur = '';
      inToken = false;
    }
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    const next = command[i + 1];

    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }

    if (quote === '"') {
      if (ch === '\\' && next !== undefined) {
        cur += next;
        i += 1;
        continue;
      }
      if (ch === '`') return { ok: false, reason: 'subshell_substitution_forbidden', tokens: [] };
      if (ch === '$' && next === '(') return { ok: false, reason: 'subshell_substitution_forbidden', tokens: [] };
      if (ch === '"') {
        quote = null;
        continue;
      }
      cur += ch;
      continue;
    }

    if (ch === '\\' && next !== undefined) {
      inToken = true;
      cur += next;
      i += 1;
      continue;
    }
    if (ch === '`') return { ok: false, reason: 'subshell_substitution_forbidden', tokens: [] };
    if (ch === '$' && next === '(') return { ok: false, reason: 'subshell_substitution_forbidden', tokens: [] };
    if (ch === "'" || ch === '"') {
      inToken = true;
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      pushWord();
      continue;
    }
    if (ch === '&' && next === '&') {
      pushWord();
      tokens.push({ type: 'op', value: '&&' });
      i += 1;
      continue;
    }
    if (ch === '|' && next === '|') {
      pushWord();
      tokens.push({ type: 'op', value: '||' });
      i += 1;
      continue;
    }
    if (ch === '|' || ch === ';') {
      pushWord();
      tokens.push({ type: 'op', value: ch });
      continue;
    }
    if (ch === '>') {
      pushWord();
      if (next === '>') {
        tokens.push({ type: 'redir', value: '>>' });
        i += 1;
      } else if (next === '|') {
        tokens.push({ type: 'redir', value: '>|' });
        i += 1;
      } else if (next === '&') {
        tokens.push({ type: 'redir', value: '>&' });
        i += 1;
      } else {
        tokens.push({ type: 'redir', value: '>' });
      }
      continue;
    }
    if (ch === '&' && next === '>') {
      pushWord();
      tokens.push({ type: 'redir', value: '&>' });
      i += 1;
      continue;
    }
    if ((ch === '1' || ch === '2') && next === '>') {
      pushWord();
      const third = command[i + 2];
      if (third === '&') {
        tokens.push({ type: 'redir', value: `${ch}>&` });
        i += 2;
      } else if (third === '>') {
        tokens.push({ type: 'redir', value: `${ch}>>` });
        i += 2;
      } else {
        tokens.push({ type: 'redir', value: `${ch}>` });
        i += 1;
      }
      continue;
    }
    if (ch === '&') {
      return { ok: false, reason: 'background_execution_forbidden', tokens: [] };
    }
    inToken = true;
    cur += ch;
  }

  if (quote !== null) return { ok: false, reason: 'unclosed_quote', tokens: [] };
  pushWord();
  return { ok: true, reason: 'ok', tokens };
}

function splitSegments(tokens) {
  const segments = [];
  let current = [];
  for (const tok of tokens) {
    if (tok.type === 'op') {
      if (current.length === 0) return { ok: false, reason: 'empty_pipeline_segment', segments: [] };
      segments.push(current);
      current = [];
    } else {
      current.push(tok);
    }
  }
  if (current.length === 0) return { ok: false, reason: 'trailing_operator', segments: [] };
  segments.push(current);
  return { ok: true, reason: 'ok', segments };
}

function stripSafeRedirections(segment) {
  const words = [];
  for (let i = 0; i < segment.length; i += 1) {
    const tok = segment[i];
    if (tok.type === 'word') {
      words.push(tok.value);
      continue;
    }
    if (tok.type === 'redir') {
      const next = segment[i + 1];
      if (!next || next.type !== 'word') return { ok: false, reason: 'invalid_redirection', words: [] };
      const isDupFd = (tok.value === '2>&' || tok.value === '1>&' || tok.value === '>&') && (next.value === '1' || next.value === '2');
      const isDevNull = (tok.value === '>' || tok.value === '2>' || tok.value === '1>') && next.value === '/dev/null';
      if (!isDupFd && !isDevNull) {
        return { ok: false, reason: 'file_write_redirection_forbidden', words: [] };
      }
      i += 1;
    }
  }
  return { ok: true, reason: 'ok', words };
}

/**
 * Unwrap leading env assignments / `command` / `sh|bash|zsh -c "..."` wrappers.
 */
export function unwrapShell(words) {
  const unwrapped = [...words];
  while (unwrapped.length > 0 && ENV_ASSIGN_PATTERN.test(unwrapped[0])) {
    unwrapped.shift();
  }
  if (unwrapped[0] === 'command') {
    const flag = unwrapped[1];
    if (flag === '-v' || flag === '-V') return { kind: 'direct', words: unwrapped };
    unwrapped.shift();
  }
  if (unwrapped.length === 0) return { kind: 'empty', words: [] };
  const bin = basename(unwrapped[0]);
  if ((bin === 'sh' || bin === 'bash' || bin === 'zsh') && unwrapped.length >= 3) {
    const flagIdx = unwrapped.findIndex((w, idx) => idx > 0 && /^-[a-zA-Z]*c$/.test(w));
    if (flagIdx > 0 && typeof unwrapped[flagIdx + 1] === 'string') {
      return { kind: 'nested_shell', script: unwrapped[flagIdx + 1], shell: bin };
    }
  }
  return { kind: 'direct', words: unwrapped };
}

function evaluateGitArgs(args) {
  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg === '--no-pager' || arg === '--bare') {
      i += 1;
      continue;
    }
    if ((arg === '-C' || arg === '--git-dir' || arg === '--work-tree' || arg === '-c') && i + 1 < args.length) {
      i += 2;
      continue;
    }
    if (arg.startsWith('-')) return { allowed: false, reason: `git_flag_disallowed:${arg}` };
    break;
  }
  const sub = args[i];
  if (!sub) return { allowed: false, reason: 'git_missing_subcommand' };
  const rest = args.slice(i + 1);
  if (GIT_READONLY_SUBCMDS.has(sub)) return { allowed: true, reason: `git_${sub}` };
  if (sub === 'branch') {
    const mutating = rest.some((a) => /^-[dDmM]$/.test(a) || a === '--delete' || a === '--move' || a === '--copy' || a === '--edit-description');
    if (!mutating && rest.every((a) => a.startsWith('-'))) return { allowed: true, reason: 'git_branch_list' };
    return { allowed: false, reason: 'git_branch_mutation_forbidden' };
  }
  if (sub === 'tag') {
    if (rest.length === 0 || rest.includes('-l') || rest.includes('--list')) return { allowed: true, reason: 'git_tag_list' };
    return { allowed: false, reason: 'git_tag_mutation_forbidden' };
  }
  if (sub === 'worktree' && rest[0] === 'list') return { allowed: true, reason: 'git_worktree_list' };
  return { allowed: false, reason: `git_subcommand_forbidden:${sub}` };
}

function evaluateSegmentWords(words, extraAllowed) {
  if (words.length === 0) return { allowed: false, reason: 'empty_command' };
  const cmd = basename(words[0]);
  const args = words.slice(1);

  if (cmd === 'cd') return { allowed: true, reason: 'readonly_cd' };
  if (cmd === 'git') return evaluateGitArgs(args);

  if (cmd === 'sed') {
    const hasInplace = args.some((a) => a === '-i' || a.startsWith('-i') || a === '--in-place' || a.startsWith('--in-place='));
    return hasInplace
      ? { allowed: false, reason: 'sed_inplace_forbidden' }
      : { allowed: true, reason: 'readonly_sed' };
  }

  if (cmd === 'find') {
    const forbidden = args.find((a) =>
      a === '-delete' || a === '-exec' || a === '-execdir' || a === '-ok' || a === '-okdir' || a.startsWith('-fprint'),
    );
    return forbidden
      ? { allowed: false, reason: `find_action_forbidden:${forbidden}` }
      : { allowed: true, reason: 'readonly_find' };
  }

  if (cmd === 'awk') {
    const joined = args.join(' ');
    if (/\bsystem\s*\(|>>|(?<![=!<>])>|\bclose\s*\(/.test(joined)) {
      return { allowed: false, reason: 'awk_side_effect_forbidden' };
    }
    return { allowed: true, reason: 'readonly_awk' };
  }

  if (cmd === 'node' || cmd === 'bun') {
    const script = args[0] ?? '';
    const sub = args[1] ?? '';
    if (script.endsWith('/engine/cli.mjs') || script === 'cli.mjs') {
      if (!ENGINE_READONLY_CMDS.has(sub)) {
        return { allowed: false, reason: `engine_cli_forbidden:${sub || 'missing'}` };
      }
      if (sub === 'watch-circuit' && args.some((a) => a === '--record-ok' || a === '--record-fail' || a === '--reset')) {
        return { allowed: false, reason: 'watch_circuit_mutation_forbidden' };
      }
      return { allowed: true, reason: `engine_cli_readonly:${sub}` };
    }
    if (script.endsWith('/rsi/cli.mjs') && (sub === 'summary' || sub === 'transcript-healthcheck' || sub === 'routine-healthcheck')) {
      return { allowed: true, reason: `rsi_cli_readonly:${sub}` };
    }
    if (script.endsWith('/factory-cli.ts')) {
      let idx = 1;
      if ((args[idx] === '--project' || args[idx] === '--repo') && idx + 1 < args.length) idx += 2;
      else if (typeof args[idx] === 'string' && (args[idx].startsWith('--project=') || args[idx].startsWith('--repo='))) idx += 1;
      const cliCmd = args[idx] ?? '';
      const cliSub = args[idx + 1] ?? '';
      if (cliCmd === 'onboarding' && (cliSub === 'inspect' || cliSub === 'bootstrap' || cliSub === 'verify')) {
        return { allowed: true, reason: `onboarding_readonly:${cliSub}` };
      }
      if (cliCmd === 'doctor' || cliCmd === 'context' || cliCmd === 'status') {
        return { allowed: true, reason: `factory_cli_readonly:${cliCmd}` };
      }
    }
    if (script.endsWith('/inspect.ts')) {
      return { allowed: true, reason: 'factory_inspect_readonly' };
    }
    return { allowed: false, reason: `runtime_script_forbidden:${script || cmd}` };
  }

  if (READONLY_SIMPLE_CMDS.has(cmd) || extraAllowed.has(cmd)) {
    return { allowed: true, reason: `allowlist:${cmd}` };
  }
  return { allowed: false, reason: `command_not_in_readonly_allowlist:${cmd}` };
}

/**
 * Evaluate whether a shell command is strictly read-only. Fail-closed across
 * pipelines, boolean lists, and wrapped `sh -c "..."` invocations.
 */
export function evaluateReadOnlyCommand(command, { extraAllowedCommands = [], maxDepth = 4 } = {}) {
  if (maxDepth < 0) {
    return { allowed: false, reason: 'shell_unwrap_depth_exceeded', command, segments: [] };
  }
  const extraAllowed = new Set(extraAllowedCommands.map((c) => basename(String(c))));
  const tokenized = tokenizeSafeWords(command);
  if (!tokenized.ok) {
    return { allowed: false, reason: tokenized.reason, command, segments: [] };
  }
  const split = splitSegments(tokenized.tokens);
  if (!split.ok) {
    return { allowed: false, reason: split.reason, command, segments: [] };
  }

  const evaluated = [];
  for (const segment of split.segments) {
    const clean = stripSafeRedirections(segment);
    if (!clean.ok) {
      return { allowed: false, reason: clean.reason, command, segments: evaluated };
    }
    const unwrapped = unwrapShell(clean.words);
    if (unwrapped.kind === 'empty') {
      return { allowed: false, reason: 'empty_command', command, segments: evaluated };
    }
    if (unwrapped.kind === 'nested_shell') {
      const nested = evaluateReadOnlyCommand(unwrapped.script, {
        extraAllowedCommands,
        maxDepth: maxDepth - 1,
      });
      evaluated.push({ cmd: unwrapped.shell, nested: true, ...nested });
      if (!nested.allowed) {
        return { allowed: false, reason: nested.reason, command, segments: evaluated };
      }
      continue;
    }
    const res = evaluateSegmentWords(unwrapped.words, extraAllowed);
    evaluated.push({ cmd: basename(unwrapped.words[0]), ...res });
    if (!res.allowed) {
      return { allowed: false, reason: res.reason, command, segments: evaluated };
    }
  }
  return { allowed: true, reason: 'ok', command, segments: evaluated };
}

export function proposalsFilePath(repo, source) {
  if (typeof source !== 'string' || !SAFE_SOURCE_PATTERN.test(source)) {
    throw new EngineError('invalid_proposal_source', `invalid proposal source ${JSON.stringify(source)}`);
  }
  return join(factoryStateDir(repo), 'proposals', `${source}.json`);
}

/**
 * Validate and normalize a bounded batch of improvement proposals (`<= maxCount`).
 */
export function validateProposalBatch(proposals, { maxCount = MAX_PROPOSALS_PER_BATCH } = {}) {
  if (!Array.isArray(proposals)) {
    throw new EngineError('invalid_proposals', 'proposals must be an array');
  }
  if (proposals.length > maxCount) {
    throw new EngineError('proposal_limit_exceeded', `proposal batch has ${proposals.length} items, max is ${maxCount}`);
  }
  const normalized = [];
  for (let i = 0; i < proposals.length; i += 1) {
    const item = proposals[i];
    if (!isPlainObject(item)) {
      throw new EngineError('invalid_proposal', `proposal[${i}] must be an object`);
    }
    if (item.requires_authorization === false) {
      throw new EngineError('authorization_required', `proposal[${i}] must require human authorization`);
    }
    const id = typeof item.id === 'string' && item.id.trim() !== '' ? item.id.trim() : `proposal-${i + 1}`;
    const title = typeof item.title === 'string' ? item.title.trim() : '';
    const target = typeof item.target === 'string' ? item.target.trim() : '';
    const summary = typeof item.summary === 'string'
      ? item.summary.trim()
      : typeof item.action_summary === 'string'
        ? item.action_summary.trim()
        : '';
    if (!title || !summary) {
      throw new EngineError('invalid_proposal', `proposal[${i}] requires non-empty title and summary`);
    }
    const evidence = Array.isArray(item.evidence)
      ? item.evidence.map((e) => String(e).trim()).filter(Boolean)
      : typeof item.evidence === 'string' && item.evidence.trim() !== ''
        ? [item.evidence.trim()]
        : [];
    normalized.push({
      id,
      title,
      category: typeof item.category === 'string' && item.category.trim() ? item.category.trim() : 'other',
      severity: typeof item.severity === 'string' && item.severity.trim() ? item.severity.trim() : 'medium',
      target: target || 'unspecified',
      summary,
      evidence,
      requires_authorization: true,
      status: typeof item.status === 'string' && item.status.trim() ? item.status.trim() : 'pending_human_approval',
    });
  }
  return normalized;
}

/**
 * Persist structured proposals under `<repo>/.factory-state/proposals/<source>.json`.
 */
export function saveProposals({ repo, source, proposals, recordedAt = new Date().toISOString() }) {
  const filePath = proposalsFilePath(repo, source);
  const normalized = validateProposalBatch(proposals);
  const payload = {
    schema: 'factory.proposals.v1',
    source,
    updated_at: recordedAt,
    count: normalized.length,
    proposals: normalized,
  };
  writeJsonAtomic(filePath, payload);
  return { path: filePath, ...payload };
}

/**
 * Read-only list of saved proposals under `<repo>/.factory-state/proposals/`.
 */
export function listProposals(repo, { source = null } = {}) {
  const dir = join(factoryStateDir(repo), 'proposals');
  if (!existsSync(dir)) {
    return { proposals_dir: dir, sources: [], count: 0, proposals: [] };
  }
  const files = source
    ? existsSync(proposalsFilePath(repo, source))
      ? [`${source}.json`]
      : []
    : readdirSync(dir)
        .filter((f) => f.endsWith('.json'))
        .sort((a, b) => a.localeCompare(b));

  const sources = [];
  const proposals = [];
  for (const file of files) {
    try {
      const parsed = JSON.parse(readFileSync(join(dir, file), 'utf8'));
      const src = typeof parsed.source === 'string' ? parsed.source : file.replace(/\.json$/, '');
      sources.push({ source: src, updated_at: parsed.updated_at ?? null, count: Array.isArray(parsed.proposals) ? parsed.proposals.length : 0 });
      if (Array.isArray(parsed.proposals)) {
        for (const p of parsed.proposals) proposals.push({ ...p, source: src });
      }
    } catch {
      // Skip unreadable proposal files without hiding healthy ones.
    }
  }
  return { proposals_dir: dir, sources, count: proposals.length, proposals };
}

export function watchCircuitPath(repo) {
  return join(factoryStateDir(repo), 'watch-circuit.json');
}

function defaultWatchCircuit() {
  return {
    schema: 'factory.watch_circuit.v1',
    threshold: WATCH_CIRCUIT_BREAK_FAILURES,
    consecutive_failures: 0,
    tripped: false,
    last_error: null,
    last_attempt_at: null,
    last_success_at: null,
    tripped_at: null,
    disabled_reason: null,
  };
}

/**
 * Read `<repo>/.factory-state/watch-circuit.json` without creating files.
 */
export function readWatchCircuit(repo) {
  const filePath = watchCircuitPath(repo);
  if (!existsSync(filePath)) return { path: filePath, ...defaultWatchCircuit() };
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return { path: filePath, ...defaultWatchCircuit(), ...parsed };
  } catch {
    return { path: filePath, ...defaultWatchCircuit(), corrupted: true };
  }
}

/**
 * Record one watch/heartbeat round outcome and trip at `threshold` consecutive failures.
 */
export function recordWatchRun(
  repo,
  { ok, error = null, timestamp = new Date().toISOString(), threshold = WATCH_CIRCUIT_BREAK_FAILURES },
) {
  const current = readWatchCircuit(repo);
  let next;
  if (ok) {
    next = {
      schema: 'factory.watch_circuit.v1',
      threshold,
      consecutive_failures: 0,
      tripped: false,
      last_error: null,
      last_attempt_at: timestamp,
      last_success_at: timestamp,
      tripped_at: null,
      disabled_reason: null,
    };
  } else {
    const failures = (current.consecutive_failures ?? 0) + 1;
    const tripped = failures >= threshold;
    next = {
      schema: 'factory.watch_circuit.v1',
      threshold,
      consecutive_failures: failures,
      tripped,
      last_error: error ? String(error) : 'watch_failure',
      last_attempt_at: timestamp,
      last_success_at: current.last_success_at ?? null,
      tripped_at: tripped ? current.tripped_at ?? timestamp : null,
      disabled_reason: tripped ? `tripped after ${failures} consecutive watch failures` : null,
    };
  }
  writeJsonAtomic(current.path, next);
  return { path: current.path, ...next };
}

/**
 * Manually reset a tripped watch circuit breaker.
 */
export function resetWatchCircuit(repo, { timestamp = new Date().toISOString(), reason = 'manual_reset' } = {}) {
  const filePath = watchCircuitPath(repo);
  const next = {
    ...defaultWatchCircuit(),
    reset_at: timestamp,
    reset_reason: reason,
  };
  writeJsonAtomic(filePath, next);
  return { path: filePath, ...next };
}
