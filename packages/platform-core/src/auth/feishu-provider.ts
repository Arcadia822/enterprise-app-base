import {
  extractExternalIdentities,
  type AuthUserIdentity,
  type AuthorizeUrlParams,
  type OrgChangeEvent,
  type OrgDepartmentDelta,
  type OrgDepartmentNode,
  type OrgSyncEventType,
  type OrgUserDelta,
  type OrgUserNode,
  type PlatformRole,
} from '@local-bi/contracts';
import { normalizeFeishuOAuthScopes } from './config.ts';
import type {
  AuthCodeExchangeOptions,
  AuthExchangeResult,
  ServerIdentityOrgProvider,
} from './provider-types.ts';
import type { SessionStore, UpstreamTokenRecord } from './session-store.ts';

const DEFAULT_FEISHU_ACCOUNTS_BASE_URL = 'https://accounts.feishu.cn';
const DEFAULT_FEISHU_OPEN_API_BASE_URL = 'https://open.feishu.cn';
const DEFAULT_UPSTREAM_EXPIRES_IN_SEC = 7200;
const DEFAULT_TENANT_TOKEN_RENEWAL_SKEW_MS = 120_000;
const DEFAULT_ORG_TREE_CACHE_TTL_MS = 15 * 60 * 1000;
const DEFAULT_ORG_TREE_CONCURRENCY = 6;
const DEFAULT_HTTP_TIMEOUT_MS = 6_000;
const DEFAULT_CONTACT_ENRICHMENT_TIMEOUT_MS = 3_000;
const DEFAULT_DEPARTMENT_CACHE_TTL_MS = 5 * 60 * 1000;
const ORG_TREE_PREWARM_MIN_INTERVAL_MS = 60_000;
const ORG_TREE_PREWARM_DEFER_MS = 25;
const MAX_DEPARTMENT_CACHE_ENTRIES = 2000;
const CONTACT_PAGE_SIZE = 50;
const MAX_PAGINATION_PAGES = 1000;
const MAX_DEPT_CHAIN_DEPTH = 16;
const ROOT_DEPT_ID = 'dept_root';
const ROOT_DEPT_NAME = 'Organization Root';

export type FeishuUserIdType = 'open_id' | 'union_id';
export type FeishuUserSyncStrategy = 'users' | 'find_by_department';
export type FeishuDeptSyncStrategy = 'fetch_child' | 'children_bfs';

export interface FeishuOrgMemberIndexEntry {
  readonly openId?: string;
  readonly unionId?: string;
  readonly userId?: string;
  readonly name?: string;
  readonly enName?: string;
  readonly email?: string;
  readonly mobile?: string;
  readonly jobTitle?: string;
  readonly avatarUrl?: string;
  readonly status: 'active' | 'inactive';
  readonly primaryDeptId: string;
  readonly primaryDeptRawId: string;
  readonly deptIds: readonly string[];
  readonly primaryL1DeptId?: string;
  readonly primaryL1DeptName?: string;
  readonly primaryL2DeptId?: string;
  readonly primaryL2DeptName?: string;
  readonly departmentPath: readonly string[];
  readonly ancestorDeptIds: readonly string[];
}

export interface FeishuProviderConfig {
  readonly appId: string;
  readonly appSecret: string;
  readonly redirectUri: string;
  readonly oauthScopes?: string;
  readonly accountsBaseUrl?: string;
  readonly openApiBaseUrl?: string;
  readonly adminSubjectIds?: readonly string[];
  readonly adminEmails?: readonly string[];
  readonly fetchImpl?: typeof fetch;
  readonly userIdType?: FeishuUserIdType;
  readonly userSyncStrategy?: FeishuUserSyncStrategy;
  readonly deptSyncStrategy?: FeishuDeptSyncStrategy;
  readonly tokenRenewalSkewMs?: number;
  readonly orgTreeCacheTtlMs?: number;
  readonly orgTreeConcurrency?: number;
  readonly httpTimeoutMs?: number;
  readonly contactEnrichmentTimeoutMs?: number;
  readonly departmentCacheTtlMs?: number;
  readonly orgTreeBackgroundPrewarm?: boolean;
  readonly personEmailFallbackMap?: Readonly<Record<string, string>>;
  readonly isSynthetic?: boolean;
  readonly nowMs?: () => number;
}

export class FeishuAuthCodeRejectedError extends Error {
  readonly code = 'FEISHU_AUTH_CODE_REJECTED' as const;
  constructor(message: string) {
    super(message);
    this.name = 'FeishuAuthCodeRejectedError';
  }
}

export interface FeishuIdentityProvider extends ServerIdentityOrgProvider {
  readonly appId: string;
  refreshUpstreamToken(
    sessionId: string,
    sessionStore: SessionStore,
    nowMs?: number,
  ): Promise<UpstreamTokenRecord>;
  getOrgTreeMemberIndex?(options?: {
    readonly forceRefresh?: boolean;
  }): Promise<ReadonlyMap<string, FeishuOrgMemberIndexEntry>>;
}

interface FeishuTokenApiResponse {
  readonly code?: number;
  readonly msg?: string;
  readonly error?: string;
  readonly error_description?: string;
  readonly access_token?: string;
  readonly refresh_token?: string;
  readonly expires_in?: number;
  readonly data?: {
    readonly access_token?: string;
    readonly refresh_token?: string;
    readonly expires_in?: number;
  };
}

interface FeishuUserInfoApiResponse {
  readonly code?: number;
  readonly msg?: string;
  readonly data?: {
    readonly union_id?: string;
    readonly open_id?: string;
    readonly user_id?: string;
    readonly name?: string;
    readonly en_name?: string;
    readonly email?: string;
    readonly enterprise_email?: string;
    readonly avatar_url?: string;
    readonly avatar_thumb?: string;
    readonly avatar_middle?: string;
    readonly avatar_big?: string;
  };
}

interface FeishuTenantTokenApiResponse {
  readonly code?: number;
  readonly msg?: string;
  readonly tenant_access_token?: string;
  readonly expire?: number;
  readonly expires_in?: number;
}

interface FeishuAppTokenApiResponse {
  readonly code?: number;
  readonly msg?: string;
  readonly app_access_token?: string;
  readonly expire?: number;
  readonly expires_in?: number;
}

interface FeishuDepartmentStatus {
  readonly is_deleted?: boolean;
}

interface FeishuDepartmentItem {
  readonly open_department_id?: string;
  readonly department_id?: string;
  readonly parent_department_id?: string;
  readonly name?: string;
  readonly status?: FeishuDepartmentStatus;
}

interface FeishuUserStatus {
  readonly is_frozen?: boolean;
  readonly is_resigned?: boolean;
  readonly is_activated?: boolean;
  readonly is_exited?: boolean;
  readonly is_unjoin?: boolean;
  readonly is_deleted?: boolean;
}

interface FeishuContactAvatar {
  readonly avatar_72?: string;
  readonly avatar_240?: string;
  readonly avatar_640?: string;
  readonly avatar_origin?: string;
}

interface FeishuContactUserItem {
  readonly union_id?: string;
  readonly open_id?: string;
  readonly user_id?: string;
  readonly name?: string;
  readonly en_name?: string;
  readonly employee_no?: string;
  readonly job_title?: string;
  readonly mobile?: string;
  readonly email?: string;
  readonly enterprise_email?: string;
  readonly avatar?: FeishuContactAvatar;
  readonly department_ids?: readonly string[];
  readonly status?: FeishuUserStatus;
}

interface FeishuPagedApiResponse<TItem> {
  readonly code?: number;
  readonly msg?: string;
  readonly data?: {
    readonly has_more?: boolean;
    readonly page_token?: string;
    readonly items?: readonly TItem[];
  };
}

interface FeishuSingleUserApiResponse {
  readonly code?: number;
  readonly msg?: string;
  readonly data?: {
    readonly user?: FeishuContactUserItem;
  } & FeishuContactUserItem;
}

interface FeishuSingleDepartmentApiResponse {
  readonly code?: number;
  readonly msg?: string;
  readonly data?: {
    readonly department?: FeishuDepartmentItem;
  } & FeishuDepartmentItem;
}

interface CachedTenantToken {
  readonly token: string;
  readonly expiresAtMs: number;
}

const FEISHU_USER_NOT_FOUND_CODES = new Set([41001, 41002, 40003]);

const FEISHU_ORG_EVENT_TYPE_MAP: Readonly<Record<string, OrgSyncEventType>> = {
  'contact.department.created_v3': 'department.created',
  'contact.department.updated_v3': 'department.updated',
  'contact.department.deleted_v3': 'department.deleted',
  'contact.user.created_v3': 'user.created',
  'contact.user.updated_v3': 'user.updated',
  'contact.user.deleted_v3': 'user.deleted',
};

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function selectFeishuEmail(
  record: { readonly email?: unknown; readonly enterprise_email?: unknown } | undefined,
): string | undefined {
  if (!record) {
    return undefined;
  }
  return nonEmptyString(record.email) ?? nonEmptyString(record.enterprise_email);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function selectUserInfoAvatarUrl(
  profile: FeishuUserInfoApiResponse['data'] | undefined,
): string | undefined {
  if (!profile) {
    return undefined;
  }
  return (
    nonEmptyString(profile.avatar_big) ??
    nonEmptyString(profile.avatar_middle) ??
    nonEmptyString(profile.avatar_url) ??
    nonEmptyString(profile.avatar_thumb)
  );
}

function selectContactAvatarUrl(avatar: unknown): string | undefined {
  if (!isPlainRecord(avatar)) {
    return undefined;
  }
  return (
    nonEmptyString(avatar.avatar_240) ??
    nonEmptyString(avatar.avatar_640) ??
    nonEmptyString(avatar.avatar_origin) ??
    nonEmptyString(avatar.avatar_72)
  );
}

function mapFeishuDeptId(rawDeptId: string | null | undefined): string {
  const trimmed = nonEmptyString(rawDeptId);
  if (!trimmed || trimmed === '0') {
    return ROOT_DEPT_ID;
  }
  return `feishu_dept:${trimmed}`;
}

function isFeishuUserInactive(status: FeishuUserStatus | undefined): boolean {
  if (!status) {
    return false;
  }
  return Boolean(
    status.is_resigned ||
      status.is_frozen ||
      status.is_deleted ||
      status.is_exited ||
      status.is_activated === false,
  );
}

function isOrgTreeMemberInactive(status: FeishuUserStatus | undefined): boolean {
  if (!status) {
    return false;
  }
  return Boolean(isFeishuUserInactive(status) || status.is_unjoin);
}

function selectFeishuSubjectId(
  record: { readonly union_id?: unknown; readonly open_id?: unknown; readonly user_id?: unknown } | undefined,
  userIdType: FeishuUserIdType,
): string | undefined {
  if (!record) {
    return undefined;
  }
  if (userIdType === 'open_id') {
    return (
      nonEmptyString(record.open_id) ??
      nonEmptyString(record.union_id) ??
      nonEmptyString(record.user_id)
    );
  }
  return (
    nonEmptyString(record.union_id) ??
    nonEmptyString(record.open_id) ??
    nonEmptyString(record.user_id)
  );
}

function resolveVerifyUserIdType(
  externalSubjectId: string,
  configuredUserIdType: FeishuUserIdType,
): FeishuUserIdType {
  if (externalSubjectId.startsWith('ou_')) {
    return 'open_id';
  }
  if (externalSubjectId.startsWith('on_')) {
    return 'union_id';
  }
  return configuredUserIdType;
}

function normalizeFeishuDeptIds(rawDeptIds: unknown): readonly string[] {
  if (!Array.isArray(rawDeptIds)) {
    return [ROOT_DEPT_ID];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of rawDeptIds) {
    const trimmed = nonEmptyString(raw);
    if (!trimmed) {
      continue;
    }
    const mapped = mapFeishuDeptId(trimmed);
    if (!seen.has(mapped)) {
      seen.add(mapped);
      out.push(mapped);
    }
  }
  return out.length > 0 ? out : [ROOT_DEPT_ID];
}

function parseFeishuEventCreateTimeMs(raw: unknown): number {
  let num: number;
  if (typeof raw === 'number') {
    num = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      throw new Error('Malformed Feishu org event: missing header.create_time');
    }
    num = Number(trimmed);
  } else {
    throw new Error('Malformed Feishu org event: missing header.create_time');
  }

  if (!Number.isFinite(num) || num <= 0) {
    throw new Error('Malformed Feishu org event: invalid header.create_time');
  }
  return num < 1e12 ? Math.trunc(num * 1000) : Math.trunc(num);
}

function computeAcyclicAncestorDeptIds(
  deptId: string,
  deptMap: ReadonlyMap<string, { readonly parentDeptId: string | null }>,
): readonly string[] {
  if (deptId === ROOT_DEPT_ID) {
    return [ROOT_DEPT_ID];
  }
  const visited = new Set<string>([deptId]);
  const reversedChain: string[] = [deptId];
  let curr = deptMap.get(deptId)?.parentDeptId ?? null;

  while (curr !== null) {
    if (visited.has(curr)) {
      break;
    }
    const parentNode = deptMap.get(curr);
    if (!parentNode) {
      break;
    }
    visited.add(curr);
    reversedChain.push(curr);
    if (curr === ROOT_DEPT_ID) {
      break;
    }
    curr = parentNode.parentDeptId;
  }

  return reversedChain.reverse();
}

function assertNonEmptyString(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Feishu provider configuration error: missing ${fieldName}`);
  }
  return value.trim();
}

function stripTrailingSlash(url: string): string {
  return url.endsWith('/') ? url.slice(0, -1) : url;
}

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) {
    return;
  }
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let nextIndex = 0;

  async function runWorker(): Promise<void> {
    while (nextIndex < items.length) {
      const idx = nextIndex;
      nextIndex += 1;
      await worker(items[idx]!);
    }
  }

  const workers: Promise<void>[] = [];
  for (let i = 0; i < limit; i += 1) {
    workers.push(runWorker());
  }
  await Promise.all(workers);
}

function parseTokenPayload(
  raw: FeishuTokenApiResponse,
): { readonly accessToken: string; readonly refreshToken?: string; readonly expiresInSec: number } | null {
  if (raw.code !== undefined && raw.code !== 0) {
    return null;
  }
  if (raw.error) {
    return null;
  }
  const accessToken = raw.access_token ?? raw.data?.access_token;
  if (typeof accessToken !== 'string' || accessToken.length === 0) {
    return null;
  }
  const refreshToken = raw.refresh_token ?? raw.data?.refresh_token;
  const expiresInRaw = raw.expires_in ?? raw.data?.expires_in;
  const expiresInSec =
    typeof expiresInRaw === 'number' && Number.isFinite(expiresInRaw) && expiresInRaw > 0
      ? expiresInRaw
      : DEFAULT_UPSTREAM_EXPIRES_IN_SEC;

  return {
    accessToken,
    refreshToken: typeof refreshToken === 'string' && refreshToken.length > 0 ? refreshToken : undefined,
    expiresInSec,
  };
}

export function createFeishuIdentityProvider(config: FeishuProviderConfig): FeishuIdentityProvider {
  const appId = assertNonEmptyString(config.appId, 'appId');
  const appSecret = assertNonEmptyString(config.appSecret, 'appSecret');
  const defaultRedirectUri = assertNonEmptyString(config.redirectUri, 'redirectUri');

  try {
    const parsedRedirect = new URL(defaultRedirectUri);
    if (parsedRedirect.protocol !== 'http:' && parsedRedirect.protocol !== 'https:') {
      throw new Error('Unsupported redirectUri protocol');
    }
  } catch {
    throw new Error('Feishu provider configuration error: invalid redirectUri');
  }

  const accountsBaseUrl = stripTrailingSlash(
    config.accountsBaseUrl?.trim() || DEFAULT_FEISHU_ACCOUNTS_BASE_URL,
  );
  const openApiBaseUrl = stripTrailingSlash(
    config.openApiBaseUrl?.trim() || DEFAULT_FEISHU_OPEN_API_BASE_URL,
  );
  const oauthScopes = normalizeFeishuOAuthScopes(config.oauthScopes);
  const adminSubjects = new Set(
    (config.adminSubjectIds ?? []).map((id) => id.trim()).filter((id) => id.length > 0),
  );
  const adminEmails = new Set(
    (config.adminEmails ?? [])
      .map((email) => email.trim().toLowerCase())
      .filter((email) => email.length > 0),
  );
  const fallbackEmailMap = new Map<string, string>();
  if (config.personEmailFallbackMap) {
    for (const [rawKey, rawEmail] of Object.entries(config.personEmailFallbackMap)) {
      const key = nonEmptyString(rawKey);
      const email = nonEmptyString(rawEmail);
      if (key && email) {
        fallbackEmailMap.set(key, email);
      }
    }
  }

  function resolveRolesForUser(
    subjectCandidates: readonly unknown[],
    emailCandidates: readonly unknown[] = [],
  ): readonly PlatformRole[] {
    for (const raw of subjectCandidates) {
      const id = nonEmptyString(raw);
      if (!id) {
        continue;
      }
      if (adminSubjects.has(id) || adminSubjects.has(`feishu:${id}`)) {
        return ['platform_admin'];
      }
      if (id.startsWith('feishu:') && adminSubjects.has(id.slice('feishu:'.length))) {
        return ['platform_admin'];
      }
    }
    for (const rawEmail of emailCandidates) {
      const email = nonEmptyString(rawEmail)?.toLowerCase();
      if (email && adminEmails.has(email)) {
        return ['platform_admin'];
      }
    }
    return ['platform_user'];
  }

  function resolveFallbackEmail(candidates: readonly unknown[]): string | undefined {
    if (fallbackEmailMap.size === 0) {
      return undefined;
    }
    for (const raw of candidates) {
      const key = nonEmptyString(raw);
      if (key && fallbackEmailMap.has(key)) {
        return fallbackEmailMap.get(key);
      }
    }
    return undefined;
  }

  const fetchImpl = config.fetchImpl ?? globalThis.fetch;
  const userIdType: FeishuUserIdType = config.userIdType ?? 'union_id';
  const userSyncStrategy: FeishuUserSyncStrategy = config.userSyncStrategy ?? 'find_by_department';
  const deptSyncStrategy: FeishuDeptSyncStrategy = config.deptSyncStrategy ?? 'children_bfs';
  const tokenRenewalSkewMs =
    typeof config.tokenRenewalSkewMs === 'number' &&
    Number.isFinite(config.tokenRenewalSkewMs) &&
    config.tokenRenewalSkewMs >= 0
      ? config.tokenRenewalSkewMs
      : DEFAULT_TENANT_TOKEN_RENEWAL_SKEW_MS;
  const orgTreeCacheTtlMs =
    typeof config.orgTreeCacheTtlMs === 'number' &&
    Number.isFinite(config.orgTreeCacheTtlMs) &&
    config.orgTreeCacheTtlMs >= 0
      ? config.orgTreeCacheTtlMs
      : DEFAULT_ORG_TREE_CACHE_TTL_MS;
  const orgTreeConcurrency =
    typeof config.orgTreeConcurrency === 'number' && Number.isFinite(config.orgTreeConcurrency)
      ? Math.max(1, Math.trunc(config.orgTreeConcurrency))
      : DEFAULT_ORG_TREE_CONCURRENCY;
  const httpTimeoutMs =
    typeof config.httpTimeoutMs === 'number' &&
    Number.isFinite(config.httpTimeoutMs) &&
    config.httpTimeoutMs > 0
      ? Math.trunc(config.httpTimeoutMs)
      : DEFAULT_HTTP_TIMEOUT_MS;
  const contactEnrichmentTimeoutMs =
    typeof config.contactEnrichmentTimeoutMs === 'number' &&
    Number.isFinite(config.contactEnrichmentTimeoutMs) &&
    config.contactEnrichmentTimeoutMs > 0
      ? Math.trunc(config.contactEnrichmentTimeoutMs)
      : DEFAULT_CONTACT_ENRICHMENT_TIMEOUT_MS;
  const departmentCacheTtlMs =
    typeof config.departmentCacheTtlMs === 'number' &&
    Number.isFinite(config.departmentCacheTtlMs) &&
    config.departmentCacheTtlMs >= 0
      ? Math.trunc(config.departmentCacheTtlMs)
      : DEFAULT_DEPARTMENT_CACHE_TTL_MS;
  const orgTreeBackgroundPrewarm = config.orgTreeBackgroundPrewarm !== false;
  const syntheticStubMode = config.isSynthetic === true;
  const nowMs = config.nowMs ?? (() => Date.now());
  const inFlightRefreshes = new Map<string, Promise<UpstreamTokenRecord>>();

  interface CachedDepartmentNode {
    readonly item: FeishuDepartmentItem;
    readonly expiresAtMs: number;
  }
  const departmentCache = new Map<string, CachedDepartmentNode>();
  let lastOrgTreePrewarmAtMs = 0;

  async function feishuFetch(
    url: string,
    init: RequestInit,
    timeoutMs: number = httpTimeoutMs,
    externalSignal?: AbortSignal,
  ): Promise<Response> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onExternalAbort = () => {
      if (!controller.signal.aborted) {
        controller.abort(externalSignal?.reason ?? new Error('Feishu request aborted'));
      }
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        onExternalAbort();
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    if (!controller.signal.aborted) {
      timer = setTimeout(() => {
        if (!controller.signal.aborted) {
          controller.abort(new Error('Feishu request timed out'));
        }
      }, Math.max(1, timeoutMs));
    }
    try {
      const abortPromise = new Promise<never>((_resolve, reject) => {
        const rejectOnAbort = () => {
          reject(controller.signal.reason ?? new Error('Feishu request aborted'));
        };
        if (controller.signal.aborted) {
          rejectOnAbort();
        } else {
          controller.signal.addEventListener('abort', rejectOnAbort, { once: true });
        }
      });
      const response = await Promise.race([
        fetchImpl(url, { ...init, signal: controller.signal }),
        abortPromise,
      ]);
      // Keep the timeout active through body reads so a stalled response body cannot hang login.
      const bodyText = await Promise.race([response.text(), abortPromise]);
      const status = response.status;
      const body = status === 204 || status === 205 || status === 304 ? null : bodyText;
      return new Response(body, {
        status,
        statusText: response.statusText,
        headers: new Headers(response.headers),
      });
    } finally {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  function waitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) {
      return Promise.reject(signal.reason ?? new Error('Feishu request aborted'));
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        reject(signal.reason ?? new Error('Feishu request aborted'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (error) => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
    });
  }
  let cachedTenantToken: CachedTenantToken | null = null;
  let inFlightTenantToken: Promise<string> | null = null;
  let cachedAppToken: CachedTenantToken | null = null;
  let inFlightAppToken: Promise<string> | null = null;

  interface CachedOrgTreeIndex {
    readonly byPrimaryId: ReadonlyMap<string, FeishuOrgMemberIndexEntry>;
    readonly byUnionId: ReadonlyMap<string, FeishuOrgMemberIndexEntry>;
    readonly byUserId: ReadonlyMap<string, FeishuOrgMemberIndexEntry>;
    readonly expiresAtMs: number;
  }

  let cachedOrgTreeIndex: CachedOrgTreeIndex | null = null;
  let inFlightOrgTreeIndex: Promise<CachedOrgTreeIndex> | null = null;
  let inFlightSyncDepartments: Promise<readonly OrgDepartmentNode[]> | null = null;
  let orgTreeBuildGeneration = 0;

  function scheduleOrgTreePrewarm(): void {
    if (!orgTreeBackgroundPrewarm || orgTreeCacheTtlMs <= 0) {
      return;
    }
    const currentMs = nowMs();
    if (cachedOrgTreeIndex !== null && currentMs < cachedOrgTreeIndex.expiresAtMs) {
      return;
    }
    if (inFlightOrgTreeIndex) {
      return;
    }
    if (currentMs - lastOrgTreePrewarmAtMs < ORG_TREE_PREWARM_MIN_INTERVAL_MS) {
      return;
    }
    lastOrgTreePrewarmAtMs = currentMs;
    const timer = setTimeout(() => {
      void getOrBuildOrgTreeIndex({ background: true }).catch(() => undefined);
    }, ORG_TREE_PREWARM_DEFER_MS);
    timer.unref?.();
  }

  function isConfiguredAdmin(identity: {
    readonly externalSubjectId?: string;
    readonly userId?: string;
    readonly email?: string;
  }): boolean {
    return resolveRolesForUser(
      [identity.externalSubjectId, identity.userId],
      [identity.email],
    ).includes('platform_admin');
  }

  function buildAuthorizeUrl(params: AuthorizeUrlParams): string {
    const queryPairs: Array<readonly [string, string]> = [
      ['client_id', appId],
      ['redirect_uri', params.redirectUri || defaultRedirectUri],
      ['response_type', 'code'],
    ];
    if (oauthScopes.length > 0) {
      queryPairs.push(['scope', oauthScopes]);
    }
    queryPairs.push(
      ['state', params.state],
      ['code_challenge', params.codeChallenge],
      ['code_challenge_method', 'S256'],
    );
    if (params.prompt === 'consent') {
      queryPairs.push(['prompt', 'consent']);
    }
    const encodedQuery = queryPairs
      .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
      .join('&');
    return `${accountsBaseUrl}/open-apis/authen/v1/authorize?${encodedQuery}`;
  }

  async function exchangeTokenV2(
    code: string,
    redirectUri?: string,
    codeVerifier?: string,
  ): Promise<{ readonly accessToken: string; readonly refreshToken?: string; readonly expiresInSec: number }> {
    const tokenBody: Record<string, string> = {
      grant_type: 'authorization_code',
      client_id: appId,
      client_secret: appSecret,
      code,
    };
    const normalizedRedirectUri = nonEmptyString(redirectUri);
    if (normalizedRedirectUri) {
      tokenBody.redirect_uri = normalizedRedirectUri;
    }
    if (codeVerifier) {
      tokenBody.code_verifier = codeVerifier;
    }

    const tokenResponse = await feishuFetch(
      `${openApiBaseUrl}/open-apis/authen/v2/oauth/token`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json; charset=utf-8',
        },
        body: JSON.stringify(tokenBody),
      },
      httpTimeoutMs,
    );

    if (!tokenResponse.ok) {
      if (tokenResponse.status === 400 || tokenResponse.status === 401) {
        throw new FeishuAuthCodeRejectedError(
          `Feishu token exchange rejected with HTTP ${tokenResponse.status}`,
        );
      }
      throw new Error(`Feishu token exchange failed with HTTP ${tokenResponse.status}`);
    }

    const rawTokenPayload = (await tokenResponse.json()) as FeishuTokenApiResponse;
    const parsedTokens = parseTokenPayload(rawTokenPayload);
    if (!parsedTokens) {
      throw new FeishuAuthCodeRejectedError('Feishu token exchange rejected by upstream provider');
    }
    return parsedTokens;
  }

  async function exchangeTokenV1Oidc(
    code: string,
  ): Promise<{ readonly accessToken: string; readonly refreshToken?: string; readonly expiresInSec: number }> {
    const attempt = async (appAccessToken: string) => {
      const tokenResponse = await feishuFetch(
        `${openApiBaseUrl}/open-apis/authen/v1/oidc/access_token`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json; charset=utf-8',
            authorization: `Bearer ${appAccessToken}`,
          },
          body: JSON.stringify({
            grant_type: 'authorization_code',
            code,
          }),
        },
        httpTimeoutMs,
      );
      return tokenResponse;
    };

    let appAccessToken = await getAppAccessToken();
    let tokenResponse = await attempt(appAccessToken);
    if (tokenResponse.status === 401) {
      if (cachedAppToken?.token === appAccessToken) {
        cachedAppToken = null;
      }
      appAccessToken = await getAppAccessToken();
      tokenResponse = await attempt(appAccessToken);
    }

    if (!tokenResponse.ok) {
      if (tokenResponse.status === 400 || tokenResponse.status === 401) {
        throw new FeishuAuthCodeRejectedError(
          `Feishu OIDC token exchange rejected with HTTP ${tokenResponse.status}`,
        );
      }
      throw new Error(`Feishu OIDC token exchange failed with HTTP ${tokenResponse.status}`);
    }

    let rawTokenPayload = (await tokenResponse.json()) as FeishuTokenApiResponse;
    if (rawTokenPayload.code === 99991663 || rawTokenPayload.code === 99991664) {
      if (cachedAppToken?.token === appAccessToken) {
        cachedAppToken = null;
      }
      appAccessToken = await getAppAccessToken();
      tokenResponse = await attempt(appAccessToken);
      if (!tokenResponse.ok) {
        if (tokenResponse.status === 400 || tokenResponse.status === 401) {
          throw new FeishuAuthCodeRejectedError(
            `Feishu OIDC token exchange rejected with HTTP ${tokenResponse.status}`,
          );
        }
        throw new Error(`Feishu OIDC token exchange failed with HTTP ${tokenResponse.status}`);
      }
      rawTokenPayload = (await tokenResponse.json()) as FeishuTokenApiResponse;
      if (rawTokenPayload.code === 99991663 || rawTokenPayload.code === 99991664) {
        throw new Error(
          `Feishu OIDC app_access_token rejected by upstream provider (code=${rawTokenPayload.code})`,
        );
      }
    }

    const parsedTokens = parseTokenPayload(rawTokenPayload);
    if (!parsedTokens) {
      throw new FeishuAuthCodeRejectedError(
        'Feishu OIDC token exchange rejected by upstream provider',
      );
    }
    return parsedTokens;
  }

  async function exchangeAuthCodeForSession(
    code: string,
    redirectUri?: string,
    codeVerifier?: string,
    options?: AuthCodeExchangeOptions,
  ): Promise<AuthExchangeResult> {
    if (!code || typeof code !== 'string') {
      throw new FeishuAuthCodeRejectedError('Feishu authorization code is required');
    }

    const timing = options?.timing;
    const recordStage = (stage: string, startedAtMs: number): void => {
      if (!timing) {
        return;
      }
      timing.record(stage, Math.max(0, nowMs() - startedAtMs));
    };

    let parsedTokens: {
      readonly accessToken: string;
      readonly refreshToken?: string;
      readonly expiresInSec: number;
    };
    const tokenExchangeStartedAt = nowMs();
    try {
      if (options?.flow === 'requestAuthCode') {
        parsedTokens = await exchangeTokenV1Oidc(code);
      } else {
        try {
          parsedTokens = await exchangeTokenV2(code, redirectUri, codeVerifier);
        } catch (v2Error) {
          if (!options?.allowOidcFallback || !(v2Error instanceof FeishuAuthCodeRejectedError)) {
            throw v2Error;
          }
          parsedTokens = await exchangeTokenV1Oidc(code);
        }
      }
    } finally {
      recordStage('feishu_token_exchange', tokenExchangeStartedAt);
    }

    // Prefetch the tenant token concurrently with user_info so best-effort Contact v3
    // enrichment does not pay a second serial cold-token round trip.
    const tenantTokenStartedAt = nowMs();
    const tenantTokenPromise = getTenantAccessToken()
      .then((token) => {
        recordStage('feishu_tenant_token', tenantTokenStartedAt);
        return token;
      })
      .catch(() => {
        recordStage('feishu_tenant_token', tenantTokenStartedAt);
        return undefined;
      });

    const userInfoStartedAt = nowMs();
    let profile: FeishuUserInfoApiResponse['data'];
    try {
      const userInfoResponse = await feishuFetch(
        `${openApiBaseUrl}/open-apis/authen/v1/user_info`,
        {
          method: 'GET',
          headers: {
            authorization: `Bearer ${parsedTokens.accessToken}`,
          },
        },
        httpTimeoutMs,
      );

      if (!userInfoResponse.ok) {
        throw new Error(`Feishu user_info request failed with HTTP ${userInfoResponse.status}`);
      }

      const rawUserInfo = (await userInfoResponse.json()) as FeishuUserInfoApiResponse;
      if (rawUserInfo.code !== undefined && rawUserInfo.code !== 0) {
        throw new Error('Feishu user_info returned non-zero status');
      }
      profile = rawUserInfo.data;
    } finally {
      recordStage('feishu_user_info', userInfoStartedAt);
    }
    const subjectId = selectFeishuSubjectId(profile, userIdType);
    if (!subjectId) {
      throw new Error('Feishu user_info missing subject identifier');
    }

    const displayName = profile?.name?.trim() || profile?.en_name?.trim() || subjectId;
    let email = selectFeishuEmail(profile);
    let avatarUrl = selectUserInfoAvatarUrl(profile);
    let departmentId = ROOT_DEPT_ID;
    let departmentName: string | undefined;
    let ancestorDeptIds: readonly string[] = [ROOT_DEPT_ID];

    let contactUnionId: string | undefined;
    let contactOpenId: string | undefined;
    let contactUserId: string | undefined;
    let contactEnterpriseEmail: string | undefined;
    let contactEmail: string | undefined;
    let orgTreeEntry: FeishuOrgMemberIndexEntry | undefined;

    const contactStartedAt = nowMs();
    const contactController = new AbortController();
    const contactTimer = setTimeout(() => {
      if (!contactController.signal.aborted) {
        contactController.abort(new Error('Feishu contact enrichment exceeded budget'));
      }
    }, contactEnrichmentTimeoutMs);
    try {
      try {
        const tenantToken = await waitWithSignal(tenantTokenPromise, contactController.signal);
        if (tenantToken) {
          const verifyUserIdType = resolveVerifyUserIdType(subjectId, userIdType);
          const userUrl = new URL(
            `${openApiBaseUrl}/open-apis/contact/v3/users/${encodeURIComponent(subjectId)}`,
          );
          userUrl.searchParams.set('user_id_type', verifyUserIdType);
          userUrl.searchParams.set('department_id_type', 'open_department_id');

          const contactUserStartedAt = nowMs();
          let userResp: FeishuSingleUserApiResponse | null;
          try {
            userResp = await fetchContactJsonFaultTolerant<FeishuSingleUserApiResponse>(
              `${userUrl.pathname}${userUrl.search}`,
              tenantToken,
              { timeoutMs: httpTimeoutMs, signal: contactController.signal },
            );
          } finally {
            recordStage('feishu_contact_user', contactUserStartedAt);
          }
          const contactUser = userResp?.data?.user ?? userResp?.data;
          const hasContactPayload =
            isPlainRecord(contactUser) &&
            (isPlainRecord(userResp?.data?.user) ||
              selectFeishuSubjectId(contactUser, userIdType) !== undefined ||
              Array.isArray(contactUser.department_ids) ||
              nonEmptyString(contactUser.enterprise_email) !== undefined ||
              nonEmptyString(contactUser.email) !== undefined ||
              selectContactAvatarUrl(contactUser.avatar) !== undefined);

          if (isPlainRecord(contactUser) && hasContactPayload) {
            contactUnionId = nonEmptyString(contactUser.union_id);
            contactOpenId = nonEmptyString(contactUser.open_id);
            contactUserId = nonEmptyString(contactUser.user_id);
            contactEnterpriseEmail = nonEmptyString(contactUser.enterprise_email);
            contactEmail = nonEmptyString(contactUser.email);

            email =
              contactEmail ??
              nonEmptyString(profile?.email) ??
              contactEnterpriseEmail ??
              nonEmptyString(profile?.enterprise_email);

            if (!avatarUrl) {
              avatarUrl = selectContactAvatarUrl(contactUser.avatar);
            }

            const rawPrimaryDeptId = Array.isArray(contactUser.department_ids)
              ? contactUser.department_ids
                  .map((id) => nonEmptyString(id))
                  .find((id) => id !== undefined)
              : undefined;
            if (rawPrimaryDeptId && rawPrimaryDeptId !== '0') {
              const deptStartedAt = nowMs();
              try {
                const resolvedDept = await resolveDepartmentChainFaultTolerant(
                  rawPrimaryDeptId,
                  tenantToken,
                  { timeoutMs: httpTimeoutMs, signal: contactController.signal },
                );
                departmentId = resolvedDept.departmentId;
                departmentName = resolvedDept.departmentName;
                ancestorDeptIds = resolvedDept.ancestorDeptIds;
              } finally {
                recordStage('feishu_dept_chain', deptStartedAt);
              }
            }
          }
        }
      } catch {
        // Contact v3 enrichment is best-effort; never block login when directory lookup fails.
      }

      const hasWarmOrgTreeCache =
        orgTreeCacheTtlMs > 0 &&
        cachedOrgTreeIndex !== null &&
        nowMs() < cachedOrgTreeIndex.expiresAtMs;
      const shouldLookupWarmOrgTree =
        hasWarmOrgTreeCache &&
        cachedOrgTreeIndex !== null &&
        (departmentId === ROOT_DEPT_ID || !departmentName || !email);

      // Never crawl the full org tree on the login hot path. Warm-cache lookups are O(1);
      // cold or expired caches are warmed asynchronously after login (scheduleOrgTreePrewarm).
      if (shouldLookupWarmOrgTree && cachedOrgTreeIndex !== null) {
        const warmLookupStartedAt = nowMs();
        orgTreeEntry = lookupOrgTreeEntry(cachedOrgTreeIndex, [
          profile?.open_id,
          contactOpenId,
          profile?.union_id,
          contactUnionId,
          profile?.user_id,
          contactUserId,
          subjectId,
        ]);
        if (orgTreeEntry) {
          if (departmentId === ROOT_DEPT_ID && orgTreeEntry.primaryDeptId !== ROOT_DEPT_ID) {
            departmentId = orgTreeEntry.primaryDeptId;
            departmentName =
              orgTreeEntry.departmentPath.length > 0
                ? orgTreeEntry.departmentPath.join(' / ')
                : undefined;
            ancestorDeptIds = orgTreeEntry.ancestorDeptIds;
          } else {
            if (!departmentName && orgTreeEntry.departmentPath.length > 0) {
              departmentName = orgTreeEntry.departmentPath.join(' / ');
            }
            if (
              orgTreeEntry.primaryDeptId === departmentId &&
              orgTreeEntry.ancestorDeptIds.length > ancestorDeptIds.length
            ) {
              ancestorDeptIds = orgTreeEntry.ancestorDeptIds;
            }
          }
          if (!email && orgTreeEntry.email) {
            email = orgTreeEntry.email;
          }
          if (!avatarUrl && orgTreeEntry.avatarUrl) {
            avatarUrl = orgTreeEntry.avatarUrl;
          }
        }
        recordStage('feishu_warm_org_tree_lookup', warmLookupStartedAt);
      }
    } catch {
      // Warm-cache hydration is best-effort; never block login.
    } finally {
      clearTimeout(contactTimer);
      recordStage('feishu_contact_enrichment', contactStartedAt);
      scheduleOrgTreePrewarm();
    }

    const immutableFallbackEmail = !email
      ? resolveFallbackEmail([
          subjectId,
          profile?.open_id,
          contactOpenId,
          orgTreeEntry?.openId,
          profile?.union_id,
          contactUnionId,
          orgTreeEntry?.unionId,
          profile?.user_id,
          contactUserId,
          orgTreeEntry?.userId,
        ])
      : undefined;
    // Display-name fallback is never treated as a verified email for admin promotion.
    const displayNameFallbackEmail =
      !email && !immutableFallbackEmail ? resolveFallbackEmail([displayName]) : undefined;
    const verifiedEmail = email ?? immutableFallbackEmail;
    email = verifiedEmail ?? displayNameFallbackEmail;

    const roles: readonly PlatformRole[] = resolveRolesForUser(
      [
        subjectId,
        profile?.union_id,
        profile?.open_id,
        profile?.user_id,
        contactUnionId,
        contactOpenId,
        contactUserId,
        orgTreeEntry?.openId,
        orgTreeEntry?.unionId,
        orgTreeEntry?.userId,
      ],
      [
        verifiedEmail,
        profile?.email,
        contactEmail,
        profile?.enterprise_email,
        contactEnterpriseEmail,
        orgTreeEntry?.email,
      ],
    );

    // Only use live user_info / contact/v3/users/:id values here (avoid 15m orgTreeEntry cache
    // overwriting a newer orgStore feishuUserId during login enrichment).
    const feishuUserId = nonEmptyString(profile?.user_id) ?? contactUserId;
    const externalIdentities = extractExternalIdentities({
      userId: `feishu:${subjectId}`,
      externalProvider: 'feishu',
      externalSubjectId: subjectId,
      openId: nonEmptyString(profile?.open_id) ?? contactOpenId ?? orgTreeEntry?.openId,
      unionId: nonEmptyString(profile?.union_id) ?? contactUnionId ?? orgTreeEntry?.unionId,
      attributes: feishuUserId !== undefined ? { feishuUserId } : undefined,
    });

    const user: AuthUserIdentity = {
      userId: `feishu:${subjectId}`,
      displayName,
      ...(email !== undefined ? { email } : {}),
      ...(avatarUrl !== undefined ? { avatarUrl } : {}),
      departmentId,
      ...(departmentName !== undefined ? { departmentName } : {}),
      ancestorDeptIds,
      roles,
      activeSecurityEpoch: 1,
      permVersion: 1,
      isSynthetic: syntheticStubMode,
      externalProvider: 'feishu',
      externalSubjectId: subjectId,
      ...(externalIdentities ? { externalIdentities } : {}),
      ...(feishuUserId !== undefined ? { attributes: { feishuUserId } } : {}),
    };

    return {
      user,
      upstreamTokens: {
        accessToken: parsedTokens.accessToken,
        refreshToken: parsedTokens.refreshToken,
        expiresAtMs: Date.now() + parsedTokens.expiresInSec * 1000,
      },
    };
  }

  async function exchangeAuthCode(
    code: string,
    redirectUri?: string,
    codeVerifier?: string,
    options?: AuthCodeExchangeOptions,
  ): Promise<AuthUserIdentity> {
    const result = await exchangeAuthCodeForSession(code, redirectUri, codeVerifier, options);
    return result.user;
  }

  async function executeSingleflightRefresh(
    sessionId: string,
    sessionStore: SessionStore,
    nowMs: number,
  ): Promise<UpstreamTokenRecord> {
    const session = sessionStore.getSession(sessionId);
    const current = sessionStore.getUpstreamTokens(sessionId);
    if (!session || session.status !== 'active' || !current?.refreshToken) {
      sessionStore.revokeSession(sessionId);
      throw new Error('Upstream refresh token unavailable for session');
    }

    const expectedVersion = current.tokenVersion;
    const refreshToken = current.refreshToken;

    let tokenResponse: Response;
    try {
      tokenResponse = await feishuFetch(
        `${openApiBaseUrl}/open-apis/authen/v2/oauth/token`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json; charset=utf-8',
          },
          body: JSON.stringify({
            grant_type: 'refresh_token',
            client_id: appId,
            client_secret: appSecret,
            refresh_token: refreshToken,
          }),
        },
        httpTimeoutMs,
      );
    } catch {
      sessionStore.revokeSession(sessionId);
      throw new Error('Upstream refresh request failed');
    }

    if (!tokenResponse.ok) {
      sessionStore.revokeSession(sessionId);
      throw new Error(`Upstream refresh rejected with HTTP ${tokenResponse.status}`);
    }

    let rawPayload: FeishuTokenApiResponse;
    try {
      rawPayload = (await tokenResponse.json()) as FeishuTokenApiResponse;
    } catch {
      sessionStore.revokeSession(sessionId);
      throw new Error('Upstream refresh returned malformed JSON');
    }
    const parsedTokens = parseTokenPayload(rawPayload);
    if (!parsedTokens) {
      sessionStore.revokeSession(sessionId);
      throw new Error('Upstream refresh token rejected or reused');
    }

    const nextRecord: UpstreamTokenRecord = {
      accessToken: parsedTokens.accessToken,
      refreshToken: parsedTokens.refreshToken ?? refreshToken,
      expiresAtMs: nowMs + parsedTokens.expiresInSec * 1000,
      tokenVersion: expectedVersion + 1,
    };

    const swapped = sessionStore.compareAndSwapUpstreamTokens(
      sessionId,
      expectedVersion,
      nextRecord,
    );
    if (!swapped) {
      sessionStore.revokeSession(sessionId);
      throw new Error('Upstream token version conflict; session revoked');
    }

    return sessionStore.getUpstreamTokens(sessionId) ?? nextRecord;
  }

  function refreshUpstreamToken(
    sessionId: string,
    sessionStore: SessionStore,
    nowMs: number = Date.now(),
  ): Promise<UpstreamTokenRecord> {
    const existing = inFlightRefreshes.get(sessionId);
    if (existing) {
      return existing;
    }

    const promise = executeSingleflightRefresh(sessionId, sessionStore, nowMs).finally(() => {
      if (inFlightRefreshes.get(sessionId) === promise) {
        inFlightRefreshes.delete(sessionId);
      }
    });

    inFlightRefreshes.set(sessionId, promise);
    return promise;
  }

  async function fetchNewAppAccessToken(): Promise<string> {
    let response: Response;
    try {
      response = await feishuFetch(
        `${openApiBaseUrl}/open-apis/auth/v3/app_access_token/internal`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json; charset=utf-8',
          },
          body: JSON.stringify({
            app_id: appId,
            app_secret: appSecret,
          }),
        },
        httpTimeoutMs,
      );
    } catch {
      throw new Error('Feishu app access token request failed');
    }

    if (!response.ok) {
      throw new Error(`Feishu app access token request failed with HTTP ${response.status}`);
    }

    let raw: FeishuAppTokenApiResponse;
    try {
      raw = (await response.json()) as FeishuAppTokenApiResponse;
    } catch {
      throw new Error('Feishu app access token response contained malformed JSON');
    }

    if (raw.code !== 0) {
      throw new Error(
        `Feishu app access token rejected by upstream (code=${typeof raw.code === 'number' ? raw.code : 'unknown'})`,
      );
    }

    const token = nonEmptyString(raw.app_access_token);
    if (!token) {
      throw new Error('Feishu app access token response missing token');
    }

    const rawExpireSec = raw.expire ?? raw.expires_in;
    const expireSec =
      typeof rawExpireSec === 'number' && Number.isFinite(rawExpireSec) && rawExpireSec > 0
        ? rawExpireSec
        : DEFAULT_UPSTREAM_EXPIRES_IN_SEC;

    cachedAppToken = {
      token,
      expiresAtMs: nowMs() + expireSec * 1000,
    };
    return token;
  }

  function getAppAccessToken(): Promise<string> {
    if (cachedAppToken !== null && nowMs() < cachedAppToken.expiresAtMs - tokenRenewalSkewMs) {
      return Promise.resolve(cachedAppToken.token);
    }
    if (inFlightAppToken) {
      return inFlightAppToken;
    }

    const promise = fetchNewAppAccessToken().finally(() => {
      if (inFlightAppToken === promise) {
        inFlightAppToken = null;
      }
    });
    inFlightAppToken = promise;
    return promise;
  }

  async function fetchNewTenantAccessToken(): Promise<string> {
    let response: Response;
    try {
      response = await feishuFetch(
        `${openApiBaseUrl}/open-apis/auth/v3/tenant_access_token/internal`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json; charset=utf-8',
          },
          body: JSON.stringify({
            app_id: appId,
            app_secret: appSecret,
          }),
        },
        httpTimeoutMs,
      );
    } catch {
      throw new Error('Feishu tenant access token request failed');
    }

    if (!response.ok) {
      throw new Error(`Feishu tenant access token request failed with HTTP ${response.status}`);
    }

    let raw: FeishuTenantTokenApiResponse;
    try {
      raw = (await response.json()) as FeishuTenantTokenApiResponse;
    } catch {
      throw new Error('Feishu tenant access token response contained malformed JSON');
    }

    if (raw.code !== 0) {
      throw new Error(
        `Feishu tenant access token rejected by upstream (code=${typeof raw.code === 'number' ? raw.code : 'unknown'})`,
      );
    }

    const token = nonEmptyString(raw.tenant_access_token);
    if (!token) {
      throw new Error('Feishu tenant access token response missing token');
    }

    const rawExpireSec = raw.expire ?? raw.expires_in;
    const expireSec =
      typeof rawExpireSec === 'number' && Number.isFinite(rawExpireSec) && rawExpireSec > 0
        ? rawExpireSec
        : DEFAULT_UPSTREAM_EXPIRES_IN_SEC;

    cachedTenantToken = {
      token,
      expiresAtMs: nowMs() + expireSec * 1000,
    };
    return token;
  }

  function getTenantAccessToken(): Promise<string> {
    if (cachedTenantToken !== null && nowMs() < cachedTenantToken.expiresAtMs - tokenRenewalSkewMs) {
      return Promise.resolve(cachedTenantToken.token);
    }
    if (inFlightTenantToken) {
      return inFlightTenantToken;
    }

    const promise = fetchNewTenantAccessToken().finally(() => {
      if (inFlightTenantToken === promise) {
        inFlightTenantToken = null;
      }
    });
    inFlightTenantToken = promise;
    return promise;
  }

  async function fetchContactJsonFaultTolerant<TResponse extends { readonly code?: number }>(
    path: string,
    tenantToken: string,
    options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
  ): Promise<TResponse | null> {
    let response: Response;
    try {
      response = await feishuFetch(
        `${openApiBaseUrl}${path}`,
        {
          method: 'GET',
          headers: {
            authorization: `Bearer ${tenantToken}`,
          },
        },
        options?.timeoutMs ?? httpTimeoutMs,
        options?.signal,
      );
    } catch {
      return null;
    }

    if (response.status === 401) {
      if (cachedTenantToken?.token === tenantToken) {
        cachedTenantToken = null;
      }
      return null;
    }
    if (!response.ok) {
      return null;
    }

    let raw: TResponse;
    try {
      raw = (await response.json()) as TResponse;
    } catch {
      return null;
    }

    if (raw.code === 99991663 && cachedTenantToken?.token === tenantToken) {
      cachedTenantToken = null;
    }
    if (raw.code !== 0) {
      return null;
    }
    return raw;
  }

  async function resolveDepartmentChainFaultTolerant(
    rawPrimaryDeptId: string,
    tenantToken: string,
    options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
  ): Promise<{
    readonly departmentId: string;
    readonly departmentName?: string;
    readonly ancestorDeptIds: readonly string[];
    readonly deptRequestsMade: number;
  }> {
    const primaryDeptId = mapFeishuDeptId(rawPrimaryDeptId);
    const visited = new Set<string>();
    const chainReversed: string[] = [];
    let departmentName: string | undefined;
    let currRawId: string | undefined = rawPrimaryDeptId;
    let deptRequestsMade = 0;

    for (let depth = 0; depth < MAX_DEPT_CHAIN_DEPTH; depth += 1) {
      if (!currRawId || currRawId === '0' || visited.has(currRawId)) {
        break;
      }
      visited.add(currRawId);

      let deptItem: FeishuDepartmentItem | undefined;
      const cachedDept = departmentCache.get(currRawId);
      if (cachedDept) {
        if (nowMs() < cachedDept.expiresAtMs) {
          deptItem = cachedDept.item;
        } else {
          departmentCache.delete(currRawId);
        }
      }
      if (!deptItem) {
        const url = new URL(
          `${openApiBaseUrl}/open-apis/contact/v3/departments/${encodeURIComponent(currRawId)}`,
        );
        url.searchParams.set('department_id_type', 'open_department_id');

        deptRequestsMade += 1;
        const payload = await fetchContactJsonFaultTolerant<FeishuSingleDepartmentApiResponse>(
          `${url.pathname}${url.search}`,
          tenantToken,
          options,
        );
        const fetchedDept = payload?.data?.department ?? payload?.data;
        if (
          isPlainRecord(fetchedDept) &&
          (nonEmptyString(fetchedDept.name) ||
            nonEmptyString(fetchedDept.open_department_id) ||
            nonEmptyString(fetchedDept.department_id) ||
            nonEmptyString(fetchedDept.parent_department_id))
        ) {
          deptItem = fetchedDept as FeishuDepartmentItem;
          if (departmentCacheTtlMs > 0) {
            if (departmentCache.size >= MAX_DEPARTMENT_CACHE_ENTRIES) {
              const oldestKey = departmentCache.keys().next().value;
              if (oldestKey !== undefined) {
                departmentCache.delete(oldestKey);
              }
            }
            departmentCache.set(currRawId, {
              item: deptItem,
              expiresAtMs: nowMs() + departmentCacheTtlMs,
            });
          }
        }
      }
      if (
        !deptItem ||
        (!nonEmptyString(deptItem.name) &&
          !nonEmptyString(deptItem.open_department_id) &&
          !nonEmptyString(deptItem.department_id) &&
          !nonEmptyString(deptItem.parent_department_id))
      ) {
        break;
      }

      if (depth === 0) {
        departmentName = nonEmptyString(deptItem.name);
      }
      chainReversed.push(mapFeishuDeptId(currRawId));
      currRawId = nonEmptyString(deptItem.parent_department_id);
    }

    const dedupedAncestors: string[] = [ROOT_DEPT_ID];
    const seen = new Set<string>([ROOT_DEPT_ID]);
    if (chainReversed.length === 0) {
      if (!seen.has(primaryDeptId)) {
        dedupedAncestors.push(primaryDeptId);
      }
    } else {
      for (let i = chainReversed.length - 1; i >= 0; i -= 1) {
        const id = chainReversed[i]!;
        if (!seen.has(id)) {
          seen.add(id);
          dedupedAncestors.push(id);
        }
      }
    }

    return {
      departmentId: primaryDeptId,
      ...(departmentName !== undefined ? { departmentName } : {}),
      ancestorDeptIds: dedupedAncestors,
      deptRequestsMade,
    };
  }

  async function fetchContactPagesFaultTolerant<TItem>(
    buildPath: (pageToken?: string) => string,
    options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
  ): Promise<{ readonly ok: boolean; readonly items: readonly TItem[] }> {
    const collected: TItem[] = [];
    const seenTokens = new Set<string>();
    let pageToken: string | undefined;

    for (let page = 0; page < MAX_PAGINATION_PAGES; page += 1) {
      let token: string;
      try {
        token = await getTenantAccessToken();
      } catch {
        return { ok: false, items: collected };
      }
      const path = buildPath(pageToken);

      let response: Response;
      try {
        response = await feishuFetch(
          `${openApiBaseUrl}${path}`,
          {
            method: 'GET',
            headers: {
              authorization: `Bearer ${token}`,
            },
          },
          options?.timeoutMs ?? httpTimeoutMs,
          options?.signal,
        );
      } catch {
        return { ok: false, items: collected };
      }

      if (response.status === 401) {
        if (cachedTenantToken?.token === token) {
          cachedTenantToken = null;
        }
        return { ok: false, items: collected };
      }
      if (!response.ok) {
        return { ok: false, items: collected };
      }

      let raw: FeishuPagedApiResponse<TItem>;
      try {
        raw = (await response.json()) as FeishuPagedApiResponse<TItem>;
      } catch {
        return { ok: false, items: collected };
      }

      if (raw.code === 99991663 && cachedTenantToken?.token === token) {
        cachedTenantToken = null;
      }
      if (raw.code !== 0) {
        return { ok: false, items: collected };
      }

      const items = Array.isArray(raw.data?.items) ? raw.data.items : [];
      collected.push(...items);

      const hasMore = Boolean(raw.data?.has_more);
      const nextToken = nonEmptyString(raw.data?.page_token);
      if (!hasMore || !nextToken) {
        return { ok: true, items: collected };
      }
      if (seenTokens.has(nextToken)) {
        return { ok: true, items: collected };
      }
      seenTokens.add(nextToken);
      pageToken = nextToken;
    }

    return { ok: true, items: collected };
  }

  function lookupOrgTreeEntry(
    cache: CachedOrgTreeIndex,
    candidates: readonly unknown[],
  ): FeishuOrgMemberIndexEntry | undefined {
    for (const raw of candidates) {
      const id = nonEmptyString(raw);
      if (!id) {
        continue;
      }
      const hit = cache.byPrimaryId.get(id) ?? cache.byUnionId.get(id) ?? cache.byUserId.get(id);
      if (hit) {
        return hit;
      }
    }
    return undefined;
  }

  async function buildOrgTreeIndex(allowPartialCache: boolean): Promise<CachedOrgTreeIndex> {
    const buildGen = ++orgTreeBuildGeneration;
    let hadPartialFailure = false;

    interface DiscoveredDeptNode {
      readonly rawId: string;
      readonly deptId: string;
      readonly name: string;
      readonly depth: number;
      readonly l1DeptId?: string;
      readonly l1DeptName?: string;
      readonly l2DeptId?: string;
      readonly l2DeptName?: string;
      readonly departmentPath: readonly string[];
      readonly ancestorDeptIds: readonly string[];
    }

    const fetchChildrenOf = (parentId: string) =>
      fetchContactPagesFaultTolerant<FeishuDepartmentItem>((pageToken) => {
        const url = new URL(
          `${openApiBaseUrl}/open-apis/contact/v3/departments/${encodeURIComponent(parentId)}/children`,
        );
        url.searchParams.set('fetch_child', 'false');
        url.searchParams.set('department_id_type', 'open_department_id');
        url.searchParams.set('page_size', String(CONTACT_PAGE_SIZE));
        if (pageToken) {
          url.searchParams.set('page_token', pageToken);
        }
        return `${url.pathname}${url.search}`;
      });

    const rootResult = await fetchChildrenOf('0');
    if (!rootResult.ok) {
      if (rootResult.items.length === 0) {
        if (cachedOrgTreeIndex !== null) {
          return cachedOrgTreeIndex;
        }
        return {
          byPrimaryId: new Map(),
          byUnionId: new Map(),
          byUserId: new Map(),
          expiresAtMs: 0,
        };
      }
      hadPartialFailure = true;
    }

    const visitedDeptRawIds = new Set<string>(['0']);
    const allDiscoveredDepts: DiscoveredDeptNode[] = [];
    let currentLayer: DiscoveredDeptNode[] = [];

    const appendChildDept = (
      item: FeishuDepartmentItem,
      parentNode: DiscoveredDeptNode | null,
    ): DiscoveredDeptNode | null => {
      if (item.status?.is_deleted === true) {
        return null;
      }
      const rawId = nonEmptyString(item.open_department_id) ?? nonEmptyString(item.department_id);
      if (!rawId || rawId === '0' || visitedDeptRawIds.has(rawId)) {
        return null;
      }
      visitedDeptRawIds.add(rawId);

      const deptId = mapFeishuDeptId(rawId);
      const name = nonEmptyString(item.name) ?? deptId;
      const depth = parentNode ? parentNode.depth + 1 : 1;
      const l1DeptId = parentNode?.l1DeptId ?? deptId;
      const l1DeptName = parentNode?.l1DeptName ?? name;
      const l2DeptId = depth === 2 ? deptId : parentNode?.l2DeptId;
      const l2DeptName = depth === 2 ? name : parentNode?.l2DeptName;
      const departmentPath = parentNode ? [...parentNode.departmentPath, name] : [name];
      const ancestorDeptIds = parentNode
        ? [...parentNode.ancestorDeptIds, deptId]
        : [ROOT_DEPT_ID, deptId];

      const node: DiscoveredDeptNode = {
        rawId,
        deptId,
        name,
        depth,
        l1DeptId,
        l1DeptName,
        ...(l2DeptId !== undefined ? { l2DeptId } : {}),
        ...(l2DeptName !== undefined ? { l2DeptName } : {}),
        departmentPath,
        ancestorDeptIds,
      };
      allDiscoveredDepts.push(node);
      return node;
    };

    for (const item of rootResult.items) {
      const node = appendChildDept(item, null);
      if (node) {
        currentLayer.push(node);
      }
    }

    for (let depth = 1; depth < MAX_DEPT_CHAIN_DEPTH && currentLayer.length > 0; depth += 1) {
      const nextLayer: DiscoveredDeptNode[] = [];
      await runWithConcurrency(currentLayer, orgTreeConcurrency, async (parentNode) => {
        const res = await fetchChildrenOf(parentNode.rawId);
        if (!res.ok) {
          hadPartialFailure = true;
          if (res.items.length === 0) {
            return;
          }
        }
        for (const item of res.items) {
          const child = appendChildDept(item, parentNode);
          if (child) {
            nextLayer.push(child);
          }
        }
      });
      currentLayer = nextLayer;
    }

    const byPrimaryId = new Map<string, FeishuOrgMemberIndexEntry>();
    const byUnionId = new Map<string, FeishuOrgMemberIndexEntry>();
    const byUserId = new Map<string, FeishuOrgMemberIndexEntry>();
    let successfulMemberDepts = 0;

    const rootDeptNode: DiscoveredDeptNode = {
      rawId: '0',
      deptId: ROOT_DEPT_ID,
      name: ROOT_DEPT_NAME,
      depth: 0,
      departmentPath: [],
      ancestorDeptIds: [ROOT_DEPT_ID],
    };
    const memberFetchDepts: readonly DiscoveredDeptNode[] = [rootDeptNode, ...allDiscoveredDepts];

    await runWithConcurrency(memberFetchDepts, orgTreeConcurrency, async (deptNode) => {
      const membersResult = await fetchContactPagesFaultTolerant<FeishuContactUserItem>(
        (pageToken) => {
          const url = new URL(`${openApiBaseUrl}/open-apis/contact/v3/users/find_by_department`);
          url.searchParams.set('department_id', deptNode.rawId);
          url.searchParams.set('department_id_type', 'open_department_id');
          url.searchParams.set('user_id_type', userIdType);
          url.searchParams.set('page_size', String(CONTACT_PAGE_SIZE));
          if (pageToken) {
            url.searchParams.set('page_token', pageToken);
          }
          return `${url.pathname}${url.search}`;
        },
      );
      if (!membersResult.ok) {
        hadPartialFailure = true;
        if (membersResult.items.length === 0) {
          return;
        }
      }
      successfulMemberDepts += 1;

      for (const item of membersResult.items) {
        const openId = nonEmptyString(item.open_id);
        const unionId = nonEmptyString(item.union_id);
        const userId = nonEmptyString(item.user_id);
        const fallbackPrimary = openId ?? unionId ?? userId;
        if (!fallbackPrimary) {
          continue;
        }

        const name = nonEmptyString(item.name) ?? nonEmptyString(item.en_name);
        const enName = nonEmptyString(item.en_name);
        const email = selectFeishuEmail(item);
        const mobile = nonEmptyString(item.mobile);
        const jobTitle = nonEmptyString(item.job_title);
        const avatarUrl = selectContactAvatarUrl(item.avatar);
        const memberStatus: 'active' | 'inactive' = isOrgTreeMemberInactive(item.status)
          ? 'inactive'
          : 'active';
        const rawItemDeptIds = Array.isArray(item.department_ids)
          ? item.department_ids
              .map((id) => nonEmptyString(id))
              .filter((id): id is string => id !== undefined && id !== '0')
              .map((id) => mapFeishuDeptId(id))
          : [];
        const candidateDeptIdsSet = new Set<string>([deptNode.deptId, ...rawItemDeptIds]);
        if (candidateDeptIdsSet.size > 1) {
          candidateDeptIdsSet.delete(ROOT_DEPT_ID);
        }
        const candidateDeptIds =
          candidateDeptIdsSet.size > 0 ? Array.from(candidateDeptIdsSet) : [ROOT_DEPT_ID];

        const existing =
          (openId ? byPrimaryId.get(openId) : undefined) ??
          (unionId ? byUnionId.get(unionId) ?? byPrimaryId.get(unionId) : undefined) ??
          (userId ? byUserId.get(userId) ?? byPrimaryId.get(userId) : undefined);

        const candidate: FeishuOrgMemberIndexEntry = {
          ...(openId ? { openId } : {}),
          ...(unionId ? { unionId } : {}),
          ...(userId ? { userId } : {}),
          ...(name ? { name } : {}),
          ...(enName ? { enName } : {}),
          ...(email ? { email } : {}),
          ...(mobile ? { mobile } : {}),
          ...(jobTitle ? { jobTitle } : {}),
          ...(avatarUrl ? { avatarUrl } : {}),
          status: memberStatus,
          primaryDeptId: deptNode.deptId,
          primaryDeptRawId: deptNode.rawId,
          deptIds: candidateDeptIds,
          ...(deptNode.l1DeptId ? { primaryL1DeptId: deptNode.l1DeptId } : {}),
          ...(deptNode.l1DeptName ? { primaryL1DeptName: deptNode.l1DeptName } : {}),
          ...(deptNode.l2DeptId ? { primaryL2DeptId: deptNode.l2DeptId } : {}),
          ...(deptNode.l2DeptName ? { primaryL2DeptName: deptNode.l2DeptName } : {}),
          departmentPath: deptNode.departmentPath,
          ancestorDeptIds: deptNode.ancestorDeptIds,
        };

        let merged: FeishuOrgMemberIndexEntry;
        if (!existing) {
          merged = candidate;
        } else {
          const depthDiff = candidate.departmentPath.length - existing.departmentPath.length;
          const preferCandidateDept =
            depthDiff > 0 ||
            (depthDiff === 0 && candidate.primaryDeptRawId < existing.primaryDeptRawId);
          const deptBase = preferCandidateDept ? candidate : existing;
          const mergedOpenId = preferCandidateDept
            ? candidate.openId ?? existing.openId
            : existing.openId ?? candidate.openId;
          const mergedUnionId = preferCandidateDept
            ? candidate.unionId ?? existing.unionId
            : existing.unionId ?? candidate.unionId;
          const mergedUserId = preferCandidateDept
            ? candidate.userId ?? existing.userId
            : existing.userId ?? candidate.userId;
          const mergedName = preferCandidateDept
            ? candidate.name ?? existing.name
            : existing.name ?? candidate.name;
          const mergedEnName = preferCandidateDept
            ? candidate.enName ?? existing.enName
            : existing.enName ?? candidate.enName;
          const mergedEmail = preferCandidateDept
            ? candidate.email ?? existing.email
            : existing.email ?? candidate.email;
          const mergedMobile = preferCandidateDept
            ? candidate.mobile ?? existing.mobile
            : existing.mobile ?? candidate.mobile;
          const mergedJobTitle = preferCandidateDept
            ? candidate.jobTitle ?? existing.jobTitle
            : existing.jobTitle ?? candidate.jobTitle;
          const mergedAvatar = preferCandidateDept
            ? candidate.avatarUrl ?? existing.avatarUrl
            : existing.avatarUrl ?? candidate.avatarUrl;
          const mergedStatus: 'active' | 'inactive' =
            existing.status === 'inactive' || candidate.status === 'inactive'
              ? 'inactive'
              : 'active';
          const accumulatedDeptSet = new Set<string>([
            deptBase.primaryDeptId,
            ...existing.deptIds,
            ...candidate.deptIds,
          ]);
          if (accumulatedDeptSet.size > 1) {
            accumulatedDeptSet.delete(ROOT_DEPT_ID);
          }
          const mergedDeptIds =
            accumulatedDeptSet.size > 0 ? Array.from(accumulatedDeptSet) : [deptBase.primaryDeptId];

          merged = {
            ...(mergedOpenId ? { openId: mergedOpenId } : {}),
            ...(mergedUnionId ? { unionId: mergedUnionId } : {}),
            ...(mergedUserId ? { userId: mergedUserId } : {}),
            ...(mergedName ? { name: mergedName } : {}),
            ...(mergedEnName ? { enName: mergedEnName } : {}),
            ...(mergedEmail ? { email: mergedEmail } : {}),
            ...(mergedMobile ? { mobile: mergedMobile } : {}),
            ...(mergedJobTitle ? { jobTitle: mergedJobTitle } : {}),
            ...(mergedAvatar ? { avatarUrl: mergedAvatar } : {}),
            status: mergedStatus,
            primaryDeptId: deptBase.primaryDeptId,
            primaryDeptRawId: deptBase.primaryDeptRawId,
            deptIds: mergedDeptIds,
            ...(deptBase.primaryL1DeptId ? { primaryL1DeptId: deptBase.primaryL1DeptId } : {}),
            ...(deptBase.primaryL1DeptName ? { primaryL1DeptName: deptBase.primaryL1DeptName } : {}),
            ...(deptBase.primaryL2DeptId ? { primaryL2DeptId: deptBase.primaryL2DeptId } : {}),
            ...(deptBase.primaryL2DeptName ? { primaryL2DeptName: deptBase.primaryL2DeptName } : {}),
            departmentPath: deptBase.departmentPath,
            ancestorDeptIds: deptBase.ancestorDeptIds,
          };

          const oldPrimary = existing.openId ?? existing.unionId ?? existing.userId;
          const nextPrimary = merged.openId ?? merged.unionId ?? merged.userId;
          if (oldPrimary && nextPrimary && oldPrimary !== nextPrimary) {
            byPrimaryId.delete(oldPrimary);
          }
        }

        const primaryKey = merged.openId ?? merged.unionId ?? merged.userId;
        if (primaryKey) {
          byPrimaryId.set(primaryKey, merged);
        }
        if (merged.unionId) {
          byUnionId.set(merged.unionId, merged);
        }
        if (merged.userId) {
          byUserId.set(merged.userId, merged);
        }
      }
    });

    if (allDiscoveredDepts.length > 0 && successfulMemberDepts === 0 && byPrimaryId.size === 0) {
      if (cachedOrgTreeIndex !== null) {
        return cachedOrgTreeIndex;
      }
      return {
        byPrimaryId: new Map(),
        byUnionId: new Map(),
        byUserId: new Map(),
        expiresAtMs: 0,
      };
    }

    const built: CachedOrgTreeIndex = {
      byPrimaryId,
      byUnionId,
      byUserId,
      expiresAtMs: orgTreeCacheTtlMs > 0 ? nowMs() + orgTreeCacheTtlMs : 0,
    };
    if (
      orgTreeCacheTtlMs > 0 &&
      buildGen === orgTreeBuildGeneration &&
      (allowPartialCache || !hadPartialFailure)
    ) {
      cachedOrgTreeIndex = built;
    }
    return built;
  }

  async function getOrBuildOrgTreeIndex(options?: {
    readonly forceRefresh?: boolean;
    readonly background?: boolean;
  }): Promise<CachedOrgTreeIndex> {
    const forceRefresh = Boolean(options?.forceRefresh);
    if (
      !forceRefresh &&
      orgTreeCacheTtlMs > 0 &&
      cachedOrgTreeIndex !== null &&
      nowMs() < cachedOrgTreeIndex.expiresAtMs
    ) {
      return cachedOrgTreeIndex;
    }
    if (!forceRefresh && inFlightOrgTreeIndex) {
      return inFlightOrgTreeIndex;
    }

    const promise = buildOrgTreeIndex(!options?.background).finally(() => {
      if (inFlightOrgTreeIndex === promise) {
        inFlightOrgTreeIndex = null;
      }
    });
    inFlightOrgTreeIndex = promise;
    return promise;
  }

  async function getOrgTreeMemberIndex(options?: {
    readonly forceRefresh?: boolean;
  }): Promise<ReadonlyMap<string, FeishuOrgMemberIndexEntry>> {
    const cache = await getOrBuildOrgTreeIndex({ forceRefresh: options?.forceRefresh });
    return cache.byPrimaryId;
  }

  async function fetchContactPages<TItem>(buildPath: (pageToken?: string) => string): Promise<readonly TItem[]> {
    const collected: TItem[] = [];
    const seenTokens = new Set<string>();
    let pageToken: string | undefined;

    for (let page = 0; page < MAX_PAGINATION_PAGES; page += 1) {
      const token = await getTenantAccessToken();
      const path = buildPath(pageToken);

      let response: Response;
      try {
        response = await feishuFetch(
          `${openApiBaseUrl}${path}`,
          {
            method: 'GET',
            headers: {
              authorization: `Bearer ${token}`,
            },
          },
          httpTimeoutMs,
        );
      } catch {
        throw new Error('Feishu Contact v3 API request failed');
      }

      if (!response.ok) {
        if (response.status === 401) {
          cachedTenantToken = null;
        }
        throw new Error(`Feishu Contact v3 API failed with HTTP ${response.status}`);
      }

      let raw: FeishuPagedApiResponse<TItem>;
      try {
        raw = (await response.json()) as FeishuPagedApiResponse<TItem>;
      } catch {
        throw new Error('Feishu Contact v3 API returned malformed JSON');
      }

      if (raw.code !== 0) {
        throw new Error(
          `Feishu Contact v3 API returned error code ${typeof raw.code === 'number' ? raw.code : 'unknown'}`,
        );
      }

      const items = Array.isArray(raw.data?.items) ? raw.data.items : [];
      collected.push(...items);

      const hasMore = Boolean(raw.data?.has_more);
      const nextToken = nonEmptyString(raw.data?.page_token);
      if (!hasMore || !nextToken) {
        return collected;
      }
      if (seenTokens.has(nextToken)) {
        throw new Error('Feishu Contact v3 pagination repeated page_token');
      }
      seenTokens.add(nextToken);
      pageToken = nextToken;
    }

    throw new Error('Feishu Contact v3 pagination exceeded maximum page limit');
  }

  async function executeSyncDepartments(): Promise<readonly OrgDepartmentNode[]> {
    interface RawDepartmentWithFallbackParent {
      readonly item: FeishuDepartmentItem;
      readonly fallbackParentExtId?: string;
    }

    const rawEntries: RawDepartmentWithFallbackParent[] = [];

    if (deptSyncStrategy === 'children_bfs') {
      const queue: string[] = ['0'];
      const visitedExternalIds = new Set<string>(['0']);
      while (queue.length > 0) {
        const currentParentExtId = queue.shift()!;
        const children = await fetchContactPages<FeishuDepartmentItem>((pageToken) => {
          const url = new URL(
            `${openApiBaseUrl}/open-apis/contact/v3/departments/${encodeURIComponent(currentParentExtId)}/children`,
          );
          url.searchParams.set('fetch_child', 'false');
          url.searchParams.set('department_id_type', 'open_department_id');
          url.searchParams.set('page_size', String(CONTACT_PAGE_SIZE));
          if (pageToken) {
            url.searchParams.set('page_token', pageToken);
          }
          return `${url.pathname}${url.search}`;
        });
        for (const item of children) {
          rawEntries.push({ item, fallbackParentExtId: currentParentExtId });
          const childExtId = nonEmptyString(item.open_department_id) ?? nonEmptyString(item.department_id);
          if (childExtId && !visitedExternalIds.has(childExtId)) {
            visitedExternalIds.add(childExtId);
            queue.push(childExtId);
          }
        }
      }
    } else {
      const allDepts = await fetchContactPages<FeishuDepartmentItem>((pageToken) => {
        const url = new URL(`${openApiBaseUrl}/open-apis/contact/v3/departments`);
        url.searchParams.set('parent_department_id', '0');
        url.searchParams.set('fetch_child', 'true');
        url.searchParams.set('department_id_type', 'open_department_id');
        url.searchParams.set('page_size', String(CONTACT_PAGE_SIZE));
        if (pageToken) {
          url.searchParams.set('page_token', pageToken);
        }
        return `${url.pathname}${url.search}`;
      });
      for (const item of allDepts) {
        rawEntries.push({ item });
      }
    }

    interface DraftDepartment {
      readonly deptId: string;
      readonly parentDeptId: string | null;
      readonly name: string;
      readonly externalId: string;
      readonly departmentId?: string;
      readonly isDeleted: boolean;
    }

    const deptMap = new Map<string, DraftDepartment>();

    for (const { item, fallbackParentExtId } of rawEntries) {
      const rawId = nonEmptyString(item.open_department_id) ?? nonEmptyString(item.department_id);
      if (!rawId) {
        continue;
      }
      const deptId = mapFeishuDeptId(rawId);
      const isRoot = deptId === ROOT_DEPT_ID;
      const rawParent = nonEmptyString(item.parent_department_id) ?? fallbackParentExtId;
      const parentDeptId = isRoot ? null : mapFeishuDeptId(rawParent);
      const name = nonEmptyString(item.name) ?? (isRoot ? ROOT_DEPT_NAME : deptId);
      const tenantDepartmentId = nonEmptyString(item.department_id);
      if (!deptMap.has(deptId)) {
        deptMap.set(deptId, {
          deptId,
          parentDeptId,
          name,
          externalId: rawId,
          ...(tenantDepartmentId !== undefined ? { departmentId: tenantDepartmentId } : {}),
          isDeleted: Boolean(item.status?.is_deleted),
        });
      }
    }

    if (!deptMap.has(ROOT_DEPT_ID)) {
      deptMap.set(ROOT_DEPT_ID, {
        deptId: ROOT_DEPT_ID,
        parentDeptId: null,
        name: ROOT_DEPT_NAME,
        externalId: '0',
        isDeleted: false,
      });
    }

    const out: OrgDepartmentNode[] = [];
    for (const draft of deptMap.values()) {
      out.push({
        deptId: draft.deptId,
        parentDeptId: draft.parentDeptId,
        name: draft.name,
        ancestorDeptIds: computeAcyclicAncestorDeptIds(draft.deptId, deptMap),
        externalId: draft.externalId,
        ...(draft.departmentId !== undefined ? { departmentId: draft.departmentId } : {}),
        isDeleted: draft.isDeleted,
      });
    }
    return out;
  }

  function syncDepartments(): Promise<readonly OrgDepartmentNode[]> {
    if (inFlightSyncDepartments) {
      return inFlightSyncDepartments;
    }
    const promise = executeSyncDepartments().finally(() => {
      if (inFlightSyncDepartments === promise) {
        inFlightSyncDepartments = null;
      }
    });
    inFlightSyncDepartments = promise;
    return promise;
  }

  function mapContactUserToOrgNode(
    item: FeishuContactUserItem,
    fallbackDeptExtId?: string,
  ): OrgUserNode {
    const subjectId = selectFeishuSubjectId(item, userIdType);
    if (!subjectId) {
      throw new Error('Feishu Contact v3 user record missing subject identifier');
    }

    const displayName = nonEmptyString(item.name) ?? nonEmptyString(item.en_name) ?? subjectId;
    const explicitDeptIds = Array.isArray(item.department_ids)
      ? item.department_ids
          .map((id) => nonEmptyString(id))
          .filter((id): id is string => id !== undefined && id !== '0')
      : [];
    const effectiveRawDeptIds =
      explicitDeptIds.length > 0
        ? explicitDeptIds
        : fallbackDeptExtId && fallbackDeptExtId !== '0'
          ? [fallbackDeptExtId]
          : item.department_ids;
    const deptIds = normalizeFeishuDeptIds(effectiveRawDeptIds);
    const primaryDeptId = deptIds[0] ?? ROOT_DEPT_ID;
    const status: 'active' | 'inactive' = isFeishuUserInactive(item.status) ? 'inactive' : 'active';
    const roles: readonly PlatformRole[] = resolveRolesForUser(
      [subjectId, item.union_id, item.open_id, item.user_id],
      [item.email, item.enterprise_email],
    );
    const employeeNo = nonEmptyString(item.employee_no);
    const jobTitle = nonEmptyString(item.job_title);
    const mobile = nonEmptyString(item.mobile);
    const enName = nonEmptyString(item.en_name);
    const email = selectFeishuEmail(item);
    const avatarUrl = selectContactAvatarUrl(item.avatar);
    const openId = nonEmptyString(item.open_id);
    const unionId = nonEmptyString(item.union_id);
    const feishuUserId = nonEmptyString(item.user_id);
    const externalIdentities = extractExternalIdentities({
      userId: `feishu:${subjectId}`,
      externalProvider: 'feishu',
      externalSubjectId: subjectId,
      openId,
      unionId,
      attributes: feishuUserId ? { feishuUserId } : undefined,
    });

    return {
      userId: `feishu:${subjectId}`,
      displayName,
      primaryDeptId,
      status,
      externalProvider: 'feishu',
      externalSubjectId: subjectId,
      ...(externalIdentities ? { externalIdentities } : {}),
      attributes: {
        deptIds,
        roles,
        isSynthetic: syntheticStubMode,
        ...(openId ? { openId } : {}),
        ...(unionId ? { unionId } : {}),
        ...(feishuUserId ? { feishuUserId } : {}),
        ...(employeeNo ? { employeeNo } : {}),
        ...(enName ? { enName } : {}),
        ...(jobTitle ? { jobTitle } : {}),
        ...(mobile ? { mobile } : {}),
        ...(email ? { email } : {}),
        ...(avatarUrl ? { avatarUrl } : {}),
      },
    };
  }

  async function syncUsers(): Promise<readonly OrgUserNode[]> {
    if (userSyncStrategy === 'find_by_department') {
      const departments = await syncDepartments();
      const deptDepthById = new Map<string, number>();
      const deptExternalIds: string[] = ['0'];
      const seenDeptExtIds = new Set<string>(['0']);
      for (const dept of departments) {
        deptDepthById.set(dept.deptId, dept.ancestorDeptIds.length);
        if (dept.isDeleted) {
          continue;
        }
        const extId = nonEmptyString(dept.externalId);
        if (extId && !seenDeptExtIds.has(extId)) {
          seenDeptExtIds.add(extId);
          deptExternalIds.push(extId);
        }
      }

      const resolveDeptDepth = (deptId: string): number =>
        deptDepthById.get(deptId) ?? (deptId === ROOT_DEPT_ID ? 1 : 2);

      const pickDeepestPrimaryDeptId = (deptIds: readonly string[]): string => {
        const nonRoot = deptIds.filter((id) => id !== ROOT_DEPT_ID);
        if (nonRoot.length === 0) {
          return ROOT_DEPT_ID;
        }
        let best = nonRoot[0]!;
        let bestDepth = resolveDeptDepth(best);
        for (let i = 1; i < nonRoot.length; i += 1) {
          const cand = nonRoot[i]!;
          const candDepth = resolveDeptDepth(cand);
          if (candDepth > bestDepth || (candDepth === bestDepth && cand < best)) {
            best = cand;
            bestDepth = candDepth;
          }
        }
        return best;
      };

      interface AccumulatedFeishuUser {
        openId?: string;
        unionId?: string;
        userId?: string;
        canonicalSubjectId: string;
        rawName?: string;
        enName?: string;
        employeeNo?: string;
        jobTitle?: string;
        mobile?: string;
        email?: string;
        personalEmail?: string;
        enterpriseEmail?: string;
        avatarUrl?: string;
        status: 'active' | 'inactive';
        readonly deptIdsSet: Set<string>;
      }

      const accumulators = new Set<AccumulatedFeishuUser>();
      const byOpenId = new Map<string, AccumulatedFeishuUser>();
      const byUnionId = new Map<string, AccumulatedFeishuUser>();
      const byUserId = new Map<string, AccumulatedFeishuUser>();
      const bySubjectId = new Map<string, AccumulatedFeishuUser>();

      const indexAccumulator = (acc: AccumulatedFeishuUser): void => {
        bySubjectId.set(acc.canonicalSubjectId, acc);
        if (acc.openId) {
          byOpenId.set(acc.openId, acc);
        }
        if (acc.unionId) {
          byUnionId.set(acc.unionId, acc);
        }
        if (acc.userId) {
          byUserId.set(acc.userId, acc);
        }
      };

      for (const extDeptId of deptExternalIds) {
        const items = await fetchContactPages<FeishuContactUserItem>((pageToken) => {
          const url = new URL(`${openApiBaseUrl}/open-apis/contact/v3/users/find_by_department`);
          url.searchParams.set('department_id', extDeptId);
          url.searchParams.set('user_id_type', userIdType);
          url.searchParams.set('department_id_type', 'open_department_id');
          url.searchParams.set('page_size', String(CONTACT_PAGE_SIZE));
          if (pageToken) {
            url.searchParams.set('page_token', pageToken);
          }
          return `${url.pathname}${url.search}`;
        });
        for (const item of items) {
          const subjectId = selectFeishuSubjectId(item, userIdType);
          if (!subjectId) {
            throw new Error('Feishu Contact v3 user record missing subject identifier');
          }
          const openId = nonEmptyString(item.open_id);
          const unionId = nonEmptyString(item.union_id);
          const rawUserId = nonEmptyString(item.user_id);

          const existing =
            bySubjectId.get(subjectId) ??
            (openId ? byOpenId.get(openId) : undefined) ??
            (unionId ? byUnionId.get(unionId) : undefined) ??
            (rawUserId ? byUserId.get(rawUserId) : undefined);

          const rawName = nonEmptyString(item.name);
          const enName = nonEmptyString(item.en_name);
          const employeeNo = nonEmptyString(item.employee_no);
          const jobTitle = nonEmptyString(item.job_title);
          const mobile = nonEmptyString(item.mobile);
          const personalEmail = nonEmptyString(item.email);
          const enterpriseEmail = nonEmptyString(item.enterprise_email);
          const email = personalEmail ?? enterpriseEmail;
          const avatarUrl = selectContactAvatarUrl(item.avatar);
          const hitInactive = isFeishuUserInactive(item.status);

          const hitDeptIds: string[] = [];
          if (Array.isArray(item.department_ids)) {
            for (const rawDeptId of item.department_ids) {
              const trimmed = nonEmptyString(rawDeptId);
              if (trimmed) {
                hitDeptIds.push(mapFeishuDeptId(trimmed));
              }
            }
          }
          hitDeptIds.push(mapFeishuDeptId(extDeptId));

          if (!existing) {
            const acc: AccumulatedFeishuUser = {
              ...(openId ? { openId } : {}),
              ...(unionId ? { unionId } : {}),
              ...(rawUserId ? { userId: rawUserId } : {}),
              canonicalSubjectId: subjectId,
              ...(rawName ? { rawName } : {}),
              ...(enName ? { enName } : {}),
              ...(employeeNo ? { employeeNo } : {}),
              ...(jobTitle ? { jobTitle } : {}),
              ...(mobile ? { mobile } : {}),
              ...(email ? { email } : {}),
              ...(personalEmail ? { personalEmail } : {}),
              ...(enterpriseEmail ? { enterpriseEmail } : {}),
              ...(avatarUrl ? { avatarUrl } : {}),
              status: hitInactive ? 'inactive' : 'active',
              deptIdsSet: new Set(hitDeptIds),
            };
            accumulators.add(acc);
            indexAccumulator(acc);
          } else {
            if (!existing.openId && openId) {
              existing.openId = openId;
            }
            if (!existing.unionId && unionId) {
              existing.unionId = unionId;
            }
            if (!existing.userId && rawUserId) {
              existing.userId = rawUserId;
            }
            const nextCanonical = selectFeishuSubjectId(
              { open_id: existing.openId, union_id: existing.unionId, user_id: existing.userId },
              userIdType,
            );
            if (nextCanonical) {
              existing.canonicalSubjectId = nextCanonical;
            }
            if (!existing.rawName && rawName) {
              existing.rawName = rawName;
            }
            if (!existing.enName && enName) {
              existing.enName = enName;
            }
            if (!existing.employeeNo && employeeNo) {
              existing.employeeNo = employeeNo;
            }
            if (!existing.jobTitle && jobTitle) {
              existing.jobTitle = jobTitle;
            }
            if (!existing.mobile && mobile) {
              existing.mobile = mobile;
            }
            if (!existing.personalEmail && personalEmail) {
              existing.personalEmail = personalEmail;
            }
            if (!existing.enterpriseEmail && enterpriseEmail) {
              existing.enterpriseEmail = enterpriseEmail;
            }
            existing.email = existing.personalEmail ?? existing.enterpriseEmail ?? existing.email;
            if (!existing.avatarUrl && avatarUrl) {
              existing.avatarUrl = avatarUrl;
            }
            if (hitInactive) {
              existing.status = 'inactive';
            }
            for (const deptId of hitDeptIds) {
              existing.deptIdsSet.add(deptId);
            }
            indexAccumulator(existing);
          }
        }
      }

      const out: OrgUserNode[] = [];
      for (const acc of accumulators) {
        const rawDepts = Array.from(acc.deptIdsSet);
        const nonRootDepts = rawDepts.filter((id) => id !== ROOT_DEPT_ID);
        const primaryDeptId = pickDeepestPrimaryDeptId(rawDepts);
        const orderedDeptIds =
          nonRootDepts.length > 0
            ? [primaryDeptId, ...nonRootDepts.filter((id) => id !== primaryDeptId)]
            : [ROOT_DEPT_ID];
        const displayName = acc.rawName ?? acc.enName ?? acc.canonicalSubjectId;
        const roles: readonly PlatformRole[] = resolveRolesForUser(
          [acc.canonicalSubjectId, acc.unionId, acc.openId, acc.userId],
          [acc.personalEmail, acc.enterpriseEmail, acc.email],
        );
        const externalIdentities = extractExternalIdentities({
          userId: `feishu:${acc.canonicalSubjectId}`,
          externalProvider: 'feishu',
          externalSubjectId: acc.canonicalSubjectId,
          openId: acc.openId,
          unionId: acc.unionId,
          attributes: acc.userId ? { feishuUserId: acc.userId } : undefined,
        });
        out.push({
          userId: `feishu:${acc.canonicalSubjectId}`,
          displayName,
          primaryDeptId,
          status: acc.status,
          externalProvider: 'feishu',
          externalSubjectId: acc.canonicalSubjectId,
          ...(externalIdentities ? { externalIdentities } : {}),
          attributes: {
            deptIds: orderedDeptIds,
            roles,
            isSynthetic: syntheticStubMode,
            ...(acc.openId ? { openId: acc.openId } : {}),
            ...(acc.unionId ? { unionId: acc.unionId } : {}),
            ...(acc.userId ? { feishuUserId: acc.userId } : {}),
            ...(acc.employeeNo ? { employeeNo: acc.employeeNo } : {}),
            ...(acc.enName ? { enName: acc.enName } : {}),
            ...(acc.jobTitle ? { jobTitle: acc.jobTitle } : {}),
            ...(acc.mobile ? { mobile: acc.mobile } : {}),
            ...(acc.email ? { email: acc.email } : {}),
            ...(acc.avatarUrl ? { avatarUrl: acc.avatarUrl } : {}),
          },
        });
      }
      return out;
    }

    const items = await fetchContactPages<FeishuContactUserItem>((pageToken) => {
      const url = new URL(`${openApiBaseUrl}/open-apis/contact/v3/users`);
      url.searchParams.set('user_id_type', userIdType);
      url.searchParams.set('department_id_type', 'open_department_id');
      url.searchParams.set('page_size', String(CONTACT_PAGE_SIZE));
      if (pageToken) {
        url.searchParams.set('page_token', pageToken);
      }
      return `${url.pathname}${url.search}`;
    });

    const bySubjectId = new Map<string, OrgUserNode>();
    for (const item of items) {
      const node = mapContactUserToOrgNode(item);
      if (!bySubjectId.has(node.externalSubjectId)) {
        bySubjectId.set(node.externalSubjectId, node);
      }
    }
    return Array.from(bySubjectId.values());
  }

  async function verifyUserActive(externalSubjectId: string): Promise<boolean> {
    const trimmedSubject = nonEmptyString(externalSubjectId);
    if (!trimmedSubject) {
      return false;
    }

    const token = await getTenantAccessToken();
    const verifyUserIdType = resolveVerifyUserIdType(trimmedSubject, userIdType);
    const url = new URL(
      `${openApiBaseUrl}/open-apis/contact/v3/users/${encodeURIComponent(trimmedSubject)}`,
    );
    url.searchParams.set('user_id_type', verifyUserIdType);

    let response: Response;
    try {
      response = await feishuFetch(
        url.toString(),
        {
          method: 'GET',
          headers: {
            authorization: `Bearer ${token}`,
          },
        },
        httpTimeoutMs,
      );
    } catch {
      throw new Error('Feishu verifyUserActive request failed');
    }

    if (response.status === 401) {
      cachedTenantToken = null;
      throw new Error('Feishu verifyUserActive failed with HTTP 401');
    }
    if (response.status === 404) {
      return false;
    }
    if (response.status >= 500) {
      throw new Error(`Feishu verifyUserActive failed with HTTP ${response.status}`);
    }

    let raw: FeishuSingleUserApiResponse;
    try {
      raw = (await response.json()) as FeishuSingleUserApiResponse;
    } catch {
      throw new Error(`Feishu verifyUserActive returned malformed JSON (HTTP ${response.status})`);
    }

    if (typeof raw.code === 'number' && FEISHU_USER_NOT_FOUND_CODES.has(raw.code)) {
      return false;
    }

    if (!response.ok) {
      throw new Error(`Feishu verifyUserActive failed with HTTP ${response.status}`);
    }

    if (raw.code !== 0) {
      throw new Error(
        `Feishu verifyUserActive returned unexpected code ${typeof raw.code === 'number' ? raw.code : 'unknown'}`,
      );
    }

    const userItem = raw.data?.user ?? raw.data;
    if (!userItem) {
      return false;
    }
    return !isFeishuUserInactive(userItem.status);
  }

  function normalizeOrgEvent(rawEvent: unknown): OrgChangeEvent {
    if (!isPlainRecord(rawEvent)) {
      throw new Error('Malformed Feishu org event: expected object envelope');
    }

    const header = rawEvent.header;
    const eventBody = rawEvent.event;
    if (!isPlainRecord(header) || !isPlainRecord(eventBody)) {
      throw new Error('Malformed Feishu org event: missing header or event payload');
    }

    const eventId = nonEmptyString(header.event_id);
    if (!eventId) {
      throw new Error('Malformed Feishu org event: missing header.event_id');
    }

    const rawEventType = nonEmptyString(header.event_type);
    const eventType = rawEventType ? FEISHU_ORG_EVENT_TYPE_MAP[rawEventType] : undefined;
    if (!eventType) {
      throw new Error(`Unsupported Feishu org event type: ${String(header.event_type ?? '')}`);
    }

    const eventTs = parseFeishuEventCreateTimeMs(header.create_time);
    const obj = eventBody.object;
    if (!isPlainRecord(obj)) {
      throw new Error('Malformed Feishu org event: missing event.object');
    }
    const oldObj = isPlainRecord(eventBody.old_object) ? eventBody.old_object : undefined;

    if (
      eventType === 'department.created' ||
      eventType === 'department.updated' ||
      eventType === 'department.deleted'
    ) {
      const rawDeptId =
        nonEmptyString(obj.open_department_id) ??
        nonEmptyString(obj.department_id) ??
        nonEmptyString(oldObj?.open_department_id) ??
        nonEmptyString(oldObj?.department_id);
      if (!rawDeptId) {
        throw new Error('Malformed Feishu department event: missing department identifier');
      }

      const deptId = mapFeishuDeptId(rawDeptId);
      const rawParent =
        nonEmptyString(obj.parent_department_id) ?? nonEmptyString(oldObj?.parent_department_id);
      const parentDeptId =
        deptId === ROOT_DEPT_ID ? null : mapFeishuDeptId(rawParent);
      const name =
        nonEmptyString(obj.name) ??
        nonEmptyString(oldObj?.name) ??
        (deptId === ROOT_DEPT_ID ? ROOT_DEPT_NAME : deptId);
      const objStatus = isPlainRecord(obj.status) ? (obj.status as FeishuDepartmentStatus) : undefined;
      const isDeleted = eventType === 'department.deleted' || Boolean(objStatus?.is_deleted);
      const tenantDepartmentId =
        nonEmptyString(obj.department_id) ?? nonEmptyString(oldObj?.department_id);

      const department: OrgDepartmentDelta = {
        deptId,
        externalId: rawDeptId,
        ...(tenantDepartmentId !== undefined ? { departmentId: tenantDepartmentId } : {}),
        parentDeptId,
        ...(rawParent !== undefined ? { parentExternalId: rawParent } : {}),
        name,
        isDeleted,
      };

      return {
        eventId,
        eventType,
        eventTs,
        providerId: 'feishu',
        isSynthetic: syntheticStubMode,
        department,
      };
    }

    const subjectId =
      selectFeishuSubjectId(obj, userIdType) ?? selectFeishuSubjectId(oldObj, userIdType);
    if (!subjectId) {
      throw new Error('Malformed Feishu user event: missing subject identifier');
    }

    const displayName =
      nonEmptyString(obj.name) ??
      nonEmptyString(obj.en_name) ??
      nonEmptyString(oldObj?.name) ??
      nonEmptyString(oldObj?.en_name) ??
      subjectId;

    const rawDeptArray = Array.isArray(obj.department_ids)
      ? obj.department_ids
      : Array.isArray(oldObj?.department_ids)
        ? oldObj.department_ids
        : undefined;
    const deptIds = normalizeFeishuDeptIds(rawDeptArray);
    const primaryDeptId = deptIds[0] ?? ROOT_DEPT_ID;
    const primaryDeptExternalId = Array.isArray(rawDeptArray)
      ? nonEmptyString(rawDeptArray[0])
      : undefined;

    const userStatus = isPlainRecord(obj.status) ? (obj.status as FeishuUserStatus) : undefined;
    const status: 'active' | 'inactive' =
      eventType === 'user.deleted' || isFeishuUserInactive(userStatus) ? 'inactive' : 'active';
    const roles: readonly PlatformRole[] = resolveRolesForUser(
      [
        subjectId,
        obj.union_id,
        obj.open_id,
        obj.user_id,
        oldObj?.union_id,
        oldObj?.open_id,
        oldObj?.user_id,
      ],
      [
        obj.email,
        obj.enterprise_email,
        ...(eventType === 'user.deleted' ? [oldObj?.email, oldObj?.enterprise_email] : []),
      ],
    );
    const employeeNo = nonEmptyString(obj.employee_no);
    const enName =
      nonEmptyString(obj.en_name) ??
      (eventType === 'user.deleted' ? nonEmptyString(oldObj?.en_name) : undefined);
    const jobTitle =
      nonEmptyString(obj.job_title) ??
      (eventType === 'user.deleted' ? nonEmptyString(oldObj?.job_title) : undefined);
    const mobile =
      nonEmptyString(obj.mobile) ??
      (eventType === 'user.deleted' ? nonEmptyString(oldObj?.mobile) : undefined);
    const email =
      selectFeishuEmail(obj) ??
      (eventType === 'user.deleted' ? selectFeishuEmail(oldObj) : undefined);
    const avatarUrl =
      selectContactAvatarUrl(obj.avatar) ??
      (eventType === 'user.deleted' ? selectContactAvatarUrl(oldObj?.avatar) : undefined);
    const openId =
      nonEmptyString(obj.open_id) ??
      (eventType === 'user.deleted' ? nonEmptyString(oldObj?.open_id) : undefined);
    const unionId =
      nonEmptyString(obj.union_id) ??
      (eventType === 'user.deleted' ? nonEmptyString(oldObj?.union_id) : undefined);
    const feishuUserId =
      nonEmptyString(obj.user_id) ??
      (eventType === 'user.deleted' ? nonEmptyString(oldObj?.user_id) : undefined);

    const externalIdentities = extractExternalIdentities({
      userId: `feishu:${subjectId}`,
      externalProvider: 'feishu',
      externalSubjectId: subjectId,
      openId,
      unionId,
      attributes: feishuUserId ? { feishuUserId } : undefined,
    });

    const user: OrgUserDelta = {
      userId: `feishu:${subjectId}`,
      externalSubjectId: subjectId,
      displayName,
      primaryDeptId,
      ...(primaryDeptExternalId !== undefined ? { primaryDeptExternalId } : {}),
      deptIds,
      status,
      roles,
      ...(externalIdentities ? { externalIdentities } : {}),
      attributes: {
        deptIds,
        roles,
        isSynthetic: syntheticStubMode,
        ...(openId ? { openId } : {}),
        ...(unionId ? { unionId } : {}),
        ...(feishuUserId ? { feishuUserId } : {}),
        ...(employeeNo ? { employeeNo } : {}),
        ...(enName ? { enName } : {}),
        ...(jobTitle ? { jobTitle } : {}),
        ...(mobile ? { mobile } : {}),
        ...(email ? { email } : {}),
        ...(avatarUrl ? { avatarUrl } : {}),
      },
    };

    return {
      eventId,
      eventType,
      eventTs,
      providerId: 'feishu',
      isSynthetic: syntheticStubMode,
      user,
    };
  }

  return {
    providerId: 'feishu',
    redirectUri: defaultRedirectUri,
    appId,
    supportsSso: true,
    supportsOrgSync: true,
    buildAuthorizeUrl,
    exchangeAuthCode,
    exchangeAuthCodeForSession,
    refreshUpstreamToken,
    getOrgTreeMemberIndex,
    isConfiguredAdmin,
    syncDepartments,
    syncUsers,
    normalizeOrgEvent,
    verifyUserActive,
  };
}
