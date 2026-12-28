import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import type {
  ApiDomainExtension,
  ColumnWhitelist,
  DatasetManifestResponse,
  DcdnRoutingPolicySpec,
  DomainCerbosPolicyBundle,
  EdgeSignatureVerificationMetric,
} from '@local-bi/contracts';
import {
  assertNoCookieAuthLeakage,
  assertValidDcdnRoutingPolicy,
  buildEdgeSliceResponseHeaders,
  createEdgeSignatureMiddleware,
  createPlatformServer,
  DEFAULT_DCDN_ROUTING_POLICY,
  deriveEdgeSigningKey,
  EdgeSignatureMetricsCollector,
  evaluateDcdnRoute,
  findCookieAuthLeakageViolations,
  InMemoryControlPlaneStore,
  InMemoryObjectStorageAdapter,
  parseEdgeSlicePath,
  resolveAuthConfigFromEnv,
  resolveDcdnConfigFromEnv,
  signEdgeSliceUrl,
  validateDcdnRoutingPolicy,
  verifyEdgeSliceRequest,
} from '../src/index.ts';
// @ts-expect-error zero-dependency JS reference worker module
import { handleEdgeRequest as rawHandleEdgeRequest, resolveRegionalPopRoute as rawResolveRegionalPopRoute } from '../../../infra/dcdn/edge-worker.mjs';

const handleEdgeRequest = rawHandleEdgeRequest as (
  request: Request | { readonly method: string; readonly url: string; readonly headers?: Headers | Record<string, string> },
  env?: Record<string, unknown>,
) => Promise<Response>;

const resolveRegionalPopRoute = rawResolveRegionalPopRoute as (
  headers?: Headers | Record<string, string>,
) => {
  readonly regionGroup: string;
  readonly popCode: string;
  readonly originShield: string;
  readonly popTier: string;
};

const TEST_SESSION_SECRET = 'cbi15-synthetic-session-secret-at-least-32-bytes!';
const TEST_EDGE_SECRET = 'cbi15-synthetic-edge-signing-secret-32-bytes!!';
const DOMAIN_ID = 'acme-bi';
const BASE_NOW_SEC = 1_800_000_000;

function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function sha256Hex(buf: Buffer | Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex');
}

function independentSignHmac(
  key: Buffer,
  domainId: string,
  dataVersion: string,
  artifactPath: string,
  ep: number,
  exp: number,
  permHash: string,
): string {
  const canonical = `v1\n${domainId}\n${dataVersion}\n${artifactPath}\n${ep}\n${exp}\n${permHash}`;
  return createHmac('sha256', key).update(canonical, 'utf8').digest('base64url');
}

const TEST_WHITELISTS: ColumnWhitelist = {
  summary_cube: {
    attribution_dept: { col: 'attribution_dept', duckdbType: 'VARCHAR' },
    biz_month: { col: 'biz_month', duckdbType: 'VARCHAR' },
    is_synthetic: { col: 'is_synthetic', duckdbType: 'BOOLEAN' },
  },
  ledger_row: {
    owner_dept_id: { col: 'attribution_dept', duckdbType: 'VARCHAR' },
    biz_date: { col: 'biz_date', duckdbType: 'DATE' },
    is_synthetic: { col: 'is_synthetic', duckdbType: 'BOOLEAN' },
  },
};

const TEST_CERBOS_BUNDLE: DomainCerbosPolicyBundle = {
  domainId: DOMAIN_ID,
  defaultMenus: ['overview', 'detail'],
  policies: [
    {
      id: 'acme-summary-policy',
      kind: 'resource',
      resource: 'bi_dashboard',
      version: 'default',
      layer: 'layer1_summary',
      rules: [
        {
          actions: ['view_agg_cube'],
          effect: 'EFFECT_ALLOW',
          roles: ['platform_user', 'platform_admin'],
        },
      ],
    },
    {
      id: 'acme-detail-policy',
      kind: 'resource',
      resource: 'ledger_row',
      version: 'default',
      layer: 'layer2_row',
      rules: [
        {
          actions: ['view_detail'],
          effect: 'EFFECT_ALLOW',
          roles: ['platform_user', 'platform_admin'],
          condition: {
            kind: 'resource_attr_in_principal_list',
            resourceAttr: 'owner_dept_id',
            principalAttr: 'allowed_dept_ids',
          },
        },
      ],
    },
  ],
};

const TEST_DOMAIN_EXTENSION: ApiDomainExtension = {
  domainId: DOMAIN_ID,
  slices: [
    {
      name: 'summary_cube',
      lakeArtifact: 'ads/summary_cube.json',
      wave: 1,
      layer: 'layer1_summary',
      cerbosResource: 'bi_dashboard',
      cerbosAction: 'view_agg_cube',
      targetKind: 'summary_cube',
      orderBy: ['biz_month'],
      warmupTier: 1,
      warmupPriority: 1,
      edgeCacheable: true,
    },
    {
      name: 'daily_cube',
      lakeArtifact: 'ads/daily_cube.json',
      wave: 2,
      layer: 'layer1_summary',
      cerbosResource: 'bi_dashboard',
      cerbosAction: 'view_agg_cube',
      targetKind: 'summary_cube',
      orderBy: ['biz_month'],
      warmupTier: 2,
      warmupPriority: 2,
      edgeCacheable: false,
    },
    {
      name: 'row_detail',
      lakeArtifact: 'dwd/active_rows.json',
      wave: 2,
      layer: 'layer2_row',
      cerbosResource: 'ledger_row',
      cerbosAction: 'view_detail',
      targetKind: 'ledger_row',
      orderBy: ['biz_date DESC'],
      warmupTier: 3,
      warmupPriority: 1,
      edgeCacheable: false,
    },
  ],
  columnWhitelists: TEST_WHITELISTS,
  cerbos: TEST_CERBOS_BUNDLE,
  drilldownConfig: {
    lakeGlob: 'dwd/active_rows.json',
    searchDocColumn: '_search_doc',
    defaultOrderBy: 'biz_date DESC',
  },
  mcpTools: [
    {
      name: 'query_acme_summary',
      description: 'Read synthetic summary cube',
      readOnly: true,
    },
  ],
};

describe('@local-bi/platform-core CBI-15 DCDN Routing & Edge Signature', () => {
  test('DCDN routing policy validation validates infra/dcdn/routing-policy.json and rejects unsafe policies fail-closed', () => {
    const jsonPath = resolve(import.meta.dirname, '../../../infra/dcdn/routing-policy.json');
    const diskPolicy = JSON.parse(readFileSync(jsonPath, 'utf-8')) as DcdnRoutingPolicySpec & {
      readonly immutableParquetEdgeCacheControl?: string;
      readonly strictBypassPrefixes?: readonly string[];
      readonly regionalPopRouting?: {
        readonly defaultOriginShield: string;
        readonly regions: Record<
          string,
          {
            readonly group: string;
            readonly originShield: string;
            readonly countryCodes: readonly string[];
            readonly pops: readonly { readonly code: string; readonly city: string; readonly country: string; readonly tier: string }[];
          }
        >;
      };
      readonly warmupProfiles?: Record<string, readonly string[]>;
    };

    assert.equal(validateDcdnRoutingPolicy(DEFAULT_DCDN_ROUTING_POLICY).ok, true);
    assert.equal(validateDcdnRoutingPolicy(diskPolicy).ok, true);
    assert.deepEqual(
      {
        schemaVersion: diskPolicy.schemaVersion,
        signatureMaxTtlSeconds: diskPolicy.signatureMaxTtlSeconds,
        defaultSlicePathStyle: diskPolicy.defaultSlicePathStyle,
        rules: diskPolicy.rules,
      },
      DEFAULT_DCDN_ROUTING_POLICY,
    );
    assert.doesNotThrow(() => assertValidDcdnRoutingPolicy(diskPolicy));
    assert.equal(diskPolicy.immutableParquetEdgeCacheControl, 'public, max-age=31536000, immutable');
    assert.ok(diskPolicy.strictBypassPrefixes?.includes('/api/auth/'));
    assert.ok(diskPolicy.strictBypassPrefixes?.includes('/api/permissions/'));
    assert.ok(diskPolicy.strictBypassPrefixes?.includes('/api/admin/'));
    assert.deepEqual(
      Object.keys(diskPolicy.regionalPopRouting?.regions ?? {}).sort(),
      ['CN', 'HMT', 'MEA', 'SEA'],
    );
    assert.deepEqual(diskPolicy.warmupProfiles?.['sea-mea-hmt'], [
      'sea-sg',
      'sea-kul',
      'sea-jkt',
      'mea-dxb',
      'mea-bah',
      'mea-fra',
      'hmt-hkg',
      'hmt-tpe',
    ]);

    assert.equal(
      validateDcdnRoutingPolicy({ ...DEFAULT_DCDN_ROUTING_POLICY, schemaVersion: 2 }).ok,
      false,
    );
    assert.equal(
      validateDcdnRoutingPolicy({ ...DEFAULT_DCDN_ROUTING_POLICY, signatureMaxTtlSeconds: 901 }).ok,
      false,
    );
    assert.equal(
      validateDcdnRoutingPolicy({
        ...DEFAULT_DCDN_ROUTING_POLICY,
        rules: [
          ...DEFAULT_DCDN_ROUTING_POLICY.rules,
          { ...DEFAULT_DCDN_ROUTING_POLICY.rules[0]! },
        ],
      }).ok,
      false,
    );

    for (const field of [
      'requireEdgeSignature',
      'stripRequestCookies',
      'stripRequestAuthorization',
      'stripResponseSetCookie',
      'ignoreQueryForCacheKey',
    ] as const) {
      const broken = {
        ...DEFAULT_DCDN_ROUTING_POLICY,
        rules: DEFAULT_DCDN_ROUTING_POLICY.rules.map((r) =>
          r.routeClass === 'signed_slice'
            ? { ...r, headerPolicy: { ...r.headerPolicy, [field]: false } }
            : r,
        ),
      };
      assert.equal(validateDcdnRoutingPolicy(broken).ok, false, `expected failure when ${field}=false`);
    }

    const brokenStatic = {
      ...DEFAULT_DCDN_ROUTING_POLICY,
      rules: DEFAULT_DCDN_ROUTING_POLICY.rules.map((r) =>
        r.routeClass === 'immutable_static'
          ? { ...r, headerPolicy: { ...r.headerPolicy, stripResponseSetCookie: false } }
          : r,
      ),
    };
    assert.equal(validateDcdnRoutingPolicy(brokenStatic).ok, false);

    const brokenApi = {
      ...DEFAULT_DCDN_ROUTING_POLICY,
      rules: DEFAULT_DCDN_ROUTING_POLICY.rules.map((r) =>
        r.routeClass === 'dynamic_api'
          ? { ...r, headerPolicy: { ...r.headerPolicy, cacheControl: 'public, max-age=60' } }
          : r,
      ),
    };
    assert.equal(validateDcdnRoutingPolicy(brokenApi).ok, false);
    assert.throws(() => assertValidDcdnRoutingPolicy(brokenApi), /Invalid DCDN routing policy/);
  });

  test('evaluateDcdnRoute, parseEdgeSlicePath, buildEdgeSliceResponseHeaders, assertNoCookieAuthLeakage, and resolveDcdnConfigFromEnv enforce DCDN invariants', () => {
    const key = deriveEdgeSigningKey(TEST_SESSION_SECRET, TEST_EDGE_SECRET);
    const signedVPrefix = signEdgeSliceUrl({
      domainId: DOMAIN_ID,
      dataVersion: '20261210-01',
      artifactPath: 'ads/summary_cube.parquet',
      securityEpoch: 2,
      permHash: 'ph-synth-1',
      ttlSeconds: 300,
      signingKey: key,
      nowSec: BASE_NOW_SEC,
      pathStyle: 'version_prefix',
    });
    assert.ok(signedVPrefix.url.startsWith('/slices/v=20261210-01/acme-bi/ads/summary_cube.parquet?'));

    const parsedPrefix = parseEdgeSlicePath('/slices/v=20261210-01/acme-bi/ads/summary_cube.parquet');
    const parsedLegacy = parseEdgeSlicePath('/slices/acme-bi/20261210-01/ads/summary_cube.parquet');
    assert.equal(parsedPrefix.ok, true);
    assert.equal(parsedLegacy.ok, true);
    if (parsedPrefix.ok && parsedLegacy.ok) {
      assert.equal(parsedPrefix.pathStyle, 'version_prefix');
      assert.equal(parsedLegacy.pathStyle, 'domain_first');
      assert.equal(parsedPrefix.canonicalPath, '/slices/v=20261210-01/acme-bi/ads/summary_cube.parquet');
      assert.equal(parsedLegacy.canonicalPath, parsedPrefix.canonicalPath);
    }

    for (const badPath of [
      '/slices/v=20261210-01/v=20261210-02/acme-bi/ads/summary_cube.parquet',
      '/slices/acme-bi/v=20261210-01/ads/summary_cube.parquet',
      '/slices/v=20261210-01/acme-bi/v=99/ads/summary_cube.parquet',
      '/slices/v=20261210-01/acme-bi/../secret.parquet',
      '/slices/v=20261210-01/acme-bi/%2e%2e/secret.parquet',
      '/slices/v=20261210-01/acme-bi/%5csecret.parquet',
      '/slices/v=20261210-01/acme-bi/%00secret.parquet',
      '/slices/v=20261210-01//acme-bi/ads/summary_cube.parquet',
      '/slices/v=uninitialized/acme-bi/ads/summary_cube.parquet',
      '/slices/acme-bi/uninitialized/ads/summary_cube.parquet',
    ]) {
      const res = parseEdgeSlicePath(badPath);
      assert.equal(res.ok, false, `expected rejection for ${badPath}`);
    }

    const staticRoute = evaluateDcdnRoute({
      method: 'GET',
      rawUrl: '/assets/app-abc123.js',
      headers: { cookie: 'bi_sid=secret', authorization: 'Bearer tok' },
    });
    assert.equal(staticRoute.allowed, true);
    assert.equal(staticRoute.routeClass, 'immutable_static');
    assert.equal(staticRoute.originPool, 'edge_static');
    assert.equal(staticRoute.responseCacheControl, 'public, max-age=31536000, immutable');
    assert.doesNotThrow(() => assertNoCookieAuthLeakage(staticRoute.forwardedHeaders));

    const sliceRoute = evaluateDcdnRoute({
      method: 'GET',
      rawUrl: signedVPrefix.url,
      headers: { cookie: 'bi_sid=secret', authorization: 'Bearer tok', 'accept-encoding': 'gzip' },
      expectedDataVersion: '20261210-01',
    });
    assert.equal(sliceRoute.allowed, true);
    assert.equal(sliceRoute.routeClass, 'signed_slice');
    assert.equal(sliceRoute.originPool, 'edge_slice_object');
    assert.equal(sliceRoute.canonicalCacheKey, '/slices/v=20261210-01/acme-bi/ads/summary_cube.parquet');
    assert.equal(sliceRoute.forwardedHeaders['accept-encoding'], 'gzip');
    assert.doesNotThrow(() => assertNoCookieAuthLeakage(sliceRoute.forwardedHeaders));

    const crossVerSlice = evaluateDcdnRoute({
      method: 'GET',
      rawUrl: signedVPrefix.url,
      expectedDataVersion: '20261210-99',
    });
    assert.equal(crossVerSlice.allowed, false);
    assert.equal(crossVerSlice.statusCode, 403);
    assert.equal(crossVerSlice.code, 'EDGE_CROSS_VERSION_REJECTED');

    const postSlice = evaluateDcdnRoute({ method: 'POST', rawUrl: signedVPrefix.url });
    assert.equal(postSlice.allowed, false);
    assert.equal(postSlice.statusCode, 405);
    assert.equal(postSlice.code, 'DCDN_ROUTE_REJECTED');

    const unsignedSlice = evaluateDcdnRoute({
      method: 'GET',
      rawUrl: '/slices/v=20261210-01/acme-bi/ads/summary_cube.parquet',
    });
    assert.equal(unsignedSlice.allowed, false);
    assert.equal(unsignedSlice.statusCode, 403);
    assert.equal(unsignedSlice.code, 'EDGE_SIGNATURE_INVALID');

    const apiRoute = evaluateDcdnRoute({
      method: 'POST',
      rawUrl: '/api/analytics/drilldown',
      headers: { cookie: 'bi_sid=secret', authorization: 'Bearer tok' },
    });
    assert.equal(apiRoute.allowed, true);
    assert.equal(apiRoute.routeClass, 'dynamic_api');
    assert.equal(apiRoute.originPool, 'origin_api');
    assert.equal(apiRoute.responseCacheControl, 'private, no-store');
    assert.equal(apiRoute.forwardedHeaders.cookie, 'bi_sid=secret');
    assert.equal(apiRoute.forwardedHeaders.authorization, 'Bearer tok');

    const shellRoute = evaluateDcdnRoute({ method: 'GET', rawUrl: '/overview' });
    assert.equal(shellRoute.allowed, true);
    assert.equal(shellRoute.routeClass, 'app_shell');
    assert.equal(shellRoute.responseCacheControl, 'no-cache, no-store, must-revalidate');

    const edgeHeaders = buildEdgeSliceResponseHeaders({
      cacheableAtEdge: true,
      hasRequestAuthOrCookie: false,
      isError: false,
      dataVersion: '20261210-01',
      canonicalCacheKey: '/slices/v=20261210-01/acme-bi/ads/summary_cube.parquet',
    });
    assert.equal(edgeHeaders['cache-control'], 'public, max-age=60, s-maxage=86400, immutable');
    assert.equal(edgeHeaders.vary, 'Accept-Encoding');
    assert.equal(edgeHeaders['x-dcdn-cache-policy'], 'edge-immutable');
    assert.doesNotThrow(() => assertNoCookieAuthLeakage(edgeHeaders));

    const privateHeaders = buildEdgeSliceResponseHeaders({
      cacheableAtEdge: true,
      hasRequestAuthOrCookie: true,
      isError: false,
      dataVersion: '20261210-01',
    });
    assert.equal(privateHeaders['cache-control'], 'private, no-store');
    assert.equal(privateHeaders['x-dcdn-cache-policy'], 'bypass-private');

    assert.throws(
      () => assertNoCookieAuthLeakage({ 'cache-control': 'public, max-age=60', 'set-cookie': 'sid=1' }),
      /leakage violation/i,
    );
    assert.ok(findCookieAuthLeakageViolations({ authorization: 'Bearer x' }).length > 0);

    const defaultDcdn = resolveDcdnConfigFromEnv({});
    assert.deepEqual(defaultDcdn, {
      enabled: false,
      edgeSlicePathStyle: 'domain_first',
      enforceActiveVersion: false,
    });
    const enabledDcdn = resolveDcdnConfigFromEnv({
      DCDN_EDGE_CACHE_ENABLED: 'true',
      DCDN_SLICE_PATH_STYLE: 'version_prefix',
      DCDN_ENFORCE_ACTIVE_VERSION: '1',
    });
    assert.deepEqual(enabledDcdn, {
      enabled: true,
      edgeSlicePathStyle: 'version_prefix',
      enforceActiveVersion: true,
    });
    assert.throws(() => resolveDcdnConfigFromEnv({ DCDN_SLICE_PATH_STYLE: 'invalid' }), /DCDN_SLICE_PATH_STYLE/);
    const authCfg = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'mock',
      AUTH_SESSION_SECRET: TEST_SESSION_SECRET,
      DCDN_EDGE_CACHE_ENABLED: 'true',
      DCDN_SLICE_PATH_STYLE: 'version_prefix',
    });
    assert.equal(authCfg.dcdn?.enabled, true);
    assert.equal(authCfg.dcdn?.edgeSlicePathStyle, 'version_prefix');
  });

  test('verifyEdgeSliceRequest, middleware, metrics collector, and infra/dcdn/edge-worker.mjs enforce TTL, epoch, kill-switch, and cross-version rejection', async () => {
    const key = deriveEdgeSigningKey(TEST_SESSION_SECRET, TEST_EDGE_SECRET);
    const collector = new EdgeSignatureMetricsCollector();
    const auditEvents: EdgeSignatureVerificationMetric[] = [];
    const registered = new Set(['ads/summary_cube.parquet', 'dwd/active_rows.parquet']);

    let epoch = 4;
    let killSwitch = false;
    let activeVer: string | undefined = '20261210-01';

    const middleware = createEdgeSignatureMiddleware({
      signingKey: key,
      getSecurityEpoch: () => epoch,
      isKillSwitchActive: () => killSwitch,
      expectedDomainId: DOMAIN_ID,
      getExpectedDataVersion: () => activeVer,
      registeredArtifacts: registered,
      metrics: collector,
      onAudit: (ev) => {
        auditEvents.push(ev);
      },
    });

    const signed = signEdgeSliceUrl({
      domainId: DOMAIN_ID,
      dataVersion: '20261210-01',
      artifactPath: 'ads/summary_cube.parquet',
      securityEpoch: 4,
      permHash: 'ph-worker-1',
      ttlSeconds: 300,
      signingKey: key,
      nowSec: BASE_NOW_SEC,
      pathStyle: 'version_prefix',
    });

    const expectedSig = independentSignHmac(
      key,
      DOMAIN_ID,
      '20261210-01',
      'ads/summary_cube.parquet',
      4,
      BASE_NOW_SEC + 300,
      'ph-worker-1',
    );
    assert.equal(new URL(signed.url, 'http://localhost').searchParams.get('sig'), expectedSig);

    const okGet = await middleware({ method: 'GET', rawUrl: signed.url, nowSec: BASE_NOW_SEC + 5 });
    assert.equal(okGet.ok, true);
    const okHead = await middleware({ method: 'HEAD', rawUrl: signed.url, nowSec: BASE_NOW_SEC + 5 });
    assert.equal(okHead.ok, true);

    const workerEnv = {
      EDGE_SIGNING_KEY: new Uint8Array(key),
      CURRENT_SECURITY_EPOCH: 4,
      KILL_SWITCH_ACTIVE: false,
      ACTIVE_DATA_VERSION: '20261210-01',
      nowSec: BASE_NOW_SEC + 5,
      upstreamFetch: async (_url: string, init: RequestInit) => {
        const hdrs = new Headers(init.headers);
        assert.equal(hdrs.get('cookie'), null);
        assert.equal(hdrs.get('authorization'), null);
        assert.equal(
          hdrs.get('x-dcdn-cache-key'),
          '/slices/v=20261210-01/acme-bi/ads/summary_cube.parquet',
        );
        return new Response('[{"ok":true}]', {
          status: 200,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'set-cookie': 'upstream_leaked=1; Path=/',
          },
        });
      },
    };
    const workerOk = await handleEdgeRequest(
      new Request(`https://edge.local${signed.url}`, { method: 'GET' }),
      workerEnv,
    );
    assert.equal(workerOk.status, 200);
    assert.equal(workerOk.headers.get('cache-control'), 'public, max-age=60, s-maxage=86400, immutable');
    assert.equal(workerOk.headers.get('x-dcdn-cache-policy'), 'edge-immutable');
    assert.equal(
      workerOk.headers.get('x-dcdn-cache-key'),
      '/slices/v=20261210-01/acme-bi/ads/summary_cube.parquet',
    );
    assert.doesNotThrow(() => assertNoCookieAuthLeakage(workerOk.headers));

    const workerCookie = await handleEdgeRequest(
      new Request(`https://edge.local${signed.url}`, {
        method: 'GET',
        headers: { cookie: 'bi_sid=abc' },
      }),
      workerEnv,
    );
    assert.equal(workerCookie.status, 200);
    assert.equal(workerCookie.headers.get('cache-control'), 'private, no-store');
    assert.equal(workerCookie.headers.get('x-dcdn-cache-policy'), 'bypass-private');
    assert.doesNotThrow(() => assertNoCookieAuthLeakage(workerCookie.headers));

    activeVer = '20261210-02';
    const crossMw = await middleware({ method: 'GET', rawUrl: signed.url, nowSec: BASE_NOW_SEC + 5 });
    assert.equal(crossMw.ok, false);
    if (!crossMw.ok) {
      assert.equal(crossMw.code, 'EDGE_CROSS_VERSION_REJECTED');
    }
    const crossWorker = await handleEdgeRequest(
      new Request(`https://edge.local${signed.url}`),
      { ...workerEnv, ACTIVE_DATA_VERSION: '20261210-02' },
    );
    assert.equal(crossWorker.status, 403);
    assert.equal(((await crossWorker.json()) as { code: string }).code, 'EDGE_CROSS_VERSION_REJECTED');
    activeVer = '20261210-01';

    epoch = 5;
    const epochMw = await middleware({ method: 'GET', rawUrl: signed.url, nowSec: BASE_NOW_SEC + 5 });
    assert.equal(epochMw.ok, false);
    if (!epochMw.ok) {
      assert.equal(epochMw.code, 'SESSION_REVOKED');
    }
    const epochWorker = await handleEdgeRequest(
      new Request(`https://edge.local${signed.url}`),
      { ...workerEnv, CURRENT_SECURITY_EPOCH: 5 },
    );
    assert.equal(epochWorker.status, 403);
    assert.equal(((await epochWorker.json()) as { code: string }).code, 'SESSION_REVOKED');
    epoch = 4;

    const expiredMw = await middleware({
      method: 'GET',
      rawUrl: signed.url,
      nowSec: BASE_NOW_SEC + 301,
    });
    assert.equal(expiredMw.ok, false);
    if (!expiredMw.ok) {
      assert.equal(expiredMw.code, 'EDGE_SIGNATURE_EXPIRED');
    }
    const forgedExp901 = BASE_NOW_SEC + 901;
    const forgedSig901 = independentSignHmac(
      key,
      DOMAIN_ID,
      '20261210-01',
      'ads/summary_cube.parquet',
      4,
      forgedExp901,
      'ph-worker-1',
    );
    const excessiveUrl = `/slices/v=20261210-01/${DOMAIN_ID}/ads/summary_cube.parquet?exp=${forgedExp901}&ep=4&ph=ph-worker-1&sig=${forgedSig901}`;
    const excessiveRes = await verifyEdgeSliceRequest({
      method: 'GET',
      rawUrl: excessiveUrl,
      currentSecurityEpoch: 4,
      killSwitchActive: false,
      signingKey: key,
      nowSec: BASE_NOW_SEC,
    });
    assert.equal(excessiveRes.ok, false);
    if (!excessiveRes.ok) {
      assert.equal(excessiveRes.code, 'EDGE_SIGNATURE_EXPIRED');
    }
    const excessiveWorker = await handleEdgeRequest(
      new Request(`https://edge.local${excessiveUrl}`),
      { ...workerEnv, nowSec: BASE_NOW_SEC },
    );
    assert.equal(excessiveWorker.status, 403);
    assert.equal(((await excessiveWorker.json()) as { code: string }).code, 'EDGE_SIGNATURE_EXPIRED');

    killSwitch = true;
    const killedMw = await middleware({ method: 'GET', rawUrl: signed.url, nowSec: BASE_NOW_SEC + 5 });
    assert.equal(killedMw.ok, false);
    if (!killedMw.ok) {
      assert.equal(killedMw.code, 'KILL_SWITCH_ACTIVE');
    }
    const killedWorker = await handleEdgeRequest(
      new Request(`https://edge.local${signed.url}`),
      { ...workerEnv, KILL_SWITCH_ACTIVE: true },
    );
    assert.equal(killedWorker.status, 403);
    assert.equal(((await killedWorker.json()) as { code: string }).code, 'KILL_SWITCH_ACTIVE');

    const snapshot = collector.snapshot();
    assert.equal(snapshot.totalRequests, 6);
    assert.equal(snapshot.allowedRequests, 2);
    assert.equal(snapshot.deniedRequests, 4);
    assert.equal(snapshot.deniedByCode.EDGE_CROSS_VERSION_REJECTED, 1);
    assert.equal(snapshot.deniedByCode.SESSION_REVOKED, 1);
    assert.equal(snapshot.deniedByCode.EDGE_SIGNATURE_EXPIRED, 1);
    assert.equal(snapshot.deniedByCode.KILL_SWITCH_ACTIVE, 1);
    assert.equal(auditEvents.length, 6);

    collector.reset();
    assert.equal(collector.snapshot().totalRequests, 0);
  });

  test('PBT (seed 0xc15d0001, 280 trials): Invariants A & B hold across randomized routes, headers, methods, epochs, TTLs, and cross-version replays', async () => {
    const rng = createSeededRng(0xc15d0001);
    const key = deriveEdgeSigningKey(TEST_SESSION_SECRET, TEST_EDGE_SECRET);
    const activeVersion = '20261210-01';
    const currentEpoch = 7;

    const validPaths = [
      `/slices/v=${activeVersion}/${DOMAIN_ID}/ads/summary_cube.parquet`,
      `/slices/${DOMAIN_ID}/${activeVersion}/ads/summary_cube.parquet`,
    ];
    const traversalPaths = [
      `/slices/v=${activeVersion}/${DOMAIN_ID}/../secret.parquet`,
      `/slices/v=${activeVersion}/${DOMAIN_ID}/%2e%2e/secret.parquet`,
      `/slices/v=${activeVersion}/${DOMAIN_ID}/ads%5c..%5csecret.parquet`,
      `/slices/v=${activeVersion}/${DOMAIN_ID}/ads%00/summary_cube.parquet`,
      `/slices/v=${activeVersion}//${DOMAIN_ID}/ads/summary_cube.parquet`,
      `/slices/${DOMAIN_ID}/v=${activeVersion}/ads/summary_cube.parquet`,
      `/slices/v=${activeVersion}/v=99/ads/summary_cube.parquet`,
      `/slices/v=uninitialized/${DOMAIN_ID}/ads/summary_cube.parquet`,
    ];
    const staticAndShellPaths = ['/assets/bundle-123.js', '/assets/style.css', '/', '/index.html', '/overview'];
    const methods = ['GET', 'HEAD', 'POST', 'PUT', 'DELETE'];

    for (let trial = 0; trial < 280; trial += 1) {
      const cookieHeader = `bi_sid=synth_sess_${trial}; other=val`;
      const authHeader = `Bearer synth_jwt_${trial}`;

      const staticPath = staticAndShellPaths[Math.floor(rng() * staticAndShellPaths.length)]!;
      const routeEval = evaluateDcdnRoute({
        method: 'GET',
        rawUrl: staticPath,
        headers: {
          cookie: cookieHeader,
          authorization: authHeader,
          'proxy-authorization': authHeader,
          'x-session-token': `tok_${trial}`,
          'accept-encoding': 'br, gzip',
        },
      });
      assert.equal(routeEval.allowed, true);
      assertNoCookieAuthLeakage(routeEval.forwardedHeaders);

      const respHeaders = buildEdgeSliceResponseHeaders({
        cacheableAtEdge: rng() > 0.5,
        hasRequestAuthOrCookie: rng() > 0.5,
        isError: rng() > 0.7,
        dataVersion: activeVersion,
        canonicalCacheKey: `/slices/v=${activeVersion}/${DOMAIN_ID}/ads/summary_cube.parquet`,
      });
      assertNoCookieAuthLeakage(respHeaders);

      const scenario = trial % 7;
      const method = scenario === 0 ? methods[2 + (trial % 3)]! : rng() > 0.5 ? 'GET' : 'HEAD';
      let rawUrl: string;
      let trialKillSwitch = false;

      if (scenario === 1) {
        rawUrl = `${traversalPaths[trial % traversalPaths.length]!}?exp=${BASE_NOW_SEC + 120}&ep=${currentEpoch}&ph=ph1&sig=abcd`;
      } else if (scenario === 2) {
        const oldVer = `2026120${(trial % 8) + 1}-00`;
        const sig = independentSignHmac(key, DOMAIN_ID, oldVer, 'ads/summary_cube.parquet', currentEpoch, BASE_NOW_SEC + 120, 'ph1');
        rawUrl = `/slices/v=${oldVer}/${DOMAIN_ID}/ads/summary_cube.parquet?exp=${BASE_NOW_SEC + 120}&ep=${currentEpoch}&ph=ph1&sig=${sig}`;
      } else if (scenario === 3) {
        const badEpoch = currentEpoch - 1;
        const sig = independentSignHmac(key, DOMAIN_ID, activeVersion, 'ads/summary_cube.parquet', badEpoch, BASE_NOW_SEC + 120, 'ph1');
        rawUrl = `${validPaths[trial % 2]!}?exp=${BASE_NOW_SEC + 120}&ep=${badEpoch}&ph=ph1&sig=${sig}`;
      } else if (scenario === 4) {
        const badExp = trial % 2 === 0 ? BASE_NOW_SEC - 1 : BASE_NOW_SEC + 901 + (trial % 500);
        const sig = independentSignHmac(key, DOMAIN_ID, activeVersion, 'ads/summary_cube.parquet', currentEpoch, badExp, 'ph1');
        rawUrl = `${validPaths[trial % 2]!}?exp=${badExp}&ep=${currentEpoch}&ph=ph1&sig=${sig}`;
      } else if (scenario === 5) {
        const sig = independentSignHmac(key, DOMAIN_ID, activeVersion, 'ads/summary_cube.parquet', currentEpoch, BASE_NOW_SEC + 120, 'ph1');
        const tamperedSig = `${sig.slice(0, -1)}${sig.endsWith('A') ? 'B' : 'A'}`;
        rawUrl = `${validPaths[trial % 2]!}?exp=${BASE_NOW_SEC + 120}&ep=${currentEpoch}&ph=ph1&sig=${tamperedSig}`;
      } else {
        trialKillSwitch = scenario === 6;
        const sig = independentSignHmac(key, DOMAIN_ID, activeVersion, 'ads/summary_cube.parquet', currentEpoch, BASE_NOW_SEC + 120, 'ph1');
        rawUrl = `${validPaths[trial % 2]!}?exp=${BASE_NOW_SEC + 120}&ep=${currentEpoch}&ph=ph1&sig=${sig}`;
      }

      const verifyRes = await verifyEdgeSliceRequest({
        method,
        rawUrl,
        currentSecurityEpoch: currentEpoch,
        killSwitchActive: trialKillSwitch,
        signingKey: key,
        expectedDomainId: DOMAIN_ID,
        expectedDataVersion: activeVersion,
        nowSec: BASE_NOW_SEC,
      });
      assert.equal(verifyRes.ok, false, `trial ${trial} (scenario=${scenario}) unexpectedly passed`);

      const workerRes = await handleEdgeRequest(
        new Request(`https://edge.local${rawUrl}`, {
          method,
          headers: { cookie: cookieHeader, authorization: authHeader },
        }),
        {
          EDGE_SIGNING_KEY: new Uint8Array(key),
          CURRENT_SECURITY_EPOCH: currentEpoch,
          KILL_SWITCH_ACTIVE: trialKillSwitch,
          ACTIVE_DATA_VERSION: activeVersion,
          nowSec: BASE_NOW_SEC,
        },
      );
      assert.ok(workerRes.status >= 400, `worker trial ${trial} returned ${workerRes.status}`);
      assertNoCookieAuthLeakage(workerRes.headers);
      assert.equal((workerRes.headers.get('cache-control') ?? '').includes('public'), false);
    }
  });

  test('createPlatformServer serves /slices/v=<version>/* GET & HEAD with DCDN headers, enforces active version & private bypass, and exposes /api/admin/dcdn/status', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi15-dcdn-server-'));
    const storage = new InMemoryObjectStorageAdapter();
    const controlPlane = new InMemoryControlPlaneStore();
    const metrics = new EdgeSignatureMetricsCollector();
    const authConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'mock',
      AUTH_SESSION_SECRET: TEST_SESSION_SECRET,
      AUTH_EDGE_SIGNING_SECRET: TEST_EDGE_SECRET,
      EDGE_SIGNATURE_TTL_SECONDS: '300',
    });

    const summaryBytes = Buffer.from(
      JSON.stringify([{ biz_month: '2026-12', attribution_dept: 'DEPT_A', amount: 100, is_synthetic: true }]),
      'utf8',
    );
    const dailyBytes = Buffer.from(
      JSON.stringify([{ biz_month: '2026-12', attribution_dept: 'DEPT_A', amount: 25, is_synthetic: true }]),
      'utf8',
    );
    const detailBytes = Buffer.from(
      JSON.stringify([{ biz_date: '2026-12-10', attribution_dept: 'DEPT_A', is_synthetic: true }]),
      'utf8',
    );

    const activeVersion = '20261210-01';
    const staleVersion = '20261209-01';

    for (const ver of [activeVersion, staleVersion]) {
      await storage.putObject(`${DOMAIN_ID}/lake/v=${ver}/ads/summary_cube.json`, summaryBytes, {
        contentType: 'application/json; charset=utf-8',
      });
      await storage.putObject(`${DOMAIN_ID}/lake/v=${ver}/ads/daily_cube.json`, dailyBytes, {
        contentType: 'application/json; charset=utf-8',
      });
      await storage.putObject(`${DOMAIN_ID}/lake/v=${ver}/dwd/active_rows.json`, detailBytes, {
        contentType: 'application/json; charset=utf-8',
      });
      const manifestDoc = {
        domainId: DOMAIN_ID,
        dataVersion: ver,
        generatedAt: '2026-12-10T19:00:00.000Z',
        isSynthetic: true,
        sourceMode: 'local-synthetic',
        artifacts: [
          {
            name: 'summary_cube',
            path: 'ads/summary_cube.json',
            rowCount: 1,
            byteSize: summaryBytes.length,
            sha256: sha256Hex(summaryBytes),
            format: 'json',
          },
          {
            name: 'daily_cube',
            path: 'ads/daily_cube.json',
            rowCount: 1,
            byteSize: dailyBytes.length,
            sha256: sha256Hex(dailyBytes),
            format: 'json',
          },
          {
            name: 'row_detail',
            path: 'dwd/active_rows.json',
            rowCount: 1,
            byteSize: detailBytes.length,
            sha256: sha256Hex(detailBytes),
            format: 'json',
          },
        ],
      };
      const manifestBytes = Buffer.from(JSON.stringify(manifestDoc), 'utf8');
      const manifestSha256 = sha256Hex(manifestBytes);
      await storage.putObject(`${DOMAIN_ID}/lake/v=${ver}/release-manifest.json`, manifestBytes, {
        contentType: 'application/json; charset=utf-8',
      });
      await controlPlane.registerLakeReleaseVersion({
        domainId: DOMAIN_ID,
        dataVersion: ver,
        manifestPath: `lake/v=${ver}/release-manifest.json`,
        manifestSha256,
        artifactCount: 3,
        totalByteSize: summaryBytes.length + dailyBytes.length + detailBytes.length,
        storageBackend: storage.backendName,
        storageBucket: storage.bucketName,
        storagePrefix: storage.keyPrefix,
        isSynthetic: true,
        sourceMode: 'local-synthetic',
        manifestJson: manifestDoc,
        publishedBy: 'cbi15-test',
        publishedAt: '2026-12-10T19:00:00.000Z',
        verifiedAt: '2026-12-10T19:00:00.000Z',
      });
    }

    const activeManifestSha256 = sha256Hex(
      await storage.getObject(`${DOMAIN_ID}/lake/v=${activeVersion}/release-manifest.json`),
    );
    await controlPlane.promoteReleasePointer({
      domainId: DOMAIN_ID,
      targetVersion: activeVersion,
      manifestPath: `lake/v=${activeVersion}/release-manifest.json`,
      manifestSha256: activeManifestSha256,
      storageBackend: storage.backendName,
      storageBucket: storage.bucketName,
      storagePrefix: storage.keyPrefix,
      isSynthetic: true,
      sourceMode: 'local-synthetic',
      switchedBy: 'cbi15-test',
      reason: 'publish',
    });

    const server = createPlatformServer({
      domainExtension: TEST_DOMAIN_EXTENSION,
      lakeRoot,
      objectStorage: storage,
      controlPlane: { store: controlPlane },
      auth: { config: authConfig },
      dcdn: {
        enabled: true,
        edgeSlicePathStyle: 'version_prefix',
        enforceActiveVersion: true,
        metrics,
      },
    });

    await new Promise<void>((resolveReady) => server.listen(0, '127.0.0.1', () => resolveReady()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    const loginViaMock = async (
      persona: string,
    ): Promise<{ readonly accessToken: string; readonly cookie: string }> => {
      const loginRes = await fetch(
        `${baseUrl}/api/auth/mock/login?persona=${encodeURIComponent(persona)}&returnTo=/overview`,
        { redirect: 'manual' },
      );
      const cookies: string[] = [];
      const collectCookies = (res: Response): void => {
        const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
        for (const entry of raw) {
          const pair = entry.split(';')[0];
          if (pair) cookies.push(pair);
        }
      };
      collectCookies(loginRes);
      const cbLoc = loginRes.headers.get('location')!;
      const cbUrl = cbLoc.startsWith('http') ? cbLoc : `${baseUrl}${cbLoc}`;
      const cbRes = await fetch(cbUrl, {
        redirect: 'manual',
        headers: { cookie: cookies.join('; ') },
      });
      collectCookies(cbRes);
      const cookie = cookies.join('; ');
      const refreshRes = await fetch(`${baseUrl}/api/auth/refresh`, {
        method: 'POST',
        headers: { cookie, origin: baseUrl },
      });
      assert.equal(refreshRes.status, 200);
      const payload = (await refreshRes.json()) as { accessToken: string };
      return { accessToken: payload.accessToken, cookie };
    };

    try {
      const adminSession = await loginViaMock('synth-admin');
      const adminAuth = { accessToken: adminSession.accessToken };
      const adminCookie = adminSession.cookie;

      const analystSession = await loginViaMock('synth-analyst');
      const analystCookie = analystSession.cookie;

      const manifestRes = await fetch(`${baseUrl}/api/datasets/manifest`, {
        headers: { authorization: `Bearer ${adminAuth.accessToken}` },
      });
      assert.equal(manifestRes.status, 200);
      const manifestBody = (await manifestRes.json()) as DatasetManifestResponse;
      const summaryItem = manifestBody.slices.find((s) => s.name === 'summary_cube');
      const dailyItem = manifestBody.slices.find((s) => s.name === 'daily_cube');
      const detailItem = manifestBody.slices.find((s) => s.name === 'row_detail');
      assert.ok(summaryItem && dailyItem && detailItem);
      assert.equal(summaryItem.warmupTier, 1);
      assert.equal(summaryItem.edgeCacheable, true);
      assert.equal(dailyItem.warmupTier, 2);
      assert.equal(dailyItem.edgeCacheable, false);
      assert.equal(detailItem.warmupTier, 3);
      assert.equal(detailItem.edgeCacheable, false);
      assert.ok(summaryItem.url.startsWith(`/slices/v=${activeVersion}/${DOMAIN_ID}/ads/summary_cube.json?`));

      const getEdgeRes = await fetch(`${baseUrl}${summaryItem.url}`);
      assert.equal(getEdgeRes.status, 200);
      assert.equal(getEdgeRes.headers.get('cache-control'), 'public, max-age=60, s-maxage=86400, immutable');
      assert.equal(getEdgeRes.headers.get('vary'), 'Accept-Encoding');
      assert.equal(getEdgeRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(getEdgeRes.headers.get('x-dcdn-route-class'), 'signed_slice');
      assert.equal(getEdgeRes.headers.get('x-dcdn-cache-policy'), 'edge-immutable');
      assert.equal(
        getEdgeRes.headers.get('x-dcdn-cache-key'),
        `/slices/v=${activeVersion}/${DOMAIN_ID}/ads/summary_cube.json`,
      );
      assert.equal(getEdgeRes.headers.get('x-dcdn-data-version'), activeVersion);
      assert.doesNotThrow(() => assertNoCookieAuthLeakage(getEdgeRes.headers));
      assert.deepEqual(await getEdgeRes.json(), JSON.parse(summaryBytes.toString('utf8')));

      const headEdgeRes = await fetch(`${baseUrl}${summaryItem.url}`, { method: 'HEAD' });
      assert.equal(headEdgeRes.status, 200);
      assert.equal(headEdgeRes.headers.get('cache-control'), 'public, max-age=60, s-maxage=86400, immutable');
      assert.equal(headEdgeRes.headers.get('content-length'), String(summaryBytes.length));
      assert.equal(await headEdgeRes.text(), '');

      const getWithCookieRes = await fetch(`${baseUrl}${summaryItem.url}`, {
        headers: { cookie: adminCookie },
      });
      assert.equal(getWithCookieRes.status, 200);
      assert.equal(getWithCookieRes.headers.get('cache-control'), 'private, no-store');
      assert.equal(getWithCookieRes.headers.get('x-dcdn-cache-policy'), 'bypass-private');
      assert.doesNotThrow(() => assertNoCookieAuthLeakage(getWithCookieRes.headers));

      const getNonCacheableRes = await fetch(`${baseUrl}${dailyItem.url}`);
      assert.equal(getNonCacheableRes.status, 200);
      assert.equal(getNonCacheableRes.headers.get('cache-control'), 'private, no-store');
      assert.equal(getNonCacheableRes.headers.get('x-dcdn-cache-policy'), 'bypass-private');

      const staleSigned = signEdgeSliceUrl({
        domainId: DOMAIN_ID,
        dataVersion: staleVersion,
        artifactPath: 'ads/summary_cube.json',
        securityEpoch: 1,
        permHash: manifestBody.permHash,
        ttlSeconds: 300,
        signingKey: authConfig.edgeSigningSecret,
        pathStyle: 'version_prefix',
      });
      const crossVerRes = await fetch(`${baseUrl}${staleSigned.url}`);
      assert.equal(crossVerRes.status, 403);
      assert.equal(crossVerRes.headers.get('cache-control'), 'private, no-store');
      assert.equal(((await crossVerRes.json()) as { code: string }).code, 'EDGE_CROSS_VERSION_REJECTED');

      const unauthStatus = await fetch(`${baseUrl}/api/admin/dcdn/status`);
      assert.equal(unauthStatus.status, 401);
      const nonAdminStatus = await fetch(`${baseUrl}/api/admin/dcdn/status`, {
        headers: { cookie: analystCookie },
      });
      assert.equal(nonAdminStatus.status, 403);

      const adminStatus = await fetch(`${baseUrl}/api/admin/dcdn/status`, {
        headers: { authorization: `Bearer ${adminAuth.accessToken}` },
      });
      assert.equal(adminStatus.status, 200);
      const statusJson = (await adminStatus.json()) as {
        ok: boolean;
        dcdn: { enabled: boolean; edgeSlicePathStyle: string; enforceActiveVersion: boolean };
        policy: { schemaVersion: number; signatureMaxTtlSeconds: number; ruleCount: number };
        metrics: { totalRequests: number; allowedRequests: number; deniedRequests: number; deniedByCode: Record<string, number> };
      };
      assert.equal(statusJson.ok, true);
      assert.equal(statusJson.dcdn.enabled, true);
      assert.equal(statusJson.dcdn.edgeSlicePathStyle, 'version_prefix');
      assert.equal(statusJson.dcdn.enforceActiveVersion, true);
      assert.equal(statusJson.policy.schemaVersion, 1);
      assert.equal(statusJson.policy.signatureMaxTtlSeconds, 900);
      assert.equal(statusJson.policy.ruleCount, 4);
      assert.equal(statusJson.metrics.allowedRequests, 4);
      assert.equal(statusJson.metrics.deniedRequests, 1);
      assert.equal(statusJson.metrics.deniedByCode.EDGE_CROSS_VERSION_REJECTED, 1);

      const getWithCookie2Res = await fetch(`${baseUrl}${summaryItem.url}`, {
        headers: { cookie2: '$Version="1"' },
      });
      assert.equal(getWithCookie2Res.status, 200);
      assert.equal(getWithCookie2Res.headers.get('cache-control'), 'private, no-store');
      assert.equal(getWithCookie2Res.headers.get('x-dcdn-cache-policy'), 'bypass-private');
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('CR regressions: absolute-URL dot-segment rejection and fail-closed uninitialized enforceActiveVersion', async () => {
    const key = deriveEdgeSigningKey(TEST_SESSION_SECRET, TEST_EDGE_SECRET);
    const nowSec = 1_800_000_000;
    const validSigned = signEdgeSliceUrl({
      domainId: DOMAIN_ID,
      dataVersion: '2026-12-10-01',
      artifactPath: 'ads/summary_cube.json',
      securityEpoch: 1,
      permHash: 'ph-cr',
      ttlSeconds: 120,
      signingKey: key,
      nowSec,
      pathStyle: 'version_prefix',
    });
    const query = validSigned.url.slice(validSigned.url.indexOf('?'));
    const absTraversalUrl = `https://edge.example.com/slices/v=2026-12-10-01/${DOMAIN_ID}/ads/../ads/summary_cube.json${query}`;

    const routeRes = evaluateDcdnRoute({
      method: 'GET',
      rawUrl: absTraversalUrl,
      expectedDataVersion: '2026-12-10-01',
    });
    assert.equal(routeRes.allowed, false);
    assert.equal(routeRes.statusCode, 403);

    const verifyRes = await verifyEdgeSliceRequest({
      method: 'GET',
      rawUrl: absTraversalUrl,
      currentSecurityEpoch: 1,
      killSwitchActive: false,
      signingKey: key,
      expectedDomainId: DOMAIN_ID,
      expectedDataVersion: '2026-12-10-01',
      nowSec: nowSec + 5,
    });
    assert.equal(verifyRes.ok, false);
    if (!verifyRes.ok) {
      assert.equal(verifyRes.statusCode, 403);
      assert.equal(verifyRes.code, 'FORBIDDEN');
    }

    const emptyLakeRoot = mkdtempSync(join(tmpdir(), 'local-bi-cbi15-empty-'));
    const emptyStorage = new InMemoryObjectStorageAdapter();
    const emptyCp = new InMemoryControlPlaneStore();
    const authConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'mock',
      AUTH_SESSION_SECRET: TEST_SESSION_SECRET,
      AUTH_EDGE_SIGNING_SECRET: TEST_EDGE_SECRET,
    });
    const server = createPlatformServer({
      domainExtension: TEST_DOMAIN_EXTENSION,
      lakeRoot: emptyLakeRoot,
      objectStorage: emptyStorage,
      controlPlane: { store: emptyCp },
      auth: { config: authConfig },
      dcdn: {
        enabled: true,
        edgeSlicePathStyle: 'version_prefix',
        enforceActiveVersion: true,
      },
    });
    await new Promise<void>((resolveReady) => server.listen(0, '127.0.0.1', () => resolveReady()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    try {
      const freshSigned = signEdgeSliceUrl({
        domainId: DOMAIN_ID,
        dataVersion: '2026-12-10-01',
        artifactPath: 'ads/summary_cube.json',
        securityEpoch: 1,
        permHash: 'ph-cr',
        ttlSeconds: 120,
        signingKey: authConfig.edgeSigningSecret,
        pathStyle: 'version_prefix',
      });
      const res = await fetch(`http://127.0.0.1:${port}${freshSigned.url}`);
      assert.equal(res.status, 403);
      assert.equal(((await res.json()) as { code: string }).code, 'EDGE_CROSS_VERSION_REJECTED');
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      rmSync(emptyLakeRoot, { recursive: true, force: true });
    }
  });

  test('infra/dcdn/edge-worker.mjs enforces SEA/MEA/HMT POP routing, immutable Parquet CDN-Cache-Control, monthly partitions, and strict /api/auth + /mcp fail-closed bypass', async () => {
    const key = deriveEdgeSigningKey(TEST_SESSION_SECRET, TEST_EDGE_SECRET);

    // 1. SEA / MEA / HMT / CN / GLOBAL regional POP routing
    assert.deepEqual(resolveRegionalPopRoute({ 'x-edge-region': 'sea-sg' }), {
      regionGroup: 'SEA',
      popCode: 'sea-sg',
      originShield: 'hmt-hkg',
      popTier: 'primary',
    });
    assert.deepEqual(resolveRegionalPopRoute({ 'cf-ipcountry': 'MY' }), {
      regionGroup: 'SEA',
      popCode: 'sea-kul',
      originShield: 'hmt-hkg',
      popTier: 'edge',
    });
    assert.deepEqual(resolveRegionalPopRoute({ 'x-byteplus-geo-country': 'AE' }), {
      regionGroup: 'MEA',
      popCode: 'mea-dxb',
      originShield: 'sea-sg',
      popTier: 'primary',
    });
    assert.deepEqual(resolveRegionalPopRoute({ 'x-volc-geo-country': 'BH' }), {
      regionGroup: 'MEA',
      popCode: 'mea-bah',
      originShield: 'sea-sg',
      popTier: 'edge',
    });
    assert.deepEqual(resolveRegionalPopRoute({ 'x-edge-region': 'mea-fra' }), {
      regionGroup: 'MEA',
      popCode: 'mea-fra',
      originShield: 'sea-sg',
      popTier: 'relay',
    });
    assert.deepEqual(resolveRegionalPopRoute({ 'cf-ipcountry': 'HK' }), {
      regionGroup: 'HMT',
      popCode: 'hmt-hkg',
      originShield: 'hmt-hkg',
      popTier: 'primary',
    });
    assert.deepEqual(resolveRegionalPopRoute({ 'x-geo-country': 'TW' }), {
      regionGroup: 'HMT',
      popCode: 'hmt-tpe',
      originShield: 'hmt-hkg',
      popTier: 'edge',
    });
    assert.deepEqual(resolveRegionalPopRoute({ 'x-geo-country': 'CN' }), {
      regionGroup: 'CN',
      popCode: 'cn-bj',
      originShield: 'cn-bj',
      popTier: 'origin',
    });

    // 2. Verified cookie-less immutable Parquet slice emits RFC 9213 CDN-Cache-Control: 1y + regional headers
    const signedParquet = signEdgeSliceUrl({
      domainId: DOMAIN_ID,
      dataVersion: '20261228-01',
      artifactPath: 'partitions/dwd/month=2026-12.parquet',
      securityEpoch: 2,
      permHash: 'edge-warmup',
      ttlSeconds: 300,
      signingKey: key,
      nowSec: BASE_NOW_SEC,
      pathStyle: 'version_prefix',
    });
    const parquetRes = await handleEdgeRequest(
      new Request(`https://edge.local${signedParquet.url}`, {
        method: 'GET',
        headers: { 'x-edge-region': 'sea-sg' },
      }),
      {
        EDGE_SIGNING_KEY: new Uint8Array(key),
        CURRENT_SECURITY_EPOCH: 2,
        ACTIVE_DATA_VERSION: '20261228-01',
        nowSec: BASE_NOW_SEC + 5,
        upstreamFetch: async () =>
          new Response('PAR1', {
            status: 200,
            headers: { 'content-type': 'application/octet-stream' },
          }),
      },
    );
    assert.equal(parquetRes.status, 200);
    assert.equal(parquetRes.headers.get('cache-control'), 'public, max-age=60, s-maxage=86400, immutable');
    assert.equal(parquetRes.headers.get('cdn-cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(parquetRes.headers.get('x-dcdn-cache-policy'), 'edge-immutable');
    assert.equal(parquetRes.headers.get('x-dcdn-region-group'), 'SEA');
    assert.equal(parquetRes.headers.get('x-dcdn-pop'), 'sea-sg');
    assert.equal(parquetRes.headers.get('x-dcdn-origin-shield'), 'hmt-hkg');
    assert.equal(
      parquetRes.headers.get('x-dcdn-cache-key'),
      '/slices/v=20261228-01/acme-bi/partitions/dwd/month=2026-12.parquet',
    );

    // 3. Strict fail-closed no-store bypass for /api/auth/*, /api/permissions/*, /api/admin/*, /mcp, /agent-guide/*
    //    even if an upstream misconfigures Cache-Control: public!
    for (const bypassPath of [
      '/api/auth/session',
      '/api/auth/feishu/callback',
      '/api/permissions/effective',
      '/api/admin/dcdn/status',
      '/mcp',
      '/agent-guide/schema.json',
    ]) {
      let seenCookie: string | null = null;
      let seenAuth: string | null = null;
      const res = await handleEdgeRequest(
        new Request(`https://edge.local${bypassPath}`, {
          method: 'GET',
          headers: {
            cookie: '__Host-bi_sid=synth-session',
            authorization: 'Bearer synth-token',
            'cf-ipcountry': 'AE',
          },
        }),
        {
          upstreamFetch: async (_url: string, init: RequestInit) => {
            const h = new Headers(init.headers);
            seenCookie = h.get('cookie');
            seenAuth = h.get('authorization');
            return new Response('{"ok":true}', {
              status: 200,
              headers: {
                'content-type': 'application/json',
                'cache-control': 'public, max-age=3600',
              },
            });
          },
        },
      );
      assert.equal(res.status, 200, `expected 200 for ${bypassPath}`);
      assert.equal(seenCookie, '__Host-bi_sid=synth-session', `cookie must be preserved for ${bypassPath}`);
      assert.equal(seenAuth, 'Bearer synth-token', `authorization must be preserved for ${bypassPath}`);
      assert.equal(res.headers.get('x-dcdn-route-class'), 'dynamic_api', `dynamic_api expected for ${bypassPath}`);
      assert.equal(res.headers.get('cache-control'), 'private, no-store', `no-store expected for ${bypassPath}`);
      assert.equal(res.headers.get('cdn-cache-control'), 'no-store', `cdn no-store expected for ${bypassPath}`);
      assert.equal(res.headers.get('x-dcdn-cache-policy'), 'bypass-private');
      assert.equal(res.headers.get('x-dcdn-region-group'), 'MEA');
    }

    // 4. HMAC hardening: reject encoded slash (%2f) & oversized permHash fail-closed with no-store
    const encodedSlashRes = await handleEdgeRequest(
      new Request(
        `https://edge.local/slices/v=20261228-01/${DOMAIN_ID}/ads%2fsummary_cube.parquet?exp=${BASE_NOW_SEC + 60}&ep=2&ph=p&sig=abc`,
      ),
      { EDGE_SIGNING_KEY: new Uint8Array(key), CURRENT_SECURITY_EPOCH: 2, nowSec: BASE_NOW_SEC },
    );
    assert.equal(encodedSlashRes.status, 403);
    assert.equal(encodedSlashRes.headers.get('cdn-cache-control'), 'no-store');

    const longPh = 'p'.repeat(300);
    const longPhSig = independentSignHmac(
      key,
      DOMAIN_ID,
      '20261228-01',
      'ads/summary_cube.parquet',
      2,
      BASE_NOW_SEC + 60,
      longPh,
    );
    const longPhRes = await handleEdgeRequest(
      new Request(
        `https://edge.local/slices/v=20261228-01/${DOMAIN_ID}/ads/summary_cube.parquet?exp=${BASE_NOW_SEC + 60}&ep=2&ph=${longPh}&sig=${longPhSig}`,
      ),
      { EDGE_SIGNING_KEY: new Uint8Array(key), CURRENT_SECURITY_EPOCH: 2, nowSec: BASE_NOW_SEC },
    );
    assert.equal(longPhRes.status, 403);
    assert.equal(((await longPhRes.json()) as { code: string }).code, 'EDGE_SIGNATURE_INVALID');

    // 5. Adversarial regression tests (CR Round 1):
    // 5a. Crafted X-Edge-Region values never crash worker or reflect arbitrary untrusted input; TH/SA/MO primary popTier & GLOBAL fallback
    assert.deepEqual(resolveRegionalPopRoute({ 'x-edge-region': 'sea-测试' }), {
      regionGroup: 'SEA',
      popCode: 'sea-sg',
      originShield: 'hmt-hkg',
      popTier: 'primary',
    });
    assert.deepEqual(resolveRegionalPopRoute({ 'x-edge-region': 'sea-' }), {
      regionGroup: 'SEA',
      popCode: 'sea-sg',
      originShield: 'hmt-hkg',
      popTier: 'primary',
    });
    assert.deepEqual(resolveRegionalPopRoute({ 'x-edge-region': `mea-${'a'.repeat(500)}` }), {
      regionGroup: 'MEA',
      popCode: 'mea-dxb',
      originShield: 'sea-sg',
      popTier: 'primary',
    });
    assert.deepEqual(resolveRegionalPopRoute({ 'x-edge-region': 'hmt-hkg\r\nX-Injected: 1' }), {
      regionGroup: 'GLOBAL',
      popCode: 'hmt-hkg',
      originShield: 'hmt-hkg',
      popTier: 'relay',
    });
    assert.equal(resolveRegionalPopRoute({ 'cf-ipcountry': 'TH' }).popTier, 'primary');
    assert.equal(resolveRegionalPopRoute({ 'cf-ipcountry': 'SA' }).popTier, 'primary');
    assert.equal(resolveRegionalPopRoute({ 'cf-ipcountry': 'MO' }).popTier, 'primary');
    assert.deepEqual(resolveRegionalPopRoute({ 'cf-ipcountry': 'US' }), {
      regionGroup: 'GLOBAL',
      popCode: 'hmt-hkg',
      originShield: 'hmt-hkg',
      popTier: 'relay',
    });

    // Non-ASCII X-Edge-Region on live request must not throw ByteString TypeError
    const craftedRegionRes = await handleEdgeRequest(
      {
        method: 'GET',
        url: 'https://edge.local/healthz',
        headers: { 'x-edge-region': 'sea-测试' },
      },
      {
        upstreamFetch: async () =>
          new Response('{"ok":true}', {
            status: 200,
            headers: { 'cache-control': 'public, max-age=3600' },
          }),
      },
    );
    assert.equal(craftedRegionRes.status, 200);
    assert.equal(craftedRegionRes.headers.get('x-dcdn-pop'), 'sea-sg');
    assert.equal(craftedRegionRes.headers.get('cache-control'), 'private, no-store');
    assert.equal(craftedRegionRes.headers.get('cdn-cache-control'), 'no-store');

    // Bare /agent-guide and /readyz also force dynamic_api private, no-store bypass
    for (const exactBypassPath of ['/agent-guide', '/readyz']) {
      const bypassRes = await handleEdgeRequest(new Request(`https://edge.local${exactBypassPath}`), {
        upstreamFetch: async () =>
          new Response('{"ok":true}', {
            status: 200,
            headers: { 'cache-control': 'public, max-age=600' },
          }),
      });
      assert.equal(bypassRes.status, 200);
      assert.equal(bypassRes.headers.get('x-dcdn-route-class'), 'dynamic_api');
      assert.equal(bypassRes.headers.get('cache-control'), 'private, no-store');
      assert.equal(bypassRes.headers.get('cdn-cache-control'), 'no-store');
    }

    // 5b. Authenticated Cookie/Authorization on signed .parquet slice MUST force private, no-store + CDN-Cache-Control: no-store
    const authParquetRes = await handleEdgeRequest(
      new Request(`https://edge.local${signedParquet.url}`, {
        method: 'GET',
        headers: { cookie: '__Host-bi_sid=secret', authorization: 'Bearer tok' },
      }),
      {
        EDGE_SIGNING_KEY: new Uint8Array(key),
        CURRENT_SECURITY_EPOCH: 2,
        ACTIVE_DATA_VERSION: '20261228-01',
        nowSec: BASE_NOW_SEC + 5,
        upstreamFetch: async () =>
          new Response('PAR1', {
            status: 200,
            headers: { 'cdn-cache-control': 'public, max-age=31536000, immutable' },
          }),
      },
    );
    assert.equal(authParquetRes.status, 200);
    assert.equal(authParquetRes.headers.get('cache-control'), 'private, no-store');
    assert.equal(authParquetRes.headers.get('cdn-cache-control'), 'no-store');
    assert.equal(authParquetRes.headers.get('x-dcdn-cache-policy'), 'bypass-private');

    // 5c. Non-.parquet signed slice (.json) MUST NOT leak upstream 1y CDN-Cache-Control
    const signedJson = signEdgeSliceUrl({
      domainId: DOMAIN_ID,
      dataVersion: '20261228-01',
      artifactPath: 'ads/summary_cube.json',
      securityEpoch: 2,
      permHash: 'edge-warmup',
      ttlSeconds: 300,
      signingKey: key,
      nowSec: BASE_NOW_SEC,
      pathStyle: 'version_prefix',
    });
    const jsonSliceRes = await handleEdgeRequest(
      new Request(`https://edge.local${signedJson.url}`, { method: 'GET' }),
      {
        EDGE_SIGNING_KEY: new Uint8Array(key),
        CURRENT_SECURITY_EPOCH: 2,
        ACTIVE_DATA_VERSION: '20261228-01',
        nowSec: BASE_NOW_SEC + 5,
        upstreamFetch: async () =>
          new Response('[]', {
            status: 200,
            headers: { 'cdn-cache-control': 'public, max-age=31536000, immutable' },
          }),
      },
    );
    assert.equal(jsonSliceRes.status, 200);
    assert.equal(jsonSliceRes.headers.get('x-dcdn-cache-policy'), 'edge-immutable');
    assert.equal(jsonSliceRes.headers.get('cdn-cache-control'), null);

    // 5d. Monthly partition __null__ accepted; invalid month=2026-13 & non-partitions leaf rejected
    const signedNullPartition = signEdgeSliceUrl({
      domainId: DOMAIN_ID,
      dataVersion: '20261228-01',
      artifactPath: 'partitions/dwd/month=__null__.parquet',
      securityEpoch: 2,
      permHash: 'edge-warmup',
      ttlSeconds: 300,
      signingKey: key,
      nowSec: BASE_NOW_SEC,
      pathStyle: 'version_prefix',
    });
    const nullPartRes = await handleEdgeRequest(
      new Request(`https://edge.local${signedNullPartition.url}`),
      { EDGE_SIGNING_KEY: new Uint8Array(key), CURRENT_SECURITY_EPOCH: 2, nowSec: BASE_NOW_SEC + 5 },
    );
    assert.equal(nullPartRes.status, 200);
    assert.equal(nullPartRes.headers.get('cdn-cache-control'), 'public, max-age=31536000, immutable');

    for (const badPart of [
      `/slices/v=20261228-01/${DOMAIN_ID}/partitions/dwd/month=2026-13.parquet?exp=${BASE_NOW_SEC + 60}&ep=2&ph=p&sig=${'A'.repeat(43)}`,
      `/slices/v=20261228-01/${DOMAIN_ID}/ads/month=2026-12.parquet?exp=${BASE_NOW_SEC + 60}&ep=2&ph=p&sig=${'A'.repeat(43)}`,
    ]) {
      const badPartRes = await handleEdgeRequest(new Request(`https://edge.local${badPart}`), {
        EDGE_SIGNING_KEY: new Uint8Array(key),
        CURRENT_SECURITY_EPOCH: 2,
        nowSec: BASE_NOW_SEC,
      });
      assert.equal(badPartRes.status, 403, `expected 403 for ${badPart}`);
    }

    // 5e. exp/ep above Number.MAX_SAFE_INTEGER and oversized sig rejected before HMAC
    const unsafeIntRes = await handleEdgeRequest(
      new Request(
        `https://edge.local/slices/v=20261228-01/${DOMAIN_ID}/ads/summary_cube.parquet?exp=9007199254740993&ep=2&ph=p&sig=${'A'.repeat(43)}`,
      ),
      { EDGE_SIGNING_KEY: new Uint8Array(key), CURRENT_SECURITY_EPOCH: 2, nowSec: BASE_NOW_SEC },
    );
    assert.equal(unsafeIntRes.status, 403);
    assert.equal(((await unsafeIntRes.json()) as { code: string }).code, 'EDGE_SIGNATURE_INVALID');

    const oversizedSigRes = await handleEdgeRequest(
      new Request(
        `https://edge.local/slices/v=20261228-01/${DOMAIN_ID}/ads/summary_cube.parquet?exp=${BASE_NOW_SEC + 60}&ep=2&ph=p&sig=${'A'.repeat(2048)}`,
      ),
      { EDGE_SIGNING_KEY: new Uint8Array(key), CURRENT_SECURITY_EPOCH: 2, nowSec: BASE_NOW_SEC },
    );
    assert.equal(oversizedSigRes.status, 403);
    assert.equal(((await oversizedSigRes.json()) as { code: string }).code, 'EDGE_SIGNATURE_INVALID');

    // 6. CR Round 2 regressions:
    // 6a. Route-classification & cache-poisoning bypass via traversal / encoded traversal / double-slash MUST fail closed with 403 no-store
    for (const bypassAttackUrl of [
      'https://edge.local/assets/../api/auth/session',
      'https://edge.local/assets/%2e%2e/readyz',
      'https://edge.local/assets/..%2fagent-guide',
      'https://edge.local//api/auth/session',
      'https://edge.local/slices/../api/auth/session',
    ]) {
      const attackRes = await handleEdgeRequest(
        { method: 'GET', url: bypassAttackUrl },
        {
          upstreamFetch: async () =>
            new Response('{"secret":true}', {
              status: 200,
              headers: { 'cache-control': 'public, max-age=3600' },
            }),
        },
      );
      assert.equal(attackRes.status, 403, `expected 403 for ${bypassAttackUrl}`);
      assert.equal(attackRes.headers.get('cache-control'), 'private, no-store');
      assert.equal(attackRes.headers.get('cdn-cache-control'), 'no-store');
      assert.equal(attackRes.headers.get('x-dcdn-cache-policy'), 'bypass-private');
    }

    // 6b. Unknown POP suffix is strictly clamped to canonical defaultPop (no spoofing / cardinality explosion)
    assert.deepEqual(resolveRegionalPopRoute({ 'x-edge-region': 'sea-a1b2c3d4' }), {
      regionGroup: 'SEA',
      popCode: 'sea-sg',
      originShield: 'hmt-hkg',
      popTier: 'primary',
    });

    // 6c. Incoming X-DCDN-Cache-Key is stripped on dynamic_api/app_shell, and relative #fragment is stripped cleanly
    let seenInjectedCacheKey: string | null = 'unset';
    const relFragRes = await handleEdgeRequest(
      {
        method: 'GET',
        url: '/healthz#frag',
        headers: { 'x-dcdn-cache-key': '/spoofed/key' },
      },
      {
        upstreamFetch: async (_u: string, init: RequestInit) => {
          seenInjectedCacheKey = new Headers(init.headers).get('x-dcdn-cache-key');
          return new Response('{"ok":true}', { status: 200 });
        },
      },
    );
    assert.equal(relFragRes.status, 200);
    assert.equal(relFragRes.headers.get('x-dcdn-route-class'), 'dynamic_api');
    assert.equal(seenInjectedCacheKey, null);
  });
});
