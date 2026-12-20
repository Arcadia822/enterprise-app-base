import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { CerbosOperand, CerbosPlanInput, ColumnWhitelist } from '@local-bi/contracts';
import {
  compileCerbosPlanToDuckDbWhere,
  intersectCompiledWhere,
  InvalidDrilldownFilterError,
} from '../src/cerbos/plan-to-duckdb-where.ts';

const TEST_WHITELIST: ColumnWhitelist = {
  ledger_row: {
    owner_dept_id: { col: 'attribution_dept_id', duckdbType: 'VARCHAR' },
    project_id: { col: 'project_id', duckdbType: 'VARCHAR' },
    is_masked: { col: 'is_masked', duckdbType: 'BOOLEAN' },
    biz_date: { col: 'biz_date', duckdbType: 'DATE' },
    amount: { col: 'amount_value', duckdbType: 'DOUBLE' },
  },
};

function createPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

describe('@local-bi/platform-core Cerbos AST->DuckDB WHERE hardening (I-SQL-AST-SAFE)', () => {
  test('I-SQL-AST-SAFE: rejects prototype keys in targetKind and attribute names', () => {
    for (const protoKey of ['__proto__', 'constructor', 'toString', 'valueOf', 'hasOwnProperty']) {
      assert.throws(
        () =>
          compileCerbosPlanToDuckDbWhere(
            {
              kind: 'KIND_CONDITIONAL',
              condition: {
                expression: {
                  operator: 'eq',
                  operands: [{ variable: 'request.resource.attr.owner_dept_id' }, { value: 'D1' }],
                },
              },
            },
            protoKey,
            TEST_WHITELIST,
          ),
        InvalidDrilldownFilterError,
      );

      assert.throws(
        () =>
          compileCerbosPlanToDuckDbWhere(
            {
              kind: 'KIND_CONDITIONAL',
              condition: {
                expression: {
                  operator: 'eq',
                  operands: [{ variable: `request.resource.attr.${protoKey}` }, { value: 'x' }],
                },
              },
            },
            'ledger_row',
            TEST_WHITELIST,
          ),
        InvalidDrilldownFilterError,
      );
    }
  });

  test('I-SQL-AST-SAFE: binds SQLi payloads as params and rejects unsafe whitelist columns/variables', () => {
    const sqliPayload = "dept'; DROP TABLE users; --";
    const compiled = compileCerbosPlanToDuckDbWhere(
      {
        kind: 'KIND_CONDITIONAL',
        condition: {
          expression: {
            operator: 'eq',
            operands: [
              { variable: 'request.resource.attr.owner_dept_id' },
              { value: sqliPayload },
            ],
          },
        },
      },
      'ledger_row',
      TEST_WHITELIST,
    );
    assert.equal(compiled.allowed, true);
    assert.equal(compiled.sql, 'attribution_dept_id = $1');
    assert.deepEqual(compiled.params, [sqliPayload]);
    assert.equal(compiled.sql.includes('DROP TABLE'), false);

    assert.throws(
      () =>
        compileCerbosPlanToDuckDbWhere(
          {
            kind: 'KIND_CONDITIONAL',
            condition: {
              expression: {
                operator: 'eq',
                operands: [{ variable: 'request.resource.attr.bad' }, { value: 'x' }],
              },
            },
          },
          'bad_table',
          {
            bad_table: {
              bad: { col: 'col; DROP TABLE x', duckdbType: 'VARCHAR' },
            },
          },
        ),
      InvalidDrilldownFilterError,
    );

    assert.throws(
      () =>
        compileCerbosPlanToDuckDbWhere(
          {
            kind: 'KIND_CONDITIONAL',
            condition: {
              expression: {
                operator: 'eq',
                operands: [{ variable: 'request.resource.attr.bad' }, { value: 'x' }],
              },
            },
          },
          'bad_type',
          {
            bad_type: {
              bad: { col: 'safe_col', duckdbType: 'BLOB' as unknown as 'VARCHAR' },
            },
          },
        ),
      InvalidDrilldownFilterError,
    );
  });

  test('I-SQL-AST-SAFE: handles reversed binary operands and rejects variable-variable / literal-literal pairs', () => {
    const cases: Array<{ op: string; expectedSql: string; val: unknown }> = [
      { op: 'lt', expectedSql: 'amount_value > $1', val: 100 },
      { op: 'lte', expectedSql: 'amount_value >= $1', val: 100 },
      { op: 'gt', expectedSql: 'amount_value < $1', val: 100 },
      { op: 'gte', expectedSql: 'amount_value <= $1', val: 100 },
      { op: 'eq', expectedSql: 'amount_value = $1', val: 42.5 },
      { op: 'ne', expectedSql: 'amount_value <> $1', val: 0 },
    ];

    for (const c of cases) {
      const compiled = compileCerbosPlanToDuckDbWhere(
        {
          kind: 'KIND_CONDITIONAL',
          condition: {
            expression: {
              operator: c.op,
              operands: [
                { value: c.val },
                { variable: 'request.resource.attr.amount' },
              ],
            },
          },
        },
        'ledger_row',
        TEST_WHITELIST,
      );
      assert.equal(compiled.allowed, true);
      assert.equal(compiled.sql, c.expectedSql);
      assert.deepEqual(compiled.params, [c.val]);
    }

    assert.throws(
      () =>
        compileCerbosPlanToDuckDbWhere(
          {
            kind: 'KIND_CONDITIONAL',
            condition: {
              expression: {
                operator: 'eq',
                operands: [
                  { variable: 'request.resource.attr.owner_dept_id' },
                  { variable: 'request.resource.attr.project_id' },
                ],
              },
            },
          },
          'ledger_row',
          TEST_WHITELIST,
        ),
      InvalidDrilldownFilterError,
    );

    assert.throws(
      () =>
        compileCerbosPlanToDuckDbWhere(
          {
            kind: 'KIND_CONDITIONAL',
            condition: {
              expression: {
                operator: 'eq',
                operands: [{ value: 'A' }, { value: 'B' }],
              },
            },
          },
          'ledger_row',
          TEST_WHITELIST,
        ),
      InvalidDrilldownFilterError,
    );
  });

  test('I-SQL-AST-SAFE: empty IN emits (1 = 0) with zero params and enforces scalar/array type safety', () => {
    const emptyIn = compileCerbosPlanToDuckDbWhere(
      {
        kind: 'KIND_CONDITIONAL',
        condition: {
          expression: {
            operator: 'in',
            operands: [{ variable: 'request.resource.attr.owner_dept_id' }, { value: [] }],
          },
        },
      },
      'ledger_row',
      TEST_WHITELIST,
    );
    assert.deepEqual(emptyIn, { allowed: true, sql: '(1 = 0)', params: [] });

    const badValues: Array<{ attr: string; op: string; val: unknown }> = [
      { attr: 'owner_dept_id', op: 'eq', val: null },
      { attr: 'owner_dept_id', op: 'eq', val: undefined },
      { attr: 'owner_dept_id', op: 'eq', val: 123 },
      { attr: 'owner_dept_id', op: 'eq', val: { nested: true } },
      { attr: 'owner_dept_id', op: 'eq', val: () => 'x' },
      { attr: 'owner_dept_id', op: 'in', val: ['D1', 99] },
      { attr: 'is_masked', op: 'eq', val: 'false' },
      { attr: 'amount', op: 'gt', val: Number.NaN },
      { attr: 'amount', op: 'lt', val: Number.POSITIVE_INFINITY },
      { attr: 'biz_date', op: 'gte', val: 20261210 },
    ];

    for (const bad of badValues) {
      assert.throws(
        () =>
          compileCerbosPlanToDuckDbWhere(
            {
              kind: 'KIND_CONDITIONAL',
              condition: {
                expression: {
                  operator: bad.op,
                  operands: [
                    { variable: `request.resource.attr.${bad.attr}` },
                    { value: bad.val },
                  ],
                },
              },
            },
            'ledger_row',
            TEST_WHITELIST,
          ),
        InvalidDrilldownFilterError,
      );
    }
  });

  test('I-SQL-AST-SAFE: enforces maxDepth, maxNodes, and rejects circular AST references', () => {
    let deepNode: CerbosOperand = {
      expression: {
        operator: 'eq',
        operands: [{ variable: 'request.resource.attr.is_masked' }, { value: false }],
      },
    };
    for (let i = 0; i < 16; i += 1) {
      deepNode = { expression: { operator: 'not', operands: [deepNode] } };
    }
    assert.throws(
      () =>
        compileCerbosPlanToDuckDbWhere(
          { kind: 'KIND_CONDITIONAL', condition: deepNode },
          'ledger_row',
          TEST_WHITELIST,
        ),
      /maximum depth/,
    );

    const wideOperands: CerbosOperand[] = Array.from({ length: 100 }, (_, idx) => ({
      expression: {
        operator: 'eq',
        operands: [{ variable: 'request.resource.attr.project_id' }, { value: `P-${idx}` }],
      },
    }));
    assert.throws(
      () =>
        compileCerbosPlanToDuckDbWhere(
          {
            kind: 'KIND_CONDITIONAL',
            condition: { expression: { operator: 'or', operands: wideOperands } },
          },
          'ledger_row',
          TEST_WHITELIST,
        ),
      /maximum node limit/,
    );

    const cyclic: { expression: { operator: string; operands: CerbosOperand[] } } = {
      expression: { operator: 'not', operands: [] },
    };
    cyclic.expression.operands.push(cyclic);
    assert.throws(
      () =>
        compileCerbosPlanToDuckDbWhere(
          { kind: 'KIND_CONDITIONAL', condition: cyclic },
          'ledger_row',
          TEST_WHITELIST,
        ),
      InvalidDrilldownFilterError,
    );
  });

  test('I-SQL-AST-SAFE: intersectCompiledWhere re-indexes parameters and never widens access', () => {
    const primary = compileCerbosPlanToDuckDbWhere(
      {
        kind: 'KIND_CONDITIONAL',
        condition: {
          expression: {
            operator: 'and',
            operands: [
              {
                expression: {
                  operator: 'in',
                  operands: [
                    { variable: 'request.resource.attr.owner_dept_id' },
                    { value: ['DEPT_A', 'DEPT_B'] },
                  ],
                },
              },
              {
                expression: {
                  operator: 'eq',
                  operands: [{ variable: 'request.resource.attr.is_masked' }, { value: false }],
                },
              },
            ],
          },
        },
      },
      'ledger_row',
      TEST_WHITELIST,
    );

    const secondary = compileCerbosPlanToDuckDbWhere(
      {
        kind: 'KIND_CONDITIONAL',
        condition: {
          expression: {
            operator: 'or',
            operands: [
              {
                expression: {
                  operator: 'eq',
                  operands: [{ variable: 'request.resource.attr.project_id' }, { value: 'PRJ_1' }],
                },
              },
              {
                expression: {
                  operator: 'gte',
                  operands: [{ variable: 'request.resource.attr.amount' }, { value: 500 }],
                },
              },
            ],
          },
        },
      },
      'ledger_row',
      TEST_WHITELIST,
    );

    const combined = intersectCompiledWhere(primary, secondary);
    assert.equal(combined.allowed, true);
    assert.equal(
      combined.sql,
      '((list_contains($1::VARCHAR[], attribution_dept_id) AND is_masked = $2)) AND ((project_id = $3 OR amount_value >= $4))',
    );
    assert.deepEqual(combined.params, [['DEPT_A', 'DEPT_B'], false, 'PRJ_1', 500]);

    const denied = { allowed: false, sql: '1 = 0', params: [] } as const;
    const allowAll = { allowed: true, sql: '1 = 1', params: [] } as const;
    assert.deepEqual(intersectCompiledWhere(denied, allowAll), denied);
    assert.deepEqual(intersectCompiledWhere(allowAll, denied), denied);
    assert.deepEqual(intersectCompiledWhere(primary, allowAll), primary);
    assert.deepEqual(intersectCompiledWhere(allowAll, secondary), secondary);

    assert.throws(
      () =>
        intersectCompiledWhere(primary, {
          allowed: true,
          sql: 'project_id = $9',
          params: ['PRJ_1'],
        }),
      InvalidDrilldownFilterError,
    );
  });

  test('I-SQL-AST-SAFE property test: 240 seeded valid and adversarial ASTs preserve SQL safety', () => {
    const rand = createPrng(0x51a70001);
    const allowedCols = new Set(Object.values(TEST_WHITELIST.ledger_row!).map((v) => v.col));
    const allowedTypes = new Set(['VARCHAR', 'BOOLEAN', 'DATE', 'DOUBLE']);
    const attrs = ['owner_dept_id', 'project_id', 'is_masked', 'biz_date', 'amount'] as const;

    const makeLeaf = (
      attr: (typeof attrs)[number],
    ): { readonly node: CerbosOperand; readonly expectedParams: unknown[] } => {
      const varNode: CerbosOperand = { variable: `request.resource.attr.${attr}` };
      if ((attr === 'owner_dept_id' || attr === 'project_id') && rand() > 0.6) {
        const listLen = rand() > 0.25 ? 1 + Math.floor(rand() * 3) : 0;
        const list = Array.from(
          { length: listLen },
          (_, idx) => `ITEM_${idx}_${Math.floor(rand() * 50)}'; DROP TABLE x; --`,
        );
        return {
          node: { expression: { operator: 'in', operands: [varNode, { value: list }] } },
          expectedParams: listLen === 0 ? [] : [list],
        };
      }

      let val: unknown;
      if (attr === 'is_masked') {
        val = rand() > 0.5;
      } else if (attr === 'amount') {
        val = Math.round(rand() * 10000) / 100;
      } else if (attr === 'biz_date') {
        val = `2026-0${1 + Math.floor(rand() * 9)}-15`;
      } else {
        val = `VAL_${Math.floor(rand() * 100)}'; DROP TABLE x; --`;
      }
      const valNode: CerbosOperand = { value: val };
      const ops = attr === 'amount' ? ['eq', 'ne', 'lt', 'lte', 'gt', 'gte'] : ['eq', 'ne'];
      const op = ops[Math.floor(rand() * ops.length)]!;
      const reversed = rand() > 0.5;
      return {
        node: {
          expression: {
            operator: op,
            operands: reversed ? [valNode, varNode] : [varNode, valNode],
          },
        },
        expectedParams: [val],
      };
    };

    const buildTree = (
      depth: number,
      targetMaxDepth: number,
    ): { readonly node: CerbosOperand; readonly expectedParams: unknown[] } => {
      if (depth >= targetMaxDepth || rand() > 0.65) {
        const attr = attrs[Math.floor(rand() * attrs.length)]!;
        return makeLeaf(attr);
      }
      if (rand() > 0.72) {
        const inner = buildTree(depth + 1, targetMaxDepth);
        return {
          node: { expression: { operator: 'not', operands: [inner.node] } },
          expectedParams: inner.expectedParams,
        };
      }
      const branchCount = 2 + Math.floor(rand() * 2);
      const childResults = Array.from({ length: branchCount }, () =>
        buildTree(depth + 1, targetMaxDepth),
      );
      return {
        node: {
          expression: {
            operator: rand() > 0.5 ? 'and' : 'or',
            operands: childResults.map((c) => c.node),
          },
        },
        expectedParams: childResults.flatMap((c) => c.expectedParams),
      };
    };

    for (let i = 0; i < 240; i += 1) {
      if (i % 4 === 0) {
        const mutationKind = Math.floor(rand() * 5);
        let badPlan: CerbosPlanInput;
        if (mutationKind === 0) {
          const protoAttr = ['__proto__', 'constructor', 'toString'][Math.floor(rand() * 3)]!;
          badPlan = {
            kind: 'KIND_CONDITIONAL',
            condition: {
              expression: {
                operator: 'eq',
                operands: [{ variable: `request.resource.attr.${protoAttr}` }, { value: 'x' }],
              },
            },
          };
        } else if (mutationKind === 1) {
          badPlan = {
            kind: 'KIND_CONDITIONAL',
            condition: {
              expression: {
                operator: 'in',
                operands: [
                  { variable: 'request.resource.attr.owner_dept_id' },
                  { value: ['DEPT_1', 42] },
                ],
              },
            },
          };
        } else if (mutationKind === 2) {
          badPlan = {
            kind: 'KIND_CONDITIONAL',
            condition: {
              expression: {
                operator: 'like_raw_sql',
                operands: [{ variable: 'request.resource.attr.owner_dept_id' }, { value: '%' }],
              },
            },
          };
        } else if (mutationKind === 3) {
          badPlan = {
            kind: 'KIND_CONDITIONAL',
            condition: {
              expression: {
                operator: 'eq',
                operands: [
                  { variable: 'request.resource.attr.owner_dept_id' },
                  { variable: 'request.resource.attr.project_id' },
                ],
              },
            },
          };
        } else {
          let bomb: CerbosOperand = {
            expression: {
              operator: 'eq',
              operands: [{ variable: 'request.resource.attr.is_masked' }, { value: false }],
            },
          };
          for (let d = 0; d < 17; d += 1) {
            bomb = { expression: { operator: 'not', operands: [bomb] } };
          }
          badPlan = { kind: 'KIND_CONDITIONAL', condition: bomb };
        }
        assert.throws(
          () => compileCerbosPlanToDuckDbWhere(badPlan, 'ledger_row', TEST_WHITELIST),
          InvalidDrilldownFilterError,
        );
        continue;
      }

      const targetDepth = 1 + Math.floor(rand() * 5);
      const built = buildTree(1, targetDepth);
      const compiled = compileCerbosPlanToDuckDbWhere(
        { kind: 'KIND_CONDITIONAL', condition: built.node },
        'ledger_row',
        TEST_WHITELIST,
      );
      assert.equal(compiled.allowed, true);
      assert.deepEqual(compiled.params, built.expectedParams);
      assert.equal(compiled.sql.includes('DROP TABLE'), false);

      const placeholders = Array.from(compiled.sql.matchAll(/\$(\d+)/g)).map((m) => Number(m[1]));
      assert.deepEqual(
        placeholders,
        Array.from({ length: built.expectedParams.length }, (_, idx) => idx + 1),
      );

      const identifiers = compiled.sql.match(/\b[a-zA-Z_][a-zA-Z0-9_]*\b/g) ?? [];
      for (const ident of identifiers) {
        const isAllowedKeyword =
          ident === 'AND' ||
          ident === 'OR' ||
          ident === 'NOT' ||
          ident === 'IS' ||
          ident === 'NULL' ||
          ident === 'CASE' ||
          ident === 'WHEN' ||
          ident === 'THEN' ||
          ident === 'ELSE' ||
          ident === 'END' ||
          ident === 'list_contains' ||
          allowedTypes.has(ident);
        assert.equal(isAllowedKeyword || allowedCols.has(ident), true);
      }
    }
  });
});
