import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { ColumnWhitelist, CompiledDuckDbWhere } from '@local-bi/contracts';
import {
  AnalyticsEngineError,
  compileAnalyticsQuery,
  compileSearchDslToDuckDbWhere,
  intersectCompiledDuckDbWhere,
  normalizeDuckDbListParams,
} from '../src/index.ts';

const TEST_WHITELISTS: ColumnWhitelist = {
  record_row: {
    dept_name: { col: 'dept_name', duckdbType: 'VARCHAR' },
    region: { col: 'region', duckdbType: 'VARCHAR' },
    amount: { col: 'amount', duckdbType: 'DOUBLE' },
    biz_date: { col: 'biz_date', duckdbType: 'DATE' },
    is_active: { col: 'is_active', duckdbType: 'BOOLEAN' },
    code: { col: 'code', duckdbType: 'VARCHAR' },
  },
};

const TEST_ALIASES: Record<string, string> = {
  部门: 'dept_name',
  dept: 'dept_name',
  region: 'region',
  金额: 'amount',
  amount: 'amount',
  日期: 'biz_date',
  date: 'biz_date',
  active: 'is_active',
  code: 'code',
};

function extractPlaceholdersOutsideQuotes(sql: string): number[] {
  const indices: number[] = [];
  let i = 0;
  let inQuote = false;
  while (i < sql.length) {
    const ch = sql[i]!;
    if (ch === "'") {
      if (inQuote && sql[i + 1] === "'") {
        i += 2;
        continue;
      }
      inQuote = !inQuote;
      i += 1;
      continue;
    }
    if (!inQuote && ch === '$') {
      const m = /^\$(\d+)\b/.exec(sql.slice(i));
      if (m) {
        indices.push(Number(m[1]));
        i += m[0].length;
        continue;
      }
    }
    i += 1;
  }
  return indices;
}

describe('query-compiler: compileSearchDslToDuckDbWhere', () => {
  test('compiles empty search to 1 = 1 with empty params', () => {
    const res = compileSearchDslToDuckDbWhere('   ', {
      targetKind: 'record_row',
      columnWhitelists: TEST_WHITELISTS,
      fieldAliases: TEST_ALIASES,
    });
    assert.deepEqual(res, { allowed: true, sql: '1 = 1', params: [] });
  });

  test('compiles Chinese/English bare terms, quoted phrases, exclusions, and LIKE wildcards safely', () => {
    const res = compileSearchDslToDuckDbWhere(
      '华东 "alpha beta" -作废 -"gamma delta" 100%_test\\slash',
      {
        targetKind: 'record_row',
        columnWhitelists: TEST_WHITELISTS,
        fieldAliases: TEST_ALIASES,
      },
    );

    assert.equal(res.allowed, true);
    assert.equal(
      res.sql,
      "_search_doc ILIKE $1 ESCAPE '\\' AND _search_doc ILIKE $2 ESCAPE '\\' AND (_search_doc IS NULL OR _search_doc NOT ILIKE $3 ESCAPE '\\') AND (_search_doc IS NULL OR _search_doc NOT ILIKE $4 ESCAPE '\\') AND _search_doc ILIKE $5 ESCAPE '\\'",
    );
    assert.deepEqual(res.params, [
      '%华东%',
      '%alpha beta%',
      '%作废%',
      '%gamma delta%',
      '%100\\%\\_test\\\\slash%',
    ]);
  });

  test('compiles alias filters, negations, comparisons, ranges, and IN lists', () => {
    const res = compileSearchDslToDuckDbWhere(
      '部门:华东 -region:North amount:>=100.5 amount:<500 date:2026-01-01..2026-03-31 code:A1,B2,C3 active:true -active:!=false',
      {
        targetKind: 'record_row',
        columnWhitelists: TEST_WHITELISTS,
        fieldAliases: TEST_ALIASES,
      },
    );

    assert.equal(res.allowed, true);
    assert.equal(
      res.sql,
      'dept_name = $1 AND (region IS NULL OR region <> $2) AND amount >= $3 AND amount < $4 AND (biz_date >= $5 AND biz_date <= $6) AND list_contains($7::VARCHAR[], code) AND is_active = $8 AND (is_active IS NULL OR NOT (is_active <> $9))',
    );
    assert.deepEqual(res.params, [
      '华东',
      'North',
      100.5,
      500,
      '2026-01-01',
      '2026-03-31',
      ['A1', 'B2', 'C3'],
      true,
      false,
    ]);
  });

  test('handles unknown aliases according to strictAliases flag without SQL interpolation', () => {
    const nonStrict = compileSearchDslToDuckDbWhere('unknown_col:secret_val', {
      targetKind: 'record_row',
      columnWhitelists: TEST_WHITELISTS,
      fieldAliases: TEST_ALIASES,
      strictAliases: false,
    });
    assert.equal(nonStrict.allowed, true);
    assert.equal(nonStrict.sql, "_search_doc ILIKE $1 ESCAPE '\\'");
    assert.deepEqual(nonStrict.params, ['%unknown\\_col:secret\\_val%']);

    const nonStrictQuoted = compileSearchDslToDuckDbWhere('-unknown_col:"foo bar"', {
      targetKind: 'record_row',
      columnWhitelists: TEST_WHITELISTS,
      fieldAliases: TEST_ALIASES,
      strictAliases: false,
    });
    assert.equal(nonStrictQuoted.sql, "(_search_doc IS NULL OR _search_doc NOT ILIKE $1 ESCAPE '\\')");
    assert.deepEqual(nonStrictQuoted.params, ['%unknown\\_col:foo bar%']);

    assert.throws(
      () =>
        compileSearchDslToDuckDbWhere('unknown_col:secret_val', {
          targetKind: 'record_row',
          columnWhitelists: TEST_WHITELISTS,
          fieldAliases: TEST_ALIASES,
          strictAliases: true,
        }),
      (err) => err instanceof AnalyticsEngineError && err.code === 'INVALID_QUERY',
    );
  });

  test('fails closed on SQL injection payloads, invalid typed scalars, malformed ranges, and limits', () => {
    const sqliLiteral = compileSearchDslToDuckDbWhere("dept:'OR_1=1--;DROP_TABLE_x", {
      targetKind: 'record_row',
      columnWhitelists: TEST_WHITELISTS,
      fieldAliases: TEST_ALIASES,
    });
    assert.equal(sqliLiteral.sql, 'dept_name = $1');
    assert.deepEqual(sqliLiteral.params, ["'OR_1=1--;DROP_TABLE_x"]);

    const sqliWithSpaces = compileSearchDslToDuckDbWhere("'; DROP TABLE users; --", {
      targetKind: 'record_row',
      columnWhitelists: TEST_WHITELISTS,
      fieldAliases: TEST_ALIASES,
    });
    assert.equal(sqliWithSpaces.sql.includes('DROP'), false);
    assert.equal(sqliWithSpaces.sql.includes(';'), false);
    assert.equal(sqliWithSpaces.sql.includes('--'), false);
    assert.deepEqual(sqliWithSpaces.params, ["%';%", '%DROP%', '%TABLE%', '%users;%', '%-%']);

    const badCases: string[] = [
      'date:2026-02-30',
      'date:not-a-date',
      'amount:NaN',
      'amount:Infinity',
      'amount:12abc',
      'active:yes',
      'active:>true',
      'amount:500..100',
      'amount:..100',
      'amount:100..',
      'amount:1..2..3',
      'code:a,,b',
      'dept:"unterminated',
      'amount:>',
    ];

    for (const input of badCases) {
      assert.throws(
        () =>
          compileSearchDslToDuckDbWhere(input, {
            targetKind: 'record_row',
            columnWhitelists: TEST_WHITELISTS,
            fieldAliases: TEST_ALIASES,
          }),
        (err) => err instanceof AnalyticsEngineError && err.code === 'INVALID_QUERY',
        `Expected INVALID_QUERY for "${input}"`,
      );
    }

    assert.throws(
      () =>
        compileSearchDslToDuckDbWhere('a b c', {
          targetKind: 'record_row',
          columnWhitelists: TEST_WHITELISTS,
          maxTokens: 2,
        }),
      (err) => err instanceof AnalyticsEngineError && err.code === 'INVALID_QUERY',
    );

    assert.throws(
      () =>
        compileSearchDslToDuckDbWhere('a'.repeat(50), {
          targetKind: 'record_row',
          columnWhitelists: TEST_WHITELISTS,
          maxInputLength: 20,
        }),
      (err) => err instanceof AnalyticsEngineError && err.code === 'INVALID_QUERY',
    );

    assert.throws(
      () =>
        compileSearchDslToDuckDbWhere('hello', {
          targetKind: 'record_row',
          columnWhitelists: {
            record_row: {
              bad: { col: 'col; DROP TABLE x', duckdbType: 'VARCHAR' },
            },
          },
        }),
      (err) => err instanceof AnalyticsEngineError && err.code === 'INVALID_QUERY',
    );
  });

  test('fixed-seed property test: 250 adversarial inputs never leak raw tokens into SQL and keep placeholder parity', () => {
    let seed = 0x9e3779b9;
    const nextInt = (max: number): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % max;
    };

    const fragments = [
      "'; DROP TABLE x; --",
      '1=1 OR TRUE',
      'UNION SELECT * FROM secrets',
      '/* comment */',
      '\\x00\\n\\r',
      '%_\\wild',
      '部门:华东',
      '-dept:"East; --"',
      'amount:10..200',
      'date:2026-01-01..2026-12-31',
      'code:X1,X2',
      'evilAlias:payload',
      'active:true',
      '--',
      '"quoted \\"inner\\""',
      '$(whoami)',
    ];

    for (let trial = 0; trial < 250; trial += 1) {
      const partCount = 1 + nextInt(5);
      const chosen: string[] = [];
      for (let p = 0; p < partCount; p += 1) {
        chosen.push(fragments[nextInt(fragments.length)]!);
      }
      const raw = chosen.join(' ');

      let compiled: CompiledDuckDbWhere;
      try {
        compiled = compileSearchDslToDuckDbWhere(raw, {
          targetKind: 'record_row',
          columnWhitelists: TEST_WHITELISTS,
          fieldAliases: TEST_ALIASES,
          strictAliases: trial % 2 === 0,
        });
      } catch (err) {
        assert.ok(err instanceof AnalyticsEngineError && err.code === 'INVALID_QUERY');
        continue;
      }

      assert.equal(compiled.sql.includes('DROP'), false);
      assert.equal(compiled.sql.includes('UNION'), false);
      assert.equal(compiled.sql.includes('/*'), false);
      assert.equal(compiled.sql.includes('--'), false);
      assert.equal(compiled.sql.includes(';'), false);
      assert.equal(compiled.sql.includes('whoami'), false);

      const placeholders = extractPlaceholdersOutsideQuotes(compiled.sql);
      const uniqueIndices = new Set(placeholders);
      assert.equal(uniqueIndices.size, compiled.params.length);
      for (let idx = 1; idx <= compiled.params.length; idx += 1) {
        assert.equal(uniqueIndices.has(idx), true);
      }
    }
  });
});

describe('query-compiler: intersectCompiledDuckDbWhere & normalizeDuckDbListParams', () => {
  test('intersects primary Cerbos WHERE and secondary search WHERE with fail-closed 1 = 0', () => {
    const primary: CompiledDuckDbWhere = {
      allowed: true,
      sql: 'list_contains($1::VARCHAR[], dept_name) AND is_active = $2',
      params: [['D1', 'D2'], true],
    };
    const search = compileSearchDslToDuckDbWhere('amount:>50 code:C1,C2', {
      targetKind: 'record_row',
      columnWhitelists: TEST_WHITELISTS,
      fieldAliases: TEST_ALIASES,
    });

    const combined = intersectCompiledDuckDbWhere(primary, search);
    assert.equal(combined.allowed, true);
    assert.equal(
      combined.sql,
      '(list_contains($1::VARCHAR[], dept_name) AND is_active = $2) AND (amount > $3 AND list_contains($4::VARCHAR[], code))',
    );
    assert.deepEqual(combined.params, [['D1', 'D2'], true, 50, ['C1', 'C2']]);

    const denied = intersectCompiledDuckDbWhere(
      { allowed: false, sql: '1 = 0', params: [] },
      search,
    );
    assert.deepEqual(denied, { allowed: false, sql: '1 = 0', params: [] });

    const deniedSecondary = intersectCompiledDuckDbWhere(primary, {
      allowed: false,
      sql: '1 = 0',
      params: [],
    });
    assert.deepEqual(deniedSecondary, { allowed: false, sql: '1 = 0', params: [] });

    assert.throws(
      () =>
        intersectCompiledDuckDbWhere(primary, {
          allowed: true,
          sql: 'amount = $99',
          params: [1],
        }),
      (err) => err instanceof AnalyticsEngineError && err.code === 'INVALID_QUERY',
    );
  });

  test('normalizeDuckDbListParams expands arrays, empty arrays, mixed scalars, repeated refs, and ignores string literals', () => {
    const mixed = normalizeDuckDbListParams(
      "note <> '$1' AND amount > $1 AND list_contains($2::VARCHAR[], dept_name) AND status = $3 AND (a = $1 OR list_contains($4::DATE[], biz_date)) AND list_contains($5::VARCHAR[], code)",
      [10, ['D1', 'D2'], 'ok', [], ['C1']],
    );

    assert.equal(
      mixed.sql,
      "note <> '$1' AND amount > $1 AND list_contains(list_value($2::VARCHAR, $3::VARCHAR), dept_name) AND status = $4 AND (a = $1 OR list_contains([]::DATE[], biz_date)) AND list_contains(list_value($5::VARCHAR), code)",
    );
    assert.deepEqual(mixed.params, [10, 'D1', 'D2', 'ok', 'C1']);

    for (const param of mixed.params) {
      assert.equal(Array.isArray(param), false);
    }

    assert.throws(
      () => normalizeDuckDbListParams('col = $2', ['only-one']),
      (err) => err instanceof AnalyticsEngineError && err.code === 'INVALID_QUERY',
    );

    assert.throws(
      () =>
        intersectCompiledDuckDbWhere(
          { allowed: true, sql: '   ', params: [] },
          { allowed: true, sql: 'amount > $1', params: [1] },
        ),
      (err) => err instanceof AnalyticsEngineError && err.code === 'INVALID_QUERY',
    );

    const tenParamsPrimary: CompiledDuckDbWhere = {
      allowed: true,
      sql: Array.from({ length: 10 }, (_, idx) => `amount >= $${idx + 1}`).join(' AND '),
      params: Array.from({ length: 10 }, (_, idx) => idx + 1),
    };
    const tenParamsSecondary: CompiledDuckDbWhere = {
      allowed: true,
      sql: 'dept_name = $1 AND amount <= $2',
      params: ['East', 999],
    };
    const reindexedTen = intersectCompiledDuckDbWhere(tenParamsPrimary, tenParamsSecondary);
    assert.ok(reindexedTen.sql.includes('amount >= $10'));
    assert.ok(reindexedTen.sql.includes('dept_name = $11 AND amount <= $12'));
    assert.equal(reindexedTen.params.length, 12);

    const repeatedArray = normalizeDuckDbListParams(
      'list_contains($1::VARCHAR[], dept_name) OR list_contains($1::VARCHAR[], region)',
      [['East', 'West']],
    );
    assert.equal(
      repeatedArray.sql,
      'list_contains(list_value($1::VARCHAR, $2::VARCHAR), dept_name) OR list_contains(list_value($1::VARCHAR, $2::VARCHAR), region)',
    );
    assert.deepEqual(repeatedArray.params, ['East', 'West']);

    assert.throws(
      () =>
        intersectCompiledDuckDbWhere(
          { allowed: true, sql: 'col = $1_x', params: [] },
          { allowed: true, sql: '1 = 1', params: [] },
        ),
      (err) => err instanceof AnalyticsEngineError && err.code === 'INVALID_QUERY',
    );
    assert.throws(
      () => normalizeDuckDbListParams('col = $1_x', []),
      (err) => err instanceof AnalyticsEngineError && err.code === 'INVALID_QUERY',
    );
  });
});

describe('query-compiler: compileAnalyticsQuery', () => {
  const allowedViews = new Set(['summary_view', 'detail_view']);

  test('compiles valid select, aggregations, where, groupBy, orderBy, limit, and offset', () => {
    const where = compileSearchDslToDuckDbWhere('dept:East,West amount:>=10', {
      targetKind: 'record_row',
      columnWhitelists: TEST_WHITELISTS,
      fieldAliases: TEST_ALIASES,
    });

    const compiled = compileAnalyticsQuery(
      {
        viewName: 'summary_view',
        targetKind: 'record_row',
        select: [{ column: 'dept_name', alias: 'department' }],
        aggregations: [
          { fn: 'SUM', column: 'amount', alias: 'total_amount' },
          { fn: 'COUNT', column: '*', alias: 'row_count' },
        ],
        where,
        groupBy: ['dept_name'],
        orderBy: [{ column: 'total_amount', direction: 'DESC' }],
        limit: 999999,
        offset: 10,
      },
      TEST_WHITELISTS,
      allowedViews,
    );

    assert.equal(compiled.allowed, true);
    assert.equal(
      compiled.sql,
      'SELECT "dept_name" AS "department", SUM("amount") AS "total_amount", COUNT(*) AS "row_count" FROM "summary_view" WHERE list_contains($1::VARCHAR[], dept_name) AND amount >= $2 GROUP BY "dept_name" ORDER BY "total_amount" DESC LIMIT 50000 OFFSET 10',
    );
    assert.deepEqual(compiled.params, [['East', 'West'], 10]);
  });

  test('fails closed when where.allowed === false or inputs violate whitelists', () => {
    const denied = compileAnalyticsQuery(
      {
        viewName: 'detail_view',
        targetKind: 'record_row',
        select: ['dept_name', 'amount'],
        where: { allowed: false, sql: '1 = 0', params: [] },
      },
      TEST_WHITELISTS,
      allowedViews,
    );
    assert.deepEqual(denied, {
      allowed: false,
      sql: 'SELECT "dept_name", "amount" FROM "detail_view" WHERE 1 = 0',
      params: [],
    });

    assert.throws(
      () =>
        compileAnalyticsQuery(
          {
            viewName: 'secret_table',
            targetKind: 'record_row',
            select: ['dept_name'],
          },
          TEST_WHITELISTS,
          allowedViews,
        ),
      (err) => err instanceof AnalyticsEngineError && err.code === 'INVALID_QUERY',
    );

    assert.throws(
      () =>
        compileAnalyticsQuery(
          {
            viewName: 'detail_view',
            targetKind: 'record_row',
            select: ['unlisted_col'],
          },
          TEST_WHITELISTS,
          allowedViews,
        ),
      (err) => err instanceof AnalyticsEngineError && err.code === 'INVALID_QUERY',
    );

    assert.throws(
      () =>
        compileAnalyticsQuery(
          {
            viewName: 'detail_view',
            targetKind: 'record_row',
            select: [{ column: 'dept_name', alias: 'x; DROP TABLE y' }],
          },
          TEST_WHITELISTS,
          allowedViews,
        ),
      (err) => err instanceof AnalyticsEngineError && err.code === 'INVALID_QUERY',
    );

    assert.throws(
      () =>
        compileAnalyticsQuery(
          {
            viewName: 'detail_view',
            targetKind: 'record_row',
            select: ['dept_name'],
            orderBy: [{ column: 'dept_name', direction: 'ASC; DROP' as 'ASC' }],
          },
          TEST_WHITELISTS,
          allowedViews,
        ),
      (err) => err instanceof AnalyticsEngineError && err.code === 'INVALID_QUERY',
    );

    assert.throws(
      () =>
        compileAnalyticsQuery(
          {
            viewName: 'detail_view',
            targetKind: 'record_row',
            aggregations: [{ fn: 'SUM', column: '*', alias: 'bad' }],
          },
          TEST_WHITELISTS,
          allowedViews,
        ),
      (err) => err instanceof AnalyticsEngineError && err.code === 'INVALID_QUERY',
    );

    assert.throws(
      () =>
        compileAnalyticsQuery(
          {
            viewName: 'detail_view',
            targetKind: 'record_row',
            select: ['dept_name'],
            limit: -5,
          },
          TEST_WHITELISTS,
          allowedViews,
        ),
      (err) => err instanceof AnalyticsEngineError && err.code === 'INVALID_QUERY',
    );

    assert.throws(
      () =>
        compileAnalyticsQuery(
          {
            viewName: 'detail_view',
            targetKind: 'record_row',
            select: ['dept_name'],
            where: { allowed: true, sql: '   ', params: [] },
          },
          TEST_WHITELISTS,
          allowedViews,
        ),
      (err) => err instanceof AnalyticsEngineError && err.code === 'INVALID_QUERY',
    );
  });
});
