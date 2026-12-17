import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { ApiDomainExtension } from '@local-bi/contracts';
import { BUNDLED_API_DOMAINS, BUNDLED_DEFAULT_DOMAIN_ID } from './bundled-domain.ts';

export const DEFAULT_API_DOMAIN_ID = 'template-demo';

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

export function discoverApiDomainManifests(
  domainsRoot: string = process.env.BI_DOMAINS_DIR?.trim()
    ? resolve(process.env.BI_DOMAINS_DIR.trim())
    : DEFAULT_DOMAINS_ROOT,
): readonly DiscoveredApiDomain[] {
  if (!existsSync(domainsRoot)) {
    return [];
  }

  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(domainsRoot);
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
    const apiEntryPath = findApiEntryPath(domainDir);
    if (!apiEntryPath) {
      continue;
    }
    let parsed: { readonly domainId?: unknown };
    try {
      parsed = JSON.parse(readFileSync(manifestPath, 'utf-8')) as { readonly domainId?: unknown };
    } catch {
      continue;
    }
    if (typeof parsed.domainId !== 'string') {
      continue;
    }
    const domainId = parsed.domainId.trim();
    if (!DOMAIN_ID_RE.test(domainId)) {
      continue;
    }
    const existingDir = seenDomainIds.get(domainId);
    if (existingDir !== undefined) {
      throw new Error(
        `Duplicate domainId "${domainId}" declared in both "${existingDir}" and "${domainDir}"`,
      );
    }
    seenDomainIds.set(domainId, domainDir);
    const aliases = dirName !== domainId ? [dirName] : [];
    discovered.push({
      domainId,
      dirName,
      domainDir,
      apiEntryPath,
      aliases,
    });
  }
  return discovered;
}

export function findDiscoveredApiDomain(
  domainId: string,
  domainsRoot?: string,
): DiscoveredApiDomain | null {
  const normalized = domainId.trim();
  if (!normalized) {
    return null;
  }
  const discovered = discoverApiDomainManifests(domainsRoot);
  return (
    discovered.find((entry) => entry.domainId === normalized) ??
    discovered.find((entry) => entry.aliases.includes(normalized)) ??
    null
  );
}

export function getBundledDefaultDomainId(): string | null {
  return BUNDLED_DEFAULT_DOMAIN_ID;
}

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

export function assertSupportedApiDomain(domainId: string, domainsRoot?: string): void {
  const normalized = domainId.trim();
  if (!domainsRoot && runtimeCache.has(normalized)) {
    return;
  }
  const found = findDiscoveredApiDomain(normalized, domainsRoot);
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
  options?: { readonly domainsRoot?: string },
): Promise<ApiDomainExtension> {
  const normalized = domainId.trim();
  if (!options?.domainsRoot) {
    const cached = runtimeCache.get(normalized);
    if (cached) {
      return cached;
    }
  }

  const entry = findDiscoveredApiDomain(normalized, options?.domainsRoot);
  if (!entry) {
    throw new Error(`Unsupported BI_ACTIVE_DOMAIN "${domainId}"`);
  }

  const ext = await loadApiDomainExtensionFromDir(entry.domainDir, entry.domainId);
  if (!options?.domainsRoot) {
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
