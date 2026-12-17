import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import type {
  ApiDomainExtension,
  ColumnWhitelist,
  DomainCerbosPolicyBundle,
  ReportDeliveryAdapter,
} from '@local-bi/contracts';
import {
  InMemoryControlPlaneStore,
  createPlatformServer,
  resolveAuthConfigFromEnv,
} from '../src/index.ts';

const TEST_SECRET = 'cbi120-reports-channels-secret-0123456789abcdef';

const SAMPLE_WHITELIST: ColumnWhitelist = {
  metric_row: {
    owner_dept_id: { col: 'dept_id', duckdbType: 'VARCHAR' },
    period: { col: 'period', duckdbType: 'VARCHAR' },
    amount: { col: 'amount', duckdbType: 'DOUBLE' },
    is_synthetic: { col: 'is_synthetic', duckdbType: 'BOOLEAN' },
  },
};

const SAMPLE_CERBOS_BUNDLE: DomainCerbosPolicyBundle = {
  domainId: 'sample',
  defaultMenus: ['overview', 'reports'],
  policies: [
    {
      id: 'sample.metric_row',
      kind: 'resource',
      resource: 'metric_row',
      version: 'default',
      layer: 'layer2_row',
      rules: [
        {
          id: 'allow-admin',
          actions: ['*'],
          effect: 'EFFECT_ALLOW',
          roles: ['platform_admin'],
          condition: { kind: 'principal_attr_eq', attr: 'status', value: 'active' },
        },
      ],
    },
  ],
};

function createSampleExtension(): ApiDomainExtension {
  return {
    domainId: 'sample',
    slices: [
      {
        name: 'summary_cube',
        lakeArtifact: 'ads/summary_cube.json',
        wave: 1,
        layer: 'layer1_summary',
        cerbosResource: 'bi_dashboard',
        cerbosAction: 'view_agg_cube',
        targetKind: 'metric_row',
        orderBy: ['period'],
      },
    ],
    columnWhitelists: SAMPLE_WHITELIST,
    drilldownConfig: {
      lakeGlob: 'ads/summary_cube.json',
      searchDocColumn: '_search_doc',
      defaultOrderBy: 'period DESC',
    },
    cerbos: SAMPLE_CERBOS_BUNDLE,
    permissionsCatalog: {
      defaultLandingRoute: 'overview',
      departmentOptions: [],
      dataSources: [],
      pages: [
        { id: 'overview', group: 'overview', label: { zh: '总览', en: 'Overview' }, alwaysIncluded: true },
        { id: 'reports', group: 'core', label: { zh: '报告', en: 'Reports' } },
      ],
      defaultPolicy: {
        schemaVersion: 3,
        revision: 1,
        updatedAt: '2026-12-17T00:00:00.000Z',
        updatedBy: 'system',
        loginAllowlist: {
          mode: 'allowlist',
          allowedUserIds: ['usr_synth_admin', 'usr_synth_viewer'],
          allowedEmails: ['taylor.wu@synthetic.local'],
          allowedDeptIds: [],
        },
        pagePolicies: {
          defaultPolicy: {
            allowedPages: ['overview'],
            variables: { mode: 'all', allowUnfilteredAll: true, manualValues: [] },
          },
        },
        dataSourcePolicies: { defaultRules: {} },
      },
    },
  };
}

function seedLake(lakeRoot: string, domainId: string): void {
  const version = '2026-12-17-001';
  const domainDir = path.join(lakeRoot, domainId);
  const versionDir = path.join(domainDir, 'lake', `v=${version}`);
  fs.mkdirSync(path.join(versionDir, 'ads'), { recursive: true });
  fs.writeFileSync(
    path.join(domainDir, 'current-pointer.json'),
    JSON.stringify({
      domainId,
      activeVersion: version,
      previousVersion: null,
      switchedAt: '2026-12-17T00:00:00.000Z',
      manifestPath: `lake/v=${version}/release-manifest.json`,
      isSynthetic: true,
    }),
  );
  fs.writeFileSync(
    path.join(versionDir, 'release-manifest.json'),
    JSON.stringify({
      domainId,
      dataVersion: version,
      generatedAt: '2026-12-17T00:00:00.000Z',
      artifacts: [
        {
          name: 'summary_cube',
          path: 'ads/summary_cube.json',
          rowCount: 1,
          byteSize: 40,
          sha256: 'test',
          format: 'json',
        },
      ],
    }),
  );
  fs.writeFileSync(
    path.join(versionDir, 'ads', 'summary_cube.json'),
    JSON.stringify({
      rows: [{ period: '2026-12', dept_id: 'dept_a', amount: 300, is_synthetic: true }],
    }),
  );
}

describe('CBI-120: GET /api/reports/channels & routines deliveryChannels exposure', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  test('1. GET /api/reports/channels enforces auth (401) and exposes built-in + custom ReportDeliveryAdapter channels alongside GET /api/reports/routines', async () => {
    const lakeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cbi120-reports-channels-'));
    cleanups.push(() => {
      fs.rmSync(lakeRoot, { recursive: true, force: true });
    });
    seedLake(lakeRoot, 'sample');

    const customAdapter: ReportDeliveryAdapter = {
      id: 'teams_alert',
      displayName: 'Teams Alert Channel',
      validateTarget: () => ({ valid: true }),
      deliver: async () => ({
        channel: 'teams_alert',
        status: 'delivered',
        target: 'teams_alert',
        deliveredAt: '2026-12-17T00:00:00.000Z',
      }),
    };

    const authConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'mock',
      AUTH_ALLOW_MOCK_LOGIN: 'true',
      AUTH_SESSION_SECRET: TEST_SECRET,
      AUTH_ALLOWED_ORIGINS: 'http://127.0.0.1:3000',
      COOKIE_SECURE: 'false',
    });

    const store = new InMemoryControlPlaneStore();
    const extension = createSampleExtension();
    await store.savePermissionsConfig(
      'sample',
      extension.permissionsCatalog!.defaultPolicy!,
      'usr_synth_admin',
    );

    const server = createPlatformServer({
      domainExtension: extension,
      lakeRoot,
      auth: { config: authConfig },
      controlPlane: { store },
      cerbos: { config: authConfig.cerbos },
      reports: {
        schedulerEnabled: false,
        deliveryAdapters: [customAdapter],
      },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    cleanups.push(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    // Unauthenticated requests are rejected with 401
    const unauthRes = await fetch(`${baseUrl}/api/reports/channels`);
    assert.equal(unauthRes.status, 401);

    // Log in as mock admin user
    const loginRes = await fetch(`${baseUrl}/api/auth/mock/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://127.0.0.1:3000',
      },
      body: JSON.stringify({
        personaId: 'synth-admin',
      }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get('set-cookie')?.split(';')[0];
    assert.ok(cookie, 'Expected session cookie from mock login');

    // GET /api/reports/channels returns webhook, feishu, and custom teams_alert adapter
    const channelsRes = await fetch(`${baseUrl}/api/reports/channels`, {
      headers: { Cookie: cookie },
    });
    assert.equal(channelsRes.status, 200);
    const channelsBody = (await channelsRes.json()) as {
      ok: boolean;
      channels: Array<{ id: string; displayName?: string }>;
    };
    assert.equal(channelsBody.ok, true);
    assert.equal(
      channelsBody.channels.some((c) => c.id === 'webhook'),
      true,
    );
    assert.equal(
      channelsBody.channels.some(
        (c) => c.id === 'teams_alert' && c.displayName === 'Teams Alert Channel',
      ),
      true,
    );

    // GET /api/reports/routines also includes deliveryChannels for single-request page boot
    const routinesRes = await fetch(`${baseUrl}/api/reports/routines`, {
      headers: { Cookie: cookie },
    });
    assert.equal(routinesRes.status, 200);
    const routinesBody = (await routinesRes.json()) as {
      routines: unknown[];
      deliveryChannels?: Array<{ id: string }>;
    };
    assert.ok(Array.isArray(routinesBody.routines));
    assert.equal(
      routinesBody.deliveryChannels?.some((c) => c.id === 'teams_alert'),
      true,
    );

    // Non-admin user lacking 'reports' page permission receives 403 on GET /api/reports/channels
    const viewerLoginRes = await fetch(`${baseUrl}/api/auth/mock/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://127.0.0.1:3000',
      },
      body: JSON.stringify({
        personaId: 'synth-viewer',
      }),
    });
    assert.equal(viewerLoginRes.status, 200);
    const viewerCookie = viewerLoginRes.headers.get('set-cookie')?.split(';')[0];
    assert.ok(viewerCookie, 'Expected session cookie for synth-viewer');

    const deniedChannelsRes = await fetch(`${baseUrl}/api/reports/channels`, {
      headers: { Cookie: viewerCookie },
    });
    assert.equal(
      deniedChannelsRes.status,
      403,
      'Authenticated user lacking reports page permission must receive 403 from GET /api/reports/channels',
    );
  });
});
