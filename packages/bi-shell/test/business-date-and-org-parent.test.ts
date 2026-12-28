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

  test('getTodayIsoDate formats UTC, timezone, fixed offset, and invalid timezone fallback accurately', () => {
    // 2026-06-15T20:30:00Z -> UTC: 2026-06-15, Asia/Shanghai (+8): 2026-06-16, America/New_York (-4): 2026-06-15
    const instant = new Date('2026-06-15T20:30:00Z');
    assert.equal(getTodayIsoDate({ now: instant, useUtc: true }), '2026-06-15');
    assert.equal(getTodayIsoDate({ now: instant, timeZone: 'UTC' }), '2026-06-15');
    assert.equal(getTodayIsoDate({ now: instant, timeZone: 'Asia/Shanghai' }), '2026-06-16');
    assert.equal(getTodayIsoDate({ now: instant, timeZone: 'America/New_York' }), '2026-06-15');
    assert.equal(getTodayIsoDate({ now: instant, utcOffsetMinutes: 480 }), '2026-06-16');
    assert.equal(getTodayIsoDate({ now: instant, utcOffsetMinutes: -300 }), '2026-06-15');
    // Invalid timezone falls back gracefully to utcOffsetMinutes / useUtc without throwing
    assert.equal(
      getTodayIsoDate({ now: instant, timeZone: 'Invalid/No_Such_Zone', useUtc: true }),
      '2026-06-15',
    );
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

  test('clampBusinessDateToToday and isFutureBusinessDate guard against future, invalid dates, and invalid explicit todayIso', () => {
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

    // Invalid explicit todayIso must fail closed (never fall open to system clock or allow unverified dates through)
    assert.equal(clampBusinessDateToToday('2026-06-15', { todayIso: '2026-02-30' }), '');
    assert.equal(isFutureBusinessDate('2026-06-15', { todayIso: '2026-02-30' }), true);
    assert.deepEqual(
      ['2026-06-01', '2099-01-01'].filter((d) => !isFutureBusinessDate(d, { todayIso: '2026-02-30' })),
      [],
    );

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

  test('resolveLatestBusinessDay never lets future dates poison latestBusinessDay and fails closed on invalid todayIso', () => {
    // Ignores future dates in actualDates and returns max valid date <= todayIso
    assert.equal(
      resolveLatestBusinessDay({
        actualDates: ['2026-06-01', '2026-06-14', '2026-07-01', '2027-01-15', 'invalid'],
        todayIso: '2026-06-15',
      }),
      '2026-06-14',
    );

    // Fails closed when explicit todayIso is invalid
    assert.equal(
      resolveLatestBusinessDay({
        actualDates: ['2026-06-14'],
        todayIso: '2026-02-30',
      }),
      '',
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

  test('trimTrailingZeroFutureMonths trims trailing zeros in both real and fixture modes and honors maxActualMonth', () => {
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

    // Fixture mode respects maxActualMonth and trims trailing zero future-year months beyond cap
    const futureFixtureSeries = [
      { month: '2099-01', amount: 1 },
      { month: '2099-02', amount: 0 },
      { month: '2099-12', amount: 0 },
    ];
    assert.deepEqual(
      trimTrailingZeroFutureMonths(futureFixtureSeries, {
        todayIso: '2026-06-15',
        maxActualMonth: '2099-01',
        allowFutureFixtureYear: true,
        hasActivity: (pt) => pt.amount !== 0,
      }).map((p) => p.month),
      ['2099-01'],
    );
    assert.deepEqual(
      trimTrailingZeroFutureMonths(futureFixtureSeries, {
        todayIso: '2026-06-15',
        maxActualMonth: '2099-06',
        allowFutureFixtureYear: true,
        hasActivity: (pt) => pt.amount !== 0,
      }).map((p) => p.month),
      ['2099-01', '2099-02'],
    );

    // Invalid explicit todayIso trims trailing zeros deterministically without reading system clock
    assert.deepEqual(
      trimTrailingZeroFutureMonths(pastZeros, {
        todayIso: '2026-02-30',
        hasActivity: (pt) => pt.amount !== 0,
      }).map((p) => p.month),
      ['2026-04'],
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

  test('resolves multi-level parent chain, root, depth, exact case-sensitive IDs, and fails closed on ambiguity', () => {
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
    assert.equal(core.ambiguous, false);
    assert.equal(core.truncated, false);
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

    // Ambiguous bare label ('Operations') fails closed EVEN when fallbackRootId + fallbackWhenParentMissing are passed
    const ambiguous = resolveOrgParentChain('Operations', index, {
      fallbackRootId: 'hq',
      fallbackWhenParentMissing: true,
    });
    assert.equal(ambiguous.node, null);
    assert.equal(ambiguous.parent, null);
    assert.equal(ambiguous.root, null);
    assert.equal(ambiguous.usedRootFallback, false);
    assert.equal(ambiguous.ambiguous, true);
    assert.equal(ambiguous.depth, -1);

    // Case-colliding IDs ('Ab' vs 'ab'): exact match wins; different case ('AB') fails closed as ambiguous
    // AND an ambiguous parentId ('AB') fails closed (never falls back to fallbackRootId or claims to be a root)
    const caseNodes: OrgParentNodeInput[] = [
      { id: 'hq', label: 'HQ', parentId: null },
      { id: 'Ab', label: 'Upper Ab', parentId: 'hq' },
      { id: 'ab', label: 'Lower ab', parentId: 'hq' },
      { id: 'child-of-Ab', label: 'Child', parentId: 'Ab' },
      { id: 'child-of-ambig', label: 'Ambig Child', parentId: 'AB' },
    ];
    const caseIdx = buildOrgParentIndex(caseNodes);
    assert.equal(caseIdx.resolveNode('Ab')?.id, 'Ab');
    assert.equal(caseIdx.resolveNode('ab')?.id, 'ab');
    assert.equal(caseIdx.resolveNode('AB'), null);
    assert.equal(caseIdx.ambiguousParentIds.has('child-of-ambig'), true);
    assert.equal(
      caseIdx.roots.some((r) => r.id === 'child-of-ambig'),
      false,
    );
    const childCase = resolveOrgParentChain('child-of-Ab', caseIdx);
    assert.equal(childCase.parent?.id, 'Ab');
    const ambiguousCase = resolveOrgParentChain('AB', caseIdx);
    assert.equal(ambiguousCase.ambiguous, true);
    assert.equal(ambiguousCase.node, null);
    const ambiguousParentRes = resolveOrgParentChain('child-of-ambig', caseIdx, {
      fallbackRootId: 'hq',
      fallbackWhenParentMissing: true,
    });
    assert.equal(ambiguousParentRes.node?.id, 'child-of-ambig');
    assert.equal(ambiguousParentRes.parent, null);
    assert.equal(ambiguousParentRes.root, null);
    assert.equal(ambiguousParentRes.ambiguous, true);
    assert.equal(ambiguousParentRes.usedRootFallback, false);
  });

  test('handles missing parents, opt-in root fallback, maxDepth truncation, and cycles safely', () => {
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

    // Unresolved target respects fallbackWhenParentMissing (off by default, opt-in when true)
    const missingDefault = resolveOrgParentChain('does-not-exist', index, { fallbackRootId: 'hq' });
    assert.equal(missingDefault.node, null);
    assert.equal(missingDefault.parent, null);
    assert.equal(missingDefault.root, null);
    assert.equal(missingDefault.usedRootFallback, false);
    assert.equal(missingDefault.ambiguous, false);

    const missingWithFallback = resolveOrgParentChain('does-not-exist', index, {
      fallbackRootId: 'hq',
      fallbackWhenParentMissing: true,
    });
    assert.equal(missingWithFallback.node, null);
    assert.equal(missingWithFallback.parent?.id, 'hq');
    assert.equal(missingWithFallback.root?.id, 'hq');
    assert.deepEqual(missingWithFallback.ancestors, []);
    assert.deepEqual(missingWithFallback.chain, []);
    assert.equal(missingWithFallback.depth, -1);
    assert.equal(missingWithFallback.usedRootFallback, true);

    // maxDepth truncation sets truncated=true and root=null (never mislabels intermediate node as root)
    const truncatedRes = resolveOrgParentChain('eng-core', index, { maxDepth: 1 });
    assert.equal(truncatedRes.node?.id, 'eng-core');
    assert.equal(truncatedRes.parent?.id, 'eng-ops');
    assert.equal(truncatedRes.root, null);
    assert.equal(truncatedRes.truncated, true);
    assert.equal(truncatedRes.cycleDetected, false);
    assert.equal(truncatedRes.depth, 1);

    // Cycle safety: A -> B -> A terminates and reports cycleDetected=true, root=null
    const cyclicNodes: OrgParentNodeInput[] = [
      { id: 'a', label: 'Node A', parentId: 'b' },
      { id: 'b', label: 'Node B', parentId: 'a' },
    ];
    const cyclicRes = resolveOrgParentChain('a', cyclicNodes);
    assert.equal(cyclicRes.node?.id, 'a');
    assert.equal(cyclicRes.parent?.id, 'b');
    assert.equal(cyclicRes.root, null);
    assert.equal(cyclicRes.cycleDetected, true);
    assert.equal(cyclicRes.truncated, false);
    assert.deepEqual(
      cyclicRes.chain.map((n) => n.id),
      ['b', 'a'],
    );
  });

  test('resolveOrgParentLabel prevents cross-source mixing and isDisallowedOrgLabel preserves RegExp.lastIndex', () => {
    const globalRe = /placeholder/gi;
    const patterns = [globalRe, /\btest-root\b/i];
    globalRe.lastIndex = 3;
    assert.equal(isDisallowedOrgLabel('Placeholder Corp', patterns), true);
    assert.equal(globalRe.lastIndex, 3); // preserved, never left mutated
    assert.equal(isDisallowedOrgLabel('Placeholder Corp', patterns), true);
    assert.equal(isDisallowedOrgLabel('Acme Group', patterns), false);
    assert.equal(isDisallowedOrgLabel('Acme Group'), false);

    // Tree parentNode wins and NEVER mixes in rawLabelEn or rootFallbackLabelEn from another org
    assert.deepEqual(
      resolveOrgParentLabel({
        parentNode: { label: '工程研发' },
        rawLabelEn: 'Sales',
        rootFallbackLabelEn: 'Group HQ',
        disallowedPatterns: patterns,
      }),
      { parentLabel: '工程研发', parentLabelEn: '工程研发' },
    );

    assert.deepEqual(
      resolveOrgParentLabel({
        parentNode: { label: '工程研发' },
        rawLabelEn: 'Sales',
        fallbackEnToPrimary: false,
      }),
      { parentLabel: '工程研发', parentLabelEn: '' },
    );

    // Tree parentNode with both labels
    assert.deepEqual(
      resolveOrgParentLabel({
        parentNode: { label: '工程研发', labelEn: 'Engineering' },
        rawLabel: 'Raw Fallback',
        rootFallbackLabel: 'Root Org',
        disallowedPatterns: patterns,
      }),
      { parentLabel: '工程研发', parentLabelEn: 'Engineering' },
    );

    // Strips disallowed rawLabel and falls back cleanly to caller-provided rootFallbackLabel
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
  });
});
