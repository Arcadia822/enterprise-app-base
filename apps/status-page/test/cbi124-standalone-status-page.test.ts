import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { StatusPageRuntimeConfig } from '@local-bi/contracts';
import { TimezoneProvider } from '@local-bi/ui-kit/arc/localized-timestamp';
import {
  createDefaultRuntimeConfig,
  loadRuntimeStatusConfig,
  normalizeRuntimeConfig,
  sanitizeApiBaseUrl,
  sanitizeProbeUrl,
} from '../src/config.ts';
import {
  probeAllTargets,
  probeStatusTarget,
  sanitizeStatusText,
} from '../src/probe.ts';
import { StatusPageApp } from '../src/StatusPageApp.tsx';

const APP_ROOT = resolve(import.meta.dirname, '..');
const REPO_ROOT = resolve(APP_ROOT, '../..');

function collectSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist') continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      collectSourceFiles(full, out);
    } else if (/\.(ts|tsx|css|html|json)$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

describe('CBI-124 Standalone StatusPage (apps/status-page)', () => {
  test('sanitizeProbeUrl accepts safe relative and http(s) URLs and rejects unsafe schemes fail-closed', () => {
    assert.equal(sanitizeProbeUrl('/api/status'), '/api/status');
    assert.equal(sanitizeProbeUrl('/api/health?probe=1'), '/api/health?probe=1');
    assert.equal(sanitizeProbeUrl('https://status.example.internal/api/status'), 'https://status.example.internal/api/status');
    assert.equal(sanitizeProbeUrl('http://127.0.0.1:8080/healthz'), 'http://127.0.0.1:8080/healthz');

    for (const unsafe of [
      '',
      '   ',
      '//evil.example/api/status',
      '/api/status\\..\\secret',
      'javascript:alert(1)',
      'JAVASCRIPT:void(0)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'ftp://example.com/status',
      'https://user:pass@status.example.com/api/status',
      '/api/status\r\nX-Injected: 1',
    ]) {
      assert.equal(sanitizeProbeUrl(unsafe), null, `Expected unsafe URL to be rejected: ${JSON.stringify(unsafe)}`);
    }
  });

  test('loadRuntimeStatusConfig honors priority: window injection > manifest JSON > VITE_STATUS_API_URL > zero-config fallback', async () => {
    const windowCfg: StatusPageRuntimeConfig = {
      schemaVersion: 1,
      brandName: 'Cluster Alpha',
      targets: [
        {
          id: 'edge-gw',
          nameZh: '边缘网关',
          nameEn: 'Edge Gateway',
          url: 'https://alpha.example.internal/api/health',
          kind: 'http_health',
        },
      ],
    };

    const fromWindow = await loadRuntimeStatusConfig({
      windowConfig: windowCfg,
      apiBaseUrl: 'https://ignored.example.internal',
    });
    assert.equal(fromWindow.source, 'window');
    assert.equal(fromWindow.config.brandName, 'Cluster Alpha');
    assert.equal(fromWindow.config.targets.length, 1);
    assert.equal(fromWindow.config.targets[0]?.id, 'edge-gw');

    const manifestFetch: typeof fetch = (async () =>
      new Response(
        JSON.stringify({
          schemaVersion: 1,
          brandName: 'Namespace Beta',
          defaultLocale: 'en',
          targets: [
            {
              id: 'core-status',
              nameZh: '核心状态',
              nameEn: 'Core Status',
              url: 'https://beta.example.internal/api/status',
              kind: 'platform_status',
            },
            {
              id: 'bad-target',
              nameZh: '非法目标',
              nameEn: 'Bad Target',
              url: 'javascript:alert(1)',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as typeof fetch;

    const fromManifest = await loadRuntimeStatusConfig({
      windowConfig: null,
      configUrl: '/status-config.json',
      fetchImpl: manifestFetch,
    });
    assert.equal(fromManifest.source, 'manifest');
    assert.equal(fromManifest.config.brandName, 'Namespace Beta');
    assert.equal(fromManifest.config.defaultLocale, 'en');
    assert.equal(fromManifest.config.targets.length, 1);
    assert.equal(fromManifest.config.targets[0]?.id, 'core-status');

    const missingManifestFetch: typeof fetch = (async () =>
      new Response('Not Found', { status: 404 })) as typeof fetch;

    const fromEnvApi = await loadRuntimeStatusConfig({
      windowConfig: null,
      fetchImpl: missingManifestFetch,
      apiBaseUrl: 'https://gamma.example.internal/',
    });
    assert.equal(fromEnvApi.source, 'env_api');
    assert.deepEqual(
      fromEnvApi.config.targets.map((t) => t.url),
      ['https://gamma.example.internal/api/status', 'https://gamma.example.internal/api/health'],
    );

    const fromDefault = await loadRuntimeStatusConfig({
      windowConfig: null,
      fetchImpl: missingManifestFetch,
      apiBaseUrl: '',
    });
    assert.equal(fromDefault.source, 'default');
    assert.deepEqual(
      fromDefault.config.targets.map((t) => t.url),
      ['/api/status', '/api/health'],
    );

    assert.equal(normalizeRuntimeConfig({ targets: [] }), null);
    assert.equal(normalizeRuntimeConfig(null), null);
    assert.equal(createDefaultRuntimeConfig().targets.length, 2);
  });

  test('live HTTP probe handles manifest + platform_status modules + http_health operational/degraded/outage/unreachable cleanly', async () => {
    const server = createServer((req, res) => {
      const url = req.url ?? '/';
      if (url === '/status-config.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            schemaVersion: 1,
            brandName: 'Acme Platform',
            titleZh: 'Acme 平台可用性',
            titleEn: 'Acme Platform Availability',
            targets: [
              {
                id: 'core-api',
                nameZh: '核心状态接口',
                nameEn: 'Core Status API',
                url: `${baseUrl}/api/status`,
                kind: 'platform_status',
              },
              {
                id: 'worker-health',
                nameZh: '任务节点健康',
                nameEn: 'Worker Health',
                url: `${baseUrl}/api/health-degraded`,
                kind: 'http_health',
              },
              {
                id: 'down-service',
                nameZh: '离线边缘服务',
                nameEn: 'Offline Edge Service',
                url: `${baseUrl}/api/health-down`,
                kind: 'http_health',
              },
            ],
          }),
        );
        return;
      }
      if (url === '/api/status') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            schemaVersion: 1,
            domainId: 'acme-core',
            generatedAt: '2026-12-17T10:00:00.000Z',
            checkedAt: '2026-12-17T10:00:00.000Z',
            overallStatus: 'operational',
            modules: [
              {
                id: 'gateway',
                nameZh: 'API 网关',
                nameEn: 'API Gateway',
                detailZh: '路由转发正常',
                detailEn: 'Routing operational',
                status: 'operational',
                checkedAt: '2026-12-17T10:00:00.000Z',
              },
              {
                id: 'auth-plane',
                nameZh: '身份控制面',
                nameEn: 'Identity Control Plane',
                detailZh: '等待初始化信号',
                detailEn: 'Awaiting telemetry signal',
                status: 'unknown',
                checkedAt: '2026-12-17T10:00:00.000Z',
              },
            ],
          }),
        );
        return;
      }
      if (url === '/api/health-degraded') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, status: 'degraded', checkedAt: '2026-12-17T10:01:00.000Z' }));
        return;
      }
      if (url === '/api/health-down') {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, status: 'outage' }));
        return;
      }
      res.writeHead(404);
      res.end('Not Found');
    });

    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const resolved = await loadRuntimeStatusConfig({
        windowConfig: null,
        configUrl: `${baseUrl}/status-config.json`,
      });
      assert.equal(resolved.source, 'manifest');
      assert.equal(resolved.config.targets.length, 3);

      const snapshot = await probeAllTargets(resolved.config, {
        now: () => new Date('2026-12-17T10:02:00.000Z'),
      });

      assert.equal(snapshot.overallStatus, 'outage');
      assert.equal(snapshot.reachableTargets, 2);
      assert.equal(snapshot.totalTargets, 3);
      assert.equal(snapshot.modules.length, 4);

      const statusById = Object.fromEntries(snapshot.modules.map((m) => [m.id, m.status]));
      assert.equal(statusById['gateway'], 'operational');
      assert.equal(statusById['auth-plane'], 'unknown');
      assert.equal(statusById['worker-health'], 'degraded');
      assert.equal(statusById['down-service'], 'outage');

      const serialized = JSON.stringify(snapshot).toLowerCase();
      assert.equal(serialized.includes('p95'), false);
      assert.equal(serialized.includes('incident'), false);
      assert.equal(serialized.includes('baselatency'), false);
      assert.equal(serialized.includes('slatarget'), false);
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });

  test('unreachable target marks outage and redacts secrets in error text', async () => {
    const failingFetch: typeof fetch = (async () => {
      throw new Error('connect failed Bearer secret_tok_999 postgres://u:p@db.local/app ops@example.com');
    }) as typeof fetch;

    const result = await probeStatusTarget(
      {
        id: 'api-core',
        nameZh: '核心接口',
        nameEn: 'Core API',
        url: 'https://down.example.internal/api/health',
        kind: 'http_health',
      },
      { fetchImpl: failingFetch, now: () => new Date('2026-12-17T10:00:00.000Z') },
    );

    assert.equal(result.reachable, false);
    assert.equal(result.modules[0]?.status, 'outage');
    assert.equal(result.error?.includes('secret_tok_999'), false);
    assert.equal(result.error?.includes('u:p@'), false);
    assert.equal(result.error?.includes('ops@example.com'), false);
    assert.equal(sanitizeStatusText('API_KEY=abc123456'), 'API_KEY=[redacted]');
  });

  test('StatusPageApp renders availability-only UI with timezone-aware checked timestamp and ZERO latency p95 or incidents', async () => {
    const cfg: StatusPageRuntimeConfig = {
      schemaVersion: 1,
      brandName: 'Acme Infra',
      titleZh: 'Acme 基础设施状态',
      titleEn: 'Acme Infrastructure Status',
      targets: [
        {
          id: 'api',
          nameZh: '核心接口',
          nameEn: 'Core API',
          url: '/api/status',
          kind: 'platform_status',
        },
      ],
    };

    const snapshot = await probeAllTargets(cfg, {
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            ok: true,
            schemaVersion: 1,
            domainId: 'acme',
            generatedAt: '2026-12-17T11:00:00.000Z',
            checkedAt: '2026-12-17T11:00:00.000Z',
            overallStatus: 'degraded',
            modules: [
              {
                id: 'api-gw',
                nameZh: '网关服务',
                nameEn: 'Gateway Service',
                detailZh: '运行正常',
                detailEn: 'Healthy',
                status: 'operational',
                checkedAt: '2026-12-17T11:00:00.000Z',
              },
              {
                id: 'sync-worker',
                nameZh: '同步任务',
                nameEn: 'Sync Worker',
                detailZh: '部分降级',
                detailEn: 'Partially degraded',
                status: 'degraded',
                checkedAt: '2026-12-17T11:00:00.000Z',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )) as typeof fetch,
    });

    const htmlZh = renderToStaticMarkup(
      React.createElement(TimezoneProvider, {
        preference: 'Asia/Shanghai',
        children: React.createElement(StatusPageApp, {
          initialConfig: cfg,
          initialConfigSource: 'manifest',
          initialSnapshot: snapshot,
          defaultLocale: 'zh',
          skipInitialProbe: true,
        }),
      }),
    );

    assert.ok(htmlZh.includes('data-testid="standalone-status-page"'));
    assert.ok(htmlZh.includes('data-testid="uptime-status-banner"'));
    assert.ok(htmlZh.includes('data-state="degraded"'));
    assert.ok(htmlZh.includes('部分模块服务降级'));
    assert.ok(htmlZh.includes('data-testid="module-status-api-gw"'));
    assert.ok(htmlZh.includes('data-testid="module-status-sync-worker"'));
    assert.ok(htmlZh.includes('19:00 (UTC+8)'));
    assert.equal(htmlZh.toLowerCase().includes('p95'), false);
    assert.equal(htmlZh.toLowerCase().includes('latency'), false);
    assert.equal(htmlZh.includes('响应延迟'), false);
    assert.equal(htmlZh.includes('历史事件'), false);
    assert.equal(htmlZh.toLowerCase().includes('incidents'), false);

    const htmlEnNy = renderToStaticMarkup(
      React.createElement(TimezoneProvider, {
        preference: 'America/New_York',
        children: React.createElement(StatusPageApp, {
          initialConfig: cfg,
          initialConfigSource: 'manifest',
          initialSnapshot: snapshot,
          defaultLocale: 'en',
          skipInitialProbe: true,
        }),
      }),
    );

    assert.ok(htmlEnNy.includes('Partial service degradation'));
    assert.ok(htmlEnNy.includes('Module Availability'));
    assert.ok(htmlEnNy.includes('06:00 (UTC-5)'));
    assert.equal(htmlEnNy.toLowerCase().includes('p95'), false);
    assert.equal(htmlEnNy.toLowerCase().includes('response time'), false);
    assert.equal(htmlEnNy.toLowerCase().includes('incidents'), false);
  });

  test('apps/status-page is 100% domain-agnostic and deploy/docker/Dockerfile.status-page aligns with apps/status-page/dist', () => {
    const forbiddenTerms = [
      'cloud' + 'wise',
      'fei' + 'shu',
      'bi' + 'table',
      'cash' + 'flow',
      'domains/',
      '@local-bi/domain-',
    ];
    const files = collectSourceFiles(join(APP_ROOT, 'src'));
    assert.ok(files.length >= 4);
    for (const file of files) {
      const content = readFileSync(file, 'utf8').toLowerCase();
      for (const term of forbiddenTerms) {
        assert.equal(content.includes(term), false, `${file} must not contain domain term "${term}"`);
      }
    }

    const pkgJson = JSON.parse(readFileSync(join(APP_ROOT, 'package.json'), 'utf8')) as {
      name: string;
      dependencies?: Record<string, string>;
    };
    assert.equal(pkgJson.name, '@local-bi/status-page');
    for (const dep of Object.keys(pkgJson.dependencies ?? {})) {
      assert.equal(dep.startsWith('@local-bi/domain-'), false, `Unexpected domain dependency: ${dep}`);
    }

    const dockerfilePath = resolve(REPO_ROOT, 'deploy/docker/Dockerfile.status-page');
    assert.equal(existsSync(dockerfilePath), true);
    const dockerfile = readFileSync(dockerfilePath, 'utf8');
    assert.ok(dockerfile.includes('COPY apps/status-page ./apps/status-page'));
    assert.ok(dockerfile.includes('pnpm run build:status-page'));
    assert.ok(dockerfile.includes('VITE_STATUS_API_URL'));
    assert.ok(dockerfile.includes('VITE_STATUS_CONFIG_URL'));
    assert.ok(dockerfile.includes('COPY --from=builder /app/apps/status-page/dist /usr/share/nginx/html'));
    const domainCopyViolations = dockerfile
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /^COPY\s+/i.test(line))
      .flatMap((line) =>
        line
          .replace(/^COPY\s+/i, '')
          .split(/\s+/)
          .filter((tok) => tok.length > 0 && !tok.startsWith('--'))
          .slice(0, -1),
      )
      .filter((src) => /^(?:\.\/)?domains(?:\/|$)/.test(src))
      .filter((src) => !/^(?:\.\/)?domains\/[^/\s]+\/package\.json$/.test(src));
    assert.deepEqual(
      domainCopyViolations,
      [],
      'Dockerfile.status-page must not copy domain source directories (only package.json manifests for frozen-lockfile)',
    );
    assert.equal(dockerfile.includes('RUN printf'), false, 'Dockerfile.status-page must not serve stub printf HTML');

    const nginxConf = readFileSync(resolve(REPO_ROOT, 'deploy/docker/nginx-status.conf'), 'utf8');
    assert.ok(nginxConf.includes('location = /status-config.json'));
    assert.ok(nginxConf.includes('try_files $uri =404;'));
    assert.ok(nginxConf.includes('location /api/'));
    assert.ok(nginxConf.includes('return 404'));

    const webDockerfile = readFileSync(resolve(REPO_ROOT, 'deploy/docker/Dockerfile.web'), 'utf8');
    assert.ok(webDockerfile.includes('ARG VITE_STATUS_PAGE_URL'));
  });

  test('probeStatusTarget fails closed on 200 text/html SPA fallback and malformed JSON (zero false-green)', async () => {
    const htmlFetch: typeof fetch = (async () =>
      new Response('<!doctype html><html><body>SPA</body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      })) as typeof fetch;

    const statusHtmlResult = await probeStatusTarget(
      {
        id: 'api-status',
        nameZh: '状态接口',
        nameEn: 'Status API',
        url: '/api/status',
        kind: 'platform_status',
      },
      { fetchImpl: htmlFetch, now: () => new Date('2026-12-17T10:00:00.000Z') },
    );
    assert.equal(statusHtmlResult.reachable, false);
    assert.equal(statusHtmlResult.modules[0]?.status, 'outage');

    const healthHtmlResult = await probeStatusTarget(
      {
        id: 'api-health',
        nameZh: '健康探针',
        nameEn: 'Health Probe',
        url: '/api/health',
        kind: 'http_health',
      },
      { fetchImpl: htmlFetch, now: () => new Date('2026-12-17T10:00:00.000Z') },
    );
    assert.equal(healthHtmlResult.reachable, false);
    assert.equal(healthHtmlResult.modules[0]?.status, 'outage');

    const corruptJsonFetch: typeof fetch = (async () =>
      new Response('{corrupt-json', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;

    const corruptStatus = await probeStatusTarget(
      {
        id: 'api-status',
        nameZh: '状态接口',
        nameEn: 'Status API',
        url: '/api/status',
        kind: 'platform_status',
      },
      { fetchImpl: corruptJsonFetch, now: () => new Date('2026-12-17T10:00:00.000Z') },
    );
    assert.equal(corruptStatus.reachable, false);
    assert.equal(corruptStatus.modules[0]?.status, 'outage');

    const corruptHealth = await probeStatusTarget(
      {
        id: 'api-health',
        nameZh: '健康探针',
        nameEn: 'Health Probe',
        url: '/api/health',
        kind: 'http_health',
      },
      { fetchImpl: corruptJsonFetch, now: () => new Date('2026-12-17T10:00:00.000Z') },
    );
    assert.equal(corruptHealth.reachable, false);
    assert.equal(corruptHealth.modules[0]?.status, 'outage');

    assert.equal(sanitizeApiBaseUrl('https://api.example.internal?env=prod'), null);
    assert.equal(sanitizeApiBaseUrl('https://api.example.internal/#frag'), null);
    assert.equal(sanitizeApiBaseUrl('https://api.example.internal/'), 'https://api.example.internal');

    // Initial unprobed render must not fabricate Nov 30 timestamp
    const loadingHtml = renderToStaticMarkup(
      React.createElement(TimezoneProvider, {
        preference: 'Asia/Shanghai',
        children: React.createElement(StatusPageApp, {
          initialConfig: createDefaultRuntimeConfig(),
          initialSnapshot: null,
          defaultLocale: 'en',
          skipInitialProbe: true,
        }),
      }),
    );
    assert.ok(loadingHtml.includes('Checked: —'));
    assert.equal(loadingHtml.includes('11-30 19:00'), false);
  });
});
