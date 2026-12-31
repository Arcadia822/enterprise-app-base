import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, test } from 'node:test';
import type { ApiDomainExtension, DomainSqlExecutor } from '@local-bi/contracts';
import {
  createPlatformServer,
  InMemoryControlPlaneStore,
  resolveAuthConfigFromEnv,
} from '@local-bi/platform-core';
import {
  DEFAULT_BRIDGE_SCOPE,
  DEFAULT_BRIDGE_WRITE_SCOPE,
  parseBridgeCliArgs,
  resolveBridgeRequestedScope,
  runCli,
  scopeIncludesWrite,
} from '../src/index.ts';

function extractCookiePair(setCookieHeaders: readonly string[], name: string): string {
  const match = setCookieHeaders.find((line) => line.startsWith(`${name}=`));
  if (!match) {
    throw new Error(`Missing Set-Cookie header for ${name}`);
  }
  return match.split(';')[0]!;
}

async function loginMockWebUser(baseUrl: string, personaId: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/mock/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: baseUrl },
    body: JSON.stringify({ personaId }),
  });
  assert.equal(res.status, 200);
  return extractCookiePair(res.headers.getSetCookie(), 'bi_sid');
}

function createWritableExtension(): ApiDomainExtension {
  return {
    domainId: 'bridge-write-demo',
    mcpServerInfo: { name: 'Bridge Write Demo MCP', version: '1.0.0' },
    permissionsCatalog: {
      pages: [{ id: 'orders', label: { zh: '订单', en: 'Orders' }, group: 'core' }],
      departmentOptions: [],
      variables: [],
      dataSources: [
        {
          key: 'orders',
          label: { zh: '订单', en: 'Orders' },
          supportedActions: ['read', 'create', 'update', 'delete'],
        },
      ],
    },
    mcpTools: [
      {
        name: 'list_orders_ro',
        description: 'Read-only order summary',
        readOnly: true,
        execute: async () => ({ rows: [{ id: 'ord-1' }] }),
      },
      {
        name: 'create_order_rw',
        description: 'Create an order via OLTP PG channel',
        readOnly: false,
        dataSourceKey: 'orders',
        requiredAction: 'create',
        destructiveHint: false,
        idempotentHint: false,
        inputSchema: {
          type: 'object',
          properties: {
            orderNo: { type: 'string' },
          },
          required: ['orderNo'],
        },
        execute: async (args, ctx) => {
          const orderNo = String(args.orderNo ?? '');
          const dbRes = await ctx.domainDb!.query<{ readonly id: string; readonly order_no: string }>(
            'INSERT INTO orders (order_no) VALUES ($1) RETURNING id, order_no;',
            [orderNo],
          );
          return { inserted: dbRes.rows[0] ?? null };
        },
      },
    ],
  };
}

describe('CBI-115 mcp-bridge: opt-in mcp:write scope & readOnlyHint annotations', () => {
  test('CLI defaults strictly to mcp:read and requires explicit --allow-write or --scope for mcp:write', () => {
    const def = parseBridgeCliArgs(['login', '--url', 'https://bi.example.com'], {});
    assert.equal(def.scope, DEFAULT_BRIDGE_SCOPE);
    assert.equal(def.allowWrite, false);
    assert.equal(scopeIncludesWrite(def.scope), false);

    const optIn = parseBridgeCliArgs(['login', '--url', 'https://bi.example.com', '--allow-write'], {});
    assert.equal(optIn.scope, DEFAULT_BRIDGE_WRITE_SCOPE);
    assert.equal(optIn.allowWrite, true);
    assert.equal(scopeIncludesWrite(optIn.scope), true);

    const envOptIn = parseBridgeCliArgs(
      ['serve', '--url', 'https://bi.example.com'],
      { BI_MCP_ALLOW_WRITE: 'true' },
    );
    assert.equal(envOptIn.scope, DEFAULT_BRIDGE_WRITE_SCOPE);
    assert.equal(envOptIn.allowWrite, true);

    const customScope = resolveBridgeRequestedScope({
      scope: 'bi:read offline_access',
      allowWrite: true,
    });
    assert.equal(customScope, 'mcp:write bi:read offline_access');
  });

  test('end-to-end bridge login (--allow-write vs read-only) propagates scope and surfaces readOnlyHint accurately', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'cbi115-bridge-'));
    const lakeRoot = join(tmpDir, 'lake');
    const authFileRo = join(tmpDir, 'auth-ro.json');
    const authFileRw = join(tmpDir, 'auth-rw.json');
    const insertedOrders: Array<{ readonly id: string; readonly order_no: string }> = [];

    const mockDomainDb: DomainSqlExecutor = {
      async query<Row = Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
        assert.match(sql, /INSERT INTO orders/i);
        const rec = { id: `ord-${insertedOrders.length + 1}`, order_no: String(params?.[0] ?? '') };
        insertedOrders.push(rec);
        return { rows: [rec as unknown as Row], rowCount: 1 };
      },
    };

    const store = new InMemoryControlPlaneStore();
    const authConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'mock',
      AUTH_SESSION_SECRET: 'cbi115-bridge-secret-must-be-at-least-32-bytes-long',
      MCP_ALLOWED_CLIENT_IDS: 'app-mcp-cli,bi-mcp-cli,claude-desktop-mcp,local-mcp-agent',
      MCP_DEVICE_POLL_INTERVAL_SECONDS: '1',
    });

    const server = createPlatformServer({
      domainExtension: createWritableExtension(),
      lakeRoot,
      auth: { config: authConfig },
      controlPlane: { store },
      domainDb: { executor: mockDomainDb },
    });

    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const adminCookie = await loginMockWebUser(baseUrl, 'synth-admin');

      const approvePendingUserCode = async (stderrLines: string[]): Promise<void> => {
        const deadline = Date.now() + 3000;
        let userCode: string | null = null;
        while (Date.now() < deadline) {
          for (const line of stderrLines) {
            const m = /Code:\s+([A-Z2-9]{4}-[A-Z2-9]{4})/.exec(line);
            if (m?.[1]) {
              userCode = m[1];
              break;
            }
          }
          if (userCode) break;
          await new Promise((r) => setTimeout(r, 10));
        }
        assert.ok(userCode, 'Expected CLI to print device user_code');
        const verifyRes = await fetch(`${baseUrl}/api/auth/device/verify`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            cookie: adminCookie,
            origin: baseUrl,
          },
          body: JSON.stringify({ user_code: userCode, decision: 'approve' }),
        });
        assert.equal(verifyRes.status, 200);
      };

      // 1. Default read-only login
      const roErrLines: string[] = [];
      const roErr = new PassThrough();
      roErr.on('data', (chunk) => roErrLines.push(chunk.toString('utf8')));
      const roLoginPromise = runCli(
        ['login', '--url', baseUrl, '--auth-file', authFileRo, '--no-open'],
        {
          stdout: new PassThrough(),
          stderr: roErr,
          sleep: async () => {
            await new Promise((r) => setTimeout(r, 15));
          },
        },
      );
      await approvePendingUserCode(roErrLines);
      assert.equal(await roLoginPromise, 0);

      // Verify status --json reports writeEnabled: false
      let roStatusOut = '';
      const roStatusStdout = new PassThrough();
      roStatusStdout.on('data', (chunk) => {
        roStatusOut += chunk.toString('utf8');
      });
      assert.equal(
        await runCli(['status', '--url', baseUrl, '--auth-file', authFileRo, '--json'], {
          stdout: roStatusStdout,
          stderr: new PassThrough(),
        }),
        0,
      );
      const roStatus = JSON.parse(roStatusOut) as { scope: string; writeEnabled: boolean };
      assert.equal(roStatus.writeEnabled, false);
      assert.equal(scopeIncludesWrite(roStatus.scope), false);

      // Read-only bridge calling writable tool gets MCP_WRITE_SCOPE_REQUIRED
      const roIn = new PassThrough();
      const roOut = new PassThrough();
      let roOutBuf = '';
      roOut.on('data', (c) => {
        roOutBuf += c.toString('utf8');
      });
      const roServePromise = runCli(['serve', '--url', baseUrl, '--auth-file', authFileRo], {
        stdin: roIn,
        stdout: roOut,
        stderr: new PassThrough(),
      });
      roIn.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'create_order_rw', arguments: { orderNo: 'ORD-BLOCKED' } },
        })}\n`,
      );
      roIn.end();
      assert.equal(await roServePromise, 0);
      const roCallResp = JSON.parse(roOutBuf.trim()) as {
        result: {
          isError: boolean;
          content: Array<{ type: string; text: string }>;
          structuredContent: { code: string; message: string };
        };
      };
      assert.equal(roCallResp.result.isError, true);
      assert.equal(roCallResp.result.structuredContent.code, 'MCP_WRITE_SCOPE_REQUIRED');
      // P2-3 regression: Streamable HTTP /mcp JSON-RPC tool error must include --allow-write re-auth hint
      assert.match(roCallResp.result.structuredContent.message, /--allow-write/);
      assert.match(roCallResp.result.content[0]?.text ?? '', /--allow-write/);
      assert.equal(insertedOrders.length, 0);

      // P2-3 regression: `serve --allow-write` must NOT silently reuse cached mcp:read-only credentials
      const mismatchIn = new PassThrough();
      const mismatchOut = new PassThrough();
      let mismatchOutBuf = '';
      mismatchOut.on('data', (c) => {
        mismatchOutBuf += c.toString('utf8');
      });
      const mismatchServePromise = runCli(
        ['serve', '--url', baseUrl, '--auth-file', authFileRo, '--allow-write'],
        {
          stdin: mismatchIn,
          stdout: mismatchOut,
          stderr: new PassThrough(),
        },
      );
      mismatchIn.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'create_order_rw', arguments: { orderNo: 'ORD-MISMATCH' } },
        })}\n`,
      );
      mismatchIn.end();
      assert.equal(await mismatchServePromise, 0);
      const mismatchResp = JSON.parse(mismatchOutBuf.trim()) as {
        result: {
          isError: boolean;
          structuredContent: { code: string; loginCommand: string };
        };
      };
      assert.equal(mismatchResp.result.isError, true);
      assert.equal(mismatchResp.result.structuredContent.code, 'AUTH_REQUIRED');
      assert.match(mismatchResp.result.structuredContent.loginCommand, /--allow-write/);
      assert.equal(insertedOrders.length, 0);

      // 2. Opt-in --allow-write login
      const rwErrLines: string[] = [];
      const rwErr = new PassThrough();
      rwErr.on('data', (chunk) => rwErrLines.push(chunk.toString('utf8')));
      const rwLoginPromise = runCli(
        ['login', '--url', baseUrl, '--auth-file', authFileRw, '--allow-write', '--no-open'],
        {
          stdout: new PassThrough(),
          stderr: rwErr,
          sleep: async () => {
            await new Promise((r) => setTimeout(r, 15));
          },
        },
      );
      await approvePendingUserCode(rwErrLines);
      assert.equal(await rwLoginPromise, 0);

      let rwStatusOut = '';
      const rwStatusStdout = new PassThrough();
      rwStatusStdout.on('data', (chunk) => {
        rwStatusOut += chunk.toString('utf8');
      });
      assert.equal(
        await runCli(['status', '--url', baseUrl, '--auth-file', authFileRw, '--json'], {
          stdout: rwStatusStdout,
          stderr: new PassThrough(),
        }),
        0,
      );
      const rwStatus = JSON.parse(rwStatusOut) as { scope: string; writeEnabled: boolean };
      assert.equal(rwStatus.writeEnabled, true);
      assert.equal(scopeIncludesWrite(rwStatus.scope), true);

      // Writable bridge tools/list surfaces readOnlyHint accurately & tools/call succeeds
      const rwIn = new PassThrough();
      const rwOut = new PassThrough();
      let rwOutBuf = '';
      rwOut.on('data', (c) => {
        rwOutBuf += c.toString('utf8');
      });
      const rwServePromise = runCli(['serve', '--url', baseUrl, '--auth-file', authFileRw], {
        stdin: rwIn,
        stdout: rwOut,
        stderr: new PassThrough(),
      });
      rwIn.write(`${JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/list' })}\n`);
      rwIn.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: { name: 'create_order_rw', arguments: { orderNo: 'ORD-2026-001' } },
        })}\n`,
      );
      rwIn.end();
      assert.equal(await rwServePromise, 0);

      const responses = rwOutBuf
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { id: number; result: Record<string, unknown> });
      const listResp = responses.find((r) => r.id === 10)!;
      const tools = listResp.result.tools as Array<{
        name: string;
        annotations: { readOnlyHint: boolean };
      }>;
      const roTool = tools.find((t) => t.name === 'list_orders_ro')!;
      const rwTool = tools.find((t) => t.name === 'create_order_rw')!;
      assert.equal(roTool.annotations.readOnlyHint, true);
      assert.equal(rwTool.annotations.readOnlyHint, false);

      const callResp = responses.find((r) => r.id === 11)!;
      assert.equal(callResp.result.isError, false);
      assert.equal(insertedOrders.length, 1);
      assert.equal(insertedOrders[0]?.order_no, 'ORD-2026-001');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
