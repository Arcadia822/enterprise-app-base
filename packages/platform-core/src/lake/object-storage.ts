import { execFileSync } from 'node:child_process';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { isIP } from 'node:net';
import { ERROR_CODES, type ObjectStorageDriver } from '@local-bi/contracts';

export type ObjectStorageAddressingStyle = 'auto' | 'virtual-hosted' | 'path';
export type ObjectStorageSigningProtocol = 'aws4' | 'oss4';

export interface ObjectHead {
  readonly key: string;
  readonly byteSize: number;
  readonly sha256: string | null;
  readonly etag: string | null;
  readonly contentType: string | null;
  readonly lastModified: string | null;
}

export interface ObjectListItem {
  readonly key: string;
  readonly byteSize: number;
  readonly etag: string | null;
  readonly lastModified: string | null;
}

export interface PutObjectOptions {
  readonly contentType?: string;
  readonly metadata?: Readonly<Record<string, string>>;
  readonly ifNoneMatch?: boolean;
}

export interface ListObjectsOptions {
  readonly maxKeys?: number;
}

export interface ObjectStorageAdapter {
  readonly backendName: ObjectStorageDriver;
  readonly bucketName: string | null;
  readonly keyPrefix: string;
  headObject(key: string): Promise<ObjectHead | null>;
  getObject(key: string): Promise<Buffer>;
  putObject(
    key: string,
    data: Uint8Array | Buffer | string,
    options?: PutObjectOptions,
  ): Promise<ObjectHead>;
  listObjects(prefix?: string, options?: ListObjectsOptions): Promise<readonly ObjectListItem[]>;
}

export interface ObjectStorageRuntimeConfig {
  readonly driver: ObjectStorageDriver;
  readonly endpoint?: string;
  readonly region: string;
  readonly bucket?: string;
  readonly prefix: string;
  readonly accessKeyId?: string;
  readonly secretAccessKey?: string;
  readonly sessionToken?: string;
  readonly addressingStyle: ObjectStorageAddressingStyle;
  readonly signingProtocol: ObjectStorageSigningProtocol;
  readonly signingService?: string;
  readonly allowInsecureHttp: boolean;
  readonly rootDir?: string;
}

export interface ObjectStorageHttpHeaders {
  get(name: string): string | null;
}

export interface ObjectStorageHttpResponse {
  readonly status: number;
  readonly headers: ObjectStorageHttpHeaders | Readonly<Record<string, string | undefined>>;
  readonly body?: { cancel?: () => Promise<unknown> | unknown } | null;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export type ObjectStorageHttpFetch = (
  url: string,
  init: {
    readonly method: string;
    readonly headers: Record<string, string>;
    readonly body?: Uint8Array;
    readonly signal?: AbortSignal;
    readonly redirect?: 'manual';
  },
) => Promise<ObjectStorageHttpResponse>;

export class ObjectStorageError extends Error {
  readonly code: string;

  constructor(message: string, code: string = ERROR_CODES.OBJECT_STORAGE_UNAVAILABLE) {
    super(message);
    this.name = 'ObjectStorageError';
    this.code = code;
  }
}

export class ObjectStorageConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ObjectStorageConfigError';
  }
}

export class ObjectNotFoundError extends ObjectStorageError {
  constructor(key: string) {
    super(`Object not found: ${key}`, ERROR_CODES.SLICE_NOT_FOUND);
    this.name = 'ObjectNotFoundError';
  }
}

export class ObjectAlreadyExistsError extends ObjectStorageError {
  constructor(key: string) {
    super(`Object already exists: ${key}`, ERROR_CODES.IMMUTABLE_VERSION_CONFLICT);
    this.name = 'ObjectAlreadyExistsError';
  }
}

export class UnsafeStorageKeyError extends Error {
  constructor(key: string, reason = 'unsafe storage key') {
    super(`Unsafe storage key (${reason}): ${JSON.stringify(key)}`);
    this.name = 'UnsafeStorageKeyError';
  }
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const ENCODED_TRAVERSAL_RE = /%(?:[01][0-9a-f]|7f|2e|2f|5c)/i;
const S3_BUCKET_NAME_RE = /^[a-z0-9](?:[a-z0-9.-]{1,61})[a-z0-9]$/;
const IPV4_LITERAL_RE = /^\d+(?:\.\d+){3}$/;
const METADATA_KEY_RE = /^[a-z0-9][a-z0-9._-]*$/;
const DEFAULT_MAX_KEYS = 1000;
const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
const BASE_RETRY_BACKOFF_MS = 250;
const MAX_RETRY_AFTER_MS = 10_000;
const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);

function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function validateS3BucketName(rawBucket: string): string {
  if (typeof rawBucket !== 'string') {
    throw new ObjectStorageConfigError('Invalid OBJECT_STORAGE_BUCKET: expected a string');
  }
  const bucket = rawBucket.trim();
  if (
    bucket.length < 3 ||
    bucket.length > 63 ||
    !S3_BUCKET_NAME_RE.test(bucket) ||
    bucket.includes('..') ||
    bucket.includes('.-') ||
    bucket.includes('-.') ||
    IPV4_LITERAL_RE.test(bucket)
  ) {
    throw new ObjectStorageConfigError(
      `Invalid OBJECT_STORAGE_BUCKET ${JSON.stringify(rawBucket)}: must be a valid DNS-compliant bucket name (3-63 lowercase letters, digits, hyphens, or non-adjacent dots, not an IPv4 address)`,
    );
  }
  return bucket;
}

function normalizeAndValidateMetadata(
  metadata: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  if (!metadata) {
    return {};
  }
  const validated: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(metadata)) {
    const key = String(rawKey).trim().toLowerCase();
    if (!key || !METADATA_KEY_RE.test(key)) {
      throw new ObjectStorageConfigError(`Invalid object metadata key: ${JSON.stringify(rawKey)}`);
    }
    const val = String(rawVal);
    if (CONTROL_CHAR_RE.test(val)) {
      throw new ObjectStorageConfigError(
        `Invalid object metadata value for key ${JSON.stringify(key)}: control characters are forbidden`,
      );
    }
    validated[key] = val.trim();
  }
  return validated;
}

function assertSafeKeyChars(raw: string, allowTrailingSlash: boolean): void {
  if (typeof raw !== 'string') {
    throw new UnsafeStorageKeyError(String(raw), 'key must be a string');
  }
  if (raw !== raw.trim()) {
    throw new UnsafeStorageKeyError(raw, 'leading or trailing whitespace is forbidden');
  }
  if (CONTROL_CHAR_RE.test(raw)) {
    throw new UnsafeStorageKeyError(raw, 'control characters are forbidden');
  }
  if (raw.includes('\\')) {
    throw new UnsafeStorageKeyError(raw, 'backslashes are forbidden');
  }
  if (ENCODED_TRAVERSAL_RE.test(raw)) {
    throw new UnsafeStorageKeyError(raw, 'encoded traversal or control sequences are forbidden');
  }
  if (raw.startsWith('/')) {
    throw new UnsafeStorageKeyError(raw, 'leading slash is forbidden');
  }
  if (!allowTrailingSlash && raw.endsWith('/')) {
    throw new UnsafeStorageKeyError(raw, 'trailing slash is forbidden');
  }
  if (raw.includes('//')) {
    throw new UnsafeStorageKeyError(raw, 'empty path segments are forbidden');
  }
}

export function normalizeStorageKey(key: string): string {
  assertSafeKeyChars(key, false);
  if (key.length === 0) {
    throw new UnsafeStorageKeyError(key, 'key must be non-empty');
  }
  const segments = key.split('/');
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..') {
      throw new UnsafeStorageKeyError(key, `invalid segment ${JSON.stringify(segment)}`);
    }
  }
  return segments.join('/');
}

export function normalizeStorageListPrefix(prefix: string): string {
  if (prefix === '') {
    return '';
  }
  assertSafeKeyChars(prefix, true);
  const hadTrailingSlash = prefix.endsWith('/');
  const trimmed = hadTrailingSlash ? prefix.slice(0, -1) : prefix;
  if (trimmed.length === 0) {
    throw new UnsafeStorageKeyError(prefix, 'prefix cannot be "/"');
  }
  const normalized = normalizeStorageKey(trimmed);
  return hadTrailingSlash ? `${normalized}/` : normalized;
}

export function normalizeConfiguredPrefix(prefix: string | undefined): string {
  if (prefix === undefined || prefix.trim() === '') {
    return '';
  }
  const trimmed = prefix.trim().replace(/^\/+|\/+$/g, '');
  if (trimmed.length === 0) {
    return '';
  }
  return normalizeStorageKey(trimmed);
}

function applyPrefix(keyPrefix: string, normalizedKey: string): string {
  return keyPrefix ? `${keyPrefix}/${normalizedKey}` : normalizedKey;
}

function stripPrefix(keyPrefix: string, fullKey: string): string | null {
  if (!keyPrefix) {
    return fullKey;
  }
  const expected = `${keyPrefix}/`;
  if (!fullKey.startsWith(expected)) {
    return null;
  }
  return fullKey.slice(expected.length);
}

function toBuffer(data: Uint8Array | Buffer | string): Buffer {
  if (Buffer.isBuffer(data)) {
    return Buffer.from(data);
  }
  if (typeof data === 'string') {
    return Buffer.from(data, 'utf8');
  }
  return Buffer.from(data);
}

function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

function normalizeMaxKeys(maxKeys: number | undefined): number {
  if (maxKeys === undefined) {
    return DEFAULT_MAX_KEYS;
  }
  if (!Number.isInteger(maxKeys) || maxKeys < 0) {
    throw new ObjectStorageConfigError(`Invalid maxKeys: expected a non-negative integer`);
  }
  return maxKeys;
}

export interface InMemoryObjectStorageOptions {
  readonly bucket?: string;
  readonly prefix?: string;
  readonly failOnPut?: (key: string, putAttempt: number) => Error | null | undefined;
  readonly nowMs?: () => number;
}

interface InMemoryEntry {
  readonly data: Buffer;
  readonly sha256: string;
  readonly etag: string;
  readonly contentType: string;
  readonly lastModified: string;
  readonly metadata: Readonly<Record<string, string>>;
}

export class InMemoryObjectStorageAdapter implements ObjectStorageAdapter {
  readonly backendName: ObjectStorageDriver = 'memory';
  readonly bucketName: string | null;
  readonly keyPrefix: string;

  private readonly objects = new Map<string, InMemoryEntry>();
  private readonly failOnPut?: (key: string, putAttempt: number) => Error | null | undefined;
  private readonly nowMs: () => number;
  private putCount = 0;

  constructor(options: InMemoryObjectStorageOptions = {}) {
    this.bucketName = options.bucket ?? 'memory-lake';
    this.keyPrefix = normalizeConfiguredPrefix(options.prefix);
    this.failOnPut = options.failOnPut;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  async headObject(key: string): Promise<ObjectHead | null> {
    const normalized = normalizeStorageKey(key);
    const fullKey = applyPrefix(this.keyPrefix, normalized);
    const entry = this.objects.get(fullKey);
    if (!entry) {
      return null;
    }
    return {
      key: normalized,
      byteSize: entry.data.length,
      sha256: entry.sha256,
      etag: entry.etag,
      contentType: entry.contentType,
      lastModified: entry.lastModified,
    };
  }

  async getObject(key: string): Promise<Buffer> {
    const normalized = normalizeStorageKey(key);
    const fullKey = applyPrefix(this.keyPrefix, normalized);
    const entry = this.objects.get(fullKey);
    if (!entry) {
      throw new ObjectNotFoundError(normalized);
    }
    return Buffer.from(entry.data);
  }

  async putObject(
    key: string,
    data: Uint8Array | Buffer | string,
    options: PutObjectOptions = {},
  ): Promise<ObjectHead> {
    const normalized = normalizeStorageKey(key);
    this.putCount += 1;
    if (this.failOnPut) {
      const injectedError = this.failOnPut(normalized, this.putCount);
      if (injectedError) {
        throw injectedError;
      }
    }

    const fullKey = applyPrefix(this.keyPrefix, normalized);
    if (options.ifNoneMatch && this.objects.has(fullKey)) {
      throw new ObjectAlreadyExistsError(normalized);
    }

    const buf = toBuffer(data);
    const digest = sha256Hex(buf);
    const etag = `"${digest}"`;
    const contentType = options.contentType ?? 'application/octet-stream';
    const lastModified = new Date(this.nowMs()).toISOString();
    const validatedMeta = normalizeAndValidateMetadata(options.metadata);
    validatedMeta.sha256 = digest;

    this.objects.set(fullKey, {
      data: buf,
      sha256: digest,
      etag,
      contentType,
      lastModified,
      metadata: validatedMeta,
    });

    return {
      key: normalized,
      byteSize: buf.length,
      sha256: digest,
      etag,
      contentType,
      lastModified,
    };
  }

  async listObjects(
    prefix = '',
    options: ListObjectsOptions = {},
  ): Promise<readonly ObjectListItem[]> {
    const normalizedPrefix = normalizeStorageListPrefix(prefix);
    const maxKeys = normalizeMaxKeys(options.maxKeys);
    if (maxKeys === 0) {
      return [];
    }

    const fullPrefix = normalizedPrefix
      ? applyPrefix(this.keyPrefix, normalizedPrefix)
      : this.keyPrefix
        ? `${this.keyPrefix}/`
        : '';

    const items: ObjectListItem[] = [];
    const sortedKeys = Array.from(this.objects.keys()).sort(compareCodePoints);
    for (const fullKey of sortedKeys) {
      if (fullPrefix && !fullKey.startsWith(fullPrefix)) {
        continue;
      }
      const relativeKey = stripPrefix(this.keyPrefix, fullKey);
      if (relativeKey === null) {
        continue;
      }
      const entry = this.objects.get(fullKey)!;
      items.push({
        key: relativeKey,
        byteSize: entry.data.length,
        etag: entry.etag,
        lastModified: entry.lastModified,
      });
      if (items.length >= maxKeys) {
        break;
      }
    }
    return items;
  }
}

export interface LocalFilesystemObjectStorageOptions {
  readonly prefix?: string;
}

export class LocalFilesystemObjectStorageAdapter implements ObjectStorageAdapter {
  readonly backendName: ObjectStorageDriver = 'local';
  readonly bucketName: string | null = null;
  readonly keyPrefix: string;
  readonly rootDir: string;

  constructor(rootDir: string, options: LocalFilesystemObjectStorageOptions = {}) {
    if (!rootDir || rootDir.trim() === '') {
      throw new ObjectStorageConfigError('LocalFilesystemObjectStorageAdapter requires non-empty rootDir');
    }
    this.rootDir = resolve(rootDir);
    this.keyPrefix = normalizeConfiguredPrefix(options.prefix);
  }

  private getBaseRealPath(createIfMissing: boolean): string {
    if (!existsSync(this.rootDir)) {
      if (!createIfMissing) {
        return this.rootDir;
      }
      mkdirSync(this.rootDir, { recursive: true });
    }
    return realpathSync(this.rootDir);
  }

  private resolveContainment(
    normalizedKey: string,
    createMissingParents: boolean,
  ): { readonly baseReal: string; readonly targetPath: string } {
    const baseReal = this.getBaseRealPath(createMissingParents);
    const fullKey = applyPrefix(this.keyPrefix, normalizedKey);
    const segments = fullKey.split('/');
    let current = baseReal;

    for (let idx = 0; idx < segments.length; idx += 1) {
      const seg = segments[idx]!;
      const nextPath = join(current, seg);
      const isFileSegment = idx === segments.length - 1;

      if (existsSync(nextPath)) {
        const lstat = lstatSync(nextPath);
        if (lstat.isSymbolicLink()) {
          throw new UnsafeStorageKeyError(normalizedKey, 'symlink containment violation');
        }
        if (!isFileSegment && !lstat.isDirectory()) {
          throw new ObjectStorageError(`Path component is not a directory: ${seg}`);
        }
        const real = realpathSync(nextPath);
        if (real !== baseReal && !real.startsWith(`${baseReal}${sep}`)) {
          throw new UnsafeStorageKeyError(normalizedKey, 'realpath escaped root directory');
        }
      } else if (!isFileSegment && createMissingParents) {
        mkdirSync(nextPath);
      }

      current = nextPath;
    }

    return { baseReal, targetPath: current };
  }

  async headObject(key: string): Promise<ObjectHead | null> {
    const normalized = normalizeStorageKey(key);
    if (!existsSync(this.rootDir)) {
      return null;
    }
    const { targetPath } = this.resolveContainment(normalized, false);
    if (!existsSync(targetPath)) {
      return null;
    }
    const st = lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      throw new UnsafeStorageKeyError(normalized, 'symlink containment violation');
    }
    if (!st.isFile()) {
      return null;
    }
    const buf = readFileSync(targetPath);
    const digest = sha256Hex(buf);
    return {
      key: normalized,
      byteSize: st.size,
      sha256: digest,
      etag: `"${digest}"`,
      contentType: inferContentType(normalized),
      lastModified: st.mtime.toISOString(),
    };
  }

  async getObject(key: string): Promise<Buffer> {
    const normalized = normalizeStorageKey(key);
    if (!existsSync(this.rootDir)) {
      throw new ObjectNotFoundError(normalized);
    }
    const { targetPath } = this.resolveContainment(normalized, false);
    if (!existsSync(targetPath)) {
      throw new ObjectNotFoundError(normalized);
    }
    const st = lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      throw new UnsafeStorageKeyError(normalized, 'symlink containment violation');
    }
    if (!st.isFile()) {
      throw new ObjectNotFoundError(normalized);
    }
    return readFileSync(targetPath);
  }

  async putObject(
    key: string,
    data: Uint8Array | Buffer | string,
    options: PutObjectOptions = {},
  ): Promise<ObjectHead> {
    const normalized = normalizeStorageKey(key);
    normalizeAndValidateMetadata(options.metadata);
    const { targetPath } = this.resolveContainment(normalized, true);
    const buf = toBuffer(data);

    if (options.ifNoneMatch) {
      try {
        writeFileSync(targetPath, buf, { flag: 'wx' });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') {
          throw new ObjectAlreadyExistsError(normalized);
        }
        throw err;
      }
    } else {
      const parentDir = dirname(targetPath);
      const tmpPath = join(parentDir, `.tmp-${process.pid}-${randomUUID()}`);
      try {
        writeFileSync(tmpPath, buf);
        renameSync(tmpPath, targetPath);
      } catch (err) {
        rmSync(tmpPath, { force: true });
        throw err;
      }
    }

    const st = statSync(targetPath);
    const digest = sha256Hex(buf);
    return {
      key: normalized,
      byteSize: buf.length,
      sha256: digest,
      etag: `"${digest}"`,
      contentType: options.contentType ?? inferContentType(normalized),
      lastModified: st.mtime.toISOString(),
    };
  }

  async listObjects(
    prefix = '',
    options: ListObjectsOptions = {},
  ): Promise<readonly ObjectListItem[]> {
    const normalizedPrefix = normalizeStorageListPrefix(prefix);
    const maxKeys = normalizeMaxKeys(options.maxKeys);
    if (maxKeys === 0 || !existsSync(this.rootDir)) {
      return [];
    }

    const baseReal = realpathSync(this.rootDir);
    const fullPrefix = normalizedPrefix
      ? applyPrefix(this.keyPrefix, normalizedPrefix)
      : this.keyPrefix
        ? `${this.keyPrefix}/`
        : '';

    const collected: ObjectListItem[] = [];
    const walk = (dirPath: string, relPrefix: string): void => {
      if (collected.length >= maxKeys) {
        return;
      }
      const entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) =>
        compareCodePoints(
          a.isDirectory() ? `${a.name}/` : a.name,
          b.isDirectory() ? `${b.name}/` : b.name,
        ),
      );
      for (const entry of entries) {
        if (collected.length >= maxKeys) {
          return;
        }
        if (entry.name.startsWith('.tmp-')) {
          continue;
        }
        const entryPath = join(dirPath, entry.name);
        const lstat = lstatSync(entryPath);
        if (lstat.isSymbolicLink()) {
          throw new UnsafeStorageKeyError(
            relPrefix ? `${relPrefix}/${entry.name}` : entry.name,
            'symlink containment violation',
          );
        }
        const relKey = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (lstat.isDirectory()) {
          if (fullPrefix) {
            const dirKeyPrefix = `${relKey}/`;
            if (!fullPrefix.startsWith(dirKeyPrefix) && !dirKeyPrefix.startsWith(fullPrefix)) {
              continue;
            }
          }
          walk(entryPath, relKey);
        } else if (lstat.isFile()) {
          if (fullPrefix && !relKey.startsWith(fullPrefix)) {
            continue;
          }
          const exposedKey = stripPrefix(this.keyPrefix, relKey);
          if (exposedKey === null) {
            continue;
          }
          collected.push({
            key: exposedKey,
            byteSize: lstat.size,
            etag: null,
            lastModified: lstat.mtime.toISOString(),
          });
        }
      }
    };

    const effectiveBase = this.keyPrefix ? join(baseReal, ...this.keyPrefix.split('/')) : baseReal;
    if (this.keyPrefix) {
      let cur = baseReal;
      for (const seg of this.keyPrefix.split('/')) {
        cur = join(cur, seg);
        if (!existsSync(cur)) {
          return [];
        }
        if (lstatSync(cur).isSymbolicLink()) {
          throw new UnsafeStorageKeyError(this.keyPrefix, 'symlink containment violation');
        }
      }
    }

    if (!existsSync(effectiveBase)) {
      return [];
    }

    walk(effectiveBase, this.keyPrefix);
    collected.sort((a, b) => compareCodePoints(a.key, b.key));
    return collected.slice(0, maxKeys);
  }
}

function inferContentType(key: string): string {
  const lower = key.toLowerCase();
  if (lower.endsWith('.parquet')) {
    return 'application/vnd.apache.parquet';
  }
  if (lower.endsWith('.json')) {
    return 'application/json; charset=utf-8';
  }
  return 'application/octet-stream';
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function encodeUriPath(pathValue: string): string {
  return pathValue
    .split('/')
    .map((segment) => encodeRfc3986(segment))
    .join('/');
}

function formatSigV4Timestamp(nowMs: number): {
  readonly isoDate: string;
  readonly dateStamp: string;
} {
  const dt = new Date(nowMs);
  const pad2 = (n: number): string => String(n).padStart(2, '0');
  const year = dt.getUTCFullYear();
  const month = pad2(dt.getUTCMonth() + 1);
  const day = pad2(dt.getUTCDate());
  const hours = pad2(dt.getUTCHours());
  const minutes = pad2(dt.getUTCMinutes());
  const seconds = pad2(dt.getUTCSeconds());
  const dateStamp = `${year}${month}${day}`;
  return {
    dateStamp,
    isoDate: `${dateStamp}T${hours}${minutes}${seconds}Z`,
  };
}

export interface SigV4SignInput {
  readonly method: string;
  readonly canonicalUri: string;
  readonly queryParams?: ReadonlyArray<readonly [string, string]>;
  readonly headers: Readonly<Record<string, string>>;
  readonly payloadSha256: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
  readonly region: string;
  readonly service: string;
  readonly protocol: ObjectStorageSigningProtocol;
  readonly nowMs: number;
}

export interface SigV4SignedResult {
  readonly headers: Record<string, string>;
  readonly canonicalQuery: string;
  readonly canonicalRequest: string;
  readonly stringToSign: string;
  readonly credentialScope: string;
  readonly signature: string;
}

export function signSigV4Request(input: SigV4SignInput): SigV4SignedResult {
  const { isoDate, dateStamp } = formatSigV4Timestamp(input.nowMs);
  const isOss4 = input.protocol === 'oss4';
  const algorithm = isOss4 ? 'OSS4-HMAC-SHA256' : 'AWS4-HMAC-SHA256';
  const dateHeaderName = isOss4 ? 'x-oss-date' : 'x-amz-date';
  const contentShaHeaderName = isOss4 ? 'x-oss-content-sha256' : 'x-amz-content-sha256';
  const tokenHeaderName = isOss4 ? 'x-oss-security-token' : 'x-amz-security-token';
  const scopeTerminator = isOss4 ? 'aliyun_v4_request' : 'aws4_request';
  const keyPrefix = isOss4 ? 'aliyun_v4' : 'AWS4';

  const normalizedHeaders: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(input.headers)) {
    normalizedHeaders[rawKey.toLowerCase()] = rawVal.trim().replace(/\s+/g, ' ');
  }
  normalizedHeaders[dateHeaderName] = isoDate;
  normalizedHeaders[contentShaHeaderName] = input.payloadSha256;
  if (input.sessionToken) {
    normalizedHeaders[tokenHeaderName] = input.sessionToken;
  }

  const sortedHeaderNames = Object.keys(normalizedHeaders).sort(compareCodePoints);
  const canonicalHeaders = sortedHeaderNames
    .map((name) => `${name}:${normalizedHeaders[name]}\n`)
    .join('');
  // Aliyun OSS V4 implicitly signs x-oss-* headers and lists only non-x-oss-* headers in AdditionalHeaders.
  const headerListValue = isOss4
    ? sortedHeaderNames.filter((name) => !name.startsWith('x-oss-')).join(';')
    : sortedHeaderNames.join(';');

  const encodedParams = (input.queryParams ?? [])
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)] as const)
    .sort(([ka, va], [kb, vb]) => compareCodePoints(ka, kb) || compareCodePoints(va, vb));
  const canonicalQuery = encodedParams.map(([k, v]) => `${k}=${v}`).join('&');

  const canonicalRequest = [
    input.method.toUpperCase(),
    input.canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    headerListValue,
    input.payloadSha256,
  ].join('\n');

  const credentialScope = `${dateStamp}/${input.region}/${input.service}/${scopeTerminator}`;
  const stringToSign = [
    algorithm,
    isoDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmacSha256(`${keyPrefix}${input.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, input.region);
  const kService = hmacSha256(kRegion, input.service);
  const kSigning = hmacSha256(kService, scopeTerminator);
  const signature = createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  const authorization = isOss4
    ? `${algorithm} Credential=${input.accessKeyId}/${credentialScope}, AdditionalHeaders=${headerListValue}, Signature=${signature}`
    : `${algorithm} Credential=${input.accessKeyId}/${credentialScope}, SignedHeaders=${headerListValue}, Signature=${signature}`;

  return {
    headers: {
      ...normalizedHeaders,
      authorization,
    },
    canonicalQuery,
    canonicalRequest,
    stringToSign,
    credentialScope,
    signature,
  };
}

const VOLC_BYTEPLUS_DOMAIN_SUFFIXES = [
  '.volces.com',
  '.ivolces.com',
  '.bytepluses.com',
  '.bytepluses.com.cn',
] as const;

const VIRTUAL_HOSTED_SUFFIXES = [
  '.amazonaws.com',
  '.aliyuncs.com',
  ...VOLC_BYTEPLUS_DOMAIN_SUFFIXES,
] as const;

function isTosS3Hostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (!normalized) {
    return false;
  }
  return normalized.split('.').some((label) => label === 'tos-s3' || label.startsWith('tos-s3-'));
}

function isNativeTosEndpointHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (!normalized || isTosS3Hostname(normalized)) {
    return false;
  }
  const labels = normalized.split('.');
  const hasNativeTosLabel = labels.some(
    (label) =>
      label === 'tos' ||
      (label.startsWith('tos-') && label !== 'tos-s3' && !label.startsWith('tos-s3-')),
  );
  if (hasNativeTosLabel) {
    return true;
  }
  return VOLC_BYTEPLUS_DOMAIN_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

function suggestTosS3Hostname(hostname: string): string {
  const normalized = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (normalized.startsWith('tos-') && !normalized.startsWith('tos-s3-') && !normalized.startsWith('tos-s3.')) {
    return `tos-s3-${normalized.slice('tos-'.length)}`;
  }
  if (normalized.startsWith('tos.')) {
    return `tos-s3-<region>.${normalized.slice('tos.'.length)}`;
  }
  return `tos-s3-<region>.${normalized}`;
}

function validateTosS3Compatibility(
  hostname: string,
  signingProtocol: ObjectStorageSigningProtocol,
  signingService: string,
): void {
  const normalizedHost = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (isNativeTosEndpointHostname(normalizedHost)) {
    const suggested = suggestTosS3Hostname(normalizedHost);
    throw new ObjectStorageConfigError(
      `Unsupported native Volcengine/BytePlus TOS endpoint "${normalizedHost}": this adapter uses AWS SigV4 (service="s3") and S3 XML; switch to the S3-compatible endpoint "${suggested}" (tos-s3-<region>.*) with OBJECT_STORAGE_SIGNING_SERVICE=s3`,
    );
  }
  if (signingProtocol === 'aws4' && signingService.trim().toLowerCase() === 'tos') {
    throw new ObjectStorageConfigError(
      'Invalid OBJECT_STORAGE_SIGNING_SERVICE "tos" for aws4 signing: Volcengine/BytePlus S3-compatible endpoints (tos-s3-<region>.*) require signingService="s3" (native TOS4-HMAC-SHA256 is not supported)',
    );
  }
}

function resolveDefaultSigningService(
  driver: ObjectStorageDriver,
  signingProtocol: ObjectStorageSigningProtocol,
): string {
  if (signingProtocol === 'oss4' || driver === 'oss') {
    return 'oss';
  }
  return 's3';
}

function inferRegionFromHostname(
  driver: ObjectStorageDriver,
  hostname: string,
): string | null {
  const normalized = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (!normalized) {
    return null;
  }
  const firstLabel = normalized.split('.')[0] ?? '';
  if (driver === 'oss') {
    const match = /^oss-([a-z]{2}-[a-z0-9-]+?)(?:-internal)?$/.exec(firstLabel);
    return match ? match[1]! : null;
  }
  if (driver === 'tos') {
    const match = /^tos-s3-([a-z]{2}-[a-z0-9-]+)$/.exec(firstLabel);
    return match ? match[1]! : null;
  }
  return null;
}

function resolveRequiredRegion(
  driver: ObjectStorageDriver,
  configuredRegion: string | undefined,
  hostname?: string,
): string {
  const explicit = configuredRegion?.trim();
  if (explicit) {
    return explicit;
  }
  if (driver === 'tos' || driver === 'oss') {
    const inferred = hostname ? inferRegionFromHostname(driver, hostname) : null;
    if (inferred) {
      return inferred;
    }
    throw new ObjectStorageConfigError(
      `OBJECT_STORAGE_DRIVER=${driver} requires explicit OBJECT_STORAGE_REGION when region cannot be inferred from endpoint hostname`,
    );
  }
  return 'us-east-1';
}

function resolveAddressingStyle(
  endpointUrl: URL,
  configured: ObjectStorageAddressingStyle,
  driver?: ObjectStorageDriver,
  bucketName?: string,
): 'virtual-hosted' | 'path' {
  if (configured !== 'auto') {
    return configured;
  }
  if (endpointUrl.protocol === 'https:' && bucketName && bucketName.includes('.')) {
    return 'path';
  }
  const host = endpointUrl.hostname.toLowerCase();
  if (
    endpointUrl.port !== '' ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    isIP(host.replace(/^\[|\]$/g, '')) !== 0
  ) {
    return 'path';
  }
  if (
    driver === 'tos' ||
    /^tos-s3[-.]/.test(host) ||
    VIRTUAL_HOSTED_SUFFIXES.some((suffix) => host.endsWith(suffix))
  ) {
    return 'virtual-hosted';
  }
  return 'path';
}

function parseAndValidateEndpointUrl(rawEndpoint: string, allowInsecureHttp: boolean): URL {
  const trimmed = rawEndpoint.trim();
  if (
    trimmed.length === 0 ||
    CONTROL_CHAR_RE.test(trimmed) ||
    /\s/.test(trimmed) ||
    trimmed.includes('\\')
  ) {
    throw new ObjectStorageConfigError(
      `Invalid OBJECT_STORAGE_ENDPOINT: whitespace, control characters, and backslashes are forbidden`,
    );
  }
  if (trimmed.includes('@')) {
    throw new ObjectStorageConfigError(
      'Invalid OBJECT_STORAGE_ENDPOINT: userinfo credentials are forbidden',
    );
  }
  if (ENCODED_TRAVERSAL_RE.test(trimmed)) {
    throw new ObjectStorageConfigError(
      'Invalid OBJECT_STORAGE_ENDPOINT: encoded traversal or control sequences are forbidden',
    );
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(trimmed);
  } catch {
    throw new ObjectStorageConfigError(`Invalid OBJECT_STORAGE_ENDPOINT: ${rawEndpoint}`);
  }
  if ((parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') || !parsedUrl.host || !parsedUrl.hostname) {
    throw new ObjectStorageConfigError(
      'Invalid OBJECT_STORAGE_ENDPOINT protocol: expected http:// or https://',
    );
  }
  if (parsedUrl.username !== '' || parsedUrl.password !== '') {
    throw new ObjectStorageConfigError(
      'Invalid OBJECT_STORAGE_ENDPOINT: userinfo credentials are forbidden',
    );
  }
  if (parsedUrl.search !== '' || trimmed.includes('?')) {
    throw new ObjectStorageConfigError(
      'Invalid OBJECT_STORAGE_ENDPOINT: query parameters are forbidden',
    );
  }
  if (parsedUrl.hash !== '' || trimmed.includes('#')) {
    throw new ObjectStorageConfigError(
      'Invalid OBJECT_STORAGE_ENDPOINT: URL fragments are forbidden',
    );
  }
  if (parsedUrl.protocol === 'http:' && !allowInsecureHttp) {
    throw new ObjectStorageConfigError(
      'Insecure http:// OBJECT_STORAGE_ENDPOINT rejected; set OBJECT_STORAGE_ALLOW_INSECURE_HTTP=true to override',
    );
  }
  const rawPathAfterHost = trimmed.slice(trimmed.indexOf('://') + 3);
  const pathStartIdx = rawPathAfterHost.indexOf('/');
  if (pathStartIdx !== -1) {
    const rawPath = rawPathAfterHost.slice(pathStartIdx);
    if (rawPath.includes('//')) {
      throw new ObjectStorageConfigError(
        'Invalid OBJECT_STORAGE_ENDPOINT: empty path segments are forbidden',
      );
    }
    for (const seg of rawPath.split('/')) {
      if (seg === '.' || seg === '..') {
        throw new ObjectStorageConfigError(
          'Invalid OBJECT_STORAGE_ENDPOINT: path traversal segments are forbidden',
        );
      }
    }
  }
  return parsedUrl;
}

function getHeader(
  headers: ObjectStorageHttpResponse['headers'],
  name: string,
): string | null {
  if (typeof (headers as ObjectStorageHttpHeaders).get === 'function') {
    return (headers as ObjectStorageHttpHeaders).get(name);
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers as Record<string, string | undefined>)) {
    if (k.toLowerCase() === lower && v !== undefined) {
      return v;
    }
  }
  return null;
}

const XML_ENTITY_RE = /&#(\d+);|&#x([0-9a-fA-F]+);|&(lt|gt|quot|apos|amp);/g;
const NAMED_XML_ENTITIES: Readonly<Record<string, string>> = {
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  amp: '&',
};

function isValidXmlCodePoint(cp: number): boolean {
  return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff);
}

function decodeXmlEntities(raw: string): string {
  // Single-pass decode handles numeric (decimal/hex) and named entities without double-unescaping &amp;lt; or &amp;#34;.
  return raw.replace(
    XML_ENTITY_RE,
    (full, decStr: string | undefined, hexStr: string | undefined, named: string | undefined) => {
      if (decStr !== undefined) {
        const cp = Number.parseInt(decStr, 10);
        return isValidXmlCodePoint(cp) ? String.fromCodePoint(cp) : full;
      }
      if (hexStr !== undefined) {
        const cp = Number.parseInt(hexStr, 16);
        return isValidXmlCodePoint(cp) ? String.fromCodePoint(cp) : full;
      }
      if (named !== undefined) {
        return NAMED_XML_ENTITIES[named] ?? full;
      }
      return full;
    },
  );
}

function extractXmlTag(xmlBlock: string, tag: string): string | null {
  const match = new RegExp(
    `<(?:[A-Za-z0-9_.-]+:)?${tag}\\b[^>]*>([\\s\\S]*?)<\\/(?:[A-Za-z0-9_.-]+:)?${tag}>`,
  ).exec(xmlBlock);
  return match ? decodeXmlEntities(match[1]!) : null;
}

function parseListObjectsV2Xml(xml: string): {
  readonly items: readonly {
    readonly key: string;
    readonly byteSize: number;
    readonly etag: string | null;
    readonly lastModified: string | null;
  }[];
  readonly isTruncated: boolean;
  readonly nextContinuationToken: string | null;
} {
  if (!/<(?:[A-Za-z0-9_.-]+:)?ListBucketResult\b/.test(xml)) {
    throw new ObjectStorageError(
      'Invalid XML response from S3 ListObjectsV2: missing ListBucketResult element',
    );
  }

  const items: {
    readonly key: string;
    readonly byteSize: number;
    readonly etag: string | null;
    readonly lastModified: string | null;
  }[] = [];

  for (const match of xml.matchAll(
    /<(?:[A-Za-z0-9_.-]+:)?Contents\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_.-]+:)?Contents>/g,
  )) {
    const block = match[1]!;
    const key = extractXmlTag(block, 'Key');
    if (!key) {
      continue;
    }
    const sizeRaw = extractXmlTag(block, 'Size') ?? '0';
    const byteSize = Number.parseInt(sizeRaw, 10);
    items.push({
      key,
      byteSize: Number.isFinite(byteSize) ? byteSize : 0,
      etag: extractXmlTag(block, 'ETag'),
      lastModified: extractXmlTag(block, 'LastModified'),
    });
  }

  const truncatedRaw = extractXmlTag(xml, 'IsTruncated');
  const isTruncated = truncatedRaw?.trim().toLowerCase() === 'true';
  const nextContinuationToken = extractXmlTag(xml, 'NextContinuationToken');

  return { items, isTruncated, nextContinuationToken };
}

async function cancelResponseBody(response: ObjectStorageHttpResponse): Promise<void> {
  try {
    if (response.body && typeof response.body.cancel === 'function') {
      await response.body.cancel();
    }
  } catch {
    // Ignore body cancellation errors on cleanup paths.
  }
}

function resolveRetryDelayMs(
  response: ObjectStorageHttpResponse,
  attempt: number,
  nowMs: number,
): number {
  const retryAfter = getHeader(response.headers, 'retry-after')?.trim();
  if (retryAfter) {
    if (/^\d+$/.test(retryAfter)) {
      const secs = Number.parseInt(retryAfter, 10);
      if (Number.isFinite(secs) && secs >= 0) {
        return Math.min(MAX_RETRY_AFTER_MS, secs * 1000);
      }
    } else {
      const parsedDate = Date.parse(retryAfter);
      if (Number.isFinite(parsedDate)) {
        return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, parsedDate - nowMs));
      }
    }
  }
  return BASE_RETRY_BACKOFF_MS * 2 ** attempt;
}

export interface S3CompatibleObjectStorageOptions {
  readonly fetchImpl?: ObjectStorageHttpFetch;
  readonly nowMs?: () => number;
  readonly sleepMs?: (ms: number) => Promise<void>;
  readonly maxRetries?: number;
  readonly requestTimeoutMs?: number;
}

export class S3CompatibleObjectStorageAdapter implements ObjectStorageAdapter {
  readonly backendName: ObjectStorageDriver;
  readonly bucketName: string;
  readonly keyPrefix: string;
  readonly addressingStyle: 'virtual-hosted' | 'path';
  readonly signingProtocol: ObjectStorageSigningProtocol;
  readonly signingService: string;

  readonly #accessKeyId: string;
  readonly #secretAccessKey: string;
  readonly #sessionToken?: string;

  private readonly endpointUrl: URL;
  private readonly basePath: string;
  private readonly region: string;
  private readonly fetchImpl: ObjectStorageHttpFetch;
  private readonly nowMs: () => number;
  private readonly sleepMs: (ms: number) => Promise<void>;
  private readonly maxRetries: number;
  private readonly requestTimeoutMs: number;

  constructor(
    config: ObjectStorageRuntimeConfig,
    options: S3CompatibleObjectStorageOptions = {},
  ) {
    if (config.driver !== 's3' && config.driver !== 'oss' && config.driver !== 'tos') {
      throw new ObjectStorageConfigError(
        `S3CompatibleObjectStorageAdapter requires driver s3, oss, or tos (got ${config.driver})`,
      );
    }
    if (!config.endpoint || config.endpoint.trim() === '') {
      throw new ObjectStorageConfigError(`Driver ${config.driver} requires OBJECT_STORAGE_ENDPOINT`);
    }
    if (!config.bucket || config.bucket.trim() === '') {
      throw new ObjectStorageConfigError(`Driver ${config.driver} requires OBJECT_STORAGE_BUCKET`);
    }
    const validatedBucket = validateS3BucketName(config.bucket);
    if (!config.accessKeyId || !config.secretAccessKey) {
      throw new ObjectStorageConfigError(
        `Driver ${config.driver} requires OBJECT_STORAGE_ACCESS_KEY_ID and OBJECT_STORAGE_SECRET_ACCESS_KEY`,
      );
    }

    const parsedUrl = parseAndValidateEndpointUrl(config.endpoint, config.allowInsecureHttp);

    this.backendName = config.driver;
    this.bucketName = validatedBucket;
    this.keyPrefix = normalizeConfiguredPrefix(config.prefix);
    this.endpointUrl = parsedUrl;
    this.basePath = parsedUrl.pathname.replace(/\/+$/, '');
    this.region = resolveRequiredRegion(config.driver, config.region, parsedUrl.hostname);
    this.#accessKeyId = config.accessKeyId;
    this.#secretAccessKey = config.secretAccessKey;
    this.#sessionToken = config.sessionToken;
    this.addressingStyle = resolveAddressingStyle(
      parsedUrl,
      config.addressingStyle,
      config.driver,
      this.bucketName,
    );
    this.signingProtocol = config.signingProtocol;
    this.signingService =
      config.signingService?.trim() ||
      resolveDefaultSigningService(config.driver, config.signingProtocol);
    validateTosS3Compatibility(parsedUrl.hostname, this.signingProtocol, this.signingService);

    this.requestTimeoutMs =
      options.requestTimeoutMs !== undefined && options.requestTimeoutMs > 0
        ? options.requestTimeoutMs
        : DEFAULT_REQUEST_TIMEOUT_MS;

    this.fetchImpl =
      options.fetchImpl ??
      ((url, init) =>
        fetch(url, {
          method: init.method,
          headers: init.headers,
          redirect: init.redirect ?? 'manual',
          signal: init.signal ?? AbortSignal.timeout(this.requestTimeoutMs),
          ...(init.body !== undefined ? { body: new Uint8Array(init.body) } : {}),
        }));
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.sleepMs =
      options.sleepMs ??
      ((ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms)));
    this.maxRetries = options.maxRetries ?? 3;
  }

  toJSON(): Record<string, unknown> {
    return {
      backendName: this.backendName,
      bucketName: this.bucketName,
      keyPrefix: this.keyPrefix,
      addressingStyle: this.addressingStyle,
      signingProtocol: this.signingProtocol,
      signingService: this.signingService,
      region: this.region,
      endpoint: this.endpointUrl.origin + this.basePath,
    };
  }

  [Symbol.for('nodejs.util.inspect.custom')](): Record<string, unknown> {
    return this.toJSON();
  }

  private buildTarget(
    fullObjectKey: string | null,
    queryParams: ReadonlyArray<readonly [string, string]> = [],
  ): {
    readonly origin: string;
    readonly hostHeader: string;
    readonly requestPath: string;
    readonly canonicalUri: string;
  } {
    const portSuffix = this.endpointUrl.port ? `:${this.endpointUrl.port}` : '';
    const encodedBase = this.basePath ? encodeUriPath(this.basePath) : '';
    const encodedBucket = encodeRfc3986(this.bucketName);

    if (this.addressingStyle === 'virtual-hosted') {
      const hostHeader = `${this.bucketName}.${this.endpointUrl.hostname}${portSuffix}`;
      const origin = `${this.endpointUrl.protocol}//${hostHeader}`;
      if (fullObjectKey === null) {
        const requestPath = `${encodedBase}/`;
        const canonicalUri =
          this.signingProtocol === 'oss4'
            ? `${encodedBase}/${encodedBucket}/`
            : `${encodedBase}/`;
        return { origin, hostHeader, requestPath, canonicalUri };
      }
      const encodedKey = encodeUriPath(fullObjectKey);
      const requestPath = `${encodedBase}/${encodedKey}`;
      const canonicalUri =
        this.signingProtocol === 'oss4'
          ? `${encodedBase}/${encodedBucket}/${encodedKey}`
          : `${encodedBase}/${encodedKey}`;
      return { origin, hostHeader, requestPath, canonicalUri };
    }

    const hostHeader = this.endpointUrl.host;
    const origin = `${this.endpointUrl.protocol}//${hostHeader}`;
    if (fullObjectKey === null) {
      const requestPath = `${encodedBase}/${encodedBucket}/`;
      return { origin, hostHeader, requestPath, canonicalUri: requestPath };
    }
    const encodedKey = encodeUriPath(fullObjectKey);
    const requestPath = `${encodedBase}/${encodedBucket}/${encodedKey}`;
    return { origin, hostHeader, requestPath, canonicalUri: requestPath };
  }

  private async executeSignedRequest(input: {
    readonly method: 'HEAD' | 'GET' | 'PUT';
    readonly fullObjectKey: string | null;
    readonly queryParams?: ReadonlyArray<readonly [string, string]>;
    readonly extraHeaders?: Readonly<Record<string, string>>;
    readonly body?: Buffer;
  }): Promise<ObjectStorageHttpResponse> {
    const target = this.buildTarget(input.fullObjectKey, input.queryParams);
    const payloadSha = input.body ? sha256Hex(input.body) : sha256Hex('');
    const baseHeaders: Record<string, string> = {
      host: target.hostHeader,
      ...(input.extraHeaders ?? {}),
    };

    let lastError: unknown = null;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      const signed = signSigV4Request({
        method: input.method,
        canonicalUri: target.canonicalUri,
        queryParams: input.queryParams,
        headers: baseHeaders,
        payloadSha256: payloadSha,
        accessKeyId: this.#accessKeyId,
        secretAccessKey: this.#secretAccessKey,
        sessionToken: this.#sessionToken,
        region: this.region,
        service: this.signingService,
        protocol: this.signingProtocol,
        nowMs: this.nowMs(),
      });

      const url = signed.canonicalQuery
        ? `${target.origin}${target.requestPath}?${signed.canonicalQuery}`
        : `${target.origin}${target.requestPath}`;

      try {
        const response = await this.fetchImpl(url, {
          method: input.method,
          headers: signed.headers,
          redirect: 'manual',
          signal: AbortSignal.timeout(this.requestTimeoutMs),
          ...(input.body !== undefined ? { body: new Uint8Array(input.body) } : {}),
        });
        if (RETRYABLE_HTTP_STATUSES.has(response.status) && attempt < this.maxRetries) {
          const delayMs = resolveRetryDelayMs(response, attempt, this.nowMs());
          await cancelResponseBody(response);
          await this.sleepMs(delayMs);
          continue;
        }
        return response;
      } catch (err) {
        lastError = err;
        if (attempt < this.maxRetries) {
          await this.sleepMs(BASE_RETRY_BACKOFF_MS * 2 ** attempt);
          continue;
        }
      }
    }

    throw new ObjectStorageError(
      `Object storage request failed after ${this.maxRetries + 1} attempts: ${
        lastError instanceof Error ? lastError.message : String(lastError)
      }`,
    );
  }

  async headObject(key: string): Promise<ObjectHead | null> {
    const normalized = normalizeStorageKey(key);
    const fullKey = applyPrefix(this.keyPrefix, normalized);
    const res = await this.executeSignedRequest({
      method: 'HEAD',
      fullObjectKey: fullKey,
    });
    try {
      if (res.status === 404) {
        return null;
      }
      if (res.status < 200 || res.status >= 300) {
        throw new ObjectStorageError(
          `HEAD ${normalized} failed with status ${res.status}`,
        );
      }

      const contentLenRaw = getHeader(res.headers, 'content-length');
      const byteSize = contentLenRaw ? Number.parseInt(contentLenRaw, 10) : 0;
      const metaPrefix = this.signingProtocol === 'oss4' ? 'x-oss-meta-' : 'x-amz-meta-';
      const sha =
        getHeader(res.headers, `${metaPrefix}sha256`) ??
        getHeader(res.headers, 'x-amz-meta-sha256') ??
        getHeader(res.headers, 'x-oss-meta-sha256');

      return {
        key: normalized,
        byteSize: Number.isFinite(byteSize) ? byteSize : 0,
        sha256: sha,
        etag: getHeader(res.headers, 'etag'),
        contentType: getHeader(res.headers, 'content-type'),
        lastModified: getHeader(res.headers, 'last-modified'),
      };
    } finally {
      await cancelResponseBody(res);
    }
  }

  async getObject(key: string): Promise<Buffer> {
    const normalized = normalizeStorageKey(key);
    const fullKey = applyPrefix(this.keyPrefix, normalized);
    const res = await this.executeSignedRequest({
      method: 'GET',
      fullObjectKey: fullKey,
    });
    if (res.status === 404) {
      await cancelResponseBody(res);
      throw new ObjectNotFoundError(normalized);
    }
    if (res.status < 200 || res.status >= 300) {
      await cancelResponseBody(res);
      throw new ObjectStorageError(
        `GET ${normalized} failed with status ${res.status}`,
      );
    }
    const buf = Buffer.from(await res.arrayBuffer());
    return buf;
  }

  async putObject(
    key: string,
    data: Uint8Array | Buffer | string,
    options: PutObjectOptions = {},
  ): Promise<ObjectHead> {
    const normalized = normalizeStorageKey(key);
    const fullKey = applyPrefix(this.keyPrefix, normalized);
    const buf = toBuffer(data);
    const digest = sha256Hex(buf);
    const contentType = options.contentType ?? inferContentType(normalized);
    const metaPrefix = this.signingProtocol === 'oss4' ? 'x-oss-meta-' : 'x-amz-meta-';
    const validatedMeta = normalizeAndValidateMetadata(options.metadata);

    const extraHeaders: Record<string, string> = {
      'content-type': contentType,
    };
    if (options.ifNoneMatch) {
      extraHeaders['if-none-match'] = '*';
    }
    for (const [mk, mv] of Object.entries(validatedMeta)) {
      extraHeaders[`${metaPrefix}${mk}`] = mv;
    }
    // Always enforce adapter-computed SHA-256 after user metadata so callers cannot clobber it.
    extraHeaders[`${metaPrefix}sha256`] = digest;

    const res = await this.executeSignedRequest({
      method: 'PUT',
      fullObjectKey: fullKey,
      extraHeaders,
      body: buf,
    });
    try {
      if (options.ifNoneMatch && (res.status === 412 || res.status === 409)) {
        throw new ObjectAlreadyExistsError(normalized);
      }
      if (res.status < 200 || res.status >= 300) {
        throw new ObjectStorageError(
          `PUT ${normalized} failed with status ${res.status}`,
        );
      }

      return {
        key: normalized,
        byteSize: buf.length,
        sha256: digest,
        etag: getHeader(res.headers, 'etag') ?? `"${digest}"`,
        contentType,
        lastModified: getHeader(res.headers, 'last-modified') ?? new Date(this.nowMs()).toISOString(),
      };
    } finally {
      await cancelResponseBody(res);
    }
  }

  async listObjects(
    prefix = '',
    options: ListObjectsOptions = {},
  ): Promise<readonly ObjectListItem[]> {
    const normalizedPrefix = normalizeStorageListPrefix(prefix);
    const maxKeys = normalizeMaxKeys(options.maxKeys);
    if (maxKeys === 0) {
      return [];
    }

    const fullPrefix = normalizedPrefix
      ? applyPrefix(this.keyPrefix, normalizedPrefix)
      : this.keyPrefix
        ? `${this.keyPrefix}/`
        : '';

    const items: ObjectListItem[] = [];
    const seenTokens = new Set<string>();
    let continuationToken: string | null = null;

    while (items.length < maxKeys) {
      const remaining = maxKeys - items.length;
      const queryParams: Array<readonly [string, string]> = [
        ['list-type', '2'],
        ['max-keys', String(Math.min(1000, remaining))],
      ];
      if (fullPrefix) {
        queryParams.push(['prefix', fullPrefix]);
      }
      if (continuationToken) {
        queryParams.push(['continuation-token', continuationToken]);
      }

      const res = await this.executeSignedRequest({
        method: 'GET',
        fullObjectKey: null,
        queryParams,
      });
      if (res.status < 200 || res.status >= 300) {
        await cancelResponseBody(res);
        throw new ObjectStorageError(`LIST failed with status ${res.status}`);
      }

      const xml = Buffer.from(await res.arrayBuffer()).toString('utf8');
      const parsed = parseListObjectsV2Xml(xml);
      for (const item of parsed.items) {
        const relativeKey = stripPrefix(this.keyPrefix, item.key);
        if (relativeKey === null) {
          continue;
        }
        items.push({
          key: relativeKey,
          byteSize: item.byteSize,
          etag: item.etag,
          lastModified: item.lastModified,
        });
        if (items.length >= maxKeys) {
          break;
        }
      }

      if (!parsed.isTruncated || !parsed.nextContinuationToken) {
        break;
      }
      if (seenTokens.has(parsed.nextContinuationToken)) {
        throw new ObjectStorageError(
          'S3 ListObjectsV2 pagination loop detected: repeated NextContinuationToken',
        );
      }
      seenTokens.add(parsed.nextContinuationToken);
      continuationToken = parsed.nextContinuationToken;
    }

    return items;
  }
}

function parseBooleanFlag(raw: string | undefined): boolean {
  const normalized = raw?.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

const OP_SAFE_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_RUNTIME_DIR',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'OP_SERVICE_ACCOUNT_TOKEN',
  'OP_CONNECT_HOST',
  'OP_CONNECT_TOKEN',
  'OP_ACCOUNT',
  'OP_BIOMETRIC_UNLOCK_ENABLED',
  'OP_CONFIG_DIR',
  'OP_FORMAT',
]);

function buildCleanOpEnv(sourceEnv: Record<string, string | undefined>): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value !== undefined && (OP_SAFE_ENV_KEYS.has(key) || key.startsWith('OP_SESSION_'))) {
      clean[key] = value;
    }
  }
  return clean;
}

function validateOpRef(rawRef: string, envKey: string): string {
  const cleaned = rawRef.trim();
  if (
    !cleaned.startsWith('op://') ||
    cleaned.length <= 'op://'.length ||
    /\s/.test(cleaned) ||
    CONTROL_CHAR_RE.test(cleaned)
  ) {
    throw new ObjectStorageConfigError(
      `Invalid ${envKey}: reference must start with "op://" and contain no whitespace or control characters`,
    );
  }
  return cleaned;
}

function readSecretFromOpCli(
  opRef: string,
  envKey: string,
  sourceEnv: Record<string, string | undefined>,
  timeoutMs = 10_000,
): string {
  const validated = validateOpRef(opRef, envKey);
  try {
    const out = execFileSync('op', ['read', '--', validated], {
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: buildCleanOpEnv(sourceEnv),
    });
    const resolved = out.trim();
    if (!resolved) {
      throw new ObjectStorageConfigError(`Empty secret resolved via ${envKey}`);
    }
    return resolved;
  } catch (err) {
    if (err instanceof ObjectStorageConfigError) {
      throw err;
    }
    const errObj = err as NodeJS.ErrnoException & { status?: number | null; signal?: string | null };
    if (errObj.code === 'ETIMEDOUT' || errObj.signal === 'SIGTERM') {
      throw new ObjectStorageConfigError(`Timed out resolving secret via ${envKey}`);
    }
    if (errObj.code === 'ENOENT') {
      throw new ObjectStorageConfigError(`Failed to execute 1Password CLI ("op") for ${envKey}`);
    }
    const statusLabel = typeof errObj.status === 'number' ? ` (exit_code=${errObj.status})` : '';
    throw new ObjectStorageConfigError(
      `Failed to resolve secret via ${envKey} using 1Password CLI${statusLabel}`,
    );
  }
}

export interface ResolveObjectStorageEnvOptions {
  readonly readOpSecret?: (opRef: string, envKey: string) => string;
}

export function resolveObjectStorageConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
  options: ResolveObjectStorageEnvOptions = {},
): ObjectStorageRuntimeConfig {
  const rawDriver = (env.OBJECT_STORAGE_DRIVER ?? 'local').trim().toLowerCase() || 'local';
  if (
    rawDriver !== 'local' &&
    rawDriver !== 'memory' &&
    rawDriver !== 's3' &&
    rawDriver !== 'oss' &&
    rawDriver !== 'tos'
  ) {
    throw new ObjectStorageConfigError(
      `Invalid OBJECT_STORAGE_DRIVER "${rawDriver}": expected local, memory, s3, oss, or tos`,
    );
  }
  const driver: ObjectStorageDriver = rawDriver;

  const rawAddressing =
    (env.OBJECT_STORAGE_ADDRESSING_STYLE ?? 'auto').trim().toLowerCase() || 'auto';
  if (
    rawAddressing !== 'auto' &&
    rawAddressing !== 'virtual-hosted' &&
    rawAddressing !== 'path'
  ) {
    throw new ObjectStorageConfigError(
      `Invalid OBJECT_STORAGE_ADDRESSING_STYLE "${rawAddressing}": expected auto, virtual-hosted, or path`,
    );
  }
  const addressingStyle: ObjectStorageAddressingStyle = rawAddressing;

  const defaultSigningProtocol: ObjectStorageSigningProtocol =
    driver === 'oss' ? 'oss4' : 'aws4';
  const rawProtocol = (env.OBJECT_STORAGE_SIGNING_PROTOCOL ?? '').trim().toLowerCase();
  let signingProtocol: ObjectStorageSigningProtocol;
  if (!rawProtocol) {
    signingProtocol = defaultSigningProtocol;
  } else if (rawProtocol === 'aws4' || rawProtocol === 'oss4') {
    signingProtocol = rawProtocol;
  } else {
    throw new ObjectStorageConfigError(
      `Invalid OBJECT_STORAGE_SIGNING_PROTOCOL "${rawProtocol}": expected aws4 or oss4`,
    );
  }

  const prefix = normalizeConfiguredPrefix(env.OBJECT_STORAGE_PREFIX);
  const configuredRegion = env.OBJECT_STORAGE_REGION?.trim() || undefined;
  const endpoint = env.OBJECT_STORAGE_ENDPOINT?.trim() || undefined;
  const rawBucket = env.OBJECT_STORAGE_BUCKET?.trim() || undefined;
  let bucket = rawBucket;
  const accessKeyId = env.OBJECT_STORAGE_ACCESS_KEY_ID?.trim() || undefined;
  let secretAccessKey = env.OBJECT_STORAGE_SECRET_ACCESS_KEY?.trim() || undefined;
  const secretAccessKeyOpRef = env.OBJECT_STORAGE_SECRET_ACCESS_KEY_OP_REF?.trim() || undefined;
  const sessionToken = env.OBJECT_STORAGE_SESSION_TOKEN?.trim() || undefined;
  const allowInsecureHttp = parseBooleanFlag(env.OBJECT_STORAGE_ALLOW_INSECURE_HTTP);
  const rootDir = env.OBJECT_STORAGE_ROOT_DIR?.trim() || env.LAKE_ROOT?.trim() || undefined;
  let parsedEndpointUrl: URL | undefined;
  if (driver === 's3' || driver === 'oss' || driver === 'tos') {
    if (!endpoint) {
      throw new ObjectStorageConfigError(
        `OBJECT_STORAGE_DRIVER=${driver} requires OBJECT_STORAGE_ENDPOINT`,
      );
    }
    parsedEndpointUrl = parseAndValidateEndpointUrl(endpoint, allowInsecureHttp);
    if (!rawBucket) {
      throw new ObjectStorageConfigError(
        `OBJECT_STORAGE_DRIVER=${driver} requires OBJECT_STORAGE_BUCKET`,
      );
    }
    bucket = validateS3BucketName(rawBucket);
    if (!secretAccessKey && secretAccessKeyOpRef) {
      const validatedRef = validateOpRef(
        secretAccessKeyOpRef,
        'OBJECT_STORAGE_SECRET_ACCESS_KEY_OP_REF',
      );
      if (options.readOpSecret) {
        const resolved = options.readOpSecret(
          validatedRef,
          'OBJECT_STORAGE_SECRET_ACCESS_KEY_OP_REF',
        ).trim();
        if (!resolved) {
          throw new ObjectStorageConfigError(
            'Empty secret resolved via OBJECT_STORAGE_SECRET_ACCESS_KEY_OP_REF',
          );
        }
        secretAccessKey = resolved;
      } else {
        secretAccessKey = readSecretFromOpCli(
          validatedRef,
          'OBJECT_STORAGE_SECRET_ACCESS_KEY_OP_REF',
          env,
        );
      }
    }
    if (!accessKeyId || !secretAccessKey) {
      throw new ObjectStorageConfigError(
        `OBJECT_STORAGE_DRIVER=${driver} requires OBJECT_STORAGE_ACCESS_KEY_ID and OBJECT_STORAGE_SECRET_ACCESS_KEY (or OBJECT_STORAGE_SECRET_ACCESS_KEY_OP_REF)`,
      );
    }
  }

  const region = resolveRequiredRegion(driver, configuredRegion, parsedEndpointUrl?.hostname);

  const signingService =
    env.OBJECT_STORAGE_SIGNING_SERVICE?.trim() ||
    resolveDefaultSigningService(driver, signingProtocol);
  if (parsedEndpointUrl) {
    validateTosS3Compatibility(parsedEndpointUrl.hostname, signingProtocol, signingService);
  }

  return {
    driver,
    ...(endpoint !== undefined ? { endpoint } : {}),
    region,
    ...(bucket !== undefined ? { bucket } : {}),
    prefix,
    ...(accessKeyId !== undefined ? { accessKeyId } : {}),
    ...(secretAccessKey !== undefined ? { secretAccessKey } : {}),
    ...(sessionToken !== undefined ? { sessionToken } : {}),
    addressingStyle,
    signingProtocol,
    signingService,
    allowInsecureHttp,
    ...(rootDir !== undefined ? { rootDir } : {}),
  };
}

export interface CreateObjectStorageDeps {
  readonly lakeRoot?: string;
  readonly fetchImpl?: ObjectStorageHttpFetch;
  readonly nowMs?: () => number;
  readonly sleepMs?: (ms: number) => Promise<void>;
  readonly maxRetries?: number;
}

export function createObjectStorageFromConfig(
  config: ObjectStorageRuntimeConfig,
  deps: CreateObjectStorageDeps = {},
): ObjectStorageAdapter {
  if (config.driver === 'memory') {
    return new InMemoryObjectStorageAdapter({
      bucket: config.bucket ?? 'memory-lake',
      prefix: config.prefix,
      nowMs: deps.nowMs,
    });
  }
  if (config.driver === 'local') {
    const resolvedRoot = deps.lakeRoot ?? config.rootDir;
    if (!resolvedRoot) {
      throw new ObjectStorageConfigError(
        'OBJECT_STORAGE_DRIVER=local requires lakeRoot or OBJECT_STORAGE_ROOT_DIR',
      );
    }
    return new LocalFilesystemObjectStorageAdapter(resolvedRoot, {
      prefix: config.prefix,
    });
  }
  return new S3CompatibleObjectStorageAdapter(config, {
    fetchImpl: deps.fetchImpl,
    nowMs: deps.nowMs,
    sleepMs: deps.sleepMs,
    maxRetries: deps.maxRetries,
  });
}
