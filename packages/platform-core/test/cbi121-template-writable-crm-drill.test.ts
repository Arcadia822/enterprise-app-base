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
  EffectivePermissionsResponse,
} from '@local-bi/contracts';
import {
  ENTITY_TRIPLES_TABLE,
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

describe('CBI-121: End-to-End Non-BI Writable CRM Demo App Scaffold & Drill', () => {
  test(
    'scripts/scaffold-domain.mjs --drill --minimal --domain-id crm-demo --json proves zero manual edits, Vite bundle isolation (zero legacy domain CSS/code), restored default dist, zero Parquet, writable HTTP/MCP & generic V3 RLS',
    { timeout: 60_000 },
    () => {
    const proc = spawnSync(
      'bun',
      [SCAFFOLD_CLI, '--drill', '--minimal', '--domain-id', 'crm-demo', '--json'],
      { cwd: REPO_ROOT, encoding: 'utf-8' },
    );
    assert.equal(
      proc.status,
      0,
      `Writable CRM demo drill failed (exit ${proc.status}): ${proc.stderr || proc.stdout}`,
    );

    const receipt = JSON.parse(proc.stdout.trim()) as {
      readonly ok: boolean;
      readonly domainId: string;
      readonly minimal: boolean;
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
    assert.equal(receipt.cleanedUp, true);
    assert.equal(existsSync(receipt.tempDir), false);
    assert.equal(receipt.parquetFileCount, 0);

    assert.equal(receipt.boundaries.ok, true);
    assert.deepEqual(receipt.boundaries.violations, []);
    assert.equal(receipt.spi.ok, true);
    assert.equal(receipt.autoDiscovery.ok, true);
    assert.equal(receipt.autoDiscovery.web, true);
    assert.equal(receipt.autoDiscovery.api, true);
    assert.equal(receipt.autoDiscovery.pipeline, true);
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

  test('scaffolded --minimal CRM domain executes parameterized SQL via DomainSqlExecutor and supports Streamable HTTP POST /mcp writable tools with zero Parquet', async () => {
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
          '--minimal',
          '--json',
        ],
        { cwd: REPO_ROOT, encoding: 'utf-8' },
      );
      assert.equal(scaffoldProc.status, 0, scaffoldProc.stderr || scaffoldProc.stdout);
      symlinkSync(join(REPO_ROOT, 'domains', '_template', 'node_modules'), join(tmpRoot, 'node_modules'), 'dir');

      // Verify --minimal generic V3 RLS (backed by @local-bi/contracts) fails closed on empty/wildcard negations & owner_name spoofing
      const recordsMod = (await import(
        pathToFileURL(join(domainDir, 'api', 'records-store.ts')).href
      )) as {
        readonly CRM_PG_DEMO_SEED_ACCOUNTS: ReadonlyArray<Record<string, unknown>>;
        readonly filterCrmPgDemoAccountsByV3Rls: (
          rows: ReadonlyArray<Record<string, unknown>>,
          authz: { readonly isAdmin: boolean; readonly effectivePermissions: EffectivePermissionsResponse },
        ) => Promise<ReadonlyArray<Record<string, unknown>>>;
      };
      const makeExprPerms = (condition: Record<string, unknown>): EffectivePermissionsResponse => ({
        ok: true,
        userId: 'usr_synth_analyst',
        isAdmin: false,
        isGuest: false,
        loginAllowed: true,
        permHash: 'test-hash',
        policyRevision: 1,
        allowedPages: ['overview', 'accounts'],
        variables: {
          mode: 'manual',
          allowUnfilteredAll: false,
          allowedValues: [],
        },
        dataSources: {
          crm_accounts: {
            allowed: true,
            mode: 'expression',
            allowedValues: [],
            actions: ['read', 'create', 'update', 'delete'],
            expressions: [{ combinator: 'all', conditions: [condition as never] }],
          },
        },
      });
      const emptyNotIn = await recordsMod.filterCrmPgDemoAccountsByV3Rls(
        recordsMod.CRM_PG_DEMO_SEED_ACCOUNTS,
        {
          isAdmin: false,
          effectivePermissions: makeExprPerms({
            field: 'stage',
            fieldType: 'enum',
            operator: 'not_in',
            values: [],
          }),
        },
      );
      assert.equal(emptyNotIn.length, 0, 'Empty not_in must fail closed to 0 rows');

      const wildcardNotIn = await recordsMod.filterCrmPgDemoAccountsByV3Rls(
        recordsMod.CRM_PG_DEMO_SEED_ACCOUNTS,
        {
          isAdmin: false,
          effectivePermissions: makeExprPerms({
            field: 'stage',
            fieldType: 'enum',
            operator: 'not_in',
            values: ['*', 'ACTIVE'],
          }),
        },
      );
      assert.equal(
        wildcardNotIn.some((r) => r.stage === 'ACTIVE'),
        false,
        'not_in ["*", "ACTIVE"] must NOT short-circuit wildcard to allow ACTIVE rows',
      );

      const emptyRowValNotIn = await recordsMod.filterCrmPgDemoAccountsByV3Rls(
        [{ ...recordsMod.CRM_PG_DEMO_SEED_ACCOUNTS[0]!, stage: '' }],
        {
          isAdmin: false,
          effectivePermissions: makeExprPerms({
            field: 'stage',
            fieldType: 'enum',
            operator: 'not_in',
            values: ['PAUSED'],
          }),
        },
      );
      assert.equal(emptyRowValNotIn.length, 0, 'Empty row value must fail closed on not_in');

      const spoofedOwner = await recordsMod.filterCrmPgDemoAccountsByV3Rls(
        [{ ...recordsMod.CRM_PG_DEMO_SEED_ACCOUNTS[0]!, owner_id: 'usr_ceo', owner_name: 'usr_attacker' }],
        {
          isAdmin: false,
          effectivePermissions: makeExprPerms({
            field: 'owner_id',
            fieldType: 'user_id',
            operator: 'eq',
            values: ['usr_attacker'],
          }),
        },
      );
      assert.equal(spoofedOwner.length, 0, 'owner_name must not spoof owner_id RLS');

      const { resolveApiDomainExtensionAsync } = await import('../../../apps/api/src/domain-registry.ts');
      const apiExt = await resolveApiDomainExtensionAsync('crm-pg-demo', { domainsRoot: domainsDir });
      assert.equal(apiExt.domainId, 'crm-pg-demo');
      assert.equal(apiExt.slices, undefined);
      assert.equal(apiExt.filterRowsByDataSourcePermissions, undefined);
      assert.equal(apiExt.compileDataSourcePermissionsWhere, undefined);

      const executedSql: string[] = [];
      const tripleTable = new Map<string, Record<string, unknown>>();
      const tripleKey = (r: Record<string, unknown>) =>
        `${String(r.domain_id)}\u0000${String(r.entity_type)}\u0000${String(r.subject_id)}\u0000${String(r.predicate)}`;
      const runTripleQuery = async (
        store: Map<string, Record<string, unknown>>,
        sql: string,
        params: readonly unknown[] = [],
      ) => {
        executedSql.push(sql);
        const upper = sql.trim().toUpperCase();
        if (upper.startsWith('SELECT PG_ADVISORY_XACT_LOCK(')) {
          return { rowCount: 1, rows: [{ pg_advisory_xact_lock: '' } as never] };
        }
        if (upper.startsWith('INSERT INTO')) {
          const row: Record<string, unknown> = {
            domain_id: params[0],
            entity_type: params[1],
            subject_id: params[2],
            predicate: params[3],
            object_type: params[4],
            object_text: params[5],
            object_num: params[6],
            object_bool: params[7],
            object_json: typeof params[8] === 'string' ? JSON.parse(params[8]) : params[8],
            object_ref: params[9],
            version: params[10],
            created_at: params[11],
            updated_at: params[12],
            updated_by: params[13],
          };
          store.set(tripleKey(row), row);
          return { rowCount: 1, rows: [structuredClone(row) as never] };
        }
        if (upper.startsWith('UPDATE')) {
          let count = 0;
          for (const row of store.values()) {
            if (
              row.domain_id === params[0] &&
              row.entity_type === params[1] &&
              row.subject_id === params[2] &&
              row.version !== params[3]
            ) {
              row.version = params[3];
              row.updated_at = params[4];
              row.updated_by = params[5];
              count += 1;
            }
          }
          return { rowCount: count, rows: [] };
        }
        if (upper.startsWith('DELETE FROM')) {
          let count = 0;
          for (const [k, row] of Array.from(store.entries())) {
            if (row.domain_id === params[0] && row.entity_type === params[1] && row.subject_id === params[2]) {
              store.delete(k);
              count += 1;
            }
          }
          return { rowCount: count, rows: count > 0 ? [{ subject_id: params[2] } as never] : [] };
        }
        if (upper.startsWith('SELECT')) {
          const matched = Array.from(store.values()).filter(
            (r) =>
              r.domain_id === params[0] &&
              r.entity_type === params[1] &&
              (params.length < 3 || r.subject_id === params[2]),
          );
          return { rowCount: matched.length, rows: matched.map((r) => structuredClone(r) as never) };
        }
        return { rowCount: 0, rows: [] };
      };
      const rawDomainDb: DomainSqlExecutor = {
        async query(sql, params = []) {
          return runTripleQuery(tripleTable, sql, params);
        },
        async withTransaction(fn) {
          const snapshot = new Map<string, Record<string, unknown>>();
          for (const [k, v] of tripleTable.entries()) snapshot.set(k, structuredClone(v));
          const tx: DomainSqlExecutor = {
            async query(sql, params = []) {
              return runTripleQuery(snapshot, sql, params);
            },
          };
          const result = await fn(tx);
          tripleTable.clear();
          for (const [k, v] of snapshot.entries()) tripleTable.set(k, v);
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

        // Streamable HTTP POST /mcp rejects mcp:read on writable CRM tool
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
              name: 'create_crm_pg_demo_account',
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

        // Streamable HTTP POST /mcp allows mcp:write and writes through DomainSqlExecutor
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
              name: 'create_crm_pg_demo_account',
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
                storageMode: string;
                created: { id: string; account_name: string; version?: number };
              };
            };
          };
        };
        assert.equal(allowedBody.result.isError, false);
        assert.equal(allowedBody.result.structuredContent.data.storageMode, 'pg_triple_store');
        assert.equal(allowedBody.result.structuredContent.data.created.account_name, 'PG Streamable Account');
        assert.equal(allowedBody.result.structuredContent.data.created.version, 1);
        assert.ok(executedSql.some((s) => s.includes(`INSERT INTO ${ENTITY_TRIPLES_TABLE}`)));

        // GET /api/domain/accounts/:id/triples and /api/domain/records/:id/triples both return PG triples
        const createdId = allowedBody.result.structuredContent.data.created.id;
        for (const basePath of ['/api/domain/accounts', '/api/domain/records']) {
          const triplesRes = await fetch(`${baseUrl}${basePath}/${encodeURIComponent(createdId)}/triples`, {
            headers: { cookie: adminCookie },
          });
          assert.equal(triplesRes.status, 200);
          const triplesBody = (await triplesRes.json()) as {
            storageMode: string;
            version: number;
            triples: Array<{ predicate: string; objectText: string | null }>;
          };
          assert.equal(triplesBody.storageMode, 'pg_triple_store');
          assert.equal(triplesBody.version, 1);
          assert.ok(
            triplesBody.triples.some(
              (t) => t.predicate === 'account_name' && t.objectText === 'PG Streamable Account',
            ),
          );
        }

        // Stale expected_version -> 409 CONFLICT
        const conflictPatchRes = await fetch(
          `${baseUrl}/api/domain/accounts/${encodeURIComponent(createdId)}`,
          {
            method: 'PATCH',
            headers: {
              'content-type': 'application/json',
              cookie: adminCookie,
              origin: baseUrl,
            },
            body: JSON.stringify({ owner_id: 'usr_stale', expected_version: 99 }),
          },
        );
        assert.equal(conflictPatchRes.status, 409);

        // PATCH owner_id & owner_name succeeds 200 with version bump -> 2 and emits exactly 1 ALLOW audit entry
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
              expected_version: 1,
            }),
          },
        );
        assert.equal(ownerPatchRes.status, 200);
        const ownerPatchBody = (await ownerPatchRes.json()) as {
          storageMode: string;
          account: { owner_id: string; owner_name: string; version?: number };
        };
        assert.equal(ownerPatchBody.storageMode, 'pg_triple_store');
        assert.equal(ownerPatchBody.account.owner_id, 'usr_owner_next');
        assert.equal(ownerPatchBody.account.owner_name, 'Next Owner');
        assert.equal(ownerPatchBody.account.version, 2);

        // DELETE with stale expected_version -> 409; DELETE with current expected_version=2 -> 200
        const staleDeleteRes = await fetch(
          `${baseUrl}/api/domain/accounts/${encodeURIComponent(createdId)}?expected_version=1`,
          {
            method: 'DELETE',
            headers: { cookie: adminCookie, origin: baseUrl },
          },
        );
        assert.equal(staleDeleteRes.status, 409);

        const okDeleteRes = await fetch(
          `${baseUrl}/api/domain/accounts/${encodeURIComponent(createdId)}?expected_version=2`,
          {
            method: 'DELETE',
            headers: { cookie: adminCookie, origin: baseUrl },
          },
        );
        assert.equal(okDeleteRes.status, 200);

        const auditLogs = await controlPlaneStore.listAuditLogs({ limit: 50 });
        const updateAudits = auditLogs.filter(
          (e) => e.eventAction === 'CRM_PG_DEMO_ACCOUNT_UPDATE' && e.decision === 'ALLOW',
        );
        assert.equal(updateAudits.length, 1, 'Expected exactly one ALLOW audit per HTTP PATCH');
      } finally {
        await new Promise<void>((res) => server.close(() => res()));
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('negative SPI check rejects --minimal writable MCP tool tampered to omit requiredAction', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'cbi121-tamper-min-'));
    try {
      const domainDir = join(tmpRoot, 'crm-tampered');
      const scaffoldProc = spawnSync(
        'bun',
        [SCAFFOLD_CLI, '--domain-id', 'crm-tampered', '--target-dir', domainDir, '--minimal', '--json'],
        { cwd: REPO_ROOT, encoding: 'utf-8' },
      );
      assert.equal(scaffoldProc.status, 0, scaffoldProc.stderr || scaffoldProc.stdout);

      const mcpPath = join(domainDir, 'api', 'mcp-tools.ts');
      const orig = readFileSync(mcpPath, 'utf-8');
      assert.ok(orig.includes("requiredAction: 'create',"));
      writeFileSync(mcpPath, orig.replace("requiredAction: 'create',", ''), 'utf-8');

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
    'newly scaffolded --minimal and full BI domains pass bun test AND tsc --noEmit out of the box with zero edits',
    { timeout: 60_000 },
    () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'cbi121-scaffold-tests-'));
    const tscBin = join(REPO_ROOT, 'node_modules', '.bin', 'tsc');
    try {
      symlinkSync(join(REPO_ROOT, 'packages'), join(tmpRoot, 'packages'), 'dir');
      symlinkSync(join(REPO_ROOT, 'scripts'), join(tmpRoot, 'scripts'), 'dir');
      symlinkSync(join(REPO_ROOT, 'domains', '_template', 'node_modules'), join(tmpRoot, 'node_modules'), 'dir');
      symlinkSync(join(REPO_ROOT, 'tsconfig.base.json'), join(tmpRoot, 'tsconfig.base.json'), 'file');

      // 1. Minimal domain passes bun test AND tsc --noEmit out of the box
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
          '--minimal',
          '--json',
        ],
        { cwd: REPO_ROOT, encoding: 'utf-8' },
      );
      assert.equal(minScaffold.status, 0, minScaffold.stderr || minScaffold.stdout);
      assert.equal(existsSync(join(minDir, 'web', 'css.d.ts')), true);
      const minTscProc = spawnSync(tscBin, ['--noEmit'], { cwd: minDir, encoding: 'utf-8' });
      assert.equal(
        minTscProc.status,
        0,
        `Minimal scaffold tsc --noEmit failed:\n${minTscProc.stdout}\n${minTscProc.stderr}`,
      );
      const minTestProc = spawnSync('bun', ['test', 'tests'], { cwd: minDir, encoding: 'utf-8' });
      assert.equal(
        minTestProc.status,
        0,
        `Minimal scaffold tests failed:\n${minTestProc.stdout}\n${minTestProc.stderr}`,
      );

      // 2. Full BI domain passes bun test AND tsc --noEmit out of the box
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
          '--json',
        ],
        { cwd: REPO_ROOT, encoding: 'utf-8' },
      );
      assert.equal(fullScaffold.status, 0, fullScaffold.stderr || fullScaffold.stdout);
      assert.equal(existsSync(join(fullDir, 'tests', 'ops-starter-check-writable-app.test.ts')), true);
      const fullTscProc = spawnSync(tscBin, ['--noEmit'], { cwd: fullDir, encoding: 'utf-8' });
      assert.equal(
        fullTscProc.status,
        0,
        `Full scaffold tsc --noEmit failed:\n${fullTscProc.stdout}\n${fullTscProc.stderr}`,
      );
      const fullTestProc = spawnSync('bun', ['test', 'tests'], { cwd: fullDir, encoding: 'utf-8' });
      assert.equal(
        fullTestProc.status,
        0,
        `Full scaffold tests failed:\n${fullTestProc.stdout}\n${fullTestProc.stderr}`,
      );
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
