import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  ApiDomainExtension,
  ApiErrorEnvelope,
  ColumnWhitelist,
  DomainCerbosPolicyBundle,
  SavedViewDeleteResponse,
  SavedViewReorderResponse,
  SavedViewsListResponse,
  SavedViewUpsertResponse,
} from '@local-bi/contracts';
import {
  FileControlPlaneStore,
  InMemoryControlPlaneStore,
  SavedViewNotFoundError,
  SavedViewOwnershipError,
  createPlatformServer,
  loadControlPlaneMigrations,
  resolveAuthConfigFromEnv,
} from '../src/index.ts';

const TEST_SECRET = 'cbi88-saved-views-test-secret-0123456789abcdef';
const ORIGIN = 'http://127.0.0.1:3000';

const SAMPLE_WHITELIST: ColumnWhitelist = {
  ledger_row: {
    owner_dept_id: { col: 'attribution_dept', duckdbType: 'VARCHAR' },
    is_synthetic: { col: 'is_synthetic', duckdbType: 'BOOLEAN' },
  },
};

const SAMPLE_CERBOS_BUNDLE: DomainCerbosPolicyBundle = {
  domainId: 'sample',
  defaultMenus: ['overview'],
  policies: [
    {
      id: 'sample.ledger_row',
      kind: 'resource',
      resource: 'ledger_row',
      version: 'default',
      layer: 'layer2_row',
      rules: [
        {
          id: 'allow-admin',
          actions: ['*'],
          effect: 'EFFECT_ALLOW',
          roles: ['platform_admin'],
          condition: { kind: 'principal_attr_eq', attr: 'status', value: 'active' },
        },
        {
          id: 'allow-user',
          actions: ['view_detail'],
          effect: 'EFFECT_ALLOW',
          roles: ['platform_user'],
          condition: { kind: 'principal_attr_eq', attr: 'status', value: 'active' },
        },
      ],
    },
  ],
};

function createSampleExtension(): ApiDomainExtension {
  return {
    domainId: 'sample',
    slices: [
      {
        name: 'summary_cube',
        lakeArtifact: 'ads/summary_cube.json',
        wave: 1,
        cerbosResource: 'bi_dashboard',
        cerbosAction: 'view_agg_cube',
        targetKind: 'ledger_row',
        orderBy: ['biz_month'],
      },
    ],
    columnWhitelists: SAMPLE_WHITELIST,
    drilldownConfig: {
      lakeGlob: 'dwd/biz_month=*/part-*.json',
      searchDocColumn: '_search_doc',
      defaultOrderBy: 'biz_date DESC',
    },
    mcpTools: [
      {
        name: 'query_summary',
        description: 'Read summary metrics',
        readOnly: true,
        sliceName: 'summary_cube',
        inputSchema: { type: 'object', properties: {} },
      },
    ],
    cerbos: SAMPLE_CERBOS_BUNDLE,
  };
}

function seedLake(lakeRoot: string, domainId: string, version = '2026-12-16-001'): void {
  const domainDir = join(lakeRoot, domainId);
  const versionDir = join(domainDir, 'lake', `v=${version}`);
  mkdirSync(join(versionDir, 'ads'), { recursive: true });
  writeFileSync(
    join(domainDir, 'current-pointer.json'),
    JSON.stringify({
      domainId,
      activeVersion: version,
      previousVersion: null,
      switchedAt: '2026-12-16T00:00:00.000Z',
      manifestPath: `lake/v=${version}/release-manifest.json`,
      isSynthetic: true,
    }),
  );
  writeFileSync(
    join(versionDir, 'release-manifest.json'),
    JSON.stringify({
      domainId,
      dataVersion: version,
      generatedAt: '2026-12-16T00:00:00.000Z',
      artifacts: [],
    }),
  );
  writeFileSync(
    join(versionDir, 'ads', 'summary_cube.json'),
    JSON.stringify({ rows: [{ biz_month: '2026-12', metric_value: 100 }] }),
  );
}

function extractCookiePair(setCookies: readonly string[], name: string): string {
  for (const header of setCookies) {
    const first = header.split(';', 1)[0]?.trim() ?? '';
    if (first.startsWith(`${name}=`)) {
      return first;
    }
  }
  throw new Error(`Cookie "${name}" not found`);
}

async function loginMockPersona(
  baseUrl: string,
  personaId: string,
): Promise<{ readonly cookie: string; readonly accessToken: string; readonly userId: string }> {
  const res = await fetch(`${baseUrl}/api/auth/mock/login`, {
    method: 'POST',
    headers: {
      origin: ORIGIN,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ personaId }),
  });
  assert.equal(res.status, 200, `Mock login failed for ${personaId}`);
  const payload = (await res.json()) as {
    readonly ok: true;
    readonly accessToken: string;
    readonly user: { readonly userId: string };
  };
  const setCookies = res.headers.getSetCookie?.() ?? [];
  const cookie = extractCookiePair(setCookies, 'bi_sid');
  return { cookie, accessToken: payload.accessToken, userId: payload.user.userId };
}

async function withServer(
  options: {
    readonly statePath?: string;
    readonly store?: InMemoryControlPlaneStore;
  },
  fn: (ctx: { readonly baseUrl: string; readonly clock: { nowMs: number } }) => Promise<void>,
): Promise<void> {
  const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi88-saved-views-'));
  const domainExtension = createSampleExtension();
  seedLake(lakeRoot, domainExtension.domainId);
  const clock = { nowMs: 1_765_840_000_000 };
  const authConfig = resolveAuthConfigFromEnv({
    AUTH_PROVIDER: 'mock',
    AUTH_SESSION_SECRET: TEST_SECRET,
    AUTH_ALLOWED_ORIGINS: ORIGIN,
    AUTH_ALLOW_GUEST: 'true',
  });

  const server = createPlatformServer({
    domainExtension,
    lakeRoot,
    controlPlane: options.statePath
      ? { statePath: options.statePath }
      : { store: options.store ?? new InMemoryControlPlaneStore({ nowMs: () => clock.nowMs }) },
    auth: {
      config: authConfig,
      nowMs: () => clock.nowMs,
    },
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    server.close();
    rmSync(lakeRoot, { recursive: true, force: true });
    throw new Error('Expected TCP port');
  }

  try {
    await fn({ baseUrl: `http://127.0.0.1:${addr.port}`, clock });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(lakeRoot, { recursive: true, force: true });
  }
}

describe('CBI-88: Saved Views DB Persistence & REST API', () => {
  test('1. FileControlPlaneStore persists saved views across reload, enforces isolation, and rejects prototype-pollution keys', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cbi88-file-store-'));
    const filePath = join(dir, 'control-plane-state.json');
    try {
      let nowMs = 1_765_840_000_000;
      const store1 = new FileControlPlaneStore({ filePath, nowMs: () => (nowMs += 1000) });

      const v1 = await store1.upsertSavedView({
        id: 'fv_1',
        userId: 'user-a',
        scope: 'funnel:projects',
        name: 'Pipeline Alpha',
        config: { progressionMode: 'cumulative_from_previous', stages: ['s1', 's2'] },
      });
      const v2 = await store1.upsertSavedView({
        id: 'fv_2',
        userId: 'user-a',
        scope: 'funnel:projects',
        name: 'Pipeline Beta',
        config: { progressionMode: 'cumulative_from_previous', stages: ['s2', 's3'] },
      });
      const v3 = await store1.upsertSavedView({
        id: 'pv_1',
        userId: 'user-a',
        scope: 'pivot:projects',
        name: 'Pivot Summary',
        config: { rows: ['dept'], values: ['amount'] },
      });
      const vOther = await store1.upsertSavedView({
        id: 'fv_other',
        userId: 'user-b',
        scope: 'funnel:projects',
        name: 'Bob Private View',
        config: { secret: true },
      });

      assert.equal(v1.orderIndex, 0);
      assert.equal(v2.orderIndex, 1);
      assert.equal(v3.orderIndex, 0);
      assert.equal(vOther.orderIndex, 0);

      await assert.rejects(
        () =>
          store1.upsertSavedView({
            id: 'fv_1',
            userId: 'user-b',
            scope: 'funnel:projects',
            name: 'IDOR Attempt',
            config: {},
          }),
        SavedViewOwnershipError,
      );

      await assert.rejects(
        () => store1.reorderSavedViews('user-a', 'funnel:projects', ['fv_other', 'fv_1']),
        SavedViewOwnershipError,
      );
      await assert.rejects(
        () => store1.reorderSavedViews('user-a', 'funnel:projects', ['pv_1']),
        SavedViewNotFoundError,
      );

      const reordered = await store1.reorderSavedViews('user-a', 'funnel:projects', ['fv_2', 'fv_1']);
      assert.deepEqual(
        reordered.map((v) => [v.id, v.orderIndex]),
        [
          ['fv_2', 0],
          ['fv_1', 1],
        ],
      );

      const store2 = new FileControlPlaneStore({ filePath });
      const reloadedFunnel = await store2.listSavedViews('user-a', 'funnel:projects');
      assert.deepEqual(
        reloadedFunnel.map((v) => [v.id, v.name, v.orderIndex]),
        [
          ['fv_2', 'Pipeline Beta', 0],
          ['fv_1', 'Pipeline Alpha', 1],
        ],
      );
      const reloadedAllA = await store2.listSavedViews('user-a');
      assert.equal(reloadedAllA.length, 3);
      assert.equal(reloadedAllA.some((v) => v.id === 'fv_other'), false);

      const rawJson = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
      const poisonedPath = join(dir, 'poisoned.json');
      writeFileSync(
        poisonedPath,
        JSON.stringify({
          ...rawJson,
          savedViews: [
            {
              id: 'fv_poison',
              userId: 'user-a',
              scope: 'funnel:projects',
              name: 'Poison',
              config: JSON.parse('{"nested":{"__proto__":{"pwned":true}}}'),
              orderIndex: 0,
              createdAt: '2026-12-16T00:00:00.000Z',
              updatedAt: '2026-12-16T00:00:00.000Z',
            },
          ],
        }),
      );
      assert.throws(() => new FileControlPlaneStore({ filePath: poisonedPath }), /unsafe key "__proto__"/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('2. SQL migration 0007_saved_views.sql defines control.saved_views with index, least-privilege grants, and zero domain terms', () => {
    const migrations = loadControlPlaneMigrations();
    const m = migrations.find((item) => item.fileName === '0007_saved_views.sql');
    assert.ok(m, 'Expected 0007_saved_views.sql migration');
    assert.match(m.sql, /CREATE TABLE IF NOT EXISTS control\.saved_views/);
    assert.match(m.sql, /order_index INTEGER NOT NULL DEFAULT 0/);
    assert.match(m.sql, /idx_saved_views_user_scope_order/);
    assert.match(m.sql, /GRANT SELECT, INSERT, UPDATE, DELETE ON control\.saved_views TO bi_readonly/);
    const guardrailScript = readFileSync(
      fileURLToPath(new URL('../../../scripts/check-no-prod-leakage.py', import.meta.url)),
      'utf8',
    );
    const termsBlock = /FORBIDDEN_CORE_TERMS\s*=\s*\(([\s\S]*?)\)/.exec(guardrailScript)?.[1] ?? '';
    const forbiddenTerms = Array.from(termsBlock.matchAll(/"([^"]+)"/g), (match) => match[1]!);
    assert.ok(forbiddenTerms.length > 0);
    const loweredSql = m.sql.toLowerCase();
    for (const term of forbiddenTerms) {
      assert.equal(loweredSql.includes(term), false, `Forbidden domain term found: ${term}`);
    }
  });

  test('3. REST API enforces 401 auth, 403 guest, CSRF origin checks, Cache-Control/Vary headers, CRUD, reorder, and strict cross-user IDOR isolation', async () => {
    await withServer({}, async ({ baseUrl }) => {
      const unauthGet = await fetch(`${baseUrl}/api/saved-views`);
      assert.equal(unauthGet.status, 401);
      assert.equal(unauthGet.headers.get('cache-control'), 'no-store');
      assert.ok((unauthGet.headers.get('vary') ?? '').includes('Cookie'));
      assert.ok((unauthGet.headers.get('vary') ?? '').includes('Authorization'));

      const unauthPut = await fetch(`${baseUrl}/api/saved-views/fv_unauth`, {
        method: 'PUT',
        headers: { origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ scope: 'funnel:projects', name: 'X', config: {} }),
      });
      assert.equal(unauthPut.status, 401);

      const guestLoginRes = await fetch(`${baseUrl}/api/auth/guest/login`, {
        method: 'POST',
        headers: { origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(guestLoginRes.status, 403);

      const userA = await loginMockPersona(baseUrl, 'synth-admin');
      const userB = await loginMockPersona(baseUrl, 'synth-viewer');
      assert.notEqual(userA.userId, userB.userId);

      const csrfPut = await fetch(`${baseUrl}/api/saved-views/fv_csrf`, {
        method: 'PUT',
        headers: {
          cookie: userA.cookie,
          origin: 'https://evil.example',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ scope: 'funnel:projects', name: 'CSRF', config: {} }),
      });
      assert.equal(csrfPut.status, 403);
      assert.equal(((await csrfPut.json()) as ApiErrorEnvelope).code, 'INVALID_CSRF_ORIGIN');

      const csrfReorder = await fetch(`${baseUrl}/api/saved-views/reorder`, {
        method: 'PUT',
        headers: {
          cookie: userA.cookie,
          'sec-fetch-site': 'cross-site',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ scope: 'funnel:projects', orderedIds: [] }),
      });
      assert.equal(csrfReorder.status, 403);
      assert.equal(((await csrfReorder.json()) as ApiErrorEnvelope).code, 'INVALID_CSRF_ORIGIN');

      const csrfDelete = await fetch(`${baseUrl}/api/saved-views/fv_1`, {
        method: 'DELETE',
        headers: {
          cookie: userA.cookie,
          origin: 'https://evil.example',
        },
      });
      assert.equal(csrfDelete.status, 403);
      assert.equal(((await csrfDelete.json()) as ApiErrorEnvelope).code, 'INVALID_CSRF_ORIGIN');

      const reservedIdPut = await fetch(`${baseUrl}/api/saved-views/reorder`, {
        method: 'PUT',
        headers: {
          cookie: userA.cookie,
          origin: ORIGIN,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ scope: 'funnel:projects', name: 'Bad', config: {} }),
      });
      assert.equal(reservedIdPut.status, 400);

      const protoPut = await fetch(`${baseUrl}/api/saved-views/fv_proto`, {
        method: 'PUT',
        headers: {
          cookie: userA.cookie,
          origin: ORIGIN,
          'content-type': 'application/json',
        },
        body: '{"scope":"funnel:projects","name":"Proto","config":{"__proto__":{"polluted":true}}}',
      });
      assert.equal(protoPut.status, 400);

      const put1 = await fetch(`${baseUrl}/api/saved-views/fv_a1`, {
        method: 'PUT',
        headers: {
          cookie: userA.cookie,
          origin: ORIGIN,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          scope: 'funnel:projects',
          name: 'Q4 Pipeline',
          config: { progressionMode: 'cumulative_from_previous', stages: ['s1', 's2'] },
        }),
      });
      assert.equal(put1.status, 200);
      assert.equal(put1.headers.get('cache-control'), 'no-store');
      assert.ok((put1.headers.get('vary') ?? '').includes('Cookie'));
      const saved1 = (await put1.json()) as SavedViewUpsertResponse;
      assert.equal(saved1.ok, true);
      assert.equal(saved1.view.id, 'fv_a1');
      assert.equal(saved1.view.userId, userA.userId);
      assert.equal(saved1.view.orderIndex, 0);

      const put2 = await fetch(`${baseUrl}/api/saved-views/fv_a2`, {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${userA.accessToken}`,
          origin: ORIGIN,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          scope: 'funnel:projects',
          name: 'Q4 Signed Only',
          config: { progressionMode: 'cumulative_from_previous', stages: ['s2'] },
        }),
      });
      assert.equal(put2.status, 200);
      const saved2 = (await put2.json()) as SavedViewUpsertResponse;
      assert.equal(saved2.view.orderIndex, 1);

      const put3 = await fetch(`${baseUrl}/api/saved-views/pv_a1`, {
        method: 'PUT',
        headers: {
          cookie: userA.cookie,
          origin: ORIGIN,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          scope: 'pivot:projects',
          name: 'Pivot By Dept',
          config: { rows: ['dept'] },
        }),
      });
      assert.equal(put3.status, 200);

      const idorOverwrite = await fetch(`${baseUrl}/api/saved-views/fv_a1`, {
        method: 'PUT',
        headers: {
          cookie: userB.cookie,
          origin: ORIGIN,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          scope: 'funnel:projects',
          name: 'Hijacked',
          config: { hacked: true },
        }),
      });
      assert.equal(idorOverwrite.status, 403);

      const idorDelete = await fetch(`${baseUrl}/api/saved-views/fv_a1`, {
        method: 'DELETE',
        headers: {
          cookie: userB.cookie,
          origin: ORIGIN,
        },
      });
      assert.equal(idorDelete.status, 403);

      const idorReorder = await fetch(`${baseUrl}/api/saved-views/reorder`, {
        method: 'PUT',
        headers: {
          cookie: userB.cookie,
          origin: ORIGIN,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          scope: 'funnel:projects',
          orderedIds: ['fv_a2', 'fv_a1'],
        }),
      });
      assert.equal(idorReorder.status, 403);

      const listB = await fetch(`${baseUrl}/api/saved-views`, {
        headers: { cookie: userB.cookie },
      });
      assert.equal(listB.status, 200);
      assert.deepEqual(((await listB.json()) as SavedViewsListResponse).views, []);

      const reorderA = await fetch(`${baseUrl}/api/saved-views/reorder`, {
        method: 'PUT',
        headers: {
          cookie: userA.cookie,
          origin: ORIGIN,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          scope: 'funnel:projects',
          orderedIds: ['fv_a2', 'fv_a1'],
        }),
      });
      assert.equal(reorderA.status, 200);
      const reorderedPayload = (await reorderA.json()) as SavedViewReorderResponse;
      assert.deepEqual(
        reorderedPayload.views.map((v) => [v.id, v.orderIndex]),
        [
          ['fv_a2', 0],
          ['fv_a1', 1],
        ],
      );

      const listAScoped = await fetch(
        `${baseUrl}/api/saved-views?scope=${encodeURIComponent('funnel:projects')}`,
        {
          headers: { cookie: userA.cookie },
        },
      );
      assert.equal(listAScoped.status, 200);
      assert.equal(listAScoped.headers.get('cache-control'), 'no-store');
      assert.ok((listAScoped.headers.get('vary') ?? '').includes('Cookie'));
      assert.ok((listAScoped.headers.get('vary') ?? '').includes('Authorization'));
      const scopedPayload = (await listAScoped.json()) as SavedViewsListResponse;
      assert.deepEqual(
        scopedPayload.views.map((v) => v.id),
        ['fv_a2', 'fv_a1'],
      );

      const delA = await fetch(`${baseUrl}/api/saved-views/fv_a1`, {
        method: 'DELETE',
        headers: {
          cookie: userA.cookie,
          origin: ORIGIN,
        },
      });
      assert.equal(delA.status, 200);
      assert.deepEqual(await delA.json(), { ok: true, id: 'fv_a1' } satisfies SavedViewDeleteResponse);

      const delMissing = await fetch(`${baseUrl}/api/saved-views/fv_a1`, {
        method: 'DELETE',
        headers: {
          cookie: userA.cookie,
          origin: ORIGIN,
        },
      });
      assert.equal(delMissing.status, 404);
    });
  });

  test('4. File-backed platform server persists saved views and custom order across full server restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cbi88-restart-'));
    const statePath = join(dir, 'control-plane-state.json');
    try {
      await withServer({ statePath }, async ({ baseUrl }) => {
        const userA = await loginMockPersona(baseUrl, 'synth-admin');
        await fetch(`${baseUrl}/api/saved-views/fv_r1`, {
          method: 'PUT',
          headers: { cookie: userA.cookie, origin: ORIGIN, 'content-type': 'application/json' },
          body: JSON.stringify({ scope: 'funnel:projects', name: 'First', config: { step: 1 } }),
        });
        await fetch(`${baseUrl}/api/saved-views/fv_r2`, {
          method: 'PUT',
          headers: { cookie: userA.cookie, origin: ORIGIN, 'content-type': 'application/json' },
          body: JSON.stringify({ scope: 'funnel:projects', name: 'Second', config: { step: 2 } }),
        });
        const reorderRes = await fetch(`${baseUrl}/api/saved-views/reorder`, {
          method: 'PUT',
          headers: { cookie: userA.cookie, origin: ORIGIN, 'content-type': 'application/json' },
          body: JSON.stringify({ scope: 'funnel:projects', orderedIds: ['fv_r2', 'fv_r1'] }),
        });
        assert.equal(reorderRes.status, 200);
      });

      await withServer({ statePath }, async ({ baseUrl }) => {
        const userA = await loginMockPersona(baseUrl, 'synth-admin');
        const listRes = await fetch(`${baseUrl}/api/saved-views?scope=funnel:projects`, {
          headers: { cookie: userA.cookie },
        });
        assert.equal(listRes.status, 200);
        const payload = (await listRes.json()) as SavedViewsListResponse;
        assert.deepEqual(
          payload.views.map((v) => [v.id, v.name, v.orderIndex]),
          [
            ['fv_r2', 'Second', 0],
            ['fv_r1', 'First', 1],
          ],
        );
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
