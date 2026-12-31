import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import type {
  DeviceAuthorizationResponse,
  DeviceTokenResponse,
  DomainSqlExecutor,
} from '@local-bi/contracts';
import {
  InMemoryControlPlaneStore,
  createDomainDbExecutor,
  createPlatformServer,
  resolveAuthConfigFromEnv,
} from '../src/index.ts';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const SCAFFOLD_CLI = join(REPO_ROOT, 'scripts', 'scaffold-domain.mjs');
const VERIFY_SPI_CLI = join(REPO_ROOT, 'scripts', 'verify-domain-spi.mjs');
const TEST_SECRET = 'cbi121-crm-demo-drill-secret-at-least-32-bytes';

function extractCookiePair(setCookieHeaders: readonly string[], name: string): string {
  for (const header of setCookieHeaders) {
    const first = header.split(';')[0] ?? '';
    const eq = first.indexOf('=');
    if (eq > 0 && first.slice(0, eq) === name) {
      return first;
    }
  }
  throw new Error(`Missing Set-Cookie for ${name}`);
}

async function loginMock(baseUrl: string, personaId: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/mock/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: baseUrl },
    body: JSON.stringify({ personaId }),
  });
  assert.equal(res.status, 200);
  return extractCookiePair(res.headers.getSetCookie(), 'bi_sid');
}

async function issueDeviceToken(
  baseUrl: string,
  cookie: string,
  scope: string,
): Promise<DeviceTokenResponse> {
  const codeRes = await fetch(`${baseUrl}/api/auth/device/code`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: 'bi-mcp-cli', scope }),
  });
  assert.equal(codeRes.status, 200);
  const authz = (await codeRes.json()) as DeviceAuthorizationResponse;

  const verifyRes = await fetch(`${baseUrl}/api/auth/device/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie, origin: baseUrl },
    body: JSON.stringify({ user_code: authz.user_code, decision: 'approve' }),
  });
  assert.equal(verifyRes.status, 200);

  const tokenRes = await fetch(`${baseUrl}/api/auth/device/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: authz.device_code,
      client_id: 'bi-mcp-cli',
    }),
  });
  assert.equal(tokenRes.status, 200);
  return (await tokenRes.json()) as DeviceTokenResponse;
}

const DEFAULT_WEB_DOMAIN_ID = 'template-demo';

describe('CBI-121: End-to-End Golden Path OLTP Starter App Scaffold & Drill', () => {
  test(
    'scripts/scaffold-domain.mjs --drill --domain-id crm-demo --json (default oltp-starter) proves <1000 LOC, zero ETL/Parquet, zero manual edits, Vite bundle isolation, defineDomainEntity CRUD + typedRoute OpenAPI + writable MCP & generic V3 RLS',
    { timeout: 60_000 },
    () => {
    const proc = spawnSync(
      'bun',
      [SCAFFOLD_CLI, '--drill', '--domain-id', 'crm-demo', '--json'],
      { cwd: REPO_ROOT, encoding: 'utf-8' },
    );
    assert.equal(
      proc.status,
      0,
      `Golden Path OLTP demo drill failed (exit ${proc.status}): ${proc.stderr || proc.stdout}`,
    );

    const receipt = JSON.parse(proc.stdout.trim()) as {
      readonly ok: boolean;
      readonly domainId: string;
      readonly minimal: boolean;
      readonly mode: string;
      readonly totalLines: number;
      readonly tempDir: string;
      readonly cleanedUp: boolean;
      readonly parquetFileCount: number;
      readonly boundaries: { readonly ok: boolean; readonly violations: readonly string[] };
      readonly spi: { readonly ok: boolean };
      readonly autoDiscovery: {
        readonly ok: boolean;
        readonly web: boolean;
        readonly api: boolean;
        readonly pipeline: boolean;
        readonly pipelineSkipped?: boolean;
        readonly manualEditsRequired: number;
      };
      readonly etl: { readonly ok: boolean; readonly skipped: boolean };
      readonly webBuild: {
        readonly ok: boolean;
        readonly distFilesScanned: number;
        readonly zeroLegacyDomainCss: boolean;
        readonly zeroLegacyDomainLeakage: boolean;
        readonly hasPermissionsRuleStudioChunk: boolean;
        readonly hasPermissionsSimulatorChunk: boolean;
        readonly restoredDefaultBuild: boolean;
      };
      readonly api: {
        readonly ok: boolean;
        readonly writableHttpCrudVerified: boolean;
        readonly csrfEnforcementVerified: boolean;
        readonly genericV3RlsVerified: boolean;
        readonly zeroCustomRlsHooks: boolean;
        readonly mcpWriteScopeRejectVerified: boolean;
        readonly mcpWriteAllowVerified: boolean;
        readonly auditTrailVerified: boolean;
      };
      readonly web: {
        readonly ok: boolean;
        readonly declarativeAppShell: boolean;
        readonly supportsMcpWrite: boolean;
      };
    };

    assert.equal(receipt.ok, true);
    assert.equal(receipt.domainId, 'crm-demo');
    assert.equal(receipt.minimal, true);
    assert.equal(receipt.mode, 'oltp-starter');
    assert.ok(receipt.totalLines > 0 && receipt.totalLines < 1000);
    assert.equal(receipt.cleanedUp, true);
    assert.equal(existsSync(receipt.tempDir), false);
    assert.equal(receipt.parquetFileCount, 0);

    assert.equal(receipt.boundaries.ok, true);
    assert.deepEqual(receipt.boundaries.violations, []);
    assert.equal(receipt.spi.ok, true);
    assert.equal(receipt.autoDiscovery.ok, true);
    assert.equal(receipt.autoDiscovery.web, true);
    assert.equal(receipt.autoDiscovery.api, true);
    assert.equal(receipt.autoDiscovery.pipelineSkipped, true);
    assert.equal(receipt.autoDiscovery.manualEditsRequired, 0);
    assert.equal(receipt.etl.skipped, true);

    assert.equal(receipt.webBuild.ok, true);
    assert.ok(receipt.webBuild.distFilesScanned > 0);
    assert.equal(receipt.webBuild.zeroLegacyDomainCss, true);
    assert.equal(receipt.webBuild.zeroLegacyDomainLeakage, true);
    assert.equal(receipt.webBuild.hasPermissionsRuleStudioChunk, true);
    assert.equal(receipt.webBuild.hasPermissionsSimulatorChunk, true);
    assert.equal(receipt.webBuild.restoredDefaultBuild, true);

    // Confirm apps/web/dist stays built for the default active domain afterward
    const distHtml = readFileSync(join(REPO_ROOT, 'apps', 'web', 'dist', 'index.html'), 'utf-8');
    assert.ok(distHtml.includes(`data-bi-domain="${DEFAULT_WEB_DOMAIN_ID}"`));

    assert.equal(receipt.api.ok, true);
    assert.equal(receipt.api.writableHttpCrudVerified, true);
    assert.equal(receipt.api.csrfEnforcementVerified, true);
    assert.equal(receipt.api.genericV3RlsVerified, true);
    assert.equal(receipt.api.zeroCustomRlsHooks, true);
    assert.equal(receipt.api.mcpWriteScopeRejectVerified, true);
    assert.equal(receipt.api.mcpWriteAllowVerified, true);
    assert.equal(receipt.api.auditTrailVerified, true);

    assert.equal(receipt.web.ok, true);
    assert.equal(receipt.web.declarativeAppShell, true);
    assert.equal(receipt.web.supportsMcpWrite, true);
  });

  test('scaffolded oltp-starter domain executes parameterized PG SQL + Outbox via defineDomainEntity and supports Streamable HTTP POST /mcp with zero Parquet', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'cbi121-minimal-db-mcp-'));
    try {
      const domainsDir = join(tmpRoot, 'domains');
      const domainDir = join(domainsDir, 'crm-pg-demo');
      const scaffoldProc = spawnSync(
        'bun',
        [
          SCAFFOLD_CLI,
          '--domain-id',
          'crm-pg-demo',
          '--display-zh',
          'CRM 演示域',
          '--display-en',
          'CRM PG Demo',
          '--target-dir',
          domainDir,
          '--json',
        ],
        { cwd: REPO_ROOT, encoding: 'utf-8' },
      );
      assert.equal(scaffoldProc.status, 0, scaffoldProc.stderr || scaffoldProc.stdout);
      symlinkSync(join(REPO_ROOT, 'domains', '_template', 'node_modules'), join(tmpRoot, 'node_modules'), 'dir');

      const { resolveApiDomainExtensionAsync } = await import('../../../apps/api/src/domain-registry.ts');
      const apiExt = await resolveApiDomainExtensionAsync('crm-pg-demo', { domainsRoot: domainsDir });
      assert.equal(apiExt.domainId, 'crm-pg-demo');
      assert.equal(apiExt.slices, undefined);
      assert.equal(apiExt.filterRowsByDataSourcePermissions, undefined);
      assert.equal(apiExt.compileDataSourcePermissionsWhere, undefined);

      const executedSql: string[] = [];
      const outboxEvents: Array<Record<string, unknown>> = [];
      const accountTable = new Map<string, Record<string, unknown>>();

      const runPgQuery = async (
        store: Map<string, Record<string, unknown>>,
        sql: string,
        params: readonly unknown[] = [],
      ) => {
        executedSql.push(sql);
        const trimmed = sql.trim();
        const upper = trimmed.toUpperCase();
        if (upper.includes('EVENT_OUTBOX')) {
          outboxEvents.push({ sql: trimmed, params: [...params] });
          return { rowCount: 1, rows: [{ id: `evt_${outboxEvents.length}` } as never] };
        }
        if (upper.startsWith('INSERT INTO "DOMAIN_CRM_PG_DEMO"."ACCOUNTS"')) {
          const colsMatch = trimmed.match(/\(([^)]+)\)\s+VALUES/i);
          assert.ok(colsMatch);
          const colNames = colsMatch[1]!.split(',').map((c) => c.trim().replace(/^"|"$/g, ''));
          const row: Record<string, unknown> = {};
          colNames.forEach((col, i) => {
            row[col] = params[i];
          });
          store.set(String(row.id), row);
          return { rowCount: 1, rows: [structuredClone(row) as never] };
        }
        if (upper.startsWith('UPDATE "DOMAIN_CRM_PG_DEMO"."ACCOUNTS"')) {
          const setPart = trimmed.slice(trimmed.indexOf('SET ') + 4, trimmed.indexOf(' WHERE '));
          const wherePart = trimmed.slice(trimmed.indexOf(' WHERE ') + 7, trimmed.indexOf(' RETURNING'));
          const idParamMatch = wherePart.match(/"id"\s*=\s*\$(\d+)/);
          assert.ok(idParamMatch);
          const targetId = String(params[Number(idParamMatch[1]) - 1]);
          const row = store.get(targetId);
          if (!row) return { rowCount: 0, rows: [] };
          if (wherePart.includes('"deleted_at" IS NULL') && row.deleted_at !== null) {
            return { rowCount: 0, rows: [] };
          }
          if (wherePart.includes('"deleted_at" IS NOT NULL') && row.deleted_at === null) {
            return { rowCount: 0, rows: [] };
          }
          const verWhereMatch = wherePart.match(/"version"\s*=\s*\$(\d+)/);
          if (verWhereMatch) {
            const expectedVer = Number(params[Number(verWhereMatch[1]) - 1]);
            if (Number(row.version) !== expectedVer) {
              return { rowCount: 0, rows: [] };
            }
          }
          const nextRow = structuredClone(row);
          for (const assignment of setPart.split(',')) {
            const eqIdx = assignment.indexOf('=');
            const col = assignment.slice(0, eqIdx).trim().replace(/^"|"$/g, '');
            const rhs = assignment.slice(eqIdx + 1).trim();
            if (rhs === 'NULL') {
              nextRow[col] = null;
            } else if (rhs.includes('+ 1')) {
              nextRow[col] = Number(nextRow[col] ?? 1) + 1;
            } else {
              const pMatch = rhs.match(/\$(\d+)/);
              if (pMatch) {
                nextRow[col] = params[Number(pMatch[1]) - 1];
              }
            }
          }
          store.set(targetId, nextRow);
          return { rowCount: 1, rows: [structuredClone(nextRow) as never] };
        }
        if (upper.startsWith('SELECT COUNT(*)')) {
          const active = Array.from(store.values()).filter((r) => r.deleted_at === null);
          return { rowCount: 1, rows: [{ total: String(active.length) } as never] };
        }
        if (upper.startsWith('SELECT')) {
          if (trimmed.includes('"id" = $1')) {
            const row = store.get(String(params[0]));
            if (!row || (trimmed.includes('"deleted_at" IS NULL') && row.deleted_at !== null)) {
              return { rowCount: 0, rows: [] };
            }
            return { rowCount: 1, rows: [structuredClone(row) as never] };
          }
          const active = Array.from(store.values()).filter((r) => r.deleted_at === null);
          return { rowCount: active.length, rows: active.map((r) => structuredClone(r) as never) };
        }
        return { rowCount: 0, rows: [] };
      };

      const rawDomainDb: DomainSqlExecutor = {
        async query(sql, params = []) {
          return runPgQuery(accountTable, sql, params);
        },
        async withTransaction(fn) {
          const snapshot = new Map<string, Record<string, unknown>>();
          for (const [k, v] of accountTable.entries()) snapshot.set(k, structuredClone(v));
          const tx: DomainSqlExecutor = {
            async query(sql, params = []) {
              return runPgQuery(snapshot, sql, params);
            },
          };
          const result = await fn(tx);
          accountTable.clear();
          for (const [k, v] of snapshot.entries()) accountTable.set(k, v);
          return result;
        },
      };
      const fakeDomainDb = createDomainDbExecutor({ executor: rawDomainDb });

      const controlPlaneStore = new InMemoryControlPlaneStore();
      const server = createPlatformServer({
        domainExtension: apiExt,
        lakeRoot: join(tmpRoot, 'empty-lake'),
        controlPlane: { store: controlPlaneStore },
        domainDb: { executor: fakeDomainDb },
        auth: {
          config: resolveAuthConfigFromEnv({
            AUTH_PROVIDER: 'mock',
            AUTH_SESSION_SECRET: TEST_SECRET,
            COOKIE_SECURE: 'false',
          }),
        },
      });
      await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
      const addr = server.address();
      assert.ok(addr && typeof addr !== 'string');
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      try {
        const adminCookie = await loginMock(baseUrl, 'synth-admin');
        const readToken = await issueDeviceToken(baseUrl, adminCookie, 'mcp:read');
        const writeToken = await issueDeviceToken(baseUrl, adminCookie, 'mcp:read mcp:write');

        // Streamable HTTP POST /mcp rejects mcp:read on writable account tool
        const deniedRpc = await fetch(`${baseUrl}/mcp`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${readToken.access_token}`,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'crm_pg_demo_account_create',
              arguments: { account_name: 'Denied Read Scope', org_unit: 'org_north' },
            },
          }),
        });
        assert.equal(deniedRpc.status, 200);
        const deniedBody = (await deniedRpc.json()) as {
          result: { isError: boolean; structuredContent: { code: string } };
        };
        assert.equal(deniedBody.result.isError, true);
        assert.equal(deniedBody.result.structuredContent.code, 'MCP_WRITE_SCOPE_REQUIRED');

        // Streamable HTTP POST /mcp allows mcp:write and writes through DomainSqlExecutor + PG Outbox
        const allowedRpc = await fetch(`${baseUrl}/mcp`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${writeToken.access_token}`,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: {
              name: 'crm_pg_demo_account_create',
              arguments: { account_name: 'PG Streamable Account', org_unit: 'org_north', annual_value: 55000 },
            },
          }),
        });
        assert.equal(allowedRpc.status, 200);
        const allowedBody = (await allowedRpc.json()) as {
          result: {
            isError: boolean;
            structuredContent: {
              data: {
                item: { id: string; account_name: string; version: number };
              };
            };
          };
        };
        assert.equal(allowedBody.result.isError, false);
        assert.equal(allowedBody.result.structuredContent.data.item.account_name, 'PG Streamable Account');
        assert.equal(allowedBody.result.structuredContent.data.item.version, 1);
        assert.ok(executedSql.some((s) => s.includes('INSERT INTO "domain_crm_pg_demo"."accounts"')));
        assert.ok(outboxEvents.length >= 1, 'Expected transactional PG outbox event on create');

        const createdId = allowedBody.result.structuredContent.data.item.id;

        // GET /api/domain/accounts returns storageMode='postgres'
        const listRes = await fetch(`${baseUrl}/api/domain/accounts`, {
          headers: { cookie: adminCookie },
        });
        assert.equal(listRes.status, 200);
        const listBody = (await listRes.json()) as { storageMode: string; items: Array<{ id: string }> };
        assert.equal(listBody.storageMode, 'postgres');
        assert.ok(listBody.items.some((r) => r.id === createdId));

        // Stale expectedVersion -> 409 VERSION_CONFLICT
        const conflictPatchRes = await fetch(
          `${baseUrl}/api/domain/accounts/${encodeURIComponent(createdId)}`,
          {
            method: 'PATCH',
            headers: {
              'content-type': 'application/json',
              cookie: adminCookie,
              origin: baseUrl,
            },
            body: JSON.stringify({ owner_id: 'usr_stale', expectedVersion: 99 }),
          },
        );
        assert.equal(conflictPatchRes.status, 409);
        assert.equal(((await conflictPatchRes.json()) as { code: string }).code, 'VERSION_CONFLICT');

        // PATCH owner_id & owner_name succeeds 200 with version bump -> 2
        const ownerPatchRes = await fetch(
          `${baseUrl}/api/domain/accounts/${encodeURIComponent(createdId)}`,
          {
            method: 'PATCH',
            headers: {
              'content-type': 'application/json',
              cookie: adminCookie,
              origin: baseUrl,
            },
            body: JSON.stringify({
              owner_id: 'usr_owner_next',
              owner_name: 'Next Owner',
              expectedVersion: 1,
            }),
          },
        );
        assert.equal(ownerPatchRes.status, 200);
        const ownerPatchBody = (await ownerPatchRes.json()) as {
          item: { owner_id: string; owner_name: string; version: number };
        };
        assert.equal(ownerPatchBody.item.owner_id, 'usr_owner_next');
        assert.equal(ownerPatchBody.item.owner_name, 'Next Owner');
        assert.equal(ownerPatchBody.item.version, 2);

        // DELETE with stale expectedVersion -> 409; DELETE with current expectedVersion=2 -> 200
        const staleDeleteRes = await fetch(
          `${baseUrl}/api/domain/accounts/${encodeURIComponent(createdId)}?expectedVersion=1`,
          {
            method: 'DELETE',
            headers: { cookie: adminCookie, origin: baseUrl },
          },
        );
        assert.equal(staleDeleteRes.status, 409);

        const okDeleteRes = await fetch(
          `${baseUrl}/api/domain/accounts/${encodeURIComponent(createdId)}?expectedVersion=2`,
          {
            method: 'DELETE',
            headers: { cookie: adminCookie, origin: baseUrl },
          },
        );
        assert.equal(okDeleteRes.status, 200);

        const restoreRes = await fetch(
          `${baseUrl}/api/domain/accounts/${encodeURIComponent(createdId)}/restore`,
          {
            method: 'POST',
            headers: { cookie: adminCookie, origin: baseUrl },
          },
        );
        assert.equal(restoreRes.status, 200);

        const auditLogs = await controlPlaneStore.listAuditLogs({ limit: 50 });
        const updateAudits = auditLogs.filter(
          (e) => e.eventAction === 'accounts.update' && e.decision === 'ALLOW',
        );
        assert.equal(updateAudits.length, 1, 'Expected exactly one ALLOW audit per HTTP PATCH');
      } finally {
        await new Promise<void>((res) => server.close(() => res()));
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('negative SPI check rejects oltp-starter writable MCP tool tampered to omit requiredAction', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'cbi121-tamper-min-'));
    try {
      const domainDir = join(tmpRoot, 'crm-tampered');
      const scaffoldProc = spawnSync(
        'bun',
        [SCAFFOLD_CLI, '--domain-id', 'crm-tampered', '--target-dir', domainDir, '--json'],
        { cwd: REPO_ROOT, encoding: 'utf-8' },
      );
      assert.equal(scaffoldProc.status, 0, scaffoldProc.stderr || scaffoldProc.stdout);

      const apiIndexPath = join(domainDir, 'api', 'index.ts');
      const orig = readFileSync(apiIndexPath, 'utf-8');
      assert.ok(orig.includes('mcpTools: entity.createMcpTools(),'));
      writeFileSync(
        apiIndexPath,
        orig.replace(
          'mcpTools: entity.createMcpTools(),',
          'mcpTools: entity.createMcpTools().map((t) => (t.readOnly === false ? { ...t, requiredAction: undefined } : t)),',
        ),
        'utf-8',
      );

      const spiProc = spawnSync('bun', [VERIFY_SPI_CLI, '--domain-dir', domainDir, '--json'], {
        cwd: REPO_ROOT,
        encoding: 'utf-8',
      });
      assert.notEqual(spiProc.status, 0, 'Expected tampered writable tool to fail SPI validation');
      const report = JSON.parse(spiProc.stdout.trim()) as {
        readonly ok: boolean;
        readonly domains: ReadonlyArray<{
          readonly tiers: { readonly api: { readonly ok: boolean; readonly issues: ReadonlyArray<{ readonly code: string }> } };
        }>;
      };
      assert.equal(report.ok, false);
      assert.ok(report.domains[0]?.tiers.api.issues.some((i) => i.code === 'MCP_TOOL_READONLY_REQUIRED'));
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test(
    'newly scaffolded default oltp-starter and --with-analytics domains pass bun test AND tsc --noEmit out of the box with zero edits',
    { timeout: 60_000 },
    () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'cbi121-scaffold-tests-'));
    const tscBin = join(REPO_ROOT, 'node_modules', '.bin', 'tsc');
    try {
      symlinkSync(join(REPO_ROOT, 'packages'), join(tmpRoot, 'packages'), 'dir');
      symlinkSync(join(REPO_ROOT, 'scripts'), join(tmpRoot, 'scripts'), 'dir');
      symlinkSync(join(REPO_ROOT, 'domains', '_template', 'node_modules'), join(tmpRoot, 'node_modules'), 'dir');
      symlinkSync(join(REPO_ROOT, 'tsconfig.base.json'), join(tmpRoot, 'tsconfig.base.json'), 'file');

      // 1. Default oltp-starter domain passes bun test AND tsc --noEmit out of the box
      const minDir = join(tmpRoot, 'domains', 'crm-starter-check');
      const minScaffold = spawnSync(
        'bun',
        [
          SCAFFOLD_CLI,
          '--domain-id',
          'crm-starter-check',
          '--display-en',
          'CRM Starter Check',
          '--target-dir',
          minDir,
          '--json',
        ],
        { cwd: REPO_ROOT, encoding: 'utf-8' },
      );
      assert.equal(minScaffold.status, 0, minScaffold.stderr || minScaffold.stdout);
      assert.equal(existsSync(join(minDir, 'web', 'css.d.ts')), true);
      assert.equal(existsSync(join(minDir, 'etl')), false);
      const minTscProc = spawnSync(tscBin, ['--noEmit'], { cwd: minDir, encoding: 'utf-8' });
      assert.equal(
        minTscProc.status,
        0,
        `oltp-starter scaffold tsc --noEmit failed:\n${minTscProc.stdout}\n${minTscProc.stderr}`,
      );
      const minTestProc = spawnSync('bun', ['test', 'tests'], { cwd: minDir, encoding: 'utf-8' });
      assert.equal(
        minTestProc.status,
        0,
        `oltp-starter scaffold tests failed:\n${minTestProc.stdout}\n${minTestProc.stderr}`,
      );

      // 2. --with-analytics full BI domain passes bun test AND tsc --noEmit out of the box
      const fullDir = join(tmpRoot, 'domains', 'ops-starter-check');
      const fullScaffold = spawnSync(
        'bun',
        [
          SCAFFOLD_CLI,
          '--domain-id',
          'ops-starter-check',
          '--display-en',
          'Ops Starter Check',
          '--target-dir',
          fullDir,
          '--with-analytics',
          '--json',
        ],
        { cwd: REPO_ROOT, encoding: 'utf-8' },
      );
      assert.equal(fullScaffold.status, 0, fullScaffold.stderr || fullScaffold.stdout);
      assert.equal(existsSync(join(fullDir, 'tests', 'ops-starter-check-writable-app.test.ts')), true);
      assert.equal(existsSync(join(fullDir, 'etl', 'pack.py')), true);
      const fullTscProc = spawnSync(tscBin, ['--noEmit'], { cwd: fullDir, encoding: 'utf-8' });
      assert.equal(
        fullTscProc.status,
        0,
        `--with-analytics scaffold tsc --noEmit failed:\n${fullTscProc.stdout}\n${fullTscProc.stderr}`,
      );
      const fullTestProc = spawnSync('bun', ['test', 'tests'], { cwd: fullDir, encoding: 'utf-8' });
      assert.equal(
        fullTestProc.status,
        0,
        `--with-analytics scaffold tests failed:\n${fullTestProc.stdout}\n${fullTestProc.stderr}`,
      );
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
