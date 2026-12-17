import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, test } from 'node:test';
import {
  extractExternalIdentities,
  isValidAuthProviderId,
  normalizeAuthProviderId,
  normalizeExternalIdentities,
  type ApiDomainExtension,
  type AuthProviderId,
  type AuthUserIdentity,
  type OrgDirectoryUserRecord,
} from '@local-bi/contracts';
import {
  buildUserIdAliases,
  buildUserOrgGraph,
  ControlPlaneOrgDirectoryBridge,
  createAuthProviderRegistry,
  createDefaultPermissionsConfig,
  createFeishuIdentityProvider,
  createOidcIdentityProvider,
  createPlatformServer,
  deriveCodeChallengeS256,
  FileControlPlaneStore,
  InMemoryControlPlaneStore,
  InMemoryOrgDirectoryStore,
  InMemorySessionStore,
  isUserAllowedToLogin,
  OidcAuthError,
  OrgSyncService,
  PostgresControlPlaneStore,
  resolveAuthConfigFromEnv,
  resolveCurrentUserIdentityTokens,
  resolveUserAliasEquivalenceGroup,
  resolveUserAttributeValues,
  type PersistedSessionRecord,
  type PgPoolLike,
  type ServerIdentityOrgProvider,
} from '../src/index.ts';

const TEST_SECRET = 'cbi117-test-session-secret-0123456789abcdef-long-enough';

function makeDomainExtension(): ApiDomainExtension {
  return {
    domainId: 'cbi117-test-domain',
    slices: [],
    columnWhitelists: {},
    mcpTools: [],
  };
}

function base64UrlJson(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

function signRsaJwt(
  payload: Record<string, unknown>,
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
  headerOverrides: Record<string, unknown> = {},
): string {
  const header = { alg: 'RS256', typ: 'JWT', kid: 'rsa-key-1', ...headerOverrides };
  const signingInput = `${base64UrlJson(header)}.${base64UrlJson(payload)}`;
  const sig = cryptoSign('RSA-SHA256', Buffer.from(signingInput, 'utf8'), privateKey);
  return `${signingInput}.${sig.toString('base64url')}`;
}

function signEs256Jwt(
  payload: Record<string, unknown>,
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
  headerOverrides: Record<string, unknown> = {},
): string {
  const header = { alg: 'ES256', typ: 'JWT', kid: 'ec-key-1', ...headerOverrides };
  const signingInput = `${base64UrlJson(header)}.${base64UrlJson(payload)}`;
  const sig = cryptoSign('sha256', Buffer.from(signingInput, 'utf8'), {
    key: privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  return `${signingInput}.${sig.toString('base64url')}`;
}

function extractCookies(setCookies: readonly string[]): string {
  return setCookies
    .map((header) => header.split(';')[0] ?? '')
    .filter((pair) => pair.includes('=') && !pair.endsWith('='))
    .join('; ');
}

function makeTempDir(cleanups: Array<() => Promise<void> | void>): string {
  const dir = mkdtempSync(join(tmpdir(), 'cbi117-auth-'));
  cleanups.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

async function listenServer(
  server: Server,
  cleanups: Array<() => Promise<void> | void>,
): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return `http://127.0.0.1:${addr.port}`;
}

describe('CBI-117: Auth/Org Neutralization & Generic OIDC Provider', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  test('1. Extensible AuthProviderId validation & AuthProviderRegistry support built-ins and custom 3rd-party IDs', () => {
    for (const valid of ['mock', 'feishu', 'oidc', 'local', 'dev', 'okta', 'azure-ad', 'corp_sso.v2']) {
      assert.equal(isValidAuthProviderId(valid), true, `Expected valid providerId: ${valid}`);
      assert.equal(normalizeAuthProviderId(`  ${valid.toUpperCase()}  `), valid);
    }
    for (const invalid of ['', ' ', '../admin', 'okta/sub', 'bad id', '-leading', 'UPPER', null, 123]) {
      assert.equal(isValidAuthProviderId(invalid), false, `Expected invalid providerId: ${String(invalid)}`);
    }

    const registry = createAuthProviderRegistry({ includeBuiltins: true });
    assert.equal(registry.has('mock'), true);
    assert.equal(registry.has('feishu'), true);
    assert.equal(registry.has('oidc'), true);
    assert.equal(registry.has('okta'), false);

    const customProvider: ServerIdentityOrgProvider = {
      providerId: 'okta',
      displayName: 'Okta Enterprise',
      supportsSso: true,
      supportsOrgSync: false,
      buildAuthorizeUrl: ({ state, redirectUri }) =>
        `https://okta.example.com/authorize?state=${encodeURIComponent(state)}&redirect_uri=${encodeURIComponent(redirectUri)}`,
      exchangeAuthCodeForSession: async () => ({
        user: {
          userId: 'okta:u_001',
          displayName: 'Okta User',
          email: 'okta.user@example.com',
          departmentId: 'dept_root',
          ancestorDeptIds: ['dept_root'],
          roles: ['platform_user'],
          activeSecurityEpoch: 1,
          permVersion: 1,
          externalProvider: 'okta',
          externalSubjectId: 'u_001',
          externalIdentities: { okta: 'u_001' },
        },
      }),
    };

    const unregister = registry.register('okta', () => customProvider);
    assert.equal(registry.has('okta'), true);
    const customConfig = resolveAuthConfigFromEnv(
      {
        AUTH_PROVIDER: 'okta',
        AUTH_SESSION_SECRET: TEST_SECRET,
      },
      { registry },
    );
    assert.equal(customConfig.providerId, 'okta');
    assert.equal(registry.resolve(customConfig), customProvider);

    unregister();
    assert.equal(registry.has('okta'), false);
    assert.throws(
      () => resolveAuthConfigFromEnv({ AUTH_PROVIDER: 'okta', AUTH_SESSION_SECRET: TEST_SECRET }, { registry }),
      /Unsupported AUTH_PROVIDER/,
    );
  });

  test('2. Generic OIDC provider end-to-end: discovery, PKCE S256, state/nonce CSRF, RS256 + ES256 + JWKS key rotation, userinfo merge, and token refresh', async () => {
    const rsaPair1 = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const rsaPair2 = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const ecPair = generateKeyPairSync('ec', { namedCurve: 'P-256' });

    const rsaJwk1 = { ...rsaPair1.publicKey.export({ format: 'jwk' }), kid: 'rsa-k1', use: 'sig', alg: 'RS256' };
    const rsaJwk2 = { ...rsaPair2.publicKey.export({ format: 'jwk' }), kid: 'rsa-k2', use: 'sig', alg: 'RS256' };
    const ecJwk = { ...ecPair.publicKey.export({ format: 'jwk' }), kid: 'ec-k1', use: 'sig', alg: 'ES256' };

    let activeJwksKeys: Record<string, unknown>[] = [rsaJwk1];
    let jwksFetchCount = 0;
    let lastTokenForm = new URLSearchParams();
    let nextIdTokenBuilder: (nonce: string) => string = () => '';
    let nextUserinfoPayload: Record<string, unknown> = {};
    let nextTokenError: string | null = null;
    let issuedNonceByCode = new Map<string, string>();
    let issuedChallengeByCode = new Map<string, string>();

    const idpServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/.well-known/openid-configuration') {
        const origin = `http://${req.headers.host}`;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            issuer: origin,
            authorization_endpoint: `${origin}/oauth2/authorize`,
            token_endpoint: `${origin}/oauth2/token`,
            userinfo_endpoint: `${origin}/oauth2/userinfo`,
            jwks_uri: `${origin}/oauth2/jwks`,
          }),
        );
        return;
      }
      if (url.pathname === '/oauth2/jwks') {
        jwksFetchCount += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ keys: activeJwksKeys }));
        return;
      }
      if (url.pathname === '/oauth2/token' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(typeof c === 'string' ? Buffer.from(c) : c);
        lastTokenForm = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
        if (nextTokenError) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: nextTokenError }));
          return;
        }
        const grantType = lastTokenForm.get('grant_type');
        if (grantType === 'refresh_token') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              access_token: 'oidc_access_refreshed_2',
              refresh_token: 'oidc_refresh_rotated_2',
              expires_in: 7200,
              token_type: 'Bearer',
            }),
          );
          return;
        }
        const code = lastTokenForm.get('code') ?? '';
        const verifier = lastTokenForm.get('code_verifier') ?? '';
        const expectedChallenge = issuedChallengeByCode.get(code);
        if (expectedChallenge && deriveCodeChallengeS256(verifier) !== expectedChallenge) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'PKCE mismatch' }));
          return;
        }
        const nonce = issuedNonceByCode.get(code) ?? '';
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: 'oidc_access_token_1',
            refresh_token: 'oidc_refresh_token_1',
            expires_in: 3600,
            token_type: 'Bearer',
            id_token: nextIdTokenBuilder(nonce),
          }),
        );
        return;
      }
      if (url.pathname === '/oauth2/userinfo') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(nextUserinfoPayload));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const idpOrigin = await listenServer(idpServer, cleanups);
    const lakeDir = makeTempDir(cleanups);

    const authConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'oidc',
      AUTH_SESSION_SECRET: TEST_SECRET,
      OIDC_ISSUER: idpOrigin,
      OIDC_CLIENT_ID: 'bi-web-oidc-client',
      OIDC_CLIENT_SECRET: 'bi-web-oidc-secret',
      OIDC_DISPLAY_NAME: 'Acme SSO',
      OIDC_SCOPES: 'profile email',
      OIDC_REDIRECT_URI: 'http://127.0.0.1:3000/api/auth/oidc/callback',
      PLATFORM_ADMIN_EMAILS: 'admin.oidc@acme.example',
      PLATFORM_ADMIN_SUBJECT_IDS: 'oidc-sub-boss',
      COOKIE_SECURE: 'false',
    });

    assert.equal(authConfig.providerId, 'oidc');
    assert.equal(authConfig.oidc?.scopes, 'openid profile email');
    assert.deepEqual(authConfig.adminEmails, ['admin.oidc@acme.example']);
    assert.deepEqual(authConfig.adminSubjectIds, ['oidc-sub-boss']);

    const server = createPlatformServer({
      domainExtension: makeDomainExtension(),
      lakeRoot: lakeDir,
      auth: { config: authConfig },
      controlPlane: { statePath: null },
      orgSync: { autoReconcile: false },
    });
    const apiBase = await listenServer(server, cleanups);

    // 2a. /api/auth/providers returns activeProvider: 'oidc' and providerDisplayName
    const providersRes = await fetch(`${apiBase}/api/auth/providers`);
    assert.equal(providersRes.status, 200);
    const providersBody = (await providersRes.json()) as {
      ok: boolean;
      activeProvider: string;
      providerDisplayName?: string;
      supportsMockLogin: boolean;
      feishuAppId?: string;
    };
    assert.equal(providersBody.ok, true);
    assert.equal(providersBody.activeProvider, 'oidc');
    assert.equal(providersBody.providerDisplayName, 'Acme SSO');
    assert.equal(providersBody.supportsMockLogin, false);
    assert.equal(providersBody.feishuAppId, undefined);

    // 2b. Full OIDC login -> callback with RS256 ID token + userinfo enrichment + PLATFORM_ADMIN_EMAILS
    const nowSec = Math.floor(Date.now() / 1000);
    nextIdTokenBuilder = (nonce) =>
      signRsaJwt(
        {
          iss: idpOrigin,
          sub: 'oidc-user-42',
          aud: 'bi-web-oidc-client',
          exp: nowSec + 600,
          iat: nowSec,
          nonce,
          email: 'admin.oidc@acme.example',
          email_verified: true,
        },
        rsaPair1.privateKey,
        { kid: 'rsa-k1' },
      );
    nextUserinfoPayload = {
      sub: 'oidc-user-42',
      name: 'Grace Hopper',
      picture: 'https://cdn.acme.example/grace.png',
    };

    const loginRes = await fetch(`${apiBase}/api/auth/oidc/login?returnTo=/analytics&prompt=login`, {
      redirect: 'manual',
    });
    assert.equal(loginRes.status, 302);
    const authorizeLoc = loginRes.headers.get('location') ?? '';
    const authorizeUrl = new URL(authorizeLoc);
    assert.equal(authorizeUrl.origin, idpOrigin);
    assert.equal(authorizeUrl.pathname, '/oauth2/authorize');
    assert.equal(authorizeUrl.searchParams.get('client_id'), 'bi-web-oidc-client');
    assert.equal(authorizeUrl.searchParams.get('response_type'), 'code');
    assert.equal(authorizeUrl.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(authorizeUrl.searchParams.get('scope'), 'openid profile email');
    assert.equal(authorizeUrl.searchParams.get('prompt'), 'login');
    const state = authorizeUrl.searchParams.get('state') ?? '';
    const nonce = authorizeUrl.searchParams.get('nonce') ?? '';
    const challenge = authorizeUrl.searchParams.get('code_challenge') ?? '';
    assert.ok(state.length >= 20);
    assert.ok(nonce.length >= 20);
    assert.ok(challenge.length >= 20);

    const txCookie = extractCookies(loginRes.headers.getSetCookie());
    issuedNonceByCode.set('code_rs256_ok', nonce);
    issuedChallengeByCode.set('code_rs256_ok', challenge);

    const cbRes = await fetch(
      `${apiBase}/api/auth/oidc/callback?code=code_rs256_ok&state=${encodeURIComponent(state)}`,
      {
        redirect: 'manual',
        headers: { cookie: txCookie },
      },
    );
    assert.equal(cbRes.status, 302);
    assert.equal(cbRes.headers.get('location'), '/analytics');
    assert.equal(lastTokenForm.get('client_id'), 'bi-web-oidc-client');
    assert.equal(lastTokenForm.get('client_secret'), 'bi-web-oidc-secret');
    assert.ok((lastTokenForm.get('code_verifier') ?? '').length > 0);

    const sessionCookie = extractCookies(cbRes.headers.getSetCookie());
    const sessionRes = await fetch(`${apiBase}/api/auth/session`, {
      headers: { cookie: sessionCookie },
    });
    assert.equal(sessionRes.status, 200);
    const sessionBody = (await sessionRes.json()) as {
      ok: boolean;
      user: AuthUserIdentity;
      session: { providerId: string };
    };
    assert.equal(sessionBody.session.providerId, 'oidc');
    assert.equal(sessionBody.user.userId, 'oidc:oidc-user-42');
    assert.equal(sessionBody.user.displayName, 'Grace Hopper');
    assert.equal(sessionBody.user.email, 'admin.oidc@acme.example');
    assert.equal(sessionBody.user.avatarUrl, 'https://cdn.acme.example/grace.png');
    assert.equal(sessionBody.user.externalProvider, 'oidc');
    assert.equal(sessionBody.user.externalSubjectId, 'oidc-user-42');
    assert.deepEqual(sessionBody.user.externalIdentities, { oidc: 'oidc-user-42' });
    assert.deepEqual(sessionBody.user.roles, ['platform_admin']);

    // 2c. Nonce mismatch MUST be rejected with 401 AUTH_REQUIRED (CSRF / replay protection)
    const loginRes2 = await fetch(`${apiBase}/api/auth/oidc/login`, { redirect: 'manual' });
    const authUrl2 = new URL(loginRes2.headers.get('location') ?? '');
    const state2 = authUrl2.searchParams.get('state') ?? '';
    const txCookie2 = extractCookies(loginRes2.headers.getSetCookie());
    issuedNonceByCode.set('code_bad_nonce', 'tampered_wrong_nonce');
    issuedChallengeByCode.set('code_bad_nonce', authUrl2.searchParams.get('code_challenge') ?? '');

    const badNonceCb = await fetch(
      `${apiBase}/api/auth/oidc/callback?code=code_bad_nonce&state=${encodeURIComponent(state2)}`,
      { redirect: 'manual', headers: { cookie: txCookie2 } },
    );
    assert.equal(badNonceCb.status, 401);
    assert.equal(((await badNonceCb.json()) as { code: string }).code, 'AUTH_REQUIRED');

    // 2d. JWKS key rotation + ES256 signature verification
    activeJwksKeys = [rsaJwk2, ecJwk];
    const jwksBefore = jwksFetchCount;
    nextIdTokenBuilder = (n) =>
      signEs256Jwt(
        {
          iss: idpOrigin,
          sub: 'oidc-es256-user',
          aud: ['bi-web-oidc-client', 'other-aud'],
          azp: 'bi-web-oidc-client',
          exp: nowSec + 600,
          nonce: n,
          name: 'Ada Lovelace',
          email: 'admin.oidc@acme.example',
          email_verified: false, // Unverified email must NOT elevate to platform_admin!
        },
        ecPair.privateKey,
        { kid: 'ec-k1' },
      );
    nextUserinfoPayload = { sub: 'oidc-es256-user', name: 'Ada Lovelace' };

    const loginRes3 = await fetch(`${apiBase}/api/auth/oidc/login`, { redirect: 'manual' });
    const authUrl3 = new URL(loginRes3.headers.get('location') ?? '');
    const state3 = authUrl3.searchParams.get('state') ?? '';
    const txCookie3 = extractCookies(loginRes3.headers.getSetCookie());
    issuedNonceByCode.set('code_es256_rot', authUrl3.searchParams.get('nonce') ?? '');
    issuedChallengeByCode.set('code_es256_rot', authUrl3.searchParams.get('code_challenge') ?? '');

    const cbRes3 = await fetch(
      `${apiBase}/api/auth/oidc/callback?code=code_es256_rot&state=${encodeURIComponent(state3)}`,
      { redirect: 'manual', headers: { cookie: txCookie3 } },
    );
    assert.equal(cbRes3.status, 302);
    assert.ok(jwksFetchCount > jwksBefore, 'JWKS should refresh on unknown kid');
    const sess3Res = await fetch(`${apiBase}/api/auth/session`, {
      headers: { cookie: extractCookies(cbRes3.headers.getSetCookie()) },
    });
    const sess3Body = (await sess3Res.json()) as { user: AuthUserIdentity };
    assert.equal(sess3Body.user.userId, 'oidc:oidc-es256-user');
    assert.deepEqual(
      sess3Body.user.roles,
      ['platform_user'],
      'Unverified email_verified=false must NOT grant platform_admin',
    );

    // 2e. Direct OIDC provider negative security cases (expired, wrong aud, alg:none, sub mismatch, missing jwks_uri)
    const directOidc = createOidcIdentityProvider({
      issuer: idpOrigin,
      clientId: 'bi-web-oidc-client',
      clientSecret: 'bi-web-oidc-secret',
      redirectUri: 'http://127.0.0.1:3000/api/auth/oidc/callback',
      adminSubjectIds: ['oidc-sub-boss'],
    });

    // Expired token
    nextIdTokenBuilder = (n) =>
      signRsaJwt(
        { iss: idpOrigin, sub: 'u1', aud: 'bi-web-oidc-client', exp: nowSec - 120, nonce: n },
        rsaPair2.privateKey,
        { kid: 'rsa-k2' },
      );
    await assert.rejects(
      () => directOidc.exchangeAuthCodeForSession('code_exp', undefined, undefined, { expectedNonce: '' }),
      (err: unknown) => err instanceof OidcAuthError && err.code === 'OIDC_TOKEN_INVALID',
    );

    // Wrong audience
    nextIdTokenBuilder = (n) =>
      signRsaJwt(
        { iss: idpOrigin, sub: 'u1', aud: 'wrong-client', exp: nowSec + 600, nonce: n },
        rsaPair2.privateKey,
        { kid: 'rsa-k2' },
      );
    await assert.rejects(
      () => directOidc.exchangeAuthCodeForSession('code_aud', undefined, undefined, { expectedNonce: '' }),
      (err: unknown) => err instanceof OidcAuthError && err.code === 'OIDC_TOKEN_INVALID',
    );

    // alg: none attack
    nextIdTokenBuilder = () =>
      `${base64UrlJson({ alg: 'none', typ: 'JWT' })}.${base64UrlJson({ iss: idpOrigin, sub: 'u1', aud: 'bi-web-oidc-client', exp: nowSec + 600 })}.unsigned`;
    await assert.rejects(
      () => directOidc.exchangeAuthCodeForSession('code_none'),
      (err: unknown) => err instanceof OidcAuthError && err.code === 'OIDC_TOKEN_INVALID',
    );

    // Userinfo sub substitution attack
    nextIdTokenBuilder = () =>
      signRsaJwt(
        { iss: idpOrigin, sub: 'real-sub', aud: 'bi-web-oidc-client', exp: nowSec + 600 },
        rsaPair2.privateKey,
        { kid: 'rsa-k2' },
      );
    nextUserinfoPayload = { sub: 'different-sub', name: 'Spoofed' };
    await assert.rejects(
      () => directOidc.exchangeAuthCodeForSession('code_sub_mismatch'),
      (err: unknown) => err instanceof OidcAuthError && err.code === 'OIDC_USERINFO_FAILED',
    );

    // Missing jwks_uri fail-closed when id_token is returned (even with requireIdToken: false)
    const noJwksOidc = createOidcIdentityProvider({
      issuer: idpOrigin,
      authorizationEndpoint: `${idpOrigin}/oauth2/authorize`,
      tokenEndpoint: `${idpOrigin}/oauth2/token`,
      userinfoEndpoint: `${idpOrigin}/oauth2/userinfo`,
      requireIdToken: false,
      clientId: 'bi-web-oidc-client',
      clientSecret: 'bi-web-oidc-secret',
      redirectUri: 'http://127.0.0.1:3000/api/auth/oidc/callback',
    });
    nextUserinfoPayload = { sub: 'real-sub' };
    await assert.rejects(
      () => noJwksOidc.exchangeAuthCodeForSession('code_no_jwks'),
      (err: unknown) => err instanceof OidcAuthError && err.code === 'OIDC_TOKEN_INVALID',
    );

    // Upstream token refresh
    const memSessionStore = new InMemorySessionStore();
    const sess = memSessionStore.createSession({
      providerId: 'oidc',
      user: sessionBody.user,
      ttlMs: 3600_000,
    });
    memSessionStore.setUpstreamTokens(sess.sessionId, {
      accessToken: 'oidc_access_token_1',
      refreshToken: 'oidc_refresh_token_1',
      expiresAtMs: Date.now() + 1000,
      tokenVersion: 1,
    });
    const refreshed = await directOidc.refreshUpstreamToken(sess.sessionId, memSessionStore);
    assert.equal(refreshed.accessToken, 'oidc_access_refreshed_2');
    assert.equal(refreshed.refreshToken, 'oidc_refresh_rotated_2');
    assert.equal(refreshed.tokenVersion, 2);
  });

  test('3. Custom 3rd-party AuthProviderId session round-trip across FileControlPlaneStore, InMemoryControlPlaneStore, and PostgresControlPlaneStore', async () => {
    const tmp = makeTempDir(cleanups);
    const statePath = join(tmp, 'control-plane-state.json');

    const providersToTest: readonly AuthProviderId[] = ['oidc', 'okta', 'corp-sso.v2', 'local', 'dev'];
    const now = 1_770_000_000_000;
    const sampleSessions: PersistedSessionRecord[] = providersToTest.map((providerId, idx) => ({
      sessionId: `sess_${providerId}_${idx}`,
      userId: `${providerId}:sub_${idx}`,
      providerId,
      clientType: 'WEB',
      deviceCodeId: null,
      user: {
        userId: `${providerId}:sub_${idx}`,
        displayName: `User ${providerId}`,
        email: `user.${idx}@example.com`,
        departmentId: 'dept_root',
        ancestorDeptIds: ['dept_root'],
        roles: ['platform_user'],
        activeSecurityEpoch: 1,
        permVersion: 1,
        isSynthetic: false,
        externalProvider: providerId,
        externalSubjectId: `sub_${idx}`,
        externalIdentities: {
          [providerId]: `sub_${idx}`,
          corporate_hr: `hr_${idx}`,
        },
      },
      status: 'active',
      securityEpoch: 1,
      permVersion: 1,
      permHash: createHash('sha256').update(`${providerId}:${idx}`).digest('hex').slice(0, 16),
      createdAtMs: now,
      expiresAtMs: now + 7 * 86_400_000,
      revokedAtMs: null,
      revokeReason: null,
    }));

    // 3a. FileControlPlaneStore: save & reload from disk in a brand-new instance!
    const fileStoreWriter = new FileControlPlaneStore({
      filePath: statePath,
      tokenEncryptionSecret: TEST_SECRET,
    });
    for (const s of sampleSessions) {
      await fileStoreWriter.createSession(s);
    }

    const fileStoreReader = new FileControlPlaneStore({
      filePath: statePath,
      tokenEncryptionSecret: TEST_SECRET,
    });
    for (const expected of sampleSessions) {
      const loaded = await fileStoreReader.getSession(expected.sessionId);
      assert.ok(loaded, `FileControlPlaneStore MUST NOT drop session for provider ${expected.providerId}`);
      assert.equal(loaded.providerId, expected.providerId);
      assert.equal(loaded.user.externalProvider, expected.providerId);
      assert.deepEqual(loaded.user.externalIdentities, expected.user.externalIdentities);
    }

    // 3b. InMemoryControlPlaneStore
    const memStore = new InMemoryControlPlaneStore();
    for (const s of sampleSessions) {
      await memStore.createSession(s);
      const loaded = await memStore.getSession(s.sessionId);
      assert.ok(loaded);
      assert.equal(loaded.providerId, s.providerId);
      assert.deepEqual(loaded.user.externalIdentities, s.user.externalIdentities);
    }

    // 3c. PostgresControlPlaneStore (verified with in-memory SQL row capture pool)
    const pgRows = new Map<string, Record<string, unknown>>();
    const mockPgPool: PgPoolLike = {
      async query<Row = Record<string, unknown>>(text: string, values: readonly unknown[] = []) {
        const sql = text.replace(/\s+/g, ' ').trim();
        if (sql.startsWith('INSERT INTO auth.auth_session')) {
          const [
            session_id,
            user_id,
            provider_id,
            client_type,
            device_code_id,
            status,
            user_snapshot_json,
            security_epoch,
            perm_version,
            perm_hash,
            expires_at,
            revoked_at,
            revoke_reason,
            created_at,
          ] = values;
          pgRows.set(String(session_id), {
            session_id,
            user_id,
            provider_id,
            client_type,
            device_code_id,
            status,
            user_snapshot_json,
            security_epoch,
            perm_version,
            perm_hash,
            expires_at,
            revoked_at,
            revoke_reason,
            created_at,
          });
          return { rows: [] as Row[], rowCount: 1 };
        }
        if (sql.includes('FROM auth.auth_session') && sql.includes('WHERE session_id = $1')) {
          const row = pgRows.get(String(values[0]));
          return { rows: (row ? [row] : []) as unknown as Row[], rowCount: row ? 1 : 0 };
        }
        return { rows: [] as Row[], rowCount: 0 };
      },
      async withTransaction<T>(fn: (tx: PgPoolLike) => Promise<T>): Promise<T> {
        return fn(mockPgPool);
      },
    };
    const pgStore = new PostgresControlPlaneStore(mockPgPool, {
      tokenEncryptionSecret: TEST_SECRET,
    });
    for (const s of sampleSessions) {
      await pgStore.createSession(s);
      const loaded = await pgStore.getSession(s.sessionId);
      assert.ok(loaded, `PostgresControlPlaneStore MUST preserve session for provider ${s.providerId}`);
      assert.equal(loaded.providerId, s.providerId);
      assert.deepEqual(loaded.user.externalIdentities, s.user.externalIdentities);
    }
  });

  test('4. externalIdentities normalization + backward compatibility with legacy openId/feishu: records', () => {
    // Prototype-pollution keys stripped; valid keys normalized
    const normalized = normalizeExternalIdentities({
      OIDC: ' sub_123 ',
      Feishu: ' ou_legacy_1 ',
      __proto__: 'evil',
      constructor: 'evil',
      prototype: 'evil',
      empty: '   ',
    });
    assert.deepEqual(normalized, { oidc: 'sub_123', feishu: 'ou_legacy_1' });

    // Legacy record with only openId / unionId / feishu: prefix
    const legacyExtracted = extractExternalIdentities({
      userId: 'feishu:on_union_99',
      externalProvider: 'feishu',
      externalSubjectId: 'on_union_99',
      attributes: {
        open_id: 'ou_open_99',
        union_id: 'on_union_99',
        feishuUserId: 'emp_99',
      },
    });
    assert.deepEqual(legacyExtracted, {
      feishu: 'on_union_99',
      feishu_open_id: 'ou_open_99',
      feishu_user_id: 'emp_99',
    });

    // OrgDirectoryStore indexes multi-provider externalIdentities & supports legacy snapshot import
    const orgStore = new InMemoryOrgDirectoryStore();
    const multiIdUser: OrgDirectoryUserRecord = {
      userId: 'usr_neutral_1',
      displayName: 'Neutral Alice',
      primaryDeptId: 'dept_root',
      status: 'active',
      externalProvider: 'oidc',
      externalSubjectId: 'oidc_alice_1',
      externalIdentities: {
        oidc: 'oidc_alice_1',
        feishu: 'ou_alice_legacy',
      },
      ancestorDeptIds: ['dept_root'],
      deptIds: ['dept_root'],
      roles: ['platform_user'],
      permVersion: 2,
      isSynthetic: false,
      lastEventTs: 1000,
      lastEventId: 'evt_1',
    };
    orgStore.upsertUser(multiIdUser);
    assert.equal(orgStore.getUserByExternalSubject('oidc', 'oidc_alice_1')?.userId, 'usr_neutral_1');
    assert.equal(orgStore.getUserByExternalSubject('feishu', 'ou_alice_legacy')?.userId, 'usr_neutral_1');

    // OrgSyncService.resolveEffectiveIdentity finds record via externalIdentities
    const dummyProvider: ServerIdentityOrgProvider = {
      providerId: 'oidc',
      supportsSso: true,
      supportsOrgSync: false,
      exchangeAuthCodeForSession: async () => {
        throw new Error('unused');
      },
    };
    const orgSync = new OrgSyncService({ provider: dummyProvider, store: orgStore });
    const resolved = orgSync.resolveEffectiveIdentity({
      userId: 'oidc:oidc_alice_1',
      displayName: 'Alice',
      departmentId: 'dept_root',
      ancestorDeptIds: ['dept_root'],
      roles: ['platform_user'],
      activeSecurityEpoch: 1,
      permVersion: 1,
      externalProvider: 'oidc',
      externalSubjectId: 'oidc_alice_1',
      externalIdentities: { oidc: 'oidc_alice_1' },
    });
    assert.equal(resolved.allowed, true);
    assert.equal(resolved.identity.userId, 'usr_neutral_1');
    assert.deepEqual(resolved.identity.externalIdentities, {
      oidc: 'oidc_alice_1',
      feishu: 'ou_alice_legacy',
    });

    // buildUserIdAliases + login allowlist + data-source expression resolution work for both OIDC and legacy Feishu
    assert.ok(buildUserIdAliases('oidc:sub_abc').includes('sub_abc'));
    assert.ok(buildUserIdAliases('sub_abc', 'oidc').includes('oidc:sub_abc'));
    assert.ok(buildUserIdAliases('feishu:ou_abc').includes('ou_abc'));
    assert.ok(buildUserIdAliases('ou_abc').includes('feishu:ou_abc'));

    const allowedByNeutral = isUserAllowedToLogin({
      identity: resolved.identity,
      allowlist: {
        mode: 'allowlist',
        allowedUserIds: ['oidc:oidc_alice_1'],
        allowedEmails: [],
        allowedDeptIds: [],
      },
      orgStore,
    });
    assert.equal(allowedByNeutral, true);

    const allowedByLegacyFeishuId = isUserAllowedToLogin({
      identity: resolved.identity,
      allowlist: {
        mode: 'allowlist',
        allowedUserIds: ['feishu:ou_alice_legacy'],
        allowedEmails: [],
        allowedDeptIds: [],
      },
      orgStore,
    });
    assert.equal(allowedByLegacyFeishuId, true);

    const graph = buildUserOrgGraph(resolved.identity, orgStore);
    const tokens = resolveCurrentUserIdentityTokens(resolved.identity, graph);
    assert.ok(tokens.includes('oidc:oidc_alice_1'));
    assert.ok(tokens.includes('oidc_alice_1'));
    assert.ok(tokens.includes('feishu:ou_alice_legacy'));
    assert.ok(tokens.includes('ou_alice_legacy'));

    const openIdVals = resolveUserAttributeValues('user.openId', resolved.identity, graph);
    assert.ok(openIdVals.includes('ou_alice_legacy'));
    assert.ok(openIdVals.includes('oidc_alice_1'));
  });

  test('5. PLATFORM_ADMIN_EMAILS & PLATFORM_ADMIN_SUBJECT_IDS merge cleanly with legacy FEISHU_ADMIN_* env vars', () => {
    const feishuCfg = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'feishu',
      AUTH_SESSION_SECRET: TEST_SECRET,
      FEISHU_APP_ID: 'cli_test_app',
      FEISHU_APP_SECRET: 'cli_test_secret',
      PLATFORM_ADMIN_EMAILS: 'Platform.Admin@Example.com,shared@example.com',
      FEISHU_ADMIN_EMAILS: 'shared@example.com,Legacy.Feishu@Example.com',
      PLATFORM_ADMIN_SUBJECT_IDS: 'sub_platform_1,on_shared',
      FEISHU_ADMIN_SUBJECT_IDS: 'on_shared,on_legacy_sub',
      FEISHU_ADMIN_OPEN_IDS: 'ou_legacy_open_1',
    });

    assert.deepEqual(feishuCfg.adminEmails, [
      'platform.admin@example.com',
      'shared@example.com',
      'legacy.feishu@example.com',
    ]);
    assert.deepEqual(feishuCfg.adminSubjectIds, [
      'sub_platform_1',
      'on_shared',
      'on_legacy_sub',
      'ou_legacy_open_1',
    ]);
    assert.deepEqual(feishuCfg.feishu?.adminEmails, feishuCfg.adminEmails);
    assert.deepEqual(feishuCfg.feishu?.adminSubjectIds, feishuCfg.adminSubjectIds);

    const feishuProvider = createFeishuIdentityProvider(feishuCfg.feishu!);
    assert.equal(feishuProvider.isConfiguredAdmin!({ email: 'platform.admin@example.com' }), true);
    assert.equal(feishuProvider.isConfiguredAdmin!({ email: 'legacy.feishu@example.com' }), true);
    assert.equal(feishuProvider.isConfiguredAdmin!({ externalSubjectId: 'sub_platform_1' }), true);
    assert.equal(feishuProvider.isConfiguredAdmin!({ externalSubjectId: 'ou_legacy_open_1' }), true);
    assert.equal(feishuProvider.isConfiguredAdmin!({ externalSubjectId: 'ou_regular_user' }), false);

    const oidcCfg = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'oidc',
      AUTH_SESSION_SECRET: TEST_SECRET,
      OIDC_CLIENT_ID: 'oidc-client',
      OIDC_ISSUER: 'https://idp.example.com',
      OIDC_AUTHORIZATION_ENDPOINT: 'https://idp.example.com/authorize',
      OIDC_TOKEN_ENDPOINT: 'https://idp.example.com/token',
      PLATFORM_ADMIN_EMAILS: 'oidc.boss@example.com',
      PLATFORM_ADMIN_SUBJECT_IDS: 'oidc:boss_sub,raw_boss_2',
    });
    const oidcProvider = createOidcIdentityProvider(oidcCfg.oidc!);
    assert.equal(oidcProvider.isConfiguredAdmin!({ email: 'OIDC.BOSS@EXAMPLE.COM' }), true);
    assert.equal(oidcProvider.isConfiguredAdmin!({ externalSubjectId: 'boss_sub' }), true);
    assert.equal(oidcProvider.isConfiguredAdmin!({ externalSubjectId: 'raw_boss_2' }), true);
    assert.equal(oidcProvider.isConfiguredAdmin!({ userId: 'oidc:raw_boss_2' }), true);
    assert.equal(oidcProvider.isConfiguredAdmin!({ externalSubjectId: 'normal_user' }), false);
  });

  test('6. OIDC fail-closed hardening: requireIdToken default, mandatory issuer, userinfo.sub, email_verified variants, discovery with userinfoEndpoint, crv & cold-cache JWKS', async () => {
    const rsaPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const rsaJwk = {
      ...(rsaPair.publicKey.export({ format: 'jwk' }) as Record<string, unknown>),
      kid: 'rsa-h1',
      use: 'sig',
      alg: 'RS256',
    };
    const p384Pair = generateKeyPairSync('ec', { namedCurve: 'P-384' });
    const p384Jwk = {
      ...(p384Pair.publicKey.export({ format: 'jwk' }) as Record<string, unknown>),
      kid: 'ec-p384',
      use: 'sig',
    };

    // Mandatory issuer when requireIdToken is default (true)
    assert.throws(
      () =>
        resolveAuthConfigFromEnv({
          AUTH_PROVIDER: 'oidc',
          AUTH_SESSION_SECRET: TEST_SECRET,
          OIDC_CLIENT_ID: 'oidc-client',
          OIDC_AUTHORIZATION_ENDPOINT: 'https://idp.example.com/authorize',
          OIDC_TOKEN_ENDPOINT: 'https://idp.example.com/token',
        }),
      /OIDC_ISSUER/,
    );
    assert.throws(
      () =>
        createOidcIdentityProvider({
          authorizationEndpoint: 'https://idp.example.com/authorize',
          tokenEndpoint: 'https://idp.example.com/token',
          clientId: 'oidc-client',
          redirectUri: 'http://127.0.0.1:3000/api/auth/oidc/callback',
        }),
      /issuer is required/,
    );

    // Explicit opt-out OIDC_REQUIRE_ID_TOKEN=false allows omitting OIDC_ISSUER in config
    const optOutCfg = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'oidc',
      AUTH_SESSION_SECRET: TEST_SECRET,
      OIDC_CLIENT_ID: 'oidc-client',
      OIDC_AUTHORIZATION_ENDPOINT: 'https://idp.example.com/authorize',
      OIDC_TOKEN_ENDPOINT: 'https://idp.example.com/token',
      OIDC_USERINFO_ENDPOINT: 'https://idp.example.com/userinfo',
      OIDC_REQUIRE_ID_TOKEN: 'false',
    });
    assert.equal(optOutCfg.oidc?.requireIdToken, false);

    let jwksFetchCount = 0;
    let discoveryFetchCount = 0;
    let tokenResponseBody: Record<string, unknown> = {};
    let userinfoResponseBody: Record<string, unknown> = {};

    const idp = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/.well-known/openid-configuration') {
        discoveryFetchCount += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            issuer: idpOrigin,
            authorization_endpoint: `${idpOrigin}/authorize`,
            token_endpoint: `${idpOrigin}/token`,
            userinfo_endpoint: `${idpOrigin}/userinfo`,
            jwks_uri: `${idpOrigin}/jwks`,
          }),
        );
        return;
      }
      if (url.pathname === '/jwks') {
        jwksFetchCount += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ keys: [rsaJwk, p384Jwk] }));
        return;
      }
      if (url.pathname === '/token') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(tokenResponseBody));
        return;
      }
      if (url.pathname === '/userinfo') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(userinfoResponseBody));
        return;
      }
      res.writeHead(404).end();
    });
    const idpOrigin = await listenServer(idp, cleanups);
    const nowSec = Math.floor(Date.now() / 1000);

    // Discovery MUST run when userinfoEndpoint is explicitly set but jwksUri is omitted
    const providerWithUserinfoNoJwks = createOidcIdentityProvider({
      issuer: idpOrigin,
      authorizationEndpoint: `${idpOrigin}/authorize`,
      tokenEndpoint: `${idpOrigin}/token`,
      userinfoEndpoint: `${idpOrigin}/userinfo`,
      clientId: 'client-1',
      clientSecret: 'secret-1',
      redirectUri: 'http://127.0.0.1:3000/api/auth/oidc/callback',
    });

    // 1) Missing id_token rejected by default (fail-closed)
    tokenResponseBody = { access_token: 'tok_only', expires_in: 600 };
    userinfoResponseBody = { sub: 'u_no_id', email: 'a@example.com' };
    await assert.rejects(
      () => providerWithUserinfoNoJwks.exchangeAuthCodeForSession('code_missing_id'),
      (err: unknown) =>
        err instanceof OidcAuthError &&
        err.code === 'OIDC_TOKEN_INVALID' &&
        /missing required id_token/i.test(err.message),
    );
    assert.equal(discoveryFetchCount, 1);

    // 2) Explicit opt-out requireIdToken: false succeeds without id_token, but fails closed if an id_token arrives with no issuer
    const optOutNoIssuer = createOidcIdentityProvider({
      authorizationEndpoint: `${idpOrigin}/authorize`,
      tokenEndpoint: `${idpOrigin}/token`,
      userinfoEndpoint: `${idpOrigin}/userinfo`,
      jwksUri: `${idpOrigin}/jwks`,
      requireIdToken: false,
      clientId: 'client-1',
      clientSecret: 'secret-1',
      redirectUri: 'http://127.0.0.1:3000/api/auth/oidc/callback',
    });
    const optOutRes = await optOutNoIssuer.exchangeAuthCodeForSession('code_opt_out');
    assert.equal(optOutRes.user.userId, 'oidc:u_no_id');
    // If token endpoint returns an id_token while issuer is absent -> fail closed!
    tokenResponseBody = {
      access_token: 'tok_with_id',
      id_token: signRsaJwt(
        { iss: idpOrigin, sub: 'u_no_id', aud: 'client-1', exp: nowSec + 600 },
        rsaPair.privateKey,
        { kid: 'rsa-h1' },
      ),
      expires_in: 600,
    };
    await assert.rejects(
      () => optOutNoIssuer.exchangeAuthCodeForSession('code_no_issuer_id'),
      (err: unknown) =>
        err instanceof OidcAuthError &&
        err.code === 'OIDC_TOKEN_INVALID' &&
        /issuer is required/i.test(err.message),
    );

    // 3) Missing userinfo.sub when id_token is present MUST fail closed
    userinfoResponseBody = { name: 'No Sub Returned' };
    await assert.rejects(
      () => providerWithUserinfoNoJwks.exchangeAuthCodeForSession('code_missing_ui_sub'),
      (err: unknown) => err instanceof OidcAuthError && err.code === 'OIDC_USERINFO_FAILED',
    );

    // 4) email_verified string "false", numeric 0, and split-claim unverified all strip email
    for (const unverifiedVariant of [
      { idClaims: { email: 'a@example.com', email_verified: 'false' }, uiClaims: { sub: 'u_ev' } },
      { idClaims: { email: 'a@example.com', email_verified: 0 }, uiClaims: { sub: 'u_ev' } },
      { idClaims: { email: 'a@example.com', email_verified: '0' }, uiClaims: { sub: 'u_ev' } },
      {
        idClaims: { email: 'a@example.com' },
        uiClaims: { sub: 'u_ev', email: 'a@example.com', email_verified: false },
      },
      {
        idClaims: { email_verified: false },
        uiClaims: { sub: 'u_ev', email: 'a@example.com', email_verified: true },
      },
    ]) {
      tokenResponseBody = {
        access_token: 'tok_ev',
        id_token: signRsaJwt(
          {
            iss: idpOrigin,
            sub: 'u_ev',
            aud: 'client-1',
            exp: nowSec + 600,
            ...unverifiedVariant.idClaims,
          },
          rsaPair.privateKey,
          { kid: 'rsa-h1' },
        ),
        expires_in: 600,
      };
      userinfoResponseBody = unverifiedVariant.uiClaims;
      const evResult = await providerWithUserinfoNoJwks.exchangeAuthCodeForSession('code_ev');
      assert.equal(evResult.user.email, undefined);
      assert.equal(evResult.user.attributes?.emailVerified, false);
    }

    // 5) Prototype-property alg ("toString") rejected; ES256 with P-384 key (crv mismatch) rejected; cold-cache invalid sig fetches JWKS only ONCE
    const coldProvider = createOidcIdentityProvider({
      issuer: idpOrigin,
      authorizationEndpoint: `${idpOrigin}/authorize`,
      tokenEndpoint: `${idpOrigin}/token`,
      jwksUri: `${idpOrigin}/jwks`,
      clientId: 'client-1',
      clientSecret: 'secret-1',
      redirectUri: 'http://127.0.0.1:3000/api/auth/oidc/callback',
    });
    tokenResponseBody = {
      access_token: 'tok_proto',
      id_token: `${base64UrlJson({ alg: 'toString', typ: 'JWT' })}.${base64UrlJson({ iss: idpOrigin, sub: 'u1', aud: 'client-1', exp: nowSec + 600 })}.sig`,
      expires_in: 600,
    };
    await assert.rejects(
      () => coldProvider.exchangeAuthCodeForSession('code_proto_alg'),
      (err: unknown) => err instanceof OidcAuthError && err.code === 'OIDC_TOKEN_INVALID',
    );

    const jwksBeforeCold = jwksFetchCount;
    const wrongCrvInput = `${base64UrlJson({ alg: 'ES256', typ: 'JWT', kid: 'ec-p384' })}.${base64UrlJson({ iss: idpOrigin, sub: 'u1', aud: 'client-1', exp: nowSec + 600 })}`;
    const wrongCrvSig = cryptoSign('sha384', Buffer.from(wrongCrvInput, 'utf8'), {
      key: p384Pair.privateKey,
      dsaEncoding: 'ieee-p1363',
    });
    tokenResponseBody = {
      access_token: 'tok_crv',
      id_token: `${wrongCrvInput}.${wrongCrvSig.toString('base64url')}`,
      expires_in: 600,
    };
    await assert.rejects(
      () => coldProvider.exchangeAuthCodeForSession('code_wrong_crv'),
      (err: unknown) => err instanceof OidcAuthError && err.code === 'OIDC_TOKEN_INVALID',
    );
    // Cold cache must perform only 1 JWKS fetch, not 2
    assert.equal(jwksFetchCount - jwksBeforeCold, 1);
  });

  test('7. Cross-provider identity isolation, /api/auth/refresh allowlist parity, zero synthetic fixture leak in OIDC mode, and custom provider redirectUri fallback', async () => {
    // buildUserIdAliases does NOT synthesize feishu: for non-feishu providers
    const oidcAliases = buildUserIdAliases('alice', 'oidc');
    assert.ok(oidcAliases.includes('alice'));
    assert.ok(oidcAliases.includes('oidc:alice'));
    assert.ok(!oidcAliases.includes('feishu:alice'));

    const orgStore = new InMemoryOrgDirectoryStore();
    orgStore.upsertDepartment({
      deptId: 'dept_root',
      parentDeptId: null,
      name: 'Root',
      ancestorDeptIds: ['dept_root'],
      externalProvider: 'feishu',
      isDeleted: false,
      lastEventTs: 1,
      lastEventId: 'evt_r',
      unresolvedParent: false,
    });
    orgStore.upsertUser({
      userId: 'feishu:alice',
      externalProvider: 'feishu',
      externalSubjectId: 'alice',
      externalIdentities: { feishu: 'alice' },
      displayName: 'Feishu Alice',
      primaryDeptId: 'dept_root',
      deptIds: ['dept_root'],
      ancestorDeptIds: ['dept_root'],
      status: 'active',
      roles: ['platform_admin'],
      permVersion: 1,
      isSynthetic: false,
      lastEventTs: 1,
      lastEventId: 'evt_fa',
    });
    orgStore.upsertUser({
      userId: 'oidc:bob',
      externalProvider: 'oidc',
      externalSubjectId: 'bob',
      externalIdentities: { oidc: 'bob', okta: 'okta_bob_9' },
      displayName: 'OIDC Bob',
      primaryDeptId: 'dept_root',
      deptIds: ['dept_root'],
      ancestorDeptIds: ['dept_root'],
      status: 'active',
      roles: ['platform_user'],
      permVersion: 1,
      isSynthetic: false,
      lastEventTs: 1,
      lastEventId: 'evt_ob',
    });

    // resolveUserAliasEquivalenceGroup MUST NOT link oidc:alice to feishu:alice
    const oidcAliceGroup = resolveUserAliasEquivalenceGroup('oidc:alice', orgStore, undefined, 'oidc');
    assert.equal(oidcAliceGroup.canonicalUserId, 'oidc:alice');
    assert.ok(!oidcAliceGroup.aliases.includes('feishu:alice'));

    const controlPlane = new InMemoryControlPlaneStore();
    const basePermConfig = createDefaultPermissionsConfig();
    await controlPlane.savePermissionsConfig(
      'cbi117-test-domain',
      {
        ...basePermConfig,
        loginAllowlist: {
          mode: 'allowlist',
          allowedUserIds: ['feishu:alice', 'okta:okta_bob_9'],
          allowedEmails: [],
          allowedDeptIds: [],
        },
      },
      'test',
    );
    await controlPlane.upsertLoginAllowlistEntry({
      domainId: 'cbi117-test-domain',
      entryType: 'user_id',
      entryValue: 'feishu:alice',
      actorUserId: 'test',
    });
    await controlPlane.upsertLoginAllowlistEntry({
      domainId: 'cbi117-test-domain',
      entryType: 'user_id',
      entryValue: 'okta:okta_bob_9',
      actorUserId: 'test',
    });
    // Assign platform_admin role to feishu:alice ONLY
    await controlPlane.setUserRoleAssignment({
      domainId: 'cbi117-test-domain',
      userId: 'feishu:alice',
      roleIds: ['platform_admin'],
      actorUserId: 'test',
    });

    // Build real OIDC platform server WITH synthetic directoryFixtures attached to domainExtension
    const rsaPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const rsaJwk = {
      ...(rsaPair.publicKey.export({ format: 'jwk' }) as Record<string, unknown>),
      kid: 'rsa-iso-1',
      use: 'sig',
      alg: 'RS256',
    };
    let nextSub = 'alice';
    const idp = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/.well-known/openid-configuration') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            issuer: idpOrigin,
            authorization_endpoint: `${idpOrigin}/authorize`,
            token_endpoint: `${idpOrigin}/token`,
            jwks_uri: `${idpOrigin}/jwks`,
          }),
        );
        return;
      }
      if (url.pathname === '/jwks') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ keys: [rsaJwk] }));
        return;
      }
      if (url.pathname === '/token') {
        const nowSec = Math.floor(Date.now() / 1000);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: `at_${nextSub}`,
            id_token: signRsaJwt(
              {
                iss: idpOrigin,
                sub: nextSub,
                aud: 'iso-client',
                exp: nowSec + 600,
                nonce: lastNonce,
                name: `User ${nextSub}`,
              },
              rsaPair.privateKey,
              { kid: 'rsa-iso-1' },
            ),
            expires_in: 600,
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    const idpOrigin = await listenServer(idp, cleanups);

    const domainWithFixtures: ApiDomainExtension = {
      ...makeDomainExtension(),
      directoryFixtures: {
        departments: [
          {
            deptId: 'dept_fixture',
            parentDeptId: null,
            name: 'Synthetic Fixture Dept',
            ancestorDeptIds: ['dept_fixture'],
            isDeleted: false,
          },
        ],
        users: [
          {
            userId: 'fixture_ghost_user',
            externalProvider: 'mock',
            externalSubjectId: 'fixture_ghost',
            displayName: 'Synthetic Ghost Fixture',
            primaryDeptId: 'dept_fixture',
            status: 'active',
            attributes: { isSynthetic: true },
          },
        ],
      },
    };

    const oidcProvider = createOidcIdentityProvider({
      issuer: idpOrigin,
      clientId: 'iso-client',
      clientSecret: 'iso-secret',
      redirectUri: 'http://127.0.0.1:3000/api/auth/oidc/callback',
      adminSubjectIds: ['oidc:admin_oidc'],
    });

    const lakeDir = makeTempDir(cleanups);
    const platformServer = createPlatformServer({
      domainExtension: domainWithFixtures,
      lakeRoot: lakeDir,
      auth: {
        config: resolveAuthConfigFromEnv({
          AUTH_PROVIDER: 'oidc',
          AUTH_SESSION_SECRET: TEST_SECRET,
          OIDC_ISSUER: idpOrigin,
          OIDC_CLIENT_ID: 'iso-client',
          OIDC_CLIENT_SECRET: 'iso-secret',
          OIDC_REDIRECT_URI: 'http://127.0.0.1:3000/api/auth/oidc/callback',
          PLATFORM_ADMIN_SUBJECT_IDS: 'oidc:admin_oidc',
        }),
        provider: oidcProvider,
      },
      controlPlane: { store: controlPlane },
      orgSync: { store: orgStore, autoReconcile: false },
    });
    const apiOrigin = await listenServer(platformServer, cleanups);

    let lastNonce = '';
    const loginOidcAs = async (sub: string) => {
      nextSub = sub;
      const loginRes = await fetch(`${apiOrigin}/api/auth/oidc/login`, {
        redirect: 'manual',
      });
      assert.equal(loginRes.status, 302);
      const authUrl = new URL(loginRes.headers.get('location')!);
      lastNonce = authUrl.searchParams.get('nonce')!;
      const txCookie = extractCookies(loginRes.headers.getSetCookie());
      const cbRes = await fetch(
        `${apiOrigin}/api/auth/oidc/callback?code=code_${sub}&state=${encodeURIComponent(authUrl.searchParams.get('state')!)}`,
        { redirect: 'manual', headers: { cookie: txCookie } },
      );
      return cbRes;
    };

    // 1) oidc:alice MUST be rejected by allowlist (must NOT match feishu:alice or inherit feishu:alice's platform_admin role)
    const aliceCb = await loginOidcAs('alice');
    assert.equal(aliceCb.status, 302);
    const aliceLoc = aliceCb.headers.get('location') ?? '';
    assert.match(aliceLoc, /auth_error=login_not_allowed/i);

    // 2) oidc:bob IS allowed via cross-linked externalIdentities okta:okta_bob_9 (both callback AND /api/auth/refresh)
    const bobCb = await loginOidcAs('bob');
    assert.equal(bobCb.status, 302);
    const bobLoc = bobCb.headers.get('location') ?? '';
    assert.ok(!bobLoc.includes('auth_error='), `expected bob login allowed, got ${bobLoc}`);
    const bobCookie = extractCookies(bobCb.headers.getSetCookie());
    const bobRefresh = await fetch(`${apiOrigin}/api/auth/refresh`, {
      method: 'POST',
      headers: { cookie: bobCookie, origin: apiOrigin },
    });
    assert.equal(bobRefresh.status, 200);

    // 3) oidc:admin_oidc inspects /api/directory/users and /api/admin/permissions/simulate:
    //    ZERO synthetic directoryFixtures leaked; orgStore real users retain isSynthetic: false
    const adminCb = await loginOidcAs('admin_oidc');
    const adminCookie = extractCookies(adminCb.headers.getSetCookie());
    const adminRefresh = await fetch(`${apiOrigin}/api/auth/refresh`, {
      method: 'POST',
      headers: { cookie: adminCookie, origin: apiOrigin },
    });
    assert.equal(adminRefresh.status, 200);
    const adminToken = ((await adminRefresh.json()) as { accessToken: string }).accessToken;

    const dirRes = await fetch(`${apiOrigin}/api/directory/users`, {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    assert.equal(dirRes.status, 200);
    const dirBody = (await dirRes.json()) as {
      users: Array<{ userId: string; isSynthetic?: boolean }>;
    };
    assert.ok(
      !dirBody.users.some((u) => u.userId === 'fixture_ghost_user'),
      'synthetic directoryFixtures must not leak into real OIDC /api/directory/users',
    );
    const bobEntry = dirBody.users.find((u) => u.userId === 'oidc:bob');
    assert.ok(bobEntry, 'real orgStore user oidc:bob should be present');
    assert.equal(bobEntry.isSynthetic, false);

    // Simulate for synthetic fixture user MUST NOT resolve in OIDC mode
    const simGhostRes = await fetch(
      `${apiOrigin}/api/admin/permissions/simulate?userId=fixture_ghost_user`,
      { headers: { authorization: `Bearer ${adminToken}` } },
    );
    assert.equal(simGhostRes.status, 404);

    // 4) Custom 3rd-party provider uses provider.redirectUri fallback in /api/auth/sso/login
    const customRedirectUri = 'https://custom-host.example.com/api/auth/okta/callback';
    const customProvider: ServerIdentityOrgProvider = {
      providerId: 'okta',
      displayName: 'Okta Enterprise',
      redirectUri: customRedirectUri,
      supportsSso: true,
      supportsOrgSync: false,
      buildAuthorizeUrl: (params) =>
        `https://okta.example.com/oauth2/authorize?redirect_uri=${encodeURIComponent(params.redirectUri)}&state=${encodeURIComponent(params.state)}`,
      exchangeAuthCodeForSession: async () => {
        throw new Error('not invoked in authorize URL test');
      },
    };
    const customRegistry = createAuthProviderRegistry();
    customRegistry.register('okta', () => customProvider);
    const customServer = createPlatformServer({
      domainExtension: makeDomainExtension(),
      lakeRoot: lakeDir,
      auth: {
        config: resolveAuthConfigFromEnv(
          {
            AUTH_PROVIDER: 'okta',
            AUTH_SESSION_SECRET: TEST_SECRET,
          },
          { registry: customRegistry },
        ),
        providerRegistry: customRegistry,
      },
      controlPlane: { store: new InMemoryControlPlaneStore() },
      orgSync: { autoReconcile: false },
    });
    const customOrigin = await listenServer(customServer, cleanups);
    const customLoginRes = await fetch(`${customOrigin}/api/auth/okta/login`, {
      redirect: 'manual',
    });
    assert.equal(customLoginRes.status, 302);
    const customAuthUrl = new URL(customLoginRes.headers.get('location')!);
    assert.equal(customAuthUrl.searchParams.get('redirect_uri'), customRedirectUri);
  });

  test('8. OrgDirectoryUserRecord.externalIdentities parity across Memory/File/Postgres/Bridge stores + externalProvider validation', async () => {
    const tmp = makeTempDir(cleanups);
    const statePath = join(tmp, 'cp-users.json');

    const userRec: OrgDirectoryUserRecord = {
      userId: 'usr_multi_1',
      externalProvider: 'oidc',
      externalSubjectId: 'oidc_sub_1',
      externalIdentities: {
        oidc: 'oidc_sub_1',
        feishu: 'ou_legacy_1',
        okta: 'okta_99',
      },
      displayName: 'Multi Provider User',
      primaryDeptId: 'dept_root',
      deptIds: ['dept_root'],
      ancestorDeptIds: ['dept_root'],
      status: 'active',
      roles: ['platform_user'],
      attributes: { email: 'multi@example.com' },
      permVersion: 2,
      isSynthetic: false,
      lastEventTs: 1_770_000_000,
      lastEventId: 'evt_m1',
    };

    // 1) InMemoryControlPlaneStore
    const memStore = new InMemoryControlPlaneStore();
    await memStore.upsertUser(userRec);
    const memLoaded = await memStore.getUser('usr_multi_1');
    assert.deepEqual(memLoaded?.externalIdentities, userRec.externalIdentities);
    assert.equal((await memStore.getUserByExternalSubject('okta', 'okta_99'))?.userId, 'usr_multi_1');
    assert.equal((await memStore.getUserByExternalSubject('FEISHU', 'ou_legacy_1'))?.userId, 'usr_multi_1');

    // 2) ControlPlaneOrgDirectoryBridge preserves externalIdentities when enqueuing to controlPlane
    const bridgeTarget = new InMemoryControlPlaneStore();
    const bridge = new ControlPlaneOrgDirectoryBridge(bridgeTarget);
    bridge.upsertUser(userRec);
    await bridge.flush();
    const bridgedUser = await bridgeTarget.getUser('usr_multi_1');
    assert.deepEqual(bridgedUser?.externalIdentities, userRec.externalIdentities);
    assert.equal((await bridgeTarget.getUserByExternalSubject('okta', 'okta_99'))?.userId, 'usr_multi_1');

    // 3) FileControlPlaneStore round-trip + malformed externalProvider rejection
    const fileStore1 = new FileControlPlaneStore({ filePath: statePath });
    await fileStore1.upsertUser(userRec);
    const fileStore2 = new FileControlPlaneStore({ filePath: statePath });
    const fileLoaded = await fileStore2.getUser('usr_multi_1');
    assert.deepEqual(fileLoaded?.externalIdentities, userRec.externalIdentities);
    assert.equal((await fileStore2.getUserByExternalSubject('okta', 'okta_99'))?.userId, 'usr_multi_1');

    const badStatePath = join(tmp, 'cp-bad-provider.json');
    const persistedJson = JSON.parse(readFileSync(statePath, 'utf8')) as {
      users: Array<Record<string, unknown>>;
    };
    persistedJson.users[0]!.externalProvider = 'bad provider!';
    writeFileSync(badStatePath, JSON.stringify(persistedJson), 'utf8');
    assert.throws(
      () => new FileControlPlaneStore({ filePath: badStatePath }),
      /malformed user externalProvider/,
    );

    const dirStore = new InMemoryOrgDirectoryStore();
    assert.throws(
      () =>
        dirStore.importSnapshot({
          schemaVersion: 1,
          providerId: 'oidc',
          generatedAt: new Date().toISOString(),
          cursor: null,
          departments: [],
          users: [{ ...userRec, externalProvider: 'bad provider!' }],
          dedupEventIds: [],
        }),
      /malformed users\[0\]\.externalProvider/,
    );

    // 4) PostgresControlPlaneStore upsertUser / getUser / getUserByExternalSubject externalIdentities parity
    const pgUsers = new Map<string, Record<string, unknown>>();
    const stubPgPool: PgPoolLike = {
      async query<Row = Record<string, unknown>>(text: string, values: readonly unknown[] = []) {
        const sql = text.replace(/\s+/g, ' ').trim();
        if (sql.startsWith('INSERT INTO auth.org_user')) {
          const [
            user_id,
            external_provider,
            external_subject_id,
            display_name,
            primary_dept_id,
            dept_ids,
            ancestor_dept_ids,
            status,
            roles,
            attributes,
            perm_version,
            is_synthetic,
            last_event_ts,
            last_event_id,
          ] = values;
          pgUsers.set(String(user_id), {
            user_id,
            external_provider,
            external_subject_id,
            display_name,
            primary_dept_id,
            dept_ids,
            ancestor_dept_ids,
            status,
            roles,
            attributes: typeof attributes === 'string' ? JSON.parse(attributes) : attributes,
            perm_version,
            is_synthetic,
            last_event_ts,
            last_event_id,
          });
          return { rows: [] as Row[], rowCount: 1 };
        }
        if (sql.includes('FROM auth.org_user') && sql.includes('WHERE user_id = $1')) {
          const row = pgUsers.get(String(values[0]));
          return { rows: (row ? [row] : []) as Row[], rowCount: row ? 1 : 0 };
        }
        if (sql.includes('FROM auth.org_user') && sql.includes("attributes->'externalIdentities'->>lower($1)")) {
          const prov = String(values[0]).toLowerCase();
          const subj = String(values[1]);
          const matched = Array.from(pgUsers.values()).find((row) => {
            const attrs = (row.attributes ?? {}) as Record<string, unknown>;
            const extMap = (attrs.externalIdentities ?? {}) as Record<string, string>;
            return (
              (String(row.external_provider).toLowerCase() === prov &&
                String(row.external_subject_id) === subj) ||
              extMap[prov] === subj
            );
          });
          return { rows: (matched ? [matched] : []) as Row[], rowCount: matched ? 1 : 0 };
        }
        return { rows: [] as Row[], rowCount: 0 };
      },
      async withTransaction<T>(fn: (tx: PgPoolLike) => Promise<T>): Promise<T> {
        return fn(stubPgPool);
      },
    };
    const pgStore = new PostgresControlPlaneStore(stubPgPool);
    await pgStore.upsertUser(userRec);
    const pgLoaded = await pgStore.getUser('usr_multi_1');
    assert.deepEqual(pgLoaded?.externalIdentities, userRec.externalIdentities);
    assert.equal(pgLoaded?.attributes?.email, 'multi@example.com');
    assert.equal(pgLoaded?.attributes?.externalIdentities, undefined);
    const pgByOkta = await pgStore.getUserByExternalSubject('OKTA', 'okta_99');
    assert.equal(pgByOkta?.userId, 'usr_multi_1');
    assert.deepEqual(pgByOkta?.externalIdentities, userRec.externalIdentities);
  });
});
