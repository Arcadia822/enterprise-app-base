// Factory IO — shared types.
//
// These types are the machine contract between the core CLI and every
// integration adapter. Adapters are independent processes: they receive an
// `AdapterRequest` as one JSON document on stdin and must answer with exactly
// one `AdapterResponse` JSON document on stdout. Adapters do NOT import this
// file at runtime; it exists so both sides are written against one definition.

export type Capability =
  | 'task'
  | 'runtime'
  | 'channel'
  | 'repository'
  | 'compute';

/** Given to an adapter on stdin, exactly once per CLI invocation. */
export interface AdapterRequest {
  protocol: 1;
  object: string;
  verb: string;
  input: Record<string, unknown>;
  dry_run: boolean;
  /** Absolute path of the project the CLI was pointed at. */
  project: string;
  /** factory.integrations[<integration name>] — provider-scoped settings. */
  config: Record<string, unknown>;
  /** The complete non-secret factory.yaml. */
  factory: FactoryConfig;
}

/**
 * How much an adapter knows about what happened when it failed.
 * - `none`:  nothing was changed.
 * - `unknown`: a write may or may not have taken effect; the caller must
 *   re-read facts from the provider instead of retrying.
 */
export type AdapterOutcome = 'none' | 'unknown';

export interface AdapterErrorBody {
  code: string;
  message: string;
  outcome?: AdapterOutcome;
}

export type AdapterResponse =
  | { ok: true; data: unknown }
  | { ok: false; error: AdapterErrorBody };

export interface Member {
  id: string;
  kind?: 'human' | 'agent' | string;
  model?: string;
  identities?: Record<string, string>;
  [key: string]: unknown;
}

export interface Role {
  id: string;
  playbook?: string;
  workflow?: string;
  agent?: { member?: string; [key: string]: unknown };
  instances?: number | { by?: string; count?: number; [key: string]: unknown };
  cadence?: Record<string, string>;
  scope?: Record<string, unknown>;
  permissions?: Record<string, unknown>;
  limits?: Record<string, unknown>;
  entry?: boolean;
  [key: string]: unknown;
}

export interface Channel {
  id: string;
  target?: Record<string, unknown>;
  members?: string[];
  listen?: boolean;
  [key: string]: unknown;
}

export interface Coordinator {
  host?: string;
  root?: string;
  session?: string;
  continuity?: string;
  [key: string]: unknown;
}

export interface HandoffRule {
  at: string;
  when?: string | string[];
  ask?: string;
  from?: string[];
  complete?: string;
  approve_from?: string[];
  sla?: string;
  on_timeout?: string;
  [key: string]: unknown;
}

export type PersistHarness = 'agy' | 'omp' | 'claude-code' | 'codex' | 'hermes' | 'inherit';
export type PersistSpawnMode = 'in-swarm' | 'independent' | 'amg-new-session';
export type PersistSessionMode = 'plain' | 'swarm' | 'teamwork';
export type PersistEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type PersistWatcherType = 'launchd' | 'systemd' | 'agent' | 'command';
export type PersistBotMode = 'native-bot' | 'external-bot' | 'assistant';
export type PersistImBinding = 'optional' | 'required' | 'none';

export type TaskTier = 'extreme' | 'hard' | 'normal' | 'simple';

export interface ModelTierConfig {
  harness: Exclude<PersistHarness, 'inherit'>;
  mode?: PersistSessionMode;
  model: string;
  worker_model?: string;
  effort?: PersistEffort;
  [key: string]: unknown;
}

export interface ModelPolicyConfig {
  default_tier?: TaskTier;
  tiers?: Partial<Record<TaskTier, ModelTierConfig>>;
  [key: string]: unknown;
}

export type SecretsProvider = '1password' | 'dotenv';

export interface SecretsConfig {
  provider: SecretsProvider;
  vault?: string;
  item?: string;
  refs?: Record<string, string>;
  file?: string;
  example?: string;
  required_env?: string[];
  [key: string]: unknown;
}

export interface DeploymentServerResources {
  skills?: string;
  amg_client?: string;
  envctl?: string;
  bootstrap?: string;
  [key: string]: unknown;
}

export interface DeploymentConfig {
  mode?: 'local' | 'split-server';
  server_target?: string;
  envctl_template?: string;
  server_resources?: DeploymentServerResources;
  [key: string]: unknown;
}

export interface PersistentDefaultsConfig {
  harness?: PersistHarness;
  spawn_mode?: PersistSpawnMode;
  session_mode?: PersistSessionMode;
  model?: string;
  effort?: PersistEffort;
  target?: string;
  [key: string]: unknown;
}

export interface PersistentSubscription {
  app: string;
  resource_id?: string;
  channel?: string;
  inbox?: string;
  filter?: Record<string, unknown> | unknown[];
  enable_notify?: boolean;
  [key: string]: unknown;
}

export interface PersistentAgentChannelConfig {
  provider?: string;
  resource_id?: string;
  channel_mode?: 'bot_channel' | 'thread';
  [key: string]: unknown;
}

export interface PersistentAgentConfig {
  amg_agent: string;
  harness?: PersistHarness;
  spawn_mode?: PersistSpawnMode;
  session_mode?: PersistSessionMode;
  target?: string;
  model?: string;
  effort?: PersistEffort;
  im_binding?: PersistImBinding;
  channel?: string | PersistentAgentChannelConfig;
  subscriptions?: PersistentSubscription[];
  [key: string]: unknown;
}

export type PersistentAgentEntry = string | PersistentAgentConfig;

export interface PersistentInboxConfig {
  name: string;
  owner: string;
  id?: string;
  source?: string;
  policy?: string;
  [key: string]: unknown;
}

export interface PersistentScheduleConfig {
  id: string;
  owner: string;
  cron?: string;
  every?: string;
  timezone?: string;
  note: string;
  enabled?: boolean;
  data?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface PersistentWatcherConfig {
  id: string;
  type: PersistWatcherType;
  label?: string;
  owner?: string;
  inbox?: string;
  health_cmd?: string;
  log_path?: string;
  enabled?: boolean;
  [key: string]: unknown;
}

export interface PersistConfig {
  bot_mode?: PersistBotMode;
  defaults?: PersistentDefaultsConfig;
  agents?: Record<string, PersistentAgentEntry>;
  inboxes?: PersistentInboxConfig[];
  schedules?: PersistentScheduleConfig[];
  watchers?: PersistentWatcherConfig[];
}

/** The parsed, non-secret `.factory/factory.yaml`. */
export interface FactoryConfig {
  version?: number;
  name?: string;
  /** Optional 3–4 uppercase alphanumeric project abbreviation (e.g. FAC, AMG, TACO) for Tern session naming. */
  short_name?: string;
  bind?: Record<string, string>;
  facts?: Record<string, string>;
  task?: {
    provider?: string;
    scope?: { team?: string; project?: string; [key: string]: unknown };
    states?: Record<string, string>;
    [key: string]: unknown;
  };
  repository?: {
    provider?: string;
    scope?: { repo?: string; base?: string; [key: string]: unknown };
    unit?: string;
    [key: string]: unknown;
  };
  /** service 名 → service 定义；省略或空映射表示这个项目手动使用，没有常驻职责。 */
  services?: Record<string, unknown>;
  max_parallel?: number;
  members?: Member[];
  roles?: Role[];
  channels?: Channel[];
  coordinator?: Coordinator;
  /** 语义边界上向人提问的路由规则；交付默认交给谁由 `handoff_policy` 决定。 */
  handoff?: HandoffRule[];
  /**
   * 交付默认交给谁：`direct` 由 owner 自验后直接提交用户，`coordinator` 经协调者
   * 汇总；缺省 `direct`。未知子键由 validateConfig 告警。
   */
  handoff_policy?: { default?: 'direct' | 'coordinator'; [key: string]: unknown };
  persist?: PersistConfig;
  secrets?: SecretsConfig;
  model_policy?: ModelPolicyConfig;
  deployment?: DeploymentConfig;
  artifacts?: string;
  integrations?: Record<string, Record<string, unknown>>;
  integration_dirs?: string[];
  /** init-only input: written to `.factory/standing-orders.md`, not to factory.yaml. */
  standing_orders?: string | string[];
}

/** A parsed `integrations/<name>/integration.yaml`. */
export interface IntegrationManifest {
  name: string;
  /** capability -> declared verbs. */
  provides: Record<string, string[]>;
  entrypoint: string;
  check?: string;
  requires?: { bins?: string[] };
  /** 桶名（host / worker / runtime）→ trait 列表。 */
  capabilities?: Record<string, string[]>;
  skills?: string[];
  config?: Record<string, unknown>;
  /** Per-call timeout in seconds. */
  timeout?: number;
  /** Absolute directory of the integration. */
  dir: string;
  entrypointPath: string;
  /** Set when `check` names its own file; otherwise the entrypoint handles `integration.check`. */
  checkPath?: string;
}

export type FieldType =
  | 'string'
  | 'string[]'
  | 'object'
  | 'boolean'
  | 'number'
  | 'enum';

/** Condition under which an optional field becomes required. */
export interface FieldWhen {
  field: string;
  in: unknown[];
}

export interface FieldSpec {
  name: string;
  type: FieldType;
  required?: boolean;
  enum?: string[];
  /** Regex (string form) a string value must match. */
  pattern?: string;
  /** Alternate flag name; dashes are always accepted as underscores. */
  flag?: string;
  desc?: string;
  example?: string;
  /** Required only while this condition holds. */
  when?: FieldWhen;
  /** Value injected into the request when the field is absent. */
  default?: unknown;
  /**
   * The caller passes a file path (relative to --project); the CLI reads it and
   * forwards the file's contents in the same field, so providers never have to
   * guess a path.
   */
  filePath?: boolean;
  /** Required shape of nested keys; extra keys are allowed. */
  objectFields?: FieldSpec[];
}

export interface PositionalSpec {
  field: string;
  label: string;
  enum?: string[];
  optional?: boolean;
}

export type VerbCheck = (input: Record<string, unknown>) => string | null;

export interface VerbSpec {
  verb: string;
  summary: string;
  /** True when the verb never changes provider state. */
  readOnly?: boolean;
  /** Rendered by the core instead of dispatched to an adapter. */
  core?: boolean;
  fields?: FieldSpec[];
  positional?: PositionalSpec[];
  /** At least one field of each listed group must be present. */
  requireAnyOf?: string[][];
  checks?: VerbCheck[];
  examples?: string[];
  /** Implementation facts worth stating in --help. */
  notes?: string[];
}

export interface ObjectSpec {
  object: string;
  /** Adapter capability; undefined for core-handled objects like `service`. */
  capability?: Capability;
  summary: string;
  verbs: VerbSpec[];
}

export interface CommandSpec {
  command: string;
  summary: string;
  usage: string;
  examples: string[];
  /** Implementation facts worth stating in --help (portable paths, budgets). */
  notes?: string[];
}

export interface Issue {
  level: 'error' | 'warning';
  path: string;
  message: string;
}

/**
 * Canonical runtime guard for untrusted boundary data (config, manifest,
 * provider payloads): proves a plain object, not its fields.
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
