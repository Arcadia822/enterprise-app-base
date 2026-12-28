import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  buildOrgParentIndex,
  clampBusinessDateToToday,
  computeIsoCalendarDaysDiff,
  getTodayIsoDate,
  isDisallowedOrgLabel,
  isFutureBusinessDate,
  isValidIsoMonth,
  parseValidIsoDate,
  resolveLatestBusinessDay,
  resolveOrgParentChain,
  resolveOrgParentLabel,
  trimTrailingZeroFutureMonths,
  type OrgParentNodeInput,
} from '../src/index.ts';

describe('Business date future-contamination guard helpers (@local-bi/bi-shell)', () => {
  test('parseValidIsoDate and isValidIsoMonth reject malformed and non-existent calendar dates', () => {
    assert.equal(parseValidIsoDate('2026-06-15'), '2026-06-15');
    assert.equal(parseValidIsoDate('  2024-02-29  '), '2024-02-29'); // leap year
    assert.equal(parseValidIsoDate('2026-02-29'), null); // non-leap year
    assert.equal(parseValidIsoDate('2026-02-30'), null);
    assert.equal(parseValidIsoDate('2026-13-01'), null);
    assert.equal(parseValidIsoDate('2026-00-10'), null);
    assert.equal(parseValidIsoDate('2026/06/15'), null);
    assert.equal(parseValidIsoDate(''), null);
    assert.equal(parseValidIsoDate(null), null);
    assert.equal(parseValidIsoDate(undefined), null);

    assert.equal(isValidIsoMonth('2026-01'), true);
    assert.equal(isValidIsoMonth(' 2026-12 '), true);
    assert.equal(isValidIsoMonth('2026-00'), false);
    assert.equal(isValidIsoMonth('2026-13'), false);
    assert.equal(isValidIsoMonth('2026-06-01'), false);
    assert.equal(isValidIsoMonth(null), false);
  });

  test('getTodayIsoDate formats UTC, timezone, and fixed offset dates accurately across midnight boundaries', () => {
    // 2026-06-15T20:30:00Z -> UTC: 2026-06-15, Asia/Shanghai (+8): 2026-06-16, America/New_York (-4): 2026-06-15
    const instant = new Date('2026-06-15T20:30:00Z');
    assert.equal(getTodayIsoDate({ now: instant, useUtc: true }), '2026-06-15');
    assert.equal(getTodayIsoDate({ now: instant, timeZone: 'UTC' }), '2026-06-15');
    assert.equal(getTodayIsoDate({ now: instant, timeZone: 'Asia/Shanghai' }), '2026-06-16');
    assert.equal(getTodayIsoDate({ now: instant, timeZone: 'America/New_York' }), '2026-06-15');
    assert.equal(getTodayIsoDate({ now: instant, utcOffsetMinutes: 480 }), '2026-06-16');
    assert.equal(getTodayIsoDate({ now: instant, utcOffsetMinutes: -300 }), '2026-06-15');
    assert.equal(getTodayIsoDate({ now: new Date('invalid') }), '');
  });

  test('computeIsoCalendarDaysDiff handles leap years, reverse ranges, and invalid inputs safely', () => {
    assert.equal(computeIsoCalendarDaysDiff('2026-06-15', '2026-06-15'), 0);
    assert.equal(computeIsoCalendarDaysDiff('2026-06-15', '2026-06-20'), 5);
    assert.equal(computeIsoCalendarDaysDiff('2026-06-20', '2026-06-15'), -5);
    assert.equal(computeIsoCalendarDaysDiff('2024-02-28', '2024-03-01'), 2);
    assert.equal(computeIsoCalendarDaysDiff('2026-03-07', '2026-03-09'), 2); // across US DST transition
    assert.equal(computeIsoCalendarDaysDiff('invalid', '2026-06-15'), null);
    assert.equal(computeIsoCalendarDaysDiff('2026-06-15', null), null);
  });

  test('clampBusinessDateToToday and isFutureBusinessDate guard against future and invalid business dates', () => {
    const opts = { todayIso: '2026-06-15' };
    assert.equal(clampBusinessDateToToday('2026-06-10', opts), '2026-06-10');
    assert.equal(clampBusinessDateToToday('2026-06-15', opts), '2026-06-15');
    assert.equal(clampBusinessDateToToday('2026-12-31', opts), '2026-06-15');
    assert.equal(clampBusinessDateToToday('2028-01-01', opts), '2026-06-15');
    assert.equal(clampBusinessDateToToday('2026-02-30', opts), '');
    assert.equal(clampBusinessDateToToday(undefined, opts), '');

    assert.equal(isFutureBusinessDate('2026-06-15', opts), false);
    assert.equal(isFutureBusinessDate('2026-06-16', opts), true);
    assert.equal(isFutureBusinessDate('not-a-date', opts), false);

    // Optional distant future-year fixture preservation
    assert.equal(
      clampBusinessDateToToday('2099-12-14', {
        todayIso: '2026-06-15',
        allowFutureFixtureYear: true,
      }),
      '2099-12-14',
    );
    // Same-year future date is still clamped even when allowFutureFixtureYear is true
    assert.equal(
      clampBusinessDateToToday('2026-12-31', {
        todayIso: '2026-06-15',
        allowFutureFixtureYear: true,
      }),
      '2026-06-15',
    );
    assert.equal(
      isFutureBusinessDate('2099-12-14', {
        todayIso: '2026-06-15',
        allowFutureFixtureYear: true,
      }),
      false,
    );
  });

  test('resolveLatestBusinessDay never lets future dates poison latestBusinessDay and never fabricates todayIso', () => {
    // Ignores future dates in actualDates and returns max valid date <= todayIso
    assert.equal(
      resolveLatestBusinessDay({
        actualDates: ['2026-06-01', '2026-06-14', '2026-07-01', '2027-01-15', 'invalid'],
        todayIso: '2026-06-15',
      }),
      '2026-06-14',
    );

    // When all actualDates are in the future, never fabricates todayIso; uses fallback <= todayIso
    assert.equal(
      resolveLatestBusinessDay({
        actualDates: ['2026-06-20', '2026-09-01'],
        fallbackDates: ['2026-05-30', '2026-06-12', '2026-08-01'],
        todayIso: '2026-06-15',
      }),
      '2026-06-12',
    );

    // When all actualDates and fallbackDates are in the future (real mode), returns ''
    assert.equal(
      resolveLatestBusinessDay({
        actualDates: ['2026-06-20'],
        fallbackLatestDate: '2026-06-25',
        todayIso: '2026-06-15',
      }),
      '',
    );

    // Future-year test fixture mode respects explicit fallbackLatestDate ceiling
    assert.equal(
      resolveLatestBusinessDay({
        actualDates: ['2099-12-08', '2099-12-10', '2099-12-25'],
        fallbackLatestDate: '2099-12-14',
        todayIso: '2026-06-15',
        allowFutureFixtureYear: true,
      }),
      '2099-12-10',
    );
  });

  test('trimTrailingZeroFutureMonths trims trailing zero-activity future months while retaining active and past months', () => {
    const series = [
      { month: '2026-04', amount: 100 },
      { month: '2026-05', amount: 0 },
      { month: '2026-06', amount: 250 },
      { month: '2026-07', amount: 0 },
      { month: '2027-01', amount: 0 },
    ];

    const trimmed = trimTrailingZeroFutureMonths(series, {
      todayIso: '2026-06-15',
      hasActivity: (pt) => pt.amount !== 0,
    });
    assert.deepEqual(
      trimmed.map((p) => p.month),
      ['2026-04', '2026-05', '2026-06'],
    );

    // Keeps past zero months <= todayMonth when maxActualMonth is omitted
    const pastZeros = [
      { month: '2026-04', amount: 50 },
      { month: '2026-05', amount: 0 },
      { month: '2026-06', amount: 0 },
      { month: '2026-07', amount: 0 },
    ];
    assert.deepEqual(
      trimTrailingZeroFutureMonths(pastZeros, {
        todayIso: '2026-06-15',
        hasActivity: (pt) => pt.amount !== 0,
      }).map((p) => p.month),
      ['2026-04', '2026-05', '2026-06'],
    );

    // Respects maxActualMonth cap when earlier than todayMonth
    assert.deepEqual(
      trimTrailingZeroFutureMonths(pastZeros, {
        todayIso: '2026-06-15',
        maxActualMonth: '2026-05',
        hasActivity: (pt) => pt.amount !== 0,
      }).map((p) => p.month),
      ['2026-04', '2026-05'],
    );

    assert.deepEqual(
      trimTrailingZeroFutureMonths([], {
        todayIso: '2026-06-15',
        hasActivity: () => false,
      }),
      [],
    );
  });
});

describe('Generic org-tree parent-node resolution helpers (@local-bi/bi-shell)', () => {
  const SAMPLE_ORG_NODES: readonly OrgParentNodeInput[] = [
    { id: 'hq', label: 'Group HQ', labelEn: 'Group HQ', parentId: null, level: 0 },
    { id: 'eng', label: 'Engineering', labelEn: 'Engineering', parentId: 'hq', level: 1, aliases: ['R&D'] },
    { id: 'sales', label: 'Sales', labelEn: 'Sales', parentId: 'hq', level: 1 },
    { id: 'eng-ops', label: 'Operations', labelEn: 'Eng Ops', parentId: 'eng', level: 2 },
    { id: 'sales-ops', label: 'Operations', labelEn: 'Sales Ops', parentId: 'sales', level: 2 },
    { id: 'eng-core', label: 'Core Platform', labelEn: 'Core Platform', parentId: 'eng-ops', level: 3 },
    { id: 'orphan', label: 'Detached Unit', parentId: 'missing-parent', level: 1 },
  ];

  test('resolves multi-level parent chain, root, depth, and unambiguous alias lookup', () => {
    const index = buildOrgParentIndex(SAMPLE_ORG_NODES);
    assert.deepEqual(
      index.roots.map((n) => n.id),
      ['hq', 'orphan'],
    );

    const core = resolveOrgParentChain('eng-core', index);
    assert.equal(core.node?.id, 'eng-core');
    assert.equal(core.parent?.id, 'eng-ops');
    assert.equal(core.root?.id, 'hq');
    assert.equal(core.depth, 3);
    assert.equal(core.cycleDetected, false);
    assert.equal(core.usedRootFallback, false);
    assert.deepEqual(
      core.ancestors.map((n) => n.id),
      ['hq', 'eng', 'eng-ops'],
    );
    assert.deepEqual(
      core.chain.map((n) => n.id),
      ['hq', 'eng', 'eng-ops', 'eng-core'],
    );

    // Unambiguous alias lookup succeeds (case-insensitive)
    const byAlias = resolveOrgParentChain('r&d', index);
    assert.equal(byAlias.node?.id, 'eng');
    assert.equal(byAlias.parent?.id, 'hq');

    // Ambiguous bare label ('Operations' belongs to both eng-ops and sales-ops) fails closed
    const ambiguous = resolveOrgParentChain('Operations', index);
    assert.equal(ambiguous.node, null);
    assert.equal(ambiguous.depth, -1);

    // Root node has null parent and depth 0
    const rootRes = resolveOrgParentChain('hq', index);
    assert.equal(rootRes.node?.id, 'hq');
    assert.equal(rootRes.parent, null);
    assert.equal(rootRes.root?.id, 'hq');
    assert.equal(rootRes.depth, 0);
  });

  test('handles missing parents, optional root fallback, and cycles safely without infinite loops', () => {
    const index = buildOrgParentIndex(SAMPLE_ORG_NODES);

    // Orphan node without fallbackWhenParentMissing stays parentless
    const orphanDefault = resolveOrgParentChain('orphan', index, { fallbackRootId: 'hq' });
    assert.equal(orphanDefault.parent, null);
    assert.equal(orphanDefault.root?.id, 'orphan');
    assert.equal(orphanDefault.usedRootFallback, false);

    // Orphan node with fallbackWhenParentMissing resolves fallback root
    const orphanFallback = resolveOrgParentChain('orphan', index, {
      fallbackRootId: 'hq',
      fallbackWhenParentMissing: true,
    });
    assert.equal(orphanFallback.parent?.id, 'hq');
    assert.equal(orphanFallback.root?.id, 'hq');
    assert.equal(orphanFallback.depth, 1);
    assert.equal(orphanFallback.usedRootFallback, true);

    // Unresolved target with fallbackRootId returns fallback root cleanly
    const missing = resolveOrgParentChain('does-not-exist', index, { fallbackRootId: 'hq' });
    assert.equal(missing.node, null);
    assert.equal(missing.parent?.id, 'hq');
    assert.equal(missing.root?.id, 'hq');
    assert.equal(missing.usedRootFallback, true);

    // Cycle safety: A -> B -> A must terminate and report cycleDetected=true
    const cyclicNodes: OrgParentNodeInput[] = [
      { id: 'a', label: 'Node A', parentId: 'b' },
      { id: 'b', label: 'Node B', parentId: 'a' },
    ];
    const cyclicRes = resolveOrgParentChain('a', cyclicNodes);
    assert.equal(cyclicRes.node?.id, 'a');
    assert.equal(cyclicRes.parent?.id, 'b');
    assert.equal(cyclicRes.cycleDetected, true);
    assert.deepEqual(
      cyclicRes.chain.map((n) => n.id),
      ['b', 'a'],
    );
  });

  test('resolveOrgParentLabel and isDisallowedOrgLabel are strictly domain-agnostic with deterministic precedence', () => {
    const patterns = [/placeholder/gi, /\btest-root\b/i];
    // Global regex must not suffer lastIndex drift across repeated calls
    assert.equal(isDisallowedOrgLabel('Placeholder Corp', patterns), true);
    assert.equal(isDisallowedOrgLabel('Placeholder Corp', patterns), true);
    assert.equal(isDisallowedOrgLabel('Acme Group', patterns), false);
    assert.equal(isDisallowedOrgLabel('Acme Group'), false);

    // Tree parentNode wins over rawLabel and rootFallbackLabel
    assert.deepEqual(
      resolveOrgParentLabel({
        parentNode: { label: '工程研发', labelEn: 'Engineering' },
        rawLabel: 'Raw Fallback',
        rootFallbackLabel: 'Root Org',
        disallowedPatterns: patterns,
      }),
      { parentLabel: '工程研发', parentLabelEn: 'Engineering' },
    );

    // Strips disallowed rawLabel and falls back to caller-provided rootFallbackLabel
    assert.deepEqual(
      resolveOrgParentLabel({
        rawLabel: 'Placeholder HQ',
        rawLabelEn: 'Test-Root HQ',
        rootFallbackLabel: '集团总部',
        rootFallbackLabelEn: 'Group HQ',
        disallowedPatterns: patterns,
      }),
      { parentLabel: '集团总部', parentLabelEn: 'Group HQ' },
    );

    // Never fabricates hardcoded company names when all inputs are empty or disallowed
    assert.deepEqual(
      resolveOrgParentLabel({
        rawLabel: 'Placeholder HQ',
        disallowedPatterns: patterns,
      }),
      { parentLabel: '', parentLabelEn: '' },
    );

    // Respects fallbackEnToPrimary=false
    assert.deepEqual(
      resolveOrgParentLabel({
        parentNode: { label: '工程研发' },
        fallbackEnToPrimary: false,
      }),
      { parentLabel: '工程研发', parentLabelEn: '' },
    );
  });
});
