import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ApiDomainExtension, ColumnWhitelist } from '@local-bi/contracts';
import {
  createPlatformServer,
  InMemoryControlPlaneStore,
  resolveAuthConfigFromEnv,
} from '@local-bi/platform-core';
import {
  buildBrowserLaunchCommand,
  CredentialsFileStore,
  DeviceFlowError,
  normalizeServerOrigin,
  parseBridgeCliArgs,
  pollDeviceToken,
  RemoteMcpClient,
  requestDeviceCode,
  runCli,
  StdioMcpBridge,
  TokenManager,
} from '../src/index.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BIN_PATH = join(__dirname, '..', 'bin', 'app-mcp-bridge.mjs');
const TEST_SECRET = 'cbi74-bridge-test-signing-secret-at-least-32-bytes';

const BRIDGE_TEST_WHITELIST: ColumnWhitelist = {
  metric_row: {
    owner_dept_id: { col: 'owner_dept_id', duckdbType: 'VARCHAR' },
  },
};

function createTestExtension(): ApiDomainExtension {
  return {
    domainId: 'sample-bridge-bi',
    slices: [
      {
        name: 'summary_cube',
        lakeArtifact: 'ads/summary_cube.json',
        wave: 1,
        cerbosResource: 'bi_dashboard',
        cerbosAction: 'view_agg_cube',
        targetKind: 'metric_row',
        orderBy: ['biz_month'],
      },
    ],
    columnWhitelists: BRIDGE_TEST_WHITELIST,
    drilldownConfig: {
      lakeGlob: 'dwd/part-*.json',
      searchDocColumn: '_search_doc',
      defaultOrderBy: 'biz_date DESC',
    },
    mcpTools: [
      {
        name: 'query_summary',
        description: 'Read sample summary metrics',
        readOnly: true,
        sliceName: 'summary_cube',
        inputSchema: {
          type: 'object',
          properties: {
            limit: { type: 'integer' },
          },
        },
      },
    ],
    mcpServerInfo: {
      name: 'Sample BI MCP',
      version: '1.2.3',
    },
  };
}

function seedLake(lakeRoot: string, domainId: string): void {
  const version = '2026-12-15-001';
  const domainDir = join(lakeRoot, domainId);
  const versionDir = join(domainDir, 'lake', `v=${version}`);
  mkdirSync(join(versionDir, 'ads'), { recursive: true });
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
        { biz_month: '2026-11', metric_value: 42 },
        { biz_month: '2026-12', metric_value: 99 },
      ],
    }),
  );
}

function extractCookiePair(setCookieHeaders: readonly string[], name: string): string {
  for (const header of setCookieHeaders) {
    const first = header.split(';')[0] ?? '';
    const eq = first.indexOf('=');
    if (eq > 0 && first.slice(0, eq) === name) {
      return first;
    }
  }
  throw new Error(`Missing cookie ${name}`);
}

async function withLiveBiServer(
  options: { readonly jwtTtlSeconds?: number; readonly pollIntervalSeconds?: number },
  fn: (ctx: {
    readonly baseUrl: string;
    readonly clock: { nowMs: number };
    readonly controlPlaneStore: InMemoryControlPlaneStore;
    readonly loginCookie: () => Promise<string>;
  }) => Promise<void>,
): Promise<void> {
  const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi74-bridge-lake-'));
  const ext = createTestExtension();
  seedLake(lakeRoot, ext.domainId);
  const clock = { nowMs: 1_765_800_000_000 };
  const controlPlaneStore = new InMemoryControlPlaneStore({ nowMs: () => clock.nowMs });
  const authConfig = resolveAuthConfigFromEnv({
    AUTH_PROVIDER: 'mock',
    AUTH_SESSION_SECRET: TEST_SECRET,
    MCP_ALLOWED_CLIENT_IDS: 'app-mcp-cli,bi-mcp-cli,claude-desktop-mcp,local-mcp-agent',
    MCP_JWT_TTL_SECONDS: String(options.jwtTtlSeconds ?? 900),
    MCP_DEVICE_POLL_INTERVAL_SECONDS: String(options.pollIntervalSeconds ?? 1),
  });

  const server = createPlatformServer({
    domainExtension: ext,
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
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const loginCookie = async (): Promise<string> => {
    const res = await fetch(`${baseUrl}/api/auth/mock/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ personaId: 'synth-analyst' }),
    });
    assert.equal(res.status, 200);
    return extractCookiePair(res.headers.getSetCookie(), 'bi_sid');
  };

  try {
    await fn({ baseUrl, clock, controlPlaneStore, loginCookie });
  } finally {
    server.close();
    rmSync(lakeRoot, { recursive: true, force: true });
  }
}

function createBufferWritable(): { readonly stream: PassThrough; readonly read: () => string } {
  const stream = new PassThrough();
  const chunks: Buffer[] = [];
  stream.on('data', (chunk) => {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  });
  return {
    stream,
    read: () => Buffer.concat(chunks).toString('utf8'),
  };
}

describe('@local-bi/mcp-bridge', () => {
  test('CredentialsFileStore enforces 0700 dir + 0600 file permissions, atomic multi-origin storage, and symlink rejection', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'cbi74-creds-'));
    try {
      const credsDir = join(tmpDir, 'nested', 'auth');
      const credsPath = join(credsDir, 'credentials.json');
      const store = new CredentialsFileStore(credsPath);

      assert.equal(normalizeServerOrigin('HTTPS://BI.EXAMPLE.COM:443/mcp'), 'https://bi.example.com');
      assert.throws(() => normalizeServerOrigin('ftp://bi.example.com'));
      assert.throws(() => normalizeServerOrigin('https://user:pass@bi.example.com'));

      await store.save('https://alpha.example.com/path', {
        accessToken: 'tok-alpha-1',
        refreshToken: 'sid-a.sec-a',
        expiresAtMs: 2_000_000_000_000,
        scope: 'mcp:read offline_access',
        clientId: 'bi-mcp-cli',
        updatedAt: '2026-12-15T00:00:00.000Z',
      });
      await store.save('http://127.0.0.1:3001/', {
        accessToken: 'tok-local-1',
        refreshToken: 'sid-b.sec-b',
        expiresAtMs: 2_000_000_000_000,
        scope: 'mcp:read',
        clientId: 'bi-mcp-cli',
        updatedAt: '2026-12-15T00:00:00.000Z',
      });

      if (process.platform !== 'win32') {
        assert.equal(statSync(credsDir).mode & 0o777, 0o700);
        assert.equal(statSync(credsPath).mode & 0o777, 0o600);
      }

      assert.equal((await store.load('https://alpha.example.com'))?.accessToken, 'tok-alpha-1');
      assert.equal((await store.load('http://127.0.0.1:3001'))?.accessToken, 'tok-local-1');

      assert.equal(await store.remove('https://alpha.example.com'), true);
      assert.equal(await store.load('https://alpha.example.com'), null);
      assert.equal((await store.load('http://127.0.0.1:3001'))?.accessToken, 'tok-local-1');

      // Symlink target must be rejected
      const linkPath = join(tmpDir, 'symlink-creds.json');
      symlinkSync(credsPath, linkPath);
      const linkStore = new CredentialsFileStore(linkPath);
      await assert.rejects(() => linkStore.load('http://127.0.0.1:3001'), /symlink/i);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('RFC 8628 pollDeviceToken obeys authorization_pending, slow_down backoff, expired_token, access_denied, and success', async () => {
    // 1. authorization_pending -> slow_down -> success
    const sleepCalls: number[] = [];
    let now = 1_765_800_000_000;
    let attempt = 0;
    const fakeFetch: typeof fetch = async () => {
      attempt += 1;
      if (attempt === 1) {
        return new Response(
          JSON.stringify({ error: 'authorization_pending', error_description: 'pending', interval: 2 }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );
      }
      if (attempt === 2) {
        return new Response(
          JSON.stringify({ error: 'slow_down', error_description: 'slow down', interval: 7 }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          access_token: 'issued-access',
          token_type: 'Bearer',
          expires_in: 900,
          scope: 'mcp:read offline_access',
          refresh_token: 'sess-1.sec-1',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const creds = await pollDeviceToken({
      origin: 'http://127.0.0.1:3001',
      deviceCode: 'dev-code-1',
      intervalSec: 2,
      expiresInSec: 300,
      fetchImpl: fakeFetch,
      nowMs: () => now,
      sleep: async (ms) => {
        sleepCalls.push(ms);
        now += ms;
      },
    });
    assert.deepEqual(sleepCalls, [2000, 2000, 7000]);
    assert.equal(creds.accessToken, 'issued-access');
    assert.equal(creds.refreshToken, 'sess-1.sec-1');

    // 2. access_denied fails immediately
    await assert.rejects(
      () =>
        pollDeviceToken({
          origin: 'http://127.0.0.1:3001',
          deviceCode: 'dev-code-2',
          intervalSec: 1,
          expiresInSec: 60,
          fetchImpl: async () =>
            new Response(JSON.stringify({ error: 'access_denied', error_description: 'denied' }), {
              status: 400,
            }),
          sleep: async () => {},
        }),
      (err: unknown) => err instanceof DeviceFlowError && err.code === 'access_denied',
    );

    // 3. expired_token fails immediately
    await assert.rejects(
      () =>
        pollDeviceToken({
          origin: 'http://127.0.0.1:3001',
          deviceCode: 'dev-code-3',
          intervalSec: 1,
          expiresInSec: 60,
          fetchImpl: async () =>
            new Response(JSON.stringify({ error: 'expired_token', error_description: 'expired' }), {
              status: 400,
            }),
          sleep: async () => {},
        }),
      (err: unknown) => err instanceof DeviceFlowError && err.code === 'expired_token',
    );
  });

  test('CAS refresh_token rotation uses single-flight lock under 8 concurrent requests against live server', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'cbi74-singleflight-'));
    try {
      await withLiveBiServer({ jwtTtlSeconds: 120 }, async ({ baseUrl, clock, loginCookie }) => {
        const cookie = await loginCookie();
        const credsPath = join(tmpDir, 'credentials.json');
        const store = new CredentialsFileStore(credsPath);

        // Complete initial login
        let refreshPostCount = 0;
        const countingFetch: typeof fetch = async (input, init) => {
          const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          if (urlStr.endsWith('/api/auth/device/token') && typeof init?.body === 'string') {
            if (init.body.includes('"refresh_token"')) {
              refreshPostCount += 1;
            }
          }
          return globalThis.fetch(input, init);
        };

        const tokenManager = new TokenManager({
          origin: baseUrl,
          store,
          fetchImpl: countingFetch,
          nowMs: () => clock.nowMs,
          openBrowser: () => false,
          sleep: async (ms) => {
            clock.nowMs += ms;
          },
          log: () => {},
        });

        const initial = await tokenManager.login({
          noOpen: true,
          onDeviceCode: (authz) => {
            void fetch(`${baseUrl}/api/auth/device/verify`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', origin: baseUrl, cookie },
              body: JSON.stringify({ user_code: authz.user_code, decision: 'approve' }),
            });
          },
        });
        assert.ok(initial.accessToken.length > 0);
        assert.ok(initial.refreshToken.includes('.'));

        // Advance server + client clock past JWT expiry to trigger reactive/proactive refresh
        clock.nowMs += 130_000;
        // Simulate 8 concurrent MCP tool calls hitting RemoteMcpClient simultaneously
        const remoteClient = new RemoteMcpClient({
          origin: baseUrl,
          tokenManager,
          fetchImpl: countingFetch,
        });

        const results = await Promise.all(
          Array.from({ length: 8 }, (_, idx) =>
            remoteClient.send({
              jsonrpc: '2.0',
              id: idx + 1,
              method: 'tools/call',
              params: { name: 'query_summary', arguments: { limit: 1 } },
            }),
          ),
        );

        assert.equal(refreshPostCount, 1, 'Single-flight lock must issue exactly 1 CAS refresh call');
        for (const res of results) {
          assert.equal(res.kind, 'response');
          if (res.kind === 'response') {
            const payload = res.payload as { result?: { isError?: boolean } };
            assert.equal(payload.result?.isError, false);
          }
        }

        const rotated = await store.load(baseUrl);
        assert.ok(rotated);
        assert.notEqual(rotated.refreshToken, initial.refreshToken);
        assert.notEqual(rotated.accessToken, initial.accessToken);
      });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('CLI login, status, logout, and end-to-end stdio bridge work against live POST /mcp with zero stdout noise or token leakage', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'cbi74-e2e-'));
    try {
      await withLiveBiServer({}, async ({ baseUrl, clock, loginCookie }) => {
        const cookie = await loginCookie();
        const authFile = join(tmpDir, 'creds', 'credentials.json');
        const store = new CredentialsFileStore(authFile);

        // 1. Unauthenticated serve mode returns bilingual login instructions on tools/call & tools/list
        {
          const stdin = new PassThrough();
          const stdoutBuf = createBufferWritable();
          const stderrBuf = createBufferWritable();
          const runPromise = runCli(['serve', '--url', baseUrl, '--auth-file', authFile], {
            stdin,
            stdout: stdoutBuf.stream,
            stderr: stderrBuf.stream,
            nowMs: () => clock.nowMs,
          });
          stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' })}\n`);
          stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
          stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
          stdin.write(
            `${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'query_summary', arguments: {} } })}\n`,
          );
          stdin.end();
          assert.equal(await runPromise, 0);

          const lines = stdoutBuf.read().trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
          assert.equal(lines.length, 3, 'stdout must contain ONLY the 3 JSON-RPC replies (no notification reply, no logs)');
          const initReply = lines.find((l) => l.id === 1) as { result: { capabilities: { tools: unknown } } };
          assert.ok(initReply.result.capabilities.tools);
          const listReply = lines.find((l) => l.id === 2) as { error: { code: number; message: string } };
          assert.equal(listReply.error.code, -32001);
          assert.ok(listReply.error.message.includes('app-mcp-bridge login --url'));
          assert.ok(listReply.error.message.includes('需要登录认证'));

          const callReply = lines.find((l) => l.id === 3) as {
            result: { isError: boolean; content: Array<{ text: string }> };
          };
          assert.equal(callReply.result.isError, true);
          assert.ok(callReply.result.content[0]!.text.includes('app-mcp-bridge login --url'));
          assert.ok(callReply.result.content[0]!.text.includes('设备授权'));
        }

        // 2. CLI login with --no-open approves via /api/auth/device/verify and never logs tokens
        {
          const stdoutBuf = createBufferWritable();
          const stderrBuf = createBufferWritable();
          let approved = false;

          const loginExit = await runCli(
            ['login', '--url', baseUrl, '--auth-file', authFile, '--no-open'],
            {
              stdout: stdoutBuf.stream,
              stderr: stderrBuf.stream,
              nowMs: () => clock.nowMs,
              sleep: async (ms) => {
                clock.nowMs += ms;
                if (!approved) {
                  const errText = stderrBuf.read();
                  const match = /Code:\s+([A-Z2-9]{4}-[A-Z2-9]{4})/.exec(errText);
                  if (match?.[1]) {
                    approved = true;
                    const vRes = await fetch(`${baseUrl}/api/auth/device/verify`, {
                      method: 'POST',
                      headers: { 'content-type': 'application/json', origin: baseUrl, cookie },
                      body: JSON.stringify({ user_code: match[1], decision: 'approve' }),
                    });
                    assert.equal(vRes.status, 200);
                  }
                }
              },
            },
          );
          assert.equal(loginExit, 0);
          const saved = await store.load(baseUrl);
          assert.ok(saved, 'Credentials must be persisted after login');
          const combinedLogs = stdoutBuf.read() + stderrBuf.read();
          assert.equal(combinedLogs.includes(saved.accessToken), false, 'access_token must never be logged');
          assert.equal(combinedLogs.includes(saved.refreshToken), false, 'refresh_token must never be logged');
          assert.ok(stderrBuf.read().includes('/device?user_code='));
        }

        // 3. CLI status --json reports logged-in & reachable
        {
          const stdoutBuf = createBufferWritable();
          const stderrBuf = createBufferWritable();
          const statusExit = await runCli(
            ['status', '--url', baseUrl, '--auth-file', authFile, '--json'],
            {
              stdout: stdoutBuf.stream,
              stderr: stderrBuf.stream,
              nowMs: () => clock.nowMs,
            },
          );
          assert.equal(statusExit, 0);
          const report = JSON.parse(stdoutBuf.read()) as {
            loggedIn: boolean;
            remoteMcpReachable: boolean;
            remoteMcpAuthenticated: boolean;
          };
          assert.equal(report.loggedIn, true);
          assert.equal(report.remoteMcpReachable, true);
          assert.equal(report.remoteMcpAuthenticated, true);
        }

        // 4. Spawn real bin/app-mcp-bridge.mjs process on BOTH node AND bun for full stdio <-> HTTP /mcp test
        for (const runtimeCmd of [process.execPath, 'node']) {
          const proc = spawn(runtimeCmd, [BIN_PATH, 'serve', '--url', baseUrl, '--auth-file', authFile], {
            stdio: ['pipe', 'pipe', 'pipe'],
          });
          const outChunks: Buffer[] = [];
          const errChunks: Buffer[] = [];
          proc.stdout.on('data', (c: Buffer) => outChunks.push(c));
          proc.stderr.on('data', (c: Buffer) => errChunks.push(c));

          proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })}\n`);
          proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
          proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })}\n`);
          proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' })}\n`);
          proc.stdin.write(
            `${JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'query_summary', arguments: { limit: 1 } } })}\n`,
          );
          proc.stdin.end();

          const exitCode = await new Promise<number | null>((resolve) => {
            proc.on('close', resolve);
          });
          assert.equal(exitCode, 0, `${runtimeCmd} bridge exited with ${exitCode}: ${Buffer.concat(errChunks).toString('utf8')}`);

          const stdoutText = Buffer.concat(outChunks).toString('utf8').trim();
          const replies = stdoutText.split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
          assert.equal(replies.length, 4);
          const initMsg = replies.find((r) => r.id === 1) as { result: { serverInfo: { name: string } } };
          assert.equal(initMsg.result.serverInfo.name, 'Sample BI MCP');
          const listMsg = replies.find((r) => r.id === 3) as { result: { tools: Array<{ name: string; annotations: { readOnlyHint: boolean } }> } };
          assert.equal(listMsg.result.tools[0]?.name, 'query_summary');
          assert.equal(listMsg.result.tools[0]?.annotations.readOnlyHint, true);
          const callMsg = replies.find((r) => r.id === 4) as {
            result: { isError: boolean; structuredContent: { data: { rows: Array<{ metric_value: number }> } } };
          };
          assert.equal(callMsg.result.isError, false);
          assert.equal(callMsg.result.structuredContent.data.rows[0]?.metric_value, 42);
        }

        // 5. CLI logout revokes remote session and cleans local credentials
        {
          const credsBefore = await store.load(baseUrl);
          assert.ok(credsBefore);
          const stdoutBuf = createBufferWritable();
          const stderrBuf = createBufferWritable();
          const logoutExit = await runCli(
            ['logout', '--url', baseUrl, '--auth-file', authFile, '--json'],
            {
              stdout: stdoutBuf.stream,
              stderr: stderrBuf.stream,
              nowMs: () => clock.nowMs,
            },
          );
          assert.equal(logoutExit, 0);
          const logoutRes = JSON.parse(stdoutBuf.read()) as { hadLocalCredentials: boolean; remoteRevoked: boolean };
          assert.equal(logoutRes.hadLocalCredentials, true);
          assert.equal(logoutRes.remoteRevoked, true);
          assert.equal(await store.load(baseUrl), null);

          // Revoked token must now be rejected with 401 on /mcp
          const afterRevoke = await fetch(`${baseUrl}/mcp`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${credsBefore.accessToken}`,
            },
            body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping' }),
          });
          assert.equal(afterRevoke.status, 401);
        }

        // 6. --auto-login in serve mode completes RFC 8628 login and transparently executes tools/call
        {
          let approvedAuto = false;
          const stderrLines: string[] = [];
          const tokenManager = new TokenManager({
            origin: baseUrl,
            store,
            nowMs: () => clock.nowMs,
            openBrowser: () => false,
            log: (line) => {
              stderrLines.push(line);
            },
            sleep: async (ms) => {
              clock.nowMs += ms;
              if (!approvedAuto) {
                const match = /Code:\s+([A-Z2-9]{4}-[A-Z2-9]{4})/.exec(stderrLines.join('\n'));
                if (match?.[1]) {
                  approvedAuto = true;
                  await fetch(`${baseUrl}/api/auth/device/verify`, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json', origin: baseUrl, cookie },
                    body: JSON.stringify({ user_code: match[1], decision: 'approve' }),
                  });
                }
              }
            },
          });
          const remoteClient = new RemoteMcpClient({ origin: baseUrl, tokenManager });
          const bridge = new StdioMcpBridge({
            origin: baseUrl,
            client: remoteClient,
            tokenManager,
            autoLogin: true,
            noOpen: true,
            log: (line) => stderrLines.push(line),
          });

          const reply = (await bridge.handleJsonRpcMessage({
            jsonrpc: '2.0',
            id: 42,
            method: 'tools/call',
            params: { name: 'query_summary', arguments: { limit: 2 } },
          })) as { result: { isError: boolean; structuredContent: { data: { rows: unknown[] } } } };
          assert.equal(reply.result.isError, false);
          assert.equal(reply.result.structuredContent.data.rows.length, 2);
          assert.ok(await store.load(baseUrl));
        }
      });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('F1/F4: safe browser launcher avoids cmd.exe on win32, requestDeviceCode validates verification URLs, and CLI rejects empty inline flag values', async () => {
    const metacharUrl = 'https://bi.example.com/device?tenant=a&user_code=ABCD-2345&x=%TEMP%|calc';
    const winLaunch = buildBrowserLaunchCommand(metacharUrl, 'win32');
    assert.deepEqual(winLaunch, {
      command: 'rundll32',
      args: ['url.dll,FileProtocolHandler', new URL(metacharUrl).href],
    });
    assert.deepEqual(buildBrowserLaunchCommand(metacharUrl, 'darwin'), {
      command: 'open',
      args: [new URL(metacharUrl).href],
    });
    assert.deepEqual(buildBrowserLaunchCommand(metacharUrl, 'linux'), {
      command: 'xdg-open',
      args: [new URL(metacharUrl).href],
    });
    assert.equal(buildBrowserLaunchCommand('javascript:alert(1)', 'win32'), null);
    assert.equal(buildBrowserLaunchCommand('file:///etc/passwd', 'darwin'), null);
    assert.equal(buildBrowserLaunchCommand('https://user:pass@bi.example.com/device', 'linux'), null);
    assert.equal(buildBrowserLaunchCommand('https://bi.example.com/device\r\nfoo', 'win32'), null);

    await assert.rejects(
      () =>
        requestDeviceCode({
          origin: 'https://bi.example.com',
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                device_code: 'dc-1',
                user_code: 'ABCD-2345',
                verification_uri: 'javascript:alert(1)',
                verification_uri_complete: 'javascript:alert(1)',
                expires_in: 600,
                interval: 5,
                scope: 'mcp:read',
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
        }),
      (err: unknown) => err instanceof DeviceFlowError && err.code === 'protocol_error',
    );

    for (const badArg of ['--auth-file=', '--auth-file=   ', '--url=', '--scope=', '--client-name=']) {
      assert.throws(
        () => parseBridgeCliArgs(['status', '--url', 'https://bi.example.com', badArg], {}),
        /requires a value/i,
      );
    }
  });

  test('F2: status --json reflects post-probe refreshed expiry and clears loggedIn after remote session revocation', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'cbi74-status-postprobe-'));
    try {
      await withLiveBiServer({ jwtTtlSeconds: 120 }, async ({ baseUrl, clock, loginCookie }) => {
        const cookie = await loginCookie();
        const authFile = join(tmpDir, 'credentials.json');
        const store = new CredentialsFileStore(authFile);

        const tm = new TokenManager({
          origin: baseUrl,
          store,
          nowMs: () => clock.nowMs,
          openBrowser: () => false,
          sleep: async (ms) => {
            clock.nowMs += ms;
          },
          log: () => {},
        });
        const initial = await tm.login({
          noOpen: true,
          onDeviceCode: (authz) => {
            void fetch(`${baseUrl}/api/auth/device/verify`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', origin: baseUrl, cookie },
              body: JSON.stringify({ user_code: authz.user_code, decision: 'approve' }),
            });
          },
        });

        // Expire the access JWT while refresh_token stays valid: status must refresh FIRST and report non-expired
        clock.nowMs += 130_000;
        const out1 = createBufferWritable();
        const err1 = createBufferWritable();
        const code1 = await runCli(
          ['status', '--url', baseUrl, '--auth-file', authFile, '--json'],
          {
            stdout: out1.stream,
            stderr: err1.stream,
            nowMs: () => clock.nowMs,
          },
        );
        assert.equal(code1, 0);
        const report1 = JSON.parse(out1.read()) as {
          loggedIn: boolean;
          expired: boolean | null;
          expiresInSeconds: number | null;
          remoteMcpAuthenticated: boolean;
        };
        assert.equal(report1.loggedIn, true);
        assert.equal(report1.remoteMcpAuthenticated, true);
        assert.equal(report1.expired, false);
        assert.ok((report1.expiresInSeconds ?? 0) > 60);

        const refreshedCreds = await store.load(baseUrl);
        assert.ok(refreshedCreds);
        assert.notEqual(refreshedCreds.refreshToken, initial.refreshToken);

        // Revoke remote session directly via server API, then run status: must report loggedIn: false
        const revokeRes = await fetch(`${baseUrl}/api/auth/device/revoke`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token: refreshedCreds.refreshToken, client_id: 'app-mcp-cli' }),
        });
        assert.equal(revokeRes.status, 200);

        const out2 = createBufferWritable();
        const err2 = createBufferWritable();
        const code2 = await runCli(
          ['status', '--url', baseUrl, '--auth-file', authFile, '--json'],
          {
            stdout: out2.stream,
            stderr: err2.stream,
            nowMs: () => clock.nowMs,
          },
        );
        assert.equal(code2, 1);
        const report2 = JSON.parse(out2.read()) as {
          loggedIn: boolean;
          remoteMcpReachable: boolean;
          remoteMcpAuthenticated: boolean;
        };
        assert.equal(report2.loggedIn, false);
        assert.equal(report2.remoteMcpReachable, true);
        assert.equal(report2.remoteMcpAuthenticated, false);
        assert.equal(await store.load(baseUrl), null);
      });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('CBI-75: status --json accurately reports unreachable server, 503/403 non-401 responses, and env-var config when logged out', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'cbi75-status-unauth-'));
    try {
      const authFile = join(tmpDir, 'env-creds.json');

      // 1. Unreachable server while logged out -> remoteMcpReachable: false (not false 401)
      {
        const stdoutBuf = createBufferWritable();
        const stderrBuf = createBufferWritable();
        const exitCode = await runCli(['status', '--json'], {
          env: {
            BI_MCP_URL: 'http://127.0.0.1:1',
            BI_MCP_AUTH_FILE: authFile,
            BI_MCP_CLIENT_NAME: 'bi-mcp-cli',
          },
          stdout: stdoutBuf.stream,
          stderr: stderrBuf.stream,
          fetchImpl: async () => {
            throw new TypeError('fetch failed: ECONNREFUSED');
          },
        });
        assert.equal(exitCode, 1);
        const report = JSON.parse(stdoutBuf.read()) as {
          origin: string;
          authFile: string;
          loggedIn: boolean;
          remoteMcpReachable: boolean;
          remoteMcpAuthenticated: boolean;
          remoteStatus: number | null;
          remoteMessage?: string;
        };
        assert.equal(report.origin, 'http://127.0.0.1:1');
        assert.equal(report.authFile, authFile);
        assert.equal(report.loggedIn, false);
        assert.equal(report.remoteMcpReachable, false);
        assert.equal(report.remoteMcpAuthenticated, false);
        assert.equal(report.remoteStatus, null);
        assert.match(report.remoteMessage ?? '', /ECONNREFUSED/);
      }

      // 2. Server returning 503 while logged out -> remoteStatus: 503 (not false 401)
      {
        const stdoutBuf = createBufferWritable();
        const exitCode = await runCli(['status', '--url', 'https://bi.example.com', '--auth-file', authFile, '--json'], {
          stdout: stdoutBuf.stream,
          stderr: createBufferWritable().stream,
          fetchImpl: async () =>
            new Response(JSON.stringify({ ok: false, message: 'Service unavailable' }), {
              status: 503,
              headers: { 'content-type': 'application/json' },
            }),
        });
        assert.equal(exitCode, 1);
        const report = JSON.parse(stdoutBuf.read()) as {
          remoteMcpReachable: boolean;
          remoteMcpAuthenticated: boolean;
          remoteStatus: number | null;
          remoteMessage?: string;
        };
        assert.equal(report.remoteMcpReachable, true);
        assert.equal(report.remoteMcpAuthenticated, false);
        assert.equal(report.remoteStatus, 503);
        assert.match(report.remoteMessage ?? '', /Service unavailable/);
      }

      // 3. Server returning 403 KILL_SWITCH_ACTIVE while logged out -> remoteStatus: 403 + remoteCode
      {
        const stdoutBuf = createBufferWritable();
        const exitCode = await runCli(['status', '--url', 'https://bi.example.com', '--auth-file', authFile, '--json'], {
          stdout: stdoutBuf.stream,
          stderr: createBufferWritable().stream,
          fetchImpl: async () =>
            new Response(
              JSON.stringify({ ok: false, code: 'KILL_SWITCH_ACTIVE', message: 'Kill switch engaged' }),
              { status: 403, headers: { 'content-type': 'application/json' } },
            ),
        });
        assert.equal(exitCode, 1);
        const report = JSON.parse(stdoutBuf.read()) as {
          remoteMcpReachable: boolean;
          remoteMcpAuthenticated: boolean;
          remoteStatus: number | null;
          remoteCode?: string;
        };
        assert.equal(report.remoteMcpReachable, true);
        assert.equal(report.remoteMcpAuthenticated, false);
        assert.equal(report.remoteStatus, 403);
        assert.equal(report.remoteCode, 'KILL_SWITCH_ACTIVE');
      }

      // 4. Unexpected unauthenticated 200 -> fail-closed authenticated: false
      {
        const stdoutBuf = createBufferWritable();
        const exitCode = await runCli(['status', '--url', 'https://bi.example.com', '--auth-file', authFile, '--json'], {
          stdout: stdoutBuf.stream,
          stderr: createBufferWritable().stream,
          fetchImpl: async () =>
            new Response(JSON.stringify({ jsonrpc: '2.0', id: 'discovery-probe', result: {} }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
        });
        assert.equal(exitCode, 1);
        const report = JSON.parse(stdoutBuf.read()) as {
          remoteMcpReachable: boolean;
          remoteMcpAuthenticated: boolean;
          remoteStatus: number | null;
        };
        assert.equal(report.remoteMcpReachable, true);
        assert.equal(report.remoteMcpAuthenticated, false);
        assert.equal(report.remoteStatus, 200);
      }

      // 5. Authenticated near-expiry refresh HTTP 503 -> reachable: true, status: 503 (not reachable: false)
      {
        const store = new CredentialsFileStore(authFile);
        const now = 1_766_200_000_000;
        await store.save('https://bi.example.com', {
          accessToken: 'near-expiry-access',
          refreshToken: 'sess-1.sec-1',
          expiresAtMs: now + 10_000,
          scope: 'mcp:read offline_access',
          clientId: 'bi-mcp-cli',
          updatedAt: new Date(now).toISOString(),
        });

        const stdoutBuf = createBufferWritable();
        const exitCode = await runCli(
          ['status', '--url', 'https://bi.example.com', '--auth-file', authFile, '--json'],
          {
            stdout: stdoutBuf.stream,
            stderr: createBufferWritable().stream,
            nowMs: () => now,
            fetchImpl: async () =>
              new Response(JSON.stringify({ ok: false, message: 'Token endpoint overloaded' }), {
                status: 503,
                headers: { 'content-type': 'application/json' },
              }),
          },
        );
        assert.equal(exitCode, 1);
        const report = JSON.parse(stdoutBuf.read()) as {
          remoteMcpReachable: boolean;
          remoteMcpAuthenticated: boolean;
          remoteStatus: number | null;
          remoteMessage?: string;
        };
        assert.equal(report.remoteMcpReachable, true);
        assert.equal(report.remoteMcpAuthenticated, false);
        assert.equal(report.remoteStatus, 503);
        assert.match(report.remoteMessage ?? '', /Token endpoint overloaded/);
      }

      // 6. Authenticated ping returning JSON-RPC error or unexpected HTTP 202 -> fail-closed authenticated: false
      {
        const store = new CredentialsFileStore(authFile);
        const now = 1_766_200_000_000;
        await store.save('https://bi.example.com', {
          accessToken: 'valid-access',
          refreshToken: 'sess-2.sec-2',
          expiresAtMs: now + 600_000,
          scope: 'mcp:read offline_access',
          clientId: 'bi-mcp-cli',
          updatedAt: new Date(now).toISOString(),
        });

        const rpcErrOut = createBufferWritable();
        const rpcErrExit = await runCli(
          ['status', '--url', 'https://bi.example.com', '--auth-file', authFile, '--json'],
          {
            stdout: rpcErrOut.stream,
            stderr: createBufferWritable().stream,
            nowMs: () => now,
            fetchImpl: async () =>
              new Response(
                JSON.stringify({
                  jsonrpc: '2.0',
                  id: 'status-ping',
                  error: { code: -32603, message: 'Backend degraded', data: { code: 'CERBOS_UNAVAILABLE' } },
                }),
                { status: 500, headers: { 'content-type': 'application/json' } },
              ),
          },
        );
        assert.equal(rpcErrExit, 1);
        const rpcErrReport = JSON.parse(rpcErrOut.read()) as {
          remoteMcpReachable: boolean;
          remoteMcpAuthenticated: boolean;
          remoteStatus: number | null;
          remoteCode?: string;
          remoteMessage?: string;
        };
        assert.equal(rpcErrReport.remoteMcpReachable, true);
        assert.equal(rpcErrReport.remoteMcpAuthenticated, false);
        assert.equal(rpcErrReport.remoteStatus, 500);
        assert.equal(rpcErrReport.remoteCode, 'CERBOS_UNAVAILABLE');
        assert.match(rpcErrReport.remoteMessage ?? '', /Backend degraded/);

        const empty202Out = createBufferWritable();
        const empty202Exit = await runCli(
          ['status', '--url', 'https://bi.example.com', '--auth-file', authFile, '--json'],
          {
            stdout: empty202Out.stream,
            stderr: createBufferWritable().stream,
            nowMs: () => now,
            fetchImpl: async () => new Response(null, { status: 202 }),
          },
        );
        assert.equal(empty202Exit, 1);
        const empty202Report = JSON.parse(empty202Out.read()) as {
          remoteMcpReachable: boolean;
          remoteMcpAuthenticated: boolean;
          remoteStatus: number | null;
        };
        assert.equal(empty202Report.remoteMcpReachable, true);
        assert.equal(empty202Report.remoteMcpAuthenticated, false);
        assert.equal(empty202Report.remoteStatus, 202);
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
