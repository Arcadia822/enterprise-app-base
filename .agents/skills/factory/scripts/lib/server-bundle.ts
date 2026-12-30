/**
 * Deterministic, portable, non-secret server-side project resource bundle
 * under `<project>/.factory/server/` (or `deployment.server_resources.*`).
 *
 * Output contains no timestamps, no absolute machine paths, and no secret values
 * so `--check` detects config/template drift cleanly.
 */
import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { assignDirPath, defaultFactoryDir, persistentRoleIds } from './assign-skills.ts';
import { subagentIds } from './subagent-sync.ts';
import {
  collectSecretEnvNames,
  normalizePersistentAgents,
  normalizePersistentInboxes,
  normalizePersistentSchedules,
} from './config.ts';
import { isPlainObject, type FactoryConfig } from './types.ts';

export const SERVER_BUNDLE_DEFAULTS = {
  skills: '.factory/server/skills-manifest.json',
  amg_client: '.factory/server/amg-client.json',
  envctl: '.factory/server/envctl.json',
  bootstrap: '.factory/server/bootstrap.sh',
} as const;

export const MANAGED_STACK_TOOLS = ['tern', 'agy', 'omp', 'amg', 'bun', 'wt'] as const;

function resolveCarrier(config: FactoryConfig): 'tern' | 'tmux' {
  const bindRuntime = isPlainObject(config.bind) && typeof config.bind.runtime === 'string'
    ? config.bind.runtime.trim()
    : '';
  return bindRuntime === 'tmux' ? 'tmux' : 'tern';
}

function managedStackToolsFor(config: FactoryConfig): string[] {
  const carrier = resolveCarrier(config);
  return [carrier, 'agy', 'omp', 'amg', 'bun', 'wt'];
}

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export interface ServerBundleFile {
  /** Project-root-relative POSIX path. */
  path: string;
  content: string;
  mode?: number;
}

export interface ServerBundleDrift {
  path: string;
  reason: 'missing' | 'changed' | 'mode';
}

export interface ServerBundlePlan {
  projectRoot: string;
  projectName: string;
  files: ServerBundleFile[];
}

export interface ServerBundleWriteResult {
  written: string[];
  unchanged: string[];
  files: string[];
}

export interface ServerBundleOptions {
  factoryDir?: string;
}

interface SkillsetManifest {
  version: string;
  skills: string[];
}

function resolveResourcePath(candidate: unknown, fallback: string): string {
  if (typeof candidate !== 'string') return fallback;
  const trimmed = candidate.trim().replaceAll('\\', '/').replace(/^\.\//, '');
  if (trimmed.length === 0 || isAbsolute(trimmed) || trimmed.startsWith('/')) return fallback;
  if (trimmed.split('/').some((part) => part === '..')) return fallback;
  return trimmed;
}

async function readSkillsetManifest(factoryDir: string): Promise<SkillsetManifest> {
  try {
    const raw = await readFile(join(factoryDir, 'skillset.json'), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) return { version: '', skills: [] };
    const version = typeof parsed.version === 'string' ? parsed.version : '';
    const skills = Array.isArray(parsed.skills)
      ? parsed.skills.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : [];
    return { version, skills };
  } catch {
    return { version: '', skills: [] };
  }
}

function harnessToBin(harness: string | undefined): string | null {
  switch (harness) {
    case 'agy':
      return 'agy';
    case 'omp':
      return 'omp';
    case 'codex':
      return 'codex';
    case 'claude-code':
      return 'claude';
    case 'hermes':
      return 'hermes';
    default:
      return null;
  }
}

function collectRequiredTools(config: FactoryConfig): string[] {
  const tools = new Set<string>(['git', ...managedStackToolsFor(config)]);
  const bind = isPlainObject(config.bind) ? config.bind : {};

  if (bind.repository === 'github') tools.add('gh');
  if (bind.task === 'linear') tools.add('linctl');

  const agents = normalizePersistentAgents(config.persist);
  const addHarness = (harness: unknown): void => {
    if (typeof harness !== 'string') return;
    const bin = harnessToBin(harness.trim());
    if (bin !== null) tools.add(bin);
  };

  addHarness(config.persist?.defaults?.harness);
  for (const agent of Object.values(agents)) addHarness(agent.harness);
  if (isPlainObject(config.model_policy) && isPlainObject(config.model_policy.tiers)) {
    for (const tier of Object.values(config.model_policy.tiers)) {
      if (isPlainObject(tier)) addHarness(tier.harness);
    }
  }

  if (isPlainObject(config.secrets) && config.secrets.provider === '1password') {
    tools.add('op');
  }

  return [...tools];
}

function renderSkillsManifest(
  projectName: string,
  skillset: SkillsetManifest,
  roleIds: string[],
  subagentIdList: string[],
): string {
  const doc = {
    schema_version: 1,
    project: projectName,
    skillset_version: skillset.version,
    core_skills: skillset.skills,
    project_skills: roleIds.map((role) => ({
      role,
      name: `assign-${role}`,
      path: `${assignDirPath(role)}/`,
    })),
    subagents: {
      ids: subagentIdList,
      agy: '.agents/agents',
      omp: '.omp/agents',
      'claude-code': '.claude/agents',
      sync_cmd: 'bun .agents/skills/factory/scripts/sync-subagents.ts --project . --write',
      check_cmd: 'bun .agents/skills/factory/scripts/sync-subagents.ts --project . --check',
    },
    install_root: '.agents/skills (fallback: ~/.agents/skills)',
    recommended_steps: [
      'Use project-local .agents/skills/factory (or sync into ~/.agents/skills/factory as global fallback)',
      'Verify project-local .agents/skills/assign-<role>/ via: bun .agents/skills/factory/scripts/assign-skills.ts --project . --check',
      'Verify project-local subagents (.agents/agents/, .omp/agents/) via: bun .agents/skills/factory/scripts/sync-subagents.ts --project . --check',
    ],
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

function renderAmgClientDescriptor(projectName: string, config: FactoryConfig): string {
  const amgCfg = isPlainObject(config.integrations) && isPlainObject(config.integrations.amg)
    ? config.integrations.amg
    : {};
  const channelMode = typeof amgCfg.channel_mode === 'string' && amgCfg.channel_mode.trim().length > 0
    ? amgCfg.channel_mode.trim()
    : 'bot_channel';
  const resourceId = typeof amgCfg.resource_id === 'string' && amgCfg.resource_id.trim().length > 0
    ? amgCfg.resource_id.trim()
    : null;
  const agentsMap = normalizePersistentAgents(config.persist);
  const sortedRoles = Object.keys(agentsMap).sort();
  const agents = Object.fromEntries(
    sortedRoles.map((role) => {
      const entry = agentsMap[role]!;
      return [
        role,
        {
          amg_agent: entry.amg_agent,
          ...(entry.harness ? { harness: entry.harness } : {}),
          ...(entry.spawn_mode ? { spawn_mode: entry.spawn_mode } : {}),
          ...(entry.session_mode ? { session_mode: entry.session_mode } : {}),
          ...(entry.target ? { target: entry.target } : {}),
          subscriptions: entry.subscriptions.map((sub) => ({
            app: sub.app,
            ...(sub.resource_id ? { resource_id: sub.resource_id } : {}),
            ...(sub.channel ? { channel: sub.channel } : {}),
            ...(sub.inbox ? { inbox: sub.inbox } : {}),
            enable_notify: sub.enable_notify,
          })),
        },
      ];
    }),
  );
  const inboxes = normalizePersistentInboxes(config.persist).map((inbox) => ({
    name: inbox.name,
    owner: inbox.owner,
    ...(inbox.id ? { id: inbox.id } : {}),
    ...(inbox.source ? { source: inbox.source } : {}),
    ...(inbox.policy ? { policy: inbox.policy } : {}),
  }));
  const schedules = normalizePersistentSchedules(config.persist).map((schedule) => schedule.id);

  const doc = {
    schema_version: 1,
    project: projectName,
    gateway_url_env: 'AMG_GATEWAY_URL',
    channel_mode: channelMode,
    resource_id: resourceId,
    agents,
    inboxes,
    schedules,
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

function renderEnvctlBaseline(projectName: string, config: FactoryConfig): string {
  const deployment = isPlainObject(config.deployment) ? config.deployment : {};
  const template = typeof deployment.envctl_template === 'string' && deployment.envctl_template.trim().length > 0
    ? deployment.envctl_template.trim()
    : 'headless-runner';
  const serverTarget = typeof deployment.server_target === 'string' && deployment.server_target.trim().length > 0
    ? deployment.server_target.trim()
    : null;
  const secretsProvider = isPlainObject(config.secrets) && typeof config.secrets.provider === 'string'
    ? config.secrets.provider
    : null;
  const agentsMap = normalizePersistentAgents(config.persist);
  const defaultHarness = typeof config.persist?.defaults?.harness === 'string' && config.persist.defaults.harness !== 'inherit'
    ? config.persist.defaults.harness
    : 'agy';
  const persistAgents = Object.fromEntries(
    Object.keys(agentsMap)
      .sort()
      .map((role) => {
        const entry = agentsMap[role]!;
        const resolvedHarness = entry.harness && entry.harness !== 'inherit' ? entry.harness : defaultHarness;
        const placement = resolvedHarness === 'hermes' ? 'detached' : 'managed_stack';
        return [
          role,
          {
            amg_agent: entry.amg_agent,
            harness: resolvedHarness,
            placement,
          },
        ];
      }),
  );

  const carrier = resolveCarrier(config);
  const stackTools = managedStackToolsFor(config);
  const doc = {
    schema_version: 1,
    project: projectName,
    template,
    server_target: serverTarget,
    secrets_provider: secretsProvider,
    managed_stack: stackTools,
    managed_stack_layout: {
      carrier,
      harnesses: ['agy', 'omp'],
      channel: 'amg',
      runtime: ['bun', 'wt'],
      envctl_managed: true,
    },
    persist_agents: persistAgents,
    required_tools: collectRequiredTools(config),
    required_env: collectSecretEnvNames(config),
    verify_command: 'envctl env doctor --json',
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

function renderBootstrapScript(config: FactoryConfig): string {
  const tools = collectRequiredTools(config);
  const needsAmg = tools.includes('amg');
  const agentsMap = normalizePersistentAgents(config.persist);
  const defaultHarness = typeof config.persist?.defaults?.harness === 'string' && config.persist.defaults.harness !== 'inherit'
    ? config.persist.defaults.harness
    : 'agy';
  const detachedRoles = Object.keys(agentsMap)
    .sort()
    .filter((role) => {
      const h = agentsMap[role]!.harness;
      const resolved = h && h !== 'inherit' ? h : defaultHarness;
      return resolved === 'hermes';
    })
    .map((role) => role.replace(/[^A-Za-z0-9._-]/g, '_'));
  const secretsProvider = isPlainObject(config.secrets) && typeof config.secrets.provider === 'string'
    ? config.secrets.provider
    : null;
  const carrier = resolveCarrier(config);
  const stackTools = managedStackToolsFor(config);
  const rawDotenvFile = isPlainObject(config.secrets) && typeof config.secrets.file === 'string' && config.secrets.file.trim().length > 0
    ? config.secrets.file.trim().replace(/^\.\//, '')
    : '.env';
  if (/[\u0000-\u001f\u007f]/.test(rawDotenvFile)) {
    throw new Error(`Invalid secrets.file path containing control characters: ${JSON.stringify(rawDotenvFile)}`);
  }
  const dotenvFile = rawDotenvFile;

  const lines = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    '',
    'find_project_root() {',
    '  if [ -f "$PWD/.factory/factory.yaml" ]; then',
    '    printf \'%s\\n\' "$PWD"',
    '    return 0',
    '  fi',
    '  local dir',
    '  dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"',
    '  local i=0',
    '  while [ "$i" -lt 6 ]; do',
    '    if [ -f "$dir/.factory/factory.yaml" ]; then',
    '      printf \'%s\\n\' "$dir"',
    '      return 0',
    '    fi',
    '    local parent',
    '    parent="$(dirname "$dir")"',
    '    [ "$parent" = "$dir" ] && break',
    '    dir="$parent"',
    '    i=$((i + 1))',
    '  done',
    '  printf \'%s\\n\' "$PWD"',
    '}',
    '',
    'PROJECT_ROOT="$(find_project_root)"',
    'cd "$PROJECT_ROOT"',
    '',
    '# 1. Check baseline tools (git & bun)',
    'for bin in git bun; do',
    '  if ! command -v "$bin" >/dev/null 2>&1; then',
    '    echo "error: missing required tool \'$bin\' on PATH" >&2',
    '    exit 1',
    '  fi',
    'done',
    '',
    `# 2. Verify Factory managed execution stack (envctl -> ${carrier} + agy / omp + amg + bun + wt)`,
    `MANAGED_STACK_TOOLS=(${stackTools.join(' ')})`,
    'for bin in "${MANAGED_STACK_TOOLS[@]}"; do',
    '  if ! command -v "$bin" >/dev/null 2>&1; then',
    '    echo "warn: managed stack tool \'$bin\' not found on PATH (provision via envctl)" >&2',
    '  fi',
    'done',
    ...(detachedRoles.length > 0
      ? [
          `# Note: detached persist agent role(s) (${detachedRoles.join(', ')}) may run on an external host (e.g. hermes) connected over AMG.`,
        ]
      : []),
    'if command -v envctl >/dev/null 2>&1; then',
    '  envctl env doctor --json',
    'else',
    '  echo "info: envctl not on PATH; skipping envctl env doctor" >&2',
    'fi',
    '',
    '# 3. Check project-local .agents/skills/factory first, then ~/.agents/skills/factory (syncing if FACTORY_SKILLSET_REPO is set), and .agents/skills/assign-*',
    'SKILLS_HOME="${FACTORY_SKILLS_HOME:-$HOME/.agents/skills}"',
    'if [ -d "$PROJECT_ROOT/.agents/skills/factory/scripts" ]; then',
    '  FACTORY_DIR="$PROJECT_ROOT/.agents/skills/factory"',
    'else',
    '  FACTORY_DIR="$SKILLS_HOME/factory"',
    '  if [ ! -d "$FACTORY_DIR" ] && [ -n "${FACTORY_SKILLSET_REPO:-}" ]; then',
    '    mkdir -p "$SKILLS_HOME"',
    '    TMP_SKILL_SYNC="$(mktemp -d)"',
    '    trap \'rm -rf "$TMP_SKILL_SYNC"\' EXIT',
    '    git clone --depth 1 "$FACTORY_SKILLSET_REPO" "$TMP_SKILL_SYNC/repo"',
    '    if [ -d "$TMP_SKILL_SYNC/repo/skills/factory" ]; then',
    '      cp -R "$TMP_SKILL_SYNC/repo/skills/factory" "$FACTORY_DIR"',
    '    fi',
    '  fi',
    'fi',
    'if [ ! -d "$FACTORY_DIR" ]; then',
    '  echo "error: missing $FACTORY_DIR (set FACTORY_SKILLSET_REPO or install factory skill)" >&2',
    '  exit 1',
    'fi',
    'if ! compgen -G "$PROJECT_ROOT/.agents/skills/assign-*" >/dev/null 2>&1; then',
    '  bun "$FACTORY_DIR/scripts/assign-skills.ts" --project "$PROJECT_ROOT" --write',
    'else',
    '  bun "$FACTORY_DIR/scripts/assign-skills.ts" --project "$PROJECT_ROOT" --check || \\',
    '    bun "$FACTORY_DIR/scripts/assign-skills.ts" --project "$PROJECT_ROOT" --write',
    'fi',
    'if [ -f "$FACTORY_DIR/scripts/sync-subagents.ts" ]; then',
    '  if ! compgen -G "$PROJECT_ROOT/.agents/agents/*.md" >/dev/null 2>&1 || ! compgen -G "$PROJECT_ROOT/.omp/agents/*.md" >/dev/null 2>&1; then',
    '    bun "$FACTORY_DIR/scripts/sync-subagents.ts" --project "$PROJECT_ROOT" --write',
    '  else',
    '    bun "$FACTORY_DIR/scripts/sync-subagents.ts" --project "$PROJECT_ROOT" --check || \\',
    '      echo "warn: subagent definitions drifted; run: bun \\"$FACTORY_DIR/scripts/sync-subagents.ts\\" --project \\"$PROJECT_ROOT\\" --write" >&2',
    '  fi',
    'fi',
    '',
  ];

  lines.push('# 4. Check AMG & secrets prerequisites (never prints secret values)');
  if (needsAmg) {
    lines.push(
      'if ! command -v amg >/dev/null 2>&1; then',
      '  echo "warn: amg binary not found on PATH" >&2',
      'fi',
      'if [ -z "${AMG_GATEWAY_URL:-}" ]; then',
      '  echo "warn: AMG_GATEWAY_URL is not set" >&2',
      'fi',
    );
  } else {
    lines.push(
      'if [ -n "${AMG_GATEWAY_URL:-}" ] && ! command -v amg >/dev/null 2>&1; then',
      '  echo "warn: AMG_GATEWAY_URL is set but amg binary is not on PATH" >&2',
      'fi',
    );
  }

  if (secretsProvider === '1password') {
    lines.push(
      'if ! command -v op >/dev/null 2>&1; then',
      '  echo "error: secrets.provider=1password requires \'op\' CLI on PATH" >&2',
      '  exit 1',
      'fi',
    );
  } else if (secretsProvider === 'dotenv') {
    lines.push(
      `DOTENV_FILE=${shellSingleQuote(dotenvFile)}`,
      'if [ ! -f "$PROJECT_ROOT/$DOTENV_FILE" ]; then',
      '  echo "warn: secrets.provider=dotenv expects $PROJECT_ROOT/$DOTENV_FILE to exist" >&2',
      'fi',
    );
  }

  lines.push(
    '',
    '# 5. Verify Factory onboarding readiness',
    'exec bun "$FACTORY_DIR/scripts/factory-cli.ts" --project "$PROJECT_ROOT" onboarding verify --json',
    '',
  );

  return lines.join('\n');
}

/** Plans all `.factory/server/*` artifacts deterministically without writing to disk. */
export async function planServerBundle(
  project: string,
  config: FactoryConfig,
  options: ServerBundleOptions = {},
): Promise<ServerBundlePlan> {
  const projectRoot = resolve(project);
  const factoryDir = resolve(options.factoryDir ?? defaultFactoryDir(projectRoot));
  const projectName = typeof config.name === 'string' && config.name.trim().length > 0
    ? config.name.trim()
    : 'project';

  const skillset = await readSkillsetManifest(factoryDir);
  let roleIds: string[] = [];
  try {
    roleIds = await persistentRoleIds(factoryDir, projectRoot);
  } catch {
    roleIds = [];
  }
  let subagentIdList: string[] = [];
  try {
    subagentIdList = await subagentIds(factoryDir, projectRoot);
  } catch {
    subagentIdList = [];
  }

  const resCfg = isPlainObject(config.deployment) && isPlainObject(config.deployment.server_resources)
    ? config.deployment.server_resources
    : {};

  const skillsPath = resolveResourcePath(resCfg.skills, SERVER_BUNDLE_DEFAULTS.skills);
  const amgClientPath = resolveResourcePath(resCfg.amg_client, SERVER_BUNDLE_DEFAULTS.amg_client);
  const envctlPath = resolveResourcePath(resCfg.envctl, SERVER_BUNDLE_DEFAULTS.envctl);
  const bootstrapPath = resolveResourcePath(resCfg.bootstrap, SERVER_BUNDLE_DEFAULTS.bootstrap);

  return {
    projectRoot,
    projectName,
    files: [
      {
        path: skillsPath,
        content: renderSkillsManifest(projectName, skillset, roleIds, subagentIdList),
      },
      {
        path: amgClientPath,
        content: renderAmgClientDescriptor(projectName, config),
      },
      {
        path: envctlPath,
        content: renderEnvctlBaseline(projectName, config),
      },
      {
        path: bootstrapPath,
        content: renderBootstrapScript(config),
        mode: 0o755,
      },
    ],
  };
}

/** Checks whether generated `.factory/server/*` files match the current config and templates. */
export async function checkServerBundle(
  project: string,
  config: FactoryConfig,
  options: ServerBundleOptions = {},
): Promise<ServerBundleDrift[]> {
  const plan = await planServerBundle(project, config, options);
  const drift: ServerBundleDrift[] = [];
  for (const file of plan.files) {
    const abs = join(plan.projectRoot, file.path);
    let current: string;
    try {
      current = await readFile(abs, 'utf8');
    } catch {
      drift.push({ path: file.path, reason: 'missing' });
      continue;
    }
    if (current !== file.content) {
      drift.push({ path: file.path, reason: 'changed' });
      continue;
    }
    if (file.mode !== undefined && (file.mode & 0o111) !== 0) {
      try {
        const st = await stat(abs);
        if ((st.mode & 0o111) === 0) {
          drift.push({ path: file.path, reason: 'mode' });
        }
      } catch {
        drift.push({ path: file.path, reason: 'missing' });
      }
    }
  }
  return drift;
}

/** Writes `.factory/server/*` idempotently and sets executable permissions on `bootstrap.sh`. */
export async function writeServerBundle(
  project: string,
  config: FactoryConfig,
  options: ServerBundleOptions = {},
): Promise<ServerBundleWriteResult> {
  const plan = await planServerBundle(project, config, options);
  const written: string[] = [];
  const unchanged: string[] = [];
  const files: string[] = [];

  for (const file of plan.files) {
    files.push(file.path);
    const abs = join(plan.projectRoot, file.path);
    let sameContent = false;
    let sameMode = file.mode === undefined;
    try {
      const existing = await readFile(abs, 'utf8');
      sameContent = existing === file.content;
      if (sameContent && file.mode !== undefined) {
        const st = await stat(abs);
        sameMode = (st.mode & 0o777) === file.mode;
      }
    } catch {
      sameContent = false;
    }

    if (sameContent && sameMode) {
      unchanged.push(file.path);
      continue;
    }

    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, file.content, 'utf8');
    if (file.mode !== undefined) {
      await chmod(abs, file.mode);
    }
    written.push(file.path);
  }

  return { written, unchanged, files };
}
