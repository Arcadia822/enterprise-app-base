import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  EnterpriseAppFeatureFlags,
  NotificationProvider,
  PermissionsPolicyConfig,
} from '@local-bi/contracts';
import {
  createMockIdentityProvider,
  createNotificationProviderRegistry,
  createPlatformServer,
  createSsoProviderRegistry,
  createStorageProviderRegistry,
  InMemoryControlPlaneStore,
  InMemoryObjectStorageAdapter,
  resolveAuthConfigFromEnv,
} from '../src/index.ts';
import { createPlatformServerRuntime } from '../src/server/runtime.ts';
import type { ApiDomainExtensionWithBackendSpi } from '../src/server/types.ts';

const TEST_SECRET = 'runtime-dag-facade-test-secret-32b';
const ORIGIN = 'http://localhost:3000';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = resolve(THIS_DIR, '../src/server');
const RUNTIME_DIR = resolve(SERVER_DIR, 'runtime');
const RUNTIME_FACADE_PATH = resolve(SERVER_DIR, 'runtime.ts');

const MODULE_LAYER_MAP: Readonly<Record<string, number>> = {
  'runtime/types.ts': 0,
  'runtime/observability.ts': 0,
  'runtime/control-plane.ts': 1,
  'runtime/storage.ts': 1,
  'runtime/org-directory.ts': 2,
  'runtime/dcdn.ts': 2,
  'runtime/permissions/types.ts': 3,
  'runtime/permissions/admin-guardrails.ts': 3,
  'runtime/permissions/policy-service.ts': 3,
  'runtime/permissions/index.ts': 3,
  'runtime/auth/request-auth.ts': 4,
  'runtime/auth/index.ts': 4,
  'runtime/mcp.ts': 5,
  'runtime/notifications.ts': 5,
  'runtime.ts': 6,
};

function collectTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      results.push(...collectTsFiles(full));
    } else if (entry.endsWith('.ts') && !entry.endsWith('.d.ts')) {
      results.push(full);
    }
  }
  return results.sort();
}

function extractRelativeImportSpecifiers(source: string): string[] {
  const specs = new Set<string>();
  const staticRe = /(?:^|\s)(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/gm;
  for (const match of source.matchAll(staticRe)) {
    const spec = match[1];
    if (spec?.startsWith('.')) {
      specs.add(spec);
    }
  }
  const dynamicRe = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const match of source.matchAll(dynamicRe)) {
    const spec = match[1];
    if (spec?.startsWith('.')) {
      specs.add(spec);
    }
  }
  return Array.from(specs);
}

function resolveImportTarget(fromFile: string, specifier: string): string | null {
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [base, `${base}.ts`, join(base, 'index.ts')];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

function toRelServerPath(absPath: string): string {
  return relative(SERVER_DIR, absPath).split('\\').join('/');
}

function submoduleGroup(relPath: string): string {
  const parts = relPath.split('/');
  if (parts.length >= 3 && parts[0] === 'runtime') {
    return `${parts[0]}/${parts[1]}`;
  }
  return relPath;
}

function makeBiDomainExtension(
  overrides: Partial<ApiDomainExtensionWithBackendSpi> = {},
): ApiDomainExtensionWithBackendSpi {
  return {
    domainId: 'facade-test-bi',
    slices: [
      {
        name: 'summary_cube',
        lakeArtifact: 'summary_cube.json',
        layer: 'layer1_summary',
        wave: 1,
        cerbosResource: 'summary_cube',
        cerbosAction: 'view_summary',
        targetKind: 'summary_cube',
        orderBy: ['id ASC'],
      },
    ],
    columnWhitelists: {
      summary_cube: {
        id: { col: 'id', duckdbType: 'VARCHAR' },
        region: { col: 'region', duckdbType: 'VARCHAR' },
      },
    },
    mcpTools: [
      {
        name: 'get_summary',
        description: 'Read summary metrics',
        readOnly: true,
        inputSchema: { type: 'object', properties: {} },
      },
    ],
    permissionsCatalog: {
      pages: [
        { id: 'overview', group: 'core', label: { zh: '概览', en: 'Overview' } },
        { id: 'reports', group: 'core', label: { zh: '定时报告', en: 'Reports' } },
      ],
      departmentOptions: [],
      dataSources: [
        {
          key: 'summary',
          label: { zh: '汇总', en: 'Summary' },
        },
      ],
    },
    ...overrides,
  };
}

async function startServerForTest(
  domainExtension: ApiDomainExtensionWithBackendSpi,
  extraOptions: Partial<Parameters<typeof createPlatformServer>[0]> = {},
) {
  const lakeRoot = mkdtempSync(join(tmpdir(), 'runtime-dag-test-'));
  const controlPlaneStore = new InMemoryControlPlaneStore();
  const authConfig = resolveAuthConfigFromEnv({
    AUTH_PROVIDER: 'mock',
    AUTH_SESSION_SECRET: TEST_SECRET,
    AUTH_ALLOWED_ORIGINS: ORIGIN,
    COOKIE_SECURE: 'false',
  });
  const server = createPlatformServer({
    domainExtension,
    lakeRoot,
    auth: { config: authConfig },
    controlPlane: { store: controlPlaneStore },
    ...extraOptions,
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Expected TCP server address');
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    lakeRoot,
    controlPlaneStore,
    async close() {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      rmSync(lakeRoot, { recursive: true, force: true });
    },
  };
}

async function loginMockPersona(
  baseUrl: string,
  personaId: 'synth-admin' | 'synth-analyst' | 'synth-viewer' = 'synth-admin',
): Promise<{ readonly accessToken: string; readonly cookie: string }> {
  const res = await fetch(`${baseUrl}/api/auth/mock/login`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: ORIGIN,
    },
    body: JSON.stringify({ personaId }),
  });
  assert.equal(res.status, 200, `Mock login failed with ${res.status}`);
  const body = (await res.json()) as { readonly accessToken: string };
  const setCookie = res.headers.getSetCookie().find((c) => c.startsWith('bi_sid='));
  const cookie = setCookie ? setCookie.split(';', 1)[0]! : '';
  return { accessToken: body.accessToken, cookie };
}

describe('W2-T6: Acyclic Runtime DAG, Thin runtime.ts Facade & Declarative EnterpriseAppConfig Gating', () => {
  test('static 3-color DFS proves 0 circular imports and strict L0 < L1 < L2 < L3 < L4 < L5 < L6 layering across runtime/** and runtime.ts', () => {
    const runtimeFiles = [...collectTsFiles(RUNTIME_DIR), RUNTIME_FACADE_PATH];
    assert.ok(runtimeFiles.length >= 15, `Expected >= 15 runtime modules, found ${runtimeFiles.length}`);

    const knownSet = new Set(runtimeFiles);
    const adjacency = new Map<string, string[]>();

    for (const file of runtimeFiles) {
      const rel = toRelServerPath(file);
      assert.ok(
        rel in MODULE_LAYER_MAP,
        `Unclassified runtime module "${rel}" must be assigned an explicit L0–L6 layer`,
      );
      const fromLayer = MODULE_LAYER_MAP[rel]!;
      const source = readFileSync(file, 'utf8');
      const specs = extractRelativeImportSpecifiers(source);
      const neighbors: string[] = [];

      for (const spec of specs) {
        const resolved = resolveImportTarget(file, spec);
        if (!resolved || !knownSet.has(resolved)) {
          continue;
        }
        const targetRel = toRelServerPath(resolved);
        const targetLayer = MODULE_LAYER_MAP[targetRel]!;
        neighbors.push(targetRel);

        const sameSubmodule =
          fromLayer === targetLayer &&
          (submoduleGroup(rel) === submoduleGroup(targetRel) || targetRel === 'runtime/types.ts');
        assert.ok(
          targetLayer < fromLayer || sameSubmodule,
          `Layer violation: ${rel} (L${fromLayer}) must not import ${targetRel} (L${targetLayer})`,
        );
      }

      adjacency.set(rel, neighbors);
    }

    // Standard 3-color DFS (0 = unvisited, 1 = visiting, 2 = visited)
    const color = new Map<string, 0 | 1 | 2>();
    const stack: string[] = [];

    function dfs(node: string): void {
      color.set(node, 1);
      stack.push(node);
      for (const next of adjacency.get(node) ?? []) {
        const nextColor = color.get(next) ?? 0;
        if (nextColor === 1) {
          const cycleStart = stack.indexOf(next);
          const cyclePath = [...stack.slice(cycleStart), next].join(' -> ');
          assert.fail(`Circular import detected in server/runtime DAG: ${cyclePath}`);
        }
        if (nextColor === 0) {
          dfs(next);
        }
      }
      stack.pop();
      color.set(node, 2);
    }

    for (const node of adjacency.keys()) {
      if ((color.get(node) ?? 0) === 0) {
        dfs(node);
      }
    }

    // Prevent indirect 2-hop cycles through sibling server/*.ts helper modules (P2-5)
    const allowedRuntimeImporters = new Set(['create-platform-server.ts', 'runtime.ts']);
    for (const entry of readdirSync(SERVER_DIR)) {
      if (!entry.endsWith('.ts') || entry.endsWith('.d.ts') || allowedRuntimeImporters.has(entry)) {
        continue;
      }
      const siblingPath = join(SERVER_DIR, entry);
      if (!statSync(siblingPath).isFile()) {
        continue;
      }
      const specs = extractRelativeImportSpecifiers(readFileSync(siblingPath, 'utf8'));
      for (const spec of specs) {
        const resolved = resolveImportTarget(siblingPath, spec);
        if (resolved && knownSet.has(resolved)) {
          assert.fail(
            `Indirect cycle risk: server/${entry} must not import ${toRelServerPath(resolved)}`,
          );
        }
      }
    }
  });

  test('packages/platform-core/src/server/runtime.ts is a thin facade (< 500 lines, down from 4,682 lines)', () => {
    const content = readFileSync(RUNTIME_FACADE_PATH, 'utf8');
    const lineCount = content.split('\n').length;
    assert.ok(
      lineCount < 500,
      `Expected thin runtime.ts facade to be < 500 lines, got ${lineCount} lines`,
    );
    assert.ok(
      lineCount >= 100,
      `Expected runtime.ts facade to compose all L0–L5 modules, got ${lineCount} lines`,
    );
  });

  test('declarative EnterpriseAppConfig gates routes fail-closed (404), skips reportScheduler when reports=false, and always serves /api/meta/domain with features', async () => {
    const ext = makeBiDomainExtension();

    // 1. All optional features disabled via explicit appConfig
    const disabledFlags: EnterpriseAppFeatureFlags = {
      ai: false,
      permissions: false,
      reports: false,
      savedViews: false,
      analytics: false,
      orgDirectory: false,
      dcdn: false,
      privacyMask: true,
      notifications: false,
    };

    const lakeRootDirect = mkdtempSync(join(tmpdir(), 'runtime-dag-sched-'));
    try {
      const rtNoReports = createPlatformServerRuntime({
        domainExtension: ext,
        lakeRoot: lakeRootDirect,
        auth: {
          config: resolveAuthConfigFromEnv({
            AUTH_PROVIDER: 'mock',
            AUTH_SESSION_SECRET: TEST_SECRET,
          }),
        },
        controlPlane: { statePath: null },
        appConfig: { features: { reports: false } },
      });
      assert.equal(rtNoReports.appConfig.features.reports, false);
      assert.equal(
        rtNoReports.reportScheduler,
        null,
        'reportScheduler must not be initialized when features.reports === false',
      );
      await rtNoReports.close();
    } finally {
      rmSync(lakeRootDirect, { recursive: true, force: true });
    }

    const srv = await startServerForTest(ext, {
      appConfig: { features: disabledFlags },
    });
    try {
      const admin = await loginMockPersona(srv.baseUrl, 'synth-admin');
      const authHeaders = { authorization: `Bearer ${admin.accessToken}` };

      // /api/meta/domain MUST ALWAYS remain enabled and expose read-only features snapshot
      const metaRes = await fetch(`${srv.baseUrl}/api/meta/domain`, { headers: authHeaders });
      assert.equal(metaRes.status, 200);
      const metaBody = (await metaRes.json()) as {
        readonly ok: boolean;
        readonly domainId: string;
        readonly aiEnabled: boolean;
        readonly mcpTools: readonly unknown[];
        readonly features: EnterpriseAppFeatureFlags;
      };
      assert.equal(metaBody.ok, true);
      assert.equal(metaBody.domainId, ext.domainId);
      assert.equal(metaBody.aiEnabled, false);
      assert.deepEqual(metaBody.mcpTools, []);
      assert.deepEqual(metaBody.features, disabledFlags);

      // Every disabled feature route group MUST fail closed with 404
      const gatedEndpoints: Array<{ readonly method: string; readonly path: string; readonly feature: string }> = [
        { method: 'GET', path: '/api/mcp/tools', feature: 'ai' },
        { method: 'POST', path: '/mcp', feature: 'ai' },
        { method: 'GET', path: '/agent-guide/agent.md', feature: 'ai' },
        { method: 'POST', path: '/api/auth/device/code', feature: 'ai' },
        { method: 'GET', path: '/api/reports/routines', feature: 'reports' },
        { method: 'GET', path: '/api/reports/channels', feature: 'reports' },
        { method: 'POST', path: '/api/internal/reports/tick', feature: 'reports' },
        { method: 'GET', path: '/api/saved-views', feature: 'savedViews' },
        { method: 'GET', path: '/api/directory/users', feature: 'orgDirectory' },
        { method: 'GET', path: '/api/admin/permissions/config', feature: 'permissions' },
        { method: 'GET', path: '/api/permissions/effective', feature: 'permissions' },
        { method: 'GET', path: '/api/permissions/allowlist', feature: 'permissions' },
        { method: 'GET', path: '/api/datasets/manifest', feature: 'analytics' },
        { method: 'GET', path: '/api/datasets/taxonomy', feature: 'analytics' },
        { method: 'GET', path: '/slices/summary_cube.json', feature: 'analytics' },
        { method: 'POST', path: '/api/analytics/drilldown', feature: 'analytics' },
      ];

      for (const endpoint of gatedEndpoints) {
        const res = await fetch(`${srv.baseUrl}${endpoint.path}`, {
          method: endpoint.method,
          headers: {
            ...authHeaders,
            ...(endpoint.method === 'POST' ? { 'content-type': 'application/json', origin: ORIGIN } : {}),
          },
          ...(endpoint.method === 'POST' ? { body: JSON.stringify({}) } : {}),
        });
        assert.equal(
          res.status,
          404,
          `Expected 404 when features.${endpoint.feature}=false for ${endpoint.method} ${endpoint.path}, got ${res.status}`,
        );
      }

      // Core routes (/api/health, /api/auth/session) remain active
      const healthRes = await fetch(`${srv.baseUrl}/api/health`);
      assert.equal(healthRes.status, 200);
      const sessionRes = await fetch(`${srv.baseUrl}/api/auth/session`, { headers: authHeaders });
      assert.equal(sessionRes.status, 200);
    } finally {
      await srv.close();
    }
  });

  test('savePermissionsConfigMutation clears prunedSliceCache and advances sessionStore policyRevision via onPolicyMutated', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'runtime-dag-perm-'));
    try {
      const controlPlaneStore = new InMemoryControlPlaneStore();
      const rt = createPlatformServerRuntime({
        domainExtension: makeBiDomainExtension(),
        lakeRoot,
        auth: {
          config: resolveAuthConfigFromEnv({
            AUTH_PROVIDER: 'mock',
            AUTH_SESSION_SECRET: TEST_SECRET,
          }),
        },
        controlPlane: { store: controlPlaneStore },
      });

      const epochBefore = await rt.syncControlPlaneEpoch();
      const initialPolicyRev = epochBefore.policyRevision;

      // Seed prunedSliceCache with an entry at the current policyRevision
      const compiledWhere = { allowed: true, sql: '1 = 1', params: [] as const };
      const whereHash = rt.computeEffectiveSliceWhereHash(compiledWhere);
      rt.setPrunedSliceCache('summary_cube|usr_1', {
        bytes: Buffer.from('{"rows":[]}'),
        rowCount: 0,
        byteSize: 11,
        sha256: 'abc123',
        layer: 'layer1_summary',
        allowed: true,
        conditional: false,
        targetKind: 'summary_cube',
        sliceName: 'summary_cube',
        compiledWhere,
        whereHash,
        plan: { kind: 'KIND_ALWAYS_ALLOWED' },
        policyRevision: initialPolicyRev,
        expiresAtMs: rt.nowMs() + 60_000,
      });
      assert.equal(rt.getPrunedSliceCacheSize(), 1);
      assert.ok(rt.getPrunedSliceCache('summary_cube|usr_1', initialPolicyRev, whereHash));

      const adminUser = {
        userId: 'usr_synth_admin',
        displayName: 'Synth Admin',
        departmentId: 'dept_root',
        ancestorDeptIds: ['dept_root'],
        roles: ['platform_admin'] as const,
        permVersion: 1,
        activeSecurityEpoch: epochBefore.globalEpoch,
        isSynthetic: true,
      };
      const session = rt.sessionStore.createSession({
        providerId: 'mock',
        user: adminUser,
        ttlMs: 3_600_000,
      });

      const defaultConfig: PermissionsPolicyConfig = rt.createRuntimeDefaultPermissionsConfig();
      const saved = await rt.savePermissionsConfigMutation({
        nextConfig: {
          ...defaultConfig,
          updatedAt: new Date(rt.nowMs()).toISOString(),
        },
        authed: { session },
        eventAction: 'PERMISSIONS_CONFIG_UPDATE',
        detail: { source: 'runtime-dag-test' },
      });

      assert.ok(
        saved.epochState.policyRevision > initialPolicyRev,
        'Expected policyRevision to advance on savePermissionsConfigMutation',
      );
      assert.equal(
        rt.getPrunedSliceCacheSize(),
        0,
        'savePermissionsConfigMutation must clear prunedSliceCache via onPolicyMutated/syncCoordinator',
      );
      assert.equal(
        rt.getPrunedSliceCache('summary_cube|usr_1', initialPolicyRev, whereHash),
        null,
      );
      assert.equal(
        rt.sessionStore.policyRevision,
        saved.epochState.policyRevision,
        'savePermissionsConfigMutation must apply the new policyRevision to sessionStore',
      );
      await rt.close();
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('multi-replica syncControlPlaneEpoch executes hydration participants in deterministic priority order and invalidates caches before returning', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'runtime-dag-sync-'));
    try {
      const sharedControlPlane = new InMemoryControlPlaneStore();
      const authConfig = resolveAuthConfigFromEnv({
        AUTH_PROVIDER: 'mock',
        AUTH_SESSION_SECRET: TEST_SECRET,
      });
      const ext = makeBiDomainExtension();

      const replicaA = createPlatformServerRuntime({
        domainExtension: ext,
        lakeRoot,
        auth: { config: authConfig },
        controlPlane: { store: sharedControlPlane },
      });
      const replicaB = createPlatformServerRuntime({
        domainExtension: ext,
        lakeRoot,
        auth: { config: authConfig },
        controlPlane: { store: sharedControlPlane },
      });

      // Verify deterministic priority ordering: 10 < 20 < 25 < 30 < 40
      const participants = replicaB.syncCoordinator.listParticipants();
      assert.deepEqual(participants, [
        { id: 'auth-session', priority: 10 },
        { id: 'org-directory', priority: 20 },
        { id: 'storage-pointer', priority: 25 },
        { id: 'permissions-policies', priority: 30 },
        { id: 'dcdn-cache', priority: 40 },
      ]);

      // Hydrate replicaB at baseline epoch and populate its slice cache
      const baseline = await replicaB.syncControlPlaneEpoch();
      const baselineWhere = { allowed: true, sql: '1 = 1', params: [] as const };
      const baselineWhereHash = replicaB.computeEffectiveSliceWhereHash(baselineWhere);
      replicaB.setPrunedSliceCache('summary_cube|replicaB', {
        bytes: Buffer.from('{"rows":[{"id":"1"}]}'),
        rowCount: 1,
        byteSize: 21,
        sha256: 'deadbeef',
        layer: 'layer1_summary',
        allowed: true,
        conditional: false,
        targetKind: 'summary_cube',
        sliceName: 'summary_cube',
        compiledWhere: baselineWhere,
        whereHash: baselineWhereHash,
        plan: { kind: 'KIND_ALWAYS_ALLOWED' },
        policyRevision: baseline.policyRevision,
        expiresAtMs: replicaB.nowMs() + 60_000,
      });
      assert.equal(replicaB.getPrunedSliceCacheSize(), 1);

      // Replica A mutates org directory + permissions policy + bumps epoch in shared control-plane
      await replicaA.ensureHydrated();
      await sharedControlPlane.upsertUser({
        userId: 'usr_replica_sync',
        displayName: 'Replica User',
        primaryDeptId: 'dept_root',
        deptIds: ['dept_root'],
        ancestorDeptIds: ['dept_root'],
        roles: ['platform_user'],
        status: 'active',
        permVersion: 1,
        isSynthetic: false,
        externalProvider: 'mock',
        externalSubjectId: 'usr_replica_sync',
        lastEventTs: replicaA.nowMs(),
        lastEventId: 'evt_replica_1',
      });
      await sharedControlPlane.savePermissionsConfig(
        ext.domainId,
        replicaA.createRuntimeDefaultPermissionsConfig(),
        'usr_synth_admin',
        'REPLICA_POLICY_UPDATE',
      );
      const bumped = await sharedControlPlane.bumpSecurityEpoch({
        actorUserId: 'usr_synth_admin',
        reason: 'replica_sync_test',
      });

      // Replica B syncs against shared control-plane
      const synced = await replicaB.syncControlPlaneEpoch();
      assert.equal(synced.globalEpoch, bumped.globalEpoch);
      assert.equal(synced.policyRevision, bumped.policyRevision);
      assert.equal(
        replicaB.getPrunedSliceCacheSize(),
        0,
        'syncControlPlaneEpoch must invalidate prunedSliceCache before returning on remote epoch/policy advance',
      );
      assert.equal(replicaB.sessionStore.currentSecurityEpoch, bumped.globalEpoch);
      assert.equal(replicaB.sessionStore.policyRevision, bumped.policyRevision);
      assert.equal(replicaB.orgBridge?.hydratedOrgRevision, synced.orgRevision ?? 1);
      assert.ok(
        replicaB.orgStore.getUser('usr_replica_sync'),
        'Replica B must hydrate updated org directory user on syncControlPlaneEpoch',
      );

      await Promise.all([replicaA.close(), replicaB.close()]);
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('wires pluggable SSO, Storage, and Notification ProviderRegistries through EnterpriseAppConfig', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'runtime-dag-providers-'));
    try {
      const ssoRegistry = createSsoProviderRegistry({ includeBuiltins: true });
      ssoRegistry.register('custom-sso', () => ({
        ...createMockIdentityProvider(),
        providerId: 'custom-sso',
      }));

      const storageRegistry = createStorageProviderRegistry({ includeBuiltins: true });
      const customMemStorage = new InMemoryObjectStorageAdapter();
      storageRegistry.register('custom-mem', () => customMemStorage);

      const notifRegistry = createNotificationProviderRegistry({ includeBuiltins: true });
      const sentSubjects: string[] = [];
      const customNotifProvider: NotificationProvider = {
        id: 'custom-notif',
        channel: 'console',
        async send(message) {
          sentSubjects.push(message.subject);
          return {
            ok: true,
            providerId: 'custom-notif',
            messageId: 'msg_custom_1',
            sentAt: new Date().toISOString(),
          };
        },
      };
      notifRegistry.register('custom-notif', () => customNotifProvider);

      const rt = createPlatformServerRuntime({
        domainExtension: makeBiDomainExtension(),
        lakeRoot,
        controlPlane: { statePath: null },
        appConfig: {
          providers: {
            sso: 'custom-sso',
            storage: 'custom-mem',
            notifications: 'custom-notif',
          },
        },
        providers: {
          sso: ssoRegistry,
          storage: storageRegistry,
          notifications: notifRegistry,
        },
      });

      assert.equal(rt.activeProviderId, 'custom-sso');
      assert.equal(rt.objectStorage, customMemStorage);
      assert.equal(rt.notificationProvider.id, 'custom-notif');

      const sendResult = await rt.notificationService.send({
        to: ['ops@example.com'],
        subject: 'Facade Provider Smoke Test',
        text: 'Hello from custom-notif',
      });
      assert.equal(sendResult.ok, true);
      assert.deepEqual(sentSubjects, ['Facade Provider Smoke Test']);
      await rt.close();

      // Explicit features.notifications=false forces noop provider (P2-1) and custom storageRegistry overrides 'local' (P2-2)
      const localOverrideStorage = new InMemoryObjectStorageAdapter();
      const localStorageRegistry = createStorageProviderRegistry({ includeBuiltins: true });
      localStorageRegistry.register('local', () => localOverrideStorage);

      const rtNotifDisabled = createPlatformServerRuntime({
        domainExtension: makeBiDomainExtension(),
        lakeRoot,
        controlPlane: { statePath: null },
        appConfig: {
          features: { notifications: false },
          providers: { notifications: 'custom-notif' },
        },
        providers: {
          storage: localStorageRegistry,
          notifications: notifRegistry,
        },
      });
      assert.equal(rtNotifDisabled.notificationProvider.id, 'noop');
      assert.equal(rtNotifDisabled.objectStorage, localOverrideStorage);
      await rtNotifDisabled.close();

      // Empty allowedOrigins with feishu.redirectUri restricts callback origin strictly to trustedRedirectOrigins (P2-3)
      const rtCallbackGuard = createPlatformServerRuntime({
        domainExtension: makeBiDomainExtension(),
        lakeRoot,
        controlPlane: { statePath: null },
        auth: {
          config: resolveAuthConfigFromEnv({
            AUTH_PROVIDER: 'feishu',
            FEISHU_APP_ID: 'cli_cb_guard',
            FEISHU_APP_SECRET: 'sec_cb_guard',
            FEISHU_REDIRECT_URI: 'https://trusted.example.com/api/auth/feishu/callback',
            AUTH_SESSION_SECRET: TEST_SECRET,
            AUTH_ALLOWED_ORIGINS: '',
            COOKIE_SECURE: 'true',
          }),
        },
      });
      const fakeReq = { headers: {} } as unknown as import('node:http').IncomingMessage;
      assert.equal(
        rtCallbackGuard.resolveFrontendOriginFromCallback(
          fakeReq,
          'https://trusted.example.com/api/auth/feishu/callback',
        ),
        'https://trusted.example.com',
      );
      assert.equal(
        rtCallbackGuard.resolveFrontendOriginFromCallback(
          fakeReq,
          'https://attacker.evil.tld/api/auth/feishu/callback',
        ),
        '',
      );
      await rtCallbackGuard.close();
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });
});
