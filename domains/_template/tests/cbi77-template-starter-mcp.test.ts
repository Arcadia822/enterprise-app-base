import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { DeviceAuthorizationResponse, DeviceTokenResponse } from '@local-bi/contracts';
import {
  createPlatformServer,
  InMemoryControlPlaneStore,
  resolveAuthConfigFromEnv,
  STARTER_MCP_TOOL_NAMES,
} from '../../../packages/platform-core/src/index.ts';
import { CredentialsFileStore } from '../../../packages/mcp-bridge/src/index.ts';
import { templateApiExtension } from '../api/index.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BRIDGE_BIN_PATH = join(__dirname, '..', '..', '..', 'packages', 'mcp-bridge', 'bin', 'bi-mcp-bridge.mjs');
const TEST_SECRET = 'cbi77-template-starter-secret-at-least-32-bytes';

function seedTemplateLake(lakeRoot: string): void {
  const version = '2026-12-16-001';
  const domainDir = join(lakeRoot, templateApiExtension.domainId);
  const versionDir = join(domainDir, 'lake', `v=${version}`);
  mkdirSync(join(versionDir, 'ads'), { recursive: true });
  mkdirSync(join(versionDir, 'dwd'), { recursive: true });
  writeFileSync(
    join(domainDir, 'current-pointer.json'),
    JSON.stringify({
      domainId: templateApiExtension.domainId,
      activeVersion: version,
      previousVersion: null,
      switchedAt: '2026-12-16T02:00:00.000Z',
      manifestPath: `lake/v=${version}/release-manifest.json`,
      isSynthetic: true,
    }),
  );
  writeFileSync(
    join(versionDir, 'release-manifest.json'),
    JSON.stringify({
      domainId: templateApiExtension.domainId,
      dataVersion: version,
      generatedAt: '2026-12-16T01:58:00.000Z',
      artifacts: [],
    }),
  );
  writeFileSync(
    join(versionDir, 'ads', 'summary_cube.json'),
    JSON.stringify({
      rows: [
        { biz_month: '2026-11', dept: 'DEPT_NORTH', attribution_dept: 'DEPT_NORTH', record_count: 2, metric_total: 150, is_synthetic: true },
        { biz_month: '2026-12', dept: 'DEPT_NORTH', attribution_dept: 'DEPT_NORTH', record_count: 1, metric_total: 200, is_synthetic: true },
        { biz_month: '2026-12', dept: 'DEPT_SOUTH', attribution_dept: 'DEPT_SOUTH', record_count: 1, metric_total: 300, is_synthetic: true },
      ],
    }),
  );
  writeFileSync(
    join(versionDir, 'dwd', 'active_rows.json'),
    JSON.stringify({
      rows: [
        { source_id: 'WI-001', attribution_dept: 'DEPT_NORTH', category: 'OPS', status: 'OPEN', biz_date: '2026-11-10', biz_month: '2026-11', metric_value: 50, owner_name: 'Alice', is_synthetic: true, _search_doc: 'internal' },
        { source_id: 'WI-002', attribution_dept: 'DEPT_NORTH', category: 'SUPPORT', status: 'CLOSED', biz_date: '2026-11-22', biz_month: '2026-11', metric_value: 100, owner_name: 'Bob', is_synthetic: true, _search_doc: 'internal' },
        { source_id: 'WI-003', attribution_dept: 'DEPT_NORTH', category: 'OPS', status: 'CLOSED', biz_date: '2026-12-08', biz_month: '2026-12', metric_value: 200, owner_name: 'Alice', is_synthetic: true, _search_doc: 'internal' },
        { source_id: 'WI-004', attribution_dept: 'DEPT_SOUTH', category: 'SUPPORT', status: 'OPEN', biz_date: '2026-12-10', biz_month: '2026-12', metric_value: 300, owner_name: 'Carol', is_synthetic: true, _search_doc: 'internal' },
      ],
    }),
  );
}

function extractCookiePair(setCookieHeaders: readonly string[], name: string): string {
  for (const header of setCookieHeaders) {
    const first = header.split(';')[0] ?? '';
    const eq = first.indexOf('=');
    if (eq > 0 && first.slice(0, eq) === name) return first;
  }
  throw new Error(`Missing cookie ${name}`);
}

async function issueToken(baseUrl: string, personaId: string): Promise<DeviceTokenResponse> {
  const loginRes = await fetch(`${baseUrl}/api/auth/mock/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ personaId }),
  });
  assert.equal(loginRes.status, 200);
  const cookie = extractCookiePair(loginRes.headers.getSetCookie(), 'bi_sid');

  const codeRes = await fetch(`${baseUrl}/api/auth/device/code`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: 'bi-mcp-cli', scope: 'mcp:read offline_access' }),
  });
  const authz = (await codeRes.json()) as DeviceAuthorizationResponse;

  const verifyRes = await fetch(`${baseUrl}/api/auth/device/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: baseUrl, cookie },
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

describe('CBI-77: starter domain extension automatically exposes and executes all 10 Starter MCP tools', () => {
  test('executes all 10 Starter tools via POST /mcp AND packages/mcp-bridge stdio with cross-role RLS', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi77-template-lake-'));
    const authDir = mkdtempSync(join(tmpdir(), 'cbi77-template-auth-'));
    seedTemplateLake(lakeRoot);
    const clock = { nowMs: 1_765_800_000_000 };
    const controlPlaneStore = new InMemoryControlPlaneStore({ nowMs: () => clock.nowMs });
    const nowIso = '2026-12-16T00:00:00.000Z';
    await controlPlaneStore.savePermissionsConfig(
      templateApiExtension.domainId,
      {
        schemaVersion: 3,
        updatedAt: nowIso,
        updatedBy: 'usr_synth_admin',
        revision: 1,
        roles: [
          { id: 'role_north_analyst', name: 'North Analyst', createdAt: nowIso, updatedAt: nowIso },
          { id: 'role_viewer_summary', name: 'Summary Viewer', createdAt: nowIso, updatedAt: nowIso },
        ],
        userRoleAssignments: {
          usr_synth_analyst: ['role_north_analyst'],
          usr_synth_viewer: ['role_viewer_summary'],
        },
        loginAllowlist: {
          mode: 'allowlist',
          allowedUserIds: ['usr_synth_analyst', 'usr_synth_viewer'],
          allowedEmails: [],
          allowedDeptIds: [],
        },
        rules: [
          {
            id: 'rule-north-analyst',
            name: 'North Analyst',
            enabled: true,
            scope: { combinator: 'and', conditions: [{ dimension: 'role', operator: 'in', values: ['role_north_analyst'] }] },
            pageConfigs: { overview: {}, records: {}, analytics: {} },
            dataSourcePolicies: {
              work_items: { enabled: true, actions: ['read'], recordScope: { kind: 'all' } },
            },
            createdAt: nowIso,
            updatedAt: nowIso,
          },
          {
            id: 'rule-viewer-summary',
            name: 'Summary Viewer',
            enabled: true,
            scope: { combinator: 'and', conditions: [{ dimension: 'role', operator: 'in', values: ['role_viewer_summary'] }] },
            pageConfigs: { overview: {} },
            dataSourcePolicies: {
              work_items: { enabled: false, actions: [], recordScope: { kind: 'all' } },
            },
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        ],
        pagePolicies: { defaultPolicy: { allowedPages: [], variables: { mode: 'manual', allowUnfilteredAll: false, manualValues: [] } } },
        dataSourcePolicies: { defaultRules: {} },
      },
      'usr_synth_admin',
      'SEED_TEMPLATE_PERMS',
    );
    const authConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'mock',
      AUTH_SESSION_SECRET: TEST_SECRET,
    });
    const server = createPlatformServer({
      domainExtension: templateApiExtension,
      lakeRoot,
      controlPlane: { store: controlPlaneStore },
      auth: { config: authConfig, nowMs: () => clock.nowMs },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const adminTokens = await issueToken(baseUrl, 'synth-admin');
      const analystTokens = await issueToken(baseUrl, 'synth-analyst');
      const viewerTokens = await issueToken(baseUrl, 'synth-viewer');

      // 1. Run all 10 Starter tools end-to-end through real packages/mcp-bridge stdio process!
      const authFile = join(authDir, 'credentials.json');
      const store = new CredentialsFileStore(authFile);
      await store.save(baseUrl, {
        accessToken: adminTokens.access_token,
        refreshToken: adminTokens.refresh_token,
        expiresAtMs: clock.nowMs + adminTokens.expires_in * 1000,
        clientId: 'bi-mcp-cli',
        scope: adminTokens.scope,
        updatedAt: new Date(clock.nowMs).toISOString(),
      });

      const proc = spawn(process.execPath, [BRIDGE_BIN_PATH, 'serve', '--url', baseUrl, '--auth-file', authFile], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      proc.stdout.on('data', (c: Buffer) => outChunks.push(c));
      proc.stderr.on('data', (c: Buffer) => errChunks.push(c));

      const requests = [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_workspace_context', arguments: {} } },
        { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_data_sources', arguments: {} } },
        { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'describe_data_source', arguments: { dataSource: 'work_items' } } },
        { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'list_metrics', arguments: {} } },
        { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'query_records', arguments: { dataSource: 'work_items', filters: [{ field: 'attribution_dept', operator: 'org_exact', value: 'DEPT_NORTH' }] } } },
        { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'aggregate_table', arguments: { dataSource: 'work_items', groupBy: ['category'], metrics: [{ op: 'sum', field: 'metric_value', alias: 'total' }] } } },
        { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'analyze_funnel', arguments: { presetId: 'template-work-item-funnel' } } },
        { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'list_views_and_dashboards', arguments: {} } },
        { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'get_dashboard_summary', arguments: { pageId: 'overview' } } },
        { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'get_view_snapshot', arguments: { viewId: 'preset-open-work-items' } } },
      ];
      for (const req of requests) {
        proc.stdin.write(`${JSON.stringify(req)}\n`);
      }
      proc.stdin.end();

      const exitCode = await new Promise<number | null>((resolve) => proc.on('close', resolve));
      assert.equal(exitCode, 0, `bridge failed: ${Buffer.concat(errChunks).toString('utf8')}`);

      const replies = Buffer.concat(outChunks)
        .toString('utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { id: number; result: Record<string, unknown> });
      assert.equal(replies.length, 12);

      const listedTools = (replies.find((r) => r.id === 2)!.result.tools as Array<{ name: string; _meta: { tier: string } }>);
      const starterNames = listedTools.filter((t) => t._meta.tier === 'starter').map((t) => t.name);
      assert.deepEqual(starterNames, [...STARTER_MCP_TOOL_NAMES]);

      for (let id = 3; id <= 12; id += 1) {
        const reply = replies.find((r) => r.id === id)!;
        assert.equal(reply.result.isError, false, `Tool call id=${id} returned error: ${JSON.stringify(reply)}`);
      }

      const queryData = (replies.find((r) => r.id === 7)!.result.structuredContent as { data: { totalCount: number } }).data;
      assert.equal(queryData.totalCount, 3);

      const funnelData = (replies.find((r) => r.id === 9)!.result.structuredContent as { data: { stages: Array<{ stage: string; count: number }> } }).data;
      assert.deepEqual(funnelData.stages.map((s) => [s.stage, s.count]), [['OPEN', 4], ['CLOSED', 2]]);

      const dashData = (replies.find((r) => r.id === 11)!.result.structuredContent as { data: { kpis: Array<{ key: string; value: number }> } }).data;
      assert.equal(dashData.kpis.find((k) => k.key === 'metric_total')?.value, 650);

      // 2. Cross-role RLS on _template via POST /mcp
      const analystQueryRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${analystTokens.access_token}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'analyst-q',
          method: 'tools/call',
          params: { name: 'query_records', arguments: { dataSource: 'work_items' } },
        }),
      });
      const analystQueryBody = (await analystQueryRes.json()) as {
        result: { isError: boolean; structuredContent: { data: { rows: Array<{ source_id: string }> } } };
      };
      assert.equal(analystQueryBody.result.isError, false);
      assert.equal(analystQueryBody.result.structuredContent.data.rows.some((r) => r.source_id === 'WI-004'), false);
      assert.equal(analystQueryBody.result.structuredContent.data.rows.length, 3);

      // F3 regression: non-admin analyst can read Layer-1 work_summary AND overview dashboard with real non-zero KPIs!
      const analystSummaryRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${analystTokens.access_token}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'analyst-summary',
          method: 'tools/call',
          params: { name: 'query_records', arguments: { dataSource: 'work_summary' } },
        }),
      });
      const analystSummaryBody = (await analystSummaryRes.json()) as {
        result: { isError: boolean; structuredContent: { data: { totalCount: number } } };
      };
      assert.equal(analystSummaryBody.result.isError, false);
      assert.ok(analystSummaryBody.result.structuredContent.data.totalCount > 0);

      const analystDashRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${analystTokens.access_token}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'analyst-dash',
          method: 'tools/call',
          params: { name: 'get_dashboard_summary', arguments: { pageId: 'overview' } },
        }),
      });
      const analystDashBody = (await analystDashRes.json()) as {
        result: { isError: boolean; structuredContent: { data: { kpis: Array<{ key: string; value: number }> } } };
      };
      assert.equal(analystDashBody.result.isError, false);
      assert.equal(
        analystDashBody.result.structuredContent.data.kpis.find((k) => k.key === 'metric_total')?.value,
        650,
      );

      // Viewer (work_items disabled) is denied work_items row detail AND denied overview dashboard (F3 fail-closed requiredDataSources, never bogus 0 KPIs!)
      const viewerQueryRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${viewerTokens.access_token}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'viewer-q',
          method: 'tools/call',
          params: { name: 'query_records', arguments: { dataSource: 'work_items' } },
        }),
      });
      const viewerQueryBody = (await viewerQueryRes.json()) as {
        result: { isError: boolean; structuredContent: { code: string } };
      };
      assert.equal(viewerQueryBody.result.isError, true);
      assert.equal(viewerQueryBody.result.structuredContent.code, 'FORBIDDEN');

      const viewerDashRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${viewerTokens.access_token}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'viewer-dash',
          method: 'tools/call',
          params: { name: 'get_dashboard_summary', arguments: { pageId: 'overview' } },
        }),
      });
      const viewerDashBody = (await viewerDashRes.json()) as {
        result: { isError: boolean; structuredContent: { code: string } };
      };
      assert.equal(viewerDashBody.result.isError, true);
      assert.equal(viewerDashBody.result.structuredContent.code, 'FORBIDDEN');
    } finally {
      server.close();
      rmSync(lakeRoot, { recursive: true, force: true });
      rmSync(authDir, { recursive: true, force: true });
    }
  });
});
