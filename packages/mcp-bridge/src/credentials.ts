import { randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export interface StoredOriginCredentials {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresAtMs: number;
  readonly scope: string;
  readonly clientId: string;
  readonly sessionId?: string;
  readonly securityEpoch?: number;
  readonly updatedAt: string;
}

interface CredentialsFileDocument {
  readonly version: 1;
  readonly origins: Record<string, StoredOriginCredentials>;
}

const CREDENTIALS_FILE_MODE = 0o600;
const CREDENTIALS_DIR_MODE = 0o700;

export function normalizeServerOrigin(rawUrl: string): string {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new Error('Server URL is required');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid server URL: "${rawUrl}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported server URL protocol "${parsed.protocol}"; expected http: or https:`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Server URL must not contain embedded credentials');
  }
  if (!parsed.hostname) {
    throw new Error(`Invalid server URL host: "${rawUrl}"`);
  }
  return parsed.origin;
}

export function resolveDefaultAuthFilePath(
  env: Record<string, string | undefined> = process.env,
): string {
  const fromEnv =
    env.APP_MCP_CREDENTIALS_PATH?.trim() ||
    env.APP_MCP_AUTH_FILE?.trim() ||
    env.BI_MCP_AUTH_FILE?.trim();
  if (fromEnv) {
    return resolve(fromEnv);
  }
  return join(homedir(), '.config', 'app-mcp-bridge', 'credentials.json');
}

export function resolveLegacyDefaultAuthFilePath(): string {
  return join(homedir(), '.config', 'local-bi-mcp', 'credentials.json');
}

export interface CredentialsFileStoreOptions {
  /** Optional read-only fallback paths checked when an origin is absent from the primary file. */
  readonly fallbackFilePaths?: readonly string[];
}

function isValidStoredEntry(value: unknown): value is StoredOriginCredentials {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.accessToken === 'string' &&
    obj.accessToken.length > 0 &&
    typeof obj.refreshToken === 'string' &&
    obj.refreshToken.length > 0 &&
    typeof obj.expiresAtMs === 'number' &&
    Number.isFinite(obj.expiresAtMs) &&
    typeof obj.scope === 'string' &&
    typeof obj.clientId === 'string' &&
    obj.clientId.length > 0 &&
    typeof obj.updatedAt === 'string'
  );
}

async function assertNotSymlinkIfExists(targetPath: string): Promise<void> {
  try {
    const st = await lstat(targetPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to read or write symlinked credentials file: ${targetPath}`);
    }
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
      return;
    }
    throw err;
  }
}

export class CredentialsFileStore {
  readonly filePath: string;
  private readonly fallbackFilePaths: readonly string[];
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(filePath: string, options: CredentialsFileStoreOptions = {}) {
    this.filePath = resolve(filePath);
    const seen = new Set<string>([this.filePath]);
    const fallbacks: string[] = [];
    for (const candidate of options.fallbackFilePaths ?? []) {
      const resolved = resolve(candidate);
      if (!seen.has(resolved)) {
        seen.add(resolved);
        fallbacks.push(resolved);
      }
    }
    this.fallbackFilePaths = fallbacks;
  }

  private async enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const prev = this.writeQueue;
    this.writeQueue = new Promise<void>((res) => {
      release = res;
    });
    await prev;
    try {
      return await task();
    } finally {
      release();
    }
  }

  private async readOriginsFromFile(
    targetPath: string,
  ): Promise<Record<string, StoredOriginCredentials>> {
    await assertNotSymlinkIfExists(targetPath);
    let raw: string;
    try {
      raw = await readFile(targetPath, 'utf8');
    } catch (err) {
      if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
        return {};
      }
      throw err;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return {};
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const rawOrigins = (parsed as { origins?: unknown }).origins;
    if (rawOrigins === null || typeof rawOrigins !== 'object' || Array.isArray(rawOrigins)) {
      return {};
    }

    const out: Record<string, StoredOriginCredentials> = {};
    for (const [key, entry] of Object.entries(rawOrigins as Record<string, unknown>)) {
      if (isValidStoredEntry(entry)) {
        try {
          const normalizedKey = normalizeServerOrigin(key);
          out[normalizedKey] = entry;
        } catch {
          // Ignore malformed origin keys in credentials store
        }
      }
    }
    return out;
  }

  async loadAll(): Promise<Record<string, StoredOriginCredentials>> {
    const primary = await this.readOriginsFromFile(this.filePath);
    if (this.fallbackFilePaths.length === 0) {
      return primary;
    }
    const merged: Record<string, StoredOriginCredentials> = {};
    for (let i = this.fallbackFilePaths.length - 1; i >= 0; i -= 1) {
      const legacy = await this.readOriginsFromFile(this.fallbackFilePaths[i]!);
      Object.assign(merged, legacy);
    }
    return Object.assign(merged, primary);
  }

  async load(rawOrigin: string): Promise<StoredOriginCredentials | null> {
    const origin = normalizeServerOrigin(rawOrigin);
    const primary = await this.readOriginsFromFile(this.filePath);
    if (Object.hasOwn(primary, origin)) {
      return primary[origin]!;
    }
    for (const fallbackPath of this.fallbackFilePaths) {
      const legacy = await this.readOriginsFromFile(fallbackPath);
      if (Object.hasOwn(legacy, origin)) {
        return legacy[origin]!;
      }
    }
    return null;
  }

  async save(rawOrigin: string, credentials: StoredOriginCredentials): Promise<void> {
    const origin = normalizeServerOrigin(rawOrigin);
    await this.enqueueWrite(async () => {
      const existing = await this.readOriginsFromFile(this.filePath);
      const next: CredentialsFileDocument = {
        version: 1,
        origins: {
          ...existing,
          [origin]: {
            accessToken: credentials.accessToken,
            refreshToken: credentials.refreshToken,
            expiresAtMs: credentials.expiresAtMs,
            scope: credentials.scope,
            clientId: credentials.clientId,
            ...(credentials.sessionId !== undefined ? { sessionId: credentials.sessionId } : {}),
            ...(credentials.securityEpoch !== undefined
              ? { securityEpoch: credentials.securityEpoch }
              : {}),
            updatedAt: credentials.updatedAt,
          },
        },
      };
      await this.writeDocumentAtomically(next);
    });
  }

  async remove(rawOrigin: string): Promise<boolean> {
    const origin = normalizeServerOrigin(rawOrigin);
    return this.enqueueWrite(async () => {
      const existing = await this.readOriginsFromFile(this.filePath);
      if (!Object.hasOwn(existing, origin)) {
        return false;
      }
      const nextOrigins: Record<string, StoredOriginCredentials> = {};
      for (const [k, v] of Object.entries(existing)) {
        if (k !== origin) {
          nextOrigins[k] = v;
        }
      }
      await this.writeDocumentAtomically({
        version: 1,
        origins: nextOrigins,
      });
      return true;
    });
  }

  private async writeDocumentAtomically(doc: CredentialsFileDocument): Promise<void> {
    const parentDir = dirname(this.filePath);
    await mkdir(parentDir, { recursive: true, mode: CREDENTIALS_DIR_MODE });
    try {
      await chmod(parentDir, CREDENTIALS_DIR_MODE);
    } catch {
      // Ignore chmod failure on platforms/filesystems without POSIX mode bits
    }
    await assertNotSymlinkIfExists(this.filePath);

    const tmpPath = `${this.filePath}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
    const payload = `${JSON.stringify(doc, null, 2)}\n`;
    try {
      await writeFile(tmpPath, payload, { encoding: 'utf8', mode: CREDENTIALS_FILE_MODE });
      try {
        await chmod(tmpPath, CREDENTIALS_FILE_MODE);
      } catch {
        // Ignore chmod failure on non-POSIX filesystems
      }
      await rename(tmpPath, this.filePath);
      try {
        await chmod(this.filePath, CREDENTIALS_FILE_MODE);
      } catch {
        // Ignore chmod failure on non-POSIX filesystems
      }
    } catch (err) {
      try {
        await unlink(tmpPath);
      } catch {
        // Best-effort cleanup of temp file
      }
      throw err;
    }
  }
}
