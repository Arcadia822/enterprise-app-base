import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type {
  AccountSessionRevokeResponse,
  AccountSessionsResponse,
  ApiDomainExtension,
  ApiErrorEnvelope,
  ColumnWhitelist,
  DeviceAuthorizationResponse,
  DeviceTokenResponse,
  DomainCerbosPolicyBundle,
} from '@local-bi/contracts';
import {
  InMemoryControlPlaneStore,
  createPlatformServer,
  resolveAuthConfigFromEnv,
} from '../src/index.ts';

const TEST_SECRET = 'cbi79-unified-account-sessions-test-secret-0123456789abcdef';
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

async function withServer(
  options: { readonly envOverrides?: Record<string, string | undefined> },
  fn: (ctx: {
    readonly baseUrl: string;
    readonly controlPlaneStore: InMemoryControlPlaneStore;
    readonly clock: { nowMs: number };
  }) => Promise<void>,
): Promise<void> {
  const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi79-sessions-'));
  const domainExtension = createSampleExtension();
  seedLake(lakeRoot, domainExtension.domainId);
  const clock = { nowMs: 1_765_840_000_000 };
  const controlPlaneStore = new InMemoryControlPlaneStore({ nowMs: () => clock.nowMs });
  const authConfig = resolveAuthConfigFromEnv({
    AUTH_PROVIDER: 'mock',
    AUTH_SESSION_SECRET: TEST_SECRET,
    AUTH_ALLOWED_ORIGINS: ORIGIN,
    AUTH_ALLOW_GUEST: 'true',
    ...options.envOverrides,
  });

  const server = createPlatformServer({
    domainExtension,
    lakeRoot,
    controlPlane: { store: controlPlaneStore },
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
    await fn({
      baseUrl: `http://127.0.0.1:${addr.port}`,
      controlPlaneStore,
      clock,
    });
  } finally {
    server.close();
    rmSync(lakeRoot, { recursive: true, force: true });
  }
}

async function loginMockWebUser(
  baseUrl: string,
  personaId: string,
  userAgent?: string,
): Promise<{ readonly cookie: string; readonly sessionId: string }> {
  const res = await fetch(`${baseUrl}/api/auth/mock/login`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(userAgent ? { 'user-agent': userAgent } : {}),
    },
    body: JSON.stringify({ personaId }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { session: { sessionId: string } };
  return {
    cookie: extractCookiePair(res.headers.getSetCookie(), 'bi_sid'),
    sessionId: body.session.sessionId,
  };
}

async function issueMcpTokens(
  baseUrl: string,
  cookie: string,
  clientId = 'bi-mcp-cli',
): Promise<DeviceTokenResponse> {
  const codeRes = await fetch(`${baseUrl}/api/auth/device/code`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: clientId, scope: 'mcp:read offline_access' }),
  });
  assert.equal(codeRes.status, 200);
  const authz = (await codeRes.json()) as DeviceAuthorizationResponse;

  const approveRes = await fetch(`${baseUrl}/api/auth/device/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie, origin: ORIGIN },
    body: JSON.stringify({ user_code: authz.user_code, decision: 'approve' }),
  });
  assert.equal(approveRes.status, 200);

  const tokenRes = await fetch(`${baseUrl}/api/auth/device/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: authz.device_code,
      client_id: clientId,
    }),
  });
  assert.equal(tokenRes.status, 200);
  return (await tokenRes.json()) as DeviceTokenResponse;
}

describe('CBI-79: Unified Account Sessions API (/api/auth/sessions & /api/auth/sessions/revoke)', () => {
  test('GET /api/auth/sessions requires auth, blocks guests, unifies WEB+MCP sorted with current first, and returns strictly sanitized fields', async () => {
    await withServer({}, async ({ baseUrl, clock }) => {
      const unauthRes = await fetch(`${baseUrl}/api/auth/sessions`);
      assert.equal(unauthRes.status, 401);
      assert.equal(unauthRes.headers.get('cache-control'), 'no-store');
      const unauthVary = (unauthRes.headers.get('vary') ?? '').toLowerCase();
      assert.ok(unauthVary.includes('cookie'));
      assert.ok(unauthVary.includes('authorization'));

      const guestLogin = await fetch(`${baseUrl}/api/auth/guest/login`, {
        method: 'POST',
        headers: { origin: ORIGIN },
      });
      assert.equal(guestLogin.status, 403);
      assert.equal(((await guestLogin.json()) as ApiErrorEnvelope).code, 'FORBIDDEN');

      const web1 = await loginMockWebUser(
        baseUrl,
        'synth-analyst',
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
      );
      clock.nowMs += 10_000;
      const mcp1 = await issueMcpTokens(baseUrl, web1.cookie, 'bi-mcp-cli');
      clock.nowMs += 10_000;
      const web2 = await loginMockWebUser(
        baseUrl,
        'synth-analyst',
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15',
      );
      clock.nowMs += 10_000;
      const mcp2 = await issueMcpTokens(baseUrl, web1.cookie, 'claude-desktop-mcp');
      clock.nowMs += 10_000;
      await loginMockWebUser(baseUrl, 'synth-viewer', 'Mozilla/5.0 Firefox/133.0');

      const res = await fetch(`${baseUrl}/api/auth/sessions`, {
        headers: { cookie: web1.cookie },
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      const vary = (res.headers.get('vary') ?? '').toLowerCase();
      assert.ok(vary.includes('cookie'));
      assert.ok(vary.includes('authorization'));

      const body = (await res.json()) as AccountSessionsResponse;
      assert.equal(body.ok, true);
      assert.equal(body.sessions.length, 4);

      assert.deepEqual(
        body.sessions.map((s) => s.sessionId),
        [web1.sessionId, mcp2.session_id, web2.sessionId, mcp1.session_id],
      );
      assert.deepEqual(
        body.sessions.map((s) => ({ kind: s.kind, label: s.label, isCurrent: s.isCurrent })),
        [
          { kind: 'browser', label: 'Chrome', isCurrent: true },
          { kind: 'mcp', label: 'Claude Desktop', isCurrent: false },
          { kind: 'browser', label: 'Safari', isCurrent: false },
          { kind: 'mcp', label: 'AI 助手', isCurrent: false },
        ],
      );

      const allowedKeys = new Set(['sessionId', 'kind', 'label', 'isCurrent', 'createdAt', 'expiresAt']);
      for (const item of body.sessions) {
        assert.deepEqual(new Set(Object.keys(item)), allowedKeys);
        assert.equal(Number.isNaN(Date.parse(item.createdAt)), false);
        assert.equal(Number.isNaN(Date.parse(item.expiresAt)), false);
        assert.equal(item.label.includes('Mozilla'), false);
        assert.equal(item.label.includes('bi-mcp-cli'), false);
      }
    });
  });

  test('POST /api/auth/sessions/revoke enforces CSRF + strict ownership IDOR, revokes other browser & MCP (blocking /mcp immediately), and clears bi_sid on current session revoke', async () => {
    await withServer({}, async ({ baseUrl, controlPlaneStore, clock }) => {
      const analystWeb1 = await loginMockWebUser(baseUrl, 'synth-analyst');
      clock.nowMs += 5_000;
      const analystWeb2 = await loginMockWebUser(baseUrl, 'synth-analyst');
      clock.nowMs += 5_000;
      const analystMcp = await issueMcpTokens(baseUrl, analystWeb1.cookie, 'bi-mcp-cli');
      clock.nowMs += 5_000;
      const adminWeb = await loginMockWebUser(baseUrl, 'synth-admin');

      const csrfRes = await fetch(`${baseUrl}/api/auth/sessions/revoke`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: analystWeb1.cookie,
          origin: 'https://evil.example',
        },
        body: JSON.stringify({ sessionId: analystWeb2.sessionId }),
      });
      assert.equal(csrfRes.status, 403);
      assert.equal(((await csrfRes.json()) as ApiErrorEnvelope).code, 'INVALID_CSRF_ORIGIN');

      const unauthRes = await fetch(`${baseUrl}/api/auth/sessions/revoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({ sessionId: analystWeb2.sessionId }),
      });
      assert.equal(unauthRes.status, 401);

      const missingRes = await fetch(`${baseUrl}/api/auth/sessions/revoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: analystWeb1.cookie, origin: ORIGIN },
        body: JSON.stringify({}),
      });
      assert.equal(missingRes.status, 400);

      const notFoundRes = await fetch(`${baseUrl}/api/auth/sessions/revoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: analystWeb1.cookie, origin: ORIGIN },
        body: JSON.stringify({ sessionId: '00000000-0000-4000-8000-000000000000' }),
      });
      assert.equal(notFoundRes.status, 404);

      const idorRes = await fetch(`${baseUrl}/api/auth/sessions/revoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: adminWeb.cookie, origin: ORIGIN },
        body: JSON.stringify({ sessionId: analystWeb1.sessionId }),
      });
      assert.equal(idorRes.status, 403);
      assert.equal(((await idorRes.json()) as ApiErrorEnvelope).code, 'FORBIDDEN');

      const victimStillActive = await fetch(`${baseUrl}/api/auth/session`, {
        headers: { cookie: analystWeb1.cookie },
      });
      assert.equal(victimStillActive.status, 200);

      const mcpBefore = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${analystMcp.access_token}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
      assert.equal(mcpBefore.status, 200);

      const revokeMcpRes = await fetch(`${baseUrl}/api/auth/sessions/revoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: analystWeb1.cookie, origin: ORIGIN },
        body: JSON.stringify({ sessionId: analystMcp.session_id }),
      });
      assert.equal(revokeMcpRes.status, 200);
      assert.deepEqual((await revokeMcpRes.json()) as AccountSessionRevokeResponse, {
        ok: true,
        revokedCurrent: false,
      });
      assert.equal(revokeMcpRes.headers.getSetCookie().length, 0);

      const mcpAfter = await fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${analystMcp.access_token}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
      });
      assert.ok(mcpAfter.status === 401 || mcpAfter.status === 403);

      const mcpRefreshAfter = await fetch(`${baseUrl}/api/auth/device/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          refresh_token: analystMcp.refresh_token,
          client_id: 'bi-mcp-cli',
        }),
      });
      assert.equal(mcpRefreshAfter.status, 400);

      const revokeOtherWebRes = await fetch(`${baseUrl}/api/auth/sessions/revoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: analystWeb1.cookie, origin: ORIGIN },
        body: JSON.stringify({ sessionId: analystWeb2.sessionId }),
      });
      assert.equal(revokeOtherWebRes.status, 200);
      assert.deepEqual((await revokeOtherWebRes.json()) as AccountSessionRevokeResponse, {
        ok: true,
        revokedCurrent: false,
      });
      assert.equal(revokeOtherWebRes.headers.getSetCookie().length, 0);

      const otherWebAfter = await fetch(`${baseUrl}/api/auth/session`, {
        headers: { cookie: analystWeb2.cookie },
      });
      assert.equal(otherWebAfter.status, 403);

      const remainingRes = await fetch(`${baseUrl}/api/auth/sessions`, {
        headers: { cookie: analystWeb1.cookie },
      });
      const remainingBody = (await remainingRes.json()) as AccountSessionsResponse;
      assert.deepEqual(
        remainingBody.sessions.map((s) => s.sessionId),
        [analystWeb1.sessionId],
      );

      const revokeCurrentRes = await fetch(`${baseUrl}/api/auth/sessions/revoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: analystWeb1.cookie, origin: ORIGIN },
        body: JSON.stringify({ sessionId: analystWeb1.sessionId }),
      });
      assert.equal(revokeCurrentRes.status, 200);
      assert.deepEqual((await revokeCurrentRes.json()) as AccountSessionRevokeResponse, {
        ok: true,
        revokedCurrent: true,
      });
      const clearedCookie = revokeCurrentRes.headers
        .getSetCookie()
        .find((c) => c.startsWith('bi_sid='));
      assert.ok(clearedCookie && /Max-Age=0/i.test(clearedCookie));

      const currentAfter = await fetch(`${baseUrl}/api/auth/session`, {
        headers: { cookie: analystWeb1.cookie },
      });
      assert.equal(currentAfter.status, 403);

      const audits = await controlPlaneStore.listAuditLogs({ limit: 50 });
      assert.ok(audits.some((a) => a.eventAction === 'SESSION_REVOKE_DENIED' && a.decision === 'DENY'));
      assert.ok(audits.some((a) => a.eventAction === 'MCP_SESSION_REVOKED' && a.decision === 'ALLOW'));
      assert.ok(audits.some((a) => a.eventAction === 'WEB_SESSION_REVOKED' && a.decision === 'ALLOW'));
    });
  });
});
