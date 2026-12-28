import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  DEFAULT_FALLBACK_ROLE_ID,
  PLATFORM_ADMIN_ROLE_ID,
  type ApiDomainExtension,
  type AuthUserIdentity,
  type DeclarativeCerbosPolicy,
  type DomainPermissionsCatalog,
  type OrgDirectoryDepartmentRecord,
  type OrgDirectoryUserRecord,
  type PermissionsPolicyConfig,
  type SecurityEpochState,
} from '@local-bi/contracts';
import { createLogger, createMemoryLogSink } from '@local-bi/logs';
import { resolveAuthConfigFromEnv } from '../src/auth/config.ts';
import { GUEST_USER_ID } from '../src/auth/guest-session.ts';
import { createMockIdentityProvider } from '../src/auth/mock-provider.ts';
import {
  BUILTIN_ADMIN_ROLE,
  BUILTIN_DEFAULT_ROLE,
} from '../src/auth/permissions-resolver.ts';
import { InMemorySessionStore, type PlatformSession } from '../src/auth/session-store.ts';
import {
  InvalidPolicyDefinitionError,
  isInProcessDeclarativePolicyEngine,
} from '../src/cerbos/index.ts';
import { InMemoryControlPlaneStore } from '../src/control-plane/index.ts';
import { createControlPlaneRuntime } from '../src/server/runtime/control-plane.ts';
import { createDcdnRuntime } from '../src/server/runtime/dcdn.ts';
import { createOrgDirectoryRuntime } from '../src/server/runtime/org-directory.ts';
import {
  createPermissionsRuntime,
  isAllowlistEntryPinnedToProtectedAdmin,
} from '../src/server/runtime/permissions/index.ts';
import type { PrunedSliceCacheEntry } from '../src/server/sanitizers.ts';

const currentFile = fileURLToPath(import.meta.url);
const currentDir = dirname(currentFile);
const RUNTIME_DIR = resolve(currentDir, '../src/server/runtime');
const PERMISSIONS_DIR = resolve(RUNTIME_DIR, 'permissions');

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeBaseAuthConfig(overrides?: Record<string, string | undefined>) {
  return resolveAuthConfigFromEnv({
    AUTH_SESSION_SECRET: 'test-session-secret-with-at-least-32-bytes-len',
    AUTH_JWT_SECRET: 'test-jwt-secret-with-at-least-32-bytes-length!!',
    AUTH_PROVIDER: 'mock',
    ...overrides,
  });
}

function makeCatalog(): DomainPermissionsCatalog {
  return {
    pages: [
      { id: 'overview', group: 'analytics', label: { zh: '总览', en: 'Overview' } },
      { id: 'orders', group: 'analytics', label: { zh: '订单', en: 'Orders' } },
      { id: 'finance', group: 'analytics', label: { zh: '财务', en: 'Finance' } },
    ],
    departmentOptions: [
      { key: 'dept-root', canonicalId: 'dept-root', label: { zh: '总部', en: 'HQ' }, level: 0 },
      {
        key: 'dept-sales',
        canonicalId: 'dept-sales',
        label: { zh: '销售', en: 'Sales' },
        level: 1,
        parentKey: 'dept-root',
      },
      {
        key: 'dept-fin',
        canonicalId: 'dept-fin',
        label: { zh: '财务', en: 'Finance' },
        level: 1,
        parentKey: 'dept-root',
      },
    ],
    dataSources: [
      {
        key: 'orders_ds',
        label: { zh: '订单数据源', en: 'Orders' },
        targetKinds: ['orders_record'],
        fields: [
          { key: 'dept_id', label: { zh: '部门', en: 'Dept' }, type: 'org_hierarchy' },
          { key: 'owner_id', label: { zh: '负责人', en: 'Owner' }, type: 'user_id' },
          { key: 'region', label: { zh: '区域', en: 'Region' }, type: 'enum' },
          { key: 'amount', label: { zh: '金额', en: 'Amount' }, type: 'number' },
        ],
      },
    ],
  };
}

function makeDomainExtension(
  overrides: Partial<ApiDomainExtension> = {},
): ApiDomainExtension {
  return {
    domainId: 'template-demo',
    slices: [],
    permissionsCatalog: makeCatalog(),
    columnWhitelists: {
      orders_record: {
        dept_id: { col: 'dept_id', duckdbType: 'VARCHAR' },
        owner_id: { col: 'owner_id', duckdbType: 'VARCHAR' },
        region: { col: 'region', duckdbType: 'VARCHAR' },
        amount: { col: 'amount', duckdbType: 'DOUBLE' },
      },
    },
    ...overrides,
  };
}

function makeUserIdentity(overrides: Partial<AuthUserIdentity> = {}): AuthUserIdentity {
  return {
    userId: 'usr-alice',
    displayName: 'Alice',
    email: 'alice@example.com',
    externalProvider: 'mock',
    externalSubjectId: 'usr-alice',
    roles: ['platform_user'],
    departmentId: 'dept-sales',
    ancestorDeptIds: ['dept-root', 'dept-sales'],
    activeSecurityEpoch: 1,
    permVersion: 1,
    ...overrides,
  };
}

function makeSession(
  identity: AuthUserIdentity,
  overrides: Partial<PlatformSession> = {},
): PlatformSession {
  return {
    sessionId: `sess-${identity.userId}`,
    providerId: identity.externalProvider ?? 'mock',
    user: identity,
    createdAtMs: 1_700_000_000_000,
    expiresAtMs: 1_700_003_600_000,
    status: 'active',
    securityEpoch: 1,
    permVersion: 1,
    permHash: 'perm-hash-test',
    ...overrides,
  };
}

function makeOrgDept(
  overrides: Partial<OrgDirectoryDepartmentRecord> & { readonly deptId: string; readonly name: string },
): OrgDirectoryDepartmentRecord {
  return {
    parentDeptId: null,
    ancestorDeptIds: [],
    externalProvider: 'mock',
    isDeleted: false,
    lastEventTs: 1_700_000_000_000,
    lastEventId: `evt-${overrides.deptId}`,
    unresolvedParent: false,
    ...overrides,
  };
}

function makeOrgUser(overrides: Partial<OrgDirectoryUserRecord> = {}): OrgDirectoryUserRecord {
  return {
    userId: 'usr-alice',
    externalProvider: 'mock',
    externalSubjectId: 'usr-alice',
    displayName: 'Alice',
    status: 'active',
    primaryDeptId: 'dept-sales',
    deptIds: ['dept-sales'],
    ancestorDeptIds: ['dept-root', 'dept-sales'],
    roles: ['platform_user'],
    permVersion: 1,
    isSynthetic: false,
    lastEventTs: 1_700_000_000_000,
    lastEventId: `evt-${overrides.userId ?? 'usr-alice'}`,
    attributes: { email: 'alice@example.com' },
    ...overrides,
  };
}

function makePrunedCacheEntry(
  whereHash: string,
  policyRevision: number,
  bytes = new Uint8Array([1, 2, 3]),
): PrunedSliceCacheEntry {
  return {
    bytes,
    rowCount: 1,
    byteSize: bytes.byteLength,
    sha256: 'abc123',
    layer: 'layer2_row',
    allowed: true,
    conditional: false,
    targetKind: 'orders_record',
    compiledWhere: { allowed: true, sql: '1 = 1', params: [] },
    whereHash,
    plan: {
      kind: 'KIND_ALWAYS_ALLOWED',
    },
    policyRevision,
    expiresAtMs: 1_700_000_000_000 + 60_000,
  };
}

function createPermissionsTestHarness(options?: {
  readonly envOverrides?: Record<string, string | undefined>;
  readonly domainOverrides?: Partial<ApiDomainExtension>;
  readonly orgUsers?: readonly OrgDirectoryUserRecord[];
  readonly controlPlaneStore?: InMemoryControlPlaneStore;
  readonly onPolicyMutated?: (nextEpoch: SecurityEpochState) => void | Promise<void>;
  readonly createDefaultPermissionsConfig?: Parameters<
    typeof createPermissionsRuntime
  >[0]['createDefaultPermissionsConfig'];
}) {
  const lakeRoot = makeTempDir('l3-perm-test-');
  let now = 1_700_000_000_000;
  const nowMs = () => now;
  const sink = createMemoryLogSink();
  const logger = createLogger({ service: 'test-perm', sink, level: 'debug' });
  const authConfig = makeBaseAuthConfig(options?.envOverrides);
  const domainExtension = makeDomainExtension(options?.domainOverrides);
  const controlPlaneStore = options?.controlPlaneStore ?? new InMemoryControlPlaneStore({ nowMs });

  const cp = createControlPlaneRuntime({
    domainId: domainExtension.domainId,
    lakeRoot,
    authConfig,
    controlPlaneOptions: { store: controlPlaneStore },
    nowMs,
    logger,
  });

  const provider = createMockIdentityProvider();
  const sessionStore = new InMemorySessionStore();
  const orgDirectory = createOrgDirectoryRuntime({
    lakeRoot,
    authConfig,
    controlPlaneStore: cp.controlPlaneStore,
    provider,
    activeProviderId: authConfig.providerId,
    sessionStore,
    permissionsCatalog: domainExtension.permissionsCatalog,
    nowMs,
    logger,
    syncCoordinator: cp.syncCoordinator,
  });

  orgDirectory.orgStore.upsertDepartment(
    makeOrgDept({
      deptId: 'dept-root',
      name: 'HQ',
      parentDeptId: null,
      ancestorDeptIds: [],
    }),
  );
  orgDirectory.orgStore.upsertDepartment(
    makeOrgDept({
      deptId: 'dept-sales',
      name: 'Sales',
      parentDeptId: 'dept-root',
      ancestorDeptIds: ['dept-root'],
    }),
  );
  orgDirectory.orgStore.upsertDepartment(
    makeOrgDept({
      deptId: 'dept-fin',
      name: 'Finance',
      parentDeptId: 'dept-root',
      ancestorDeptIds: ['dept-root'],
    }),
  );

  for (const user of options?.orgUsers ?? [makeOrgUser()]) {
    orgDirectory.orgStore.upsertUser(user);
  }

  const mutatedEpochs: SecurityEpochState[] = [];
  const permissions = createPermissionsRuntime({
    domainExtension,
    authConfig,
    controlPlaneStore: cp.controlPlaneStore,
    auditLogger: cp.auditLogger,
    orgDirectory,
    provider,
    activeProviderId: authConfig.providerId,
    nowMs,
    syncCoordinator: cp.syncCoordinator,
    createDefaultPermissionsConfig: options?.createDefaultPermissionsConfig,
    onPolicyMutated: async (nextEpoch) => {
      mutatedEpochs.push(nextEpoch);
      sessionStore.setPolicyRevision?.(nextEpoch.policyRevision);
      while (sessionStore.currentSecurityEpoch < nextEpoch.globalEpoch) {
        sessionStore.bumpSecurityEpoch();
      }
      await options?.onPolicyMutated?.(nextEpoch);
    },
  });

  const dcdn = createDcdnRuntime({
    domainExtension,
    authConfig,
    nowMs,
    getPermissionsCatalog: permissions.getPermissionsCatalog,
    isV3PdpWithoutDeclarativePolicy: permissions.isV3PdpWithoutDeclarativePolicy,
    syncCoordinator: cp.syncCoordinator,
  });

  return {
    lakeRoot,
    authConfig,
    domainExtension,
    cp,
    orgDirectory,
    sessionStore,
    permissions,
    dcdn,
    mutatedEpochs,
    advanceNow: (deltaMs: number) => {
      now += deltaMs;
    },
    cleanup: () => rmSync(lakeRoot, { recursive: true, force: true }),
  };
}

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return [...out].sort();
}

function extractRelativeImportSpecifiers(filePath: string): Array<{
  readonly specifier: string;
  readonly isTypeOnly: boolean;
}> {
  const sourceText = readFileSync(filePath, 'utf8');
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.ES2022,
    true,
    ts.ScriptKind.TS,
  );
  const imports: Array<{ readonly specifier: string; readonly isTypeOnly: boolean }> = [];

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const isTypeOnly = Boolean(
        clause?.isTypeOnly ||
          (clause?.namedBindings &&
            ts.isNamedImports(clause.namedBindings) &&
            clause.namedBindings.elements.length > 0 &&
            clause.namedBindings.elements.every((el) => el.isTypeOnly)),
      );
      imports.push({ specifier: node.moduleSpecifier.text, isTypeOnly });
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      imports.push({ specifier: node.moduleSpecifier.text, isTypeOnly: Boolean(node.isTypeOnly) });
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0]!)
    ) {
      imports.push({ specifier: node.arguments[0]!.text, isTypeOnly: false });
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return imports;
}

describe('L3 permissions runtime module: static AST acyclic DAG & layer invariants', () => {
  test('enforces 0 circular imports, pure-type permissions/types.ts, and strict L0-L2 -> L3 layering', () => {
    const permFiles = collectTsFiles(PERMISSIONS_DIR);
    const permRelFiles = permFiles.map((f) => relative(RUNTIME_DIR, f).split('\\').join('/'));

    assert.deepEqual(permRelFiles, [
      'permissions/admin-guardrails.ts',
      'permissions/index.ts',
      'permissions/policy-service.ts',
      'permissions/types.ts',
    ]);

    // Verify permissions/types.ts contains zero executable runtime statements.
    const typesPath = join(PERMISSIONS_DIR, 'types.ts');
    const typesSource = ts.createSourceFile(
      typesPath,
      readFileSync(typesPath, 'utf8'),
      ts.ScriptTarget.ES2022,
      true,
      ts.ScriptKind.TS,
    );
    for (const stmt of typesSource.statements) {
      const isAllowedTypeOnlyStmt =
        ts.isInterfaceDeclaration(stmt) ||
        ts.isTypeAliasDeclaration(stmt) ||
        (ts.isImportDeclaration(stmt) && Boolean(stmt.importClause?.isTypeOnly));
      assert.equal(
        isAllowedTypeOnlyStmt,
        true,
        'permissions/types.ts must remain pure type declarations without runtime statements',
      );
    }

    const layerByFile: Readonly<Record<string, number>> = {
      'types.ts': 0,
      'observability.ts': 0,
      'control-plane.ts': 1,
      'storage.ts': 1,
      'org-directory.ts': 2,
      'dcdn.ts': 2,
      'permissions/types.ts': 30,
      'permissions/admin-guardrails.ts': 31,
      'permissions/policy-service.ts': 31,
      'permissions/index.ts': 32,
    };

    const allCheckedFiles = [
      ...['types.ts', 'observability.ts', 'control-plane.ts', 'storage.ts', 'org-directory.ts', 'dcdn.ts'].map(
        (f) => join(RUNTIME_DIR, f),
      ),
      ...permFiles,
    ];

    const adjacency = new Map<string, string[]>();
    for (const file of allCheckedFiles) {
      const rel = relative(RUNTIME_DIR, file).split('\\').join('/');
      const edges: string[] = [];
      for (const imp of extractRelativeImportSpecifiers(file)) {
        if (!imp.specifier.startsWith('.')) {
          continue;
        }
        const resolvedTarget = resolve(dirname(file), imp.specifier);
        assert.notEqual(
          resolvedTarget,
          resolve(RUNTIME_DIR, '../runtime.ts'),
          `${rel} must never import ../runtime.ts`,
        );

        const rawRelTarget = relative(RUNTIME_DIR, resolvedTarget);
        if (!rawRelTarget.startsWith('..') && !isAbsolute(rawRelTarget)) {
          const targetRel = rawRelTarget.split('\\').join('/');
          assert.notEqual(rel, targetRel, `${rel} must not self-import`);
          assert.equal(
            targetRel.startsWith('auth/') ||
              targetRel === 'mcp.ts' ||
              targetRel === 'notifications.ts',
            false,
            `${rel} must never import upward into L4/L5 (${targetRel})`,
          );
          const srcLayer = layerByFile[rel];
          const dstLayer = layerByFile[targetRel];
          assert.notEqual(srcLayer, undefined, `Unknown source layer for ${rel}`);
          assert.notEqual(dstLayer, undefined, `Unknown target layer for ${targetRel}`);
          if (targetRel === 'types.ts' || targetRel === 'permissions/types.ts') {
            assert.equal(imp.isTypeOnly, true, `${rel} must import ${targetRel} as type-only`);
          } else {
            assert.equal(
              dstLayer! < srcLayer!,
              true,
              `Layer violation: ${rel} (${srcLayer}) -> ${targetRel} (${dstLayer})`,
            );
          }
          edges.push(targetRel);
        }
      }
      adjacency.set(rel, edges);
    }

    // 3-color DFS cycle detection (0 = unvisited, 1 = visiting, 2 = visited).
    const color = new Map<string, 0 | 1 | 2>();
    const detectedCycles: string[][] = [];
    const stack: string[] = [];

    const dfs = (node: string): void => {
      color.set(node, 1);
      stack.push(node);
      for (const next of adjacency.get(node) ?? []) {
        const nextColor = color.get(next) ?? 0;
        if (nextColor === 1) {
          const cycleStart = stack.indexOf(next);
          detectedCycles.push([...stack.slice(cycleStart), next]);
        } else if (nextColor === 0) {
          dfs(next);
        }
      }
      stack.pop();
      color.set(node, 2);
    };

    for (const node of adjacency.keys()) {
      if ((color.get(node) ?? 0) === 0) {
        dfs(node);
      }
    }

    assert.deepEqual(detectedCycles, []);
  });
});

describe('L3 permissions runtime module: fail-closed V3 evaluation & principal building', () => {
  test('denies member with zero grants fail-closed, marks V3 PDP missing declarative policy, and elevates active admin', async () => {
    const h = createPermissionsTestHarness({
      envOverrides: {
        PLATFORM_ADMIN_EMAILS: 'superadmin@example.com',
      },
      orgUsers: [
        makeOrgUser({
          userId: 'usr-member',
          externalSubjectId: 'usr-member',
          displayName: 'Member User',
          roles: ['platform_user'],
          attributes: { email: 'member@example.com' },
        }),
        makeOrgUser({
          userId: 'usr-super',
          externalSubjectId: 'usr-super',
          displayName: 'Super Admin',
          roles: ['platform_user'],
          attributes: { email: 'superadmin@example.com' },
        }),
        makeOrgUser({
          userId: 'usr-inactive',
          externalSubjectId: 'usr-inactive',
          displayName: 'Inactive User',
          status: 'inactive',
          roles: ['platform_admin'],
          attributes: { email: 'inactive@example.com' },
        }),
      ],
    });
    try {
      assert.equal(h.permissions.pdpActive, true);
      assert.equal(h.permissions.isV3PdpWithoutDeclarativePolicy('orders_record'), true);

      // Member with zero grants -> fail-closed: empty allowed_menus, denied orders_ds, __hasV3Rules = true
      const memberSession = makeSession(
        makeUserIdentity({
          userId: 'usr-member',
          externalSubjectId: 'usr-member',
          email: 'member@example.com',
          roles: ['platform_user'],
        }),
      );
      const memberBuilt = await h.permissions.buildEffectivePrincipal(memberSession);
      assert.equal(memberBuilt.allowed, true);
      assert.deepEqual(memberBuilt.principal.attr.allowed_menus, []);
      assert.equal(memberBuilt.principal.attr.custom?.['__hasV3Rules'], true);
      const memberDsPerms = memberBuilt.principal.attr.custom?.dataSourcePermissions as Record<
        string,
        { allowed: boolean; mode: string }
      >;
      assert.equal(memberDsPerms.orders_ds?.allowed, false);
      assert.equal(memberDsPerms.orders_ds?.mode, 'denied');

      // Fail-closed PDP check for denied member
      const checkResp = await h.permissions.pdp.checkResources({
        principal: memberBuilt.principal,
        resource: { kind: 'orders_record', id: 'orders_record' },
        actions: ['view_detail'],
      });
      assert.equal(checkResp.actions.view_detail, 'EFFECT_DENY');

      // Env-configured superadmin -> elevated to platform_admin with wildcard access
      const superSession = makeSession(
        makeUserIdentity({
          userId: 'usr-super',
          externalSubjectId: 'usr-super',
          email: 'superadmin@example.com',
          roles: ['platform_user'],
        }),
      );
      const superBuilt = await h.permissions.buildEffectivePrincipal(superSession);
      assert.equal(superBuilt.allowed, true);
      assert.deepEqual(superBuilt.principal.roles, ['platform_admin']);
      assert.deepEqual(superBuilt.principal.attr.allowed_menus, ['*']);
      assert.deepEqual(superBuilt.principal.attr.allowed_dept_ids, ['*']);
      assert.equal(superBuilt.principal.attr.allow_detail_drilldown, true);

      // Inactive org user -> fail-closed rejection (even if session claimed platform_admin)
      const inactiveSession = makeSession(
        makeUserIdentity({
          userId: 'usr-inactive',
          externalSubjectId: 'usr-inactive',
          email: 'inactive@example.com',
          roles: ['platform_admin'],
        }),
      );
      const inactiveBuilt = await h.permissions.buildEffectivePrincipal(inactiveSession);
      assert.equal(inactiveBuilt.allowed, false);
      assert.equal(inactiveBuilt.reason, 'user_inactive');
      assert.equal(await h.permissions.resolveMcpEffectivePermissions(inactiveSession), null);

      // Guest session -> NEVER elevated to admin
      const guestIdentity = makeUserIdentity({
        userId: GUEST_USER_ID,
        externalSubjectId: GUEST_USER_ID,
        email: 'superadmin@example.com',
        roles: ['platform_admin'],
        isGuest: true,
      });
      const guestResolved = await h.permissions.resolveIdentityWithRbacAdmin(guestIdentity);
      assert.equal(guestResolved.isAdmin, false);
      assert.equal(guestResolved.isEnvAdmin, false);
      assert.equal(guestResolved.isAssignedAdmin, false);
    } finally {
      h.cleanup();
    }
  });

  test('resolves MCP effective permissions and attribution simulator accurately', async () => {
    const h = createPermissionsTestHarness();
    try {
      const adminIdentity = makeUserIdentity({
        userId: 'usr-admin',
        roles: ['platform_admin'],
        email: 'admin@example.com',
      });
      const adminSession = makeSession(adminIdentity);
      const { config: baseConfig } = await h.permissions.loadEffectivePermissionsConfig();

      const nowIso = new Date(1_700_000_000_000).toISOString();
      const nextConfig: PermissionsPolicyConfig = {
        ...baseConfig,
        rules: [
          {
            id: 'rule-sales-overview',
            name: 'Sales Overview Access',
            enabled: true,
            scope: {
              combinator: 'and',
              conditions: [{ dimension: 'org_unit', operator: 'in', values: ['dept-sales'] }],
            },
            pageConfigs: {
              overview: {},
            },
            dataSourcePolicies: {
              orders_ds: {
                enabled: true,
                recordScope: { kind: 'all' },
                fieldPermissions: { mode: 'all' },
                actions: ['read'],
              },
            },
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        ],
      };

      await h.permissions.savePermissionsConfigMutation({
        nextConfig,
        authed: { session: adminSession },
        eventAction: 'permissions_rules_update',
        detail: { ruleCount: 1 },
      });

      const aliceIdentity = makeUserIdentity();
      const aliceSession = makeSession(aliceIdentity);
      const mcpPerms = await h.permissions.resolveMcpEffectivePermissions(aliceSession);
      assert.ok(mcpPerms);
      assert.equal(mcpPerms.isAdmin, false);
      assert.deepEqual(mcpPerms.allowedPages, ['overview']);
      assert.equal(mcpPerms.dataSources.orders_ds?.allowed, true);

      const sim = await h.permissions.simulateEffectivePermissions({
        identity: aliceIdentity,
      });
      assert.equal(sim.isAdmin, false);
      assert.deepEqual(sim.allowedPages, ['overview']);
      assert.ok((sim.matchedRules ?? []).some((r) => r.ruleId === 'rule-sales-overview'));
    } finally {
      h.cleanup();
    }
  });
});

describe('L3 permissions runtime module: allowlist enforcement & admin guardrails', () => {
  test('enforces login allowlist for members while bypassing for configured and assigned admins', async () => {
    const h = createPermissionsTestHarness({
      envOverrides: {
        PLATFORM_ADMIN_EMAILS: 'env-admin@example.com',
      },
      orgUsers: [
        makeOrgUser({
          userId: 'usr-listed',
          externalSubjectId: 'usr-listed',
          attributes: { email: 'listed@example.com' },
        }),
        makeOrgUser({
          userId: 'usr-denied',
          externalSubjectId: 'usr-denied',
          primaryDeptId: 'dept-fin',
          deptIds: ['dept-fin'],
          ancestorDeptIds: ['dept-root', 'dept-fin'],
          attributes: { email: 'denied@example.com' },
        }),
        makeOrgUser({
          userId: 'usr-assigned-admin',
          externalSubjectId: 'usr-assigned-admin',
          primaryDeptId: 'dept-fin',
          deptIds: ['dept-fin'],
          ancestorDeptIds: ['dept-root', 'dept-fin'],
          attributes: { email: 'assigned-admin@example.com' },
        }),
        makeOrgUser({
          userId: 'usr-env-admin',
          externalSubjectId: 'usr-env-admin',
          primaryDeptId: 'dept-fin',
          deptIds: ['dept-fin'],
          ancestorDeptIds: ['dept-root', 'dept-fin'],
          attributes: { email: 'env-admin@example.com' },
        }),
      ],
    });
    try {
      const defaultConfig = h.permissions.createRuntimeDefaultPermissionsConfig(
        h.permissions.getPermissionsCatalog(),
      );
      // AUTH_PROVIDER=mock default allowlist keeps non-admin synthetic personas testable
      assert.ok((defaultConfig.loginAllowlist.allowedUserIds ?? []).length > 0);

      const strictConfig: PermissionsPolicyConfig = {
        ...defaultConfig,
        loginAllowlist: {
          mode: 'allowlist',
          allowedUserIds: ['usr-listed'],
          allowedEmails: [],
          allowedDeptIds: [],
        },
        userRoleAssignments: {
          'usr-assigned-admin': [PLATFORM_ADMIN_ROLE_ID],
        },
      };

      assert.equal(
        h.permissions.checkLoginAllowedForUser(
          makeUserIdentity({
            userId: 'usr-listed',
            externalSubjectId: 'usr-listed',
            email: 'listed@example.com',
          }),
          strictConfig,
        ),
        true,
      );
      assert.equal(
        h.permissions.checkLoginAllowedForUser(
          makeUserIdentity({
            userId: 'usr-denied',
            externalSubjectId: 'usr-denied',
            email: 'denied@example.com',
            departmentId: 'dept-fin',
            ancestorDeptIds: ['dept-root', 'dept-fin'],
          }),
          strictConfig,
        ),
        false,
      );
      // Assigned platform_admin bypasses allowlist lockout
      assert.equal(
        h.permissions.checkLoginAllowedForUser(
          makeUserIdentity({
            userId: 'usr-assigned-admin',
            externalSubjectId: 'usr-assigned-admin',
            email: 'assigned-admin@example.com',
            departmentId: 'dept-fin',
            ancestorDeptIds: ['dept-root', 'dept-fin'],
          }),
          strictConfig,
        ),
        true,
      );
      // Env-configured admin bypasses allowlist lockout
      assert.equal(
        h.permissions.checkLoginAllowedForUser(
          makeUserIdentity({
            userId: 'usr-env-admin',
            externalSubjectId: 'usr-env-admin',
            email: 'env-admin@example.com',
            departmentId: 'dept-fin',
            ancestorDeptIds: ['dept-root', 'dept-fin'],
          }),
          strictConfig,
        ),
        true,
      );
      // Null config allows login
      assert.equal(
        h.permissions.checkLoginAllowedForUser(
          makeUserIdentity({ userId: 'usr-denied', email: 'denied@example.com' }),
          null,
        ),
        true,
      );

      // Pinned protected admin allowlist check
      const protectedAdmins = h.permissions.collectProtectedAdmins();
      const isProtected = h.permissions.buildProtectedSuperAdminPredicate(protectedAdmins);
      assert.equal(
        isAllowlistEntryPinnedToProtectedAdmin({
          entryType: 'email',
          entryValue: 'env-admin@example.com',
          protectedAdmins,
          isProtectedSuperAdmin: isProtected,
          actorUserId: 'usr-assigned-admin',
          actorEmail: 'assigned-admin@example.com',
        }),
        true,
      );
      assert.equal(
        isAllowlistEntryPinnedToProtectedAdmin({
          entryType: 'user_id',
          entryValue: 'usr-denied',
          protectedAdmins,
          isProtectedSuperAdmin: isProtected,
          actorUserId: 'usr-assigned-admin',
          actorEmail: 'assigned-admin@example.com',
        }),
        false,
      );
    } finally {
      h.cleanup();
    }
  });

  test('enforces self-demotion prevention, last-admin lockout protection, and protected superadmin stripping', async () => {
    const h = createPermissionsTestHarness({
      envOverrides: {
        PLATFORM_ADMIN_EMAILS: 'env-super@example.com',
      },
      orgUsers: [
        makeOrgUser({
          userId: 'usr-admin-a',
          externalSubjectId: 'usr-admin-a',
          displayName: 'Admin A',
          roles: ['platform_user'],
          attributes: { email: 'admin-a@example.com' },
        }),
        makeOrgUser({
          userId: 'usr-admin-b',
          externalSubjectId: 'usr-admin-b',
          displayName: 'Admin B',
          roles: ['platform_user'],
          attributes: { email: 'admin-b@example.com' },
        }),
        makeOrgUser({
          userId: 'usr-inactive-admin',
          externalSubjectId: 'usr-inactive-admin',
          displayName: 'Inactive Admin',
          status: 'inactive',
          roles: ['platform_admin'],
          attributes: { email: 'inactive-admin@example.com' },
        }),
        makeOrgUser({
          userId: 'usr-env-super',
          externalSubjectId: 'usr-env-super',
          displayName: 'Env Super',
          roles: ['platform_user'],
          attributes: { email: 'env-super@example.com' },
        }),
      ],
    });
    try {
      const actorA = makeUserIdentity({
        userId: 'usr-admin-a',
        externalSubjectId: 'usr-admin-a',
        email: 'admin-a@example.com',
        roles: ['platform_admin'],
      });

      // 1. Self-demotion blocked for non-protected assigned admin
      const selfDemote = h.permissions.validateAdminRoleAssignmentGuardrails({
        actorIdentity: actorA,
        currentAssignments: {
          'usr-admin-a': [PLATFORM_ADMIN_ROLE_ID],
          'usr-admin-b': [PLATFORM_ADMIN_ROLE_ID],
        },
        nextAssignments: {
          'usr-admin-a': [DEFAULT_FALLBACK_ROLE_ID],
          'usr-admin-b': [PLATFORM_ADMIN_ROLE_ID],
        },
        protectedAdmins: [],
        isProtectedSuperAdmin: () => false,
      });
      assert.equal(selfDemote.ok, false);
      if (!selfDemote.ok) {
        assert.equal(selfDemote.code, 'ADMIN_SELF_DEMOTION_FORBIDDEN');
      }

      // 2. Last-admin lockout blocked when only remaining assigned admins are inactive or phantom
      const protectedSuperActor = makeUserIdentity({
        userId: 'usr-env-super',
        externalSubjectId: 'usr-env-super',
        email: 'env-super@example.com',
        roles: ['platform_admin'],
      });
      const lastAdminLockout = h.permissions.validateAdminRoleAssignmentGuardrails({
        actorIdentity: protectedSuperActor,
        currentAssignments: {
          'usr-admin-a': [PLATFORM_ADMIN_ROLE_ID],
        },
        nextAssignments: {
          'usr-admin-a': [DEFAULT_FALLBACK_ROLE_ID],
          'usr-inactive-admin': [PLATFORM_ADMIN_ROLE_ID],
          'usr-phantom-nonexistent': [PLATFORM_ADMIN_ROLE_ID],
        },
        protectedAdmins: [],
        isProtectedSuperAdmin: (uid) => uid === 'usr-env-super',
      });
      assert.equal(lastAdminLockout.ok, false);
      if (!lastAdminLockout.ok) {
        assert.equal(lastAdminLockout.code, 'LAST_ADMIN_LOCKOUT_FORBIDDEN');
      }

      // 3. Allowed when another active admin remains
      const allowedDemotion = h.permissions.validateAdminRoleAssignmentGuardrails({
        actorIdentity: actorA,
        currentAssignments: {
          'usr-admin-a': [PLATFORM_ADMIN_ROLE_ID],
          'usr-admin-b': [PLATFORM_ADMIN_ROLE_ID],
        },
        nextAssignments: {
          'usr-admin-a': [PLATFORM_ADMIN_ROLE_ID],
          'usr-admin-b': [DEFAULT_FALLBACK_ROLE_ID],
        },
        protectedAdmins: [],
        isProtectedSuperAdmin: () => false,
      });
      assert.equal(allowedDemotion.ok, true);

      // 4. collectProtectedAdmins excludes inactive org admins and includes active env superadmin
      const protectedAdmins = h.permissions.collectProtectedAdmins();
      assert.equal(
        protectedAdmins.some((a) => a.userId === 'usr-inactive-admin'),
        false,
      );
      assert.equal(
        protectedAdmins.some((a) => a.userId === 'usr-env-super'),
        true,
      );

      // 5. stripProtectedSuperAdminRoleAssignments removes protected admin keys & reserved roles
      const { config: baseConfig } = await h.permissions.loadEffectivePermissionsConfig();
      const stripped = h.permissions.stripProtectedSuperAdminRoleAssignments(
        {
          ...baseConfig,
          roles: [
            BUILTIN_DEFAULT_ROLE,
            BUILTIN_ADMIN_ROLE,
            {
              id: 'super_admin',
              name: 'Super Admin',
              createdAt: new Date(0).toISOString(),
              updatedAt: new Date(0).toISOString(),
            },
          ],
          userRoleAssignments: {
            'usr-env-super': [PLATFORM_ADMIN_ROLE_ID],
            'usr-admin-a': [PLATFORM_ADMIN_ROLE_ID, 'super_admin'],
          },
        },
        protectedAdmins,
      );
      assert.equal(stripped.userRoleAssignments?.['usr-env-super'], undefined);
      assert.deepEqual(stripped.userRoleAssignments?.['usr-admin-a'], [PLATFORM_ADMIN_ROLE_ID]);
      assert.equal(
        stripped.roles?.some((r) => r.id === 'super_admin'),
        false,
      );

      // 6. resolveIdentityWithRbacAdmin discovers DB-assigned platform_admin via controlPlaneStore
      await h.cp.controlPlaneStore.setUserRoleAssignment({
        domainId: h.domainExtension.domainId,
        userId: 'usr-admin-a',
        roleIds: [PLATFORM_ADMIN_ROLE_ID],
        actorUserId: 'usr-env-super',
      });
      const resolvedA = await h.permissions.resolveIdentityWithRbacAdmin(
        makeUserIdentity({
          userId: 'usr-admin-a',
          externalSubjectId: 'usr-admin-a',
          email: 'admin-a@example.com',
          roles: ['platform_user'],
        }),
      );
      assert.equal(resolvedA.isAssignedAdmin, true);
      assert.equal(resolvedA.isAdmin, true);
      assert.deepEqual(resolvedA.identity.roles, ['platform_admin']);
    } finally {
      h.cleanup();
    }
  });
});

describe('L3 permissions runtime module: onPolicyMutated propagation, hot-reload & security epoch bump', () => {
  test('savePermissionsConfigMutation invalidates L2 DCDN cache, invokes onPolicyMutated, and writes audit log', async () => {
    const h = createPermissionsTestHarness();
    try {
      const compiledWhere = { allowed: true, sql: '1 = 1', params: [] } as const;
      const whereHash = h.dcdn.computeEffectiveSliceWhereHash(compiledWhere);
      const initialEpoch = await h.cp.controlPlaneStore.getSecurityEpoch();

      h.dcdn.setPrunedSliceCache(
        'slice:orders',
        makePrunedCacheEntry(whereHash, initialEpoch.policyRevision),
      );
      assert.equal(h.dcdn.getPrunedSliceCacheSize(), 1);

      const adminSession = makeSession(
        makeUserIdentity({ userId: 'usr-admin', roles: ['platform_admin'] }),
      );
      const { config } = await h.permissions.loadEffectivePermissionsConfig();
      const saved = await h.permissions.savePermissionsConfigMutation({
        nextConfig: { ...config, rules: [] },
        authed: { session: adminSession },
        eventAction: 'permissions_policy_update',
        detail: { testFlag: true },
      });

      assert.ok(saved.epochState.policyRevision > initialEpoch.policyRevision);
      assert.equal(h.dcdn.getPrunedSliceCacheSize(), 0);
      assert.equal(h.mutatedEpochs.length, 1);
      assert.equal(h.mutatedEpochs[0]?.policyRevision, saved.epochState.policyRevision);
      assert.equal(h.sessionStore.policyRevision, saved.epochState.policyRevision);

      const logs = await h.cp.controlPlaneStore.listAuditLogs({ limit: 10 });
      assert.ok(
        logs.some(
          (entry) =>
            entry.eventAction === 'permissions_policy_update' &&
            entry.actorUserId === 'usr-admin' &&
            entry.resourceKind === 'permissions_policy',
        ),
      );
    } finally {
      h.cleanup();
    }
  });

  test('propagates declarative policy upsert, rejects invalid policy fail-closed, and hot-reloads on secondary replica', async () => {
    const sharedStore = new InMemoryControlPlaneStore();
    const primary = createPermissionsTestHarness({ controlPlaneStore: sharedStore });
    const secondary = createPermissionsTestHarness({ controlPlaneStore: sharedStore });

    try {
      await primary.cp.ensureHydrated();
      await secondary.cp.ensureHydrated();

      // Invalid policy rejected fail-closed before mutation
      await assert.rejects(
        () =>
          primary.permissions.upsertDeclarativePolicies({
            policies: [
              {
                id: '',
                kind: 'resource',
                resource: '',
                version: '',
                layer: 'layer2_row',
                rules: [],
              } as unknown as DeclarativeCerbosPolicy,
            ],
            actorUserId: 'usr-admin',
          }),
        InvalidPolicyDefinitionError,
      );

      const customPolicy: DeclarativeCerbosPolicy = {
        id: 'policy.orders.v1',
        kind: 'resource',
        resource: 'orders_record',
        version: 'default',
        layer: 'layer2_row',
        rules: [
          {
            actions: ['view_detail'],
            effect: 'EFFECT_ALLOW',
            roles: ['platform_admin'],
          },
        ],
      };

      const upserted = await primary.permissions.upsertDeclarativePolicies({
        policies: [customPolicy],
        actorUserId: 'usr-admin',
        permHash: 'admin-hash',
      });
      assert.equal(upserted.policies.length, 1);
      assert.equal(primary.mutatedEpochs.length, 1);
      assert.equal(primary.mutatedEpochs[0]?.policyRevision, upserted.epochState.policyRevision);
      assert.equal(primary.permissions.isV3PdpWithoutDeclarativePolicy('orders_record'), false);

      // Seed secondary replica's L2 cache before hot-reload
      const compiledWhere = { allowed: true, sql: '1 = 1', params: [] } as const;
      const whereHash = secondary.dcdn.computeEffectiveSliceWhereHash(compiledWhere);
      secondary.dcdn.setPrunedSliceCache(
        'slice:orders',
        makePrunedCacheEntry(whereHash, 1, new Uint8Array([9, 8, 7])),
      );
      assert.equal(secondary.dcdn.getPrunedSliceCacheSize(), 1);
      assert.equal(secondary.permissions.isV3PdpWithoutDeclarativePolicy('orders_record'), true);

      // Secondary replica syncs epoch -> automatically hot-reloads declarative policies & clears L2 cache
      const syncedEpoch = await secondary.cp.syncControlPlaneEpoch();
      assert.equal(syncedEpoch.policyRevision, upserted.epochState.policyRevision);
      assert.equal(
        secondary.permissions.getHydratedPolicyRevision(),
        upserted.epochState.policyRevision,
      );
      assert.equal(secondary.dcdn.getPrunedSliceCacheSize(), 0);
      assert.equal(secondary.permissions.isV3PdpWithoutDeclarativePolicy('orders_record'), false);
      if (isInProcessDeclarativePolicyEngine(secondary.permissions.cerbosService)) {
        assert.ok(
          secondary.permissions.cerbosService
            .listPolicies()
            .some((p) => p.id === 'policy.orders.v1'),
        );
      }
    } finally {
      primary.cleanup();
      secondary.cleanup();
    }
  });

  test('bumpSecurityEpoch increments globalEpoch, clears L2 cache, and triggers onPolicyMutated', async () => {
    const h = createPermissionsTestHarness();
    try {
      const before = await h.cp.controlPlaneStore.getSecurityEpoch();
      const compiledWhere = { allowed: true, sql: '1 = 1', params: [] } as const;
      const whereHash = h.dcdn.computeEffectiveSliceWhereHash(compiledWhere);
      h.dcdn.setPrunedSliceCache(
        'slice:orders',
        makePrunedCacheEntry(whereHash, before.policyRevision, new Uint8Array([4, 5, 6])),
      );
      assert.equal(h.dcdn.getPrunedSliceCacheSize(), 1);

      const bumped = await h.permissions.bumpSecurityEpoch({
        actorUserId: 'usr-admin',
        reason: 'incident_rotation',
      });

      assert.equal(bumped.previousEpoch, before.globalEpoch);
      assert.equal(bumped.globalEpoch, before.globalEpoch + 1);
      assert.equal(h.dcdn.getPrunedSliceCacheSize(), 0);
      assert.equal(h.mutatedEpochs.length, 1);
      assert.equal(h.mutatedEpochs[0]?.globalEpoch, bumped.globalEpoch);
      assert.equal(h.sessionStore.currentSecurityEpoch, bumped.globalEpoch);
    } finally {
      h.cleanup();
    }
  });

  test('P1-1 & P1-2: interleaved multi-replica upserts never drop peer policies and concurrent reloads never regress revision', async () => {
    const sharedStore = new InMemoryControlPlaneStore();
    const replicaA = createPermissionsTestHarness({ controlPlaneStore: sharedStore });
    const replicaB = createPermissionsTestHarness({ controlPlaneStore: sharedStore });

    try {
      await replicaA.cp.ensureHydrated();
      await replicaB.cp.ensureHydrated();

      // Replica B commits a restrictive policy first (advances policyRevision on shared store).
      const denyPolicyFromB: DeclarativeCerbosPolicy = {
        id: 'policy.orders.restrictive',
        kind: 'resource',
        resource: 'orders_record',
        version: 'default',
        layer: 'layer2_row',
        rules: [
          {
            actions: ['view_detail'],
            effect: 'EFFECT_DENY',
            roles: ['platform_user'],
          },
        ],
      };
      await replicaB.permissions.upsertDeclarativePolicies({
        policies: [denyPolicyFromB],
        actorUserId: 'usr-admin-b',
      });

      // Replica A has NOT synced yet; it upserts an unrelated policy on another resource.
      const otherPolicyFromA: DeclarativeCerbosPolicy = {
        id: 'policy.finance.allow_admin',
        kind: 'resource',
        resource: 'finance_record',
        version: 'default',
        layer: 'layer2_row',
        rules: [
          {
            actions: ['view_detail'],
            effect: 'EFFECT_ALLOW',
            roles: ['platform_admin'],
          },
        ],
      };
      const [upsertedA] = await Promise.all([
        replicaA.permissions.upsertDeclarativePolicies({
          policies: [otherPolicyFromA],
          actorUserId: 'usr-admin-a',
        }),
        replicaA.permissions.reloadDeclarativePoliciesFromControlPlane(),
      ]);

      // Replica A MUST contain BOTH Replica B's restrictive policy AND its own policy,
      // and hydratedPolicyRevision must never regress below upsertedA.epochState.policyRevision.
      assert.ok(
        replicaA.permissions.getHydratedPolicyRevision() >= upsertedA.epochState.policyRevision,
      );
      if (isInProcessDeclarativePolicyEngine(replicaA.permissions.cerbosService)) {
        const ids = replicaA.permissions.cerbosService.listPolicies().map((p) => p.id);
        assert.ok(ids.includes('policy.orders.restrictive'), 'must not drop peer replica policy');
        assert.ok(ids.includes('policy.finance.allow_admin'), 'must retain local upserted policy');
      }
      assert.equal(replicaA.permissions.isV3PdpWithoutDeclarativePolicy('orders_record'), false);
      assert.equal(replicaA.permissions.isV3PdpWithoutDeclarativePolicy('finance_record'), false);

      // Fresh cold replica boots against sharedStore -> buildEffectivePrincipal auto-hydrates stored policies.
      const replicaC = createPermissionsTestHarness({ controlPlaneStore: sharedStore });
      try {
        assert.equal(replicaC.permissions.isV3PdpWithoutDeclarativePolicy('orders_record'), true);
        const built = await replicaC.permissions.buildEffectivePrincipal(
          makeSession(makeUserIdentity()),
        );
        assert.equal(built.allowed, true);
        assert.equal(replicaC.permissions.isV3PdpWithoutDeclarativePolicy('orders_record'), false);
        assert.equal(
          replicaC.permissions.getHydratedPolicyRevision(),
          upsertedA.epochState.policyRevision,
        );
      } finally {
        replicaC.cleanup();
      }
    } finally {
      replicaA.cleanup();
      replicaB.cleanup();
    }
  });

  test('P1-3 & P2 guardrails: alias-matched inactive user rejected fail-closed, guest/inactive excluded from protected/remaining admins, email/externalIdentity self-demotion blocked', async () => {
    const h = createPermissionsTestHarness({
      orgUsers: [
        makeOrgUser({
          userId: 'feishu:ou_offboarded',
          externalProvider: 'feishu',
          externalSubjectId: 'ou_offboarded',
          status: 'inactive',
          roles: ['platform_admin'],
          attributes: { email: 'offboarded@example.com' },
        }),
        makeOrgUser({
          userId: 'usr-admin-alias',
          externalProvider: 'mock',
          externalSubjectId: 'ext_alias_01',
          externalIdentities: { oidc: 'oidc_sub_99' },
          status: 'active',
          roles: ['platform_user'],
          attributes: { email: 'alias-admin@example.com' },
        }),
      ],
    });
    try {
      // Session uses externalSubjectId alias (not primary userId) of an inactive org record.
      const inactiveAliasSession = makeSession(
        makeUserIdentity({
          userId: 'ou_offboarded',
          externalProvider: 'feishu',
          externalSubjectId: 'ou_offboarded',
          email: 'offboarded@example.com',
          roles: ['platform_admin'],
        }),
      );
      const built = await h.permissions.buildEffectivePrincipal(inactiveAliasSession);
      assert.equal(built.allowed, false);
      assert.equal(built.reason, 'user_inactive');
      assert.equal(built.principal.attr.status, 'inactive');

      // collectProtectedAdmins ignores guest and inactive currentUser
      const protectedWithGuest = h.permissions.collectProtectedAdmins(
        makeUserIdentity({
          userId: GUEST_USER_ID,
          roles: ['platform_admin'],
          isGuest: true,
        }),
      );
      assert.equal(
        protectedWithGuest.some((a) => a.userId === GUEST_USER_ID),
        false,
      );
      const protectedWithInactive = h.permissions.collectProtectedAdmins(
        makeUserIdentity({
          userId: 'feishu:ou_offboarded',
          externalProvider: 'feishu',
          externalSubjectId: 'ou_offboarded',
          roles: ['platform_admin'],
        }),
      );
      assert.equal(
        protectedWithInactive.some((a) => a.userId === 'feishu:ou_offboarded'),
        false,
      );

      // Self-demotion blocked when assignment key is actor's email or secondary externalIdentity
      const actorAlias = makeUserIdentity({
        userId: 'usr-admin-alias',
        externalProvider: 'mock',
        externalSubjectId: 'ext_alias_01',
        externalIdentities: { oidc: 'oidc_sub_99' },
        email: 'alias-admin@example.com',
        roles: ['platform_admin'],
      });
      const selfDemoteByEmail = h.permissions.validateAdminRoleAssignmentGuardrails({
        actorIdentity: actorAlias,
        currentAssignments: { 'alias-admin@example.com': [PLATFORM_ADMIN_ROLE_ID] },
        nextAssignments: { 'alias-admin@example.com': [DEFAULT_FALLBACK_ROLE_ID] },
        protectedAdmins: [],
        isProtectedSuperAdmin: () => false,
      });
      assert.equal(selfDemoteByEmail.ok, false);
      if (!selfDemoteByEmail.ok) {
        assert.equal(selfDemoteByEmail.code, 'ADMIN_SELF_DEMOTION_FORBIDDEN');
      }

      const selfDemoteByExtId = h.permissions.validateAdminRoleAssignmentGuardrails({
        actorIdentity: actorAlias,
        currentAssignments: { 'oidc:oidc_sub_99': [PLATFORM_ADMIN_ROLE_ID] },
        nextAssignments: { 'oidc:oidc_sub_99': [DEFAULT_FALLBACK_ROLE_ID] },
        protectedAdmins: [],
        isProtectedSuperAdmin: () => false,
      });
      assert.equal(selfDemoteByExtId.ok, false);
      if (!selfDemoteByExtId.ok) {
        assert.equal(selfDemoteByExtId.code, 'ADMIN_SELF_DEMOTION_FORBIDDEN');
      }

      // GUEST_USER_ID never counts as a remaining active administrator even with empty directory
      const emptyDirHarness = createPermissionsTestHarness({ orgUsers: [] });
      try {
        const guestOnlyLockout = emptyDirHarness.permissions.validateAdminRoleAssignmentGuardrails({
          actorIdentity: makeUserIdentity({ userId: 'usr-super', roles: ['platform_admin'] }),
          currentAssignments: { 'usr-other': [PLATFORM_ADMIN_ROLE_ID] },
          nextAssignments: { [GUEST_USER_ID]: [PLATFORM_ADMIN_ROLE_ID] },
          protectedAdmins: [],
          isProtectedSuperAdmin: (uid) => uid === 'usr-super',
        });
        assert.equal(guestOnlyLockout.ok, false);
        if (!guestOnlyLockout.ok) {
          assert.equal(guestOnlyLockout.code, 'LAST_ADMIN_LOCKOUT_FORBIDDEN');
        }
      } finally {
        emptyDirHarness.cleanup();
      }
    } finally {
      h.cleanup();
    }
  });
});
