import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  evaluateResolvedDataSourceCondition,
  evaluateResolvedDataSourceExpressions,
  parseBooleanToken,
  parseFiniteNumberToken,
  parseIsoDateDayToken,
  validateApiDomainExtension,
  type ApiDomainExtension,
  type DataSourceConditionOperatorV3,
  type DataSourceExpressionOperator,
  type DataSourceFieldType,
  type DataSourceRowAccessor,
  type DataSourceRowValue,
  type DomainPermissionsCatalog,
  type ResolvedDataSourceCondition,
} from '../src/index.ts';

function makeAccessor(row: Record<string, DataSourceRowValue>): DataSourceRowAccessor {
  return (field: string) => row[field];
}

describe('CBI-103 contracts: generic field types and full operator matrix', () => {
  test('parseIsoDateDayToken validates strict YYYY-MM-DD and real calendar dates', () => {
    assert.equal(parseIsoDateDayToken('2026-03-15'), '2026-03-15');
    assert.equal(parseIsoDateDayToken('2026-03-15T14:30:00Z'), '2026-03-15');
    assert.equal(parseIsoDateDayToken('2026-03-15 09:00:00'), '2026-03-15');
    assert.equal(parseIsoDateDayToken('2024-02-29'), '2024-02-29'); // leap year
    assert.equal(parseIsoDateDayToken('2026-02-29'), null); // non-leap year
    assert.equal(parseIsoDateDayToken('2026-02-30'), null);
    assert.equal(parseIsoDateDayToken('2026-13-01'), null);
    assert.equal(parseIsoDateDayToken('2026-3-5'), null);
    assert.equal(parseIsoDateDayToken('not-a-date'), null);
    assert.equal(parseIsoDateDayToken(''), null);
  });

  test('parseBooleanToken parses true/false/1/0 case-insensitively', () => {
    assert.equal(parseBooleanToken('true'), true);
    assert.equal(parseBooleanToken('TRUE'), true);
    assert.equal(parseBooleanToken('1'), true);
    assert.equal(parseBooleanToken('false'), false);
    assert.equal(parseBooleanToken('FALSE'), false);
    assert.equal(parseBooleanToken('0'), false);
    assert.equal(parseBooleanToken('yes'), null);
    assert.equal(parseBooleanToken(''), null);
  });

  test('number field evaluates eq/neq/in/not_in/gt/gte/lt/lte/is_empty/is_not_empty with 0 and NaN edge cases', () => {
    const evalNum = (
      val: DataSourceRowValue,
      operator: DataSourceExpressionOperator,
      values: readonly string[] = [],
    ) =>
      evaluateResolvedDataSourceCondition(
        { field: 'amount', fieldType: 'number', operator, values },
        makeAccessor({ amount: val }),
      );

    // Numeric equality handles float formatting (100.0 === 100) and zero
    assert.equal(evalNum(100, 'eq', ['100.0']), true);
    assert.equal(evalNum('100.00', 'eq', ['100']), true);
    assert.equal(evalNum(0, 'eq', ['0']), true);
    assert.equal(evalNum(-25.5, 'eq', ['-25.5']), true);
    assert.equal(evalNum(100, 'neq', ['200']), true);
    assert.equal(evalNum(100, 'neq', ['100.0']), false);
    assert.equal(evalNum(100, 'in', ['50', '100.0']), true);
    assert.equal(evalNum(100, 'not_in', ['50', '75']), true);
    assert.equal(evalNum(100, 'not_in', ['50', '100']), false);

    // Ordering operators
    assert.equal(evalNum(100, 'gt', ['99.9']), true);
    assert.equal(evalNum(100, 'gt', ['100']), false);
    assert.equal(evalNum(100, 'gte', ['100']), true);
    assert.equal(evalNum(100, 'lt', ['100.1']), true);
    assert.equal(evalNum(100, 'lt', ['100']), false);
    assert.equal(evalNum(100, 'lte', ['100']), true);
    assert.equal(evalNum(-5, 'lt', ['0']), true);
    // Multi-value target rejected for ordering operators
    assert.equal(evalNum(100, 'gt', ['50', '60']), false);

    // Non-decimal tokens (0x/0b/0o) rejected to match DuckDB TRY_CAST(... AS DOUBLE)
    assert.equal(parseFiniteNumberToken('0x10'), null);
    assert.equal(parseFiniteNumberToken('0b101'), null);
    assert.equal(parseFiniteNumberToken('0o77'), null);
    assert.equal(parseFiniteNumberToken('Infinity'), null);
    assert.equal(parseFiniteNumberToken('-12.5'), -12.5);
    assert.equal(parseFiniteNumberToken('1e3'), 1000);
    assert.equal(evalNum('0x10', 'eq', ['16']), false);
    assert.equal(evalNum('0x10', 'is_empty'), true);

    // NULL / empty / NaN / 0 semantics
    assert.equal(evalNum(0, 'is_empty'), false);
    assert.equal(evalNum(0, 'is_not_empty'), true);
    assert.equal(evalNum(null, 'is_empty'), true);
    assert.equal(evalNum(undefined, 'is_empty'), true);
    assert.equal(evalNum('', 'is_empty'), true);
    assert.equal(evalNum('not-a-num', 'is_empty'), true);
    assert.equal(evalNum(Number.NaN, 'is_empty'), true);
    assert.equal(evalNum(null, 'is_not_empty'), false);
    assert.equal(evalNum(null, 'neq', ['100']), false);
    assert.equal(evalNum(null, 'not_in', ['100']), false);
    assert.equal(evalNum(null, 'gt', ['0']), false);
  });

  test('date field evaluates eq/neq/in/not_in/gt/gte/lt/lte/is_empty/is_not_empty cleanly', () => {
    const evalDate = (
      val: DataSourceRowValue,
      operator: DataSourceExpressionOperator,
      values: readonly string[] = [],
    ) =>
      evaluateResolvedDataSourceCondition(
        { field: 'biz_date', fieldType: 'date', operator, values },
        makeAccessor({ biz_date: val }),
      );

    assert.equal(evalDate('2026-03-15', 'eq', ['2026-03-15']), true);
    assert.equal(evalDate('2026-03-15T18:45:00Z', 'eq', ['2026-03-15']), true);
    assert.equal(evalDate('2026-03-15', 'neq', ['2026-03-16']), true);
    assert.equal(evalDate('2026-03-15', 'neq', ['2026-03-15']), false);
    assert.equal(evalDate('2026-03-15', 'in', ['2026-03-14', '2026-03-15']), true);
    assert.equal(evalDate('2026-03-15', 'not_in', ['2026-03-14', '2026-03-16']), true);
    assert.equal(evalDate('2026-03-15', 'gt', ['2026-03-14']), true);
    assert.equal(evalDate('2026-03-15', 'gt', ['2026-03-15']), false);
    assert.equal(evalDate('2026-03-15', 'gte', ['2026-03-15']), true);
    assert.equal(evalDate('2026-03-15', 'lt', ['2026-03-16']), true);
    assert.equal(evalDate('2026-03-15', 'lte', ['2026-03-15']), true);

    assert.equal(evalDate(null, 'is_empty'), true);
    assert.equal(evalDate('', 'is_empty'), true);
    assert.equal(evalDate('2026-03-15', 'is_empty'), false);
    assert.equal(evalDate('2026-03-15', 'is_not_empty'), true);
    assert.equal(evalDate(null, 'neq', ['2026-03-15']), false);
    assert.equal(evalDate('2026-02-30', 'eq', ['2026-02-30']), false);
  });

  test('boolean field evaluates eq/neq/in/not_in/is_empty/is_not_empty with false !== empty', () => {
    const evalBool = (
      val: DataSourceRowValue,
      operator: DataSourceExpressionOperator,
      values: readonly string[] = [],
    ) =>
      evaluateResolvedDataSourceCondition(
        { field: 'is_active', fieldType: 'boolean', operator, values },
        makeAccessor({ is_active: val }),
      );

    assert.equal(evalBool(true, 'eq', ['true']), true);
    assert.equal(evalBool(false, 'eq', ['false']), true);
    assert.equal(evalBool(false, 'eq', ['true']), false);
    assert.equal(evalBool(false, 'neq', ['true']), true);
    assert.equal(evalBool(true, 'neq', ['true']), false);
    assert.equal(evalBool(false, 'is_empty'), false);
    assert.equal(evalBool(false, 'is_not_empty'), true);
    assert.equal(evalBool(null, 'is_empty'), true);
    assert.equal(evalBool(null, 'is_not_empty'), false);
    assert.equal(evalBool(null, 'neq', ['true']), false);
  });

  test('string & enum fields evaluate contains/not_contains/gt/gte/lt/lte/is_empty/is_not_empty', () => {
    const evalStr = (
      val: DataSourceRowValue,
      operator: DataSourceExpressionOperator,
      values: readonly string[] = [],
      fieldType: DataSourceFieldType = 'string',
    ) =>
      evaluateResolvedDataSourceCondition(
        { field: 'project_name', fieldType, operator, values },
        makeAccessor({ project_name: val }),
      );

    assert.equal(evalStr('Smart Grid Phase 1', 'contains', ['grid']), true);
    assert.equal(evalStr('Smart Grid Phase 1', 'not_contains', ['grid']), false);
    assert.equal(evalStr('Smart Grid Phase 1', 'not_contains', ['solar']), true);
    assert.equal(evalStr(null, 'not_contains', ['solar']), false);
    assert.equal(evalStr('', 'not_contains', ['solar']), false);
    assert.equal(evalStr('2026-05', 'gte', ['2026-03']), true);
    assert.equal(evalStr('2026-02', 'gte', ['2026-03']), false);
    assert.equal(evalStr('2026-02', 'lt', ['2026-03']), true);
    assert.equal(evalStr(null, 'is_empty'), true);
    assert.equal(evalStr('   ', 'is_empty'), true);
    assert.equal(evalStr('alpha', 'is_not_empty'), true);

    // emptyUserAttribute fails closed even for unary is_empty & negated ops
    const closedCond: ResolvedDataSourceCondition = {
      field: 'project_name',
      fieldType: 'string',
      operator: 'is_empty',
      values: [],
      emptyUserAttribute: true,
    };
    assert.equal(
      evaluateResolvedDataSourceCondition(closedCond, makeAccessor({ project_name: null })),
      false,
    );
  });

  test('evaluateResolvedDataSourceExpressions composes nested AND/OR with new operators', () => {
    const allowed = evaluateResolvedDataSourceExpressions(
      [
        {
          combinator: 'all',
          conditions: [
            { field: 'amount', fieldType: 'number', operator: 'gte', values: ['1000'] },
            { field: 'is_active', fieldType: 'boolean', operator: 'eq', values: ['true'] },
            { field: 'note', fieldType: 'string', operator: 'is_not_empty', values: [] },
          ],
          groups: [
            {
              combinator: 'any',
              conditions: [
                { field: 'title', fieldType: 'string', operator: 'not_contains', values: ['draft'] },
                { field: 'biz_date', fieldType: 'date', operator: 'gt', values: ['2026-06-01'] },
              ],
            },
          ],
        },
      ],
      makeAccessor({
        amount: 2500,
        is_active: true,
        note: 'approved',
        title: 'Final Budget',
        biz_date: '2026-03-01',
      }),
    );
    assert.equal(allowed, true);
  });

  test('SPI validator accepts all 7 field types and all 12 generic operators, rejects invalid ones', () => {
    const allOps: readonly (DataSourceExpressionOperator | DataSourceConditionOperatorV3)[] = [
      'eq',
      'neq',
      'in',
      'not_in',
      'contains',
      'not_contains',
      'gt',
      'gte',
      'lt',
      'lte',
      'is_empty',
      'is_not_empty',
    ];
    const catalog: DomainPermissionsCatalog = {
      pages: [{ id: 'home', group: 'core', label: { zh: '首页', en: 'Home' } }],
      departmentOptions: [
        { key: 'dept_a', canonicalId: 'DEPT_A', label: { zh: '部门A', en: 'Dept A' }, level: 1 },
      ],
      dataSources: [
        {
          key: 'orders',
          label: { zh: '订单', en: 'Orders' },
          fields: [
            {
              key: 'org',
              label: { zh: '组织', en: 'Org' },
              type: 'org_hierarchy',
              operators: ['org_matches_user', 'org_exact', 'org_self_and_descendants'],
            },
            {
              key: 'owner',
              label: { zh: '负责人', en: 'Owner' },
              type: 'user_id',
              operators: ['is_current_user', 'eq', 'neq', 'in', 'not_in'],
            },
            {
              key: 'status',
              label: { zh: '状态', en: 'Status' },
              type: 'enum',
              enumOptions: [{ value: 'open', label: { zh: '开启', en: 'Open' } }],
              operators: ['eq', 'neq', 'in', 'not_in', 'contains', 'not_contains', 'is_empty', 'is_not_empty'],
            },
            {
              key: 'title',
              label: { zh: '标题', en: 'Title' },
              type: 'string',
              operators: allOps,
            },
            {
              key: 'amount',
              label: { zh: '金额', en: 'Amount' },
              type: 'number',
              operators: ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'is_empty', 'is_not_empty'],
            },
            {
              key: 'created_date',
              label: { zh: '创建日期', en: 'Created Date' },
              type: 'date',
              operators: ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'is_empty', 'is_not_empty'],
            },
            {
              key: 'archived',
              label: { zh: '已归档', en: 'Archived' },
              type: 'boolean',
              operators: ['eq', 'neq', 'is_empty', 'is_not_empty'],
            },
          ],
        },
      ],
    };

    const validExt: ApiDomainExtension = {
      domainId: 'generic-test',
      slices: [
        {
          name: 'orders',
          lakeArtifact: 'ads/orders.json',
          wave: 1,
          layer: 'layer2_row',
          cerbosResource: 'bi_dashboard',
          cerbosAction: 'view_detail',
          targetKind: 'ledger_row',
          orderBy: ['order_date DESC'],
        },
      ],
      columnWhitelists: {
        ledger_row: {
          order_id: { col: 'order_id', duckdbType: 'VARCHAR' },
        },
      },
      drilldownConfig: {
        lakeGlob: 'ads/orders.json',
        searchDocColumn: '_search_doc',
        defaultOrderBy: 'order_date DESC',
      },
      cerbos: {
        domainId: 'generic-test',
        defaultMenus: ['home'],
        policies: [
          {
            id: 'generic-test.ledger_row',
            kind: 'resource',
            resource: 'ledger_row',
            version: 'default',
            layer: 'layer2_row',
            rules: [
              {
                id: 'allow-active-user',
                actions: ['view_detail'],
                effect: 'EFFECT_ALLOW',
                roles: ['platform_user'],
                condition: { kind: 'principal_attr_eq', attr: 'status', value: 'active' },
              },
            ],
          },
        ],
      },
      enrichPrincipal: (principal) => principal,
      mcpTools: [
        {
          name: 'list_orders',
          description: 'List order rows',
          readOnly: true,
          sliceName: 'orders',
          cerbosAction: 'view_detail',
          inputSchema: { type: 'object', additionalProperties: false, properties: {} },
          execute: (_args, ctx) => ({ dataVersion: ctx.dataVersion, rows: ctx.readSliceRows('orders') }),
        },
      ],
      permissionsCatalog: catalog,
    };
    const validRes = validateApiDomainExtension(validExt);
    assert.equal(validRes.ok, true, JSON.stringify(validRes.issues));

    const invalidTypeExt: ApiDomainExtension = {
      ...validExt,
      permissionsCatalog: {
        ...catalog,
        dataSources: [
          {
            key: 'orders',
            label: { zh: '订单', en: 'Orders' },
            fields: [
              {
                key: 'bad',
                label: { zh: '无效', en: 'Bad' },
                type: 'timestamp_bogus' as DataSourceFieldType,
              },
            ],
          },
        ],
      },
    };
    const invalidTypeRes = validateApiDomainExtension(invalidTypeExt);
    assert.equal(invalidTypeRes.ok, false);
    assert.ok(
      invalidTypeRes.issues.some((e) => e.code === 'API_EXT_INVALID_PERMISSIONS_DS_FIELD_TYPE'),
    );

    const invalidOpExt: ApiDomainExtension = {
      ...validExt,
      permissionsCatalog: {
        ...catalog,
        dataSources: [
          {
            key: 'orders',
            label: { zh: '订单', en: 'Orders' },
            fields: [
              {
                key: 'amount',
                label: { zh: '金额', en: 'Amount' },
                type: 'number',
                operators: ['regex_match' as DataSourceExpressionOperator],
              },
            ],
          },
        ],
      },
    };
    const invalidOpRes = validateApiDomainExtension(invalidOpExt);
    assert.equal(invalidOpRes.ok, false);
    assert.ok(
      invalidOpRes.issues.some((e) => e.code === 'API_EXT_INVALID_PERMISSIONS_DS_FIELD_OPERATORS'),
    );

    // Incompatible operator for field.type (contains on number, gt on boolean) rejected by SPI validator
    const incompatOpExt: ApiDomainExtension = {
      ...validExt,
      permissionsCatalog: {
        ...catalog,
        dataSources: [
          {
            key: 'orders',
            label: { zh: '订单', en: 'Orders' },
            fields: [
              {
                key: 'amount',
                label: { zh: '金额', en: 'Amount' },
                type: 'number',
                operators: ['contains'],
              },
              {
                key: 'archived',
                label: { zh: '已归档', en: 'Archived' },
                type: 'boolean',
                operators: ['gt'],
              },
            ],
          },
        ],
      },
    };
    const incompatOpRes = validateApiDomainExtension(incompatOpExt);
    assert.equal(incompatOpRes.ok, false);
    assert.equal(
      incompatOpRes.issues.filter((e) => e.code === 'API_EXT_INVALID_PERMISSIONS_DS_FIELD_OPERATORS')
        .length,
      2,
    );
  });
});
