import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import type {
  AuthUserIdentity,
  CerbosPrincipal,
  DomainPermissionsCatalog,
  NotificationMessage,
  NotificationProvider,
  PermissionsPolicyConfig,
  PlatformRole,
  ReportDeliveryPayload,
  ReportRoutineRecord,
} from '@local-bi/contracts';
import { createLogger, createMemoryLogSink } from '@local-bi/logs';
import { resolveAuthConfigFromEnv } from '../src/auth/config.ts';
import { verifySessionCookieValue } from '../src/auth/cookies.ts';
import { GUEST_USER_ID } from '../src/auth/guest-session.ts';
import { signAccessJwt, signMcpJwt, verifyAccessJwt } from '../src/auth/jwt.ts';
import { createMockIdentityProvider } from '../src/auth/mock-provider.ts';
import { createDefaultPermissionsConfig } from '../src/auth/permissions-resolver.ts';
import {
  computeUserPermHash,
  InMemorySessionStore,
  type PlatformSession,
} from '../src/auth/session-store.ts';
import {
  CerbosUnavailableError,
  createPlatformPolicyDecisionPoint,
  TwoLayerAuthorizer,
} from '../src/cerbos/index.ts';
import {
  ControlPlaneSessionStoreBridge,
  InMemoryControlPlaneStore,
} from '../src/control-plane/index.ts';
import { createNotificationProviderRegistry } from '../src/providers/notification-provider-registry.ts';
import { createSsoProviderRegistry } from '../src/providers/sso-provider-registry.ts';
import {
  createAuthCoreRuntime,
  createAuthRuntime,
  type AuthPermissionsPort,
} from '../src/server/runtime/auth/index.ts';
import { createControlPlaneRuntime } from '../src/server/runtime/control-plane.ts';
import { createMcpRuntime, parseMcpClientMetadata } from '../src/server/runtime/mcp.ts';
import {
  createHardenedNotificationReportDeliveryAdapter,
  createNotificationsRuntime,
  createRuntimeNotificationService,
  type NotificationsPermissionsPort,
  type RuntimeNotificationService,
} from '../src/server/runtime/notifications.ts';
import { createObservabilityRuntime } from '../src/server/runtime/observability.ts';
import { createOrgDirectoryRuntime } from '../src/server/runtime/org-directory.ts';
import { createStorageRuntime } from '../src/server/runtime/storage.ts';
import type { ApiDomainExtensionWithBackendSpi } from '../src/server/types.ts';

const currentFile = fileURLToPath(import.meta.url);
const currentDir = dirname(currentFile);
const RUNTIME_DIR = resolve(currentDir, '../src/server/runtime');

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeAuthConfig(
  overrides?: Record<string, string | undefined>,
  options?: Parameters<typeof resolveAuthConfigFromEnv>[1],
) {
  return resolveAuthConfigFromEnv(
    {
      AUTH_SESSION_SECRET: 'test-session-secret-with-at-least-32-bytes-len',
      AUTH_JWT_SECRET: 'test-jwt-secret-with-at-least-32-bytes-length!!',
      AUTH_PROVIDER: 'mock',
      AUTH_ALLOWED_ORIGINS: 'https://bi.example.com,http://localhost:5173',
      ...overrides,
    },
    options,
  );
}

function makeCatalog(): DomainPermissionsCatalog {
  return {
    pages: [
      { id: 'overview', label: { zh: '概览', en: 'Overview' }, group: 'analytics' },
      { id: 'reports', label: { zh: '定时报告', en: 'Reports' }, group: 'analytics' },
    ],
    departmentOptions: [],
    dataSources: [
      {
        key: 'sales',
        label: { zh: '销售', en: 'Sales' },
        supportedActions: ['read', 'write'],
        fields: [{ key: 'region', label: { zh: '大区', en: 'Region' }, type: 'string' }],
      },
    ],
    variables: [],
  };
}

function makeDomainExtension(
  overrides: Partial<ApiDomainExtensionWithBackendSpi> = {},
): ApiDomainExtensionWithBackendSpi {
  return {
    domainId: 'template-demo',
    slices: [],
    columnWhitelists: {},
    permissionsCatalog: makeCatalog(),
    mcpTools: [
      {
        name: 'demo_ping',
        description: 'Demo read-only ping tool',
        readOnly: true,
        inputSchema: { type: 'object', properties: {} },
        execute: async () => ({ pong: true }),
      },
    ],
    ...overrides,
  };
}

function makeIdentity(overrides: Partial<AuthUserIdentity> = {}): AuthUserIdentity {
  return {
    userId: 'u_member_1',
    displayName: 'Member One',
    email: 'member1@example.com',
    departmentId: 'dept_sales',
    ancestorDeptIds: ['dept_root', 'dept_sales'],
    roles: ['platform_user'],
    activeSecurityEpoch: 1,
    permVersion: 1,
    isSynthetic: false,
    externalProvider: 'mock',
    externalSubjectId: 'u_member_1',
    ...overrides,
  };
}

function createMockReq(options: {
  readonly method?: string;
  readonly url?: string;
  readonly headers?: Record<string, string | string[] | undefined>;
} = {}): IncomingMessage {
  return {
    method: options.method ?? 'GET',
    url: options.url ?? '/api/test',
    headers: options.headers ?? {},
  } as unknown as IncomingMessage;
}

interface CapturedResponse {
  readonly res: ServerResponse;
  readonly getStatusCode: () => number;
  readonly getHeaders: () => Record<string, string | string[]>;
  readonly getJson: () => Record<string, unknown>;
}

function createMockRes(): CapturedResponse {
  let statusCode = 200;
  const headers: Record<string, string | string[]> = {};
  let body = '';

  const res = {
    statusCode: 200,
    setHeader(name: string, value: string | number | readonly string[]) {
      headers[name.toLowerCase()] = Array.isArray(value) ? [...value] : String(value);
      return this;
    },
    getHeader(name: string) {
      return headers[name.toLowerCase()];
    },
    writeHead(code: number, extra?: Record<string, string | string[]>) {
      statusCode = code;
      (res as { statusCode: number }).statusCode = code;
      if (extra) {
        for (const [k, v] of Object.entries(extra)) {
          headers[k.toLowerCase()] = Array.isArray(v) ? [...v] : String(v);
        }
      }
      return this;
    },
    end(chunk?: string | Uint8Array) {
      if (chunk !== undefined) {
        body += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      }
      return this;
    },
  } as unknown as ServerResponse;

  return {
    res,
    getStatusCode: () => statusCode,
    getHeaders: () => headers,
    getJson: () => (body ? (JSON.parse(body) as Record<string, unknown>) : {}),
  };
}

function makePermissionsPort(options: {
  readonly catalog?: DomainPermissionsCatalog;
  readonly config?: PermissionsPolicyConfig;
  readonly saved?: PermissionsPolicyConfig | null;
  readonly adminUserIds?: ReadonlySet<string>;
  readonly configuredAdminIds?: ReadonlySet<string>;
  readonly allowAllLogins?: boolean;
  readonly allowReportsPage?: boolean;
} = {}): AuthPermissionsPort & NotificationsPermissionsPort {
  const catalog = options.catalog ?? makeCatalog();
  const baseConfig =
    options.config ??
    createDefaultPermissionsConfig(catalog, {
      authProvider: 'mock',
    });
  const saved = options.saved !== undefined ? options.saved : null;
  const adminUserIds = options.adminUserIds ?? new Set(['u_admin']);
  const configuredAdminIds = options.configuredAdminIds ?? new Set(['u_admin']);
  const pdp = createPlatformPolicyDecisionPoint({
    config: {
      mode: 'v3',
      pdpMode: 'v3',
      externalCerbosEnabled: false,
      runtimeEnv: 'dev',
      timeoutMs: 1000,
      hasAdminCredentials: false,
      getAdminAuthHeader: () => undefined,
    },
    catalog,
    slices: [],
    columnWhitelists: {},
    declarativePolicies: [],
  });
  const permissionsAuthorizer = new TwoLayerAuthorizer(pdp);

  const isAdminFn = (identity: AuthUserIdentity) =>
    identity.roles.includes('platform_admin') ||
    adminUserIds.has(identity.userId) ||
    configuredAdminIds.has(identity.userId);

  return {
    hasCustomDefaultPermissionsHook: false,
    cerbosService: pdp,
    permissionsAuthorizer,
    getPermissionsCatalog: () => catalog,
    createRuntimeDefaultPermissionsConfig: (cat) =>
      createDefaultPermissionsConfig(cat, { authProvider: 'mock' }),
    loadEffectivePermissionsConfig: async () => ({
      saved,
      config: baseConfig,
    }),
    loadLoginEnforcementConfig: async () => saved ?? baseConfig,
    isIdentityConfiguredAdmin: (identity) => configuredAdminIds.has(identity.userId),
    checkUserIsConfiguredAdmin: (identity) => configuredAdminIds.has(identity.userId),
    checkLoginAllowedForUser: (identity) => {
      if (isAdminFn(identity)) return true;
      return options.allowAllLogins ?? true;
    },
    hasAssignedPlatformAdminRoleForIdentity: async (identity) => adminUserIds.has(identity.userId),
    resolveIdentityWithRbacAdmin: async (identity) => {
      const isAdmin = isAdminFn(identity);
      const roles: PlatformRole[] = isAdmin
        ? Array.from(new Set<PlatformRole>([...identity.roles, 'platform_admin']))
        : identity.roles.filter((r): r is PlatformRole => r !== 'platform_admin');
      return {
        identity: { ...identity, roles },
        isAdmin,
        isAssignedAdmin: adminUserIds.has(identity.userId),
      };
    },
    buildEffectivePrincipal: async (session): Promise<
      | { readonly allowed: true; readonly principal: CerbosPrincipal }
      | { readonly allowed: false }
    > => {
      const isAdmin = isAdminFn(session.user);
      const allowedPages =
        isAdmin || options.allowReportsPage !== false ? ['overview', 'reports'] : ['overview'];
      return {
        allowed: true,
        principal: {
          id: session.user.userId,
          roles: isAdmin ? ['platform_admin'] : ['platform_user'],
          attr: {
            status: 'active',
            env: 'dev',
            is_synthetic: Boolean(session.user.isSynthetic),
            primary_dept_id: session.user.departmentId,
            dept_ids: [session.user.departmentId],
            ancestor_dept_ids: [...session.user.ancestorDeptIds],
            allowed_dept_ids: [session.user.departmentId],
            allowed_agg_dept_ids: [session.user.departmentId],
            allowed_menus: allowedPages,
            delegated_user_ids: [],
            allowed_project_ids: [],
            allow_detail_drilldown: true,
            perm_version: session.permVersion,
            security_epoch: session.securityEpoch,
            custom: {},
          },
        },
      };
    },
  };
}

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  out.sort((a, b) => a.localeCompare(b));
  return out;
}

function extractRelativeImportSpecifiers(filePath: string): Array<{
  readonly specifier: string;
  readonly isTypeOnly: boolean;
}> {
  const sourceText = readFileSync(filePath, 'utf8');
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.ES2022,
    true,
    ts.ScriptKind.TS,
  );
  const imports: Array<{ readonly specifier: string; readonly isTypeOnly: boolean }> = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const isTypeOnly = Boolean(
        clause?.isTypeOnly ||
          (clause?.namedBindings &&
            ts.isNamedImports(clause.namedBindings) &&
            clause.namedBindings.elements.length > 0 &&
            clause.namedBindings.elements.every((el) => el.isTypeOnly)),
      );
      imports.push({ specifier: node.moduleSpecifier.text, isTypeOnly });
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      imports.push({ specifier: node.moduleSpecifier.text, isTypeOnly: Boolean(node.isTypeOnly) });
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0]!)
    ) {
      imports.push({ specifier: node.arguments[0]!.text, isTypeOnly: false });
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return imports;
}

describe('L4/L5 runtime modules: static AST acyclic DAG & zero permissions coupling', () => {
  test('enforces zero circular imports, zero runtime.ts imports, and zero runtime/permissions/** imports', () => {
    const targetFiles = [
      join(RUNTIME_DIR, 'auth/index.ts'),
      join(RUNTIME_DIR, 'auth/request-auth.ts'),
      join(RUNTIME_DIR, 'mcp.ts'),
      join(RUNTIME_DIR, 'notifications.ts'),
    ];

    for (const file of targetFiles) {
      const rel = relative(RUNTIME_DIR, file).split('\\').join('/');
      for (const imp of extractRelativeImportSpecifiers(file)) {
        if (!imp.specifier.startsWith('.')) continue;
        const resolved = resolve(dirname(file), imp.specifier);
        assert.notEqual(
          resolved,
          resolve(RUNTIME_DIR, '../runtime.ts'),
          `${rel} must never import ../runtime.ts`,
        );
        assert.equal(
          resolved.startsWith(join(RUNTIME_DIR, 'permissions')),
          false,
          `${rel} must never import runtime/permissions/** directly (use typed ports)`,
        );
      }
    }

    // Full 3-color DFS across all files under server/runtime/
    const allFiles = collectTsFiles(RUNTIME_DIR);
    const adjacency = new Map<string, string[]>();
    for (const file of allFiles) {
      const rel = relative(RUNTIME_DIR, file).split('\\').join('/');
      const edges: string[] = [];
      for (const imp of extractRelativeImportSpecifiers(file)) {
        if (!imp.specifier.startsWith('.')) continue;
        const resolved = resolve(dirname(file), imp.specifier);
        if (resolved.startsWith(`${RUNTIME_DIR}/`)) {
          edges.push(relative(RUNTIME_DIR, resolved).split('\\').join('/'));
        }
      }
      adjacency.set(rel, edges);
    }

    const color = new Map<string, 0 | 1 | 2>();
    const cycles: string[][] = [];
    const stack: string[] = [];
    const dfs = (node: string): void => {
      color.set(node, 1);
      stack.push(node);
      for (const next of adjacency.get(node) ?? []) {
        const c = color.get(next) ?? 0;
        if (c === 1) {
          cycles.push([...stack.slice(stack.indexOf(next)), next]);
        } else if (c === 0) {
          dfs(next);
        }
      }
      stack.pop();
      color.set(node, 2);
    };
    for (const node of adjacency.keys()) {
      if ((color.get(node) ?? 0) === 0) dfs(node);
    }
    assert.deepEqual(cycles, []);
  });
});

describe('L4 Auth runtime module: cookies, SSO provider registry, CSRF, epoch & allowlist invariants', () => {
  test('enforces __Host- cookie flags, HMAC tamper resistance, callback origin safety, and SsoProviderRegistry 1-line switch', () => {
    let now = 1_750_000_000_000;
    const authConfig = makeAuthConfig({ COOKIE_SECURE: 'true' });
    const store = new InMemoryControlPlaneStore({ nowMs: () => now });
    const ssoRegistry = createSsoProviderRegistry({ includeBuiltins: true });
    ssoRegistry.register('okta', () => ({
      ...createMockIdentityProvider(),
      providerId: 'okta',
    }));

    const customAuthConfig = makeAuthConfig(
      {
        AUTH_PROVIDER: 'okta',
        COOKIE_SECURE: 'true',
      },
      { registry: ssoRegistry.toAuthProviderRegistry() },
    );

    const core = createAuthCoreRuntime({
      domainExtension: makeDomainExtension(),
      authConfig: customAuthConfig,
      ssoProviderRegistry: ssoRegistry,
      controlPlaneStore: store,
      nowMs: () => now,
    });

    assert.equal(core.activeProviderId, 'okta');
    assert.equal(core.knownAuthProviderIds.has('okta'), true);
    assert.equal(core.mockLoginAllowed, false);
    assert.equal(core.sessionCookieName, '__Host-bi_sid');
    assert.equal(core.oauthTxCookieName, '__Host-bi_oauth_tx');

    // Session cookie has __Host-, HttpOnly, Secure, SameSite=Lax, Path=/ and valid HMAC signature.
    const setCookie = core.buildSessionSetCookie('sid_abc123', 3600);
    assert.match(setCookie, /^__Host-bi_sid=sid_abc123\.[A-Za-z0-9_-]+;/);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /Secure/);
    assert.match(setCookie, /SameSite=Lax/);
    assert.match(setCookie, /Path=\//);
    assert.match(setCookie, /Max-Age=3600/);

    const cookieValue = setCookie.split(';')[0]!.split('=')[1]!;
    assert.equal(verifySessionCookieValue(cookieValue, customAuthConfig.sessionSecret), 'sid_abc123');
    assert.equal(verifySessionCookieValue(`${cookieValue}tampered`, customAuthConfig.sessionSecret), null);

    // Clear cookie resets Max-Age=0.
    const clearCookie = core.buildClearSessionCookie();
    assert.match(clearCookie, /^__Host-bi_sid=;/);
    assert.match(clearCookie, /Max-Age=0/);

    // OAuth tx cookie sets 300s TTL.
    const txCookie = core.buildOauthTxSetCookie('bind_tok_1');
    assert.match(txCookie, /^__Host-bi_oauth_tx=bind_tok_1;/);
    assert.match(txCookie, /Max-Age=300/);

    // Callback origin resolution rejects javascript:, http: under cookieSecure, and non-allowlisted origins.
    const req = createMockReq({ headers: { host: 'unknown.attacker.tld' } });
    assert.equal(
      core.resolveFrontendOriginFromCallback(req, 'javascript:alert(1)'),
      'https://bi.example.com',
    );
    assert.equal(
      core.resolveFrontendOriginFromCallback(req, 'https://evil.attacker.tld/auth/callback'),
      'https://bi.example.com',
    );
    assert.equal(
      core.resolveFrontendOriginFromCallback(req, 'http://localhost:5173/auth/callback'),
      'https://bi.example.com',
    );
    assert.equal(
      core.resolveFrontendOriginFromCallback(req, 'https://bi.example.com/auth/callback'),
      'https://bi.example.com',
    );

    // Refresh payload minting updates permHash when policyRevision changes.
    const user = makeIdentity();
    const session: PlatformSession = {
      sessionId: 'sid_abc123',
      providerId: 'okta',
      user,
      status: 'active',
      securityEpoch: 1,
      permVersion: 1,
      permHash: computeUserPermHash(user, 1),
      createdAtMs: now,
      expiresAtMs: now + 60_000,
    };
    const refresh = core.mintRefreshPayload(session, undefined, 7);
    assert.equal(refresh.ok, true);
    assert.equal(refresh.policyRevision, 7);
    assert.notEqual(refresh.permHash, session.permHash);
    const verifiedJwt = verifyAccessJwt(
      refresh.accessToken,
      authConfig.sessionSecret,
      Math.floor(now / 1000),
    );
    assert.equal(verifiedJwt.ok, true);
    if (verifiedJwt.ok) {
      assert.equal(verifiedJwt.claims.sid, 'sid_abc123');
      assert.equal(verifiedJwt.claims.sub, user.userId);
    }

    // Browser session label recording skips generic fallback and stores recognized UA.
    core.recordBrowserSessionLabel('sid_1', undefined);
    assert.equal(core.sessionBrowserLabelById.has('sid_1'), false);
    core.recordBrowserSessionLabel(
      'sid_1',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
    );
    assert.equal(core.sessionBrowserLabelById.has('sid_1'), true);
  });

  test('enforces CSRF same-origin, security epoch mismatch, kill-switch, cross-replica hydration, allowlist & admin guards', async () => {
    const lakeRoot = makeTempDir('cbi-w2t5-auth-');
    try {
      let now = 1_750_000_000_000;
      const nowMs = () => now;
      const authConfig = makeAuthConfig({ COOKIE_SECURE: 'false' });
      const domainExtension = makeDomainExtension();
      const obs = createObservabilityRuntime({ domainId: domainExtension.domainId, nowMs });
      const store = new InMemoryControlPlaneStore({ nowMs });
      const cp = createControlPlaneRuntime({
        domainId: domainExtension.domainId,
        lakeRoot,
        authConfig,
        controlPlaneOptions: { store },
        nowMs,
        logger: obs.logger,
      });

      const authCore = createAuthCoreRuntime({
        domainExtension,
        authConfig,
        controlPlaneStore: cp.controlPlaneStore,
        nowMs,
        syncCoordinator: cp.syncCoordinator,
      });

      const orgDir = createOrgDirectoryRuntime({
        lakeRoot,
        authConfig,
        controlPlaneStore: cp.controlPlaneStore,
        provider: authCore.provider,
        activeProviderId: authCore.activeProviderId,
        sessionStore: authCore.sessionStore,
        nowMs,
        logger: obs.logger,
        syncCoordinator: cp.syncCoordinator,
      });

      const memberIdentity = makeIdentity({ userId: 'u_member_1', roles: ['platform_user'] });
      const adminIdentity = makeIdentity({ userId: 'u_admin', roles: ['platform_admin'] });
      await cp.controlPlaneStore.upsertUser({
        userId: memberIdentity.userId,
        displayName: memberIdentity.displayName,
        primaryDeptId: memberIdentity.departmentId,
        deptIds: [memberIdentity.departmentId],
        ancestorDeptIds: [...memberIdentity.ancestorDeptIds],
        roles: ['platform_user'],
        status: 'active',
        permVersion: 1,
        isSynthetic: false,
        externalProvider: 'mock',
        externalSubjectId: memberIdentity.userId,
        lastEventTs: now,
        lastEventId: 'evt_m1',
        attributes: { email: 'member1@example.com' },
      });
      await cp.controlPlaneStore.upsertUser({
        userId: adminIdentity.userId,
        displayName: adminIdentity.displayName,
        primaryDeptId: adminIdentity.departmentId,
        deptIds: [adminIdentity.departmentId],
        ancestorDeptIds: [...adminIdentity.ancestorDeptIds],
        roles: ['platform_admin'],
        status: 'active',
        permVersion: 1,
        isSynthetic: false,
        externalProvider: 'mock',
        externalSubjectId: adminIdentity.userId,
        lastEventTs: now,
        lastEventId: 'evt_a1',
        attributes: { email: 'admin@example.com' },
      });

      let allowAllLogins = true;
      const basePermPort = makePermissionsPort({
        adminUserIds: new Set(['u_admin']),
        configuredAdminIds: new Set(['u_admin']),
      });
      const permPort: AuthPermissionsPort = {
        ...basePermPort,
        checkLoginAllowedForUser: (identity, cfg) => {
          if (identity.roles.includes('platform_admin') || identity.userId === 'u_admin') {
            return true;
          }
          return allowAllLogins && basePermPort.checkLoginAllowedForUser(identity, cfg);
        },
      };

      const auth = createAuthRuntime({
        domainExtension,
        authConfig,
        controlPlaneStore: cp.controlPlaneStore,
        auditLogger: cp.auditLogger,
        core: authCore,
        orgDirectory: orgDir,
        permissions: permPort,
        pdp: {
          mode: 'v3',
          checkResources: async () => ({
            resourceKind: 'bi_dashboard',
            resourceId: domainExtension.domainId,
            actions: {},
          }),
        },
        nowMs,
        syncCoordinator: cp.syncCoordinator,
      });

      // Verify auth-session registered at priority 10 before org-directory (20).
      const participantIds = cp.syncCoordinator.listParticipants().map((p) => p.id);
      assert.equal(participantIds.indexOf('auth-session') < participantIds.indexOf('org-directory'), true);

      // CSRF same-origin checks
      assert.equal(
        auth.verifyCsrfSameOrigin(
          createMockReq({
            method: 'POST',
            headers: { origin: 'https://bi.example.com', cookie: 'bi_sid=abc' },
          }),
        ).ok,
        true,
      );
      assert.equal(
        auth.verifyCsrfSameOrigin(
          createMockReq({
            method: 'POST',
            headers: { 'sec-fetch-site': 'cross-site', origin: 'https://bi.example.com' },
          }),
        ).ok,
        false,
      );
      assert.equal(
        auth.verifyCsrfSameOrigin(
          createMockReq({
            method: 'POST',
            headers: { origin: 'null', cookie: 'bi_sid=abc' },
          }),
        ).ok,
        false,
      );
      assert.equal(
        auth.verifyCsrfSameOrigin(
          createMockReq({
            method: 'POST',
            headers: { cookie: 'bi_sid=abc' },
          }),
        ).ok,
        false,
      );

      // Persist member session directly in control-plane (simulating another replica!).
      const memberSession = auth.sessionStore.createSession({
        providerId: 'mock',
        user: memberIdentity,
        ttlMs: 3_600_000,
      });
      await auth.sessionBridge!.flush();
      // Evict local L1 cache by bumping session revision on another replica.
      await auth.sessionBridge!.invalidateCacheForRevision(1);

      const memberCookieHeader = auth.buildSessionSetCookie(memberSession.sessionId).split(';')[0]!;
      const memberJwt = signAccessJwt(
        {
          sub: memberIdentity.userId,
          sid: memberSession.sessionId,
          pv: 1,
          ep: 1,
          roles: memberIdentity.roles,
          synth: false,
        },
        authConfig.sessionSecret,
        600,
        Math.floor(now / 1000),
      );

      // Cross-replica hydration succeeds seamlessly on valid cookie + bearer.
      const authedRes = createMockRes();
      const authed = await auth.requireAuth(
        createMockReq({
          headers: {
            cookie: memberCookieHeader,
            authorization: `Bearer ${memberJwt}`,
          },
        }),
        authedRes.res,
      );
      assert.notEqual(authed, null);
      assert.equal(authed!.session.user.userId, memberIdentity.userId);
      assert.equal(authed!.authMethod, 'both');

      // Mismatched cookie vs bearer is rejected fail-closed (401).
      const mismatchRes = createMockRes();
      const adminSession = auth.sessionStore.createSession({
        providerId: 'mock',
        user: adminIdentity,
        ttlMs: 3_600_000,
      });
      await auth.sessionBridge!.flush();
      const adminCookieHeader = auth.buildSessionSetCookie(adminSession.sessionId).split(';')[0]!;
      const mismatch = await auth.requireAuth(
        createMockReq({
          headers: {
            cookie: adminCookieHeader,
            authorization: `Bearer ${memberJwt}`,
          },
        }),
        mismatchRes.res,
      );
      assert.equal(mismatch, null);
      assert.equal(mismatchRes.getStatusCode(), 401);

      // Non-admin calling requireAdmin (even with malformed URL) is denied with 403 FORBIDDEN + audit event.
      const nonAdminRes = createMockRes();
      const nonAdmin = await auth.requireAdmin(
        createMockReq({ url: '//[malformed-host/admin', headers: { cookie: memberCookieHeader } }),
        nonAdminRes.res,
      );
      assert.equal(nonAdmin, null);
      assert.equal(nonAdminRes.getStatusCode(), 403);
      assert.equal(nonAdminRes.getJson().code, 'FORBIDDEN');

      // Admin calling requireAdmin succeeds.
      const adminOkRes = createMockRes();
      const adminOk = await auth.requireAdmin(
        createMockReq({ headers: { cookie: adminCookieHeader } }),
        adminOkRes.res,
      );
      assert.notEqual(adminOk, null);
      assert.equal(adminOk!.session.user.userId, 'u_admin');

      // Optional viewer role check.
      assert.equal(
        await auth.resolveOptionalViewerRole(createMockReq({ headers: { cookie: adminCookieHeader } })),
        'platform_admin',
      );
      assert.equal(
        await auth.resolveOptionalViewerRole(createMockReq({ headers: { cookie: memberCookieHeader } })),
        'authenticated',
      );
      assert.equal(await auth.resolveOptionalViewerRole(createMockReq()), 'anonymous');

      // Emergency kill-switch blocks non-admin (403 KILL_SWITCH_ACTIVE) while keeping admin stale session as SESSION_REVOKED (P2-5)!
      await cp.controlPlaneStore.triggerKillSwitch({
        actorUserId: 'u_admin',
        reason: 'incident_test',
      });
      const memberKillRes = createMockRes();
      const memberDuringKill = await auth.requireAuth(
        createMockReq({ headers: { cookie: memberCookieHeader } }),
        memberKillRes.res,
      );
      assert.equal(memberDuringKill, null);
      assert.equal(memberKillRes.getStatusCode(), 403);
      assert.equal(memberKillRes.getJson().code, 'KILL_SWITCH_ACTIVE');
      assert.equal(memberKillRes.getJson().action, 'PURGE_LOCAL_CACHE');

      const adminStaleDuringKillRes = createMockRes();
      assert.equal(
        await auth.requireAuth(
          createMockReq({ headers: { cookie: adminCookieHeader } }),
          adminStaleDuringKillRes.res,
        ),
        null,
      );
      assert.equal(adminStaleDuringKillRes.getStatusCode(), 403);
      assert.equal(adminStaleDuringKillRes.getJson().code, 'SESSION_REVOKED');

      // Admin must re-issue session at bumped epoch (kill-switch increments globalEpoch).
      const postKillEpoch = await cp.controlPlaneStore.getSecurityEpoch();
      auth.applyEpochToSessionStore(postKillEpoch);
      const adminFreshSession = auth.sessionStore.createSession({
        providerId: 'mock',
        user: adminIdentity,
        ttlMs: 3_600_000,
      });
      await auth.sessionBridge!.flush();
      const adminFreshCookie = auth.buildSessionSetCookie(adminFreshSession.sessionId).split(';')[0]!;
      const adminDuringKillRes = createMockRes();
      const adminDuringKill = await auth.requireAdmin(
        createMockReq({ headers: { cookie: adminFreshCookie } }),
        adminDuringKillRes.res,
      );
      assert.notEqual(adminDuringKill, null);
      assert.equal(
        await auth.resolveOptionalViewerRole(createMockReq({ headers: { cookie: memberCookieHeader } })),
        'anonymous',
      );

      // Disable kill-switch and test allowlist exclusion (must revoke sessions, clear cookies, and log audit).
      await cp.controlPlaneStore.clearKillSwitch({
        actorUserId: 'u_admin',
        reason: 'incident_resolved',
        enableMcp: true,
      });
      const recoveredEpoch = await cp.controlPlaneStore.getSecurityEpoch();
      auth.applyEpochToSessionStore(recoveredEpoch);
      const memberFreshSession = auth.sessionStore.createSession({
        providerId: 'mock',
        user: memberIdentity,
        ttlMs: 3_600_000,
      });
      await auth.sessionBridge!.flush();
      const memberFreshCookie = auth.buildSessionSetCookie(memberFreshSession.sessionId).split(';')[0]!;

      allowAllLogins = false;
      const allowlistRes = createMockRes();
      const allowlistResult = await auth.requireAuth(
        createMockReq({ headers: { cookie: memberFreshCookie } }),
        allowlistRes.res,
      );
      assert.equal(allowlistResult, null);
      assert.equal(allowlistRes.getStatusCode(), 403);
      assert.equal(allowlistRes.getJson().code, 'LOGIN_NOT_ALLOWED');
      assert.equal(allowlistRes.getJson().action, 'PURGE_LOCAL_CACHE');
      assert.ok(Array.isArray(allowlistRes.getHeaders()['set-cookie']));

      const persistedAfterDeny = await cp.controlPlaneStore.getSession(memberFreshSession.sessionId);
      assert.equal(persistedAfterDeny?.status, 'revoked');

      // AuthenticateDomainRoute in external HTTP PDP mode handles 503 CerbosUnavailableError fail-closed.
      allowAllLogins = true;
      const adminSession2 = auth.sessionStore.createSession({
        providerId: 'mock',
        user: adminIdentity,
        ttlMs: 3_600_000,
      });
      await auth.sessionBridge!.flush();
      const adminCookie2 = auth.buildSessionSetCookie(adminSession2.sessionId).split(';')[0]!;
      const authWithHttpPdp = createAuthRuntime({
        domainExtension,
        authConfig,
        controlPlaneStore: cp.controlPlaneStore,
        auditLogger: cp.auditLogger,
        core: authCore,
        orgDirectory: orgDir,
        permissions: permPort,
        pdp: {
          mode: 'http',
          checkResources: async () => {
            throw new CerbosUnavailableError('Cerbos sidecar unreachable');
          },
        },
        nowMs,
        syncCoordinator: cp.syncCoordinator,
      });
      const cerbos503Res = createMockRes();
      const domainAuthed = await authWithHttpPdp.authenticateDomainRoute(
        createMockReq({ headers: { cookie: adminCookie2 } }),
        cerbos503Res.res,
      );
      assert.equal(domainAuthed, null);
      assert.equal(cerbos503Res.getStatusCode(), 503);
      assert.equal(cerbos503Res.getJson().code, 'CERBOS_UNAVAILABLE');

      // Guest session stored in control plane is never hydrated as web session.
      await cp.controlPlaneStore.createSession({
        sessionId: 'sid_guest_1',
        userId: GUEST_USER_ID,
        providerId: 'mock',
        clientType: 'WEB',
        deviceCodeId: null,
        user: makeIdentity({ userId: GUEST_USER_ID, isGuest: true }),
        status: 'active',
        securityEpoch: recoveredEpoch.globalEpoch,
        permVersion: 1,
        permHash: 'guest_hash',
        createdAtMs: now,
        expiresAtMs: now + 60_000,
      });
      const guestCookie = auth.buildSessionSetCookie('sid_guest_1').split(';')[0]!;
      const guestRes = createMockRes();
      const guestAuthed = await auth.requireAuth(
        createMockReq({ headers: { cookie: guestCookie } }),
        guestRes.res,
      );
      assert.equal(guestAuthed, null);
      assert.equal(guestRes.getStatusCode(), 401);

      // Deactivated org user (even holding a stale platform_admin role in session) fails closed on requireAuth (P1-4).
      const deactivatedAdmin = makeIdentity({
        userId: 'u_former_admin',
        roles: ['platform_admin'],
      });
      await cp.controlPlaneStore.upsertUser({
        userId: deactivatedAdmin.userId,
        displayName: 'Former Admin',
        primaryDeptId: deactivatedAdmin.departmentId,
        deptIds: [deactivatedAdmin.departmentId],
        ancestorDeptIds: [...deactivatedAdmin.ancestorDeptIds],
        roles: ['platform_admin'],
        status: 'active',
        permVersion: 1,
        isSynthetic: false,
        externalProvider: 'mock',
        externalSubjectId: deactivatedAdmin.userId,
        lastEventTs: now,
        lastEventId: 'evt_fa_1',
      });
      const formerAdminSession = auth.sessionStore.createSession({
        providerId: 'mock',
        user: deactivatedAdmin,
        ttlMs: 3_600_000,
      });
      await auth.sessionBridge!.flush();
      // Deactivate user in org directory without directly touching the session cache.
      await cp.controlPlaneStore.upsertUser({
        userId: deactivatedAdmin.userId,
        displayName: 'Former Admin',
        primaryDeptId: deactivatedAdmin.departmentId,
        deptIds: [deactivatedAdmin.departmentId],
        ancestorDeptIds: [...deactivatedAdmin.ancestorDeptIds],
        roles: ['platform_admin'],
        status: 'inactive',
        permVersion: 2,
        isSynthetic: false,
        externalProvider: 'mock',
        externalSubjectId: deactivatedAdmin.userId,
        lastEventTs: now + 1000,
        lastEventId: 'evt_fa_2',
      });
      const formerAdminCookie = auth.buildSessionSetCookie(formerAdminSession.sessionId).split(';')[0]!;
      const formerAdminRes = createMockRes();
      assert.equal(
        await auth.requireAuth(
          createMockReq({ headers: { cookie: formerAdminCookie } }),
          formerAdminRes.res,
        ),
        null,
      );
      assert.equal(formerAdminRes.getStatusCode(), 403);
      assert.equal(formerAdminRes.getJson().code, 'SESSION_REVOKED');

      // MCP allowlist denial omits Set-Cookie clear headers and logs channel: 'MCP' (P2-6).
      allowAllLogins = false;
      const mcpSessionForAllowlist: PlatformSession = {
        sessionId: 'sid_mcp_allow_test',
        providerId: 'mock',
        clientType: 'MCP',
        deviceCodeId: 'dc_allow',
        user: memberIdentity,
        status: 'active',
        securityEpoch: recoveredEpoch.globalEpoch,
        permVersion: 1,
        permHash: 'ph_mcp',
        createdAtMs: now,
        expiresAtMs: now + 60_000,
      };
      const mcpAllowRes = createMockRes();
      assert.equal(
        await auth.enforceLoginAllowlistForSession(mcpAllowRes.res, mcpSessionForAllowlist),
        false,
      );
      assert.equal(mcpAllowRes.getStatusCode(), 403);
      assert.equal(mcpAllowRes.getHeaders()['set-cookie'], undefined);
      allowAllLogins = true;

      // Cross-replica TOCTOU revocation during getSession cannot poison L1 cache (P1-3).
      const raceSession = auth.sessionStore.createSession({
        providerId: 'mock',
        user: memberIdentity,
        ttlMs: 3_600_000,
      });
      await auth.sessionBridge!.flush();
      await auth.sessionBridge!.invalidateCacheForRevision(
        (await cp.controlPlaneStore.getSecurityEpoch()).sessionRevision ?? 1,
      );
      const origGetSession = cp.controlPlaneStore.getSession.bind(cp.controlPlaneStore);
      let injectedRaceOnce = false;
      const racingStore: typeof cp.controlPlaneStore = new Proxy(cp.controlPlaneStore, {
        get(target, prop, receiver) {
          if (prop === 'getSession') {
            return async (sid: string) => {
              const rec = await origGetSession(sid);
              if (!injectedRaceOnce && sid === raceSession.sessionId && rec) {
                injectedRaceOnce = true;
                // Another replica revokes the session AFTER getSession read 'active' but BEFORE hydrateSession!
                await cp.controlPlaneStore.revokeSession(sid, 'CONCURRENT_REVOKE');
              }
              return rec;
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const racingAuth = createAuthRuntime({
        domainExtension,
        authConfig,
        controlPlaneStore: racingStore,
        auditLogger: cp.auditLogger,
        core: authCore,
        orgDirectory: orgDir,
        permissions: permPort,
        pdp: {
          mode: 'v3',
          checkResources: async () => ({
            resourceKind: 'bi_dashboard',
            resourceId: domainExtension.domainId,
            actions: {},
          }),
        },
        nowMs,
        syncCoordinator: cp.syncCoordinator,
      });
      const raceCookie = auth.buildSessionSetCookie(raceSession.sessionId).split(';')[0]!;
      const raceRes = createMockRes();
      assert.equal(
        await racingAuth.requireAuth(createMockReq({ headers: { cookie: raceCookie } }), raceRes.res),
        null,
      );
      assert.equal(raceRes.getStatusCode(), 403);
      assert.equal(raceRes.getJson().code, 'SESSION_REVOKED');
      // Verify L1 cache was NOT poisoned with the revoked session.
      assert.equal(auth.sessionStore.getSession(raceSession.sessionId)?.status !== 'active', true);

      await cp.close();
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });
});

describe('L5 MCP runtime module: registry, RFC8628 Bearer authz, Streamable HTTP & kill-switch invariants', () => {
  test('validates MCP registry, client metadata parsing, cross-replica MCP hydration, epoch/kill-switch & Streamable HTTP headers', async () => {
    let now = 1_750_000_000_000;
    const nowMs = () => now;
    const authConfig = makeAuthConfig();
    const domainExtension = makeDomainExtension();
    const store = new InMemoryControlPlaneStore({ nowMs });
    const sessionBridge = new ControlPlaneSessionStoreBridge(store, { nowMs });

    let allowlistAllowed = true;
    const mcp = createMcpRuntime({
      domainExtension,
      authConfig,
      mcpOptions: { serverName: 'demo-mcp', serverVersion: '1.2.3' },
      aiEnabled: true,
      nowMs,
      controlPlaneStore: store,
      sessionStore: sessionBridge,
      sessionBridge,
      syncControlPlaneEpoch: async () => {
        const ep = await store.getSecurityEpoch();
        if (ep.globalEpoch > sessionBridge.currentSecurityEpoch || ep.killSwitchActive !== sessionBridge.killSwitchActive) {
          sessionBridge.applyKillSwitchState(ep);
        }
        return ep;
      },
      enforceLoginAllowlistForSession: async (res, _session, extraHeaders) => {
        if (!allowlistAllowed) {
          res.writeHead(403, { 'content-type': 'application/json', ...extraHeaders });
          res.end(JSON.stringify({ ok: false, code: 'LOGIN_NOT_ALLOWED' }));
          return false;
        }
        return true;
      },
    });

    assert.equal(mcp.mcpServerInfo.name, 'demo-mcp');
    assert.equal(mcp.mcpServerInfo.version, '1.2.3');
    assert.equal(mcp.domainMcpTools.length, 1);
    assert.equal(mcp.mcpRegistry.list().some((t) => t.name === 'demo_ping'), true);
    assert.ok(mcp.defaultAgentGuideClientId.length > 0);
    assert.ok(mcp.agentGuideRegistry);

    // Client metadata parser handles valid and malformed inputs safely.
    assert.deepEqual(parseMcpClientMetadata('{"clientId":"bi-mcp-cli","scope":"mcp:read"}'), {
      clientId: 'bi-mcp-cli',
      scope: 'mcp:read',
    });
    assert.equal(parseMcpClientMetadata('not-json'), null);
    assert.equal(parseMcpClientMetadata('{"clientId":123}'), null);

    // Persist an MCP session in control plane ONLY (tests cross-replica hydration).
    const user = makeIdentity({ userId: 'u_mcp_1' });
    await store.createSession({
      sessionId: 'sid_mcp_1',
      userId: user.userId,
      providerId: 'mock',
      clientType: 'MCP',
      deviceCodeId: 'dc_001',
      user,
      status: 'active',
      securityEpoch: 1,
      permVersion: 1,
      permHash: computeUserPermHash(user, 1),
      createdAtMs: now,
      expiresAtMs: now + 3_600_000,
    });

    const mcpToken = signMcpJwt(
      {
        sub: user.userId,
        sid: 'sid_mcp_1',
        pv: 1,
        ep: 1,
        roles: user.roles,
        synth: false,
        scope: 'mcp:read',
        client_id: 'bi-mcp-cli',
        dcid: 'dc_001',
      },
      authConfig.sessionSecret,
      600,
      Math.floor(now / 1000),
    );

    // Persisted MCP session with null/empty deviceCodeId must fail closed (P2-7).
    await store.createSession({
      sessionId: 'sid_mcp_empty_dcid',
      userId: user.userId,
      providerId: 'mock',
      clientType: 'MCP',
      deviceCodeId: null,
      user,
      status: 'active',
      securityEpoch: 1,
      permVersion: 1,
      permHash: computeUserPermHash(user, 1),
      createdAtMs: now,
      expiresAtMs: now + 3_600_000,
    });
    const emptyDcidToken = signMcpJwt(
      {
        sub: user.userId,
        sid: 'sid_mcp_empty_dcid',
        pv: 1,
        ep: 1,
        roles: user.roles,
        synth: false,
        scope: 'mcp:read',
        client_id: 'bi-mcp-cli',
        dcid: 'dc_non_empty',
      },
      authConfig.sessionSecret,
      600,
      Math.floor(now / 1000),
    );
    const emptyDcidRes = createMockRes();
    assert.equal(
      await mcp.requireMcpAuth(
        createMockReq({ headers: { authorization: `Bearer ${emptyDcidToken}` } }),
        emptyDcidRes.res,
      ),
      null,
    );
    assert.equal(emptyDcidRes.getStatusCode(), 401);

    // Standard MCP REST auth hydrates persisted MCP session and succeeds.
    const okRes = createMockRes();
    const okAuth = await mcp.requireMcpAuth(
      createMockReq({ headers: { authorization: `Bearer ${mcpToken}` } }),
      okRes.res,
    );
    assert.notEqual(okAuth, null);
    assert.equal(okAuth!.session.sessionId, 'sid_mcp_1');
    assert.equal(okAuth!.scope, 'mcp:read');
    assert.equal(okAuth!.clientId, 'bi-mcp-cli');
    assert.equal(okAuth!.dcid, 'dc_001');

    // Streamable HTTP without auth header emits 401 + WWW-Authenticate + CORS + MCP version.
    const unauthRes = createMockRes();
    const unauth = await mcp.requireMcpStreamableHttpAuth(
      createMockReq(),
      unauthRes.res,
      { 'access-control-allow-origin': '*' },
    );
    assert.equal(unauth, null);
    assert.equal(unauthRes.getStatusCode(), 401);
    assert.equal(unauthRes.getHeaders()['access-control-allow-origin'], '*');
    assert.ok(unauthRes.getHeaders()['www-authenticate']);

    // Disabling MCP (via triggerKillSwitch + clearKillSwitch with enableMcp: false) blocks both REST and Streamable HTTP with 403 MCP_DISABLED.
    await store.triggerKillSwitch({ actorUserId: 'u_admin', reason: 'disable_mcp', disableMcp: true });
    const mcpDisabledEpoch = await store.clearKillSwitch({
      actorUserId: 'u_admin',
      reason: 'keep_mcp_disabled',
      enableMcp: false,
    });
    sessionBridge.applyKillSwitchState(mcpDisabledEpoch);
    await store.createSession({
      sessionId: 'sid_mcp_2',
      userId: user.userId,
      providerId: 'mock',
      clientType: 'MCP',
      deviceCodeId: 'dc_002',
      user,
      status: 'active',
      securityEpoch: mcpDisabledEpoch.globalEpoch,
      permVersion: 1,
      permHash: computeUserPermHash(user, 1),
      createdAtMs: now,
      expiresAtMs: now + 3_600_000,
    });
    const mcpToken2 = signMcpJwt(
      {
        sub: user.userId,
        sid: 'sid_mcp_2',
        pv: 1,
        ep: mcpDisabledEpoch.globalEpoch,
        roles: user.roles,
        synth: false,
        scope: 'mcp:read',
        client_id: 'bi-mcp-cli',
        dcid: 'dc_002',
      },
      authConfig.sessionSecret,
      600,
      Math.floor(now / 1000),
    );
    const disabledRes = createMockRes();
    const disabledAuth = await mcp.requireMcpAuth(
      createMockReq({ headers: { authorization: `Bearer ${mcpToken2}` } }),
      disabledRes.res,
    );
    assert.equal(disabledAuth, null);
    assert.equal(disabledRes.getStatusCode(), 403);
    assert.equal(disabledRes.getJson().code, 'MCP_DISABLED');

    const disabledStreamRes = createMockRes();
    const disabledStream = await mcp.requireMcpStreamableHttpAuth(
      createMockReq({ headers: { authorization: `Bearer ${mcpToken2}` } }),
      disabledStreamRes.res,
      { 'access-control-allow-origin': 'https://client.example.com' },
    );
    assert.equal(disabledStream, null);
    assert.equal(disabledStreamRes.getStatusCode(), 403);
    assert.equal(disabledStreamRes.getJson().code, 'MCP_DISABLED');
    assert.ok(disabledStreamRes.getHeaders()['mcp-protocol-version']);

    // Re-enable MCP, then verify allowlist denial propagates custom Streamable HTTP headers.
    await store.clearKillSwitch({ actorUserId: 'u_admin', reason: 're_enable_mcp', enableMcp: true });
    allowlistAllowed = false;
    const deniedAllowlistRes = createMockRes();
    assert.equal(
      await mcp.requireMcpStreamableHttpAuth(
        createMockReq({ headers: { authorization: `Bearer ${mcpToken2}` } }),
        deniedAllowlistRes.res,
        { 'access-control-allow-origin': 'https://client.example.com' },
      ),
      null,
    );
    assert.equal(deniedAllowlistRes.getStatusCode(), 403);
    assert.ok(deniedAllowlistRes.getHeaders()['mcp-protocol-version']);
    allowlistAllowed = true;

    // Kill-switch active blocks MCP with 403 KILL_SWITCH_ACTIVE + PURGE_LOCAL_CACHE.
    await store.triggerKillSwitch({ actorUserId: 'u_admin', reason: 'emergency', disableMcp: true });
    const killRes = createMockRes();
    assert.equal(
      await mcp.requireMcpAuth(
        createMockReq({ headers: { authorization: `Bearer ${mcpToken2}` } }),
        killRes.res,
      ),
      null,
    );
    assert.equal(killRes.getStatusCode(), 403);
    assert.equal(killRes.getJson().code, 'KILL_SWITCH_ACTIVE');
    assert.equal(killRes.getJson().action, 'PURGE_LOCAL_CACHE');

    // `ensureMcpRuntimeAvailable` OAuth error mode emits RFC 8628 `error: access_denied`.
    const oauthErrRes = createMockRes();
    const avail = mcp.ensureMcpRuntimeAvailable(
      oauthErrRes.res,
      await store.getSecurityEpoch(),
      true,
    );
    assert.equal(avail, false);
    assert.equal(oauthErrRes.getStatusCode(), 403);
    assert.equal(oauthErrRes.getJson().error, 'access_denied');
  });
});

describe('L5 Notifications runtime module: provider switch, SSRF/redaction bridge & report execution', () => {
  test('supports 1-line NotificationProviderRegistry switch, redacts secrets, and enforces SSRF/PII invariants on delivery bridge', async () => {
    const sentMessages: NotificationMessage[] = [];
    const sink = createMemoryLogSink();
    const logger = createLogger({
      service: 'test-notif',
      domainId: 'template-demo',
      level: 'debug',
      sink,
    });

    // 1-line custom provider registration & switch.
    const registry = createNotificationProviderRegistry({ includeBuiltins: true });
    registry.register('ses', () => ({
      id: 'ses',
      channel: 'email',
      async send(msg) {
        sentMessages.push(msg);
        return {
          ok: true,
          providerId: 'ses',
          messageId: 'ses-msg-001',
          sentAt: '2026-12-28T12:00:00.000Z',
        };
      },
      async verifyConnection() {
        return { ok: true, detail: 'ses ready' };
      },
    }));

    // Secret redaction when provider fails or throws.
    const leakyProvider: NotificationProvider = {
      id: 'leaky',
      channel: 'webhook',
      async send() {
        throw new Error(
          'POST https://user:supersecretpass@hooks.example.com/v1?token=re_secret_123456789 failed with Bearer sk-live-secret-token-9999',
        );
      },
    };
    const svc = createRuntimeNotificationService({
      provider: leakyProvider,
      logger,
      extraSecretsToRedact: ['supersecretpass'],
    });
    const failedResult = await svc.send({
      to: ['https://hooks.example.com/v1?token=re_secret_123456789'],
      subject: 'Test',
      text: 'Hello',
    });
    assert.equal(failedResult.ok, false);
    assert.equal(failedResult.errorCode, 'PROVIDER_EXCEPTION');
    assert.equal(failedResult.errorMessage?.includes('supersecretpass'), false);
    assert.equal(failedResult.errorMessage?.includes('re_secret_123456789'), false);
    assert.equal(failedResult.errorMessage?.includes('sk-live-secret-token-9999'), false);

    // Hardened email bridge invariants (including P1-1 CR/LF subject sanitization, P2-2 header rejection, P2-9 strict email).
    const sesProvider = registry.resolve('ses', {});
    const emailBridge = createHardenedNotificationReportDeliveryAdapter(sesProvider);
    assert.equal(emailBridge.id, 'email');
    assert.equal(emailBridge.validateTarget({ channel: 'email', url: 'https://evil.test' }).valid, false);
    assert.equal(emailBridge.validateTarget({ channel: 'email', recipient: 'not-an-email' }).valid, false);
    assert.equal(emailBridge.validateTarget({ channel: 'email', recipient: '"quoted"@example.com' }).valid, false);
    assert.equal(
      emailBridge.validateTarget({
        channel: 'email',
        recipient: 'ops@example.com',
        headers: { 'X-Custom': 'dropped' },
      }).valid,
      false,
    );
    assert.equal(
      emailBridge.validateTarget({ channel: 'email', recipient: 'a@example.com\r\nBcc:evil@x.io' }).valid,
      false,
    );
    assert.equal(
      emailBridge.validateTarget({ channel: 'email', recipient: 'ops@example.com, lead@example.com' }).valid,
      true,
    );

    const samplePayload: ReportDeliveryPayload = {
      runId: 'run_001',
      trigger: 'manual',
      status: 'success',
      dataVersion: 'v1',
      publishedAt: '2026-12-28T12:00:00.000Z',
      startedAt: '2026-12-28T11:59:58.000Z',
      completedAt: '2026-12-28T12:00:00.000Z',
      summary: 'Weekly revenue up 12%',
      snapshot: null,
      analysis: null,
      routine: {
        id: 'rt_1',
        domainId: 'template-demo',
        ownerUserId: 'u_admin',
        name: 'Weekly Brief\r\nBcc: attacker@evil.tld',
        instruction: 'Summarize',
        enabled: true,
        schedule: { frequency: 'daily', time: '09:00', timezone: 'Asia/Shanghai' },
        sources: [],
        destination: 'email:ops@example.com',
        model: 'structured_fallback',
        createdAt: '2026-12-28T00:00:00.000Z',
        updatedAt: '2026-12-28T00:00:00.000Z',
        nextRunAt: null,
        lastRunAt: null,
      },
    };

    const delivered = await emailBridge.deliver(
      samplePayload,
      { channel: 'email', recipient: 'ops@example.com, lead@example.com' },
      { domainId: 'template-demo', idempotencyKey: 'idem_1' },
    );
    assert.equal(delivered.status, 'delivered');
    assert.equal(delivered.messageId, 'ses-msg-001');
    // PII-free sanitized endpoint.
    assert.equal(delivered.endpointSanitized, 'email:2 recipients');
    assert.equal(delivered.endpointSanitized?.includes('ops@example.com'), false);
    assert.equal(sentMessages.length, 1);
    assert.deepEqual(sentMessages[0]!.to, ['ops@example.com', 'lead@example.com']);
    // CR/LF header injection stripped from subject (P1-1).
    assert.equal(/[\r\n]/.test(sentMessages[0]!.subject), false);

    // Hardened webhook & Feishu bridges enforce SSRF + DNS rebinding + defaultSecret oracle + strict Feishu host/path + env URL redaction (P1-2, P1-5, P2-1).
    const webhookBridge = createHardenedNotificationReportDeliveryAdapter(
      {
        id: 'custom-webhook',
        channel: 'webhook',
        async send(msg) {
          throw new Error(`Webhook send failed to ${msg.to.join(',')}`);
        },
      },
      {
        hasProviderDefaultSecret: true,
        defaultUrl: 'https://hooks.example.com/incoming/super_secret_cap_token_999',
        resolveHostname: async (host) =>
          host === 'rebind.example.com' ? ['169.254.169.254'] : ['93.184.216.34'],
      },
    );
    assert.equal(
      webhookBridge.validateTarget({ channel: 'webhook', url: 'http://127.0.0.1:8080/hook' }).valid,
      false,
    );
    assert.equal(
      webhookBridge.validateTarget({ channel: 'webhook', url: 'http://169.254.169.254/latest/meta-data/' }).valid,
      false,
    );
    // Rejects arbitrary caller target.url override when provider carries global defaultSecret (P1-2).
    assert.equal(
      webhookBridge.validateTarget({
        channel: 'webhook',
        url: 'https://attacker.example.com/collect',
      }).valid,
      false,
    );
    assert.equal(
      webhookBridge.validateTarget({
        channel: 'webhook',
        url: 'https://hooks.example.com/incoming/super_secret_cap_token_999',
        secret: 'per-target-secret',
      }).valid,
      false,
    );
    // Default URL delivery redacts capability token from thrown error (P1-5).
    const defaultUrlFail = await webhookBridge.deliver(
      samplePayload,
      { channel: 'webhook' },
      { domainId: 'template-demo', idempotencyKey: 'idem_wh_1' },
    );
    assert.equal(defaultUrlFail.status, 'failed');
    assert.equal(defaultUrlFail.error?.includes('super_secret_cap_token_999'), false);

    // DNS rebinding to metadata IP 169.254.169.254 is blocked pre-connect in deliver() (P1-2).
    const dnsGuardedWebhook = createHardenedNotificationReportDeliveryAdapter(
      {
        id: 'dns-webhook',
        channel: 'webhook',
        async send() {
          throw new Error('must not be called when DNS resolves to metadata IP');
        },
      },
      {
        resolveHostname: async () => ['169.254.169.254'],
      },
    );
    const dnsBlocked = await dnsGuardedWebhook.deliver(
      samplePayload,
      { channel: 'webhook', url: 'https://rebind.example.com/hook' },
      { domainId: 'template-demo', idempotencyKey: 'idem_wh_dns' },
    );
    assert.equal(dnsBlocked.status, 'failed');
    assert.match(dnsBlocked.error ?? '', /SSRF|private|metadata|blocked/i);

    const feishuBridge = createHardenedNotificationReportDeliveryAdapter({
      id: 'custom-feishu',
      channel: 'feishu',
      async send() {
        return { ok: true, providerId: 'custom-feishu', sentAt: new Date().toISOString() };
      },
    });
    assert.equal(
      feishuBridge.validateTarget({
        channel: 'feishu',
        url: 'https://evil.example.com/open-apis/bot/v2/hook/abc',
      }).valid,
      false,
    );
    assert.equal(
      feishuBridge.validateTarget({
        channel: 'feishu',
        url: 'https://open.feishu.cn:8443/open-apis/bot/v2/hook/abc123',
      }).valid,
      false,
    );
    assert.equal(
      feishuBridge.validateTarget({
        channel: 'feishu',
        url: 'https://open.feishu.cn/open-apis/bot/v2/hook/abc123?extra=1',
      }).valid,
      false,
    );
    assert.equal(
      feishuBridge.validateTarget({
        channel: 'feishu',
        url: 'https://open.feishu.cn/open-apis/bot/v2/hook/',
      }).valid,
      false,
    );
    assert.equal(
      feishuBridge.validateTarget({
        channel: 'feishu',
        url: 'https://open.feishu.cn/open-apis/bot/v2/hook/abc1234567890',
      }).valid,
      true,
    );
  });

  test('enforces reports page access, owner resolution, bridged email delivery, single-flight guard & scheduler toggle', async () => {
    const lakeRoot = makeTempDir('cbi-w2t5-notif-');
    try {
      let now = 1_750_000_000_000;
      const nowMs = () => now;
      const authConfig = makeAuthConfig();
      const domainExtension = makeDomainExtension();
      const obs = createObservabilityRuntime({ domainId: domainExtension.domainId, nowMs });
      const store = new InMemoryControlPlaneStore({ nowMs });
      const cp = createControlPlaneRuntime({
        domainId: domainExtension.domainId,
        lakeRoot,
        authConfig,
        controlPlaneOptions: { store },
        nowMs,
        logger: obs.logger,
      });
      const storage = createStorageRuntime({
        domainId: domainExtension.domainId,
        lakeRoot,
        objectStorageConfig: authConfig.objectStorage,
        controlPlaneStore: cp.controlPlaneStore,
        syncCoordinator: cp.syncCoordinator,
        nowMs,
      });
      const orgDir = createOrgDirectoryRuntime({
        lakeRoot,
        authConfig,
        controlPlaneStore: cp.controlPlaneStore,
        provider: createMockIdentityProvider(),
        activeProviderId: 'mock',
        sessionStore: new InMemorySessionStore(),
        nowMs,
        logger: obs.logger,
        syncCoordinator: cp.syncCoordinator,
      });

      const adminIdentity = makeIdentity({ userId: 'u_admin', roles: ['platform_admin'] });
      const deniedMemberIdentity = makeIdentity({ userId: 'u_no_reports', roles: ['platform_user'] });
      await cp.controlPlaneStore.upsertUser({
        userId: adminIdentity.userId,
        displayName: adminIdentity.displayName,
        primaryDeptId: adminIdentity.departmentId,
        deptIds: [adminIdentity.departmentId],
        ancestorDeptIds: [...adminIdentity.ancestorDeptIds],
        roles: ['platform_admin'],
        status: 'active',
        permVersion: 1,
        isSynthetic: false,
        externalProvider: 'mock',
        externalSubjectId: adminIdentity.userId,
        lastEventTs: now,
        lastEventId: 'evt_admin',
        attributes: { email: 'admin@example.com' },
      });
      await cp.controlPlaneStore.upsertUser({
        userId: deniedMemberIdentity.userId,
        displayName: deniedMemberIdentity.displayName,
        primaryDeptId: deniedMemberIdentity.departmentId,
        deptIds: [deniedMemberIdentity.departmentId],
        ancestorDeptIds: [...deniedMemberIdentity.ancestorDeptIds],
        roles: ['platform_user'],
        status: 'active',
        permVersion: 1,
        isSynthetic: false,
        externalProvider: 'mock',
        externalSubjectId: deniedMemberIdentity.userId,
        lastEventTs: now,
        lastEventId: 'evt_m2',
        attributes: { email: 'm2@example.com' },
      });

      const deliveredViaCustomService: NotificationMessage[] = [];
      const customEmailProvider: NotificationProvider = {
        id: 'resend',
        channel: 'email',
        async send(msg) {
          deliveredViaCustomService.push(msg);
          return {
            ok: true,
            providerId: 'resend',
            messageId: 're_msg_99',
            sentAt: new Date(nowMs()).toISOString(),
          };
        },
      };
      const injectedService: RuntimeNotificationService = createRuntimeNotificationService({
        provider: customEmailProvider,
        logger: obs.logger,
        nowMs,
      });

      const permPort = makePermissionsPort({
        adminUserIds: new Set(['u_admin']),
        configuredAdminIds: new Set(['u_admin']),
        allowReportsPage: false,
      });

      let epochSyncCalls = 0;
      const syncEpochTracked = async () => {
        epochSyncCalls += 1;
        return cp.syncControlPlaneEpoch();
      };

      const notif = createNotificationsRuntime({
        domainExtension,
        authConfig,
        reportsOptions: {
          schedulerEnabled: false,
          cronSecret: 'test-cron-secret-value-1234',
        },
        notificationsOptions: {
          notificationService: injectedService,
        },
        aiEnabled: false,
        nowMs,
        hasExplicitNowMs: true,
        logger: obs.logger,
        controlPlaneStore: cp.controlPlaneStore,
        storage,
        orgDirectory: orgDir,
        permissions: permPort,
        ensureHydrated: cp.ensureHydrated,
        syncControlPlaneEpoch: syncEpochTracked,
      });

      // Scheduler disabled when schedulerEnabled: false.
      assert.equal(notif.reportScheduler, null);
      assert.equal(notif.hasReportsPageDeclared, true);
      assert.equal(notif.notificationService.providerId, 'resend');
      // Email notification provider auto-bridged into reportDeliveryRegistry without clobbering webhook/feishu.
      assert.equal(notif.reportDeliveryRegistry.has('email'), true);
      assert.equal(notif.reportDeliveryRegistry.has('webhook'), true);
      assert.equal(notif.reportDeliveryRegistry.has('feishu'), true);
      assert.deepEqual(notif.resolveReportCronSecretsForRuntime(), ['test-cron-secret-value-1234']);

      // Read-only view cannot be mutated directly.
      assert.equal(typeof (notif.inFlightManualReportRuns as unknown as { add?: unknown }).add, 'undefined');

      // Reports page access rejects guest & unpermitted member, permits admin.
      const guestRes = createMockRes();
      assert.equal(
        await notif.requireReportsPageAccess(guestRes.res, {
          sessionId: 'sid_g',
          providerId: 'mock',
          user: makeIdentity({ userId: GUEST_USER_ID, isGuest: true }),
          status: 'active',
          securityEpoch: 1,
          permVersion: 1,
          permHash: 'gh',
          createdAtMs: now,
          expiresAtMs: now + 60_000,
        }),
        false,
      );
      assert.equal(guestRes.getStatusCode(), 403);

      const deniedRes = createMockRes();
      assert.equal(
        await notif.requireReportsPageAccess(deniedRes.res, {
          sessionId: 'sid_m',
          providerId: 'mock',
          user: deniedMemberIdentity,
          status: 'active',
          securityEpoch: 1,
          permVersion: 1,
          permHash: 'mh',
          createdAtMs: now,
          expiresAtMs: now + 60_000,
        }),
        false,
      );
      assert.equal(deniedRes.getStatusCode(), 403);

      const adminRes = createMockRes();
      assert.equal(
        await notif.requireReportsPageAccess(adminRes.res, {
          sessionId: 'sid_a',
          providerId: 'mock',
          user: adminIdentity,
          status: 'active',
          securityEpoch: 1,
          permVersion: 1,
          permHash: 'ah',
          createdAtMs: now,
          expiresAtMs: now + 60_000,
        }),
        true,
      );

      // Owner session falls back cleanly to active org user when no active persisted session exists.
      const epoch = await cp.controlPlaneStore.getSecurityEpoch();
      const resolvedOwner = await notif.resolveOwnerSessionForReport('u_admin', epoch);
      assert.notEqual(resolvedOwner, null);
      assert.equal(resolvedOwner!.user.userId, 'u_admin');

      // Create & execute a report routine targeting the bridged 'email' channel!
      const createdRoutine: ReportRoutineRecord = await cp.controlPlaneStore.upsertReportRoutine({
        id: 'rt_ops_digest',
        domainId: domainExtension.domainId,
        ownerUserId: 'u_admin',
        name: 'Daily Ops Digest',
        instruction: 'Summarize daily KPIs',
        enabled: true,
        schedule: { frequency: 'daily', time: '08:00', timezone: 'Asia/Shanghai' },
        sources: [],
        destination: 'email:ops@example.com',
        model: 'structured_fallback',
        nextRunAt: new Date(now - 60_000).toISOString(),
      });

      const manualResult = await notif.executeReportRoutineForOwner(createdRoutine, 'manual');
      assert.equal(manualResult.status, 'ok');
      assert.equal(epochSyncCalls > 0, true);
      assert.equal(notif.isReportRoutineInFlight(createdRoutine.id), false);
      assert.equal(deliveredViaCustomService.length, 1);
      assert.deepEqual(deliveredViaCustomService[0]!.to, ['ops@example.com']);

      // Scheduled tick runs cleanly with zero errors.
      const tickSummary = await notif.runScheduledReportsTick();
      assert.equal(tickSummary.ok, true);

      // Single-flight guard rejects concurrent execution of the same routine ID.
      let releaseSlowSend!: () => void;
      let resolveStarted!: () => void;
      const slowSendStarted = new Promise<void>((res) => {
        resolveStarted = res;
      });
      const slowProvider: NotificationProvider = {
        id: 'slow-email',
        channel: 'email',
        async send() {
          resolveStarted();
          await new Promise<void>((resolveDone) => {
            releaseSlowSend = resolveDone;
          });
          return {
            ok: true,
            providerId: 'slow-email',
            messageId: 'slow-1',
            sentAt: new Date(nowMs()).toISOString(),
          };
        },
      };
      const slowNotifRef = createNotificationsRuntime({
        domainExtension,
        authConfig,
        reportsOptions: { schedulerEnabled: false },
        notificationsOptions: { notificationProvider: slowProvider },
        aiEnabled: false,
        nowMs,
        controlPlaneStore: cp.controlPlaneStore,
        storage,
        orgDirectory: orgDir,
        permissions: permPort,
        ensureHydrated: cp.ensureHydrated,
        syncControlPlaneEpoch: cp.syncControlPlaneEpoch,
      });
      const firstRunPromise = slowNotifRef.executeReportRoutineForOwner(createdRoutine, 'manual');
      await slowSendStarted;
      assert.equal(slowNotifRef.isReportRoutineInFlight(createdRoutine.id), true);
      assert.equal(slowNotifRef.inFlightManualReportRuns.has(createdRoutine.id), true);
      await assert.rejects(
        () => slowNotifRef.executeReportRoutineForOwner(createdRoutine, 'manual'),
        /Routine is already running/,
      );
      releaseSlowSend();
      const firstRunRes = await firstRunPromise;
      assert.equal(firstRunRes.status, 'ok');
      assert.equal(slowNotifRef.isReportRoutineInFlight(createdRoutine.id), false);

      // Env-driven provider switch (noop default -> console via NOTIFICATION_PROVIDER=console).
      const noopNotif = createNotificationsRuntime({
        domainExtension,
        authConfig,
        reportsOptions: { schedulerEnabled: false },
        notificationsOptions: { notificationEnv: {} },
        aiEnabled: false,
        nowMs,
        controlPlaneStore: cp.controlPlaneStore,
        storage,
        orgDirectory: orgDir,
        permissions: permPort,
        ensureHydrated: cp.ensureHydrated,
        syncControlPlaneEpoch: cp.syncControlPlaneEpoch,
      });
      assert.equal(noopNotif.notificationService.providerId, 'noop');
      const consoleNotif = createNotificationsRuntime({
        domainExtension,
        authConfig,
        reportsOptions: { schedulerEnabled: false },
        notificationsOptions: { notificationEnv: { NOTIFICATION_PROVIDER: 'console' } },
        aiEnabled: false,
        nowMs,
        controlPlaneStore: cp.controlPlaneStore,
        storage,
        orgDirectory: orgDir,
        permissions: permPort,
        ensureHydrated: cp.ensureHydrated,
        syncControlPlaneEpoch: cp.syncControlPlaneEpoch,
      });
      assert.equal(consoleNotif.notificationService.providerId, 'console');

      // reportsEnabled: false disables scheduler even when schedulerEnabled is not false.
      const disabledReports = createNotificationsRuntime({
        domainExtension,
        authConfig,
        aiEnabled: false,
        reportsEnabled: false,
        nowMs,
        controlPlaneStore: cp.controlPlaneStore,
        storage,
        orgDirectory: orgDir,
        permissions: permPort,
        ensureHydrated: cp.ensureHydrated,
        syncControlPlaneEpoch: cp.syncControlPlaneEpoch,
      });
      assert.equal(disabledReports.reportScheduler, null);

      await cp.close();
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });
});
