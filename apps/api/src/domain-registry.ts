import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { ApiDomainExtension } from '@local-bi/contracts';
import { BUNDLED_API_DOMAINS, BUNDLED_DEFAULT_DOMAIN_ID } from './bundled-domain.ts';

export const FALLBACK_API_DOMAIN_ID = 'template-demo';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '../../..');
const DEFAULT_DOMAINS_ROOT = join(REPO_ROOT, 'domains');
const DOMAIN_ID_RE = /^[a-z][a-z0-9-]{1,31}$/;

export interface DiscoveredApiDomain {
  readonly domainId: string;
  readonly dirName: string;
  readonly domainDir: string;
  readonly apiEntryPath: string;
  readonly status?: string;
  readonly aliases: readonly string[];
}

const runtimeCache = new Map<string, ApiDomainExtension>(Object.entries(BUNDLED_API_DOMAINS));

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isWithinRoot(canonicalTarget: string, canonicalRoot: string): boolean {
  return canonicalTarget.startsWith(canonicalRoot + sep);
}

function findApiEntryPath(domainDir: string): string | null {
  for (const rel of ['api/index.ts', 'api/index.mts', 'api/index.mjs', 'api/index.js']) {
    const candidate = join(domainDir, rel);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function extractApiDomainExtension(
  mod: Record<string, unknown>,
  expectedDomainId?: string,
): ApiDomainExtension | null {
  let fallback: ApiDomainExtension | null = null;
  for (const [key, value] of Object.entries(mod)) {
    if (!isObjectRecord(value) || typeof value.domainId !== 'string') {
      continue;
    }
    if (isObjectRecord(value.navigation) && typeof value.getPageTitle === 'function') {
      continue;
    }
    const candidate = value as unknown as ApiDomainExtension;
    if (expectedDomainId && candidate.domainId === expectedDomainId) {
      return candidate;
    }
    if (
      Array.isArray(value.slices) ||
      Array.isArray(value.mcpTools) ||
      isObjectRecord(value.columnWhitelists) ||
      isObjectRecord(value.permissionsCatalog) ||
      isObjectRecord(value.cerbos) ||
      isObjectRecord(value.observability) ||
      key.toLowerCase().includes('apiextension')
    ) {
      fallback = fallback ?? candidate;
      continue;
    }
    if (fallback === null) {
      fallback = candidate;
    }
  }
  return fallback;
}

function resolveEffectiveDomainsRoot(
  domainsRoot?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): { readonly root: string; readonly isCustom: boolean } {
  if (domainsRoot !== undefined) {
    return { root: resolve(domainsRoot), isCustom: true };
  }
  const envDir = env.BI_DOMAINS_DIR?.trim();
  if (envDir) {
    return { root: resolve(envDir), isCustom: true };
  }
  return { root: DEFAULT_DOMAINS_ROOT, isCustom: false };
}

export function discoverApiDomainManifests(
  domainsRoot?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): readonly DiscoveredApiDomain[] {
  const effectiveRoot = resolveEffectiveDomainsRoot(domainsRoot, env).root;
  if (!existsSync(effectiveRoot)) {
    return [];
  }

  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(effectiveRoot);
  } catch {
    return [];
  }

  const discovered: DiscoveredApiDomain[] = [];
  const seenDomainIds = new Map<string, string>();
  for (const dirName of readdirSync(canonicalRoot).sort()) {
    if (dirName.startsWith('.') || dirName === '__pycache__') {
      continue;
    }
    const rawDomainDir = join(canonicalRoot, dirName);
    let domainDir: string;
    try {
      domainDir = realpathSync(rawDomainDir);
      if (!statSync(domainDir).isDirectory()) {
        continue;
      }
    } catch {
      continue;
    }
    if (!isWithinRoot(domainDir, canonicalRoot)) {
      continue;
    }
    const manifestPath = join(domainDir, 'domain.manifest.json');
    if (!existsSync(manifestPath)) {
      continue;
    }
    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(readFileSync(manifestPath, 'utf-8'));
    } catch (error) {
      throw new Error(
        `Malformed domain manifest JSON at "${manifestPath}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!isObjectRecord(parsedRaw)) {
      throw new Error(`Invalid domain manifest at "${manifestPath}": root value must be a JSON object`);
    }
    const parsed = parsedRaw as { readonly domainId?: unknown; readonly status?: unknown };
    if (typeof parsed.domainId !== 'string') {
      throw new Error(`Invalid domain manifest at "${manifestPath}": missing string "domainId"`);
    }
    const domainId = parsed.domainId.trim();
    if (!DOMAIN_ID_RE.test(domainId)) {
      throw new Error(
        `Invalid domain manifest at "${manifestPath}": invalid domainId "${domainId}" (expected ${DOMAIN_ID_RE.source})`,
      );
    }
    const apiEntryPath = findApiEntryPath(domainDir);
    if (!apiEntryPath) {
      continue;
    }
    const existingDir = seenDomainIds.get(domainId);
    if (existingDir !== undefined) {
      throw new Error(
        `Duplicate domainId "${domainId}" declared in both "${existingDir}" and "${domainDir}"`,
      );
    }
    seenDomainIds.set(domainId, domainDir);
    const status =
      typeof parsed.status === 'string' && parsed.status.trim().length > 0
        ? parsed.status.trim()
        : undefined;
    const aliases = dirName !== domainId ? [dirName] : [];
    discovered.push({
      domainId,
      dirName,
      domainDir,
      apiEntryPath,
      ...(status ? { status } : {}),
      aliases,
    });
  }
  return discovered;
}

export function findDiscoveredApiDomain(
  domainId: string,
  domainsRoot?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): DiscoveredApiDomain | null {
  const normalized = domainId.trim();
  if (!normalized) {
    return null;
  }
  const discovered = discoverApiDomainManifests(domainsRoot, env);
  return (
    discovered.find((entry) => entry.domainId === normalized) ??
    discovered.find((entry) => entry.aliases.includes(normalized)) ??
    null
  );
}

export function getBundledDefaultDomainId(): string | null {
  return BUNDLED_DEFAULT_DOMAIN_ID;
}

/**
 * Resolve the default API domain ID without per-repo hardcoding.
 * Matches `apps/web/vite.config.ts` auto-discovery order:
 * 1. Compile-time bundled default domain (when not overriding `domainsRoot` / `BI_DOMAINS_DIR`)
 * 2. First discovered non-template business domain under `domains/` (`!dirName.startsWith('_') && status !== 'template'`)
 * 3. Fallback to `'template-demo'` when no business domain is present.
 */
export function resolveDefaultApiDomainId(
  domainsRoot?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  options?: { readonly bundledDefaultDomainId?: string | null },
): string {
  const { root, isCustom } = resolveEffectiveDomainsRoot(domainsRoot, env);
  const bundledDefault =
    options?.bundledDefaultDomainId !== undefined
      ? options.bundledDefaultDomainId
      : BUNDLED_DEFAULT_DOMAIN_ID;
  if (!isCustom && bundledDefault?.trim()) {
    return bundledDefault.trim();
  }
  const discovered = discoverApiDomainManifests(root);
  const firstBusinessDomain = discovered.find(
    (entry) => !entry.dirName.startsWith('_') && entry.status !== 'template',
  );
  return firstBusinessDomain?.domainId ?? FALLBACK_API_DOMAIN_ID;
}

export interface ResolveActiveApiDomainIdOptions {
  readonly explicitDomainId?: string | null;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly domainsRoot?: string;
  readonly allowViteDomainFallback?: boolean;
  readonly bundledDefaultDomainId?: string | null;
}

/**
 * Resolve the active API domain ID with strict priority:
 * 1. Explicit override (e.g. CLI `--domain` or handler override)
 * 2. `BI_ACTIVE_DOMAIN` environment variable
 * 3. `VITE_BI_DOMAIN` environment variable (only when `allowViteDomainFallback` is true)
 * 4. Auto-discovered default domain (`resolveDefaultApiDomainId`)
 */
export function resolveActiveApiDomainId(options?: ResolveActiveApiDomainIdOptions): string {
  const env = options?.env ?? process.env;
  const explicit = options?.explicitDomainId?.trim();
  if (explicit) {
    return explicit;
  }
  const envActive = env.BI_ACTIVE_DOMAIN?.trim();
  if (envActive) {
    return envActive;
  }
  if (options?.allowViteDomainFallback) {
    const envVite = env.VITE_BI_DOMAIN?.trim();
    if (envVite) {
      return envVite;
    }
  }
  return resolveDefaultApiDomainId(options?.domainsRoot, env, {
    ...(options?.bundledDefaultDomainId !== undefined
      ? { bundledDefaultDomainId: options.bundledDefaultDomainId }
      : {}),
  });
}

// Compute repo-static default (without freezing transient ambient BI_DOMAINS_DIR).
export const DEFAULT_API_DOMAIN_ID: string = resolveDefaultApiDomainId(undefined, {});

export function registerApiDomainExtension(
  ext: ApiDomainExtension,
  aliases: readonly string[] = [],
): void {
  runtimeCache.set(ext.domainId, ext);
  for (const alias of aliases) {
    if (alias && alias !== ext.domainId) {
      runtimeCache.set(alias, ext);
    }
  }
}

export function getRegisteredApiDomainExtension(domainId: string): ApiDomainExtension | null {
  return runtimeCache.get(domainId.trim()) ?? null;
}

export function assertSupportedApiDomain(
  domainId: string,
  domainsRoot?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): void {
  const normalized = domainId.trim();
  const { root, isCustom } = resolveEffectiveDomainsRoot(domainsRoot, env);
  if (!isCustom && runtimeCache.has(normalized)) {
    return;
  }
  const found = findDiscoveredApiDomain(normalized, root);
  if (!found) {
    throw new Error(`Unsupported BI_ACTIVE_DOMAIN "${domainId}"`);
  }
}

export async function loadApiDomainExtensionFromDir(
  domainDir: string,
  expectedDomainId?: string,
): Promise<ApiDomainExtension> {
  const resolvedDir = resolve(domainDir);
  const apiEntryPath = findApiEntryPath(resolvedDir);
  if (!apiEntryPath) {
    throw new Error(`Domain API entrypoint not found under ${resolvedDir}`);
  }
  const mod = (await import(pathToFileURL(apiEntryPath).href)) as Record<string, unknown>;
  const ext = extractApiDomainExtension(mod, expectedDomainId);
  if (!ext) {
    throw new Error(`No ApiDomainExtension exported from ${apiEntryPath}`);
  }
  return ext;
}

export async function resolveApiDomainExtensionAsync(
  domainId: string,
  options?: {
    readonly domainsRoot?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
  },
): Promise<ApiDomainExtension> {
  const normalized = domainId.trim();
  const { root, isCustom } = resolveEffectiveDomainsRoot(options?.domainsRoot, options?.env);
  if (!isCustom) {
    const cached = runtimeCache.get(normalized);
    if (cached) {
      return cached;
    }
  }

  const entry = findDiscoveredApiDomain(normalized, root);
  if (!entry) {
    throw new Error(`Unsupported BI_ACTIVE_DOMAIN "${domainId}"`);
  }

  const ext = await loadApiDomainExtensionFromDir(entry.domainDir, entry.domainId);
  if (!isCustom) {
    registerApiDomainExtension(ext, entry.aliases);
  }
  return ext;
}

export function resolveApiDomainExtension(domainId: string): ApiDomainExtension {
  const normalized = domainId.trim();
  const cached = runtimeCache.get(normalized);
  if (cached) {
    return cached;
  }
  const entry = findDiscoveredApiDomain(normalized);
  if (!entry) {
    throw new Error(`Unsupported BI_ACTIVE_DOMAIN "${domainId}"`);
  }
  throw new Error(
    `API domain "${domainId}" is discovered at "${entry.apiEntryPath}" but not preloaded in sync cache; call resolveApiDomainExtensionAsync("${domainId}")`,
  );
}
