import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  type ApiErrorEnvelope,
  type AuthorizationPdp,
  type CerbosPrincipal,
  type EffectivePermissionsResponse,
  type SavedViewRecord,
  type SavedViewsListResponse,
  type SavedViewUpsertResponse,
} from '@local-bi/contracts';
import {
  AdminBatchAuditsQuerySchema,
  ApiErrorEnvelopeSchema,
  DirectoryUsersQuerySchema,
  EffectivePermissionsResponseSchema,
  HealthzResponseSchema,
  PlatformStatusAuditsQuerySchema,
  ReportRoutineMutateBodySchema,
  SavedViewIdParamsSchema,
  SavedViewReorderRequestSchema,
  SavedViewsListResponseSchema,
  SavedViewUpsertResponseSchema,
  UpsertSavedViewBodySchema,
  type AssertAssignable,
  type AssertTrue,
} from '@local-bi/contracts/schemas';
import { createLogger, createMemoryLogSink } from '@local-bi/logs';
import { hc, type InferResponseType } from 'hono/client';
import { z } from 'zod';
import type { AuthMethod } from '../src/auth/middleware.ts';
import type { PlatformSession } from '../src/auth/session-store.ts';
import { CerbosUnavailableError } from '../src/cerbos/engine.ts';
import { readJsonBody, sendJson } from '../src/server/http-helpers.ts';
import {
  authz,
  createNodeHonoBridge,
  createRoute,
  createTypedPlatformApp,
  registerOpenApiEndpoint,
  TypedHttpError,
  type TypedHttpAuditEntry,
  type TypedHttpAuthResult,
  type TypedHttpAuthzRuntime,
} from '../src/server/http/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));

function makeSession(overrides?: {
  readonly userId?: string;
  readonly isAdmin?: boolean;
  readonly isGuest?: boolean;
}): PlatformSession {
  const isAdmin = overrides?.isAdmin === true;
  const isGuest = overrides?.isGuest === true;
  const now = Date.now();
  return {
    sessionId: isGuest ? 'sid_guest' : isAdmin ? 'sid_admin' : 'sid_user',
    providerId: 'mock',
    clientType: 'WEB',
    status: 'active',
    securityEpoch: 1,
    permVersion: 1,
    permHash: 'perm_hash_test_1',
    createdAtMs: now - 1000,
    expiresAtMs: now + 3_600_000,
    user: {
      userId: overrides?.userId ?? (isGuest ? 'guest' : isAdmin ? 'u_admin' : 'u_analyst'),
      displayName: isGuest ? 'Guest' : isAdmin ? 'Platform Admin' : 'Analyst User',
      departmentId: 'dept_root',
      ancestorDeptIds: ['dept_root'],
      roles: isAdmin ? ['platform_admin', 'platform_user'] : ['platform_user'],
      activeSecurityEpoch: 1,
      permVersion: 1,
      isSynthetic: true,
      ...(isGuest ? { isGuest: true } : {}),
    },
  };
}

function makePrincipal(session: PlatformSession): CerbosPrincipal {
  return {
    id: session.user.userId,
    roles: session.user.roles,
    attr: {
      status: 'active',
      env: 'dev',
      is_synthetic: true,
      primary_dept_id: session.user.departmentId,
      dept_ids: [session.user.departmentId],
      ancestor_dept_ids: session.user.ancestorDeptIds,
      allowed_dept_ids: [session.user.departmentId],
      allowed_agg_dept_ids: [session.user.departmentId],
      allowed_menus: ['overview'],
      delegated_user_ids: [],
      allowed_project_ids: [],
      allow_detail_drilldown: false,
      perm_version: 1,
      security_epoch: 1,
      custom: {},
    },
  };
}

function makeEffectivePermissions(
  userId: string,
  options?: {
    readonly isAdmin?: boolean;
    readonly isGuest?: boolean;
    readonly dataSources?: EffectivePermissionsResponse['dataSources'];
  },
): EffectivePermissionsResponse {
  return {
    ok: true,
    userId,
    isAdmin: options?.isAdmin === true,
    isGuest: options?.isGuest === true,
    loginAllowed: true,
    permHash: 'perm_hash_test_1',
    policyRevision: 7,
    allowedPages: ['overview'],
    variables: {
      mode: 'all',
      allowUnfilteredAll: true,
      allowedValues: [],
    },
    dataSources: options?.dataSources ?? {
      sales: {
        allowed: true,
        mode: 'all',
        allowedValues: [],
        enabled: true,
        actions: ['read'],
      },
      finance: {
        allowed: false,
        mode: 'denied',
        allowedValues: [],
        enabled: false,
        actions: [],
      },
    },
  };
}

function createHeaderAuthRuntime(options?: {
  readonly pdp?: Pick<AuthorizationPdp, 'mode' | 'checkDataSourceAction'>;
  readonly allowedOrigins?: readonly string[];
  readonly cookieSecure?: boolean;
  readonly auditEntries?: TypedHttpAuditEntry[];
}): TypedHttpAuthzRuntime {
  const auditEntries = options?.auditEntries;
  return {
    allowedOrigins: options?.allowedOrigins ?? ['http://localhost'],
    cookieSecure: options?.cookieSecure ?? false,
    ...(options?.pdp ? { pdp: options.pdp } : {}),
    resolveOptionalViewerRole({ request }) {
      const mode = request.headers.get('x-test-auth');
      if (mode === 'admin-cookie' || mode === 'admin-bearer') return 'platform_admin';
      if (mode === 'user-cookie' || mode === 'user-bearer') return 'authenticated';
      return 'anonymous';
    },
    authenticate({ request }): TypedHttpAuthResult {
      const mode = request.headers.get('x-test-auth');
      if (!mode) {
        return {
          ok: false,
          statusCode: 401,
          code: 'AUTH_REQUIRED',
          message: 'Authentication required',
        };
      }
      const authMethod: AuthMethod = mode.endsWith('-bearer') ? 'bearer' : 'cookie';
      if (mode.startsWith('guest')) {
        const session = makeSession({ isGuest: true });
        return {
          ok: true,
          session,
          authMethod,
          isAdmin: false,
          principal: makePrincipal(session),
          effectivePermissions: makeEffectivePermissions(session.user.userId, { isGuest: true }),
        };
      }
      if (mode.startsWith('admin')) {
        const session = makeSession({ isAdmin: true });
        return {
          ok: true,
          session,
          authMethod,
          isAdmin: true,
          principal: makePrincipal(session),
          effectivePermissions: makeEffectivePermissions(session.user.userId, { isAdmin: true }),
        };
      }
      const session = makeSession({ isAdmin: false });
      return {
        ok: true,
        session,
        authMethod,
        isAdmin: false,
        principal: makePrincipal(session),
        effectivePermissions: makeEffectivePermissions(session.user.userId, { isAdmin: false }),
      };
    },
    ...(auditEntries
      ? {
          auditLog(entry) {
            auditEntries.push(entry);
          },
        }
      : {}),
  };
}

async function withHttpServer<T>(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
  fn: (baseUrl: string) => Promise<T>,
): Promise<T> {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch(() => {
      if (!res.headersSent) {
        res.writeHead(500);
        res.end('server error');
      }
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

describe('Shared Zod Contracts (@local-bi/contracts/schemas)', () => {
  test('validates core schemas and rejects prototype pollution & invalid inputs', () => {
    const validUpsert = UpsertSavedViewBodySchema.safeParse({
      scope: 'analytics/overview',
      name: 'Executive KPI View',
      config: { filters: { region: 'apac' }, density: 'compact' },
      orderIndex: 2,
    });
    assert.equal(validUpsert.success, true);

    const pollutedConfig = JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>;
    const rejectedPolluted = UpsertSavedViewBodySchema.safeParse({
      scope: 'analytics/overview',
      name: 'Bad View',
      config: pollutedConfig,
    });
    assert.equal(rejectedPolluted.success, false);

    const nestedPolluted = JSON.parse('{"nested":{"__proto__":{"polluted":true}}}') as Record<
      string,
      unknown
    >;
    assert.equal(
      UpsertSavedViewBodySchema.safeParse({
        scope: 'analytics/overview',
        name: 'Bad Nested View',
        config: nestedPolluted,
      }).success,
      false,
    );

    const duplicateReorder = SavedViewReorderRequestSchema.safeParse({
      scope: 'analytics/overview',
      orderedIds: ['v1', 'v1'],
    });
    assert.equal(duplicateReorder.success, false);

    assert.equal(
      AdminBatchAuditsQuerySchema.safeParse({ limit: '50', status: 'PASSED' }).success,
      true,
    );
    assert.equal(AdminBatchAuditsQuerySchema.safeParse({ limit: '999' }).success, false);
    assert.equal(PlatformStatusAuditsQuerySchema.safeParse({ gate: 'gate_1.rows' }).success, true);
    assert.equal(DirectoryUsersQuerySchema.safeParse({ q: 'alice', limit: '25' }).success, true);
    assert.equal(
      HealthzResponseSchema.safeParse({
        ok: true,
        status: 'ok',
        domainId: 'demo',
        aiEnabled: true,
        checkedAt: '2026-01-01T00:00:00.000Z',
      }).success,
      true,
    );
    assert.equal(
      ReportRoutineMutateBodySchema.safeParse({
        name: 'Daily Digest',
        instruction: 'Summarize top metrics',
        schedule: { frequency: 'daily', time: '09:00', timezone: 'Asia/Shanghai' },
      }).success,
      true,
    );
    assert.equal(
      EffectivePermissionsResponseSchema.safeParse(makeEffectivePermissions('u_1')).success,
      true,
    );
  });
});

describe('Typed OpenAPIHono App, Zod Validation, Logging & Error Redaction', () => {
  test('maps ZodError (body + query) and malformed JSON to canonical 400 ApiErrorEnvelope', async () => {
    const sink = createMemoryLogSink();
    const logger = createLogger({ service: 'test-api', sink, level: 'debug' });
    const app = createTypedPlatformApp({
      domainId: 'demo',
      logger,
      authzRuntime: createHeaderAuthRuntime(),
      defaultValidationErrorCode: 'INVALID_SAVED_VIEW_REQUEST',
    });

    const putViewRoute = createRoute({
      method: 'put',
      path: '/api/saved-views/{id}',
      middleware: [authz({ kind: 'authenticated' })],
      request: {
        params: SavedViewIdParamsSchema,
        body: {
          required: true,
          content: {
            'application/json': {
              schema: UpsertSavedViewBodySchema,
            },
          },
        },
      },
      responses: {
        200: {
          description: 'Upserted view',
          content: { 'application/json': { schema: SavedViewUpsertResponseSchema } },
        },
        400: {
          description: 'Validation error',
          content: { 'application/json': { schema: ApiErrorEnvelopeSchema } },
        },
      },
    });

    app.openapi(putViewRoute, (c) => {
      const { id } = c.req.valid('param');
      const body = c.req.valid('json');
      const now = '2026-01-01T00:00:00.000Z';
      const view: SavedViewRecord = {
        id,
        domainId: 'demo',
        userId: c.get('user')!.userId,
        scope: body.scope,
        name: body.name,
        config: body.config,
        orderIndex: body.orderIndex ?? 0,
        createdAt: now,
        updatedAt: now,
      };
      return c.json({ ok: true as const, view }, 200);
    });

    const enumRoute = createRoute({
      method: 'post',
      path: '/api/enum-check',
      middleware: [authz({ kind: 'authenticated' })],
      request: {
        body: {
          required: true,
          content: {
            'application/json': {
              schema: z.object({ mode: z.enum(['fast', 'safe']) }),
            },
          },
        },
      },
      responses: {
        200: {
          description: 'OK',
          content: { 'application/json': { schema: z.object({ ok: z.literal(true) }) } },
        },
      },
    });
    app.openapi(enumRoute, (c) => c.json({ ok: true as const }, 200));

    // 1. Invalid Zod payload -> canonical 400 ApiErrorEnvelope
    const badBodyRes = await app.request('http://localhost/api/saved-views/view-1', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        'x-test-auth': 'user-bearer',
        'x-request-id': 'req-validation-1',
      },
      body: JSON.stringify({ scope: 'bad scope with spaces', name: '', config: {} }),
    });
    assert.equal(badBodyRes.status, 400);
    assert.equal(badBodyRes.headers.get('x-request-id'), 'req-validation-1');
    assert.equal(badBodyRes.headers.get('cache-control'), 'no-store');
    assert.match(badBodyRes.headers.get('vary') ?? '', /Cookie/);
    assert.match(badBodyRes.headers.get('vary') ?? '', /Authorization/);

    const badBodyJson = (await badBodyRes.json()) as ApiErrorEnvelope;
    assert.equal(ApiErrorEnvelopeSchema.safeParse(badBodyJson).success, true);
    assert.equal(badBodyJson.ok, false);
    assert.equal(badBodyJson.code, 'INVALID_SAVED_VIEW_REQUEST');
    assert.ok(badBodyJson.message.length > 0);

    // 2. Malformed JSON syntax -> canonical 400 ApiErrorEnvelope
    const malformedRes = await app.request('http://localhost/api/saved-views/view-1', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        'x-test-auth': 'user-bearer',
      },
      body: '{"scope": "ok", broken',
    });
    assert.equal(malformedRes.status, 400);
    const malformedJson = (await malformedRes.json()) as ApiErrorEnvelope;
    assert.equal(malformedJson.ok, false);
    assert.equal(malformedJson.code, 'INVALID_SAVED_VIEW_REQUEST');

    // Verify enum validation does not echo raw untrusted received values
    const badEnumRes = await app.request('http://localhost/api/enum-check', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-test-auth': 'user-bearer',
      },
      body: JSON.stringify({ mode: 'UNTRUSTED_SECRET_ENUM_VALUE_98765' }),
    });
    assert.equal(badEnumRes.status, 400);
    const badEnumJson = (await badEnumRes.json()) as ApiErrorEnvelope;
    assert.ok(!badEnumJson.message.includes('UNTRUSTED_SECRET_ENUM_VALUE_98765'));

    // 3. Valid payload -> 200 + protected JSON default headers
    const okRes = await app.request('http://localhost/api/saved-views/view-1', {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        'x-test-auth': 'user-bearer',
      },
      body: JSON.stringify({
        scope: 'sales/overview',
        name: 'Q4 Summary',
        config: { tab: 'kpi' },
      }),
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get('cache-control'), 'no-store');
    assert.match(okRes.headers.get('vary') ?? '', /Cookie/);
    assert.match(okRes.headers.get('vary') ?? '', /Authorization/);
    const okJson = (await okRes.json()) as SavedViewUpsertResponse;
    assert.equal(okJson.ok, true);
    assert.equal(okJson.view.id, 'view-1');
  });

  test('redacts secrets in unhandled errors and binds requestId + logger to context', async () => {
    const sink = createMemoryLogSink();
    const logger = createLogger({ service: 'test-api', sink, level: 'info' });
    const app = createTypedPlatformApp({
      domainId: 'demo',
      logger,
      authzRuntime: createHeaderAuthRuntime(),
    });

    app.get('/api/boom', authz({ kind: 'authenticated' }), (c) => {
      c.get('logger').info('before_boom', { step: 1 });
      throw new Error(
        'DB connect failed: postgres://admin:SuperSecretPass123@db.internal:5432/bi Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.abc123456789',
      );
    });

    app.get('/api/typed-err', authz({ kind: 'authenticated' }), () => {
      throw new TypedHttpError(
        409,
        'IMMUTABLE_VERSION_CONFLICT',
        'Conflict using Authorization: Bearer topsecretvalue12345',
      );
    });

    const res = await app.request('http://localhost/api/boom', {
      headers: {
        'x-test-auth': 'user-bearer',
        'x-request-id': 'req-boom-42',
      },
    });
    assert.equal(res.status, 500);
    assert.equal(res.headers.get('x-request-id'), 'req-boom-42');
    const body = (await res.json()) as ApiErrorEnvelope;
    assert.deepEqual(body, {
      ok: false,
      code: 'CONTROL_PLANE_UNAVAILABLE',
      message: 'Internal platform error',
    });

    // Verify logger captured requestId and redacted every secret token
    const serializedLogs = JSON.stringify(sink.entries);
    assert.ok(serializedLogs.includes('req-boom-42'));
    assert.ok(!serializedLogs.includes('SuperSecretPass123'));
    assert.ok(!serializedLogs.includes('eyJhbGciOiJIUzI1NiJ9'));

    const typedRes = await app.request('http://localhost/api/typed-err', {
      headers: { 'x-test-auth': 'user-bearer' },
    });
    assert.equal(typedRes.status, 409);
    const typedBody = (await typedRes.json()) as ApiErrorEnvelope;
    assert.equal(typedBody.code, 'IMMUTABLE_VERSION_CONFLICT');
    assert.ok(!typedBody.message.includes('topsecretvalue12345'));
  });
});

describe('Declarative authz(...) Middleware (all 4 levels + CSRF + PDP + Audit)', () => {
  test('public level attaches viewerRole without requiring session or Vary', async () => {
    const app = createTypedPlatformApp({
      authzRuntime: createHeaderAuthRuntime(),
    });
    app.get('/api/public-ping', authz({ kind: 'public' }), (c) =>
      c.json({ ok: true, viewerRole: c.get('viewerRole'), requestId: c.get('requestId') }),
    );

    const anonRes = await app.request('http://localhost/api/public-ping');
    assert.equal(anonRes.status, 200);
    assert.equal(anonRes.headers.get('vary'), null);
    const anonJson = (await anonRes.json()) as { ok: boolean; viewerRole: string };
    assert.equal(anonJson.ok, true);
    assert.equal(anonJson.viewerRole, 'anonymous');

    const adminRes = await app.request('http://localhost/api/public-ping', {
      headers: { 'x-test-auth': 'admin-bearer' },
    });
    assert.equal(adminRes.status, 200);
    const adminJson = (await adminRes.json()) as { ok: boolean; viewerRole: string };
    assert.equal(adminJson.viewerRole, 'platform_admin');
  });

  test('authenticated level enforces session, guest policy, CSRF on mutations, and Bearer bypass', async () => {
    const auditEntries: TypedHttpAuditEntry[] = [];
    const app = createTypedPlatformApp({
      authzRuntime: createHeaderAuthRuntime({ auditEntries }),
    });

    app.get('/api/protected', authz({ kind: 'authenticated' }), (c) =>
      c.json({ ok: true, userId: c.get('user')!.userId }),
    );
    app.get('/api/guest-ok', authz({ kind: 'authenticated', allowGuest: true }), (c) =>
      c.json({ ok: true, userId: c.get('user')!.userId }),
    );
    for (const method of ['post', 'put', 'patch', 'delete'] as const) {
      app[method]('/api/mutate', authz({ kind: 'authenticated' }), (c) =>
        c.json({ ok: true, method: c.req.method }),
      );
    }

    // Unauthenticated -> 401
    const unauth = await app.request('http://localhost/api/protected');
    assert.equal(unauth.status, 401);
    const unauthBody = (await unauth.json()) as ApiErrorEnvelope;
    assert.equal(unauthBody.ok, false);
    assert.equal(unauthBody.code, 'AUTH_REQUIRED');

    // Guest rejected when allowGuest is false, allowed when true
    const guestDenied = await app.request('http://localhost/api/protected', {
      headers: { 'x-test-auth': 'guest-cookie' },
    });
    assert.equal(guestDenied.status, 403);
    assert.equal(((await guestDenied.json()) as ApiErrorEnvelope).code, 'FORBIDDEN');

    const guestAllowed = await app.request('http://localhost/api/guest-ok', {
      headers: { 'x-test-auth': 'guest-cookie' },
    });
    assert.equal(guestAllowed.status, 200);

    // Mutating methods (POST/PUT/PATCH/DELETE) enforce CSRF when cookie-authenticated
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const missingOrigin = await app.request('http://localhost/api/mutate', {
        method,
        headers: {
          'x-test-auth': 'user-cookie',
          cookie: 'bi_sid=fake',
        },
      });
      assert.equal(missingOrigin.status, 403);
      assert.equal(((await missingOrigin.json()) as ApiErrorEnvelope).code, 'INVALID_CSRF_ORIGIN');

      const crossOrigin = await app.request('http://localhost/api/mutate', {
        method,
        headers: {
          'x-test-auth': 'user-cookie',
          origin: 'https://evil.example',
        },
      });
      assert.equal(crossOrigin.status, 403);
      assert.equal(((await crossOrigin.json()) as ApiErrorEnvelope).code, 'INVALID_CSRF_ORIGIN');

      const sameOrigin = await app.request('http://localhost/api/mutate', {
        method,
        headers: {
          'x-test-auth': 'user-cookie',
          origin: 'http://localhost',
        },
      });
      assert.equal(sameOrigin.status, 200);

      // Bearer auth bypasses CSRF without Origin/Referer
      const bearerOk = await app.request('http://localhost/api/mutate', {
        method,
        headers: {
          'x-test-auth': 'user-bearer',
          authorization: 'Bearer dummy-jwt',
        },
      });
      assert.equal(bearerOk.status, 200);
    }

    assert.equal(
      auditEntries.some((entry) => entry.eventAction === 'HTTP_CSRF_DENIED'),
      true,
    );

    // Hardened CSRF checks: missing Host must NOT fall back to request.url, and duplicate Sec-Fetch-Site must be rejected
    const strictApp = createTypedPlatformApp({
      authzRuntime: createHeaderAuthRuntime({ allowedOrigins: ['https://app.internal'] }),
    });
    strictApp.post('/api/mutate', authz({ kind: 'authenticated' }), (c) => c.json({ ok: true }));

    const forgedUrlOrigin = await strictApp.request('https://evil.example/api/mutate', {
      method: 'POST',
      headers: {
        'x-test-auth': 'user-cookie',
        origin: 'https://evil.example',
      },
    });
    assert.equal(forgedUrlOrigin.status, 403);
    assert.equal(((await forgedUrlOrigin.json()) as ApiErrorEnvelope).code, 'INVALID_CSRF_ORIGIN');

    const dupSecFetchSite = await strictApp.request('https://app.internal/api/mutate', {
      method: 'POST',
      headers: {
        'x-test-auth': 'user-cookie',
        origin: 'https://app.internal',
        'sec-fetch-site': 'same-origin, cross-site',
      },
    });
    assert.equal(dupSecFetchSite.status, 403);
    assert.equal(((await dupSecFetchSite.json()) as ApiErrorEnvelope).code, 'INVALID_CSRF_ORIGIN');
  });

  test('admin level returns 401/403 with audit hook and injects principal + session', async () => {
    const auditEntries: TypedHttpAuditEntry[] = [];
    const app = createTypedPlatformApp({
      authzRuntime: createHeaderAuthRuntime({ auditEntries }),
    });
    app.get('/api/admin/check', authz({ kind: 'admin', resourceKind: 'security_epoch' }), (c) =>
      c.json({
        ok: true,
        principalId: c.get('principal')!.id,
        sessionId: c.get('session')!.sessionId,
        isAdmin: c.get('isAdmin'),
      }),
    );

    const unauth = await app.request('http://localhost/api/admin/check');
    assert.equal(unauth.status, 401);

    const nonAdmin = await app.request('http://localhost/api/admin/check', {
      headers: { 'x-test-auth': 'user-bearer' },
    });
    assert.equal(nonAdmin.status, 403);
    assert.equal(((await nonAdmin.json()) as ApiErrorEnvelope).code, 'FORBIDDEN');
    assert.equal(auditEntries.length, 1);
    assert.equal(auditEntries[0]?.actorUserId, 'u_analyst');
    assert.equal(auditEntries[0]?.eventAction, 'ADMIN_ACCESS_DENIED');
    assert.equal(auditEntries[0]?.channel, 'ADMIN_API');
    assert.equal(auditEntries[0]?.resourceKind, 'security_epoch');
    assert.equal(auditEntries[0]?.decision, 'DENY');

    const adminOk = await app.request('http://localhost/api/admin/check', {
      headers: { 'x-test-auth': 'admin-bearer' },
    });
    assert.equal(adminOk.status, 200);
    assert.deepEqual(await adminOk.json(), {
      ok: true,
      principalId: 'u_admin',
      sessionId: 'sid_admin',
      isAdmin: true,
    });
  });

  test('dataSource level supports PDP allow, PDP deny, local fallback, and 503 CERBOS_UNAVAILABLE', async () => {
    const auditEntries: TypedHttpAuditEntry[] = [];
    let pdpBehavior: 'allow' | 'deny' | 'unavailable' = 'allow';
    const mockPdp: Pick<AuthorizationPdp, 'mode' | 'checkDataSourceAction'> = {
      mode: 'http',
      async checkDataSourceAction(input) {
        if (pdpBehavior === 'unavailable') {
          throw new CerbosUnavailableError('Cerbos sidecar unreachable');
        }
        return {
          allowed: pdpBehavior === 'allow',
          dataSourceKey: input.dataSourceKey,
          action: input.action,
          reason: pdpBehavior === 'allow' ? 'action_permitted' : 'action_not_permitted',
        };
      },
    };

    const app = createTypedPlatformApp({
      authzRuntime: createHeaderAuthRuntime({ pdp: mockPdp, auditEntries }),
    });
    app.post(
      '/api/ds/sales',
      authz({ kind: 'dataSource', dataSourceKey: 'sales', action: 'create' }),
      (c) =>
        c.json({
          ok: true,
          decision: c.get('dataSourceDecision'),
        }),
    );

    // 1. Allow
    pdpBehavior = 'allow';
    const allowedRes = await app.request('http://localhost/api/ds/sales', {
      method: 'POST',
      headers: { 'x-test-auth': 'user-bearer' },
    });
    assert.equal(allowedRes.status, 200);

    // 2. Deny -> 403 + audit
    pdpBehavior = 'deny';
    const deniedRes = await app.request('http://localhost/api/ds/sales', {
      method: 'POST',
      headers: { 'x-test-auth': 'user-bearer' },
    });
    assert.equal(deniedRes.status, 403);
    assert.equal(((await deniedRes.json()) as ApiErrorEnvelope).code, 'FORBIDDEN');
    assert.equal(auditEntries.at(-1)?.eventAction, 'DATA_SOURCE_ACCESS_DENIED');
    assert.equal(auditEntries.at(-1)?.decision, 'DENY');
    assert.equal(auditEntries.at(-1)?.resourceKind, 'sales');

    // 3. CerbosUnavailableError -> 503 CERBOS_UNAVAILABLE + audit
    pdpBehavior = 'unavailable';
    const unavailableRes = await app.request('http://localhost/api/ds/sales', {
      method: 'POST',
      headers: { 'x-test-auth': 'user-bearer' },
    });
    assert.equal(unavailableRes.status, 503);
    assert.equal(((await unavailableRes.json()) as ApiErrorEnvelope).code, 'CERBOS_UNAVAILABLE');
    assert.equal(auditEntries.at(-1)?.eventAction, 'DATA_SOURCE_PDP_UNAVAILABLE');
    assert.equal(auditEntries.at(-1)?.decision, 'DENY');
    assert.equal(auditEntries.at(-1)?.resourceKind, 'sales');

    // 4. Local fallback without PDP
    const localApp = createTypedPlatformApp({
      authzRuntime: createHeaderAuthRuntime(),
    });
    localApp.get(
      '/api/local-sales',
      authz({ kind: 'dataSource', dataSourceKey: 'sales', action: 'read' }),
      (c) => c.json({ ok: true }),
    );
    localApp.get(
      '/api/local-finance',
      authz({ kind: 'dataSource', dataSourceKey: 'finance', action: 'read' }),
      (c) => c.json({ ok: true }),
    );
    localApp.get(
      '/api/guest-ds-read',
      authz({ kind: 'dataSource', dataSourceKey: 'sales', action: 'read', allowGuest: true }),
      (c) => c.json({ ok: true, viewerRole: c.get('viewerRole') }),
    );
    localApp.post(
      '/api/guest-ds-write',
      authz({ kind: 'dataSource', dataSourceKey: 'sales', action: 'create', allowGuest: true }),
      (c) => c.json({ ok: true }),
    );

    assert.equal(
      (
        await localApp.request('http://localhost/api/local-sales', {
          headers: { 'x-test-auth': 'user-bearer' },
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await localApp.request('http://localhost/api/local-finance', {
          headers: { 'x-test-auth': 'user-bearer' },
        })
      ).status,
      403,
    );

    // 5. Guest isolation on dataSource routes (denied by default; opt-in read-only keeps viewerRole=anonymous)

    const guestDefaultDenied = await localApp.request('http://localhost/api/local-sales', {
      headers: { 'x-test-auth': 'guest-bearer' },
    });
    assert.equal(guestDefaultDenied.status, 403);

    const guestOptInRead = await localApp.request('http://localhost/api/guest-ds-read', {
      headers: { 'x-test-auth': 'guest-bearer' },
    });
    assert.equal(guestOptInRead.status, 200);
    assert.deepEqual(await guestOptInRead.json(), { ok: true, viewerRole: 'anonymous' });

    const guestOptInWrite = await localApp.request('http://localhost/api/guest-ds-write', {
      method: 'POST',
      headers: { 'x-test-auth': 'guest-bearer' },
    });
    assert.equal(guestOptInWrite.status, 403);

    // 6. externalActionAllowMap is enforced even when PDP returns allow
    const allowAllPdp: Pick<AuthorizationPdp, 'mode' | 'checkDataSourceAction'> = {
      mode: 'http',
      async checkDataSourceAction(input) {
        return {
          allowed: true,
          dataSourceKey: input.dataSourceKey,
          action: input.action,
          reason: 'action_permitted',
        };
      },
    };
    const restrictedRuntime: TypedHttpAuthzRuntime = {
      pdp: allowAllPdp,
      authenticate() {
        const session = makeSession({ isAdmin: false });
        return {
          ok: true,
          session,
          authMethod: 'bearer',
          isAdmin: false,
          principal: makePrincipal(session),
          effectivePermissions: makeEffectivePermissions(session.user.userId),
          externalActionAllowMap: new Map([['sales', new Set(['read'])]]),
        };
      },
    };
    const restrictedApp = createTypedPlatformApp({ authzRuntime: restrictedRuntime });
    restrictedApp.post(
      '/api/ds/restricted',
      authz({ kind: 'dataSource', dataSourceKey: 'sales', action: 'create' }),
      (c) => c.json({ ok: true }),
    );
    const restrictedRes = await restrictedApp.request('http://localhost/api/ds/restricted', {
      method: 'POST',
    });
    assert.equal(restrictedRes.status, 403);
  });
});

describe('Node Strangler-Fig Bridge (createNodeHonoBridge)', () => {
  test('handles matched routes and leaves unmatched POST & fast-path body streams untouched', async () => {
    const app = createTypedPlatformApp({
      authzRuntime: createHeaderAuthRuntime(),
    });
    const echoRoute = createRoute({
      method: 'post',
      path: '/api/typed-echo',
      middleware: [authz({ kind: 'authenticated' })],
      request: {
        body: {
          required: true,
          content: {
            'application/json': {
              schema: z.object({ message: z.string().min(1) }),
            },
          },
        },
      },
      responses: {
        200: {
          description: 'Echo',
          content: {
            'application/json': {
              schema: z.object({ ok: z.literal(true), echoed: z.string() }),
            },
          },
        },
      },
    });
    app.openapi(echoRoute, (c) => {
      const body = c.req.valid('json');
      c.header('X-Typed-Bridge', 'matched');
      return c.json({ ok: true as const, echoed: body.message }, 200);
    });

    const bridge = createNodeHonoBridge(app);
    const bridgeResults: Array<{ path: string; method: string; handled: boolean }> = [];

    await withHttpServer(
      async (req, res) => {
        const method = req.method ?? 'GET';
        const reqPath = new URL(req.url ?? '/', 'http://localhost').pathname;
        const handled = await bridge(req, res);
        bridgeResults.push({ path: reqPath, method, handled });
        if (handled) {
          return;
        }
        // Legacy fallback reads full request body stream (proves bridge did NOT drain req!)
        if (method === 'POST') {
          const parsedBody = await readJsonBody(req);
          sendJson(res, 200, { legacy: true, path: reqPath, received: parsedBody });
          return;
        }
        sendJson(res, 200, { legacy: true, path: reqPath });
      },
      async (baseUrl) => {
        // 1. Matched typed POST route -> returns true with exact status/headers/JSON
        const matchedRes = await fetch(`${baseUrl}/api/typed-echo`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-test-auth': 'user-bearer',
            'x-request-id': 'req-node-1',
          },
          body: JSON.stringify({ message: 'hello-strangler' }),
        });
        assert.equal(matchedRes.status, 200);
        assert.equal(matchedRes.headers.get('x-typed-bridge'), 'matched');
        assert.equal(matchedRes.headers.get('x-request-id'), 'req-node-1');
        assert.equal(matchedRes.headers.get('cache-control'), 'no-store');
        assert.deepEqual(await matchedRes.json(), { ok: true, echoed: 'hello-strangler' });

        // 2. Unmatched legacy POST route -> returns false, legacy reads full body intact
        const legacyPayload = {
          action: 'legacy-write',
          items: Array.from({ length: 50 }, (_, i) => i),
        };
        const unmatchedPostRes = await fetch(`${baseUrl}/api/legacy-endpoint`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(legacyPayload),
        });
        assert.equal(unmatchedPostRes.status, 200);
        assert.deepEqual(await unmatchedPostRes.json(), {
          legacy: true,
          path: '/api/legacy-endpoint',
          received: legacyPayload,
        });

        // 3. Method mismatch on registered path -> returns false, falls through cleanly
        const methodMismatchRes = await fetch(`${baseUrl}/api/typed-echo`, { method: 'GET' });
        assert.equal(methodMismatchRes.status, 200);
        assert.deepEqual(await methodMismatchRes.json(), {
          legacy: true,
          path: '/api/typed-echo',
        });

        // 4. Fast-path bypasses (/mcp POST & /slices/* GET) -> never intercepted or drained
        const mcpRes = await fetch(`${baseUrl}/mcp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
        });
        assert.equal(mcpRes.status, 200);
        assert.deepEqual(await mcpRes.json(), {
          legacy: true,
          path: '/mcp',
          received: { jsonrpc: '2.0', id: 1, method: 'ping' },
        });

        const sliceRes = await fetch(`${baseUrl}/slices/v1/sales.parquet`);
        assert.equal(sliceRes.status, 200);
        assert.deepEqual(await sliceRes.json(), {
          legacy: true,
          path: '/slices/v1/sales.parquet',
        });
      },
    );

    assert.deepEqual(bridgeResults, [
      { path: '/api/typed-echo', method: 'POST', handled: true },
      { path: '/api/legacy-endpoint', method: 'POST', handled: false },
      { path: '/api/typed-echo', method: 'GET', handled: false },
      { path: '/mcp', method: 'POST', handled: false },
      { path: '/slices/v1/sales.parquet', method: 'GET', handled: false },
    ]);
  });

  test('does not attach data listeners or flow unmatched synthetic IncomingMessage streams', async () => {
    const app = createTypedPlatformApp();
    app.get('/api/only-this', (c) => c.json({ ok: true }));
    const bridge = createNodeHonoBridge(app);

    const syntheticReq = Readable.from(['{"untouched":true}']) as unknown as IncomingMessage;
    syntheticReq.method = 'POST';
    syntheticReq.url = '/api/unmatched-stream';
    syntheticReq.headers = { 'content-type': 'application/json', host: 'localhost' };

    const dummyRes = {} as ServerResponse;
    const handled = await bridge(syntheticReq, dummyRes);
    assert.equal(handled, false);
    assert.equal((syntheticReq as unknown as Readable).readableFlowing, null);
    assert.equal((syntheticReq as unknown as Readable).listenerCount('data'), 0);

    // Stream can still be consumed in full by downstream legacy handler
    const parsed = await readJsonBody(syntheticReq);
    assert.deepEqual(parsed, { untouched: true });
  });
});

function createAppWithOpenApi(runtimeEnv: string, auditEntries?: TypedHttpAuditEntry[]) {
  const app = createTypedPlatformApp({
    domainId: 'demo',
    runtimeEnv,
    authzRuntime: createHeaderAuthRuntime({ auditEntries }),
  });
  const listRoute = createRoute({
    method: 'get',
    path: '/api/saved-views',
    description:
      'Lists saved views (must redact Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.sig12345678)',
    middleware: [authz({ kind: 'authenticated' })],
    responses: {
      200: {
        description: 'Saved views list',
        content: { 'application/json': { schema: SavedViewsListResponseSchema } },
      },
    },
  });
  const upsertRoute = createRoute({
    method: 'put',
    path: '/api/saved-views/{id}',
    middleware: [authz({ kind: 'authenticated' })],
    request: {
      params: SavedViewIdParamsSchema,
      body: {
        required: true,
        content: { 'application/json': { schema: UpsertSavedViewBodySchema } },
      },
    },
    responses: {
      200: {
        description: 'Upsert saved view',
        content: { 'application/json': { schema: SavedViewUpsertResponseSchema } },
      },
    },
  });
  app.openapi(listRoute, (c) => c.json({ ok: true as const, views: [] }, 200));
  app.openapi(upsertRoute, (c) => {
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');
    return c.json(
      {
        ok: true as const,
        view: {
          id,
          userId: c.get('user')!.userId,
          scope: body.scope,
          name: body.name,
          config: body.config,
          orderIndex: body.orderIndex ?? 0,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      },
      200,
    );
  });
  registerOpenApiEndpoint(app, {
    runtimeEnv,
    title: 'Test Platform API',
    version: '2.0.0',
  });
  return app;
}

describe('OpenAPI 3.1 Endpoint Generation & Production Admin Gating', () => {

  test('serves OpenAPI 3.1 JSON in development and preview with secret redaction', async () => {
    for (const env of ['development', 'preview']) {
      const app = createAppWithOpenApi(env);
      const res = await app.request('http://localhost/api/openapi.json');
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      const doc = (await res.json()) as {
        openapi: string;
        info: { title: string; version: string };
        paths: Record<string, { get?: { description?: string } }>;
        components?: { securitySchemes?: Record<string, unknown> };
      };
      assert.equal(doc.openapi, '3.1.0');
      assert.equal(doc.info.title, 'Test Platform API');
      assert.ok(doc.paths['/api/saved-views']);
      assert.ok(doc.paths['/api/saved-views/{id}']);
      assert.ok(doc.components?.securitySchemes?.bearerAuth);
      assert.ok(doc.components?.securitySchemes?.cookieAuth);
      assert.ok(!JSON.stringify(doc).includes('eyJhbGciOiJIUzI1NiJ9'));
    }
  });

  test('fails closed in production and unknown environments (admin-only)', async () => {
    for (const env of ['production', 'staging', '']) {
      const auditEntries: TypedHttpAuditEntry[] = [];
      const app = createAppWithOpenApi(env, auditEntries);

      const unauth = await app.request('http://localhost/api/openapi.json');
      assert.equal(unauth.status, 401);

      const nonAdmin = await app.request('http://localhost/api/openapi.json', {
        headers: { 'x-test-auth': 'user-bearer' },
      });
      assert.equal(nonAdmin.status, 403);
      assert.equal(
        auditEntries.some((entry) => entry.eventAction === 'ADMIN_ACCESS_DENIED'),
        true,
      );

      const adminRes = await app.request('http://localhost/api/openapi.json', {
        headers: { 'x-test-auth': 'admin-bearer' },
      });
      assert.equal(adminRes.status, 200);
      assert.match(adminRes.headers.get('vary') ?? '', /Cookie/);
      assert.match(adminRes.headers.get('vary') ?? '', /Authorization/);
      const doc = (await adminRes.json()) as { openapi: string };
      assert.equal(doc.openapi, '3.1.0');
    }
  });
});

describe('Compile-Time Hono RPC Client (hc<typeof app>) Inference', () => {
  test('infers request & response types end-to-end from OpenAPIHono routes', async () => {
    const listViewsRoute = createRoute({
      method: 'get',
      path: '/api/saved-views',
      responses: {
        200: {
          description: 'List saved views',
          content: { 'application/json': { schema: SavedViewsListResponseSchema } },
        },
      },
    });

    const upsertViewRoute = createRoute({
      method: 'put',
      path: '/api/saved-views/{id}',
      request: {
        params: SavedViewIdParamsSchema,
        body: {
          required: true,
          content: { 'application/json': { schema: UpsertSavedViewBodySchema } },
        },
      },
      responses: {
        200: {
          description: 'Upsert saved view',
          content: { 'application/json': { schema: SavedViewUpsertResponseSchema } },
        },
      },
    });

    const rpcApp = createTypedPlatformApp()
      .openapi(listViewsRoute, (c) =>
        c.json(
          {
            ok: true as const,
            views: [
              {
                id: 'v1',
                userId: 'u_1',
                scope: 'overview',
                name: 'Default',
                config: {},
                orderIndex: 0,
                createdAt: '2026-01-01T00:00:00.000Z',
                updatedAt: '2026-01-01T00:00:00.000Z',
              },
            ],
          },
          200,
        ),
      )
      .openapi(upsertViewRoute, (c) => {
        const { id } = c.req.valid('param');
        const body = c.req.valid('json');
        return c.json(
          {
            ok: true as const,
            view: {
              id,
              userId: 'u_1',
              scope: body.scope,
              name: body.name,
              config: body.config,
              orderIndex: body.orderIndex ?? 0,
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z',
            },
          },
          200,
        );
      });

    const client = hc<typeof rpcApp>('http://localhost', {
      fetch: (input: RequestInfo | URL, init?: RequestInit) =>
        Promise.resolve(rpcApp.request(input, init)),
    });

    type ListResType = InferResponseType<(typeof client.api)['saved-views']['$get'], 200>;
    type UpsertResType = InferResponseType<(typeof client.api)['saved-views'][':id']['$put'], 200>;
    const assertListAssignable: AssertTrue<AssertAssignable<ListResType, SavedViewsListResponse>> =
      true;
    const assertUpsertAssignable: AssertTrue<
      AssertAssignable<UpsertResType, SavedViewUpsertResponse>
    > = true;
    assert.equal(assertListAssignable && assertUpsertAssignable, true);

    const listRes = await client.api['saved-views'].$get();
    assert.equal(listRes.status, 200);
    const listData = await listRes.json();
    assert.equal(listData.ok, true);
    assert.equal(listData.views[0]?.id, 'v1');

    const putRes = await client.api['saved-views'][':id'].$put({
      param: { id: 'v2' },
      json: {
        scope: 'overview',
        name: 'Updated View',
        config: { sort: 'desc' },
      },
    });
    assert.equal(putRes.status, 200);
    const putData = await putRes.json();
    assert.equal(putData.ok, true);
    assert.equal(putData.view.name, 'Updated View');
  });
});

describe('Import Graph Hygiene (Zero Cycles, Zero Runtime Coupling, Tree-Shakeable Schemas)', () => {
  const IMPORT_RE =
    /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;

  function collectImports(filePath: string): string[] {
    const content = readFileSync(filePath, 'utf-8');
    const imports: string[] = [];
    let match: RegExpExecArray | null;
    IMPORT_RE.lastIndex = 0;
    while ((match = IMPORT_RE.exec(content)) !== null) {
      if (match[1]) {
        imports.push(match[1]);
      }
    }
    return imports;
  }

  test('server/http modules have zero import cycles and never import server/runtime.ts or routes', () => {
    const httpDir = path.resolve(TEST_DIR, '../src/server/http');
    const files = readdirSync(httpDir)
      .filter((f) => f.endsWith('.ts'))
      .map((f) => path.join(httpDir, f));

    const adjacency = new Map<string, string[]>();
    for (const file of files) {
      const specs = collectImports(file);
      const localTargets: string[] = [];
      for (const spec of specs) {
        assert.doesNotMatch(spec, /\/runtime(\.ts|\/|$)/);
        assert.ok(!spec.includes('create-platform-server'));
        assert.doesNotMatch(spec, /\/routes(\/|$)/);
        if (spec.startsWith('./') || spec.startsWith('../')) {
          const resolved = path.resolve(path.dirname(file), spec);
          if (resolved.startsWith(httpDir)) {
            localTargets.push(resolved);
          }
        }
      }
      adjacency.set(file, localTargets);
    }

    const state = new Map<string, 'visiting' | 'visited'>();
    const visit = (node: string, stack: string[]) => {
      state.set(node, 'visiting');
      for (const next of adjacency.get(node) ?? []) {
        if (state.get(next) === 'visiting') {
          throw new Error(`Circular import detected: ${[...stack, next].join(' -> ')}`);
        }
        if (!state.has(next)) {
          visit(next, [...stack, next]);
        }
      }
      state.set(node, 'visited');
    };
    for (const file of files) {
      if (!state.has(file)) {
        visit(file, [file]);
      }
    }
    assert.ok(files.length >= 6);
  });

  test('contracts/src/schemas modules never import server-only Hono packages and have zero cycles', () => {
    const schemasDir = path.resolve(TEST_DIR, '../../contracts/src/schemas');
    const files = readdirSync(schemasDir)
      .filter((f) => f.endsWith('.ts'))
      .map((f) => path.join(schemasDir, f));

    const adjacency = new Map<string, string[]>();
    for (const file of files) {
      const specs = collectImports(file);
      const localTargets: string[] = [];
      for (const spec of specs) {
        assert.doesNotMatch(spec, /^hono(\/|$)/);
        assert.doesNotMatch(spec, /^@hono\//);
        if (spec.startsWith('./')) {
          localTargets.push(path.resolve(path.dirname(file), spec));
        }
      }
      adjacency.set(file, localTargets);
    }

    const state = new Map<string, 'visiting' | 'visited'>();
    const visit = (node: string, stack: string[]) => {
      state.set(node, 'visiting');
      for (const next of adjacency.get(node) ?? []) {
        if (state.get(next) === 'visiting') {
          throw new Error(`Circular schema import detected: ${[...stack, next].join(' -> ')}`);
        }
        if (!state.has(next)) {
          visit(next, [...stack, next]);
        }
      }
      state.set(node, 'visited');
    };
    for (const file of files) {
      if (!state.has(file)) {
        visit(file, [file]);
      }
    }
    assert.ok(files.length >= 8);
  });
});
