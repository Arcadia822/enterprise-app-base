import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type { ApiDomainExtension, ColumnWhitelist } from '@local-bi/contracts';
import {
  compileCerbosPlanToDuckDbWhere,
  createPlatformServer,
} from '../src/index.ts';

const SAMPLE_WHITELIST: ColumnWhitelist = {
  ledger_row: {
    owner_dept_id: { col: 'attribution_dept_id', duckdbType: 'VARCHAR' },
    project_id: { col: 'project_id', duckdbType: 'VARCHAR' },
    is_masked: { col: 'is_masked', duckdbType: 'BOOLEAN' },
  },
};

const SAMPLE_EXTENSION: ApiDomainExtension = {
  domainId: 'sample-domain',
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
    { name: 'query_sample', description: 'Read sample summary', readOnly: true },
  ],
};

describe('@local-bi/platform-core', () => {
  test('compileCerbosPlanToDuckDbWhere supports ALLOW, DENY, and parameterized AST', () => {
    assert.deepEqual(
      compileCerbosPlanToDuckDbWhere({ kind: 'KIND_ALWAYS_ALLOWED' }, 'ledger_row', SAMPLE_WHITELIST),
      { allowed: true, sql: '1 = 1', params: [] },
    );

    assert.deepEqual(
      compileCerbosPlanToDuckDbWhere({ kind: 'KIND_ALWAYS_DENIED' }, 'ledger_row', SAMPLE_WHITELIST),
      { allowed: false, sql: '1 = 0', params: [] },
    );

    const compiled = compileCerbosPlanToDuckDbWhere(
      {
        kind: 'KIND_CONDITIONAL',
        condition: {
          expression: {
            operator: 'and',
            operands: [
              {
                expression: {
                  operator: 'in',
                  operands: [
                    { variable: 'request.resource.attr.owner_dept_id' },
                    { value: ['DEPT_A', 'DEPT_B'] },
                  ],
                },
              },
              {
                expression: {
                  operator: 'eq',
                  operands: [
                    { variable: 'request.resource.attr.is_masked' },
                    { value: false },
                  ],
                },
              },
            ],
          },
        },
      },
      'ledger_row',
      SAMPLE_WHITELIST,
    );

    assert.equal(compiled.allowed, true);
    assert.equal(
      compiled.sql,
      '(list_contains($1::VARCHAR[], attribution_dept_id) AND is_masked = $2)',
    );
    assert.deepEqual(compiled.params, [['DEPT_A', 'DEPT_B'], false]);
  });

  test('compileCerbosPlanToDuckDbWhere rejects unwhitelisted fields', () => {
    assert.throws(
      () =>
        compileCerbosPlanToDuckDbWhere(
          {
            kind: 'KIND_CONDITIONAL',
            condition: {
              expression: {
                operator: 'eq',
                operands: [
                  { variable: 'request.resource.attr.secret_col; DROP TABLE users' },
                  { value: 'x' },
                ],
              },
            },
          },
          'ledger_row',
          SAMPLE_WHITELIST,
        ),
      /not in the registered DuckDB whitelist/,
    );
  });

  test('createPlatformServer enforces auth gate and serves manifest/drilldown/heartbeat after login', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'platform-core-test-'));
    try {
      const domainDir = join(lakeRoot, 'sample-domain');
      const vDir = join(domainDir, 'lake', 'v=2026-12-10-01');
      mkdirSync(vDir, { recursive: true });
      writeFileSync(
        join(domainDir, 'current-pointer.json'),
        JSON.stringify({
          domainId: 'sample-domain',
          activeVersion: '2026-12-10-01',
          previousVersion: null,
          switchedAt: '2026-12-10T10:00:00Z',
          manifestPath: 'lake/v=2026-12-10-01/release-manifest.json',
        }),
      );
      writeFileSync(
        join(vDir, 'release-manifest.json'),
        JSON.stringify({
          domainId: 'sample-domain',
          dataVersion: '2026-12-10-01',
          generatedAt: '2026-12-10T10:00:00Z',
          artifacts: [
            {
              name: 'summary_cube',
              path: 'ads/summary_cube.json',
              rowCount: 15,
              byteSize: 2048,
              sha256: 'deadbeef',
              format: 'json',
            },
          ],
        }),
      );

      const server = createPlatformServer({
        domainExtension: SAMPLE_EXTENSION,
        lakeRoot,
        auth: { allowSimulateRevoked: true },
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        throw new Error('Expected TCP port');
      }
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      try {
        const health = await fetch(`${baseUrl}/healthz`).then((r) => r.json() as Promise<Record<string, unknown>>);
        assert.equal(health.ok, true);
        assert.equal(health.domainId, 'sample-domain');

        const unauthManifest = await fetch(`${baseUrl}/api/datasets/manifest`);
        assert.equal(unauthManifest.status, 401);

        const loginRes = await fetch(`${baseUrl}/api/auth/mock/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ personaId: 'synth-analyst' }),
        });
        assert.equal(loginRes.status, 200);
        const loginBody = (await loginRes.json()) as { accessToken: string; permHash: string };
        const authHeaders = { authorization: `Bearer ${loginBody.accessToken}` };

        const manifest = await fetch(`${baseUrl}/api/datasets/manifest`, {
          headers: authHeaders,
        }).then(
          (r) => r.json() as Promise<{ dataVersion: string; permHash: string; slices: { rowCount: number }[] }>,
        );
        assert.equal(manifest.dataVersion, '2026-12-10-01');
        assert.equal(manifest.permHash, loginBody.permHash);
        assert.equal(manifest.slices[0]?.rowCount, 15);

        const drilldown = await fetch(`${baseUrl}/api/analytics/drilldown`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...authHeaders },
          body: JSON.stringify({ targetKind: 'ledger_row' }),
        }).then((r) => r.json() as Promise<{ ok: boolean; whereSql: string }>);
        assert.equal(drilldown.ok, true);
        assert.equal(drilldown.whereSql, '1 = 1');

        const revokedRes = await fetch(`${baseUrl}/api/auth/heartbeat?simulateRevoked=1`, {
          headers: authHeaders,
        });
        assert.equal(revokedRes.status, 403);
        const revokedBody = (await revokedRes.json()) as { action?: string };
        assert.equal(revokedBody.action, 'PURGE_LOCAL_CACHE');
      } finally {
        server.close();
      }
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });
});
