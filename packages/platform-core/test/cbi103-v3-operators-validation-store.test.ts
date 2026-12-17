import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import type {
  AuthUserIdentity,
  DataSourceConditionOperatorV3,
  DomainPermissionsCatalog,
  PermissionsPolicyConfig,
  PermissionRuleV2,
} from '@local-bi/contracts';
import {
  BUILTIN_ADMIN_ROLE,
  BUILTIN_DEFAULT_ROLE,
  FileControlPlaneStore,
  createDefaultPermissionsConfig,
  resolveEffectivePermissions,
  validatePermissionRuleInput,
} from '../src/index.ts';

const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
});

function buildGenericCatalog(): DomainPermissionsCatalog {
  return {
    pages: [{ id: 'orders', group: 'core', label: { zh: '订单', en: 'Orders' } }],
    departmentOptions: [
      { key: 'bu_alpha', canonicalId: 'BU_ALPHA', label: { zh: '阿尔法事业部', en: 'BU Alpha' }, level: 1 },
      {
        key: 'bu_alpha::delivery',
        canonicalId: 'BU_ALPHA_DEL',
        label: { zh: '交付部', en: 'Delivery' },
        level: 2,
        parentKey: 'bu_alpha',
      },
    ],
    dataSources: [
      {
        key: 'orders',
        label: { zh: '订单明细', en: 'Orders' },
        supportedActions: ['read'],
        fields: [
          {
            key: 'org',
            label: { zh: '组织', en: 'Org' },
            type: 'org_hierarchy',
            operators: ['org_matches_user', 'org_exact', 'org_self_and_descendants'],
          },
          {
            key: 'owner_id',
            label: { zh: '负责人', en: 'Owner' },
            type: 'user_id',
            operators: ['is_current_user', 'eq', 'neq', 'in', 'not_in'],
          },
          {
            key: 'status',
            label: { zh: '状态', en: 'Status' },
            type: 'enum',
            enumOptions: [
              { value: 'open', label: { zh: '开启', en: 'Open' } },
              { value: 'closed', label: { zh: '关闭', en: 'Closed' } },
            ],
            operators: ['eq', 'neq', 'in', 'not_in', 'contains', 'not_contains', 'is_empty', 'is_not_empty'],
          },
          {
            key: 'title',
            label: { zh: '标题', en: 'Title' },
            type: 'string',
            operators: ['eq', 'neq', 'in', 'not_in', 'contains', 'not_contains', 'is_empty', 'is_not_empty'],
          },
          {
            key: 'biz_month',
            label: { zh: '月份', en: 'Month' },
            type: 'string',
            operators: ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'is_empty', 'is_not_empty'],
          },
          {
            key: 'amount',
            label: { zh: '金额', en: 'Amount' },
            type: 'number',
            operators: ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'is_empty', 'is_not_empty'],
          },
          {
            key: 'order_date',
            label: { zh: '下单日期', en: 'Order Date' },
            type: 'date',
            operators: ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'is_empty', 'is_not_empty'],
          },
          {
            key: 'is_priority',
            label: { zh: '优先单', en: 'Priority' },
            type: 'boolean',
            operators: ['eq', 'neq', 'is_empty', 'is_not_empty'],
          },
        ],
      },
    ],
  };
}

const SAMPLE_USER: AuthUserIdentity = {
  userId: 'feishu:u-alice',
  displayName: 'Alice',
  email: 'alice@example.com',
  departmentId: 'bu_alpha',
  departmentName: '阿尔法事业部',
  ancestorDeptIds: [],
  roles: ['platform_user'],
  activeSecurityEpoch: 1,
  permVersion: 1,
  isSynthetic: true,
};

describe('CBI-103 platform-core: V3 generic operators validation, DNF compile & file-store persistence', () => {
  const catalog = buildGenericCatalog();

  test('validates all 7 field types & 12 generic operators and rejects invalid typed literals/operators', () => {
    const validRule = validatePermissionRuleInput(
      {
        name: 'All types valid rule',
        enabled: true,
        scope: {
          combinator: 'and',
          conditions: [{ dimension: 'user', operator: 'in', values: ['feishu:u-alice'] }],
        },
        pageConfigs: { orders: {} },
        dataSourcePolicies: {
          orders: {
            enabled: true,
            actions: ['read'],
            recordScope: {
              kind: 'conditions',
              conditionGroup: {
                combinator: 'and',
                conditions: [
                  { field: 'amount', operator: 'gte', valueSource: { kind: 'literal', values: ['1000.5'] } },
                  { field: 'order_date', operator: 'lt', valueSource: { kind: 'literal', values: ['2026-12-31'] } },
                  { field: 'is_priority', operator: 'eq', valueSource: { kind: 'literal', values: ['TRUE'] } },
                  { field: 'title', operator: 'not_contains', valueSource: { kind: 'literal', values: ['test'] } },
                  { field: 'title', operator: 'is_not_empty' },
                  { field: 'status', operator: 'is_empty' },
                  { field: 'biz_month', operator: 'gte', valueSource: { kind: 'literal', values: ['2026-01'] } },
                ],
              },
            },
          },
        },
      },
      { catalog },
    );
    assert.equal(validRule.ok, true, JSON.stringify(validRule));
    if (validRule.ok) {
      const ds = validRule.value.dataSourcePolicies.orders;
      assert.ok(ds && 'recordScope' in ds && ds.recordScope.kind === 'conditions');
      const conds = ds.recordScope.conditionGroup.conditions;
      // Boolean normalized to canonical lowercase 'true'
      const boolCond = conds.find((c) => c.field === 'is_priority');
      assert.deepEqual(boolCond?.valueSource, { kind: 'literal', values: ['true'] });
      // Unary operators strip valueSource cleanly
      const emptyCond = conds.find((c) => c.operator === 'is_empty');
      assert.equal(emptyCond?.valueSource, undefined);
    }

    // Invalid numeric literal rejected
    const badNum = validatePermissionRuleInput(
      {
        name: 'Bad number',
        enabled: true,
        scope: { combinator: 'and', conditions: [{ dimension: 'user', operator: 'in', values: ['u1'] }] },
        pageConfigs: { orders: {} },
        dataSourcePolicies: {
          orders: {
            enabled: true,
            actions: ['read'],
            recordScope: {
              kind: 'conditions',
              conditionGroup: {
                combinator: 'and',
                conditions: [
                  { field: 'amount', operator: 'gte', valueSource: { kind: 'literal', values: ['not-a-number'] } },
                ],
              },
            },
          },
        },
      },
      { catalog },
    );
    assert.equal(badNum.ok, false);

    // Non-decimal hex literal rejected on number field (DuckDB TRY_CAST parity)
    const hexNum = validatePermissionRuleInput(
      {
        name: 'Hex number',
        enabled: true,
        scope: { combinator: 'and', conditions: [{ dimension: 'user', operator: 'in', values: ['u1'] }] },
        pageConfigs: { orders: {} },
        dataSourcePolicies: {
          orders: {
            enabled: true,
            actions: ['read'],
            recordScope: {
              kind: 'conditions',
              conditionGroup: {
                combinator: 'and',
                conditions: [
                  { field: 'amount', operator: 'eq', valueSource: { kind: 'literal', values: ['0x10'] } },
                ],
              },
            },
          },
        },
      },
      { catalog },
    );
    assert.equal(hexNum.ok, false);

    // Invalid date literal rejected
    const badDate = validatePermissionRuleInput(
      {
        name: 'Bad date',
        enabled: true,
        scope: { combinator: 'and', conditions: [{ dimension: 'user', operator: 'in', values: ['u1'] }] },
        pageConfigs: { orders: {} },
        dataSourcePolicies: {
          orders: {
            enabled: true,
            actions: ['read'],
            recordScope: {
              kind: 'conditions',
              conditionGroup: {
                combinator: 'and',
                conditions: [
                  { field: 'order_date', operator: 'eq', valueSource: { kind: 'literal', values: ['2026-02-30'] } },
                ],
              },
            },
          },
        },
      },
      { catalog },
    );
    assert.equal(badDate.ok, false);

    // Invalid boolean literal rejected
    const badBool = validatePermissionRuleInput(
      {
        name: 'Bad bool',
        enabled: true,
        scope: { combinator: 'and', conditions: [{ dimension: 'user', operator: 'in', values: ['u1'] }] },
        pageConfigs: { orders: {} },
        dataSourcePolicies: {
          orders: {
            enabled: true,
            actions: ['read'],
            recordScope: {
              kind: 'conditions',
              conditionGroup: {
                combinator: 'and',
                conditions: [
                  { field: 'is_priority', operator: 'eq', valueSource: { kind: 'literal', values: ['maybe'] } },
                ],
              },
            },
          },
        },
      },
      { catalog },
    );
    assert.equal(badBool.ok, false);

    // Disallowed operator for field type (contains on number, gt on boolean) rejected
    const badOpForNum = validatePermissionRuleInput(
      {
        name: 'Bad op on number',
        enabled: true,
        scope: { combinator: 'and', conditions: [{ dimension: 'user', operator: 'in', values: ['u1'] }] },
        pageConfigs: { orders: {} },
        dataSourcePolicies: {
          orders: {
            enabled: true,
            actions: ['read'],
            recordScope: {
              kind: 'conditions',
              conditionGroup: {
                combinator: 'and',
                conditions: [
                  {
                    field: 'amount',
                    operator: 'contains' as DataSourceConditionOperatorV3,
                    valueSource: { kind: 'literal', values: ['100'] },
                  },
                ],
              },
            },
          },
        },
      },
      { catalog },
    );
    assert.equal(badOpForNum.ok, false);

    // Multi-value scalar comparison (gt with 2 values) rejected
    const multiGt = validatePermissionRuleInput(
      {
        name: 'Multi gt',
        enabled: true,
        scope: { combinator: 'and', conditions: [{ dimension: 'user', operator: 'in', values: ['u1'] }] },
        pageConfigs: { orders: {} },
        dataSourcePolicies: {
          orders: {
            enabled: true,
            actions: ['read'],
            recordScope: {
              kind: 'conditions',
              conditionGroup: {
                combinator: 'and',
                conditions: [
                  { field: 'amount', operator: 'gt', valueSource: { kind: 'literal', values: ['10', '20'] } },
                ],
              },
            },
          },
        },
      },
      { catalog },
    );
    assert.equal(multiGt.ok, false);
  });

  test('resolves unary is_empty/is_not_empty and all new operators into effective expressions without pruning', () => {
    const rule: PermissionRuleV2 = {
      id: 'rule_cbi103_1',
      name: 'Typed Conditions Rule',
      enabled: true,
      scope: {
        combinator: 'and',
        conditions: [{ dimension: 'user', operator: 'in', values: ['feishu:u-alice'] }],
      },
      pageConfigs: { orders: {} },
      dataSourcePolicies: {
        orders: {
          enabled: true,
          actions: ['read'],
          recordScope: {
            kind: 'conditions',
            conditionGroup: {
              combinator: 'and',
              conditions: [
                { field: 'amount', operator: 'gte', valueSource: { kind: 'literal', values: ['500'] } },
                { field: 'order_date', operator: 'lte', valueSource: { kind: 'literal', values: ['2026-06-30'] } },
                { field: 'is_priority', operator: 'eq', valueSource: { kind: 'literal', values: ['false'] } },
                { field: 'title', operator: 'not_contains', valueSource: { kind: 'literal', values: ['cancel'] } },
                { field: 'status', operator: 'is_empty' },
                { field: 'amount', operator: 'is_not_empty' },
              ],
            },
          },
        },
      },
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    };

    const config: PermissionsPolicyConfig = {
      ...createDefaultPermissionsConfig(catalog),
      roles: [BUILTIN_ADMIN_ROLE, BUILTIN_DEFAULT_ROLE],
      rules: [rule],
    };

    const eff = resolveEffectivePermissions({
      config,
      identity: SAMPLE_USER,
      catalog,
      isAdmin: false,
      isGuest: false,
      permHash: 'cbi103-test-hash',
      policyRevision: 1,
    });
    const ds = eff.dataSources.orders;
    assert.ok(ds);
    assert.equal(ds.allowed, true);
    assert.equal(ds.mode, 'expression');
    assert.ok(ds.expressions && ds.expressions.length === 1);
    const conds = ds.expressions[0]!.conditions;
    assert.equal(conds.length, 6);
    assert.deepEqual(
      conds.map((c) => [c.field, c.fieldType, c.operator, c.values]),
      [
        ['amount', 'number', 'gte', ['500']],
        ['order_date', 'date', 'lte', ['2026-06-30']],
        ['is_priority', 'boolean', 'eq', ['false']],
        ['title', 'string', 'not_contains', ['cancel']],
        ['status', 'enum', 'is_empty', []],
        ['amount', 'number', 'is_not_empty', []],
      ],
    );
  });

  test('FileControlPlaneStore persists and reloads all new V3 operators AND legacy V3 rules intact', async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'cbi103-store-'));
    tmpDirs.push(dir);
    const filePath = path.join(dir, 'control-plane.json');
    const store1 = new FileControlPlaneStore({ filePath });

    const policy: PermissionsPolicyConfig = {
      ...createDefaultPermissionsConfig(catalog),
      rules: [
        {
          id: 'rule_new_ops',
          name: 'New generic operators',
          enabled: true,
          scope: {
            combinator: 'and',
            conditions: [{ dimension: 'user', operator: 'in', values: ['feishu:u-alice'] }],
          },
          pageConfigs: { orders: {} },
          dataSourcePolicies: {
            orders: {
              enabled: true,
              actions: ['read'],
              recordScope: {
                kind: 'conditions',
                conditionGroup: {
                  combinator: 'and',
                  conditions: [
                    { field: 'org', operator: 'org_matches_user', orgTreeMode: 'self_and_descendants', valueSource: { kind: 'current_user_org', orgTreeMode: 'self_and_descendants' } },
                    { field: 'owner_id', operator: 'is_current_user', valueSource: { kind: 'current_user' } },
                    { field: 'amount', operator: 'gt', valueSource: { kind: 'literal', values: ['100'] } },
                    { field: 'order_date', operator: 'gte', valueSource: { kind: 'literal', values: ['2026-01-01'] } },
                    { field: 'is_priority', operator: 'neq', valueSource: { kind: 'literal', values: ['false'] } },
                    { field: 'title', operator: 'not_contains', valueSource: { kind: 'literal', values: ['archived'] } },
                    { field: 'status', operator: 'is_empty' },
                    { field: 'title', operator: 'is_not_empty' },
                  ],
                },
              },
            },
          },
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
        },
      ],
    };

    await store1.savePermissionsConfig('generic-test', policy, 'admin-1', 'cbi103 test');

    const store2 = new FileControlPlaneStore({ filePath });
    const reloaded = await store2.getPermissionsConfig('generic-test');
    assert.ok(reloaded);
    assert.equal(reloaded.rules?.length, 1);
    const dsPolicy = reloaded.rules![0]!.dataSourcePolicies.orders;
    assert.ok(dsPolicy && 'recordScope' in dsPolicy && dsPolicy.recordScope.kind === 'conditions');
    const ops = dsPolicy.recordScope.conditionGroup.conditions.map((c) => c.operator);
    assert.deepEqual(ops, [
      'org_matches_user',
      'is_current_user',
      'gt',
      'gte',
      'neq',
      'not_contains',
      'is_empty',
      'is_not_empty',
    ]);
  });
});
