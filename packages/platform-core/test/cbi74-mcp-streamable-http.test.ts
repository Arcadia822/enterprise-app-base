import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type {
  ApiDomainExtension,
  ColumnWhitelist,
  DeviceAuthorizationResponse,
  DeviceTokenResponse,
  DomainCerbosPolicyBundle,
  DomainMcpToolDef,
} from '@local-bi/contracts';
import {
  createPlatformServer,
  InMemoryControlPlaneStore,
  MCP_PROTOCOL_VERSION,
  resolveAuthConfigFromEnv,
  signAccessJwt,
  type PlatformServerOptions,
} from '../src/index.ts';

const TEST_SECRET = 'cbi74-streamable-http-secret-with-at-least-32-bytes';

const SAMPLE_WHITELIST: ColumnWhitelist = {
  ledger_row: {
    owner_dept_id: { col: 'attribution_dept', duckdbType: 'VARCHAR' },
    is_synthetic: { col: 'is_synthetic', duckdbType: 'BOOLEAN' },
  },
};

const SAMPLE_CERBOS_BUNDLE: DomainCerbosPolicyBundle = {
  domainId: 'sample-streamable-bi',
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
          id: 'allow-user-dept',
          actions: ['view_detail'],
          effect: 'EFFECT_ALLOW',
          roles: ['platform_user'],
          condition: {
            kind: 'all',
            of: [
              { kind: 'principal_attr_eq', attr: 'status', value: 'active' },
              { kind: 'principal_attr_eq', attr: 'allow_detail_drilldown', value: true },
              {
                kind: 'resource_attr_in_principal_list',
                resourceAttr: 'owner_dept_id',
                principalAttr: 'allowed_dept_ids',
              },
            ],
          },
        },
      ],
    },
  ],
};

function createSampleExtension(options?: {
  readonly mcpServerInfo?: { readonly name: string; readonly version?: string };
  readonly tools?: DomainMcpToolDef[];
}): ApiDomainExtension {
  const tools: DomainMcpToolDef[] = options?.tools ?? [
    {
      name: 'query_summary',
      description: 'Read summary metrics',
      readOnly: true,
      sliceName: 'summary_cube',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 50 },
        },
      },
    },
    {
      name: 'query_ledger_rows',
      description: 'Read row-scoped ledger entries',
      readOnly: true,
      targetKind: 'ledger_row',
      cerbosAction: 'view_detail',
      sliceName: 'ledger_detail',
    },
    {
      name: 'admin_policy_inspect',
      description: 'Admin-only policy inspection',
      readOnly: true,
      cerbosAction: 'manage_platform',
    },
  ];

  return {
    domainId: 'sample-streamable-bi',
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
      {
        name: 'ledger_detail',
        lakeArtifact: 'dwd/ledger_detail.json',
        wave: 2,
        cerbosResource: 'ledger_row',
        cerbosAction: 'view_detail',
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
    mcpTools: tools,
    ...(options?.mcpServerInfo ? { mcpServerInfo: options.mcpServerInfo } : {}),
    cerbos: SAMPLE_CERBOS_BUNDLE,
  };
}

function seedLake(lakeRoot: string, domainId: string, version = '2026-12-15-001'): void {
  const domainDir = join(lakeRoot, domainId);
  const versionDir = join(domainDir, 'lake', `v=${version}`);
  mkdirSync(join(versionDir, 'ads'), { recursive: true });
  mkdirSync(join(versionDir, 'dwd'), { recursive: true });
  writeFileSync(
    join(domainDir, 'current-pointer.json'),
    JSON.stringify({
      domainId,
      activeVersion: version,
      previousVersion: null,
      switchedAt: '2026-12-15T00:00:00.000Z',
      manifestPath: `lake/v=${version}/release-manifest.json`,
      isSynthetic: true,
    }),
  );
  writeFileSync(
    join(versionDir, 'release-manifest.json'),
    JSON.stringify({
      domainId,
      dataVersion: version,
      generatedAt: '2026-12-15T00:00:00.000Z',
      artifacts: [],
    }),
  );
  writeFileSync(
    join(versionDir, 'ads', 'summary_cube.json'),
    JSON.stringify({
      rows: [
        { biz_month: '2026-11', metric_value: 100 },
        { biz_month: '2026-12', metric_value: 250 },
      ],
    }),
  );
  writeFileSync(
    join(versionDir, 'dwd', 'ledger_detail.json'),
    JSON.stringify([
      { row_id: 'r1', attribution_dept: 'dept_analytics', amount: 120 },
      { row_id: 'r2', attribution_dept: 'dept_operations', amount: 240 },
    ]),
  );
}

function extractCookiePair(setCookieHeaders: readonly string[], name: string): string {
  for (const header of setCookieHeaders) {
    const firstPart = header.split(';')[0] ?? '';
    const eq = firstPart.indexOf('=');
    if (eq > 0 && firstPart.slice(0, eq) === name) {
      return firstPart;
    }
  }
  throw new Error(`Expected Set-Cookie for ${name}`);
}

async function withServer(
  options: {
    readonly domainExtension?: ApiDomainExtension;
    readonly mcp?: PlatformServerOptions['mcp'];
    readonly envOverrides?: Record<string, string | undefined>;
    readonly auth?: Partial<PlatformServerOptions['auth']>;
  },
  fn: (ctx: {
    readonly baseUrl: string;
    readonly controlPlaneStore: InMemoryControlPlaneStore;
    readonly domainExtension: ApiDomainExtension;
    readonly clock: { nowMs: number };
  }) => Promise<void>,
): Promise<void> {
  const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi74-mcp-http-'));
  const domainExtension = options.domainExtension ?? createSampleExtension();
  seedLake(lakeRoot, domainExtension.domainId);
  const clock = { nowMs: 1_765_800_000_000 };
  const controlPlaneStore = new InMemoryControlPlaneStore({ nowMs: () => clock.nowMs });
  const authConfig = resolveAuthConfigFromEnv({
    AUTH_PROVIDER: 'mock',
    AUTH_SESSION_SECRET: TEST_SECRET,
    AUTH_ALLOWED_ORIGINS: 'http://127.0.0.1:3000,http://localhost:3000',
    ...options.envOverrides,
  });

  const server = createPlatformServer({
    domainExtension,
    lakeRoot,
    controlPlane: { store: controlPlaneStore },
    auth: {
      config: authConfig,
      nowMs: () => clock.nowMs,
      ...options.auth,
    },
    ...(options.mcp ? { mcp: options.mcp } : {}),
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    server.close();
    rmSync(lakeRoot, { recursive: true, force: true });
    throw new Error('Expected TCP port');
  }

  try {
    await fn({
      baseUrl: `http://127.0.0.1:${addr.port}`,
      controlPlaneStore,
      domainExtension,
      clock,
    });
  } finally {
    server.close();
    rmSync(lakeRoot, { recursive: true, force: true });
  }
}

async function loginMockWebUser(baseUrl: string, personaId: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/mock/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ personaId }),
  });
  assert.equal(res.status, 200);
  return extractCookiePair(res.headers.getSetCookie(), 'bi_sid');
}

async function issueMcpTokens(baseUrl: string, cookie: string): Promise<DeviceTokenResponse> {
  const codeRes = await fetch(`${baseUrl}/api/auth/device/code`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: 'bi-mcp-cli', scope: 'mcp:read offline_access' }),
  });
  assert.equal(codeRes.status, 200);
  const authz = (await codeRes.json()) as DeviceAuthorizationResponse;

  const approveRes = await fetch(`${baseUrl}/api/auth/device/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: baseUrl, cookie },
    body: JSON.stringify({ user_code: authz.user_code, decision: 'approve' }),
  });
  assert.equal(approveRes.status, 200);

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

describe('CBI-74: Standard MCP Streamable HTTP Endpoint (/mcp)', () => {
  test('supports initialize, notifications/initialized, ping, permission-filtered tools/list, tools/call, and backward-compatible REST endpoints', async () => {
    await withServer({}, async ({ baseUrl, controlPlaneStore }) => {
      const analystCookie = await loginMockWebUser(baseUrl, 'synth-analyst');
      const analystTokens = await issueMcpTokens(baseUrl, analystCookie);

      const initRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${analystTokens.access_token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
        }),
      });
      assert.equal(initRes.status, 200);
      assert.equal(initRes.headers.get('mcp-protocol-version'), MCP_PROTOCOL_VERSION);
      const initBody = (await initRes.json()) as {
        jsonrpc: string;
        id: number;
        result: { protocolVersion: string; capabilities: { tools: Record<string, unknown> }; serverInfo: { name: string; version: string } };
      };
      assert.equal(initBody.jsonrpc, '2.0');
      assert.equal(initBody.id, 1);
      assert.equal(initBody.result.protocolVersion, '2025-03-26');
      assert.deepEqual(initBody.result.capabilities, { tools: {} });
      assert.equal(initBody.result.serverInfo.name, 'local-bi-mcp');

      const notifRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${analystTokens.access_token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/initialized',
        }),
      });
      assert.equal(notifRes.status, 202);
      assert.equal(await notifRes.text(), '');

      const pingRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${analystTokens.access_token}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 'p-1', method: 'ping' }),
      });
      assert.equal(pingRes.status, 200);
      assert.deepEqual(await pingRes.json(), { jsonrpc: '2.0', id: 'p-1', result: {} });

      const listRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${analystTokens.access_token}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      });
      assert.equal(listRes.status, 200);
      const listBody = (await listRes.json()) as {
        result: {
          tools: Array<{
            name: string;
            description: string;
            inputSchema: Record<string, unknown>;
            annotations: { readOnlyHint: boolean };
          }>;
        };
      };
      const analystToolNames = listBody.result.tools.map((t) => t.name);
      assert.ok(analystToolNames.includes('query_summary'));
      assert.ok(analystToolNames.includes('query_ledger_rows'));
      assert.equal(analystToolNames.includes('admin_policy_inspect'), false);
      for (const tool of listBody.result.tools) {
        assert.equal(tool.annotations.readOnlyHint, true);
        assert.equal(tool.inputSchema.type, 'object');
      }

      const callSummaryRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${analystTokens.access_token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'query_summary', arguments: { limit: 1 } },
        }),
      });
      assert.equal(callSummaryRes.status, 200);
      const callSummaryBody = (await callSummaryRes.json()) as {
        result: {
          content: Array<{ type: string; text: string }>;
          structuredContent: { ok: boolean; tool: string; readOnly: boolean; data: { rows: unknown[] } };
          isError: boolean;
        };
      };
      assert.equal(callSummaryBody.result.isError, false);
      assert.equal(callSummaryBody.result.content[0]?.type, 'text');
      assert.equal(callSummaryBody.result.structuredContent.ok, true);
      assert.equal(callSummaryBody.result.structuredContent.tool, 'query_summary');
      assert.equal(callSummaryBody.result.structuredContent.readOnly, true);
      assert.equal(callSummaryBody.result.structuredContent.data.rows.length, 1);
      assert.deepEqual(
        JSON.parse(callSummaryBody.result.content[0]!.text),
        callSummaryBody.result.structuredContent,
      );

      // Row-level enforcement on Layer 2 ledger rows: analyst only sees dept_analytics
      const callLedgerRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${analystTokens.access_token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'query_ledger_rows', arguments: {} },
        }),
      });
      assert.equal(callLedgerRes.status, 200);
      const callLedgerBody = (await callLedgerRes.json()) as {
        result: {
          structuredContent: { data: { rows: Array<{ row_id: string; attribution_dept: string }> } };
          isError: boolean;
        };
      };
      assert.equal(callLedgerBody.result.isError, false);
      assert.deepEqual(
        callLedgerBody.result.structuredContent.data.rows.map((r) => r.attribution_dept),
        ['dept_analytics'],
      );

      // Policy-denied admin tool returns MCP isError: true and writes DENY audit log
      const callDeniedRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${analystTokens.access_token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: { name: 'admin_policy_inspect', arguments: {} },
        }),
      });
      assert.equal(callDeniedRes.status, 200);
      const callDeniedBody = (await callDeniedRes.json()) as {
        result: { isError: boolean; structuredContent: { ok: boolean; code: string } };
      };
      assert.equal(callDeniedBody.result.isError, true);
      assert.equal(callDeniedBody.result.structuredContent.code, 'FORBIDDEN');

      // Unknown tool returns JSON-RPC -32602 Invalid params
      const unknownToolRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${analystTokens.access_token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
          params: { name: 'nonexistent_tool', arguments: {} },
        }),
      });
      assert.equal(unknownToolRes.status, 200);
      const unknownToolBody = (await unknownToolRes.json()) as { error: { code: number } };
      assert.equal(unknownToolBody.error.code, -32602);

      // Legacy REST endpoints stay 100% backward compatible
      const legacyListRes = await fetch(`${baseUrl}/api/mcp/tools`, {
        headers: { authorization: `Bearer ${analystTokens.access_token}` },
      });
      assert.equal(legacyListRes.status, 200);
      const legacyListBody = (await legacyListRes.json()) as {
        ok: boolean;
        tools: Array<{ name: string; authorized: boolean; tier?: string }>;
      };
      assert.equal(legacyListBody.ok, true);
      assert.equal(legacyListBody.tools.length, 13);
      assert.equal(legacyListBody.tools.filter((t) => t.tier === 'starter').length, 10);
      assert.equal(legacyListBody.tools.filter((t) => t.tier === 'domain').length, 3);

      const legacyCallRes = await fetch(`${baseUrl}/api/mcp/tools/call`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${analystTokens.access_token}`,
        },
        body: JSON.stringify({ name: 'query_summary', arguments: { limit: 2 } }),
      });
      assert.equal(legacyCallRes.status, 200);
      assert.equal(((await legacyCallRes.json()) as { ok: boolean }).ok, true);

      // Admin user sees admin_policy_inspect in tools/list
      const adminCookie = await loginMockWebUser(baseUrl, 'synth-admin');
      const adminTokens = await issueMcpTokens(baseUrl, adminCookie);
      const adminListRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${adminTokens.access_token}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list' }),
      });
      const adminListBody = (await adminListRes.json()) as { result: { tools: Array<{ name: string }> } };
      assert.ok(adminListBody.result.tools.some((t) => t.name === 'admin_policy_inspect'));

      const audits = await controlPlaneStore.listAuditLogs({ channel: 'MCP' });
      assert.ok(audits.some((a) => a.eventAction === 'MCP_TOOLS_LISTED' && a.decision === 'ALLOW'));
      assert.ok(audits.some((a) => a.eventAction === 'MCP_TOOL_CALL' && a.decision === 'ALLOW'));
      assert.ok(audits.some((a) => a.eventAction === 'MCP_TOOL_CALL' && a.decision === 'DENY'));
    });
  });

  test('returns 401 + WWW-Authenticate: Bearer + Device Flow discovery for missing, web-aud, expired, and revoked tokens', async () => {
    await withServer(
      {
        domainExtension: createSampleExtension({
          mcpServerInfo: { name: 'Custom BI MCP', version: '2.3.4' },
        }),
      },
      async ({ baseUrl, clock }) => {
        // 1. Missing Authorization header
        const missingRes = await fetch(`${baseUrl}/mcp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
        });
        assert.equal(missingRes.status, 401);
        assert.match(missingRes.headers.get('www-authenticate') ?? '', /^Bearer\b/);
        const missingBody = (await missingRes.json()) as Record<string, unknown>;
        assert.equal(missingBody.device_authorization_endpoint, '/api/auth/device/code');
        assert.equal(missingBody.token_endpoint, '/api/auth/device/token');
        assert.equal(missingBody.verification_uri, '/device');

        // 2. Wrong audience (bi-web JWT)
        const webJwt = signAccessJwt(
          { sub: 'u-1', sid: 'sid-1', pv: 1, ep: 1, roles: ['platform_user'], synth: true },
          TEST_SECRET,
          300,
          Math.floor(clock.nowMs / 1000),
        );
        const wrongAudRes = await fetch(`${baseUrl}/mcp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${webJwt}` },
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
        });
        assert.equal(wrongAudRes.status, 401);
        assert.match(wrongAudRes.headers.get('www-authenticate') ?? '', /^Bearer\b.*invalid_token/);
        assert.equal(((await wrongAudRes.json()) as Record<string, unknown>).token_endpoint, '/api/auth/device/token');

        // 3. Valid token -> serverInfo uses domain-injected name
        const cookie = await loginMockWebUser(baseUrl, 'synth-analyst');
        const tokens = await issueMcpTokens(baseUrl, cookie);
        const initRes = await fetch(`${baseUrl}/mcp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens.access_token}` },
          body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'initialize' }),
        });
        assert.equal(initRes.status, 200);
        const initBody = (await initRes.json()) as { result: { serverInfo: { name: string; version: string } } };
        assert.deepEqual(initBody.result.serverInfo, { name: 'Custom BI MCP', version: '2.3.4' });

        // 4. Revoked token -> 401 + WWW-Authenticate: Bearer + discovery payload
        const revokeRes = await fetch(`${baseUrl}/api/auth/device/revoke`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token: tokens.refresh_token, client_id: 'bi-mcp-cli' }),
        });
        assert.equal(revokeRes.status, 200);
        const revokedRes = await fetch(`${baseUrl}/mcp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens.access_token}` },
          body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'ping' }),
        });
        assert.equal(revokedRes.status, 401);
        assert.match(revokedRes.headers.get('www-authenticate') ?? '', /^Bearer\b.*invalid_token/);
        const revokedBody = (await revokedRes.json()) as Record<string, unknown>;
        assert.equal(revokedBody.code, 'SESSION_REVOKED');
        assert.equal(revokedBody.device_authorization_endpoint, '/api/auth/device/code');
        assert.equal(revokedBody.token_endpoint, '/api/auth/device/token');
        assert.equal(revokedBody.verification_uri, '/device');

        // 5. Expired token -> 401 + WWW-Authenticate: Bearer + discovery payload
        const freshTokens = await issueMcpTokens(baseUrl, cookie);
        clock.nowMs += (freshTokens.expires_in + 60) * 1000;
        const expiredRes = await fetch(`${baseUrl}/mcp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${freshTokens.access_token}` },
          body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'ping' }),
        });
        assert.equal(expiredRes.status, 401);
        assert.match(expiredRes.headers.get('www-authenticate') ?? '', /^Bearer\b.*invalid_token/);
        assert.equal(((await expiredRes.json()) as Record<string, unknown>).verification_uri, '/device');
      },
    );
  });

  test('handles GET/DELETE/OPTIONS, CORS origin validation, JSON-RPC errors, kill-switch, and readOnly tamper fail-closed', async () => {
    const ext = createSampleExtension();
    await withServer({ domainExtension: ext }, async ({ baseUrl, controlPlaneStore }) => {
      const getRes = await fetch(`${baseUrl}/mcp`, { method: 'GET' });
      assert.equal(getRes.status, 405);
      assert.equal(getRes.headers.get('allow'), 'POST, OPTIONS');

      const delRes = await fetch(`${baseUrl}/mcp`, { method: 'DELETE' });
      assert.equal(delRes.status, 405);

      const optAllowed = await fetch(`${baseUrl}/mcp`, {
        method: 'OPTIONS',
        headers: { origin: 'http://localhost:3000' },
      });
      assert.equal(optAllowed.status, 204);
      assert.equal(optAllowed.headers.get('access-control-allow-origin'), 'http://localhost:3000');

      const badOrigin = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
      assert.equal(badOrigin.status, 403);

      const cookie = await loginMockWebUser(baseUrl, 'synth-analyst');
      const tokens = await issueMcpTokens(baseUrl, cookie);

      // Parse error (-32700)
      const parseErr = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens.access_token}` },
        body: '{invalid-json',
      });
      assert.equal(parseErr.status, 400);
      assert.equal(((await parseErr.json()) as { error: { code: number } }).error.code, -32700);

      // Method not found (-32601)
      const unknownMethod = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens.access_token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'resources/list' }),
      });
      assert.equal(unknownMethod.status, 200);
      assert.equal(((await unknownMethod.json()) as { error: { code: number } }).error.code, -32601);

      // Kill switch blocks /mcp with 403 KILL_SWITCH_ACTIVE
      await controlPlaneStore.triggerKillSwitch({
        actorUserId: 'admin',
        reason: 'cbi74 drill',
      });
      const ksRes = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens.access_token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'ping' }),
      });
      assert.equal(ksRes.status, 403);
      assert.equal(((await ksRes.json()) as { code: string }).code, 'KILL_SWITCH_ACTIVE');

      // Clearing kill switch with enableMcp: false keeps MCP disabled (403 MCP_DISABLED on /api/auth/device/code)
      await controlPlaneStore.clearKillSwitch({
        actorUserId: 'admin',
        enableMcp: false,
      });
      const disabledCodeRes = await fetch(`${baseUrl}/api/auth/device/code`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_id: 'bi-mcp-cli' }),
      });
      assert.equal(disabledCodeRes.status, 403);
      assert.equal(((await disabledCodeRes.json()) as { code: string }).code, 'MCP_DISABLED');

      // Re-enable MCP, issue new token, then verify MCP_DISABLED on /mcp and runtime readOnly tamper
      await controlPlaneStore.clearKillSwitch({
        actorUserId: 'admin',
        enableMcp: true,
      });
      const cookie2 = await loginMockWebUser(baseUrl, 'synth-analyst');
      const tokens2 = await issueMcpTokens(baseUrl, cookie2);

      // Runtime readOnly: false tamper fails closed with MCP_READONLY_VIOLATION
      (ext.mcpTools![0] as unknown as { readOnly: boolean }).readOnly = false;

      const tamperCall = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${tokens2.access_token}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 12,
          method: 'tools/call',
          params: { name: 'query_summary', arguments: {} },
        }),
      });
      assert.equal(tamperCall.status, 200);
      const tamperBody = (await tamperCall.json()) as {
        result: { isError: boolean; structuredContent: { code: string } };
      };
      assert.equal(tamperBody.result.isError, true);
      assert.equal(tamperBody.result.structuredContent.code, 'MCP_READONLY_VIOLATION');
    });
  });

  test('OAuth SSO login/callback preserves /device?user_code=XXXX-XXXX returnTo and rejects open redirects', async () => {
    await withServer({}, async ({ baseUrl }) => {
      const targetReturnTo = '/device?user_code=ABCD-2345';
      const loginRes = await fetch(
        `${baseUrl}/api/auth/mock/login?persona=synth-analyst&returnTo=${encodeURIComponent(targetReturnTo)}`,
        { redirect: 'manual' },
      );
      assert.equal(loginRes.status, 302);
      const txCookie = extractCookiePair(loginRes.headers.getSetCookie(), 'bi_oauth_tx');
      const callbackUrl = loginRes.headers.get('location');
      assert.ok(callbackUrl, 'Expected redirect location to callback');

      const cbRes = await fetch(callbackUrl, {
        redirect: 'manual',
        headers: { cookie: txCookie },
      });
      assert.equal(cbRes.status, 302);
      assert.equal(cbRes.headers.get('location'), targetReturnTo);

      // Open redirect attempts must fail closed to '/'
      for (const badTarget of [
        'https://evil.example/device?user_code=ABCD-2345',
        '//evil.example/device?user_code=ABCD-2345',
        '/\\evil.example/device',
        '/%2f%2fevil.example/device',
      ]) {
        const badLogin = await fetch(
          `${baseUrl}/api/auth/mock/login?persona=synth-analyst&returnTo=${encodeURIComponent(badTarget)}`,
          { redirect: 'manual' },
        );
        assert.equal(badLogin.status, 302);
        const badTx = extractCookiePair(badLogin.headers.getSetCookie(), 'bi_oauth_tx');
        const badCb = await fetch(badLogin.headers.get('location')!, {
          redirect: 'manual',
          headers: { cookie: badTx },
        });
        assert.equal(badCb.status, 302);
        assert.equal(
          badCb.headers.get('location'),
          '/',
          `Open redirect target "${badTarget}" must fail closed to "/"`,
        );
      }
    });
  });
});
