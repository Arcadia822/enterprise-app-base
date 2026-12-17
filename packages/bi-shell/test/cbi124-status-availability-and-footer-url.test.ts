import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  validateBiDomainPlugin,
  type BiDomainPlugin,
  type PlatformStatusResponse,
} from '@local-bi/contracts';
import { TimezoneProvider } from '@local-bi/ui-kit/arc/localized-timestamp';
import { UptimeStatus } from '@local-bi/ui-kit/arc/blocks/uptime-status/uptime-status.tsx';
import {
  TODAY,
  daysFor,
  deriveOverallStatus,
  longDate,
  uptimeOf,
  type Service,
} from '@local-bi/ui-kit/arc/blocks/uptime-status/uptime-data.ts';
import {
  AppSidebarFooter,
  StatusPageMenuEntry,
  resolveConfiguredStatusPageUrl,
  sanitizeExternalStatusPageUrl,
} from '../src/components/AppSidebarFooter.tsx';
import { AppLoginPage } from '../src/pages/LoginPage.tsx';
import {
  AppStatusPage,
  mapPlatformStatusToServices,
} from '../src/pages/StatusPage.tsx';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

const GENERIC_PLUGIN: BiDomainPlugin = {
  domainId: 'acme-ops',
  storagePrefix: 'acme_ops',
  brand: {
    name: 'Acme Ops',
    shortName: 'AO',
    defaultLocale: 'zh',
  },
  navigation: {
    defaultRoute: 'overview',
    items: [
      {
        id: 'overview',
        menuCode: 'overview',
        label: { zh: '总览', en: 'Overview' },
        order: 1,
      },
    ],
  },
  getPageTitle: ({ locale }) => (locale === 'zh' ? '总览' : 'Overview'),
};

function makePlatformStatus(
  overrides: Partial<PlatformStatusResponse> = {},
): PlatformStatusResponse {
  return {
    ok: true,
    schemaVersion: 1,
    domainId: 'acme-ops',
    generatedAt: '2026-12-17T11:00:00.000Z',
    checkedAt: '2026-12-17T11:00:00.000Z',
    overallStatus: 'operational',
    modules: [
      {
        id: 'platform-api',
        nameZh: '平台 API',
        nameEn: 'Platform API',
        detailZh: '运行正常',
        detailEn: 'Operational',
        status: 'operational',
        signalSource: 'api',
        checkedAt: '2026-12-17T11:00:00.000Z',
      },
      {
        id: 'platform-auth',
        nameZh: '身份控制面',
        nameEn: 'Identity Control Plane',
        detailZh: '运行正常',
        detailEn: 'Operational',
        status: 'operational',
        signalSource: 'auth',
        checkedAt: '2026-12-17T11:00:00.000Z',
      },
    ],
    batchHealth: {
      window: {
        windowId: '1900',
        timezone: 'Asia/Shanghai',
        batchStartHhmm: '19:00',
        reportDispatchHhmm: '19:00',
      },
      status: 'healthy',
      retainedFallbackActive: false,
      latestBatch: null,
      latestSchedulerRun: null,
      recentBatches: [],
    },
    releasePointer: {
      releaseExists: true,
      storageBackend: 'local',
      activeVersion: '20261217_1900',
      previousVersion: null,
      pointerRevision: 1,
      switchedAt: '2026-12-17T11:00:00.000Z',
      isSynthetic: true,
      sourceMode: 'local-synthetic',
      manifestSha256: 'abc123',
      artifactCount: 1,
      availableVersions: [],
      recentHistory: [],
      latestRollbackDrill: null,
    },
    warmupTelemetry: {
      dcdnEnabled: false,
      edgeSlicePathStyle: 'version_prefix',
      enforceActiveVersion: true,
      latestReceipt: null,
      edgeSignatureMetrics: {
        totalRequests: 0,
        allowedRequests: 0,
        deniedRequests: 0,
      },
    },
    controlPlaneHealth: {
      status: 'ok',
      securityEpoch: 2,
      policyRevision: 3,
      killSwitchActive: false,
      mcpEnabled: true,
      updatedAt: '2026-12-17T11:00:00.000Z',
      authProvider: 'mock',
      controlPlaneDriver: 'memory',
    },
    diagnostics: {
      uptimeSeconds: 1800,
      syntheticDataOnly: true,
      redactedSecrets: true,
      viewerRole: 'authenticated',
      canTriggerRollback: false,
    },
    ...overrides,
  };
}

describe('CBI-124 Availability-only StatusPage & VITE_STATUS_PAGE_URL footer behavior', () => {
  test('UptimeStatus renders global banner, per-module operational/degraded/outage/unknown badges, uptime bars, and timezone-aware timestamp with ZERO p95 or incidents', () => {
    const services: Service[] = [
      {
        id: 'mod-ok',
        nameZh: '核心接口',
        nameEn: 'Core API',
        detailZh: '网关接口',
        detailEn: 'Gateway API',
        status: 'operational',
      },
      {
        id: 'mod-deg',
        nameZh: '批处理引擎',
        nameEn: 'Batch Engine',
        detailZh: '降级运行',
        detailEn: 'Degraded run',
        status: 'degraded',
      },
      {
        id: 'mod-out',
        nameZh: '边缘缓存',
        nameEn: 'Edge Cache',
        detailZh: '节点不可用',
        detailEn: 'Node unavailable',
        status: 'outage',
      },
      {
        id: 'mod-unk',
        nameZh: '外部探针',
        nameEn: 'External Probe',
        detailZh: '暂无数据',
        detailEn: 'No telemetry yet',
        status: 'unknown',
      },
    ];

    assert.equal(deriveOverallStatus(services), 'outage');
    assert.equal(uptimeOf(daysFor(services[0]!)), 100);
    assert.equal(uptimeOf(daysFor(services[3]!)), null);

    const htmlZh = renderToStaticMarkup(
      React.createElement(TimezoneProvider, {
        preference: 'Asia/Shanghai',
        children: React.createElement(UptimeStatus, {
          locale: 'zh',
          brandTitleZh: 'Acme 状态',
          services,
          lastCheckedAt: '2026-12-17T11:00:00.000Z',
        }),
      }),
    );

    assert.ok(htmlZh.includes('data-state="outage"'));
    assert.ok(htmlZh.includes('核心模块服务不可用'));
    assert.ok(htmlZh.includes('data-testid="module-status-mod-ok"'));
    assert.ok(htmlZh.includes('data-testid="module-status-mod-deg"'));
    assert.ok(htmlZh.includes('data-testid="module-status-mod-out"'));
    assert.ok(htmlZh.includes('data-testid="module-status-mod-unk"'));
    assert.ok(htmlZh.includes('19:00 (UTC+8)'));
    assert.equal(htmlZh.toLowerCase().includes('p95'), false);
    assert.equal(htmlZh.toLowerCase().includes('p50'), false);
    assert.equal(htmlZh.includes('响应延迟'), false);
    assert.equal(htmlZh.includes('历史事件'), false);
    assert.equal(htmlZh.includes('模拟告警'), false);

    const htmlEn = renderToStaticMarkup(
      React.createElement(TimezoneProvider, {
        preference: 'America/New_York',
        children: React.createElement(UptimeStatus, {
          locale: 'en',
          brandTitleEn: 'Acme Status',
          services,
          lastCheckedAt: '2026-12-17T11:00:00.000Z',
        }),
      }),
    );

    assert.ok(htmlEn.includes('Major service outage'));
    assert.ok(htmlEn.includes('06:00 (UTC-5)'));
    assert.equal(htmlEn.toLowerCase().includes('p95'), false);
    assert.equal(htmlEn.toLowerCase().includes('response time'), false);
    assert.equal(htmlEn.toLowerCase().includes('incidents'), false);
    assert.equal(htmlEn.toLowerCase().includes('simulate incident'), false);
  });

  test('AppStatusPage and mapPlatformStatusToServices render module availability cleanly without p95 or incidents', () => {
    const status = makePlatformStatus({
      overallStatus: 'degraded',
      modules: [
        {
          id: 'platform-api',
          nameZh: '平台 API',
          nameEn: 'Platform API',
          detailZh: '部分降级',
          detailEn: 'Partially degraded',
          status: 'degraded',
          signalSource: 'api',
          checkedAt: '2026-12-17T11:00:00.000Z',
        },
      ],
    });

    const mapped = mapPlatformStatusToServices(status);
    assert.equal(mapped.length, 1);
    assert.equal(mapped[0]?.status, 'degraded');

    const html = renderToStaticMarkup(
      React.createElement(TimezoneProvider, {
        preference: 'Asia/Shanghai',
        children: React.createElement(AppStatusPage, {
          plugin: GENERIC_PLUGIN,
          locale: 'en',
          onToggleLocale: () => {},
          isAuthenticated: true,
          onBack: () => {},
          initialStatus: status,
          skipInitialFetch: true,
        }),
      }),
    );

    assert.ok(html.includes('Partial service degradation'));
    assert.ok(html.includes('data-testid="module-status-platform-api"'));
    assert.ok(html.includes('19:00 (UTC+8)'));
    assert.equal(html.toLowerCase().includes('p95'), false);
    assert.equal(html.toLowerCase().includes('incidents'), false);
    assert.equal(html.toLowerCase().includes('response time'), false);
  });

  test('sanitizeExternalStatusPageUrl and resolveConfiguredStatusPageUrl validate VITE_STATUS_PAGE_URL fail-closed', () => {
    assert.equal(
      sanitizeExternalStatusPageUrl('https://status.example.com'),
      'https://status.example.com/',
    );
    assert.equal(
      sanitizeExternalStatusPageUrl('http://127.0.0.1:8080/status?env=prod'),
      'http://127.0.0.1:8080/status?env=prod',
    );
    assert.equal(
      resolveConfiguredStatusPageUrl(undefined, {
        VITE_STATUS_PAGE_URL: 'https://status.acme.test/live',
      }),
      'https://status.acme.test/live',
    );

    for (const bad of [
      '',
      '   ',
      '/status',
      '//evil.example/status',
      'javascript:alert(1)',
      'JAVASCRIPT:alert(document.domain)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      'https://user:pass@status.example.com/',
      'https://status.example.com/\r\nfoo',
    ]) {
      assert.equal(sanitizeExternalStatusPageUrl(bad), null, `Must reject unsafe URL: ${JSON.stringify(bad)}`);
      assert.equal(
        resolveConfiguredStatusPageUrl(undefined, { VITE_STATUS_PAGE_URL: bad }),
        null,
        `Env resolver must reject unsafe VITE_STATUS_PAGE_URL: ${JSON.stringify(bad)}`,
      );
    }
  });

  test('AppSidebarFooter switches cleanly between external StatusPage link (noopener noreferrer) and in-app fallback', async () => {
    const source = readFileSync(
      resolve(REPO_ROOT, 'packages/bi-shell/src/components/AppSidebarFooter.tsx'),
      'utf8',
    );
    assert.ok(source.includes('VITE_STATUS_PAGE_URL'));
    assert.ok(source.includes('target="_blank"'));
    assert.ok(source.includes('rel="noopener noreferrer"'));
    assert.ok(source.includes('data-status-link-mode="external"'));
    assert.ok(source.includes('data-status-link-mode="in-app"'));

    // Verify helper behavior across valid https, valid http, unsafe javascript:, and empty fallback
    const validHttps = resolveConfiguredStatusPageUrl('https://status.example.org/board');
    assert.equal(validHttps, 'https://status.example.org/board');

    const validHttp = resolveConfiguredStatusPageUrl('http://status.internal:8080');
    assert.equal(validHttp, 'http://status.internal:8080/');

    const unsafeJs = resolveConfiguredStatusPageUrl('javascript:alert(1)');
    assert.equal(unsafeJs, null);

    const emptyFallback = resolveConfiguredStatusPageUrl('');
    assert.equal(emptyFallback, null);
  });

  test('StatusPageMenuEntry & AppSidebarFooter render external anchor (target=_blank rel=noopener noreferrer) for valid http(s) VITE_STATUS_PAGE_URL and fall back fail-closed to in-app button when unsafe or empty', () => {
    const httpsHtml = renderToStaticMarkup(
      React.createElement(StatusPageMenuEntry, {
        locale: 'en',
        envRecord: { VITE_STATUS_PAGE_URL: 'https://status.acme.test/board' },
        onOpenStatus: () => {},
      }),
    );
    assert.ok(httpsHtml.includes('<a '));
    assert.ok(httpsHtml.includes('data-testid="sidebar-status-page-link"'));
    assert.ok(httpsHtml.includes('data-status-link-mode="external"'));
    assert.ok(httpsHtml.includes('href="https://status.acme.test/board"'));
    assert.ok(httpsHtml.includes('target="_blank"'));
    assert.ok(httpsHtml.includes('rel="noopener noreferrer"'));

    const httpHtml = renderToStaticMarkup(
      React.createElement(StatusPageMenuEntry, {
        locale: 'zh',
        statusPageUrl: 'http://127.0.0.1:8080/status',
        onOpenStatus: () => {},
      }),
    );
    assert.ok(httpHtml.includes('<a '));
    assert.ok(httpHtml.includes('data-status-link-mode="external"'));
    assert.ok(httpHtml.includes('href="http://127.0.0.1:8080/status"'));
    assert.ok(httpHtml.includes('rel="noopener noreferrer"'));
    assert.ok(httpHtml.includes('服务状态'));

    const unsafeJsHtml = renderToStaticMarkup(
      React.createElement(StatusPageMenuEntry, {
        locale: 'en',
        envRecord: { VITE_STATUS_PAGE_URL: 'javascript:alert(1)' },
        onOpenStatus: () => {},
      }),
    );
    assert.ok(unsafeJsHtml.includes('<button '));
    assert.ok(unsafeJsHtml.includes('data-status-link-mode="in-app"'));
    assert.equal(unsafeJsHtml.includes('javascript:'), false);
    assert.equal(unsafeJsHtml.includes('href='), false);

    const emptyFallbackHtml = renderToStaticMarkup(
      React.createElement(StatusPageMenuEntry, {
        locale: 'en',
        envRecord: { VITE_STATUS_PAGE_URL: '' },
        onOpenStatus: () => {},
      }),
    );
    assert.ok(emptyFallbackHtml.includes('<button '));
    assert.ok(emptyFallbackHtml.includes('data-status-link-mode="in-app"'));

    const footerHtml = renderToStaticMarkup(
      React.createElement(AppSidebarFooter, {
        brandName: 'Acme Ops',
        locale: 'en',
        onLocaleChange: () => {},
        user: { displayName: 'Alex Rivera', email: 'alex@acme.test' },
        appearance: 'light',
        onAppearanceChange: () => {},
        onOpenSettings: () => {},
        statusPageUrl: 'https://status.acme.test/',
        onOpenStatus: () => {},
      }),
    );
    assert.ok(footerHtml.includes('data-user-menu=""'));
  });

  test('AppLoginPage honors VITE_STATUS_PAGE_URL fail-closed, deriveOverallStatus never masks degraded modules, strip dates honor active timeZone, and SPI validator accepts availability-only services', () => {
    const loginExternalHtml = renderToStaticMarkup(
      React.createElement(AppLoginPage, {
        plugin: GENERIC_PLUGIN,
        locale: 'en',
        onToggleLocale: () => {},
        authPhase: 'unauthenticated',
        providers: null,
        loadingProviders: false,
        providersError: null,
        notice: null,
        postLoginPath: '/',
        onRetryProviders: () => {},
        onLoginWithProvider: () => {},
        onOpenStatus: () => {},
        statusPageEnvRecord: { VITE_STATUS_PAGE_URL: 'https://status.acme.test/' },
      }),
    );
    assert.ok(loginExternalHtml.includes('data-testid="login-status-page-link"'));
    assert.ok(loginExternalHtml.includes('data-status-link-mode="external"'));
    assert.ok(loginExternalHtml.includes('href="https://status.acme.test/"'));
    assert.ok(loginExternalHtml.includes('target="_blank"'));
    assert.ok(loginExternalHtml.includes('rel="noopener noreferrer"'));

    const loginFallbackHtml = renderToStaticMarkup(
      React.createElement(AppLoginPage, {
        plugin: GENERIC_PLUGIN,
        locale: 'en',
        onToggleLocale: () => {},
        authPhase: 'unauthenticated',
        providers: null,
        loadingProviders: false,
        providersError: null,
        notice: null,
        postLoginPath: '/',
        onRetryProviders: () => {},
        onLoginWithProvider: () => {},
        onOpenStatus: () => {},
        statusPageEnvRecord: { VITE_STATUS_PAGE_URL: 'javascript:alert(1)' },
      }),
    );
    assert.ok(loginFallbackHtml.includes('data-status-link-mode="in-app"'));
    assert.ok(loginFallbackHtml.includes('href="/status"'));
    assert.equal(loginFallbackHtml.includes('javascript:'), false);

    // deriveOverallStatus never lets an operational override hide a degraded/outage module
    const degradedServices: Service[] = [
      { id: 'a', nameZh: 'A', nameEn: 'A', detailZh: '', detailEn: '', status: 'operational' },
      { id: 'b', nameZh: 'B', nameEn: 'B', detailZh: '', detailEn: '', status: 'degraded' },
    ];
    assert.equal(deriveOverallStatus(degradedServices, 'operational'), 'degraded');

    // Timezone-aware anchor date: 2026-12-17T17:30:00Z is Dec 18 01:30 in Asia/Shanghai, Dec 17 in UTC
    assert.equal(longDate(TODAY, 'en', '2026-12-17T17:30:00.000Z', 'Asia/Shanghai'), 'Fri, Dec 18');
    assert.equal(longDate(TODAY, 'en', '2026-12-17T17:30:00.000Z', 'UTC'), 'Thu, Dec 17');

    // SPI validator accepts availability-only DomainObservabilitySpec without legacy latency fields
    const validation = validateBiDomainPlugin({
      ...GENERIC_PLUGIN,
      observability: {
        schemaVersion: 1,
        services: [
          {
            id: 'core-api',
            nameZh: '核心接口',
            nameEn: 'Core API',
            detailZh: '核心业务接口',
            detailEn: 'Core business API',
            signalSource: 'api',
          },
        ],
      },
    });
    assert.equal(validation.ok, true, `Expected availability-only observability to pass SPI: ${JSON.stringify(validation.issues)}`);
  });
});
