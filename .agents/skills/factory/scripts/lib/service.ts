/**
 * Service domain rules shared by `service plan`, `service owner`,
 * `service claimable`, `doctor` and the host turn marker.
 *
 * Pure functions only: no I/O, no cross-turn state, no scheduling. Callers
 * gather external facts (task, runtime, repository) and pass them in.
 * See docs/design/factory-skillset.md §5.
 */
import { createHash } from 'node:crypto';
import { stableJson } from './adapter.ts';
import { CliError, EXIT } from './errors.ts';
import { isPlainObject } from './types.ts';

declare const serviceNameBrand: unique symbol;
declare const workflowRefBrand: unique symbol;
export type ServiceName = string & { readonly [serviceNameBrand]: true };
/** A bare native workflow id (`feature`, not `builtin/feature`); only `parseWorkflowRef` builds one. */
export type WorkflowRef = string & { readonly [workflowRefBrand]: true };

export type Wake = 'loop' | 'timer' | 'manual';
export type HostCapability = 'native_loop' | 'native_timer';
export type RunHarness = 'agy' | 'omp' | 'claude-code' | 'codex' | 'inherit';
export type RunSpawnMode = 'in-swarm' | 'independent' | 'amg-new-session';
export type RunSessionMode = 'plain' | 'swarm' | 'teamwork';
export type RunEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

const RUN_HARNESSES = new Set<string>(['agy', 'omp', 'claude-code', 'codex', 'inherit']);
const RUN_SPAWN_MODES = new Set<string>(['in-swarm', 'independent', 'amg-new-session']);
const RUN_SESSION_MODES = new Set<string>(['plain', 'swarm', 'teamwork']);
const RUN_EFFORTS = new Set<string>(['low', 'medium', 'high', 'xhigh', 'max']);

export interface ServiceDef {
  name: ServiceName;
  purpose: string;
  /**
   * Task-side scope. Present only while a task provider is bound: without one
   * there is no provider filter to pass through and no claim state to read.
   */
  intake?: {
    /** Task provider native filter; the core passes it through untouched. */
    select: Record<string, unknown>;
    claim: { by: 'agent'; state: string } | { by: 'automation' };
  };
  workflows: { ref: WorkflowRef; when: string }[];
  run: {
    wake: Wake;
    every?: string;
    target: string;
    /** 宿主/协调会话所在的 target；省略时等于 `target`。 */
    host_target?: string;
    capacity: number;
    /** 可选执行 harness（agy / omp / claude-code / codex / inherit）。 */
    harness?: RunHarness;
    /** 可选启动模式（independent / in-swarm / amg-new-session）。 */
    spawn_mode?: RunSpawnMode;
    /** 可选会话模式（plain / swarm / teamwork）。 */
    session_mode?: RunSessionMode;
    model: string;
    /** 可选推理强度（low / medium / high / xhigh / max）。 */
    effort?: RunEffort;
    /** workflow 阶段 → 模型；阶段未命中时用 `model`，规则见 `resolveStageModel`。 */
    model_by_stage?: Record<string, string>;
    roles: Record<string, string>;
    /** 覆盖顶层 `handoff_policy.default`。 */
    handoff_policy?: 'direct' | 'coordinator';
  };
  /**
   * Task key that carries this service's control requests. Only meaningful —
   * and only accepted — while a task provider is bound; without one, stopping
   * happens in the session that runs the service.
   */
  control_task?: string;
  conventions: string[];
  /** Actions removed from the default "everything automatic" grant. */
  permissions: { forbid: string[] };
}

/** What the config allows a service to rely on; every slot is optional. */
export interface ServiceBindings {
  /** `bind.task` is bound: intake scope and control_task are required. */
  taskBound: boolean;
}

const SERVICE_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const WORKFLOW_ID = /^[a-z0-9][a-z0-9-]*$/;

function invalid(path: string, message: string): CliError {
  return new CliError('invalid_config', `${path}: ${message}`, { exitCode: EXIT.usage });
}

export function parseServiceName(value: unknown, path = 'service'): ServiceName {
  if (typeof value !== 'string' || !SERVICE_NAME.test(value)) {
    throw invalid(path, '名称必须匹配 ^[a-z][a-z0-9-]{0,31}$');
  }
  return value as ServiceName;
}

/**
 * A workflow reference is a bare id resolved through the builtin / global /
 * project layers. A `<provider>/<id>` reference belongs to the retired provider
 * model and is refused here rather than silently reinterpreted.
 */
export function parseWorkflowRef(value: unknown, path = 'workflow'): { ref: WorkflowRef; id: string } {
  if (typeof value === 'string' && value.includes('/')) {
    throw invalid(path, `workflow 引用必须是裸 id（当前 ${JSON.stringify(value)}）；运行 factory-cli migrate --apply 归一旧 <provider>/<id> 引用`);
  }
  if (typeof value !== 'string' || !WORKFLOW_ID.test(value)) throw invalid(path, 'workflow 引用必须是裸 id，匹配 ^[a-z0-9][a-z0-9-]*$');
  return { ref: value as WorkflowRef, id: value };
}

function text(raw: Record<string, unknown>, key: string, path: string): string {
  const value = raw[key];
  if (typeof value !== 'string' || value.trim() === '') throw invalid(`${path}.${key}`, '必填且不能为空');
  return value;
}

/**
 * Validates one `services.<name>` entry of a version 2 config. Workflow refs are
 * bare native ids; their existence is a resolution-time question, not a static
 * one. Task-side fields (`intake`, `control_task`) exist exactly while a task
 * provider is bound — without one they would name a provider that cannot be
 * called, so declaring them is the error, not omitting them.
 */
export function parseService(
  name: string,
  raw: unknown,
  bindings: ServiceBindings,
): ServiceDef {
  const path = `services.${name}`;
  const serviceName = parseServiceName(name, path);
  if (!isPlainObject(raw)) throw invalid(path, 'service 必须是对象');

  let intake: ServiceDef['intake'];
  const rawIntake = raw.intake;
  if (!bindings.taskBound) {
    if (rawIntake !== undefined) throw invalid(`${path}.intake`, '声明了 intake 但没有绑定 bind.task：未绑定 task 的 service 没有 task provider 可筛选');
  } else {
    if (!isPlainObject(rawIntake) || !isPlainObject(rawIntake.select)) throw invalid(`${path}.intake.select`, '必须是 task provider 的原生筛选对象');
    const claimRaw = rawIntake.claim;
    let claim: { by: 'agent'; state: string } | { by: 'automation' };
    if (isPlainObject(claimRaw) && claimRaw.by === 'automation') {
      claim = { by: 'automation' };
    } else if (isPlainObject(claimRaw) && claimRaw.by === 'agent' && typeof claimRaw.state === 'string' && claimRaw.state !== '') {
      claim = { by: 'agent', state: claimRaw.state };
    } else {
      throw invalid(`${path}.intake.claim`, '必须是 {by: agent, state} 或 {by: automation}');
    }
    intake = { select: rawIntake.select, claim };
  }

  let controlTask: string | undefined;
  if (bindings.taskBound) {
    controlTask = text(raw, 'control_task', path);
  } else if (raw.control_task !== undefined) {
    throw invalid(`${path}.control_task`, '声明了 control_task 但没有绑定 bind.task：控制请求只能写进真实 task');
  }

  if (!Array.isArray(raw.workflows) || raw.workflows.length === 0) throw invalid(`${path}.workflows`, '至少一个 workflow');
  const workflows = raw.workflows.map((entry, index) => {
    const itemPath = `${path}.workflows[${index}]`;
    if (!isPlainObject(entry)) throw invalid(itemPath, '必须是 {ref, when}');
    const parsed = parseWorkflowRef(entry.ref, `${itemPath}.ref`);
    return { ref: parsed.ref, when: text(entry, 'when', itemPath) };
  });

  const run = raw.run;
  if (!isPlainObject(run)) throw invalid(`${path}.run`, '必填');
  if (run.wake !== 'loop' && run.wake !== 'timer' && run.wake !== 'manual') throw invalid(`${path}.run.wake`, '必须是 loop、timer 或 manual');
  if (run.wake === 'timer' && (typeof run.every !== 'string' || run.every === '')) throw invalid(`${path}.run.every`, 'wake: timer 时必填');
  if (!Number.isInteger(run.capacity) || (run.capacity as number) < 1) throw invalid(`${path}.run.capacity`, '必须是正整数');
  const roles = run.roles ?? {};
  if (!isPlainObject(roles) || !Object.values(roles).every((model) => typeof model === 'string' && model !== '')) {
    throw invalid(`${path}.run.roles`, '必须是 {角色: 模型} 映射');
  }
  if (run.host_target !== undefined && (typeof run.host_target !== 'string' || run.host_target.trim() === '')) {
    throw invalid(`${path}.run.host_target`, '必须是非空 target 名');
  }

  let modelByStage: Record<string, string> | undefined;
  if (run.model_by_stage !== undefined) {
    if (!isPlainObject(run.model_by_stage) || Object.keys(run.model_by_stage).length === 0) {
      throw invalid(`${path}.run.model_by_stage`, '必须是 {workflow 阶段: 模型} 映射，且至少一项');
    }
    for (const [stage, model] of Object.entries(run.model_by_stage)) {
      if (stage.trim() === '' || typeof model !== 'string' || model.trim() === '') {
        const stagePath = stage.trim() === '' ? `${path}.run.model_by_stage` : `${path}.run.model_by_stage.${stage}`;
        throw invalid(stagePath, '阶段与模型都必须是非空字符串');
      }
    }
    modelByStage = run.model_by_stage as Record<string, string>;
  }

  let harness: RunHarness | undefined;
  if (run.harness !== undefined) {
    if (typeof run.harness !== 'string' || !RUN_HARNESSES.has(run.harness)) {
      throw invalid(`${path}.run.harness`, '只能是 agy、omp、claude-code、codex 或 inherit');
    }
    harness = run.harness as RunHarness;
  }

  let spawnMode: RunSpawnMode | undefined;
  if (run.spawn_mode !== undefined) {
    if (typeof run.spawn_mode !== 'string' || !RUN_SPAWN_MODES.has(run.spawn_mode)) {
      throw invalid(`${path}.run.spawn_mode`, '只能是 in-swarm、independent 或 amg-new-session');
    }
    spawnMode = run.spawn_mode as RunSpawnMode;
  }

  let sessionMode: RunSessionMode | undefined;
  if (run.session_mode !== undefined) {
    if (typeof run.session_mode !== 'string' || !RUN_SESSION_MODES.has(run.session_mode)) {
      throw invalid(`${path}.run.session_mode`, '只能是 plain、swarm 或 teamwork');
    }
    sessionMode = run.session_mode as RunSessionMode;
  }

  let effort: RunEffort | undefined;
  if (run.effort !== undefined) {
    if (typeof run.effort !== 'string' || !RUN_EFFORTS.has(run.effort)) {
      throw invalid(`${path}.run.effort`, '只能是 low、medium、high、xhigh 或 max');
    }
    effort = run.effort as RunEffort;
  }

  let handoffPolicy: 'direct' | 'coordinator' | undefined;
  if (run.handoff_policy !== undefined) {
    if (run.handoff_policy !== 'direct' && run.handoff_policy !== 'coordinator') {
      throw invalid(`${path}.run.handoff_policy`, '只能是 direct 或 coordinator');
    }
    handoffPolicy = run.handoff_policy;
  }

  const conventions = raw.conventions ?? [];
  if (!Array.isArray(conventions) || !conventions.every((item) => typeof item === 'string')) throw invalid(`${path}.conventions`, '必须是字符串列表');

  const permissions = raw.permissions ?? {};
  if (!isPlainObject(permissions)) throw invalid(`${path}.permissions`, '必须是对象');
  const forbid = permissions.forbid ?? [];
  if (!Array.isArray(forbid) || !forbid.every((item) => typeof item === 'string')) throw invalid(`${path}.permissions.forbid`, '必须是动作名列表');

  return {
    name: serviceName,
    purpose: text(raw, 'purpose', path),
    ...(intake ? { intake } : {}),
    workflows,
    run: {
      wake: run.wake,
      ...(run.every !== undefined ? { every: run.every as string } : {}),
      target: text(run, 'target', `${path}.run`),
      ...(run.host_target !== undefined ? { host_target: run.host_target as string } : {}),
      capacity: run.capacity as number,
      ...(harness !== undefined ? { harness } : {}),
      ...(spawnMode !== undefined ? { spawn_mode: spawnMode } : {}),
      ...(sessionMode !== undefined ? { session_mode: sessionMode } : {}),
      model: text(run, 'model', `${path}.run`),
      ...(effort !== undefined ? { effort } : {}),
      ...(modelByStage !== undefined ? { model_by_stage: modelByStage } : {}),
      roles: roles as Record<string, string>,
      ...(handoffPolicy !== undefined ? { handoff_policy: handoffPolicy } : {}),
    },
    ...(controlTask !== undefined ? { control_task: controlTask } : {}),
    conventions: conventions as string[],
    permissions: { forbid: forbid as string[] },
  };
}

/**
 * Which model a worker runs one workflow stage on: `agent.model_by_stage[stage]`
 * when it names a non-empty model, otherwise the service's `run.model`
 * fallback. Adapters are separate processes and do not import this file; the
 * rule is kept here so core paths and tests resolve identically.
 */
export function resolveStageModel(agent: Record<string, unknown>, stage: string | undefined, fallback: string): string {
  if (stage === undefined) return fallback;
  const byStage = agent.model_by_stage;
  if (!isPlainObject(byStage)) return fallback;
  const model = byStage[stage];
  return typeof model === 'string' && model.trim() !== '' ? model : fallback;
}

/**
 * The service whose host applies config and external-automation changes.
 * Omitted means the only service; with more than one it must be named.
 */
export function resolveConfigWriter(services: readonly ServiceName[], configWriter: unknown): ServiceName {
  if (configWriter === undefined) {
    if (services.length === 1) return services[0];
    throw invalid('config_writer', '多于一个 service 时必填');
  }
  const name = parseServiceName(configWriter, 'config_writer');
  if (!services.includes(name)) throw invalid('config_writer', `${name} 不是已定义的 service`);
  return name;
}

export function hostRunId(project: string, service: ServiceName): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(project)) throw invalid('name', '项目名只能含字母、数字、- 与 _');
  return `svc.${project}.${service}`;
}

/** `service plan` mode; throws `host_unsupported` when wake needs a host capability the runtime lacks. */
export function decideMode(wake: Wake, once: boolean, hostCapabilities: readonly HostCapability[]): 'turn' | 'armed' {
  if (once || wake === 'manual') return 'turn';
  const needed: HostCapability = wake === 'loop' ? 'native_loop' : 'native_timer';
  if (hostCapabilities.includes(needed)) return 'armed';
  throw new CliError('host_unsupported', `runtime 没有声明 ${needed}；可用 --once 在当前会话推进一轮`);
}

// ---------------------------------------------------------------- ownership

/** External facts about one task, gathered by the caller from task provider and runtime. */
export interface TaskOwnershipFacts {
  key: string;
  /** Services whose `intake.select` query returned this task. */
  matched: readonly ServiceName[];
  /** Services named by not-yet-applied `include` requests. */
  included: readonly ServiceName[];
  /** Services that claimed it or own an in-flight run on it. */
  claimed: readonly ServiceName[];
  /** Services that may pick up a claimed-but-never-dispatched task (claim state, runs[] empty). */
  recoverable?: readonly ServiceName[];
}

export type OwnershipVerdict = { kind: 'mine' } | { kind: 'other'; service: ServiceName } | { kind: 'none' };

/**
 * Which service a task belongs to, from `current`'s point of view.
 * Claims and in-flight runs win over intake; two services taking the same task
 * is out of scope, so no conflict verdict exists.
 */
export function ownership(current: ServiceName, facts: TaskOwnershipFacts): OwnershipVerdict {
  const decide = (owners: readonly ServiceName[]): OwnershipVerdict | null => {
    if (owners.length === 0) return null;
    if (owners.includes(current)) return { kind: 'mine' };
    return { kind: 'other', service: [...owners].sort()[0] };
  };
  return decide(facts.claimed) ?? decide([...facts.matched, ...facts.included]) ?? decide(facts.recoverable ?? []) ?? { kind: 'none' };
}

// ------------------------------------------------------------ service version

export interface ServiceVersionInput {
  service: ServiceDef;
  /** Dotted paths inside `service` that only say where it runs, from provider `config_schema`. */
  positional: readonly string[];
  standingSha256: string;
  /** Behaviour-affecting provider config this service consumes, keyed by slot. */
  integrations: Record<string, unknown>;
  workflows: readonly { ref: WorkflowRef; version: string; body_sha256: string; dependencies_sha256: string; host_requirements: unknown }[];
  hostContract: { skillset_version: string; procedures_sha256: string };
  runtime: { provider: string; host: readonly string[]; worker: readonly string[] };
}

function withoutPath(value: unknown, path: readonly string[]): unknown {
  if (!isPlainObject(value) || path.length === 0) return value;
  const [head, ...rest] = path;
  if (!(head in value)) return value;
  const copy: Record<string, unknown> = { ...value };
  if (rest.length === 0) delete copy[head];
  else copy[head] = withoutPath(copy[head], rest);
  return copy;
}

/** sha256 over every input that changes what the service does; key order and positional fields do not count. */
export function serviceVersion(input: ServiceVersionInput): string {
  let service: unknown = input.service;
  for (const path of input.positional) service = withoutPath(service, path.split('.'));
  const document = {
    service,
    standing: input.standingSha256,
    integrations: input.integrations,
    workflows: [...input.workflows].sort((a, b) => a.ref.localeCompare(b.ref)),
    host_contract: input.hostContract,
    runtime: { provider: input.runtime.provider, host: [...input.runtime.host].sort(), worker: [...input.runtime.worker].sort() },
  };
  return createHash('sha256').update(stableJson(document)).digest('hex');
}

// ----------------------------------------------------------- execution digest

/**
 * Deterministic content hash of one logical runtime request (contract §5.4/§5.5):
 * a HostInput digests only its `host` field; an ExecutionInput digests every
 * field except `run` and `execution_digest`, with workflow.body replaced by
 * body_sha256. Used for same-address start idempotency — never a task identity
 * or a claim credential.
 */
export function computeExecutionDigest(input: Record<string, unknown>): string {
  if (isPlainObject(input.host)) return createHash('sha256').update(stableJson(input.host)).digest('hex');
  const projection: Record<string, unknown> = { ...input };
  delete projection.run;
  delete projection.execution_digest;
  if (isPlainObject(projection.workflow) && typeof projection.workflow.body_sha256 === 'string')
    projection.workflow = { ...projection.workflow, body: projection.workflow.body_sha256 };
  return createHash('sha256').update(stableJson(projection)).digest('hex');
}

// --------------------------------------------------------------- turn marker

export const TURN_MARKER_PREFIX = 'factory-turn ';

export interface TurnMarker {
  service: string;
  version: string;
  host: string;
}

export function formatTurnMarker(marker: TurnMarker): string {
  return TURN_MARKER_PREFIX + stableJson(marker);
}

/** Parses one line; anything that is not a well-formed marker is null. */
export function parseTurnMarker(line: string): TurnMarker | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith(TURN_MARKER_PREFIX)) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(trimmed.slice(TURN_MARKER_PREFIX.length));
  } catch {
    return null;
  }
  if (!isPlainObject(payload)) return null;
  const { service, version, host } = payload;
  if (typeof service !== 'string' || typeof version !== 'string' || typeof host !== 'string') return null;
  return { service, version, host };
}

/** One host turn as the runtime reports it: its own health judgement plus raw marker lines. */
export interface RuntimeTurn {
  id: string;
  completed_at: string;
  healthy: boolean;
  state: string;
  marker_lines: readonly string[];
}

export interface Adoption {
  version: string;
  healthy_turns_on_version: number;
  latest_turn: string | null;
  ready: boolean;
}

/**
 * Ready when the current version has at least two distinct healthy turns and
 * the latest turn is healthy. Counts each turn once; ignores markers from
 * unhealthy turns, other addresses and other versions.
 */
export function evaluateAdoption(turns: readonly RuntimeTurn[], expected: TurnMarker): Adoption {
  const ordered = [...turns].sort((a, b) => a.completed_at.localeCompare(b.completed_at));
  const counted = new Set<string>();
  for (const turn of ordered) {
    if (!turn.healthy) continue;
    const ok = turn.marker_lines.some((line) => {
      const marker = parseTurnMarker(line);
      return marker !== null && marker.service === expected.service && marker.host === expected.host && marker.version === expected.version;
    });
    if (ok) counted.add(turn.id);
  }
  const latest = ordered.at(-1) ?? null;
  return {
    version: expected.version,
    healthy_turns_on_version: counted.size,
    latest_turn: latest?.state ?? null,
    ready: counted.size >= 2 && latest !== null && latest.healthy,
  };
}
