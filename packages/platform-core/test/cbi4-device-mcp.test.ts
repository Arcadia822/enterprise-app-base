import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import type {
  AdminAuditLogsResponse,
  ApiDomainExtension,
  ColumnWhitelist,
  DeviceAuthorizationResponse,
  DeviceRevokeResponse,
  DeviceSessionsResponse,
  DeviceTokenResponse,
  DeviceVerifyDecisionResponse,
  DeviceVerifyLookupResponse,
  DomainCerbosPolicyBundle,
  DomainMcpToolDef,
  EffectiveDataSourcePermission,
  McpToolCallResult,
  McpToolsListResponse,
  Rfc8628ErrorResponse,
} from '@local-bi/contracts';
import { createDuckDbNodeSlicePruner } from '../../analytics-core/src/server-slice-pruner.ts';
import {
  createMcpToolRegistry,
  createPlatformServer,
  createSliceRowReader,
  DEFAULT_PLATFORM_POLICIES,
  executeMcpTool,
  generateDeviceCode,
  generateRefreshTokenSecret,
  generateUserCode,
  hashDeviceCode,
  hashRefreshTokenSecret,
  HttpCerbosClient,
  InMemoryControlPlaneStore,
  InMemoryObjectStorageAdapter,
  LocalCerbosPolicyEngine,
  ManifestIntegrityError,
  McpReadOnlyViolationError,
  normalizeUserCode,
  parseCompositeRefreshToken,
  resolveAuthConfigFromEnv,
  signAccessJwt,
  signMcpJwt,
  timingSafeHashEqual,
  TwoLayerAuthorizer,
  USER_CODE_ALPHABET,
  validateAndNormalizeMcpScope,
  verifyAccessJwt,
  verifyMcpJwt,
  type ObjectStorageAdapter,
  type PlatformServerOptions,
  type ServerIdentityOrgProvider,
  type ServerSlicePruner,
} from '../src/index.ts';

const TEST_SECRET = 'cbi4-test-signing-secret-with-at-least-32-bytes-001';

const SAMPLE_WHITELIST: ColumnWhitelist = {
  ledger_row: {
    owner_dept_id: { col: 'attribution_dept', duckdbType: 'VARCHAR' },
    project_id: { col: 'project_id', duckdbType: 'VARCHAR' },
    is_restricted: { col: 'is_restricted', duckdbType: 'BOOLEAN' },
    is_synthetic: { col: 'is_synthetic', duckdbType: 'BOOLEAN' },
  },
};

const SAMPLE_CERBOS_BUNDLE: DomainCerbosPolicyBundle = {
  domainId: 'sample-mcp-bi',
  defaultMenus: ['overview', 'projects'],
  policies: [
    {
      id: 'sample.ledger_row',
      kind: 'resource',
      resource: 'ledger_row',
      version: 'default',
      layer: 'layer2_row',
      rules: [
        {
          id: 'deny-inactive',
          actions: ['*'],
          effect: 'EFFECT_DENY',
          roles: ['platform_admin', 'platform_user'],
          condition: {
            kind: 'not',
            of: { kind: 'principal_attr_eq', attr: 'status', value: 'active' },
          },
        },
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

function createSampleExtension(tools?: DomainMcpToolDef[]): ApiDomainExtension {
  const defaultTools: DomainMcpToolDef[] = tools ?? [
    {
      name: 'query_summary',
      description: 'Read Layer 1 summary rows',
      readOnly: true,
      sliceName: 'summary_cube',
    },
    {
      name: 'query_ledger_rows',
      description: 'Read Layer 2 row-scoped ledger rows',
      readOnly: true,
      targetKind: 'ledger_row',
      cerbosAction: 'view_detail',
      sliceName: 'ledger_detail',
      execute: (args, ctx) => {
        const limit = typeof args.limit === 'number' ? args.limit : undefined;
        const rows = ctx.readSliceRows('ledger_detail', { limit });
        return {
          whereSql: ctx.whereSql,
          whereParams: ctx.whereParams,
          maxRows: ctx.maxRows,
          rows,
        };
      },
    },
    {
      name: 'admin_policy_inspect',
      description: 'Admin-only read tool',
      readOnly: true,
      cerbosAction: 'manage_platform',
    },
  ];

  return {
    domainId: 'sample-mcp-bi',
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
    mcpTools: defaultTools,
    cerbos: SAMPLE_CERBOS_BUNDLE,
  };
}

function createPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function extractCookiePair(setCookieHeaders: readonly string[], name: string): string {
  for (const header of setCookieHeaders) {
    const firstPart = header.split(';')[0] ?? '';
    const eq = firstPart.indexOf('=');
    if (eq > 0 && firstPart.slice(0, eq) === name) {
      return firstPart;
    }
  }
  throw new Error(`Expected Set-Cookie for ${name}, got: ${JSON.stringify(setCookieHeaders)}`);
}

function seedLakeArtifacts(lakeRoot: string, domainId: string, version = '2026-12-10-001'): void {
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
      switchedAt: '2026-12-10T00:00:00.000Z',
      manifestPath: `lake/v=${version}/release-manifest.json`,
    }),
  );
  writeFileSync(
    join(versionDir, 'release-manifest.json'),
    JSON.stringify({
      domainId,
      dataVersion: version,
      generatedAt: '2026-12-10T00:00:00.000Z',
      artifacts: [],
    }),
  );
  const summaryRows = Array.from({ length: 15 }, (_, idx) => ({
    biz_month: `2026-${String((idx % 12) + 1).padStart(2, '0')}`,
    metric_value: (idx + 1) * 100,
  }));
  writeFileSync(join(versionDir, 'ads', 'summary_cube.json'), JSON.stringify({ rows: summaryRows }));
  writeFileSync(
    join(versionDir, 'dwd', 'ledger_detail.json'),
    JSON.stringify([
      { row_id: 'r1', owner_dept_id: 'dept_analytics', amount: 120 },
      { row_id: 'r2', owner_dept_id: 'dept_operations', amount: 240 },
    ]),
  );
}

interface ServerHarness {
  readonly baseUrl: string;
  readonly lakeRoot: string;
  readonly controlPlaneStore: InMemoryControlPlaneStore;
  readonly domainExtension: ApiDomainExtension;
  readonly clock: { nowMs: number };
}

async function withMcpServer(
  options: {
    readonly envOverrides?: Record<string, string | undefined>;
    readonly domainExtension?: ApiDomainExtension;
    readonly auth?: Partial<PlatformServerOptions['auth']>;
    readonly cerbos?: PlatformServerOptions['cerbos'];
    readonly initialNowMs?: number;
    readonly objectStorage?: ObjectStorageAdapter;
    readonly slicePruner?: ServerSlicePruner;
    readonly skipSeedLake?: boolean;
  },
  fn: (h: ServerHarness) => Promise<void>,
): Promise<void> {
  const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi4-mcp-test-'));
  const domainExtension = options.domainExtension ?? createSampleExtension();
  if (!options.skipSeedLake) {
    seedLakeArtifacts(lakeRoot, domainExtension.domainId);
  }
  const clock = { nowMs: options.initialNowMs ?? 1_765_360_000_000 };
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
    ...(options.objectStorage ? { objectStorage: options.objectStorage } : {}),
    ...(options.slicePruner ? { slicePruner: options.slicePruner } : {}),
    controlPlane: { store: controlPlaneStore },
    auth: {
      config: authConfig,
      nowMs: () => clock.nowMs,
      ...options.auth,
    },
    cerbos: options.cerbos,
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
      lakeRoot,
      controlPlaneStore,
      domainExtension,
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
): Promise<{ readonly cookie: string; readonly accessToken: string; readonly userId: string }> {
  const res = await fetch(`${baseUrl}/api/auth/mock/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ personaId }),
  });
  assert.equal(res.status, 200);
  const cookie = extractCookiePair(res.headers.getSetCookie(), 'bi_sid');
  const body = (await res.json()) as { accessToken: string; user: { userId: string } };
  return { cookie, accessToken: body.accessToken, userId: body.user.userId };
}

async function completeDeviceGrant(
  baseUrl: string,
  cookie: string,
  clientId = 'bi-mcp-cli',
  scope?: string,
): Promise<{
  readonly authz: DeviceAuthorizationResponse;
  readonly tokens: DeviceTokenResponse;
}> {
  const initRes = await fetch(`${baseUrl}/api/auth/device/code`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: clientId, ...(scope !== undefined ? { scope } : {}) }),
  });
  assert.equal(initRes.status, 200);
  const authz = (await initRes.json()) as DeviceAuthorizationResponse;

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
      client_id: clientId,
    }),
  });
  assert.equal(tokenRes.status, 200);
  const tokens = (await tokenRes.json()) as DeviceTokenResponse;
  return { authz, tokens };
}

describe('@local-bi/platform-core CBI-4 Device Grant & Local MCP', () => {
  test('resolveAuthConfigFromEnv parses MCP_* settings and rejects empty client IDs, bad URLs, and oversized row caps', () => {
    const defaults = resolveAuthConfigFromEnv({ AUTH_SESSION_SECRET: TEST_SECRET });
    assert.deepEqual(defaults.mcp.allowedClientIds, [
      'app-mcp-cli',
      'bi-mcp-cli',
      'claude-desktop-mcp',
      'local-mcp-agent',
    ]);
    assert.equal(defaults.mcp.deviceCodeTtlSeconds, 600);
    assert.equal(defaults.mcp.devicePollIntervalSeconds, 5);
    assert.equal(defaults.mcp.jwtTtlSeconds, 900);
    assert.equal(defaults.mcp.sessionTtlSeconds, 2_592_000);
    assert.equal(defaults.mcp.verificationBaseUrl, undefined);
    assert.equal(defaults.mcp.maxRowsPerCall, 200);

    const custom = resolveAuthConfigFromEnv({
      AUTH_SESSION_SECRET: TEST_SECRET,
      MCP_ALLOWED_CLIENT_IDS: 'cli-alpha, cli-beta',
      MCP_DEVICE_CODE_TTL_SECONDS: '300',
      MCP_DEVICE_POLL_INTERVAL_SECONDS: '3',
      MCP_JWT_TTL_SECONDS: '600',
      MCP_SESSION_TTL_SECONDS: '86400',
      MCP_VERIFICATION_BASE_URL: 'https://bi.local:8443/',
      MCP_MAX_ROWS_PER_CALL: '500',
    });
    assert.deepEqual(custom.mcp.allowedClientIds, ['cli-alpha', 'cli-beta']);
    assert.equal(custom.mcp.deviceCodeTtlSeconds, 300);
    assert.equal(custom.mcp.devicePollIntervalSeconds, 3);
    assert.equal(custom.mcp.jwtTtlSeconds, 600);
    assert.equal(custom.mcp.sessionTtlSeconds, 86400);
    assert.equal(custom.mcp.verificationBaseUrl, 'https://bi.local:8443');
    assert.equal(custom.mcp.maxRowsPerCall, 500);

    assert.throws(() => resolveAuthConfigFromEnv({ MCP_ALLOWED_CLIENT_IDS: 'cli-a,,cli-b' }));
    assert.throws(() => resolveAuthConfigFromEnv({ MCP_ALLOWED_CLIENT_IDS: '   ' }));
    assert.throws(() => resolveAuthConfigFromEnv({ MCP_MAX_ROWS_PER_CALL: '1001' }));
    assert.throws(() => resolveAuthConfigFromEnv({ MCP_MAX_ROWS_PER_CALL: '0' }));
    assert.throws(() => resolveAuthConfigFromEnv({ MCP_VERIFICATION_BASE_URL: 'ftp://bad.local' }));
    assert.throws(() =>
      resolveAuthConfigFromEnv({ MCP_VERIFICATION_BASE_URL: 'https://user:pass@bad.local' }),
    );
  });

  test('device-grant helpers normalize read-only scopes, exclude ambiguous user-code chars, and parse composite refresh tokens', () => {
    assert.deepEqual(validateAndNormalizeMcpScope(undefined), { ok: true, scope: 'mcp:read' });
    assert.deepEqual(validateAndNormalizeMcpScope('   '), { ok: true, scope: 'mcp:read' });
    assert.deepEqual(validateAndNormalizeMcpScope('bi:read   mcp:read bi:read offline_access'), {
      ok: true,
      scope: 'bi:read mcp:read offline_access',
    });
    assert.equal(validateAndNormalizeMcpScope('offline_access').ok, false);
    assert.equal(validateAndNormalizeMcpScope('mcp:read mcp:admin').ok, false);
    assert.equal(validateAndNormalizeMcpScope('*').ok, false);

    for (let i = 0; i < 40; i += 1) {
      const code = generateUserCode();
      assert.match(code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/);
      assert.equal(/[0O1I]/.test(code), false);
    }
    assert.equal(normalizeUserCode(' abcd 2345 '), 'ABCD-2345');
    assert.equal(normalizeUserCode('abcd-2345'), 'ABCD-2345');
    assert.equal(normalizeUserCode('ABCD01OI'), null);
    assert.equal(normalizeUserCode('SHORT'), null);

    const dc = generateDeviceCode();
    assert.ok(dc.length >= 43);
    const dcHash = hashDeviceCode(dc);
    assert.match(dcHash, /^[0-9a-f]{64}$/);
    assert.notEqual(dcHash, dc);

    const secret = generateRefreshTokenSecret();
    const secretHash = hashRefreshTokenSecret(secret);
    assert.equal(timingSafeHashEqual(secretHash, hashRefreshTokenSecret(secret)), true);
    assert.equal(timingSafeHashEqual(secretHash, hashRefreshTokenSecret(`${secret}x`)), false);
    assert.deepEqual(parseCompositeRefreshToken(`sess-123.${secret}`), {
      sessionId: 'sess-123',
      secret,
    });
    assert.equal(parseCompositeRefreshToken('no-dot-token'), null);
    assert.equal(parseCompositeRefreshToken('a.b.c'), null);
    assert.equal(parseCompositeRefreshToken('.secret'), null);
    assert.equal(parseCompositeRefreshToken('sid.'), null);
  });

  test('PBT-1 (seed 0x4d435031): verifyMcpJwt enforces strict bi-mcp audience, read-only scope, HS256, and claim invariants across 220 trials', () => {
    const SEED = 0x4d435031;
    const TRIALS = 220;
    const rand = createPrng(SEED);
    const nowSec = 1_765_360_000;

    const validMcpToken = signMcpJwt(
      {
        sub: 'u-alice',
        sid: 'sid-mcp-1',
        pv: 2,
        ep: 1,
        roles: ['platform_user'],
        synth: true,
        scope: 'mcp:read offline_access',
        client_id: 'bi-mcp-cli',
        dcid: 'dc-1',
      },
      TEST_SECRET,
      900,
      nowSec,
    );
    const validCheck = verifyMcpJwt(validMcpToken, TEST_SECRET, nowSec);
    assert.equal(validCheck.ok, true);
    if (validCheck.ok) {
      assert.equal(validCheck.claims.aud, 'bi-mcp');
      assert.equal(validCheck.claims.client_id, 'bi-mcp-cli');
      assert.equal(validCheck.claims.dcid, 'dc-1');
    }
    assert.equal(verifyAccessJwt(validMcpToken, TEST_SECRET, nowSec).ok, false);
    const validWebToken = signAccessJwt(
      { sub: 'u-alice', sid: 'sid-web-1', pv: 2, ep: 1, roles: ['platform_user'], synth: true },
      TEST_SECRET,
      300,
      nowSec,
    );
    assert.equal(verifyMcpJwt(validWebToken, TEST_SECRET, nowSec).ok, false);

    const signRaw = (header: Record<string, unknown>, payload: Record<string, unknown>, secret = TEST_SECRET): string => {
      const h = Buffer.from(JSON.stringify(header), 'utf8').toString('base64url');
      const p = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
      const sig = createHmac('sha256', secret).update(`${h}.${p}`, 'utf8').digest('base64url');
      return `${h}.${p}.${sig}`;
    };

    const basePayload = {
      sub: 'u-alice',
      sid: 'sid-mcp-1',
      pv: 1,
      ep: 1,
      roles: ['platform_user'],
      synth: true,
      iss: 'local-bi-auth',
      aud: 'bi-mcp',
      scope: 'mcp:read',
      client_id: 'bi-mcp-cli',
      dcid: 'dc-1',
      iat: nowSec,
      exp: nowSec + 900,
      jti: 'jti-1',
    };

    let rejectedCount = 0;
    for (let trial = 0; trial < TRIALS; trial += 1) {
      const kind = Math.floor(rand() * 11);
      let mutated: string;
      switch (kind) {
        case 0:
          mutated = signRaw({ alg: 'none', typ: 'JWT' }, basePayload);
          break;
        case 1:
          mutated = signRaw({ alg: 'HS256', typ: 'JWT' }, { ...basePayload, aud: 'bi-web' });
          break;
        case 2:
          mutated = signRaw(
            { alg: 'HS256', typ: 'JWT' },
            { ...basePayload, scope: trial % 3 === 0 ? 'mcp:admin' : trial % 3 === 1 ? '*' : '' },
          );
          break;
        case 3:
          mutated = signRaw({ alg: 'HS256', typ: 'JWT' }, { ...basePayload, scope: 'offline_access' });
          break;
        case 4:
          mutated = signRaw({ alg: 'HS256', typ: 'JWT' }, basePayload, `${TEST_SECRET}-wrong`);
          break;
        case 5:
          mutated = signRaw({ alg: 'HS256', typ: 'JWT' }, { ...basePayload, exp: nowSec });
          break;
        case 6:
          mutated = signRaw(
            { alg: 'HS256', typ: 'JWT' },
            { ...basePayload, iat: nowSec + 1000, exp: nowSec + 500 },
          );
          break;
        case 7:
          mutated = signRaw(
            { alg: 'HS256', typ: 'JWT' },
            { ...basePayload, ep: trial % 2 === 0 ? 0 : 1.5 },
          );
          break;
        case 8:
          mutated = signRaw(
            { alg: 'HS256', typ: 'JWT' },
            { ...basePayload, pv: trial % 2 === 0 ? -1 : '1' },
          );
          break;
        case 9:
          mutated = signRaw(
            { alg: 'HS256', typ: 'JWT' },
            { ...basePayload, client_id: '', dcid: '' },
          );
          break;
        default: {
          const parts = validMcpToken.split('.');
          const sig = parts[2]!;
          const flippedChar = sig[0] === 'A' ? 'B' : 'A';
          mutated = `${parts[0]}.${parts[1]}.${flippedChar}${sig.slice(1)}`;
          break;
        }
      }

      const res = verifyMcpJwt(mutated, TEST_SECRET, nowSec);
      assert.equal(res.ok, false, `Trial ${trial} (kind=${kind}) must fail closed`);
      rejectedCount += 1;
    }

    assert.equal(rejectedCount, TRIALS);
  });

  test('fail-closed readOnly:true blocks invalid tools at startup, blocks runtime tamper on /api/mcp/tools and /call, and enforces slice containment + row cap', async () => {
    const inheritedProto = { readOnly: true };
    const inheritedTool = Object.create(inheritedProto) as DomainMcpToolDef;
    Object.assign(inheritedTool, { name: 'inherited_tool', description: 'Bad inherited' });

    const getterTool = {
      name: 'getter_tool',
      description: 'Bad getter',
      get readOnly(): true {
        return true;
      },
    } as unknown as DomainMcpToolDef;

    const badVariants: DomainMcpToolDef[] = [
      { name: 'bad_false', description: 'false flag', readOnly: false as unknown as true },
      { name: 'bad_missing', description: 'missing flag' } as unknown as DomainMcpToolDef,
      { name: 'bad_str', description: 'string flag', readOnly: 'true' as unknown as true },
      inheritedTool,
      getterTool,
    ];

    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi4-ro-test-'));
    try {
      for (const bad of badVariants) {
        assert.throws(
          () => createMcpToolRegistry(createSampleExtension([bad])),
          McpReadOnlyViolationError,
        );
        assert.throws(
          () =>
            createPlatformServer({
              domainExtension: createSampleExtension([bad]),
              lakeRoot,
            }),
          McpReadOnlyViolationError,
        );
      }

      seedLakeArtifacts(lakeRoot, 'sample-mcp-bi');
      const traversalExt = createSampleExtension([]);
      const badSliceExt: ApiDomainExtension = {
        ...traversalExt,
        slices: [
          {
            name: 'escape_slice',
            lakeArtifact: '../../outside.json',
            wave: 1,
            cerbosResource: 'bi_dashboard',
            cerbosAction: 'view_summary',
            targetKind: 'ledger_row',
            orderBy: ['biz_month'],
          },
          {
            name: 'symlink_slice',
            lakeArtifact: 'ads/symlink.json',
            wave: 1,
            cerbosResource: 'bi_dashboard',
            cerbosAction: 'view_summary',
            targetKind: 'ledger_row',
            orderBy: ['biz_month'],
          },
          ...traversalExt.slices!,
        ],
      };
      const outsidePath = join(lakeRoot, 'outside.json');
      writeFileSync(outsidePath, JSON.stringify([{ secret: true }]));
      symlinkSync(
        outsidePath,
        join(lakeRoot, 'sample-mcp-bi', 'lake', 'v=2026-12-10-001', 'ads', 'symlink.json'),
      );

      const reader = createSliceRowReader({
        lakeRoot,
        domainExtension: badSliceExt,
        dataVersion: '2026-12-10-001',
        maxRows: 5,
      });
      await assert.rejects(() => reader('escape_slice'), McpReadOnlyViolationError);
      await assert.rejects(() => reader('symlink_slice'), McpReadOnlyViolationError);
      const cappedRows = await reader('summary_cube', { limit: 100, offset: 2 });
      assert.equal(cappedRows.length, 5);
      assert.equal((cappedRows[0] as { metric_value: number }).metric_value, 300);
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }

    const liveExt = createSampleExtension();
    await withMcpServer({ domainExtension: liveExt }, async ({ baseUrl, controlPlaneStore }) => {
      const { cookie } = await loginMockWebUser(baseUrl, 'synth-analyst');
      const { tokens } = await completeDeviceGrant(baseUrl, cookie);

      (liveExt.mcpTools![0] as unknown as { readOnly: boolean }).readOnly = false;

      const listRes = await fetch(`${baseUrl}/api/mcp/tools`, {
        headers: { authorization: `Bearer ${tokens.access_token}` },
      });
      assert.equal(listRes.status, 403);
      assert.equal(((await listRes.json()) as { code: string }).code, 'MCP_READONLY_VIOLATION');

      const callRes = await fetch(`${baseUrl}/api/mcp/tools/call`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${tokens.access_token}`,
        },
        body: JSON.stringify({ name: 'query_summary', arguments: {} }),
      });
      assert.equal(callRes.status, 403);
      assert.equal(((await callRes.json()) as { code: string }).code, 'MCP_READONLY_VIOLATION');

      const denyAudits = await controlPlaneStore.listAuditLogs({
        channel: 'MCP',
        eventAction: 'MCP_TOOL_CALL',
      });
      assert.equal(denyAudits.some((e) => e.decision === 'DENY'), true);
    });
  });

  test('RFC 8628 HTTP flow: JSON + form-urlencoded, slow_down, expired_token, access_denied, browser verify CSRF/auth, and single-use replay rejection', async () => {
    await withMcpServer({}, async ({ baseUrl, clock }) => {
      const badClientRes = await fetch(`${baseUrl}/api/auth/device/code`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_id: 'unknown-client' }),
      });
      assert.equal(badClientRes.status, 400);
      assert.equal(((await badClientRes.json()) as Rfc8628ErrorResponse).error, 'invalid_client');

      const badScopeRes = await fetch(`${baseUrl}/api/auth/device/code`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_id: 'bi-mcp-cli', scope: 'mcp:read mcp:admin' }),
      });
      assert.equal(badScopeRes.status, 400);
      assert.equal(((await badScopeRes.json()) as Rfc8628ErrorResponse).error, 'invalid_scope');

      const hugeBodyRes = await fetch(`${baseUrl}/api/auth/device/code`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_id: 'bi-mcp-cli', padding: 'a'.repeat(70_000) }),
      });
      assert.equal(hugeBodyRes.status, 400);
      assert.equal(((await hugeBodyRes.json()) as Rfc8628ErrorResponse).error, 'invalid_request');

      const initFormRes = await fetch(`${baseUrl}/api/auth/device/code`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'client_id=bi-mcp-cli&scope=bi%3Aread+offline_access',
      });
      assert.equal(initFormRes.status, 200);
      const authz = (await initFormRes.json()) as DeviceAuthorizationResponse;
      assert.equal(authz.scope, 'bi:read offline_access');
      assert.equal(authz.interval, 5);
      assert.equal(authz.expires_in, 600);
      assert.ok(authz.verification_uri.endsWith('/device'));
      assert.ok(
        authz.verification_uri_complete.endsWith(`/device?user_code=${encodeURIComponent(authz.user_code)}`),
      );

      const pollPendingRes = await fetch(`${baseUrl}/api/auth/device/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: authz.device_code,
          client_id: 'bi-mcp-cli',
        }).toString(),
      });
      assert.equal(pollPendingRes.status, 400);
      const pollPendingBody = (await pollPendingRes.json()) as Rfc8628ErrorResponse;
      assert.equal(pollPendingBody.error, 'authorization_pending');
      assert.equal(pollPendingBody.interval, 5);

      clock.nowMs += 2_000;
      const pollFastRes = await fetch(`${baseUrl}/api/auth/device/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: authz.device_code,
          client_id: 'bi-mcp-cli',
        }),
      });
      assert.equal(pollFastRes.status, 400);
      const pollFastBody = (await pollFastRes.json()) as Rfc8628ErrorResponse;
      assert.equal(pollFastBody.error, 'slow_down');
      assert.equal(pollFastBody.interval, 10);

      const unauthLookup = await fetch(
        `${baseUrl}/api/auth/device/verify?user_code=${encodeURIComponent(authz.user_code)}`,
      );
      assert.equal(unauthLookup.status, 401);

      const { cookie } = await loginMockWebUser(baseUrl, 'synth-analyst');

      const csrfBlocked = await fetch(`${baseUrl}/api/auth/device/verify`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie,
          origin: 'https://evil.example',
        },
        body: JSON.stringify({ user_code: authz.user_code, decision: 'approve' }),
      });
      assert.equal(csrfBlocked.status, 403);
      assert.equal(((await csrfBlocked.json()) as { code: string }).code, 'INVALID_CSRF_ORIGIN');

      const lookupOk = await fetch(
        `${baseUrl}/api/auth/device/verify?user_code=${encodeURIComponent(authz.user_code.replace('-', ' ').toLowerCase())}`,
        { headers: { cookie } },
      );
      assert.equal(lookupOk.status, 200);
      const lookupBody = (await lookupOk.json()) as DeviceVerifyLookupResponse;
      assert.equal(lookupBody.userCode, authz.user_code);
      assert.equal(lookupBody.clientId, 'bi-mcp-cli');
      assert.equal(lookupBody.status, 'PENDING');

      const lookupNotFound = await fetch(`${baseUrl}/api/auth/device/verify?user_code=ZZZZ-ZZZZ`, {
        headers: { cookie },
      });
      assert.equal(lookupNotFound.status, 404);

      const approveRes = await fetch(`${baseUrl}/api/auth/device/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: baseUrl, cookie },
        body: JSON.stringify({ user_code: authz.user_code, decision: 'approve' }),
      });
      assert.equal(approveRes.status, 200);
      assert.equal(((await approveRes.json()) as DeviceVerifyDecisionResponse).status, 'APPROVED');

      const lookupUsed = await fetch(
        `${baseUrl}/api/auth/device/verify?user_code=${encodeURIComponent(authz.user_code)}`,
        { headers: { cookie } },
      );
      assert.equal(lookupUsed.status, 409);
      assert.equal(((await lookupUsed.json()) as { code: string }).code, 'DEVICE_CODE_ALREADY_USED');

      clock.nowMs += 11_000;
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
      const tokenBody = (await tokenRes.json()) as DeviceTokenResponse;
      assert.equal(tokenBody.token_type, 'Bearer');
      assert.equal(tokenBody.scope, 'bi:read offline_access');
      assert.ok(tokenBody.access_token.length > 0);

      const replayRes = await fetch(`${baseUrl}/api/auth/device/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: authz.device_code,
          client_id: 'bi-mcp-cli',
        }),
      });
      assert.equal(replayRes.status, 400);
      assert.equal(((await replayRes.json()) as Rfc8628ErrorResponse).error, 'invalid_grant');

      const denyInit = (await (
        await fetch(`${baseUrl}/api/auth/device/code`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ client_id: 'bi-mcp-cli' }),
        })
      ).json()) as DeviceAuthorizationResponse;
      assert.equal(
        (
          await fetch(`${baseUrl}/api/auth/device/verify`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: baseUrl, cookie },
            body: JSON.stringify({ user_code: denyInit.user_code, decision: 'deny' }),
          })
        ).status,
        200,
      );
      const deniedPoll = await fetch(`${baseUrl}/api/auth/device/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: denyInit.device_code,
          client_id: 'bi-mcp-cli',
        }),
      });
      assert.equal(deniedPoll.status, 400);
      assert.equal(((await deniedPoll.json()) as Rfc8628ErrorResponse).error, 'access_denied');

      const expInit = (await (
        await fetch(`${baseUrl}/api/auth/device/code`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ client_id: 'bi-mcp-cli' }),
        })
      ).json()) as DeviceAuthorizationResponse;
      clock.nowMs += 601_000;
      const expLookup = await fetch(
        `${baseUrl}/api/auth/device/verify?user_code=${encodeURIComponent(expInit.user_code)}`,
        { headers: { cookie } },
      );
      assert.equal(expLookup.status, 410);
      assert.equal(((await expLookup.json()) as { code: string }).code, 'DEVICE_CODE_EXPIRED');

      const expPoll = await fetch(`${baseUrl}/api/auth/device/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: expInit.device_code,
          client_id: 'bi-mcp-cli',
        }),
      });
      assert.equal(expPoll.status, 400);
      assert.equal(((await expPoll.json()) as Rfc8628ErrorResponse).error, 'expired_token');
    });
  });

  test('pre-org-sync approval works for Mock & custom Feishu-like provider, and post-approval offboarding fails closed before token poll', async () => {
    await withMcpServer({}, async ({ baseUrl, clock }) => {
      const admin = await loginMockWebUser(baseUrl, 'synth-admin');
      const user = await loginMockWebUser(baseUrl, 'synth-analyst');

      const okGrant = await completeDeviceGrant(baseUrl, user.cookie);
      assert.ok(okGrant.tokens.access_token.length > 0);

      const initRes = await fetch(`${baseUrl}/api/auth/device/code`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_id: 'bi-mcp-cli' }),
      });
      const authz = (await initRes.json()) as DeviceAuthorizationResponse;
      assert.equal(
        (
          await fetch(`${baseUrl}/api/auth/device/verify`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: baseUrl, cookie: user.cookie },
            body: JSON.stringify({ user_code: authz.user_code, decision: 'approve' }),
          })
        ).status,
        200,
      );

      const offboardRes = await fetch(`${baseUrl}/api/org/sync/events`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: baseUrl, cookie: admin.cookie },
        body: JSON.stringify({
          events: [
            {
              eventId: 'ev-offboard-prepoll',
              eventType: 'user.deleted',
              eventTs: clock.nowMs,
              providerId: 'mock',
              isSynthetic: true,
              user: {
                userId: user.userId,
                externalSubjectId: user.userId,
                displayName: 'Alex Chen',
                primaryDeptId: 'dept_analytics',
                deptIds: ['dept_analytics'],
                status: 'inactive',
              },
            },
          ],
        }),
      });
      assert.equal(offboardRes.status, 200);

      const pollAfterOffboard = await fetch(`${baseUrl}/api/auth/device/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: authz.device_code,
          client_id: 'bi-mcp-cli',
        }),
      });
      assert.equal(pollAfterOffboard.status, 400);
      assert.equal(((await pollAfterOffboard.json()) as Rfc8628ErrorResponse).error, 'access_denied');
    });

    const feishuIdentity = {
      userId: 'u-feishu-preorg-1',
      displayName: 'Feishu Pre-Org User',
      departmentId: 'DEPT_FIN',
      ancestorDeptIds: ['DEPT_ROOT', 'DEPT_FIN'],
      roles: ['platform_user'] as const,
      activeSecurityEpoch: 1,
      permVersion: 1,
      isSynthetic: false,
      externalProvider: 'feishu',
      externalSubjectId: 'fs-union-1',
    };

    const feishuLikeProvider: ServerIdentityOrgProvider = {
      providerId: 'feishu',
      supportsSso: true,
      supportsOrgSync: false,
      buildAuthorizeUrl: ({ state, redirectUri }) =>
        `https://accounts.feishu.example/authorize?state=${encodeURIComponent(state)}&redirect_uri=${encodeURIComponent(redirectUri)}`,
      exchangeAuthCode: async () => feishuIdentity,
      exchangeAuthCodeForSession: async () => ({ user: feishuIdentity }),
    };

    await withMcpServer(
      {
        envOverrides: {
          AUTH_PROVIDER: 'feishu',
          FEISHU_APP_ID: 'app-id-1',
          FEISHU_APP_SECRET: 'app-secret-1',
          FEISHU_REDIRECT_URI: 'http://127.0.0.1:3000/api/auth/feishu/callback',
        },
        auth: { provider: feishuLikeProvider },
      },
      async ({ baseUrl }) => {
        const loginStart = await fetch(`${baseUrl}/api/auth/feishu/login?returnTo=/device`, {
          redirect: 'manual',
        });
        assert.equal(loginStart.status, 302);
        const location = loginStart.headers.get('location')!;
        const state = new URL(location).searchParams.get('state')!;
        const txCookie = extractCookiePair(loginStart.headers.getSetCookie(), 'bi_oauth_tx');

        const callbackRes = await fetch(
          `${baseUrl}/api/auth/feishu/callback?code=auth-code-1&state=${encodeURIComponent(state)}`,
          {
            headers: { cookie: txCookie },
            redirect: 'manual',
          },
        );
        assert.equal(callbackRes.status, 302);
        const sessionCookie = extractCookiePair(callbackRes.headers.getSetCookie(), 'bi_sid');

        const { tokens } = await completeDeviceGrant(baseUrl, sessionCookie);
        const toolsRes = await fetch(`${baseUrl}/api/mcp/tools`, {
          headers: { authorization: `Bearer ${tokens.access_token}` },
        });
        assert.equal(toolsRes.status, 200);
        const toolsBody = (await toolsRes.json()) as McpToolsListResponse;
        assert.equal(toolsBody.tools.find((t) => t.name === 'query_summary')?.authorized, true);
      },
    );
  });

  test('strict audience isolation blocks bi-mcp on web routes and blocks bi-web JWT + bi_sid cookie on MCP routes', async () => {
    await withMcpServer({}, async ({ baseUrl }) => {
      const admin = await loginMockWebUser(baseUrl, 'synth-admin');
      const { tokens: mcpTokens } = await completeDeviceGrant(baseUrl, admin.cookie);

      const webRoutes: Array<{ method: 'GET' | 'POST'; path: string; body?: string }> = [
        { method: 'GET', path: '/api/auth/session' },
        { method: 'GET', path: '/api/admin/policies' },
        { method: 'GET', path: '/api/org/directory' },
        { method: 'GET', path: '/api/auth/device/verify?user_code=ABCD-2345' },
        { method: 'POST', path: '/api/auth/device/verify', body: '{"user_code":"ABCD-2345","decision":"approve"}' },
        { method: 'GET', path: '/api/datasets/manifest' },
        { method: 'POST', path: '/api/analytics/drilldown', body: '{}' },
      ];
      for (const route of webRoutes) {
        const res = await fetch(`${baseUrl}${route.path}`, {
          method: route.method,
          headers: {
            authorization: `Bearer ${mcpTokens.access_token}`,
            ...(route.body ? { 'content-type': 'application/json' } : {}),
          },
          body: route.body,
        });
        assert.equal(res.status, 401, `bi-mcp token must be rejected 401 on ${route.method} ${route.path}`);
      }

      const mcpRejectCases: Array<{ readonly headers: Record<string, string> }> = [
        { headers: { authorization: `Bearer ${admin.accessToken}` } },
        { headers: { cookie: admin.cookie } },
        { headers: { authorization: `Bearer ${admin.accessToken}`, cookie: admin.cookie } },
      ];
      for (const init of mcpRejectCases) {
        const listRes = await fetch(`${baseUrl}/api/mcp/tools`, { headers: init.headers });
        assert.equal(listRes.status, 401);
        const callRes = await fetch(`${baseUrl}/api/mcp/tools/call`, {
          method: 'POST',
          headers: { ...init.headers, 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'query_summary', arguments: {} }),
        });
        assert.equal(callRes.status, 401);
      }

      const toolsOk = await fetch(`${baseUrl}/api/mcp/tools`, {
        headers: { authorization: `Bearer ${mcpTokens.access_token}` },
      });
      assert.equal(toolsOk.status, 200);
    });
  });

  test('lifecycle integration: refresh rotation + reuse revocation, web/MCP revoke, offboarding, kill-switch & mcpEnabled=false, Cerbos 503, Layer 2 authz, and MCP audit log', async () => {
    await withMcpServer(
      { envOverrides: { MCP_MAX_ROWS_PER_CALL: '4' } },
      async ({ baseUrl, controlPlaneStore, clock }) => {
        const admin = await loginMockWebUser(baseUrl, 'synth-admin');
        const user = await loginMockWebUser(baseUrl, 'synth-analyst');
        const other = await loginMockWebUser(baseUrl, 'synth-viewer');

        await fetch(`${baseUrl}/api/org/sync/events`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: baseUrl, cookie: admin.cookie },
          body: JSON.stringify({
            events: [
              {
                eventId: 'ev-seed-fin',
                eventType: 'user.created',
                eventTs: clock.nowMs,
                providerId: 'mock',
                isSynthetic: true,
                user: {
                  userId: user.userId,
                  externalSubjectId: user.userId,
                  displayName: 'Alex Chen',
                  primaryDeptId: 'dept_analytics',
                  deptIds: ['dept_analytics'],
                  roles: ['platform_user'],
                  status: 'active',
                },
              },
            ],
          }),
        });

        const grant1 = await completeDeviceGrant(baseUrl, user.cookie);
        const toolsRes = await fetch(`${baseUrl}/api/mcp/tools`, {
          headers: { authorization: `Bearer ${grant1.tokens.access_token}` },
        });
        assert.equal(toolsRes.status, 200);
        const toolsBody = (await toolsRes.json()) as McpToolsListResponse;
        assert.equal(toolsBody.tools.find((t) => t.name === 'query_summary')?.authorized, true);
        assert.equal(toolsBody.tools.find((t) => t.name === 'query_ledger_rows')?.authorized, true);
        assert.equal(toolsBody.tools.find((t) => t.name === 'admin_policy_inspect')?.authorized, false);

        const callLayer2 = await fetch(`${baseUrl}/api/mcp/tools/call`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${grant1.tokens.access_token}`,
          },
          body: JSON.stringify({ name: 'query_ledger_rows', arguments: { limit: 100 } }),
        });
        assert.equal(callLayer2.status, 200);
        const callBody = (await callLayer2.json()) as McpToolCallResult;
        assert.ok(callBody.whereSql && callBody.whereSql.includes('attribution_dept'));
        assert.equal((callBody.data as { maxRows: number }).maxRows, 4);

        const callUnauthorized = await fetch(`${baseUrl}/api/mcp/tools/call`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${grant1.tokens.access_token}`,
          },
          body: JSON.stringify({ name: 'admin_policy_inspect', arguments: {} }),
        });
        assert.equal(callUnauthorized.status, 403);

        const callNotFound = await fetch(`${baseUrl}/api/mcp/tools/call`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${grant1.tokens.access_token}`,
          },
          body: JSON.stringify({ name: 'nonexistent_tool', arguments: {} }),
        });
        assert.equal(callNotFound.status, 404);
        assert.equal(((await callNotFound.json()) as { code: string }).code, 'MCP_TOOL_NOT_FOUND');

        const refresh1Res = await fetch(`${baseUrl}/api/auth/device/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            grant_type: 'refresh_token',
            refresh_token: grant1.tokens.refresh_token,
            client_id: 'bi-mcp-cli',
          }),
        });
        assert.equal(refresh1Res.status, 200);
        const rotated1 = (await refresh1Res.json()) as DeviceTokenResponse;
        assert.notEqual(rotated1.refresh_token, grant1.tokens.refresh_token);

        const reuseRes = await fetch(`${baseUrl}/api/auth/device/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            grant_type: 'refresh_token',
            refresh_token: grant1.tokens.refresh_token,
            client_id: 'bi-mcp-cli',
          }),
        });
        assert.equal(reuseRes.status, 400);
        assert.equal(((await reuseRes.json()) as Rfc8628ErrorResponse).error, 'invalid_grant');

        const afterReuseTools = await fetch(`${baseUrl}/api/mcp/tools`, {
          headers: { authorization: `Bearer ${rotated1.access_token}` },
        });
        assert.equal(afterReuseTools.status, 403);
        assert.equal(((await afterReuseTools.json()) as { code: string }).code, 'SESSION_REVOKED');

        const grant2 = await completeDeviceGrant(baseUrl, user.cookie);
        const sessionsListRes = await fetch(`${baseUrl}/api/auth/device/sessions`, {
          headers: { cookie: user.cookie },
        });
        assert.equal(sessionsListRes.status, 200);
        const sessionsList = (await sessionsListRes.json()) as DeviceSessionsResponse;
        assert.equal(
          sessionsList.sessions.some(
            (s) => s.sessionId === grant2.tokens.session_id && s.status === 'active',
          ),
          true,
        );

        const crossRevoke = await fetch(`${baseUrl}/api/auth/device/revoke`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: baseUrl, cookie: other.cookie },
          body: JSON.stringify({ session_id: grant2.tokens.session_id }),
        });
        assert.equal(crossRevoke.status, 403);

        const webRevoke = await fetch(`${baseUrl}/api/auth/device/revoke`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: baseUrl, cookie: user.cookie },
          body: JSON.stringify({ session_id: grant2.tokens.session_id }),
        });
        assert.equal(webRevoke.status, 200);
        assert.equal(((await webRevoke.json()) as DeviceRevokeResponse).revoked, true);
        assert.equal(
          (
            await fetch(`${baseUrl}/api/mcp/tools`, {
              headers: { authorization: `Bearer ${grant2.tokens.access_token}` },
            })
          ).status,
          403,
        );

        const grant3 = await completeDeviceGrant(baseUrl, user.cookie);
        const bearerRevoke = await fetch(`${baseUrl}/api/auth/device/revoke`, {
          method: 'POST',
          headers: { authorization: `Bearer ${grant3.tokens.access_token}` },
        });
        assert.equal(bearerRevoke.status, 200);
        assert.equal(((await bearerRevoke.json()) as DeviceRevokeResponse).revoked, true);
        assert.equal(
          (
            await fetch(`${baseUrl}/api/mcp/tools`, {
              headers: { authorization: `Bearer ${grant3.tokens.access_token}` },
            })
          ).status,
          403,
        );

        const grant4 = await completeDeviceGrant(baseUrl, user.cookie);
        // Advance simulated clock by 5s per trial so 120-trial PBT stays within the 15/min RFC 8628 device-code rate limit.
        clock.nowMs += 5000;
        await fetch(`${baseUrl}/api/org/sync/events`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: baseUrl, cookie: admin.cookie },
          body: JSON.stringify({
            events: [
              {
                eventId: 'ev-offboard-fin',
                eventType: 'user.deleted',
                eventTs: clock.nowMs,
                providerId: 'mock',
                isSynthetic: true,
                user: {
                  userId: user.userId,
                  externalSubjectId: user.userId,
                  displayName: 'Alex Chen',
                  primaryDeptId: 'dept_analytics',
                  deptIds: ['dept_analytics'],
                  status: 'inactive',
                },
              },
            ],
          }),
        });
        const afterOffboard = await fetch(`${baseUrl}/api/mcp/tools`, {
          headers: { authorization: `Bearer ${grant4.tokens.access_token}` },
        });
        assert.equal(afterOffboard.status, 403);

        const adminGrant = await completeDeviceGrant(baseUrl, admin.cookie);
        const ksTrigger = await fetch(`${baseUrl}/api/admin/kill-switch`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: baseUrl, cookie: admin.cookie },
          body: JSON.stringify({
            action: 'trigger',
            reason: 'incident-drill',
            confirm: true,
          }),
        });
        assert.equal(ksTrigger.status, 200);

        const adminMcpDuringKs = await fetch(`${baseUrl}/api/mcp/tools`, {
          headers: { authorization: `Bearer ${adminGrant.tokens.access_token}` },
        });
        assert.equal(adminMcpDuringKs.status, 403);
        assert.equal(((await adminMcpDuringKs.json()) as { code: string }).code, 'KILL_SWITCH_ACTIVE');

        const tokenDuringKs = await fetch(`${baseUrl}/api/auth/device/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            grant_type: 'refresh_token',
            refresh_token: adminGrant.tokens.refresh_token,
            client_id: 'bi-mcp-cli',
          }),
        });
        assert.equal(tokenDuringKs.status, 403);
        const tokenDuringKsBody = (await tokenDuringKs.json()) as {
          ok: boolean;
          code: string;
          error: string;
        };
        assert.equal(tokenDuringKsBody.ok, false);
        assert.equal(tokenDuringKsBody.code, 'KILL_SWITCH_ACTIVE');
        assert.equal(tokenDuringKsBody.error, 'access_denied');

        const adminReLogin = await loginMockWebUser(baseUrl, 'synth-admin');
        const ksClearNoMcp = await fetch(`${baseUrl}/api/admin/kill-switch`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: baseUrl, cookie: adminReLogin.cookie },
          body: JSON.stringify({
            action: 'clear',
            reason: 'web-only-recovery',
            confirm: true,
            enableMcp: false,
          }),
        });
        assert.equal(ksClearNoMcp.status, 200);

        const staleEpochTools = await fetch(`${baseUrl}/api/mcp/tools`, {
          headers: { authorization: `Bearer ${adminGrant.tokens.access_token}` },
        });
        assert.equal(staleEpochTools.status, 403);

        const initWhileDisabled = await fetch(`${baseUrl}/api/auth/device/code`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ client_id: 'bi-mcp-cli' }),
        });
        assert.equal(initWhileDisabled.status, 403);
        assert.equal(((await initWhileDisabled.json()) as { code: string }).code, 'MCP_DISABLED');

        await fetch(`${baseUrl}/api/admin/kill-switch`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: baseUrl, cookie: adminReLogin.cookie },
          body: JSON.stringify({
            action: 'clear',
            reason: 'full-recovery',
            confirm: true,
            enableMcp: true,
          }),
        });
        assert.equal(
          (
            await fetch(`${baseUrl}/api/mcp/tools`, {
              headers: { authorization: `Bearer ${adminGrant.tokens.access_token}` },
            })
          ).status,
          403,
        );
        const adminGrant2 = await completeDeviceGrant(baseUrl, adminReLogin.cookie);
        assert.equal(
          (
            await fetch(`${baseUrl}/api/mcp/tools`, {
              headers: { authorization: `Bearer ${adminGrant2.tokens.access_token}` },
            })
          ).status,
          200,
        );

        const mcpAuditRes = await fetch(`${baseUrl}/api/admin/audit-logs?limit=200`, {
          headers: { cookie: adminReLogin.cookie },
        });
        assert.equal(mcpAuditRes.status, 200);
        const mcpLogs = ((await mcpAuditRes.json()) as AdminAuditLogsResponse).entries;
        const mcpActions = new Set(mcpLogs.filter((e) => e.channel === 'MCP').map((e) => e.eventAction));
        for (const expectedAction of [
          'MCP_TOKEN_ISSUED',
          'MCP_TOKEN_REFRESHED',
          'MCP_REFRESH_REUSE_DETECTED',
          'MCP_TOOLS_LISTED',
          'MCP_TOOL_CALL',
          'MCP_SESSION_REVOKED',
        ]) {
          assert.equal(mcpActions.has(expectedAction), true, `Expected MCP audit action ${expectedAction}`);
        }
        const webLogs = mcpLogs.filter((e) => e.channel === 'WEB');
        assert.equal(webLogs.some((e) => e.eventAction === 'DEVICE_CODE_APPROVED'), true);

        assert.ok((await controlPlaneStore.listAuditLogs({ channel: 'MCP' })).length >= 6);
      },
    );

    const downCerbos = new HttpCerbosClient({
      endpoint: 'http://127.0.0.1:1',
      timeoutMs: 100,
    });
    await withMcpServer({ cerbos: { service: downCerbos } }, async ({ baseUrl }) => {
      const admin = await loginMockWebUser(baseUrl, 'synth-admin');
      const { tokens } = await completeDeviceGrant(baseUrl, admin.cookie);

      const listRes = await fetch(`${baseUrl}/api/mcp/tools`, {
        headers: { authorization: `Bearer ${tokens.access_token}` },
      });
      assert.equal(listRes.status, 503);
      assert.equal(((await listRes.json()) as { code: string }).code, 'CERBOS_UNAVAILABLE');

      const callRes = await fetch(`${baseUrl}/api/mcp/tools/call`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${tokens.access_token}`,
        },
        body: JSON.stringify({ name: 'query_summary', arguments: {} }),
      });
      assert.equal(callRes.status, 503);
      assert.equal(((await callRes.json()) as { code: string }).code, 'CERBOS_UNAVAILABLE');
    });
  });

  test('PBT-3 (seed 0xdeadbeef): I-MCP-KILL holds across 120 randomized token issuance, CAS refresh, reuse, revoke, offboarding, and kill-switch lifecycles', async () => {
    const SEED = 0xdeadbeef;
    const TRIALS = 120;
    const rand = createPrng(SEED);

    await withMcpServer({}, async ({ baseUrl, clock }) => {
      let admin = await loginMockWebUser(baseUrl, 'synth-admin');
      let eventSeq = 0;

      for (let trial = 0; trial < TRIALS; trial += 1) {
        const persona = trial % 2 === 0 ? 'synth-analyst' : 'synth-viewer';
        const targetUserId = persona === 'synth-analyst' ? 'usr_synth_analyst' : 'usr_synth_viewer';
        const targetDeptId = persona === 'synth-analyst' ? 'dept_analytics' : 'dept_operations';
        // Advance simulated clock by 5s per trial so 120-trial PBT stays within the 15/min RFC 8628 device-code rate limit.
        clock.nowMs += 5000;

        eventSeq += 1;
        const activateRes = await fetch(`${baseUrl}/api/org/sync/events`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: baseUrl, cookie: admin.cookie },
          body: JSON.stringify({
            events: [
              {
                eventId: `pbt3-activate-${eventSeq}`,
                eventType: 'user.created',
                eventTs: clock.nowMs,
                providerId: 'mock',
                isSynthetic: true,
                user: {
                  userId: targetUserId,
                  externalSubjectId: persona,
                  displayName: targetUserId,
                  primaryDeptId: targetDeptId,
                  deptIds: [targetDeptId],
                  roles: ['platform_user'],
                  status: 'active',
                },
              },
            ],
          }),
        });
        assert.equal(activateRes.status, 200);

        const user = await loginMockWebUser(baseUrl, persona);

        const { tokens: initial } = await completeDeviceGrant(baseUrl, user.cookie);
        let activeAccessToken = initial.access_token;
        let activeRefreshToken = initial.refresh_token;
        let invalidated = false;
        const staleRefreshTokens: string[] = [];
        const allIssuedAccessTokens: string[] = [initial.access_token];

        const steps = 3 + Math.floor(rand() * 4);
        for (let step = 0; step < steps; step += 1) {
          const op = Math.floor(rand() * 6);
          if (op === 0) {
            const res = await fetch(`${baseUrl}/api/mcp/tools`, {
              headers: { authorization: `Bearer ${activeAccessToken}` },
            });
            if (invalidated) {
              assert.ok(res.status === 401 || res.status === 403, `Expected fail-closed after invalidation, got ${res.status}`);
            } else {
              assert.equal(res.status, 200);
            }
          } else if (op === 1) {
            const res = await fetch(`${baseUrl}/api/auth/device/token`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                grant_type: 'refresh_token',
                refresh_token: activeRefreshToken,
                client_id: 'bi-mcp-cli',
              }),
            });
            if (invalidated) {
              assert.ok(res.status === 400 || res.status === 403);
            } else {
              assert.equal(res.status, 200);
              const rotated = (await res.json()) as DeviceTokenResponse;
              staleRefreshTokens.push(activeRefreshToken);
              activeRefreshToken = rotated.refresh_token;
              activeAccessToken = rotated.access_token;
              allIssuedAccessTokens.push(rotated.access_token);
            }
          } else if (op === 2 && staleRefreshTokens.length > 0) {
            const stale = staleRefreshTokens[0]!;
            const res = await fetch(`${baseUrl}/api/auth/device/token`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                grant_type: 'refresh_token',
                refresh_token: stale,
                client_id: 'bi-mcp-cli',
              }),
            });
            assert.ok(res.status === 400 || res.status === 403);
            invalidated = true;
          } else if (op === 3) {
            await fetch(`${baseUrl}/api/auth/device/revoke`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', origin: baseUrl, cookie: user.cookie },
              body: JSON.stringify({ session_id: initial.session_id }),
            });
            invalidated = true;
          } else if (op === 4) {
            // Advance simulated clock by 5s per trial so 120-trial PBT stays within the 15/min RFC 8628 device-code rate limit.
        clock.nowMs += 5000;
            eventSeq += 1;
            await fetch(`${baseUrl}/api/org/sync/events`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', origin: baseUrl, cookie: admin.cookie },
              body: JSON.stringify({
                events: [
                  {
                    eventId: `pbt3-offboard-${eventSeq}`,
                    eventType: 'user.deleted',
                    eventTs: clock.nowMs,
                    providerId: 'mock',
                    isSynthetic: true,
                    user: {
                      userId: user.userId,
                      externalSubjectId: persona,
                      displayName: user.userId,
                      primaryDeptId: targetDeptId,
                      deptIds: [targetDeptId],
                      status: 'inactive',
                    },
                  },
                ],
              }),
            });
            invalidated = true;
          } else if (op === 5) {
            await fetch(`${baseUrl}/api/admin/kill-switch`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', origin: baseUrl, cookie: admin.cookie },
              body: JSON.stringify({ action: 'trigger', reason: `pbt3-${trial}`, confirm: true }),
            });
            const duringKs = await fetch(`${baseUrl}/api/mcp/tools`, {
              headers: { authorization: `Bearer ${activeAccessToken}` },
            });
            assert.equal(duringKs.status, 403);
            admin = await loginMockWebUser(baseUrl, 'synth-admin');
            await fetch(`${baseUrl}/api/admin/kill-switch`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', origin: baseUrl, cookie: admin.cookie },
              body: JSON.stringify({
                action: 'clear',
                reason: `pbt3-clear-${trial}`,
                confirm: true,
                enableMcp: rand() > 0.3,
              }),
            });
            invalidated = true;
          }
        }

        if (!invalidated) {
          await fetch(`${baseUrl}/api/auth/device/revoke`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: baseUrl, cookie: user.cookie },
            body: JSON.stringify({ session_id: initial.session_id }),
          });
        }

        for (const tok of allIssuedAccessTokens) {
          const check = await fetch(`${baseUrl}/api/mcp/tools/call`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${tok}`,
            },
            body: JSON.stringify({ name: 'query_summary', arguments: {} }),
          });
          assert.ok(
            check.status === 401 || check.status === 403,
            `I-MCP-KILL violated at trial ${trial}: got ${check.status}`,
          );
        }

        await fetch(`${baseUrl}/api/admin/kill-switch`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: baseUrl, cookie: admin.cookie },
          body: JSON.stringify({
            action: 'clear',
            reason: 'pbt3-reset',
            confirm: true,
            enableMcp: true,
          }),
        });
      }
    });
  });

  test('triggerKillSwitch invalidates pre-incident PENDING and APPROVED device codes even after clearKillSwitch', async () => {
    await withMcpServer({}, async ({ baseUrl }) => {
      const user = await loginMockWebUser(baseUrl, 'synth-analyst');
      const admin = await loginMockWebUser(baseUrl, 'synth-admin');

      const pendingRes = await fetch(`${baseUrl}/api/auth/device/code`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_id: 'bi-mcp-cli', scope: 'mcp:read' }),
      });
      assert.equal(pendingRes.status, 200);
      const pendingCode = (await pendingRes.json()) as {
        device_code: string;
        user_code: string;
      };

      const approvedRes = await fetch(`${baseUrl}/api/auth/device/code`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_id: 'bi-mcp-cli', scope: 'mcp:read' }),
      });
      assert.equal(approvedRes.status, 200);
      const approvedCode = (await approvedRes.json()) as {
        device_code: string;
        user_code: string;
      };

      const approveRes = await fetch(`${baseUrl}/api/auth/device/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: baseUrl, cookie: user.cookie },
        body: JSON.stringify({ user_code: approvedCode.user_code, decision: 'approve' }),
      });
      assert.equal(approveRes.status, 200);

      const triggerRes = await fetch(`${baseUrl}/api/admin/kill-switch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: baseUrl, cookie: admin.cookie },
        body: JSON.stringify({
          action: 'trigger',
          reason: 'invalidate-inflight-device-codes',
          confirm: true,
        }),
      });
      assert.equal(triggerRes.status, 200);

      const adminAfter = await loginMockWebUser(baseUrl, 'synth-admin');
      const clearRes = await fetch(`${baseUrl}/api/admin/kill-switch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: baseUrl, cookie: adminAfter.cookie },
        body: JSON.stringify({
          action: 'clear',
          reason: 'incident-resolved',
          confirm: true,
          enableMcp: true,
        }),
      });
      assert.equal(clearRes.status, 200);

      for (const dc of [pendingCode.device_code, approvedCode.device_code]) {
        const pollRes = await fetch(`${baseUrl}/api/auth/device/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
            device_code: dc,
            client_id: 'bi-mcp-cli',
          }),
        });
        assert.equal(pollRes.status, 400);
        const pollBody = (await pollRes.json()) as { error: string };
        assert.equal(pollBody.error, 'expired_token');
      }
    });
  });

  test('POST /api/auth/device/code resolves allowlisted X-Forwarded-Host and rejects spoofed Host fail-closed', async () => {
    async function postDeviceCodeRaw(
      baseUrl: string,
      headers: Record<string, string>,
      body: Record<string, unknown>,
    ): Promise<{ status: number; json: Record<string, unknown> }> {
      const target = new URL('/api/auth/device/code', baseUrl);
      const payload = JSON.stringify(body);
      return await new Promise((resolve, reject) => {
        const req = httpRequest(
          {
            hostname: target.hostname,
            port: Number(target.port),
            path: target.pathname,
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'content-length': String(Buffer.byteLength(payload)),
              ...headers,
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk) => chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk));
            res.on('end', () => {
              resolve({
                status: res.statusCode ?? 0,
                json: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
              });
            });
          },
        );
        req.on('error', reject);
        req.write(payload);
        req.end();
      });
    }

    await withMcpServer(
      {
        envOverrides: {
          AUTH_ALLOWED_ORIGINS: 'http://10.1.23.78:3000,https://100.68.219.107:3000',
        },
      },
      async ({ baseUrl }) => {
        const proxiedRes = await postDeviceCodeRaw(
          baseUrl,
          {
            host: '127.0.0.1:3001',
            'x-forwarded-host': '100.68.219.107:3000',
            'x-forwarded-proto': 'https',
          },
          { client_id: 'bi-mcp-cli', scope: 'mcp:read' },
        );
        assert.equal(proxiedRes.status, 200);
        assert.equal(proxiedRes.json.verification_uri, 'https://100.68.219.107:3000/device');
        assert.ok(
          String(proxiedRes.json.verification_uri_complete).startsWith(
            'https://100.68.219.107:3000/device?user_code=',
          ),
        );

        const spoofedHostRes = await postDeviceCodeRaw(
          baseUrl,
          { host: 'evil.example' },
          { client_id: 'bi-mcp-cli', scope: 'mcp:read' },
        );
        assert.equal(spoofedHostRes.status, 400);
        assert.equal(spoofedHostRes.json.error, 'invalid_request');

        const spoofedXfRes = await postDeviceCodeRaw(
          baseUrl,
          { host: '10.1.23.78:3000', 'x-forwarded-host': 'evil.example' },
          { client_id: 'bi-mcp-cli', scope: 'mcp:read' },
        );
        assert.equal(spoofedXfRes.status, 400);
        assert.equal(spoofedXfRes.json.error, 'invalid_request');
      },
    );

    await withMcpServer(
      {
        envOverrides: {
          AUTH_ALLOWED_ORIGINS: 'http://10.1.23.78:3000',
          MCP_VERIFICATION_BASE_URL: 'https://bi.internal.example',
        },
      },
      async ({ baseUrl }) => {
        const configuredRes = await postDeviceCodeRaw(
          baseUrl,
          { host: 'evil.example' },
          { client_id: 'bi-mcp-cli', scope: 'mcp:read' },
        );
        assert.equal(configuredRes.status, 200);
        assert.equal(configuredRes.json.verification_uri, 'https://bi.internal.example/device');
      },
    );
  });

  test('POST /api/admin/security-epoch/bump invalidates active MCP tokens, refresh tokens, and pre-bump device codes without blocking N+1 device grants', async () => {
    await withMcpServer({}, async ({ baseUrl }) => {
      const admin = await loginMockWebUser(baseUrl, 'synth-admin');
      const analyst = await loginMockWebUser(baseUrl, 'synth-analyst');

      const activeGrant = await completeDeviceGrant(baseUrl, analyst.cookie);
      const mcpToolsOk = await fetch(`${baseUrl}/api/mcp/tools`, {
        headers: { authorization: `Bearer ${activeGrant.tokens.access_token}` },
      });
      assert.equal(mcpToolsOk.status, 200);

      const pendingRes = await fetch(`${baseUrl}/api/auth/device/code`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_id: 'bi-mcp-cli', scope: 'mcp:read' }),
      });
      assert.equal(pendingRes.status, 200);
      const pendingCode = (await pendingRes.json()) as {
        device_code: string;
        user_code: string;
      };
      const approvedRes = await fetch(`${baseUrl}/api/auth/device/code`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_id: 'bi-mcp-cli', scope: 'mcp:read' }),
      });
      assert.equal(approvedRes.status, 200);
      const approvedCode = (await approvedRes.json()) as {
        device_code: string;
        user_code: string;
      };
      const approveRes = await fetch(`${baseUrl}/api/auth/device/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: baseUrl, cookie: analyst.cookie },
        body: JSON.stringify({ user_code: approvedCode.user_code, decision: 'approve' }),
      });
      assert.equal(approveRes.status, 200);

      const bumpRes = await fetch(`${baseUrl}/api/admin/security-epoch/bump`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: baseUrl, cookie: admin.cookie },
        body: JSON.stringify({ reason: 'mcp-epoch-rotation', confirm: true }),
      });
      assert.equal(bumpRes.status, 200);
      const bumpBody = (await bumpRes.json()) as {
        ok: boolean;
        securityEpoch: number;
        killSwitchActive: boolean;
        mcpEnabled: boolean;
        expiredDeviceCodes: number;
      };
      assert.equal(bumpBody.ok, true);
      assert.equal(bumpBody.securityEpoch, 2);
      assert.equal(bumpBody.killSwitchActive, false);
      assert.equal(bumpBody.mcpEnabled, true);
      assert.equal(bumpBody.expiredDeviceCodes, 2);

      const mcpToolsRevoked = await fetch(`${baseUrl}/api/mcp/tools`, {
        headers: { authorization: `Bearer ${activeGrant.tokens.access_token}` },
      });
      assert.equal(mcpToolsRevoked.status, 403);
      const revokedErr = (await mcpToolsRevoked.json()) as { code: string; action?: string };
      assert.equal(revokedErr.code, 'SESSION_REVOKED');
      assert.equal(revokedErr.action, 'PURGE_LOCAL_CACHE');

      const refreshRevoked = await fetch(`${baseUrl}/api/auth/device/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          client_id: 'bi-mcp-cli',
          refresh_token: activeGrant.tokens.refresh_token,
        }),
      });
      assert.equal(refreshRevoked.status, 400);
      assert.equal(((await refreshRevoked.json()) as { error: string }).error, 'invalid_grant');

      for (const dc of [pendingCode.device_code, approvedCode.device_code]) {
        const pollRes = await fetch(`${baseUrl}/api/auth/device/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
            device_code: dc,
            client_id: 'bi-mcp-cli',
          }),
        });
        assert.equal(pollRes.status, 400);
        assert.equal(((await pollRes.json()) as { error: string }).error, 'expired_token');
      }

      const analystEpoch2 = await loginMockWebUser(baseUrl, 'synth-analyst');
      const freshGrant = await completeDeviceGrant(baseUrl, analystEpoch2.cookie);
      assert.equal(freshGrant.tokens.security_epoch, 2);
      const mcpToolsEpoch2 = await fetch(`${baseUrl}/api/mcp/tools`, {
        headers: { authorization: `Bearer ${freshGrant.tokens.access_token}` },
      });
      assert.equal(mcpToolsEpoch2.status, 200);
    });
  });

  test('GET /api/mcp/tools and POST /api/mcp/tools/call enforce identical Tab 3 dataSourcePermissions parity', async () => {
    const baseExt = createSampleExtension([
      {
        name: 'query_summary',
        description: 'Read Layer 1 summary rows',
        readOnly: true,
        sliceName: 'summary_cube',
      },
      {
        name: 'query_contracts_ledger',
        description: 'Read contracts-backed ledger slice',
        readOnly: true,
        targetKind: 'ledger_row',
        cerbosAction: 'view_detail',
        sliceName: 'ledger_detail',
      },
      {
        name: 'query_budget_reviews',
        description: 'Read budget_reviews slice mapped to same targetKind',
        readOnly: true,
        targetKind: 'ledger_row',
        cerbosAction: 'view_detail',
        sliceName: 'budget_reviews',
      },
      {
        name: 'query_collections_only',
        description: 'Read collections slice without targetKind',
        readOnly: true,
        sliceName: 'collections_detail',
      },
    ]);

    const tab3Ext: ApiDomainExtension = {
      ...baseExt,
      slices: [
        ...baseExt.slices!,
        {
          name: 'budget_reviews',
          lakeArtifact: 'ads/budget_reviews.json',
          wave: 2,
          cerbosResource: 'ledger_row',
          cerbosAction: 'view_detail',
          targetKind: 'ledger_row',
          orderBy: ['row_id'],
        },
        {
          name: 'collections_detail',
          lakeArtifact: 'dwd/collections_detail.json',
          wave: 2,
          cerbosResource: 'bi_dashboard',
          cerbosAction: 'view_summary',
          targetKind: 'ledger_row',
          orderBy: ['row_id'],
        },
      ],
      permissionsCatalog: {
        pages: [{ id: 'overview', group: 'overview', label: { zh: '总览', en: 'Overview' } }],
        departmentOptions: [
          { key: 'dept_analytics', canonicalId: 'dept_analytics', label: { zh: '分析部', en: 'Analytics' }, level: 1 },
          { key: 'dept_operations', canonicalId: 'dept_operations', label: { zh: '运营部', en: 'Operations' }, level: 1 },
        ],
        dataSources: [
          {
            key: 'contracts',
            label: { zh: '合同明细', en: 'Contracts' },
            description: { zh: '合同明细', en: 'Contracts detail' },
            sliceNames: ['ledger_detail'],
            targetKinds: ['ledger_row'],
          },
          {
            key: 'budget_reviews',
            label: { zh: '预算评审', en: 'Budget Reviews' },
            description: { zh: '预算评审', en: 'Budget reviews' },
            sliceNames: ['budget_reviews'],
          },
          {
            key: 'collections',
            label: { zh: '回款明细', en: 'Collections' },
            description: { zh: '回款明细', en: 'Collections detail' },
            sliceNames: ['collections_detail'],
          },
        ],
      },
      enrichPrincipal(principal) {
        if (principal.attr.status !== 'active' || principal.roles.includes('platform_admin')) {
          return principal;
        }
        const dsPerms = principal.attr.custom?.dataSourcePermissions as
          | Readonly<Record<string, EffectiveDataSourcePermission>>
          | undefined;
        if (!dsPerms || typeof dsPerms !== 'object') {
          return principal;
        }
        const activeKey =
          typeof principal.attr.custom?.activeDrilldownDataSourceKey === 'string'
            ? principal.attr.custom.activeDrilldownDataSourceKey
            : undefined;
        const activeRule = activeKey ? dsPerms[activeKey] : undefined;
        const allowedDepts = activeRule?.allowed ? [...activeRule.allowedValues] : [];
        return {
          ...principal,
          attr: {
            ...principal.attr,
            allow_detail_drilldown: activeRule?.allowed === true,
            allowed_dept_ids: allowedDepts,
          },
        };
      },
    };

    await withMcpServer({ domainExtension: tab3Ext }, async ({ baseUrl, lakeRoot, clock }) => {
      const versionDir = join(lakeRoot, tab3Ext.domainId, 'lake', 'v=2026-12-10-001');
      writeFileSync(
        join(versionDir, 'dwd', 'ledger_detail.json'),
        JSON.stringify([
          { row_id: 'L1', attribution_dept: 'dept_analytics', amount: 100 },
          { row_id: 'L2', attribution_dept: 'dept_operations', amount: 200 },
        ]),
      );
      writeFileSync(
        join(versionDir, 'ads', 'budget_reviews.json'),
        JSON.stringify([
          { row_id: 'B1', attribution_dept: 'dept_analytics', amount: 300 },
          { row_id: 'B2', attribution_dept: 'dept_operations', amount: 400 },
        ]),
      );
      writeFileSync(
        join(versionDir, 'dwd', 'collections_detail.json'),
        JSON.stringify([{ row_id: 'C1', attribution_dept: 'dept_analytics', amount: 500 }]),
      );

      const admin = await loginMockWebUser(baseUrl, 'synth-admin');
      const allowlistRes = await fetch(`${baseUrl}/api/admin/permissions/login-allowlist`, {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          cookie: admin.cookie,
          origin: 'http://127.0.0.1:3000',
        },
        body: JSON.stringify({
          mode: 'allowlist',
          allowedUserIds: [],
          allowedEmails: [],
          allowedDeptIds: ['dept_analytics'],
        }),
      });
      assert.equal(allowlistRes.status, 200);
      const analyst = await loginMockWebUser(baseUrl, 'synth-analyst');

      await fetch(`${baseUrl}/api/org/sync/events`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: baseUrl, cookie: admin.cookie },
        body: JSON.stringify({
          events: [
            {
              eventId: 'ev-tab3-analyst',
              eventType: 'user.created',
              eventTs: clock.nowMs,
              providerId: 'mock',
              isSynthetic: true,
              user: {
                userId: analyst.userId,
                externalSubjectId: 'synth-analyst',
                displayName: 'Alex Chen',
                primaryDeptId: 'dept_analytics',
                deptIds: ['dept_analytics'],
                roles: ['platform_user'],
                status: 'active',
              },
            },
          ],
        }),
      });

      const putPermsRes = await fetch(`${baseUrl}/api/admin/permissions/data-sources`, {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          cookie: admin.cookie,
          origin: 'http://127.0.0.1:3000',
        },
        body: JSON.stringify({
          defaultRules: {
            contracts: { mode: 'denied' },
            budget_reviews: { mode: 'manual', manualValues: ['dept_analytics'] },
            collections: { mode: 'denied' },
          },
          deptRules: {},
          userOverrides: {},
        }),
      });
      assert.equal(putPermsRes.status, 200);

      const analystGrant = await completeDeviceGrant(baseUrl, analyst.cookie);
      const listRes = await fetch(`${baseUrl}/api/mcp/tools`, {
        headers: { authorization: `Bearer ${analystGrant.tokens.access_token}` },
      });
      assert.equal(listRes.status, 200);
      const listBody = (await listRes.json()) as McpToolsListResponse;
      const byName = new Map(listBody.tools.map((t) => [t.name, t.authorized]));
      assert.equal(byName.get('query_summary'), true);
      assert.equal(byName.get('query_contracts_ledger'), false);
      assert.equal(byName.get('query_budget_reviews'), true);
      assert.equal(byName.get('query_collections_only'), false);

      for (const toolView of listBody.tools.filter((t) => t.tier === 'domain')) {
        const toolName = toolView.name;
        const expectedAllowed = toolView.authorized;
        const callRes = await fetch(`${baseUrl}/api/mcp/tools/call`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${analystGrant.tokens.access_token}`,
          },
          body: JSON.stringify({ name: toolName, arguments: {} }),
        });
        assert.equal(
          callRes.status,
          expectedAllowed ? 200 : 403,
          `Discovery/Execution mismatch for ${toolName}: authorized=${expectedAllowed}, status=${callRes.status}`,
        );
        if (toolName === 'query_budget_reviews') {
          const callBody = (await callRes.json()) as McpToolCallResult;
          const rows = (callBody.data as { rows: Array<{ row_id: string }> }).rows;
          assert.deepEqual(rows.map((r) => r.row_id), ['B1']);
        }
      }

      const adminGrant = await completeDeviceGrant(baseUrl, admin.cookie);
      const adminListRes = await fetch(`${baseUrl}/api/mcp/tools`, {
        headers: { authorization: `Bearer ${adminGrant.tokens.access_token}` },
      });
      assert.equal(adminListRes.status, 200);
      const adminListBody = (await adminListRes.json()) as McpToolsListResponse;
      assert.equal(adminListBody.tools.every((t) => t.authorized === true), true);
    });
  });

  test('createSliceRowReader & executeMcpTool support Parquet-only local releases and objectStorage-only JSON + Parquet releases', async () => {
    async function buildRealParquetBytes(
      rows: ReadonlyArray<{
        readonly row_id: string;
        readonly attribution_dept: string;
        readonly amount: number;
      }>,
    ): Promise<Uint8Array> {
      const req = createRequire(import.meta.url);
      const analyticsCorePkgDir = dirname(req.resolve('../../analytics-core/package.json'));
      const blockingEntry = req.resolve('@duckdb/duckdb-wasm/dist/duckdb-node-blocking.cjs', {
        paths: [analyticsCorePkgDir],
      });
      const distDir = dirname(blockingEntry);
      const duckdbNode = (await import(blockingEntry)) as {
        VoidLogger: new () => unknown;
        NODE_RUNTIME: unknown;
        createDuckDB: (
          bundles: unknown,
          logger: unknown,
          runtime: unknown,
        ) => Promise<{
          instantiate(): Promise<void>;
          open(cfg: unknown): void;
          connect(): { query(sql: string): { toArray(): unknown[] }; close(): void };
          copyFileToBuffer(name: string): Uint8Array;
          dropFile(name: string): void;
        }>;
      };
      const db = await duckdbNode.createDuckDB(
        {
          mvp: {
            mainModule: join(distDir, 'duckdb-mvp.wasm'),
            mainWorker: join(distDir, 'duckdb-node-mvp.worker.cjs'),
          },
          eh: {
            mainModule: join(distDir, 'duckdb-eh.wasm'),
            mainWorker: join(distDir, 'duckdb-node-eh.worker.cjs'),
          },
        },
        new duckdbNode.VoidLogger(),
        duckdbNode.NODE_RUNTIME,
      );
      await db.instantiate();
      db.open({ query: { castBigIntToDouble: true } });
      const scratchDir = mkdtempSync(join(tmpdir(), 'cbi4-mcp-parquet-'));
      const parquetPath = join(scratchDir, 'mcp_parquet_seed.parquet');
      const conn = db.connect();
      try {
        const valuesSql = rows
          .map((r) => `('${r.row_id}', '${r.attribution_dept}', ${r.amount}::DOUBLE)`)
          .join(', ');
        conn.query(
          `CREATE TEMP TABLE mcp_parquet_seed AS SELECT * FROM (VALUES ${valuesSql}) AS t(row_id, attribution_dept, amount)`,
        );
        conn.query(`COPY mcp_parquet_seed TO '${parquetPath.replace(/'/g, "''")}' (FORMAT PARQUET)`);
        return new Uint8Array(readFileSync(parquetPath));
      } finally {
        try {
          conn.query('DROP TABLE IF EXISTS mcp_parquet_seed');
        } catch {
        }
        try {
          conn.close();
        } catch {
        }
        try {
          db.dropFile(parquetPath);
        } catch {
        }
        rmSync(scratchDir, { recursive: true, force: true });
      }
    }

    const pruner = createDuckDbNodeSlicePruner();
    const parquetBytes = await buildRealParquetBytes([
      { row_id: 'P1', attribution_dept: 'dept_operations', amount: 10 },
      { row_id: 'P2', attribution_dept: 'dept_operations', amount: 20 },
      { row_id: 'P3', attribution_dept: 'dept_analytics', amount: 30 },
      { row_id: 'P4', attribution_dept: 'dept_analytics', amount: 40 },
      { row_id: 'P5', attribution_dept: 'dept_analytics', amount: 50 },
    ]);

    const ext = createSampleExtension([
      {
        name: 'query_summary',
        description: 'Read summary cube',
        readOnly: true,
        sliceName: 'summary_cube',
      },
      {
        name: 'list_ledger_fallback',
        description: 'Default fallback Layer-2 tool',
        readOnly: true,
        targetKind: 'ledger_row',
        cerbosAction: 'view_detail',
        sliceName: 'ledger_detail',
      },
    ]);

    const parquetOnlyRoot = mkdtempSync(join(tmpdir(), 'cbi4-parquet-only-'));
    try {
      const versionDir = join(parquetOnlyRoot, ext.domainId, 'lake', 'v=2026-12-10-001');
      mkdirSync(join(versionDir, 'dwd'), { recursive: true });
      writeFileSync(join(versionDir, 'dwd', 'ledger_detail.parquet'), parquetBytes);

      const parquetReader = createSliceRowReader({
        lakeRoot: parquetOnlyRoot,
        domainExtension: ext,
        dataVersion: '2026-12-10-001',
        maxRows: 10,
        slicePruner: pruner,
      });
      const rows = await parquetReader('ledger_detail', { limit: 2, offset: 1 });
      assert.equal(rows.length, 2);
      assert.equal(rows[0]?.row_id, 'P2');
      assert.equal(rows[1]?.row_id, 'P3');

      const noPrunerReader = createSliceRowReader({
        lakeRoot: parquetOnlyRoot,
        domainExtension: ext,
        dataVersion: '2026-12-10-001',
        maxRows: 10,
      });
      await assert.rejects(() => noPrunerReader('ledger_detail'), /slicePruner/i);
    } finally {
      rmSync(parquetOnlyRoot, { recursive: true, force: true });
    }

    const storage = new InMemoryObjectStorageAdapter({
      bucket: 'mcp-s3-bucket',
      prefix: 'lakehouse',
    });
    const version = '2026-12-10-001';
    const summaryBytes = Buffer.from(
      JSON.stringify({
        rows: [
          { biz_month: '2026-10', metric_value: 111 },
          { biz_month: '2026-11', metric_value: 222 },
          { biz_month: '2026-12', metric_value: 333 },
        ],
      }),
      'utf-8',
    );
    const manifestPayload = {
      domainId: ext.domainId,
      dataVersion: version,
      generatedAt: '2026-12-10T00:00:00.000Z',
      artifacts: [
        {
          name: 'summary_cube',
          path: 'ads/summary_cube.json',
          format: 'json',
          byteSize: summaryBytes.byteLength,
          sha256: createHash('sha256').update(summaryBytes).digest('hex'),
        },
        {
          name: 'ledger_detail',
          path: 'dwd/ledger_detail.parquet',
          format: 'parquet',
          byteSize: parquetBytes.byteLength,
          sha256: createHash('sha256').update(parquetBytes).digest('hex'),
        },
      ],
    };
    const manifestBytes = Buffer.from(JSON.stringify(manifestPayload), 'utf-8');

    await storage.putObject(`${ext.domainId}/lake/v=${version}/ads/summary_cube.json`, summaryBytes);
    await storage.putObject(`${ext.domainId}/lake/v=${version}/dwd/ledger_detail.parquet`, parquetBytes);
    await storage.putObject(`${ext.domainId}/lake/v=${version}/release-manifest.json`, manifestBytes);
    await storage.putObject(
      `${ext.domainId}/current-pointer.json`,
      JSON.stringify({
        domainId: ext.domainId,
        activeVersion: version,
        previousVersion: null,
        switchedAt: '2026-12-10T00:00:00.000Z',
        manifestPath: `lake/v=${version}/release-manifest.json`,
      }),
    );

    const emptyDiskRoot = mkdtempSync(join(tmpdir(), 'cbi4-empty-disk-'));
    try {
      const s3Reader = createSliceRowReader({
        lakeRoot: emptyDiskRoot,
        domainExtension: ext,
        dataVersion: version,
        maxRows: 10,
        objectStorage: storage,
        slicePruner: pruner,
        manifest: manifestPayload as never,
      });
      const s3Summary = await s3Reader('summary_cube', { offset: 1, limit: 2 });
      assert.deepEqual(s3Summary, [
        { biz_month: '2026-11', metric_value: 222 },
        { biz_month: '2026-12', metric_value: 333 },
      ]);
      const s3Parquet = await s3Reader('ledger_detail', { offset: 2, limit: 2 });
      assert.deepEqual(
        s3Parquet.map((r) => r.row_id),
        ['P3', 'P4'],
      );

      let getObjectCalls = 0;
      const countingStorage: ObjectStorageAdapter = {
        backendName: storage.backendName,
        bucketName: storage.bucketName,
        keyPrefix: storage.keyPrefix,
        headObject: (k) => storage.headObject(k),
        putObject: (k, d, o) => storage.putObject(k, d, o),
        listObjects: (p, o) => storage.listObjects(p, o),
        async getObject(k) {
          getObjectCalls += 1;
          return storage.getObject(k);
        },
      };
      let queryParquetCalls = 0;
      const countingPruner: ServerSlicePruner = {
        pruneParquetBuffer: (i) => pruner.pruneParquetBuffer(i),
        async queryParquetRows(i) {
          queryParquetCalls += 1;
          return pruner.queryParquetRows(i);
        },
      };
      const memoReader = createSliceRowReader({
        lakeRoot: emptyDiskRoot,
        domainExtension: ext,
        dataVersion: version,
        maxRows: 1,
        objectStorage: countingStorage,
        slicePruner: countingPruner,
      });
      for (let page = 0; page < 3; page += 1) {
        const jRows = await memoReader('summary_cube', { offset: page, limit: 1 });
        assert.equal(jRows.length, 1);
      }
      assert.equal(getObjectCalls, 2);

      for (let page = 0; page < 4; page += 1) {
        const pRows = await memoReader('ledger_detail', { offset: page, limit: 1 });
        assert.equal(pRows.length, 1);
      }
      assert.equal(getObjectCalls, 3);
      assert.ok(queryParquetCalls <= 2, `Expected <= 2 DuckDB calls, got ${queryParquetCalls}`);

      const badHashReader = createSliceRowReader({
        lakeRoot: emptyDiskRoot,
        domainExtension: ext,
        dataVersion: version,
        maxRows: 10,
        objectStorage: storage,
        slicePruner: pruner,
        manifest: {
          ...manifestPayload,
          artifacts: manifestPayload.artifacts.map((a) =>
            a.name === 'summary_cube' ? { ...a, sha256: '0'.repeat(64) } : a,
          ),
        } as never,
      });
      await assert.rejects(() => badHashReader('summary_cube'), ManifestIntegrityError);

      const undeclaredReader = createSliceRowReader({
        lakeRoot: emptyDiskRoot,
        domainExtension: ext,
        dataVersion: version,
        maxRows: 10,
        objectStorage: storage,
        slicePruner: pruner,
        manifest: {
          ...manifestPayload,
          artifacts: manifestPayload.artifacts.filter((a) => a.name !== 'summary_cube'),
        } as never,
      });
      await assert.rejects(() => undeclaredReader('summary_cube'), ManifestIntegrityError);

      const nullManifestReader = createSliceRowReader({
        lakeRoot: emptyDiskRoot,
        domainExtension: ext,
        dataVersion: version,
        maxRows: 10,
        objectStorage: storage,
        slicePruner: pruner,
        manifest: null,
      });
      await assert.rejects(() => nullManifestReader('summary_cube'), ManifestIntegrityError);

      const noManifestStorage = new InMemoryObjectStorageAdapter({
        bucket: 'no-manifest-bucket',
        prefix: 'lakehouse',
      });
      await noManifestStorage.putObject(
        `${ext.domainId}/lake/v=${version}/ads/summary_cube.json`,
        summaryBytes,
      );
      const missingManifestReader = createSliceRowReader({
        lakeRoot: emptyDiskRoot,
        domainExtension: ext,
        dataVersion: version,
        maxRows: 10,
        objectStorage: noManifestStorage,
        slicePruner: pruner,
      });
      await assert.rejects(() => missingManifestReader('summary_cube'), ManifestIntegrityError);
    } finally {
      rmSync(emptyDiskRoot, { recursive: true, force: true });
    }

    await withMcpServer(
      {
        domainExtension: ext,
        objectStorage: storage,
        slicePruner: pruner,
        skipSeedLake: true,
      },
      async ({ baseUrl, clock }) => {
        const admin = await loginMockWebUser(baseUrl, 'synth-admin');
        const analyst = await loginMockWebUser(baseUrl, 'synth-analyst');

        await fetch(`${baseUrl}/api/org/sync/events`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: baseUrl, cookie: admin.cookie },
          body: JSON.stringify({
            events: [
              {
                eventId: 'ev-s3-analyst',
                eventType: 'user.created',
                eventTs: clock.nowMs,
                providerId: 'mock',
                isSynthetic: true,
                user: {
                  userId: analyst.userId,
                  externalSubjectId: 'synth-analyst',
                  displayName: 'Alex Chen',
                  primaryDeptId: 'dept_analytics',
                  deptIds: ['dept_analytics'],
                  roles: ['platform_user'],
                  status: 'active',
                },
              },
            ],
          }),
        });

        const grant = await completeDeviceGrant(baseUrl, analyst.cookie);

        const summaryCall = await fetch(`${baseUrl}/api/mcp/tools/call`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${grant.tokens.access_token}`,
          },
          body: JSON.stringify({ name: 'query_summary', arguments: { limit: 2 } }),
        });
        assert.equal(summaryCall.status, 200);
        const summaryBody = (await summaryCall.json()) as McpToolCallResult;
        assert.equal((summaryBody.data as { rows: unknown[] }).rows.length, 2);

        const parquetPage1 = await fetch(`${baseUrl}/api/mcp/tools/call`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${grant.tokens.access_token}`,
          },
          body: JSON.stringify({ name: 'list_ledger_fallback', arguments: { limit: 2, offset: 0 } }),
        });
        assert.equal(parquetPage1.status, 200);
        const page1Body = (await parquetPage1.json()) as McpToolCallResult;
        assert.deepEqual(
          ((page1Body.data as { rows: Array<{ row_id: string }> }).rows).map((r) => r.row_id),
          ['P3', 'P4'],
        );

        const parquetPage2 = await fetch(`${baseUrl}/api/mcp/tools/call`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${grant.tokens.access_token}`,
          },
          body: JSON.stringify({ name: 'list_ledger_fallback', arguments: { limit: 2, offset: 1 } }),
        });
        assert.equal(parquetPage2.status, 200);
        const page2Body = (await parquetPage2.json()) as McpToolCallResult;
        assert.deepEqual(
          ((page2Body.data as { rows: Array<{ row_id: string }> }).rows).map((r) => r.row_id),
          ['P4', 'P5'],
        );

        await storage.putObject(
          `${ext.domainId}/lake/v=${version}/release-manifest.json`,
          JSON.stringify({
            ...manifestPayload,
            artifacts: manifestPayload.artifacts.map((a) =>
              a.name === 'summary_cube' ? { ...a, sha256: 'f'.repeat(64) } : a,
            ),
          }),
          { ifNoneMatch: false },
        );
        const shaMismatchRes = await fetch(`${baseUrl}/api/mcp/tools/call`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${grant.tokens.access_token}`,
          },
          body: JSON.stringify({ name: 'query_summary', arguments: {} }),
        });
        assert.equal(shaMismatchRes.status, 503);
        assert.equal(((await shaMismatchRes.json()) as { code: string }).code, 'MANIFEST_INTEGRITY_ERROR');

        await storage.putObject(
          `${ext.domainId}/lake/v=${version}/release-manifest.json`,
          JSON.stringify({
            ...manifestPayload,
            artifacts: manifestPayload.artifacts.filter((a) => a.name !== 'summary_cube'),
          }),
          { ifNoneMatch: false },
        );
        const undeclaredRes = await fetch(`${baseUrl}/api/mcp/tools/call`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${grant.tokens.access_token}`,
          },
          body: JSON.stringify({ name: 'query_summary', arguments: {} }),
        });
        assert.equal(undeclaredRes.status, 503);
        assert.equal(((await undeclaredRes.json()) as { code: string }).code, 'MANIFEST_INTEGRITY_ERROR');

        const noManifestHttpStorage = new InMemoryObjectStorageAdapter({
          bucket: 'mcp-no-manifest-http',
          prefix: 'lakehouse',
        });
        await noManifestHttpStorage.putObject(
          `${ext.domainId}/current-pointer.json`,
          JSON.stringify({
            domainId: ext.domainId,
            activeVersion: version,
            previousVersion: null,
            switchedAt: '2026-12-10T00:00:00.000Z',
            manifestPath: `lake/v=${version}/release-manifest.json`,
          }),
        );
        await noManifestHttpStorage.putObject(
          `${ext.domainId}/lake/v=${version}/ads/summary_cube.json`,
          summaryBytes,
        );
        await withMcpServer(
          {
            domainExtension: ext,
            objectStorage: noManifestHttpStorage,
            slicePruner: pruner,
            skipSeedLake: true,
          },
          async ({ baseUrl: missingUrl }) => {
            const mAnalyst = await loginMockWebUser(missingUrl, 'synth-analyst');
            const mGrant = await completeDeviceGrant(missingUrl, mAnalyst.cookie);
            const missingManifestCall = await fetch(`${missingUrl}/api/mcp/tools/call`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                authorization: `Bearer ${mGrant.tokens.access_token}`,
              },
              body: JSON.stringify({ name: 'query_summary', arguments: {} }),
            });
            assert.equal(missingManifestCall.status, 503);
            assert.equal(
              ((await missingManifestCall.json()) as { code: string }).code,
              'MANIFEST_INTEGRITY_ERROR',
            );
          },
        );
      },
    );
  });

  test('executeMcpTool default fallback branch enforces filterRowsByCerbosPlan before offset/limit pagination on JSON slices', async () => {
    const ext = createSampleExtension([
      {
        name: 'list_ledger_fallback',
        description: 'Default fallback Layer-2 tool without custom execute',
        readOnly: true,
        targetKind: 'ledger_row',
        cerbosAction: 'view_detail',
        sliceName: 'ledger_detail',
      },
    ]);

    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi4-fallback-json-'));
    try {
      const version = '2026-12-10-001';
      const versionDir = join(lakeRoot, ext.domainId, 'lake', `v=${version}`);
      mkdirSync(join(versionDir, 'dwd'), { recursive: true });
      writeFileSync(
        join(versionDir, 'dwd', 'ledger_detail.json'),
        JSON.stringify([
          { row_id: 'J1', attribution_dept: 'dept_operations', amount: 10 },
          { row_id: 'J2', attribution_dept: 'dept_operations', amount: 20 },
          { row_id: 'J3', attribution_dept: 'dept_operations', amount: 30 },
          { row_id: 'J4', attribution_dept: 'dept_analytics', amount: 40 },
          { row_id: 'J5', attribution_dept: 'dept_analytics', amount: 50 },
          { row_id: 'J6', attribution_dept: 'dept_analytics', amount: 60 },
          { row_id: 'J7', attribution_dept: 'dept_operations', amount: 70 },
        ]),
      );

      const registry = createMcpToolRegistry(ext);
      const cerbosService = new LocalCerbosPolicyEngine([
        ...DEFAULT_PLATFORM_POLICIES,
        ...ext.cerbos!.policies,
      ]);
      const authorizer = new TwoLayerAuthorizer(cerbosService);
      const authConfig = resolveAuthConfigFromEnv({
        AUTH_PROVIDER: 'mock',
        AUTH_SESSION_SECRET: TEST_SECRET,
      });

      const principal = {
        id: 'usr_synth_analyst',
        roles: ['platform_user'] as const,
        attr: {
          status: 'active' as const,
          env: 'dev' as const,
          is_synthetic: true,
          primary_dept_id: 'dept_analytics',
          dept_ids: ['dept_analytics'],
          ancestor_dept_ids: ['root', 'dept_analytics'],
          allowed_dept_ids: ['dept_analytics'],
          allowed_agg_dept_ids: ['dept_analytics'],
          allowed_menus: ['overview'],
          delegated_user_ids: [],
          allowed_project_ids: [],
          allow_detail_drilldown: true,
          perm_version: 1,
          security_epoch: 1,
          custom: {},
        },
      };

      const dummySession = {
        sessionId: 'sess-fallback-1',
        providerId: 'mock' as const,
        clientType: 'MCP' as const,
        user: {
          userId: 'usr_synth_analyst',
          displayName: 'Alex Chen',
          departmentId: 'dept_analytics',
          ancestorDeptIds: ['root', 'dept_analytics'],
          roles: ['platform_user'] as const,
          activeSecurityEpoch: 1,
          permVersion: 1,
          isSynthetic: true,
        },
        createdAtMs: 1_765_360_000_000,
        expiresAtMs: 1_765_363_600_000,
        status: 'active' as const,
        securityEpoch: 1,
        permVersion: 1,
        permHash: 'hash-1',
      };

      const page1 = await executeMcpTool({
        toolName: 'list_ledger_fallback',
        args: { limit: 2, offset: 0 },
        registry,
        domainExtension: ext,
        session: dummySession,
        orgStore: new InMemoryControlPlaneStore() as never,
        cerbosRuntimeEnv: authConfig.cerbos.runtimeEnv,
        authorizer,
        cerbosService,
        lakeRoot,
        dataVersion: version,
        maxRows: 2,
        principalOverride: principal,
      });
      assert.equal(page1.allowed, true);
      if (page1.allowed) {
        assert.deepEqual(
          ((page1.result.data as { rows: Array<{ row_id: string }> }).rows).map((r) => r.row_id),
          ['J4', 'J5'],
        );
      }

      const page2 = await executeMcpTool({
        toolName: 'list_ledger_fallback',
        args: { limit: 2, offset: 1 },
        registry,
        domainExtension: ext,
        session: dummySession,
        orgStore: new InMemoryControlPlaneStore() as never,
        cerbosRuntimeEnv: authConfig.cerbos.runtimeEnv,
        authorizer,
        cerbosService,
        lakeRoot,
        dataVersion: version,
        maxRows: 2,
        principalOverride: principal,
      });
      assert.equal(page2.allowed, true);
      if (page2.allowed) {
        assert.deepEqual(
          ((page2.result.data as { rows: Array<{ row_id: string }> }).rows).map((r) => r.row_id),
          ['J5', 'J6'],
        );
      }

      const hookExt = createSampleExtension([
        {
          name: 'cross_slice_ledger_tool',
          description: 'Custom tool filtering secondary slice rows via ctx.filterRowsForTargetKind',
          readOnly: true,
          sliceName: 'summary_cube',
          async execute(_args, ctx) {
            const raw = await ctx.readSliceRows('ledger_detail');
            const filtered = ctx.filterRowsForTargetKind
              ? await ctx.filterRowsForTargetKind('ledger_row', raw, { action: 'view_detail' })
              : [];
            return { rows: filtered };
          },
        },
      ]);
      const hookRegistry = createMcpToolRegistry(hookExt);
      const beforeTighten = await executeMcpTool({
        toolName: 'cross_slice_ledger_tool',
        args: {},
        registry: hookRegistry,
        domainExtension: hookExt,
        session: dummySession,
        orgStore: new InMemoryControlPlaneStore() as never,
        cerbosRuntimeEnv: authConfig.cerbos.runtimeEnv,
        authorizer,
        cerbosService,
        lakeRoot,
        dataVersion: version,
        maxRows: 10,
        principalOverride: principal,
      });
      assert.equal(beforeTighten.allowed, true);
      if (beforeTighten.allowed) {
        assert.deepEqual(
          ((beforeTighten.result.data as { rows: Array<{ row_id: string }> }).rows).map((r) => r.row_id),
          ['J4', 'J5', 'J6'],
        );
      }

      cerbosService.replacePolicies([
        ...DEFAULT_PLATFORM_POLICIES,
        {
          id: 'sample.ledger_row',
          kind: 'resource',
          resource: 'ledger_row',
          version: 'default',
          layer: 'layer2_row',
          rules: [
            {
              id: 'deny-all-detail-tightened',
              actions: ['*'],
              effect: 'EFFECT_DENY',
              roles: ['platform_user'],
            },
          ],
        },
      ]);

      const afterTighten = await executeMcpTool({
        toolName: 'cross_slice_ledger_tool',
        args: {},
        registry: hookRegistry,
        domainExtension: hookExt,
        session: dummySession,
        orgStore: new InMemoryControlPlaneStore() as never,
        cerbosRuntimeEnv: authConfig.cerbos.runtimeEnv,
        authorizer,
        cerbosService,
        lakeRoot,
        dataVersion: version,
        maxRows: 10,
        principalOverride: principal,
      });
      assert.equal(afterTighten.allowed, true);
      if (afterTighten.allowed) {
        assert.deepEqual(
          (afterTighten.result.data as { rows: Array<{ row_id: string }> }).rows,
          [],
        );
      }
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });
});
