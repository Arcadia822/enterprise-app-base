import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  ApiDomainExtension,
  ColumnWhitelist,
  DomainCerbosPolicyBundle,
  DomainPermissionsCatalog,
  PermAuditChannel,
} from '@local-bi/contracts';
import { PermAuditChannelSchema } from '@local-bi/contracts/schemas';
import { z } from 'zod';
import { resolveAuthConfigFromEnv } from '../src/auth/config.ts';
import type { ServerIdentityOrgProvider } from '../src/auth/provider-types.ts';
import {
  ALLOWED_PERM_AUDIT_CHANNELS,
  ControlPlaneAuditLogger,
  isValidPermAuditChannel,
} from '../src/control-plane/audit.ts';
import { InMemoryControlPlaneStore } from '../src/control-plane/index.ts';
import type { PgPoolLike, PgQueryResult, PgSqlExecutor } from '../src/control-plane/pg-executor.ts';
import { authPermAuditLogInsertSchema } from '../src/control-plane/schema/index.ts';
import {
  computePlatformWebhookHmac,
  createPlatformEventsSubsystem,
  emitDomainEvent,
  emitPlatformEvent,
  InMemoryEventOutboxStore,
  matchesEventPattern,
  OutboxRelay,
  PlatformEventBus,
  SseHub,
  type PgNotifyClientLike,
} from '../src/events/index.ts';
import {
  assertLockTopologyCompatibility,
  computeAdvisoryLockId64,
  createDefaultLockProviderRegistry,
  createLockManager,
  FileLockManager,
  LockTopologyIncompatibleError,
  MemoryLockManager,
  MemoryLockSharedState,
  ORG_SYNC_AUTO_RECONCILE_LEASE_KEY,
  PostgresLockManager,
  resolveDeploymentTopology,
} from '../src/locks/index.ts';
import {
  createDomainRouter,
  createOrgSyncAutoReconcileRunner,
  createPlatformServer,
  DomainRouteShadowingError,
} from '../src/server/create-platform-server.ts';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const TEST_SECRET = 'platform-events-and-leases-test-secret-0123456789abcdef';
const ALLOWED_ORIGIN = 'http://127.0.0.1:3000';

const SAMPLE_WHITELIST: ColumnWhitelist = {
  ledger_row: {
    owner_dept_id: { col: 'attribution_dept', duckdbType: 'VARCHAR' },
    is_synthetic: { col: 'is_synthetic', duckdbType: 'BOOLEAN' },
  },
};

const SAMPLE_CERBOS_BUNDLE: DomainCerbosPolicyBundle = {
  domainId: 'eventsdemo',
  defaultMenus: ['overview'],
  policies: [
    {
      id: 'eventsdemo.bi_dashboard',
      kind: 'resource',
      resource: 'bi_dashboard',
      version: 'default',
      layer: 'layer1_summary',
      rules: [
        {
          id: 'allow-all-active',
          actions: ['*'],
          effect: 'EFFECT_ALLOW',
          roles: ['platform_admin', 'platform_user'],
          condition: { kind: 'principal_attr_eq', attr: 'status', value: 'active' },
        },
      ],
    },
  ],
};

const SAMPLE_PERMISSIONS_CATALOG: DomainPermissionsCatalog = {
  pages: [{ id: 'overview', group: 'overview', label: { zh: '概览', en: 'Overview' } }],
  departmentOptions: [],
  dataSources: [
    {
      key: 'orders',
      label: { zh: '订单', en: 'Orders' },
      supportedActions: ['read', 'create', 'update', 'delete'],
    },
  ],
};

function createTestExtension(
  registerRoutes?: ApiDomainExtension['registerRoutes'],
): ApiDomainExtension {
  return {
    domainId: 'eventsdemo',
    slices: [],
    columnWhitelists: SAMPLE_WHITELIST,
    drilldownConfig: {
      lakeGlob: 'ads/summary.json',
      searchDocColumn: '_search_doc',
      defaultOrderBy: 'id DESC',
    },
    mcpTools: [],
    cerbos: SAMPLE_CERBOS_BUNDLE,
    permissionsCatalog: SAMPLE_PERMISSIONS_CATALOG,
    ...(registerRoutes ? { registerRoutes } : {}),
  };
}

async function loginMockCookie(
  baseUrl: string,
  personaId: 'synth-admin' | 'synth-analyst',
): Promise<{ readonly cookie: string; readonly userId: string }> {
  const res = await fetch(`${baseUrl}/api/auth/mock/login`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: ALLOWED_ORIGIN,
    },
    body: JSON.stringify({ personaId }),
  });
  const rawText = await res.text();
  assert.equal(res.status, 200, `Mock login failed for ${personaId}: ${rawText}`);
  const rawSetCookie = res.headers.get('set-cookie');
  assert.ok(rawSetCookie, 'Expected Set-Cookie header from mock login');
  const body = JSON.parse(rawText) as { user?: { userId?: string } };
  assert.ok(body.user?.userId, 'Expected user.userId from mock login');
  return { cookie: rawSetCookie.split(';')[0]!, userId: body.user.userId };
}

async function startServer(server: ReturnType<typeof createPlatformServer>): Promise<{
  readonly baseUrl: string;
  readonly close: () => Promise<void>;
}> {
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', rejectListen);
      resolveListen();
    });
  });
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections?.();
      }),
  };
}

// ============================================================================
// 1. Pluggable Locks Module (memory, file, postgres) + Topology Guard + Org-Sync Lease
// ============================================================================

describe('1. Pluggable locks module (memory, file, postgres), topology guard, and orgSync.autoReconcile lease', () => {
  test('deployment topology compatibility guard allows all drivers in single-node and fails closed in multi-replica', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'lock-topology-guard-'));
    try {
      assert.equal(resolveDeploymentTopology({}), 'single-node');
      assert.equal(resolveDeploymentTopology({ DEPLOYMENT_TOPOLOGY: 'single-node' }), 'single-node');
      assert.equal(
        resolveDeploymentTopology({ DEPLOYMENT_TOPOLOGY: 'multi-replica' }),
        'multi-replica',
      );
      assert.throws(
        () => resolveDeploymentTopology({ DEPLOYMENT_TOPOLOGY: 'invalid-mode' }),
        /Invalid DEPLOYMENT_TOPOLOGY/,
      );

      // single-node permits single-process, single-host, and multi-node
      assert.doesNotThrow(() =>
        assertLockTopologyCompatibility('single-node', {
          driver: 'memory',
          topologyScope: 'single-process',
        }),
      );
      assert.doesNotThrow(() =>
        assertLockTopologyCompatibility('single-node', {
          driver: 'file',
          topologyScope: 'single-host',
        }),
      );
      assert.doesNotThrow(() =>
        assertLockTopologyCompatibility('single-node', {
          driver: 'sqlite',
          topologyScope: 'single-host',
        }),
      );
      assert.doesNotThrow(() =>
        assertLockTopologyCompatibility('single-node', {
          driver: 'postgres',
          topologyScope: 'multi-node',
        }),
      );

      // multi-replica rejects single-process (memory) and single-host (file, sqlite, pglite) fail-closed
      assert.throws(
        () => createLockManager({ driver: 'memory', deploymentTopology: 'multi-replica' }),
        LockTopologyIncompatibleError,
      );
      assert.throws(
        () =>
          createLockManager({
            driver: 'file',
            lockDir: tmpDir,
            deploymentTopology: 'multi-replica',
          }),
        LockTopologyIncompatibleError,
      );
      for (const localDriver of ['sqlite', 'pglite']) {
        assert.throws(
          () =>
            assertLockTopologyCompatibility('multi-replica', {
              driver: localDriver,
              topologyScope: 'single-host',
            }),
          LockTopologyIncompatibleError,
        );
      }

      // multi-replica accepts postgres (multi-node) and custom multi-node providers (e.g. redis)
      const fakePg: PgSqlExecutor = {
        async query<Row>(): Promise<PgQueryResult<Row>> {
          return { rows: [], rowCount: 0 };
        },
      };
      const pgLock = createLockManager({
        driver: 'postgres',
        pgExecutor: fakePg,
        deploymentTopology: 'multi-replica',
      });
      assert.equal(pgLock.driver, 'postgres');
      assert.equal(pgLock.topologyScope, 'multi-node');

      const customRegistry = createDefaultLockProviderRegistry();
      customRegistry.register('redis-sim', 'multi-node', (opts) => {
        const mem = new MemoryLockManager({ holderId: opts.holderId });
        return {
          driver: 'redis-sim',
          topologyScope: 'multi-node',
          holderId: mem.holderId,
          tryAcquire: mem.tryAcquire.bind(mem),
          renew: mem.renew.bind(mem),
          release: mem.release.bind(mem),
          inspect: mem.inspect.bind(mem),
          withLease: mem.withLease.bind(mem),
          withTransactionLock: mem.withTransactionLock.bind(mem),
        };
      });
      const redisSim = createLockManager({
        registry: customRegistry,
        driver: 'redis-sim',
        deploymentTopology: 'multi-replica',
      });
      assert.equal(redisSim.driver, 'redis-sim');
      assert.equal(redisSim.topologyScope, 'multi-node');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('memory provider: multi-replica lease contention, expiry takeover, renewal, and FIFO withTransactionLock', async () => {
    let clockMs = Date.parse('2026-12-31T08:00:00.000Z');
    const shared = new MemoryLockSharedState();
    const replicaA = createLockManager({
      driver: 'memory',
      sharedMemoryState: shared,
      holderId: 'replica-a',
      nowMs: () => clockMs,
    });
    const replicaB = createLockManager({
      driver: 'memory',
      sharedMemoryState: shared,
      holderId: 'replica-b',
      nowMs: () => clockMs,
    });

    let upstreamCalls = 0;
    const executedBy: string[] = [];

    const runA = createOrgSyncAutoReconcileRunner({
      domainId: 'eventsdemo',
      providerId: 'feishu',
      reconcileIntervalMs: 60_000,
      leaseManager: replicaA,
      triggerReconcile: async () => {
        upstreamCalls += 1;
        executedBy.push('replica-a');
        await new Promise((r) => setTimeout(r, 25));
      },
    });
    const runB = createOrgSyncAutoReconcileRunner({
      domainId: 'eventsdemo',
      providerId: 'feishu',
      reconcileIntervalMs: 60_000,
      leaseManager: replicaB,
      triggerReconcile: async () => {
        upstreamCalls += 1;
        executedBy.push('replica-b');
        await new Promise((r) => setTimeout(r, 25));
      },
    });

    const [resA, resB] = await Promise.all([runA(), runB()]);
    assert.equal(upstreamCalls, 1, 'Exactly one replica must invoke upstream org-sync');
    assert.equal(Number(resA.executed) + Number(resB.executed), 1);
    assert.deepEqual(executedBy, ['replica-a']);

    // Verify neutral default lease key + metadata
    const activeRecord = await replicaA.inspect(ORG_SYNC_AUTO_RECONCILE_LEASE_KEY);
    assert.equal(activeRecord?.holderId, 'replica-a');
    assert.equal(activeRecord?.fenceToken, 1);
    assert.equal(activeRecord?.metadata.domainId, 'eventsdemo');

    // Staggered second replica within same window skips
    clockMs += 5_000;
    const staggeredB = await runB();
    assert.equal(staggeredB.executed, false);
    assert.equal(staggeredB.reason, 'lease_held');
    assert.equal(upstreamCalls, 1);

    // Advance past window TTL -> replica B takes over with fenceToken=2
    clockMs += 60_000;
    const nextWindowB = await runB();
    assert.equal(nextWindowB.executed, true);
    assert.equal(nextWindowB.fenceToken, 2);
    assert.equal(upstreamCalls, 2);

    // Per-key async FIFO transaction mutex + tryOnly busy behavior
    const txOrder: string[] = [];
    const tx1 = replicaA.withTransactionLock('order:100', async () => {
      txOrder.push('tx1-start');
      await new Promise((r) => setTimeout(r, 30));
      txOrder.push('tx1-end');
      return 'v1';
    });
    const txTryBusy = await replicaB.withTransactionLock(
      'order:100',
      async () => 'should-not-run',
      { tryOnly: true },
    );
    assert.equal(txTryBusy.acquired, false);
    const tx2 = replicaB.withTransactionLock('order:100', async () => {
      txOrder.push('tx2-start');
      return 'v2';
    });
    const [r1, r2] = await Promise.all([tx1, tx2]);
    assert.equal(r1.acquired, true);
    assert.equal(r2.acquired, true);
    assert.deepEqual(txOrder, ['tx1-start', 'tx1-end', 'tx2-start']);
  });

  test('file provider: atomic JSON lease files, monotonic fence tokens, TTL takeover, and exclusive lockfile withTransactionLock', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'file-lock-provider-'));
    try {
      let clockMs = Date.parse('2026-12-31T08:30:00.000Z');
      const procA = createLockManager({
        driver: 'file',
        lockDir: tmpDir,
        holderId: 'proc-a',
        nowMs: () => clockMs,
      });
      const procB = new FileLockManager({
        lockDir: tmpDir,
        holderId: 'proc-b',
        nowMs: () => clockMs,
      });
      assert.equal(procA.topologyScope, 'single-host');

      const acqA = await procA.tryAcquire('job:nightly-sync', {
        ttlMs: 10_000,
        metadata: { job: 'nightly' },
      });
      assert.equal(acqA.acquired, true);
      assert.equal(acqA.lease.fenceToken, 1);

      const acqBBlocked = await procB.tryAcquire('job:nightly-sync', { ttlMs: 10_000 });
      assert.equal(acqBBlocked.acquired, false);
      assert.equal(acqBBlocked.currentHolderId, 'proc-a');

      // Renew extends lease_until
      clockMs += 5_000;
      assert.equal(await acqA.lease.renew(10_000), true);
      const stillBlocked = await procB.tryAcquire('job:nightly-sync', { ttlMs: 10_000 });
      assert.equal(stillBlocked.acquired, false);

      // Advance past renewed TTL -> procB takes over with fenceToken=2
      clockMs += 15_000;
      const acqBTakeover = await procB.tryAcquire('job:nightly-sync', { ttlMs: 10_000 });
      assert.equal(acqBTakeover.acquired, true);
      assert.equal(acqBTakeover.lease.fenceToken, 2);

      // Stale holder procA cannot release procB's lease (fence token mismatch)
      assert.equal(await acqA.lease.release(), false);
      assert.equal(await acqBTakeover.lease.release(), true);

      // File-based withTransactionLock mutual exclusion
      const txOrder: string[] = [];
      const firstTx = procA.withTransactionLock('critical:ledger', async () => {
        txOrder.push('a-enter');
        await new Promise((r) => setTimeout(r, 35));
        txOrder.push('a-exit');
        return 1;
      });
      const tryBusy = await procB.withTransactionLock('critical:ledger', async () => 99, {
        tryOnly: true,
      });
      assert.equal(tryBusy.acquired, false);
      const secondTx = procB.withTransactionLock('critical:ledger', async () => {
        txOrder.push('b-enter');
        return 2;
      });
      await Promise.all([firstTx, secondTx]);
      assert.deepEqual(txOrder, ['a-enter', 'a-exit', 'b-enter']);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('postgres provider: atomic control.distributed_leases UPSERT + pg_advisory_xact_lock / pg_try_advisory_xact_lock', async () => {
    const queries: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    let tryLockReturn = true;

    const fakePool: PgPoolLike = {
      async query<Row>(sql: string, params?: readonly unknown[]): Promise<PgQueryResult<Row>> {
        queries.push({ sql, params });
        if (sql.includes('INSERT INTO control.distributed_leases')) {
          return {
            rows: [
              {
                lease_key: String(params?.[0] ?? ''),
                holder_id: String(params?.[1] ?? ''),
                fence_token: 1,
                lease_until: String(params?.[2] ?? ''),
                metadata: JSON.parse(String(params?.[3] ?? '{}')),
                updated_at: String(params?.[4] ?? ''),
              } as unknown as Row,
            ],
            rowCount: 1,
          };
        }
        if (sql.includes('pg_try_advisory_xact_lock')) {
          return {
            rows: [{ acquired: tryLockReturn } as unknown as Row],
            rowCount: 1,
          };
        }
        return { rows: [{ lease_key: 'k' } as unknown as Row], rowCount: 1 };
      },
      async withTransaction<T>(fn: (tx: PgSqlExecutor) => Promise<T>): Promise<T> {
        return fn(this);
      },
    };

    const pgManager = new PostgresLockManager({
      pool: fakePool,
      holderId: 'pod-1',
      nowMs: () => 1_700_000_000_000,
    });
    assert.equal(pgManager.topologyScope, 'multi-node');

    const acq = await pgManager.tryAcquire(ORG_SYNC_AUTO_RECONCILE_LEASE_KEY, {
      ttlMs: 30_000,
      metadata: { domainId: 'eventsdemo' },
    });
    assert.equal(acq.acquired, true);
    assert.equal(acq.lease.fenceToken, 1);
    assert.match(queries[0]!.sql, /INSERT INTO control\.distributed_leases/);
    assert.match(queries[0]!.sql, /ON CONFLICT \(lease_key\) DO UPDATE/);
    assert.match(queries[0]!.sql, /fence_token = control\.distributed_leases\.fence_token \+ 1/);

    // Blocking pg_advisory_xact_lock
    const expectedLockId = computeAdvisoryLockId64('tx:approval:42');
    const txRes = await pgManager.withTransactionLock('tx:approval:42', async () => 'committed', {
      waitTimeoutMs: 2_500,
    });
    assert.equal(txRes.acquired, true);
    assert.equal(txRes.value, 'committed');
    assert.ok(queries.some((q) => q.sql.includes('pg_advisory_xact_lock') && q.params?.[0] === expectedLockId));

    // Non-blocking pg_try_advisory_xact_lock when busy
    tryLockReturn = false;
    const busyRes = await pgManager.withTransactionLock('tx:approval:42', async () => 'never', {
      tryOnly: true,
    });
    assert.equal(busyRes.acquired, false);
    assert.ok(queries.some((q) => q.sql.includes('pg_try_advisory_xact_lock')));
  });

  test('two live createPlatformServer replicas sharing lock state execute autoReconcile only once', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'org-sync-lease-servers-'));
    try {
      const sharedState = new MemoryLockSharedState();
      let reconcileFetches = 0;

      const makeProvider = (): ServerIdentityOrgProvider => ({
        providerId: 'feishu',
        displayName: 'Feishu Mock',
        supportsSso: false,
        supportsOrgSync: true,
        exchangeAuthCodeForSession: async () => {
          throw new Error('unused');
        },
        syncDepartments: async () => {
          reconcileFetches += 1;
          await new Promise((r) => setTimeout(r, 20));
          return [
            {
              deptId: 'dept_root',
              name: 'Root',
              parentDeptId: null,
              ancestorDeptIds: ['dept_root'],
              leaderUserIds: [],
              isDeleted: false,
            },
          ];
        },
        syncUsers: async () => [],
      });

      const authConfig = resolveAuthConfigFromEnv({
        AUTH_SESSION_SECRET: TEST_SECRET,
        AUTH_ALLOWED_ORIGINS: ALLOWED_ORIGIN,
        AUTH_PROVIDER: 'feishu',
        FEISHU_APP_ID: 'cli_test_app',
        FEISHU_APP_SECRET: 'cli_test_secret',
        ORG_SYNC_AUTO_RECONCILE: 'true',
      });

      const serverA = createPlatformServer({
        domainExtension: createTestExtension(),
        lakeRoot: tmpDir,
        auth: { config: authConfig, provider: makeProvider() },
        controlPlane: { store: new InMemoryControlPlaneStore() },
        orgSync: { autoReconcile: true, reconcileIntervalMs: 60_000 },
        orgSyncLease: { driver: 'memory', sharedMemoryState: sharedState, holderId: 'pod-a' },
      });
      const serverB = createPlatformServer({
        domainExtension: createTestExtension(),
        lakeRoot: tmpDir,
        auth: { config: authConfig, provider: makeProvider() },
        controlPlane: { store: new InMemoryControlPlaneStore() },
        orgSync: { autoReconcile: true, reconcileIntervalMs: 60_000 },
        orgSyncLease: { driver: 'memory', sharedMemoryState: sharedState, holderId: 'pod-b' },
      });

      const [startedA, startedB] = await Promise.all([startServer(serverA), startServer(serverB)]);
      try {
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(
          reconcileFetches,
          1,
          'Only one of the two started API replicas should execute autoReconcile',
        );
      } finally {
        await Promise.all([startedA.close(), startedB.close()]);
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// 2. Audit Channel Expansion
// ============================================================================

describe('2. Audit channel expansion', () => {
  test('accepts WORKFLOW, WEBHOOK, SERVICE_ACCOUNT, AUTOMATION across contracts, Drizzle-Zod, and AuditLogger', async () => {
    const newChannels: readonly PermAuditChannel[] = [
      'WORKFLOW',
      'WEBHOOK',
      'SERVICE_ACCOUNT',
      'AUTOMATION',
    ];
    const allExpected = [
      'WEB',
      'MCP',
      'AI_SIDEBAR',
      'REPORT_JOB',
      'ADMIN_API',
      'ORG_SYNC',
      ...newChannels,
    ];

    assert.deepEqual([...ALLOWED_PERM_AUDIT_CHANNELS], allExpected);

    const store = new InMemoryControlPlaneStore();
    const auditLogger = new ControlPlaneAuditLogger(store);

    for (const channel of newChannels) {
      assert.equal(isValidPermAuditChannel(channel), true);
      assert.equal(PermAuditChannelSchema.parse(channel), channel);
      assert.equal(
        authPermAuditLogInsertSchema.safeParse({
          event_action: `TEST_${channel}`,
          channel,
          decision: 'ALLOW',
        }).success,
        true,
      );

      const recorded = await auditLogger.logEvent({
        actorUserId: 'u_system',
        eventAction: `ACTION_${channel}`,
        channel,
        resourceKind: 'events',
        decision: 'ALLOW',
        detail: { channel },
      });
      assert.equal(recorded.channel, channel);
    }

    assert.equal(isValidPermAuditChannel('UNKNOWN_CHANNEL'), false);
    assert.equal(PermAuditChannelSchema.safeParse('UNKNOWN_CHANNEL').success, false);
    assert.equal(
      authPermAuditLogInsertSchema.safeParse({
        event_action: 'BAD',
        channel: 'UNKNOWN_CHANNEL',
        decision: 'ALLOW',
      }).success,
      false,
    );
  });
});

// ============================================================================
// 3. OpenAPI Unification for domainRouter.typedRoute
// ============================================================================

describe('3. OpenAPI unification for domainRouter.typedRoute', () => {
  test('merges domain typedRoute descriptors (full + partial schemas) into GET /api/openapi.json without intercepting domain runtime dispatch', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'openapi-domain-routes-'));
    try {
      const domainRouterUnit = createDomainRouter('eventsdemo');
      assert.throws(
        () => domainRouterUnit.get('/api/inbox/custom', () => {}),
        DomainRouteShadowingError,
      );
      assert.throws(
        () => domainRouterUnit.post('/api/webhooks/custom', () => {}),
        DomainRouteShadowingError,
      );

      const extension = createTestExtension((router) => {
        router.typedRoute({
          method: 'POST',
          path: '/orders/:orderId/approve',
          authz: { kind: 'authenticated' },
          statusCode: 201,
          input: {
            params: z.object({ orderId: z.string().min(1) }),
            query: z.object({ dryRun: z.string().optional() }),
            body: z.object({ comment: z.string().min(1) }),
          },
          output: z.object({
            ok: z.literal(true),
            orderId: z.string(),
            comment: z.string(),
          }),
          handler: async ({ params, body }) => ({
            ok: true as const,
            orderId: params.orderId,
            comment: body.comment,
          }),
        });

        // Partial schema route (omits input & output) must still degrade gracefully into OpenAPI
        router.typedRoute({
          method: 'GET',
          path: '/orders/ping',
          handler: async () => ({ pong: true }),
        });
      });

      const authConfig = resolveAuthConfigFromEnv({
        AUTH_SESSION_SECRET: TEST_SECRET,
        AUTH_ALLOWED_ORIGINS: ALLOWED_ORIGIN,
        AUTH_PROVIDER: 'mock',
      });

      const server = createPlatformServer({
        domainExtension: extension,
        lakeRoot: tmpDir,
        auth: { config: authConfig },
        controlPlane: { store: new InMemoryControlPlaneStore() },
        env: { NODE_ENV: 'development' },
      });

      const { baseUrl, close } = await startServer(server);
      try {
        const specRes = await fetch(`${baseUrl}/api/openapi.json`);
        assert.equal(specRes.status, 200);
        const spec = (await specRes.json()) as {
          openapi: string;
          paths: Record<string, Record<string, Record<string, unknown>>>;
        };
        assert.equal(spec.openapi, '3.1.0');

        assert.ok(spec.paths['/api/inbox']?.get, 'Expected GET /api/inbox in OpenAPI');
        assert.ok(spec.paths['/api/inbox/stream']?.get, 'Expected GET /api/inbox/stream in OpenAPI');
        assert.ok(
          spec.paths['/api/webhooks/in/{hookId}']?.post,
          'Expected POST /api/webhooks/in/{hookId} in OpenAPI',
        );
        assert.ok(
          spec.paths['/api/admin/webhooks/subscriptions']?.post,
          'Expected POST /api/admin/webhooks/subscriptions in OpenAPI',
        );

        const approveOp = spec.paths['/api/domain/orders/{orderId}/approve']?.post;
        assert.ok(approveOp, 'Expected merged domain POST /api/domain/orders/{orderId}/approve');
        assert.equal(approveOp['x-domain-id'], 'eventsdemo');
        assert.ok(approveOp.requestBody, 'Expected JSON requestBody schema on merged domain route');
        assert.ok(
          (approveOp.responses as Record<string, unknown>)?.['201'],
          'Expected 201 response schema',
        );

        const pingOp = spec.paths['/api/domain/orders/ping']?.get;
        assert.ok(pingOp, 'Expected partial-schema domain GET /api/domain/orders/ping');
        assert.equal(pingOp['x-domain-id'], 'eventsdemo');

        const { cookie } = await loginMockCookie(baseUrl, 'synth-analyst');
        const execRes = await fetch(`${baseUrl}/api/domain/orders/ord_42/approve`, {
          method: 'POST',
          headers: {
            cookie,
            origin: ALLOWED_ORIGIN,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ comment: 'Looks good' }),
        });
        assert.equal(execRes.status, 201);
        const execJson = (await execRes.json()) as { ok: boolean; orderId: string; comment: string };
        assert.deepEqual(execJson, { ok: true, orderId: 'ord_42', comment: 'Looks good' });
      } finally {
        await close();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// 4. Event In -> Outbox -> EventBus -> Inbox Projector + SSE + Event Out
// ============================================================================

describe('4. Event In / Out + Transactional Outbox + Bus + Inbox + SSE', () => {
  test('matchesEventPattern, OutboxRelay retry backoff + DLQ, consumer dedup, and emitDomainEvent PG transaction SQL', async () => {
    assert.equal(matchesEventPattern('orders.created', '*'), true);
    assert.equal(matchesEventPattern('orders.created', 'orders.*'), true);
    assert.equal(matchesEventPattern('orders.item.updated', 'orders.*'), true);
    assert.equal(matchesEventPattern('billing.created', 'orders.*'), false);
    assert.equal(matchesEventPattern('webhook.received', 'webhook.received'), true);

    let clockMs = Date.parse('2026-12-31T09:00:00.000Z');
    const outbox = new InMemoryEventOutboxStore({ nowMs: () => clockMs });
    const bus = new PlatformEventBus();

    let flakyAttempts = 0;
    let healthyDeliveries = 0;
    const deadLetters: string[] = [];

    bus.subscribe('consumer.healthy', 'orders.*', () => {
      healthyDeliveries += 1;
    });
    bus.subscribe('consumer.flaky', 'orders.*', () => {
      flakyAttempts += 1;
      throw new Error('downstream temporary failure');
    });

    const relay = new OutboxRelay({
      outboxStores: [outbox],
      bus,
      baseBackoffMs: 1_000,
      nowMs: () => clockMs,
      onDeadLetter: (rec) => deadLetters.push(rec.eventId),
    });

    const enqueued = await emitPlatformEvent(outbox, {
      eventId: 'evt_retry_1',
      eventType: 'orders.created',
      domainId: 'eventsdemo',
      source: 'domain:eventsdemo',
      payload: { orderId: 'o1' },
      maxAttempts: 2,
    });
    assert.equal(enqueued.deduplicated, false);

    const c1 = await relay.relayOnce();
    assert.equal(c1.claimed, 1);
    assert.equal(c1.retried, 1);
    assert.equal(healthyDeliveries, 1);
    assert.equal(flakyAttempts, 1);

    clockMs += 2_000;
    const c2 = await relay.relayOnce();
    assert.equal(c2.claimed, 1);
    assert.equal(c2.deadLettered, 1);
    assert.equal(
      healthyDeliveries,
      1,
      'Healthy consumer must not be re-invoked due to (consumer_id, event_id) dedup',
    );
    assert.equal(flakyAttempts, 2);
    assert.deepEqual(deadLetters, ['evt_retry_1']);

    const dlqRows = await outbox.listByStatus('dead_letter');
    assert.equal(dlqRows.length, 1);
    assert.equal(dlqRows[0]!.eventId, 'evt_retry_1');

    const sqlLog: string[] = [];
    const fakeTx: PgSqlExecutor = {
      async query<Row>(sql: string, params?: readonly unknown[]): Promise<PgQueryResult<Row>> {
        sqlLog.push(sql);
        if (sql.includes('INSERT INTO domain_oltp.event_outbox')) {
          return {
            rows: [
              {
                outbox_id: String(params?.[0]),
                event_id: String(params?.[1]),
                domain_id: String(params?.[2]),
                event_type: String(params?.[3]),
                source: String(params?.[4]),
                aggregate_type: null,
                aggregate_id: null,
                actor_user_id: null,
                payload_json: { amount: 99 },
                metadata_json: {},
                status: 'pending',
                attempts: 0,
                max_attempts: 5,
                next_attempt_at: new Date(clockMs).toISOString(),
                locked_at: null,
                locked_by: null,
                last_error: null,
                occurred_at: new Date(clockMs).toISOString(),
                created_at: new Date(clockMs).toISOString(),
                dispatched_at: null,
              } as unknown as Row,
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 1 };
      },
    };

    const domRes = await emitDomainEvent(fakeTx, {
      eventType: 'orders.paid',
      domainId: 'eventsdemo',
      source: 'domain:eventsdemo',
      payload: { amount: 99 },
    });
    assert.equal(domRes.deduplicated, false);
    assert.ok(sqlLog.some((s) => s.includes('INSERT INTO domain_oltp.event_outbox')));
    assert.ok(sqlLog.some((s) => s.includes('pg_notify')));
  });

  test('full HTTP end-to-end: Event In (HMAC + replay dedup) -> Outbox -> EventBus -> Inbox (coalesce/read/archive) + SSE (live + Last-Event-ID + PG LISTEN) + Event Out (HMAC + SSRF)', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'events-e2e-'));
    try {
      const receivedOutbounds: Array<{
        readonly url: string;
        readonly headers: Record<string, string>;
        readonly body: string;
      }> = [];

      const mockOutboundFetch: typeof fetch = (async (
        url: string | URL | Request,
        init?: RequestInit,
      ) => {
        const headers: Record<string, string> = {};
        if (init?.headers && typeof init.headers === 'object' && !Array.isArray(init.headers)) {
          for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
            headers[k.toLowerCase()] = String(v);
          }
        }
        receivedOutbounds.push({
          url: String(url),
          headers,
          body: typeof init?.body === 'string' ? init.body : '',
        });
        return new Response(JSON.stringify({ received: true }), { status: 200 });
      }) as typeof fetch;

      let nowMs = Date.parse('2026-12-31T10:00:00.000Z');
      const events = createPlatformEventsSubsystem({
        fetchImpl: mockOutboundFetch,
        resolveHostname: async () => ['93.184.216.34'],
        allowPrivateNetworkUrls: false,
        heartbeatIntervalMs: 120,
        nowMs: () => nowMs,
      });

      await events.inboundEndpointStore.upsert({
        hookId: 'github_events',
        domainId: 'eventsdemo',
        name: 'GitHub Hook',
        authMode: 'hmac_sha256',
        secret: 'inbound-hmac-super-secret-0123456789',
        eventTypePrefix: 'webhook.received',
      });
      await events.inboundEndpointStore.upsert({
        hookId: 'ci_bearer',
        domainId: 'eventsdemo',
        name: 'CI Bearer Hook',
        authMode: 'bearer',
        secret: 'ci-bearer-token-0123456789',
        eventTypePrefix: 'webhook.received',
      });

      const controlPlaneStore = new InMemoryControlPlaneStore({ nowMs: () => nowMs });
      const authConfig = resolveAuthConfigFromEnv({
        AUTH_SESSION_SECRET: TEST_SECRET,
        AUTH_ALLOWED_ORIGINS: ALLOWED_ORIGIN,
        AUTH_PROVIDER: 'mock',
      });

      const server = createPlatformServer({
        domainExtension: createTestExtension(),
        lakeRoot: tmpDir,
        auth: { config: authConfig, nowMs: () => nowMs },
        controlPlane: { store: controlPlaneStore },
        events,
      });

      const { baseUrl, close } = await startServer(server);
      try {
        const { cookie: adminCookie } = await loginMockCookie(baseUrl, 'synth-admin');
        const { cookie: analystCookie, userId: analystUserId } = await loginMockCookie(
          baseUrl,
          'synth-analyst',
        );

        // 1. Admin outbound webhook subscription CRUD + SSRF rejection
        const ssrfCreateRes = await fetch(`${baseUrl}/api/admin/webhooks/subscriptions`, {
          method: 'POST',
          headers: {
            cookie: adminCookie,
            origin: ALLOWED_ORIGIN,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            name: 'Blocked Localhost',
            targetUrl: 'http://127.0.0.1:9999/hook',
            eventPatterns: ['webhook.*'],
            signingSecret: 'outbound-signing-secret-123456',
          }),
        });
        assert.equal(
          ssrfCreateRes.status,
          400,
          'Private/loopback targetUrl must be rejected by SSRF guard',
        );

        const createSubRes = await fetch(`${baseUrl}/api/admin/webhooks/subscriptions`, {
          method: 'POST',
          headers: {
            cookie: adminCookie,
            origin: ALLOWED_ORIGIN,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            name: 'External SIEM Sink',
            targetUrl: 'https://hooks.example.com/events',
            eventPatterns: ['webhook.*'],
            signingSecret: 'outbound-signing-secret-123456',
          }),
        });
        assert.equal(createSubRes.status, 201);
        const createdSub = (await createSubRes.json()) as {
          ok: true;
          subscription: { id: string; signingSecretPresent: boolean; signingSecret?: string };
        };
        assert.equal(createdSub.subscription.signingSecretPresent, true);
        assert.equal('signingSecret' in createdSub.subscription, false);

        const listSubsRes = await fetch(`${baseUrl}/api/admin/webhooks/subscriptions`, {
          headers: { cookie: adminCookie },
        });
        assert.equal(listSubsRes.status, 200);
        const listedSubs = (await listSubsRes.json()) as { subscriptions: readonly unknown[] };
        assert.equal(listedSubs.subscriptions.length, 1);

        // 2. Open SSE stream before firing inbound webhook
        const sseAbort = new AbortController();
        const sseRes = await fetch(`${baseUrl}/api/inbox/stream`, {
          headers: { cookie: analystCookie },
          signal: sseAbort.signal,
        });
        assert.equal(sseRes.status, 200);
        assert.match(sseRes.headers.get('content-type') ?? '', /text\/event-stream/);
        assert.equal(sseRes.headers.get('x-accel-buffering'), 'no');
        const sseReader = sseRes.body!.getReader();
        const decoder = new TextDecoder();

        const readSseUntil = async (
          predicate: (acc: string) => boolean,
          timeoutMs = 2_000,
        ): Promise<string> => {
          let buf = '';
          const deadline = Date.now() + timeoutMs;
          while (Date.now() < deadline) {
            const readPromise = sseReader.read();
            const timeoutPromise = new Promise<{ done: true; value: undefined }>((r) =>
              setTimeout(
                () => r({ done: true, value: undefined }),
                Math.max(20, deadline - Date.now()),
              ),
            );
            const chunk = await Promise.race([readPromise, timeoutPromise]);
            if (chunk.value) {
              buf += decoder.decode(chunk.value, { stream: true });
              if (predicate(buf)) {
                return buf;
              }
            }
            if (chunk.done) {
              break;
            }
          }
          return buf;
        };

        // 3. Event In: invalid HMAC -> 401
        const badSigRes = await fetch(`${baseUrl}/api/webhooks/in/github_events`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-webhook-signature':
              'sha256=0000000000000000000000000000000000000000000000000000000000000000',
          },
          body: JSON.stringify({ title: 'Bad' }),
        });
        assert.equal(badSigRes.status, 401);

        // 4. Event In: valid HMAC -> 202 -> Outbox -> EventBus -> Inbox + SSE + Event Out
        const tsSec = String(Math.floor(nowMs / 1000));
        const body1 = JSON.stringify({
          eventType: 'deploy_alert',
          title: 'Deploy succeeded',
          body: 'Release v42 rolled out',
          severity: 'success',
          dedupGroupKey: 'deploy:v42',
          targetUserIds: [analystUserId],
        });
        const sig1 = computePlatformWebhookHmac(
          'inbound-hmac-super-secret-0123456789',
          body1,
          tsSec,
        );

        const hookRes1 = await fetch(`${baseUrl}/api/webhooks/in/github_events`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-webhook-timestamp': tsSec,
            'x-webhook-signature': `sha256=${sig1}`,
            'x-webhook-id': 'dlv_001',
          },
          body: body1,
        });
        assert.equal(hookRes1.status, 202);
        const hookJson1 = (await hookRes1.json()) as {
          ok: true;
          accepted: boolean;
          deduplicated: boolean;
          eventId: string;
        };
        assert.equal(hookJson1.accepted, true);
        assert.equal(hookJson1.deduplicated, false);

        // Replay protection
        const replayRes = await fetch(`${baseUrl}/api/webhooks/in/github_events`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-webhook-timestamp': tsSec,
            'x-webhook-signature': `sha256=${sig1}`,
            'x-webhook-id': 'dlv_001',
          },
          body: body1,
        });
        assert.equal(replayRes.status, 200);
        const replayJson = (await replayRes.json()) as { deduplicated: boolean; accepted: boolean };
        assert.equal(replayJson.deduplicated, true);
        assert.equal(replayJson.accepted, false);

        // Verify live SSE frame
        const sseText = await readSseUntil(
          (s) => s.includes('event: inbox.item') && s.includes('Deploy succeeded'),
        );
        assert.match(sseText, /event: inbox\.item/);
        assert.match(sseText, /Deploy succeeded/);
        const idMatch = /^id: (.+)$/m.exec(sseText);
        assert.ok(idMatch, 'SSE frame must carry id: for Last-Event-ID replay');
        const firstSseEventId = idMatch[1]!.trim();
        sseAbort.abort();
        await sseReader.cancel().catch(() => {});

        // Verify Event Out HMAC-signed webhook delivery (exactly once despite replay)
        assert.equal(receivedOutbounds.length, 1);
        const outbound = receivedOutbounds[0]!;
        assert.equal(outbound.url, 'https://hooks.example.com/events');
        assert.equal(outbound.headers['x-platform-event-type'], 'webhook.received.deploy_alert');
        const expectedOutSig = computePlatformWebhookHmac(
          'outbound-signing-secret-123456',
          outbound.body,
          outbound.headers['x-platform-timestamp'],
        );
        assert.equal(outbound.headers['x-platform-signature'], `sha256=${expectedOutSig}`);

        // 5. Event In via Bearer auth with SAME dedupGroupKey -> coalesces Inbox item (occurrenceCount=2)
        nowMs += 1_000;
        const body2 = JSON.stringify({
          eventType: 'deploy_alert',
          title: 'Deploy verified',
          body: 'Health checks green',
          dedupGroupKey: 'deploy:v42',
          targetUserIds: [analystUserId],
        });
        const hookRes2 = await fetch(`${baseUrl}/api/webhooks/in/ci_bearer`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer ci-bearer-token-0123456789',
            'x-webhook-id': 'dlv_002',
          },
          body: body2,
        });
        assert.equal(hookRes2.status, 202);

        // Verify Last-Event-ID SSE replay catches event #2 immediately on reconnect
        const replayAbort = new AbortController();
        const replaySseRes = await fetch(`${baseUrl}/api/inbox/stream`, {
          headers: {
            cookie: analystCookie,
            'last-event-id': firstSseEventId,
          },
          signal: replayAbort.signal,
        });
        assert.equal(replaySseRes.status, 200);
        const replayReader = replaySseRes.body!.getReader();
        let replayBuf = '';
        for (let i = 0; i < 4; i += 1) {
          const chunk = await replayReader.read();
          if (chunk.value) {
            replayBuf += decoder.decode(chunk.value, { stream: true });
          }
          if (replayBuf.includes('Deploy verified')) {
            break;
          }
        }
        assert.match(replayBuf, /Deploy verified/);
        replayAbort.abort();
        await replayReader.cancel().catch(() => {});

        // 6. Inbox REST API: list -> coalesced item -> read -> read-all -> archive
        const inboxListRes = await fetch(`${baseUrl}/api/inbox`, {
          headers: { cookie: analystCookie },
        });
        assert.equal(inboxListRes.status, 200);
        const inboxList = (await inboxListRes.json()) as {
          ok: true;
          unreadCount: number;
          total: number;
          items: Array<{ id: string; occurrenceCount: number; title: string; status: string }>;
        };
        assert.equal(inboxList.total, 1, 'Coalesced dedupGroupKey should produce 1 inbox item');
        assert.equal(inboxList.unreadCount, 1);
        assert.equal(inboxList.items[0]!.occurrenceCount, 2);
        assert.equal(inboxList.items[0]!.title, 'Deploy verified');

        const itemId = inboxList.items[0]!.id;
        const readRes = await fetch(`${baseUrl}/api/inbox/${itemId}/read`, {
          method: 'POST',
          headers: { cookie: analystCookie, origin: ALLOWED_ORIGIN },
        });
        assert.equal(readRes.status, 200);
        const readJson = (await readRes.json()) as { item: { status: string; readAt: string | null } };
        assert.equal(readJson.item.status, 'read');
        assert.ok(readJson.item.readAt);

        const readAllRes = await fetch(`${baseUrl}/api/inbox/read-all`, {
          method: 'POST',
          headers: { cookie: analystCookie, origin: ALLOWED_ORIGIN },
        });
        assert.equal(readAllRes.status, 200);

        const archiveRes = await fetch(`${baseUrl}/api/inbox/${itemId}/archive`, {
          method: 'POST',
          headers: { cookie: analystCookie, origin: ALLOWED_ORIGIN },
        });
        assert.equal(archiveRes.status, 200);
        const archiveJson = (await archiveRes.json()) as { item: { status: string } };
        assert.equal(archiveJson.item.status, 'archived');

        // 7. Delete outbound subscription (admin)
        const delSubRes = await fetch(
          `${baseUrl}/api/admin/webhooks/subscriptions/${createdSub.subscription.id}`,
          {
            method: 'DELETE',
            headers: { cookie: adminCookie, origin: ALLOWED_ORIGIN },
          },
        );
        assert.equal(delSubRes.status, 200);

        // 8. Verify WEBHOOK audit channel entries were persisted
        const audits = await controlPlaneStore.listAuditLogs({ channel: 'WEBHOOK' });
        assert.ok(audits.length >= 3, `Expected WEBHOOK audit logs, got ${audits.length}`);
      } finally {
        events.close();
        await close();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('SseHub PG LISTEN platform_events bridge forwards notifications across replicas', async () => {
    const hub = new SseHub({ heartbeatIntervalMs: 50_000 });
    const listenedSql: string[] = [];
    const listenerHolder: {
      cb?: (msg: { readonly channel: string; readonly payload?: string }) => void;
    } = {};

    const fakePgClient: PgNotifyClientLike = {
      async query(sql: string) {
        listenedSql.push(sql);
      },
      on(_event, listener) {
        listenerHolder.cb = listener;
      },
      removeListener() {
        listenerHolder.cb = undefined;
      },
    };

    const receivedWakeups: Record<string, unknown>[] = [];
    await hub.attachPgListener(fakePgClient, {
      onPlatformNotification: (payload) => receivedWakeups.push(payload),
    });
    assert.deepEqual(listenedSql, ['LISTEN platform_events;']);

    const ac = new AbortController();
    const res = hub.createStreamResponse({
      domainId: 'eventsdemo',
      userId: 'u_alice',
      signal: ac.signal,
    });
    const reader = res.body!.getReader();
    const dec = new TextDecoder();

    listenerHolder.cb?.({
      channel: 'platform_events',
      payload: JSON.stringify({
        sseId: 'pg_evt_99',
        sseEvent: 'inbox.item',
        domainId: 'eventsdemo',
        userId: 'u_alice',
        data: { title: 'Cross-replica alert' },
      }),
    });

    let streamData = '';
    for (let i = 0; i < 3; i += 1) {
      const chunk = await reader.read();
      if (chunk.value) {
        streamData += dec.decode(chunk.value, { stream: true });
      }
      if (streamData.includes('Cross-replica alert')) {
        break;
      }
    }
    assert.equal(receivedWakeups.length, 1);
    assert.match(streamData, /id: pg_evt_99/);
    assert.match(streamData, /Cross-replica alert/);

    ac.abort();
    hub.close();
  });
});

// ============================================================================
// 5. Migration SQL static & isolation verification
// ============================================================================

describe('5. Migration 0013 and domain 0003 SQL static isolation verification', () => {
  test('0013_platform_events_and_leases.sql and 0003_domain_event_outbox.sql enforce least-privilege schema isolation', () => {
    const controlSql = readFileSync(
      join(REPO_ROOT, 'db', 'migrations', '0013_platform_events_and_leases.sql'),
      'utf8',
    );
    const domainSql = readFileSync(
      join(REPO_ROOT, 'db', 'domain-migrations', '0003_domain_event_outbox.sql'),
      'utf8',
    );

    for (const table of [
      'control.distributed_leases',
      'control.event_outbox',
      'control.event_consumer_dedup',
      'control.inbox_items',
      'control.webhook_inbound_endpoints',
      'control.webhook_outbound_subscriptions',
    ]) {
      assert.ok(controlSql.includes(`CREATE TABLE IF NOT EXISTS ${table}`), `Missing ${table}`);
      assert.ok(
        controlSql.includes(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO app_control_rw`),
        `Missing app_control_rw grant for ${table}`,
      );
      assert.ok(
        controlSql.includes(`REVOKE ALL PRIVILEGES ON ${table} FROM app_domain_rw`),
        `Missing app_domain_rw revoke for ${table}`,
      );
    }

    for (const channel of ['WORKFLOW', 'WEBHOOK', 'SERVICE_ACCOUNT', 'AUTOMATION']) {
      assert.ok(controlSql.includes(`'${channel}'`), `Missing audit channel ${channel} in 0013`);
    }

    assert.ok(domainSql.includes('CREATE TABLE IF NOT EXISTS domain_oltp.event_outbox'));
    assert.ok(
      domainSql.includes(
        'GRANT SELECT, INSERT, UPDATE, DELETE ON domain_oltp.event_outbox TO app_domain_rw',
      ),
    );
    assert.ok(
      domainSql.includes('REVOKE ALL PRIVILEGES ON domain_oltp.event_outbox FROM app_control_rw'),
    );
    assert.equal(
      domainSql.includes('control.'),
      false,
      'Domain migration must never touch control schema',
    );
  });
});
