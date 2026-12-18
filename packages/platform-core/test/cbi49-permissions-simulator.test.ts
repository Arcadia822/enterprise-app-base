import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type {
  AdminPermissionsSimulateResponse,
  ApiDomainExtension,
  AuthMockLoginResponse,
  AuthUserIdentity,
  ColumnWhitelist,
  DomainDirectoryFixtures,
  DomainPermissionsCatalog,
  EffectivePermissionsResponse,
  PermissionsPolicyConfig,
} from '@local-bi/contracts';
import {
  computeUserPermHash,
  createDefaultPermissionsConfig,
  createFeishuIdentityProvider,
  createPlatformServer,
  InMemoryControlPlaneStore,
  InMemoryOrgDirectoryStore,
  resolveAuthConfigFromEnv,
  resolveEffectivePermissions,
  resolveEffectivePermissionsWithAttribution,
  signSessionCookieValue,
  type PlatformServerOptions,
} from '../src/index.ts';

const TEST_SECRET = 'cbi49-permissions-simulator-test-secret-32b!';
const ORIGIN = 'http://127.0.0.1:3000';

const SIMULATOR_CATALOG: DomainPermissionsCatalog = {
  pages: [
    {
      id: 'overview',
      group: 'overview',
      label: { zh: '总览', en: 'Overview' },
      supportsVariableFilter: true,
    },
    {
      id: 'activities',
      group: 'core',
      label: { zh: '动态', en: 'Activities' },
      alwaysIncluded: true,
      supportsVariableFilter: true,
    },
    {
      id: 'projects',
      group: 'core',
      label: { zh: '项目', en: 'Projects' },
      supportsVariableFilter: true,
    },
    {
      id: 'analytics',
      group: 'analytics',
      label: { zh: '分析', en: 'Analytics' },
      supportsVariableFilter: true,
    },
  ],
  departmentOptions: [
    {
      key: 'alpha_bu',
      canonicalId: 'DEPT_ALPHA',
      label: { zh: '阿尔法事业部', en: 'Alpha BU' },
      level: 1,
      aliases: ['dept_alpha', 'dept_analytics'],
    },
    {
      key: 'alpha_bu::交付一组',
      canonicalId: 'DEPT_ALPHA_DELIVERY',
      label: { zh: '交付一组', en: 'Delivery Team 1' },
      level: 2,
      parentKey: 'alpha_bu',
      aliases: ['dept_alpha_delivery'],
    },
    {
      key: 'beta_bu',
      canonicalId: 'DEPT_BETA',
      label: { zh: '贝塔事业部', en: 'Beta BU' },
      level: 1,
      aliases: ['dept_beta', 'dept_operations'],
    },
  ],
  dataSources: [
    {
      key: 'contracts',
      label: { zh: '合同明细', en: 'Contracts' },
      description: { zh: '合同明细表', en: 'Contracts detail table' },
      targetKinds: ['ledger_row'],
    },
    {
      key: 'expenses',
      label: { zh: '费用明细', en: 'Expenses' },
      description: { zh: '费用明细表', en: 'Expenses detail table' },
      targetKinds: ['ledger_row'],
    },
    {
      key: 'collections',
      label: { zh: '回款明细', en: 'Collections' },
      description: { zh: '回款明细表', en: 'Collections detail table' },
      targetKinds: ['ledger_row'],
    },
    {
      key: 'audit_logs',
      label: { zh: '审计归档', en: 'Audit Archive' },
      description: { zh: '审计归档明细', en: 'Audit archive detail' },
      targetKinds: ['ledger_row'],
    },
  ],
};

function makeOrgStore(): InMemoryOrgDirectoryStore {
  const store = new InMemoryOrgDirectoryStore();
  store.upsertDepartment({
    deptId: 'dept_root',
    externalProvider: 'mock',
    externalId: 'dept_root',
    name: 'Root Org',
    parentDeptId: null,
    ancestorDeptIds: ['dept_root'],
    isDeleted: false,
    lastEventTs: 1,
    lastEventId: 'ev-dept-root',
    unresolvedParent: false,
  });
  store.upsertDepartment({
    deptId: 'dept_alpha',
    externalProvider: 'mock',
    externalId: 'dept_alpha',
    name: '阿尔法事业部',
    parentDeptId: 'dept_root',
    ancestorDeptIds: ['dept_root', 'dept_alpha'],
    isDeleted: false,
    lastEventTs: 1,
    lastEventId: 'ev-dept-alpha',
    unresolvedParent: false,
  });
  store.upsertDepartment({
    deptId: 'dept_alpha_delivery',
    externalProvider: 'mock',
    externalId: 'dept_alpha_delivery',
    name: '交付一组',
    parentDeptId: 'dept_alpha',
    ancestorDeptIds: ['dept_root', 'dept_alpha', 'dept_alpha_delivery'],
    isDeleted: false,
    lastEventTs: 1,
    lastEventId: 'ev-dept-alpha-delivery',
    unresolvedParent: false,
  });
  store.upsertDepartment({
    deptId: 'dept_beta',
    externalProvider: 'mock',
    externalId: 'dept_beta',
    name: '贝塔事业部',
    parentDeptId: 'dept_root',
    ancestorDeptIds: ['dept_root', 'dept_beta'],
    isDeleted: false,
    lastEventTs: 1,
    lastEventId: 'ev-dept-beta',
    unresolvedParent: false,
  });
  store.upsertDepartment({
    deptId: 'dept_custom',
    externalProvider: 'mock',
    externalId: 'dept_custom',
    name: '定制研发中心',
    parentDeptId: 'dept_root',
    ancestorDeptIds: ['dept_root', 'dept_custom'],
    isDeleted: false,
    lastEventTs: 1,
    lastEventId: 'ev-dept-custom',
    unresolvedParent: false,
  });

  store.upsertUser({
    userId: 'u-delivery',
    displayName: 'Delivery Member',
    primaryDeptId: 'dept_alpha_delivery',
    deptIds: ['dept_alpha_delivery'],
    ancestorDeptIds: ['dept_root', 'dept_alpha', 'dept_alpha_delivery'],
    roles: ['platform_user'],
    permVersion: 1,
    isSynthetic: false,
    externalProvider: 'mock',
    externalSubjectId: 'sub-delivery',
    status: 'active',
    lastEventTs: 1,
    lastEventId: 'ev-u-delivery',
    attributes: { email: 'delivery@example.com' },
  });
  store.upsertUser({
    userId: 'u-multi-dept',
    displayName: 'Dual Dept Member',
    primaryDeptId: 'dept_alpha_delivery',
    deptIds: ['dept_alpha_delivery', 'dept_beta'],
    ancestorDeptIds: ['dept_root', 'dept_alpha', 'dept_alpha_delivery'],
    roles: ['platform_user'],
    permVersion: 1,
    isSynthetic: false,
    externalProvider: 'mock',
    externalSubjectId: 'sub-multi',
    status: 'active',
    lastEventTs: 1,
    lastEventId: 'ev-u-multi',
  });
  store.upsertUser({
    userId: 'feishu:ou_alice',
    displayName: 'Alice Feishu',
    primaryDeptId: 'dept_beta',
    deptIds: ['dept_beta'],
    ancestorDeptIds: ['dept_root', 'dept_beta'],
    roles: ['platform_user'],
    permVersion: 1,
    isSynthetic: false,
    externalProvider: 'feishu',
    externalSubjectId: 'ou_alice',
    status: 'active',
    lastEventTs: 1,
    lastEventId: 'ev-u-alice',
    attributes: { open_id: 'ou_alice', email: 'alice@example.com' },
  });
  store.upsertUser({
    userId: 'u-bob-internal',
    displayName: 'Bob Alias',
    primaryDeptId: 'dept_custom',
    deptIds: ['dept_custom'],
    ancestorDeptIds: ['dept_root', 'dept_custom'],
    roles: ['platform_user'],
    permVersion: 1,
    isSynthetic: false,
    externalProvider: 'feishu',
    externalSubjectId: 'ou_bob',
    status: 'active',
    lastEventTs: 1,
    lastEventId: 'ev-u-bob',
  });
  store.upsertUser({
    userId: 'u-inactive',
    displayName: 'Inactive User',
    primaryDeptId: 'dept_beta',
    deptIds: ['dept_beta'],
    ancestorDeptIds: ['dept_root', 'dept_beta'],
    roles: ['platform_user'],
    permVersion: 1,
    isSynthetic: false,
    externalProvider: 'mock',
    externalSubjectId: 'sub-inactive',
    status: 'inactive',
    lastEventTs: 1,
    lastEventId: 'ev-u-inactive',
  });

  return store;
}

function makeIdentity(overrides: Partial<AuthUserIdentity> = {}): AuthUserIdentity {
  return {
    userId: 'u-delivery',
    displayName: 'Delivery Member',
    departmentId: 'dept_alpha_delivery',
    ancestorDeptIds: ['dept_root', 'dept_alpha', 'dept_alpha_delivery'],
    roles: ['platform_user'],
    activeSecurityEpoch: 1,
    permVersion: 1,
    ...overrides,
  };
}

interface HttpResponse {
  readonly status: number;
  readonly headers: IncomingMessage['headers'];
  readonly text: string;
}

function httpCall(
  baseUrl: string,
  path: string,
  options: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: unknown;
  } = {},
): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const bodyText = options.body !== undefined ? JSON.stringify(options.body) : undefined;
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method: options.method ?? 'GET',
        headers: {
          ...(bodyText !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (bodyText !== undefined) {
      req.write(bodyText);
    }
    req.end();
  });
}

function extractCookiePair(headers: IncomingMessage['headers'], cookieName: string): string {
  const raw = headers['set-cookie'];
  const list = !raw ? [] : Array.isArray(raw) ? raw : [raw];
  for (const header of list) {
    const first = header.split(';', 1)[0]?.trim() ?? '';
    if (first.startsWith(`${cookieName}=`)) {
      return first;
    }
  }
  throw new Error(`Missing Set-Cookie for ${cookieName}`);
}

const TEST_WHITELIST: ColumnWhitelist = {
  ledger_row: {
    owner_dept_id: { col: 'attribution_dept', duckdbType: 'VARCHAR' },
  },
};

function makeDomainExtension(directoryFixtures?: DomainDirectoryFixtures): ApiDomainExtension {
  return {
    domainId: 'cbi49-sim-domain',
    slices: [
      {
        name: 'summary_cube',
        lakeArtifact: 'ads/summary_cube.json',
        wave: 1,
        cerbosResource: 'bi_dashboard',
        cerbosAction: 'view_summary',
        targetKind: 'ledger_row',
        orderBy: ['biz_month'],
      },
    ],
    columnWhitelists: TEST_WHITELIST,
    permissionsCatalog: SIMULATOR_CATALOG,
    drilldownConfig: {
      lakeGlob: 'dwd/biz_month=*/part-*.json',
      searchDocColumn: '_search_doc',
      defaultOrderBy: 'biz_date DESC',
    },
    mcpTools: [],
    ...(directoryFixtures ? { directoryFixtures } : {}),
  };
}

async function startSimulatorTestServer(
  lakeRoot: string,
  options: {
    readonly directoryFixtures?: DomainDirectoryFixtures;
  } = {},
): Promise<{
  readonly baseUrl: string;
  readonly orgStore: InMemoryOrgDirectoryStore;
  readonly controlPlaneStore: InMemoryControlPlaneStore;
  readonly close: () => Promise<void>;
}> {
  const orgStore = makeOrgStore();
  orgStore.upsertDepartment({
    deptId: 'dept_analytics',
    externalProvider: 'mock',
    externalId: 'dept_analytics',
    name: 'Analytics Department',
    parentDeptId: 'dept_root',
    ancestorDeptIds: ['dept_root', 'dept_analytics'],
    isDeleted: false,
    lastEventTs: 1,
    lastEventId: 'ev-dept-analytics',
    unresolvedParent: false,
  });
  orgStore.upsertDepartment({
    deptId: 'dept_platform',
    externalProvider: 'mock',
    externalId: 'dept_platform',
    name: 'Platform Department',
    parentDeptId: 'dept_root',
    ancestorDeptIds: ['dept_root', 'dept_platform'],
    isDeleted: false,
    lastEventTs: 1,
    lastEventId: 'ev-dept-platform',
    unresolvedParent: false,
  });

  const controlPlaneStore = new InMemoryControlPlaneStore();
  const authConfig = resolveAuthConfigFromEnv({
    AUTH_PROVIDER: 'mock',
    AUTH_ALLOW_GUEST: 'true',
    AUTH_SESSION_SECRET: TEST_SECRET,
    AUTH_ALLOWED_ORIGINS: ORIGIN,
  });

  const serverOpts: PlatformServerOptions = {
    domainExtension: makeDomainExtension(options.directoryFixtures),
    lakeRoot,
    auth: {
      config: authConfig,
    },
    orgSync: {
      store: orgStore,
    },
    controlPlane: {
      store: controlPlaneStore,
      statePath: null,
    },
  };

  const server = createPlatformServer(serverOpts);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    orgStore,
    controlPlaneStore,
    close: () =>
      new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

describe('@local-bi/platform-core CBI-49 Permissions Simulator & Attribution', () => {
  test('resolveEffectivePermissionsWithAttribution resolves all attribution kinds and precedence rules accurately', () => {
    const orgStore = makeOrgStore();
    const baseCfg = createDefaultPermissionsConfig(SIMULATOR_CATALOG);
    const { audit_logs: _omittedDefault, ...explicitDefaultRules } = baseCfg.dataSourcePolicies.defaultRules;

    const config: PermissionsPolicyConfig = {
      ...baseCfg,
      loginAllowlist: {
        mode: 'allowlist',
        allowedUserIds: ['u-delivery', 'u-multi-dept', 'ou_alice', 'u-bob-internal'],
        allowedEmails: [],
        allowedDeptIds: [],
      },
      pagePolicies: {
        defaultPolicy: {
          allowedPages: ['overview'],
          variables: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['beta_bu'] },
        },
        deptRules: {
          alpha_bu: {
            allowedPages: ['overview', 'projects'],
            variables: { mode: 'org_bound', allowUnfilteredAll: false, manualValues: [] },
          },
          'alpha_bu::交付一组': {
            allowedPages: ['analytics'],
            variables: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['alpha_bu::交付一组'] },
          },
          beta_bu: {
            allowedPages: ['projects'],
            variables: { mode: 'all', allowUnfilteredAll: true, manualValues: [] },
          },
          dept_custom: {
            allowedPages: ['overview', 'analytics'],
            variables: { mode: 'all', allowUnfilteredAll: true, manualValues: [] },
          },
        },
        userOverrides: {
          ou_alice: {
            allowedPages: ['projects', 'analytics'],
            variables: { mode: 'manual', allowUnfilteredAll: true, manualValues: ['alpha_bu'] },
          },
          'feishu:ou_bob': {
            allowedPages: ['*'],
            variables: { mode: 'all', allowUnfilteredAll: true, manualValues: [] },
          },
        },
      },
      dataSourcePolicies: {
        defaultRules: {
          ...explicitDefaultRules,
          contracts: { mode: 'all' },
          expenses: { mode: 'org_bound' },
          collections: { mode: 'denied' },
        },
        deptRules: {
          alpha_bu: {
            contracts: { mode: 'org_bound' },
            expenses: { mode: 'manual', manualValues: ['alpha_bu'] },
          },
          'alpha_bu::交付一组': {
            expenses: { mode: 'org_bound' },
          },
          beta_bu: {
            contracts: { mode: 'denied' },
          },
        },
        userOverrides: {
          'u-delivery': {
            contracts: { mode: 'manual', manualValues: ['beta_bu'] },
          },
          ou_alice: {
            contracts: { mode: 'all' },
          },
          'feishu:ou_bob': {
            collections: { mode: 'all' },
          },
        },
      },
    };

    const adminSim = resolveEffectivePermissionsWithAttribution({
      identity: makeIdentity({
        userId: 'u-admin',
        displayName: 'Sys Admin',
        departmentId: 'dept_alpha',
        departmentName: '阿尔法事业部',
        roles: ['platform_admin'],
      }),
      config,
      catalog: SIMULATOR_CATALOG,
      orgStore,
      isAdmin: true,
      isGuest: false,
      policyRevision: 7,
    });
    assert.equal(adminSim.isAdmin, true);
    assert.equal(adminSim.isGuest, false);
    assert.equal(adminSim.loginAllowed, true);
    assert.equal(adminSim.policyRevision, 7);
    assert.equal(adminSim.departmentId, 'dept_alpha');
    assert.equal(adminSim.departmentName, '阿尔法事业部');
    assert.deepEqual(adminSim.allowedPages, ['*']);
    assert.deepEqual(adminSim.pagesAttribution, { kind: 'admin_bypass' });
    assert.deepEqual(adminSim.variables, {
      mode: 'all',
      allowUnfilteredAll: true,
      allowedValues: ['*'],
      attribution: { kind: 'admin_bypass' },
    });
    for (const dsKey of ['contracts', 'expenses', 'collections', 'audit_logs']) {
      assert.deepEqual(adminSim.dataSources[dsKey], {
        allowed: true,
        mode: 'all',
        allowedValues: ['*'],
        enabled: true,
        actions: ['read'],
        recordScopeKind: 'all',
        attribution: { kind: 'admin_bypass' },
      });
    }

    const guestSim = resolveEffectivePermissionsWithAttribution({
      identity: makeIdentity({
        userId: 'guest:public',
        displayName: 'Guest Viewer',
        departmentId: 'dept_root',
        isGuest: true,
      }),
      config,
      catalog: SIMULATOR_CATALOG,
      orgStore,
      isAdmin: false,
      isGuest: true,
      policyRevision: 7,
    });
    assert.equal(guestSim.isAdmin, false);
    assert.equal(guestSim.isGuest, true);
    assert.deepEqual(guestSim.pagesAttribution, { kind: 'guest_bypass' });
    assert.deepEqual(guestSim.variables.attribution, { kind: 'guest_bypass' });
    assert.deepEqual(guestSim.dataSources.contracts?.attribution, { kind: 'guest_bypass' });

    const aliceSim = resolveEffectivePermissionsWithAttribution({
      identity: makeIdentity({
        userId: 'feishu:ou_alice',
        displayName: 'Alice Feishu',
        departmentId: 'dept_beta',
        ancestorDeptIds: ['dept_root', 'dept_beta'],
        externalProvider: 'feishu',
        externalSubjectId: 'ou_alice',
      }),
      config,
      catalog: SIMULATOR_CATALOG,
      orgStore,
      isAdmin: false,
      isGuest: false,
      policyRevision: 7,
    });
    assert.deepEqual(aliceSim.allowedPages, ['projects', 'analytics', 'activities']);
    assert.deepEqual(aliceSim.pagesAttribution, {
      kind: 'user_override',
      matchedKey: 'ou_alice',
      matchedLabel: 'Alice Feishu',
    });
    assert.deepEqual(aliceSim.variables, {
      mode: 'manual',
      allowUnfilteredAll: true,
      allowedValues: ['alpha_bu'],
      attribution: {
        kind: 'user_override',
        matchedKey: 'ou_alice',
        matchedLabel: 'Alice Feishu',
      },
    });
    assert.deepEqual(aliceSim.dataSources.contracts, {
      allowed: true,
      mode: 'all',
      allowedValues: ['*'],
      enabled: true,
      actions: ['read'],
      recordScopeKind: 'all',
      attribution: {
        kind: 'user_override',
        matchedKey: 'ou_alice',
        matchedLabel: 'Alice Feishu',
      },
    });
    assert.equal(aliceSim.dataSources.expenses?.allowed, true);
    assert.equal(aliceSim.dataSources.expenses?.mode, 'org_bound');
    assert.equal(aliceSim.dataSources.expenses?.enabled, true);
    assert.deepEqual(aliceSim.dataSources.expenses?.actions, ['read']);
    assert.deepEqual(aliceSim.dataSources.expenses?.allowedValues, ['beta_bu']);
    assert.deepEqual(aliceSim.dataSources.expenses?.attribution, { kind: 'default_policy' });
    assert.deepEqual(aliceSim.dataSources.audit_logs, {
      allowed: false,
      mode: 'denied',
      allowedValues: [],
      enabled: false,
      actions: [],
      attribution: { kind: 'implicit_default' },
    });

    const bobSim = resolveEffectivePermissionsWithAttribution({
      identity: makeIdentity({
        userId: 'u-bob-internal',
        displayName: 'Bob Alias',
        departmentId: 'dept_custom',
        ancestorDeptIds: ['dept_root', 'dept_custom'],
        externalProvider: 'feishu',
        externalSubjectId: undefined,
      }),
      config,
      catalog: SIMULATOR_CATALOG,
      orgStore,
      isAdmin: false,
      isGuest: false,
      policyRevision: 7,
    });
    assert.equal(bobSim.departmentName, '定制研发中心');
    assert.deepEqual(bobSim.allowedPages, ['*']);
    assert.deepEqual(bobSim.pagesAttribution, {
      kind: 'user_override',
      matchedKey: 'feishu:ou_bob',
      matchedLabel: 'Bob Alias',
    });
    assert.deepEqual(bobSim.dataSources.collections, {
      allowed: true,
      mode: 'all',
      allowedValues: ['*'],
      enabled: true,
      actions: ['read'],
      recordScopeKind: 'all',
      attribution: {
        kind: 'user_override',
        matchedKey: 'feishu:ou_bob',
        matchedLabel: 'Bob Alias',
      },
    });

    const deliverySim = resolveEffectivePermissionsWithAttribution({
      identity: makeIdentity({
        userId: 'u-delivery',
        displayName: 'Delivery Member',
        departmentId: 'dept_alpha_delivery',
        ancestorDeptIds: ['dept_root', 'dept_alpha', 'dept_alpha_delivery'],
      }),
      config,
      catalog: SIMULATOR_CATALOG,
      orgStore,
      isAdmin: false,
      isGuest: false,
      policyRevision: 7,
    });
    assert.deepEqual(deliverySim.allowedPages, ['analytics', 'activities']);
    assert.deepEqual(deliverySim.pagesAttribution, {
      kind: 'dept_rule',
      matchedKey: 'alpha_bu::交付一组',
      matchedLabel: '交付一组',
    });
    assert.equal(deliverySim.dataSources.contracts?.allowed, true);
    assert.equal(deliverySim.dataSources.contracts?.mode, 'manual');
    assert.equal(deliverySim.dataSources.contracts?.enabled, true);
    assert.deepEqual(deliverySim.dataSources.contracts?.actions, ['read']);
    assert.deepEqual(deliverySim.dataSources.contracts?.allowedValues, ['beta_bu']);
    assert.deepEqual(deliverySim.dataSources.contracts?.attribution, {
      kind: 'user_override',
      matchedKey: 'u-delivery',
      matchedLabel: 'Delivery Member',
    });
    assert.equal(deliverySim.dataSources.expenses?.allowed, true);
    assert.equal(deliverySim.dataSources.expenses?.mode, 'org_bound');
    assert.equal(deliverySim.dataSources.expenses?.enabled, true);
    assert.deepEqual(deliverySim.dataSources.expenses?.actions, ['read']);
    assert.deepEqual(deliverySim.dataSources.expenses?.allowedValues, ['alpha_bu::交付一组']);
    assert.deepEqual(deliverySim.dataSources.expenses?.attribution, {
      kind: 'dept_rule',
      matchedKey: 'alpha_bu::交付一组',
      matchedLabel: '交付一组',
    });
    assert.deepEqual(deliverySim.dataSources.collections, {
      allowed: false,
      mode: 'denied',
      allowedValues: [],
      enabled: false,
      actions: [],
      attribution: { kind: 'default_policy' },
    });
    assert.deepEqual(deliverySim.dataSources.audit_logs, {
      allowed: false,
      mode: 'denied',
      allowedValues: [],
      enabled: false,
      actions: [],
      attribution: { kind: 'implicit_default' },
    });

    const multiSim = resolveEffectivePermissionsWithAttribution({
      identity: makeIdentity({
        userId: 'u-multi-dept',
        displayName: 'Dual Dept Member',
        departmentId: 'dept_alpha_delivery',
        ancestorDeptIds: ['dept_root', 'dept_alpha', 'dept_alpha_delivery'],
      }),
      config,
      catalog: SIMULATOR_CATALOG,
      orgStore,
      isAdmin: false,
      isGuest: false,
      policyRevision: 7,
    });
    assert.deepEqual(multiSim.pagesAttribution, {
      kind: 'dept_rule',
      matchedKey: 'alpha_bu::交付一组',
      matchedLabel: '交付一组',
    });
    assert.equal(multiSim.dataSources.contracts?.allowed, true);
    assert.equal(multiSim.dataSources.contracts?.mode, 'org_bound');
    assert.equal(multiSim.dataSources.contracts?.enabled, true);
    assert.deepEqual(multiSim.dataSources.contracts?.actions, ['read']);
    assert.deepEqual(multiSim.dataSources.contracts?.allowedValues, [
      'alpha_bu::交付一组',
      'beta_bu',
    ]);
    assert.deepEqual(multiSim.dataSources.contracts?.attribution, {
      kind: 'dept_rule',
      matchedKey: 'alpha_bu',
      matchedLabel: '阿尔法事业部',
    });

    const configCustomOnly: PermissionsPolicyConfig = {
      ...config,
      pagePolicies: {
        ...config.pagePolicies,
        userOverrides: {},
      },
    };
    const customDeptSim = resolveEffectivePermissionsWithAttribution({
      identity: makeIdentity({
        userId: 'u-bob-internal',
        displayName: 'Bob Alias',
        departmentId: 'dept_custom',
        ancestorDeptIds: ['dept_root', 'dept_custom'],
      }),
      config: configCustomOnly,
      catalog: SIMULATOR_CATALOG,
      orgStore,
      isAdmin: false,
      isGuest: false,
      policyRevision: 7,
    });
    assert.deepEqual(customDeptSim.pagesAttribution, {
      kind: 'dept_rule',
      matchedKey: 'dept_custom',
      matchedLabel: '定制研发中心',
    });

    const unruledUserSim = resolveEffectivePermissionsWithAttribution({
      identity: makeIdentity({
        userId: 'u-unruled',
        displayName: 'Unruled User',
        departmentId: 'dept_unknown',
        ancestorDeptIds: ['dept_root', 'dept_unknown'],
      }),
      config: configCustomOnly,
      catalog: SIMULATOR_CATALOG,
      orgStore,
      isAdmin: false,
      isGuest: false,
      policyRevision: 7,
    });
    assert.deepEqual(unruledUserSim.allowedPages, ['overview', 'activities']);
    assert.deepEqual(unruledUserSim.pagesAttribution, { kind: 'default_policy' });
    assert.deepEqual(unruledUserSim.variables.attribution, { kind: 'default_policy' });
  });

  test('resolveEffectivePermissions and resolveEffectivePermissionsWithAttribution maintain 100% parity across all precedence combinations', () => {
    const orgStore = makeOrgStore();
    const baseCfg = createDefaultPermissionsConfig(SIMULATOR_CATALOG);
    const { audit_logs: _omitted, ...partialDefaults } = baseCfg.dataSourcePolicies.defaultRules;

    const config: PermissionsPolicyConfig = {
      ...baseCfg,
      loginAllowlist: {
        mode: 'allowlist',
        allowedUserIds: ['u-delivery', 'ou_alice'],
        allowedEmails: [],
        allowedDeptIds: ['alpha_bu'],
      },
      pagePolicies: {
        defaultPolicy: {
          allowedPages: ['overview'],
          variables: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['beta_bu'] },
        },
        deptRules: {
          alpha_bu: {
            allowedPages: ['overview', 'projects'],
            variables: { mode: 'org_bound', allowUnfilteredAll: false, manualValues: [] },
          },
          'alpha_bu::交付一组': {
            allowedPages: ['analytics'],
            variables: { mode: 'manual', allowUnfilteredAll: true, manualValues: ['alpha_bu'] },
          },
          beta_bu: {
            allowedPages: ['projects'],
            variables: { mode: 'all', allowUnfilteredAll: true, manualValues: [] },
          },
        },
        userOverrides: {
          ou_alice: {
            allowedPages: ['projects', 'analytics'],
            variables: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['beta_bu'] },
          },
        },
      },
      dataSourcePolicies: {
        defaultRules: {
          ...partialDefaults,
          contracts: { mode: 'denied' },
          expenses: { mode: 'org_bound' },
          collections: { mode: 'manual', manualValues: ['alpha_bu'] },
        },
        deptRules: {
          alpha_bu: {
            contracts: { mode: 'org_bound' },
          },
          'alpha_bu::交付一组': {
            expenses: { mode: 'all' },
          },
        },
        userOverrides: {
          'u-delivery': {
            contracts: { mode: 'manual', manualValues: ['beta_bu'] },
          },
          'feishu:u-bob-internal': {
            collections: { mode: 'denied' },
          },
        },
      },
    };

    const cases: ReadonlyArray<{
      readonly name: string;
      readonly identity: AuthUserIdentity;
      readonly isAdmin: boolean;
      readonly isGuest: boolean;
      readonly isConfiguredAdmin?: boolean;
    }> = [
      {
        name: 'admin bypass',
        identity: makeIdentity({ userId: 'u-admin', roles: ['platform_admin'] }),
        isAdmin: true,
        isGuest: false,
      },
      {
        name: 'guest bypass',
        identity: makeIdentity({ userId: 'guest:public', isGuest: true }),
        isAdmin: false,
        isGuest: true,
      },
      {
        name: 'feishu alias user override',
        identity: makeIdentity({
          userId: 'feishu:ou_alice',
          departmentId: 'dept_beta',
          ancestorDeptIds: ['dept_root', 'dept_beta'],
          externalProvider: 'feishu',
          externalSubjectId: 'ou_alice',
        }),
        isAdmin: false,
        isGuest: false,
      },
      {
        name: 'mixed user override + L2 dept + default + implicit default',
        identity: makeIdentity({
          userId: 'u-delivery',
          departmentId: 'dept_alpha_delivery',
          ancestorDeptIds: ['dept_root', 'dept_alpha', 'dept_alpha_delivery'],
        }),
        isAdmin: false,
        isGuest: false,
      },
      {
        name: 'primary vs secondary dept rule',
        identity: makeIdentity({
          userId: 'u-multi-dept',
          departmentId: 'dept_alpha_delivery',
          ancestorDeptIds: ['dept_root', 'dept_alpha', 'dept_alpha_delivery'],
        }),
        isAdmin: false,
        isGuest: false,
      },
      {
        name: 'feishu prefixed override for unprefixed userId',
        identity: makeIdentity({
          userId: 'u-bob-internal',
          departmentId: 'dept_custom',
          ancestorDeptIds: ['dept_root', 'dept_custom'],
        }),
        isAdmin: false,
        isGuest: false,
      },
      {
        name: 'default policy fallback (not in allowlist)',
        identity: makeIdentity({
          userId: 'u-stranger',
          departmentId: 'dept_unknown',
          ancestorDeptIds: ['dept_root', 'dept_unknown'],
        }),
        isAdmin: false,
        isGuest: false,
      },
    ];

    for (const c of cases) {
      const runtimeRes = resolveEffectivePermissions({
        identity: c.identity,
        config,
        catalog: SIMULATOR_CATALOG,
        orgStore,
        isAdmin: c.isAdmin,
        isGuest: c.isGuest,
        permHash: 'ph-parity',
        policyRevision: 12,
        isConfiguredAdmin: c.isConfiguredAdmin,
      });
      const simRes = resolveEffectivePermissionsWithAttribution({
        identity: c.identity,
        config,
        catalog: SIMULATOR_CATALOG,
        orgStore,
        isAdmin: c.isAdmin,
        isGuest: c.isGuest,
        policyRevision: 12,
        isConfiguredAdmin: c.isConfiguredAdmin,
      });

      assert.equal(simRes.userId, runtimeRes.userId, `${c.name}: userId`);
      assert.equal(simRes.isAdmin, runtimeRes.isAdmin, `${c.name}: isAdmin`);
      assert.equal(simRes.isGuest, runtimeRes.isGuest, `${c.name}: isGuest`);
      assert.equal(simRes.loginAllowed, runtimeRes.loginAllowed, `${c.name}: loginAllowed`);
      assert.equal(simRes.policyRevision, runtimeRes.policyRevision, `${c.name}: policyRevision`);
      assert.deepEqual(simRes.allowedPages, runtimeRes.allowedPages, `${c.name}: allowedPages`);
      const { attribution: _varAttr, ...simVarsNoAttr } = simRes.variables;
      assert.deepEqual(simVarsNoAttr, runtimeRes.variables, `${c.name}: variables`);
      for (const ds of SIMULATOR_CATALOG.dataSources) {
        const simDs = simRes.dataSources[ds.key];
        const runtimeDs = runtimeRes.dataSources[ds.key];
        assert.ok(simDs, `${c.name}: missing sim ds ${ds.key}`);
        assert.ok(runtimeDs, `${c.name}: missing runtime ds ${ds.key}`);
        const { attribution: _dsAttr, ...simDsNoAttr } = simDs;
        assert.deepEqual(simDsNoAttr, runtimeDs, `${c.name}: dataSources.${ds.key}`);
      }
    }
  });

  test('GET /api/admin/permissions/simulate enforces authz, validates inputs, and reflects live policy updates', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi49-sim-server-'));
    const srv = await startSimulatorTestServer(lakeRoot);

    try {
      const loginPersona = async (personaId: string): Promise<{ cookie: string; userId: string }> => {
        const res = await httpCall(srv.baseUrl, '/api/auth/mock/login', {
          method: 'POST',
          headers: { origin: ORIGIN },
          body: { personaId },
        });
        assert.equal(res.status, 200, `Expected 200 login for ${personaId}, got ${res.status}: ${res.text}`);
        const body = JSON.parse(res.text) as AuthMockLoginResponse;
        const cookie = extractCookiePair(res.headers, 'bi_sid');
        return { cookie, userId: body.user.userId };
      };

      const admin = await loginPersona('synth-admin');

      const initialAnalystSimRes = await httpCall(
        srv.baseUrl,
        '/api/admin/permissions/simulate?userId=usr_synth_analyst',
        { headers: { cookie: admin.cookie } },
      );
      assert.equal(initialAnalystSimRes.status, 200);
      const initialAnalystSimBody = JSON.parse(
        initialAnalystSimRes.text,
      ) as AdminPermissionsSimulateResponse;
      assert.equal(initialAnalystSimBody.simulation.loginAllowed, true);

      const initialAliceSimRes = await httpCall(
        srv.baseUrl,
        '/api/admin/permissions/simulate?userId=ou_alice',
        { headers: { cookie: admin.cookie } },
      );
      assert.equal(initialAliceSimRes.status, 200);
      const initialAliceSimBody = JSON.parse(
        initialAliceSimRes.text,
      ) as AdminPermissionsSimulateResponse;
      assert.equal(initialAliceSimBody.simulation.loginAllowed, false);

      const putAllowlistRes = await httpCall(srv.baseUrl, '/api/admin/permissions/login-allowlist', {
        method: 'PUT',
        headers: { cookie: admin.cookie, origin: ORIGIN },
        body: {
          mode: 'allowlist',
          allowedUserIds: ['usr_synth_analyst', 'ou_alice'],
          allowedEmails: [],
          allowedDeptIds: ['alpha_bu'],
        },
      });
      assert.equal(putAllowlistRes.status, 200);

      const analyst = await loginPersona('synth-analyst');

      const unauthRes = await httpCall(srv.baseUrl, '/api/admin/permissions/simulate?userId=usr_synth_analyst');
      assert.equal(unauthRes.status, 401);

      const nonAdminRes = await httpCall(
        srv.baseUrl,
        '/api/admin/permissions/simulate?userId=usr_synth_analyst',
        { headers: { cookie: analyst.cookie } },
      );
      assert.equal(nonAdminRes.status, 403);

      const guestLoginRes = await httpCall(srv.baseUrl, '/api/auth/guest/login', {
        method: 'POST',
        headers: { origin: ORIGIN },
      });
      assert.equal(guestLoginRes.status, 403);

      const missingRes = await httpCall(srv.baseUrl, '/api/admin/permissions/simulate', {
        headers: { cookie: admin.cookie },
      });
      assert.equal(missingRes.status, 400);
      assert.equal((JSON.parse(missingRes.text) as { code: string }).code, 'INVALID_SIMULATE_TARGET');

      const blankRes = await httpCall(srv.baseUrl, '/api/admin/permissions/simulate?userId=%20%20', {
        headers: { cookie: admin.cookie },
      });
      assert.equal(blankRes.status, 400);
      assert.equal((JSON.parse(blankRes.text) as { code: string }).code, 'INVALID_SIMULATE_TARGET');

      const unknownRes = await httpCall(
        srv.baseUrl,
        '/api/admin/permissions/simulate?userId=user_does_not_exist',
        { headers: { cookie: admin.cookie } },
      );
      assert.equal(unknownRes.status, 404);
      assert.equal((JSON.parse(unknownRes.text) as { code: string }).code, 'USER_NOT_FOUND');

      const inactiveRes = await httpCall(
        srv.baseUrl,
        '/api/admin/permissions/simulate?userId=u-inactive',
        { headers: { cookie: admin.cookie } },
      );
      assert.equal(inactiveRes.status, 404);
      assert.equal((JSON.parse(inactiveRes.text) as { code: string }).code, 'USER_NOT_FOUND');

      const adminSimRes = await httpCall(
        srv.baseUrl,
        `/api/admin/permissions/simulate?userId=${encodeURIComponent(admin.userId)}`,
        { headers: { cookie: admin.cookie } },
      );
      assert.equal(adminSimRes.status, 200);
      const adminSimBody = JSON.parse(adminSimRes.text) as AdminPermissionsSimulateResponse;
      assert.equal(adminSimBody.ok, true);
      assert.equal(adminSimBody.simulation.userId, admin.userId);
      assert.equal(adminSimBody.simulation.isAdmin, true);
      assert.equal(adminSimBody.simulation.loginAllowed, true);
      assert.deepEqual(adminSimBody.simulation.allowedPages, ['*']);
      assert.deepEqual(adminSimBody.simulation.pagesAttribution, { kind: 'admin_bypass' });
      assert.deepEqual(adminSimBody.simulation.variables.attribution, { kind: 'admin_bypass' });
      assert.deepEqual(adminSimBody.simulation.dataSources.contracts?.attribution, {
        kind: 'admin_bypass',
      });

      const putPagesRes = await httpCall(srv.baseUrl, '/api/admin/permissions/pages', {
        method: 'PUT',
        headers: { cookie: admin.cookie, origin: ORIGIN },
        body: {
          defaultPolicy: {
            allowedPages: ['overview'],
            variables: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['beta_bu'] },
          },
          deptRules: {
            alpha_bu: {
              allowedPages: ['overview', 'projects'],
              variables: { mode: 'org_bound', allowUnfilteredAll: false, manualValues: [] },
            },
          },
          userOverrides: {
            ou_alice: {
              allowedPages: ['analytics'],
              variables: { mode: 'manual', allowUnfilteredAll: true, manualValues: ['alpha_bu'] },
            },
          },
        },
      });
      assert.equal(putPagesRes.status, 200);

      const putDsRes = await httpCall(srv.baseUrl, '/api/admin/permissions/data-sources', {
        method: 'PUT',
        headers: { cookie: admin.cookie, origin: ORIGIN },
        body: {
          defaultRules: {
            contracts: { mode: 'all' },
            expenses: { mode: 'denied' },
            collections: { mode: 'manual', manualValues: ['beta_bu'] },
            audit_logs: { mode: 'all' },
          },
          deptRules: {
            alpha_bu: {
              expenses: { mode: 'org_bound' },
            },
          },
          userOverrides: {
            [analyst.userId]: {
              contracts: { mode: 'manual', manualValues: ['alpha_bu'] },
            },
          },
        },
      });
      assert.equal(putDsRes.status, 200);
      const putDsBody = JSON.parse(putDsRes.text) as { policyRevision: number };

      const analystSimRes = await httpCall(
        srv.baseUrl,
        `/api/admin/permissions/simulate?userId=${encodeURIComponent(analyst.userId)}`,
        { headers: { cookie: admin.cookie } },
      );
      assert.equal(analystSimRes.status, 200);
      const analystSimBody = JSON.parse(analystSimRes.text) as AdminPermissionsSimulateResponse;
      assert.equal(analystSimBody.ok, true);
      assert.equal(analystSimBody.simulation.userId, analyst.userId);
      assert.equal(analystSimBody.simulation.isAdmin, false);
      assert.equal(analystSimBody.simulation.loginAllowed, true);
      assert.equal(analystSimBody.simulation.policyRevision, putDsBody.policyRevision);
      assert.deepEqual(analystSimBody.simulation.allowedPages, ['overview', 'projects', 'activities']);
      assert.deepEqual(analystSimBody.simulation.pagesAttribution, {
        kind: 'dept_rule',
        matchedKey: 'alpha_bu',
        matchedLabel: '阿尔法事业部',
      });
      assert.deepEqual(analystSimBody.simulation.variables, {
        mode: 'org_bound',
        allowUnfilteredAll: false,
        allowedValues: ['alpha_bu', 'alpha_bu::交付一组'],
        orgBindingMode: 'self_and_descendants',
        orgTreeMode: 'self_and_descendants',
        attribution: {
          kind: 'dept_rule',
          matchedKey: 'alpha_bu',
          matchedLabel: '阿尔法事业部',
        },
      });
      assert.equal(analystSimBody.simulation.dataSources.contracts?.allowed, true);
      assert.equal(analystSimBody.simulation.dataSources.contracts?.mode, 'manual');
      assert.deepEqual(analystSimBody.simulation.dataSources.contracts?.allowedValues, ['alpha_bu']);
      assert.deepEqual(analystSimBody.simulation.dataSources.contracts?.attribution, {
        kind: 'user_override',
        matchedKey: analyst.userId,
        matchedLabel: 'Alex Chen',
      });
      assert.equal(analystSimBody.simulation.dataSources.expenses?.allowed, true);
      assert.equal(analystSimBody.simulation.dataSources.expenses?.mode, 'org_bound');
      assert.deepEqual(analystSimBody.simulation.dataSources.expenses?.allowedValues, ['alpha_bu']);
      assert.deepEqual(analystSimBody.simulation.dataSources.expenses?.attribution, {
        kind: 'dept_rule',
        matchedKey: 'alpha_bu',
        matchedLabel: '阿尔法事业部',
      });
      assert.equal(analystSimBody.simulation.dataSources.collections?.allowed, true);
      assert.equal(analystSimBody.simulation.dataSources.collections?.mode, 'manual');
      assert.deepEqual(analystSimBody.simulation.dataSources.collections?.allowedValues, ['beta_bu']);
      assert.deepEqual(analystSimBody.simulation.dataSources.collections?.attribution, {
        kind: 'default_policy',
      });

      const liveEffectiveRes = await httpCall(srv.baseUrl, '/api/permissions/effective', {
        headers: { cookie: analyst.cookie },
      });
      assert.equal(liveEffectiveRes.status, 200);
      const liveEffectiveBody = JSON.parse(liveEffectiveRes.text) as EffectivePermissionsResponse;
      assert.deepEqual(analystSimBody.simulation.allowedPages, liveEffectiveBody.allowedPages);
      const { attribution: _analystVarAttr, ...analystSimVarsNoAttr } =
        analystSimBody.simulation.variables;
      assert.deepEqual(analystSimVarsNoAttr, liveEffectiveBody.variables);
      for (const ds of SIMULATOR_CATALOG.dataSources) {
        const { attribution: _analystDsAttr, ...simDsNoAttr } =
          analystSimBody.simulation.dataSources[ds.key]!;
        assert.deepEqual(simDsNoAttr, liveEffectiveBody.dataSources[ds.key]);
      }

      const aliceSimRes = await httpCall(
        srv.baseUrl,
        '/api/admin/permissions/simulate?userId=ou_alice',
        { headers: { cookie: admin.cookie } },
      );
      assert.equal(aliceSimRes.status, 200);
      const aliceSimBody = JSON.parse(aliceSimRes.text) as AdminPermissionsSimulateResponse;
      assert.equal(aliceSimBody.simulation.userId, 'feishu:ou_alice');
      assert.equal(aliceSimBody.simulation.loginAllowed, true);
      assert.deepEqual(aliceSimBody.simulation.allowedPages, ['analytics', 'activities']);
      assert.deepEqual(aliceSimBody.simulation.pagesAttribution, {
        kind: 'user_override',
        matchedKey: 'ou_alice',
        matchedLabel: 'Alice Feishu',
      });
    } finally {
      await srv.close();
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('userOverrides match orgUser.attributes openId and unionId aliases in both runtime and simulator resolvers', () => {
    const orgStore = makeOrgStore();
    orgStore.upsertUser({
      userId: 'feishu:on_union_1',
      displayName: 'Union Open User',
      primaryDeptId: 'dept_beta',
      deptIds: ['dept_beta'],
      ancestorDeptIds: ['dept_root', 'dept_beta'],
      roles: ['platform_user'],
      permVersion: 1,
      isSynthetic: false,
      externalProvider: 'feishu',
      externalSubjectId: 'on_union_1',
      status: 'active',
      lastEventTs: 1,
      lastEventId: 'ev-union-1',
      attributes: {
        openId: 'ou_open_1',
        unionId: 'on_union_1',
      },
    });

    const baseCfg = createDefaultPermissionsConfig(SIMULATOR_CATALOG);
    const config: PermissionsPolicyConfig = {
      ...baseCfg,
      loginAllowlist: {
        mode: 'allowlist',
        allowedUserIds: ['ou_open_1'],
        allowedEmails: [],
        allowedDeptIds: [],
      },
      pagePolicies: {
        ...baseCfg.pagePolicies,
        defaultPolicy: {
          allowedPages: ['overview'],
          variables: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['beta_bu'] },
        },
        userOverrides: {
          ou_open_1: {
            allowedPages: ['analytics'],
            variables: { mode: 'manual', allowUnfilteredAll: true, manualValues: ['alpha_bu'] },
          },
        },
      },
      dataSourcePolicies: {
        ...baseCfg.dataSourcePolicies,
        defaultRules: {
          contracts: { mode: 'denied' },
          expenses: { mode: 'all' },
          collections: { mode: 'all' },
          audit_logs: { mode: 'all' },
        },
        userOverrides: {
          'feishu:ou_open_1': {
            contracts: { mode: 'all' },
          },
        },
      },
    };

    const identity = makeIdentity({
      userId: 'feishu:on_union_1',
      displayName: 'Union Open User',
      departmentId: 'dept_beta',
      ancestorDeptIds: ['dept_root', 'dept_beta'],
      externalProvider: 'feishu',
      externalSubjectId: 'on_union_1',
    });

    const runtimeRes = resolveEffectivePermissions({
      identity,
      config,
      catalog: SIMULATOR_CATALOG,
      orgStore,
      isAdmin: false,
      isGuest: false,
      permHash: 'ph-union-open',
      policyRevision: 3,
    });
    const simRes = resolveEffectivePermissionsWithAttribution({
      identity,
      config,
      catalog: SIMULATOR_CATALOG,
      orgStore,
      isAdmin: false,
      isGuest: false,
      policyRevision: 3,
    });

    assert.equal(runtimeRes.loginAllowed, true);
    assert.deepEqual(runtimeRes.allowedPages, ['analytics', 'activities']);
    assert.deepEqual(runtimeRes.variables, {
      mode: 'manual',
      allowUnfilteredAll: true,
      allowedValues: ['alpha_bu'],
    });
    assert.deepEqual(runtimeRes.dataSources.contracts, {
      allowed: true,
      mode: 'all',
      allowedValues: ['*'],
      enabled: true,
      actions: ['read'],
      recordScopeKind: 'all',
    });

    assert.equal(simRes.loginAllowed, true);
    assert.deepEqual(simRes.allowedPages, ['analytics', 'activities']);
    assert.deepEqual(simRes.pagesAttribution, {
      kind: 'user_override',
      matchedKey: 'ou_open_1',
      matchedLabel: 'Union Open User',
    });
    assert.deepEqual(simRes.dataSources.contracts, {
      allowed: true,
      mode: 'all',
      allowedValues: ['*'],
      enabled: true,
      actions: ['read'],
      recordScopeKind: 'all',
      attribution: {
        kind: 'user_override',
        matchedKey: 'feishu:ou_open_1',
        matchedLabel: 'Union Open User',
      },
    });
  });

  test('GET /api/admin/permissions/simulate resolves mock directoryFixtures with L1/L2 dept hierarchy and isolates synthetic sessions on feishu', async () => {
    const directoryFixtures: DomainDirectoryFixtures = {
      departments: [
        {
          deptId: 'dept_fix_root',
          parentDeptId: null,
          name: 'Fixture Root',
          ancestorDeptIds: ['dept_fix_root'],
        },
        {
          deptId: 'dept_fix_l1',
          parentDeptId: 'dept_fix_root',
          name: '阿尔法事业部',
          ancestorDeptIds: ['dept_fix_root', 'dept_fix_l1'],
        },
        {
          deptId: 'dept_fix_l2',
          parentDeptId: 'dept_fix_l1',
          name: '交付一组',
          ancestorDeptIds: ['dept_fix_root', 'dept_fix_l1', 'dept_fix_l2'],
        },
      ],
      users: [
        {
          userId: 'usr_fix_active',
          displayName: 'Fixture Delivery User',
          primaryDeptId: 'dept_fix_l2',
          status: 'active',
          externalProvider: 'mock',
          externalSubjectId: 'sub_fix_active',
          attributes: {
            email: 'fix.active@synthetic.local',
            roles: ['platform_user'],
            isSynthetic: true,
          },
        },
        {
          userId: 'usr_fix_inactive',
          displayName: 'Fixture Inactive User',
          primaryDeptId: 'dept_fix_l2',
          status: 'inactive',
          externalProvider: 'mock',
          externalSubjectId: 'sub_fix_inactive',
          attributes: {
            roles: ['platform_user'],
            isSynthetic: true,
          },
        },
      ],
    };

    const mockLakeRoot = mkdtempSync(join(tmpdir(), 'cbi49-sim-fixtures-mock-'));
    const mockSrv = await startSimulatorTestServer(mockLakeRoot, { directoryFixtures });
    try {
      const loginRes = await httpCall(mockSrv.baseUrl, '/api/auth/mock/login', {
        method: 'POST',
        headers: { origin: ORIGIN },
        body: { personaId: 'synth-admin' },
      });
      assert.equal(loginRes.status, 200);
      const adminCookie = extractCookiePair(loginRes.headers, 'bi_sid');

      const putPagesRes = await httpCall(mockSrv.baseUrl, '/api/admin/permissions/pages', {
        method: 'PUT',
        headers: { cookie: adminCookie, origin: ORIGIN },
        body: {
          defaultPolicy: {
            allowedPages: ['overview'],
            variables: { mode: 'manual', allowUnfilteredAll: false, manualValues: ['beta_bu'] },
          },
          deptRules: {
            alpha_bu: {
              allowedPages: ['overview', 'projects'],
              variables: { mode: 'org_bound', allowUnfilteredAll: false, manualValues: [] },
            },
            'alpha_bu::交付一组': {
              allowedPages: ['analytics'],
              variables: { mode: 'org_bound', allowUnfilteredAll: true, manualValues: [] },
            },
          },
          userOverrides: {},
        },
      });
      assert.equal(putPagesRes.status, 200);

      const fixSimRes = await httpCall(
        mockSrv.baseUrl,
        '/api/admin/permissions/simulate?userId=usr_fix_active',
        { headers: { cookie: adminCookie } },
      );
      assert.equal(fixSimRes.status, 200);
      const fixSimBody = JSON.parse(fixSimRes.text) as AdminPermissionsSimulateResponse;
      assert.equal(fixSimBody.simulation.userId, 'usr_fix_active');
      assert.equal(fixSimBody.simulation.departmentId, 'dept_fix_l2');
      assert.equal(fixSimBody.simulation.departmentName, '交付一组');
      assert.deepEqual(fixSimBody.simulation.allowedPages, ['analytics', 'activities']);
      assert.deepEqual(fixSimBody.simulation.pagesAttribution, {
        kind: 'dept_rule',
        matchedKey: 'alpha_bu::交付一组',
        matchedLabel: '交付一组',
      });
      assert.deepEqual(fixSimBody.simulation.variables, {
        mode: 'org_bound',
        allowUnfilteredAll: false,
        allowedValues: ['alpha_bu::交付一组'],
        orgBindingMode: 'self_and_descendants',
        orgTreeMode: 'self_and_descendants',
        attribution: {
          kind: 'dept_rule',
          matchedKey: 'alpha_bu::交付一组',
          matchedLabel: '交付一组',
        },
      });

      const inactiveFixRes = await httpCall(
        mockSrv.baseUrl,
        '/api/admin/permissions/simulate?userId=usr_fix_inactive',
        { headers: { cookie: adminCookie } },
      );
      assert.equal(inactiveFixRes.status, 404);
      assert.equal((JSON.parse(inactiveFixRes.text) as { code: string }).code, 'USER_NOT_FOUND');
    } finally {
      await mockSrv.close();
      rmSync(mockLakeRoot, { recursive: true, force: true });
    }

    const feishuLakeRoot = mkdtempSync(join(tmpdir(), 'cbi49-sim-fixtures-feishu-'));
    const feishuOrgStore = new InMemoryOrgDirectoryStore();
    feishuOrgStore.upsertDepartment({
      deptId: 'dept_real_l1',
      parentDeptId: null,
      name: 'Real Dept',
      ancestorDeptIds: ['dept_real_l1'],
      externalProvider: 'feishu',
      isDeleted: false,
      lastEventTs: 1,
      lastEventId: 'ev-real-dept',
      unresolvedParent: false,
    });
    feishuOrgStore.upsertUser({
      userId: 'feishu:ou_real_secret_user',
      displayName: 'Real Secret User',
      primaryDeptId: 'dept_real_l1',
      deptIds: ['dept_real_l1'],
      ancestorDeptIds: ['dept_real_l1'],
      roles: ['platform_user'],
      permVersion: 1,
      isSynthetic: false,
      externalProvider: 'feishu',
      externalSubjectId: 'ou_real_secret_user',
      status: 'active',
      lastEventTs: 1,
      lastEventId: 'ev-real-user',
    });

    const controlPlaneStore = new InMemoryControlPlaneStore();
    const now = Date.now();
    const synthAdminIdentity: AuthUserIdentity = {
      userId: 'usr_synth_feishu_admin',
      displayName: 'Synthetic Feishu Admin',
      departmentId: 'dept_fix_l1',
      departmentName: '阿尔法事业部',
      ancestorDeptIds: ['dept_fix_root', 'dept_fix_l1'],
      roles: ['platform_admin'],
      activeSecurityEpoch: 1,
      permVersion: 1,
      isSynthetic: true,
      externalProvider: 'mock',
      externalSubjectId: 'usr_synth_feishu_admin',
    };
    const synthSid = 'sess_cbi49_synth_feishu_admin';
    await controlPlaneStore.createSession({
      sessionId: synthSid,
      userId: synthAdminIdentity.userId,
      providerId: 'feishu',
      clientType: 'WEB',
      deviceCodeId: null,
      user: synthAdminIdentity,
      status: 'active',
      securityEpoch: 1,
      permVersion: 1,
      permHash: computeUserPermHash(synthAdminIdentity, 1),
      createdAtMs: now,
      expiresAtMs: now + 3_600_000,
    });

    const feishuProvider = createFeishuIdentityProvider({
      appId: 'cli_cbi49_test',
      appSecret: 'sec_cbi49_test',
      redirectUri: `${ORIGIN}/api/auth/feishu/callback`,
      fetchImpl: async () => new Response('{}', { status: 500 }),
    });
    const feishuAuthConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'feishu',
      AUTH_SESSION_SECRET: TEST_SECRET,
      AUTH_ALLOWED_ORIGINS: ORIGIN,
      FEISHU_APP_ID: 'cli_cbi49_test',
      FEISHU_APP_SECRET: 'sec_cbi49_test',
      FEISHU_REDIRECT_URI: `${ORIGIN}/api/auth/feishu/callback`,
    });
    const feishuServer = createPlatformServer({
      domainExtension: makeDomainExtension(directoryFixtures),
      lakeRoot: feishuLakeRoot,
      auth: { config: feishuAuthConfig, provider: feishuProvider },
      orgSync: { store: feishuOrgStore },
      controlPlane: { store: controlPlaneStore, statePath: null },
    });
    await new Promise<void>((resolve) => feishuServer.listen(0, '127.0.0.1', resolve));
    const addr = feishuServer.address();
    const feishuBaseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
    const synthAdminCookie = `bi_sid=${signSessionCookieValue(synthSid, TEST_SECRET)}`;

    try {
      const leakCheckRes = await httpCall(
        feishuBaseUrl,
        '/api/admin/permissions/simulate?userId=feishu:ou_real_secret_user',
        { headers: { cookie: synthAdminCookie } },
      );
      assert.equal(leakCheckRes.status, 404);
      assert.equal((JSON.parse(leakCheckRes.text) as { code: string }).code, 'USER_NOT_FOUND');

      const synthFixRes = await httpCall(
        feishuBaseUrl,
        '/api/admin/permissions/simulate?userId=usr_fix_active',
        { headers: { cookie: synthAdminCookie } },
      );
      assert.equal(synthFixRes.status, 200);
      const synthFixBody = JSON.parse(synthFixRes.text) as AdminPermissionsSimulateResponse;
      assert.equal(synthFixBody.simulation.userId, 'usr_fix_active');
      assert.equal(synthFixBody.simulation.departmentName, '交付一组');
    } finally {
      await new Promise<void>((resolve, reject) =>
        feishuServer.close((err) => (err ? reject(err) : resolve())),
      );
      rmSync(feishuLakeRoot, { recursive: true, force: true });
    }
  });
});
