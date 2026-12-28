/**
 * Infinitary-inspired 4-tier local model probe and recommendation engine.
 *
 * Read-only, bounded, never spawns an LLM session, and never reads or returns
 * secret token/credential contents.
 */
import { execFile } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync } from 'node:fs';
import { homedir as osHomedir } from 'node:os';
import { delimiter, join } from 'node:path';

export const TASK_TIERS = ['extreme', 'hard', 'normal', 'simple'] as const;
export type TaskTier = (typeof TASK_TIERS)[number];

export type InfinitaryBucket = 'premium' | 'high' | 'medium' | 'low';

export interface TaskTierMeta {
  zh: string;
  infinitary: InfinitaryBucket;
  description: string;
}

export const TASK_TIER_META: Record<TaskTier, TaskTierMeta> = {
  extreme: {
    zh: '极难',
    infinitary: 'premium',
    description: '大型架构、高风险重构、跨模块复杂任务（优先 swarm 协作）',
  },
  hard: {
    zh: '困难',
    infinitary: 'high',
    description: '多文件实现、独立审查、复杂排障（优先 swarm 协作）',
  },
  normal: {
    zh: '普通',
    infinitary: 'medium',
    description: '日常功能开发、单任务闭环、标准校验',
  },
  simple: {
    zh: '简单',
    infinitary: 'low',
    description: '轻量修改、文档整理、快速查询或简单修复',
  },
};

export type ProbeHarnessId = 'agy' | 'omp' | 'codex' | 'claude-code' | 'hermes';
export type ProbeSessionMode = 'plain' | 'swarm' | 'teamwork';
export type ProbeEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ProbeExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface ProbeDeps {
  which: (bin: string) => string | null;
  exec: (cmd: string, args: string[], timeoutMs: number) => Promise<ProbeExecResult> | ProbeExecResult;
  readFile: (path: string) => string | null;
  exists: (path: string) => boolean;
  homedir: () => string;
  env: Record<string, string | undefined>;
}

export interface ProbeLocalHarnessesOptions {
  probe?: Partial<ProbeDeps>;
  disableModelProbe?: boolean;
  timeoutMs?: number;
}

export interface AgyModelEntry {
  id: string;
  label: string;
}

export interface HarnessProbeEntry {
  detected: boolean;
  logged_in: boolean;
  models: string[];
  modes: ProbeSessionMode[];
  source: string;
  bin?: string;
  roles?: Record<string, string>;
  model_details?: AgyModelEntry[];
}

export interface LocalHarnessProbeResult {
  probing_enabled: boolean;
  harnesses: {
    agy: HarnessProbeEntry;
    omp: HarnessProbeEntry;
    codex: HarnessProbeEntry;
    'claude-code': HarnessProbeEntry;
    hermes: HarnessProbeEntry;
  };
}

export interface TierRecommendation {
  harness: ProbeHarnessId;
  mode: ProbeSessionMode;
  model: string;
  worker_model?: string;
  effort: ProbeEffort;
}

export type SubscriptionProfile = 'agy' | 'claude' | 'omp-only';

export interface ModelPolicyRecommendation {
  default_tier: 'normal';
  subscription_profile: SubscriptionProfile;
  recommended_harnesses: ProbeHarnessId[];
  pairing_rationale: string;
  tiers: Record<TaskTier, TierRecommendation>;
  basis: string;
  alternatives_by_harness: Partial<Record<Exclude<ProbeHarnessId, 'hermes'>, Record<TaskTier, TierRecommendation>>>;
}

const DEFAULT_PROBE_TIMEOUT_MS = 10000;
const AGY_MODES: ProbeSessionMode[] = ['plain', 'swarm', 'teamwork'];
const PLAIN_MODES: ProbeSessionMode[] = ['plain'];

function defaultWhich(bin: string, env: Record<string, string | undefined> = process.env): string | null {
  if (typeof Bun !== 'undefined' && typeof Bun.which === 'function' && env === process.env) {
    const found = Bun.which(bin);
    if (found) return found;
  }
  const pathVar = env.PATH ?? '';
  for (const dir of pathVar.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, bin);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // continue scanning PATH
    }
  }
  return null;
}

function defaultExec(cmd: string, args: string[], timeoutMs: number): Promise<ProbeExecResult> {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 256 * 1024, encoding: 'utf8' }, (error, stdout, stderr) => {
        if (error) {
          const code = typeof (error as { code?: unknown }).code === 'number'
            ? (error as { code: number }).code
            : 1;
          resolve({
            stdout: typeof stdout === 'string' ? stdout : '',
            stderr: typeof stderr === 'string' && stderr ? stderr : error.message,
            exitCode: code,
          });
          return;
        }
        resolve({
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' ? stderr : '',
          exitCode: 0,
        });
      });
    } catch (error) {
      resolve({
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
        exitCode: 1,
      });
    }
  });
}

function defaultReadFile(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function defaultExists(path: string): boolean {
  try {
    return existsSync(path);
  } catch {
    return false;
  }
}

function stripYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1).trim();
  }
  const commentIdx = trimmed.search(/\s+#/);
  return (commentIdx >= 0 ? trimmed.slice(0, commentIdx) : trimmed).trim();
}

export function parseAgyModelsOutput(stdout: string): AgyModelEntry[] {
  const entries: AgyModelEntry[] = [];
  const seen = new Set<string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const tabIdx = line.indexOf('\t');
    let id = '';
    let label = '';
    if (tabIdx > 0) {
      id = line.slice(0, tabIdx).trim();
      label = line.slice(tabIdx + 1).trim();
    } else {
      const match = line.match(/^([a-zA-Z0-9._:/-]+)(?:\s+(.*))?$/);
      if (!match) continue;
      id = match[1]!;
      label = (match[2] ?? '').trim();
    }
    if (!id || !/^[a-zA-Z0-9._:/-]+$/.test(id) || id.toLowerCase() === 'id') continue;
    if (seen.has(id)) continue;
    seen.add(id);
    entries.push({ id, label: label || id });
  }
  return entries;
}

function parseOmpConfigYml(text: string): { roles: Record<string, string>; models: string[] } {
  const roles: Record<string, string> = {};
  const rawModels: string[] = [];
  const lines = text.split(/\r?\n/);
  let inModelRoles = false;
  let rolesIndent = -1;

  for (const rawLine of lines) {
    if (!rawLine.trim() || rawLine.trim().startsWith('#')) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    const trimmed = rawLine.trim();

    if (!inModelRoles) {
      if (/^modelRoles\s*:/.test(trimmed) && indent === 0) {
        inModelRoles = true;
        rolesIndent = indent;
      }
      continue;
    }

    if (indent <= rolesIndent) {
      break;
    }

    const kv = trimmed.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.+)$/);
    if (!kv) continue;
    const roleKey = kv[1]!;
    const roleVal = stripYamlScalar(kv[2]!);
    if (!roleVal) continue;
    roles[roleKey] = roleVal;
  }

  for (const [roleKey, roleVal] of Object.entries(roles)) {
    if (roleVal.startsWith('@')) continue;
    if (!roleVal.startsWith('web/')) {
      rawModels.push(roleVal);
    }
  }
  for (const [roleKey, roleVal] of Object.entries(roles)) {
    if (!roleVal.startsWith('@')) continue;
    const refKey = roleVal.slice(1);
    if (roles[refKey] && !roles[refKey]!.startsWith('@')) {
      const resolved = roles[refKey]!;
      roles[roleKey] = resolved;
      if (!resolved.startsWith('web/')) {
        rawModels.push(resolved);
      }
    }
  }

  return { roles, models: Array.from(new Set(rawModels)) };
}

const SECRET_YAML_KEY_RE = /^(?:apiKey|api_key|token|secret|password|headers|auth|credentials?)$/i;

function parseOmpModelsYml(text: string): string[] {
  const models: string[] = [];
  const lines = text.split(/\r?\n/);
  let inProviders = false;
  let currentProvider = '';
  let inProviderModels = false;
  let providerIndent = -1;
  let modelsIndent = -1;

  for (const rawLine of lines) {
    if (!rawLine.trim() || rawLine.trim().startsWith('#')) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    const trimmed = rawLine.trim();

    if (!inProviders) {
      if (/^providers\s*:/.test(trimmed) && indent === 0) {
        inProviders = true;
      }
      continue;
    }
    if (indent === 0) break;

    if (providerIndent === -1 || indent <= providerIndent) {
      const provMatch = trimmed.match(/^([A-Za-z0-9_.-]+)\s*:\s*$/);
      if (provMatch && !SECRET_YAML_KEY_RE.test(provMatch[1]!)) {
        currentProvider = provMatch[1]!;
        providerIndent = indent;
        inProviderModels = false;
        modelsIndent = -1;
      }
      continue;
    }

    const keyMatch = trimmed.match(/^([A-Za-z0-9_.-]+)\s*:/);
    if (keyMatch && SECRET_YAML_KEY_RE.test(keyMatch[1]!)) {
      continue;
    }

    if (/^models\s*:/.test(trimmed)) {
      inProviderModels = true;
      modelsIndent = indent;
      continue;
    }

    if (inProviderModels) {
      if (indent <= modelsIndent) {
        inProviderModels = false;
        continue;
      }
      const itemId = trimmed.match(/^(?:-\s*)?id\s*:\s*(.+)$/);
      if (itemId) {
        const modelId = stripYamlScalar(itemId[1]!);
        if (modelId) {
          const full = currentProvider && !modelId.startsWith(`${currentProvider}/`) ? `${currentProvider}/${modelId}` : modelId;
          models.push(full);
        }
      } else {
        const bareItem = trimmed.match(/^-\s*([A-Za-z0-9._:/-]+)\s*$/);
        if (bareItem) {
          const modelId = bareItem[1]!;
          const full = currentProvider && !modelId.startsWith(`${currentProvider}/`) ? `${currentProvider}/${modelId}` : modelId;
          models.push(full);
        }
      }
    }
  }

  return Array.from(new Set(models));
}

function parseCodexConfigToml(text: string): string | null {
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    // Only match top-level before any [section] header
    if (line.startsWith('[')) break;
    const m = line.match(/^model\s*=\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)')/);
    if (m) {
      const value = (m[1] ?? m[2] ?? '').trim();
      if (value) return value;
    }
  }
  return null;
}

function parseClaudeSettingsModel(text: string): string | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const model = (parsed as Record<string, unknown>).model;
      if (typeof model === 'string' && model.trim()) {
        return model.trim();
      }
    }
  } catch {
    // ignore invalid JSON
  }
  return null;
}

export async function probeLocalHarnesses(opts: ProbeLocalHarnessesOptions = {}): Promise<LocalHarnessProbeResult> {
  const env = opts.probe?.env ?? process.env;
  const which = opts.probe?.which ?? ((bin: string) => defaultWhich(bin, env));
  const exec = opts.probe?.exec ?? defaultExec;
  const readFile = opts.probe?.readFile ?? defaultReadFile;
  const exists = opts.probe?.exists ?? defaultExists;
  const homedir = opts.probe?.homedir ?? osHomedir;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const probingEnabled = opts.disableModelProbe !== true && env.FACTORY_DISABLE_MODEL_PROBE !== '1';
  const home = homedir();

  // 1. agy
  const agyBin = which('agy');
  const agySettingsPath = join(home, '.gemini', 'antigravity-cli', 'settings.json');
  const agySettingsExists = exists(agySettingsPath);
  let agyProbe: HarnessProbeEntry;
  if (!agyBin) {
    agyProbe = {
      detected: false,
      logged_in: false,
      models: [],
      modes: [...AGY_MODES],
      source: 'not_found',
    };
  } else if (!probingEnabled) {
    agyProbe = {
      detected: true,
      logged_in: agySettingsExists,
      models: [],
      modes: [...AGY_MODES],
      source: agySettingsExists ? 'settings.json' : 'probe_disabled',
      bin: agyBin,
    };
  } else {
    const res = await exec(agyBin, ['models'], timeoutMs);
    const parsed = res.exitCode === 0 ? parseAgyModelsOutput(res.stdout) : [];
    const models = parsed.map((entry) => entry.id);
    if (models.length > 0) {
      agyProbe = {
        detected: true,
        logged_in: true,
        models,
        modes: [...AGY_MODES],
        source: 'agy models',
        bin: agyBin,
        model_details: parsed,
      };
    } else {
      agyProbe = {
        detected: true,
        logged_in: agySettingsExists,
        models: [],
        modes: [...AGY_MODES],
        source: agySettingsExists ? 'settings.json' : 'which',
        bin: agyBin,
      };
    }
  }

  // 2. omp
  const ompBin = which('omp');
  let ompProbe: HarnessProbeEntry;
  if (!ompBin) {
    ompProbe = {
      detected: false,
      logged_in: false,
      models: [],
      modes: [...PLAIN_MODES],
      source: 'not_found',
    };
  } else {
    const configPath = join(home, '.omp', 'agent', 'config.yml');
    const modelsPath = join(home, '.omp', 'agent', 'models.yml');
    const hasConfig = exists(configPath);
    const hasModels = exists(modelsPath);
    const configText = hasConfig ? readFile(configPath) : null;
    const modelsText = hasModels ? readFile(modelsPath) : null;
    const parsedConfig = configText ? parseOmpConfigYml(configText) : { roles: {}, models: [] };
    const parsedModelsYml = modelsText ? parseOmpModelsYml(modelsText) : [];
    const mergedModels = Array.from(new Set([...parsedConfig.models, ...parsedModelsYml]));
    const sources = [
      ...(hasConfig ? ['config.yml'] : []),
      ...(hasModels ? ['models.yml'] : []),
    ];
    ompProbe = {
      detected: true,
      logged_in: mergedModels.length > 0 || Object.keys(parsedConfig.roles).length > 0,
      models: mergedModels,
      modes: [...PLAIN_MODES],
      source: sources.length > 0 ? sources.join(' + ') : 'which',
      bin: ompBin,
      ...(Object.keys(parsedConfig.roles).length > 0 ? { roles: parsedConfig.roles } : {}),
    };
  }

  // 3. codex (NEVER read or return auth.json contents)
  const codexBin = which('codex');
  let codexProbe: HarnessProbeEntry;
  if (!codexBin) {
    codexProbe = {
      detected: false,
      logged_in: false,
      models: [],
      modes: [...PLAIN_MODES],
      source: 'not_found',
    };
  } else {
    const authPath = join(home, '.codex', 'auth.json');
    const configTomlPath = join(home, '.codex', 'config.toml');
    const hasAuth = exists(authPath);
    const hasConfigToml = exists(configTomlPath);
    const tomlText = hasConfigToml ? readFile(configTomlPath) : null;
    const codexModel = tomlText ? parseCodexConfigToml(tomlText) : null;
    const sources = [
      ...(hasAuth ? ['auth.json'] : []),
      ...(hasConfigToml ? ['config.toml'] : []),
    ];
    codexProbe = {
      detected: true,
      logged_in: hasAuth,
      models: codexModel ? [codexModel] : [],
      modes: [...PLAIN_MODES],
      source: sources.length > 0 ? sources.join(' + ') : 'which',
      bin: codexBin,
    };
  }

  // 4. claude-code (NEVER read or return credentials)
  const claudeBin = which('claude');
  let claudeProbe: HarnessProbeEntry;
  if (!claudeBin) {
    claudeProbe = {
      detected: false,
      logged_in: false,
      models: [],
      modes: [...PLAIN_MODES],
      source: 'not_found',
    };
  } else {
    const claudeJsonPath = join(home, '.claude', '.claude.json');
    const claudeSettingsPath = join(home, '.claude', 'settings.json');
    const hasClaudeJson = exists(claudeJsonPath);
    const hasSettingsJson = exists(claudeSettingsPath);
    const settingsText = hasSettingsJson ? readFile(claudeSettingsPath) : null;
    const settingsModel = settingsText ? parseClaudeSettingsModel(settingsText) : null;
    const sources = [
      ...(hasClaudeJson ? ['.claude.json'] : []),
      ...(hasSettingsJson ? ['settings.json'] : []),
    ];
    claudeProbe = {
      detected: true,
      logged_in: hasClaudeJson || hasSettingsJson,
      models: settingsModel ? [settingsModel] : [],
      modes: [...PLAIN_MODES],
      source: sources.length > 0 ? sources.join(' + ') : 'which',
      bin: claudeBin,
    };
  }

  // 5. hermes
  const hermesBin = which('hermes');
  const hermesProbe: HarnessProbeEntry = hermesBin
    ? {
        detected: true,
        logged_in: true,
        models: [],
        modes: [...PLAIN_MODES],
        source: 'which',
        bin: hermesBin,
      }
    : {
        detected: false,
        logged_in: false,
        models: [],
        modes: [...PLAIN_MODES],
        source: 'not_found',
      };

  return {
    probing_enabled: probingEnabled,
    harnesses: {
      agy: agyProbe,
      omp: ompProbe,
      codex: codexProbe,
      'claude-code': claudeProbe,
      hermes: hermesProbe,
    },
  };
}

function pickFirstMatch(models: string[], candidates: Array<string | RegExp>): string | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      const exact = models.find((m) => m === candidate);
      if (exact) return exact;
    } else {
      const hit = models.find((m) => candidate.test(m));
      if (hit) return hit;
    }
  }
  return undefined;
}

function buildAgyTiers(models: string[]): Record<TaskTier, TierRecommendation> {
  const fallbackPool = [/^claude-opus/i, /carbon/i, /^claude-sonnet/i];
  const neonExtremeOrHigh =
    pickFirstMatch(models, [
      'gemini-4-neon-xhigh',
      'gemini-4-neon-high',
      /neon.*xhigh/i,
      /neon.*high/i,
      /neon/i,
      ...fallbackPool,
    ]) ?? models[0] ?? 'gemini-4-neon-high';

  const neonHigh =
    pickFirstMatch(models, [
      'gemini-4-neon-high',
      'gemini-4-neon-xhigh',
      /neon.*high/i,
      /neon/i,
      ...fallbackPool,
    ]) ?? models[0] ?? 'gemini-4-neon-high';

  const hydrogenHigh =
    pickFirstMatch(models, [
      'gemini-4-hydrogen-high',
      'gemini-4-hydrogen-medium',
      /hydrogen.*high/i,
      /hydrogen/i,
      /carbon/i,
      /^claude-sonnet/i,
    ]) ?? models[0] ?? 'gemini-4-hydrogen-high';

  const hydrogenMediumOrLow =
    pickFirstMatch(models, [
      'gemini-4-hydrogen-medium',
      'gemini-4-hydrogen-low',
      'gemini-4-hydrogen-high',
      /hydrogen.*medium/i,
      /hydrogen.*low/i,
      /hydrogen/i,
      /^claude-sonnet/i,
      /carbon/i,
    ]) ?? models[0] ?? 'gemini-4-hydrogen-medium';

  return {
    extreme: {
      harness: 'agy',
      mode: 'swarm',
      model: neonExtremeOrHigh,
      worker_model: hydrogenHigh,
      effort: 'xhigh',
    },
    hard: {
      harness: 'agy',
      mode: 'swarm',
      model: neonHigh,
      worker_model: hydrogenHigh,
      effort: 'high',
    },
    normal: {
      harness: 'agy',
      mode: 'plain',
      model: hydrogenHigh,
      effort: 'medium',
    },
    simple: {
      harness: 'agy',
      mode: 'plain',
      model: hydrogenMediumOrLow,
      effort: 'low',
    },
  };
}

function buildOmpTiers(entry: HarnessProbeEntry): Record<TaskTier, TierRecommendation> {
  const roles = entry.roles ?? {};
  const llmModels = entry.models.filter((m) => !m.startsWith('web/'));

  const roleValue = (keys: string[]): string | undefined => {
    for (const key of keys) {
      const val = roles[key];
      if (val && !val.startsWith('@') && !val.startsWith('web/')) return val;
    }
    return undefined;
  };

  const standard =
    roleValue(['STANDARD', 'standard', 'default']) ??
    pickFirstMatch(llmModels, [/role-standard/i, /standard/i]) ??
    llmModels[0] ??
    'magpie/group/role-standard:high';

  const claudeOrTop =
    roleValue(['CLAUDE', 'claude']) ??
    pickFirstMatch(llmModels, [/role-claude/i, /claude/i, /opus/i, /role-gpt/i]) ??
    standard;

  const gptOrStandard =
    roleValue(['GPT', 'gpt']) ??
    pickFirstMatch(llmModels, [/role-gpt/i, /gpt/i, /role-standard/i]) ??
    standard;

  const liteOrStandard =
    roleValue(['LITE', 'lite']) ??
    pickFirstMatch(llmModels, [/role-lite/i, /lite/i, /mini/i, /haiku/i, /flash/i]) ??
    standard;

  return {
    extreme: { harness: 'omp', mode: 'plain', model: claudeOrTop, effort: 'xhigh' },
    hard: { harness: 'omp', mode: 'plain', model: gptOrStandard, effort: 'high' },
    normal: { harness: 'omp', mode: 'plain', model: standard, effort: 'medium' },
    simple: { harness: 'omp', mode: 'plain', model: liteOrStandard, effort: 'low' },
  };
}

function buildClaudeCodeTiers(entry: HarnessProbeEntry): Record<TaskTier, TierRecommendation> {
  const models = entry.models;
  const opus = pickFirstMatch(models, [/opus/i]) ?? 'opus';
  const sonnet =
    pickFirstMatch(models, [/sonnet/i]) ??
    models.find((m) => !/opus|haiku/i.test(m)) ??
    'sonnet';
  const haikuOrSonnet = pickFirstMatch(models, [/haiku/i]) ?? sonnet;

  return {
    extreme: { harness: 'claude-code', mode: 'plain', model: opus, effort: 'xhigh' },
    hard: { harness: 'claude-code', mode: 'plain', model: opus, effort: 'high' },
    normal: { harness: 'claude-code', mode: 'plain', model: sonnet, effort: 'medium' },
    simple: { harness: 'claude-code', mode: 'plain', model: haikuOrSonnet, effort: 'low' },
  };
}

function buildCodexTiers(entry: HarnessProbeEntry): Record<TaskTier, TierRecommendation> {
  const models = entry.models;
  const codexStd = models[0] ?? 'gpt-5-codex';
  const codexTop =
    pickFirstMatch(models, [/xhigh/i, /high/i, /pro/i, /codex/i, /gpt-5/i]) ?? codexStd;
  const codexFast =
    pickFirstMatch(models, [/mini/i, /lite/i, /fast/i, /flash/i]) ?? codexStd;

  return {
    extreme: { harness: 'codex', mode: 'plain', model: codexTop, effort: 'xhigh' },
    hard: { harness: 'codex', mode: 'plain', model: codexTop, effort: 'high' },
    normal: { harness: 'codex', mode: 'plain', model: codexStd, effort: 'medium' },
    simple: { harness: 'codex', mode: 'plain', model: codexFast, effort: 'low' },
  };
}

export function recommendModelPolicy(probeResult: LocalHarnessProbeResult): ModelPolicyRecommendation {
  const { agy, omp, codex } = probeResult.harnesses;
  const claudeCode = probeResult.harnesses['claude-code'];

  const agyLoggedIn = agy.detected && agy.logged_in;
  const ompHasConfig = omp.detected && (omp.models.length > 0 || Object.keys(omp.roles ?? {}).length > 0);
  const claudeLoggedIn = claudeCode.detected && claudeCode.logged_in;
  const codexLoggedIn = codex.detected && codex.logged_in;

  let subscription_profile: SubscriptionProfile;
  let recommended_harnesses: ProbeHarnessId[];
  let pairing_rationale: string;

  if (agyLoggedIn) {
    subscription_profile = 'agy';
    recommended_harnesses = ['agy', 'omp'];
    pairing_rationale =
      'Antigravity (agy) and OMP (omp) have independent quotas: agy handles primary 4-tier execution (extreme/hard swarm neon+hydrogen, normal/simple plain hydrogen), while omp provides independent quota offload and cross-family subagents.';
  } else if (claudeLoggedIn) {
    subscription_profile = 'claude';
    recommended_harnesses = ['claude-code', 'omp'];
    pairing_rationale =
      'Claude subscription pairs the official claude-code CLI across all 4 tiers (extreme/hard/normal/simple) with omp for other models and cross-family subagents.';
  } else {
    subscription_profile = 'omp-only';
    recommended_harnesses = ['omp'];
    pairing_rationale =
      'Codex and other third-party models do not restrict third-party harnesses, so omp alone covers all 4 tiers without requiring a separate Codex CLI harness.';
  }

  let primary: Exclude<ProbeHarnessId, 'hermes'>;
  let tiers: Record<TaskTier, TierRecommendation>;
  let basis: string;

  if (agyLoggedIn) {
    primary = 'agy';
    tiers = buildAgyTiers(agy.models);
    basis =
      agy.models.length > 0
        ? `Antigravity (agy) detected with ${agy.models.length} model(s) via ${agy.source}`
        : `Antigravity (agy) detected and logged in via ${agy.source}`;
  } else if (claudeLoggedIn) {
    primary = 'claude-code';
    tiers = buildClaudeCodeTiers(claudeCode);
    basis = `Claude Code (claude) detected and logged in via ${claudeCode.source}`;
  } else if (ompHasConfig) {
    primary = 'omp';
    tiers = buildOmpTiers(omp);
    basis = `OMP (omp) detected with ${omp.models.length} configured model(s) via ${omp.source}`;
  } else if (codexLoggedIn) {
    primary = 'codex';
    tiers = buildCodexTiers(codex);
    basis = `Codex (codex) detected and logged in via ${codex.source}`;
  } else if (agy.detected) {
    primary = 'agy';
    tiers = buildAgyTiers(agy.models);
    basis = `Antigravity (agy) detected as fallback (${agy.source})`;
  } else if (omp.detected) {
    primary = 'omp';
    tiers = buildOmpTiers(omp);
    basis = `OMP (omp) detected as fallback (${omp.source})`;
  } else if (claudeCode.detected) {
    primary = 'claude-code';
    tiers = buildClaudeCodeTiers(claudeCode);
    basis = `Claude Code (claude) detected as fallback (${claudeCode.source})`;
  } else if (codex.detected) {
    primary = 'codex';
    tiers = buildCodexTiers(codex);
    basis = `Codex (codex) detected as fallback (${codex.source})`;
  } else {
    primary = 'agy';
    tiers = buildAgyTiers([]);
    basis = 'No local harness detected; using default Antigravity (agy) 4-tier baseline';
  }

  const alternatives_by_harness: ModelPolicyRecommendation['alternatives_by_harness'] = {};
  if (primary !== 'agy' && agy.detected) {
    alternatives_by_harness.agy = buildAgyTiers(agy.models);
  }
  if (primary !== 'omp' && omp.detected) {
    alternatives_by_harness.omp = buildOmpTiers(omp);
  }
  if (primary !== 'claude-code' && claudeCode.detected) {
    alternatives_by_harness['claude-code'] = buildClaudeCodeTiers(claudeCode);
  }
  if (primary !== 'codex' && codex.detected) {
    alternatives_by_harness.codex = buildCodexTiers(codex);
  }

  return {
    default_tier: 'normal',
    subscription_profile,
    recommended_harnesses,
    pairing_rationale,
    tiers,
    basis,
    alternatives_by_harness,
  };
}

function escapeCell(value: string): string {
  return value.replace(/\|/g, '\\|');
}

const SUBSCRIPTION_PROFILE_LABEL: Record<SubscriptionProfile, string> = {
  agy: 'Antigravity (agy)',
  claude: 'Claude 订阅',
  'omp-only': 'Codex / 其他模型',
};

function formatPairingSummaryLine(policy: {
  subscription_profile?: SubscriptionProfile;
  recommended_harnesses?: readonly ProbeHarnessId[];
  pairing_rationale?: string;
}): string | null {
  const { subscription_profile, recommended_harnesses, pairing_rationale } = policy;
  if (!subscription_profile && (!recommended_harnesses || recommended_harnesses.length === 0) && !pairing_rationale) {
    return null;
  }
  const profileLabel = subscription_profile ? SUBSCRIPTION_PROFILE_LABEL[subscription_profile] : '自动探测';
  const harnessText = recommended_harnesses && recommended_harnesses.length > 0
    ? recommended_harnesses.map((h) => `\`${h}\``).join(' + ')
    : '-';
  const rationale = pairing_rationale ? pairing_rationale.replace(/\s+/g, ' ').trim() : '';
  return rationale
    ? `订阅搭配（${profileLabel}）：推荐 ${harnessText} — ${rationale}`
    : `订阅搭配（${profileLabel}）：推荐 ${harnessText}`;
}

export function formatModelPolicyTable(policy: {
  default_tier?: string;
  subscription_profile?: SubscriptionProfile;
  recommended_harnesses?: readonly ProbeHarnessId[];
  pairing_rationale?: string;
  tiers?: Partial<Record<TaskTier, Partial<TierRecommendation>>>;
}): string {
  const lines = [
    '| 任务难度 | 英文槽位 | Harness | Mode | 主模型 / 协作模型 | 推理强度 |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  const tiers = policy.tiers ?? {};
  for (const tier of TASK_TIERS) {
    const entry = tiers[tier];
    const zh = TASK_TIER_META[tier].zh;
    if (!entry) {
      lines.push(`| ${zh} | ${tier} | - | - | - | - |`);
      continue;
    }
    const harness = escapeCell(String(entry.harness ?? '-'));
    const mode = escapeCell(String(entry.mode ?? 'plain'));
    const mainModel = entry.model ? String(entry.model) : '-';
    const modelCol = entry.worker_model
      ? escapeCell(`${mainModel} / ${String(entry.worker_model)}`)
      : escapeCell(mainModel);
    const effort = escapeCell(String(entry.effort ?? '-'));
    lines.push(`| ${zh} | ${tier} | ${harness} | ${mode} | ${modelCol} | ${effort} |`);
  }
  const summaryLine = formatPairingSummaryLine(policy);
  if (summaryLine) {
    lines.push(summaryLine);
  }
  return lines.join('\n');
}
