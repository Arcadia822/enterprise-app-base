import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import type {
  ApiDomainExtension,
  AuthUserIdentity,
  CerbosPrincipal,
  OrgDirectoryDepartmentRecord,
  OrgDirectoryUserRecord,
  SecurityEpochState,
} from '@local-bi/contracts';
import { createLogger, createMemoryLogSink, REDACTED_VALUE } from '@local-bi/logs';
import { resolveAuthConfigFromEnv } from '../src/auth/config.ts';
import { createMockIdentityProvider } from '../src/auth/mock-provider.ts';
import { InMemorySessionStore } from '../src/auth/session-store.ts';
import { InMemoryControlPlaneStore } from '../src/control-plane/index.ts';
import { InMemoryObjectStorageAdapter } from '../src/lake/object-storage.ts';
import {
  createControlPlaneRuntime,
  SYNC_PARTICIPANT_PRIORITY,
} from '../src/server/runtime/control-plane.ts';
import { createDcdnRuntime } from '../src/server/runtime/dcdn.ts';
import { createObservabilityRuntime } from '../src/server/runtime/observability.ts';
import { createOrgDirectoryRuntime } from '../src/server/runtime/org-directory.ts';
import { createStorageRuntime } from '../src/server/runtime/storage.ts';
import type { OnPolicyMutatedCallback } from '../src/server/runtime/types.ts';

const currentFile = fileURLToPath(import.meta.url);
const currentDir = dirname(currentFile);
const RUNTIME_DIR = resolve(currentDir, '../src/server/runtime');

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeBaseAuthConfig(overrides?: Record<string, string | undefined>) {
  return resolveAuthConfigFromEnv({
    AUTH_SESSION_SECRET: 'test-session-secret-with-at-least-32-bytes-len',
    AUTH_JWT_SECRET: 'test-jwt-secret-with-at-least-32-bytes-length!!',
    AUTH_PROVIDER: 'mock',
    ...overrides,
  });
}

function makeMinimalDomainExtension(
  overrides: Partial<ApiDomainExtension> = {},
): ApiDomainExtension {
  return {
    domainId: 'template-demo',
    slices: [],
    columnWhitelists: {
      sales_record: {
        region: { col: 'region', duckdbType: 'VARCHAR' },
        amount: { col: 'amount', duckdbType: 'DOUBLE' },
        owner_id: { col: 'owner_id', duckdbType: 'VARCHAR' },
        secret_col: { col: 'secret_col', duckdbType: 'VARCHAR' },
      },
    },
    ...overrides,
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
  return [...out].sort();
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

describe('runtime base modules: static AST acyclic DAG & layer invariants', () => {
  test('enforces 0 circular imports, pure-type types.ts, and strict L0->L1->L2 layering across server/runtime/*.ts', () => {
    const baseRelFiles = [
      'control-plane.ts',
      'dcdn.ts',
      'observability.ts',
      'org-directory.ts',
      'storage.ts',
      'types.ts',
    ] as const;
    const baseFileSet = new Set<string>(baseRelFiles);
    const files = collectTsFiles(RUNTIME_DIR).filter((f) =>
      baseFileSet.has(relative(RUNTIME_DIR, f).split('\\').join('/')),
    );
    const relFiles = files.map((f) => relative(RUNTIME_DIR, f).split('\\').join('/'));

    assert.deepEqual(relFiles, [...baseRelFiles]);

    const layerByFile: Readonly<Record<string, number>> = {
      'types.ts': 0,
      'observability.ts': 0,
      'control-plane.ts': 1,
      'storage.ts': 1,
      'org-directory.ts': 2,
      'dcdn.ts': 2,
    };

    // Verify types.ts contains zero executable runtime statements and zero sibling runtime imports.
    const typesPath = join(RUNTIME_DIR, 'types.ts');
    const typesSource = ts.createSourceFile(
      typesPath,
      readFileSync(typesPath, 'utf8'),
      ts.ScriptTarget.ES2022,
      true,
      ts.ScriptKind.TS,
    );
    for (const stmt of typesSource.statements) {
      const isAllowedTypeOnlyStmt =
        ts.isInterfaceDeclaration(stmt) ||
        ts.isTypeAliasDeclaration(stmt) ||
        (ts.isImportDeclaration(stmt) && Boolean(stmt.importClause?.isTypeOnly));
      assert.equal(
        isAllowedTypeOnlyStmt,
        true,
        `types.ts must remain pure type declarations without runtime statements`,
      );
    }

    const adjacency = new Map<string, string[]>();
    for (const file of files) {
      const rel = relative(RUNTIME_DIR, file).split('\\').join('/');
      const edges: string[] = [];
      for (const imp of extractRelativeImportSpecifiers(file)) {
        if (!imp.specifier.startsWith('.')) {
          continue;
        }
        const resolvedTarget = resolve(dirname(file), imp.specifier);
        // Must NEVER import the top-level runtime.ts facade from inside runtime/*.ts.
        assert.notEqual(
          resolvedTarget,
          resolve(RUNTIME_DIR, '../runtime.ts'),
          `${rel} must not import ../runtime.ts`,
        );

        if (resolvedTarget.startsWith(`${RUNTIME_DIR}/`)) {
          const targetRel = relative(RUNTIME_DIR, resolvedTarget).split('\\').join('/');
          assert.notEqual(rel, targetRel, `${rel} must not self-import`);
          const srcLayer = layerByFile[rel];
          const dstLayer = layerByFile[targetRel];
          assert.notEqual(srcLayer, undefined);
          assert.notEqual(dstLayer, undefined);
          if (targetRel === 'types.ts') {
            assert.equal(imp.isTypeOnly, true, `${rel} must import types.ts as type-only`);
          } else {
            assert.equal(
              dstLayer! < srcLayer!,
              true,
              `Layer violation: ${rel} (L${srcLayer}) -> ${targetRel} (L${dstLayer})`,
            );
          }
          edges.push(targetRel);
        }
      }
      adjacency.set(rel, edges);
    }

    // Standard 3-color DFS cycle detection (0 = unvisited, 1 = visiting, 2 = visited).
    const color = new Map<string, 0 | 1 | 2>();
    const detectedCycles: string[][] = [];
    const stack: string[] = [];

    const dfs = (node: string): void => {
      color.set(node, 1);
      stack.push(node);
      for (const next of adjacency.get(node) ?? []) {
        const nextColor = color.get(next) ?? 0;
        if (nextColor === 1) {
          const cycleStart = stack.indexOf(next);
          detectedCycles.push([...stack.slice(cycleStart), next]);
        } else if (nextColor === 0) {
          dfs(next);
        }
      }
      stack.pop();
      color.set(node, 2);
    };

    for (const node of adjacency.keys()) {
      if ((color.get(node) ?? 0) === 0) {
        dfs(node);
      }
    }

    assert.deepEqual(detectedCycles, []);
  });
});

describe('L0 observability runtime module', () => {
  test('logs via @local-bi/logs, redacts sensitive metrics/errors, bounds buffer, and encapsulates internal state', () => {
    let now = 1_700_000_000_000;
    const sink = createMemoryLogSink();
    const logger = createLogger({
      service: 'platform-core-test',
      domainId: 'template-demo',
      level: 'debug',
      sink,
      now: () => new Date(now),
    });
    const observedPoints: string[] = [];

    const obs = createObservabilityRuntime({
      domainId: 'template-demo',
      logger,
      nowMs: () => now,
      maxBufferedMetrics: 2,
      onMetric: (pt) => {
        observedPoints.push(pt.name);
      },
    });

    assert.equal(obs.serverStartedAtMs, 1_700_000_000_000);

    obs.emitMetric('  slice.latency_ms  ', 42, {
      route: '/slices/sales',
      authorization: 'Bearer super-secret-token',
      dsn: 'postgres://user:topsecret@db.internal:5432/app',
    });
    obs.emitMetric('ignored.nan', Number.NaN);
    obs.emitMetric('   ', 1);
    now += 500;
    obs.emitMetric('slice.cache_hit', 1, { cached: true });
    now += 500;
    obs.emitMetric('slice.cache_miss', 1, { cached: false });

    // Bounded to 2 entries (oldest evicted).
    const snapshot = obs.getMetricsSnapshot();
    assert.equal(snapshot.length, 2);
    assert.deepEqual(
      snapshot.map((m) => m.name),
      ['slice.cache_hit', 'slice.cache_miss'],
    );
    assert.deepEqual(observedPoints, [
      'slice.latency_ms',
      'slice.cache_hit',
      'slice.cache_miss',
    ]);

    // Mutating returned snapshot must NOT mutate internal closure buffer.
    (snapshot as Array<unknown>).length = 0;
    assert.equal(obs.getMetricsSnapshot().length, 2);

    // Check redaction on sensitive tags & error messages.
    obs.clearMetrics();
    obs.emitMetric('auth.check', 1, {
      token: 'raw-token-value',
      url: 'postgres://admin:hunter2@10.0.0.1:5432/prod',
    });
    const [redactedMetric] = obs.getMetricsSnapshot();
    assert.equal(redactedMetric?.tags.token, REDACTED_VALUE);
    assert.equal(String(redactedMetric?.tags.url).includes('hunter2'), false);

    const err = Object.assign(
      new Error('Failed connecting to postgres://admin:hunter2@10.0.0.1:5432/prod'),
      { code: 'ECONNREFUSED' },
    );
    const summary = obs.logError('db_connect_failed', err, { attempt: 1 });
    assert.equal(summary.code, 'ECONNREFUSED');
    assert.equal(summary.message.includes('hunter2'), false);
    assert.equal(
      sink.entries.some((e) => e.event === 'db_connect_failed'),
      true,
    );

    const healthy = obs.getHealthSnapshot({ checks: { store: 'ok' } });
    assert.equal(healthy.status, 'ok');
    assert.equal(healthy.uptimeMs, 1000);
    assert.equal(healthy.metricsCount, 1);

    const degraded = obs.getHealthSnapshot({ checks: { store: 'ok', cache: 'degraded' } });
    assert.equal(degraded.status, 'degraded');

    // Non-finite maxBufferedMetrics (NaN / Infinity) must fall back to bounded default.
    const nanObs = createObservabilityRuntime({
      domainId: 'template-demo',
      maxBufferedMetrics: Number.NaN,
    });
    for (let i = 0; i < 600; i += 1) {
      nanObs.emitMetric(`m.${i}`, i);
    }
    assert.equal(nanObs.getMetricsSnapshot().length, 512);
  });
});

describe('L1 control-plane runtime module & RuntimeSyncCoordinator', () => {
  test('enforces fail-closed postgres driver check and supports injected domainDb + close()', async () => {
    const lakeRoot = makeTempDir('rt-cp-');
    try {
      const obs = createObservabilityRuntime({ domainId: 'template-demo' });
      const pgAuthConfig = makeBaseAuthConfig({
        CONTROL_PLANE_DRIVER: 'postgres',
        CONTROL_PLANE_PG_URL: 'postgres://app_control_rw:secret@localhost:5432/app',
      });

      assert.throws(
        () =>
          createControlPlaneRuntime({
            domainId: 'template-demo',
            lakeRoot,
            authConfig: pgAuthConfig,
            nowMs: obs.nowMs,
            logger: obs.logger,
          }),
        /CONTROL_PLANE_DRIVER=postgres requires options\.controlPlane\.store/,
      );

      const queries: string[] = [];
      const cp = createControlPlaneRuntime({
        domainId: 'template-demo',
        lakeRoot,
        authConfig: makeBaseAuthConfig(),
        controlPlaneOptions: { statePath: null },
        domainDbOptions: {
          executor: {
            async query<Row = Record<string, unknown>>(sql: string) {
              queries.push(sql);
              return { rows: [] as Row[], rowCount: 0 };
            },
          },
        },
        nowMs: obs.nowMs,
        logger: obs.logger,
      });

      assert.notEqual(cp.domainDb, null);
      await cp.domainDb!.query('SELECT 1 AS ok');
      assert.deepEqual(queries, ['SELECT 1 AS ok']);
      await cp.close();
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('orders participants by priority, retries failed hydration, deduplicates single-flight sync, re-checks after sync, and supports onPolicyMutated', async () => {
    const lakeRoot = makeTempDir('rt-sync-');
    try {
      const now = 1_700_000_000_000;
      const sink = createMemoryLogSink();
      const obs = createObservabilityRuntime({
        domainId: 'template-demo',
        logger: createLogger({ service: 'test', level: 'debug', sink }),
        nowMs: () => now,
      });
      const store = new InMemoryControlPlaneStore({ nowMs: () => now });
      const cp = createControlPlaneRuntime({
        domainId: 'template-demo',
        lakeRoot,
        authConfig: makeBaseAuthConfig(),
        controlPlaneOptions: { store },
        nowMs: obs.nowMs,
        logger: obs.logger,
      });

      // Closure-state encapsulation: internal maps/promises are not leaked.
      assert.equal('hydratePromise' in cp.syncCoordinator, false);
      assert.equal('inFlightByParticipantId' in cp.syncCoordinator, false);

      const events: string[] = [];
      let failFirstHydrate = true;
      let hydratedSessionRev = 1;
      let hydratedOrgRev = 1;
      let appliedEpochCount = 0;
      let cacheInvalidatedCount = 0;

      // Register out of order to verify deterministic priority sorting.
      const unregDcdn = cp.syncCoordinator.registerParticipant({
        id: 'dcdn-cache',
        priority: SYNC_PARTICIPANT_PRIORITY.DCDN_CACHE,
        onInvalidateCache: () => {
          cacheInvalidatedCount += 1;
          events.push('invalidate:dcdn');
        },
      });
      cp.syncCoordinator.registerParticipant({
        id: 'org-directory',
        priority: SYNC_PARTICIPANT_PRIORITY.ORG_DIRECTORY,
        onHydrate: async () => {
          events.push('hydrate:org');
          if (failFirstHydrate) {
            failFirstHydrate = false;
            throw new Error('transient hydrate error');
          }
        },
        needsSync: (epoch) => (epoch.orgRevision ?? 1) > hydratedOrgRev,
        onSyncEpoch: async ({ epochState, invalidateCaches }) => {
          events.push(`sync:org:${epochState.orgRevision}`);
          // Simulate slow async hydrate + compound mutation bumping sessionRevision mid-flight.
          await new Promise((r) => setTimeout(r, 15));
          hydratedOrgRev = epochState.orgRevision ?? hydratedOrgRev;
          await store.bumpSecurityEpoch({
            actorUserId: 'test-admin',
            reason: 'compound_org_sync',
          });
          invalidateCaches();
        },
      });
      cp.syncCoordinator.registerParticipant({
        id: 'session-cache',
        priority: SYNC_PARTICIPANT_PRIORITY.SESSION_CACHE,
        recheckAfterSync: true,
        onHydrate: () => {
          events.push('hydrate:session');
        },
        needsSync: (epoch) => (epoch.sessionRevision ?? 1) > hydratedSessionRev,
        onSyncEpoch: async ({ epochState }) => {
          events.push(`sync:session:${epochState.sessionRevision}`);
          hydratedSessionRev = epochState.sessionRevision ?? hydratedSessionRev;
        },
        onApplyEpoch: (epochState) => {
          appliedEpochCount += 1;
          events.push(`apply:session:ep${epochState.globalEpoch}:pr${epochState.policyRevision}`);
        },
      });

      // Duplicate id must fail fast.
      assert.throws(
        () =>
          cp.syncCoordinator.registerParticipant({
            id: 'dcdn-cache',
            priority: 99,
          }),
        /Duplicate RuntimeSyncParticipant id/,
      );

      // Priority order is strictly ascending regardless of registration order.
      const listed = cp.syncCoordinator.listParticipants();
      assert.deepEqual(
        listed.map((p) => p.id),
        ['session-cache', 'org-directory', 'dcdn-cache'],
      );

      // First hydrate fails -> must NOT poison hydratePromise; second call retries and succeeds.
      await assert.rejects(() => cp.ensureHydrated(), /transient hydrate error/);
      assert.equal(cp.syncCoordinator.isHydrated(), false);

      await Promise.all([cp.ensureHydrated(), cp.ensureHydrated()]);
      assert.equal(cp.syncCoordinator.isHydrated(), true);
      // session-cache already succeeded in attempt 1, so only org-directory retried on attempt 2.
      assert.deepEqual(events, ['hydrate:session', 'hydrate:org', 'hydrate:org']);

      // Late participant with onHydrate registered after initial hydration is still hydrated
      // without re-running already-hydrated participants.
      let lateHydratedCount = 0;
      const unregLate = cp.syncCoordinator.registerParticipant({
        id: 'late-participant',
        priority: 35,
        onHydrate: () => {
          lateHydratedCount += 1;
        },
      });
      assert.equal(cp.syncCoordinator.isHydrated(), false);
      await cp.ensureHydrated();
      assert.equal(lateHydratedCount, 1);
      assert.equal(cp.syncCoordinator.isHydrated(), true);
      unregLate();

      // Advance orgRevision via real control-plane org mutation and trigger 2 concurrent
      // syncControlPlaneEpoch calls: org sync must run single-flight once, invalidate dcdn
      // cache, and trigger session recheck!
      events.length = 0;
      await store.upsertDepartment({
        deptId: 'dept_new',
        parentDeptId: null,
        name: 'New Dept',
        ancestorDeptIds: [],
        externalProvider: 'mock',
        isDeleted: false,
        lastEventTs: now,
        lastEventId: 'evt_dept_new',
        unresolvedParent: false,
      });
      const [epA, epB] = await Promise.all([
        cp.syncControlPlaneEpoch(),
        cp.syncControlPlaneEpoch(),
      ]);
      assert.equal(epA.orgRevision, 2);
      assert.equal(epB.orgRevision, 2);
      assert.deepEqual(
        events.filter((e) => e.startsWith('sync:org:')),
        ['sync:org:2'],
      );
      assert.equal(
        events.some((e) => e.startsWith('sync:session:2')),
        true,
      );
      assert.equal(cacheInvalidatedCount, 1);
      assert.equal(appliedEpochCount, 2);

      // Verify OnPolicyMutatedCallback inversion-of-control contract.
      const appliedFromMutation: SecurityEpochState[] = [];
      const onPolicyMutated: OnPolicyMutatedCallback = (nextEpoch) => {
        cp.syncCoordinator.invalidateCaches();
        appliedFromMutation.push(nextEpoch);
      };
      const nextEpoch = await store.bumpPolicyRevision('test-admin', 'policy_saved');
      await onPolicyMutated(nextEpoch);
      assert.equal(cacheInvalidatedCount, 2);
      assert.deepEqual(appliedFromMutation, [nextEpoch]);

      // Verify idempotent unregister.
      unregDcdn();
      unregDcdn();
      assert.deepEqual(
        cp.syncCoordinator.listParticipants().map((p) => p.id),
        ['session-cache', 'org-directory'],
      );

      // Verify participant without needsSync runs a catch-up pass if epoch advances mid-flight.
      const seenPolicyRevs: number[] = [];
      let bumpedMidFlight = false;
      const unregUnconditional = cp.syncCoordinator.registerParticipant({
        id: 'unconditional-sync',
        priority: 50,
        onSyncEpoch: async ({ epochState }) => {
          seenPolicyRevs.push(epochState.policyRevision);
          if (!bumpedMidFlight) {
            bumpedMidFlight = true;
            await store.bumpPolicyRevision('test-admin', 'mid_flight_bump');
          }
        },
      });
      await cp.syncControlPlaneEpoch();
      assert.equal(seenPolicyRevs.length, 2);
      assert.equal(seenPolicyRevs[1]! > seenPolicyRevs[0]!, true);
      unregUnconditional();
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });
});

describe('L1 storage runtime module', () => {
  test('reads local lake artifacts safely, rejects symlinks and path escapes, and parses report JSON rows', async () => {
    const lakeRoot = makeTempDir('rt-storage-');
    try {
      const domainId = 'template-demo';
      const versionDir = join(lakeRoot, domainId, 'lake', 'v=20261228_01');
      mkdirSync(versionDir, { recursive: true });
      const sliceBytes = Buffer.from(JSON.stringify({ rows: [{ id: 1 }, { id: 2 }] }), 'utf8');
      writeFileSync(join(versionDir, 'sales.json'), sliceBytes);

      const outsideFile = join(lakeRoot, 'outside-secret.json');
      writeFileSync(outsideFile, '{"secret":true}');
      symlinkSync(outsideFile, join(versionDir, 'evil-link.json'));

      const store = new InMemoryControlPlaneStore();
      const storage = createStorageRuntime({
        domainId,
        lakeRoot,
        objectStorageConfig: makeBaseAuthConfig().objectStorage,
        controlPlaneStore: store,
      });

      assert.equal(storage.getResolvedActivePointerIsSynthetic(), true);
      storage.setResolvedActivePointerIsSynthetic(false);
      assert.equal(storage.getResolvedActivePointerIsSynthetic(), false);

      const uninit = await storage.readLakeArtifactBytesIfExists(
        domainId,
        'uninitialized',
        'sales.json',
      );
      assert.deepEqual(uninit, { ok: true, found: false });

      const found = await storage.readLakeArtifactBytesIfExists(
        domainId,
        '20261228_01',
        'sales.json',
      );
      assert.equal(found.ok, true);
      if (found.ok && found.found) {
        assert.deepEqual(storage.parseReportSliceJsonRows(found.bytes), [{ id: 1 }, { id: 2 }]);
      }

      const symlinkBlocked = await storage.readLakeArtifactBytesIfExists(
        domainId,
        '20261228_01',
        'evil-link.json',
      );
      assert.equal(symlinkBlocked.ok, false);
      if (!symlinkBlocked.ok) {
        assert.equal(symlinkBlocked.statusCode, 403);
        assert.equal(symlinkBlocked.reason, 'symlink_rejected');
      }

      const escapeBlocked = await storage.readLakeArtifactBytesIfExists(
        domainId,
        '20261228_01',
        '../../../outside-secret.json',
      );
      assert.equal(escapeBlocked.ok, false);
      if (!escapeBlocked.ok) {
        assert.equal(escapeBlocked.statusCode, 403);
        assert.equal(escapeBlocked.reason, 'realpath_escape_rejected');
      }

      // Unsafe dataVersion segment must be rejected fail-closed before path join.
      const unsafeVersion = await storage.readLakeArtifactBytesIfExists(
        domainId,
        '../outside',
        'sales.json',
      );
      assert.equal(unsafeVersion.ok, false);
      if (!unsafeVersion.ok) {
        assert.equal(unsafeVersion.statusCode, 403);
        assert.equal(unsafeVersion.reason, 'unsafe_storage_key');
      }

      assert.deepEqual(storage.parseReportSliceJsonRows(Buffer.from('not-json', 'utf8')), []);
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('verifies object-storage slices against manifest integrity and integrates with syncCoordinator', async () => {
    const lakeRoot = makeTempDir('rt-storage-obj-');
    try {
      const domainId = 'template-demo';
      const version = '20261228_02';
      const payload = Buffer.from(JSON.stringify([{ amount: 100 }]), 'utf8');
      const sha256 = createHash('sha256').update(payload).digest('hex');

      const objectStorage = new InMemoryObjectStorageAdapter();
      await objectStorage.putObject(`${domainId}/lake/v=${version}/sales.json`, payload, {
        contentType: 'application/json',
      });
      const manifest = {
        domainId,
        dataVersion: version,
        generatedAt: '2026-12-28T00:00:00.000Z',
        isSynthetic: false,
        artifacts: [
          {
            name: 'sales',
            path: 'sales.json',
            rowCount: 1,
            byteSize: payload.byteLength,
            sha256,
            format: 'json',
          },
        ],
      };
      await objectStorage.putObject(
        `${domainId}/lake/v=${version}/release-manifest.json`,
        Buffer.from(JSON.stringify(manifest), 'utf8'),
        { contentType: 'application/json' },
      );
      await objectStorage.putObject(
        `${domainId}/current-pointer.json`,
        Buffer.from(
          JSON.stringify({
            domainId,
            activeVersion: version,
            previousVersion: null,
            switchedAt: '2026-12-28T00:00:00.000Z',
            manifestPath: `${domainId}/lake/v=${version}/release-manifest.json`,
            isSynthetic: false,
          }),
          'utf8',
        ),
        { contentType: 'application/json' },
      );

      const obs = createObservabilityRuntime({ domainId });
      const store = new InMemoryControlPlaneStore();
      const cp = createControlPlaneRuntime({
        domainId,
        lakeRoot,
        authConfig: makeBaseAuthConfig(),
        controlPlaneOptions: { store },
        nowMs: obs.nowMs,
        logger: obs.logger,
      });

      const storage = createStorageRuntime({
        domainId,
        lakeRoot,
        objectStorageConfig: makeBaseAuthConfig().objectStorage,
        objectStorage,
        controlPlaneStore: store,
        syncCoordinator: cp.syncCoordinator,
      });

      await cp.ensureHydrated();
      assert.equal(storage.getCachedActivePointer()?.activeVersion, version);
      assert.equal(storage.getResolvedActivePointerIsSynthetic(), false);

      const verified = await storage.readLakeArtifactBytesIfExists(domainId, version, 'sales.json');
      assert.equal(verified.ok, true);
      assert.equal(verified.ok && verified.found, true);

      // Tamper with slice bytes -> manifest integrity failure (503 MANIFEST_INTEGRITY_ERROR).
      await objectStorage.putObject(
        `${domainId}/lake/v=${version}/sales.json`,
        Buffer.from(JSON.stringify([{ amount: 999999 }]), 'utf8'),
        { contentType: 'application/json' },
      );
      const tampered = await storage.readLakeArtifactBytesIfExists(domainId, version, 'sales.json');
      assert.equal(tampered.ok, false);
      if (!tampered.ok) {
        assert.equal(tampered.statusCode, 503);
        assert.equal(tampered.code, 'MANIFEST_INTEGRITY_ERROR');
      }

      // Sync coordinator cache invalidation clears cached active pointer.
      cp.syncCoordinator.invalidateCaches();
      assert.equal(storage.getCachedActivePointer(), null);
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });
});

describe('L2 org-directory runtime module', () => {
  test('resolves identity tokens, enriches Feishu userId, builds org tree, and deduplicates background reconcile', async () => {
    const lakeRoot = makeTempDir('rt-org-');
    try {
      const now = 1_700_000_000_000;
      const obs = createObservabilityRuntime({ domainId: 'template-demo', nowMs: () => now });
      const store = new InMemoryControlPlaneStore({ nowMs: () => now });
      const authConfig = makeBaseAuthConfig();
      const cp = createControlPlaneRuntime({
        domainId: 'template-demo',
        lakeRoot,
        authConfig,
        controlPlaneOptions: { store },
        nowMs: obs.nowMs,
        logger: obs.logger,
      });

      const departments: OrgDirectoryDepartmentRecord[] = [
        {
          deptId: 'dept_root',
          parentDeptId: null,
          name: 'Company Root',
          ancestorDeptIds: [],
          externalProvider: 'feishu',
          isDeleted: false,
          lastEventTs: now,
          lastEventId: 'evt_root',
          unresolvedParent: false,
        },
        {
          deptId: 'dept_sales',
          parentDeptId: 'dept_root',
          name: 'Sales',
          ancestorDeptIds: ['dept_root'],
          externalProvider: 'feishu',
          isDeleted: false,
          lastEventTs: now,
          lastEventId: 'evt_sales',
          unresolvedParent: false,
        },
        {
          deptId: 'dept_east',
          parentDeptId: 'dept_sales',
          name: 'East Region',
          ancestorDeptIds: ['dept_root', 'dept_sales'],
          externalProvider: 'feishu',
          isDeleted: false,
          lastEventTs: now,
          lastEventId: 'evt_east',
          unresolvedParent: false,
        },
      ];
      const users: OrgDirectoryUserRecord[] = [
        {
          userId: 'feishu:ou_alice_001',
          displayName: 'Alice',
          primaryDeptId: 'dept_east',
          deptIds: ['dept_east'],
          ancestorDeptIds: ['dept_root', 'dept_sales', 'dept_east'],
          externalProvider: 'feishu',
          externalSubjectId: 'ou_alice_001',
          externalIdentities: { feishu: 'ou_alice_001', feishu_open_id: 'ou_alice_001' },
          roles: ['platform_user'],
          permVersion: 1,
          isSynthetic: false,
          status: 'active',
          lastEventTs: now,
          lastEventId: 'evt_alice',
          attributes: { email: 'alice@example.com', open_id: 'ou_alice_001' },
        },
      ];

      const provider = createMockIdentityProvider();
      const sessionStore = new InMemorySessionStore();

      let reconcileInvalidations = 0;
      const org = createOrgDirectoryRuntime({
        lakeRoot,
        authConfig,
        controlPlaneStore: store,
        provider,
        activeProviderId: 'feishu',
        sessionStore,
        nowMs: obs.nowMs,
        logger: obs.logger,
        syncCoordinator: cp.syncCoordinator,
        onReconcileApplied: () => {
          reconcileInvalidations += 1;
        },
      });

      assert.equal(org.orgSnapshotPath, join(lakeRoot, '_platform', 'org-directory.json'));

      for (const dept of departments) {
        org.orgStore.upsertDepartment(dept);
      }
      for (const user of users) {
        org.orgStore.upsertUser(user);
      }

      const matched = org.findOrgUserByIdentityTokens(['ou_alice_001'], org.orgStore, 'feishu');
      assert.equal(matched?.userId, 'feishu:ou_alice_001');

      const info = org.extractOrgUserIdentityInfo(matched!);
      assert.equal(info.openId, 'ou_alice_001');
      assert.equal(info.email, 'alice@example.com');

      const expanded = org.expandUserTokensWithEmails('feishu:ou_alice_001');
      assert.equal(expanded.has('alice@example.com'), true);
      assert.equal(expanded.has('ou_alice_001'), true);

      // Enrich Feishu user ID on login persists into orgStore.
      const baseIdentity: AuthUserIdentity = {
        userId: 'feishu:ou_alice_001',
        displayName: 'Alice',
        email: 'alice@example.com',
        departmentId: 'dept_east',
        ancestorDeptIds: ['dept_root', 'dept_sales', 'dept_east'],
        roles: ['platform_user'],
        activeSecurityEpoch: 1,
        permVersion: 1,
        externalProvider: 'feishu',
        externalSubjectId: 'ou_alice_001',
      };
      const enriched = await org.enrichOrgUserFeishuUserIdOnLogin(baseIdentity, {
        ...baseIdentity,
        attributes: { feishuUserId: 'emp_991' },
      });
      assert.equal(enriched.attributes?.feishuUserId, 'emp_991');
      assert.equal(
        org.orgStore.getUser('feishu:ou_alice_001')?.attributes?.feishuUserId,
        'emp_991',
      );

      // Org tree & department hierarchy path helpers.
      const tree = org.buildOrgTree();
      assert.equal(tree.orgDeptIdToKey.has('dept_east'), true);
      const path = org.resolveDepartmentPath('dept_east');
      assert.deepEqual(path.departmentPath, ['Sales', 'East Region']);

      // Concurrent triggerBackgroundReconcile calls share a single in-flight promise.
      const p1 = org.triggerBackgroundReconcile();
      const p2 = org.triggerBackgroundReconcile();
      assert.equal(p1, p2);
      assert.equal(org.isBackgroundReconcileInFlight(), true);
      await p1;
      assert.equal(org.isBackgroundReconcileInFlight(), false);
      assert.equal(reconcileInvalidations >= 0, true);

      // PostgreSQL mode omits default local snapshotPath unless explicitly configured.
      const pgOrg = createOrgDirectoryRuntime({
        lakeRoot,
        authConfig: makeBaseAuthConfig({
          CONTROL_PLANE_DRIVER: 'postgres',
          CONTROL_PLANE_PG_URL: 'postgres://app_control_rw:secret@localhost:5432/app',
        }),
        controlPlaneStore: store,
        provider,
        activeProviderId: 'feishu',
        sessionStore,
        nowMs: obs.nowMs,
        logger: obs.logger,
      });
      assert.equal(pgOrg.orgSnapshotPath, undefined);
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });
});

describe('L2 dcdn runtime module & L0-L2 end-to-end sync composition', () => {
  test('signs/verifies edge slice URLs, enforces kill-switch/epoch/bypass, encapsulates LRU cache, and prunes JSON slices', async () => {
    const lakeRoot = makeTempDir('rt-dcdn-');
    try {
      const now = 1_700_000_000_000;
      const obs = createObservabilityRuntime({ domainId: 'template-demo', nowMs: () => now });
      const store = new InMemoryControlPlaneStore({ nowMs: () => now });
      const authConfig = makeBaseAuthConfig();
      const cp = createControlPlaneRuntime({
        domainId: 'template-demo',
        lakeRoot,
        authConfig,
        controlPlaneOptions: { store },
        nowMs: obs.nowMs,
        logger: obs.logger,
      });

      const domainExtension = makeMinimalDomainExtension({
        dataSourceCatalog: [
          {
            key: 'sales',
            label: { zh: '销售', en: 'Sales' },
            description: { zh: '销售数据', en: 'Sales data' },
            primaryEntityType: 'sales_record',
            sliceName: 'sales',
            fields: [],
            filterRowsByPrincipal: (rows) => rows.filter((r) => r.region === 'east'),
          },
        ],
      });

      const dcdn = createDcdnRuntime({
        domainExtension,
        authConfig,
        dcdnOptions: { enabled: true },
        nowMs: obs.nowMs,
        isV3PdpWithoutDeclarativePolicy: () => false,
        syncCoordinator: cp.syncCoordinator,
      });

      // Security headers cannot be weakened by extraHeaders (even with different header casing).
      const mergedHeaders = dcdn.buildSliceSecurityHeaders({
        'Cache-Control': 'public, max-age=3600',
        'X-Content-Type-Options': 'sniff',
        'x-slice-version': '20261228_01',
      });
      assert.equal(mergedHeaders['cache-control'], 'private, no-store');
      assert.equal(mergedHeaders['x-content-type-options'], 'nosniff');
      assert.equal(mergedHeaders['Cache-Control'], undefined);
      assert.equal(mergedHeaders['x-slice-version'], '20261228_01');

      // Closure-state encapsulation: internal maps are never leaked.
      assert.equal('prunedSliceCache' in dcdn, false);
      assert.equal('latestCacheKeyByArtifact' in dcdn, false);
      assert.equal(Object.isFrozen(dcdn.sliceSecurityHeaders), true);

      // Edge signing & verification + kill-switch & epoch enforcement.
      const signed = dcdn.signSliceUrl({
        dataVersion: '20261228_01',
        artifactPath: 'sales.json',
        securityEpoch: 1,
        permHash: 'ph_abc123',
        policyRevision: 1,
      });
      const parsed = new URL(`https://edge.example.com${signed.url}`);

      const okEpoch = { globalEpoch: 1, policyRevision: 1, killSwitchActive: false };
      const valid = dcdn.verifySliceSignature({
        dataVersion: '20261228_01',
        artifactPath: 'sales.json',
        searchParams: parsed.searchParams,
        epochState: okEpoch,
      });
      assert.equal(valid.ok, true);

      const killed = dcdn.verifySliceSignature({
        dataVersion: '20261228_01',
        artifactPath: 'sales.json',
        searchParams: parsed.searchParams,
        epochState: { ...okEpoch, killSwitchActive: true },
      });
      assert.equal(killed.ok, false);
      if (!killed.ok) {
        assert.equal(killed.code, 'KILL_SWITCH_ACTIVE');
        assert.equal(killed.action, 'PURGE_LOCAL_CACHE');
      }

      assert.equal(dcdn.isKillSwitchActive({ killSwitchActive: true }), true);
      assert.equal(dcdn.shouldBypassEdgeCache({ epochState: okEpoch }), false);
      assert.equal(
        dcdn.shouldBypassEdgeCache({ epochState: { killSwitchActive: true } }),
        true,
      );
      assert.equal(
        dcdn.shouldBypassEdgeCache({ epochState: okEpoch, isConditionalSlice: true }),
        true,
      );
      assert.equal(dcdn.dcdnMetrics.snapshot().totalRequests, 2);

      // Pruned slice cache: set, hit, miss on revision mismatch, invalidate via syncCoordinator.
      const compiledWhere = { allowed: true as const, sql: '1 = 1', params: [] };
      const whereHash = dcdn.computeEffectiveSliceWhereHash(compiledWhere);
      dcdn.setPrunedSliceCache('sales:v1', {
        bytes: Buffer.from('[]', 'utf8'),
        rowCount: 0,
        byteSize: 2,
        sha256: 'abc',
        layer: 'layer2_row',
        allowed: true,
        conditional: true,
        targetKind: 'sales_record',
        compiledWhere,
        whereHash,
        plan: { kind: 'KIND_ALWAYS_ALLOWED' },
        policyRevision: 1,
        expiresAtMs: now + 60_000,
      });
      assert.equal(dcdn.getPrunedSliceCacheSize(), 1);
      assert.notEqual(dcdn.getPrunedSliceCache('sales:v1', 1, whereHash), null);
      assert.equal(dcdn.getPrunedSliceCache('sales:v1', 2, whereHash), null);

      // Re-populate cache, then wire org-directory + bump orgRevision -> syncControlPlaneEpoch
      // must cascade cache invalidation to dcdn without any circular import!
      dcdn.setPrunedSliceCache('sales:v1', {
        bytes: Buffer.from('[]', 'utf8'),
        rowCount: 0,
        byteSize: 2,
        sha256: 'abc',
        layer: 'layer2_row',
        allowed: true,
        conditional: true,
        targetKind: 'sales_record',
        compiledWhere,
        whereHash,
        plan: { kind: 'KIND_ALWAYS_ALLOWED' },
        policyRevision: 1,
        expiresAtMs: now + 60_000,
      });
      assert.equal(dcdn.getPrunedSliceCacheSize(), 1);

      createOrgDirectoryRuntime({
        lakeRoot,
        authConfig,
        controlPlaneStore: store,
        provider: createMockIdentityProvider(),
        activeProviderId: 'mock',
        sessionStore: new InMemorySessionStore(),
        nowMs: obs.nowMs,
        logger: obs.logger,
        syncCoordinator: cp.syncCoordinator,
      });

      await cp.ensureHydrated();
      await store.upsertDepartment({
        deptId: 'dept_cascade',
        parentDeptId: null,
        name: 'Cascade Dept',
        ancestorDeptIds: [],
        externalProvider: 'mock',
        isDeleted: false,
        lastEventTs: now,
        lastEventId: 'evt_cascade',
        unresolvedParent: false,
      });
      await cp.syncControlPlaneEpoch();
      assert.equal(dcdn.getPrunedSliceCacheSize(), 0);

      // Conditional JSON slice pruning with catalog hook + column exclusion.
      const principal: CerbosPrincipal = {
        id: 'u_member',
        roles: ['platform_user'],
        attr: {
          status: 'active',
          env: 'dev',
          is_synthetic: false,
          primary_dept_id: 'dept_east',
          dept_ids: ['dept_east'],
          ancestor_dept_ids: ['dept_root', 'dept_east'],
          allowed_dept_ids: ['dept_east'],
          allowed_agg_dept_ids: ['dept_east'],
          allowed_menus: ['overview'],
          delegated_user_ids: [],
          allowed_project_ids: [],
          allow_detail_drilldown: true,
          perm_version: 1,
          security_epoch: 1,
          custom: {
            __effectivePermissions: {
              allowedPages: ['overview'],
              variables: {},
              dataSourcePermissions: {},
              permHash: 'ph_1',
              policyRevision: 1,
            },
          },
        },
      };
      const rawJson = Buffer.from(
        JSON.stringify({
          meta: { version: 1 },
          rows: [
            { region: 'east', amount: 100, secret_col: 'hide-me' },
            { region: 'west', amount: 200, secret_col: 'hide-me-too' },
          ],
        }),
        'utf8',
      );
      const pruned = await dcdn.pruneConditionalSliceBytes({
        artifactPath: 'sales.json',
        rawBytes: rawJson,
        targetKind: 'sales_record',
        sliceName: 'sales',
        plan: { kind: 'KIND_ALWAYS_ALLOWED' },
        compiledWhere,
        principal,
        excludedColumns: ['secret_col'],
      });
      assert.equal(pruned.rowCount, 1);
      const parsedPruned = JSON.parse(Buffer.from(pruned.bytes).toString('utf8')) as {
        meta: { version: number };
        rows: Array<Record<string, unknown>>;
      };
      assert.equal(parsedPruned.meta.version, 1);
      assert.deepEqual(parsedPruned.rows, [{ region: 'east', amount: 100 }]);

      // Fail-closed V3 RLS when isV3PdpWithoutDeclarativePolicy returns true and dsPerms is empty.
      const strictDcdn = createDcdnRuntime({
        domainExtension: makeMinimalDomainExtension(),
        authConfig,
        dcdnOptions: { enabled: false },
        nowMs: obs.nowMs,
        isV3PdpWithoutDeclarativePolicy: () => true,
      });
      const deniedWhere = strictDcdn.compileEffectiveWhereWithDataSourceExpressions({
        baseWhere: { allowed: true, sql: '1 = 1', params: [] },
        targetKind: 'sales_record',
        principal: {
          ...principal,
          attr: { ...principal.attr, custom: {} },
        },
      });
      assert.equal(deniedWhere.allowed, false);
      assert.equal(deniedWhere.sql, '1 = 0');
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });
});
