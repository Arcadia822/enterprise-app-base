import { mkdir, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { CliError, EXIT, truncate } from './errors.ts';
import {
  isPlainObject,
  type FactoryConfig,
  type Issue,
  type PersistBotMode,
  type PersistEffort,
  type PersistHarness,
  type PersistImBinding,
  type PersistSessionMode,
  type PersistSpawnMode,
  type PersistWatcherType,
  type SecretsProvider,
  type TaskTier,
} from './types.ts';
import { parseService, resolveConfigWriter, type ServiceName } from './service.ts';

export const CONFIG_RELATIVE = '.factory/factory.yaml';
export const LOCAL_CONFIG_RELATIVE = '.factory/local.yaml';
export const STANDING_RELATIVE = '.factory/standing-orders.md';
export const LOCAL_ORDERS_RELATIVE = '.factory-state/local-orders.md';

export const PERSIST_HARNESSES: readonly PersistHarness[] = ['agy', 'omp', 'claude-code', 'codex', 'hermes', 'inherit'];
export const PERSIST_SPAWN_MODES: readonly PersistSpawnMode[] = ['in-swarm', 'independent', 'amg-new-session'];
export const PERSIST_SESSION_MODES: readonly PersistSessionMode[] = ['plain', 'swarm', 'teamwork'];
export const PERSIST_EFFORTS: readonly PersistEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
export const PERSIST_WATCHER_TYPES: readonly PersistWatcherType[] = ['launchd', 'systemd', 'agent', 'command'];
export const PERSIST_BOT_MODES: readonly PersistBotMode[] = ['native-bot', 'external-bot', 'assistant'];
export const PERSIST_IM_BINDINGS: readonly PersistImBinding[] = ['optional', 'required', 'none'];
export const PERSIST_AGENT_CHANNEL_MODES = ['bot_channel', 'thread'] as const;
export const TASK_TIERS: readonly TaskTier[] = ['extreme', 'hard', 'normal', 'simple'];
export const SECRETS_PROVIDERS: readonly SecretsProvider[] = ['1password', 'dotenv'];

const PLACEHOLDER_WORDS: Record<string, true> = {
  todo: true,
  tbd: true,
  fixme: true,
  placeholder: true,
  changeme: true,
  'change-me': true,
  change_me: true,
  example: true,
  sample: true,
  none: true,
  null: true,
  '...': true,
  '…': true,
  '-': true,
  'your-value': true,
  yourvalue: true,
};

/**
 * A value is a placeholder when the config would read as "configured" while
 * naming no real resource: empty, angle-bracketed, a filler word, or the
 * README's own illustrative `owner/repo` / `<uuid>` shapes.
 */
export function isPlaceholder(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) return true;
  if (/[<>]/.test(trimmed)) return true;
  if (PLACEHOLDER_WORDS[trimmed.toLowerCase()] === true) return true;
  if (/^(owner|org|repository|repo|user|team|project|group|your[-_]?\w*)\s*\/\s*[a-z0-9._-]+$/i.test(trimmed)) return true;
  return false;
}

const SECRET_KEY = /(secret|token|passwd|passphrase|password|api[_-]?key|apikey|private[_-]?key|credential|access[_-]?key|bearer|client[_-]?secret)/i;
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const SECRET_VALUE =
  /(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.)/;

export function configPathFor(project: string): string {
  return join(resolve(project), CONFIG_RELATIVE);
}

export function localConfigPathFor(project: string): string {
  return join(resolve(project), LOCAL_CONFIG_RELATIVE);
}

export function standingOrdersPathFor(project: string): string {
  return join(resolve(project), STANDING_RELATIVE);
}

export function localOrdersPathFor(project: string): string {
  return join(resolve(project), LOCAL_ORDERS_RELATIVE);
}


function walkStrings(value: unknown, path: string, visit: (text: string, path: string) => void): void {
  if (typeof value === 'string') {
    visit(value, path);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => walkStrings(item, `${path}[${index}]`, visit));
    return;
  }
  if (isPlainObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      walkStrings(item, path.length > 0 ? `${path}.${key}` : key, visit);
    }
  }
}

/** Every `*_env` reference in the config, in first-seen order. */
export function collectSecretEnvNames(config: FactoryConfig): string[] {
  const names = new Set<string>();
  walkStrings(config, '', (text, path) => {
    const leaf = path.split('.').pop() ?? '';
    if (/(^|_)env$/i.test(leaf) && ENV_NAME.test(text)) names.add(text);
  });
  if (isPlainObject(config.secrets)) {
    if (isPlainObject(config.secrets.refs)) {
      for (const envKey of Object.keys(config.secrets.refs)) {
        if (ENV_NAME.test(envKey)) names.add(envKey);
      }
    }
    if (Array.isArray(config.secrets.required_env)) {
      for (const item of config.secrets.required_env) {
        if (typeof item === 'string' && ENV_NAME.test(item)) names.add(item);
      }
    }
  }
  return [...names];
}

interface ValidationContext {
  issues: Issue[];
  error: (path: string, message: string) => void;
  warn: (path: string, message: string) => void;
}

const SECRETS_ALLOWED_KEYS = new Set(['provider', 'vault', 'item', 'refs', 'file', 'example', 'required_env']);

function checkSecretStrings(value: unknown, path: string, ctx: ValidationContext): void {
  walkStrings(value, path, (text, textPath) => {
    if (SECRET_VALUE.test(text)) {
      ctx.error(textPath, '疑似裸密钥值；配置只允许引用环境变量名或 op:// 引用');
    }
  });
}

function checkSecretsSection(value: unknown, ctx: ValidationContext): void {
  if (!isPlainObject(value)) {
    checkSecretStrings(value, 'secrets', ctx);
    return;
  }
  for (const [key, item] of Object.entries(value)) {
    const subPath = `secrets.${key}`;
    if (key === 'refs') {
      if (isPlainObject(item)) {
        for (const [envKey, refVal] of Object.entries(item)) {
          const refPath = `secrets.refs.${envKey}`;
          if (!ENV_NAME.test(envKey)) {
            ctx.error(refPath, '必须是大写环境变量名（如 LINEAR_API_KEY），不能是密钥值');
          }
          if (typeof refVal !== 'string' || SECRET_VALUE.test(refVal) || !refVal.startsWith('op://')) {
            ctx.error(refPath, 'refs 值必须是以 op:// 开头的 1Password secret reference，不能写裸密钥');
          }
        }
      } else {
        checkSecretStrings(item, subPath, ctx);
      }
      continue;
    }
    if (key === 'required_env') {
      if (Array.isArray(item)) {
        item.forEach((envItem, index) => {
          const itemPath = `secrets.required_env[${index}]`;
          if (typeof envItem === 'string' && SECRET_VALUE.test(envItem)) {
            ctx.error(itemPath, '疑似裸密钥值；配置只允许引用环境变量名');
          } else if (typeof envItem !== 'string' || !ENV_NAME.test(envItem)) {
            ctx.error(itemPath, '必须是大写环境变量名（如 MY_APP_SECRET），不能是密钥值');
          }
        });
      } else {
        checkSecretStrings(item, subPath, ctx);
      }
      continue;
    }
    if (SECRETS_ALLOWED_KEYS.has(key)) {
      checkSecretStrings(item, subPath, ctx);
      continue;
    }
    // Unknown keys inside `secrets` keep the strict SECRET_KEY + SECRET_VALUE checks.
    checkSecrets({ [key]: item }, 'secrets', ctx);
  }
}

function checkSecrets(value: unknown, path: string, ctx: ValidationContext): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => checkSecrets(item, `${path}[${index}]`, ctx));
    return;
  }
  if (!isPlainObject(value)) {
    if (typeof value === 'string' && SECRET_VALUE.test(value)) {
      ctx.error(path, '疑似裸密钥值；配置只允许引用环境变量名');
    }
    return;
  }
  for (const [key, item] of Object.entries(value)) {
    const childPath = path.length > 0 ? `${path}.${key}` : key;
    if (path === '' && key === 'secrets') {
      checkSecretsSection(item, ctx);
      continue;
    }
    const isEnvRef = /(^|_)env$/i.test(key);
    if (SECRET_KEY.test(key) && !isEnvRef) {
      ctx.error(childPath, `不允许直接写密钥字段；改为 ${key}_env 引用环境变量名（值形如 MY_APP_SECRET）`);
      continue;
    }
    if (isEnvRef) {
      if (typeof item !== 'string' || !ENV_NAME.test(item)) {
        ctx.error(childPath, '必须是大写环境变量名（如 PROVIDER_TOKEN_ENV），不能是密钥值');
      }
      continue;
    }
    checkSecrets(item, childPath, ctx);
  }
}

/**
 * Placeholder rejection applies to fields that name a real resource (ids,
 * paths, bindings). Free text — permissions enums, standing orders, handoff
 * prose, probe argv, artifact descriptions — is not a resource identifier and
 * must not be rejected for containing filler words or angle brackets.
 */
function checkResourceValues(config: FactoryConfig, ctx: ValidationContext): void {
  const resource = (path: string, value: unknown): void => {
    if (value === undefined) return;
    if (typeof value !== 'string') {
      ctx.error(path, '必须是字符串');
      return;
    }
    if (isPlaceholder(value)) ctx.error(path, `拒绝占位/空值 ${JSON.stringify(truncate(value, 60))}；请填真实资源`);
  };
  const eachString = (path: string, value: unknown): void => {
    if (value === undefined) return;
    if (!Array.isArray(value)) {
      ctx.error(path, '必须是字符串数组');
      return;
    }
    value.forEach((item, index) => resource(`${path}[${index}]`, item));
  };
  const tree = (path: string, node: unknown): void => {
    if (typeof node === 'string') {
      resource(path, node);
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((item, index) => tree(`${path}[${index}]`, item));
      return;
    }
    if (!isPlainObject(node)) return;
    for (const [key, value] of Object.entries(node)) {
      // Provider state names (e.g. Linear's "Todo") and env references are not
      // resource identifiers; leave them to their own checks.
      if (/(^|_)env$/i.test(key) || key === 'states') continue;
      tree(`${path}.${key}`, value);
    }
  };

  resource('name', config.name);
  if (isPlainObject(config.bind)) {
    for (const [capability, value] of Object.entries(config.bind)) {
      // bind.workflow is validated (and refused) in validateConfig, not as a name.
      if (capability === 'workflow') continue;
      resource(`bind.${capability}`, value);
    }
  }
  if (isPlainObject(config.task)) {
    resource('task.scope.team', config.task.scope?.team);
    resource('task.scope.project', config.task.scope?.project);
    // task.states values are provider state names, validated by key above.
  }
  if (isPlainObject(config.repository)) {
    resource('repository.scope.repo', config.repository.scope?.repo);
    resource('repository.scope.base', config.repository.scope?.base);
    resource('repository.unit', config.repository.unit);
  }
  if (Array.isArray(config.members)) {
    config.members.forEach((member, index) => {
      if (!isPlainObject(member)) return;
      resource(`members[${index}].id`, member.id);
      resource(`members[${index}].model`, member.model);
      if (isPlainObject(member.identities)) {
        for (const [system, id] of Object.entries(member.identities)) resource(`members[${index}].identities.${system}`, id);
      }
    });
  }
  if (isPlainObject(config.services)) {
    for (const [name, service] of Object.entries(config.services)) {
      if (!isPlainObject(service)) continue;
      resource(`services.${name}.control_task`, service.control_task);
    }
  }
  if (Array.isArray(config.roles)) {
    config.roles.forEach((role, index) => {
      if (!isPlainObject(role)) return;
      resource(`roles[${index}].id`, role.id);
      resource(`roles[${index}].playbook`, role.playbook);
      resource(`roles[${index}].agent.member`, isPlainObject(role.agent) ? role.agent.member : undefined);
    });
  }
  if (Array.isArray(config.channels)) {
    config.channels.forEach((channel, index) => {
      if (!isPlainObject(channel)) return;
      resource(`channels[${index}].id`, channel.id);
      eachString(`channels[${index}].members`, channel.members);
      tree(`channels[${index}].target`, channel.target);
    });
  }
  if (isPlainObject(config.coordinator)) {
    resource('coordinator.host', config.coordinator.host);
    resource('coordinator.root', config.coordinator.root);
    const session = config.coordinator.session;
    if (typeof session === 'string' && session.trim().length > 0) resource('coordinator.session', session);
  }
  eachString('integration_dirs', config.integration_dirs);
  resource('artifacts', config.artifacts);
  if (Array.isArray(config.handoff)) {
    config.handoff.forEach((rule, index) => {
      if (!isPlainObject(rule)) return;
      resource(`handoff[${index}].at`, rule.at);
      resource(`handoff[${index}].ask`, rule.ask);
      eachString(`handoff[${index}].from`, rule.from);
      eachString(`handoff[${index}].approve_from`, rule.approve_from);
      resource(`handoff[${index}].sla`, rule.sla);
    });
  }
  if (isPlainObject(config.integrations)) {
    for (const [name, providerConfig] of Object.entries(config.integrations)) tree(`integrations.${name}`, providerConfig);
  }
  // `workflow.routes` was retired with the provider model; native workflows are files.
}

const COMPLETE_PATTERN = /^(any|all|quorum:[1-9][0-9]*)$/;
export const SHORT_NAME_PATTERN = /^[A-Z][A-Z0-9]{2,3}$/;

/**
 * The repair hinted by every retired-workflow finding: one explicit command,
 * dry-run by default, that rewrites config and project workflow metadata.
 */
const WORKFLOW_MIGRATION_HINT = 'workflow 已退出 integration/provider 模型：用 `factory-cli migrate --json` 预览，`--apply` 应用';

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

export interface NormalizedPersistentDefaults {
  harness?: PersistHarness;
  spawn_mode?: PersistSpawnMode;
  session_mode?: PersistSessionMode;
  model?: string;
  effort?: PersistEffort;
  target?: string;
}

export interface NormalizedPersistentSubscription {
  app: string;
  resource_id?: string;
  channel?: string;
  inbox?: string;
  filter?: Record<string, unknown> | unknown[];
  enable_notify: boolean;
}

export interface NormalizedPersistentAgentChannel {
  provider?: string;
  resource_id?: string;
  channel_mode?: 'bot_channel' | 'thread';
}

export interface NormalizedPersistentAgent {
  role: string;
  amg_agent: string;
  harness?: PersistHarness;
  spawn_mode?: PersistSpawnMode;
  session_mode?: PersistSessionMode;
  target?: string;
  model?: string;
  effort?: PersistEffort;
  im_binding?: PersistImBinding;
  channel?: NormalizedPersistentAgentChannel | 'none';
  subscriptions: NormalizedPersistentSubscription[];
}

export interface NormalizedPersistentInbox {
  name: string;
  owner: string;
  id?: string;
  source?: string;
  policy?: string;
}

export interface NormalizedPersistentSchedule {
  id: string;
  owner: string;
  cron?: string;
  every?: string;
  timezone?: string;
  note: string;
  enabled: boolean;
  data?: Record<string, unknown>;
}

export interface NormalizedPersistentWatcher {
  id: string;
  type: PersistWatcherType;
  label?: string;
  owner?: string;
  inbox?: string;
  health_cmd?: string;
  log_path?: string;
  enabled: boolean;
}

export type PersistRuntimeField = 'harness' | 'spawn_mode' | 'session_mode' | 'model' | 'effort' | 'target';

export interface ResolvedPersistAgentRuntime {
  role: string;
  amg_agent: string | null;
  harness: PersistHarness | null;
  spawn_mode: PersistSpawnMode | null;
  session_mode: PersistSessionMode | null;
  model: string | null;
  effort: PersistEffort | null;
  target: string | null;
  sources: Record<PersistRuntimeField, 'agent' | 'defaults' | 'unset'>;
}

export interface PersistDeclarations {
  agent: NormalizedPersistentAgent | null;
  defaults: NormalizedPersistentDefaults;
  runtime: ResolvedPersistAgentRuntime;
  subscriptions: NormalizedPersistentSubscription[];
  inboxes: NormalizedPersistentInbox[];
  schedules: NormalizedPersistentSchedule[];
  watchers: NormalizedPersistentWatcher[];
}

function asEnumValue<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  if (!isNonEmptyString(value)) return undefined;
  const trimmed = value.trim();
  return (allowed as readonly string[]).includes(trimmed) ? (trimmed as T) : undefined;
}

/**
 * Extracts the canonical AMG agent name from either a legacy string entry
 * (`luna: "proj.luna"`) or a structured object (`luna: { amg_agent: "proj.luna", ... }`).
 */
export function persistentAgentName(entry: unknown): string | null {
  if (isNonEmptyString(entry)) return entry.trim();
  if (isPlainObject(entry) && isNonEmptyString(entry.amg_agent)) return entry.amg_agent.trim();
  return null;
}

export function normalizePersistentDefaults(persist: unknown): NormalizedPersistentDefaults {
  if (!isPlainObject(persist) || !isPlainObject(persist.defaults)) return {};
  const raw = persist.defaults;
  const out: NormalizedPersistentDefaults = {};
  const harness = asEnumValue(raw.harness, PERSIST_HARNESSES);
  if (harness !== undefined) out.harness = harness;
  const spawnMode = asEnumValue(raw.spawn_mode, PERSIST_SPAWN_MODES);
  if (spawnMode !== undefined) out.spawn_mode = spawnMode;
  const sessionMode = asEnumValue(raw.session_mode, PERSIST_SESSION_MODES);
  if (sessionMode !== undefined) out.session_mode = sessionMode;
  if (isNonEmptyString(raw.model)) out.model = raw.model.trim();
  const effort = asEnumValue(raw.effort, PERSIST_EFFORTS);
  if (effort !== undefined) out.effort = effort;
  if (isNonEmptyString(raw.target)) out.target = raw.target.trim();
  return out;
}

function normalizePersistentSubscriptions(raw: unknown): NormalizedPersistentSubscription[] {
  if (!Array.isArray(raw)) return [];
  const out: NormalizedPersistentSubscription[] = [];
  for (const item of raw) {
    if (!isPlainObject(item) || !isNonEmptyString(item.app)) continue;
    const sub: NormalizedPersistentSubscription = {
      app: item.app.trim(),
      enable_notify: typeof item.enable_notify === 'boolean' ? item.enable_notify : true,
    };
    if (isNonEmptyString(item.resource_id)) sub.resource_id = item.resource_id.trim();
    if (isNonEmptyString(item.channel)) sub.channel = item.channel.trim();
    if (isNonEmptyString(item.inbox)) sub.inbox = item.inbox.trim();
    if (isPlainObject(item.filter) || Array.isArray(item.filter)) sub.filter = item.filter;
    out.push(sub);
  }
  return out;
}

/** Normalizes both legacy string and structured object entries in `persist.agents`. */
export function normalizePersistentAgents(persist: unknown): Record<string, NormalizedPersistentAgent> {
  if (!isPlainObject(persist) || !isPlainObject(persist.agents)) return {};
  const out: Record<string, NormalizedPersistentAgent> = {};
  for (const [role, entry] of Object.entries(persist.agents)) {
    const amgAgent = persistentAgentName(entry);
    if (amgAgent === null) continue;
    if (typeof entry === 'string') {
      out[role] = { role, amg_agent: amgAgent, subscriptions: [] };
      continue;
    }
    const obj = entry as Record<string, unknown>;
    const normalized: NormalizedPersistentAgent = {
      role,
      amg_agent: amgAgent,
      subscriptions: normalizePersistentSubscriptions(obj.subscriptions),
    };
    const harness = asEnumValue(obj.harness, PERSIST_HARNESSES);
    if (harness !== undefined) normalized.harness = harness;
    const spawnMode = asEnumValue(obj.spawn_mode, PERSIST_SPAWN_MODES);
    if (spawnMode !== undefined) normalized.spawn_mode = spawnMode;
    const sessionMode = asEnumValue(obj.session_mode, PERSIST_SESSION_MODES);
    if (sessionMode !== undefined) normalized.session_mode = sessionMode;
    if (isNonEmptyString(obj.target)) normalized.target = obj.target.trim();
    if (isNonEmptyString(obj.model)) normalized.model = obj.model.trim();
    const effort = asEnumValue(obj.effort, PERSIST_EFFORTS);
    if (effort !== undefined) normalized.effort = effort;
    const imBinding = asEnumValue(obj.im_binding, PERSIST_IM_BINDINGS);
    if (imBinding !== undefined) normalized.im_binding = imBinding;
    if (isNonEmptyString(obj.channel)) {
      const ch = obj.channel.trim();
      normalized.channel = ch.toLowerCase() === 'none' ? 'none' : { provider: ch };
    } else if (isPlainObject(obj.channel)) {
      const chObj: NormalizedPersistentAgentChannel = {};
      if (isNonEmptyString(obj.channel.provider)) chObj.provider = obj.channel.provider.trim();
      if (isNonEmptyString(obj.channel.resource_id)) chObj.resource_id = obj.channel.resource_id.trim();
      const chMode = asEnumValue(obj.channel.channel_mode, PERSIST_AGENT_CHANNEL_MODES);
      if (chMode !== undefined) chObj.channel_mode = chMode;
      if (chObj.provider !== undefined || chObj.resource_id !== undefined || chObj.channel_mode !== undefined) {
        normalized.channel = chObj;
      }
    }
    out[role] = normalized;
  }
  return out;
}

export function normalizePersistentInboxes(persist: unknown): NormalizedPersistentInbox[] {
  if (!isPlainObject(persist) || !Array.isArray(persist.inboxes)) return [];
  const out: NormalizedPersistentInbox[] = [];
  for (const item of persist.inboxes) {
    if (!isPlainObject(item) || !isNonEmptyString(item.name) || !isNonEmptyString(item.owner)) continue;
    const normalized: NormalizedPersistentInbox = {
      name: item.name.trim(),
      owner: item.owner.trim(),
    };
    if (isNonEmptyString(item.id)) normalized.id = item.id.trim();
    if (isNonEmptyString(item.source)) normalized.source = item.source.trim();
    if (isNonEmptyString(item.policy)) normalized.policy = item.policy.trim();
    out.push(normalized);
  }
  return out;
}

export function normalizePersistentSchedules(persist: unknown): NormalizedPersistentSchedule[] {
  if (!isPlainObject(persist) || !Array.isArray(persist.schedules)) return [];
  const out: NormalizedPersistentSchedule[] = [];
  for (const item of persist.schedules) {
    if (!isPlainObject(item) || !isNonEmptyString(item.id) || !isNonEmptyString(item.owner) || !isNonEmptyString(item.note)) continue;
    const hasCron = isNonEmptyString(item.cron);
    const hasEvery = isNonEmptyString(item.every);
    if (hasCron === hasEvery) continue;
    const normalized: NormalizedPersistentSchedule = {
      id: item.id.trim(),
      owner: item.owner.trim(),
      note: item.note.trim(),
      enabled: typeof item.enabled === 'boolean' ? item.enabled : true,
    };
    if (hasCron) normalized.cron = (item.cron as string).trim();
    if (hasEvery) normalized.every = (item.every as string).trim();
    if (isNonEmptyString(item.timezone)) normalized.timezone = item.timezone.trim();
    if (isPlainObject(item.data)) normalized.data = item.data;
    out.push(normalized);
  }
  return out;
}

export function normalizePersistentWatchers(persist: unknown): NormalizedPersistentWatcher[] {
  if (!isPlainObject(persist) || !Array.isArray(persist.watchers)) return [];
  const out: NormalizedPersistentWatcher[] = [];
  for (const item of persist.watchers) {
    if (!isPlainObject(item) || !isNonEmptyString(item.id)) continue;
    const type = asEnumValue(item.type, PERSIST_WATCHER_TYPES);
    if (type === undefined) continue;
    const normalized: NormalizedPersistentWatcher = {
      id: item.id.trim(),
      type,
      enabled: typeof item.enabled === 'boolean' ? item.enabled : true,
    };
    if (isNonEmptyString(item.label)) normalized.label = item.label.trim();
    if (isNonEmptyString(item.owner)) normalized.owner = item.owner.trim();
    if (isNonEmptyString(item.inbox)) normalized.inbox = item.inbox.trim();
    if (isNonEmptyString(item.health_cmd)) normalized.health_cmd = item.health_cmd.trim();
    if (isNonEmptyString(item.log_path)) normalized.log_path = item.log_path.trim();
    out.push(normalized);
  }
  return out;
}

/**
 * Merges `persist.defaults` and `persist.agents.<role>` so every launcher,
 * bootstrap packet, and diagnostic resolves one consistent runtime specification.
 */
export function resolvePersistAgentRuntime(
  config: FactoryConfig | Record<string, unknown> | null | undefined,
  role: string,
): ResolvedPersistAgentRuntime {
  const persist = isPlainObject(config) ? config.persist : undefined;
  const defaults = normalizePersistentDefaults(persist);
  const agents = normalizePersistentAgents(persist);
  const agent = Object.hasOwn(agents, role) ? agents[role]! : null;

  const pick = <K extends PersistRuntimeField>(
    field: K,
  ): { value: NonNullable<NormalizedPersistentDefaults[K]> | null; source: 'agent' | 'defaults' | 'unset' } => {
    const agentVal = agent?.[field];
    if (agentVal !== undefined) return { value: agentVal as NonNullable<NormalizedPersistentDefaults[K]>, source: 'agent' };
    const defaultVal = defaults[field];
    if (defaultVal !== undefined) return { value: defaultVal as NonNullable<NormalizedPersistentDefaults[K]>, source: 'defaults' };
    return { value: null, source: 'unset' };
  };

  const harness = pick('harness');
  const spawnMode = pick('spawn_mode');
  const sessionMode = pick('session_mode');
  const model = pick('model');
  const effort = pick('effort');
  const target = pick('target');

  return {
    role,
    amg_agent: agent?.amg_agent ?? null,
    harness: harness.value,
    spawn_mode: spawnMode.value,
    session_mode: sessionMode.value,
    model: model.value,
    effort: effort.value,
    target: target.value,
    sources: {
      harness: harness.source,
      spawn_mode: spawnMode.source,
      session_mode: sessionMode.source,
      model: model.source,
      effort: effort.source,
      target: target.source,
    },
  };
}

export function persistDeclarationsFor(
  config: FactoryConfig | Record<string, unknown> | null | undefined,
  role: string,
): PersistDeclarations {
  const persist = isPlainObject(config) ? config.persist : undefined;
  const defaults = normalizePersistentDefaults(persist);
  const agents = normalizePersistentAgents(persist);
  const agent = Object.hasOwn(agents, role) ? agents[role]! : null;
  const runtime = resolvePersistAgentRuntime(config, role);
  const watchers = normalizePersistentWatchers(persist).filter(
    (watcher) => watcher.owner === role || (watcher.owner === undefined && role === 'luna'),
  );
  return {
    agent,
    defaults,
    runtime,
    subscriptions: agent?.subscriptions ?? [],
    inboxes: normalizePersistentInboxes(persist).filter((inbox) => inbox.owner === role),
    schedules: normalizePersistentSchedules(persist).filter((schedule) => schedule.owner === role),
    watchers,
  };
}

export function persistentDefaultsIssues(defaults: unknown): Issue[] {
  if (defaults === undefined) return [];
  if (!isPlainObject(defaults)) {
    return [{ level: 'error', path: 'persist.defaults', message: '必须是映射：{harness?, spawn_mode?, session_mode?, model?, effort?, target?}' }];
  }
  const issues: Issue[] = [];
  const checkEnum = (field: string, allowed: readonly string[]): void => {
    const value = defaults[field];
    if (value === undefined) return;
    if (!isNonEmptyString(value) || !allowed.includes(value.trim())) {
      issues.push({
        level: 'error',
        path: `persist.defaults.${field}`,
        message: `只能是 ${allowed.join(' | ')}（当前 ${JSON.stringify(value)}）`,
      });
    }
  };
  checkEnum('harness', PERSIST_HARNESSES);
  checkEnum('spawn_mode', PERSIST_SPAWN_MODES);
  checkEnum('session_mode', PERSIST_SESSION_MODES);
  checkEnum('effort', PERSIST_EFFORTS);
  for (const field of ['model', 'target'] as const) {
    if (defaults[field] !== undefined && !isNonEmptyString(defaults[field])) {
      issues.push({ level: 'error', path: `persist.defaults.${field}`, message: '给出时必须是非空字符串' });
    }
  }
  const allowedKeys = new Set(['harness', 'spawn_mode', 'session_mode', 'model', 'effort', 'target']);
  for (const key of Object.keys(defaults)) {
    if (!allowedKeys.has(key)) {
      issues.push({ level: 'warning', path: `persist.defaults.${key}`, message: '未知键；目前只认 harness / spawn_mode / session_mode / model / effort / target' });
    }
  }
  return issues;
}

export function persistentAgentIssues(agents: unknown): Issue[] {
  if (agents === undefined) return [];
  if (!isPlainObject(agents)) {
    return [{ level: 'error', path: 'persist.agents', message: '必须是持久角色 → AMG Agent 名称或结构化配置的映射' }];
  }
  const SAFE_PERSIST_ROLE_KEY = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
  const issues: Issue[] = [];
  for (const [role, entry] of Object.entries(agents)) {
    const base = `persist.agents.${role}`;
    if (!SAFE_PERSIST_ROLE_KEY.test(role)) {
      issues.push({
        level: 'error',
        path: base,
        message: '角色名必须匹配 ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$（仅允许字母、数字、下划线和连字符）',
      });
      continue;
    }
    if (typeof entry === 'string') {
      if (entry.trim() === '') {
        issues.push({ level: 'error', path: base, message: '必须是非空 AMG Agent 名称' });
      }
      continue;
    }
    if (!isPlainObject(entry)) {
      issues.push({ level: 'error', path: base, message: '必须是非空 AMG Agent 名称或包含 amg_agent 的对象' });
      continue;
    }
    if (!isNonEmptyString(entry.amg_agent)) {
      issues.push({ level: 'error', path: `${base}.amg_agent`, message: '必须是非空字符串' });
    }
    const checkEnum = (field: string, allowed: readonly string[]): void => {
      const value = entry[field];
      if (value === undefined) return;
      if (!isNonEmptyString(value) || !allowed.includes(value.trim())) {
        issues.push({
          level: 'error',
          path: `${base}.${field}`,
          message: `只能是 ${allowed.join(' | ')}（当前 ${JSON.stringify(value)}）`,
        });
      }
    };
    checkEnum('harness', PERSIST_HARNESSES);
    checkEnum('spawn_mode', PERSIST_SPAWN_MODES);
    checkEnum('session_mode', PERSIST_SESSION_MODES);
    checkEnum('effort', PERSIST_EFFORTS);
    checkEnum('im_binding', PERSIST_IM_BINDINGS);
    for (const field of ['target', 'model'] as const) {
      if (entry[field] !== undefined && !isNonEmptyString(entry[field])) {
        issues.push({ level: 'error', path: `${base}.${field}`, message: '给出时必须是非空字符串' });
      }
    }
    if (entry.channel !== undefined) {
      if (typeof entry.channel === 'string') {
        const trimmed = entry.channel.trim();
        if (trimmed === '' || (trimmed.toLowerCase() !== 'none' && isPlaceholder(trimmed))) {
          issues.push({ level: 'error', path: `${base}.channel`, message: '必须是非空 provider 名、"none" 或通道配置对象' });
        }
      } else if (isPlainObject(entry.channel)) {
        const ch = entry.channel;
        const allowedChannelKeys = new Set(['provider', 'resource_id', 'channel_mode']);
        const keys = Object.keys(ch);
        if (keys.length === 0) {
          issues.push({ level: 'error', path: `${base}.channel`, message: '对象不能为空；至少需要 provider、resource_id 或 channel_mode 之一' });
        }
        for (const key of keys) {
          if (!allowedChannelKeys.has(key)) {
            issues.push({ level: 'warning', path: `${base}.channel.${key}`, message: '未知键；目前只认 provider / resource_id / channel_mode' });
          }
        }
        if (ch.provider !== undefined && (!isNonEmptyString(ch.provider) || isPlaceholder(ch.provider))) {
          issues.push({ level: 'error', path: `${base}.channel.provider`, message: '给出时必须是非空非占位字符串' });
        }
        if (ch.resource_id !== undefined && (!isNonEmptyString(ch.resource_id) || isPlaceholder(ch.resource_id))) {
          issues.push({ level: 'error', path: `${base}.channel.resource_id`, message: '给出时必须是非空非占位字符串' });
        }
        if (
          ch.channel_mode !== undefined
          && (!isNonEmptyString(ch.channel_mode) || !(PERSIST_AGENT_CHANNEL_MODES as readonly string[]).includes(ch.channel_mode.trim()))
        ) {
          issues.push({
            level: 'error',
            path: `${base}.channel.channel_mode`,
            message: `只能是 ${PERSIST_AGENT_CHANNEL_MODES.join(' | ')}（当前 ${JSON.stringify(ch.channel_mode)}）`,
          });
        }
      } else {
        issues.push({ level: 'error', path: `${base}.channel`, message: '必须是通道 provider 字符串（或 "none"）或对象 {provider?, resource_id?, channel_mode?}' });
      }
    }
    if (entry.subscriptions !== undefined) {
      if (!Array.isArray(entry.subscriptions)) {
        issues.push({ level: 'error', path: `${base}.subscriptions`, message: '必须是数组' });
      } else {
        entry.subscriptions.forEach((sub, index) => {
          const subPath = `${base}.subscriptions[${index}]`;
          if (!isPlainObject(sub)) {
            issues.push({ level: 'error', path: subPath, message: '必须是对象' });
            return;
          }
          if (!isNonEmptyString(sub.app)) {
            issues.push({ level: 'error', path: `${subPath}.app`, message: '必须是非空字符串' });
          }
          for (const field of ['resource_id', 'channel', 'inbox'] as const) {
            if (sub[field] !== undefined && !isNonEmptyString(sub[field])) {
              issues.push({ level: 'error', path: `${subPath}.${field}`, message: '给出时必须是非空字符串' });
            }
          }
          if (sub.filter !== undefined && !isPlainObject(sub.filter) && !Array.isArray(sub.filter)) {
            issues.push({ level: 'error', path: `${subPath}.filter`, message: '必须是对象或数组' });
          }
          if (sub.enable_notify !== undefined && typeof sub.enable_notify !== 'boolean') {
            issues.push({ level: 'error', path: `${subPath}.enable_notify`, message: '必须是布尔值' });
          }
        });
      }
    }
  }
  return issues;
}

export function persistentWatcherIssues(watchers: unknown, agentRoles: Set<string> | null): Issue[] {
  if (watchers === undefined) return [];
  if (!Array.isArray(watchers)) {
    return [{ level: 'error', path: 'persist.watchers', message: '必须是数组' }];
  }
  const issues: Issue[] = [];
  const seenIds = new Set<string>();
  watchers.forEach((item, index) => {
    const path = `persist.watchers[${index}]`;
    if (!isPlainObject(item)) {
      issues.push({ level: 'error', path, message: '必须是对象' });
      return;
    }
    if (!isNonEmptyString(item.id)) {
      issues.push({ level: 'error', path: `${path}.id`, message: '必须是非空字符串' });
    } else {
      const key = item.id.trim();
      if (seenIds.has(key)) {
        issues.push({ level: 'error', path: `${path}.id`, message: `watcher id 重复: ${key}` });
      }
      seenIds.add(key);
    }
    if (!isNonEmptyString(item.type) || !(PERSIST_WATCHER_TYPES as readonly string[]).includes(item.type.trim())) {
      issues.push({
        level: 'error',
        path: `${path}.type`,
        message: `只能是 ${PERSIST_WATCHER_TYPES.join(' | ')}（当前 ${JSON.stringify(item.type)}）`,
      });
    }
    if (item.owner !== undefined) {
      if (!isNonEmptyString(item.owner)) {
        issues.push({ level: 'error', path: `${path}.owner`, message: '给出时必须是非空字符串' });
      } else if (agentRoles !== null && !agentRoles.has(item.owner.trim())) {
        issues.push({ level: 'error', path: `${path}.owner`, message: `owner 必须在 persist.agents 中声明（当前 ${item.owner.trim()}）` });
      }
    }
    for (const field of ['label', 'inbox', 'health_cmd', 'log_path'] as const) {
      if (item[field] !== undefined && !isNonEmptyString(item[field])) {
        issues.push({ level: 'error', path: `${path}.${field}`, message: '给出时必须是非空字符串' });
      }
    }
    if (item.enabled !== undefined && typeof item.enabled !== 'boolean') {
      issues.push({ level: 'error', path: `${path}.enabled`, message: '必须是布尔值' });
    }
  });
  return issues;
}

export function persistentInboxIssues(inboxes: unknown, agentRoles: Set<string> | null): Issue[] {
  if (inboxes === undefined) return [];
  if (!Array.isArray(inboxes)) {
    return [{ level: 'error', path: 'persist.inboxes', message: '必须是数组' }];
  }
  const issues: Issue[] = [];
  const seenNames = new Set<string>();
  inboxes.forEach((item, index) => {
    const path = `persist.inboxes[${index}]`;
    if (!isPlainObject(item)) {
      issues.push({ level: 'error', path, message: '必须是对象' });
      return;
    }
    if (!isNonEmptyString(item.name)) {
      issues.push({ level: 'error', path: `${path}.name`, message: '必须是非空字符串' });
    } else {
      const key = item.name.trim();
      if (seenNames.has(key)) {
        issues.push({ level: 'error', path: `${path}.name`, message: `inbox name 重复: ${key}` });
      }
      seenNames.add(key);
    }
    if (!isNonEmptyString(item.owner)) {
      issues.push({ level: 'error', path: `${path}.owner`, message: '必须是非空字符串' });
    } else if (agentRoles !== null && !agentRoles.has(item.owner.trim())) {
      issues.push({ level: 'error', path: `${path}.owner`, message: `owner 必须在 persist.agents 中声明（当前 ${item.owner.trim()}）` });
    }
    for (const field of ['id', 'source', 'policy'] as const) {
      if (item[field] !== undefined && !isNonEmptyString(item[field])) {
        issues.push({ level: 'error', path: `${path}.${field}`, message: '给出时必须是非空字符串' });
      }
    }
  });
  return issues;
}

export function persistentScheduleIssues(schedules: unknown, agentRoles: Set<string> | null): Issue[] {
  if (schedules === undefined) return [];
  if (!Array.isArray(schedules)) {
    return [{ level: 'error', path: 'persist.schedules', message: '必须是数组' }];
  }
  const issues: Issue[] = [];
  const seenIds = new Set<string>();
  schedules.forEach((item, index) => {
    const path = `persist.schedules[${index}]`;
    if (!isPlainObject(item)) {
      issues.push({ level: 'error', path, message: '必须是对象' });
      return;
    }
    if (!isNonEmptyString(item.id)) {
      issues.push({ level: 'error', path: `${path}.id`, message: '必须是非空字符串' });
    } else {
      const key = item.id.trim();
      if (seenIds.has(key)) {
        issues.push({ level: 'error', path: `${path}.id`, message: `schedule id 重复: ${key}` });
      }
      seenIds.add(key);
    }
    if (!isNonEmptyString(item.owner)) {
      issues.push({ level: 'error', path: `${path}.owner`, message: '必须是非空字符串' });
    } else if (agentRoles !== null && !agentRoles.has(item.owner.trim())) {
      issues.push({ level: 'error', path: `${path}.owner`, message: `owner 必须在 persist.agents 中声明（当前 ${item.owner.trim()}）` });
    }
    const hasCron = item.cron !== undefined;
    const hasEvery = item.every !== undefined;
    if (hasCron && !isNonEmptyString(item.cron)) {
      issues.push({ level: 'error', path: `${path}.cron`, message: '给出时必须是非空字符串' });
    }
    if (hasEvery && !isNonEmptyString(item.every)) {
      issues.push({ level: 'error', path: `${path}.every`, message: '给出时必须是非空字符串' });
    }
    if (hasCron === hasEvery) {
      issues.push({ level: 'error', path, message: '必须且只能提供 cron 或 every 之一' });
    }
    if (!isNonEmptyString(item.note)) {
      issues.push({ level: 'error', path: `${path}.note`, message: '必须是非空字符串' });
    }
    if (item.enabled !== undefined && typeof item.enabled !== 'boolean') {
      issues.push({ level: 'error', path: `${path}.enabled`, message: '必须是布尔值' });
    }
    if (item.timezone !== undefined && !isNonEmptyString(item.timezone)) {
      issues.push({ level: 'error', path: `${path}.timezone`, message: '给出时必须是非空字符串' });
    }
    if (item.data !== undefined && !isPlainObject(item.data)) {
      issues.push({ level: 'error', path: `${path}.data`, message: '必须是普通对象' });
    }
  });
  return issues;
}

function isSafeRelativePath(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) return false;
  if (/[\u0000-\u001f\u007f"'`$;|&<>]/.test(trimmed)) return false;
  if (isAbsolute(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(trimmed)) {
    return false;
  }
  const parts = trimmed.split(/[/\\]+/);
  return !parts.some((part) => part === '..');
}

function validateSecretsSection(secrets: unknown, ctx: ValidationContext): void {
  if (secrets === undefined) return;
  if (!isPlainObject(secrets)) {
    ctx.error('secrets', 'secrets 必须是映射：{provider, ...}');
    return;
  }
  const provider = isNonEmptyString(secrets.provider) ? secrets.provider.trim() : '';
  if (!(SECRETS_PROVIDERS as readonly string[]).includes(provider)) {
    ctx.error('secrets.provider', `provider 必须是 ${SECRETS_PROVIDERS.join(' | ')}（当前 ${JSON.stringify(secrets.provider)}）`);
  }
  for (const field of ['vault', 'item'] as const) {
    const val = secrets[field];
    if (val !== undefined && (typeof val !== 'string' || isPlaceholder(val))) {
      ctx.error(`secrets.${field}`, `${field} 给出时必须是非空非占位字符串`);
    }
  }
  for (const field of ['file', 'example'] as const) {
    const val = secrets[field];
    if (val !== undefined && (typeof val !== 'string' || isPlaceholder(val) || !isSafeRelativePath(val))) {
      ctx.error(`secrets.${field}`, `${field} 必须是项目内相对路径且不能包含 .. 或绝对路径`);
    }
  }
  if (secrets.required_env !== undefined && !Array.isArray(secrets.required_env)) {
    ctx.error('secrets.required_env', 'required_env 必须是环境变量名字符串数组');
  }
  if (secrets.refs !== undefined) {
    if (!isPlainObject(secrets.refs)) {
      ctx.error('secrets.refs', 'refs 必须是 环境变量名 → op:// 引用 的映射');
    } else if (provider === 'dotenv') {
      ctx.warn('secrets.refs', "provider 为 'dotenv' 时不使用 1Password refs");
    } else if (provider === '1password') {
      for (const [envKey, refVal] of Object.entries(secrets.refs)) {
        if (typeof refVal === 'string' && refVal.startsWith('op://')) {
          const rest = refVal.slice('op://'.length).trim();
          if (rest.length === 0 || isPlaceholder(refVal)) {
            ctx.error(`secrets.refs.${envKey}`, 'refs 值必须是有效的 1Password op://<vault>/<item>/<field> 引用，不能是空或占位符');
          }
        }
      }
    }
  }
}

function validateModelPolicySection(modelPolicy: unknown, ctx: ValidationContext): void {
  if (modelPolicy === undefined) return;
  if (!isPlainObject(modelPolicy)) {
    ctx.error('model_policy', 'model_policy 必须是映射：{default_tier?, tiers?}');
    return;
  }
  if (modelPolicy.default_tier !== undefined) {
    if (!isNonEmptyString(modelPolicy.default_tier) || !(TASK_TIERS as readonly string[]).includes(modelPolicy.default_tier.trim())) {
      ctx.error('model_policy.default_tier', `default_tier 只能是 ${TASK_TIERS.join(' | ')}（当前 ${JSON.stringify(modelPolicy.default_tier)}）`);
    }
  }
  if (modelPolicy.tiers !== undefined) {
    if (!isPlainObject(modelPolicy.tiers)) {
      ctx.error('model_policy.tiers', 'tiers 必须是任务档位 → 模型配置 的映射');
      return;
    }
    const allowedHarnesses = PERSIST_HARNESSES.filter((h) => h !== 'inherit');
    for (const [tierKey, tierCfg] of Object.entries(modelPolicy.tiers)) {
      const tierPath = `model_policy.tiers.${tierKey}`;
      if (!(TASK_TIERS as readonly string[]).includes(tierKey)) {
        ctx.error(tierPath, `未知档位 ${tierKey}；只能是 ${TASK_TIERS.join(' | ')}`);
        continue;
      }
      if (!isPlainObject(tierCfg)) {
        ctx.error(tierPath, 'tier 配置必须是映射：{harness, model, mode?, worker_model?, effort?}');
        continue;
      }
      const harnessVal = isNonEmptyString(tierCfg.harness) ? tierCfg.harness.trim() : '';
      if (!allowedHarnesses.includes(harnessVal as Exclude<PersistHarness, 'inherit'>)) {
        ctx.error(`${tierPath}.harness`, `harness 必须是 ${allowedHarnesses.join(' | ')}（不能是 inherit）`);
      }
      if (typeof tierCfg.model !== 'string' || isPlaceholder(tierCfg.model)) {
        ctx.error(`${tierPath}.model`, 'model 必填且不能是空值或占位符');
      }
      if (tierCfg.worker_model !== undefined && (typeof tierCfg.worker_model !== 'string' || isPlaceholder(tierCfg.worker_model))) {
        ctx.error(`${tierPath}.worker_model`, 'worker_model 给出时必须是非空非占位字符串');
      }
      if (tierCfg.mode !== undefined) {
        if (!isNonEmptyString(tierCfg.mode) || !(PERSIST_SESSION_MODES as readonly string[]).includes(tierCfg.mode.trim())) {
          ctx.error(`${tierPath}.mode`, `mode 只能是 ${PERSIST_SESSION_MODES.join(' | ')}`);
        } else {
          const modeVal = tierCfg.mode.trim();
          if ((modeVal === 'swarm' || modeVal === 'teamwork') && harnessVal !== 'agy') {
            ctx.error(`${tierPath}.mode`, `mode=${modeVal} 仅支持 harness=agy（当前 ${harnessVal || '未配置'}）`);
          }
        }
      }
      if (tierCfg.effort !== undefined) {
        if (!isNonEmptyString(tierCfg.effort) || !(PERSIST_EFFORTS as readonly string[]).includes(tierCfg.effort.trim())) {
          ctx.error(`${tierPath}.effort`, `effort 只能是 ${PERSIST_EFFORTS.join(' | ')}`);
        }
      }
    }
  }
}

function validateDeploymentSection(deployment: unknown, config: FactoryConfig, ctx: ValidationContext): void {
  if (deployment === undefined) return;
  if (!isPlainObject(deployment)) {
    ctx.error('deployment', 'deployment 必须是映射：{mode?, server_target?, envctl_template?, server_resources?}');
    return;
  }
  if (deployment.mode !== undefined && deployment.mode !== 'local' && deployment.mode !== 'split-server') {
    ctx.error('deployment.mode', `mode 只能是 local | split-server（当前 ${JSON.stringify(deployment.mode)}）`);
  }
  if (deployment.server_target !== undefined) {
    if (typeof deployment.server_target !== 'string' || isPlaceholder(deployment.server_target)) {
      ctx.error('deployment.server_target', 'server_target 必须是非空非占位字符串');
    } else {
      const targetId = deployment.server_target.trim();
      const bindRuntime = isPlainObject(config.bind) && typeof config.bind.runtime === 'string'
        ? config.bind.runtime.trim()
        : null;
      const integrations = isPlainObject(config.integrations) ? config.integrations : {};
      const preferredProvider = bindRuntime === 'tmux' ? 'tmux' : 'tern';
      const preferredCfg = integrations[preferredProvider];
      const fallbackCfg = preferredProvider === 'tmux' ? integrations.tern : integrations.tmux;
      const runtimeCfg = isPlainObject(preferredCfg) && Array.isArray(preferredCfg.targets)
        ? { name: preferredProvider, targets: preferredCfg.targets }
        : isPlainObject(fallbackCfg) && Array.isArray(fallbackCfg.targets)
          ? { name: preferredProvider === 'tmux' ? 'tern' : 'tmux', targets: fallbackCfg.targets }
          : null;
      if (runtimeCfg) {
        const targetIds = runtimeCfg.targets
          .filter((item): item is Record<string, unknown> => isPlainObject(item) && typeof item.id === 'string')
          .map((item) => (item.id as string).trim());
        if (!targetIds.includes(targetId)) {
          ctx.warn('deployment.server_target', `server_target ${JSON.stringify(targetId)} 不在 integrations.${runtimeCfg.name}.targets 中（已有: ${targetIds.join(', ') || '无'}）`);
        }
      }
    }
  }
  if (deployment.envctl_template !== undefined && (typeof deployment.envctl_template !== 'string' || isPlaceholder(deployment.envctl_template))) {
    ctx.error('deployment.envctl_template', 'envctl_template 给出时必须是非空非占位字符串');
  }
  if (deployment.server_resources !== undefined) {
    if (!isPlainObject(deployment.server_resources)) {
      ctx.error('deployment.server_resources', 'server_resources 必须是相对路径映射：{skills?, amg_client?, envctl?, bootstrap?}');
    } else {
      for (const [key, val] of Object.entries(deployment.server_resources)) {
        if (val === undefined) continue;
        if (typeof val !== 'string' || isPlaceholder(val) || !isSafeRelativePath(val)) {
          ctx.error(`deployment.server_resources.${key}`, '必须是项目内相对路径且不能包含 .. 或绝对路径');
        }
      }
    }
  }
}

/**
 * Static schema validation of `.factory/factory.yaml`. It refuses placeholders,
 * missing scope, raw secrets and integration references it cannot resolve;
 * runtime reachability belongs to `doctor --live`.
 */
export function validateConfig(raw: unknown): Issue[] {
  const issues: Issue[] = [];
  const error = (path: string, message: string) => issues.push({ level: 'error', path, message });
  const warn = (path: string, message: string) => issues.push({ level: 'warning', path, message });
  const ctx: ValidationContext = { issues, error, warn };

  if (!isPlainObject(raw)) {
    error('', 'factory.yaml 必须是一个映射（key: value）');
    return issues;
  }
  const config = raw as FactoryConfig;

  checkSecrets(config, '', ctx);

  if (config.version !== 2) error('version', `version 必须是 2（当前 ${JSON.stringify(config.version)}）`);
  if (typeof config.name !== 'string' || isPlaceholder(config.name)) {
    error('name', 'name 必填且必须是真实项目名');
  }
  if (config.short_name !== undefined) {
    if (typeof config.short_name !== 'string' || !SHORT_NAME_PATTERN.test(config.short_name)) {
      error('short_name', 'short_name 必须是 3–4 位大写字母/数字且以字母开头（如 FAC、AMG、TACO）');
    }
  }

  const bind = config.bind;
  /** A bound slot's provider name, or null while the slot is unbound. */
  const boundName = (capability: string): string | null => {
    if (!isPlainObject(bind)) return null;
    const value = bind[capability];
    return typeof value === 'string' && value.trim().length > 0 ? value : null;
  };
  if (bind !== undefined && !isPlainObject(bind)) {
    error('bind', 'bind 必须是映射：{task?, repository?, runtime?, channel?, compute?}；workflow 不再绑定');
  } else if (isPlainObject(bind)) {
    // No slot is mandatory: a native, manual project may bind nothing at all.
    for (const [capability, value] of Object.entries(bind)) {
      if (capability === 'workflow') {
        error('bind.workflow', `已退役：${WORKFLOW_MIGRATION_HINT}`);
        continue;
      }
      if (!['task', 'runtime', 'channel', 'repository', 'compute'].includes(capability)) {
        error(`bind.${capability}`, '未知能力；可用: task, runtime, channel, repository, compute');
      } else if (typeof value !== 'string' || isPlaceholder(value)) {
        error(`bind.${capability}`, '绑定值必须是真实的 integration 名，不能是占位');
      } else if (capability === 'channel' && value === 'feishu') {
        error('bind.channel', 'feishu 直连已退役：运行 factory-cli migrate --apply 迁移到 amg（Factory 不再持有飞书凭据或事件订阅）');
      }
    }
  }

  const members = config.members;
  const memberIds = new Set<string>();
  if (!Array.isArray(members) || members.length === 0) {
    error('members', 'members 必填：至少一个 Member（人用 kind: human，agent 用 kind: agent）');
  } else {
    members.forEach((member, index) => {
      const path = `members[${index}]`;
      if (!isPlainObject(member) || typeof member.id !== 'string' || member.id.trim().length === 0) {
        error(path, 'Member 必须有非空 id');
        return;
      }
      if (memberIds.has(member.id)) error(`${path}.id`, `Member id 重复: ${member.id}`);
      memberIds.add(member.id);
      if (member.kind !== 'human' && member.kind !== 'agent') {
        error(`${path}.kind`, "kind 必须是 'human' 或 'agent'");
      }
      if (member.identities !== undefined && !isPlainObject(member.identities)) {
        error(`${path}.identities`, 'identities 必须是 系统名: id 的映射');
      }
    });
  }

  const task = config.task;
  const taskBound = boundName('task') !== null;
  if (!isPlainObject(task)) {
    if (taskBound) error('task', 'bind.task 已绑定，task 配置段必填：{scope: {team, project?}, states?}');
  } else if (!taskBound) {
    error('task', '有 task 配置段但 bind.task 未绑定：task.scope 是 task provider 的筛选条件，未绑定 provider 时不要声明');
  } else {
    const scope = task.scope;
    if (!isPlainObject(scope) || typeof scope.team !== 'string') {
      error('task.scope', 'task.scope 必填 {team}（真实 team id）；project 可选，给出时必须是真实 project id');
    } else if (scope.project !== undefined && typeof scope.project !== 'string') {
      error('task.scope.project', 'task.scope.project 可选；给出时必须是真实 project id 字符串');
    }
    if (typeof task.provider === 'string' && isPlainObject(bind) && typeof bind.task === 'string' && task.provider !== bind.task) {
      error('task.provider', `与 bind.task 不一致（${task.provider} ≠ ${bind.task}）`);
    }
    if (task.states !== undefined) {
      if (!isPlainObject(task.states)) {
        error('task.states', 'states 必须是 queued/running/handoff/done → provider 状态的映射');
      } else {
        for (const [slot, value] of Object.entries(task.states)) {
          if (!['queued', 'running', 'handoff', 'done'].includes(slot)) {
            error(`task.states.${slot}`, '语义位只有 queued / running / handoff / done');
          } else if (typeof value !== 'string') {
            error(`task.states.${slot}`, 'provider 状态必须是字符串');
          }
        }
        if (typeof task.states.handoff === 'string' && task.states.handoff.trim().length === 0) {
          error('task.states.handoff', 'handoff 必须有真实 provider 状态');
        }
      }
    }
  }

  const repository = config.repository;
  const repositoryBound = boundName('repository') !== null;
  if (!isPlainObject(repository)) {
    if (repositoryBound) error('repository', 'bind.repository 已绑定，repository 配置段必填：{scope: {repo, base}}');
  } else if (!repositoryBound) {
    error('repository', '有 repository 配置段但 bind.repository 未绑定：repository.scope 描述的是 provider 侧仓库，未绑定 provider 时不要声明');
  } else {
    const scope = repository.scope;
    if (!isPlainObject(scope) || typeof scope.repo !== 'string' || typeof scope.base !== 'string') {
      error('repository.scope', 'repository.scope 必填 {repo: owner/repo, base}');
    } else if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(scope.repo.trim())) {
      error('repository.scope.repo', 'repo 必须是 owner/name 形式');
    }
    if (typeof repository.provider === 'string' && isPlainObject(bind) && typeof bind.repository === 'string' && repository.provider !== bind.repository) {
      error('repository.provider', `与 bind.repository 不一致（${repository.provider} ≠ ${bind.repository}）`);
    }
  }

  // services is optional: a project that only accepts manual delegation has no
  // standing service at all. When the map exists, every entry is fully checked.
  const services = config.services;
  const serviceNames: string[] = [];
  if (services !== undefined && !isPlainObject(services)) {
    error('services', 'services 必须是 service 名 → service 定义的映射');
  } else if (isPlainObject(services)) {
    for (const [name, raw] of Object.entries(services)) {
      const path = `services.${name}`;
      try {
        parseService(name, raw, { taskBound });
        serviceNames.push(name);
      } catch (cause) {
        if (cause instanceof CliError) error(path, cause.message);
        else throw cause;
      }
    }
  }
  if (serviceNames.length > 0 || config.config_writer !== undefined) {
    try {
      resolveConfigWriter(serviceNames.map((name) => name as ServiceName), config.config_writer);
    } catch (cause) {
      if (cause instanceof CliError) error('config_writer', cause.message);
      else throw cause;
    }
  }

  const channels = config.channels;
  const channelIds = new Set<string>();
  if (channels !== undefined) {
    if (!Array.isArray(channels)) {
      error('channels', 'channels 必须是数组');
    } else {
      channels.forEach((channel, index) => {
        const path = `channels[${index}]`;
        if (!isPlainObject(channel) || typeof channel.id !== 'string' || channel.id.trim().length === 0) {
          error(path, 'channel 必须有非空 id');
          return;
        }
        if (channelIds.has(channel.id)) error(`${path}.id`, `channel id 重复: ${channel.id}`);
        channelIds.add(channel.id);
        if (!isPlainObject(channel.target) || Object.keys(channel.target).length === 0) {
          error(`${path}.target`, 'channel 必须给出真实 target（chat / user / ...）');
        }
        if (channel.members !== undefined && !Array.isArray(channel.members)) {
          error(`${path}.members`, 'members 必须是 Member id 数组');
        }
      });
    }
  }

  const handoff = config.handoff;
  if (handoff !== undefined) {
    if (!Array.isArray(handoff)) {
      error('handoff', 'handoff 必须是数组');
    } else if (!isPlainObject(bind) || typeof bind.channel !== 'string') {
      warn('handoff', '未绑定 channel，ask 需由 provider 侧另行承载');
    } else {
      handoff.forEach((rule, index) => {
        const path = `handoff[${index}]`;
        if (!isPlainObject(rule) || typeof rule.at !== 'string' || rule.at.trim().length === 0) {
          error(path, '每条 handoff 规则必须有 at（语义边界的段落 id）');
          return;
        }
        if (typeof rule.ask === 'string' && channelIds.size > 0 && !channelIds.has(rule.ask)) {
          error(`${path}.ask`, `引用了未定义的 channel: ${rule.ask}`);
        }
        if (!Array.isArray(rule.from) || rule.from.length === 0) {
          error(`${path}.from`, 'from 必填：决定计票范围');
        } else {
          rule.from.forEach((memberId, memberIndex) => {
            if (!memberIds.has(String(memberId))) error(`${path}.from[${memberIndex}]`, `引用了不存在的 Member: ${String(memberId)}`);
          });
        }
        if (typeof rule.complete !== 'string' || !COMPLETE_PATTERN.test(rule.complete)) {
          error(`${path}.complete`, 'complete 只能是 any | all | quorum:N');
        }
        if (rule.approve_from !== undefined) {
          if (!Array.isArray(rule.approve_from)) {
            error(`${path}.approve_from`, 'approve_from 必须是 Member id 数组');
          } else {
            rule.approve_from.forEach((memberId, memberIndex) => {
              if (!memberIds.has(String(memberId))) error(`${path}.approve_from[${memberIndex}]`, `引用了不存在的 Member: ${String(memberId)}`);
            });
          }
          if (rule.on_timeout !== undefined && rule.on_timeout !== 'escalate') {
            error(`${path}.on_timeout`, '带 approve_from 的 ask 不得配自动默认动作，on_timeout 只能是 escalate');
          }
        }
        if (typeof rule.sla === 'string' && !/^[0-9]+[smhd]$/.test(rule.sla)) {
          error(`${path}.sla`, 'sla 形如 24h / 30m');
        }
      });
    }
  }

  const handoffPolicy = config.handoff_policy;
  if (handoffPolicy !== undefined) {
    if (!isPlainObject(handoffPolicy)) {
      error('handoff_policy', 'handoff_policy 必须是映射：{default: direct | coordinator}');
    } else {
      const fallback = handoffPolicy.default;
      if (fallback !== undefined && fallback !== 'direct' && fallback !== 'coordinator') {
        error('handoff_policy.default', '只能是 direct 或 coordinator');
      }
      for (const key of Object.keys(handoffPolicy)) {
        if (key !== 'default') warn(`handoff_policy.${key}`, '未知键；目前只认 default');
      }
    }
  }

  // `persist` is optional and pins facts the session cannot read from the host
  // or the bindings alone. Absence is valid: the mode is then resolved from the
  // host declaration, the bound channel, or the native default.
  const persist = raw.persist;
  if (persist !== undefined) {
    if (!isPlainObject(persist)) {
      error('persist', 'persist 必须是映射：{bot_mode?, defaults?, agents?, inboxes?, schedules?, watchers?}');
    } else {
      if (
        persist.bot_mode !== undefined
        && (typeof persist.bot_mode !== 'string' || !(PERSIST_BOT_MODES as readonly string[]).includes(persist.bot_mode))
      ) {
        error('persist.bot_mode', `只能是 ${PERSIST_BOT_MODES.join(' | ')}（当前 ${JSON.stringify(persist.bot_mode)}）`);
      }
      issues.push(...persistentDefaultsIssues(persist.defaults));
      issues.push(...persistentAgentIssues(persist.agents));
      const agentRoles = isPlainObject(persist.agents) ? new Set(Object.keys(persist.agents)) : null;
      issues.push(...persistentInboxIssues(persist.inboxes, agentRoles));
      issues.push(...persistentScheduleIssues(persist.schedules, agentRoles));
      issues.push(...persistentWatcherIssues(persist.watchers, agentRoles));
      if (persist.execution_policy !== undefined) {
        error('persist.execution_policy', 'persist.execution_policy（含 host_swarm 与 workspace_isolation: share）已退役：Luna Swarm 仅用于项目管理与分诊，任务必须经 /factory + wt 在独立会话执行');
      }
      for (const key of Object.keys(persist)) {
        if (!['bot_mode', 'defaults', 'agents', 'inboxes', 'schedules', 'watchers', 'execution_policy'].includes(key)) {
          warn(`persist.${key}`, '未知键；目前只认 bot_mode / defaults / agents / inboxes / schedules / watchers');
        }
      }
    }
  }

  const integrations = config.integrations;
  if (integrations !== undefined) {
    if (!isPlainObject(integrations)) {
      error('integrations', 'integrations 必须是 integration 名 → 配置 的映射');
    } else {
      const boundNames = new Set(
        (isPlainObject(bind) ? Object.entries(bind) : []).map(([, value]) => value).filter((value): value is string => typeof value === 'string'),
      );
      for (const name of Object.keys(integrations)) {
        if (!boundNames.has(name)) error(`integrations.${name}`, `没有绑定这个 integration（bind 里只有 ${[...boundNames].join(', ') || '无'}）`);
      }
      for (const name of boundNames) {
        if (!(name in integrations)) warn(`integrations.${name}`, '已绑定但没有 provider 配置段；如 provider 不需要配置可忽略');
      }
      if (boundNames.has('tern') && isPlainObject(integrations.tern) && Array.isArray(integrations.tern.targets)) {
        const { targets, install_roots: commonRoots } = integrations.tern;
        targets.forEach((target, index) => {
          if (!isPlainObject(target)) return;
          const path = `integrations.tern.targets[${index}]`;
          if (target.capacity !== undefined && (typeof target.capacity !== 'number' || !Number.isSafeInteger(target.capacity) || target.capacity < 1)) {
            error(`${path}.capacity`, 'capacity 必须是正整数');
          }
          if (targets.length < 2 || typeof target.root !== 'string' || !isPlainObject(commonRoots)) return;
          const recordHome = /^\/(?:Users|home)\/[^/]+(?=\/|$)/.exec(target.root)?.[0];
          if (!recordHome) return;
          const overrides = isPlainObject(target.install_roots) ? target.install_roots : {};
          const otherHomes = Object.entries(commonRoots).filter(([key, value]) => {
            if (Object.hasOwn(overrides, key) || typeof value !== 'string') return false;
            const installHome = /^\/(?:Users|home)\/[^/]+(?=\/|$)/.exec(value)?.[0];
            return installHome !== undefined && installHome !== recordHome;
          });
          if (otherHomes.length > 0) {
            warn(`${path}.install_roots`, `共享根 ${otherHomes.map(([key]) => key).join(', ')} 跨用户主目录，请核对目标机路径或配置 target 覆盖`);
          }
        });
      }
    }
  }
  if (config.integration_dirs !== undefined) {
    if (!Array.isArray(config.integration_dirs) || config.integration_dirs.length === 0) {
      error('integration_dirs', 'integration_dirs 必须是非空字符串数组');
    }
  }

  if (config.facts !== undefined) {
    if (!isPlainObject(config.facts)) {
      error('facts', 'facts 必须是 事实 → 绑定 的映射');
    } else {
      const owners = ['task', 'runtime', 'compute', 'repository', 'channel'];
      for (const [fact, owner] of Object.entries(config.facts)) {
        if (!['coordination', 'runs', 'compute', 'changes', 'messages'].includes(fact)) {
          error(`facts.${fact}`, '可用事实: coordination, runs, compute, changes, messages');
        }
        if (typeof owner !== 'string' || !owners.includes(owner)) {
          error(`facts.${fact}`, `归属只能是 ${owners.join(' | ')}`);
        } else if (isPlainObject(bind) && typeof bind[owner] !== 'string') {
          error(`facts.${fact}`, `归属 ${owner} 未在 bind 中绑定`);
        }
      }
    }
  }

  if (config.max_parallel !== undefined && (!Number.isInteger(config.max_parallel) || config.max_parallel < 1)) {
    error('max_parallel', 'max_parallel 必须是 ≥1 的整数');
  }
  if (config.artifacts !== undefined && (typeof config.artifacts !== 'string' || isPlaceholder(config.artifacts))) {
    error('artifacts', 'artifacts 必须是产物路径模板（如 specs/{key}）');
  }
  if (config.standing_orders !== undefined && normalizeStandingOrders(config.standing_orders) === null) {
    error('standing_orders', 'standing_orders 必须是非空字符串或字符串数组（每条一行规则）');
  }

  validateSecretsSection(config.secrets, ctx);
  validateModelPolicySection(config.model_policy, ctx);
  validateDeploymentSection(config.deployment, config, ctx);

  checkResourceValues(config, ctx);
  return issues;
}

export function normalizeStandingOrders(raw: string | string[] | undefined): string | null {
  if (raw === undefined) return null;
  const lines = (Array.isArray(raw) ? raw : raw.split('\n')).map((line) => line.replace(/\s+$/, '')).filter((line) => line.trim().length > 0);
  if (lines.length === 0) return null;
  return `${lines.join('\n')}\n`;
}

export function errorIssues(issues: Issue[]): Issue[] {
  return issues.filter((issue) => issue.level === 'error');
}

export function renderIssues(issues: Issue[]): string {
  return issues.map((issue) => `${issue.path || '<root>'}: ${issue.message}`).join('\n');
}

export function assertValidConfig(config: unknown): FactoryConfig {
  const issues = validateConfig(config);
  const errors = errorIssues(issues);
  if (errors.length > 0) {
    throw new CliError('invalid_config', `factory.yaml 校验失败：\n${renderIssues(errors)}`, { exitCode: EXIT.usage });
  }
  return config as FactoryConfig;
}

export async function parseYamlFile(path: string): Promise<unknown> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    throw new CliError('file_not_found', `找不到文件 ${path}`, { exitCode: EXIT.usage });
  }
  const text = await file.text();
  try {
    return Bun.YAML.parse(text);
  } catch (error) {
    throw new CliError('yaml_parse_error', `${path} 不是合法 YAML：${truncate(String(error))}`, { exitCode: EXIT.usage });
  }
}

function mergeTernTargets(baseTargets: unknown[], localTargets: unknown[]): unknown[] {
  const merged = baseTargets.map((item) => structuredClone(item));
  for (const localItem of localTargets) {
    if (isPlainObject(localItem) && isNonEmptyString(localItem.id)) {
      const localId = localItem.id.trim();
      const idx = merged.findIndex(
        (baseItem) => isPlainObject(baseItem) && isNonEmptyString(baseItem.id) && baseItem.id.trim() === localId,
      );
      if (idx >= 0 && isPlainObject(merged[idx])) {
        merged[idx] = mergePlainObjects(merged[idx] as Record<string, unknown>, localItem, '');
        continue;
      }
    }
    merged.push(structuredClone(localItem));
  }
  return merged;
}

const DELETABLE_OVERLAY_ROOTS = new Set(['task', 'repository']);

function mergePlainObjects(
  base: Record<string, unknown>,
  local: Record<string, unknown>,
  path: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = structuredClone(base);
  for (const [key, localVal] of Object.entries(local)) {
    if (localVal === undefined) continue;
    const childPath = path.length > 0 ? `${path}.${key}` : key;
    if (
      localVal === null
      && (path === 'bind' || path === 'integrations' || (path === '' && DELETABLE_OVERLAY_ROOTS.has(key)))
    ) {
      delete out[key];
      continue;
    }
    if (
      (childPath === 'integrations.tern.targets' || childPath === 'integrations.tmux.targets')
      && Array.isArray(out[key])
      && Array.isArray(localVal)
    ) {
      out[key] = mergeTernTargets(out[key] as unknown[], localVal);
      continue;
    }
    if (isPlainObject(out[key]) && isPlainObject(localVal)) {
      out[key] = mergePlainObjects(out[key] as Record<string, unknown>, localVal, childPath);
    } else {
      out[key] = structuredClone(localVal);
    }
  }
  return out;
}

/**
 * Deep-merges `.factory/local.yaml` onto `.factory/factory.yaml`, merging
 * `integrations.{tern,tmux}.targets` by `id`. When `local.yaml` rebinds or
 * unbinds a capability slot, stale base `integrations.<oldProvider>` sections
 * not explicitly kept in `local.yaml` are pruned so validation succeeds.
 */
export function mergeConfigOverlay(
  base: Record<string, unknown>,
  local: Record<string, unknown>,
): Record<string, unknown> {
  const merged = mergePlainObjects(base, local, '');
  if (isPlainObject(local.bind) && isPlainObject(base.bind) && isPlainObject(merged.integrations)) {
    const mergedBind = isPlainObject(merged.bind) ? merged.bind : {};
    const boundNames = new Set(
      Object.values(mergedBind).filter((v): v is string => typeof v === 'string' && v.trim().length > 0),
    );
    const localIntegrations = isPlainObject(local.integrations) ? local.integrations : {};
    for (const [cap, baseProvider] of Object.entries(base.bind)) {
      if (typeof baseProvider !== 'string' || baseProvider.trim().length === 0) continue;
      if (Object.hasOwn(local.bind, cap) && !boundNames.has(baseProvider) && !Object.hasOwn(localIntegrations, baseProvider)) {
        delete merged.integrations[baseProvider];
      }
    }
  }
  return merged;
}

/** Reads `.factory/factory.yaml` and merges `.factory/local.yaml` on top when present, without committing side-effects. */
export async function loadMergedConfigRaw(project: string): Promise<unknown> {
  const path = configPathFor(project);
  if (!(await Bun.file(path).exists())) {
    throw new CliError('config_missing', `缺少 ${CONFIG_RELATIVE}（项目 ${resolve(project)}）`, {
      exitCode: EXIT.usage,
      usage: 'bun <factory>/scripts/factory-cli.ts --project <repo> init --from <YAML-file>',
    });
  }
  const baseParsed = await parseYamlFile(path);
  const localPath = localConfigPathFor(project);
  if (!(await Bun.file(localPath).exists())) {
    return baseParsed;
  }
  const localParsed = await parseYamlFile(localPath);
  if (localParsed === null || localParsed === undefined) {
    return baseParsed;
  }
  if (!isPlainObject(localParsed)) {
    throw new CliError('invalid_config', `${LOCAL_CONFIG_RELATIVE} 必须是映射（key: value）`, { exitCode: EXIT.usage });
  }
  const localSecretIssues: Issue[] = [];
  checkSecrets(localParsed, '', {
    issues: localSecretIssues,
    error: (issuePath, message) => localSecretIssues.push({ level: 'error', path: issuePath, message }),
    warn: (issuePath, message) => localSecretIssues.push({ level: 'warning', path: issuePath, message }),
  });
  const localSecretErrors = errorIssues(localSecretIssues);
  if (localSecretErrors.length > 0) {
    throw new CliError('invalid_config', `${LOCAL_CONFIG_RELATIVE} 校验失败：\n${renderIssues(localSecretErrors)}`, { exitCode: EXIT.usage });
  }
  if (!isPlainObject(baseParsed)) {
    return baseParsed;
  }
  return mergeConfigOverlay(baseParsed, localParsed);
}

export async function loadConfigFile(project: string): Promise<FactoryConfig> {
  const merged = await loadMergedConfigRaw(project);
  return assertValidConfig(merged);
}

export interface StandingOrders {
  path: string;
  exists: boolean;
  text: string;
}

export async function readStandingOrders(project: string): Promise<StandingOrders> {
  const path = standingOrdersPathFor(project);
  const file = Bun.file(path);
  if (!(await file.exists())) return { path, exists: false, text: '' };
  const raw = await file.text();
  return { path, exists: true, text: raw.replace(/\s+$/, '') };
}

export interface LocalOrderEntry {
  key: string;
  text: string;
  reason?: string;
  source?: string;
  updated_at?: string;
}

export interface LocalOrders {
  path: string;
  exists: boolean;
  text: string;
  entries: LocalOrderEntry[];
}

export interface OrderConflict {
  topic: 'swarm' | 'harness' | 'concurrency' | 'model' | 'inbox';
  key: string;
  local_text: string;
  standing_excerpt: string;
  detail: string;
  precedence: 'local';
}

export interface MergedOrders {
  standing_path: string;
  standing_exists: boolean;
  standing_text: string;
  local_path: string;
  local_exists: boolean;
  local_text: string;
  entries: LocalOrderEntry[];
  overrides_count: number;
  conflicts: OrderConflict[];
}

const LOCAL_ORDERS_HEADER = '# Local Runtime Orders (Overlay — takes precedence over .factory/standing-orders.md)';
const SAFE_ORDER_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

function sanitizeOrderText(value: string): string {
  return value.replace(/\r?\n+/g, ' ').trim();
}

function sanitizeMetaValue(value: string): string {
  return value.replace(/-->/g, '--').replace(/[\r\n;]+/g, ' ').trim();
}

function deriveOrderKey(text: string, existingKeys: Set<string>): string {
  const ascii = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36);
  const hash = new Bun.CryptoHasher('sha256').update(text).digest('hex').slice(0, 8);
  let candidate = ascii.length >= 3 ? `${ascii}-${hash.slice(0, 4)}` : `order-${hash}`;
  let idx = 2;
  while (existingKeys.has(candidate)) {
    candidate = `${ascii.length >= 3 ? ascii.slice(0, 28) : 'order'}-${hash.slice(0, 4)}-${idx++}`;
  }
  return candidate;
}

function parseOrderMetadata(commentBody: string): { reason?: string; source?: string; updated_at?: string } {
  const out: { reason?: string; source?: string; updated_at?: string } = {};
  for (const part of commentBody.split(';')) {
    const idx = part.indexOf(':');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (v === '') continue;
    if (k === 'reason') out.reason = v;
    else if (k === 'source') out.source = v;
    else if (k === 'updated_at') out.updated_at = v;
  }
  return out;
}

export function parseLocalOrdersMarkdown(raw: string): LocalOrderEntry[] {
  const entries: LocalOrderEntry[] = [];
  const seen = new Set<string>();
  let fallbackIndex = 1;
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#') || line.startsWith('<!--')) continue;
    const keyed = /^-\s+\[([^\]]+)\]\s+(.+?)(?:\s+<!--\s*(.*?)\s*-->)?$/.exec(line);
    if (keyed) {
      const key = keyed[1]!.trim();
      const text = keyed[2]!.trim();
      if (key === '' || text === '') continue;
      const meta = keyed[3] ? parseOrderMetadata(keyed[3]) : {};
      entries.push({ key, text, ...meta });
      seen.add(key);
      continue;
    }
    const bullet = /^[-*]\s+(.+?)(?:\s+<!--\s*(.*?)\s*-->)?$/.exec(line);
    const plainText = (bullet ? bullet[1]! : line).trim();
    if (plainText === '') continue;
    const meta = bullet?.[2] ? parseOrderMetadata(bullet[2]) : {};
    let key = `line-${fallbackIndex++}`;
    while (seen.has(key)) key = `line-${fallbackIndex++}`;
    seen.add(key);
    entries.push({ key, text: plainText, ...meta });
  }
  return entries;
}

export function formatLocalOrdersMarkdown(entries: readonly LocalOrderEntry[]): string {
  if (entries.length === 0) return '';
  const lines = [LOCAL_ORDERS_HEADER, ''];
  for (const entry of entries) {
    const metaParts: string[] = [];
    if (entry.reason) metaParts.push(`reason: ${sanitizeMetaValue(entry.reason)}`);
    if (entry.source) metaParts.push(`source: ${sanitizeMetaValue(entry.source)}`);
    if (entry.updated_at) metaParts.push(`updated_at: ${sanitizeMetaValue(entry.updated_at)}`);
    const meta = metaParts.length > 0 ? ` <!-- ${metaParts.join('; ')} -->` : '';
    lines.push(`- [${entry.key}] ${sanitizeOrderText(entry.text)}${meta}`);
  }
  return `${lines.join('\n')}\n`;
}

export async function readLocalOrders(project: string): Promise<LocalOrders> {
  const path = localOrdersPathFor(project);
  const file = Bun.file(path);
  if (!(await file.exists())) return { path, exists: false, text: '', entries: [] };
  const raw = await file.text();
  const text = raw.replace(/\s+$/, '');
  return {
    path,
    exists: true,
    text,
    entries: parseLocalOrdersMarkdown(text),
  };
}

export async function writeLocalOrders(
  project: string,
  content: readonly LocalOrderEntry[] | string,
): Promise<LocalOrders> {
  const path = localOrdersPathFor(project);
  const serialized = typeof content === 'string'
    ? (content.trim() === '' ? '' : `${content.replace(/\s+$/, '')}\n`)
    : formatLocalOrdersMarkdown(content);
  if (serialized === '') {
    await rm(path, { force: true });
    return { path, exists: false, text: '', entries: [] };
  }
  await mkdir(dirname(path), { recursive: true });
  await Bun.write(path, serialized);
  const text = serialized.replace(/\s+$/, '');
  return {
    path,
    exists: true,
    text,
    entries: typeof content === 'string' ? parseLocalOrdersMarkdown(text) : [...content],
  };
}

export interface UpsertLocalOrderInput {
  key?: string;
  text: string;
  reason?: string;
  source?: string;
  updated_at?: string;
}

export async function upsertLocalOrder(
  project: string,
  input: UpsertLocalOrderInput,
): Promise<{ path: string; entry: LocalOrderEntry; updated: boolean; entries: LocalOrderEntry[] }> {
  const cleanText = sanitizeOrderText(input.text);
  if (cleanText === '') {
    throw new CliError('invalid_order', 'local order text 必须是非空字符串', { exitCode: EXIT.usage });
  }
  const current = await readLocalOrders(project);
  const existingKeys = new Set(current.entries.map((item) => item.key));
  const rawKey = input.key?.trim();
  if (rawKey !== undefined && rawKey !== '' && !SAFE_ORDER_KEY.test(rawKey)) {
    throw new CliError('invalid_order_key', `order key 必须匹配 ${SAFE_ORDER_KEY.source}：${JSON.stringify(rawKey)}`, {
      exitCode: EXIT.usage,
    });
  }
  const key = rawKey && rawKey !== '' ? rawKey : deriveOrderKey(cleanText, existingKeys);
  const entry: LocalOrderEntry = {
    key,
    text: cleanText,
    ...(input.reason?.trim() ? { reason: sanitizeMetaValue(input.reason) } : {}),
    ...(input.source?.trim() ? { source: sanitizeMetaValue(input.source) } : {}),
    updated_at: input.updated_at?.trim() || new Date().toISOString(),
  };
  const nextEntries = [...current.entries];
  const existingIdx = nextEntries.findIndex((item) => item.key === key);
  const updated = existingIdx >= 0;
  if (updated) nextEntries[existingIdx] = entry;
  else nextEntries.push(entry);
  const written = await writeLocalOrders(project, nextEntries);
  return { path: written.path, entry, updated, entries: written.entries };
}

export async function removeLocalOrder(
  project: string,
  key: string,
): Promise<{ path: string; key: string; removed: boolean; remaining: number; entries: LocalOrderEntry[] }> {
  const trimmedKey = key.trim();
  if (trimmedKey === '') {
    throw new CliError('invalid_order_key', 'remove 需要非空 --key', { exitCode: EXIT.usage });
  }
  const current = await readLocalOrders(project);
  const nextEntries = current.entries.filter((item) => item.key !== trimmedKey);
  const removed = nextEntries.length !== current.entries.length;
  if (removed) {
    await writeLocalOrders(project, nextEntries);
  }
  return {
    path: current.path,
    key: trimmedKey,
    removed,
    remaining: nextEntries.length,
    entries: nextEntries,
  };
}

export async function clearLocalOrders(
  project: string,
): Promise<{ path: string; cleared: boolean; removed_count: number }> {
  const current = await readLocalOrders(project);
  const removedCount = current.entries.length;
  if (current.exists) {
    await rm(current.path, { force: true });
  }
  return {
    path: current.path,
    cleared: current.exists,
    removed_count: removedCount,
  };
}

function findStandingLine(lines: readonly string[], pattern: RegExp): string | null {
  for (const line of lines) {
    if (pattern.test(line)) return truncate(line.trim(), 160);
  }
  return null;
}

function extractConcurrencyLimits(text: string): string[] {
  const matches: string[] = [];
  const pattern = /(?:<=|≤|max_parallel\s*[=:]|并发\s*(?:<=|≤|=|:)?)\s*(\d+)/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    matches.push(match[1]!);
  }
  return matches;
}

function extractModelMentions(text: string): string[] {
  const out = new Set<string>();
  for (const token of ['neon', 'hydrogen', 'carbon', 'deepseek', 'standard', 'sonnet', 'opus', 'haiku', 'gpt-5', 'gemini']) {
    if (new RegExp(`\\b${token}\\b`, 'i').test(text)) out.add(token.toLowerCase());
  }
  return [...out];
}

function extractInboxIds(text: string): string[] {
  return [...new Set(text.match(/\binb_[A-Za-z0-9]+\b/g) ?? [])];
}

export function detectOrderConflicts(standingText: string, entries: readonly LocalOrderEntry[]): OrderConflict[] {
  if (standingText.trim() === '' || entries.length === 0) return [];
  const standingLines = standingText.split(/\r?\n/).filter((line) => line.trim() !== '');
  const conflicts: OrderConflict[] = [];
  const standingForbidsSwarm = /(?:禁止|不得|never|forbid|ban|不要)[^\n]*(?:swarm|swarm\s+add|host_swarm)|(?:独立会话[^\n]*hornet|hornet[^\n]*独立会话)/i;
  const localEnablesSwarm = /\b(?:in-swarm|agy[_ -]?swarm|\/swarm|swarm\s+add|swarm)\b/i;
  const localForbidsSwarm = /(?:禁止|不得|never|forbid|no|不用)[^\n]*swarm/i;

  const standingUsesOmp = /\bomp\b/i;
  const localOverridesOmp = /\b(?:agy|claude-code|codex)\b|(?:不用|禁止|不要|no)\s*omp/i;
  const standingUsesAgy = /\bagy\b/i;
  const localOverridesAgy = /\bomp\b|(?:不用|禁止|不要|no)\s*agy/i;

  const standingConcurrency = extractConcurrencyLimits(standingText);
  const standingModels = extractModelMentions(standingText);
  const standingInboxes = extractInboxIds(standingText);

  for (const entry of entries) {
    const text = entry.text;
    // 1. Swarm / Hornet topology
    const swarmStandingLine = findStandingLine(standingLines, standingForbidsSwarm);
    if (swarmStandingLine && localEnablesSwarm.test(text) && !localForbidsSwarm.test(text)) {
      conflicts.push({
        topic: 'swarm',
        key: entry.key,
        local_text: text,
        standing_excerpt: swarmStandingLine,
        detail: 'local order enables/uses Swarm topology, overriding baseline standing-orders restriction',
        precedence: 'local',
      });
    } else if (localForbidsSwarm.test(text)) {
      const standingAllowsSwarm = findStandingLine(standingLines, /\b(?:in-swarm|agy[_ -]?swarm|\/swarm)\b/i);
      if (standingAllowsSwarm && !standingForbidsSwarm.test(standingAllowsSwarm)) {
        conflicts.push({
          topic: 'swarm',
          key: entry.key,
          local_text: text,
          standing_excerpt: standingAllowsSwarm,
          detail: 'local order restricts Swarm usage, overriding baseline standing-orders',
          precedence: 'local',
        });
      }
    }

    // 2. Harness (omp vs agy / claude-code / codex)
    const ompLine = findStandingLine(standingLines, standingUsesOmp);
    if (ompLine && localOverridesOmp.test(text)) {
      conflicts.push({
        topic: 'harness',
        key: entry.key,
        local_text: text,
        standing_excerpt: ompLine,
        detail: 'local order overrides baseline harness preference (omp vs agy/other)',
        precedence: 'local',
      });
    } else {
      const agyLine = findStandingLine(standingLines, standingUsesAgy);
      if (agyLine && localOverridesAgy.test(text) && !/\b(?:no|不用|禁止)\s*omp\b/i.test(text)) {
        conflicts.push({
          topic: 'harness',
          key: entry.key,
          local_text: text,
          standing_excerpt: agyLine,
          detail: 'local order overrides baseline harness preference (agy vs omp)',
          precedence: 'local',
        });
      }
    }

    // 3. Concurrency limits
    const localConcurrency = extractConcurrencyLimits(text);
    if (standingConcurrency.length > 0 && localConcurrency.length > 0) {
      const same = standingConcurrency.join(',') === localConcurrency.join(',');
      if (!same) {
        const concLine = findStandingLine(standingLines, /(?:<=|≤|max_parallel|并发)/i) ?? standingLines[0]!;
        conflicts.push({
          topic: 'concurrency',
          key: entry.key,
          local_text: text,
          standing_excerpt: concLine,
          detail: `local order overrides baseline concurrency limits (${standingConcurrency.join('/')} -> ${localConcurrency.join('/')})`,
          precedence: 'local',
        });
      }
    }

    // 4. Model selection
    const localModels = extractModelMentions(text);
    if (standingModels.length > 0 && localModels.length > 0) {
      const differing = localModels.filter((m) => !standingModels.includes(m));
      if (differing.length > 0) {
        const modelLine = findStandingLine(standingLines, new RegExp(`\\b(?:${standingModels.join('|')})\\b`, 'i')) ?? standingLines[0]!;
        conflicts.push({
          topic: 'model',
          key: entry.key,
          local_text: text,
          standing_excerpt: modelLine,
          detail: `local order overrides baseline model (${standingModels.join(', ')} -> ${localModels.join(', ')})`,
          precedence: 'local',
        });
      }
    }

    // 5. Inbox ID override
    const localInboxes = extractInboxIds(text);
    if (standingInboxes.length > 0 && localInboxes.length > 0) {
      const differing = localInboxes.filter((id) => !standingInboxes.includes(id));
      if (differing.length > 0) {
        const inboxLine = findStandingLine(standingLines, /\binb_[A-Za-z0-9]+\b/) ?? standingLines[0]!;
        conflicts.push({
          topic: 'inbox',
          key: entry.key,
          local_text: text,
          standing_excerpt: inboxLine,
          detail: `local order references different inbox id (${standingInboxes.join(', ')} -> ${localInboxes.join(', ')})`,
          precedence: 'local',
        });
      }
    }
  }
  return conflicts;
}

export async function loadMergedOrders(project: string): Promise<MergedOrders> {
  const [standing, local] = await Promise.all([
    readStandingOrders(project),
    readLocalOrders(project),
  ]);
  const conflicts = detectOrderConflicts(standing.text, local.entries);
  return {
    standing_path: standing.path,
    standing_exists: standing.exists,
    standing_text: standing.text,
    local_path: local.path,
    local_exists: local.exists,
    local_text: local.text,
    entries: local.entries,
    overrides_count: local.entries.length,
    conflicts,
  };
}

export function resolveProjectDir(input: string | undefined): string {
  return resolve(input ?? '.');
}
