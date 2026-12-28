import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { EngineError, isPlainObject } from './schema.mjs';

export const AGY_SESSION_MODES = ['plain', 'swarm', 'teamwork'];
export const TASK_TIERS = ['extreme', 'hard', 'normal', 'simple'];
const TASK_TIER_SET = new Set(TASK_TIERS);
export const AGY_SESSION_MODE_RECEIVERS = {
  plain: 'agent:agy',
  swarm: 'agent:agy-swarm',
  teamwork: 'agent:agy-teamwork',
};

export function resolveAgyReceiver(sessionMode = 'plain') {
  const receiver = AGY_SESSION_MODE_RECEIVERS[sessionMode];
  if (!receiver) {
    throw new EngineError('invalid_session_mode', `invalid agy session_mode "${sessionMode}"; expected plain, swarm, or teamwork`);
  }
  return receiver;
}

export const DEFAULT_ROUTING_POLICY = {
  version: 1,
  default_tier: 'normal',
  tiers: {
    extreme: {
      harness: 'agy',
      mode: 'swarm',
      model: 'gemini-4-neon-high',
      worker_model: 'gemini-4-hydrogen-high',
      effort: 'xhigh',
    },
    hard: {
      harness: 'agy',
      mode: 'swarm',
      model: 'gemini-4-neon-high',
      worker_model: 'gemini-4-hydrogen-high',
      effort: 'high',
    },
    normal: {
      harness: 'agy',
      mode: 'plain',
      model: 'gemini-4-hydrogen-high',
      effort: 'medium',
    },
    simple: {
      harness: 'agy',
      mode: 'plain',
      model: 'gemini-4-hydrogen-medium',
      effort: 'low',
    },
  },
  defaults: {
    runtime_provider: 'local',
    harness: 'omp',
    model: 'magpie/group/role-standard:high',
    family: 'gpt',
  },
  harnesses: {
    omp: {
      runtime_provider: 'tern',
      command: 'omp',
    },
    agy: {
      runtime_provider: 'tern',
      command: 'agy',
      session_modes: {
        plain: { prompt_prefix: '', amg_receiver: 'agent:agy' },
        swarm: { prompt_prefix: '/swarm ', amg_receiver: 'agent:agy-swarm' },
        teamwork: { prompt_prefix: '/teamwork ', amg_receiver: 'agent:agy-teamwork' },
      },
    },
    codex: {
      runtime_provider: 'tern',
      command: 'codex',
    },
    'claude-code': {
      runtime_provider: 'tern',
      command: 'claude',
    },
    hermes: {
      runtime_provider: 'external',
      command: 'hermes',
    },
  },
  families: {
    claude: {
      harness: 'omp',
      model: 'magpie/group/role-claude:high',
    },
    gpt: {
      harness: 'omp',
      model: 'magpie/group/role-gpt:high',
    },
    gemini: {
      harness: 'omp',
      model: 'magpie/group/role-gemini:high',
    },
  },
  cross_family_order: ['claude', 'gpt', 'gemini'],
  rules: [],
};

export function loadRoutingPolicy(options = {}) {
  const repo = resolve(options.repo ?? process.cwd());
  const home = resolve(process.env.FACTORY_HOME?.trim() || homedir());
  const builtin = resolve(import.meta.dirname, '..', '..', 'assets', 'policies', 'routing.json');

  const candidates = [
    join(repo, '.factory', 'policies', 'routing.json'),
    join(home, '.factory', 'policies', 'routing.json'),
    builtin,
  ];

  for (const path of candidates) {
    if (!existsSync(path)) continue;
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(path, 'utf8'));
    } catch (err) {
      throw new EngineError('invalid_routing_policy', `${path}: invalid JSON (${err.message})`);
    }
    if (!isPlainObject(parsed) || !isPlainObject(parsed.defaults)) {
      throw new EngineError('invalid_routing_policy', `${path}: routing policy requires defaults object`);
    }
    return { policy: parsed, source: path };
  }

  return { policy: DEFAULT_ROUTING_POLICY, source: '<builtin-default>' };
}

function matchesRule(match, ctx) {
  if (!isPlainObject(match)) return false;
  if (match.workflow !== undefined && match.workflow !== ctx.workflowId) return false;
  if (match.node !== undefined && match.node !== ctx.nodeId) return false;
  if (match.kind !== undefined && match.kind !== ctx.node.kind) return false;
  if (match.subagent !== undefined && match.subagent !== ctx.node.subagent) return false;
  if (match.role !== undefined && match.role !== ctx.node.role) return false;
  if (match.harness !== undefined && match.harness !== (ctx.node.harness ?? ctx.vars?.harness)) return false;
  if (match.session_mode !== undefined && match.session_mode !== (ctx.node.session_mode ?? ctx.vars?.session_mode)) return false;
  return true;
}

export function resolveNodeRoute(policyInput, ctx = {}) {
  const policy = isPlainObject(policyInput) ? policyInput : DEFAULT_ROUTING_POLICY;
  const defaults = isPlainObject(policy.defaults) ? policy.defaults : DEFAULT_ROUTING_POLICY.defaults;
  const harnesses = isPlainObject(policy.harnesses) ? policy.harnesses : DEFAULT_ROUTING_POLICY.harnesses;
  const rules = Array.isArray(policy.rules) ? policy.rules : [];

  const matched = rules.find((rule) => matchesRule(rule.match, ctx));
  const requestedTier = ctx.node?.tier ?? ctx.vars?.tier ?? matched?.tier;
  let tierSpec = null;
  if (requestedTier !== undefined && requestedTier !== null) {
    if (typeof requestedTier !== 'string' || !TASK_TIER_SET.has(requestedTier)) {
      throw new EngineError(
        'invalid_tier',
        `invalid tier ${JSON.stringify(requestedTier)}; expected extreme, hard, normal, or simple`,
      );
    }
    const projectTiers = isPlainObject(ctx.factoryModelPolicy?.tiers) ? ctx.factoryModelPolicy.tiers : null;
    const policyTiers = isPlainObject(policy.tiers) ? policy.tiers : null;
    const candidate =
      (projectTiers && isPlainObject(projectTiers[requestedTier]) ? projectTiers[requestedTier] : null) ??
      (policyTiers && isPlainObject(policyTiers[requestedTier]) ? policyTiers[requestedTier] : null) ??
      DEFAULT_ROUTING_POLICY.tiers[requestedTier];
    if (isPlainObject(candidate)) {
      tierSpec = candidate;
    }
  }

  const harness = ctx.node?.harness ?? matched?.harness ?? tierSpec?.harness ?? defaults.harness;
  const harnessSpec = isPlainObject(harnesses?.[harness])
    ? harnesses[harness]
    : isPlainObject(DEFAULT_ROUTING_POLICY.harnesses?.[harness])
      ? DEFAULT_ROUTING_POLICY.harnesses[harness]
      : null;

  // Inherit tierSpec.mode unless an explicit node/rule harness override moved away from tierSpec.harness
  const tierModeAllowed = tierSpec?.mode !== undefined && (tierSpec.harness === undefined || harness === tierSpec.harness);
  const rawSessionMode =
    ctx.node?.session_mode ??
    matched?.session_mode ??
    (tierModeAllowed ? tierSpec.mode : undefined) ??
    defaults.session_mode;
  const rawEffort = ctx.node?.effort ?? matched?.effort ?? tierSpec?.effort ?? defaults.effort;
  const rawSpawnMode = ctx.node?.spawn_mode ?? matched?.spawn_mode ?? defaults.spawn_mode;
  const rawWorkerModel =
    ctx.node?.worker_model ??
    matched?.worker_model ??
    (harness === tierSpec?.harness || tierSpec?.harness === undefined ? tierSpec?.worker_model : undefined);
  const runtimeProvider =
    matched?.runtime_provider ??
    (tierSpec ? harnessSpec?.runtime_provider : undefined) ??
    defaults.runtime_provider;

  let resolved = {
    runtime_provider: runtimeProvider,
    harness,
    model: ctx.node?.model ?? matched?.model ?? tierSpec?.model ?? defaults.model,
    family: matched?.family ?? defaults.family,
    strategy: ctx.node?.strategy ?? matched?.strategy ?? 'default',
    rule_matched: matched?.id ?? null,
    ...(requestedTier !== undefined && requestedTier !== null ? { tier: requestedTier } : {}),
    ...(rawWorkerModel !== undefined ? { worker_model: rawWorkerModel } : {}),
    ...(rawSessionMode !== undefined ? { session_mode: rawSessionMode } : {}),
    ...(rawEffort !== undefined ? { effort: rawEffort } : {}),
    ...(rawSpawnMode !== undefined ? { spawn_mode: rawSpawnMode } : {}),
  };

  if (resolved.strategy === 'cross-family') {
    const avoidFamily = ctx.vars?.implementer_family ?? defaults.family;
    const order = Array.isArray(policy.cross_family_order)
      ? policy.cross_family_order
      : DEFAULT_ROUTING_POLICY.cross_family_order;
    const pickedFamily = order.find((fam) => fam !== avoidFamily);
    if (pickedFamily && isPlainObject(policy.families?.[pickedFamily])) {
      const famSpec = policy.families[pickedFamily];
      const nextHarness = famSpec.harness ?? resolved.harness;
      const nextHarnessSpec = isPlainObject(policy.harnesses?.[nextHarness])
        ? policy.harnesses[nextHarness]
        : tierSpec && isPlainObject(DEFAULT_ROUTING_POLICY.harnesses?.[nextHarness])
          ? DEFAULT_ROUTING_POLICY.harnesses[nextHarness]
          : null;
      const keepSessionMode = nextHarness === 'agy' || ctx.node?.session_mode !== undefined;
      resolved = {
        ...resolved,
        family: pickedFamily,
        harness: nextHarness,
        runtime_provider: famSpec.runtime_provider ?? nextHarnessSpec?.runtime_provider ?? resolved.runtime_provider,
        model: famSpec.model ?? resolved.model,
        ...(famSpec.session_mode !== undefined ? { session_mode: famSpec.session_mode } : {}),
        ...(famSpec.effort !== undefined ? { effort: famSpec.effort } : {}),
        ...(famSpec.spawn_mode !== undefined ? { spawn_mode: famSpec.spawn_mode } : {}),
      };
      if (!keepSessionMode && famSpec.session_mode === undefined) {
        delete resolved.session_mode;
      }
      if (nextHarness !== 'agy' && ctx.node?.worker_model === undefined) {
        delete resolved.worker_model;
      }
    }
  }

  if (resolved.harness === 'agy') {
    const sessionMode = resolved.session_mode ?? 'plain';
    resolved = {
      ...resolved,
      session_mode: sessionMode,
      amg_receiver: resolveAgyReceiver(sessionMode),
    };
  } else if (resolved.session_mode !== undefined) {
    if (resolved.session_mode === 'swarm' || resolved.session_mode === 'teamwork') {
      throw new EngineError(
        'invalid_session_mode',
        `session_mode "${resolved.session_mode}" is only allowed for harness "agy", got "${resolved.harness}"`,
      );
    }
    if (!AGY_SESSION_MODES.includes(resolved.session_mode)) {
      throw new EngineError('invalid_session_mode', `invalid session_mode "${resolved.session_mode}"; expected plain, swarm, or teamwork`);
    }
  }

  return resolved;
}
