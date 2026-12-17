import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, test } from 'node:test';
import {
  isValidAgentGuideDocFilename,
  validateApiDomainExtension,
  type ApiDomainExtension,
} from '@local-bi/contracts';
import {
  createAgentGuideRegistry,
  createPlatformRequestHandler,
  createPlatformServer,
  evaluateDcdnRoute,
  parseAgentGuideDocFilename,
  resolveAgentGuideOrigin,
  resolveAuthConfigFromEnv,
  STARTER_MCP_TOOL_NAMES,
} from '../src/index.ts';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

function createTestDomainExtension(
  overrides?: Partial<ApiDomainExtension>,
): ApiDomainExtension {
  return {
    domainId: 'acme-analytics',
    slices: [
      {
        name: 'summary_cube',
        lakeArtifact: 'ads/summary_cube.json',
        wave: 1,
        cerbosResource: 'bi_slice',
        cerbosAction: 'view_summary',
        targetKind: 'summary_cube',
        orderBy: ['biz_date DESC'],
      },
    ],
    columnWhitelists: {
      summary_cube: {
        biz_date: { col: 'biz_date', duckdbType: 'DATE' },
      },
    },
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
    mcpServerInfo: {
      name: 'Acme BI MCP',
      version: '2.1.0',
    },
    agentGuide: {
      appName: 'Acme Analytics BI',
    },
    ...overrides,
  };
}

interface RawHttpResult {
  readonly statusCode: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

function sendRawHttp(
  port: number,
  method: string,
  rawPath: string,
  headers?: Record<string, string>,
): Promise<RawHttpResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path: rawPath,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolvePromise({
            statusCode: res.statusCode ?? 0,
            headers: res.headers as Record<string, string | string[] | undefined>,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', rejectPromise);
    req.end();
  });
}

function invokeHandlerDirectly(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
  method: string,
  rawUrl: string,
  headers: Record<string, string> = {},
): Promise<RawHttpResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const normalizedHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
      normalizedHeaders[k.toLowerCase()] = v;
    }
    let statusCode = 200;
    const responseHeaders: Record<string, string | string[] | undefined> = {};
    const chunks: Buffer[] = [];
    const req = {
      method,
      url: rawUrl,
      headers: normalizedHeaders,
      socket: {},
    } as unknown as IncomingMessage;
    const resObj = {
      headersSent: false,
      writableEnded: false,
      writeHead(code: number, hdrs?: Record<string, string | string[]>) {
        statusCode = code;
        resObj.headersSent = true;
        if (hdrs) {
          for (const [k, v] of Object.entries(hdrs)) {
            responseHeaders[k.toLowerCase()] = v;
          }
        }
        return resObj;
      },
      end(chunk?: string | Buffer) {
        if (chunk !== undefined) {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
        }
        resObj.writableEnded = true;
        resolvePromise({
          statusCode,
          headers: responseHeaders,
          body: Buffer.concat(chunks).toString('utf8'),
        });
        return resObj;
      },
    };
    const res = resObj as unknown as ServerResponse;

    handler(req, res).catch(rejectPromise);
  });
}

function startServer(server: Server): Promise<number> {
  return new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        rejectPromise(new Error('Failed to bind ephemeral TCP port'));
        return;
      }
      resolvePromise(addr.port);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolvePromise) => {
    server.close(() => resolvePromise());
  });
}

describe('CBI-81: Platform-generic /agent-guide/:doc route, security, extensibility, and routing parity', () => {
  const servers: Server[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop()!;
      await closeServer(s);
    }
    while (tempDirs.length > 0) {
      const d = tempDirs.pop()!;
      rmSync(d, { recursive: true, force: true });
    }
  });

  test('GET and HEAD /agent-guide/mcp.md serve public read-only markdown with dynamic origin, RFC 8628 Device Flow, Path A+B, and all 10 Starter MCP tools', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi81-guide-'));
    tempDirs.push(lakeRoot);

    const server = createPlatformServer({
      domainExtension: createTestDomainExtension(),
      lakeRoot,
      auth: { config: resolveAuthConfigFromEnv({}) },
      controlPlane: { statePath: null },
    });
    servers.push(server);
    const port = await startServer(server);

    const lanRes = await sendRawHttp(port, 'GET', '/agent-guide/mcp.md', {
      Host: '10.1.23.78:3000',
    });
    assert.equal(lanRes.statusCode, 200);
    assert.equal(lanRes.headers['content-type'], 'text/markdown; charset=utf-8');
    assert.equal(lanRes.headers['cache-control'], 'public, max-age=300');
    assert.equal(lanRes.headers['x-content-type-options'], 'nosniff');
    const vary = String(lanRes.headers.vary ?? '').toLowerCase();
    assert.ok(vary.includes('host'));
    assert.ok(vary.includes('x-forwarded-host'));
    assert.ok(vary.includes('x-forwarded-proto'));

    const md = lanRes.body;
    assert.ok(md.includes('Acme Analytics BI'));
    assert.ok(md.includes('http://10.1.23.78:3000/mcp'));
    assert.ok(md.includes('http://10.1.23.78:3000/api/auth/device/code'));
    assert.ok(md.includes('http://10.1.23.78:3000/api/auth/device/token'));
    assert.ok(md.includes('http://10.1.23.78:3000/device'));
    assert.equal(md.includes('localhost'), false, 'Rendered guide must not hardcode localhost');

    assert.ok(md.includes('bi-mcp-cli'));
    assert.ok(md.includes('mcp:read offline_access'));
    assert.ok(md.includes('verification_uri_complete'));
    assert.ok(md.includes('authorization_pending'));
    assert.ok(md.includes('slow_down'));
    assert.ok(md.includes('interval'));
    assert.ok(md.includes('refresh_token'));
    assert.ok(md.includes('0600'));
    assert.ok(/single-flight/i.test(md));
    assert.ok(/\bCAS\b/.test(md));
    assert.ok(/NEVER print/i.test(md));

    assert.ok(md.includes('Path A'));
    assert.ok(md.includes('Streamable HTTP'));
    assert.ok(md.includes('Authorization: Bearer'));
    assert.ok(md.includes('Path B'));
    assert.ok(md.includes('bi-mcp-bridge'));
    assert.ok(md.includes('packages/mcp-bridge'));

    for (const forbiddenHarness of ['Claude Code', 'Workbuddy', 'Cursor']) {
      assert.equal(
        md.includes(forbiddenHarness),
        false,
        `Guide must remain harness-agnostic (found "${forbiddenHarness}")`,
      );
    }

    assert.equal(STARTER_MCP_TOOL_NAMES.length, 10);
    for (const toolName of STARTER_MCP_TOOL_NAMES) {
      assert.ok(md.includes(`\`${toolName}\``), `Guide must document starter MCP tool "${toolName}"`);
    }

    const headRes = await sendRawHttp(port, 'HEAD', '/agent-guide/mcp.md', {
      Host: '10.1.23.78:3000',
    });
    assert.equal(headRes.statusCode, 200);
    assert.equal(headRes.headers['content-type'], 'text/markdown; charset=utf-8');
    assert.equal(headRes.headers['cache-control'], 'public, max-age=300');
    assert.equal(headRes.headers['x-content-type-options'], 'nosniff');
    assert.equal(headRes.headers['content-length'], String(Buffer.byteLength(md, 'utf8')));
    assert.equal(headRes.body, '');

    const forwardedRes = await sendRawHttp(port, 'GET', '/agent-guide/mcp.md', {
      Host: 'internal-worker:3001',
      'X-Forwarded-Proto': 'https',
      'X-Forwarded-Host': 'bi.corp.example:8443',
    });
    assert.equal(forwardedRes.statusCode, 200);
    assert.ok(forwardedRes.body.includes('https://bi.corp.example:8443/mcp'));
    assert.ok(forwardedRes.body.includes('https://bi.corp.example:8443/api/auth/device/code'));
    assert.equal(forwardedRes.body.includes('internal-worker'), false);
  });

  test('Strictly blocks path traversal, encoded slashes, invalid filenames, unknown docs (404), and non-GET/HEAD methods (405)', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi81-sec-'));
    tempDirs.push(lakeRoot);

    const server = createPlatformServer({
      domainExtension: createTestDomainExtension(),
      lakeRoot,
      auth: { config: resolveAuthConfigFromEnv({}) },
      controlPlane: { statePath: null },
    });
    servers.push(server);
    const port = await startServer(server);

    const blockedHttpPaths = [
      '/agent-guide',
      '/agent-guide/',
      '/agent-guide/sub%2fmcp.md',
      '/agent-guide/..%5cmcp.md',
      '/agent-guide/nested/mcp.md',
      '/agent-guide/mcp.md/',
      '/agent-guide/mcp.txt',
      '/agent-guide/MCP.md',
      '/agent-guide/.hidden.md',
      '/agent-guide/a..b.md',
      '/agent-guide/unknown.md',
      '/agent-guide/mcp.md%00.txt',
    ];

    for (const badPath of blockedHttpPaths) {
      const res = await sendRawHttp(port, 'GET', badPath, { Host: '10.1.23.78:3000' });
      assert.equal(res.statusCode, 404, `Expected 404 for "${badPath}", got ${res.statusCode}`);
      assert.equal(res.headers['x-content-type-options'], 'nosniff');
    }

    // Exercise raw un-normalized traversal URLs directly against PlatformRequestHandler
    // (mirrors Node/Vercel behavior where req.url is not pre-normalized by the runtime).
    const directHandler = createPlatformRequestHandler({
      domainExtension: createTestDomainExtension(),
      lakeRoot,
      auth: { config: resolveAuthConfigFromEnv({}) },
      controlPlane: { statePath: null },
    });
    const rawTraversalPaths = [
      '/agent-guide/..',
      '/agent-guide/../healthz',
      '/agent-guide/foo/../mcp.md',
      '/agent-guide/%2e%2e/mcp.md',
      '/agent-guide/%2E%2E/healthz',
      '/agent-guide/sub%2fmcp.md',
      '/agent-guide/..%5cmcp.md',
    ];
    for (const rawPath of rawTraversalPaths) {
      const res = await invokeHandlerDirectly(directHandler, 'GET', rawPath, {
        Host: '10.1.23.78:3000',
      });
      assert.equal(res.statusCode, 404, `Expected 404 for raw traversal "${rawPath}", got ${res.statusCode}`);
      assert.equal(res.headers['x-content-type-options'], 'nosniff');
    }

    const postValid = await sendRawHttp(port, 'POST', '/agent-guide/mcp.md', {
      Host: '10.1.23.78:3000',
    });
    assert.equal(postValid.statusCode, 405);
    assert.equal(postValid.headers.allow, 'GET, HEAD');

    const postUnknown = await sendRawHttp(port, 'POST', '/agent-guide/unknown.md', {
      Host: '10.1.23.78:3000',
    });
    assert.equal(postUnknown.statusCode, 404);

    assert.equal(parseAgentGuideDocFilename('/agent-guide/mcp.md?v=1'), 'mcp.md');
    assert.equal(parseAgentGuideDocFilename('/agent-guide/foo/../mcp.md'), null);
    assert.equal(parseAgentGuideDocFilename('/agent-guide/%2e%2e/mcp.md'), null);
    assert.equal(parseAgentGuideDocFilename('/agent-guide/a..b.md'), null);
    assert.equal(isValidAgentGuideDocFilename('custom_guide-v2.md'), true);
    assert.equal(isValidAgentGuideDocFilename('a..b.md'), false);
    assert.equal(isValidAgentGuideDocFilename('-bad.md'), false);
  });

  test('Sanitizes untrusted/injected Host and X-Forwarded-Host headers and enforces allowlist when configured', async () => {
    const injectedReq = {
      headers: {
        'x-forwarded-proto': 'https\r\nX-Injected: 1',
        'x-forwarded-host': 'evil.test\r\n# Pwned',
        host: '10.1.23.78:3000',
      },
      socket: {},
    } as unknown as IncomingMessage;
    assert.equal(
      resolveAgentGuideOrigin({ req: injectedReq }),
      'http://10.1.23.78:3000',
    );

    const commaSmuggledReq = {
      headers: {
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'evil.test, bi.corp.example',
        host: '10.1.23.78:3000',
      },
      socket: {},
    } as unknown as IncomingMessage;
    assert.equal(
      resolveAgentGuideOrigin({ req: commaSmuggledReq }),
      'https://10.1.23.78:3000',
    );

    const markdownInjectionReq = {
      headers: {
        'x-forwarded-host': 'evil.test](https://phish.test)',
        host: 'bad host/path',
      },
      socket: {},
    } as unknown as IncomingMessage;
    const fallbackOrigin = resolveAgentGuideOrigin({ req: markdownInjectionReq });
    assert.equal(fallbackOrigin, 'https://<your-bi-origin>');
    assert.equal(fallbackOrigin.includes('localhost'), false);

    // Non-empty allowedOrigins whose entries are all filtered out by cookieSecure must fail closed.
    const filteredAllowlistReq = {
      headers: {
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'phishing.evil.test',
        host: '10.1.23.78:3000',
      },
      socket: {},
    } as unknown as IncomingMessage;
    assert.equal(
      resolveAgentGuideOrigin({
        req: filteredAllowlistReq,
        allowedOrigins: ['http://insecure-only.example'],
        cookieSecure: true,
      }),
      'https://<your-bi-origin>',
    );

    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi81-allowlist-'));
    tempDirs.push(lakeRoot);
    const server = createPlatformServer({
      domainExtension: createTestDomainExtension(),
      lakeRoot,
      auth: {
        config: resolveAuthConfigFromEnv({
          AUTH_ALLOWED_ORIGINS: 'https://bi.prod.example',
          COOKIE_SECURE: 'true',
        }),
      },
      controlPlane: { statePath: null },
    });
    servers.push(server);
    const port = await startServer(server);

    const spoofedRes = await sendRawHttp(port, 'GET', '/agent-guide/mcp.md', {
      Host: 'internal:3001',
      'X-Forwarded-Proto': 'http',
      'X-Forwarded-Host': 'phishing.evil.test',
    });
    assert.equal(spoofedRes.statusCode, 200);
    assert.equal(spoofedRes.body.includes('phishing.evil.test'), false);
    assert.ok(spoofedRes.body.includes('https://bi.prod.example/mcp'));
  });

  test('Supports extensible domain-registered docs and notes via ApiDomainExtension SPI and validates filenames fail-closed', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi81-ext-'));
    tempDirs.push(lakeRoot);

    const ext = createTestDomainExtension({
      agentGuide: {
        appName: 'Acme Analytics BI',
        mcpGuideNotes: 'Always verify quarterly reporting cutoffs.',
        docs: [
          {
            filename: 'analytics-playbook.md',
            title: 'Analytics Playbook',
            render: (ctx) =>
              `# ${ctx.appName} Playbook\n\nMCP endpoint: ${ctx.mcpEndpoint}\nDomain: ${ctx.domainId}\n`,
          },
        ],
      },
    });
    assert.equal(validateApiDomainExtension(ext).ok, true);

    const server = createPlatformServer({
      domainExtension: ext,
      lakeRoot,
      auth: { config: resolveAuthConfigFromEnv({}) },
      controlPlane: { statePath: null },
    });
    servers.push(server);
    const port = await startServer(server);

    const customRes = await sendRawHttp(port, 'GET', '/agent-guide/analytics-playbook.md', {
      Host: 'bi.acme.internal:4000',
    });
    assert.equal(customRes.statusCode, 200);
    assert.equal(customRes.headers['content-type'], 'text/markdown; charset=utf-8');
    assert.ok(customRes.body.includes('# Acme Analytics BI Playbook'));
    assert.ok(customRes.body.includes('MCP endpoint: http://bi.acme.internal:4000/mcp'));
    assert.ok(customRes.body.includes('Domain: acme-analytics'));

    const mcpRes = await sendRawHttp(port, 'GET', '/agent-guide/mcp.md', {
      Host: 'bi.acme.internal:4000',
    });
    assert.equal(mcpRes.statusCode, 200);
    assert.ok(mcpRes.body.includes('Always verify quarterly reporting cutoffs.'));

    const invalidExt = createTestDomainExtension({
      agentGuide: {
        docs: [
          {
            filename: '../escape.md',
            render: () => '# bad',
          },
        ],
      },
    });
    const invalidValidation = validateApiDomainExtension(invalidExt);
    assert.equal(invalidValidation.ok, false);
    assert.ok(
      invalidValidation.issues.some((i) => i.code === 'API_EXT_INVALID_AGENT_GUIDE_DOC_FILENAME'),
    );
    assert.throws(() =>
      createAgentGuideRegistry({
        domainExtension: invalidExt,
        mcpServerInfo: { name: 'Acme BI MCP', version: '1.0.0' },
      }),
    );

    const dupExt = createTestDomainExtension({
      agentGuide: {
        docs: [
          { filename: 'dup.md', render: () => '# one' },
          { filename: 'dup.md', render: () => '# two' },
        ],
      },
    });
    assert.equal(validateApiDomainExtension(dupExt).ok, false);
    assert.throws(() =>
      createAgentGuideRegistry({
        domainExtension: dupExt,
        mcpServerInfo: { name: 'Acme BI MCP', version: '1.0.0' },
      }),
    );
  });

  test('Routing parity: K8s Ingress, Vite dev proxy, and DCDN routing policy route /agent-guide/* to API before SPA fallback', () => {
    const ingressYaml = readFileSync(join(REPO_ROOT, 'deploy/k8s/base/ingress.yaml'), 'utf8');
    const agentGuideIdx = ingressYaml.indexOf('path: /agent-guide');
    const spaFallbackIdx = ingressYaml.indexOf('path: /\n');
    assert.ok(agentGuideIdx >= 0, 'deploy/k8s/base/ingress.yaml must route /agent-guide to API');
    assert.ok(spaFallbackIdx >= 0, 'deploy/k8s/base/ingress.yaml must retain / SPA fallback');
    assert.ok(
      agentGuideIdx < spaFallbackIdx,
      'deploy/k8s/base/ingress.yaml /agent-guide rule must appear before / SPA fallback',
    );

    const viteConfigText = readFileSync(join(REPO_ROOT, 'apps/web/vite.config.ts'), 'utf8');
    assert.match(viteConfigText, /['"]\/agent-guide['"]\s*:\s*\{/);

    const dcdnMatch = evaluateDcdnRoute({
      method: 'GET',
      rawUrl: '/agent-guide/mcp.md',
    });
    assert.equal(dcdnMatch.allowed, true);
    assert.equal(dcdnMatch.originPool, 'origin_api');
    assert.equal(dcdnMatch.routeClass, 'dynamic_api');
  });
});
