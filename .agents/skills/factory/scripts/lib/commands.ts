import { constants, existsSync } from 'node:fs';
import { lstat, mkdir, open, readFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { DEFAULT_TIMEOUT_SECONDS, invokeAdapter, operationKey, requestFor, runProcess, stableJson, summarizeCheck } from './adapter.ts';
import { flagBool, flagString, hasFlag, parseArgv, type ParsedArgs } from './args.ts';
import {
  CONFIG_RELATIVE,
  LOCAL_CONFIG_RELATIVE,
  LOCAL_ORDERS_RELATIVE,
  STANDING_RELATIVE,
  clearLocalOrders,
  collectSecretEnvNames,
  configPathFor,
  errorIssues,
  loadConfigFile,
  loadMergedConfigRaw,
  loadMergedOrders,
  localConfigPathFor,
  normalizePersistentAgents,
  normalizePersistentDefaults,
  normalizePersistentInboxes,
  normalizePersistentSchedules,
  normalizePersistentWatchers,
  normalizeStandingOrders,
  parseYamlFile,
  readStandingOrders,
  removeLocalOrder,
  renderIssues,
  resolveProjectDir,
  standingOrdersPathFor,
  upsertLocalOrder,
  validateConfig,
} from './config.ts';
import { CliError, EXIT, describeUnknown, truncate, usageError } from './errors.ts';
import {
  getCommandSpec,
  getObjectSpec,
  getVerbSpec,
  renderObjectHelp,
  renderTopHelp,
  renderVerbHelp,
} from './registry.ts';
import {
  checkBindingIssues,
  factoryCliPath,
  factoryRoot,
  loadManifests,
  requireIntegration,
  type ManifestLoad,
} from './integrations.ts';
import { decideMode, evaluateAdoption, hostRunId, ownership, parseService, serviceVersion, computeExecutionDigest, type RuntimeTurn, TURN_MARKER_PREFIX, type HostCapability, type ServiceDef, type ServiceName } from './service.ts';
import { bootstrapSession, declareHostCapabilities, enrollIdentity, inspectOnboarding, reconcileOnboarding, verifyOnboarding } from './onboarding.ts';
import { migrateProject } from './migration.ts';
import { importWorkflows } from './workflows-import.ts';
import { listWorkflows, resolveRefs, resolveWorkflow, workflowRoots } from './workflows.ts';
import { checkServerBundle, planServerBundle, writeServerBundle } from './server-bundle.ts';
import {
  checkSubagentSync,
  parseSubagentTargets,
  planSubagentSync,
  writeSubagentSync,
} from './subagent-sync.ts';
import { isPlainObject } from './types.ts';

type Obj = Record<string, unknown>;
import type {
  FactoryConfig,
  FieldSpec,
  IntegrationManifest,
  ObjectSpec,
  VerbSpec,
} from './types.ts';

const GLOBAL_FLAGS: Record<string, true> = {
  project: true,
  json: true,
  dry_run: true,
  help: true,
  input: true,
  from: true,
  live: true,
  replace: true,
  apply: true,
  scaffold: true,
  with: true,
  server_bundle: true,
};

const STATUS_ENRICH_LIMIT = 8;

interface HandlerResult {
  data: unknown;
  lines?: string[];
  exitCode?: number;
}


function cliInvocation(project: string, rest: string): string {
  const quoted = /\s/.test(project) ? JSON.stringify(project) : project;
  return `bun ${factoryCliPath(project)} --project ${quoted} ${rest}`;
}

/**
 * A top-level command flag carrying exactly one JSON object (`status --filter`).
 * An empty object is refused rather than treated as "no conditions", so a
 * filter is either applied or reported — never silently a no-op.
 */
function flagJsonObject(args: ParsedArgs, name: string, usage: string): Record<string, unknown> | undefined {
  const raw = flagString(args, name, usage);
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw usageError(`--${name} 不是合法 JSON：${truncate(String(cause))}`, usage);
  }
  if (!isPlainObject(parsed)) throw usageError(`--${name} 必须是 JSON 对象`, usage);
  if (Object.keys(parsed).length === 0) throw usageError(`--${name} 不能是空对象：给至少一个条件，或省略它`, usage);
  return parsed;
}

/**
 * What `status` asks the task provider to list. The provider adds the configured
 * scope itself (required team, optional project), so each condition named here
 * is only ever an extra restriction that cannot replace or widen that scope.
 */
function taskListInput(milestone: string | null, filter: Record<string, unknown> | null): Record<string, unknown> {
  const input: Record<string, unknown> = {};
  if (milestone) input.milestone = milestone;
  if (filter) input.filter = filter;
  return input;
}

function emit(result: HandlerResult, json: boolean): void {
  if (json) {
    process.stdout.write(`${JSON.stringify({ ok: true, data: result.data })}\n`);
    return;
  }
  process.stdout.write(`${(result.lines ?? renderData(result.data)).join('\n')}\n`);
}

function emitError(error: CliError, json: boolean): void {
  if (json) {
    process.stderr.write(
      `${JSON.stringify({ ok: false, error: { code: error.code, message: error.message, ...(error.outcome ? { outcome: error.outcome } : {}) } })}\n`,
    );
    return;
  }
  const lines = [`error[${error.code}]: ${error.message}`];
  if (error.usage) lines.push(`usage: ${error.usage}`);
  process.stderr.write(`${lines.join('\n')}\n`);
}

function renderData(data: unknown): string[] {
  if (isPlainObject(data)) {
    const lines: string[] = [];
    for (const [key, value] of Object.entries(data)) {
      lines.push(`${key}: ${typeof value === 'object' && value !== null ? truncate(stableJson(value), 400) : String(value)}`);
    }
    return lines;
  }
  return [typeof data === 'string' ? data : stableJson(data)];
}

export async function runCli(argv: string[]): Promise<number> {
  const args = parseArgv(argv);
  const json = flagBool(args, 'json');
  try {
    const result = await dispatch(args);
    emit(result, json);
    return result.exitCode ?? EXIT.ok;
  } catch (error) {
    const cliError = error instanceof CliError ? error : new CliError('internal', describeUnknown(error), {});
    emitError(cliError, json);
    return cliError.exitCode;
  }
}


// ---- v2 config helpers (single source: services as map) ----

/** A bound capability's provider name, or null while the slot is unbound. */
function bindSlot(config: FactoryConfig, capability: string): string | null {
  const value = isPlainObject(config.bind) ? config.bind[capability] : undefined;
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function parsedServices(config: FactoryConfig): ServiceDef[] {
  const map = config.services;
  if (!isPlainObject(map)) return [];
  const bindings = { taskBound: bindSlot(config, 'task') !== null };
  return Object.entries(map).map(([name, raw]) => parseService(name, raw, bindings) as unknown as ServiceDef);
}

function hostTarget(service: ServiceDef): string {
  return service.run.host_target ?? service.run.target;
}

function workerSettings(config: FactoryConfig, service: ServiceDef) {
  return {
    target: service.run.target,
    model: service.run.model,
    model_by_stage: service.run.model_by_stage ?? {},
    roles: service.run.roles,
    handoff_policy: service.run.handoff_policy ?? config.handoff_policy?.default ?? 'direct',
  };
}

function serviceSummary(config: FactoryConfig, service: ServiceDef) {
  return { name: service.name, purpose: service.purpose, ...workerSettings(config, service), host_target: hostTarget(service) };
}

function hostRoot(config: FactoryConfig, service: ServiceDef): string {
  // Resolve the host checkout root from integrations.<runtime>.targets;
  // fall back to the effective host target string.
  const provider = bindSlot(config, 'runtime');
  const integrations = isPlainObject(config.integrations) ? config.integrations : {};
  const providerConfig = provider ? integrations[provider] : undefined;
  const targets = isPlainObject(providerConfig) && Array.isArray(providerConfig.targets)
    ? providerConfig.targets as Obj[] : [];
  const target = hostTarget(service);
  const found = targets.find((entry) => entry.id === target);
  return found && typeof found.root === 'string' ? found.root : target;
}

function configName(config: FactoryConfig): string {
  return typeof config.name === 'string' ? config.name : 'project';
}

/** sha256 of a string (Bun). */
function sha256Text(text: string): string {
  return new Bun.CryptoHasher('sha256').update(text).digest('hex');
}

/** skillset version from the member manifest; '' before PR5's skillset.json lands. */
async function skillsetVersion(): Promise<string> {
  try {
    const parsed = JSON.parse(await Bun.file(join(factoryRoot(), 'skillset.json')).text());
    return typeof parsed?.version === 'string' ? parsed.version : '';
  } catch { return ''; }
}

/** Merged sha256 over the loaded procedures (host contract). */
async function proceduresSha(): Promise<string> {
  try {
    const dir = join(factoryRoot(), 'procedures');
    const files = [...new Bun.Glob('*.md').scanSync({ cwd: dir })].sort();
    const hasher = new Bun.CryptoHasher('sha256');
    for (const file of files) hasher.update(await Bun.file(join(dir, file)).text());
    return hasher.digest('hex');
  } catch { return ''; }
}

/** Per-service behaviour version over the v2 inputs (§5.8). */
async function serviceVersionOf(config: FactoryConfig, service: ServiceDef, project: string, standingText: string, resolved: { ref: string; version: string; body_sha256: string; dependencies_sha256: string; host_requirements: unknown }[]): Promise<string> {
  const provider = bindSlot(config, 'runtime');
  const hostCaps = await runtimeHostCaps(config, project);
  const workerCaps = await runtimeWorkerCaps(config, project);
  const standing = await readStandingOrders(project);
  return serviceVersion({
    service: (service.run.handoff_policy === undefined && config.handoff_policy?.default !== undefined
      ? { ...service, run: { ...service.run, handoff_policy: config.handoff_policy.default } }
      : service) as never,
    positional: [],
    standingSha256: sha256Text(standing.exists ? standing.text : ''),
    integrations: { runtime: provider ?? 'native', task: bindSlot(config, 'task') ?? '', repository: bindSlot(config, 'repository') ?? '' },
    workflows: resolved.map((w) => ({ ref: w.ref as never, version: w.version, body_sha256: w.body_sha256, dependencies_sha256: w.dependencies_sha256, host_requirements: w.host_requirements })),
    hostContract: { skillset_version: await skillsetVersion(), procedures_sha256: await proceduresSha() },
    runtime: { provider: provider ?? 'native', host: [...hostCaps].sort(), worker: [...workerCaps].sort() },
  });
}

async function runtimeWorkerCaps(config: FactoryConfig, project: string): Promise<string[]> {
  const provider = bindSlot(config, 'runtime');
  if (!provider) return [];
  const manifest = (await loadManifests(project, config)).manifests.get(provider);
  const caps = manifest?.capabilities as Record<string, unknown> | undefined;
  return caps && Array.isArray(caps.worker) ? caps.worker.filter((item): item is string => typeof item === 'string') : [];
}

/**
 * Resolve a service's workflow refs through the native layers (read-only).
 * Worker-capability support is a dispatch-time fact (the runtime rejects it),
 * so plan/doctor only report ids that do not resolve at all.
 */
function resolveWorkflows(project: string, service: ServiceDef) {
  return resolveRefs(project, service.workflows.map((entry) => entry.ref as string));
}


async function dispatch(args: ParsedArgs): Promise<HandlerResult> {
  const tokens = args.positionals[0] === 'help' ? args.positionals.slice(1) : args.positionals;
  const head = tokens[0];

  if (flagBool(args, 'help') || args.positionals[0] === 'help') {
    return { data: { help: helpFor(args, tokens) }, lines: [helpFor(args, tokens)] };
  }
  if (head === undefined) {
    throw usageError('缺少命令或对象', renderTopHelp());
  }
  if (getCommandSpec(head)) {
    // Top-level commands have no per-verb fields: every flag must be in the
    // GLOBAL_FLAGS whitelist. Unknown flags are never silently ignored.
    for (const key of Object.keys(args.flags)) {
      if (GLOBAL_FLAGS[key] !== true)
        throw usageError(`未知参数 --${key.replaceAll('_', '-')}（顶层命令可用: ${Object.keys(GLOBAL_FLAGS).map((name) => `--${name.replaceAll('_', '-')}`).join(' ')}）`, renderTopHelp());
    }
    switch (head) {
      case 'init':
        return handleInit(args);
      case 'doctor':
        return handleDoctor(args);
      case 'status':
        return handleStatus(args);
      case 'context':
        return handleContext(args);
      case 'migrate':
        return handleMigrate(args);
      default:
        throw usageError(`未知顶层命令 ${head}`, renderTopHelp());
    }
  }
  if (head === 'service') return handleService(args, tokens.slice(1));
  // `workflow` is core: native files, no adapter, and no config required.
  if (head === 'workflow') return handleWorkflow(args, tokens.slice(1));
  // `onboarding` runs before any config exists, so it never goes through handleObject.
  if (head === 'onboarding') return handleOnboarding(args, tokens.slice(1));
  // `orders` manages the runtime local-orders overlay (.factory-state/local-orders.md).
  if (head === 'orders') return handleOrders(args, tokens.slice(1));
  const spec = getObjectSpec(head);
  if (!spec) {
    throw new CliError('unknown_object', `未知对象 ${head}（可用: ${objectNamesCsv()}）`, {
      exitCode: EXIT.usage,
      usage: renderTopHelp(),
    });
  }
  const verb = tokens[1];
  if (verb === undefined) {
    throw new CliError('missing_verb', `${spec.object} 缺少动词（可用: ${spec.verbs.map((item) => item.verb).join(', ')}）`, {
      exitCode: EXIT.usage,
      usage: renderObjectHelp(spec),
    });
  }
  const verbSpec = getVerbSpec(spec.object, verb);
  if (!verbSpec) {
    throw new CliError('unknown_verb', `未知动词 ${spec.object} ${verb}（可用: ${spec.verbs.map((item) => item.verb).join(', ')}）`, {
      exitCode: EXIT.usage,
      usage: renderObjectHelp(spec),
    });
  }
  return handleObject(args, spec, verbSpec);
}

function objectNamesCsv(): string {
  const names: string[] = [];
  // The order users meet them: onboarding first, then the object surface.
  for (const name of ['onboarding', 'orders', 'service', 'task', 'runtime', 'channel', 'repository', 'compute', 'workflow']) {
    if (getObjectSpec(name)) names.push(name);
  }
  return names.join(', ');
}

function helpFor(args: ParsedArgs, tokens: string[]): string {
  const [head, verb] = tokens;
  if (head === undefined) return renderTopHelp();
  const command = getCommandSpec(head);
  if (command) {
    const notes = command.notes ?? [];
    return [
      `${command.command} — ${command.summary}`,
      '',
      `用法: ${command.usage}`,
      ...(notes.length > 0 ? ['', '说明:', ...notes.map((note) => `  - ${note}`)] : []),
      '',
      'Examples:',
      ...command.examples.map((example) => `  ${example}`),
    ].join('\n');
  }
  if (head === 'orders') {
    return renderOrdersHelp();
  }
  const spec = getObjectSpec(head);
  if (!spec) return renderTopHelp();
  if (verb === undefined) return renderObjectHelp(spec);
  const verbSpec = getVerbSpec(head, verb);
  return verbSpec ? renderVerbHelp(spec, verbSpec) : renderObjectHelp(spec);
}

function coerceFlag(field: FieldSpec, value: string | string[] | boolean, usage: string, key: string): unknown {
  const label = `--${key.replaceAll('_', '-')}`;
  if (field.type === 'boolean') {
    if (value === true || value === 'true') return true;
    if (value === false || value === 'false') return false;
    throw usageError(`${label} 是布尔开关`, usage);
  }
  const raw = Array.isArray(value) ? value : [value];
  if (field.type === 'string[]') {
    return raw.flatMap((item) => String(item).split(',')).map((item) => item.trim()).filter((item) => item.length > 0);
  }
  if (raw.length > 1) throw usageError(`${label} 只能给一次`, usage);
  const text = raw[0];
  if (typeof text !== 'string') throw usageError(`${label} 需要一个值`, usage);
  if (field.type === 'number') {
    const numeric = Number(text);
    if (!Number.isFinite(numeric)) throw usageError(`${label} 需要数字`, usage);
    return numeric;
  }
  if (field.type === 'object') {
    try {
      const parsed: unknown = JSON.parse(text);
      if (!isPlainObject(parsed)) throw new Error('not an object');
      return parsed;
    } catch {
      throw usageError(`${label} 需要 JSON 对象`, usage);
    }
  }
  return text;
}

function checkFieldValue(field: FieldSpec, value: unknown, path: string): string[] {
  const errors: string[] = [];
  switch (field.type) {
    case 'string':
    case 'enum': {
      if (typeof value !== 'string' || value.trim().length === 0) {
        errors.push(`${path} 必须是非空字符串`);
        break;
      }
      if (field.enum && !field.enum.includes(value)) errors.push(`${path} 只能是 ${field.enum.join('|')}（当前 ${value}）`);
      if (field.pattern && !new RegExp(field.pattern).test(value)) errors.push(`${path} 需要匹配 ${field.pattern}（当前 ${value}）`);
      break;
    }
    case 'string[]': {
      if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.trim().length === 0)) {
        errors.push(`${path} 必须是非空字符串数组`);
      }
      break;
    }
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) errors.push(`${path} 必须是数字`);
      break;
    }
    case 'boolean': {
      if (typeof value !== 'boolean') errors.push(`${path} 必须是布尔值`);
      break;
    }
    case 'object': {
      if (!isPlainObject(value)) {
        errors.push(`${path} 必须是对象`);
        break;
      }
      for (const sub of field.objectFields ?? []) {
        const nested = value[sub.name];
        if (nested === undefined) {
          if (sub.required) errors.push(`${path}.${sub.name} 必填`);
          continue;
        }
        errors.push(...checkFieldValue(sub, nested, `${path}.${sub.name}`));
      }
      break;
    }
  }
  return errors;
}

function validateInput(verb: VerbSpec, input: Record<string, unknown>, allowUnknown = false): string[] {
  const errors: string[] = [];
  const fields = verb.fields ?? [];
  // An empty schema delegates validation to the provider. Runtime start keeps
  // provider-owned fields open while validating its declared execution options.
  if (fields.length === 0) return errors;
  for (const field of fields) {
    if (input[field.name] === undefined && field.default !== undefined) input[field.name] = field.default;
  }
  const known: Record<string, true> = {};
  for (const field of fields) known[field.name] = true;
  if (!allowUnknown) {
    for (const key of Object.keys(input)) {
      if (known[key] !== true) errors.push(`未知字段 ${key}（可用: ${fields.map((field) => field.name).join(', ') || '无'}）`);
    }
  }
  for (const field of fields) {
    const applicable = field.when === undefined || field.when.in.includes(input[field.when.field]);
    const value = input[field.name];
    if (value === undefined) {
      if (field.required && applicable) {
        errors.push(`缺少必需字段 ${field.name}${field.when ? `（当 ${field.when.field} ∈ ${field.when.in.join('|')}）` : ''}`);
      }
      continue;
    }
    errors.push(...checkFieldValue(field, value, field.name));
  }
  for (const group of verb.requireAnyOf ?? []) {
    if (!group.some((name) => input[name] !== undefined)) errors.push(`至少需要其中一个字段: ${group.join(' | ')}`);
  }
  for (const check of verb.checks ?? []) {
    const message = check(input);
    if (message !== null) errors.push(message);
  }
  return errors;
}

function assembleInput(args: ParsedArgs, spec: ObjectSpec, verb: VerbSpec, usage: string): Record<string, unknown> {
  const fields = verb.fields ?? [];
  const input: Record<string, unknown> = {};
  const raw = flagString(args, 'input', usage);
  if (raw !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (cause) {
      throw usageError(`--input 不是合法 JSON：${truncate(String(cause))}`, usage);
    }
    if (!isPlainObject(parsed)) throw usageError('--input 必须是 JSON 对象', usage);
    Object.assign(input, parsed);
  }

  for (const [key, value] of Object.entries(args.flags)) {
    // A declared field wins over a same-named global flag (channel ask --from),
    // so a verb can own a name the top-level commands also use.
    const field = fields.find((candidate) => candidate.name === key || (candidate.flag ?? candidate.name) === key);
    if (!field) {
      if (GLOBAL_FLAGS[key] === true) continue;
      const allowed = fields.map((candidate) => `--${(candidate.flag ?? candidate.name).replaceAll('_', '-')}`).join(' ');
      throw new CliError('unknown_option', `未知参数 --${key.replaceAll('_', '-')}`, {
        exitCode: EXIT.usage,
        usage: `${usage}\n可用参数: ${allowed || '(无)'}`,
      });
    }
    if (input[field.name] !== undefined) {
      throw usageError(`--${key.replaceAll('_', '-')} 与 --input 里的 ${field.name} 重复`, usage);
    }
    input[field.name] = coerceFlag(field, value, usage, key);
  }

  const tokens = args.positionals.slice(2);
  let index = 0;
  for (const positional of verb.positional ?? []) {
    if (index >= tokens.length) {
      // A value already supplied by flag/--input satisfies the positional slot.
      if (!positional.optional && input[positional.field] === undefined) {
        throw usageError(`缺少位置参数 <${positional.label}>（也可用 --${positional.field.replaceAll('_', '-')}）`, usage);
      }
      continue;
    }
    const token = tokens[index]!;
    if (positional.enum && !positional.enum.includes(token)) {
      if (positional.optional) continue;
      throw usageError(`<${positional.label}> 只能是 ${positional.enum.join('|')}（当前 ${token}）`, usage);
    }
    // A positional and its same-named flag are two spellings of one value:
    // repeating it is fine, disagreeing is not.
    const provided = input[positional.field];
    if (provided !== undefined && provided !== token) {
      throw usageError(`位置参数 <${positional.label}>（${token}）与输入里的 ${positional.field}（${String(provided)}）不一致`, usage);
    }
    input[positional.field] = token;
    index += 1;
  }
  if (index < tokens.length) throw usageError(`多余的位置参数: ${tokens.slice(index).join(' ')}`, usage);

  const errors = validateInput(verb, input, spec.object === 'runtime' && verb.verb === 'start');
  if (errors.length > 0) {
    throw new CliError('invalid_input', `${spec.object} ${verb.verb} 输入不合法：\n${errors.join('\n')}`, {
      exitCode: EXIT.usage,
      usage,
    });
  }
  return input;
}

async function handleObject(args: ParsedArgs, spec: ObjectSpec, verb: VerbSpec): Promise<HandlerResult> {
  const usage = renderVerbHelp(spec, verb);
  const input = assembleInput(args, spec, verb, usage);
  const project = resolveProjectDir(flagString(args, 'project'));
  const dryRun = hasFlag(args, 'dry_run');
  const config = await loadConfigFile(project);

  // `filePath` fields carry a path on the CLI surface; the provider receives the
  // file's contents so it never has to resolve a path itself.
  for (const field of verb.fields ?? []) {
    if (field.filePath !== true) continue;
    const value = input[field.name];
    if (typeof value !== 'string' || value.trim().length === 0) continue;
    const absolute = resolve(project, value);
    const file = Bun.file(absolute);
    if (!(await file.exists())) {
      throw new CliError('invalid_input', `${field.name} 文件不存在: ${absolute}（相对路径按 --project 解析）`, {
        exitCode: EXIT.usage,
        usage,
      });
    }
    const text = await file.text();
    if (text.trim().length === 0) {
      throw new CliError('invalid_input', `${field.name} 文件为空: ${absolute}`, { exitCode: EXIT.usage, usage });
    }
    input[field.name] = text;
  }

  if (spec.capability === undefined) {
    throw new CliError('unsupported', `${spec.object} 是核心对象，不经 adapter 派发`, { exitCode: EXIT.usage, usage });
  }
  const provider = config.bind?.[spec.capability];
  if (typeof provider !== 'string' || provider.trim().length === 0) {
    throw new CliError('capability_not_bound', `bind.${spec.capability} 未配置：该能力不可用（channel 未绑定时由 task 兼任运维，但 CLI 不替 provider 发请求）`, {
      exitCode: EXIT.usage,
      usage,
    });
  }
  const load = await loadManifests(project, config);
  const manifest = requireIntegration(load, provider, spec.capability, verb.verb, usage);
  if (spec.object === 'runtime' && verb.verb === 'start') {
    const providerConfig = config.integrations?.[manifest.name];
    const options = isPlainObject(providerConfig?.options) ? providerConfig.options : {};
    const development = isPlainObject(options.development) ? options.development : {};
    const interactive = input.interactive ?? (isPlainObject(input.host) ? false : development.interactive);
    if (interactive === true && !manifest.capabilities?.runtime?.includes('interactive_session')) {
      throw new CliError('runtime_capability_unsupported', `runtime ${manifest.name} 未声明 capabilities.runtime: interactive_session，不能启动 interactive 运行`, { exitCode: EXIT.usage, usage });
    }
  }
  const write = verb.readOnly !== true;
  if (write && input.operation_key === undefined) {
    input.operation_key = operationKey(spec.object, verb.verb, project, input);
  }
  if (
    spec.object === 'runtime' &&
    verb.verb === 'start' &&
    !isPlainObject(input.host) &&
    input.session_launch === undefined &&
    input.execution_digest === undefined
  ) {
    if (input.handoff_policy === undefined) {
      input.handoff_policy =
        isPlainObject(config.handoff_policy) && config.handoff_policy.default === 'coordinator'
          ? 'coordinator'
          : 'direct';
    }
    input.execution_digest = computeExecutionDigest(input);
  }
  withRuntimeRunAddress(spec, manifest, config, input);
  const data = await invokeAdapter({
    manifest,
    command: manifest.entrypointPath,
    object: spec.object,
    verb: verb.verb,
    request: requestFor(config, project, spec.object, verb.verb, input, dryRun, manifest.name),
    write,
    label: `${spec.object} ${verb.verb} (${manifest.name})`,
    timeoutSeconds: manifest.timeout ?? DEFAULT_TIMEOUT_SECONDS,
  });
  return { data, lines: renderData(data) };
}

async function initPathStat(path: string) {
  try {
    const stat = await lstat(path);
    if (stat.isSymbolicLink()) throw new Error(`${path} 不能是符号链接`);
    return stat;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return null;
  }
}

async function pathIgnoredByGit(project: string, targetPath: string): Promise<boolean | null> {
  // Git hooks can export repository-local overrides that take precedence over cwd.
  // Unset them for this probe only; retain PATH and normal user Git configuration.
  const result = await runProcess([
    'env',
    '-u', 'GIT_DIR',
    '-u', 'GIT_WORK_TREE',
    '-u', 'GIT_COMMON_DIR',
    '-u', 'GIT_INDEX_FILE',
    '-u', 'GIT_OBJECT_DIRECTORY',
    '-u', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    '-u', 'GIT_NAMESPACE',
    '-u', 'GIT_PREFIX',
    '-u', 'GIT_IMPLICIT_WORK_TREE',
    '-u', 'GIT_CONFIG_PARAMETERS',
    '-u', 'GIT_CONFIG_COUNT',
    'git', 'check-ignore', '--no-index', '--quiet', '--', targetPath,
  ], project, 5000);
  if (result.exitCode === 0) return true;
  if (result.exitCode === 1) return false;
  if (result.exitCode === 128 && /not a git repository/.test(result.stderr)) return null;
  throw new Error(`无法检查 ${targetPath} 的 Git 忽略规则：${result.spawnError ?? result.stderr}`);
}

async function stateIgnoredByGit(project: string): Promise<boolean | null> {
  return pathIgnoredByGit(project, '.factory-state/');
}

async function ensureGitignoreRule(
  project: string,
  rule: string,
  probePath: string,
  options: { terminalOnlyWhenNoGit?: boolean } = {},
): Promise<void> {
  const path = join(project, '.gitignore');
  const existing = await initPathStat(path);
  if (existing && (!existing.isFile() || existing.nlink !== 1)) throw new Error(`${path} 必须是普通文件且不能是硬链接`);
  const ignored = await pathIgnoredByGit(project, probePath);
  if (ignored === true) return;
  // Read and append through the same descriptor; never follow a .gitignore symlink.
  const file = await open(path, constants.O_RDWR | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o666);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1) throw new Error(`${path} 必须是普通文件且不能是硬链接`);
    const contents = (await file.readFile()).toString('utf8');
    const activeLines = contents.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0 && !line.startsWith('#'));
    if (ignored === null) {
      const hasNegation = activeLines.some((line) => line.startsWith('!'));
      if (hasNegation) {
        if (options.terminalOnlyWhenNoGit) {
          if (activeLines.at(-1) === rule) return;
        } else {
          const clean = probePath.replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '');
          const candidates = new Set([rule, clean, `/${clean}`, `${clean}/`, `/${clean}/`]);
          let lastMatchIdx = -1;
          let lastNegationIdx = -1;
          for (let i = 0; i < activeLines.length; i += 1) {
            const line = activeLines[i]!;
            if (line.startsWith('!')) {
              lastNegationIdx = i;
            } else if (candidates.has(line)) {
              lastMatchIdx = i;
            }
          }
          if (lastMatchIdx >= 0 && lastMatchIdx > lastNegationIdx) return;
        }
      } else if (activeLines.includes(rule)) {
        return;
      }
    }
    const newline = contents.includes('\r\n') ? '\r\n' : '\n';
    const separator = contents.length === 0 || contents.endsWith('\n') ? '' : newline;
    await file.appendFile(`${separator}${rule}${newline}`);
    if (ignored === false && await pathIgnoredByGit(project, probePath) !== true) {
      throw new Error(`${path} 未能忽略 ${probePath}`);
    }
  } finally {
    await file.close();
  }
}

async function ensureStateIgnored(project: string): Promise<void> {
  await ensureGitignoreRule(project, '/.factory-state/', '.factory-state/', { terminalOnlyWhenNoGit: true });
}

async function isGitignoreProtecting(project: string, relPath: string): Promise<boolean> {
  const clean = relPath.replace(/^\.\//, '').replace(/^\/+/, '');
  try {
    const ignored = await pathIgnoredByGit(project, clean);
    if (ignored !== null) return ignored;
  } catch {
    // Fall through to plain-file check when git is unavailable.
  }
  const ignorePath = join(project, '.gitignore');
  if (!existsSync(ignorePath)) return false;
  try {
    const contents = await readFile(ignorePath, 'utf8');
    const rules = contents
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('#'));
    let lastMatchIdx = -1;
    let lastNegationIdx = -1;
    const candidates = new Set([clean, `/${clean}`, `${clean}/`, `/${clean}/`]);
    for (let i = 0; i < rules.length; i += 1) {
      const rule = rules[i]!;
      if (rule.startsWith('!')) {
        lastNegationIdx = i;
      } else if (candidates.has(rule)) {
        lastMatchIdx = i;
      }
    }
    return lastMatchIdx >= 0 && lastMatchIdx > lastNegationIdx;
  } catch {
    return false;
  }
}


function buildScaffoldConfig(inspectData: Obj, project: string, providers: string | undefined, facts: Obj, usage: string): Obj {
  const selected = new Set(providers?.split(',').map((item) => item.trim()) ?? []);
  for (const provider of selected) {
    if (!['github', 'linear', 'tern', 'tmux', 'amg'].includes(provider)) throw usageError(`--with 包含未知 provider ${JSON.stringify(provider)}`, usage);
  }
  if (selected.has('tern') && selected.has('tmux')) {
    throw usageError('--with 不能同时绑定 tern 与 tmux runtime，请二选一', usage);
  }
  for (const field of Object.keys(facts)) {
    if (['secrets', 'model_policy', 'deployment'].includes(field)) continue;
    const provider = field === 'task' ? 'linear' : field;
    if (!['task', 'tern', 'tmux', 'amg'].includes(field) || !selected.has(provider) || !isPlainObject(facts[field])) {
      throw usageError(`--input.${field} 必须是已选 provider 的配置映射（支持 task / tern / tmux / amg）或 secrets / model_policy / deployment`, usage);
    }
  }
  const repo = isPlainObject(inspectData.repo) ? inspectData.repo : {};
  const defaults = isPlainObject(inspectData.defaults) ? inspectData.defaults : {};
  const rawName = typeof defaults.name === 'string' && defaults.name.trim() ? defaults.name.trim() : (basename(project) || 'project');
  const bind: Record<string, string> = {};
  const integrations: Record<string, unknown> = {};
  const config: Record<string, unknown> = {
    version: 2,
    name: rawName,
  };
  const githubScope = repo.forge === 'github' && typeof repo.slug === 'string' && typeof repo.base === 'string'
    ? { repo: repo.slug, base: repo.base }
    : null;
  if (selected.has('github') && !githubScope) throw usageError('无法从项目读取 GitHub 仓库和主干', usage);
  if (githubScope && (selected.size === 0 || selected.has('github'))) {
    bind.repository = 'github';
    config.repository = { scope: githubScope };
  }
  if (selected.has('linear')) {
    if (!isPlainObject(facts.task) || !isPlainObject(facts.task.states)) {
      throw usageError('Linear 需要 --input.task 提供已核实的 scope 和 states', usage);
    }
    bind.task = 'linear';
    config.task = facts.task;
  }
  if (selected.has('tern')) {
    bind.runtime = 'tern';
    const tern = isPlainObject(facts.tern) ? facts.tern : {};
    const options = isPlainObject(tern.options) ? tern.options : {};
    const development = isPlainObject(options.development) ? options.development : {};
    integrations.tern = {
      targets: [{ id: 'local', host: 'local', install_roots: { factory: factoryRoot(project), project } }],
      ...tern,
      options: { ...options, development: { interactive: true, ...development } },
    };
  }
  if (selected.has('tmux')) {
    bind.runtime = 'tmux';
    const tmux = isPlainObject(facts.tmux) ? facts.tmux : {};
    const options = isPlainObject(tmux.options) ? tmux.options : {};
    const development = isPlainObject(options.development) ? options.development : {};
    integrations.tmux = {
      targets: [{ id: 'local', host: 'local' }],
      ...tmux,
      options: { ...options, development: { interactive: true, ...development } },
    };
  }
  if (selected.has('amg')) {
    bind.channel = 'amg';
    integrations.amg = { channel_mode: 'bot_channel', ...(isPlainObject(facts.amg) ? facts.amg : {}) };
  }
  if (Object.keys(bind).length > 0) config.bind = bind;
  const user = (process.env.USER ?? process.env.LOGNAME ?? 'owner').trim() || 'owner';
  config.members = [
    { id: user, kind: 'human' },
    { id: 'omp', kind: 'agent' },
  ];
  config.handoff_policy = { default: 'coordinator' };
  if (Object.keys(integrations).length > 0) config.integrations = integrations;

  if (facts.secrets !== undefined) {
    if (typeof facts.secrets === 'string') {
      if (facts.secrets === '1password') {
        config.secrets = { provider: '1password' };
      } else if (facts.secrets === 'dotenv') {
        config.secrets = { provider: 'dotenv', file: '.env', example: '.env.example' };
      } else {
        throw usageError('--input.secrets 只支持 "1password" | "dotenv" 或配置对象', usage);
      }
    } else if (isPlainObject(facts.secrets)) {
      config.secrets = facts.secrets;
    } else {
      throw usageError('--input.secrets 只支持 "1password" | "dotenv" 或配置对象', usage);
    }
  }

  if (facts.model_policy !== undefined) {
    if (!isPlainObject(facts.model_policy)) {
      throw usageError('--input.model_policy 必须是对象', usage);
    }
    config.model_policy = facts.model_policy;
  }

  if (facts.deployment !== undefined) {
    if (typeof facts.deployment === 'string') {
      if (facts.deployment === 'split-server') {
        config.deployment = {
          mode: 'split-server',
          envctl_template: 'headless-runner',
          server_resources: {
            skills: '.factory/server/skills-manifest.json',
            amg_client: '.factory/server/amg-client.json',
            envctl: '.factory/server/envctl.json',
            bootstrap: '.factory/server/bootstrap.sh',
          },
        };
      } else if (facts.deployment === 'local') {
        config.deployment = { mode: 'local' };
      } else {
        throw usageError('--input.deployment 只支持 "split-server" | "local" 或配置对象', usage);
      }
    } else if (isPlainObject(facts.deployment)) {
      config.deployment = facts.deployment;
    } else {
      throw usageError('--input.deployment 只支持 "split-server" | "local" 或配置对象', usage);
    }
  }

  return config;
}

async function handleInit(args: ParsedArgs): Promise<HandlerResult> {
  const usage = getCommandSpec('init')!.usage;
  const project = resolveProjectDir(flagString(args, 'project'));
  const scaffold = flagBool(args, 'scaffold');
  const withProviders = flagString(args, 'with', usage);
  const from = flagString(args, 'from', usage);
  if (scaffold === (from !== undefined)) throw usageError('选择 --from <YAML-file> 或 --scaffold 其中一种', usage);
  if (!scaffold && (withProviders !== undefined || hasFlag(args, 'input'))) throw usageError('--with 和 --input 只用于 init --scaffold', usage);
  const parsed = from !== undefined
    ? await parseYamlFile(resolve(from))
    : buildScaffoldConfig((await inspectOnboarding(project)).data, project, withProviders, flagJsonObject(args, 'input', usage) ?? {}, usage);
  const config = parsed as FactoryConfig;
  const issues = validateConfig(parsed);
  const load = await loadManifests(project, config);
  issues.push(...load.issues, ...checkBindingIssues(config, load.manifests));
  const errors = errorIssues(issues);
  if (errors.length > 0) {
    throw new CliError('invalid_config', `配置不可用，未写入任何文件：\n${renderIssues(errors)}`, { exitCode: EXIT.usage, usage });
  }

  const replace = hasFlag(args, 'replace');
  const dryRun = hasFlag(args, 'dry_run');
  const serverBundleFlag = flagBool(args, 'server_bundle');
  const wantServerBundle = config.deployment?.mode === 'split-server' || serverBundleFlag;
  const dotenvRel = config.secrets?.provider === 'dotenv'
    ? (typeof config.secrets.file === 'string' && config.secrets.file.trim().length > 0
        ? config.secrets.file.trim().replace(/^\.\//, '').replace(/^\/+/, '')
        : '.env')
    : null;
  const dotenvRule = dotenvRel !== null ? `/${dotenvRel}` : null;

  const yamlPath = configPathFor(project);
  const standingPath = standingOrdersPathFor(project);
  const written: Record<string, unknown> = { ...config };
  delete written.standing_orders;
  const serialized = `# Factory IO 配置（version ${config.version ?? 1}）。长期规则写在 ${STANDING_RELATIVE}。\n${Bun.YAML.stringify(written, null, 2)}`;
  const standingText = normalizeStandingOrders(config.standing_orders);

  const skipped: string[] = [];
  let plannedConfig: string | null = null;
  let plannedStanding: string | null = null;
  let plannedServerBundle: string[] | null = null;
  let wroteConfig: string | null = null;
  let wroteStanding: string | null = null;
  let wroteServerBundle: string[] | null = null;
  let replaced = false;

  for (const path of [dirname(yamlPath), yamlPath, standingPath]) await initPathStat(path);
  if (!dryRun) await initPathStat(join(project, '.factory-state'));

  const yamlFile = Bun.file(yamlPath);
  if (await yamlFile.exists()) {
    let existing: unknown = null;
    let readable = true;
    try {
      existing = await parseYamlFile(yamlPath);
    } catch {
      readable = false;
    }
    if (readable && stableJson(existing) === stableJson(written) && !replace) {
      skipped.push(`${CONFIG_RELATIVE}（内容一致，未改写）`);
    } else if (!replace) {
      throw new CliError('config_exists', `${CONFIG_RELATIVE} 已存在且内容不同；确认后用 --replace 覆盖`, {
        exitCode: EXIT.usage,
        usage,
      });
    } else {
      replaced = true;
      plannedConfig = CONFIG_RELATIVE;
    }
  } else {
    plannedConfig = CONFIG_RELATIVE;
  }

  const standingFile = Bun.file(standingPath);
  if (await standingFile.exists()) {
    const existing = (await standingFile.text()).replace(/\s+$/, '');
    if (standingText === null) {
      skipped.push(`${STANDING_RELATIVE}（保留现有内容）`);
    } else if (existing === standingText.replace(/\s+$/, '') && !replace) {
      skipped.push(`${STANDING_RELATIVE}（内容一致，未改写）`);
    } else if (!replace) {
      throw new CliError(
        'standing_orders_conflict',
        `${STANDING_RELATIVE} 已存在且与 --from 的 standing_orders 不同；人写的规则不会被自动覆盖，请直接编辑该文件，或确认后用 --replace 覆盖`,
        { exitCode: EXIT.usage, usage },
      );
    } else {
      plannedStanding = STANDING_RELATIVE;
    }
  } else if (standingText !== null) {
    plannedStanding = STANDING_RELATIVE;
  } else {
    skipped.push(`${STANDING_RELATIVE}（--from 未提供 standing_orders，未创建）`);
  }

  if (wantServerBundle) {
    const bundlePlan = await planServerBundle(project, config);
    plannedServerBundle = bundlePlan.files.map((file) => file.path);
  }

  if (!dryRun) {
    await ensureStateIgnored(project);
    if (dotenvRule !== null && dotenvRel !== null) {
      await ensureGitignoreRule(project, dotenvRule, dotenvRel);
    }
    if (wantServerBundle) {
      await ensureGitignoreRule(project, `/${LOCAL_CONFIG_RELATIVE}`, LOCAL_CONFIG_RELATIVE);
    }
    if (plannedConfig !== null || plannedStanding !== null) await mkdir(dirname(yamlPath), { recursive: true });
    if (plannedConfig !== null) {
      await Bun.write(yamlPath, serialized);
      wroteConfig = CONFIG_RELATIVE;
    }
    if (plannedStanding !== null && standingText !== null) {
      await Bun.write(standingPath, standingText);
      wroteStanding = STANDING_RELATIVE;
    }
    if (wantServerBundle) {
      const bundleResult = await writeServerBundle(project, config);
      wroteServerBundle = bundleResult.written;
    }
  }

  const warnings = issues.filter((issue) => issue.level === 'warning').map((issue) => `${issue.path}: ${issue.message}`);
  const changed = wroteConfig !== null || wroteStanding !== null || (wroteServerBundle !== null && wroteServerBundle.length > 0);
  const wouldChange = plannedConfig !== null || plannedStanding !== null || (plannedServerBundle !== null && plannedServerBundle.length > 0);
  const data = {
    project,
    dry_run: dryRun,
    scaffold,
    replaced,
    changed,
    would_change: wouldChange,
    // `wrote` only ever names a file this run actually created or rewrote.
    wrote: {
      config: wroteConfig,
      standing_orders: wroteStanding,
      ...(wroteServerBundle !== null ? { server_bundle: wroteServerBundle } : {}),
    },
    planned: {
      config: plannedConfig,
      standing_orders: plannedStanding,
      ...(plannedServerBundle !== null ? { server_bundle: plannedServerBundle } : {}),
    },
    skipped,
    warnings,
    ...(scaffold ? { yaml: serialized } : {}),
    notes: [
      'init 只落配置与长期规则：没有连接任何远端资源，不代表远端就绪。',
    ],
    next: [cliInvocation(project, 'doctor --json'), cliInvocation(project, 'doctor --live --json')],
    remote_ready: false,
  };
  const configLabel = wroteConfig ?? (plannedConfig !== null ? `${plannedConfig}（dry-run，未写入）` : `${CONFIG_RELATIVE}（未改写）`);
  const standingLabel =
    wroteStanding ?? (plannedStanding !== null ? `${plannedStanding}（dry-run，未写入）` : skipped.find((entry) => entry.startsWith(STANDING_RELATIVE)) ?? STANDING_RELATIVE);
  const lines = [
    `project: ${project}`,
    `config: ${configLabel}`,
    `standing_orders: ${standingLabel}`,
    ...(plannedServerBundle !== null
      ? [`server_bundle: ${(wroteServerBundle ?? plannedServerBundle).join(', ') || 'unchanged'}${dryRun ? '（dry-run，未写入）' : ''}`]
      : []),
    ...(dryRun ? ['dry_run: true（零写入）'] : []),
    ...(scaffold && dryRun ? ['', 'yaml:', serialized.trimEnd()] : []),
    ...(warnings.length > 0 ? ['', 'warnings:', ...warnings.map((warning) => `  - ${warning}`)] : []),
    '',
    '远端就绪未验证：这是配置落盘，不是 ready。',
    'next:',
    ...data.next.map((command) => `  ${command}`),
  ];
  return { data, lines };
}



// -------------------------------------------------------------------- orders

const ORDERS_SHARED_FLAGS: Record<string, true> = { project: true, repo: true, json: true, help: true };
const ORDERS_VERB_FLAGS: Record<string, Record<string, true>> = {
  list: {},
  add: { key: true, text: true, reason: true, source: true },
  remove: { key: true },
  clear: {},
};

function renderOrdersHelp(): string {
  return [
    'orders — 管理运行时本地规则覆盖层（.factory-state/local-orders.md）与只读基线（.factory/standing-orders.md）',
    '',
    '用法:',
    '  factory-cli orders list --repo <repo> [--json]',
    '  factory-cli orders add --repo <repo> --text <rule> [--key <id>] [--reason <why>] [--source <ref>] [--json]',
    '  factory-cli orders remove --repo <repo> --key <id> [--json]',
    '  factory-cli orders clear --repo <repo> [--json]',
    '',
    '说明:',
    `  - ${STANDING_RELATIVE} 为仓库受版本控制的基线规则，持久角色不得直接修改。`,
    `  - ${LOCAL_ORDERS_RELATIVE} 为运行时本地覆盖层，持久角色可通过本命令安全增删，且优先级高于基线 standing-orders.md。`,
  ].join('\n');
}

async function handleOrders(args: ParsedArgs, tokens: string[]): Promise<HandlerResult> {
  const usage = renderOrdersHelp();
  const verb = tokens[0];
  if (verb === undefined) {
    throw new CliError('missing_verb', 'orders 缺少动词（可用: list, add, remove, clear）', { exitCode: EXIT.usage, usage });
  }
  const verbFlags = ORDERS_VERB_FLAGS[verb];
  if (!verbFlags) {
    throw new CliError('unknown_verb', `未知动词 orders ${verb}（可用: list, add, remove, clear）`, { exitCode: EXIT.usage, usage });
  }
  const allowed = { ...ORDERS_SHARED_FLAGS, ...verbFlags };
  for (const key of Object.keys(args.flags)) {
    if (allowed[key] !== true) {
      const names = Object.keys(allowed).map((name) => `--${name.replaceAll('_', '-')}`).join(' ');
      throw usageError(`未知参数 --${key.replaceAll('_', '-')}（orders ${verb} 可用: ${names}）`, usage);
    }
  }
  const project = resolveProjectDir(flagString(args, 'repo', usage) ?? flagString(args, 'project', usage));

  if (verb === 'list') {
    if (tokens.length > 1) throw usageError(`多余的位置参数: ${tokens.slice(1).join(' ')}`, usage);
    const merged = await loadMergedOrders(project);
    const lines = [
      `project: ${project}`,
      `standing_orders: ${merged.standing_exists ? merged.standing_path : `${merged.standing_path}（缺失）`}`,
      `local_orders: ${merged.local_exists ? `${merged.local_path}（${merged.overrides_count} 条）` : `${merged.local_path}（无）`}`,
      ...merged.entries.map((entry) => `  - [${entry.key}] ${entry.text}${entry.reason ? ` (${entry.reason})` : ''}`),
      ...(merged.conflicts.length > 0
        ? [
            `conflicts (${merged.conflicts.length}, local takes precedence):`,
            ...merged.conflicts.map((c) => `  ! [${c.topic}] ${c.key}: ${c.detail}`),
          ]
        : []),
    ];
    return { data: { project, ...merged }, lines };
  }

  if (verb === 'add') {
    const text = flagString(args, 'text', usage) ?? (tokens.length > 1 ? tokens.slice(1).join(' ') : undefined);
    if (!text || text.trim() === '') {
      throw usageError('orders add 需要 --text <rule>', usage);
    }
    const key = flagString(args, 'key', usage);
    const reason = flagString(args, 'reason', usage);
    const source = flagString(args, 'source', usage);
    const res = await upsertLocalOrder(project, { key, text, reason, source });
    const merged = await loadMergedOrders(project);
    const lines = [
      `${res.updated ? 'updated' : 'added'} [${res.entry.key}] -> ${res.path}`,
      `overrides_count: ${merged.overrides_count} · conflicts: ${merged.conflicts.length}`,
      ...merged.conflicts.map((c) => `  ! [${c.topic}] ${c.key}: ${c.detail}`),
    ];
    return {
      data: {
        project,
        action: res.updated ? 'updated' : 'added',
        entry: res.entry,
        local_path: res.path,
        overrides_count: merged.overrides_count,
        entries: merged.entries,
        conflicts: merged.conflicts,
      },
      lines,
    };
  }

  if (verb === 'remove') {
    const key = flagString(args, 'key', usage) ?? tokens[1];
    if (!key || key.trim() === '') {
      throw usageError('orders remove 需要 --key <id>', usage);
    }
    if (tokens.length > 2) throw usageError(`多余的位置参数: ${tokens.slice(2).join(' ')}`, usage);
    const res = await removeLocalOrder(project, key);
    const lines = [
      res.removed
        ? `removed [${res.key}] from ${res.path}（remaining: ${res.remaining}）`
        : `not found [${res.key}] in ${res.path}`,
    ];
    return {
      data: {
        project,
        key: res.key,
        removed: res.removed,
        remaining: res.remaining,
        local_path: res.path,
        entries: res.entries,
      },
      lines,
    };
  }

  // clear
  if (tokens.length > 1) throw usageError(`多余的位置参数: ${tokens.slice(1).join(' ')}`, usage);
  const res = await clearLocalOrders(project);
  return {
    data: {
      project,
      cleared: res.cleared,
      removed_count: res.removed_count,
      local_path: res.path,
    },
    lines: [
      res.cleared
        ? `cleared ${res.removed_count} local order(s) (${res.path})`
        : `no local orders to clear (${res.path})`,
    ],
  };
}

// --------------------------------------------------------------- onboarding

/**
 * `enroll` is the one writing verb: it records the verified AMG owner and the
 * chosen channel in the identity state. Everything else only reads project
 * state; `bootstrap` is the read-only packet an assigned session runs first,
 * and `host-declare` reads a manifest and prints the declaration a native host
 * exports.
 */
const ONBOARDING_FLAGS: Record<string, true> = { project: true, json: true, help: true };
const INSPECT_FLAGS: Record<string, true> = { ...ONBOARDING_FLAGS, identity: true };
const HOST_DECLARE_FLAGS: Record<string, true> = { ...ONBOARDING_FLAGS, integration: true, export: true };
const BOOTSTRAP_FLAGS: Record<string, true> = { ...ONBOARDING_FLAGS, identity: true, asset: true };
const VERIFY_FLAGS: Record<string, true> = { ...ONBOARDING_FLAGS, identity: true };
const ENROLL_FLAGS: Record<string, true> = {
  ...ONBOARDING_FLAGS,
  identity: true,
  channel_provider: true,
  channel_resource: true,
};
const RECONCILE_FLAGS: Record<string, true> = {
  ...ONBOARDING_FLAGS,
  identity: true,
  apply: true,
};
const BUNDLE_FLAGS: Record<string, true> = {
  ...ONBOARDING_FLAGS,
  write: true,
  check: true,
};
const SUBAGENTS_FLAGS: Record<string, true> = {
  ...ONBOARDING_FLAGS,
  write: true,
  check: true,
  targets: true,
};

function onboardingFlags(verb: string | undefined): Record<string, true> {
  if (verb === 'inspect') return INSPECT_FLAGS;
  if (verb === 'host-declare') return HOST_DECLARE_FLAGS;
  if (verb === 'bootstrap') return BOOTSTRAP_FLAGS;
  if (verb === 'verify') return VERIFY_FLAGS;
  if (verb === 'enroll') return ENROLL_FLAGS;
  if (verb === 'reconcile') return RECONCILE_FLAGS;
  if (verb === 'bundle') return BUNDLE_FLAGS;
  if (verb === 'subagents') return SUBAGENTS_FLAGS;
  return ONBOARDING_FLAGS;
}

async function handleOnboarding(args: ParsedArgs, tokens: string[]): Promise<HandlerResult> {
  const spec = getObjectSpec('onboarding')!;
  const usage = renderObjectHelp(spec);
  const verb = tokens[0];
  const allowed = onboardingFlags(verb);
  for (const key of Object.keys(args.flags)) {
    if (allowed[key] !== true) {
      const names = Object.keys(allowed).map((name) => `--${name.replaceAll('_', '-')}`).join(' ');
      throw usageError(`未知参数 --${key.replaceAll('_', '-')}（${verb ?? 'onboarding'} 可用: ${names}）`, usage);
    }
  }
  if (verb === undefined) {
    throw new CliError('missing_verb', `onboarding 缺少动词（可用: ${spec.verbs.map((item) => item.verb).join(', ')}）`, { exitCode: EXIT.usage, usage });
  }
  if (!spec.verbs.some((item) => item.verb === verb)) {
    throw new CliError('unknown_verb', `未知动词 onboarding ${verb}（可用: ${spec.verbs.map((item) => item.verb).join(', ')}）`, { exitCode: EXIT.usage, usage });
  }
  if (tokens.length > 1) throw usageError(`多余的位置参数: ${tokens.slice(1).join(' ')}`, usage);
  const project = resolveProjectDir(flagString(args, 'project'));
  if (verb === 'inspect') {
    const identity = flagString(args, 'identity');
    const env = identity !== undefined ? { ...process.env, FACTORY_IDENTITY: identity } : process.env;
    const result = await inspectOnboarding(project, env);
    return { data: result.data, lines: result.lines };
  }
  if (verb === 'select-target') {
    const config = await loadConfigFile(project);
    const runtimeProvider = config.bind?.runtime;
    if (runtimeProvider !== 'tern' && runtimeProvider !== 'tmux') {
      throw new CliError('capability_not_bound', '目标选择需要已绑定的 tern 或 tmux runtime', { exitCode: EXIT.usage, usage });
    }
    const load = await loadManifests(project, config);
    const manifest = requireIntegration(load, runtimeProvider, 'integration', 'check', usage);
    const data = await invokeAdapter({
      manifest,
      command: manifest.checkPath ?? manifest.entrypointPath,
      object: 'integration',
      verb: 'check',
      request: requestFor(config, project, 'integration', 'check', { select_development_target: true }, true, runtimeProvider),
      write: false,
      label: `${runtimeProvider} target selection`,
      timeoutSeconds: manifest.timeout ?? DEFAULT_TIMEOUT_SECONDS,
    });
    const selected = isPlainObject(data) && typeof data.selected_target === 'string' ? data.selected_target : null;
    return { data, lines: [selected ?? `没有可派发的 ${runtimeProvider} 目标，请查看 --json 的逐目标检查`], exitCode: selected === null ? EXIT.error : EXIT.ok };
  }

  if (verb === 'bootstrap') {
    // The packet is a fact report: `--json` keeps every key, the lines are the
    // short form a human reads before the first turn of an assigned session.
    const result = await bootstrapSession(project, {
      identity: flagString(args, 'identity', usage) ?? null,
      assetPath: flagString(args, 'asset', usage) ?? null,
    });
    return { data: result.data, lines: result.lines, exitCode: result.exitCode };
  }
  if (verb === 'host-declare') {
    const declaration = await declareHostCapabilities(project, flagString(args, 'integration', usage) ?? null);
    // `--export` is shell output a host wrapper evals; `--json` keeps the facts.
    return flagBool(args, 'export')
      ? { data: declaration, lines: declaration.export_lines }
      : { data: declaration, lines: declaration.export_lines.concat([declaration.detail]) };
  }
  if (verb === 'enroll') {
    const result = await enrollIdentity(
      project,
      {
        identity: flagString(args, 'identity', usage) ?? null,
        channelProvider: flagString(args, 'channel_provider', usage) ?? null,
        channelResource: flagString(args, 'channel_resource', usage) ?? null,
      },
      process.env,
    );
    const facts = result.enrollment;
    const channel = facts.channel.provider === null
      ? '未记录'
      : `${facts.channel.provider} / ${facts.channel.resource_id ?? '未记录资源'}`;
    const takeoverLines: string[] = [];
    if (result.taken_over_sessions.length > 0 || result.migrated_subscriptions.length > 0 || result.cancelled_subscriptions > 0) {
      takeoverLines.push(
        `takeover: sessions=[${result.taken_over_sessions.join(', ')}] migrated_subscriptions=${result.migrated_subscriptions.length} cancelled_subscriptions=${result.cancelled_subscriptions}`,
      );
    }
    return {
      data: result,
      lines: [
        `enrollment: ${facts.identity ?? result.identity}（${facts.phase}）`,
        `state: ${result.state_path}`,
        `owner: ${facts.owner_id ?? '未记录'}`,
        `channel: ${channel}`,
        ...takeoverLines,
        '只合并 session 块：cursor / payload 原样保留。',
      ],
    };
  }
  if (verb === 'reconcile') {
    const result = await reconcileOnboarding(project, {
      identity: flagString(args, 'identity', usage) ?? null,
      apply: flagBool(args, 'apply'),
      env: process.env,
    });
    return { data: result.data, lines: result.lines, exitCode: result.exitCode };
  }
  if (verb === 'bundle') {
    const write = flagBool(args, 'write');
    const check = flagBool(args, 'check');
    if (write && check) {
      throw usageError('--write 与 --check 不能同时使用', usage);
    }
    const config = await loadConfigFile(project);
    if (write) {
      await ensureGitignoreRule(project, `/${LOCAL_CONFIG_RELATIVE}`, LOCAL_CONFIG_RELATIVE);
      const result = await writeServerBundle(project, config);
      const data = {
        project,
        mode: 'write',
        ...result,
        gitignore_rules: [`/${LOCAL_CONFIG_RELATIVE}`],
      };
      const lines = [
        `project: ${project}`,
        ...result.written.map((p) => `wrote ${p}`),
        ...result.unchanged.map((p) => `unchanged ${p}`),
      ];
      return { data, lines };
    }
    const plan = await planServerBundle(project, config);
    const drift = await checkServerBundle(project, config);
    const ok = drift.length === 0;
    const data = {
      project,
      mode: check ? 'check' : 'preview',
      ok,
      files: plan.files.map((f) => f.path),
      drift,
    };
    const lines = [
      `project: ${project}`,
      ...(ok
        ? [`ok: .factory/server/* 共 ${plan.files.length} 个文件与配置一致`]
        : [
            ...drift.map((d) => `drift ${d.path}: ${d.reason}`),
            `drift: ${drift.length} 项，运行 onboarding bundle --write 重新生成`,
          ]),
    ];
    return { data, lines, exitCode: check ? (ok ? EXIT.ok : EXIT.error) : EXIT.ok };
  }
  if (verb === 'subagents') {
    const write = flagBool(args, 'write');
    const check = flagBool(args, 'check');
    if (write && check) {
      throw usageError('--write 与 --check 不能同时使用', usage);
    }
    const rawTargets = args.flags.targets;
    if (typeof rawTargets === 'boolean') {
      throw usageError('--targets 需要至少一个目标（agy, omp, claude-code）', usage);
    }
    const targets = rawTargets === undefined ? undefined : parseSubagentTargets(rawTargets);
    if (write) {
      const result = await writeSubagentSync(project, { targets });
      const data = {
        project,
        mode: 'write',
        ...result,
      };
      const lines = [
        `project: ${project}`,
        ...result.written.map((p) => `wrote ${p}`),
        ...result.unchanged.map((p) => `unchanged ${p}`),
        ...result.removed.map((p) => `removed ${p}`),
      ];
      return { data, lines };
    }
    const plan = await planSubagentSync(project, { targets });
    const drift = await checkSubagentSync(project, { targets });
    const ok = drift.length === 0;
    const data = {
      project,
      mode: check ? 'check' : 'preview',
      ok,
      targets: plan.targets,
      ids: plan.ids,
      files: plan.files.map((f) => f.path),
      drift,
    };
    const lines = [
      `project: ${project}`,
      ...(ok
        ? [`ok: subagents 共 ${plan.files.length} 个文件与章程一致（targets: ${plan.targets.join(',')}）`]
        : [
            ...drift.map((d) => `drift ${d.path}: ${d.reason}`),
            `drift: ${drift.length} 项，运行 onboarding subagents --write 重新生成`,
          ]),
    ];
    return { data, lines, exitCode: check ? (ok ? EXIT.ok : EXIT.error) : EXIT.ok };
  }
  const identity = flagString(args, 'identity', usage);
  const env = identity === undefined ? process.env : { ...process.env, FACTORY_IDENTITY: identity };
  const result = await verifyOnboarding(project, env);
  return { data: result.data, lines: result.lines, exitCode: result.exitCode };
}

// ------------------------------------------------------------------ workflow

/** Flags each workflow verb accepts on top of the shared ones. */
const WORKFLOW_VERB_FLAGS: Record<string, Record<string, true>> = {
  list: { runtime_capabilities: true },
  resolve: { id: true },
  import: { from: true, layer: true, ids: true, id: true, note: true, apply: true, dry_run: true },
};
const WORKFLOW_SHARED_FLAGS: Record<string, true> = { project: true, json: true, help: true, input: true };

function workflowInput(args: ParsedArgs, usage: string): Record<string, unknown> {
  const raw = flagString(args, 'input', usage);
  if (raw === undefined) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw usageError(`--input 不是合法 JSON：${truncate(String(cause))}`, usage);
  }
  if (!isPlainObject(parsed)) throw usageError('--input 必须是 JSON 对象', usage);
  return parsed;
}

function flagList(args: ParsedArgs, name: string): string[] | undefined {
  const value = args.flags[name];
  if (value === undefined) return undefined;
  const raw = Array.isArray(value) ? value : [String(value)];
  return raw.flatMap((item) => item.split(',')).map((item) => item.trim()).filter((item) => item.length > 0);
}

/**
 * `workflow` is native: list/resolve read the three layers directly, and import
 * is the only verb that writes anything. None of them needs an adapter or a
 * `.factory` config.
 */
async function handleWorkflow(args: ParsedArgs, tokens: string[]): Promise<HandlerResult> {
  const spec = getObjectSpec('workflow')!;
  const usage = renderObjectHelp(spec);
  const verb = tokens[0];
  if (verb === undefined) {
    throw new CliError('missing_verb', `workflow 缺少动词（可用: ${spec.verbs.map((item) => item.verb).join(', ')}）`, { exitCode: EXIT.usage, usage });
  }
  const verbSpec = spec.verbs.find((item) => item.verb === verb);
  if (!verbSpec) {
    throw new CliError('unknown_verb', `未知动词 workflow ${verb}（可用: ${spec.verbs.map((item) => item.verb).join(', ')}）`, { exitCode: EXIT.usage, usage });
  }
  const allowed = { ...WORKFLOW_SHARED_FLAGS, ...(WORKFLOW_VERB_FLAGS[verb] ?? {}) };
  for (const key of Object.keys(args.flags)) {
    if (allowed[key] !== true) {
      throw usageError(
        `未知参数 --${key.replaceAll('_', '-')}（workflow ${verb} 可用: ${Object.keys(allowed).map((name) => `--${name.replaceAll('_', '-')}`).join(' ')}）`,
        renderVerbHelp(spec, verbSpec),
      );
    }
  }
  const project = resolveProjectDir(flagString(args, 'project'));
  const input = workflowInput(args, usage);

  if (verb === 'list') {
    const capabilities = flagList(args, 'runtime_capabilities')
      ?? (Array.isArray(input.runtime_capabilities)
        ? input.runtime_capabilities.filter((item): item is string => typeof item === 'string')
        : undefined);
    if (tokens.length > 1) throw usageError(`多余的位置参数: ${tokens.slice(1).join(' ')}`, usage);
    const data = listWorkflows(project, { runtimeCapabilities: capabilities ?? null });
    return { data, lines: renderData(data) };
  }

  if (verb === 'resolve') {
    const id = tokens[1] ?? (typeof input.id === 'string' ? input.id : flagString(args, 'id'));
    if (id === undefined) throw usageError('resolve 需要 workflow id（位置参数或 --input {"id":...}）', renderVerbHelp(spec, verbSpec));
    if (tokens.length > 2) throw usageError(`多余的位置参数: ${tokens.slice(2).join(' ')}`, usage);
    const definition = resolveWorkflow(project, id);
    return { data: definition, lines: [definition.body] };
  }

  const from = flagString(args, 'from') ?? (typeof input.from === 'string' ? input.from : undefined);
  if (from === undefined) throw usageError('import 需要 --from <目录或 .md 文件>', renderVerbHelp(spec, verbSpec));
  const layer = flagString(args, 'layer') ?? (typeof input.layer === 'string' ? input.layer : 'project');
  if (layer !== 'project' && layer !== 'global') throw usageError('--layer 只能是 project 或 global', renderVerbHelp(spec, verbSpec));
  const ids = flagList(args, 'ids')
    ?? (Array.isArray(input.ids) ? input.ids.filter((item): item is string => typeof item === 'string') : undefined);
  const note = flagString(args, 'note') ?? (typeof input.note === 'string' ? input.note : undefined);
  const rename = typeof input.id === 'string' ? input.id : flagString(args, 'id');
  if (rename !== undefined && ids !== undefined) throw usageError('--id 与 --ids 不能同时使用', renderVerbHelp(spec, verbSpec));
  const result = importWorkflows(project, {
    from: resolve(project, from),
    layer,
    ...(ids === undefined ? {} : { ids }),
    ...(rename === undefined ? {} : { id: rename }),
    ...(note === undefined ? {} : { note }),
    apply: hasFlag(args, 'apply'),
  });
  return { data: result.data, lines: result.lines, exitCode: result.exitCode };
}

// ------------------------------------------------------------------- migrate

async function handleMigrate(args: ParsedArgs): Promise<HandlerResult> {
  const usage = getCommandSpec('migrate')!.usage;
  const project = resolveProjectDir(flagString(args, 'project'));
  const from = flagString(args, 'from', usage);
  const apply = hasFlag(args, 'apply');
  if (apply && hasFlag(args, 'dry_run')) throw usageError('--apply 与 --dry-run 不能同时使用', usage);
  const result = migrateProject(project, { apply, ...(from === undefined ? {} : { from }) });
  return { data: result.data, lines: result.lines, exitCode: result.exitCode };
}

// ------------------------------------------------------------------ service

async function handleService(args: ParsedArgs, tokens: string[]): Promise<HandlerResult> {
  const spec = getObjectSpec('service')!;
  const verb = tokens[0];
  const usage = renderObjectHelp(spec);
  if (verb === undefined) {
    throw new CliError('missing_verb', `service 缺少动词（可用: ${spec.verbs.map((item) => item.verb).join(', ')}）`, { exitCode: EXIT.usage, usage });
  }
  const verbSpec = spec.verbs.find((item) => item.verb === verb);
  if (!verbSpec) {
    throw new CliError('unknown_verb', `未知动词 service ${verb}（可用: ${spec.verbs.map((item) => item.verb).join(', ')}）`, { exitCode: EXIT.usage, usage });
  }
  const project = resolveProjectDir(flagString(args, 'project'));
  const config = await loadConfigFile(project);
  const services = parsedServices(config);
  const nameArg = tokens[1] ?? flagString(args, 'name');
  const service = nameArg ? services.find((item) => item.name === nameArg) : undefined;
  if ((verb !== 'list') && !service) {
    throw usageError(`未知 service ${nameArg ?? '(缺参数)'}（可用: ${services.map((item) => item.name).join(', ')}）`, usage);
  }

  // `--input` carries verb-specific input (e.g. owner/claimable 的 key 与筛选).
  let input: Record<string, unknown> = {};
  {
    const raw = flagString(args, 'input');
    if (raw !== undefined) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (cause) {
        throw usageError(`--input 不是合法 JSON：${truncate(String(cause))}`, usage);
      }
      if (!isPlainObject(parsed)) throw usageError('--input 必须是 JSON 对象', usage);
      input = parsed;
    }
  }

  if (verb === 'list') {
    const data = services.map((item) => ({ ...serviceSummary(config, item), control_task: item.control_task, workflows: item.workflows.map((w) => w.ref) }));
    return { data, lines: data.map((item) => `${item.name} — ${item.purpose}（target ${item.target}；workflow ${item.workflows.join(', ')}）`) };
  }
  if (verb === 'show') {
    return { data: service as unknown as Record<string, unknown>, lines: [stableJson(service)] };
  }
  if (verb === 'plan') {
    const once = hasFlag(args, 'once') || flagBool(args, 'once');
    const standing = await readStandingOrders(project);
    const hostCaps = await runtimeHostCaps(config, project);
    const hostProvider = bindSlot(config, 'runtime');
    // Without a bound runtime the service can only advance in the session that
    // already runs it: the plan is one turn and no host address is reported,
    // because a native run has no address `runtime status` could query.
    const mode = hostProvider === null ? 'turn' : decideMode(service!.run.wake, once, hostCaps);
    const usage = renderObjectHelp(spec);
    const { resolved, unsupported } = resolveWorkflows(project, service!);
    const version = await serviceVersionOf(config, service!, project, standing.text, resolved);
    const data = {
      service: { name: service!.name, purpose: service!.purpose },
      ...(hostProvider === null
        ? { host: null, note: 'bind.runtime 未绑定：这一轮在当前 harness 会话里推进，没有可查询的宿主地址' }
        : { host: { provider: hostProvider, target: hostTarget(service!), id: hostRunId(configName(config), service!.name) } }),
      worker: workerSettings(config, service!),
      mode,
      version,
      workflows: resolved,
      unsupported,
      standing_source: standing.exists ? STANDING_RELATIVE : 'none',
    };
    return { data, lines: [stableJson(data)] };
  }
  if (verb === 'owner' || verb === 'claimable') {
    // External facts come from the task provider; the core only computes.
    const taskProvider = bindSlot(config, 'task');
    if (taskProvider === null) {
      throw new CliError('capability_not_bound', `bind.task 未绑定：${verb} 需要 task 侧事实`, { exitCode: EXIT.usage, usage });
    }
    const taskManifest = requireIntegration(await loadManifests(project, config), taskProvider, 'task', verb === 'owner' ? 'get' : 'ready', usage);
    if (verb === 'owner') {
      const key = (isPlainObject(input) && typeof (input as Record<string, unknown>).key === 'string')
        ? (input as Record<string, unknown>).key as string
        : flagString(args, 'key') ?? tokens[2];
      if (key === undefined) throw usageError('owner 需要 key（位置参数或 --input {"key": ...}）', usage);
      const raw = await invokeAdapter({
        manifest: taskManifest,
        command: taskManifest.entrypointPath,
        object: 'task',
        verb: 'get',
        request: requestFor(config, project, 'task', 'get', { key }, false, taskManifest.name),
        write: false,
        label: `task get (${taskManifest.name})`,
        timeoutSeconds: taskManifest.timeout ?? DEFAULT_TIMEOUT_SECONDS,
      });
      const taskRec = isPlainObject(raw) && isPlainObject(raw.task) ? raw.task : extractTasks(raw)[0] ?? null;
      const facts = {
        key,
        matched: matchedServices(services, taskRec),
        included: [],
        claimed: claimedServices(taskRec),
      };
      const verdict = ownership(service!.name, facts);
      return { data: { ...facts, verdict }, lines: [stableJson({ key, verdict })] };
    }
    const raw = await invokeAdapter({
      manifest: taskManifest,
      command: taskManifest.entrypointPath,
      object: 'task',
      verb: 'ready',
      request: requestFor(config, project, 'task', 'ready', {}, false, taskManifest.name),
      write: false,
      label: `task ready (${taskManifest.name})`,
      timeoutSeconds: taskManifest.timeout ?? DEFAULT_TIMEOUT_SECONDS,
    });
    const buckets = isPlainObject(raw) ? raw : {};
    // Claimed-but-undispatched recovery: a task sitting in the claim state with no
    // runs[] was claimed by a host that never dispatched (crash, restart). It is
    // picked up by merging the claim-state bucket into the candidate list.
    const { intake } = service!;
    const claimState = intake?.claim.by === 'agent' ? intake.claim.state : null;
    const candidateRefs: Record<string, unknown>[] = [];
    const seenKeys = new Set<string>();
    for (const bucketName of ['ready', 'in_flight'] as const) {
      const bucketList = Array.isArray(buckets[bucketName]) ? buckets[bucketName] as Record<string, unknown>[] : [];
      for (const ref of bucketList) {
        const key = String(ref.key ?? ref.id ?? '');
        if (key && !seenKeys.has(key)) { seenKeys.add(key); candidateRefs.push(ref); }
      }
    }
    // Candidate refs carry no labels; refetch each task once for the intake match.
    const rows: { key: string; verdict: ReturnType<typeof ownership> }[] = [];
    for (const ref of candidateRefs) {
      const key = String(ref.key ?? ref.id ?? '');
      let task: Record<string, unknown> | null = null;
      try {
        const got = await invokeAdapter({
          manifest: taskManifest,
          command: taskManifest.entrypointPath,
          object: 'task',
          verb: 'get',
          request: requestFor(config, project, 'task', 'get', { key }, false, taskManifest.name),
          write: false,
          label: `task get (${taskManifest.name})`,
          timeoutSeconds: taskManifest.timeout ?? DEFAULT_TIMEOUT_SECONDS,
        });
        task = isPlainObject(got) && isPlainObject(got.task) ? got.task : extractTasks(got)[0] ?? null;
      } catch {
        // Fall back to the ready ref (no labels) — matching then reports none.
        task = ref;
      }
      const taskState = task && isPlainObject(task.state) ? String((task.state as Record<string, unknown>).name ?? '') : '';
      const taskRuns = task && isPlainObject(task.progress) && Array.isArray((task.progress as Record<string, unknown>).runs)
        ? (task.progress as Record<string, unknown>).runs as Record<string, unknown>[] : [];
      // Claimed-but-undispatched: in the claim state, labels still match, and no
      // run (of anyone) is recorded — the original dispatcher never got to report.
      const recoverable = claimState && taskState === claimState && taskRuns.length === 0
        ? services.filter((item) => item.intake !== undefined && labelsMatch(item.intake.select, task)).map((item) => item.name)
        : [];
      const facts = {
        key,
        matched: matchedServices(services, task),
        included: [],
        claimed: claimedServices(task),
        recoverable,
      };
      rows.push({ key, verdict: ownership(service!.name, facts) });
    }
    const claimable = rows.filter((row) => row.verdict.kind === 'mine').map((row) => row.key);
    const elsewhere = rows.filter((row) => row.verdict.kind === 'other').map((row) => row.key);
    return { data: { claimable, elsewhere, rows }, lines: [`claimable: ${claimable.join(', ') || 'none'} · elsewhere: ${elsewhere.join(', ') || 'none'}`] };
  }
  if (verb === 'start') {
    const runtimeProvider = bindSlot(config, 'runtime');
    if (!runtimeProvider) throw new CliError('capability_not_bound', 'bind.runtime 未绑定', { exitCode: EXIT.usage });
    const runCaps = await runtimeHostCaps(config, project);
    const mode = decideMode(service!.run.wake, false, runCaps);
    const hostRun = hostRunId(configName(config), service!.name);
    const manifest = requireIntegration(await loadManifests(project, config), runtimeProvider, 'runtime', 'start', usage);
    const { resolved } = resolveWorkflows(project, service!);
    const version = await serviceVersionOf(config, service!, project, await standingTextFor(config, project), resolved);
    const hostInput: Record<string, unknown> = {
      run: { provider: runtimeProvider, target: hostTarget(service!), id: hostRun },
      host: {
        project: configName(config), service: service!.name, cwd: hostRoot(config, service!),
        entry: `Read '${factoryRoot()}/procedures/serve-turn.md'; run one turn of Factory service '${service!.name}' for project '${configName(config)}' as host run ${hostRun}. When the turn ends, print exactly one line and nothing else: factory-turn {"service":"${service!.name}","version":"${version}","host":"${hostRun}"}.`,
        wake: mode === 'armed' ? (service!.run.wake === 'timer' ? 'native_timer' : 'native_loop') : 'native_loop',
        model: service!.run.model,
        marker_prefix: TURN_MARKER_PREFIX,
      },
    };
    // An optional parent placement (kind block/tab/session) is the runtime
    // provider's own input: the core only carries it, and the provider decides
    // whether it is required. The host digest keeps its existing projection
    // (the host block only), so the run identity is unchanged.
    if (input.placement !== undefined) {
      if (!isPlainObject(input.placement)) {
        throw usageError('--input 的 placement 必须是对象（kind: block | tab | session）；坐标由 runtime provider 校验', usage);
      }
      hostInput.placement = input.placement;
    }
    hostInput.execution_digest = computeExecutionDigest(hostInput);
    const data = await invokeAdapter({
      manifest,
      command: manifest.entrypointPath,
      object: 'runtime',
      verb: 'start',
      request: requestFor(config, project, 'runtime', 'start', hostInput, hasFlag(args, 'dry_run'), runtimeProvider),
      write: true,
      label: `runtime start (${runtimeProvider})`,
      timeoutSeconds: manifest.timeout ?? DEFAULT_TIMEOUT_SECONDS,
    });
    return { data, lines: [stableJson(data)] };
  }
  // stop
  {
    const taskProvider = bindSlot(config, 'task');
    if (taskProvider === null) {
      throw new CliError('capability_not_bound', 'bind.task 未绑定：stop 只能通过真实 task 写控制请求；未绑定时在当前会话结束该 service', { exitCode: EXIT.usage, usage });
    }
    if (service!.control_task === undefined) {
      throw new CliError('control_task_missing', `service ${service!.name} 没有 control_task：没有可写控制请求的 task（未绑定 task 时只能在当前会话结束它）`, { exitCode: EXIT.usage, usage });
    }
    const taskManifest = requireIntegration(await loadManifests(project, config), taskProvider, 'task', 'request', usage);
    const data = await invokeAdapter({
      manifest: taskManifest,
      command: taskManifest.entrypointPath,
      object: 'task',
      verb: 'request',
      request: requestFor(config, project, 'task', 'request', { key: service!.control_task, request: { kind: 'requirement', body: `停止 service ${service!.name}`, payload: { scope: 'config', action: 'stop', service: service!.name } } }, false, taskManifest.name),
      write: true,
      label: `task request (${taskManifest.name})`,
      timeoutSeconds: taskManifest.timeout ?? DEFAULT_TIMEOUT_SECONDS,
    });
    return { data, lines: ['stop 请求已提交到 control_task；以读回为准'] };
  }
}

async function runtimeHostCaps(config: FactoryConfig, project: string): Promise<HostCapability[]> {
  const provider = bindSlot(config, 'runtime');
  if (!provider) return [];
  const manifests = await loadManifests(project, config);
  const manifest = manifests.manifests.get(provider);
  const caps = manifest?.capabilities as Record<string, unknown> | undefined;
  const host = caps && Array.isArray(caps.host) ? caps.host.filter((item): item is HostCapability => typeof item === 'string') : [];
  return host;
}

async function handleDoctor(args: ParsedArgs): Promise<HandlerResult> {
  const usage = getCommandSpec('doctor')!.usage;
  const serviceUsage = renderObjectHelp(getObjectSpec('service')!);
  const project = resolveProjectDir(flagString(args, 'project'));
  const from = flagString(args, 'from');
  let raw: unknown;
  let configFile: string;
  if (from !== undefined) {
    // --from runs the doctor against a draft config WITHOUT writing it to the
    // project: same static + live paths, nothing lands in .factory/.
    configFile = resolve(from);
    if (!(await Bun.file(configFile).exists())) {
      throw new CliError('config_missing', `--from 指向的文件不存在: ${configFile}`, { exitCode: EXIT.usage, usage });
    }
    raw = await parseYamlFile(configFile);
  } else {
    const path = configPathFor(project);
    if (!(await Bun.file(path).exists())) {
      throw new CliError('config_missing', `缺少 ${CONFIG_RELATIVE}（项目 ${project}）`, {
        exitCode: EXIT.usage,
        usage: `${usage}\n先运行: ${cliInvocation(project, 'init --from <YAML-file>')}`,
      });
    }
    configFile = path;
    raw = await loadMergedConfigRaw(project);
  }
  const config = raw as FactoryConfig;
  const issues = validateConfig(raw);
  const load = await loadManifests(project, config);

  issues.push(...load.issues, ...checkBindingIssues(config, load.manifests));
  const errors = errorIssues(issues);
  const configValid = errors.length === 0;
  const live = flagBool(args, 'live');
  const dryRun = hasFlag(args, 'dry_run');
  const bind = isPlainObject(config.bind) ? config.bind : {};

  const sections: Record<string, Record<string, unknown>> = {};
  const boundNames: string[] = [];
  const boundSlots: [capability: string, name: string][] = [];
  for (const capability of ['task', 'runtime', 'channel', 'repository', 'compute'] as const) {
    const name = bind[capability];
    if (typeof name === 'string' && name.trim().length > 0) boundSlots.push([capability, name]);
  }
  // Native workflows are files, so their "provider" check is parsing every layer.
  const workflowRootsInfo = workflowRoots(project);
  const workflowSummaries = listWorkflows(project, { roots: workflowRootsInfo });
  const workflowErrors = workflowSummaries.filter((summary) => summary.error !== undefined);
  for (const [capability, name] of boundSlots) {
    if (!boundNames.includes(name)) boundNames.push(name);
    const manifest = load.manifests.get(name);
    const declared = manifest?.provides[capability] ?? [];
    const registered = getObjectSpec(capability)?.verbs.map((verb) => verb.verb) ?? [];
    const existing = sections[name];
    const capabilities = existing ? [...(existing.capabilities as string[]), capability] : [capability];
    const previousMissing = existing ? (existing.verbs_missing as string[]) : [];
    sections[name] = {
      capabilities,
      manifest_ok: manifest !== undefined,
      entrypoint: manifest?.entrypoint ?? null,
      verbs_available: registered.filter((verb) => declared.includes(verb)),
      verbs_missing: registered.filter((verb) => !declared.includes(verb) && !previousMissing.includes(verb)),
      bins_ok: (manifest?.requires?.bins ?? []).every((bin) => Bun.which(bin) !== null),
      check: existing?.check ?? null,
    };
  }

  let secretsSection: Record<string, unknown> | null = null;
  let secretsOk = true;
  if (isPlainObject(config.secrets)) {
    const provider = typeof config.secrets.provider === 'string' ? config.secrets.provider : null;
    if (provider === 'dotenv') {
      const envRel = typeof config.secrets.file === 'string' && config.secrets.file.trim().length > 0
        ? config.secrets.file.trim().replace(/^\.\//, '').replace(/^\/+/, '')
        : '.env';
      const gitignoreOk = await isGitignoreProtecting(project, envRel);
      const fileExists = existsSync(join(project, envRel));
      secretsOk = gitignoreOk;
      if (!gitignoreOk) {
        issues.push({
          level: 'warning',
          path: 'secrets.file',
          message: `${envRel} 未被 .gitignore 忽略；存在密钥提交风险`,
        });
      }
      secretsSection = {
        provider,
        file: envRel,
        gitignore_ok: gitignoreOk,
        file_exists: fileExists,
        required_env: Array.isArray(config.secrets.required_env) ? config.secrets.required_env : [],
      };
    } else if (provider === '1password') {
      const opBinOk = Bun.which('op') !== null;
      secretsOk = opBinOk;
      if (!opBinOk) {
        issues.push({
          level: 'warning',
          path: 'secrets.provider',
          message: 'PATH 找不到 op（1Password CLI）；secrets.provider=1password 需要 op',
        });
      }
      secretsSection = {
        provider,
        op_bin_ok: opBinOk,
        vault: typeof config.secrets.vault === 'string' ? config.secrets.vault : null,
        item: typeof config.secrets.item === 'string' ? config.secrets.item : null,
        refs_count: isPlainObject(config.secrets.refs) ? Object.keys(config.secrets.refs).length : 0,
        required_env: Array.isArray(config.secrets.required_env) ? config.secrets.required_env : [],
      };
    }
  }

  const blocked: { scope: string; reason: string }[] = errors.map((issue) => ({ scope: issue.path, reason: issue.message }));
  for (const issue of issues) {
    if (issue.level === 'warning' && /PATH 找不到/.test(issue.message)) blocked.push({ scope: issue.path, reason: issue.message });
  }
  if (secretsSection && secretsSection.provider === 'dotenv' && secretsSection.gitignore_ok === false) {
    blocked.push({
      scope: 'secrets',
      reason: `${String(secretsSection.file)} 未被 .gitignore 忽略；存在密钥提交风险`,
    });
  }

  for (const failure of workflowErrors) blocked.push({ scope: `workflow:${failure.id}`, reason: failure.error ?? '无法解析' });
  const serviceWorkflows = parsedServices(config).map((service) => {
    const { resolved, unsupported } = resolveWorkflows(project, service);
    return { service, resolved, unsupported };
  });
  for (const entry of serviceWorkflows) {
    for (const missing of entry.unsupported) {
      blocked.push({ scope: `service.${entry.service.name}.workflows`, reason: `${missing.ref}: ${missing.reason}` });
    }
  }

  const isAssistantBotMode = config.persist?.bot_mode === 'assistant';
  let liveReady: boolean | null = null;

  if (live) {
    let allOk = configValid && workflowErrors.length === 0 && secretsOk;
    for (const name of boundNames) {
      const manifest = load.manifests.get(name);
      const section = sections[name]!;
      const sectionCaps = Array.isArray(section.capabilities) ? (section.capabilities as string[]) : [];
      if (isAssistantBotMode && sectionCaps.length > 0 && sectionCaps.every((cap) => cap === 'channel')) {
        section.check = {
          ran: false,
          ok: true,
          skipped: true,
          reason: 'assistant_mode',
          detail: 'persist.bot_mode=assistant：跳过外部人机 IM 通道探测，AMG 仅用于内部 A2A / Inbox 协作',
        };
        continue;
      }
      if (!manifest) {
        allOk = false;
        section.check = { ran: false, ok: false, detail: '缺少 manifest，无法探测' };
        continue;
      }
      try {
        const data = await invokeAdapter({
          manifest,
          command: manifest.checkPath ?? manifest.entrypointPath,
          object: 'integration',
          verb: 'check',
          request: requestFor(config, project, 'integration', 'check', { live: true }, dryRun, name),
          write: false,
          label: `integration ${name} check`,
          timeoutSeconds: manifest.timeout ?? DEFAULT_TIMEOUT_SECONDS,
        });
        // Truth is the provider's own readiness claim: adapters report `ready`.
        const ok = isPlainObject(data) && (data.ready === true || data.live_ready === true);
        section.check = { ran: true, ok, detail: ok ? null : summarizeCheck(data) };
        if (!ok) {
          allOk = false;
          blocked.push({ scope: `integration:${name}`, reason: summarizeCheck(data) });
        }
      } catch (error) {
        allOk = false;
        const detail = error instanceof CliError ? `${error.code}: ${error.message}` : describeUnknown(error);
        section.check = { ran: true, ok: false, detail };
        blocked.push({ scope: `integration:${name}`, reason: detail });
      }
    }
    liveReady = allOk;
  }

  const serviceSections: Record<string, unknown> = {};
  if (live) {
    for (const service of parsedServices(config)) {
      const provider = bindSlot(config, 'runtime');
      const address = { provider, target: hostTarget(service), id: hostRunId(configName(config), service.name) };
      const problems: string[] = [];
      const notes: string[] = [];
      let turns: RuntimeTurn[] = [];
      let liveState: boolean | null = null;
      if (provider === null) {
        // Legitimate: a manual project runs this service in the current session.
        notes.push('bind.runtime 未绑定：只能在当前 harness 会话里推进一轮，没有可查询的宿主地址');
      } else {
        try {
          const runtimeManifest = requireIntegration(load, provider, 'runtime', 'status', usage);
          const status = await invokeAdapter({
            manifest: runtimeManifest,
            command: runtimeManifest.entrypointPath,
            object: 'runtime',
            verb: 'status',
            request: requestFor(config, project, 'runtime', 'status', { run: address }, false, provider),
            write: false,
            label: `runtime status (${service.name})`,
            timeoutSeconds: runtimeManifest.timeout ?? DEFAULT_TIMEOUT_SECONDS,
          });
          liveState = true;
          if (isPlainObject(status) && Array.isArray(status.turns)) turns = status.turns as RuntimeTurn[];
        } catch (e) {
          liveState = false;
          problems.push(`runtime status: ${describeUnknown(e)}`);
        }
      }
      const { resolved } = resolveWorkflows(project, service);
      const adoption = evaluateAdoption(turns, {
        service: service.name,
        version: await serviceVersionOf(config, service, project, await standingTextFor(config, project), resolved),
        host: hostRunId(configName(config), service.name),
      });
      if (!adoption.ready && adoption.healthy_turns_on_version < 2) {
        problems.push(`adoption: ${adoption.healthy_turns_on_version}/2 个当前版本的健康轮次`);
      }
      serviceSections[service.name] = {
        address, live: liveState, notes,
        adoption: { ...adoption, ready: liveState === true ? adoption.ready : false },
        blocked: problems,
      };
      for (const problem of problems) blocked.push({ scope: `service.${service.name}`, reason: problem });
    }
  }

  const data = {
    project,
    config_file: configFile,
    bot_mode: config.persist?.bot_mode ?? null,
    services: parsedServices(config).map((s) => serviceSummary(config, s)),
    live,
    config_valid: configValid,
    live_ready: liveReady,
    services_live: serviceSections,
    integrations: sections,
    workflows: {
      roots: (['builtin', 'global', 'project'] as const).map((layer) => ({
        layer,
        path: workflowRootsInfo[layer],
        exists: existsSync(workflowRootsInfo[layer]),
      })),
      available: workflowSummaries.map((summary) => summary.id),
      errors: workflowErrors.map((summary) => ({ id: summary.id, error: summary.error })),
      services: serviceWorkflows.map((entry) => ({
        service: entry.service.name,
        resolved: entry.resolved.map((item) => item.ref),
        unsupported: entry.unsupported,
      })),
    },
    available_integrations: [...load.manifests.keys()].sort(),
    secrets: secretsSection,
    blocked,
    warnings: issues.filter((issue) => issue.level === 'warning').map((issue) => `${issue.path}: ${issue.message}`),
  };

  const lines = [
    `project: ${project}`,
    `config_valid: ${configValid}`,
    `live_ready: ${liveReady === null ? 'null（未运行 --live）' : String(liveReady)}`,
  ];
  for (const [name, section] of Object.entries(sections)) {
    const check = section.check as { ran: boolean; ok: boolean; detail: string | null } | null;
    lines.push(
      `- ${name}: manifest=${section.manifest_ok} entrypoint=${section.entrypoint} verbs_missing=${JSON.stringify(section.verbs_missing)} bins_ok=${section.bins_ok} check=${check ? (check.ran ? String(check.ok) : 'not-run') : 'not-run'}`,
    );
  }
  if (secretsSection) {
    if (secretsSection.provider === 'dotenv') {
      lines.push(`- secrets: provider=dotenv file=${secretsSection.file} gitignore_ok=${secretsSection.gitignore_ok} file_exists=${secretsSection.file_exists}`);
    } else {
      lines.push(`- secrets: provider=${secretsSection.provider} op_bin_ok=${secretsSection.op_bin_ok} refs=${secretsSection.refs_count}`);
    }
  }
  lines.push(
    `- workflows: ${workflowSummaries.length} 个（builtin ${workflowRootsInfo.builtin}${existsSync(workflowRootsInfo.builtin) ? '' : ' ·缺失'} / global ${workflowRootsInfo.global}${existsSync(workflowRootsInfo.global) ? '' : ' ·缺失'} / project ${workflowRootsInfo.project}${existsSync(workflowRootsInfo.project) ? '' : ' ·缺失'}）`,
  );
  if (blocked.length > 0) {
    lines.push('', 'blocked:');
    for (const entry of blocked) lines.push(`  - ${entry.scope}: ${entry.reason}`);
  }
  const warnings = data.warnings;
  if (warnings.length > 0) {
    lines.push('', 'warnings:');
    for (const warning of warnings) lines.push(`  - ${warning}`);
  }
  lines.push('', '静态通过不等于 live 就绪；config_valid / live_ready / services_live 是独立结论。');

  return { data, lines, exitCode: configValid && liveReady !== false ? EXIT.ok : EXIT.error };
}

function withRuntimeRunAddress(spec: ObjectSpec, manifest: IntegrationManifest, config: FactoryConfig, input: Record<string, unknown>): void {
  // Runtime verbs address a run: the CLI surface's id/target become the
  // adapter's RunAddress {run: {provider, target, id}}.
  if (spec.object !== 'runtime') return;
  const runId = typeof input.id === 'string' ? input.id : '';
  if (!runId || input.run !== undefined) return;
  let runTarget = typeof input.target === 'string' ? input.target.trim() : '';
  const isTargetAwareRuntime = manifest.name === 'tern' || manifest.name === 'tmux';
  if (!runTarget && isTargetAwareRuntime) {
    const providerCfg = isPlainObject(config.integrations?.[manifest.name])
      ? (config.integrations?.[manifest.name] as Record<string, unknown>)
      : null;
    const targets = providerCfg?.targets;
    const only = Array.isArray(targets) && targets.length === 1 ? targets[0] : null;
    if (isPlainObject(only) && typeof only.id === 'string') runTarget = only.id;
  }
  if (!runTarget && isTargetAwareRuntime) {
    input.run = { provider: manifest.name, id: runId };
  } else {
    input.run = { provider: manifest.name, target: runTarget || manifest.name, id: runId };
  }
}

async function standingTextFor(config: FactoryConfig, project: string): Promise<string> {
  const standing = await readStandingOrders(project);
  return standing.exists ? standing.text : '';
}

async function handleStatus(args: ParsedArgs): Promise<HandlerResult> {
  const usage = getCommandSpec('status')!.usage;
  const project = resolveProjectDir(flagString(args, 'project'));
  const config = await loadConfigFile(project);
  const load: ManifestLoad = await loadManifests(project, config);
  const milestone = flagString(args, 'milestone', usage) ?? null;
  const filter = flagJsonObject(args, 'filter', usage) ?? null;
  const taskProvider = typeof config.bind?.task === 'string' ? config.bind.task : '';
  if (taskProvider.length === 0) {
    throw new CliError('capability_not_bound', 'bind.task 未配置：status 无法读取协调状态', { exitCode: EXIT.usage, usage });
  }
  const taskManifest = requireIntegration(load, taskProvider, 'task', 'list', usage);
  const taskData = await invokeAdapter({
    manifest: taskManifest,
    command: taskManifest.entrypointPath,
    object: 'task',
    verb: 'list',
    request: requestFor(config, project, 'task', 'list', taskListInput(milestone, filter), false, taskManifest.name),
    write: false,
    label: `task list (${taskManifest.name})`,
    timeoutSeconds: taskManifest.timeout ?? DEFAULT_TIMEOUT_SECONDS,
  });
  // Optional Git canonical adoption metadata
  let gitInfo: { head_sha: string | null; branch: string | null; remote: string | null } | null = null;
  try {
    const headProc = await runProcess(['git', 'rev-parse', 'HEAD'], project, 5000);
    if (headProc.exitCode === 0 && headProc.stdout.trim().length > 0) {
      const branchProc = await runProcess(['git', 'rev-parse', '--abbrev-ref', 'HEAD'], project, 5000);
      const remoteProc = await runProcess(['git', 'config', '--get', 'remote.origin.url'], project, 5000);
      gitInfo = {
        head_sha: headProc.stdout.trim(),
        branch: branchProc.exitCode === 0 ? branchProc.stdout.trim() : null,
        remote: remoteProc.exitCode === 0 ? remoteProc.stdout.trim() : null,
      };
    }
  } catch {
    // Non-git project or git command failed; retain null
  }

  const repositoryProvider = typeof config.bind?.repository === 'string' ? config.bind.repository : '';
  const repositoryManifest = repositoryProvider.length > 0 ? load.manifests.get(repositoryProvider) : undefined;
  const probeErrors: { task: string | null; code: string; message: string }[] = [];
  const rows: Record<string, unknown>[] = [];
  let enriched = 0;

  for (const task of extractTasks(taskData)) {
    const key = typeof task.key === 'string' ? task.key : typeof task.id === 'string' ? task.id : null;
    const progress = isPlainObject(task.progress) ? task.progress : {};
    const prs = Array.isArray(progress.prs) ? progress.prs : Array.isArray(task.prs) ? task.prs : [];
    const runs = Array.isArray(progress.runs) ? progress.runs.filter(isPlainObject) : [];
    const row: Record<string, unknown> = {
      key,
      title: typeof task.title === 'string' ? task.title : null,
      state: typeof task.state === 'string' ? task.state : null,
      runs: runs.map((run) => ({ service: run.service ?? null, address: run.address ?? null })),
      request_ids: Array.isArray(progress.request_ids) ? progress.request_ids : [],
      url: typeof task.url === 'string' ? task.url : null,
      changes: [] as Record<string, unknown>[],
      changes_probed: false,
    };
    if (prs.length > 0) {
      if (!repositoryManifest) {
        probeErrors.push({ task: key, code: 'capability_not_bound', message: 'bind.repository 未绑定：无法核对 PR 事实' });
      } else if (enriched >= STATUS_ENRICH_LIMIT) {
        probeErrors.push({ task: key, code: 'status_truncated', message: `超过 ${STATUS_ENRICH_LIMIT} 个 repository 探测，本行未增强` });
      } else {
        enriched += 1;
        try {
          const data = await invokeAdapter({
            manifest: repositoryManifest,
            command: repositoryManifest.entrypointPath,
            object: 'repository',
            verb: 'find',
            request: requestFor(config, project, 'repository', 'find', { task: key ?? undefined }, false, repositoryManifest.name),
            write: false,
            label: `repository find (${repositoryManifest.name})`,
            timeoutSeconds: repositoryManifest.timeout ?? DEFAULT_TIMEOUT_SECONDS,
          });
          row.changes = extractChanges(data).map((change) => ({
            ref: change.ref ?? change.id ?? change.key ?? null,
            state: typeof change.state === 'string' ? change.state : 'unknown',
            merged: change.state === 'merged',
            head_sha: change.head_sha ?? null,
            url: change.url ?? null,
          }));
          row.changes_probed = true;
        } catch (error) {
          const cliError = error instanceof CliError ? error : undefined;
          probeErrors.push({ task: key, code: cliError?.code ?? 'repository_probe_failed', message: cliError?.message ?? describeUnknown(error) });
        }
      }
    }
    rows.push(row);
  }

  const counts: Record<string, number> = { in_flight: 0, merged: 0, other: 0 };
  for (const row of rows) {
    const changes = Array.isArray(row.changes) ? row.changes as Record<string, unknown>[] : [];
    if (changes.some((change) => change.merged === true)) counts.merged += 1;
    else if ((row.runs as { address?: string | null }[] | undefined)?.some((run) => run.address)) counts.in_flight += 1;
    else counts.other += 1;
  }

  const data = {
    project,
    services: parsedServices(config).map((s) => serviceSummary(config, s)),
    git: gitInfo,
    milestone,
    filter,
    counts,
    tasks: rows,
    degraded: probeErrors.length > 0,
    probe_errors: probeErrors,
    notes: [
      '开放 PR 不等于已 merge；只有 repository 明确报告 merged 才计为已合并。',
      'delivered 以 repository 明确报告 merged 为准；有 runs 而未 merged 的任务计为 in_flight。',
    ],
  };

  const servicesList = parsedServices(config);
  const lines = [
    `project: ${project}`,
    `services: ${servicesList.map((s) => s.name).join(', ') || 'none'}${milestone ? ` · milestone: ${milestone}` : ''}${filter ? ` · filter: ${stableJson(filter)}` : ''}`,
    `tasks: ${rows.length}（in_flight ${counts.in_flight} / merged ${counts.merged} / other ${counts.other}）`,
  ];
  for (const row of rows) {
    const changes = row.changes as Record<string, unknown>[];
    const changeText = changes.length === 0 ? (row.changes_probed ? 'no change' : 'repository: 未探测') : changes.map((change) => `${change.ref}(${change.merged ? 'merged' : change.state})`).join(' ');
    lines.push(`- ${row.key} ${row.state ?? '-'} ${changeText}`);
  }
  if (probeErrors.length > 0) {
    lines.push('', 'degraded:');
    for (const entry of probeErrors) lines.push(`  - ${entry.task ?? '-'}: ${entry.code} ${entry.message}`);
  }
  lines.push('', ...data.notes);
  return { data, lines };
}

async function handleContext(args: ParsedArgs): Promise<HandlerResult> {
  const usage = getCommandSpec('context')!.usage;
  const project = resolveProjectDir(flagString(args, 'project'));
  const config = await loadConfigFile(project);
  const load = await loadManifests(project, config);
  const standing = await readStandingOrders(project);
  const mergedOrders = await loadMergedOrders(project);
  const bind = isPlainObject(config.bind) ? config.bind : {};

  const integrations: Record<string, unknown> = {};
  for (const name of Object.keys(config.integrations ?? {})) {
    const manifest = load.manifests.get(name);
    integrations[name] = {
      manifest_ok: manifest !== undefined,
      dir: manifest?.dir ?? null,
      entrypoint: manifest?.entrypoint ?? null,
      provides: manifest?.provides ?? {},
      requires: manifest?.requires ?? {},
      timeout: manifest?.timeout ?? null,
      capabilities: manifest?.capabilities ?? null,
      skills: manifest?.skills ?? null,
    };
  }
  const secretEnv = collectSecretEnvNames(config).map((name) => ({ name, set: (process.env[name] ?? '').length > 0 }));
  const workflowRootsInfo = workflowRoots(project);
  const workflowSummaries = listWorkflows(project, { roots: workflowRootsInfo });

  const data = {
    project,
    factory_root: factoryRoot(project),
    cli: factoryCliPath(project),
    config_file: configPathFor(project),
    local_config_file: existsSync(localConfigPathFor(project)) ? localConfigPathFor(project) : null,
    standing_orders: {
      file: standing.path,
      exists: standing.exists,
      lines: standing.text.length > 0 ? standing.text.split('\n').length : 0,
      text: standing.text,
    },
    local_orders: {
      file: mergedOrders.local_path,
      exists: mergedOrders.local_exists,
      lines: mergedOrders.local_text.length > 0 ? mergedOrders.local_text.split('\n').length : 0,
      overrides_count: mergedOrders.overrides_count,
      entries: mergedOrders.entries,
      text: mergedOrders.local_text,
    },
    orders: mergedOrders,
    bindings: {
      task: bindSlot(config, 'task'),
      repository: bindSlot(config, 'repository'),
      runtime: bindSlot(config, 'runtime'),
      channel: bindSlot(config, 'channel'),
      compute: bindSlot(config, 'compute'),
    },
    workflows: {
      roots: (['builtin', 'global', 'project'] as const).map((layer) => ({
        layer,
        path: workflowRootsInfo[layer],
        exists: existsSync(workflowRootsInfo[layer]),
      })),
      effective: Object.fromEntries(workflowSummaries.map((summary) => [summary.id, summary.source.kind])),
    },
    services: parsedServices(config).map((s) => serviceSummary(config, s)),
    max_parallel: config.max_parallel ?? null,
    artifacts: config.artifacts ?? null,
    task: { scope: config.task?.scope ?? null, states: config.task?.states ?? null },
    repository: { scope: config.repository?.scope ?? null, unit: config.repository?.unit ?? null },
    config_writer: config.config_writer ?? null,
    roles: (config.roles ?? []).map((role) => ({ id: role.id, playbook: role.playbook ?? null, entry: role.entry === true })),
    members: (config.members ?? []).map((member) => ({ id: member.id, kind: member.kind ?? null })),
    channels: (config.channels ?? []).map((channel) => channel.id),
    handoff: config.handoff ?? [],
    handoff_policy: { default: config.handoff_policy?.default ?? 'direct' },
    persist: {
      bot_mode: config.persist?.bot_mode ?? null,
      defaults: normalizePersistentDefaults(config.persist),
      agents: normalizePersistentAgents(config.persist),
      inboxes: normalizePersistentInboxes(config.persist),
      schedules: normalizePersistentSchedules(config.persist),
      watchers: normalizePersistentWatchers(config.persist),
    },
    integrations,
    available_integrations: [...load.manifests.keys()].sort(),
    secrets: config.secrets ?? null,
    model_policy: config.model_policy ?? null,
    deployment: config.deployment ?? null,
    secret_env: secretEnv,
    usage: `bun ${factoryCliPath(project)} --project ${project} <对象> <动词> --input '<JSON>' --json [--dry-run]`,
    commands: {
      create: '/factory-create',
      setup: '/factory-setup',
      maintain: '/factory-maintain',
      factory: '/factory',
      help: '/factory help',
    },
  };

  const lines = [
    `project: ${project}`,
    `cli: ${data.cli}`,
    `config: ${data.config_file}`,
    `services: ${data.services.map((s: { name: string }) => s.name).join(', ') || 'none'} · max_parallel: ${data.max_parallel ?? '-'}`,
    `bind: ${Object.entries(bind).map(([capability, name]) => `${capability}=${name}`).join(' ')}`,
    `config_writer: ${data.config_writer ?? '（无 service，无需写者）'}`,
    `standing_orders: ${standing.exists ? `${standing.path}（${data.standing_orders.lines} 行）` : '缺失'}`,
    `local_orders: ${mergedOrders.local_exists ? `${mergedOrders.local_path}（${mergedOrders.overrides_count} 条，conflicts=${mergedOrders.conflicts.length}）` : '无'}`,
    `integrations: ${Object.keys(integrations).join(', ') || '（无 provider 配置段）'}`,
    `可用 integration: ${data.available_integrations.join(', ') || '（无）'}`,
    `secret env（只列名）: ${secretEnv.map((entry) => `${entry.name}=${entry.set ? 'set' : 'unset'}`).join(', ') || '（无）'}`,
    `命令入口: ${Object.values(data.commands).join(' · ')}`,
    `用法: ${data.usage}`,
  ];
  return { data, lines };
}

/** Extract task records from an adapter response: array, {tasks}, or {issues}. */
export function extractTasks(data: unknown): Record<string, unknown>[] {
  if (Array.isArray(data)) return data.filter(isPlainObject);
  if (isPlainObject(data)) {
    const tasks = data.tasks;
    if (Array.isArray(tasks)) return tasks.filter(isPlainObject);
    if (Array.isArray(data.issues)) return data.issues.filter(isPlainObject);
  }
  return [];
}

/** Services whose native intake.select matches the task's provider-reported state and labels. */
function matchedServices(services: ServiceDef[], task: Record<string, unknown> | null): ServiceName[] {
  if (!task) return [];
  const state = isPlainObject(task.state) ? String((task.state as Record<string, unknown>).name ?? '') : String(task.state ?? '');
  const labels = Array.isArray(task.labels)
    ? task.labels.map((entry) => (isPlainObject(entry) ? String((entry as Record<string, unknown>).name ?? entry) : String(entry)))
    : [];
  return services.filter((service) => service.intake !== undefined && serviceMatches(service.intake.select, state, labels)).map((service) => service.name);
}

function labelsMatch(select: Record<string, unknown>, task: Record<string, unknown> | null): boolean {
  if (!task) return false;
  const labels = taskLabels(task);
  for (const [key, condition] of Object.entries(select)) {
    if (key === 'labels') {
      const c = condition as Record<string, unknown>;
      const name = isPlainObject(c.name) ? c.name as Record<string, unknown> : {};
      if (typeof name.eq === 'string' && !labels.includes(name.eq)) return false;
      if (Array.isArray(name.includes) && !name.includes.every((want) => labels.includes(String(want)))) return false;
    }
  }
  return true;
}

function taskLabels(task: Record<string, unknown>): string[] {
  return Array.isArray(task.labels)
    ? task.labels.map((entry) => (isPlainObject(entry) ? String((entry as Record<string, unknown>).name ?? entry) : String(entry)))
    : [];
}

function serviceMatches(select: Record<string, unknown>, state: string, labels: string[]): boolean {
  for (const [key, condition] of Object.entries(select)) {
    if (key === 'state') {
      const c = condition as Record<string, unknown>;
      const name = isPlainObject(c.name) ? c.name as Record<string, unknown> : {};
      if (typeof name.eq === 'string' && name.eq !== state) return false;
    } else if (key === 'labels') {
      const c = condition as Record<string, unknown>;
      const name = isPlainObject(c.name) ? c.name as Record<string, unknown> : {};
      if (typeof name.eq === 'string' && !labels.includes(name.eq)) return false;
      if (Array.isArray(name.includes) && !name.includes.every((want) => labels.includes(String(want)))) return false;
    }
  }
  return true;
}

/** Services that claimed the task or own an in-flight run on it, from progress runs[]. */
function claimedServices(task: Record<string, unknown> | null): ServiceName[] {
  if (!task) return [];
  const progress = isPlainObject(task.progress) ? task.progress : null;
  const runs = progress && Array.isArray(progress.runs) ? progress.runs : [];
  const runsAlt = Array.isArray(task.runs) ? task.runs : [];
  const out = new Set<string>();
  for (const run of [...runs, ...runsAlt]) {
    if (isPlainObject(run) && typeof run.service === 'string') out.add(run.service);
  }
  return [...out] as ServiceName[];
}
