import { constants, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { access, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
/**
 * First-time onboarding.
 *
 * `inspectOnboarding` answers "what is this project and which integrations
 * could it use?" — read-only, no config required, zero writes, and it never
 * spawns an adapter. `verifyOnboarding` answers "does the config the user
 * confirmed actually work?" — it runs each bound provider's own check and
 * reports `configured`, `ready` and the persistent-agent facts as separate
 * conclusions. `bootstrapSession` gives an enrolled session a read-only packet
 * of the same facts, its own identity state and the runs already in flight.
 */
import { join, resolve } from 'node:path';
import { amgGatewayUrl } from '../engine/amg-gateway.mjs';
// Enrollment identity comes from the persistent identity state, so onboarding
// reads the same file `identity-status` reads instead of a parallel format.
import {
  SAFE_IDENTITY_ID,
  defaultIdentityStateDir,
  identityDir,
  identityStatePath,
  readIdentityState,
  resumeIdentity,
  writeIdentityState,
} from '../engine/identity.mjs';
import { readJournalDiff } from '../engine/journal.mjs';
import {
  DEFAULT_TIMEOUT_SECONDS,
  invokeAdapter,
  requestFor,
  runProcess,
  stableJson,
  summarizeCheck,
} from './adapter.ts';
import {
  CONFIG_RELATIVE,
  configPathFor,
  errorIssues,
  loadMergedConfigRaw,
  loadMergedOrders,
  localConfigPathFor,
  normalizePersistentAgents,
  normalizePersistentInboxes,
  normalizePersistentSchedules,
  normalizePersistentWatchers,
  parseYamlFile,
  persistDeclarationsFor,
  persistentAgentIssues,
  persistentAgentName,
  renderIssues,
  validateConfig,
  type MergedOrders,
  type NormalizedPersistentInbox,
  type NormalizedPersistentSchedule,
  type NormalizedPersistentSubscription,
  type NormalizedPersistentWatcher,
  type PersistDeclarations,
} from './config.ts';
import { CliError, EXIT, describeUnknown } from './errors.ts';
import { listWorkflows, workflowRoots } from './workflows.ts';
import {
  checkBindingIssues,
  loadManifests,
  type ManifestLoad,
} from './integrations.ts';
import {
  formatModelPolicyTable,
  probeLocalHarnesses,
  recommendModelPolicy,
  type LocalHarnessProbeResult,
  type ModelPolicyRecommendation,
  type ProbeHarnessId,
  type ProbeSessionMode,
} from './model-probe.ts';
import { discoverProjectProcess } from './project-process.ts';
import { getObjectSpec } from './registry.ts';
import { SERVER_BUNDLE_DEFAULTS } from './server-bundle.ts';
import {
  isPlainObject,
  type FactoryConfig,
  type IntegrationManifest,
  type Issue,
  type PersistWatcherType,
} from './types.ts';

/** Sub-role inside the 执行 category: one category, four distinct jobs. */
export type ExecutionRole = 'harness' | 'terminal' | 'sandbox' | 'compute';

export interface OnboardingCategorySpec {
  id: string;
  title: string;
  capabilities: readonly string[];
}

/**
 * The categories a first-time setup presents, in display order. A category is
 * a module of the setup, not a mutually exclusive slot: execution holds the
 * harness, the terminal carrier, sandboxes and compute together.
 */
export const ONBOARDING_CATEGORIES: readonly OnboardingCategorySpec[] = [
  { id: 'repository', title: '代码仓库', capabilities: ['repository'] },
  { id: 'task', title: '任务管理', capabilities: ['task'] },
  { id: 'execution', title: '执行', capabilities: ['runtime', 'compute'] },
  { id: 'channel', title: '消息通知', capabilities: ['channel'] },
  { id: 'secrets', title: '凭据管理', capabilities: ['secrets'] },
];

type Recommendation = 'always' | 'when_detected' | 'never';

/**
 * What a first-time setup may offer. `adapter` rows resolve against the
 * manifests actually installed, `harness` rows resolve against local CLI
 * harnesses (`agy`, `omp`, `codex`, `claude-code`, `hermes`), `secrets` rows
 * resolve secret backends (`1password`, `dotenv`), and `tool` rows are
 * executables this repo can see but has no adapter for — listed as unsupported.
 */
type CandidateSpec =
  | { kind: 'adapter'; provider: string; name: string; capability: string; recommend: Recommendation; role?: ExecutionRole; managedStack?: boolean }
  | {
      kind: 'harness';
      provider: ProbeHarnessId;
      name: string;
      capability: 'runtime';
      bins: readonly string[];
      role: 'harness';
      modes: readonly ProbeSessionMode[];
      managedStack: boolean;
      recommendWhenDetected: boolean;
      onlyWhenDetectedOrConfigured?: boolean;
    }
  | { kind: 'secrets'; provider: '1password' | 'dotenv'; name: string; capability: 'secrets' }
  | { kind: 'tool'; provider: string; name: string; capability: string; bins: string[]; role: ExecutionRole };

export const ONBOARDING_CANDIDATES: readonly CandidateSpec[] = [
  { kind: 'adapter', provider: 'github', name: 'GitHub', capability: 'repository', recommend: 'when_detected' },
  { kind: 'adapter', provider: 'linear', name: 'Linear', capability: 'task', recommend: 'when_detected' },
  {
    kind: 'harness',
    provider: 'agy',
    name: 'Antigravity (agy)',
    capability: 'runtime',
    bins: ['agy'],
    role: 'harness',
    modes: ['plain', 'swarm', 'teamwork'],
    managedStack: true,
    recommendWhenDetected: true,
  },
  {
    kind: 'harness',
    provider: 'omp',
    name: 'OMP (omp)',
    capability: 'runtime',
    bins: ['omp'],
    role: 'harness',
    modes: ['plain'],
    managedStack: true,
    recommendWhenDetected: true,
  },
  {
    kind: 'harness',
    provider: 'codex',
    name: 'Codex (codex)',
    capability: 'runtime',
    bins: ['codex'],
    role: 'harness',
    modes: ['plain'],
    managedStack: false,
    recommendWhenDetected: false,
  },
  {
    kind: 'harness',
    provider: 'claude-code',
    name: 'Claude Code (claude)',
    capability: 'runtime',
    bins: ['claude'],
    role: 'harness',
    modes: ['plain'],
    managedStack: false,
    recommendWhenDetected: false,
  },
  {
    kind: 'harness',
    provider: 'hermes',
    name: 'Hermes (hermes)',
    capability: 'runtime',
    bins: ['hermes'],
    role: 'harness',
    modes: ['plain'],
    managedStack: false,
    recommendWhenDetected: false,
    onlyWhenDetectedOrConfigured: true,
  },
  { kind: 'adapter', provider: 'tern', name: 'Tern', capability: 'runtime', recommend: 'never', role: 'terminal', managedStack: true },
  { kind: 'adapter', provider: 'tmux', name: 'tmux', capability: 'runtime', recommend: 'never', role: 'terminal', managedStack: false },
  { kind: 'tool', provider: 'herdr', name: 'herdr', capability: 'runtime', bins: ['herdr'], role: 'terminal' },
  { kind: 'tool', provider: 'e2b', name: 'E2B', capability: 'compute', bins: ['e2b'], role: 'sandbox' },
  { kind: 'tool', provider: 'cursor', name: 'Cursor', capability: 'runtime', bins: ['cursor-agent'], role: 'harness' },
  { kind: 'adapter', provider: 'freestyle', name: 'Freestyle', capability: 'compute', recommend: 'never', role: 'compute' },
  { kind: 'adapter', provider: 'amg', name: 'AMG', capability: 'channel', recommend: 'never' },
  { kind: 'secrets', provider: '1password', name: '1Password (op)', capability: 'secrets' },
  { kind: 'secrets', provider: 'dotenv', name: '本地文件 (.env)', capability: 'secrets' },
];

export interface OnboardingRow {
  provider: string;
  name: string;
  capability: string;
  role: ExecutionRole | null;
  /** The tool/executable is present on this machine. */
  detected: boolean;
  /** This factory can actually use it (an adapter that provides the capability). */
  supported: boolean;
  /** The current config already binds it. */
  selected: boolean;
  /** A default worth taking for this project. */
  recommended: boolean;
  /** Stable tokens for what still stands in the way: bin:<exe>, verb:<verb>, no_adapter. */
  missing: string[];
  /** The resource this row would cover (repo, team), when the config or repo names one. */
  scope: string | null;
  /** Supported execution modes for harness rows (e.g. plain/swarm/teamwork). */
  modes?: readonly ProbeSessionMode[];
  /** Whether this component is part of Factory's envctl-managed execution stack. */
  managed_stack?: boolean;
}

interface RepoFacts {
  git: boolean;
  root: string;
  remote: string | null;
  /** Only a forge this factory has an adapter for is named; anything else is null. */
  forge: 'github' | null;
  slug: string | null;
  name: string | null;
  branch: string | null;
  base: string | null;
}

interface BoundSlot {
  capability: string;
  provider: string;
}

const BOUND_CAPABILITIES = ['task', 'repository', 'runtime', 'channel', 'compute'] as const;

/** Every capability the config binds. Workflow is native and never bound. */
function boundSlots(config: FactoryConfig | null): BoundSlot[] {
  const bind = config && isPlainObject(config.bind) ? config.bind : {};
  const slots: BoundSlot[] = [];
  for (const capability of BOUND_CAPABILITIES) {
    const value = bind[capability];
    if (typeof value === 'string' && value.trim().length > 0) slots.push({ capability, provider: value });
  }
  return slots;
}

/** One probe per provider: a provider bound twice is still one check. */
function dedupeByProvider(slots: readonly BoundSlot[]): BoundSlot[] {
  const seen = new Set<string>();
  const out: BoundSlot[] = [];
  for (const slot of slots) {
    if (seen.has(slot.provider)) continue;
    seen.add(slot.provider);
    out.push(slot);
  }
  return out;
}

/** Verbs the registry registers for a capability: the CLI surface it must cover. */
function registeredVerbs(capability: string): string[] {
  return getObjectSpec(capability)?.verbs.map((verb) => verb.verb) ?? [];
}

const CLEAN_GIT_ENV_PREFIX = [
  'env',
  '-u', 'GIT_DIR',
  '-u', 'GIT_WORK_TREE',
  '-u', 'GIT_COMMON_DIR',
  '-u', 'GIT_INDEX_FILE',
  '-u', 'GIT_OBJECT_DIRECTORY',
  '-u', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  '-u', 'GIT_PREFIX',
  '-u', 'GIT_IMPLICIT_WORK_TREE',
  '-u', 'GIT_CONFIG_PARAMETERS',
  '-u', 'GIT_CONFIG_COUNT',
] as const;

async function git(project: string, args: string[]): Promise<string | null> {
  try {
    const result = await runProcess([...CLEAN_GIT_ENV_PREFIX, 'git', ...args], project, 5000);
    return result.exitCode === 0 ? result.stdout.trim() : null;
  } catch {
    return null;
  }
}

/**
 * `owner/name` from an scp-like (`git@host:owner/name`) or URL remote, without
 * the `.git` suffix. A local path remote is not a forge slug, so it yields null
 * rather than a made-up `owner/name`.
 */
function slugFromRemote(remote: string | null): string | null {
  if (!remote) return null;
  const path = /^(?:[^@\s/]+@[^:\s/]+:|[a-z][a-z0-9+.-]*:\/\/[^\s/]+)\/?([^/\s]+\/[^/\s]+)$/i.exec(remote.trim())?.[1];
  if (path === undefined) return null;
  const match = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?$/.exec(path);
  return match ? `${match[1]}/${match[2]}` : null;
}

/** The forge a remote belongs to, named only when an adapter exists for it. */
function forgeFromRemote(remote: string | null): 'github' | null {
  if (!remote) return null;
  const value = remote.trim();
  let host: string | undefined;
  if (value.includes('://')) {
    try {
      const url = new URL(value);
      if (!['https:', 'http:', 'ssh:', 'git:'].includes(url.protocol)) return null;
      host = url.hostname;
    } catch { return null; }
  } else {
    host = /^(?:[^@\s/:]+@)?([^:\s/]+):/.exec(value)?.[1];
  }
  return host?.toLowerCase() === 'github.com' ? 'github' : null;
}

async function detectBase(project: string): Promise<string | null> {
  const originHead = await git(project, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
  if (originHead) return originHead.replace(/^origin\//, '');
  for (const candidate of ['main', 'master']) {
    if ((await git(project, ['rev-parse', '--verify', '--quiet', `refs/heads/${candidate}`])) !== null) return candidate;
  }
  return null;
}

/** Read-only repo identity. A non-repo is a fact to report, not an error. */
async function detectRepo(project: string): Promise<RepoFacts> {
  const inside = (await git(project, ['rev-parse', '--is-inside-work-tree'])) === 'true';
  if (!inside) return { git: false, root: project, remote: null, forge: null, slug: null, name: null, branch: null, base: null };
  const remote = await git(project, ['config', '--get', 'remote.origin.url']);
  const slug = slugFromRemote(remote);
  return {
    git: true,
    root: (await git(project, ['rev-parse', '--show-toplevel'])) ?? project,
    remote,
    forge: forgeFromRemote(remote),
    slug,
    name: slug ? slug.slice(slug.indexOf('/') + 1) : null,
    branch: await git(project, ['rev-parse', '--abbrev-ref', 'HEAD']),
    base: await detectBase(project),
  };
}

interface ConfigFacts {
  exists: boolean;
  path: string;
  local_overlay_exists: boolean;
  valid: boolean | null;
  bind: Record<string, unknown>;
  services: string[];
  errors: Issue[];
  parsed: FactoryConfig | null;
}

/**
 * The project's onboarding state. An unreadable or absent config is reported,
 * never fatal: inspection runs before anything is configured.
 * Reads merged `.factory/factory.yaml` + optional `.factory/local.yaml`.
 */
async function readConfigFacts(project: string): Promise<ConfigFacts> {
  const path = configPathFor(project);
  const localOverlayExists = existsSync(localConfigPathFor(project));
  const empty: ConfigFacts = {
    exists: false,
    path,
    local_overlay_exists: localOverlayExists,
    valid: null,
    bind: {},
    services: [],
    errors: [],
    parsed: null,
  };
  if (!(await Bun.file(path).exists())) return empty;
  let raw: unknown;
  try {
    raw = await loadMergedConfigRaw(project);
  } catch (cause) {
    const message = cause instanceof CliError ? cause.message : describeUnknown(cause);
    return { ...empty, exists: true, valid: false, errors: [{ level: 'error', path: CONFIG_RELATIVE, message }] };
  }
  const issues = validateConfig(raw);
  const config = isPlainObject(raw) ? (raw as FactoryConfig) : null;
  if (config) {
    const load = await loadManifests(project, config);
    issues.push(...load.issues, ...checkBindingIssues(config, load.manifests));
  }
  return {
    exists: true,
    path,
    local_overlay_exists: localOverlayExists,
    valid: errorIssues(issues).length === 0,
    bind: config && isPlainObject(config.bind) ? config.bind : {},
    services: config && isPlainObject(config.services) ? Object.keys(config.services) : [],
    errors: errorIssues(issues),
    parsed: config,
  };
}

function scopeFor(capability: string, config: FactoryConfig | null, repo: RepoFacts, provider: string): string | null {
  if (capability === 'repository') {
    const configured = config?.repository?.scope?.repo;
    if (config?.bind?.repository === provider && typeof configured === 'string' && configured.trim().length > 0) return configured;
    return repo.forge === provider ? repo.slug : null;
  }
  if (capability === 'task') {
    const team = config?.task?.scope?.team;
    return typeof team === 'string' && team.trim().length > 0 ? team : null;
  }
  return null;
}

interface RowContext {
  root: string;
  load: ManifestLoad;
  config: FactoryConfig | null;
  repo: RepoFacts;
  bound: BoundSlot[];
  harnessProbe: LocalHarnessProbeResult;
  modelPolicy: ModelPolicyRecommendation;
  recommendChannelProvider?: string | null;
}

function adapterRow(
  provider: string,
  name: string,
  capability: string,
  recommend: Recommendation,
  role: ExecutionRole | null,
  ctx: RowContext,
  managedStack?: boolean,
): OnboardingRow | null {
  const manifest = ctx.load.manifests.get(provider);
  if (!manifest) return null;
  const declared = manifest.provides[capability];
  if (!declared || declared.length === 0) return null;
  const absentBins = (manifest.requires?.bins ?? []).filter((bin) => Bun.which(bin) === null);
  const missing = [
    ...absentBins.map((bin) => `bin:${bin}`),
    ...registeredVerbs(capability).filter((verb) => !declared.includes(verb)).map((verb) => `verb:${verb}`),
  ];
  const detected = absentBins.length === 0;
  const selected = ctx.bound.some((slot) => slot.provider === provider && slot.capability === capability);
  const scope = scopeFor(capability, ctx.config, ctx.repo, provider);
  const hasSelectedRuntime = ctx.bound.some((slot) => slot.capability === 'runtime');
  const ternDetected = Boolean(Bun.which('tern')) || Boolean(process.env.TERN_PANE?.trim());
  return {
    provider,
    name,
    capability,
    role,
    detected,
    supported: true,
    selected,
    recommended: !selected && (
      recommend === 'always'
      || (recommend === 'when_detected' && detected)
      || (capability === 'channel' && provider === ctx.recommendChannelProvider && detected)
      || (provider === 'tern' && capability === 'runtime' && detected && ternDetected)
      || (provider === 'tmux' && capability === 'runtime' && detected && !hasSelectedRuntime && !ternDetected)
    ) && missing.length === 0 && (capability !== 'repository' || scope !== null),
    missing,
    scope,
    ...(managedStack !== undefined ? { managed_stack: managedStack } : {}),
  };
}

function isHarnessConfigured(config: FactoryConfig | null, provider: ProbeHarnessId): boolean {
  if (!config) return false;
  if (isPlainObject(config.model_policy) && isPlainObject(config.model_policy.tiers)) {
    for (const tier of Object.values(config.model_policy.tiers)) {
      if (isPlainObject(tier) && tier.harness === provider) return true;
    }
  }
  if (config.persist?.defaults?.harness === provider) return true;
  const agents = normalizePersistentAgents(config.persist);
  for (const agent of Object.values(agents)) {
    if (agent.harness === provider) return true;
  }
  if (isPlainObject(config.services)) {
    for (const service of Object.values(config.services)) {
      if (isPlainObject(service) && isPlainObject(service.run) && service.run.harness === provider) return true;
    }
  }
  return false;
}

function isHarnessInPersistAgents(config: FactoryConfig | null, provider: ProbeHarnessId): boolean {
  if (!config?.persist) return false;
  const agents = normalizePersistentAgents(config.persist);
  return Object.values(agents).some((agent) => agent.harness === provider);
}

function harnessRow(
  spec: Extract<CandidateSpec, { kind: 'harness' }>,
  ctx: RowContext,
): OnboardingRow | null {
  const probeEntry = ctx.harnessProbe.harnesses[spec.provider];
  const detected = probeEntry.detected;
  const configured = isHarnessConfigured(ctx.config, spec.provider);
  const configuredInPersist = isHarnessInPersistAgents(ctx.config, spec.provider);
  if (spec.onlyWhenDetectedOrConfigured && !detected && !configuredInPersist && !configured) {
    return null;
  }
  const missing = detected ? [] : spec.bins.map((bin) => `bin:${bin}`);
  let recommended = false;
  if (!configured && detected) {
    if (spec.provider === 'omp') {
      recommended = true;
    } else if (spec.provider === 'agy') {
      recommended =
        ctx.modelPolicy.subscription_profile === 'agy'
        || ctx.modelPolicy.tiers.normal.harness === 'agy';
    } else if (spec.provider === 'claude-code') {
      recommended = ctx.modelPolicy.subscription_profile === 'claude';
    }
  }
  const managedStack =
    ctx.modelPolicy.recommended_harnesses.includes(spec.provider)
    || (spec.provider === 'agy' && recommended);
  return {
    provider: spec.provider,
    name: spec.name,
    capability: spec.capability,
    role: spec.role,
    detected,
    supported: true,
    selected: configured,
    recommended,
    missing,
    scope: null,
    modes: [...spec.modes],
    managed_stack: managedStack,
  };
}

function secretsRow(
  spec: Extract<CandidateSpec, { kind: 'secrets' }>,
  ctx: RowContext,
): OnboardingRow {
  const opDetected = Bun.which('op') !== null;
  const secretsCfg = isPlainObject(ctx.config?.secrets) ? ctx.config.secrets : null;
  const configuredProvider = secretsCfg && typeof secretsCfg.provider === 'string' ? secretsCfg.provider : null;
  const hasSecretsConfig = configuredProvider !== null;

  if (spec.provider === '1password') {
    const selected = configuredProvider === '1password';
    const vault = secretsCfg && typeof secretsCfg.vault === 'string' && secretsCfg.vault.trim()
      ? secretsCfg.vault.trim()
      : null;
    const item = secretsCfg && typeof secretsCfg.item === 'string' && secretsCfg.item.trim()
      ? secretsCfg.item.trim()
      : null;
    const scope = selected && vault ? (item ? `${vault}/${item}` : vault) : null;
    return {
      provider: '1password',
      name: spec.name,
      capability: 'secrets',
      role: null,
      detected: opDetected,
      supported: true,
      selected,
      recommended: !selected && !hasSecretsConfig && opDetected,
      missing: opDetected ? [] : ['bin:op'],
      scope,
    };
  }

  const selected = configuredProvider === 'dotenv';
  const configuredFile = selected && secretsCfg && typeof secretsCfg.file === 'string' && secretsCfg.file.trim()
    ? secretsCfg.file.trim().replace(/^\.\//, '')
    : null;
  const detectedFile = ['.env', '.env.local', '.env.example'].find((rel) => existsSync(join(ctx.root, rel))) ?? null;
  return {
    provider: 'dotenv',
    name: spec.name,
    capability: 'secrets',
    role: null,
    detected: true,
    supported: true,
    selected,
    recommended: !selected && !hasSecretsConfig && !opDetected,
    missing: [],
    scope: configuredFile ?? detectedFile,
  };
}

function toolRow(spec: Extract<CandidateSpec, { kind: 'tool' }>, ctx: RowContext): OnboardingRow {
  return {
    provider: spec.provider,
    name: spec.name,
    capability: spec.capability,
    role: spec.role,
    detected: true,
    supported: false,
    selected: false,
    recommended: false,
    missing: ['no_adapter'],
    scope: scopeFor(spec.capability, ctx.config, ctx.repo, spec.provider),
  };
}

/** Adapters whose capability is not in the registry still show up, unranked. */
function unlistedAdapterRows(ctx: RowContext): OnboardingRow[] {
  const listed = new Set<string>(ONBOARDING_CANDIDATES.map((spec) => spec.provider));
  const rows: OnboardingRow[] = [];
  for (const [provider, manifest] of ctx.load.manifests) {
    if (listed.has(provider)) continue;
    for (const capability of Object.keys(manifest.provides)) {
      if (capability === 'integration') continue;
      const row = adapterRow(provider, provider, capability, 'when_detected', null, ctx);
      if (row) rows.push(row);
    }
  }
  return rows;
}

function buildCategories(ctx: RowContext): { id: string; title: string; integrations: OnboardingRow[] }[] {
  const unlisted = unlistedAdapterRows(ctx);
  return ONBOARDING_CATEGORIES.map((category) => {
    const integrations: OnboardingRow[] = [];
    for (const spec of ONBOARDING_CANDIDATES) {
      if (!category.capabilities.includes(spec.capability)) continue;
      if (spec.kind === 'adapter') {
        const row = adapterRow(spec.provider, spec.name, spec.capability, spec.recommend, spec.role ?? null, ctx, spec.managedStack);
        if (row) integrations.push(row);
      } else if (spec.kind === 'harness') {
        const row = harnessRow(spec, ctx);
        if (row) integrations.push(row);
      } else if (spec.kind === 'secrets') {
        integrations.push(secretsRow(spec, ctx));
      } else {
        // A tool with no adapter is only worth a line when it is really here.
        if (spec.bins.every((bin) => Bun.which(bin) !== null)) integrations.push(toolRow(spec, ctx));
      }
    }
    integrations.push(...unlisted.filter((row) => category.capabilities.includes(row.capability)));
    return { id: category.id, title: category.title, integrations };
  });
}

interface RuntimeTargetSummary {
  id: string;
  host: string;
  capacity?: number;
}

interface RuntimeFacts {
  provider: string | null;
  traits: string[];
  targets: RuntimeTargetSummary[];
  options: {
    development_target: string | null;
    development_targets?: string[];
    development_interactive: boolean | null;
    client_daemon_socket: string | null;
    client_control: string | null;
  };
}

/** `capabilities.runtime` lists trait names; any other shape declares nothing. */
function runtimeTraits(manifest: IntegrationManifest | undefined): string[] {
  const runtime = (manifest?.capabilities as Record<string, unknown> | undefined)?.runtime;
  if (!Array.isArray(runtime)) return [];
  return runtime.filter((trait): trait is string => typeof trait === 'string' && trait.trim().length > 0);
}

/** Real targets require both a non-empty id and an explicit host. */
function runtimeTargets(block: Record<string, unknown> | null): RuntimeTargetSummary[] {
  const targets = block?.targets;
  if (!Array.isArray(targets)) return [];
  const out: RuntimeTargetSummary[] = [];
  for (const entry of targets) {
    if (!isPlainObject(entry)) continue;
    const id = entry.id;
    const host = entry.host;
    if (typeof id !== 'string' || id.trim().length === 0 || typeof host !== 'string' || host.trim().length === 0) continue;
    const target: RuntimeTargetSummary = { id: id.trim(), host: host.trim() };
    if (typeof entry.capacity === 'number' && Number.isInteger(entry.capacity) && entry.capacity >= 1) {
      target.capacity = entry.capacity;
    }
    out.push(target);
  }
  return out;
}

/** Configured development/client defaults; absent values stay null. */
function runtimeOptions(block: Record<string, unknown> | null): RuntimeFacts['options'] {
  const options = block?.options;
  const development = isPlainObject(options) && isPlainObject(options.development) ? options.development : null;
  const client = isPlainObject(options) && isPlainObject(options.client) ? options.client : null;
  const targets = development && Array.isArray(development.targets)
    ? development.targets.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim())
    : undefined;
  return {
    development_target:
      development && typeof development.target === 'string' && development.target.trim().length > 0 ? development.target : null,
    ...(targets && targets.length > 0 ? { development_targets: targets } : {}),
    development_interactive: development && typeof development.interactive === 'boolean' ? development.interactive : null,
    client_daemon_socket:
      client && typeof client.daemon_socket === 'string' && client.daemon_socket.trim().length > 0 ? client.daemon_socket : null,
    client_control: client && typeof client.control === 'string' && client.control.trim().length > 0 ? client.control : null,
  };
}

/**
 * Bound runtime facts remain empty before selection. Setup can also inspect an
 * installed candidate's manifest and its existing provider configuration.
 */
function runtimeFacts(config: FactoryConfig | null, load: ManifestLoad, candidateProvider?: string): RuntimeFacts {
  const bound = candidateProvider ?? config?.bind?.runtime;
  const provider = typeof bound === 'string' && bound.trim().length > 0 ? bound : null;
  const empty: RuntimeFacts = {
    provider,
    traits: [],
    targets: [],
    options: { development_target: null, development_interactive: null, client_daemon_socket: null, client_control: null },
  };
  if (provider === null) return empty;
  const integrations = config && isPlainObject(config.integrations) ? config.integrations : null;
  const candidate = integrations ? integrations[provider] : null;
  const block = isPlainObject(candidate) ? candidate : null;
  return {
    provider,
    traits: runtimeTraits(load.manifests.get(provider)),
    targets: runtimeTargets(block),
    options: runtimeOptions(block),
  };
}

/**
 * The host capability a harness declares when it already owns a persistent
 * human channel (its own chat surface with the user). It is a declaration, not
 * a probe: inspect never messages anyone.
 */
const NATIVE_USER_CHANNEL = 'human_channel';
/** The running host names its own integration, whose host traits are the evidence. */
const HOST_INTEGRATION_ENV = 'FACTORY_HOST_INTEGRATION';
/** Or the running host states its traits directly, without a manifest. */
const HOST_CAPABILITIES_ENV = 'FACTORY_HOST_CAPABILITIES';
/** The identity whose recorded enrollment owns this project's human channel. */
const IDENTITY_ENV = 'FACTORY_IDENTITY';
const DEFAULT_HUMAN_IDENTITY = 'luna';

/**
 * What the persistent identity state records about enrollment: the stable AMG
 * owner and, for Luna, the selected human-channel resource. Session IDs are
 * live transport facts.
 */
export interface EnrollmentFacts {
  /** `not_enrolled` is initial setup; `resume` means a record exists to compare against. */
  phase: 'not_enrolled' | 'resume';
  identity: string | null;
  state_path: string | null;
  owner_id: string | null;
  channel: { provider: string | null; resource_id: string | null };
  detail: string | null;
}

function emptyEnrollment(detail: string): EnrollmentFacts {
  return {
    phase: 'not_enrolled',
    identity: null,
    state_path: null,
    owner_id: null,
    channel: { provider: null, resource_id: null },
    detail,
  };
}

function enrollmentFromState(state: Record<string, unknown>, identity: string, path: string): EnrollmentFacts {
  const session = objOrEmpty(state.session);
  const payload = objOrEmpty(state.payload);
  const channel = objOrEmpty(session.channel ?? payload.channel);
  const ownerID = typeof session.owner_id === 'string' && session.owner_id.trim() !== '' ? session.owner_id : null;
  const provider = typeof channel.provider === 'string' && channel.provider.trim() !== '' ? channel.provider : null;
  const resourceID = typeof channel.resource_id === 'string' && channel.resource_id.trim() !== '' ? channel.resource_id : null;
  return {
    phase: ownerID === null ? 'not_enrolled' : 'resume',
    identity,
    state_path: path,
    owner_id: ownerID,
    channel: { provider, resource_id: resourceID },
    detail: ownerID === null
      ? `身份 ${identity} 的状态文件存在，但没有记录 enrollment owner：仍按首次上岗处理。`
      : null,
  };
}

/**
 * Read the explicitly requested identity, defaulting to Luna. Sibling identities
 * have independent enrollment records.
 */
export async function readEnrollment(root: string, env: HostEnv): Promise<EnrollmentFacts> {
  const stateDir = join(root, '.factory-state');
  const dir = identityDir(stateDir);
  if (!existsSync(dir)) {
    return emptyEnrollment(`缺少 ${dir}：还没有记录过 enrollment（首次上岗，不是错误）。`);
  }
  const chosen = (env[IDENTITY_ENV] ?? '').trim() || DEFAULT_HUMAN_IDENTITY;
  if (!SAFE_IDENTITY_ID.test(chosen)) return emptyEnrollment(`无效的身份 ${chosen}。`);
  const path = identityStatePath(stateDir, chosen);
  try {
    const state = readIdentityState(stateDir, chosen);
    if (!state) return emptyEnrollment(`身份 ${chosen} 的状态在读取时消失：按首次上岗处理。`);
    return enrollmentFromState(state as Record<string, unknown>, chosen, path);
  } catch (cause) {
    return emptyEnrollment(`身份 ${chosen} 的状态无法读取（${describeUnknown(cause)}）：不能据此证明 enrollment owner。`);
  }
}

export interface EnrollOptions {
  /** `--identity`; falls back to FACTORY_IDENTITY, then the human-facing identity. */
  identity: string | null;
  /** Luna's selected channel resource, recorded under `session.channel`. */
  channelProvider: string | null;
  channelResource: string | null;
  /** Optional AMG transport override for testing stale receipt cleanup during enroll. */
  transport?: AmgReconcileTransport;
}

export interface AmgAgentAttachment {
  owner_id: string;
  taken_over_sessions: string[];
  migrated_subscriptions: Record<string, unknown>[];
  cancelled_subscriptions: number;
}

export interface EnrollResult {
  identity: string;
  state_path: string;
  session: Record<string, unknown>;
  enrollment: EnrollmentFacts;
  taken_over_sessions: string[];
  migrated_subscriptions: Record<string, unknown>[];
  pruned_subscriptions: Record<string, unknown>[];
  cancelled_subscriptions: number;
}

interface RoleExternalChannelSpec {
  configured: boolean;
  opted_out: boolean;
  provider: string | null;
  resource_id: string | null;
  im_binding: 'optional' | 'required' | 'none' | null;
  source: 'agent_channel' | 'agent_subscription' | 'enrollment' | 'none';
}

function roleExternalChannelSpec(
  config: FactoryConfig | Record<string, unknown> | null | undefined,
  identity: string,
  enrollment?: EnrollmentFacts | null,
): RoleExternalChannelSpec {
  const persist = isPlainObject(config) && isPlainObject(config.persist) ? config.persist : null;
  const normalizedAgents = normalizePersistentAgents(persist);
  const agent = Object.hasOwn(normalizedAgents, identity) ? normalizedAgents[identity]! : null;
  const imBinding = agent?.im_binding ?? null;

  if (pinnedBotMode(isPlainObject(config) ? (config as FactoryConfig) : null) === 'assistant') {
    return { configured: false, opted_out: false, provider: null, resource_id: null, im_binding: imBinding, source: 'none' };
  }
  if (agent?.channel === 'none' || imBinding === 'none') {
    return { configured: false, opted_out: true, provider: null, resource_id: null, im_binding: imBinding ?? 'none', source: 'none' };
  }
  if (agent?.channel && typeof agent.channel === 'object') {
    const provider = agent.channel.provider ?? 'lark';
    const matchingSub = agent.subscriptions.find((sub) => sub.app === provider && sub.resource_id);
    return {
      configured: true,
      opted_out: false,
      provider,
      resource_id: agent.channel.resource_id ?? matchingSub?.resource_id ?? null,
      im_binding: imBinding ?? 'optional',
      source: 'agent_channel',
    };
  }
  const externalSub = agent?.subscriptions.find((sub) => sub.app !== 'inbox');
  if (externalSub) {
    return {
      configured: true,
      opted_out: false,
      provider: externalSub.app,
      resource_id: externalSub.resource_id ?? null,
      im_binding: imBinding ?? 'optional',
      source: 'agent_subscription',
    };
  }
  if (enrollment && (enrollment.channel.provider !== null || enrollment.channel.resource_id !== null)) {
    return {
      configured: true,
      opted_out: false,
      provider: enrollment.channel.provider ?? 'lark',
      resource_id: enrollment.channel.resource_id,
      im_binding: imBinding ?? 'optional',
      source: 'enrollment',
    };
  }
  return { configured: false, opted_out: false, provider: null, resource_id: null, im_binding: imBinding, source: 'none' };
}

async function configuredEnrollment(
  root: string,
  identity: string,
): Promise<{ agentName: string | null; channelProvider: string | null; resourceId: string | null; botMode: string | null; optedOut: boolean }> {
  const path = configPathFor(root);
  const config = existsSync(path) ? objOrEmpty(await loadMergedConfigRaw(root)) : {};
  const persist = objOrEmpty(config.persist);
  const agents = persist.agents;
  const issues = persistentAgentIssues(agents);
  if (issues.length > 0) {
    throw new CliError('invalid_config', renderIssues(issues), { exitCode: EXIT.usage });
  }
  const mapping = objOrEmpty(agents);
  const agentName = Object.hasOwn(mapping, identity) ? persistentAgentName(mapping[identity]) : null;
  const amg = objOrEmpty(objOrEmpty(config.integrations).amg);
  const botMode = firstString(persist.bot_mode);
  if (botMode === 'assistant' || botMode === 'native-bot') {
    return { agentName, channelProvider: null, resourceId: null, botMode, optedOut: false };
  }
  const roleChannel = roleExternalChannelSpec(config, identity);
  if (roleChannel.opted_out) {
    return { agentName, channelProvider: null, resourceId: null, botMode, optedOut: true };
  }
  const amgChannelBound = objOrEmpty(config.bind).channel === 'amg'
    && (amg.channel_mode === undefined || amg.channel_mode === 'bot_channel');
  if (agentName !== null && roleChannel.configured) {
    const provider = roleChannel.provider ?? 'lark';
    const fallbackAmgRes = amgChannelBound && provider === 'lark' ? firstString(amg.resource_id)?.trim() ?? null : null;
    return {
      agentName,
      channelProvider: provider,
      resourceId: roleChannel.resource_id ?? fallbackAmgRes,
      botMode,
      optedOut: false,
    };
  }
  const resourceId = agentName !== null && identity === DEFAULT_HUMAN_IDENTITY && amgChannelBound
    ? firstString(amg.resource_id)?.trim() ?? null
    : null;
  return {
    agentName,
    channelProvider: resourceId !== null ? 'lark' : null,
    resourceId,
    botMode,
    optedOut: false,
  };
}

async function attachAmgAgent(sessionId: string, agentName: string, env: HostEnv): Promise<AmgAgentAttachment> {
  try {
    const url = new URL(`/api/v1/sessions/${encodeURIComponent(sessionId)}/agent`, amgGatewayUrl(env));
    const response = await fetch(url, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent_id: agentName }),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      let detail = `HTTP ${response.status}`;
      try {
        const text = (await response.text()).trim();
        if (text !== '') {
          try {
            const parsed = JSON.parse(text) as { error?: unknown };
            if (typeof parsed.error === 'string' && parsed.error.trim() !== '') detail += `: ${parsed.error.trim()}`;
            else detail += `: ${text}`;
          } catch {
            detail += `: ${text}`;
          }
        }
      } catch {
        // Keep HTTP status detail if reading the error body fails.
      }
      throw new Error(detail);
    }
    const session = objOrEmpty(await response.json());
    const ownerId = firstString(session.owner_id);
    if (session.id !== sessionId || ownerId === null) throw new Error('AMG 响应缺少当前会话或有效 owner');
    const takenOverSessions = Array.isArray(session.taken_over_sessions)
      ? session.taken_over_sessions.filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '')
      : [];
    const migratedSubscriptions = Array.isArray(session.migrated_subscriptions)
      ? session.migrated_subscriptions.filter(isPlainObject)
      : [];
    const cancelledSubscriptions = typeof session.cancelled_subscriptions === 'number' && Number.isFinite(session.cancelled_subscriptions)
      ? session.cancelled_subscriptions
      : 0;
    return {
      owner_id: ownerId,
      taken_over_sessions: takenOverSessions,
      migrated_subscriptions: migratedSubscriptions,
      cancelled_subscriptions: cancelledSubscriptions,
    };
  } catch (cause) {
    throw new CliError('amg_agent_attachment_failed', `AMG 无法确认 ${agentName} 已接到当前会话（${describeUnknown(cause)}）。`, {
      exitCode: EXIT.error,
    });
  }
}

async function configuredRoleChannel(
  root: string,
  env: HostEnv,
  ownerId: string,
  provider: string,
  resourceId: string,
) {
  const { channels } = await probeAmgChannels(root, env);
  const bound = channels.some((channel) =>
    channel.app_id === provider && Array.isArray(channel.resources) && channel.resources.some((resource) =>
      isPlainObject(resource) && resource.resource_id === resourceId && resource.bound === true && resource.owner_id === ownerId));
  return bound ? { provider, resource_id: resourceId } : null;
}

/**
 * The only producer of the enrollment record `readEnrollment` reads. It writes
 * the verified owner and the optional chosen channel into `session`, merging
 * them over whatever that block already holds; `cursor`, `payload` and `asset`
 * stay untouched, so an enrollment never rewinds a running identity. Any
 * persistent role may optionally bind an external IM channel unless
 * `persist.bot_mode` is `assistant` (where external human IM is delegated to
 * the host harness and AMG stays strictly internal A2A/Inbox).
 */
export async function enrollIdentity(root: string, options: EnrollOptions, env: HostEnv): Promise<EnrollResult> {
  const stateDir = join(resolve(root), '.factory-state');
  const explicitIdentity = (options.identity ?? '').trim();
  const identity = explicitIdentity !== ''
    ? explicitIdentity
    : ((env[IDENTITY_ENV] ?? '').trim() || DEFAULT_HUMAN_IDENTITY);
  if (!SAFE_IDENTITY_ID.test(identity)) {
    throw new CliError('invalid_identity', `identity 必须匹配 ${SAFE_IDENTITY_ID.source}：${JSON.stringify(identity)}`, {
      exitCode: EXIT.usage,
    });
  }
  const channelProvider = (options.channelProvider ?? '').trim();
  const channelResource = (options.channelResource ?? '').trim();
  const { agentName, channelProvider: configuredProvider, resourceId, botMode, optedOut } = await configuredEnrollment(root, identity);
  const { facts, detail } = await probeAmgSessionFacts(root, env);
  const currentOwner = facts?.owner_id;
  const expectedSessionId = resolveAmgSessionId(env);
  if (!currentOwner || facts?.id !== expectedSessionId || facts.status !== 'active' || !facts.endpoint_online) {
    throw new CliError('amg_enrollment_session_unavailable', detail ?? '登记需要当前在线的 AMG 会话。', { exitCode: EXIT.error });
  }
  const previous = readIdentityState(stateDir, identity) ?? {};
  const previousSession = objOrEmpty(previous.session);
  const previousOwner = firstString(previousSession.owner_id);
  if (agentName === null && previousOwner !== null && previousOwner !== currentOwner) {
    throw new CliError('amg_enrollment_owner_mismatch', `当前 AMG 会话与 ${identity} 已登记的 owner 不同。`, { exitCode: EXIT.error });
  }
  const attachment: AmgAgentAttachment = agentName === null || currentOwner === agentName
    ? {
      owner_id: currentOwner,
      taken_over_sessions: [],
      migrated_subscriptions: [],
      cancelled_subscriptions: 0,
    }
    : await attachAmgAgent(facts.id, agentName, env);
  const ownerId = attachment.owner_id;
  const session: Record<string, unknown> = { ...previousSession, owner_id: ownerId };
  delete session.session_id;
  if (botMode === 'assistant' || optedOut) {
    // Assistant mode delegates external human IM to the third-party host harness
    // (e.g. hermes / openclaw / grokbot), and im_binding: none / channel: none
    // explicitly opts this role out of external IM binding.
    delete session.channel;
  } else if (channelProvider !== '' || channelResource !== '') {
    // Record only what was actually chosen; re-enrolling the same provider
    // keeps the resource already on disk unless a new one is given.
    session.channel = {
      ...objOrEmpty(previousSession.channel),
      ...(channelProvider !== '' ? { provider: channelProvider } : {}),
      ...(channelResource !== '' ? { resource_id: channelResource } : {}),
    };
  } else if (resourceId !== null) {
    const channel = await configuredRoleChannel(root, env, ownerId, configuredProvider ?? 'lark', resourceId);
    if (channel !== null) session.channel = channel;
  }
  // Prune stale completed `task.rcpt.tsk*` subscriptions migrated from prior
  // sessions so dead task receipts do not accumulate across handoffs.
  let migratedSubscriptions = attachment.migrated_subscriptions;
  const prunedSubscriptions: Record<string, unknown>[] = [];
  let cancelledSubscriptions = attachment.cancelled_subscriptions;
  if (migratedSubscriptions.some((sub) => extractTaskReceiptId(sub) !== null)) {
    const enrollTransport = options.transport ?? createHttpAmgTransport(amgGatewayUrl(env), facts.id);
    const activeTasksRes = await fetchLiveAmgTasks(enrollTransport);
    const activeTaskIds = activeTasksRes.available
      ? new Set(activeTasksRes.tasks.map((task) => task.task_id))
      : null;
    const kept: Record<string, unknown>[] = [];
    for (const sub of migratedSubscriptions) {
      if (!isStaleTaskReceiptSub(sub, activeTaskIds)) {
        kept.push(sub);
        continue;
      }
      const subId = firstString(sub.id);
      const taskId = extractTaskReceiptId(sub);
      let unsubscribed = false;
      if (subId !== null) {
        const unsubRes = await enrollTransport.callTool('amg_unsubscribe', { id: subId });
        unsubscribed = unsubRes.ok;
      }
      if (unsubscribed) cancelledSubscriptions += 1;
      prunedSubscriptions.push({
        subscription_id: subId,
        task_id: taskId,
        channel: firstString(sub.channel),
        unsubscribed,
        reason: 'stale_task_receipt',
      });
    }
    migratedSubscriptions = kept;
  }

  // `writeIdentityState` replaces `session` wholesale but merges `cursor` and
  // `payload` one level, so passing the merged block is the whole update.
  writeIdentityState(stateDir, identity, { session });
  const enrollment = await readEnrollment(root, { ...env, [IDENTITY_ENV]: identity });
  return {
    identity,
    state_path: identityStatePath(stateDir, identity),
    session,
    enrollment,
    taken_over_sessions: attachment.taken_over_sessions,
    migrated_subscriptions: migratedSubscriptions,
    pruned_subscriptions: prunedSubscriptions,
    cancelled_subscriptions: cancelledSubscriptions,
  };
}

export interface OwnerChannelFacts {
  /**
   * - `amg_owner_bound`: AMG records a bound resource of this provider whose
   *   owner is exactly the recorded enrollment owner.
   * - `bound_other_owner` / `bound_without_owner`: bound, but not to that owner.
   * - `no_bound_resource`: the provider has no bound resource at all.
   * - `unverified`: AMG could not be probed, so the fact stays unknown.
   * - `not_enrolled`: no enrollment owner is recorded, so ownership cannot be shown.
   */
  state: 'amg_owner_bound' | 'bound_other_owner' | 'bound_without_owner' | 'no_bound_resource' | 'unverified' | 'not_enrolled';
  app_id: string | null;
  resource_id: string | null;
  owner_id: string | null;
  bound_owner_ids: string[];
  detail: string | null;
}

function isProviderEntry(channel: Record<string, unknown>, provider: string): boolean {
  return [channel.app_id, channel.provider, channel.app, channel.name].some(
    (value) => typeof value === 'string' && value === provider,
  );
}

function firstString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/**
 * Owner-scoped evidence for a project's `bind.channel` provider. A project
 * adapter manifest trait is never evidence: only AMG can say whether a resource
 * of that provider is bound to the recorded enrollment owner. When AMG cannot
 * be probed the answer is `unverified`, never an assumption.
 */
function ownerChannelFacts(
  provider: string,
  probe: { gateway: 'ok' | 'not_run' | 'failed'; detail: string | null; channels: Record<string, unknown>[] },
  enrollment: EnrollmentFacts,
): OwnerChannelFacts {
  const none: OwnerChannelFacts = {
    state: 'no_bound_resource',
    app_id: null,
    resource_id: null,
    owner_id: null,
    bound_owner_ids: [],
    detail: null,
  };
  if (probe.gateway !== 'ok') {
    return {
      ...none,
      state: 'unverified',
      detail: probe.detail ?? `AMG 探测不可用：无法核实 ${provider} 是否存在 owner 作用域的绑定，这条事实未核实。`,
    };
  }
  const bound: { app_id: string | null; resource: Record<string, unknown> }[] = [];
  for (const channel of probe.channels) {
    if (!isProviderEntry(channel, provider)) continue;
    for (const raw of Array.isArray(channel.resources) ? channel.resources : []) {
      if (!isPlainObject(raw) || raw.bound !== true) continue;
      bound.push({ app_id: firstString(channel.app_id), resource: raw });
    }
  }
  if (bound.length === 0) {
    return {
      ...none,
      detail: `AMG 没有记录 ${provider} 的 bound 资源：provider 自己的声明不等于已授权的人机通道。`,
    };
  }
  const appID = bound[0]?.app_id ?? null;
  const resourceID = firstString(bound[0]?.resource.resource_id);
  const ownerIDs = [...new Set(bound.map((entry) => firstString(entry.resource.owner_id)).filter((id): id is string => id !== null))];
  if (ownerIDs.length === 0) {
    return {
      ...none,
      state: 'bound_without_owner',
      app_id: appID,
      resource_id: resourceID,
      detail: `AMG 记录了 ${provider} 的 bound 资源，但没有记录它属于哪个 owner：不能证明是当前 enrollment owner 的通道。`,
    };
  }
  const ownerID = enrollment.phase === 'resume' ? enrollment.owner_id : null;
  if (ownerID === null) {
    return {
      ...none,
      state: 'not_enrolled',
      app_id: appID,
      resource_id: resourceID,
      bound_owner_ids: ownerIDs,
      detail: `AMG 记录了 ${provider} 的 bound 资源（owner: ${ownerIDs.join(', ')}），但本地没有 enrollment owner 记录：无法证明这条通道属于当前 owner。`,
    };
  }
  const match = bound.find((entry) => firstString(entry.resource.owner_id) === ownerID);
  if (match) {
    return {
      state: 'amg_owner_bound',
      app_id: match.app_id ?? appID,
      resource_id: firstString(match.resource.resource_id) ?? resourceID,
      owner_id: ownerID,
      bound_owner_ids: [ownerID],
      detail: null,
    };
  }
  return {
    ...none,
    state: 'bound_other_owner',
    app_id: appID,
    resource_id: resourceID,
    owner_id: ownerID,
    bound_owner_ids: ownerIDs,
    detail: `AMG 记录的 bound 资源属于其他 owner（${ownerIDs.join(', ')}），不是这里记录的 enrollment owner ${ownerID}。`,
  };
}

export interface HumanChannelFacts {
  /**
   * Host-supplied evidence only: the running harness's own declaration. A
   * project adapter's manifest traits never appear here.
   */
  native: {
    available: boolean;
    declared_by: string | null;
    trait: string;
    source: 'host_integration' | 'host_capabilities' | 'none';
    evidence: 'host_supplied';
    /**
     * `unknown_integration` when FACTORY_HOST_INTEGRATION names an integration
     * with no real manifest. The declaration is then invalid, not absent: the
     * other facts stay readable and the caller sees why `available` is false.
     */
    config_error: 'unknown_integration' | null;
    detail: string | null;
  };
  /**
   * Project-side facts: what this project binds, what its adapter merely
   * declares, and what AMG can prove about the owner of that channel.
   */
  configured: {
    provider: string | null;
    kind: 'amg_owner_bound' | 'declared_only' | 'notification_adapter' | null;
    /** The adapter manifest declares `capabilities.host: [human_channel]` — a declaration only. */
    declared_trait: boolean;
    declared_traits: string[];
    owner: OwnerChannelFacts | null;
  };
  enrollment: { phase: 'not_enrolled' | 'resume'; identity: string | null; owner_id: string | null };
  /** How to discover bot_channel providers without hardcoding a vendor. */
  amg: { discovery_tool: string; binds_or_installs: false; requires_confirmation: true; gateway: 'ok' | 'not_run' | 'failed' };
  recommendation: 'keep_native' | 'keep_configured' | 'bind_amg_bot_channel' | 'project_group' | 'assistant_host';
  reason: string;
}

type HostEnv = Record<string, string | undefined>;

/**
 * Read what the *current conversational harness* declares about itself. This is
 * deliberately independent of `bind.runtime`: the same checkout inspected from a
 * native-chat host and from a plain OMP terminal must not get the same answer.
 * Evidence is the host's explicit declaration — the named integration's
 * `capabilities.host` traits or its inline trait list — never the project's
 * bound execution runtime. `factory-cli onboarding host-declare` is the
 * documented producer of that declaration; a shell profile may set the same
 * variable by hand, and both paths go through this one reader.
 */
function harnessChannelFacts(load: ManifestLoad, env: HostEnv): HumanChannelFacts['native'] {
  const integration = (env[HOST_INTEGRATION_ENV] ?? '').trim();
  if (integration) {
    const manifest = load.manifests.get(integration);
    if (!manifest) {
      // Same code the producer refuses with: a declaration that names no real
      // manifest is a config error, never evidence of "no native channel".
      const available = [...load.manifests.keys()].sort().join(', ') || '（无）';
      return {
        available: false,
        declared_by: integration,
        trait: NATIVE_USER_CHANNEL,
        source: 'host_integration',
        evidence: 'host_supplied',
        config_error: 'unknown_integration',
        detail: `${HOST_INTEGRATION_ENV}=${integration}，但找不到这个 integration 的真实 manifest（可用: ${available}）：宿主声明无效，不能当作「没有原生通道」。`,
      };
    }
    const available = (manifest.capabilities?.host ?? []).includes(NATIVE_USER_CHANNEL);
    return {
      available,
      declared_by: integration,
      trait: NATIVE_USER_CHANNEL,
      source: 'host_integration',
      evidence: 'host_supplied',
      config_error: null,
      detail: null,
    };
  }
  const declared = (env[HOST_CAPABILITIES_ENV] ?? '')
    .split(',')
    .map((trait) => trait.trim())
    .filter((trait) => trait.length > 0);
  if (declared.length > 0) {
    const available = declared.includes(NATIVE_USER_CHANNEL);
    return {
      available,
      declared_by: available ? HOST_CAPABILITIES_ENV : null,
      trait: NATIVE_USER_CHANNEL,
      source: 'host_capabilities',
      evidence: 'host_supplied',
      config_error: null,
      detail: null,
    };
  }
  return {
    available: false,
    declared_by: null,
    trait: NATIVE_USER_CHANNEL,
    source: 'none',
    evidence: 'host_supplied',
    config_error: null,
    detail: null,
  };
}

/**
 * Choose the human channel by what the host can actually do. A host-native
 * channel is kept. An existing channel binding is kept only when AMG proves a
 * resource of that provider is bound to the recorded enrollment owner: a
 * project adapter's `capabilities.host: [human_channel]` is a declaration, not
 * host or channel evidence, and never selects `keep_configured` on its own.
 * Discovery stays with `amg_channels`, which reports provider support, owner
 * binding and verified two-way exchange separately. Inspect never binds,
 * installs or messages.
 */
async function humanChannelFacts(
  root: string,
  load: ManifestLoad,
  bound: BoundSlot[],
  env: HostEnv,
  enrollment: EnrollmentFacts,
  config: FactoryConfig | null = null,
): Promise<HumanChannelFacts> {
  const native = harnessChannelFacts(load, env);
  const chosenIdentity = (env[IDENTITY_ENV] ?? '').trim() || DEFAULT_HUMAN_IDENTITY;
  const botMode = pinnedBotMode(config);
  const configuredProvider = bound.find((slot) => slot.capability === 'channel')?.provider ?? null;
  const declaredTraits = configuredProvider ? load.manifests.get(configuredProvider)?.capabilities?.host ?? [] : [];
  const declaredTrait = declaredTraits.includes(NATIVE_USER_CHANNEL);

  if (botMode === 'assistant') {
    const base: Omit<HumanChannelFacts, 'recommendation' | 'reason'> = {
      native,
      configured: { provider: null, kind: null, declared_trait: false, declared_traits: [], owner: null },
      enrollment: {
        phase: enrollment.phase,
        identity: enrollment.identity,
        owner_id: enrollment.owner_id,
      },
      amg: { discovery_tool: 'amg_channels', binds_or_installs: false, requires_confirmation: true, gateway: 'not_run' },
    };
    return {
      ...base,
      recommendation: 'assistant_host',
      reason: 'persist.bot_mode=assistant：由外部宿主（如 hermes / openclaw / grokbot）自带人机 IM 通道；不配置、不要求、也不探测外部人机通道，AMG 仅用于内部 A2A / Inbox 协作。',
    };
  }

  const roleChannel = roleExternalChannelSpec(config, chosenIdentity, enrollment);
  const roleUsesExternalChannel = !roleChannel.opted_out && (
    chosenIdentity === DEFAULT_HUMAN_IDENTITY
    || roleChannel.configured
    || roleChannel.im_binding === 'required'
  );
  const effectiveProvider = !roleUsesExternalChannel
    ? null
    : chosenIdentity === DEFAULT_HUMAN_IDENTITY
      ? configuredProvider
      : (roleChannel.provider ?? (roleChannel.im_binding === 'required' ? configuredProvider : null));

  const probe = roleUsesExternalChannel && effectiveProvider
    ? await probeAmgChannels(root, env)
    : { gateway: 'not_run' as const, detail: null, channels: [] };
  const owner = roleUsesExternalChannel && effectiveProvider
    ? ownerChannelFacts(effectiveProvider, probe, enrollment)
    : null;
  const kind: HumanChannelFacts['configured']['kind'] = effectiveProvider === null
    ? null
    : owner?.state === 'amg_owner_bound'
      ? 'amg_owner_bound'
      : declaredTrait
        ? 'declared_only'
        : 'notification_adapter';
  const base: Omit<HumanChannelFacts, 'recommendation' | 'reason'> = {
    native,
    configured: { provider: effectiveProvider, kind, declared_trait: declaredTrait, declared_traits: declaredTraits, owner },
    enrollment: {
      phase: enrollment.phase,
      identity: enrollment.identity,
      owner_id: enrollment.owner_id,
    },
    amg: { discovery_tool: 'amg_channels', binds_or_installs: false, requires_confirmation: true, gateway: probe.gateway },
  };
  if (!roleUsesExternalChannel) {
    return {
      ...base,
      recommendation: 'project_group',
      reason: `角色 ${chosenIdentity} 未配置外部人机通道：默认仅使用内部 AMG（A2A / Inbox / 项目持久讨论组）协作；如需独立对接外部 IM，可在 persist.agents.${chosenIdentity}.channel 或 subscriptions 按需配置（im_binding: optional）。`,
    };
  }
  if (native.available) {
    return {
      ...base,
      recommendation: 'keep_native',
      reason: `当前宿主（${native.declared_by ?? 'self'}）声明了 ${NATIVE_USER_CHANNEL}：沿用宿主原生用户通道，不另绑 IM。`,
    };
  }
  if (kind === 'amg_owner_bound' && owner?.state === 'amg_owner_bound') {
    return {
      ...base,
      recommendation: 'keep_configured',
      reason: `通道 ${effectiveProvider} 经 AMG 核实为 owner ${owner.owner_id} 的 bound 资源${owner.resource_id ? `（${owner.resource_id}）` : ''}：沿用该绑定，不重复接人机通道。`,
    };
  }
  const hostProblem = native.config_error === null ? '' : `${native.detail ?? ''} `;
  const discovery = '默认建议用 amg_channels 发现 bot_channel 提供方，经用户确认后才绑定或安装；跳过不阻断与 executor 的 AMG 通信。';
  let reason: string;
  if (effectiveProvider === null) {
    reason = `${hostProblem}当前宿主没有持久人机通道：${discovery}`;
  } else if (kind === 'declared_only') {
    const blocker = owner?.state === 'unverified'
      ? `AMG 探测不可用（${owner.detail ?? '本机 PATH 未找到 amg'}），这条绑定未核实。`
      : `AMG 未记录该 provider 到当前 enrollment owner 的 bound 资源（${owner?.state ?? 'unknown'}${owner?.detail ? `：${owner.detail}` : ''}）。`;
    reason = `${hostProblem}项目绑定的 channel: ${effectiveProvider} 只在项目侧声明 capabilities.host: [${NATIVE_USER_CHANNEL}]，这是声明，不是宿主或通道证据；${blocker}${discovery}`;
  } else {
    reason = `${hostProblem}项目绑定的 channel: ${effectiveProvider} 是单向通知适配器，不是持久人机通道；${owner?.detail ?? ''}${discovery}`;
  }
  return { ...base, recommendation: 'bind_amg_bot_channel', reason };
}

function handoffPreference(config: FactoryConfig | null): { default: 'direct' | 'coordinator'; service_overrides: Record<string, 'direct' | 'coordinator'> } {
  const defaultPolicy = config?.handoff_policy?.default === 'coordinator' ? 'coordinator' : 'direct';
  const overrides: Record<string, 'direct' | 'coordinator'> = {};
  if (isPlainObject(config?.services)) {
    for (const [name, service] of Object.entries(config.services)) {
      if (!isPlainObject(service) || !isPlainObject(service.run)) continue;
      const policy = service.run.handoff_policy;
      if (policy === 'direct' || policy === 'coordinator') overrides[name] = policy;
    }
  }
  return { default: defaultPolicy, service_overrides: overrides };
}

interface NativeWorkflowFacts {
  roots: { layer: string; path: string; exists: boolean }[];
  effective: string[];
  count: number;
  errors: string[];
}

/**
 * What the three native layers currently hold. Missing layers are facts, not
 * failures; a file that does not parse is reported so setup can fix it before
 * a service references it.
 */
function nativeWorkflowFacts(project: string): NativeWorkflowFacts {
  const roots = workflowRoots(project);
  const summaries = listWorkflows(project, { roots });
  return {
    roots: (['builtin', 'global', 'project'] as const).map((layer) => ({
      layer,
      path: roots[layer],
      exists: existsSync(roots[layer]),
    })),
    effective: summaries.map((summary) => summary.id),
    count: summaries.length,
    errors: summaries.filter((summary) => summary.error !== undefined).map((summary) => `${summary.id}: ${summary.error}`),
  };
}

export interface HostDeclaration {
  /** This host named an integration whose real manifest holds its traits. */
  declared: boolean;
  integration: string | null;
  trait: string;
  /** Every `capabilities.host` trait the named integration's manifest declares. */
  traits: string[];
  human_channel: boolean;
  source: 'manifest' | 'none';
  /** The environment this declaration exports for the host's own process tree. */
  env: Record<string, string>;
  /** `--export` output: shell assignments a host wrapper can `eval`. */
  export_lines: string[];
  config_error: string | null;
  detail: string;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * The documented producer of the host declaration. A native host runs this
 * from its own startup path and exports what it returns, so
 * `FACTORY_HOST_INTEGRATION` names an integration whose *real* manifest
 * declares the traits — never a hand-written env literal. Read-only: it reads
 * manifests and prints, and it writes nothing.
 */
export async function declareHostCapabilities(root: string, integration: string | null): Promise<HostDeclaration> {
  const name = (integration ?? '').trim();
  const base: HostDeclaration = {
    declared: false,
    integration: null,
    trait: NATIVE_USER_CHANNEL,
    traits: [],
    human_channel: false,
    source: 'none',
    env: {},
    export_lines: ['# 没有宿主声明：FACTORY_HOST_INTEGRATION 不设置（等价于普通终端）'],
    config_error: null,
    detail: '',
  };
  if (name === '') {
    return {
      ...base,
      detail: '未指名宿主集成：这条路径没有宿主声明，等价于普通终端；inspect 应给出 bind_amg_bot_channel 建议。',
    };
  }
  const path = configPathFor(root);
  let parsed: FactoryConfig | null = null;
  let configError: string | null = null;
  if (existsSync(path)) {
    try {
      const raw = await parseYamlFile(path);
      parsed = isPlainObject(raw) ? (raw as FactoryConfig) : null;
      if (parsed === null) configError = `${CONFIG_RELATIVE} 不是映射：只读取内置 integrations/`;
    } catch (cause) {
      configError = `${CONFIG_RELATIVE} 无法解析（${describeUnknown(cause)}）：只读取内置 integrations/`;
    }
  }
  const load = await loadManifests(root, parsed);
  const manifest = load.manifests.get(name);
  if (!manifest) {
    const available = [...load.manifests.keys()].sort().join(', ') || '（无）';
    throw new CliError('unknown_integration', `找不到 integration '${name}'：宿主声明只能来自真实 manifest（可用: ${available}）`, {
      exitCode: EXIT.usage,
    });
  }
  const traits = manifest.capabilities?.host ?? [];
  return {
    ...base,
    declared: true,
    integration: name,
    traits,
    human_channel: traits.includes(NATIVE_USER_CHANNEL),
    source: 'manifest',
    env: { [HOST_INTEGRATION_ENV]: name },
    export_lines: [`export ${HOST_INTEGRATION_ENV}=${shellQuote(name)}`],
    config_error: configError,
    detail: traits.length > 0
      ? `宿主集成 ${name} 的 capabilities.host: ${traits.join(', ')}`
      : `宿主集成 ${name} 没有声明任何 capabilities.host trait`,
  };
}

export interface InspectResult {
  data: Record<string, unknown>;
  lines: string[];
}

const EXISTING_PROJECT_FILES = [
  'package.json',
  'Cargo.toml',
  'go.mod',
  'pyproject.toml',
  'setup.py',
  'pom.xml',
  'build.gradle',
  'Gemfile',
  'Makefile',
  'CMakeLists.txt',
  'tsconfig.json',
  'bunfig.toml',
] as const;

const EXISTING_PROJECT_DIRS = [
  'src',
  'app',
  'cmd',
  'lib',
  'packages',
  'services',
  'skills',
  'tests',
] as const;

interface MaintainSkillsFacts {
  verify_skills: string[];
  operate_skills: string[];
  formal_verify_skills: string[];
  has_verify: boolean;
  has_operate: boolean;
}

interface ProjectKindFacts {
  project_kind: 'existing' | 'new';
  maintain_skills: MaintainSkillsFacts;
}

function readMaintainSkills(root: string): MaintainSkillsFacts {
  const skillsRoot = join(root, '.agents', 'skills');
  const verify_skills: string[] = [];
  const operate_skills: string[] = [];
  const formal_verify_skills: string[] = [];
  if (existsSync(skillsRoot)) {
    try {
      for (const entry of readdirSync(skillsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (entry.name.startsWith('verify-')) verify_skills.push(entry.name);
        else if (entry.name.startsWith('operate-')) operate_skills.push(entry.name);
        else if (entry.name.startsWith('formal-verify-')) formal_verify_skills.push(entry.name);
      }
    } catch {
      // keep empty arrays if unreadable
    }
  }
  verify_skills.sort();
  operate_skills.sort();
  formal_verify_skills.sort();
  return {
    verify_skills,
    operate_skills,
    formal_verify_skills,
    has_verify: verify_skills.length > 0,
    has_operate: operate_skills.length > 0,
  };
}

async function detectProjectFacts(root: string, isGit: boolean): Promise<ProjectKindFacts> {
  let commitCount = 0;
  if (isGit) {
    const countRaw = await git(root, ['rev-list', '--count', 'HEAD']);
    if (countRaw !== null) {
      const parsed = Number.parseInt(countRaw, 10);
      if (Number.isFinite(parsed)) commitCount = parsed;
    }
  }
  const hasMarkerFile = EXISTING_PROJECT_FILES.some((name) => existsSync(join(root, name)));
  const hasMarkerDir = EXISTING_PROJECT_DIRS.some((name) => existsSync(join(root, name)));
  return {
    project_kind: commitCount >= 2 || hasMarkerFile || hasMarkerDir ? 'existing' : 'new',
    maintain_skills: readMaintainSkills(root),
  };
}

function escapeTableCell(value: string): string {
  return value.replace(/\|/g, '\\|');
}

function describeModuleRow(row: OnboardingRow, modelPolicy?: ModelPolicyRecommendation): string {
  if (!row.supported) return '仅观察到工具存在，当前无 adapter';
  if (row.provider === 'github') return row.scope ? `关联 ${row.scope}` : '关联 GitHub 仓库与主干';
  if (row.provider === 'linear') return row.scope ? `绑定团队 ${row.scope} 并映射任务状态` : '绑定团队并映射任务状态';
  if (row.provider === 'agy') {
    if (modelPolicy?.subscription_profile === 'agy') {
      return 'Antigravity 订阅主选：4 档主执行（swarm/plain），与 omp 额度独立';
    }
    if (row.recommended) return '受管底座首选 Harness，支持 plain / swarm / teamwork';
    return '可选 Harness，支持 plain / swarm / teamwork（当前订阅未以 agy 为主）';
  }
  if (row.provider === 'omp') {
    if (modelPolicy?.subscription_profile === 'agy') {
      return '与 agy 搭配（额度独立）：承担伴随分流、备用及跨家族子代理（plain）';
    }
    if (modelPolicy?.subscription_profile === 'claude') {
      return '与 claude-code 搭配：承担其他模型路由与跨家族子代理（plain）';
    }
    return 'Codex / 三方模型唯一推荐：全 4 档通用 Harness（不限制三方，支持 plain）';
  }
  if (row.provider === 'codex') return '可选扩展 CLI（Codex 不限制三方 harness，推荐直接走 omp）';
  if (row.provider === 'claude-code') {
    if (modelPolicy?.subscription_profile === 'claude') {
      return 'Claude 订阅主选：官方 CLI 承担全 4 档，与 omp 搭配使用';
    }
    return '可选扩展 Harness（仅 Claude 订阅时推荐与 omp 搭配）';
  }
  if (row.provider === 'hermes') return '可分离持久宿主（如独立运行 luna），支持 plain 模式';
  if (row.provider === 'tern') return '受管终端与多机任务隔离承载';
  if (row.provider === 'tmux') return '标准终端复用承载（macOS / Linux 开箱即用，支持交互会话与人工接手）';
  if (row.provider === 'freestyle') return '可选远端沙箱计算资源';
  if (row.provider === 'amg') return '主通道 bot_channel（lark_reply）与项目讨论组';
  if (row.provider === '1password') return row.scope ? `op:// 引用注入（${row.scope}），不落盘明文` : '使用 op:// 引用注入环境变量，不落盘明文';
  if (row.provider === 'dotenv') return row.scope ? `本地 ${row.scope} 存放密钥，自动加入 .gitignore` : '本地 .env 存放密钥，自动加入 .gitignore';
  return row.scope ?? '-';
}

function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const isWide =
      (code >= 0x1100 && code <= 0x115f)
      || (code >= 0x2e80 && code <= 0x9fff)
      || (code >= 0xac00 && code <= 0xd7af)
      || (code >= 0xf900 && code <= 0xfaff)
      || (code >= 0xfe10 && code <= 0xfe1f)
      || (code >= 0xfe30 && code <= 0xfe6f)
      || (code >= 0xff00 && code <= 0xff60)
      || (code >= 0xffe0 && code <= 0xffe6)
      || code >= 0x20000;
    width += isWide ? 2 : 1;
  }
  return width;
}

function padDisplayEnd(text: string, targetWidth: number): string {
  const gap = Math.max(0, targetWidth - displayWidth(text));
  return `${text}${' '.repeat(gap)}`;
}

function formatModulesTable(
  categories: { id: string; title: string; integrations: OnboardingRow[] }[],
  modelPolicy?: ModelPolicyRecommendation,
): string {
  const headers = ['模块', '集成', '状态', '建议', '说明'];
  const rawRows: string[][] = [];
  for (const category of categories) {
    for (const row of category.integrations) {
      const status = !row.supported
        ? '已检测到'
        : row.provider === 'dotenv'
          ? '可用'
          : row.detected
            ? '已检测到'
            : '未检测到';
      const advice = row.selected
        ? '已选'
        : !row.supported
          ? '尚未支持'
          : row.recommended
            ? '**推荐**'
            : !row.detected
              ? (row.capability === 'compute' ? '暂不选用' : '未检测到')
              : '可选';
      rawRows.push([
        escapeTableCell(category.title),
        escapeTableCell(row.name),
        escapeTableCell(status),
        escapeTableCell(advice),
        escapeTableCell(describeModuleRow(row, modelPolicy)),
      ]);
    }
  }
  const widths = headers.map((h, i) => Math.max(displayWidth(h), ...rawRows.map((r) => displayWidth(r[i]!))));
  const formatLine = (cells: string[]): string =>
    `| ${cells.map((cell, i) => padDisplayEnd(cell, widths[i]!)).join(' | ')} |`;
  return [
    formatLine(headers),
    `| ${widths.map((w) => '-'.repeat(Math.max(3, w))).join(' | ')} |`,
    ...rawRows.map(formatLine),
  ].join('\n');
}

function serverResourcesFacts(
  root: string,
  config: FactoryConfig | null,
  recommendedPolicy: ModelPolicyRecommendation,
) {
  const deployment = isPlainObject(config?.deployment) ? config.deployment : {};
  const resCfg = isPlainObject(deployment.server_resources) ? deployment.server_resources : {};
  const pathOrDefault = (candidate: unknown, fallback: string): string =>
    typeof candidate === 'string' && candidate.trim().length > 0 ? candidate.trim().replace(/^\.\//, '') : fallback;
  const bundleFiles = {
    skills: existsSync(join(root, pathOrDefault(resCfg.skills, SERVER_BUNDLE_DEFAULTS.skills))),
    amg_client: existsSync(join(root, pathOrDefault(resCfg.amg_client, SERVER_BUNDLE_DEFAULTS.amg_client))),
    envctl: existsSync(join(root, pathOrDefault(resCfg.envctl, SERVER_BUNDLE_DEFAULTS.envctl))),
    bootstrap: existsSync(join(root, pathOrDefault(resCfg.bootstrap, SERVER_BUNDLE_DEFAULTS.bootstrap))),
  };
  const deploymentMode = deployment.mode === 'split-server' ? 'split-server' : 'local';
  const managedStack = Array.from(new Set<string>(['tern', ...recommendedPolicy.recommended_harnesses]));
  return {
    envctl_detected: Bun.which('envctl') !== null,
    amg_detected: Bun.which('amg') !== null,
    local_overlay_exists: existsSync(localConfigPathFor(root)),
    bundle_files_present: Object.values(bundleFiles).every(Boolean),
    bundle_files: bundleFiles,
    deployment_mode: deploymentMode,
    managed_stack: managedStack,
  };
}

/**
 * Read-only discovery for `/factory-create`. Never writes, never calls a
 * provider, and never claims readiness: `ready` is not part of this answer.
 */
export async function inspectOnboarding(project: string, env: HostEnv = process.env): Promise<InspectResult> {
  const root = resolve(project);
  const [repo, config, projectProcess, harnessProbe] = await Promise.all([
    detectRepo(root), readConfigFacts(root), discoverProjectProcess(root), probeLocalHarnesses({ probe: { env } }),
  ]);
  const projectFacts = await detectProjectFacts(root, repo.git);
  const load = await loadManifests(root, config.parsed);
  const runtime = runtimeFacts(config.parsed, load);
  const bound = boundSlots(config.parsed);
  const enrollment = await readEnrollment(root, env);
  const humanChannel = await humanChannelFacts(root, load, bound, env, enrollment, config.parsed);
  const recommendedPolicy = recommendModelPolicy(harnessProbe);
  const ctx: RowContext = {
    root,
    load,
    config: config.parsed,
    repo,
    bound,
    harnessProbe,
    modelPolicy: recommendedPolicy,
    recommendChannelProvider: humanChannel.recommendation === 'bind_amg_bot_channel' ? 'amg' : null,
  };
  const categories = buildCategories(ctx);
  const runtimeCandidates = (categories.find((category) => category.id === 'execution')?.integrations ?? [])
    .filter((row) => row.capability === 'runtime' && row.supported && load.manifests.has(row.provider))
    .map((row) => runtimeFacts(config.parsed, load, row.provider));
  const handoff = handoffPreference(config.parsed);
  const workflowFacts = nativeWorkflowFacts(root);
  const configuredPolicy = isPlainObject(config.parsed?.model_policy) ? config.parsed.model_policy : null;
  const formattedPolicyTable = formatModelPolicyTable({
    subscription_profile: recommendedPolicy.subscription_profile,
    recommended_harnesses: recommendedPolicy.recommended_harnesses,
    pairing_rationale: recommendedPolicy.pairing_rationale,
    ...(configuredPolicy ?? recommendedPolicy),
  } as Parameters<typeof formatModelPolicyTable>[0]);
  const formattedModulesTable = formatModulesTable(categories, recommendedPolicy);
  const serverResources = serverResourcesFacts(root, config.parsed, recommendedPolicy);
  const defaults = {
    name: config.parsed && typeof config.parsed.name === 'string' ? config.parsed.name : repo.name,
    base: repo.base,
    isolation: 'worktree',
    execution: boundSlots(config.parsed).some((slot) => slot.capability === 'runtime') ? 'bound runtime' : 'native',
    config_path: CONFIG_RELATIVE,
    // Workflows are native files: there is no provider to choose, only a layer to read.
    workflow: 'native',
  };

  const data = {
    project: root,
    project_kind: projectFacts.project_kind,
    maintain_skills: projectFacts.maintain_skills,
    repo,
    config: {
      exists: config.exists,
      path: config.exists ? config.path : null,
      local_overlay_exists: config.local_overlay_exists,
      valid: config.valid,
      bind: config.bind,
      services: config.services,
      errors: config.errors.map((issue) => ({ path: issue.path, message: issue.message })),
    },
    runtime_traits: runtime.traits,
    runtime_targets: runtime.targets,
    runtime_options: runtime.options,
    runtime_candidates: runtimeCandidates,
    handoff_policy: handoff,
    workflows: workflowFacts,
    project_process: projectProcess,
    bot_mode: pinnedBotMode(config.parsed),
    human_channel: humanChannel,
    model_policy: {
      subscription_profile: recommendedPolicy.subscription_profile,
      recommended_harnesses: recommendedPolicy.recommended_harnesses,
      pairing_rationale: recommendedPolicy.pairing_rationale,
      configured: configuredPolicy,
      recommended: recommendedPolicy,
      detected_harnesses: harnessProbe.harnesses,
      formatted_table: formattedPolicyTable,
    },
    formatted_modules_table: formattedModulesTable,
    server_resources: serverResources,
    defaults,
    categories,
    notes: [
      'inspect 只读：没有写任何文件，也没有调用任何 provider；配置缺失不是错误。',
      'detected 只说明本机有这个可执行文件；selected 才是当前配置已经绑定的集成。',
      '执行底座按订阅搭配推荐受管栈：Antigravity 订阅推荐 tern + agy + omp（两者额度独立）；Claude 订阅推荐 tern + claude-code + omp；Codex / 其他模型仅需 tern + omp（Codex 不限制三方 harness，不强制推荐 codex CLI）。hermes 为可分离持久角色宿主（仅在检测到或配置于 persist.agents 时列出）。',
      'runtime_traits、runtime_targets、runtime_options 只读：未绑定 runtime 时为空值，读不到 targets 或 options 时返回空数组或 null，不猜。',
      'runtime_candidates 来自已安装 runtime manifest，选择后按候选 traits 决定提问，不把未绑定候选当成已启用。',
      'workflows 是原生三层（builtin / global / project，后者覆盖前者）：内置永远可用，全局与项目层不存在即空集。',
      'handoff 优先级：本次任务显式要求 > service run.handoff_policy > 项目 handoff_policy.default > direct；service_overrides 只列显式覆盖。',
      'human_channel.native 只收当前对话宿主自己的声明：`factory-cli onboarding host-declare --integration <name> --export` 从该集成真实 manifest 产生 FACTORY_HOST_INTEGRATION，或 FACTORY_HOST_CAPABILITIES 直接列出 traits；与 bind.runtime 无关，所以同一 checkout 在原生聊天宿主与普通 OMP 终端会得到不同建议。',
      'human_channel.configured 把项目侧事实与 host 证据分开：declared_trait 只是该适配器 manifest 的声明（kind=declared_only），不构成宿主或通道证据；只有 AMG 记录该 provider 的一个 bound 资源且 owner_id 等于 identity 状态里记录的 enrollment owner 时，才会 keep_configured（kind=amg_owner_bound），否则落到 bind_amg_bot_channel。AMG 探测不可用时该事实标记为 unverified，不假设。inspect 不绑定、不安装、不发消息。',
      'enrollment owner 与所选通道资源由 `onboarding enroll` 记录（合并进身份状态的 session 块，不动 cursor/payload）；verify 的 persistent 段读回这份记录，persistent_ready 的前置事实包括它。',
    ],
  };

  const lines = [`project: ${root}`, `project_kind: ${projectFacts.project_kind}`];
  for (const category of categories) {
    lines.push('', category.title);
    if (category.integrations.length === 0) {
      lines.push('  （未检测到可用集成）');
      continue;
    }
    for (const row of category.integrations) {
      const state = [
        row.selected ? '已接入' : null,
        row.recommended ? '推荐' : null,
        row.detected ? '已检测到' : '未检测到',
        row.supported ? null : '尚未支持',
        row.missing.length > 0 && row.supported ? `缺 ${row.missing.join(', ')}` : null,
      ].filter((item): item is string => item !== null);
      lines.push(`  ${row.name}${row.scope ? ` · ${row.scope}` : ''} — ${state.join(' · ')}`);
    }
  }
  lines.push('', '模型与执行策略（4 档）', ...formattedPolicyTable.split('\n'));
  lines.push(
    '',
    `受管执行栈与服务端资源 · profile=${recommendedPolicy.subscription_profile}, stack=${serverResources.managed_stack.join('+')}, deployment=${serverResources.deployment_mode}, envctl=${serverResources.envctl_detected ? 'detected' : 'not_found'}, amg=${serverResources.amg_detected ? 'detected' : 'not_found'}, local_overlay=${serverResources.local_overlay_exists}`,
  );
  lines.push('', `人机通道 · ${humanChannel.recommendation}`);
  lines.push(`  ${humanChannel.reason}`);
  if (humanChannel.native.config_error !== null) {
    lines.push(`  宿主声明无效 (${humanChannel.native.config_error}): ${humanChannel.native.detail ?? ''}`);
  } else if (humanChannel.native.available && humanChannel.native.declared_by) {
    lines.push(`  宿主声明: ${humanChannel.native.declared_by} (${humanChannel.native.trait})`);
  }
  if (humanChannel.recommendation !== 'assistant_host') {
    if (humanChannel.configured.provider) {
      const declared = humanChannel.configured.declared_trait
        ? '项目声明 human_channel: 是（只是声明，不构成通道证据）'
        : '项目声明 human_channel: 否';
      const kindText = humanChannel.configured.kind === 'amg_owner_bound'
        ? 'AMG 已核实 owner 作用域绑定'
        : humanChannel.configured.kind === 'declared_only'
          ? '仅项目侧声明'
          : '单向通知适配器，不算人机通道';
      lines.push(`  已显式绑定: ${humanChannel.configured.provider}（${declared}；判定: ${kindText}）`);
      const owner = humanChannel.configured.owner;
      if (owner) {
        lines.push(
          `  AMG owner 核实: ${owner.state}${owner.owner_id ? ` · owner ${owner.owner_id}` : ''}${owner.resource_id ? ` · resource ${owner.resource_id}` : ''}${owner.detail ? ` — ${owner.detail}` : ''}`,
        );
      }
    }
    lines.push(`  发现方式: ${humanChannel.amg.discovery_tool}（只读；绑定/安装需用户确认）`);
  }

  lines.push('', `原生 workflow · ${workflowFacts.effective.length} 个（${workflowFacts.roots.map((entry) => `${entry.layer}${entry.exists ? '' : ' 空'}`).join(' / ')}）`);
  if (workflowFacts.errors.length > 0) {
    for (const problem of workflowFacts.errors) lines.push(`  ! ${problem}`);
  }
  lines.push('', `项目流程资料 · ${projectProcess.sources.length} 个候选`);
  for (const source of projectProcess.sources) lines.push(`  ${source.kind} · ${JSON.stringify(source.path)}`);
  for (const warning of projectProcess.warnings) lines.push(`  ! ${warning}`);
  if (runtime.provider) {
    const traits = runtime.traits.length > 0 ? runtime.traits.join(', ') : '未声明';
    const targets =
      runtime.targets.length > 0
        ? runtime.targets.map((target) => `${target.id} (${target.host}${target.capacity === undefined ? '' : `, capacity=${target.capacity}`})`).join(', ')
        : '无';
    const dev = runtime.options;
    const targetLabel = dev.development_target ?? (runtime.provider === 'tern' && runtime.targets.length
      ? `随机（${dev.development_targets?.join(', ') ?? '所有可用目标'}）`
      : '未配置');
    const development = `target=${targetLabel}, interactive=${dev.development_interactive ?? '未配置'}`;
    lines.push(
      '',
      `运行时事实 · ${runtime.provider}`,
      `  capabilities.runtime: ${traits}`,
      `  targets: ${targets}`,
      `  options.development: ${development}`,
      `  options.client: daemon_socket=${dev.client_daemon_socket ?? '未配置'}, control=${dev.client_control ?? '未配置'}`,
    );
  }
  lines.push('', `交接偏好 · 默认 ${handoff.default}`);
  for (const [name, policy] of Object.entries(handoff.service_overrides)) lines.push(`  ${name}: ${policy}`);
  return { data, lines };
}

export interface VerifyResult {
  data: Record<string, unknown>;
  lines: string[];
  exitCode: number;
}

interface CheckRow {
  id: string;
  scope: string;
  capability: string;
  provider: string;
  ran: boolean;
  ok: boolean;
  detail: string | null;
}

/** One provider check: the truth is the provider's own readiness claim. */
async function runProviderCheck(slot: BoundSlot, config: FactoryConfig, project: string, load: ManifestLoad): Promise<CheckRow> {
  const base: Omit<CheckRow, 'ran' | 'ok' | 'detail'> = {
    id: `integration:${slot.provider}`,
    scope: `bind.${slot.capability}`,
    capability: slot.capability,
    provider: slot.provider,
  };
  const manifest = load.manifests.get(slot.provider);
  if (!manifest) return { ...base, ran: false, ok: false, detail: '缺少 manifest，无法探测' };
  try {
    const data = await invokeAdapter({
      manifest,
      command: manifest.checkPath ?? manifest.entrypointPath,
      object: 'integration',
      verb: 'check',
      request: requestFor(config, project, 'integration', 'check', { live: true }, false, slot.provider),
      write: false,
      label: `integration ${slot.provider} check`,
      timeoutSeconds: manifest.timeout ?? DEFAULT_TIMEOUT_SECONDS,
    });
    const ok = isPlainObject(data) && (data.ready === true || data.live_ready === true);
    return { ...base, ran: true, ok, detail: ok ? null : summarizeCheck(data) };
  } catch (error) {
    const detail = error instanceof CliError ? `${error.code}: ${error.message}` : describeUnknown(error);
    return { ...base, ran: true, ok: false, detail };
  }
}

function isAmgChannel(slot: { capability: string; provider: string }): boolean {
  return slot.capability === 'channel' && slot.provider === 'amg';
}

/** The AMG session identity injected by the harness, and PATH lookup for `amg`. */
const AMG_SESSION_ENV = 'AMG_SESSION_ID';
const ANTIGRAVITY_SESSION_ENV = 'ANTIGRAVITY_CONVERSATION_ID';

function resolveAmgSessionId(env: HostEnv): string {
  const primary = (env[AMG_SESSION_ENV] ?? '').trim();
  if (primary !== '') return primary;
  return (env[ANTIGRAVITY_SESSION_ENV] ?? '').trim();
}

function resolveAmgCli(env: HostEnv): string | null {
  const path = env.PATH;
  if (typeof path !== 'string' || path.trim() === '') return null;
  return Bun.which('amg', { PATH: path }) ?? null;
}

export interface ChannelEvidence {
  app_id: string | null;
  resource_id: string | null;
  owner_id: string | null;
  session_id: string | null;
}

/** One session's own facts, as AMG reports them for the calling session only. */
export interface AmgSessionFacts {
  id: string | null;
  kind: string | null;
  owner_id: string | null;
  status: 'active' | 'ended' | null;
  endpoint_online: boolean;
  lease_expires_at: string | null;
  registered_at: string | null;
}

/**
 * The facts a *persistent* agent needs that project config alone cannot prove:
 * whether this session has a recoverable AMG identity (active, same owner as
 * the recorded enrollment, with a usable endpoint), whether the working
 * directory and the real identity directory are the stable ones, whether the
 * declared integrations answer from this harness, and whether channel evidence
 * is this session's own or history from an older one. Each is a separate
 * conclusion; only the IM/channel one is non-blocking.
 */
export interface PersistentFacts {
  amg: {
    loaded: boolean;
    session_identity: 'present' | 'absent';
    session_id: string | null;
    /** `amg_channels` reachability, used only for the (non-blocking) channel conclusion. */
    gateway: 'ok' | 'not_run' | 'failed';
    /** `amg tool amg_session_facts` for the calling session. */
    session_facts: 'ok' | 'not_run' | 'unavailable' | 'unregistered' | 'failed';
    /** True when the tool is missing or could not be called: never inferred. */
    session_facts_unavailable: boolean;
    facts: AmgSessionFacts | null;
    endpoint_usable: boolean;
    lease_state: 'none' | 'active' | 'expired' | 'unknown';
    detail: string | null;
  };
  /** Recorded enrollment (identity state): `not_enrolled` is initial setup, `resume` is a comparison. */
  enrollment: EnrollmentFacts;
  project: {
    root: string;
    cwd: string;
    cwd_is_project: boolean;
    /** `.factory-state/identities`, not the checkout root. */
    identity_dir: string;
    identity_dir_exists: boolean;
    identity_dir_writable: boolean;
    state_dir: string;
  };
  integrations: {
    provider: string;
    capability: string;
    ran: boolean;
    ok: boolean;
    detail: string | null;
    /** The probe ran from this harness process, so it proves this harness's access. */
    harness_local: true;
  }[];
  channel: {
    available: boolean;
    state: 'unknown' | 'not_configured' | 'assistant_delegated' | 'supported' | 'bound' | 'verified_historic' | 'verified_current';
    current_session_id: string | null;
    historic: ChannelEvidence[];
    current_session: ChannelEvidence[];
    detail: string | null;
  };
  blocked_by: string[];
}

function channelList(value: unknown): Record<string, unknown>[] {
  const direct = Array.isArray(value) ? value : isPlainObject(value) && Array.isArray(value.data) ? value.data : [];
  return direct.filter(isPlainObject);
}

/** Read-only: `amg tool amg_channels` from this harness, never a binding action. */
async function probeAmgChannels(root: string, env: HostEnv): Promise<{ gateway: 'ok' | 'not_run' | 'failed'; detail: string | null; channels: Record<string, unknown>[] }> {
  const cli = resolveAmgCli(env);
  if (!cli) {
    return { gateway: 'not_run', detail: '本机 PATH 未找到 amg：无法从当前 harness 只读探测 AMG 网关。', channels: [] };
  }
  const sessionId = resolveAmgSessionId(env);
  if (sessionId === '') {
    return { gateway: 'not_run', detail: `未注入 ${AMG_SESSION_ENV}：无法从当前 harness 只读探测 AMG 网关。`, channels: [] };
  }
  const run = await runProcess([cli, 'tool', 'amg_channels', '--session', sessionId], root, 20_000);
  if (run.spawnError) return { gateway: 'failed', detail: `AMG 探测无法启动: ${run.spawnError}`, channels: [] };
  if (run.timedOut) return { gateway: 'failed', detail: 'AMG 探测超时；不自动重试。', channels: [] };
  if (run.exitCode !== 0) {
    const tail = run.stderr.trim().length > 0 ? `：${run.stderr.trim().split('\n').pop()}` : '';
    return { gateway: 'failed', detail: `AMG 探测失败（exit ${run.exitCode ?? 'null'}）${tail}`, channels: [] };
  }
  const line = run.stdout.trim().split('\n').filter((entry) => entry.trim().length > 0).pop() ?? '';
  try {
    return { gateway: 'ok', detail: null, channels: channelList(JSON.parse(line)) };
  } catch {
    return { gateway: 'failed', detail: 'AMG 探测输出不是 JSON。', channels: [] };
  }
}

/** The read-only AMG tool name this contract is coded against. */
const AMG_SESSION_FACTS_TOOL = 'amg_session_facts';

/** The CLI's "no such tool" wording is the only signal for an absent tool. */
function isMissingTool(stderr: string): boolean {
  return /unknown[_ ]tool|tool_not_found|not available|unavailable|unsupported/i.test(stderr);
}

function sessionFactsFrom(value: unknown): AmgSessionFacts | null {
  const session = isPlainObject(value) && isPlainObject(value.session) ? value.session : null;
  if (session === null) return null;
  const id = firstString(session.id);
  if (id === null) return null;
  const status = session.status === 'active' || session.status === 'ended' ? session.status : null;
  return {
    id,
    kind: firstString(session.kind),
    owner_id: firstString(session.owner_id),
    status,
    endpoint_online: session.endpoint_online === true,
    lease_expires_at: firstString(session.lease_expires_at),
    registered_at: firstString(session.registered_at),
  };
}

/**
 * Read-only: `amg tool amg_session_facts`, authenticated to the calling session.
 * A missing tool is `unavailable` — the caller reports
 * `amg.session_facts_unavailable` and never infers the facts.
 */
async function probeAmgSessionFacts(
  root: string,
  env: HostEnv,
): Promise<{ state: 'ok' | 'not_run' | 'unavailable' | 'unregistered' | 'failed'; detail: string | null; facts: AmgSessionFacts | null }> {
  const cli = resolveAmgCli(env);
  if (!cli) {
    return {
      state: 'not_run',
      detail: `本机 PATH 未找到 amg：无法只读读取 ${AMG_SESSION_FACTS_TOOL}，会话身份未核实。`,
      facts: null,
    };
  }
  const sessionId = resolveAmgSessionId(env);
  if (sessionId === '') {
    return {
      state: 'not_run',
      detail: `未注入 ${AMG_SESSION_ENV}：无法只读读取 ${AMG_SESSION_FACTS_TOOL}，会话身份未核实。`,
      facts: null,
    };
  }
  const run = await runProcess([cli, 'tool', AMG_SESSION_FACTS_TOOL, '--session', sessionId], root, 20_000);
  if (run.spawnError) return { state: 'failed', detail: `AMG 会话探测无法启动: ${run.spawnError}`, facts: null };
  if (run.timedOut) return { state: 'failed', detail: `${AMG_SESSION_FACTS_TOOL} 超时；不自动重试。`, facts: null };
  if (run.exitCode !== 0) {
    const tail = run.stderr.trim().length > 0 ? `：${run.stderr.trim().split('\n').pop()}` : '';
    if (isMissingTool(run.stderr)) {
      return { state: 'unavailable', detail: `AMG 没有提供 ${AMG_SESSION_FACTS_TOOL}${tail}`, facts: null };
    }
    if (/unknown amg session id/i.test(run.stderr)) {
      return {
        state: 'unregistered',
        detail: `当前会话未在 AMG 登记（unknown AMG Session ID）；请通过 AMG 或 cli.mjs role --group-id 启动该角色。`,
        facts: null,
      };
    }
    return {
      state: 'failed',
      detail: `${AMG_SESSION_FACTS_TOOL} 失败（exit ${run.exitCode ?? 'null'}）${tail}`,
      facts: null,
    };
  }
  const line = run.stdout.trim().split('\n').filter((entry) => entry.trim().length > 0).pop() ?? '';
  try {
    const facts = sessionFactsFrom(JSON.parse(line));
    if (facts === null) {
      return { state: 'failed', detail: `${AMG_SESSION_FACTS_TOOL} 输出缺少 session.id。`, facts: null };
    }
    return { state: 'ok', detail: null, facts };
  } catch {
    return { state: 'failed', detail: `${AMG_SESSION_FACTS_TOOL} 输出不是 JSON。`, facts: null };
  }
}

/**
 * Build the persistent-agent verification facts. Read-only throughout: it runs
 * the same provider checks verify already ran, reads cwd and the real identity
 * directory, and asks AMG for this session's own facts. A nonempty
 * `AMG_SESSION_ID` is not proof on its own: the session must be active, owned
 * by the recorded enrollment owner, and reachable through a live endpoint.
 * Channel evidence stays a separate, non-blocking conclusion.
 */
async function persistentFacts(
  root: string,
  checks: CheckRow[],
  env: HostEnv,
  config: FactoryConfig | null = null,
): Promise<PersistentFacts> {
  const cwd = process.cwd();
  const rootReal = await realpath(root).catch(() => root);
  const cwdReal = await realpath(cwd).catch(() => cwd);
  // The identity state lives in `.factory-state/identities`, never in the
  // checkout root: a writable checkout says nothing about a writable identity.
  const stateDir = join(root, '.factory-state');
  const identitiesDir = identityDir(stateDir);
  const identityDirExists = existsSync(identitiesDir);
  const identityDirWritable = identityDirExists
    ? await access(identitiesDir, constants.W_OK).then(() => true).catch(() => false)
    : false;
  const sessionID = resolveAmgSessionId(env);
  const chosenIdentity = (env[IDENTITY_ENV] ?? '').trim() || DEFAULT_HUMAN_IDENTITY;
  const isAssistantMode = pinnedBotMode(config) === 'assistant';
  const [sessionProbe, enrollment] = await Promise.all([
    probeAmgSessionFacts(root, env),
    readEnrollment(root, env),
  ]);
  const roleChannel = roleExternalChannelSpec(config, chosenIdentity, enrollment);
  const shouldProbeExternalChannel = !isAssistantMode
    && !roleChannel.opted_out
    && (chosenIdentity === DEFAULT_HUMAN_IDENTITY || roleChannel.configured || roleChannel.im_binding === 'required');
  const probe = shouldProbeExternalChannel
    ? await probeAmgChannels(root, env)
    : { gateway: 'not_run' as const, channels: [] };

  const historic: ChannelEvidence[] = [];
  const current: ChannelEvidence[] = [];
  let supported = false;
  let bound = false;
  for (const channel of probe.channels) {
    if (channel.supported === true) supported = true;
    for (const raw of Array.isArray(channel.resources) ? channel.resources : []) {
      if (!isPlainObject(raw) || raw.bound !== true || raw.owner_id !== enrollment.owner_id ||
        raw.resource_id !== enrollment.channel.resource_id || channel.app_id !== enrollment.channel.provider) continue;
      bound = true;
      if (raw.verified !== true) continue;
      const verification = objOrEmpty(raw.verification);
      const evidence: ChannelEvidence = {
        app_id: typeof channel.app_id === 'string' ? channel.app_id : null,
        resource_id: typeof raw.resource_id === 'string' ? raw.resource_id : null,
        owner_id: typeof raw.owner_id === 'string' ? raw.owner_id : null,
        session_id: typeof verification.session_id === 'string' ? verification.session_id : null,
      };
      (sessionID !== '' && evidence.session_id === sessionID ? current : historic).push(evidence);
    }
  }
  const state: PersistentFacts['channel']['state'] =
    isAssistantMode ? 'assistant_delegated'
      : !shouldProbeExternalChannel ? 'not_configured'
        : probe.gateway !== 'ok' ? 'unknown'
          : current.length > 0 ? 'verified_current'
            : historic.length > 0 ? 'verified_historic'
              : bound ? 'bound'
                : supported ? 'supported'
                  : 'not_configured';

  const integrations = checks
    .filter((check) => check.capability !== 'workflow' && check.capability !== 'secrets' && !isAmgChannel(check))
    .map((check) => ({
      provider: check.provider,
      capability: check.capability,
      ran: check.ran,
      ok: check.ok,
      detail: check.detail,
      harness_local: true as const,
    }));

  const facts = sessionProbe.facts;
  const leaseMs = facts?.lease_expires_at ? Date.parse(facts.lease_expires_at) : Number.NaN;
  const leaseState: PersistentFacts['amg']['lease_state'] =
    sessionProbe.state !== 'ok' || facts === null
      ? 'unknown'
      : facts.lease_expires_at === null
        ? 'none'
        : Number.isNaN(leaseMs)
          ? 'unknown'
          : leaseMs > Date.now() ? 'active' : 'expired';
  // A session with no lease has nothing to expire; anything it does record must
  // be readable and in the future.
  const endpointUsable = facts !== null && facts.endpoint_online && (leaseState === 'none' || leaseState === 'active');

  const blocked: string[] = [];
  if (sessionID === '') blocked.push('amg.session_identity');
  if (sessionProbe.state === 'unregistered') blocked.push('amg.session_unregistered');
  else if (sessionProbe.state !== 'ok') blocked.push('amg.session_facts_unavailable');
  if (sessionProbe.state === 'ok' && facts !== null) {
    if (sessionID !== '' && facts.id !== sessionID) blocked.push('amg.session_facts.session_id');
    if (facts.status !== 'active') blocked.push('amg.session_facts.status');
    if (facts.owner_id === null) blocked.push('amg.session_facts.owner');
    if (!facts.endpoint_online) blocked.push('amg.endpoint');
    if (leaseState === 'expired') blocked.push('amg.lease_expired');
    if (leaseState === 'unknown' && facts.lease_expires_at !== null) blocked.push('amg.lease_unreadable');
  }
  if (enrollment.phase !== 'resume') {
    blocked.push('amg.enrollment');
  } else if (facts !== null && facts.owner_id !== enrollment.owner_id) {
    blocked.push('amg.owner_id');
  }
  if (cwdReal !== rootReal) blocked.push('project.cwd');
  if (!identityDirExists) blocked.push('project.identity_dir_missing');
  else if (!identityDirWritable) blocked.push('project.identity_dir');
  for (const integration of integrations) {
    if (!integration.ok) blocked.push(`integration:${integration.provider}`);
  }

  const details = [
    sessionID === '' ? `${AMG_SESSION_ENV} 未注入：当前 harness 没有可证明的 AMG 会话身份。` : null,
    sessionProbe.detail,
    enrollment.detail,
  ].filter((entry): entry is string => entry !== null && entry !== '');

  return {
    amg: {
      loaded: sessionID !== '' && sessionProbe.state === 'ok',
      session_identity: sessionID === '' ? 'absent' : 'present',
      session_id: sessionID === '' ? null : sessionID,
      gateway: probe.gateway,
      session_facts: sessionProbe.state,
      session_facts_unavailable: sessionProbe.state !== 'ok',
      facts,
      endpoint_usable: endpointUsable,
      lease_state: leaseState,
      detail: details.length > 0 ? details.join(' ') : null,
    },
    enrollment,
    project: {
      root: rootReal,
      cwd: cwdReal,
      cwd_is_project: cwdReal === rootReal,
      identity_dir: identitiesDir,
      identity_dir_exists: identityDirExists,
      identity_dir_writable: identityDirWritable,
      state_dir: stateDir,
    },
    integrations,
    channel: {
      available: probe.gateway === 'ok',
      state,
      current_session_id: sessionID === '' ? null : sessionID,
      historic,
      current_session: current,
      detail: state === 'verified_historic'
        ? '通道的 verified 证据来自更早的 Session：新 Session 不能据此宣称自己已双向可用。'
        : state === 'assistant_delegated'
          ? 'persist.bot_mode=assistant：外部人机 IM 通道交由三方宿主自带入口，不探测外部通道，AMG 仅用于内部 A2A / Inbox 协作。'
          : null,
    },
    blocked_by: blocked,
  };
}

function objOrEmpty(value: unknown): Record<string, unknown> {
  return isPlainObject(value) ? value : {};
}

function parseDotenvDefinedKeys(text: string): Set<string> {
  const defined = new Set<string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const withoutExport = trimmed.startsWith('export ') ? trimmed.slice('export '.length).trimStart() : trimmed;
    const eq = withoutExport.indexOf('=');
    if (eq <= 0) continue;
    const key = withoutExport.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let rawVal = withoutExport.slice(eq + 1).trim();
    if (
      (rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2)
      || (rawVal.startsWith("'") && rawVal.endsWith("'") && rawVal.length >= 2)
    ) {
      rawVal = rawVal.slice(1, -1).trim();
    } else {
      const commentIdx = rawVal.search(/\s+#/);
      if (commentIdx >= 0) rawVal = rawVal.slice(0, commentIdx).trim();
    }
    if (rawVal.length > 0) defined.add(key);
  }
  return defined;
}

async function isDotenvIgnored(root: string, envRel: string, isGit: boolean): Promise<boolean> {
  if (isGit) {
    const res = await runProcess([...CLEAN_GIT_ENV_PREFIX, 'git', 'check-ignore', '--no-index', '--quiet', '--', envRel], root, 5000);
    if (res.exitCode === 0) return true;
    if (res.exitCode === 1) return false;
  }
  const ignorePath = join(root, '.gitignore');
  if (!existsSync(ignorePath)) return false;
  try {
    const contents = readFileSync(ignorePath, 'utf8');
    const rules = contents
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('#'));
    const candidates = new Set([envRel, `/${envRel}`, `${envRel}/`, `/${envRel}/`]);
    let lastMatchIdx = -1;
    let lastNegationIdx = -1;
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

async function verifySecretsConfig(
  root: string,
  config: FactoryConfig,
  isGit: boolean,
  checks: CheckRow[],
  blocked: { scope: string; reason: string }[],
): Promise<Record<string, unknown> | null> {
  if (!isPlainObject(config.secrets) || typeof config.secrets.provider !== 'string') {
    return null;
  }
  const provider = config.secrets.provider;
  if (provider === '1password') {
    const opBinOk = Bun.which('op') !== null;
    const detail = opBinOk ? null : 'PATH 找不到 op（1Password CLI）；请安装并登录 1Password CLI（op）';
    checks.push({
      id: 'secrets:1password',
      scope: 'secrets.provider',
      capability: 'secrets',
      provider: '1password',
      ran: true,
      ok: opBinOk,
      detail,
    });
    if (!opBinOk) {
      blocked.push({
        scope: 'secrets.provider',
        reason: 'PATH 找不到 op（1Password CLI）；secrets.provider=1password 需要安装 op 并执行 op signin（或配置 OP_SERVICE_ACCOUNT_TOKEN）',
      });
    }
    return {
      provider: '1password',
      op_bin_ok: opBinOk,
      vault: typeof config.secrets.vault === 'string' ? config.secrets.vault : null,
      item: typeof config.secrets.item === 'string' ? config.secrets.item : null,
      refs_count: isPlainObject(config.secrets.refs) ? Object.keys(config.secrets.refs).length : 0,
      required_env: Array.isArray(config.secrets.required_env) ? config.secrets.required_env : [],
    };
  }

  if (provider === 'dotenv') {
    const envRel = typeof config.secrets.file === 'string' && config.secrets.file.trim().length > 0
      ? config.secrets.file.trim().replace(/^\.\//, '').replace(/^\/+/, '')
      : '.env';
    const gitignoreOk = await isDotenvIgnored(root, envRel, isGit);
    let gitTracked = false;
    if (isGit) {
      const trackedRes = await runProcess([...CLEAN_GIT_ENV_PREFIX, 'git', 'ls-files', '--error-unmatch', '--', envRel], root, 5000);
      gitTracked = trackedRes.exitCode === 0;
    }
    const envPath = join(root, envRel);
    let fileExists = false;
    let envNotRegularFile = false;
    try {
      const st = statSync(envPath);
      if (st.isFile()) {
        fileExists = true;
      } else {
        envNotRegularFile = true;
      }
    } catch {
      fileExists = false;
    }
    const requiredEnv = Array.isArray(config.secrets.required_env)
      ? config.secrets.required_env.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : [];
    const missingRequiredEnv: string[] = [];
    const reasons: string[] = [];

    if (gitTracked) {
      const reason = `${envRel} 已被 Git 追踪（tracked）；存在密钥泄露风险，请先执行 git rm --cached ${envRel} 并确认其位于 .gitignore 中`;
      reasons.push(reason);
      blocked.push({ scope: 'secrets.file', reason });
    }
    if (!gitignoreOk) {
      const reason = `${envRel} 未被 .gitignore 忽略；存在密钥提交风险，请在 .gitignore 中添加 /${envRel}`;
      reasons.push(reason);
      blocked.push({ scope: 'secrets.file', reason });
    }
    let envReadFailed = false;
    if (envNotRegularFile) {
      const reason = `${envRel} 不是普通文件（例如指向目录）；请修正 secrets.file 路径`;
      reasons.push(reason);
      blocked.push({ scope: 'secrets.file', reason });
    } else if (!fileExists) {
      const exampleHint = typeof config.secrets.example === 'string' && config.secrets.example.trim()
        ? `（可参考 ${config.secrets.example.trim()}）`
        : '';
      const reason = `缺少本地凭据文件 ${envRel}；请在项目根目录创建 ${envRel}${exampleHint} 并填入所需环境变量`;
      reasons.push(reason);
      blocked.push({ scope: 'secrets.file', reason });
    } else if (requiredEnv.length > 0) {
      try {
        const content = readFileSync(envPath, 'utf8');
        const definedKeys = parseDotenvDefinedKeys(content);
        for (const key of requiredEnv) {
          if (!definedKeys.has(key)) missingRequiredEnv.push(key);
        }
        if (missingRequiredEnv.length > 0) {
          const reason = `${envRel} 缺少非空环境变量定义：${missingRequiredEnv.join(', ')}`;
          reasons.push(reason);
          blocked.push({ scope: 'secrets.required_env', reason });
        }
      } catch (err) {
        envReadFailed = true;
        const msg = err instanceof Error ? err.message : String(err);
        const reason = `无法读取本地凭据文件 ${envRel}（${msg}）`;
        reasons.push(reason);
        blocked.push({ scope: 'secrets.file', reason });
      }
    }

    const ok = !gitTracked && gitignoreOk && fileExists && !envReadFailed && missingRequiredEnv.length === 0;
    checks.push({
      id: 'secrets:dotenv',
      scope: 'secrets.file',
      capability: 'secrets',
      provider: 'dotenv',
      ran: true,
      ok,
      detail: reasons.length > 0 ? reasons.join('；') : null,
    });
    return {
      provider: 'dotenv',
      file: envRel,
      gitignore_ok: gitignoreOk,
      git_tracked: gitTracked,
      file_exists: fileExists,
      required_env: requiredEnv,
      missing_required_env: missingRequiredEnv,
    };
  }

  return null;
}

/**
 * Check the config the user confirmed. Read-only: native workflows are resolved
 * from their files, every bound provider is probed, and `configured` / `ready`
 * stay separate conclusions. Unbound capabilities are not blockers — manual
 * native use is a complete setup.
 * Reads merged `.factory/factory.yaml` + optional `.factory/local.yaml`.
 */
export async function verifyOnboarding(project: string, env: HostEnv = process.env): Promise<VerifyResult> {
  const root = resolve(project);
  const path = configPathFor(root);
  if (!(await Bun.file(path).exists())) {
    throw new CliError('config_missing', `缺少 ${CONFIG_RELATIVE}（项目 ${root}）`, {
      exitCode: EXIT.usage,
      usage: `bun <factory>/scripts/factory-cli.ts --project ${root} init --from <YAML-file>`,
    });
  }
  const issues: Issue[] = [];
  let raw: unknown = null;
  try {
    raw = await loadMergedConfigRaw(root);
  } catch (cause) {
    const message = cause instanceof CliError ? cause.message : describeUnknown(cause);
    issues.push({ level: 'error', path: CONFIG_RELATIVE, message });
  }
  const config = (isPlainObject(raw) ? raw : {}) as FactoryConfig;
  if (issues.length === 0) {
    issues.push(...validateConfig(raw));
  }
  const load = await loadManifests(root, config);
  issues.push(...load.issues, ...checkBindingIssues(config, load.manifests));
  const errors = errorIssues(issues);
  const configured = errors.length === 0;
  const workflowFacts = nativeWorkflowFacts(root);
  const isGit = (await git(root, ['rev-parse', '--is-inside-work-tree'])) === 'true';
  const projectFacts = await detectProjectFacts(root, isGit);

  const blocked: { scope: string; reason: string }[] = errors.map((issue) => ({ scope: issue.path, reason: issue.message }));
  const checks: CheckRow[] = [];
  let secretsSummary: Record<string, unknown> | null = null;
  if (configured) {
    // Native workflows need no provider handshake: the check is that every file parses.
    checks.push({
      id: 'workflow:native',
      scope: 'workflow',
      capability: 'workflow',
      provider: 'native',
      ran: true,
      ok: workflowFacts.errors.length === 0,
      detail: workflowFacts.errors.length === 0 ? null : workflowFacts.errors.join('; '),
    });
    if (workflowFacts.errors.length > 0) {
      blocked.push({ scope: 'workflow', reason: workflowFacts.errors.join('; ') });
    }
    const isAssistantMode = pinnedBotMode(config) === 'assistant';
    const chosenIdentity = (env[IDENTITY_ENV] ?? '').trim() || DEFAULT_HUMAN_IDENTITY;
    const enrollmentForVerify = await readEnrollment(root, env);
    const roleChannelForVerify = roleExternalChannelSpec(config, chosenIdentity, enrollmentForVerify);
    for (const slot of dedupeByProvider(boundSlots(config))) {
      if (isAssistantMode && slot.capability === 'channel') continue;
      if (isAmgChannel(slot)) {
        if (roleChannelForVerify.opted_out) continue;
        if (chosenIdentity !== DEFAULT_HUMAN_IDENTITY && !roleChannelForVerify.configured) continue;
      }
      const check = await runProviderCheck(slot, config, root, load);
      checks.push(check);
      if (!check.ok && !isAmgChannel(check)) blocked.push({ scope: check.id, reason: check.detail ?? '未就绪' });
    }
    secretsSummary = await verifySecretsConfig(root, config, isGit, checks, blocked);
  }
  const ready = configured && blocked.length === 0;
  // A persistent agent needs more than the project config: the calling session's
  // own AMG identity, the real working directory and identity state, and each
  // declared integration answering from this harness. They stay separate from
  // `ready`, which answers task-execution readiness only.
  const persistent = await persistentFacts(root, checks, env, config);
  const persistentReady = configured && workflowFacts.errors.length === 0 && persistent.blocked_by.length === 0;
  const followUpRecommendations = projectFacts.project_kind === 'existing'
    ? [
      {
        command: '/factory-maintain',
        reason: '检测到当前为存量项目，建议在接入完成后执行 /factory-maintain：为存量项目创建或维护真实验证技能 verify-<repo>、运维技能 operate-<repo>、按需建立形式化验证技能，并对账项目级上岗技能 assign-*。',
        existing_skills: {
          verify: projectFacts.maintain_skills.verify_skills,
          operate: projectFacts.maintain_skills.operate_skills,
          formal_verify: projectFacts.maintain_skills.formal_verify_skills,
        },
      },
    ]
    : [];
  const nextAction = ready
    ? {
      kind: 'none',
      description: '接入已可用：在项目内执行 assign-luna。',
      blocked_by: [] as string[],
    }
    : {
      kind: 'human',
      description: configured
        ? `先解决阻塞项：${blocked.map((entry) => `${entry.scope}（${entry.reason}）`).join('；')}`
        : `先修正 ${CONFIG_RELATIVE} 的静态错误：${renderIssues(errors).split('\n').join('；')}`,
      blocked_by: blocked.map((entry) => entry.scope),
    };

  const data = {
    project: root,
    project_kind: projectFacts.project_kind,
    maintain_skills: projectFacts.maintain_skills,
    config_file: path,
    local_overlay_exists: existsSync(localConfigPathFor(root)),
    configured,
    ready,
    checks,
    secrets: secretsSummary,
    bindings: {
      task: typeof config.bind?.task === 'string' ? config.bind.task : null,
      repository: typeof config.bind?.repository === 'string' ? config.bind.repository : null,
      runtime: typeof config.bind?.runtime === 'string' ? config.bind.runtime : null,
      channel: typeof config.bind?.channel === 'string' ? config.bind.channel : null,
      compute: typeof config.bind?.compute === 'string' ? config.bind.compute : null,
    },
    workflows: {
      roots: workflowFacts.roots,
      effective: workflowFacts.effective,
      parsed: workflowFacts.count,
      errors: workflowFacts.errors,
    },
    services: isPlainObject(config.services)
      ? Object.entries(config.services).map(([name, rawService]) => ({
        name,
        target: isPlainObject(rawService) && isPlainObject(rawService.run) && typeof rawService.run.target === 'string' ? rawService.run.target : null,
        control_task: isPlainObject(rawService) && typeof rawService.control_task === 'string' ? rawService.control_task : null,
      }))
      : [],
    blocked,
    warnings: issues.filter((issue) => issue.level === 'warning').map((issue) => `${issue.path}: ${issue.message}`),
    next_action: nextAction,
    follow_up_recommendations: followUpRecommendations,
    persistent_ready: persistentReady,
    persistent,
    notes: [
      'verify 只读：不创建 service，不启动宿主，不写 task/repository。',
      'configured 是静态结论；ready 检查 workflow 与任务执行所需的绑定。Luna 的 AMG 通道检查独立显示。',
      'persistent_ready 要求本会话的 AMG owner 与登记一致、本会话在线且 lease 未过期、cwd 为项目根、身份目录可写且所需执行集成能从当前 harness 只读应答。',
      'persistent.enrollment 区分 not_enrolled（首次上岗，或状态里没有 enrollment owner）与 resume（有记录可比对）；这份记录只由 onboarding enroll 写入（合并 session 块，不动 cursor/payload），没有它 persistent_ready 不可能为真；AMG 没有提供 amg_session_facts 时报告 amg.session_facts_unavailable，绝不推断会话或 endpoint 事实。',
      'persistent.channel 把历史证据与当前 Session 的证据分开：historic 来自更早的 Session，不能当作替换 Session 自己的双向可用证明；它是独立的、非阻塞的 IM 结论。',
    ],
  };


  const lines = [
    `project: ${root}`,
    `project_kind: ${projectFacts.project_kind}`,
    `configured: ${configured}`,
    `ready: ${ready}`,
  ];
  for (const check of checks) {
    lines.push(`- ${check.provider} (${check.scope}): ${check.ran ? (check.ok ? 'ok' : `not ready — ${check.detail ?? ''}`) : 'not run'}`);
  }
  if (blocked.length > 0) {
    lines.push('', 'blocked:');
    for (const entry of blocked) lines.push(`  - ${entry.scope}: ${entry.reason}`);
  }
  lines.push('', `persistent_ready: ${persistentReady}`);
  const factsLine = persistent.amg.facts === null
    ? `session_facts=${persistent.amg.session_facts}`
    : `session_facts=${persistent.amg.session_facts} id=${persistent.amg.facts.id ?? 'null'} status=${persistent.amg.facts.status ?? 'null'} owner=${persistent.amg.facts.owner_id ?? 'null'}`;
  lines.push(`- amg: loaded=${persistent.amg.loaded} session_identity=${persistent.amg.session_identity} ${factsLine} endpoint_usable=${persistent.amg.endpoint_usable} lease=${persistent.amg.lease_state}${persistent.amg.detail ? ` — ${persistent.amg.detail}` : ''}`);
  lines.push(`- enrollment: ${persistent.enrollment.phase}${persistent.enrollment.identity ? ` (${persistent.enrollment.identity})` : ''} owner=${persistent.enrollment.owner_id ?? '未记录'}`);
  lines.push(`- project: cwd=${persistent.project.cwd_is_project ? 'ok' : `不是项目根 (${persistent.project.cwd})`} identity_dir=${persistent.project.identity_dir_exists ? 'exists' : 'missing'} writable=${persistent.project.identity_dir_writable}`);
  lines.push(`- channel: ${persistent.channel.state}${persistent.channel.detail ? ` — ${persistent.channel.detail}` : ''}`);
  if (persistent.blocked_by.length > 0) lines.push(`  persistent blocked_by: ${persistent.blocked_by.join(', ')}`);
  if (followUpRecommendations.length > 0) {
    lines.push('', 'follow_up_recommendations:');
    for (const rec of followUpRecommendations) lines.push(`  - ${rec.command}: ${rec.reason}`);
  }
  lines.push('', `next_action: ${nextAction.description}`, '', ...data.notes);
  return { data, lines, exitCode: ready ? EXIT.ok : EXIT.error };
}


// ------------------------------------------------------------ session bootstrap

/**
 * What a fresh session reads before its first turn. The packet restates the
 * facts `inspect` and `verify` produce in the shape the `assign-<role>` skills
 * consume, plus the two things project config cannot answer: this identity's
 * own state and the runs already in flight. Read-only throughout.
 */
export type WatcherCommandRunner = (
  argv: string[],
  cwd: string,
) => Promise<{
  exitCode: number | null;
  stdout: string;
  stderr: string;
  spawnError?: string | null;
  timedOut?: boolean;
}>;

export interface BootstrapOptions {
  /** The role being assigned; falls back to FACTORY_IDENTITY, then luna. */
  identity?: string | null;
  /** The charter, so `asset_changed` compares the file the role actually reads. */
  assetPath?: string | null;
  /** Where FACTORY_IDENTITY comes from; `process.env` by default. */
  env?: HostEnv;
  /** Optional AMG transport override for testing read-only reconcile preview. */
  transport?: AmgReconcileTransport;
  /** Optional command runner override for testing watcher health checks. */
  watcherCommandRunner?: WatcherCommandRunner;
  /** Optional platform override for testing watcher health checks. */
  platform?: NodeJS.Platform;
}

export interface BootstrapResult {
  data: Record<string, unknown>;
  lines: string[];
  /** Always 0: the packet reports facts, including "not ready", as data. */
  exitCode: 0;
}

/** Past these a run is finished; any other (or unknown) status is still in flight. */
const TERMINAL_RUN_STATUS: Record<string, true> = { completed: true, failed: true, cancelled: true };
const RUN_STATE_SUFFIX = '.state.json';

interface RunFact {
  run_id: string;
  status: string;
  node: string | null;
  action_id: string | null;
  updated_at: string | null;
  kind?: 'engine_run' | 'amg_task';
  title?: string | null;
  receiver?: string | null;
  request_id?: string | null;
  issue?: string | null;
  source?: string;
}

interface RunFacts {
  in_flight: RunFact[];
  counts: Record<string, number>;
  unreadable: string[];
}

/**
 * The engine's run store for this project, read directly so one corrupt or
 * half-written state file lands in `unreadable` instead of aborting the packet.
 * Ordering is by `run_id`, so the same directory always yields the same packet.
 */
function readRunFacts(root: string): RunFacts {
  const dir = join(root, '.factory-state', 'runs');
  const counts: Record<string, number> = {};
  const inFlight: RunFact[] = [];
  const unreadable: string[] = [];
  if (!existsSync(dir)) return { in_flight: inFlight, counts, unreadable };
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => name.endsWith(RUN_STATE_SUFFIX)).sort();
  } catch {
    unreadable.push(dir);
    return { in_flight: inFlight, counts, unreadable };
  }
  for (const name of names) {
    const path = join(dir, name);
    let state: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
      if (!isPlainObject(parsed)) throw new Error('run state is not an object');
      state = parsed;
    } catch {
      unreadable.push(path);
      continue;
    }
    const runId = firstString(state.run_id) ?? name.slice(0, -RUN_STATE_SUFFIX.length);
    const status = firstString(state.status) ?? 'unknown';
    counts[status] = (counts[status] ?? 0) + 1;
    if (TERMINAL_RUN_STATUS[status] === true) continue;
    const pending = isPlainObject(state.pending_action) ? state.pending_action : null;
    inFlight.push({
      run_id: runId,
      status,
      node: firstString(state.current_node),
      action_id: pending === null ? null : firstString(pending.action_id),
      updated_at: firstString(state.updated_at),
    });
  }
  inFlight.sort((a, b) => a.run_id.localeCompare(b.run_id));
  return { in_flight: inFlight, counts, unreadable };
}

interface ExecutionTarget {
  id: string;
  host: string;
  root: string | null;
}

/** A usable target needs an id and a host; `root` is the optional remote work root. */
function executionTargets(block: Record<string, unknown> | null): ExecutionTarget[] {
  const targets = block?.targets;
  if (!Array.isArray(targets)) return [];
  const out: ExecutionTarget[] = [];
  for (const entry of targets) {
    if (!isPlainObject(entry)) continue;
    const id = firstString(entry.id);
    const host = firstString(entry.host);
    if (id === null || host === null) continue;
    out.push({ id, host, root: firstString(entry.root) });
  }
  return out;
}

/** `options.development.target`: the target this project develops on. */
function selectedTarget(block: Record<string, unknown> | null): string | null {
  const options = block?.options;
  const development = isPlainObject(options) && isPlainObject(options.development) ? options.development : null;
  return development === null ? null : firstString(development.target);
}

/** `capabilities.<bucket>` lists trait names; any other shape declares nothing. */
function manifestTraits(manifest: IntegrationManifest | undefined, bucket: 'host' | 'worker'): string[] {
  const capabilities = manifest?.capabilities as Record<string, unknown> | undefined;
  const list = capabilities?.[bucket];
  if (!Array.isArray(list)) return [];
  return list.filter((item): item is string => typeof item === 'string' && item.trim() !== '');
}

/**
 * The real execution channel: the bound runtime's targets and the capabilities
 * its manifest declares. Unbound execution is native, which is a fact, not a
 * gap — nothing is probed here, so the packet costs no provider round trip.
 */
function executionFacts(load: ManifestLoad, config: FactoryConfig | null) {
  const provider = firstString(config?.bind?.runtime);
  if (provider === null) {
    return {
      provider: null,
      targets: [] as ExecutionTarget[],
      selected_target: null,
      worker_capabilities: [] as string[],
      host_capabilities: [] as string[],
    };
  }
  const integrations: Record<string, unknown> = isPlainObject(config?.integrations) ? config!.integrations : {};
  const block = isPlainObject(integrations[provider]) ? integrations[provider] : null;
  const manifest = load.manifests.get(provider);
  return {
    provider,
    targets: executionTargets(block),
    selected_target: selectedTarget(block),
    worker_capabilities: manifestTraits(manifest, 'worker'),
    host_capabilities: manifestTraits(manifest, 'host'),
  };
}

/** The session's reply surface: who carries the human channel for this session. */
type BotMode = 'native-bot' | 'external-bot' | 'assistant' | 'internal';
/** Why that surface won: the file, the host declaration, the binding, or nothing. */
type BotSource = 'config' | 'host' | 'binding' | 'default';

interface BotFacts {
  mode: BotMode;
  source: BotSource;
  /** `host` when the session replies in its own host, `assistant_host` in assistant mode, else the channel provider, else `none`. */
  human_channel: string;
  /** The bound external channel, whether or not it won the mode. */
  channel_provider: string | null;
}

/** `persist.bot_mode`, but only a value validation accepts. */
function pinnedBotMode(config: FactoryConfig | null): 'native-bot' | 'external-bot' | 'assistant' | null {
  if (!isPlainObject(config) || !isPlainObject(config.persist)) return null;
  const mode = config.persist.bot_mode;
  return mode === 'native-bot' || mode === 'external-bot' || mode === 'assistant' ? mode : null;
}

/**
 * Resolve where this session answers the human: `assistant` mode always
 * delegates external human IM to the third-party host harness (keeping AMG
 * strictly internal A2A/Inbox); otherwise non-Luna roles run internal-only by
 * default UNLESS they explicitly declare an optional external IM channel or
 * external subscription; Luna follows config > host > binding > native default.
 */
function botFacts(
  config: FactoryConfig | null,
  load: ManifestLoad,
  env: HostEnv,
  identity: string,
  enrollment?: EnrollmentFacts | null,
): BotFacts {
  const pinned = pinnedBotMode(config);
  if (pinned === 'assistant') {
    return { mode: 'assistant', source: 'config', human_channel: 'assistant_host', channel_provider: null };
  }
  const channelProvider = firstString(config?.bind?.channel);
  const roleChannel = roleExternalChannelSpec(config, identity, enrollment);
  if (identity !== DEFAULT_HUMAN_IDENTITY) {
    if (!roleChannel.configured) {
      return { mode: 'internal', source: roleChannel.opted_out ? 'config' : 'default', human_channel: 'none', channel_provider: null };
    }
    const provider = roleChannel.provider ?? channelProvider;
    if (pinned === 'native-bot') {
      return { mode: 'native-bot', source: 'config', human_channel: 'host', channel_provider: provider };
    }
    return {
      mode: 'external-bot',
      source: roleChannel.source === 'enrollment' ? 'binding' : 'config',
      human_channel: provider ?? 'amg',
      channel_provider: provider,
    };
  }
  const host = harnessChannelFacts(load, env).available;
  if (roleChannel.opted_out) {
    return { mode: 'native-bot', source: host ? 'host' : 'config', human_channel: 'host', channel_provider: null };
  }
  let mode: BotMode;
  let source: BotSource;
  if (pinned !== null && (pinned !== 'external-bot' || channelProvider !== null)) {
    mode = pinned;
    source = 'config';
  } else if (host) {
    mode = 'native-bot';
    source = 'host';
  } else if (channelProvider !== null) {
    mode = 'external-bot';
    source = 'binding';
  } else {
    mode = 'native-bot';
    source = 'default';
  }
  const humanChannel = mode === 'native-bot' ? 'host' : (channelProvider ?? 'none');
  return { mode, source, human_channel: humanChannel, channel_provider: channelProvider };
}

interface IdentityFact {
  id: string;
  state_path: string;
  found: boolean;
  phase: 'fresh' | 'resume';
  asset_changed: boolean;
  cursor: unknown;
  payload: Record<string, unknown> | null;
  available: string[];
}

/**
 * The engine's own state-dir rule (`engine/cli.mjs` selectIdentityStateDir): the
 * project record wins, and a state saved next to the process still resumes when
 * the project has no copy of it.
 */
function identityStateDirFor(root: string, identity: string): string {
  const cwdStateDir = defaultIdentityStateDir();
  const projectStateDir = defaultIdentityStateDir(root);
  if (
    projectStateDir !== cwdStateDir
    && !existsSync(identityStatePath(projectStateDir, identity))
    && existsSync(identityStatePath(cwdStateDir, identity))
  ) return cwdStateDir;
  return projectStateDir;
}

/** What this identity left behind; `fresh` is initial setup, never a failure. */
function identityFacts(root: string, identity: string, assetPath: string | null): IdentityFact {
  const resumed = resumeIdentity({ stateDir: identityStateDirFor(root, identity), identity, assetPath }) as {
    found?: boolean;
    state_path: string;
    available?: string[];
    asset_changed?: boolean;
    state?: Record<string, unknown>;
  };
  const found = resumed.found === true;
  return {
    id: identity,
    state_path: resumed.state_path,
    found,
    phase: found ? 'resume' : 'fresh',
    asset_changed: resumed.asset_changed === true,
    cursor: found && resumed.state ? (resumed.state.cursor ?? null) : null,
    payload: found && resumed.state && isPlainObject(resumed.state.payload) ? resumed.state.payload : null,
    available: Array.isArray(resumed.available) ? resumed.available : [],
  };
}

// ------------------------------------------------------------ persist reconcile

export interface AmgToolCallResult {
  ok: boolean;
  status: number;
  data?: unknown;
  error?: string;
  unsupported?: boolean;
}

export interface AmgReconcileTransport {
  callTool(
    toolName: string,
    args: Record<string, unknown>,
    options?: { bearerToken?: string },
  ): Promise<AmgToolCallResult>;
  listApps(): Promise<AmgToolCallResult>;
  getInboxCredential?(inboxId: string): Promise<string | null>;
  listTasks?(): Promise<AmgToolCallResult>;
}

function isUnsupportedToolResponse(status: number, errorText: string): boolean {
  if (status === 501) return true;
  if (/unknown[_ ]tool|tool_not_found|unknown timer tool|unsupported tool|no such tool|method not allowed/i.test(errorText)) {
    return true;
  }
  if (status === 404 && !/inbox|timer|subscription|session/i.test(errorText)) {
    return true;
  }
  return false;
}

function extractHttpError(status: number, bodyText: string, parsed: unknown): string {
  if (isPlainObject(parsed) && typeof parsed.error === 'string' && parsed.error.trim() !== '') {
    return parsed.error.trim();
  }
  const trimmed = bodyText.trim();
  return trimmed !== '' ? trimmed : `HTTP ${status}`;
}

export function createHttpAmgTransport(
  gatewayUrl: string,
  sessionId: string,
  fetchImpl: typeof fetch = fetch,
): AmgReconcileTransport {
  return {
    async callTool(toolName, args, options) {
      const url = new URL(`/api/v1/tools/${encodeURIComponent(toolName)}`, gatewayUrl);
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        'X-AMG-Session-ID': sessionId,
      };
      if (options?.bearerToken) {
        headers.authorization = `Bearer ${options.bearerToken}`;
      }
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(args ?? {}),
          redirect: 'error',
          signal: AbortSignal.timeout(10_000),
        });
      } catch (cause) {
        return { ok: false, status: 0, error: describeUnknown(cause) };
      }
      const text = await response.text();
      let parsed: unknown = null;
      if (text.trim() !== '') {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = null;
        }
      }
      if (!response.ok) {
        const error = extractHttpError(response.status, text, parsed);
        return {
          ok: false,
          status: response.status,
          error,
          unsupported: isUnsupportedToolResponse(response.status, error),
        };
      }
      return { ok: true, status: response.status, data: parsed };
    },

    async listApps() {
      const url = new URL('/api/v1/apps', gatewayUrl);
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: 'GET',
          redirect: 'error',
          signal: AbortSignal.timeout(10_000),
        });
      } catch (cause) {
        return { ok: false, status: 0, error: describeUnknown(cause) };
      }
      const text = await response.text();
      let parsed: unknown = null;
      if (text.trim() !== '') {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = null;
        }
      }
      if (!response.ok) {
        return { ok: false, status: response.status, error: extractHttpError(response.status, text, parsed) };
      }
      return { ok: true, status: response.status, data: parsed };
    },

    async getInboxCredential(inboxId: string): Promise<string | null> {
      try {
        const url = new URL(`/api/v1/apps/inbox/resources/${encodeURIComponent(inboxId)}/credential`, gatewayUrl);
        const response = await fetchImpl(url, {
          method: 'GET',
          redirect: 'error',
          signal: AbortSignal.timeout(5_000),
        });
        if (!response.ok) return null;
        const parsed = objOrEmpty(await response.json());
        return firstString(parsed.token);
      } catch {
        return null;
      }
    },
  };
}

interface AmgCondition {
  path: string;
  op: string;
  value: unknown;
}

const AMG_FILTER_OPS = new Set(['eq', 'in', 'exists', 'gte', 'lte', 'prefix']);

function normalizeAmgCondition(entry: unknown): AmgCondition | null {
  if (!isPlainObject(entry)) return null;
  const path = firstString(entry.path) ?? firstString(entry.field);
  const op = firstString(entry.op) ?? firstString(entry.operator);
  if (path === null || op === null) return null;
  return { path, op, value: entry.value };
}

function normalizeAmgFilters(raw: unknown): AmgCondition[] | undefined {
  if (raw === undefined) return undefined;
  if (Array.isArray(raw)) {
    const conditions = raw.map(normalizeAmgCondition).filter((item): item is AmgCondition => item !== null);
    return conditions;
  }
  if (!isPlainObject(raw)) return undefined;
  const single = normalizeAmgCondition(raw);
  if (single !== null) return [single];
  const conditions: AmgCondition[] = [];
  for (const [key, value] of Object.entries(raw)) {
    if (Array.isArray(value)) {
      conditions.push({ path: key, op: 'in', value });
    } else if (isPlainObject(value)) {
      const entries = Object.entries(value);
      if (entries.length === 1 && AMG_FILTER_OPS.has(entries[0]![0])) {
        conditions.push({ path: key, op: entries[0]![0], value: entries[0]![1] });
      } else {
        conditions.push({ path: key, op: 'eq', value });
      }
    } else {
      conditions.push({ path: key, op: 'eq', value });
    }
  }
  return conditions;
}

function canonicalFiltersJson(raw: unknown): string {
  const normalized = normalizeAmgFilters(raw) ?? [];
  const sorted = [...normalized].sort((a, b) =>
    `${a.path}\u0000${a.op}\u0000${stableJson(a.value)}`.localeCompare(`${b.path}\u0000${b.op}\u0000${stableJson(b.value)}`));
  return stableJson(sorted);
}

interface RemoteInbox {
  id: string;
  name: string;
  channel: string;
  owner_id: string | null;
  status: string;
}

function extractRemoteInboxes(data: unknown): RemoteInbox[] {
  const items = Array.isArray(data)
    ? data
    : isPlainObject(data) && Array.isArray(data.inboxes)
      ? data.inboxes
      : [];
  const out: RemoteInbox[] = [];
  for (const raw of items) {
    if (!isPlainObject(raw)) continue;
    const id = firstString(raw.id);
    if (id === null) continue;
    const status = firstString(raw.status) ?? 'active';
    if (status === 'closed') continue;
    out.push({
      id,
      name: firstString(raw.name) ?? id,
      channel: firstString(raw.channel) ?? `inbox.${id}`,
      owner_id: firstString(raw.owner_id),
      status,
    });
  }
  return out;
}

function extractInboxesFromApps(data: unknown): RemoteInbox[] {
  const apps = Array.isArray(data)
    ? data
    : isPlainObject(data) && Array.isArray(data.apps)
      ? data.apps
      : [];
  for (const app of apps) {
    if (!isPlainObject(app)) continue;
    const appId = firstString(app.id) ?? firstString(app.app_id);
    if (appId !== 'inbox') continue;
    const resources = Array.isArray(app.resources) ? app.resources : [];
    return extractRemoteInboxes(resources);
  }
  return [];
}

function extractRemoteSubscriptions(data: unknown): Record<string, unknown>[] {
  const list = Array.isArray(data)
    ? data
    : isPlainObject(data) && Array.isArray(data.subscriptions)
      ? data.subscriptions
      : [];
  return list.filter(isPlainObject);
}

function isActiveInSessionSub(sub: Record<string, unknown>): boolean {
  const status = firstString(sub.status);
  if (status !== null && status !== 'active') return false;
  if (sub.enabled === false) return false;
  const mode = firstString(sub.mode);
  if (mode !== null && mode !== 'in-session' && mode !== 'in_session') return false;
  return true;
}

function isTimerManagedSub(sub: Record<string, unknown>): boolean {
  const app = firstString(sub.app) ?? firstString(sub.app_id);
  const id = firstString(sub.id) ?? '';
  return app === 'timer' || id.startsWith('timer.sub.');
}

const TERMINAL_TASK_STATUSES = new Set([
  'completed',
  'failed',
  'cancelled',
  'canceled',
  'done',
  'closed',
  'expired',
  'ended',
  'rejected',
]);

function isTerminalTaskStatus(status: string | null | undefined): boolean {
  return typeof status === 'string' && TERMINAL_TASK_STATUSES.has(status.trim().toLowerCase());
}

/**
 * Extracts the `tsk*` id from a `task.rcpt.tsk*` subscription (whether encoded
 * in `channel`, `id`, `topic`, or `resource_id`).
 */
export function extractTaskReceiptId(sub: Record<string, unknown>): string | null {
  for (const candidate of [sub.channel, sub.id, sub.topic, sub.resource_id]) {
    if (typeof candidate !== 'string') continue;
    const match = /^task\.rcpt\.(tsk[A-Za-z0-9_-]*)$/i.exec(candidate.trim());
    if (match) return match[1]!;
  }
  return null;
}

function isStaleTaskReceiptSub(sub: Record<string, unknown>, activeTaskIds: Set<string> | null): boolean {
  const taskId = extractTaskReceiptId(sub);
  if (taskId === null) return false;
  if (sub.task_completed === true || sub.stale === true) return true;
  for (const field of [sub.task_status, sub.task_state, sub.receipt_status, sub.state]) {
    if (isTerminalTaskStatus(firstString(field))) return true;
  }
  if (activeTaskIds !== null) {
    return !activeTaskIds.has(taskId);
  }
  return false;
}

export interface AmgTaskFact {
  task_id: string;
  status: string;
  title: string | null;
  receiver: string | null;
  sender: string | null;
  request_id: string | null;
  issue: string | null;
  updated_at: string | null;
  source: 'amg_task_list' | 'local_state';
}

function parseAmgTaskRecord(raw: unknown, source: 'amg_task_list' | 'local_state'): AmgTaskFact | null {
  if (!isPlainObject(raw)) return null;
  const taskId = firstString(raw.task_id) ?? firstString(raw.id) ?? firstString(raw.address);
  if (taskId === null) return null;
  const status = firstString(raw.status) ?? firstString(raw.state) ?? 'running';
  if (isTerminalTaskStatus(status)) return null;
  const dataObj = isPlainObject(raw.data) ? raw.data : {};
  return {
    task_id: taskId,
    status,
    title: firstString(raw.title) ?? firstString(raw.summary),
    receiver: firstString(raw.receiver) ?? firstString(raw.assignee) ?? firstString(raw.owner),
    sender: firstString(raw.sender) ?? firstString(raw.requester),
    request_id: firstString(raw.request_id) ?? firstString(dataObj.request_id) ?? firstString(raw.intent_id),
    issue: firstString(raw.issue) ?? firstString(dataObj.issue) ?? firstString(raw.task_key),
    updated_at: firstString(raw.updated_at) ?? firstString(raw.created_at),
    source,
  };
}

function extractAmgTasksList(data: unknown): AmgTaskFact[] {
  const rawList = Array.isArray(data)
    ? data
    : isPlainObject(data) && Array.isArray(data.tasks)
      ? data.tasks
      : isPlainObject(data) && Array.isArray(data.items)
        ? data.items
        : [];
  const out: AmgTaskFact[] = [];
  for (const item of rawList) {
    const parsed = parseAmgTaskRecord(item, 'amg_task_list');
    if (parsed !== null) out.push(parsed);
  }
  return out;
}

async function fetchLiveAmgTasks(
  transport: AmgReconcileTransport,
): Promise<{ available: boolean; tasks: AmgTaskFact[]; detail: string | null }> {
  const res = transport.listTasks
    ? await transport.listTasks()
    : await transport.callTool('amg_task_list', { status: 'active' });
  if (res.ok) {
    return { available: true, tasks: extractAmgTasksList(res.data), detail: null };
  }
  if (res.unsupported && !transport.listTasks) {
    const fallback = await transport.callTool('amg_tasks', { status: 'active' });
    if (fallback.ok) {
      return { available: true, tasks: extractAmgTasksList(fallback.data), detail: null };
    }
    return {
      available: false,
      tasks: [],
      detail: fallback.unsupported
        ? 'amg_task_list unsupported on gateway'
        : (fallback.error ?? `HTTP ${fallback.status}`),
    };
  }
  return {
    available: false,
    tasks: [],
    detail: res.unsupported ? 'amg_task_list unsupported on gateway' : (res.error ?? `HTTP ${res.status}`),
  };
}

function readLocalAmgTasks(root: string, identity: IdentityFact): AmgTaskFact[] {
  const byId = new Map<string, AmgTaskFact>();
  const addEntry = (raw: unknown): void => {
    const parsed = parseAmgTaskRecord(raw, 'local_state');
    if (parsed !== null && !byId.has(parsed.task_id)) {
      byId.set(parsed.task_id, parsed);
    }
  };
  const cursorObj = isPlainObject(identity.cursor) ? identity.cursor : null;
  const payloadObj = isPlainObject(identity.payload) ? identity.payload : null;

  for (const listCandidate of [
    cursorObj?.active_tasks,
    payloadObj?.active_tasks,
    payloadObj?.amg_tasks,
  ]) {
    if (Array.isArray(listCandidate)) {
      for (const item of listCandidate) addEntry(item);
    } else if (isPlainObject(listCandidate)) {
      for (const [key, item] of Object.entries(listCandidate)) {
        if (isPlainObject(item)) {
          addEntry({ id: key, ...item });
        }
      }
    }
  }

  if (payloadObj && isPlainObject(payloadObj.task_owners)) {
    for (const [intentId, item] of Object.entries(payloadObj.task_owners)) {
      if (!isPlainObject(item)) continue;
      const address = firstString(item.address);
      if (address === null) continue;
      addEntry({
        task_id: firstString(item.task_id) ?? address,
        status: firstString(item.status) ?? 'running',
        title: firstString(item.title) ?? intentId,
        receiver: firstString(item.receiver) ?? address,
        request_id: firstString(item.intent_id) ?? intentId,
        updated_at: firstString(item.updated_at) ?? firstString(item.created_at),
      });
    }
  }

  const localTasksFile = join(root, '.factory-state', 'amg-tasks.json');
  if (existsSync(localTasksFile)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(localTasksFile, 'utf8'));
      const list = Array.isArray(parsed)
        ? parsed
        : isPlainObject(parsed) && Array.isArray(parsed.tasks)
          ? parsed.tasks
          : [];
      for (const item of list) addEntry(item);
    } catch {
      // Ignore corrupt optional local cache.
    }
  }

  return [...byId.values()].sort((a, b) => a.task_id.localeCompare(b.task_id));
}

export interface WatcherHealthEntry {
  id: string;
  type: PersistWatcherType;
  label: string | null;
  owner: string | null;
  inbox: string | null;
  enabled: boolean;
  status: 'healthy' | 'unhealthy' | 'disabled' | 'unknown';
  ok: boolean;
  checks: {
    service?: { ok: boolean; detail: string };
    health_cmd?: { ok: boolean; exit_code: number | null; detail: string };
    log_tail?: { ok: boolean; path: string; recent_errors: string[] };
  };
  detail: string;
}

export interface WatchersHealthSummary {
  total: number;
  enabled: number;
  healthy: number;
  unhealthy: number;
  disabled: number;
  unknown: number;
  watchers: WatcherHealthEntry[];
}

const LOG_ERROR_PATTERN = /(?:error|fail(?:ed|ure)?|exited\s+[1-9]\d*|connection\s+closed|timed?\s*out|refused|401\b|403\b|500\b|exception|panic)/i;

function expandHomePath(rawPath: string, env: HostEnv): string {
  if (rawPath === '~') return env.HOME || homedir();
  if (rawPath.startsWith('~/')) return join(env.HOME || homedir(), rawPath.slice(2));
  return rawPath;
}

function inspectWatcherLogTail(rawLogPath: string, root: string, env: HostEnv): { ok: boolean; path: string; recent_errors: string[] } {
  const expanded = expandHomePath(rawLogPath, env);
  const fullPath = expanded.startsWith('/') ? expanded : resolve(root, expanded);
  if (!existsSync(fullPath)) {
    return { ok: true, path: fullPath, recent_errors: [] };
  }
  try {
    const content = readFileSync(fullPath, 'utf8');
    const tail = content.length > 8192 ? content.slice(-8192) : content;
    const lines = tail
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const recent = lines.slice(-15);
    const errors = recent.filter((line) => LOG_ERROR_PATTERN.test(line)).slice(-5);
    return { ok: errors.length === 0, path: fullPath, recent_errors: errors };
  } catch (cause) {
    return { ok: false, path: fullPath, recent_errors: [`unreadable log: ${describeUnknown(cause)}`] };
  }
}

export async function evaluateWatchersHealth(
  root: string,
  watchers: readonly NormalizedPersistentWatcher[],
  options: {
    env?: HostEnv;
    runner?: WatcherCommandRunner;
    platform?: NodeJS.Platform;
  } = {},
): Promise<WatchersHealthSummary> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const runner: WatcherCommandRunner = options.runner ?? ((argv, cwd) => runProcess(argv, cwd, 5000));
  const entries: WatcherHealthEntry[] = [];

  for (const watcher of watchers) {
    if (!watcher.enabled) {
      entries.push({
        id: watcher.id,
        type: watcher.type,
        label: watcher.label ?? null,
        owner: watcher.owner ?? null,
        inbox: watcher.inbox ?? null,
        enabled: false,
        status: 'disabled',
        ok: true,
        checks: {},
        detail: 'disabled in factory.yaml',
      });
      continue;
    }

    const checks: WatcherHealthEntry['checks'] = {};
    const details: string[] = [];
    let anyCheckRan = false;
    let anyFailed = false;

    if (watcher.type === 'launchd' && watcher.label) {
      if (platform === 'darwin') {
        anyCheckRan = true;
        const res = await runner(['launchctl', 'list', watcher.label], root);
        if (res.spawnError || res.timedOut || res.exitCode !== 0) {
          anyFailed = true;
          const reason = res.spawnError ?? (res.timedOut ? 'launchctl timed out' : (res.stderr.trim() || `exit ${res.exitCode}`));
          checks.service = { ok: false, detail: `launchd service ${watcher.label} not loaded/healthy: ${reason}` };
          details.push(checks.service.detail);
        } else {
          const exitMatch = /"LastExitStatus"\s*=\s*(-?\d+)/.exec(res.stdout);
          const lastExit = exitMatch ? Number(exitMatch[1]) : 0;
          if (lastExit !== 0) {
            anyFailed = true;
            checks.service = { ok: false, detail: `launchd ${watcher.label} LastExitStatus=${lastExit}` };
            details.push(checks.service.detail);
          } else {
            checks.service = { ok: true, detail: `launchd ${watcher.label} loaded (LastExitStatus=0)` };
          }
        }
      } else {
        details.push(`launchd check skipped on platform ${platform}`);
      }
    } else if (watcher.type === 'systemd' && watcher.label) {
      if (platform === 'linux' || options.runner !== undefined) {
        anyCheckRan = true;
        const res = await runner(['systemctl', 'is-active', watcher.label], root);
        const active = !res.spawnError && !res.timedOut && res.exitCode === 0 && res.stdout.trim() === 'active';
        if (!active) {
          anyFailed = true;
          const reason = res.spawnError ?? (res.timedOut ? 'systemctl timed out' : (res.stdout.trim() || res.stderr.trim() || `exit ${res.exitCode}`));
          checks.service = { ok: false, detail: `systemd unit ${watcher.label} inactive: ${reason}` };
          details.push(checks.service.detail);
        } else {
          checks.service = { ok: true, detail: `systemd unit ${watcher.label} active` };
        }
      } else {
        details.push(`systemd check skipped on platform ${platform}`);
      }
    } else if (watcher.type === 'agent') {
      anyCheckRan = true;
      const roleId = watcher.owner ?? watcher.id;
      const state = SAFE_IDENTITY_ID.test(roleId) ? readIdentityState(join(root, '.factory-state'), roleId) : null;
      const hasSession = isPlainObject(state) && isPlainObject(state.session) && firstString(state.session.owner_id) !== null;
      if (!hasSession) {
        anyFailed = true;
        checks.service = { ok: false, detail: `watcher agent identity "${roleId}" has no enrolled session` };
        details.push(checks.service.detail);
      } else {
        checks.service = { ok: true, detail: `watcher agent identity "${roleId}" enrolled` };
      }
    }

    if (watcher.health_cmd) {
      anyCheckRan = true;
      const res = await runner(['sh', '-c', watcher.health_cmd], root);
      const ok = !res.spawnError && !res.timedOut && res.exitCode === 0;
      const msg = res.spawnError
        ?? (res.timedOut ? 'health_cmd timed out' : ((res.stderr.trim() || res.stdout.trim()).split('\n').pop() ?? `exit ${res.exitCode}`));
      checks.health_cmd = {
        ok,
        exit_code: res.exitCode,
        detail: ok ? (msg || 'exit 0') : `health_cmd failed: ${msg}`,
      };
      if (!ok) {
        anyFailed = true;
        details.push(checks.health_cmd.detail);
      }
    }

    if (watcher.log_path) {
      anyCheckRan = true;
      const logCheck = inspectWatcherLogTail(watcher.log_path, root, env);
      checks.log_tail = logCheck;
      if (!logCheck.ok) {
        anyFailed = true;
        details.push(`recent log errors in ${logCheck.path}: ${logCheck.recent_errors[logCheck.recent_errors.length - 1]}`);
      }
    }

    const status: WatcherHealthEntry['status'] = anyFailed
      ? 'unhealthy'
      : anyCheckRan
        ? 'healthy'
        : 'unknown';
    entries.push({
      id: watcher.id,
      type: watcher.type,
      label: watcher.label ?? null,
      owner: watcher.owner ?? null,
      inbox: watcher.inbox ?? null,
      enabled: true,
      status,
      ok: status === 'healthy',
      checks,
      detail: details.length > 0 ? details.join('; ') : (status === 'healthy' ? 'ok' : 'no health check configured'),
    });
  }

  return {
    total: entries.length,
    enabled: entries.filter((e) => e.enabled).length,
    healthy: entries.filter((e) => e.status === 'healthy').length,
    unhealthy: entries.filter((e) => e.status === 'unhealthy').length,
    disabled: entries.filter((e) => e.status === 'disabled').length,
    unknown: entries.filter((e) => e.status === 'unknown').length,
    watchers: entries,
  };
}

function extractRemoteTimers(data: unknown): Record<string, unknown>[] {
  const list = Array.isArray(data)
    ? data
    : isPlainObject(data) && Array.isArray(data.timers)
      ? data.timers
      : [];
  return list.filter((entry): entry is Record<string, unknown> => {
    if (!isPlainObject(entry)) return false;
    const status = firstString(entry.status);
    return status === null || status === 'active' || status === 'armed' || status === 'preparing';
  });
}

export interface ReconcileOptions {
  identity?: string | null;
  apply?: boolean;
  env?: HostEnv;
  transport?: AmgReconcileTransport;
  watcherCommandRunner?: WatcherCommandRunner;
  platform?: NodeJS.Platform;
}

export interface ReconcileResult {
  data: Record<string, unknown>;
  lines: string[];
  exitCode: number;
}

/**
 * Reconciles externalized `.factory/factory.yaml` declarations for one
 * persistent identity (named inboxes, subscriptions, and recurring schedules)
 * against the live AMG Gateway. Dry-run by default; `--apply` mutates
 * idempotently.
 */
export async function reconcileOnboarding(
  project: string,
  options: ReconcileOptions = {},
): Promise<ReconcileResult> {
  const root = resolve(project);
  const hostEnv: HostEnv = options.env ?? process.env;
  const apply = options.apply === true;
  const chosen = firstString(options.identity) ?? firstString(hostEnv[IDENTITY_ENV]) ?? DEFAULT_HUMAN_IDENTITY;
  if (!SAFE_IDENTITY_ID.test(chosen)) {
    throw new CliError('invalid_identity', `identity 必须匹配 ${SAFE_IDENTITY_ID.source}：${JSON.stringify(chosen)}`, {
      exitCode: EXIT.usage,
    });
  }

  const configPath = configPathFor(root);
  if (!existsSync(configPath)) {
    throw new CliError('config_missing', `缺少 ${CONFIG_RELATIVE}（项目 ${root}）`, { exitCode: EXIT.usage });
  }
  const raw = await loadMergedConfigRaw(root);
  const issues = validateConfig(raw);
  const errors = errorIssues(issues);
  if (errors.length > 0) {
    throw new CliError('invalid_config', `factory.yaml 校验失败：\n${renderIssues(errors)}`, { exitCode: EXIT.usage });
  }
  const config = raw as FactoryConfig;
  const isAssistantMode = pinnedBotMode(config) === 'assistant';
  const roleChannelForReconcile = roleExternalChannelSpec(config, chosen);
  const skipExternalImSubs = isAssistantMode || roleChannelForReconcile.opted_out;
  const declarations = persistDeclarationsFor(config, chosen);

  const sessionId = resolveAmgSessionId(hostEnv);
  if (sessionId === '' && options.transport === undefined) {
    throw new CliError(
      'amg_session_required',
      `缺少 ${AMG_SESSION_ENV}（或 ${ANTIGRAVITY_SESSION_ENV}）：无法对账当前会话的 AMG 订阅、Inbox 与定时任务。`,
      { exitCode: EXIT.error },
    );
  }
  const transport = options.transport ?? createHttpAmgTransport(amgGatewayUrl(hostEnv), sessionId);

  const agentOwner = declarations.agent?.amg_agent ?? null;
  const defaultLarkResource = firstString(objOrEmpty(objOrEmpty(config.integrations).amg).resource_id);
  const reconcileErrors: string[] = [];
  const warnings: string[] = [];

  // 1. Inboxes
  const inboxResult: {
    source: 'amg_inbox_list' | 'apps_fallback' | 'error';
    ok: Record<string, unknown>[];
    missing: Record<string, unknown>[];
    to_disable: Record<string, unknown>[];
    unmanaged: Record<string, unknown>[];
    created: Record<string, unknown>[];
    duplicates: Record<string, unknown>[];
  } = {
    source: 'amg_inbox_list',
    ok: [],
    missing: [],
    to_disable: [],
    unmanaged: [],
    created: [],
    duplicates: [],
  };

  let remoteInboxes: RemoteInbox[] = [];
  let inboxFetchOk = false;
  let inboxListScoped = false;
  const inboxListRes = await transport.callTool('amg_inbox_list', { status: 'active' });
  if (inboxListRes.ok) {
    remoteInboxes = extractRemoteInboxes(inboxListRes.data);
    inboxFetchOk = true;
    inboxListScoped = true;
  } else if (inboxListRes.unsupported) {
    inboxResult.source = 'apps_fallback';
    const appsRes = await transport.listApps();
    if (appsRes.ok) {
      remoteInboxes = extractInboxesFromApps(appsRes.data);
      inboxFetchOk = true;
    } else {
      inboxResult.source = 'error';
      reconcileErrors.push(`inbox list fallback (/api/v1/apps) failed: ${appsRes.error ?? `HTTP ${appsRes.status}`}`);
    }
  } else {
    inboxResult.source = 'error';
    reconcileErrors.push(`amg_inbox_list failed: ${inboxListRes.error ?? `HTTP ${inboxListRes.status}`}`);
  }

  interface ResolvedInboxRef {
    id: string;
    name: string;
    channel: string;
    token?: string;
  }
  const resolvedInboxes = new Map<string, ResolvedInboxRef>();
  for (const remote of remoteInboxes) {
    const ref: ResolvedInboxRef = { id: remote.id, name: remote.name, channel: remote.channel };
    resolvedInboxes.set(remote.id, ref);
    resolvedInboxes.set(remote.channel, ref);
    if (!resolvedInboxes.has(remote.name) || (agentOwner !== null && remote.owner_id === agentOwner)) {
      resolvedInboxes.set(remote.name, ref);
    }
  }

  const matchedInboxIds = new Set<string>();
  const selectedIdByInboxName = new Map<string, string>();
  const resolvedDeclaredInboxes: { decl: NormalizedPersistentInbox; resolved: ResolvedInboxRef | null }[] = [];

  for (const decl of declarations.inboxes) {
    const byId = decl.id ? remoteInboxes.find((remote) => remote.id === decl.id) : undefined;
    const byNameCandidates = remoteInboxes.filter((remote) => remote.name === decl.name);
    const byName = (agentOwner !== null ? byNameCandidates.find((remote) => remote.owner_id === agentOwner) : undefined)
      ?? byNameCandidates[0];
    const match = byId ?? byName;

    if (match) {
      matchedInboxIds.add(match.id);
      selectedIdByInboxName.set(decl.name, match.id);
      const ref: ResolvedInboxRef = { id: match.id, name: match.name, channel: match.channel };
      resolvedInboxes.set(decl.name, ref);
      if (decl.id) resolvedInboxes.set(decl.id, ref);
      resolvedInboxes.set(match.id, ref);
      resolvedInboxes.set(match.channel, ref);
      inboxResult.ok.push({
        name: decl.name,
        id: match.id,
        channel: match.channel,
        source: decl.source ?? null,
        policy: decl.policy ?? null,
      });
      resolvedDeclaredInboxes.push({ decl, resolved: ref });
      continue;
    }

    if (!inboxFetchOk) {
      inboxResult.missing.push({
        name: decl.name,
        id: decl.id ?? null,
        channel: decl.id ? `inbox.${decl.id}` : null,
        source: decl.source ?? null,
        policy: decl.policy ?? null,
        action: 'create',
        error: 'skipped due to inbox list failure',
      });
      resolvedDeclaredInboxes.push({ decl, resolved: null });
      continue;
    }

    if (apply) {
      const createRes = await transport.callTool('amg_inbox_create', { name: decl.name });
      if (createRes.ok) {
        const body = objOrEmpty(createRes.data);
        const inboxObj = isPlainObject(body.inbox) ? body.inbox : body;
        const createdId = firstString(inboxObj.id) ?? decl.id;
        if (createdId !== null && createdId !== undefined) {
          const channel = firstString(inboxObj.channel) ?? `inbox.${createdId}`;
          const token = firstString(body.token) ?? undefined;
          const ref: ResolvedInboxRef = { id: createdId, name: decl.name, channel, token };
          matchedInboxIds.add(createdId);
          selectedIdByInboxName.set(decl.name, createdId);
          resolvedInboxes.set(decl.name, ref);
          if (decl.id) resolvedInboxes.set(decl.id, ref);
          resolvedInboxes.set(createdId, ref);
          resolvedInboxes.set(channel, ref);
          inboxResult.created.push({
            name: decl.name,
            id: createdId,
            channel,
            source: decl.source ?? null,
            policy: decl.policy ?? null,
          });
          resolvedDeclaredInboxes.push({ decl, resolved: ref });
          continue;
        }
        reconcileErrors.push(`amg_inbox_create(${decl.name}) returned no inbox id`);
      } else {
        reconcileErrors.push(`amg_inbox_create(${decl.name}) failed: ${createRes.error ?? `HTTP ${createRes.status}`}`);
      }
      inboxResult.missing.push({
        name: decl.name,
        id: decl.id ?? null,
        channel: decl.id ? `inbox.${decl.id}` : null,
        source: decl.source ?? null,
        policy: decl.policy ?? null,
        action: 'create',
      });
      resolvedDeclaredInboxes.push({ decl, resolved: null });
    } else {
      inboxResult.missing.push({
        name: decl.name,
        id: decl.id ?? null,
        channel: decl.id ? `inbox.${decl.id}` : null,
        source: decl.source ?? null,
        policy: decl.policy ?? null,
        action: 'create',
      });
      resolvedDeclaredInboxes.push({ decl, resolved: null });
    }
  }

  // Detect duplicate active AMG inboxes sharing the same `name`.
  const inboxesByName = new Map<string, RemoteInbox[]>();
  for (const remote of remoteInboxes) {
    if (!inboxListScoped && agentOwner !== null && remote.owner_id !== agentOwner) continue;
    const list = inboxesByName.get(remote.name) ?? [];
    list.push(remote);
    inboxesByName.set(remote.name, list);
  }
  for (const [name, group] of inboxesByName.entries()) {
    if (group.length <= 1) continue;
    const selectedId = selectedIdByInboxName.get(name) ?? group[0]!.id;
    const ids = group.map((item) => item.id);
    const extraIds = ids.filter((id) => id !== selectedId);
    inboxResult.duplicates.push({
      name,
      count: group.length,
      ids,
      selected_id: selectedId,
      extra_ids: extraIds,
      inboxes: group.map((item) => ({ id: item.id, channel: item.channel, owner_id: item.owner_id })),
    });
    warnings.push(
      `duplicate_active_inbox: inbox "${name}" has ${group.length} active instances (${ids.join(', ')}); selected ${selectedId} — close stale duplicate(s): ${extraIds.join(', ')}`,
    );
  }

  for (const remote of remoteInboxes) {
    if (matchedInboxIds.has(remote.id)) continue;
    if (!inboxListScoped && agentOwner !== null && remote.owner_id !== agentOwner) continue;
    inboxResult.unmanaged.push({
      name: remote.name,
      id: remote.id,
      channel: remote.channel,
      owner_id: remote.owner_id,
    });
  }

  // 2. Subscriptions
  const subResult: {
    ok: Record<string, unknown>[];
    missing: Record<string, unknown>[];
    to_disable: Record<string, unknown>[];
    unmanaged: Record<string, unknown>[];
    created: Record<string, unknown>[];
    disabled: Record<string, unknown>[];
    pruned: Record<string, unknown>[];
  } = {
    ok: [],
    missing: [],
    to_disable: [],
    unmanaged: [],
    created: [],
    disabled: [],
    pruned: [],
  };

  interface DesiredSubscription {
    app: string;
    resource_id?: string;
    channel?: string;
    inbox?: string;
    inbox_id?: string;
    inbox_token?: string;
    filters?: AmgCondition[];
    enable_notify: boolean;
  }

  const resolveInboxRef = (sub: NormalizedPersistentSubscription): ResolvedInboxRef | undefined => {
    if (sub.inbox && resolvedInboxes.has(sub.inbox)) return resolvedInboxes.get(sub.inbox);
    if (sub.channel && resolvedInboxes.has(sub.channel)) return resolvedInboxes.get(sub.channel);
    if (sub.channel?.startsWith('inbox.')) {
      const stripped = sub.channel.slice('inbox.'.length);
      if (resolvedInboxes.has(stripped)) return resolvedInboxes.get(stripped);
    }
    return undefined;
  };

  const desiredSubs: DesiredSubscription[] = [];
  const coveredInboxKeys = new Set<string>();

  for (const sub of declarations.subscriptions) {
    const filters = normalizeAmgFilters(sub.filter);
    if (sub.app === 'inbox') {
      const ref = resolveInboxRef(sub);
      const channel = ref?.channel
        ?? sub.channel
        ?? (sub.inbox?.startsWith('inbox.') ? sub.inbox : undefined);
      const inboxId = ref?.id ?? (channel?.startsWith('inbox.') ? channel.slice('inbox.'.length) : undefined);
      if (ref) {
        coveredInboxKeys.add(ref.id);
        coveredInboxKeys.add(ref.name);
        coveredInboxKeys.add(ref.channel);
      }
      if (sub.inbox) coveredInboxKeys.add(sub.inbox);
      if (channel) coveredInboxKeys.add(channel);
      desiredSubs.push({
        app: 'inbox',
        ...(channel ? { channel } : {}),
        ...(sub.inbox ? { inbox: sub.inbox } : ref ? { inbox: ref.name } : {}),
        ...(inboxId ? { inbox_id: inboxId } : {}),
        ...(ref?.token ? { inbox_token: ref.token } : {}),
        ...(filters !== undefined ? { filters } : {}),
        enable_notify: sub.enable_notify,
      });
    } else if (!skipExternalImSubs) {
      const roleChannelObj = declarations.agent?.channel && typeof declarations.agent.channel === 'object'
        ? declarations.agent.channel
        : null;
      const roleChannelProvider = roleChannelObj?.provider ?? (roleChannelObj?.resource_id ? 'lark' : undefined);
      const roleChannelResourceId = roleChannelObj?.resource_id && (roleChannelProvider === undefined || roleChannelProvider === sub.app)
        ? roleChannelObj.resource_id
        : undefined;
      const resourceId = sub.resource_id
        ?? roleChannelResourceId
        ?? (sub.app === 'lark' && chosen === DEFAULT_HUMAN_IDENTITY ? defaultLarkResource ?? undefined : undefined);
      desiredSubs.push({
        app: sub.app,
        ...(resourceId ? { resource_id: resourceId } : {}),
        ...(sub.channel ? { channel: sub.channel } : {}),
        ...(filters !== undefined ? { filters } : {}),
        enable_notify: sub.enable_notify,
      });
    }
  }

  for (const { decl, resolved } of resolvedDeclaredInboxes) {
    const alreadyCovered = coveredInboxKeys.has(decl.name)
      || (decl.id !== undefined && coveredInboxKeys.has(decl.id))
      || (resolved !== null && (coveredInboxKeys.has(resolved.id) || coveredInboxKeys.has(resolved.channel)));
    if (alreadyCovered) continue;
    const channel = resolved?.channel ?? (decl.id ? `inbox.${decl.id}` : undefined);
    const inboxId = resolved?.id ?? decl.id;
    desiredSubs.push({
      app: 'inbox',
      inbox: decl.name,
      ...(channel ? { channel } : {}),
      ...(inboxId ? { inbox_id: inboxId } : {}),
      ...(resolved?.token ? { inbox_token: resolved.token } : {}),
      enable_notify: true,
    });
  }

  let activeSubs: Record<string, unknown>[] = [];
  let subFetchOk = false;
  const subsRes = await transport.callTool('amg_subscriptions', {});
  if (subsRes.ok) {
    activeSubs = extractRemoteSubscriptions(subsRes.data).filter(isActiveInSessionSub);
    subFetchOk = true;
  } else {
    reconcileErrors.push(`amg_subscriptions failed: ${subsRes.error ?? `HTTP ${subsRes.status}`}`);
  }

  const matchedSubIds = new Set<string>();
  const handledSubIds = new Set<string>();
  const stripInboxPrefix = (val: string | null | undefined): string | null => {
    if (!val) return null;
    return val.startsWith('inbox.') ? val.slice('inbox.'.length) : val;
  };
  const matchesDesiredSub = (remote: Record<string, unknown>, desired: DesiredSubscription): boolean => {
    const remoteApp = firstString(remote.app) ?? firstString(remote.app_id);
    if (remoteApp !== desired.app) return false;
    const remoteChannel = firstString(remote.channel);
    const remoteResource = firstString(remote.resource_id);
    if (desired.app === 'inbox') {
      if (!desired.channel && !desired.inbox_id) return false;
      const desiredInboxId = desired.inbox_id ?? stripInboxPrefix(desired.channel);
      const remoteInboxId = firstString(remote.inbox_id) ?? remoteResource ?? stripInboxPrefix(remoteChannel);
      const channelMatch = (desired.channel !== undefined && remoteChannel === desired.channel)
        || (desiredInboxId !== null && remoteInboxId !== null && remoteInboxId === desiredInboxId);
      if (!channelMatch) return false;
    } else {
      if (desired.channel !== undefined) {
        if ((remoteChannel ?? '') !== desired.channel) return false;
      }
      if (desired.resource_id !== undefined) {
        const resourceMatch = remoteResource === desired.resource_id
          || (remoteResource === null && (remoteChannel === desired.resource_id || remoteChannel === `${desired.app}.${desired.resource_id}`));
        if (!resourceMatch) return false;
      }
    }
    const remoteNotify = typeof remote['enable-notify'] === 'boolean'
      ? remote['enable-notify']
      : typeof remote.enable_notify === 'boolean'
        ? remote.enable_notify
        : typeof remote.notify === 'boolean'
          ? remote.notify
          : true;
    if (remoteNotify !== desired.enable_notify) return false;
    const remoteFiltersRaw = remote.filters !== undefined ? remote.filters : remote.filter;
    if (canonicalFiltersJson(remoteFiltersRaw) !== canonicalFiltersJson(desired.filters)) return false;
    return true;
  };

  const unsubscribeRemoteSub = async (
    remote: Record<string, unknown>,
    reason: string,
  ): Promise<boolean> => {
    const subId = firstString(remote.id);
    if (!subId) return false;
    const unsubRes = await transport.callTool('amg_unsubscribe', { id: subId });
    if (unsubRes.ok) {
      const entry = {
        subscription_id: subId,
        app: firstString(remote.app) ?? firstString(remote.app_id),
        channel: firstString(remote.channel),
        resource_id: firstString(remote.resource_id),
        reason,
      };
      subResult.disabled.push(entry);
      subResult.pruned.push(entry);
      return true;
    }
    if (!unsubRes.unsupported) {
      reconcileErrors.push(`amg_unsubscribe(${subId}) failed: ${unsubRes.error ?? `HTTP ${unsubRes.status}`}`);
    } else {
      warnings.push(`unsubscribe_unsupported: cannot auto-prune ${subId} (${reason})`);
    }
    return false;
  };

  for (const desired of desiredSubs) {
    const summary: Record<string, unknown> = {
      app: desired.app,
      ...(desired.resource_id ? { resource_id: desired.resource_id } : {}),
      ...(desired.channel ? { channel: desired.channel } : {}),
      ...(desired.inbox ? { inbox: desired.inbox } : {}),
      enable_notify: desired.enable_notify,
    };
    const matches = subFetchOk
      ? activeSubs.filter((remote) => {
        const subId = firstString(remote.id);
        if (subId && matchedSubIds.has(subId)) return false;
        return matchesDesiredSub(remote, desired);
      })
      : [];
    if (matches.length > 0) {
      const primary = matches[0]!;
      const subId = firstString(primary.id);
      if (subId) {
        matchedSubIds.add(subId);
        handledSubIds.add(subId);
      }
      subResult.ok.push({ ...summary, subscription_id: subId });
      // Prune duplicate active subscriptions matching the exact same spec.
      for (const extra of matches.slice(1)) {
        const extraId = firstString(extra.id);
        if (extraId) handledSubIds.add(extraId);
        if (apply) {
          const ok = await unsubscribeRemoteSub(extra, 'duplicate');
          if (!ok) {
            subResult.to_disable.push({ ...summary, subscription_id: extraId, reason: 'duplicate' });
          }
        } else {
          subResult.to_disable.push({ ...summary, subscription_id: extraId, reason: 'duplicate' });
        }
      }
      continue;
    }

    if (!subFetchOk) {
      subResult.missing.push({ ...summary, action: 'subscribe', error: 'skipped due to amg_subscriptions failure' });
      continue;
    }

    if (!apply) {
      subResult.missing.push({ ...summary, action: 'subscribe' });
      continue;
    }

    if (desired.app === 'inbox' && !desired.channel) {
      const msg = `cannot subscribe inbox ${desired.inbox ?? '(unknown)'}: inbox channel unresolved`;
      reconcileErrors.push(msg);
      subResult.missing.push({ ...summary, action: 'subscribe', error: msg });
      continue;
    }

    const payload: Record<string, unknown> = {
      app: desired.app,
      mode: 'in-session',
      'enable-notify': desired.enable_notify,
    };
    if (desired.resource_id) payload.resource_id = desired.resource_id;
    if (desired.channel) payload.channel = desired.channel;
    if (desired.filters && desired.filters.length > 0) payload.filters = desired.filters;

    let subCall = await transport.callTool(
      'amg_subscribe',
      payload,
      desired.inbox_token ? { bearerToken: desired.inbox_token } : undefined,
    );
    if (
      !subCall.ok
      && desired.app === 'inbox'
      && (subCall.status === 401 || subCall.status === 403)
      && !desired.inbox_token
      && desired.inbox_id
      && transport.getInboxCredential
    ) {
      const token = await transport.getInboxCredential(desired.inbox_id);
      if (token) {
        subCall = await transport.callTool('amg_subscribe', payload, { bearerToken: token });
      }
    }

    if (subCall.ok) {
      const createdObj = objOrEmpty(subCall.data);
      const createdId = firstString(createdObj.id) ?? firstString(objOrEmpty(createdObj.subscription).id);
      if (createdId) {
        matchedSubIds.add(createdId);
        handledSubIds.add(createdId);
      }
      subResult.created.push({ ...summary, subscription_id: createdId });
    } else {
      const errMsg = `amg_subscribe(${desired.app}${desired.channel ? `:${desired.channel}` : desired.resource_id ? `:${desired.resource_id}` : ''}) failed: ${subCall.error ?? `HTTP ${subCall.status}`}`;
      reconcileErrors.push(errMsg);
      subResult.missing.push({ ...summary, action: 'subscribe', error: errMsg });
    }
  }

  // Only query active AMG tasks during reconcile if task.rcpt.tsk* subscriptions exist.
  const hasReceiptSubs = activeSubs.some((remote) => {
    const subId = firstString(remote.id);
    if (subId && handledSubIds.has(subId)) return false;
    return extractTaskReceiptId(remote) !== null;
  });
  let activeTaskIds: Set<string> | null = null;
  if (hasReceiptSubs) {
    const liveTasksRes = await fetchLiveAmgTasks(transport);
    if (liveTasksRes.available) {
      activeTaskIds = new Set(liveTasksRes.tasks.map((task) => task.task_id));
    }
  }

  for (const remote of activeSubs) {
    const subId = firstString(remote.id);
    if (subId && handledSubIds.has(subId)) continue;
    if (isTimerManagedSub(remote)) continue;
    const taskReceiptId = extractTaskReceiptId(remote);
    if (taskReceiptId !== null) {
      if (isStaleTaskReceiptSub(remote, activeTaskIds)) {
        if (apply) {
          const ok = await unsubscribeRemoteSub(remote, 'stale_task_receipt');
          if (!ok) {
            subResult.to_disable.push({
              subscription_id: subId,
              task_id: taskReceiptId,
              app: firstString(remote.app) ?? firstString(remote.app_id),
              channel: firstString(remote.channel),
              reason: 'stale_task_receipt',
            });
          }
        } else {
          subResult.to_disable.push({
            subscription_id: subId,
            task_id: taskReceiptId,
            app: firstString(remote.app) ?? firstString(remote.app_id),
            channel: firstString(remote.channel),
            reason: 'stale_task_receipt',
          });
        }
        continue;
      }
      if (activeTaskIds !== null && activeTaskIds.has(taskReceiptId)) {
        // Active in-flight AMG task receipt: keep quietly out of unmanaged drift.
        continue;
      }
    }
    subResult.unmanaged.push({
      subscription_id: subId,
      app: firstString(remote.app) ?? firstString(remote.app_id),
      channel: firstString(remote.channel),
      resource_id: firstString(remote.resource_id),
    });
  }

  // 3. Schedules
  const scheduleResult: {
    supported: boolean;
    status: 'ok' | 'timer_list_unsupported' | 'error';
    ok: Record<string, unknown>[];
    missing: Record<string, unknown>[];
    to_disable: Record<string, unknown>[];
    unmanaged: Record<string, unknown>[];
    created: Record<string, unknown>[];
    disabled: Record<string, unknown>[];
  } = {
    supported: true,
    status: 'ok',
    ok: [],
    missing: [],
    to_disable: [],
    unmanaged: [],
    created: [],
    disabled: [],
  };

  const timerListRes = await transport.callTool('amg_timer_list', { status: 'active' });
  if (!timerListRes.ok && timerListRes.unsupported) {
    scheduleResult.supported = false;
    scheduleResult.status = 'timer_list_unsupported';
    warnings.push('timer_list_unsupported: AMG gateway does not expose amg_timer_list; skipping timer reconciliation to avoid duplicate timers');
  } else if (!timerListRes.ok) {
    scheduleResult.status = 'error';
    reconcileErrors.push(`amg_timer_list failed: ${timerListRes.error ?? `HTTP ${timerListRes.status}`}`);
  } else {
    const activeTimers = extractRemoteTimers(timerListRes.data);
    const managedTimerIds = new Set<string>();

    const isTimerStaleSession = (timer: Record<string, unknown>): boolean => {
      const target = firstString(timer.target) ?? 'session';
      if (target !== 'session' || sessionId === '') return false;
      const boundSession = firstString(timer.session_id) ?? firstString(timer.target_session_id);
      return boundSession !== null && boundSession !== sessionId;
    };

    const timerTimezoneMatches = (timer: Record<string, unknown>, decl: NormalizedPersistentSchedule): boolean => {
      if (decl.timezone === undefined) return true;
      const remoteTz = firstString(timer.timezone) ?? firstString(timer.tz);
      return remoteTz === decl.timezone;
    };

    const timerDeclaredDataCompatible = (timer: Record<string, unknown>, decl: NormalizedPersistentSchedule): boolean => {
      if (!decl.data || Object.keys(decl.data).length === 0) return true;
      const timerData = isPlainObject(timer.data) ? timer.data : {};
      for (const [key, val] of Object.entries(decl.data)) {
        if (stableJson(timerData[key]) !== stableJson(val)) return false;
      }
      return true;
    };

    const timerMatchesScheduleSpec = (timer: Record<string, unknown>, decl: NormalizedPersistentSchedule): boolean => {
      const cronMatch = decl.cron !== undefined ? firstString(timer.cron) === decl.cron : firstString(timer.cron) === null;
      const everyMatch = decl.every !== undefined ? firstString(timer.every) === decl.every : firstString(timer.every) === null;
      const noteMatch = firstString(timer.note) === decl.note;
      if (!cronMatch || !everyMatch || !noteMatch) return false;
      if (!timerTimezoneMatches(timer, decl)) return false;
      if (isTimerStaleSession(timer)) return false;
      const expectedData = { ...(decl.data ?? {}), schedule_key: decl.id };
      const timerData = isPlainObject(timer.data) ? timer.data : {};
      return stableJson(timerData) === stableJson(expectedData);
    };

    const createScheduleTimer = async (decl: NormalizedPersistentSchedule): Promise<boolean> => {
      const payload: Record<string, unknown> = {
        target: 'session',
        ...(decl.cron !== undefined ? { cron: decl.cron } : { every: decl.every }),
        ...(decl.timezone !== undefined ? { timezone: decl.timezone } : {}),
        note: decl.note,
        data: { ...(decl.data ?? {}), schedule_key: decl.id },
      };
      const setRes = await transport.callTool('amg_timer_set', payload);
      if (setRes.ok) {
        const body = objOrEmpty(setRes.data);
        const timerObj = isPlainObject(body.timer) ? body.timer : body;
        const timerId = firstString(timerObj.timer_id) ?? firstString(timerObj.id);
        scheduleResult.created.push({
          id: decl.id,
          timer_id: timerId,
          ...(decl.cron ? { cron: decl.cron } : { every: decl.every }),
          ...(decl.timezone ? { timezone: decl.timezone } : {}),
          note: decl.note,
        });
        return true;
      }
      reconcileErrors.push(`amg_timer_set(${decl.id}) failed: ${setRes.error ?? `HTTP ${setRes.status}`}`);
      return false;
    };

    const cancelScheduleTimer = async (
      decl: NormalizedPersistentSchedule,
      timer: Record<string, unknown>,
      reason: string,
    ): Promise<boolean> => {
      const timerId = firstString(timer.id);
      if (!timerId) return false;
      const cancelRes = await transport.callTool('amg_timer_cancel', { id: timerId });
      if (cancelRes.ok) {
        scheduleResult.disabled.push({
          id: decl.id,
          timer_id: timerId,
          note: firstString(timer.note),
          reason,
        });
        return true;
      }
      reconcileErrors.push(`amg_timer_cancel(${timerId}) failed: ${cancelRes.error ?? `HTTP ${cancelRes.status}`}`);
      return false;
    };

    for (const decl of declarations.schedules) {
      const keyMatched = activeTimers.filter((timer) => isPlainObject(timer.data) && timer.data.schedule_key === decl.id);
      const keyMatchedIds = new Set(keyMatched.map((t) => firstString(t.id)).filter((id): id is string => id !== null));
      const fallbackMatched = !decl.enabled
        ? []
        : activeTimers.filter((timer) => {
          const timerId = firstString(timer.id);
          if (timerId && (managedTimerIds.has(timerId) || keyMatchedIds.has(timerId))) return false;
          if (firstString(timer.note) !== decl.note) return false;
          if (decl.cron !== undefined) return firstString(timer.cron) === decl.cron;
          if (decl.every !== undefined) return firstString(timer.every) === decl.every;
          return false;
        });

      for (const timer of [...keyMatched, ...fallbackMatched]) {
        const timerId = firstString(timer.id);
        if (timerId) managedTimerIds.add(timerId);
      }

      if (!decl.enabled) {
        if (keyMatched.length === 0) {
          scheduleResult.ok.push({ id: decl.id, enabled: false, status: 'disabled' });
          continue;
        }
        for (const timer of keyMatched) {
          const timerId = firstString(timer.id);
          if (apply) {
            const ok = await cancelScheduleTimer(decl, timer, 'disabled');
            if (!ok) {
              scheduleResult.to_disable.push({ id: decl.id, timer_id: timerId, note: firstString(timer.note), reason: 'disabled' });
            }
          } else {
            scheduleResult.to_disable.push({ id: decl.id, timer_id: timerId, note: firstString(timer.note), reason: 'disabled' });
          }
        }
        continue;
      }

      if (keyMatched.length > 0) {
        const exactMatch = keyMatched.find((timer) => timerMatchesScheduleSpec(timer, decl));
        if (exactMatch) {
          scheduleResult.ok.push({
            id: decl.id,
            timer_id: firstString(exactMatch.id),
            ...(decl.cron ? { cron: decl.cron } : { every: decl.every }),
            ...(decl.timezone ? { timezone: decl.timezone } : {}),
            note: decl.note,
          });
          // Cancel any duplicate/stale timers sharing the same schedule_key or unkeyed legacy duplicates.
          for (const extra of keyMatched) {
            if (extra === exactMatch) continue;
            const extraId = firstString(extra.id);
            const reason = isTimerStaleSession(extra) ? 'stale_session' : 'duplicate';
            if (apply) {
              const ok = await cancelScheduleTimer(decl, extra, reason);
              if (!ok) scheduleResult.to_disable.push({ id: decl.id, timer_id: extraId, note: firstString(extra.note), reason });
            } else {
              scheduleResult.to_disable.push({ id: decl.id, timer_id: extraId, note: firstString(extra.note), reason });
            }
          }
          for (const legacyDup of fallbackMatched) {
            const legacyId = firstString(legacyDup.id);
            const reason = isTimerStaleSession(legacyDup) ? 'stale_session' : 'duplicate_legacy';
            if (apply) {
              const ok = await cancelScheduleTimer(decl, legacyDup, reason);
              if (!ok) scheduleResult.to_disable.push({ id: decl.id, timer_id: legacyId, note: firstString(legacyDup.note), reason });
            } else {
              scheduleResult.to_disable.push({ id: decl.id, timer_id: legacyId, note: firstString(legacyDup.note), reason });
            }
          }
          continue;
        }

        // Schedule changed or bound to stale session / missing timezone or data: cancel old timer(s) and recreate.
        let allCancelled = true;
        for (const oldTimer of [...keyMatched, ...fallbackMatched]) {
          const oldId = firstString(oldTimer.id);
          const reason = isTimerStaleSession(oldTimer) ? 'stale_session' : 'changed';
          if (apply) {
            const ok = await cancelScheduleTimer(decl, oldTimer, reason);
            if (!ok) {
              allCancelled = false;
              scheduleResult.to_disable.push({ id: decl.id, timer_id: oldId, note: firstString(oldTimer.note), reason });
            }
          } else {
            scheduleResult.to_disable.push({ id: decl.id, timer_id: oldId, note: firstString(oldTimer.note), reason });
          }
        }
        if (apply) {
          const created = allCancelled ? await createScheduleTimer(decl) : false;
          if (!created) {
            scheduleResult.missing.push({
              id: decl.id,
              ...(decl.cron ? { cron: decl.cron } : { every: decl.every }),
              ...(decl.timezone ? { timezone: decl.timezone } : {}),
              note: decl.note,
              reason: 'update',
            });
          }
        } else {
          scheduleResult.missing.push({
            id: decl.id,
            ...(decl.cron ? { cron: decl.cron } : { every: decl.every }),
            ...(decl.timezone ? { timezone: decl.timezone } : {}),
            note: decl.note,
            reason: 'update',
          });
        }
        continue;
      }

      if (fallbackMatched.length > 0) {
        const compatible = fallbackMatched.find((timer) =>
          !isTimerStaleSession(timer)
          && timerTimezoneMatches(timer, decl)
          && timerDeclaredDataCompatible(timer, decl));
        if (compatible) {
          scheduleResult.ok.push({
            id: decl.id,
            timer_id: firstString(compatible.id),
            matched_by: 'fallback',
            ...(decl.cron ? { cron: decl.cron } : { every: decl.every }),
            ...(decl.timezone ? { timezone: decl.timezone } : {}),
            note: decl.note,
          });
          for (const extra of fallbackMatched) {
            if (extra === compatible) continue;
            const extraId = firstString(extra.id);
            const reason = isTimerStaleSession(extra) ? 'stale_session' : 'duplicate';
            if (apply) {
              const ok = await cancelScheduleTimer(decl, extra, reason);
              if (!ok) scheduleResult.to_disable.push({ id: decl.id, timer_id: extraId, note: firstString(extra.note), reason });
            } else {
              scheduleResult.to_disable.push({ id: decl.id, timer_id: extraId, note: firstString(extra.note), reason });
            }
          }
          continue;
        }

        // Legacy fallback timer(s) are stale-session or missing timezone/data: cancel and recreate cleanly.
        let allCancelled = true;
        for (const staleTimer of fallbackMatched) {
          const staleId = firstString(staleTimer.id);
          const reason = isTimerStaleSession(staleTimer) ? 'stale_session' : 'spec_mismatch';
          if (apply) {
            const ok = await cancelScheduleTimer(decl, staleTimer, reason);
            if (!ok) {
              allCancelled = false;
              scheduleResult.to_disable.push({ id: decl.id, timer_id: staleId, note: firstString(staleTimer.note), reason });
            }
          } else {
            scheduleResult.to_disable.push({ id: decl.id, timer_id: staleId, note: firstString(staleTimer.note), reason });
          }
        }
        if (apply) {
          const created = allCancelled ? await createScheduleTimer(decl) : false;
          if (!created) {
            scheduleResult.missing.push({
              id: decl.id,
              ...(decl.cron ? { cron: decl.cron } : { every: decl.every }),
              ...(decl.timezone ? { timezone: decl.timezone } : {}),
              note: decl.note,
              reason: 'replace_stale',
            });
          }
        } else {
          scheduleResult.missing.push({
            id: decl.id,
            ...(decl.cron ? { cron: decl.cron } : { every: decl.every }),
            ...(decl.timezone ? { timezone: decl.timezone } : {}),
            note: decl.note,
            reason: 'replace_stale',
          });
        }
        continue;
      }

      // Missing enabled schedule.
      if (apply) {
        const created = await createScheduleTimer(decl);
        if (!created) {
          scheduleResult.missing.push({
            id: decl.id,
            ...(decl.cron ? { cron: decl.cron } : { every: decl.every }),
            ...(decl.timezone ? { timezone: decl.timezone } : {}),
            note: decl.note,
            reason: 'missing',
          });
        }
      } else {
        scheduleResult.missing.push({
          id: decl.id,
          ...(decl.cron ? { cron: decl.cron } : { every: decl.every }),
          ...(decl.timezone ? { timezone: decl.timezone } : {}),
          note: decl.note,
          reason: 'missing',
        });
      }
    }

    for (const timer of activeTimers) {
      const timerId = firstString(timer.id);
      if (timerId && managedTimerIds.has(timerId)) continue;
      scheduleResult.unmanaged.push({
        timer_id: timerId,
        cron: firstString(timer.cron),
        every: firstString(timer.every),
        timezone: firstString(timer.timezone) ?? firstString(timer.tz),
        session_id: firstString(timer.session_id) ?? firstString(timer.target_session_id),
        note: firstString(timer.note),
      });
    }
  }

  // 4. Watchers health evaluation
  const watchersHealth = await evaluateWatchersHealth(root, declarations.watchers, {
    env: hostEnv,
    runner: options.watcherCommandRunner,
    platform: options.platform,
  });
  for (const watcher of watchersHealth.watchers) {
    if (watcher.status === 'unhealthy') {
      warnings.push(`watcher_unhealthy(${watcher.id}): ${watcher.detail}`);
    }
  }

  const driftCount = inboxResult.missing.length
    + subResult.missing.length
    + subResult.to_disable.length
    + scheduleResult.missing.length
    + scheduleResult.to_disable.length;
  const unmanagedCount = inboxResult.unmanaged.length
    + subResult.unmanaged.length
    + scheduleResult.unmanaged.length;
  const appliedCount = inboxResult.created.length
    + subResult.created.length
    + subResult.disabled.length
    + scheduleResult.created.length
    + scheduleResult.disabled.length;

  const data: Record<string, unknown> = {
    project: root,
    identity: chosen,
    session_id: sessionId || null,
    agent: agentOwner,
    apply,
    dry_run: !apply,
    drift_count: driftCount,
    unmanaged_count: unmanagedCount,
    applied_count: appliedCount,
    inboxes: inboxResult,
    subscriptions: subResult,
    schedules: scheduleResult,
    watchers_health: watchersHealth,
    warnings,
    errors: reconcileErrors,
  };

  const lines = [
    `reconcile: ${chosen}（${apply ? 'apply' : 'dry-run'}）· drift=${driftCount} · unmanaged=${unmanagedCount} · applied=${appliedCount}`,
    `- inboxes (${inboxResult.source}): ok=${inboxResult.ok.length} missing=${inboxResult.missing.length} created=${inboxResult.created.length} duplicates=${inboxResult.duplicates.length} unmanaged=${inboxResult.unmanaged.length}`,
    `- subscriptions: ok=${subResult.ok.length} missing=${subResult.missing.length} to_disable=${subResult.to_disable.length} created=${subResult.created.length} pruned=${subResult.pruned.length} unmanaged=${subResult.unmanaged.length}`,
    `- schedules (${scheduleResult.status}): ok=${scheduleResult.ok.length} missing=${scheduleResult.missing.length} to_disable=${scheduleResult.to_disable.length} created=${scheduleResult.created.length} disabled=${scheduleResult.disabled.length} unmanaged=${scheduleResult.unmanaged.length}`,
    ...(watchersHealth.total > 0
      ? [`- watchers: total=${watchersHealth.total} healthy=${watchersHealth.healthy} unhealthy=${watchersHealth.unhealthy} disabled=${watchersHealth.disabled} unknown=${watchersHealth.unknown}`]
      : []),
  ];
  for (const warning of warnings) lines.push(`  ! ${warning}`);
  for (const err of reconcileErrors) lines.push(`  x ${err}`);

  return { data, lines, exitCode: reconcileErrors.length > 0 ? EXIT.error : EXIT.ok };
}

interface ReconcilePreview {
  available: boolean;
  drift_count: number;
  actionable_drift_count: number;
  unmanaged_count: number;
  inboxes_missing: number;
  inboxes_unmanaged: number;
  inboxes_duplicates: number;
  subscriptions_missing: number;
  subscriptions_to_disable: number;
  subscriptions_unmanaged: number;
  schedules_missing: number;
  schedules_to_disable: number;
  schedules_unmanaged: number;
  schedules_status: string | null;
  detail: string | null;
}

function hasPersistDeclarations(declarations: PersistDeclarations): boolean {
  return declarations.subscriptions.length > 0
    || declarations.inboxes.length > 0
    || declarations.schedules.length > 0
    || declarations.watchers.length > 0;
}

async function previewReconcileDrift(
  root: string,
  identity: string,
  env: HostEnv,
  transport?: AmgReconcileTransport,
  watcherCommandRunner?: WatcherCommandRunner,
  platform?: NodeJS.Platform,
): Promise<{ preview: ReconcilePreview; watchersHealth: WatchersHealthSummary | null }> {
  try {
    const result = await reconcileOnboarding(root, {
      identity,
      apply: false,
      env,
      transport,
      watcherCommandRunner,
      platform,
    });
    const inboxes = objOrEmpty(result.data.inboxes);
    const subscriptions = objOrEmpty(result.data.subscriptions);
    const schedules = objOrEmpty(result.data.schedules);
    const errors = Array.isArray(result.data.errors) ? result.data.errors.map(String) : [];
    const actionableDriftCount = typeof result.data.drift_count === 'number' ? result.data.drift_count : 0;
    const inboxesUnmanaged = Array.isArray(inboxes.unmanaged) ? inboxes.unmanaged.length : 0;
    const inboxesDuplicates = Array.isArray(inboxes.duplicates) ? inboxes.duplicates.length : 0;
    const subscriptionsToDisable = Array.isArray(subscriptions.to_disable) ? subscriptions.to_disable.length : 0;
    const subscriptionsUnmanaged = Array.isArray(subscriptions.unmanaged) ? subscriptions.unmanaged.length : 0;
    const schedulesUnmanaged = Array.isArray(schedules.unmanaged) ? schedules.unmanaged.length : 0;
    const unmanagedCount = inboxesUnmanaged + subscriptionsUnmanaged + schedulesUnmanaged;
    const driftCount = actionableDriftCount + unmanagedCount + inboxesDuplicates;
    const watchersHealth = isPlainObject(result.data.watchers_health)
      ? (result.data.watchers_health as unknown as WatchersHealthSummary)
      : null;
    return {
      preview: {
        available: errors.length === 0,
        drift_count: driftCount,
        actionable_drift_count: actionableDriftCount,
        unmanaged_count: unmanagedCount,
        inboxes_missing: Array.isArray(inboxes.missing) ? inboxes.missing.length : 0,
        inboxes_unmanaged: inboxesUnmanaged,
        inboxes_duplicates: inboxesDuplicates,
        subscriptions_missing: Array.isArray(subscriptions.missing) ? subscriptions.missing.length : 0,
        subscriptions_to_disable: subscriptionsToDisable,
        subscriptions_unmanaged: subscriptionsUnmanaged,
        schedules_missing: Array.isArray(schedules.missing) ? schedules.missing.length : 0,
        schedules_to_disable: Array.isArray(schedules.to_disable) ? schedules.to_disable.length : 0,
        schedules_unmanaged: schedulesUnmanaged,
        schedules_status: firstString(schedules.status),
        detail: errors.length > 0 ? errors.join('; ') : null,
      },
      watchersHealth,
    };
  } catch (cause) {
    return {
      preview: {
        available: false,
        drift_count: 0,
        actionable_drift_count: 0,
        unmanaged_count: 0,
        inboxes_missing: 0,
        inboxes_unmanaged: 0,
        inboxes_duplicates: 0,
        subscriptions_missing: 0,
        subscriptions_to_disable: 0,
        subscriptions_unmanaged: 0,
        schedules_missing: 0,
        schedules_to_disable: 0,
        schedules_unmanaged: 0,
        schedules_status: null,
        detail: describeUnknown(cause),
      },
      watchersHealth: null,
    };
  }
}

interface VerifyFacts {
  configured: boolean;
  ready: boolean;
  persistent_ready: boolean;
  /** Every scope blocking the packet, task execution and persistent alike. */
  blocked_by: string[];
  /** Persistent blockers, which are a separate conclusion from `ready`. */
  persistent_blocked: string[];
  /** verify's single next step, when it has one. */
  next_action: string | null;
}

/**
 * `verify` stays the readiness source: bootstrap folds its conclusion in rather
 * than re-deriving it. A config that cannot even be parsed is a fixable fact,
 * so it becomes this packet's next action instead of a crash.
 */
async function verifyFacts(root: string, configExists: boolean, env: HostEnv): Promise<VerifyFacts> {
  const empty: VerifyFacts = {
    configured: false,
    ready: false,
    persistent_ready: false,
    blocked_by: [],
    persistent_blocked: [],
    next_action: null,
  };
  if (!configExists) return empty;
  let result: VerifyResult;
  try {
    result = await verifyOnboarding(root, env);
  } catch (cause) {
    const code = cause instanceof CliError ? cause.code : 'verify_failed';
    const detail = cause instanceof CliError ? cause.message : describeUnknown(cause);
    return {
      ...empty,
      blocked_by: [`config.${code}`],
      next_action: `修正 ${CONFIG_RELATIVE}：${detail}`,
    };
  }
  const data = result.data;
  const blocked = (Array.isArray(data.blocked) ? data.blocked : [])
    .map((entry) => (isPlainObject(entry) ? firstString(entry.scope) : null))
    .filter((entry): entry is string => entry !== null);
  const persistent = isPlainObject(data.persistent) ? data.persistent : null;
  const persistentBlocked = (persistent !== null && Array.isArray(persistent.blocked_by) ? persistent.blocked_by : [])
    .filter((item): item is string => typeof item === 'string');
  const next = isPlainObject(data.next_action) ? data.next_action : null;
  const blockedBy: string[] = [];
  for (const entry of [...blocked, ...persistentBlocked]) {
    if (!blockedBy.includes(entry)) blockedBy.push(entry);
  }
  return {
    configured: data.configured === true,
    ready: data.ready === true,
    persistent_ready: data.persistent_ready === true,
    blocked_by: blockedBy,
    persistent_blocked: persistentBlocked,
    next_action: next === null || next.kind === 'none' ? null : firstString(next.description),
  };
}

interface BootstrapAction {
  kind: 'human' | 'agent';
  detail: string;
}

interface InboundSweepHint {
  recommended: boolean;
  last_replied_event_at: string | null;
  last_replied_event_id: string | null;
  channel_provider: string | null;
  reason: string;
}

/**
 * The ordered list a session takes its next step from: config, readiness, the
 * persistent blockers, identity state, local runtime orders, watcher health,
 * externalized reconcile drift, in-flight runs/AMG tasks, and inbound sweep —
 * and only when none of those apply, the turn itself.
 */
function bootstrapActions(input: {
  root: string;
  configExists: boolean;
  verify: VerifyFacts;
  identity: IdentityFact;
  charter: string;
  runs: RunFacts;
  reconcilePreview: ReconcilePreview | null;
  orders: MergedOrders;
  watchersHealth: WatchersHealthSummary;
  inboundSweep: InboundSweepHint;
}): BootstrapAction[] {
  const {
    root,
    configExists,
    verify,
    identity,
    charter,
    runs,
    reconcilePreview,
    orders,
    watchersHealth,
    inboundSweep,
  } = input;
  const actions: BootstrapAction[] = [];
  if (!configExists) {
    actions.push({
      kind: 'human',
      detail: `运行 factory-create 完成首次接入：缺少 ${CONFIG_RELATIVE}（bun <factory>/scripts/factory-cli.ts --project ${root} init --from <YAML-file>）。`,
    });
  } else if (!verify.ready && verify.next_action !== null) {
    actions.push({ kind: 'human', detail: verify.next_action });
  }
  if (configExists && !verify.persistent_ready) {
    for (const blocker of verify.persistent_blocked) {
      const agentCanResolve = (blocker.startsWith('amg.session_') && blocker !== 'amg.session_unregistered') || blocker === 'amg.enrollment';
      actions.push({ kind: agentCanResolve ? 'agent' : 'human', detail: `persistent 未就绪：${blocker}` });
    }
  }
  if (!identity.found) {
    actions.push({
      kind: 'agent',
      detail: `身份 ${identity.id} 还没有状态：先读章程 ${charter}，再运行 onboarding enroll 记录 enrollment。`,
    });
  } else if (identity.asset_changed) {
    actions.push({
      kind: 'agent',
      detail: `章程 ${charter} 已变更：重读后再继续；身份状态与 cursor 仍可 resume。`,
    });
  }
  if (orders.conflicts.length > 0) {
    actions.push({
      kind: 'agent',
      detail: `检测到 ${orders.conflicts.length} 条本地运行时规则覆盖了基线 standing-orders.md（topics: ${[...new Set(orders.conflicts.map((c) => c.topic))].join(', ')}）：执行时以 .factory-state/local-orders.md 为准，并用 factory-cli orders list --repo ${root} 核对。`,
    });
  } else if (orders.overrides_count > 0) {
    actions.push({
      kind: 'agent',
      detail: `存在 ${orders.overrides_count} 条本地运行时规则（.factory-state/local-orders.md，keys: ${orders.entries.map((e) => e.key).join(', ')}）：先遵循这些覆盖规则再继续。`,
    });
  }
  if (watchersHealth.unhealthy > 0) {
    const unhealthyList = watchersHealth.watchers
      .filter((w) => w.status === 'unhealthy')
      .map((w) => `${w.id} (${w.detail})`)
      .join('; ');
    actions.push({
      kind: 'agent',
      detail: `存在 ${watchersHealth.unhealthy} 个异常 watcher：${unhealthyList}；请排查并恢复监控。`,
    });
  }
  if (reconcilePreview !== null && reconcilePreview.available && reconcilePreview.drift_count > 0) {
    const parts = [
      `inboxes=${reconcilePreview.inboxes_missing}`,
      `subscriptions=${reconcilePreview.subscriptions_missing + reconcilePreview.subscriptions_to_disable}`,
      `schedules=${reconcilePreview.schedules_missing + reconcilePreview.schedules_to_disable}`,
      ...(reconcilePreview.unmanaged_count > 0 ? [`unmanaged=${reconcilePreview.unmanaged_count}`] : []),
      ...(reconcilePreview.inboxes_duplicates > 0 ? [`duplicate_inboxes=${reconcilePreview.inboxes_duplicates}`] : []),
    ];
    actions.push({
      kind: 'agent',
      detail: `外置持久配置存在 ${reconcilePreview.drift_count} 项漂移（${parts.join(', ')}）：运行 onboarding reconcile --identity ${identity.id} --apply --json 自动恢复${reconcilePreview.unmanaged_count > 0 || reconcilePreview.inboxes_duplicates > 0 ? '，并核查 unmanaged/重复资源' : ''}。`,
    });
  }
  if (runs.in_flight.length > 0) {
    actions.push({
      kind: 'agent',
      detail: `先按原 RunAddress / AMG Task 对账 ${runs.in_flight.length} 个在途任务：${runs.in_flight.map((run) => run.run_id).join(', ')}。`,
    });
  }
  if (inboundSweep.recommended) {
    actions.push({
      kind: 'agent',
      detail: inboundSweep.last_replied_event_at !== null
        ? `入站补漏（inbound_sweep）：按时间戳扫查 ${inboundSweep.last_replied_event_at} 之后的飞书/AMG 入站消息（last_replied_event_id=${inboundSweep.last_replied_event_id ?? '无'}），不要仅依赖 amg_apps 的 unread_count=0。`
        : '入站补漏（inbound_sweep）：按最近时间窗口扫查飞书/AMG 入站消息（未记录 last_replied_event_at 游标），不要仅依赖 amg_apps 的 unread_count=0。',
    });
  }
  if (actions.length === 0) {
    actions.push({ kind: 'agent', detail: identity.id === DEFAULT_HUMAN_IDENTITY
      ? '按 continuity.md 的「Luna 启动项目团队」对账项目群与 Hornet 接单。'
      : '核对 Luna 的项目群邀请与本角色所需的入站订阅。' });
  }
  return actions;
}

/**
 * The one call an assigned session makes first. Everything it reports is read
 * from disk or from a read-only provider check; the packet is the same shape
 * whether or not the project is ready, and `next_actions` carries the only
 * to-do list so no step has to be inferred from prose.
 */
export async function bootstrapSession(
  project: string,
  {
    identity = null,
    assetPath = null,
    env = process.env,
    transport,
    watcherCommandRunner,
    platform,
  }: BootstrapOptions = {},
): Promise<BootstrapResult> {
  const root = resolve(project);
  const hostEnv: HostEnv = env ?? process.env;
  const chosen = firstString(identity) ?? firstString(hostEnv[IDENTITY_ENV]) ?? DEFAULT_HUMAN_IDENTITY;
  if (!SAFE_IDENTITY_ID.test(chosen)) {
    throw new CliError('invalid_identity', `identity 必须匹配 ${SAFE_IDENTITY_ID.source}：${JSON.stringify(chosen)}`, {
      exitCode: EXIT.usage,
    });
  }
  const asset = firstString(assetPath);
  const projectCharterRel = `.factory/agents/persistent/${chosen}.md`;
  const charter = asset !== null
    ? asset
    : existsSync(join(root, projectCharterRel))
      ? projectCharterRel
      : `assets/agents/persistent/${chosen}.md`;

  const [config, orders, enrollment] = await Promise.all([
    readConfigFacts(root),
    loadMergedOrders(root),
    readEnrollment(root, { ...hostEnv, [IDENTITY_ENV]: chosen }),
  ]);
  // One manifest load serves both the execution channel and the host
  // declaration behind `bot`; it reads files, never a provider.
  const load = await loadManifests(root, config.parsed);
  const execution = executionFacts(load, config.parsed);
  const bot = botFacts(config.parsed, load, hostEnv, chosen, enrollment);
  const verify = await verifyFacts(root, config.exists, { ...hostEnv, [IDENTITY_ENV]: chosen });
  const identityFact = identityFacts(root, chosen, asset === null ? null : resolve(asset));
  const persistDeclarations = persistDeclarationsFor(config.parsed, chosen);
  const sessionId = resolveAmgSessionId(hostEnv);
  const effectiveTransport = transport ?? (sessionId !== '' ? createHttpAmgTransport(amgGatewayUrl(hostEnv), sessionId) : undefined);

  const shouldPreviewReconcile = config.exists
    && config.valid === true
    && hasPersistDeclarations(persistDeclarations)
    && effectiveTransport !== undefined;
  const previewResult = shouldPreviewReconcile
    ? await previewReconcileDrift(root, chosen, hostEnv, effectiveTransport, watcherCommandRunner, platform)
    : null;
  const reconcilePreview = previewResult?.preview ?? null;
  const watchersHealth = previewResult?.watchersHealth ?? await evaluateWatchersHealth(root, persistDeclarations.watchers, {
    env: hostEnv,
    runner: watcherCommandRunner,
    platform,
  });

  const cursorObj = isPlainObject(identityFact.cursor) ? identityFact.cursor : null;
  const payloadObj = isPlainObject(identityFact.payload) ? identityFact.payload : null;
  const sinceKey = typeof cursorObj?.last_journal_entry === 'string' ? cursorObj.last_journal_entry : null;
  const sinceDate = typeof cursorObj?.last_round_at === 'string' ? cursorObj.last_round_at : null;
  const journal = readJournalDiff(root, { sinceKey, sinceDate, limit: 20 });
  const runs = readRunFacts(root);

  // Query active AMG A2A tasks (live gateway when available, merged with local state fallback)
  // and fold them into `runs.in_flight` so pickup never misses running `amg_task_create` tasks.
  let amgTasksSource: 'amg_task_list' | 'local_state' | 'none' = 'none';
  let amgTasksAvailable = false;
  let amgTasksDetail: string | null = null;
  const liveTasksMap = new Map<string, AmgTaskFact>();
  if (effectiveTransport !== undefined) {
    const live = await fetchLiveAmgTasks(effectiveTransport);
    amgTasksAvailable = live.available;
    amgTasksDetail = live.detail;
    if (live.available) {
      amgTasksSource = 'amg_task_list';
      for (const task of live.tasks) liveTasksMap.set(task.task_id, task);
    }
  }
  const localAmgTasks = readLocalAmgTasks(root, identityFact);
  for (const task of localAmgTasks) {
    if (!liveTasksMap.has(task.task_id)) {
      liveTasksMap.set(task.task_id, task);
      if (amgTasksSource === 'none') amgTasksSource = 'local_state';
    }
  }
  const activeAmgTasks = [...liveTasksMap.values()].sort((a, b) => a.task_id.localeCompare(b.task_id));
  const existingRunIds = new Set(runs.in_flight.map((r) => r.run_id));
  for (const task of activeAmgTasks) {
    if (existingRunIds.has(task.task_id)) continue;
    existingRunIds.add(task.task_id);
    runs.in_flight.push({
      run_id: task.task_id,
      status: task.status,
      node: null,
      action_id: task.request_id,
      updated_at: task.updated_at,
      kind: 'amg_task',
      title: task.title,
      receiver: task.receiver,
      request_id: task.request_id,
      issue: task.issue,
      source: task.source,
    });
    runs.counts[task.status] = (runs.counts[task.status] ?? 0) + 1;
  }
  runs.in_flight.sort((a, b) => a.run_id.localeCompare(b.run_id));

  const lastRepliedEventAt = firstString(cursorObj?.last_replied_event_at)
    ?? firstString(payloadObj?.last_replied_event_at)
    ?? firstString(cursorObj?.last_inbound_event_at)
    ?? firstString(cursorObj?.last_round_at);
  const lastRepliedEventId = firstString(cursorObj?.last_replied_event_id)
    ?? firstString(payloadObj?.last_replied_event_id);
  const inboundSweepRecommended = bot.mode !== 'assistant' && (
    bot.mode === 'external-bot'
    || (chosen === DEFAULT_HUMAN_IDENTITY && (bot.channel_provider !== null || lastRepliedEventAt !== null))
  );
  const inboundSweep: InboundSweepHint = {
    recommended: inboundSweepRecommended,
    last_replied_event_at: lastRepliedEventAt,
    last_replied_event_id: lastRepliedEventId,
    channel_provider: bot.channel_provider,
    reason: bot.mode === 'assistant'
      ? 'Assistant mode delegates external human IM to the host harness; AMG is internal A2A/Inbox only'
      : inboundSweepRecommended
        ? 'Check recent inbound Feishu/AMG events by timestamp even when amg_apps reports unread_count: 0'
        : 'No external human channel or inbound cursor configured for this role',
  };

  const nextActions = bootstrapActions({
    root,
    configExists: config.exists,
    verify,
    identity: identityFact,
    charter,
    runs,
    reconcilePreview,
    orders,
    watchersHealth,
    inboundSweep,
  });

  const name = config.parsed && typeof config.parsed.name === 'string' && config.parsed.name.trim() !== ''
    ? config.parsed.name
    : null;
  const data: Record<string, unknown> = {
    schema: 'factory.session.v1',
    project: {
      root,
      name,
      config_path: config.path,
      config_exists: config.exists,
    },
    execution,
    bot,
    onboarding: {
      configured: verify.configured,
      ready: verify.ready,
      persistent_ready: verify.persistent_ready,
      blocked_by: verify.blocked_by,
    },
    identity: identityFact,
    orders,
    persist_declarations: persistDeclarations,
    watchers_health: watchersHealth,
    ...(reconcilePreview !== null ? { reconcile_preview: reconcilePreview } : {}),
    amg_tasks: {
      source: amgTasksSource,
      available: amgTasksAvailable,
      active: activeAmgTasks,
      detail: amgTasksDetail,
    },
    inbound_sweep: inboundSweep,
    runs: {
      in_flight: runs.in_flight,
      counts: runs.counts,
      unreadable: runs.unreadable,
    },
    journal: {
      exists: journal.exists,
      total_new: journal.total,
      entries: journal.entries,
      latest_key: journal.latest_key,
      latest_at: journal.latest_at,
      truncated: journal.truncated,
    },
    next_actions: nextActions,
    read_only: true,
  };

  const countText = Object.entries(runs.counts).map(([status, count]) => `${status}=${count}`).join(' ') || '无';
  const lines = [
    `project: ${root}（${config.exists ? `config ${CONFIG_RELATIVE}` : `缺少 ${CONFIG_RELATIVE}`}）`,
    execution.provider === null
      ? 'execution: native（未绑定 runtime）'
      : `execution: ${execution.provider} · target ${execution.selected_target ?? '未选择'} · 可用 target ${execution.targets.map((target) => target.id).join(', ') || '无'}`,
    `bot: ${bot.mode}（${bot.source}）· 人机通道 ${bot.human_channel}${bot.channel_provider ? ` · 已绑定通道 ${bot.channel_provider}` : ''}`,
    `onboarding: configured=${verify.configured} ready=${verify.ready} persistent_ready=${verify.persistent_ready}`,
    `identity: ${identityFact.id} · ${identityFact.phase}${identityFact.asset_changed ? ' · 章程已变更' : ''} · cursor=${identityFact.cursor === null ? '无' : JSON.stringify(identityFact.cursor)} · available=${identityFact.available.join(', ') || '无'}`,
    `orders: standing=${orders.standing_exists ? 'present' : 'absent'} · local_overrides=${orders.overrides_count} · conflicts=${orders.conflicts.length}`,
    ...(hasPersistDeclarations(persistDeclarations)
      ? [
          `persist: agent=${persistDeclarations.agent?.amg_agent ?? '无'} · subs=${persistDeclarations.subscriptions.length} · inboxes=${persistDeclarations.inboxes.length} · schedules=${persistDeclarations.schedules.length} · watchers=${persistDeclarations.watchers.length}${reconcilePreview !== null ? ` · drift=${reconcilePreview.available ? reconcilePreview.drift_count : 'unavailable'} (unmanaged=${reconcilePreview.unmanaged_count})` : ''}`,
        ]
      : []),
    ...(watchersHealth.total > 0
      ? [`watchers: healthy=${watchersHealth.healthy}/${watchersHealth.enabled} · unhealthy=${watchersHealth.unhealthy}`]
      : []),
    `runs: 在途 ${runs.in_flight.length}（含 AMG tasks ${activeAmgTasks.length}）· 状态 ${countText}${runs.unreadable.length > 0 ? ` · 无法读取 ${runs.unreadable.length} 个状态文件` : ''}`,
    `journal: ${journal.exists ? `新增 ${journal.total} 条` : '尚无记录'}${journal.latest_key ? ` · latest=${journal.latest_key}` : ''}`,
    'next:',
  ];
  for (const action of nextActions) lines.push(`  - [${action.kind}] ${action.detail}`);
  return { data, lines, exitCode: 0 };
}
