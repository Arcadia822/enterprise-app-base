import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

export const WORKFLOW_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
export const VERSION_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$/;
export const NODE_KINDS = new Set(['script', 'agent', 'subagent', 'gateway', 'human_gate', 'end']);
export const TERMINAL_KINDS = new Set(['completed', 'failed', 'cancelled']);

export class EngineError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'EngineError';
    this.code = code;
    this.details = details;
  }
}

export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function inside(root, target) {
  const rel = relative(root, target);
  return rel.length > 0 && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function defaultBuiltinWorkflowsDir() {
  return resolve(import.meta.dirname, '..', '..', 'workflows');
}

export function defaultGlobalWorkflowsDir() {
  const home = process.env.FACTORY_HOME?.trim() || homedir();
  return join(resolve(home), '.factory', 'workflows');
}

export function validateWorkflowGraph(raw, sourcePath = '<memory>') {
  if (!isPlainObject(raw)) {
    throw new EngineError('invalid_workflow_graph', `${sourcePath}: workflow must be a JSON object`);
  }
  if (typeof raw.id !== 'string' || !WORKFLOW_ID_PATTERN.test(raw.id)) {
    throw new EngineError('invalid_workflow_graph', `${sourcePath}: invalid workflow id ${JSON.stringify(raw.id)}`);
  }
  if (typeof raw.version !== 'string' || !VERSION_PATTERN.test(raw.version)) {
    throw new EngineError('invalid_workflow_graph', `${sourcePath}: invalid semver version ${JSON.stringify(raw.version)}`);
  }
  if (typeof raw.title !== 'string' || raw.title.trim() === '') {
    throw new EngineError('invalid_workflow_graph', `${sourcePath}: title must be a non-empty string`);
  }
  if (typeof raw.start !== 'string' || raw.start.trim() === '') {
    throw new EngineError('invalid_workflow_graph', `${sourcePath}: start node id is required`);
  }
  if (!isPlainObject(raw.nodes) || Object.keys(raw.nodes).length === 0) {
    throw new EngineError('invalid_workflow_graph', `${sourcePath}: nodes must be a non-empty object`);
  }
  if (!(raw.start in raw.nodes)) {
    throw new EngineError('invalid_workflow_graph', `${sourcePath}: start node ${JSON.stringify(raw.start)} not found in nodes`);
  }

  const nodeIds = new Set(Object.keys(raw.nodes));
  const checkRef = (fromId, field, target) => {
    if (target === undefined) return;
    if (typeof target !== 'string' || !nodeIds.has(target)) {
      throw new EngineError(
        'invalid_workflow_graph',
        `${sourcePath}: node "${fromId}".${field} references unknown node ${JSON.stringify(target)}`,
      );
    }
  };

  let hasEndNode = false;
  for (const [id, node] of Object.entries(raw.nodes)) {
    if (!isPlainObject(node)) {
      throw new EngineError('invalid_workflow_graph', `${sourcePath}: node "${id}" must be an object`);
    }
    if (typeof node.kind !== 'string' || !NODE_KINDS.has(node.kind)) {
      throw new EngineError('invalid_workflow_graph', `${sourcePath}: node "${id}" has unsupported kind ${JSON.stringify(node.kind)}`);
    }
    if (typeof node.title !== 'string' || node.title.trim() === '') {
      throw new EngineError('invalid_workflow_graph', `${sourcePath}: node "${id}" requires a non-empty title`);
    }

    switch (node.kind) {
      case 'script':
        if (typeof node.cmd !== 'string' || node.cmd.trim() === '') {
          throw new EngineError('invalid_workflow_graph', `${sourcePath}: script node "${id}" requires cmd`);
        }
        if (typeof node.next !== 'string') {
          throw new EngineError('invalid_workflow_graph', `${sourcePath}: script node "${id}" requires next`);
        }
        checkRef(id, 'next', node.next);
        checkRef(id, 'on_fail', node.on_fail);
        break;

      case 'agent':
        if (typeof node.prompt !== 'string' || node.prompt.trim() === '') {
          throw new EngineError('invalid_workflow_graph', `${sourcePath}: agent node "${id}" requires prompt`);
        }
        if (typeof node.next !== 'string') {
          throw new EngineError('invalid_workflow_graph', `${sourcePath}: agent node "${id}" requires next`);
        }
        checkRef(id, 'next', node.next);
        checkRef(id, 'on_fail', node.on_fail);
        checkRef(id, 'on_blocked', node.on_blocked);
        break;

      case 'subagent':
        if (typeof node.subagent !== 'string' || node.subagent.trim() === '') {
          throw new EngineError('invalid_workflow_graph', `${sourcePath}: subagent node "${id}" requires subagent`);
        }
        if (typeof node.prompt !== 'string' || node.prompt.trim() === '') {
          throw new EngineError('invalid_workflow_graph', `${sourcePath}: subagent node "${id}" requires prompt`);
        }
        if (typeof node.next !== 'string') {
          throw new EngineError('invalid_workflow_graph', `${sourcePath}: subagent node "${id}" requires next`);
        }
        checkRef(id, 'next', node.next);
        checkRef(id, 'on_findings', node.on_findings);
        checkRef(id, 'on_fail', node.on_fail);
        break;

      case 'gateway':
        if (!Array.isArray(node.branches) || node.branches.length === 0) {
          throw new EngineError('invalid_workflow_graph', `${sourcePath}: gateway node "${id}" requires non-empty branches`);
        }
        for (const [idx, br] of node.branches.entries()) {
          if (!isPlainObject(br) || typeof br.when !== 'string' || typeof br.target !== 'string') {
            throw new EngineError('invalid_workflow_graph', `${sourcePath}: gateway "${id}".branches[${idx}] invalid`);
          }
          if (br.max_visits !== undefined && (!Number.isInteger(br.max_visits) || br.max_visits < 1)) {
            throw new EngineError('invalid_workflow_graph', `${sourcePath}: gateway "${id}".branches[${idx}].max_visits must be >= 1`);
          }
          checkRef(id, `branches[${idx}].target`, br.target);
        }
        break;

      case 'human_gate':
        if (typeof node.ask !== 'string' || node.ask.trim() === '') {
          throw new EngineError('invalid_workflow_graph', `${sourcePath}: human_gate "${id}" requires ask`);
        }
        if (!Array.isArray(node.options) || node.options.length === 0) {
          throw new EngineError('invalid_workflow_graph', `${sourcePath}: human_gate "${id}" requires non-empty options`);
        }
        if (typeof node.next !== 'string') {
          throw new EngineError('invalid_workflow_graph', `${sourcePath}: human_gate "${id}" requires next`);
        }
        checkRef(id, 'next', node.next);
        checkRef(id, 'on_reject', node.on_reject);
        if (node.next_by_option !== undefined) {
          if (!isPlainObject(node.next_by_option)) {
            throw new EngineError('invalid_workflow_graph', `${sourcePath}: human_gate "${id}".next_by_option must be object`);
          }
          for (const [opt, target] of Object.entries(node.next_by_option)) {
            checkRef(id, `next_by_option.${opt}`, target);
          }
        }
        break;

      case 'end':
        hasEndNode = true;
        if (typeof node.terminal !== 'string' || !TERMINAL_KINDS.has(node.terminal)) {
          throw new EngineError('invalid_workflow_graph', `${sourcePath}: end node "${id}" terminal must be completed|failed|cancelled`);
        }
        break;
    }
  }

  if (!hasEndNode) {
    throw new EngineError('invalid_workflow_graph', `${sourcePath}: workflow must define at least one end node`);
  }

  // Reject unguarded cycles composed solely of synchronous nodes (script/gateway)
  // so a bad graph cannot spin infinitely inside stepUntilWait.
  detectUnguardedSyncCycle(raw, sourcePath);

  return raw;
}

function detectUnguardedSyncCycle(graph, sourcePath) {
  const visiting = new Set();
  const visited = new Set();

  const syncEdges = (nodeId) => {
    const node = graph.nodes[nodeId];
    if (node.kind === 'script') {
      return [node.next, node.on_fail].filter(Boolean);
    }
    if (node.kind === 'gateway') {
      return node.branches
        .filter((br) => br.max_visits === undefined)
        .map((br) => br.target);
    }
    return [];
  };

  const dfs = (nodeId) => {
    if (visiting.has(nodeId)) {
      throw new EngineError(
        'invalid_workflow_graph',
        `${sourcePath}: unguarded synchronous cycle detected at node "${nodeId}" (add max_visits on gateway loop branch)`,
      );
    }
    if (visited.has(nodeId)) return;
    visiting.add(nodeId);
    for (const nextId of syncEdges(nodeId)) {
      dfs(nextId);
    }
    visiting.delete(nodeId);
    visited.add(nodeId);
  };

  for (const id of Object.keys(graph.nodes)) {
    dfs(id);
  }
}

export function loadWorkflowGraph(idOrPath, options = {}) {
  if (typeof idOrPath !== 'string' || idOrPath.trim() === '') {
    throw new EngineError('invalid_workflow_id', 'workflow id or path is required');
  }

  if (idOrPath.endsWith('.json') || idOrPath.includes('/') || idOrPath.includes('\\')) {
    const abs = resolve(idOrPath);
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      throw new EngineError('workflow_not_found', `workflow graph file not found: ${abs}`);
    }
    const rawText = readFileSync(abs, 'utf8');
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      throw new EngineError('workflow_parse_error', `${abs}: invalid JSON (${err.message})`);
    }
    const graph = validateWorkflowGraph(parsed, abs);
    return {
      graph,
      source: { layer: 'explicit', path: abs, sha256: sha256(rawText) },
    };
  }

  if (!WORKFLOW_ID_PATTERN.test(idOrPath)) {
    throw new EngineError('invalid_workflow_id', `workflow id must match ^[a-z0-9][a-z0-9-]*$: ${idOrPath}`);
  }

  const repo = resolve(options.repo ?? process.cwd());
  const globalDir = resolve(options.globalDir ?? defaultGlobalWorkflowsDir());
  const builtinDir = resolve(options.builtinDir ?? defaultBuiltinWorkflowsDir());
  const layers = [
    { layer: 'project', container: repo, dir: join(repo, '.factory', 'workflows') },
    { layer: 'global', container: options.globalDir ? globalDir : resolve(process.env.FACTORY_HOME?.trim() || homedir(), '.factory'), dir: globalDir },
    { layer: 'builtin', container: options.builtinDir ? builtinDir : resolve(import.meta.dirname, '..', '..'), dir: builtinDir },
  ];

  const searched = [];
  for (const item of layers) {
    const candidate = join(item.dir, `${idOrPath}.graph.json`);
    searched.push(candidate);
    if (!existsSync(candidate)) continue;
    const real = realpathSync(candidate);
    if (!inside(realpathSync(item.container), real)) {
      throw new EngineError('workflow_path_escape', `${candidate} escapes ${item.container}`);
    }
    const rawText = readFileSync(real, 'utf8');
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      throw new EngineError('workflow_parse_error', `${real}: invalid JSON (${err.message})`);
    }
    const graph = validateWorkflowGraph(parsed, real);
    if (graph.id !== idOrPath) {
      throw new EngineError('invalid_workflow_graph', `${real}: graph id "${graph.id}" does not match filename "${idOrPath}"`);
    }
    return {
      graph,
      source: { layer: item.layer, path: real, sha256: sha256(rawText) },
    };
  }

  throw new EngineError('workflow_not_found', `workflow "${idOrPath}" not found in: ${searched.join(', ')}`);
}

export function listWorkflowGraphs(options = {}) {
  const repo = resolve(options.repo ?? process.cwd());
  const globalDir = resolve(options.globalDir ?? defaultGlobalWorkflowsDir());
  const builtinDir = resolve(options.builtinDir ?? defaultBuiltinWorkflowsDir());
  const layers = [
    { layer: 'project', container: repo, dir: join(repo, '.factory', 'workflows') },
    { layer: 'global', container: options.globalDir ? globalDir : resolve(process.env.FACTORY_HOME?.trim() || homedir(), '.factory'), dir: globalDir },
    { layer: 'builtin', container: options.builtinDir ? builtinDir : resolve(import.meta.dirname, '..', '..'), dir: builtinDir },
  ];

  const seen = new Map();
  for (const item of layers) {
    if (!existsSync(item.dir)) continue;
    const realDir = realpathSync(item.dir);
    for (const entry of readdirSync(realDir, { withFileTypes: true })) {
      if (!entry.name.endsWith('.graph.json') || entry.name.startsWith('.')) continue;
      const id = entry.name.slice(0, -'.graph.json'.length);
      if (!WORKFLOW_ID_PATTERN.test(id) || seen.has(id)) continue;
      try {
        const loaded = loadWorkflowGraph(id, options);
        seen.set(id, {
          id,
          title: loaded.graph.title,
          version: loaded.graph.version,
          layer: loaded.source.layer,
          path: loaded.source.path,
        });
      } catch (err) {
        seen.set(id, {
          id,
          layer: item.layer,
          error: err instanceof EngineError ? `${err.code}: ${err.message}` : String(err),
        });
      }
    }
  }
  return [...seen.values()].sort((a, b) => a.id.localeCompare(b.id));
}
