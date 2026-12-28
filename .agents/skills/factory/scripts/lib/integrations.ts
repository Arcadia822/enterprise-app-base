import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { CliError, EXIT, truncate } from './errors.ts';
import { getObjectSpec } from './registry.ts';
import { isPlainObject, type FactoryConfig, type IntegrationManifest, type Issue } from './types.ts';

/**
 * Root of the Factory skill package.
 * Resolution priority:
 *   1. Project-local `<project>/.agents/skills/factory` (self-contained repo)
 *   2. Current script's own skill package root
 *   3. Global fallback `~/.agents/skills/factory`
 */
export function factoryRoot(project?: string): string {
  if (typeof project === 'string' && project.trim().length > 0) {
    const localCandidate = join(resolve(project), '.agents', 'skills', 'factory');
    if (existsSync(join(localCandidate, 'integrations')) && existsSync(join(localCandidate, 'SKILL.md'))) {
      return localCandidate;
    }
  }
  const selfRoot = resolve(dirname(import.meta.path), '..', '..');
  if (existsSync(join(selfRoot, 'integrations'))) {
    return selfRoot;
  }
  const globalCandidate = join(homedir(), '.agents', 'skills', 'factory');
  if (existsSync(join(globalCandidate, 'integrations'))) {
    return globalCandidate;
  }
  return selfRoot;
}

export function factoryCliPath(project?: string): string {
  return join(factoryRoot(project), 'scripts', 'factory-cli.ts');
}


/**
 * Entrypoints must stay inside the integration directory they are declared in:
 * an absolute path or a `../` escape is a config error, never a silent success.
 */
function resolveInside(dir: string, rel: string): string | null {
  if (rel.trim().length === 0 || isAbsolute(rel)) return null;
  const absolute = resolve(dir, rel);
  const relPath = relative(dir, absolute);
  if (relPath === '' || relPath.startsWith('..') || isAbsolute(relPath)) return null;
  return absolute;
}

async function loadManifest(
  yamlPath: string,
  dir: string,
  dirName: string,
  issues: Issue[],
): Promise<IntegrationManifest | null> {
  const error = (message: string) => issues.push({ level: 'error', path: yamlPath, message });
  let parsed: unknown;
  try {
    parsed = Bun.YAML.parse(await Bun.file(yamlPath).text());
  } catch (cause) {
    error(`不是合法 YAML：${truncate(String(cause))}`);
    return null;
  }
  if (!isPlainObject(parsed)) {
    error('必须是 name / provides / entrypoint 的映射');
    return null;
  }
  const name = parsed.name;
  if (typeof name !== 'string' || name.trim().length === 0) {
    error('name 必填');
    return null;
  }
  if (name !== dirName) error(`name (${name}) 必须与目录名 (${dirName}) 一致`);

  const provides: Record<string, string[]> = {};
  if (!isPlainObject(parsed.provides)) {
    error('provides 必填：能力 → 动词数组');
  } else {
    for (const [capability, verbs] of Object.entries(parsed.provides)) {
      if (!Array.isArray(verbs) || verbs.length === 0 || verbs.some((verb) => typeof verb !== 'string' || verb.trim().length === 0)) {
        error(`provides.${capability} 必须是非空动词数组`);
        continue;
      }
      provides[capability] = verbs as string[];
    }
    if (Object.keys(provides).length === 0) error('provides 至少声明一个能力');
  }

  if (typeof parsed.entrypoint !== 'string') {
    error('entrypoint 必填（相对 integration 目录的路径）');
    return null;
  }
  const entrypointPath = resolveInside(dir, parsed.entrypoint);
  if (entrypointPath === null) {
    error(`entrypoint 必须是 integration 目录内的相对路径（当前 ${JSON.stringify(parsed.entrypoint)}）`);
  } else if (!(await Bun.file(entrypointPath).exists())) {
    error(`entrypoint 文件不存在: ${parsed.entrypoint}`);
  }

  let checkPath: string | undefined;
  let check: string | undefined;
  if (parsed.check !== undefined) {
    if (typeof parsed.check !== 'string' || parsed.check.trim().length === 0) {
      error('check 必须是相对路径或字符串 "check"');
    } else {
      check = parsed.check;
      if (parsed.check !== 'check') {
        const resolved = resolveInside(dir, parsed.check);
        if (resolved === null) error(`check 必须是 integration 目录内的相对路径（当前 ${JSON.stringify(parsed.check)}）`);
        else if (!(await Bun.file(resolved).exists())) error(`check 文件不存在: ${parsed.check}`);
        else checkPath = resolved;
      }
    }
  }

  const requires = isPlainObject(parsed.requires) ? parsed.requires : {};
  const bins = Array.isArray(requires.bins) ? requires.bins.filter((bin): bin is string => typeof bin === 'string') : [];
  const timeout = typeof parsed.timeout === 'number' && parsed.timeout > 0 ? parsed.timeout : undefined;

  // Buckets the core reads by name: `host` (native_loop / native_timer),
  // `worker` (subagents / role_models / ui_control), `runtime` (traits such as
  // interactive_session). Unknown bucket names pass through: setup questions
  // are driven by the trait, not by a fixed vocabulary.
  const capabilities: Record<string, string[]> = {};
  if (parsed.capabilities !== undefined) {
    if (!isPlainObject(parsed.capabilities)) {
      error('capabilities 必须是 桶名 → trait 列表 的映射');
    } else {
      for (const [bucket, rawTraits] of Object.entries(parsed.capabilities)) {
        if (!Array.isArray(rawTraits) || rawTraits.some((trait: unknown) => typeof trait !== 'string' || trait.trim().length === 0)) {
          error(`capabilities.${bucket} 必须是 trait 字符串数组`);
          continue;
        }
        capabilities[bucket] = rawTraits as string[];
      }
    }
  }

  if (entrypointPath === null) return null;
  return {
    name,
    provides,
    entrypoint: parsed.entrypoint,
    check,
    requires: { bins },
    capabilities: parsed.capabilities !== undefined ? capabilities : undefined,
    skills: Array.isArray(parsed.skills) ? parsed.skills.filter((skill): skill is string => typeof skill === 'string') : undefined,
    config: isPlainObject(parsed.config) ? parsed.config : undefined,
    timeout,
    dir,
    entrypointPath,
    checkPath,
  };
}

export interface ManifestLoad {
  manifests: Map<string, IntegrationManifest>;
  issues: Issue[];
  roots: string[];
}

/**
 * Discovers integration manifests from the skill package plus any
 * `integration_dirs` the project added (resolved against the project).
 */
export async function loadManifests(project: string, config: FactoryConfig | null): Promise<ManifestLoad> {
  const issues: Issue[] = [];
  const manifests = new Map<string, IntegrationManifest>();
  const packageRoot = join(factoryRoot(project), 'integrations');
  const roots: string[] = [packageRoot];
  const extraDirs = Array.isArray(config?.integration_dirs) ? config.integration_dirs : [];
  for (const dir of extraDirs) {
    if (typeof dir !== 'string' || dir.trim().length === 0) continue;
    roots.push(isAbsolute(dir) ? dir : resolve(project, dir));
  }

  for (const root of roots) {
    let entries;
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      issues.push({
        level: 'error',
        path: root,
        message: root === packageRoot ? 'skill 包缺少 integrations/ 目录' : 'integration_dirs 指向的目录不存在',
      });
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dir = join(root, entry.name);
      const yamlPath = join(dir, 'integration.yaml');
      if (!(await Bun.file(yamlPath).exists())) continue;
      const manifest = await loadManifest(yamlPath, dir, entry.name, issues);
      if (!manifest) continue;
      if (manifests.has(manifest.name)) {
        issues.push({ level: 'error', path: yamlPath, message: `integration 名重复: ${manifest.name}` });
        continue;
      }
      manifests.set(manifest.name, manifest);
    }
  }
  return { manifests, issues, roots };
}

const BOUND_CAPABILITIES = ['task', 'runtime', 'channel', 'repository', 'compute'] as const;

/**
 * Binding checks: a bound capability must resolve to a manifest that declares
 * it, and every registered verb of that object must be declared by the
 * provider — that is the CLI / manifest / entrypoint intersection.
 * `workflow` is absent on purpose: native workflows are files, not a slot.
 */
export function checkBindingIssues(config: FactoryConfig, manifests: Map<string, IntegrationManifest>): Issue[] {
  const issues: Issue[] = [];
  const bind = isPlainObject(config.bind) ? config.bind : {};
  const available = [...manifests.keys()].sort().join(', ') || '（无）';

  for (const capability of BOUND_CAPABILITIES) {
    const name = bind[capability];
    if (typeof name !== 'string' || name.trim().length === 0) continue;
    const manifest = manifests.get(name);
    if (!manifest) {
      issues.push({ level: 'error', path: `bind.${capability}`, message: `找不到 integration '${name}'（可用: ${available}）` });
      continue;
    }
    const declared = manifest.provides[capability];
    if (!declared || declared.length === 0) {
      issues.push({ level: 'error', path: `bind.${capability}`, message: `integration '${name}' 不提供 ${capability}` });
      continue;
    }
    const registered = getObjectSpec(capability)?.verbs.map((verb) => verb.verb) ?? [];
    const missing = registered.filter((verb) => !declared.includes(verb));
    if (missing.length > 0) {
      issues.push({
        level: 'warning',
        path: `bind.${capability}`,
        message: `integration '${name}' 未声明动词 ${missing.join(', ')}；这些动词会被拒绝`,
      });
    }
    const absent = (manifest.requires?.bins ?? []).filter((bin) => Bun.which(bin) === null);
    if (absent.length > 0) {
      issues.push({
        level: 'warning',
        path: `bind.${capability}`,
        message: `integration '${name}' 需要但当前 PATH 找不到: ${absent.join(', ')}（远端运行环境可能具备，doctor --live 会实测）`,
      });
    }
  }
  return issues;
}

export function requireIntegration(
  load: ManifestLoad,
  name: string,
  capability: string,
  verb: string,
  usage: string,
): IntegrationManifest {
  const manifest = load.manifests.get(name);
  const available = [...load.manifests.keys()].sort().join(', ') || '（无）';
  if (!manifest) {
    throw new CliError('provider_not_found', `bind.${capability} 指向的 integration '${name}' 不存在（可用: ${available}）`, {
      exitCode: EXIT.usage,
      usage,
    });
  }
  const declared = manifest.provides[capability] ?? [];
  if (!declared.includes(verb)) {
    throw new CliError(
      'verb_not_provided',
      `integration '${name}' 不提供 ${capability} ${verb}（已声明: ${declared.join(', ') || '无'}）`,
      { exitCode: EXIT.usage, usage },
    );
  }
  return manifest;
}
