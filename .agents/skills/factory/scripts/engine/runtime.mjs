import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { releaseTernSession, startTernSession } from '../../integrations/tern/session.mjs';
import {
  cancelTmuxSession,
  captureTmuxSession,
  releaseTmuxSession,
  sendTmuxSession,
  startTmuxSession,
  statusTmuxSession,
} from '../../integrations/tmux/session.mjs';
import { EngineError, isPlainObject } from './schema.mjs';
import { requireIsolatedWorkspace } from './workspace.mjs';

export const VALID_HARNESSES = new Set(['agy', 'omp', 'claude-code', 'codex', 'inherit']);
export const CONCRETE_HARNESSES = new Set(['agy', 'omp', 'claude-code', 'codex']);
export const VALID_SPAWN_MODES = new Set(['in-swarm', 'independent', 'amg-new-session']);
export const VALID_SESSION_MODES = new Set(['plain', 'swarm', 'teamwork']);
export const VALID_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

export const AMG_SESSION_RECEIVERS = {
  plain: 'agent:agy',
  swarm: 'agent:agy-swarm',
  teamwork: 'agent:agy-teamwork',
};

export function normalizeRuntimeProvider(provider) {
  if (!provider || provider === 'local' || provider === 'tern') return 'tern';
  if (provider === 'tmux') return 'tmux';
  if (['local-headless', 'local-omp', 'omp', 'headless', 'cloud'].includes(provider)) {
    throw new EngineError('runtime_unavailable', `runtime "${provider}" is not enabled; use an interactive Tern or tmux session`);
  }
  throw new EngineError('unknown_runtime_provider', `unknown runtime provider "${provider}"; expected tern or tmux`);
}

function safeSegment(value) {
  return String(value ?? 'action').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'action';
}

/** Keep existing worker-result paths readable across an upgrade. */
export function resultPathFor(stateDir, runId, actionId) {
  return join(resolve(stateDir), 'runtime', safeSegment(runId), `${safeSegment(actionId)}.result.json`);
}

const THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'auto']);

function modelArgs(route, effort = null) {
  if (!route) return [];
  const args = [];
  const i = route.lastIndexOf(':');
  const hasThinking = i > 0 && THINKING_LEVELS.has(route.slice(i + 1));
  args.push('--model', hasThinking ? route.slice(0, i) : route);
  if (hasThinking) args.push(`--thinking=${route.slice(i + 1)}`);
  else if (effort && THINKING_LEVELS.has(effort)) args.push(`--thinking=${effort}`);
  return args;
}

export function prefixAgyPrompt(prompt, sessionMode = 'plain') {
  if (sessionMode === 'swarm') return `/swarm ${prompt}`;
  if (sessionMode === 'teamwork') return `/teamwork ${prompt}`;
  return prompt;
}

export function buildHarnessCommand({ harness, model, effort = null, sessionMode = 'plain', prompt }) {
  if (!CONCRETE_HARNESSES.has(harness)) {
    throw new EngineError('runtime_unavailable', `Tern worker harness "${harness}" is not supported`);
  }
  if (typeof model !== 'string' || model.trim() === '') {
    throw new EngineError('role_model_required', `harness "${harness}" requires an explicit model`);
  }
  const cleanModel = model.trim();
  const cleanEffort = typeof effort === 'string' && effort.trim() ? effort.trim() : null;
  switch (harness) {
    case 'omp':
      return { command: 'omp', args: modelArgs(cleanModel, cleanEffort), prompt };
    case 'agy':
      return {
        command: 'agy',
        args: ['--model', cleanModel, ...(cleanEffort ? ['--effort', cleanEffort] : [])],
        prompt: prefixAgyPrompt(prompt, sessionMode),
      };
    case 'claude-code':
      return {
        command: 'claude',
        args: ['--model', cleanModel, ...(cleanEffort ? ['--effort', cleanEffort] : [])],
        prompt,
      };
    case 'codex':
      return {
        command: 'codex',
        args: ['--model', cleanModel],
        prompt,
      };
    default:
      throw new EngineError('runtime_unavailable', `Tern worker harness "${harness}" is not supported`);
  }
}

// ---------------------------------------------------------------------------
// Minimal pure-Node YAML parser for `.factory/factory.yaml`
// ---------------------------------------------------------------------------

function canStartYamlQuote(text, index) {
  return index === 0 || /[\s,:[\]{}]/.test(text[index - 1]);
}

function stripYamlComment(line) {
  let quote = '';
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (quote === "'") {
      if (c === "'" && line[i + 1] === "'") { i += 1; continue; }
      if (c === "'") quote = '';
      continue;
    }
    if (quote === '"') {
      if (c === '\\') { i += 1; continue; }
      if (c === '"') quote = '';
      continue;
    }
    if ((c === "'" || c === '"') && canStartYamlQuote(line, i)) { quote = c; continue; }
    if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function splitFlowItems(text) {
  const items = [];
  let cur = '';
  let depth = 0;
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quote === "'") {
      cur += c;
      if (c === "'" && text[i + 1] === "'") { cur += text[i + 1]; i += 1; continue; }
      if (c === "'") quote = '';
      continue;
    }
    if (quote === '"') {
      cur += c;
      if (c === '\\' && i + 1 < text.length) { cur += text[i + 1]; i += 1; continue; }
      if (c === '"') quote = '';
      continue;
    }
    if ((c === "'" || c === '"') && canStartYamlQuote(text, i)) { quote = c; cur += c; continue; }
    if (c === '{' || c === '[') { depth += 1; cur += c; continue; }
    if (c === '}' || c === ']') { depth -= 1; cur += c; continue; }
    if (c === ',' && depth === 0) {
      if (cur.trim() !== '') items.push(cur.trim());
      cur = '';
      continue;
    }
    cur += c;
  }
  if (cur.trim() !== '') items.push(cur.trim());
  return items;
}

function findMappingColon(text) {
  let quote = '';
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quote === "'") {
      if (c === "'" && text[i + 1] === "'") { i += 1; continue; }
      if (c === "'") quote = '';
      continue;
    }
    if (quote === '"') {
      if (c === '\\') { i += 1; continue; }
      if (c === '"') quote = '';
      continue;
    }
    if ((c === "'" || c === '"') && canStartYamlQuote(text, i)) { quote = c; continue; }
    if (c === '{' || c === '[') { depth += 1; continue; }
    if (c === '}' || c === ']') { depth -= 1; continue; }
    if (c === ':' && depth === 0) {
      const next = text[i + 1];
      if (next === undefined || next === ' ' || next === '\t') return i;
    }
  }
  return -1;
}

function parseYamlScalar(raw) {
  const text = raw.trim();
  if (text === '' || text === 'null' || text === '~') return null;
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    try { return JSON.parse(text); } catch { return text.slice(1, -1); }
  }
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) {
    return text.slice(1, -1).replaceAll("''", "'");
  }
  if (text.startsWith('{') && text.endsWith('}')) {
    const inner = text.slice(1, -1).trim();
    const out = {};
    if (!inner) return out;
    for (const part of splitFlowItems(inner)) {
      const colon = findMappingColon(part);
      if (colon === -1) continue;
      const key = String(parseYamlScalar(part.slice(0, colon)));
      const val = parseYamlScalar(part.slice(colon + 1));
      out[key] = val;
    }
    return out;
  }
  if (text.startsWith('[') && text.endsWith(']')) {
    const inner = text.slice(1, -1).trim();
    if (!inner) return [];
    return splitFlowItems(inner).map((item) => parseYamlScalar(item));
  }
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(text)) {
    const num = Number(text);
    if (Number.isFinite(num)) return num;
  }
  return text;
}

export function parseSimpleYaml(text) {
  const trimmed = text.trim();
  if (!trimmed) return {};
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return JSON.parse(trimmed);
  }
  const rawLines = text.replace(/\r\n/g, '\n').split('\n');
  let idx = 0;

  function isSeqItem(content) {
    return content === '-' || content.startsWith('- ');
  }

  function peekLine() {
    while (idx < rawLines.length) {
      const raw = rawLines[idx];
      const clean = stripYamlComment(raw).replace(/\s+$/, '');
      const cleanTrimmed = clean.trim();
      if (!cleanTrimmed || cleanTrimmed === '---' || cleanTrimmed === '...') {
        idx += 1;
        continue;
      }
      const indent = clean.match(/^ */)[0].length;
      return { indent, content: clean.slice(indent), raw, index: idx };
    }
    return null;
  }

  function readBlockScalar(parentIndent, header) {
    const folded = header.startsWith('>');
    const chomp = header.includes('-') ? 'strip' : header.includes('+') ? 'keep' : 'clip';
    const explicitMatch = header.match(/(\d+)/);
    let contentIndent = explicitMatch ? parentIndent + Number.parseInt(explicitMatch[1], 10) : null;
    const collected = [];
    while (idx < rawLines.length) {
      const raw = rawLines[idx];
      if (/^[ \t]*$/.test(raw)) {
        collected.push('');
        idx += 1;
        continue;
      }
      const indent = raw.match(/^ */)[0].length;
      if (contentIndent === null) {
        if (indent <= parentIndent) break;
        contentIndent = indent;
      } else if (indent < contentIndent) {
        break;
      }
      collected.push(raw.slice(contentIndent));
      idx += 1;
    }
    if (chomp !== 'keep') {
      while (collected.length > 0 && collected[collected.length - 1] === '') {
        collected.pop();
      }
    }
    return collected.join(folded ? ' ' : '\n');
  }

  function parseBlock(minIndent) {
    const first = peekLine();
    if (!first || first.indent < minIndent) return null;
    const baseIndent = first.indent;
    if (isSeqItem(first.content)) {
      const arr = [];
      while (true) {
        const line = peekLine();
        if (!line || line.indent !== baseIndent || !isSeqItem(line.content)) break;
        const afterDash = line.content.slice(1);
        const leadingSpaces = afterDash.match(/^ */)[0].length;
        const itemKeyIndent = baseIndent + 1 + leadingSpaces;
        const rest = afterDash.trim();
        idx += 1;
        if (!rest) {
          arr.push(parseBlock(baseIndent + 1));
        } else {
          const colon = findMappingColon(rest);
          if (colon !== -1 && !rest.startsWith('{') && !rest.startsWith('[')) {
            const obj = {};
            const k = String(parseYamlScalar(rest.slice(0, colon)));
            const vRaw = rest.slice(colon + 1).trim();
            if (/^[|>][+-]?\d*$/.test(vRaw)) {
              obj[k] = readBlockScalar(itemKeyIndent, vRaw);
            } else if (vRaw) {
              obj[k] = parseYamlScalar(vRaw);
            } else {
              const next = peekLine();
              if (next && (next.indent > itemKeyIndent || (next.indent === itemKeyIndent && isSeqItem(next.content)))) {
                obj[k] = parseBlock(next.indent);
              } else {
                obj[k] = null;
              }
            }
            const sibling = peekLine();
            if (sibling && sibling.indent > baseIndent && !isSeqItem(sibling.content)) {
              const extra = parseBlock(sibling.indent);
              if (isPlainObject(extra)) Object.assign(obj, extra);
            }
            arr.push(obj);
          } else {
            arr.push(parseYamlScalar(rest));
          }
        }
      }
      return arr;
    }

    const obj = {};
    while (true) {
      const line = peekLine();
      if (!line || line.indent !== baseIndent) break;
      if (isSeqItem(line.content)) break;
      const colon = findMappingColon(line.content);
      if (colon === -1) { idx += 1; continue; }
      const key = String(parseYamlScalar(line.content.slice(0, colon)));
      const valueText = line.content.slice(colon + 1).trim();
      idx += 1;
      if (/^[|>][+-]?\d*$/.test(valueText)) {
        obj[key] = readBlockScalar(baseIndent, valueText);
      } else if (valueText === '') {
        const next = peekLine();
        if (next && (next.indent > baseIndent || (next.indent === baseIndent && isSeqItem(next.content)))) {
          obj[key] = parseBlock(next.indent);
        } else {
          obj[key] = null;
        }
      } else {
        obj[key] = parseYamlScalar(valueText);
      }
    }
    return obj;
  }

  return parseBlock(0) ?? {};
}

function mergeOverlayPlain(base, local) {
  if (!isPlainObject(base)) return isPlainObject(local) ? { ...local } : {};
  if (!isPlainObject(local)) return { ...base };
  const out = { ...base };
  for (const [key, val] of Object.entries(local)) {
    if (val === undefined) continue;
    if (isPlainObject(out[key]) && isPlainObject(val)) {
      out[key] = mergeOverlayPlain(out[key], val);
    } else {
      out[key] = val;
    }
  }
  return out;
}

export function readFactoryMergedYaml(repo) {
  const path = join(resolve(repo), '.factory', 'factory.yaml');
  if (!existsSync(path)) {
    return { exists: false, path, parsed: {} };
  }
  let parsed;
  try {
    parsed = parseSimpleYaml(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new EngineError('invalid_factory_config', `${path}: failed to parse factory.yaml (${err instanceof Error ? err.message : String(err)})`);
  }
  const localPath = join(resolve(repo), '.factory', 'local.yaml');
  if (existsSync(localPath)) {
    try {
      const localParsed = parseSimpleYaml(readFileSync(localPath, 'utf8'));
      if (isPlainObject(localParsed)) {
        parsed = mergeOverlayPlain(parsed, localParsed);
      }
    } catch (err) {
      throw new EngineError('invalid_factory_config', `${localPath}: failed to parse local.yaml (${err instanceof Error ? err.message : String(err)})`);
    }
  }
  return { exists: true, path, parsed };
}

export function readFactoryRuntimeProvider(repo) {
  if (typeof repo !== 'string' || !repo.trim()) return null;
  const { exists, parsed } = readFactoryMergedYaml(repo);
  if (!exists) return null;
  const bound = isPlainObject(parsed?.bind) ? parsed.bind.runtime : null;
  if (typeof bound !== 'string' || !bound.trim()) return null;
  return normalizeRuntimeProvider(bound.trim());
}

export function readFactoryPersistConfig(repo) {
  const { exists, path, parsed } = readFactoryMergedYaml(repo);
  if (!exists) {
    return { exists: false, path, defaults: {}, agents: {} };
  }
  const persist = isPlainObject(parsed?.persist) ? parsed.persist : {};
  const defaults = isPlainObject(persist.defaults) ? { ...persist.defaults } : {};
  const agents = {};
  if (isPlainObject(persist.agents)) {
    for (const [role, raw] of Object.entries(persist.agents)) {
      if (typeof raw === 'string' && raw.trim()) {
        agents[role] = { amg_agent: raw.trim() };
      } else if (isPlainObject(raw)) {
        agents[role] = { ...raw };
      }
    }
  }
  return { exists: true, path, defaults, agents };
}

function firstNonEmpty(...values) {
  for (const v of values) {
    if (typeof v === 'string' && v.trim() !== '') return v.trim();
  }
  return null;
}

/**
 * Resolve runtime configuration for a persistent role.
 * Precedence: CLI flags > persist.agents.<role> > persist.defaults > host inheritance
 * (ONLY when explicitly "inherit" and parent env/flag provides it) > fail closed.
 */
export function resolveRoleRuntimeConfig({ role, cli = {}, persist = null, repo = null, env = process.env }) {
  const loadedPersist = persist ?? (typeof repo === 'string' && repo.trim() ? readFactoryPersistConfig(repo) : { defaults: {}, agents: {} });
  const defaults = isPlainObject(loadedPersist?.defaults) ? loadedPersist.defaults : {};
  const rawAgent = loadedPersist?.agents?.[role];
  const agent = isPlainObject(rawAgent) ? rawAgent : {};

  const spawnMode = firstNonEmpty(cli.spawnMode, cli.spawn_mode, agent.spawn_mode, defaults.spawn_mode) ?? 'independent';
  if (!VALID_SPAWN_MODES.has(spawnMode)) {
    throw new EngineError('invalid_role_runtime', `invalid spawn_mode "${spawnMode}"; expected one of ${[...VALID_SPAWN_MODES].join(', ')}`);
  }

  const sessionMode = firstNonEmpty(cli.sessionMode, cli.session_mode, agent.session_mode, defaults.session_mode) ?? 'plain';
  if (!VALID_SESSION_MODES.has(sessionMode)) {
    throw new EngineError('invalid_role_runtime', `invalid session_mode "${sessionMode}"; expected one of ${[...VALID_SESSION_MODES].join(', ')}`);
  }

  const rawHarness = firstNonEmpty(cli.harness, agent.harness, defaults.harness);
  if (rawHarness !== null && !VALID_HARNESSES.has(rawHarness)) {
    throw new EngineError('invalid_role_runtime', `invalid harness "${rawHarness}"; expected one of ${[...VALID_HARNESSES].join(', ')}`);
  }

  let harness;
  if (rawHarness === 'inherit') {
    const inherited = firstNonEmpty(
      cli.hostHarness,
      env?.FACTORY_HOST_HARNESS,
      env?.FACTORY_PARENT_HARNESS,
      env?.ANTIGRAVITY_CONVERSATION_ID ? 'agy' : null,
    );
    if (!inherited || !CONCRETE_HARNESSES.has(inherited)) {
      throw new EngineError(
        'role_runtime_unresolved',
        `role "${role}" configured harness "inherit", but no host harness is available (set FACTORY_HOST_HARNESS or configure an explicit harness)`,
      );
    }
    harness = inherited;
  } else if (rawHarness !== null) {
    harness = rawHarness;
  } else if (spawnMode === 'in-swarm' || spawnMode === 'amg-new-session') {
    harness = 'agy';
  } else {
    throw new EngineError(
      'role_runtime_unresolved',
      `role "${role}" has no resolved harness; configure persist.agents.${role}.harness, persist.defaults.harness, or pass --harness`,
    );
  }

  if (spawnMode === 'in-swarm' && harness !== 'agy') {
    throw new EngineError('invalid_role_runtime', `spawn_mode "in-swarm" requires harness "agy", got "${harness}"`);
  }
  if (spawnMode === 'amg-new-session' && harness !== 'agy') {
    throw new EngineError('invalid_role_runtime', `spawn_mode "amg-new-session" requires harness "agy", got "${harness}"`);
  }

  const rawModel = firstNonEmpty(cli.model, agent.model, defaults.model);
  let model;
  if (rawModel === 'inherit') {
    const inherited = firstNonEmpty(cli.hostModel, env?.FACTORY_HOST_MODEL, env?.FACTORY_PARENT_MODEL);
    if (!inherited) {
      throw new EngineError(
        'role_model_required',
        `role "${role}" configured model "inherit", but no host model is available (set FACTORY_HOST_MODEL or configure an explicit model)`,
      );
    }
    model = inherited;
  } else if (rawModel !== null) {
    model = rawModel;
  } else {
    throw new EngineError(
      'role_model_required',
      `role "${role}" requires an explicit model; configure persist.agents.${role}.model, persist.defaults.model, or pass --model`,
    );
  }

  const rawEffort = firstNonEmpty(cli.effort, agent.effort, defaults.effort);
  let effort = null;
  if (rawEffort === 'inherit') {
    effort = firstNonEmpty(cli.hostEffort, env?.FACTORY_HOST_EFFORT, env?.FACTORY_PARENT_EFFORT);
  } else if (rawEffort !== null) {
    effort = rawEffort;
  }
  if (effort !== null && !VALID_EFFORTS.has(effort)) {
    throw new EngineError('invalid_role_runtime', `invalid effort "${effort}"; expected one of ${[...VALID_EFFORTS].join(', ')}`);
  }

  const rawTarget = firstNonEmpty(cli.target, agent.target, defaults.target);
  let target = null;
  if (rawTarget === 'inherit') {
    target = firstNonEmpty(cli.hostTarget, env?.FACTORY_HOST_TARGET, env?.FACTORY_PARENT_TARGET);
  } else if (rawTarget !== null) {
    target = rawTarget;
  }

  return {
    harness,
    spawn_mode: spawnMode,
    session_mode: sessionMode,
    model,
    effort,
    target,
  };
}

/**
 * The displayed task identity: the real external issue id when the run has one,
 * otherwise the real local run id. It is never invented and never becomes the
 * internal address, which stays the scoped hash below.
 */
export function taskIdentity(envelope) {
  const issue = typeof envelope.task_key === 'string' && envelope.task_key.trim()
    ? envelope.task_key.trim()
    : envelope.run_id;
  const title = typeof envelope.task_title === 'string' && envelope.task_title.trim() ? envelope.task_title : null;
  return { issue, title };
}

/** A target-side path: absolute POSIX, no control characters, never resolved here. */
function assertTargetPath(value, field) {
  if (typeof value !== 'string' || !value.startsWith('/') || /[\u0000\r\n]/.test(value))
    throw new EngineError('invalid_target_path', `${field} must be an absolute path on the execution target: ${JSON.stringify(value)}`);
  return value;
}

/**
 * The Tern address of one engine action. Identical after a restart and unique
 * even for long ids that share a printable prefix; a release locates the run by
 * exactly this key.
 */
export function runtimeIdFor(stateDir, runId, actionId) {
  const key = JSON.stringify([realpathSync(stateDir), runId, actionId]);
  return `factory-${createHash('sha256').update(key).digest('hex').slice(0, 32)}`;
}

/**
 * Give back the pane a finished action held. Its result is already applied, so a
 * release failure only leaves a residual pane: it never un-collects the result.
 */
export async function releaseRuntime(
  { stateDir, runId, actionId, repo = null, target = null, provider = null },
  release = null,
) {
  const runtime = normalizeRuntimeProvider(provider ?? readFactoryRuntimeProvider(repo));
  const releaseFn = release ?? (runtime === 'tmux' ? releaseTmuxSession : releaseTernSession);
  const id = runtimeIdFor(stateDir, runId, actionId);
  try {
    const data = await releaseFn({ id, project: repo ?? undefined, target: target ?? undefined });
    return { provider: runtime, run: id, ...data };
  } catch (err) {
    return {
      provider: runtime,
      run: id, released: [],
      error: { code: err?.code ?? 'runtime_release_failed', message: err instanceof Error ? err.message : String(err) },
    };
  }
}

export async function statusRuntime(
  { stateDir, runId, actionId, repo = null, target = null, provider = null },
  statusFn = null,
) {
  const runtime = normalizeRuntimeProvider(provider ?? readFactoryRuntimeProvider(repo));
  if (statusFn === null && runtime !== 'tmux') {
    throw new EngineError('runtime_unavailable', `statusRuntime helper is only implemented for tmux runtime (got "${runtime}")`);
  }
  const fn = statusFn ?? statusTmuxSession;
  const id = runtimeIdFor(stateDir, runId, actionId);
  const data = await fn({ id, project: repo ?? undefined, target: target ?? undefined });
  return { provider: runtime, id, ...data };
}

export async function sendRuntime(
  { stateDir, runId, actionId, text, enter = true, repo = null, target = null, provider = null },
  sendFn = null,
) {
  const runtime = normalizeRuntimeProvider(provider ?? readFactoryRuntimeProvider(repo));
  if (sendFn === null && runtime !== 'tmux') {
    throw new EngineError('runtime_unavailable', `sendRuntime helper is only implemented for tmux runtime (got "${runtime}")`);
  }
  const fn = sendFn ?? sendTmuxSession;
  const id = runtimeIdFor(stateDir, runId, actionId);
  const data = await fn({ id, text, enter, project: repo ?? undefined, target: target ?? undefined });
  return { provider: runtime, id, ...data };
}

export async function captureRuntime(
  { stateDir, runId, actionId, lines = 200, repo = null, target = null, provider = null },
  captureFn = null,
) {
  const runtime = normalizeRuntimeProvider(provider ?? readFactoryRuntimeProvider(repo));
  if (captureFn === null && runtime !== 'tmux') {
    throw new EngineError('runtime_unavailable', `captureRuntime helper is only implemented for tmux runtime (got "${runtime}")`);
  }
  const fn = captureFn ?? captureTmuxSession;
  const id = runtimeIdFor(stateDir, runId, actionId);
  const data = await fn({ id, lines, project: repo ?? undefined, target: target ?? undefined });
  return { provider: runtime, id, ...data };
}

export async function cancelRuntime(
  { stateDir, runId, actionId, repo = null, target = null, provider = null },
  cancelFn = null,
) {
  const runtime = normalizeRuntimeProvider(provider ?? readFactoryRuntimeProvider(repo));
  if (cancelFn === null && runtime !== 'tmux') {
    throw new EngineError('runtime_unavailable', `cancelRuntime helper is only implemented for tmux runtime (got "${runtime}")`);
  }
  const fn = cancelFn ?? cancelTmuxSession;
  const id = runtimeIdFor(stateDir, runId, actionId);
  const data = await fn({ id, project: repo ?? undefined, target: target ?? undefined });
  return { provider: runtime, id, ...data };
}

/** Prepare a provider request only; even a dry-run must not mutate run or provider state. */
export function buildLaunchPlan({ provider, envelope, stateDir, model = null }) {
  const boundProvider = envelope?.repo ? readFactoryRuntimeProvider(envelope.repo) : null;
  const runtime = normalizeRuntimeProvider(provider ?? boundProvider ?? envelope?.route?.runtime_provider);
  if (![envelope?.prompt, envelope?.run_id, envelope?.action_id, envelope?.repo, stateDir].every(
    (v) => typeof v === 'string' && v.trim() !== '',
  )) throw new EngineError('invalid_envelope', 'launch requires a prompt, run/action identity, repository and state directory');
  const harness = envelope.route?.harness ?? 'omp';
  if (!CONCRETE_HARNESSES.has(harness)) {
    throw new EngineError('runtime_unavailable', `${runtime} worker harness "${harness}" is not supported`);
  }
  const id = runtimeIdFor(stateDir, envelope.run_id, envelope.action_id);
  const route = model ?? envelope.route?.model;
  const effort = envelope.route?.effort ?? null;
  const sessionMode = envelope.route?.session_mode ?? 'plain';
  let command;
  let args;
  let prompt;
  if (harness === 'omp') {
    command = 'omp';
    args = modelArgs(route, effort);
    prompt = envelope.prompt;
  } else {
    const built = buildHarnessCommand({ harness, model: route, effort, sessionMode, prompt: envelope.prompt });
    command = built.command;
    args = built.args;
    prompt = built.prompt;
  }
  const { issue, title } = taskIdentity(envelope);
  const target = typeof envelope.target === 'string' && envelope.target.trim() ? envelope.target.trim() : null;
  // An explicit target moves the repo/worktree proof to that target (the
  // provider runs it there). Without one, the local linked-worktree gate still
  // applies, exactly as before.
  let project;
  let cwd;
  let repo = null;
  if (target === null) {
    const placement = requireIsolatedWorkspace({ repo: envelope.repo, worktree: envelope.worktree, purpose: 'dispatch --launch' });
    project = placement.repo;
    cwd = placement.worktree;
  } else {
    // The coordinator keeps its own checkout for workflow steps; the pane runs
    // on the target, so its worktree and repo are separate target-side paths.
    project = assertTargetPath(envelope.repo, 'repo');
    if (typeof envelope.target_worktree !== 'string' || !envelope.target_worktree.trim())
      throw new EngineError('target_worktree_required',
        `target "${target}" needs target_worktree (the absolute worktree path on that target); no local path is assumed`);
    cwd = assertTargetPath(envelope.target_worktree.trim(), 'target_worktree');
    repo = typeof envelope.target_repo === 'string' && envelope.target_repo.trim()
      ? assertTargetPath(envelope.target_repo.trim(), 'target_repo')
      : null;
    if (repo === null)
      throw new EngineError('target_repo_required',
        `target "${target}" needs target_repo (the absolute repo path on that target); no local path is assumed`);
  }
  const layout = {
    shape: 'task',
    issue,
    task_title: title,
    action: envelope.action_id,
    instance: typeof envelope.instance === 'string' && envelope.instance.trim() ? envelope.instance.trim() : null,
  };
  return {
    provider: runtime, id, target, project, cwd, repo, command,
    args, prompt, layout,
  };
}

export async function launchRuntime({ dryRun = false, ...options }, startSession = null) {
  const { provider, ...request } = buildLaunchPlan(options);
  if (dryRun) return { provider, ...request, dry_run: true, launched: false };
  const starter = startSession ?? (provider === 'tmux' ? startTmuxSession : startTernSession);
  try {
    const session = await starter({ ...request, reattachKey: request.id, layout: request.layout });
    return { provider, id: request.id, ...session, launched: session.status === 'created' };
  } catch (err) {
    throw new EngineError(err.code ?? 'runtime_launch_failed', err.message, err.details);
  }
}

const ROLE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

/**
 * A persistent role's own charter. Prefers project-defined charters under
 * `<repo>/.factory/agents/persistent/` before built-in Factory charters under
 * `<factory>/assets/agents/persistent/`. Never fabricates an asset.
 */
export function loadPersistentRole(role, repo = null) {
  if (typeof role !== 'string' || !ROLE_ID.test(role)) {
    throw new EngineError('invalid_role', `role must match ${ROLE_ID.source}: ${JSON.stringify(role)}`);
  }
  const builtInDir = resolve(import.meta.dirname, '..', '..', 'assets', 'agents', 'persistent');
  const projectDir = typeof repo === 'string' && repo.trim()
    ? resolve(repo, '.factory', 'agents', 'persistent')
    : null;
  const useProject = projectDir !== null && existsSync(join(projectDir, `${role}.md`));
  const dir = useProject ? projectDir : builtInDir;
  const charterPath = join(dir, `${role}.md`);
  if (!existsSync(charterPath)) throw new EngineError('unknown_role', `no persistent role charter at ${charterPath}`);
  let title = role;
  const projectAssetPath = projectDir !== null ? join(projectDir, `${role}.json`) : null;
  const assetPath = projectAssetPath && existsSync(projectAssetPath)
    ? projectAssetPath
    : join(builtInDir, `${role}.json`);
  if (existsSync(assetPath)) {
    try {
      const asset = JSON.parse(readFileSync(assetPath, 'utf8'));
      if (typeof asset?.title === 'string' && asset.title.trim()) title = asset.title.trim();
    } catch {
      throw new EngineError('corrupt_role_asset', `${assetPath}: invalid JSON`);
    }
  }
  return { id: role, title, text: readFileSync(charterPath, 'utf8').trim() };
}

/** One persistent role, planned according to its resolved spawn_mode and harness. */
export function buildRolePlan(options) {
  const {
    role, title = null, prompt, repo, cwd = null,
    harness = null, spawnMode = null, sessionMode = null, model = null, effort = null,
    instance = null, target = null, targetRepo = null,
    ownerId, persist = null, env = process.env,
  } = options;
  if (typeof prompt !== 'string' || prompt.trim() === '') {
    throw new EngineError('invalid_role_prompt', 'a role launch requires the role charter text');
  }
  if (typeof repo !== 'string' || repo.trim() === '') throw new EngineError('invalid_envelope', 'a role launch requires the project repository');
  const resolved = resolveRoleRuntimeConfig({
    role,
    cli: { harness, spawnMode, sessionMode, model, effort, target },
    persist,
    repo,
    env,
  });
  const cleanTitle = typeof title === 'string' && title.trim() ? title.trim() : null;

  if (resolved.spawn_mode === 'in-swarm') {
    return {
      provider: 'in-swarm',
      mode: 'in-swarm',
      spawn_mode: 'in-swarm',
      role,
      title: cleanTitle,
      harness: 'agy',
      model: resolved.model,
      effort: resolved.effort,
      session_mode: resolved.session_mode,
      prompt,
      swarm_add: {
        name: role,
        model: resolved.model,
        brief: prompt,
      },
    };
  }

  if (resolved.spawn_mode === 'amg-new-session') {
    const receiver = AMG_SESSION_RECEIVERS[resolved.session_mode];
    return {
      provider: 'amg-new-session',
      mode: 'amg-new-session',
      spawn_mode: 'amg-new-session',
      role,
      title: cleanTitle,
      harness: resolved.harness,
      session_mode: resolved.session_mode,
      receiver,
      model: resolved.model,
      effort: resolved.effort,
      target: resolved.target,
      prompt,
      amg_task_create: {
        receiver,
        role,
        model: resolved.model,
        ...(resolved.effort ? { effort: resolved.effort } : {}),
        session_mode: resolved.session_mode,
        ...(resolved.target ? { target: resolved.target } : {}),
        prompt,
      },
    };
  }

  const cmd = buildHarnessCommand({
    harness: resolved.harness,
    model: resolved.model,
    effort: resolved.effort,
    sessionMode: resolved.session_mode,
    prompt,
  });
  const selectedTarget = resolved.target;
  let project;
  let resolvedCwd;
  let repoOnTarget = null;
  if (selectedTarget === null) {
    project = realpathSync(resolve(repo));
    resolvedCwd = realpathSync(resolve(cwd ?? repo));
  } else if (selectedTarget === 'local') {
    project = realpathSync(resolve(repo));
    resolvedCwd = realpathSync(resolve(cwd ?? repo));
    repoOnTarget = typeof targetRepo === 'string' && targetRepo.trim()
      ? assertTargetPath(targetRepo.trim(), 'target_repo')
      : resolvedCwd;
  } else {
    project = assertTargetPath(repo, 'repo');
    if (typeof cwd !== 'string' || !cwd.trim())
      throw new EngineError('target_worktree_required',
        `a role on target "${selectedTarget}" needs --cwd (the project directory on that target)`);
    resolvedCwd = assertTargetPath(cwd.trim(), 'cwd');
    repoOnTarget = typeof targetRepo === 'string' && targetRepo.trim()
      ? assertTargetPath(targetRepo.trim(), 'target_repo')
      : resolvedCwd;
  }
  const runtimeProvider = normalizeRuntimeProvider(options.runtimeProvider ?? readFactoryRuntimeProvider(repo));
  return {
    provider: runtimeProvider,
    mode: 'independent',
    spawn_mode: 'independent',
    harness: resolved.harness,
    session_mode: resolved.session_mode,
    model: resolved.model,
    effort: resolved.effort,
    id: `role-${role}`,
    target: selectedTarget,
    project,
    cwd: resolvedCwd,
    repo: repoOnTarget,
    command: cmd.command,
    ...(ownerId === undefined ? {} : { ownerId }),
    args: cmd.args,
    prompt: cmd.prompt,
    layout: {
      shape: 'role',
      role,
      title: cleanTitle,
      action: role,
      instance: typeof instance === 'string' && instance.trim() ? instance.trim() : null,
    },
  };
}

export async function launchRoleRuntime({ dryRun = false, ...options }, startSession = null) {
  const plan = buildRolePlan(options);
  if (plan.mode === 'in-swarm' || plan.mode === 'amg-new-session') {
    return { ...plan, ...(dryRun ? { dry_run: true } : {}), launched: false };
  }
  const {
    provider, mode: _mode, spawn_mode: _spawnMode, harness: _harness,
    session_mode: _sessionMode, model: _model, effort: _effort, ...request
  } = plan;
  if (dryRun) return { ...plan, dry_run: true, launched: false };
  const starter = startSession ?? (provider === 'tmux' ? startTmuxSession : startTernSession);
  try {
    const session = await starter({ ...request, reattachKey: request.id, layout: request.layout });
    return {
      provider,
      mode: plan.mode,
      spawn_mode: plan.spawn_mode,
      harness: plan.harness,
      session_mode: plan.session_mode,
      model: plan.model,
      effort: plan.effort,
      id: request.id,
      ...session,
      launched: session.status === 'created',
    };
  } catch (err) {
    throw new EngineError(err.code ?? 'runtime_launch_failed', err.message, err.details);
  }
}
