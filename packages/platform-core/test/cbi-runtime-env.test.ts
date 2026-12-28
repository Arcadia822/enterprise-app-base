import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createPlatformServer, resolveAuthConfigFromEnv, resolveRuntimeEnv } from '../src/index.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

describe('resolveRuntimeEnv', () => {
  test('prefers APP_ENV > BI_ENV > SENTRY_ENVIRONMENT > NODE_ENV > development', () => {
    assert.equal(
      resolveRuntimeEnv({
        APP_ENV: 'preview',
        BI_ENV: 'prod',
        SENTRY_ENVIRONMENT: 'staging',
        NODE_ENV: 'production',
      }),
      'preview',
    );
    assert.equal(
      resolveRuntimeEnv({
        APP_ENV: '   ',
        BI_ENV: 'prod',
        SENTRY_ENVIRONMENT: 'staging',
        NODE_ENV: 'production',
      }),
      'prod',
    );
    assert.equal(
      resolveRuntimeEnv({
        SENTRY_ENVIRONMENT: 'preview',
        NODE_ENV: 'production',
      }),
      'preview',
    );
    assert.equal(resolveRuntimeEnv({ NODE_ENV: 'production' }), 'production');
    assert.equal(resolveRuntimeEnv({}), 'development');
  });

  test('apps/api/src/server.ts --help documents APP_ENV, BI_ENV, and SENTRY_ENVIRONMENT', () => {
    const stdout = execFileSync(
      'bun',
      [resolve(REPO_ROOT, 'apps/api/src/server.ts'), '--help'],
      { encoding: 'utf8' },
    );
    const help = JSON.parse(stdout.trim()) as { readonly env: readonly string[] };
    for (const key of ['APP_ENV', 'BI_ENV', 'SENTRY_ENVIRONMENT']) {
      assert.ok(help.env.includes(key), `Missing ${key} in apps/api/src/server.ts --help`);
    }
  });

  test('domain_route_error log includes env, matched route pattern, and strips query/path params', async () => {
    const tmpLake = mkdtempSync(join(tmpdir(), 'cbi-runtime-env-'));
    const prevAppEnv = process.env.APP_ENV;
    const origError = console.error;
    const captured: string[] = [];
    process.env.APP_ENV = 'preview';
    console.error = (...args: unknown[]) => {
      captured.push(args.map(String).join(' '));
    };

    const server = createPlatformServer({
      domainExtension: {
        domainId: 'test-env-domain',
        slices: [],
        registerRoutes(router) {
          router.get('/items/:itemId/boom', () => {
            throw new Error('synthetic boom');
          });
        },
      },
      lakeRoot: tmpLake,
      auth: {
        config: resolveAuthConfigFromEnv({
          AUTH_PROVIDER: 'mock',
          AUTH_ALLOW_MOCK_LOGIN: 'true',
          AUTH_ALLOW_GUEST: 'true',
          AUTH_SESSION_SECRET: 'test-secret-runtime-env-1234567890',
        }),
      },
    });

    try {
      await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
      const addr = server.address();
      assert.ok(addr && typeof addr !== 'string');
      const providersResp = await fetch(`http://127.0.0.1:${addr.port}/api/auth/providers`);
      assert.equal(providersResp.status, 200);
      const providersBody = (await providersResp.json()) as {
        readonly mockPersonas?: readonly { readonly id: string }[];
      };
      const personaId = providersBody.mockPersonas?.[0]?.id ?? 'synth-admin';
      const loginResp = await fetch(`http://127.0.0.1:${addr.port}/api/auth/mock/login`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: `http://127.0.0.1:${addr.port}`,
        },
        body: JSON.stringify({ personaId }),
      });
      assert.equal(loginResp.status, 200);
      const cookie = (loginResp.headers.getSetCookie()[0] ?? '').split(';', 1)[0] ?? '';
      assert.ok(cookie.length > 0, 'Expected mock login session cookie');
      const resp = await fetch(
        `http://127.0.0.1:${addr.port}/api/domains/test-env-domain/items/user@example.com/boom?token=secret123`,
        { headers: { cookie } },
      );
      assert.equal(resp.status, 500);
      const errLog = captured
        .map((line) => {
          try {
            return JSON.parse(line) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .find((entry) => entry?.event === 'domain_route_error');
      assert.ok(errLog, 'Expected domain_route_error JSON log');
      assert.equal(errLog.env, 'preview');
      assert.equal(errLog.domainId, 'test-env-domain');
      assert.equal(errLog.method, 'GET');
      assert.equal(errLog.route, '/items/:itemId/boom');
      const serialized = JSON.stringify(errLog);
      assert.equal(serialized.includes('secret123'), false);
      assert.equal(serialized.includes('user@example.com'), false);
    } finally {
      console.error = origError;
      if (prevAppEnv === undefined) {
        delete process.env.APP_ENV;
      } else {
        process.env.APP_ENV = prevAppEnv;
      }
      await new Promise<void>((res) => server.close(() => res()));
      rmSync(tmpLake, { recursive: true, force: true });
    }
  });

  test('platform_unhandled_error log includes env and coarse routeGroup without leaking path params or query', async () => {
    const tmpLake = mkdtempSync(join(tmpdir(), 'cbi-runtime-env-unhandled-'));
    const prevAppEnv = process.env.APP_ENV;
    const origError = console.error;
    const captured: string[] = [];
    process.env.APP_ENV = 'preview';
    console.error = (...args: unknown[]) => {
      captured.push(args.map(String).join(' '));
    };

    const server = createPlatformServer({
      domainExtension: {
        domainId: 'test-env-domain',
        slices: [],
        registerRoutes(router) {
          router.get('/items/:itemId/boom', () => {
            throw new Error('synthetic boom');
          });
        },
      },
      lakeRoot: tmpLake,
      auth: {
        config: resolveAuthConfigFromEnv({
          AUTH_PROVIDER: 'mock',
          AUTH_ALLOW_MOCK_LOGIN: 'true',
          AUTH_ALLOW_GUEST: 'true',
          AUTH_SESSION_SECRET: 'test-secret-runtime-env-1234567890',
        }),
      },
      controlPlane: {
        auditLogger: {
          async logEvent() {
            throw new Error('audit sink down');
          },
          async listEvents() {
            return [];
          },
        } as never,
      },
    });

    try {
      await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
      const addr = server.address();
      assert.ok(addr && typeof addr !== 'string');
      const providersResp = await fetch(`http://127.0.0.1:${addr.port}/api/auth/providers`);
      assert.equal(providersResp.status, 200);
      const providersBody = (await providersResp.json()) as {
        readonly mockPersonas?: readonly { readonly id: string }[];
      };
      const personaId = providersBody.mockPersonas?.[0]?.id ?? 'synth-admin';
      const loginResp = await fetch(`http://127.0.0.1:${addr.port}/api/auth/mock/login`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: `http://127.0.0.1:${addr.port}`,
        },
        body: JSON.stringify({ personaId }),
      });
      assert.equal(loginResp.status, 200);
      const cookie = (loginResp.headers.getSetCookie()[0] ?? '').split(';', 1)[0] ?? '';
      assert.ok(cookie.length > 0, 'Expected mock login session cookie');
      const resp = await fetch(
        `http://127.0.0.1:${addr.port}/api/domains/test-env-domain/items/user@example.com/boom?token=secret456`,
        { headers: { cookie } },
      );
      assert.equal(resp.status, 503);
      const errLog = captured
        .map((line) => {
          try {
            return JSON.parse(line) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .find((entry) => entry?.event === 'platform_unhandled_error');
      assert.ok(errLog, 'Expected platform_unhandled_error JSON log');
      assert.equal(errLog.env, 'preview');
      assert.equal(errLog.method, 'GET');
      assert.equal(errLog.routeGroup, '/api/domains');
      assert.equal(errLog.errorName, 'Error');
      const serialized = JSON.stringify(errLog);
      assert.equal(serialized.includes('secret456'), false);
      assert.equal(serialized.includes('user@example.com'), false);
    } finally {
      console.error = origError;
      if (prevAppEnv === undefined) {
        delete process.env.APP_ENV;
      } else {
        process.env.APP_ENV = prevAppEnv;
      }
      await new Promise<void>((res) => server.close(() => res()));
      rmSync(tmpLake, { recursive: true, force: true });
    }
  });
});
