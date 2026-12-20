import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { describe, test } from 'node:test';
import type {
  CerbosPrincipal,
  ColumnWhitelist,
  DeclarativeCerbosPolicy,
  SliceDescriptor,
} from '@local-bi/contracts';
import { InMemorySessionStore } from '../src/auth/session-store.ts';
import {
  buildCerbosPrincipal,
  CerbosUnavailableError,
  compileCerbosPlanToDuckDbWhere,
  computeCanonicalPermHash,
  computeCompiledWhereHash,
  DEFAULT_PLATFORM_POLICIES,
  HttpCerbosClient,
  InvalidDrilldownFilterError,
  InvalidPolicyDefinitionError,
  LocalCerbosPolicyEngine,
  resolveCerbosConfigFromEnv,
  serializePolicyToCerbosV1,
  TwoLayerAuthorizer,
  validateDeclarativePolicy,
} from '../src/cerbos/index.ts';
import { InMemoryOrgDirectoryStore } from '../src/org-sync/directory-store.ts';

function createPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function shuffleWithPrng<T>(items: readonly T[], rand: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = copy[i]!;
    copy[i] = copy[j]!;
    copy[j] = tmp;
  }
  return copy;
}

const TEST_WHITELIST: ColumnWhitelist = {
  ledger_row: {
    owner_dept_id: { col: 'attribution_dept_id', duckdbType: 'VARCHAR' },
    project_id: { col: 'project_id', duckdbType: 'VARCHAR' },
    owner_user_id: { col: 'owner_user_id', duckdbType: 'VARCHAR' },
    is_masked: { col: 'is_masked', duckdbType: 'BOOLEAN' },
    is_synthetic: { col: 'is_synthetic', duckdbType: 'BOOLEAN' },
  },
  project_board_row: {
    owner_dept_id: { col: 'owner_dept_id', duckdbType: 'VARCHAR' },
    project_id: { col: 'project_id', duckdbType: 'VARCHAR' },
  },
};

const TEST_SLICES: readonly SliceDescriptor[] = [
  {
    name: 'monthly_cube',
    lakeArtifact: 'ads/monthly_cube.json',
    wave: 1,
    cerbosResource: 'bi_dashboard',
    cerbosAction: 'view_agg_cube',
    targetKind: 'monthly_cube',
    orderBy: ['biz_month'],
  },
  {
    name: 'project_board',
    lakeArtifact: 'ads/project_board.json',
    wave: 1,
    cerbosResource: 'bi_dashboard',
    cerbosAction: 'view_project_board',
    targetKind: 'project_board_row',
    orderBy: ['project_id'],
  },
  {
    name: 'latest_detail',
    lakeArtifact: 'dwd/latest_detail.json',
    wave: 2,
    cerbosResource: 'bi_dashboard',
    cerbosAction: 'view_detail',
    targetKind: 'ledger_row',
    orderBy: ['biz_date DESC'],
  },
];

async function withHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((err) => {
      res.statusCode = 500;
      res.end(String(err));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    server.close();
    throw new Error('Expected TCP port');
  }
  try {
    await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    server.close();
  }
}

describe('@local-bi/platform-core Cerbos Engine, PrincipalBuilder & Two-Layer AuthZ', () => {
  test('resolveCerbosConfigFromEnv validates env inputs and keeps admin credentials non-serializable', () => {
    const localCfg = resolveCerbosConfigFromEnv({});
    assert.equal(localCfg.mode, 'v3');
    assert.equal(localCfg.pdpMode, 'v3');
    assert.equal(localCfg.externalCerbosEnabled, false);
    assert.equal(localCfg.timeoutMs, 2000);
    assert.equal(localCfg.runtimeEnv, 'dev');
    assert.equal(localCfg.hasAdminCredentials, false);
    assert.equal(localCfg.getAdminAuthHeader(), undefined);

    const disabledCfg = resolveCerbosConfigFromEnv({ CERBOS_MODE: 'disabled' });
    assert.equal(disabledCfg.mode, 'disabled');
    assert.equal(disabledCfg.pdpMode, 'v3');
    assert.equal(disabledCfg.externalCerbosEnabled, false);

    const legacyLocalCfg = resolveCerbosConfigFromEnv({ CERBOS_MODE: 'local' });
    assert.equal(legacyLocalCfg.mode, 'local');
    assert.equal(legacyLocalCfg.pdpMode, 'v3');
    assert.equal(legacyLocalCfg.externalCerbosEnabled, false);

    const httpCfg = resolveCerbosConfigFromEnv({
      CERBOS_MODE: 'http',
      CERBOS_ENDPOINT: 'http://127.0.0.1:3592/',
      CERBOS_TIMEOUT_MS: '1500',
      CERBOS_RUNTIME_ENV: 'ops-staging',
      CERBOS_ADMIN_USER: 'cerbos_admin',
      CERBOS_ADMIN_PASS: 'synthetic-secret-pass',
    });
    assert.equal(httpCfg.mode, 'http');
    assert.equal(httpCfg.pdpMode, 'http');
    assert.equal(httpCfg.externalCerbosEnabled, true);
    assert.equal(httpCfg.endpoint, 'http://127.0.0.1:3592');
    assert.equal(httpCfg.httpUrl, 'http://127.0.0.1:3592');
    assert.equal(httpCfg.timeoutMs, 1500);
    assert.equal(httpCfg.runtimeEnv, 'ops-staging');
    assert.equal(httpCfg.hasAdminCredentials, true);
    assert.equal(
      httpCfg.getAdminAuthHeader(),
      `Basic ${Buffer.from('cerbos_admin:synthetic-secret-pass', 'utf8').toString('base64')}`,
    );
    const serialized = JSON.stringify(httpCfg);
    assert.equal(serialized.includes('cerbos_admin'), false);
    assert.equal(serialized.includes('synthetic-secret-pass'), false);

    assert.throws(() => resolveCerbosConfigFromEnv({ CERBOS_MODE: 'grpc' }), /CERBOS_MODE/);
    assert.throws(() => resolveCerbosConfigFromEnv({ CERBOS_MODE: 'http' }), /CERBOS_ENDPOINT/);
    assert.throws(
      () =>
        resolveCerbosConfigFromEnv({
          CERBOS_MODE: 'http',
          CERBOS_ENDPOINT: 'ftp://127.0.0.1:3592',
        }),
      /CERBOS_ENDPOINT/,
    );
    assert.throws(() => resolveCerbosConfigFromEnv({ CERBOS_TIMEOUT_MS: '0' }), /CERBOS_TIMEOUT_MS/);
    assert.throws(() => resolveCerbosConfigFromEnv({ CERBOS_RUNTIME_ENV: 'staging' }), /CERBOS_RUNTIME_ENV/);
    assert.throws(
      () => resolveCerbosConfigFromEnv({ CERBOS_ADMIN_USER: 'only_user' }),
      /CERBOS_ADMIN_USER/,
    );
  });

  test('computeCanonicalPermHash order-invariance, computeCompiledWhereHash, and SessionStore policyRevision sync', () => {
    const rand = createPrng(0x20261210);
    const baseline = computeCanonicalPermHash({
      userId: 'u_1',
      roles: ['platform_user', 'platform_admin'],
      allowedDeptIds: ['dept_a', 'dept_b', 'dept_c'],
      layer1: { allowedMenus: ['overview', 'detail', 'board'], canDrilldown: true },
      policyRevision: 1,
    });
    assert.equal(baseline.length, 16);

    for (let i = 0; i < 100; i += 1) {
      const rolesPerm = shuffleWithPrng(['platform_user', 'platform_admin'], rand);
      const deptsPerm = shuffleWithPrng(['dept_a', 'dept_b', 'dept_c'], rand);
      const menusPerm = shuffleWithPrng(['overview', 'detail', 'board'], rand);
      const keys = shuffleWithPrng(
        ['userId', 'roles', 'allowedDeptIds', 'layer1', 'policyRevision'],
        rand,
      );
      const obj: Record<string, unknown> = {};
      for (const k of keys) {
        if (k === 'userId') obj[k] = 'u_1';
        if (k === 'roles') obj[k] = rolesPerm;
        if (k === 'allowedDeptIds') obj[k] = deptsPerm;
        if (k === 'policyRevision') obj[k] = 1;
        if (k === 'layer1') {
          obj[k] =
            rand() > 0.5
              ? { canDrilldown: true, allowedMenus: menusPerm }
              : { allowedMenus: menusPerm, canDrilldown: true };
        }
      }
      assert.equal(computeCanonicalPermHash(obj), baseline);
    }

    const whereA = computeCompiledWhereHash({
      allowed: true,
      sql: '(col_a = $1 AND col_b = $2)',
      params: ['alpha', 'beta'],
    });
    const whereB = computeCompiledWhereHash({
      allowed: true,
      sql: '(col_a = $1 AND col_b = $2)',
      params: ['beta', 'alpha'],
    });
    assert.notEqual(whereA, whereB);

    const store = new InMemorySessionStore();
    const s1 = store.createSession({
      providerId: 'mock',
      ttlMs: 60_000,
      user: {
        userId: 'u_active',
        displayName: 'Active User',
        departmentId: 'dept_a',
        ancestorDeptIds: ['root', 'dept_a'],
        roles: ['platform_user'],
        activeSecurityEpoch: 1,
        permVersion: 1,
      },
    });
    const s2 = store.createSession({
      providerId: 'mock',
      ttlMs: 60_000,
      user: {
        userId: 'u_revoked',
        displayName: 'Revoked User',
        departmentId: 'dept_a',
        ancestorDeptIds: ['root', 'dept_a'],
        roles: ['platform_user'],
        activeSecurityEpoch: 1,
        permVersion: 1,
      },
    });
    store.revokeSession(s2.sessionId);

    const hashRev1 = s1.permHash;
    const revokedHashBefore = s2.permHash;
    assert.equal(store.policyRevision, 1);
    const nextRev = store.setPolicyRevision(2);
    assert.equal(nextRev, 2);
    assert.equal(store.policyRevision, 2);
    assert.notEqual(store.getSession(s1.sessionId)?.permHash, hashRev1);
    assert.equal(store.getSession(s2.sessionId)?.permHash, revokedHashBefore);
  });

  test('I-AUTHZ-PRINCIPAL: buildCerbosPrincipal expands non-deleted subtree and fails closed for inactive users', () => {
    const orgStore = new InMemoryOrgDirectoryStore();
    orgStore.upsertDepartment({
      deptId: 'dept_root',
      parentDeptId: null,
      name: 'Root',
      ancestorDeptIds: ['dept_root'],
      externalProvider: 'mock',
      isDeleted: false,
      lastEventTs: 1,
      lastEventId: 'e1',
      unresolvedParent: false,
    });
    orgStore.upsertDepartment({
      deptId: 'dept_eng',
      parentDeptId: 'dept_root',
      name: 'Engineering',
      ancestorDeptIds: ['dept_root', 'dept_eng'],
      externalProvider: 'mock',
      isDeleted: false,
      lastEventTs: 1,
      lastEventId: 'e2',
      unresolvedParent: false,
    });
    orgStore.upsertDepartment({
      deptId: 'dept_platform',
      parentDeptId: 'dept_eng',
      name: 'Platform',
      ancestorDeptIds: ['dept_root', 'dept_eng', 'dept_platform'],
      externalProvider: 'mock',
      isDeleted: false,
      lastEventTs: 1,
      lastEventId: 'e3',
      unresolvedParent: false,
    });
    orgStore.upsertDepartment({
      deptId: 'dept_legacy',
      parentDeptId: 'dept_eng',
      name: 'Legacy Deleted',
      ancestorDeptIds: ['dept_root', 'dept_eng', 'dept_legacy'],
      externalProvider: 'mock',
      isDeleted: true,
      lastEventTs: 1,
      lastEventId: 'e4',
      unresolvedParent: false,
    });
    orgStore.upsertDepartment({
      deptId: 'dept_other',
      parentDeptId: 'dept_root',
      name: 'Other',
      ancestorDeptIds: ['dept_root', 'dept_other'],
      externalProvider: 'mock',
      isDeleted: false,
      lastEventTs: 1,
      lastEventId: 'e5',
      unresolvedParent: false,
    });

    orgStore.upsertUser({
      userId: 'usr_eng_lead',
      displayName: 'Lead',
      primaryDeptId: 'dept_eng',
      status: 'active',
      externalProvider: 'mock',
      externalSubjectId: 'sub_lead',
      ancestorDeptIds: ['dept_root', 'dept_eng'],
      deptIds: ['dept_eng'],
      roles: ['platform_user'],
      permVersion: 3,
      isSynthetic: true,
      lastEventTs: 2,
      lastEventId: 'e6',
      attributes: {
        allowedDeptIds: ['dept_extra'],
        allowedAggDeptIds: ['dept_eng', 'dept_other'],
        allowedMenus: ['overview', 'projects'],
        delegatedUserIds: ['usr_delegate_1'],
        allowedProjectIds: ['PRJ_99'],
        allowDetailDrilldown: false,
        customFlag: 'enabled',
      },
    });

    const sessionStore = new InMemorySessionStore();
    const session = sessionStore.createSession({
      providerId: 'mock',
      ttlMs: 60_000,
      user: {
        userId: 'usr_eng_lead',
        displayName: 'Lead',
        departmentId: 'dept_other',
        ancestorDeptIds: ['dept_root'],
        roles: ['platform_user'],
        activeSecurityEpoch: 1,
        permVersion: 1,
        isSynthetic: true,
      },
    });

    const built = buildCerbosPrincipal({
      session,
      orgStore,
      runtimeEnv: 'ops-staging',
      defaultMenus: ['overview'],
    });
    assert.equal(built.allowed, true);
    assert.equal(built.principal.attr.status, 'active');
    assert.equal(built.principal.attr.env, 'ops-staging');
    assert.equal(built.principal.attr.primary_dept_id, 'dept_eng');
    assert.deepEqual(built.principal.attr.allowed_dept_ids, [
      'dept_eng',
      'dept_platform',
      'dept_extra',
    ]);
    assert.deepEqual(built.principal.attr.allowed_agg_dept_ids, ['dept_eng', 'dept_other']);
    assert.deepEqual(built.principal.attr.allowed_menus, ['overview', 'projects']);
    assert.deepEqual(built.principal.attr.delegated_user_ids, ['usr_delegate_1']);
    assert.deepEqual(built.principal.attr.allowed_project_ids, ['PRJ_99']);
    assert.equal(built.principal.attr.allow_detail_drilldown, false);
    assert.equal(built.principal.attr.custom.customFlag, 'enabled');

    orgStore.upsertUser({
      ...orgStore.getUser('usr_eng_lead')!,
      status: 'inactive',
    });
    const inactiveBuilt = buildCerbosPrincipal({ session, orgStore });
    assert.equal(inactiveBuilt.allowed, false);
    assert.equal(inactiveBuilt.reason, 'user_inactive');
    assert.equal(inactiveBuilt.principal.attr.status, 'inactive');
    assert.deepEqual(inactiveBuilt.principal.attr.allowed_dept_ids, []);
    assert.deepEqual(inactiveBuilt.principal.attr.allowed_menus, []);
    assert.equal(inactiveBuilt.principal.attr.allow_detail_drilldown, false);
  });

  test('LocalCerbosPolicyEngine evaluates all condition variants and emits valid partial-eval ASTs', async () => {
    const customPolicy: DeclarativeCerbosPolicy = {
      id: 'domain.ledger_row',
      kind: 'resource',
      resource: 'ledger_row',
      version: '1',
      layer: 'layer2_row',
      rules: [
        {
          id: 'deny-masked-for-user',
          actions: ['view_detail'],
          effect: 'EFFECT_DENY',
          roles: ['platform_user'],
          condition: { kind: 'resource_attr_eq', attr: 'is_masked', value: true },
        },
        {
          id: 'allow-dept-or-owner-for-user',
          actions: ['view_detail'],
          effect: 'EFFECT_ALLOW',
          roles: ['platform_user'],
          condition: {
            kind: 'all',
            of: [
              { kind: 'principal_custom_eq', key: 'region', value: 'east' },
              { kind: 'principal_custom_includes', key: 'flags', value: 'detail_ok' },
              { kind: 'resource_attr_eq_principal_attr', resourceAttr: 'is_synthetic', principalAttr: 'is_synthetic' },
              {
                kind: 'any',
                of: [
                  {
                    kind: 'resource_attr_in_principal_list',
                    resourceAttr: 'owner_dept_id',
                    principalAttr: 'allowed_dept_ids',
                  },
                  {
                    kind: 'resource_attr_in_principal_custom_list',
                    resourceAttr: 'project_id',
                    customKey: 'extraProjects',
                  },
                  { kind: 'resource_attr_eq_principal_id', resourceAttr: 'owner_user_id' },
                ],
              },
              { kind: 'resource_attr_ne', attr: 'owner_dept_id', value: 'dept_blocked' },
            ],
          },
        },
      ],
    };

    const engine = new LocalCerbosPolicyEngine([...DEFAULT_PLATFORM_POLICIES, customPolicy]);
    const principal: CerbosPrincipal = {
      id: 'usr_1',
      roles: ['platform_user'],
      attr: {
        status: 'active',
        env: 'dev',
        is_synthetic: true,
        primary_dept_id: 'dept_a',
        dept_ids: ['dept_a'],
        ancestor_dept_ids: ['root', 'dept_a'],
        allowed_dept_ids: ['dept_a', 'dept_b'],
        allowed_agg_dept_ids: ['dept_a', 'dept_b'],
        allowed_menus: ['overview'],
        delegated_user_ids: [],
        allowed_project_ids: [],
        allow_detail_drilldown: true,
        perm_version: 1,
        security_epoch: 1,
        custom: {
          region: 'east',
          flags: ['detail_ok'],
          extraProjects: ['PRJ_7'],
        },
      },
    };

    const plan = await engine.planResources({
      principal,
      resource: { kind: 'ledger_row' },
      action: 'view_detail',
    });
    assert.equal(plan.kind, 'KIND_CONDITIONAL');
    const compiled = compileCerbosPlanToDuckDbWhere(plan, 'ledger_row', TEST_WHITELIST);
    assert.equal(compiled.allowed, true);
    assert.equal(
      compiled.sql,
      '((is_synthetic = $1 AND (list_contains($2::VARCHAR[], attribution_dept_id) OR list_contains($3::VARCHAR[], project_id) OR owner_user_id = $4) AND attribution_dept_id <> $5) AND (NOT (is_masked = $6)))',
    );
    assert.deepEqual(compiled.params, [true, ['dept_a', 'dept_b'], ['PRJ_7'], 'usr_1', 'dept_blocked', true]);

    const checkAllow = await engine.checkResources({
      principal,
      resource: {
        kind: 'ledger_row',
        attr: {
          is_synthetic: true,
          owner_dept_id: 'dept_b',
          project_id: 'PRJ_0',
          owner_user_id: 'other',
          is_masked: false,
        },
      },
      actions: ['view_detail'],
    });
    assert.equal(checkAllow.actions.view_detail, 'EFFECT_ALLOW');

    const checkMaskedDeny = await engine.checkResources({
      principal,
      resource: {
        kind: 'ledger_row',
        attr: {
          is_synthetic: true,
          owner_dept_id: 'dept_b',
          project_id: 'PRJ_0',
          owner_user_id: 'other',
          is_masked: true,
        },
      },
      actions: ['view_detail'],
    });
    assert.equal(checkMaskedDeny.actions.view_detail, 'EFFECT_DENY');

    assert.throws(
      () => validateDeclarativePolicy({ id: '', kind: 'resource', resource: 'x', version: '1', layer: 'layer2_row', rules: [] }),
      InvalidPolicyDefinitionError,
    );
    assert.throws(
      () =>
        validateDeclarativePolicy({
          id: 'p1',
          kind: 'resource',
          resource: 'x',
          version: '1',
          layer: 'layer2_row',
          rules: [
            {
              actions: ['view'],
              effect: 'EFFECT_ALLOW',
              roles: ['platform_user'],
              condition: { kind: 'bogus_op' },
            },
          ],
        }),
      InvalidPolicyDefinitionError,
    );
  });

  test('I-AUTHZ-LAYERS property test: 220 seeded trials prove Layer 1/Layer 2 non-contamination and non-widening drilldown', async () => {
    const rand = createPrng(0x77113399);
    const knownMenus = ['overview', 'projects', 'calendar', 'admin'];

    for (let i = 0; i < 220; i += 1) {
      const isAdmin = rand() > 0.8;
      const isActive = rand() > 0.15;
      const allowDrilldown = rand() > 0.35;
      const depts = ['dept_a', 'dept_b', 'dept_c'].filter(() => rand() > 0.4);
      const aggDepts = isAdmin ? ['*'] : ['dept_a', 'dept_b', 'dept_c'].filter(() => rand() > 0.35);
      const menus = isAdmin ? ['*'] : knownMenus.filter(() => rand() > 0.4);

      const principal: CerbosPrincipal = {
        id: `usr_${i}`,
        roles: [isAdmin ? 'platform_admin' : 'platform_user'],
        attr: {
          status: isActive ? 'active' : 'inactive',
          env: rand() > 0.5 ? 'dev' : 'production',
          is_synthetic: rand() > 0.5,
          primary_dept_id: depts[0] ?? 'dept_none',
          dept_ids: depts,
          ancestor_dept_ids: ['root'],
          allowed_dept_ids: depts,
          allowed_agg_dept_ids: aggDepts,
          allowed_menus: menus,
          delegated_user_ids: [],
          allowed_project_ids: [],
          allow_detail_drilldown: allowDrilldown,
          perm_version: 1,
          security_epoch: 1,
          custom: {},
        },
      };

      const layer1OnlyEngine = new LocalCerbosPolicyEngine(DEFAULT_PLATFORM_POLICIES);
      const layer1OnlyAuthz = new TwoLayerAuthorizer(layer1OnlyEngine);

      const randomLayer2Mode = Math.floor(rand() * 3);
      const layer2Policies: DeclarativeCerbosPolicy[] = [
        {
          id: 'domain.ledger_row',
          kind: 'resource',
          resource: 'ledger_row',
          version: '1',
          layer: 'layer2_row',
          rules:
            randomLayer2Mode === 0
              ? [
                  {
                    actions: ['view_detail'],
                    effect: 'EFFECT_DENY',
                    roles: ['platform_admin', 'platform_user'],
                  },
                ]
              : randomLayer2Mode === 1
                ? [
                    {
                      actions: ['view_detail'],
                      effect: 'EFFECT_ALLOW',
                      roles: ['platform_user'],
                      condition: {
                        kind: 'resource_attr_in_principal_list',
                        resourceAttr: 'owner_dept_id',
                        principalAttr: 'allowed_dept_ids',
                      },
                    },
                    {
                      actions: ['view_detail'],
                      effect: 'EFFECT_ALLOW',
                      roles: ['platform_admin'],
                    },
                  ]
                : [
                    {
                      actions: ['view_detail'],
                      effect: 'EFFECT_ALLOW',
                      roles: ['platform_admin', 'platform_user'],
                      condition: { kind: 'resource_attr_eq', attr: 'is_masked', value: false },
                    },
                  ],
        },
      ];

      const twoLayerEngine = new LocalCerbosPolicyEngine([
        ...DEFAULT_PLATFORM_POLICIES,
        ...layer2Policies,
      ]);
      const twoLayerAuthz = new TwoLayerAuthorizer(twoLayerEngine);

      const wave1Slices = TEST_SLICES.filter((s) => s.wave === 1);
      const resBaseline = await layer1OnlyAuthz.evaluateManifestAuthz(
        principal,
        wave1Slices,
        TEST_WHITELIST,
        knownMenus,
      );
      const resWithLayer2 = await twoLayerAuthz.evaluateManifestAuthz(
        principal,
        TEST_SLICES,
        TEST_WHITELIST,
        knownMenus,
      );

      assert.deepEqual(resWithLayer2.layer1, resBaseline.layer1);
      const wave1WithLayer2 = resWithLayer2.slices.filter((s) => s.wave === 1);
      assert.deepEqual(wave1WithLayer2, resBaseline.slices);

      const monthlyCube = wave1WithLayer2.find((s) => s.name === 'monthly_cube')!;
      if (isActive) {
        assert.equal(monthlyCube.allowed, true);
        assert.deepEqual(monthlyCube.compiledWhere, { allowed: true, sql: '1 = 1', params: [] });
      } else {
        assert.equal(monthlyCube.allowed, false);
        assert.deepEqual(monthlyCube.compiledWhere, { allowed: false, sql: '1 = 0', params: [] });
      }

      if (isActive && !isAdmin && !allowDrilldown) {
        assert.equal(resWithLayer2.layer1.canDrilldownFromBoard, false);
        assert.deepEqual(resWithLayer2.layer2.ledger_row, {
          allowed: false,
          sql: '1 = 0',
          params: [],
        });
        const detailSlice = resWithLayer2.slices.find((s) => s.name === 'latest_detail')!;
        assert.equal(detailSlice.allowed, false);
      }

      const publicDrill = await twoLayerAuthz.evaluateDrilldownAuthz(
        principal,
        'ledger_row',
        TEST_WHITELIST,
        {
          isPublicDashboard: true,
          clientPlan: { kind: 'KIND_ALWAYS_ALLOWED' },
        },
      );
      assert.equal(publicDrill.allowed, false);
      assert.equal(publicDrill.publicDrilldownBlocked, true);
      assert.deepEqual(publicDrill.compiledWhere, { allowed: false, sql: '1 = 0', params: [] });

      const serverOnly = await twoLayerAuthz.evaluateDrilldownAuthz(
        principal,
        'ledger_row',
        TEST_WHITELIST,
        { isPublicDashboard: false },
      );
      const withWideningAttempt = await twoLayerAuthz.evaluateDrilldownAuthz(
        principal,
        'ledger_row',
        TEST_WHITELIST,
        {
          isPublicDashboard: false,
          clientPlan: { kind: 'KIND_ALWAYS_ALLOWED' },
        },
      );
      assert.deepEqual(withWideningAttempt.compiledWhere, serverOnly.compiledWhere);
    }
  });

  test('TwoLayerAuthorizer gates Layer 2 slices on allow_detail_drilldown and rejects unknown/prototype targetKind', async () => {
    const engine = new LocalCerbosPolicyEngine([
      ...DEFAULT_PLATFORM_POLICIES,
      {
        id: 'domain.ledger_row_allow_all',
        kind: 'resource',
        resource: 'ledger_row',
        version: '1',
        layer: 'layer2_row',
        rules: [
          { actions: ['view_detail'], effect: 'EFFECT_ALLOW', roles: ['platform_admin', 'platform_user'] },
        ],
      },
    ]);
    const authorizer = new TwoLayerAuthorizer(engine);

    const noDrilldownUser: CerbosPrincipal = {
      id: 'usr_summary_only',
      roles: ['platform_user'],
      attr: {
        status: 'active',
        env: 'dev',
        is_synthetic: true,
        primary_dept_id: 'dept_a',
        dept_ids: ['dept_a'],
        ancestor_dept_ids: ['root'],
        allowed_dept_ids: ['dept_a'],
        allowed_agg_dept_ids: ['dept_a'],
        allowed_menus: ['overview'],
        delegated_user_ids: [],
        allowed_project_ids: [],
        allow_detail_drilldown: false,
        perm_version: 1,
        security_epoch: 1,
        custom: {},
      },
    };

    const manifestAuthz = await authorizer.evaluateManifestAuthz(
      noDrilldownUser,
      TEST_SLICES,
      TEST_WHITELIST,
      ['overview'],
    );
    assert.equal(manifestAuthz.layer1.canDrilldownFromBoard, false);
    assert.deepEqual(manifestAuthz.layer1.allowedMenus, ['overview']);
    assert.equal(manifestAuthz.slices.find((s) => s.name === 'monthly_cube')?.allowed, true);
    assert.deepEqual(manifestAuthz.layer2.ledger_row, { allowed: false, sql: '1 = 0', params: [] });
    assert.equal(manifestAuthz.slices.find((s) => s.name === 'latest_detail')?.allowed, false);

    const adminPrincipal: CerbosPrincipal = {
      ...noDrilldownUser,
      id: 'usr_admin',
      roles: ['platform_admin'],
      attr: { ...noDrilldownUser.attr, allow_detail_drilldown: true },
    };
    for (const badTarget of ['unregistered_kind', '__proto__', 'constructor', 'toString']) {
      await assert.rejects(
        () => authorizer.evaluateDrilldownAuthz(adminPrincipal, badTarget, TEST_WHITELIST),
        InvalidDrilldownFilterError,
      );
    }
  });

  test('I-PDP-FAILCLOSED: HttpCerbosClient succeeds against valid PDP and throws CerbosUnavailableError on every fault mode', async () => {
    let mode:
      | 'ok'
      | 'http500'
      | 'badJson'
      | 'unknownFilterKind'
      | 'missingActionEffect'
      | 'timeout' = 'ok';
    let lastAdminAuth: string | undefined;
    let lastAdminPolicyBody: Record<string, unknown> | undefined;

    const samplePrincipal: CerbosPrincipal = {
      id: 'usr_http_1',
      roles: ['platform_user'],
      attr: {
        status: 'active',
        env: 'dev',
        is_synthetic: true,
        primary_dept_id: 'dept_a',
        dept_ids: ['dept_a'],
        ancestor_dept_ids: ['root'],
        allowed_dept_ids: ['dept_a'],
        allowed_agg_dept_ids: ['dept_a'],
        allowed_menus: ['overview'],
        delegated_user_ids: [],
        allowed_project_ids: [],
        allow_detail_drilldown: true,
        perm_version: 1,
        security_epoch: 1,
        custom: {},
      },
    };

    await withHttpServer(async (req, res) => {
      if (mode === 'timeout') {
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      if (mode === 'http500') {
        res.statusCode = 500;
        res.end('internal error');
        return;
      }
      if (mode === 'badJson') {
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end('{broken-json');
        return;
      }

      if (req.url === '/_cerbos/health') {
        res.statusCode = 200;
        res.end(JSON.stringify({ status: 'SERVING' }));
        return;
      }
      if (req.url === '/admin/policy' && req.method === 'PUT') {
        lastAdminAuth = req.headers.authorization;
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        lastAdminPolicyBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<
          string,
          unknown
        >;
        res.statusCode = 200;
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === '/api/check/resources' && req.method === 'POST') {
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            results: [
              {
                resource: { kind: 'bi_dashboard', id: 'overview' },
                actions:
                  mode === 'missingActionEffect'
                    ? { view_menu: 'UNKNOWN_EFFECT' }
                    : { view_menu: 'EFFECT_ALLOW' },
              },
            ],
          }),
        );
        return;
      }
      if (req.url === '/api/plan/resources' && req.method === 'POST') {
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            filter:
              mode === 'unknownFilterKind'
                ? { kind: 'KIND_MYSTERY' }
                : {
                    kind: 'KIND_CONDITIONAL',
                    condition: {
                      expression: {
                        operator: 'in',
                        operands: [
                          { variable: 'request.resource.attr.owner_dept_id' },
                          { value: ['dept_a'] },
                        ],
                      },
                    },
                  },
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end('not found');
    }, async (baseUrl) => {
      const cfg = resolveCerbosConfigFromEnv({
        CERBOS_MODE: 'http',
        CERBOS_ENDPOINT: baseUrl,
        CERBOS_TIMEOUT_MS: '80',
        CERBOS_ADMIN_USER: 'admin',
        CERBOS_ADMIN_PASS: 'pass123',
      });

      const client = new HttpCerbosClient({
        endpoint: cfg.endpoint!,
        timeoutMs: cfg.timeoutMs,
        getAdminAuthHeader: cfg.getAdminAuthHeader,
      });

      const health = await client.healthCheck();
      assert.deepEqual(health, { ok: true, mode: 'http' });

      const check = await client.checkResources({
        principal: samplePrincipal,
        resource: { kind: 'bi_dashboard', id: 'overview', attr: { menu_code: 'overview' } },
        actions: ['view_menu'],
      });
      assert.equal(check.actions.view_menu, 'EFFECT_ALLOW');

      const plan = await client.planResources({
        principal: samplePrincipal,
        resource: { kind: 'ledger_row' },
        action: 'view_detail',
      });
      assert.equal(plan.kind, 'KIND_CONDITIONAL');
      const compiled = compileCerbosPlanToDuckDbWhere(plan, 'ledger_row', TEST_WHITELIST);
      assert.equal(compiled.sql, 'list_contains($1::VARCHAR[], attribution_dept_id)');
      assert.deepEqual(compiled.params, [['dept_a']]);

      await client.upsertPolicies(DEFAULT_PLATFORM_POLICIES);
      assert.equal(
        lastAdminAuth,
        `Basic ${Buffer.from('admin:pass123', 'utf8').toString('base64')}`,
      );
      const sentPolicies = lastAdminPolicyBody?.policies as Array<{
        apiVersion: string;
        resourcePolicy: {
          version: string;
          resource: string;
          rules: Array<{ condition?: { match?: { expr?: string } } }>;
        };
      }>;
      assert.equal(sentPolicies.length, 1);
      assert.equal(sentPolicies[0]?.apiVersion, 'api.cerbos.dev/v1');
      assert.equal(sentPolicies[0]?.resourcePolicy.resource, 'bi_dashboard');
      assert.equal(sentPolicies[0]?.resourcePolicy.version, 'default');
      assert.equal(
        sentPolicies[0]?.resourcePolicy.rules[0]?.condition?.match?.expr,
        '!(P.attr.status == "active")',
      );
      assert.equal(
        sentPolicies[0]?.resourcePolicy.rules[1]?.condition?.match?.expr,
        'has(R.attr.is_public_dashboard) && R.attr.is_public_dashboard == true',
      );
      const serializedDirect = serializePolicyToCerbosV1(DEFAULT_PLATFORM_POLICIES[0]!);
      assert.equal(serializedDirect.apiVersion, 'api.cerbos.dev/v1');

      for (const fault of ['http500', 'badJson', 'unknownFilterKind', 'timeout'] as const) {
        mode = fault;
        await assert.rejects(
          () =>
            client.planResources({
              principal: samplePrincipal,
              resource: { kind: 'ledger_row' },
              action: 'view_detail',
            }),
          CerbosUnavailableError,
        );
      }

      mode = 'missingActionEffect';
      await assert.rejects(
        () =>
          client.checkResources({
            principal: samplePrincipal,
            resource: { kind: 'bi_dashboard', id: 'overview' },
            actions: ['view_menu'],
          }),
        CerbosUnavailableError,
      );

      mode = 'http500';
      const unhealthy = await client.healthCheck();
      assert.equal(unhealthy.ok, false);
      assert.equal(unhealthy.mode, 'http');
    });

    const deadClient = new HttpCerbosClient({
      endpoint: 'http://127.0.0.1:1',
      timeoutMs: 100,
    });
    await assert.rejects(
      () =>
        deadClient.planResources({
          principal: samplePrincipal,
          resource: { kind: 'ledger_row' },
          action: 'view_detail',
        }),
      CerbosUnavailableError,
    );
  });
});
