import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { createLogger, createMemoryLogSink } from '@local-bi/logs';
import { LockTopologyIncompatibleError, type NodePgPoolLike } from '@local-bi/platform-core';
import { createVercelHandler } from '../src/vercel-handler.ts';

const PROD_SECRET = 'vercel-oltp-pg-test-secret-0123456789abcdef0123456789';

function createFakeDomain(
  domainsRoot: string,
  dirName: string,
  spec: {
    readonly domainId: string;
    readonly withSlices: boolean;
    readonly withDbProbeRoute?: boolean;
  },
): void {
  const domainDir = join(domainsRoot, dirName);
  mkdirSync(join(domainDir, 'api'), { recursive: true });
  writeFileSync(
    join(domainDir, 'domain.manifest.json'),
    JSON.stringify({
      domainId: spec.domainId,
      displayName: { zh: spec.domainId, en: spec.domainId },
      defaultRoute: 'overview',
    }),
    'utf-8',
  );
  const slicesLine = spec.withSlices
    ? `slices: [{ name: 'kpi_summary', lakeArtifact: 'ads/kpi_summary.parquet', wave: 1, cerbosResource: 'bi_dashboard', cerbosAction: 'view_agg_cube', targetKind: 'ledger_row', orderBy: ['id'] }],`
    : `slices: [],`;
  const registerRoutesLine = spec.withDbProbeRoute
    ? `registerRoutes(router) {
        router.get('/db-probe', async (_req, _res, ctx) => {
          if (!ctx.domainDb) {
            ctx.sendJson(200, { ok: true, domainDbAvailable: false });
            return;
          }
          const q = await ctx.domainDb.query('SELECT 1 AS ok FROM domain_oltp.tasks');
          let authBlocked = false;
          try {
            await ctx.domainDb.query('SELECT * FROM auth.auth_session');
          } catch {
            authBlocked = true;
          }
          ctx.sendJson(200, { ok: true, domainDbAvailable: true, rows: q.rows.length, authBlocked });
        });
      },`
    : '';
  writeFileSync(
    join(domainDir, 'api', 'index.ts'),
    `export const apiExtension = {
      domainId: ${JSON.stringify(spec.domainId)},
      ${slicesLine}
      ${registerRoutesLine}
    };\n`,
    'utf-8',
  );
}

function createFakePgPool(sqlLog: string[]): NodePgPoolLike {
  const runQuery = async (text: string, values?: unknown[]) => {
    sqlLog.push(text.replace(/\s+/g, ' ').trim());
    if (text.includes('to_regclass($1)')) {
      return {
        rows: [{ rel: values?.[0] ?? 'ok' }],
        rowCount: 1,
      };
    }
    if (text.includes('COUNT(*) AS cnt FROM control.schema_migrations')) {
      return { rows: [{ cnt: 13 }], rowCount: 1 };
    }
    if (text.includes('FROM control.schema_migrations')) {
      return { rows: [{ version: '0001_init.sql' }], rowCount: 1 };
    }
    if (text.includes('FROM auth.auth_security_epoch')) {
      return {
        rows: [
          {
            id: 1,
            global_epoch: 1,
            policy_revision: 1,
            session_revision: 1,
            org_revision: 1,
            kill_switch_active: false,
            updated_at: '2026-12-31T08:00:00.000Z',
            updated_by: 'system',
          },
        ],
        rowCount: 1,
      };
    }
    if (text.includes('FROM domain_oltp.tasks')) {
      return { rows: [{ ok: 1 }], rowCount: 1 };
    }
    if (text.includes('FROM control.inbox_items')) {
      return { rows: [], rowCount: 0 };
    }
    if (text.includes('COUNT(*)::int AS unread_count')) {
      return { rows: [{ unread_count: 0 }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };

  return {
    query: runQuery,
    async connect() {
      return {
        query: runQuery,
        release() {},
      };
    },
    async end() {},
  };
}

async function withHttpServer<T>(
  handler: ReturnType<typeof createVercelHandler>,
  fn: (baseUrl: string) => Promise<T>,
): Promise<T> {
  const server = createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    return await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

describe('Vercel handler: lazy DuckDB for pure OLTP, analytical fail-closed, single-DB multi-schema opt-in, and PG events/topology wiring', () => {
  test('pure OLTP domain boots cleanly on VERCEL=1 with zero _duckdb assets, while REQUIRE_DUCKDB=true and analytical domains fail closed', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'vercel-oltp-duckdb-'));
    try {
      const domainsRoot = join(tmpRoot, 'domains');
      createFakeDomain(domainsRoot, 'oltp-only', { domainId: 'oltp-only', withSlices: false });
      createFakeDomain(domainsRoot, 'bi-analytical', {
        domainId: 'bi-analytical',
        withSlices: true,
      });

      // 1. Pure OLTP domain with VERCEL=1 and empty duckdbDistDir boots & serves /healthz 200
      const oltpHandler = createVercelHandler({
        env: {
          VERCEL: '1',
          BI_DOMAINS_DIR: domainsRoot,
          BI_ACTIVE_DOMAIN: 'oltp-only',
          AUTH_PROVIDER: 'mock',
        },
        lakeRoot: join(tmpRoot, 'lake-oltp'),
        duckdbDistDir: '',
      });
      try {
        await withHttpServer(oltpHandler, async (baseUrl) => {
          const res = await fetch(`${baseUrl}/healthz`);
          assert.equal(res.status, 200);
          const body = (await res.json()) as { ok: boolean; domainId: string };
          assert.equal(body.ok, true);
          assert.equal(body.domainId, 'oltp-only');
        });
      } finally {
        await oltpHandler.close?.();
      }

      // 2. REQUIRE_DUCKDB=true fails fast synchronously even on a pure OLTP domain when VERCEL=1 lacks _duckdb
      assert.throws(
        () =>
          createVercelHandler({
            env: {
              VERCEL: '1',
              REQUIRE_DUCKDB: 'true',
              BI_DOMAINS_DIR: domainsRoot,
              BI_ACTIVE_DOMAIN: 'oltp-only',
              AUTH_PROVIDER: 'mock',
            },
            lakeRoot: join(tmpRoot, 'lake-req-duckdb'),
            duckdbDistDir: '',
          }),
        /Bundled DuckDB WASM Node assets/,
      );

      // 3. Analytical domain (slices.length > 0) on VERCEL=1 without _duckdb fails closed (500 DOMAIN_INIT_ERROR)
      const analyticalHandler = createVercelHandler({
        env: {
          VERCEL: '1',
          BI_DOMAINS_DIR: domainsRoot,
          BI_ACTIVE_DOMAIN: 'bi-analytical',
          AUTH_PROVIDER: 'mock',
        },
        lakeRoot: join(tmpRoot, 'lake-bi'),
        duckdbDistDir: '',
      });
      try {
        await withHttpServer(analyticalHandler, async (baseUrl) => {
          const res = await fetch(`${baseUrl}/healthz`);
          assert.equal(res.status, 500);
          const body = (await res.json()) as { ok: boolean; code: string };
          assert.equal(body.ok, false);
          assert.equal(body.code, 'DOMAIN_INIT_ERROR');
        });
      } finally {
        await analyticalHandler.close?.();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('single-DB multi-schema profile (ALLOW_SHARED_DOMAIN_PG_URL=true) opts in cleanly with logging and keeps isolation fail-closed by default', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'vercel-shared-pg-'));
    try {
      const domainsRoot = join(tmpRoot, 'domains');
      createFakeDomain(domainsRoot, 'oltp-pg', {
        domainId: 'oltp-pg',
        withSlices: false,
        withDbProbeRoute: true,
      });

      const sharedPgUrl = 'postgres://neon_owner:secret@ep-demo.us-east-2.aws.neon.tech/neondb';

      // 1. Default (ALLOW_SHARED_DOMAIN_PG_URL unset): domainDb stays null (fail-closed)
      const defaultSqlLog: string[] = [];
      const defaultHandler = createVercelHandler({
        env: {
          VERCEL: '1',
          APP_ENV: 'development',
          COOKIE_SECURE: 'false',
          BI_DOMAINS_DIR: domainsRoot,
          BI_ACTIVE_DOMAIN: 'oltp-pg',
          AUTH_PROVIDER: 'mock',
          AUTH_ALLOW_MOCK_LOGIN: 'true',
          AUTH_SESSION_SECRET: PROD_SECRET,
          AUTH_ALLOWED_ORIGINS: 'http://127.0.0.1:3000',
          CONTROL_PLANE_DRIVER: 'postgres',
          DATABASE_URL: sharedPgUrl,
          CONTROL_PLANE_AUTO_MIGRATE: 'false',
        },
        lakeRoot: join(tmpRoot, 'lake-default'),
        duckdbDistDir: '',
        pgPoolFactory: () => createFakePgPool(defaultSqlLog),
      });
      try {
        await withHttpServer(defaultHandler, async (baseUrl) => {
          const loginRes = await fetch(`${baseUrl}/api/auth/mock/login`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:3000' },
            body: JSON.stringify({ personaId: 'synth-admin' }),
          });
          assert.equal(loginRes.status, 200);
          const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;

          const probeRes = await fetch(`${baseUrl}/api/domain/db-probe`, { headers: { cookie } });
          assert.equal(probeRes.status, 200);
          const probe = (await probeRes.json()) as { domainDbAvailable: boolean };
          assert.equal(probe.domainDbAvailable, false);

          // Also verify PG events subsystem is wired (GET /api/inbox queries control.inbox_items in PG!)
          const inboxRes = await fetch(`${baseUrl}/api/inbox`, { headers: { cookie } });
          assert.equal(inboxRes.status, 200);
          assert.ok(
            defaultSqlLog.some((s) => s.includes('control.inbox_items')),
            'Expected PG-backed inbox store to query control.inbox_items when CONTROL_PLANE_DRIVER=postgres',
          );
        });
      } finally {
        await defaultHandler.close?.();
      }

      // 2. Explicit ALLOW_SHARED_DOMAIN_PG_URL=true enables shared PG pool for domainDb with warning log & SQL guard
      const sharedSqlLog: string[] = [];
      const memorySink = createMemoryLogSink();
      const logger = createLogger({
        service: 'api-vercel-test',
        level: 'debug',
        sink: memorySink,
      });
      const sharedHandler = createVercelHandler({
        env: {
          VERCEL: '1',
          APP_ENV: 'development',
          COOKIE_SECURE: 'false',
          BI_DOMAINS_DIR: domainsRoot,
          BI_ACTIVE_DOMAIN: 'oltp-pg',
          AUTH_PROVIDER: 'mock',
          AUTH_ALLOW_MOCK_LOGIN: 'true',
          AUTH_SESSION_SECRET: PROD_SECRET,
          AUTH_ALLOWED_ORIGINS: 'http://127.0.0.1:3000',
          CONTROL_PLANE_DRIVER: 'postgres',
          DATABASE_URL: sharedPgUrl,
          CONTROL_PLANE_AUTO_MIGRATE: 'false',
          ALLOW_SHARED_DOMAIN_PG_URL: 'true',
          DEPLOYMENT_TOPOLOGY: 'multi-replica',
        },
        lakeRoot: join(tmpRoot, 'lake-shared'),
        duckdbDistDir: '',
        logger,
        pgPoolFactory: () => createFakePgPool(sharedSqlLog),
      });
      try {
        assert.ok(
          memorySink.entries.some((e) => e.event === 'vercel_domain_db_shared_control_plane_pg_enabled'),
          'Expected explicit warning log when ALLOW_SHARED_DOMAIN_PG_URL=true is active',
        );
        await withHttpServer(sharedHandler, async (baseUrl) => {
          const loginRes = await fetch(`${baseUrl}/api/auth/mock/login`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:3000' },
            body: JSON.stringify({ personaId: 'synth-admin' }),
          });
          assert.equal(loginRes.status, 200);
          const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;

          const probeRes = await fetch(`${baseUrl}/api/domain/db-probe`, { headers: { cookie } });
          assert.equal(probeRes.status, 200);
          const probe = (await probeRes.json()) as {
            domainDbAvailable: boolean;
            rows: number;
            authBlocked: boolean;
          };
          assert.equal(probe.domainDbAvailable, true);
          assert.equal(probe.rows, 1);
          assert.equal(probe.authBlocked, true, 'SQL guard must still block auth.* secret tables');
        });
      } finally {
        await sharedHandler.close?.();
      }

      // 3. DEPLOYMENT_TOPOLOGY=multi-replica fails closed when control plane is non-PG
      assert.throws(
        () =>
          createVercelHandler({
            env: {
              BI_DOMAINS_DIR: domainsRoot,
              BI_ACTIVE_DOMAIN: 'oltp-pg',
              AUTH_PROVIDER: 'mock',
              DEPLOYMENT_TOPOLOGY: 'multi-replica',
            },
            lakeRoot: join(tmpRoot, 'lake-topo'),
            duckdbDistDir: '',
          }),
        LockTopologyIncompatibleError,
      );
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
