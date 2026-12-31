import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  resolveEffectiveRouteVariant,
  resolveEffectiveRouteVariants,
  routeDeclaresVariant,
  shouldClampRememberedVariant,
  type RouteVariantSchema,
  type RouteVariantSchemaMap,
} from '../src/index.ts';
import * as routingMod from '../src/routing/route-state.ts';
import * as shellMod from '../src/shell.ts';

type SampleRouteId =
  | 'route-a'
  | 'route-b'
  | 'route-c'
  | 'route-d'
  | 'route-date-only'
  | 'route-expense-only'
  | 'route-no-variants'
  | 'route-omitted-variants';

type SampleVariantKey = 'bu' | 'dateRange' | 'periodExpense';

interface SampleDateRangeState {
  readonly preset: 'all' | 'last_30d' | 'custom';
  readonly startDate: string;
  readonly endDate: string;
}

type SamplePeriodExpenseMode = 'cash' | 'amortized';

interface SampleSharedVariants {
  readonly bu: string;
  readonly dateRange: SampleDateRangeState;
  readonly periodExpense: SamplePeriodExpenseMode;
}

const SAMPLE_ROUTE_SCHEMAS: RouteVariantSchemaMap<SampleRouteId, SampleVariantKey> = {
  'route-a': { variants: ['bu', 'dateRange', 'periodExpense'] },
  'route-b': { variants: ['bu', 'dateRange'] },
  'route-c': { variants: [] },
  'route-d': { variants: ['bu', 'periodExpense'] },
  'route-date-only': { variants: ['dateRange'] },
  'route-expense-only': { variants: ['periodExpense'] },
  'route-no-variants': { variants: [] },
  'route-omitted-variants': {},
};

const DEFAULT_DATE_RANGE: SampleDateRangeState = Object.freeze({
  preset: 'all',
  startDate: '',
  endDate: '',
});

const DEFAULT_VARIANTS: SampleSharedVariants = Object.freeze({
  bu: 'all',
  dateRange: DEFAULT_DATE_RANGE,
  periodExpense: 'cash',
});

describe('Cross-route shared variant scope isolation (@local-bi/bi-shell)', () => {
  test('bu journey: A(declares bu) -> B(declares bu) inherits; A -> C(no bu, narrower RLS) isolates & preserves memory; C -> D(declares bu) restores', () => {
    let rememberedBu = 'unit-north';

    // Simulate a route/RLS clamping effect guarded by shouldClampRememberedVariant.
    const runRlsClampEffect = (route: SampleRouteId, rlsAllowlist: readonly string[]): void => {
      if (!shouldClampRememberedVariant(route, 'bu', SAMPLE_ROUTE_SCHEMAS)) {
        return;
      }
      if (rememberedBu !== 'all' && !rlsAllowlist.includes(rememberedBu)) {
        rememberedBu = rlsAllowlist[0] ?? 'all';
      }
    };

    // 1. On A (declares bu): remembered value is effective
    assert.equal(routeDeclaresVariant('route-a', 'bu', SAMPLE_ROUTE_SCHEMAS), true);
    assert.equal(shouldClampRememberedVariant('route-a', 'bu', SAMPLE_ROUTE_SCHEMAS), true);
    assert.equal(
      resolveEffectiveRouteVariant({
        route: 'route-a',
        variant: 'bu',
        schemas: SAMPLE_ROUTE_SCHEMAS,
        rememberedValue: rememberedBu,
        defaultValue: 'all',
      }),
      'unit-north',
    );

    // 2. Navigate A -> B (also declares bu): remembered bu inherited & effective
    runRlsClampEffect('route-b', ['unit-north', 'unit-south']);
    assert.equal(routeDeclaresVariant('route-b', 'bu', SAMPLE_ROUTE_SCHEMAS), true);
    assert.equal(
      resolveEffectiveRouteVariant({
        route: 'route-b',
        variant: 'bu',
        schemas: SAMPLE_ROUTE_SCHEMAS,
        rememberedValue: rememberedBu,
        defaultValue: 'all',
      }),
      'unit-north',
    );

    // 3. Navigate A/B -> C (does NOT declare bu, even with a narrower RLS allowlist that excludes 'unit-north')
    assert.equal(routeDeclaresVariant('route-c', 'bu', SAMPLE_ROUTE_SCHEMAS), false);
    assert.equal(shouldClampRememberedVariant('route-c', 'bu', SAMPLE_ROUTE_SCHEMAS), false);
    runRlsClampEffect('route-c', ['unit-south']); // narrower allowlist MUST NOT clamp background memory
    assert.equal(rememberedBu, 'unit-north');
    assert.equal(
      resolveEffectiveRouteVariant({
        route: 'route-c',
        variant: 'bu',
        schemas: SAMPLE_ROUTE_SCHEMAS,
        rememberedValue: rememberedBu,
        defaultValue: 'all',
      }),
      'all',
    );
    assert.equal(rememberedBu, 'unit-north');

    // 4. Navigate C -> D (declares bu): original remembered bu seamlessly restored & effective
    assert.equal(routeDeclaresVariant('route-d', 'bu', SAMPLE_ROUTE_SCHEMAS), true);
    assert.equal(shouldClampRememberedVariant('route-d', 'bu', SAMPLE_ROUTE_SCHEMAS), true);
    assert.equal(
      resolveEffectiveRouteVariant({
        route: 'route-d',
        variant: 'bu',
        schemas: SAMPLE_ROUTE_SCHEMAS,
        rememberedValue: rememberedBu,
        defaultValue: 'all',
      }),
      'unit-north',
    );

    // 5. On D (declares bu), if D's own RLS allowlist genuinely excludes 'unit-north', clamping IS allowed
    runRlsClampEffect('route-d', ['unit-south']);
    assert.equal(rememberedBu, 'unit-south');
  });

  test('dateRange journey: A(has dateRange) -> B(no dateRange) -> C(has dateRange) isolates on B and restores exact remembered range on C', () => {
    const rememberedDateRange: SampleDateRangeState = Object.freeze({
      preset: 'custom',
      startDate: '2026-04-01',
      endDate: '2026-04-30',
    });

    // A declares dateRange -> remembered value active
    assert.equal(routeDeclaresVariant('route-a', 'dateRange', SAMPLE_ROUTE_SCHEMAS), true);
    assert.equal(shouldClampRememberedVariant('route-a', 'dateRange', SAMPLE_ROUTE_SCHEMAS), true);
    const effectiveOnA = resolveEffectiveRouteVariant({
      route: 'route-a',
      variant: 'dateRange',
      schemas: SAMPLE_ROUTE_SCHEMAS,
      rememberedValue: rememberedDateRange,
      defaultValue: DEFAULT_DATE_RANGE,
    });
    assert.equal(effectiveOnA, rememberedDateRange);

    // B (route-expense-only) does NOT declare dateRange -> neutral default active, memory untouched
    assert.equal(
      routeDeclaresVariant('route-expense-only', 'dateRange', SAMPLE_ROUTE_SCHEMAS),
      false,
    );
    assert.equal(
      shouldClampRememberedVariant('route-expense-only', 'dateRange', SAMPLE_ROUTE_SCHEMAS),
      false,
    );
    const effectiveOnB = resolveEffectiveRouteVariant({
      route: 'route-expense-only',
      variant: 'dateRange',
      schemas: SAMPLE_ROUTE_SCHEMAS,
      rememberedValue: rememberedDateRange,
      defaultValue: DEFAULT_DATE_RANGE,
    });
    assert.equal(effectiveOnB, DEFAULT_DATE_RANGE);
    assert.deepEqual(rememberedDateRange, {
      preset: 'custom',
      startDate: '2026-04-01',
      endDate: '2026-04-30',
    });

    // C (route-date-only) declares dateRange -> original remembered value seamlessly restored
    assert.equal(routeDeclaresVariant('route-date-only', 'dateRange', SAMPLE_ROUTE_SCHEMAS), true);
    const effectiveOnC = resolveEffectiveRouteVariant({
      route: 'route-date-only',
      variant: 'dateRange',
      schemas: SAMPLE_ROUTE_SCHEMAS,
      rememberedValue: rememberedDateRange,
      defaultValue: DEFAULT_DATE_RANGE,
    });
    assert.equal(effectiveOnC, rememberedDateRange);
  });

  test('periodExpense journey: A(has periodExpense) -> B(no periodExpense) -> C(has periodExpense) isolates on B and restores on C', () => {
    const rememberedExpense: SamplePeriodExpenseMode = 'amortized';

    // A declares periodExpense -> remembered mode active
    assert.equal(routeDeclaresVariant('route-a', 'periodExpense', SAMPLE_ROUTE_SCHEMAS), true);
    assert.equal(
      shouldClampRememberedVariant('route-a', 'periodExpense', SAMPLE_ROUTE_SCHEMAS),
      true,
    );
    assert.equal(
      resolveEffectiveRouteVariant({
        route: 'route-a',
        variant: 'periodExpense',
        schemas: SAMPLE_ROUTE_SCHEMAS,
        rememberedValue: rememberedExpense,
        defaultValue: 'cash',
      }),
      'amortized',
    );

    // B (route-b) does NOT declare periodExpense -> neutral default active, clamping disabled
    assert.equal(routeDeclaresVariant('route-b', 'periodExpense', SAMPLE_ROUTE_SCHEMAS), false);
    assert.equal(
      shouldClampRememberedVariant('route-b', 'periodExpense', SAMPLE_ROUTE_SCHEMAS),
      false,
    );
    assert.equal(
      resolveEffectiveRouteVariant({
        route: 'route-b',
        variant: 'periodExpense',
        schemas: SAMPLE_ROUTE_SCHEMAS,
        rememberedValue: rememberedExpense,
        defaultValue: 'cash',
      }),
      'cash',
    );

    // C (route-expense-only) declares periodExpense -> original remembered mode restored
    assert.equal(
      routeDeclaresVariant('route-expense-only', 'periodExpense', SAMPLE_ROUTE_SCHEMAS),
      true,
    );
    assert.equal(
      shouldClampRememberedVariant('route-expense-only', 'periodExpense', SAMPLE_ROUTE_SCHEMAS),
      true,
    );
    assert.equal(
      resolveEffectiveRouteVariant({
        route: 'route-expense-only',
        variant: 'periodExpense',
        schemas: SAMPLE_ROUTE_SCHEMAS,
        rememberedValue: rememberedExpense,
        defaultValue: 'cash',
      }),
      'amortized',
    );
  });

  test('resolveEffectiveRouteVariants batch-resolves with exact per-key typing and strict immutability', () => {
    const customRange: SampleDateRangeState = Object.freeze({
      preset: 'last_30d',
      startDate: '2026-05-01',
      endDate: '2026-05-30',
    });
    const remembered: SampleSharedVariants = Object.freeze({
      bu: 'unit-east',
      dateRange: customRange,
      periodExpense: 'amortized',
    });

    // route-a declares all three variants
    const onA = resolveEffectiveRouteVariants({
      route: 'route-a',
      schemas: SAMPLE_ROUTE_SCHEMAS,
      rememberedValues: remembered,
      defaultValues: DEFAULT_VARIANTS,
    });
    // Compile-time per-key typing verification
    const buA: string = onA.bu;
    const rangeA: SampleDateRangeState = onA.dateRange;
    const expenseA: SamplePeriodExpenseMode = onA.periodExpense;
    assert.equal(buA, 'unit-east');
    assert.equal(rangeA, customRange);
    assert.equal(expenseA, 'amortized');
    assert.notEqual(onA, remembered);

    // Mutating returned object does not mutate frozen/source rememberedValues or defaultValues
    (onA as { bu: string }).bu = 'mutated-local';
    assert.equal(remembered.bu, 'unit-east');
    assert.equal(DEFAULT_VARIANTS.bu, 'all');

    // route-b declares only bu + dateRange -> periodExpense falls back to default
    const onB = resolveEffectiveRouteVariants({
      route: 'route-b',
      schemas: SAMPLE_ROUTE_SCHEMAS,
      rememberedValues: remembered,
      defaultValues: DEFAULT_VARIANTS,
    });
    assert.deepEqual(onB, {
      bu: 'unit-east',
      dateRange: customRange,
      periodExpense: 'cash',
    });

    // route-date-only declares only dateRange -> bu & periodExpense fall back to defaults
    const onDateOnly = resolveEffectiveRouteVariants({
      route: 'route-date-only',
      schemas: SAMPLE_ROUTE_SCHEMAS,
      rememberedValues: remembered,
      defaultValues: DEFAULT_VARIANTS,
    });
    assert.deepEqual(onDateOnly, {
      bu: 'all',
      dateRange: customRange,
      periodExpense: 'cash',
    });

    // route-no-variants & route-omitted-variants -> all variants fall back to defaults
    for (const emptyRoute of ['route-no-variants', 'route-omitted-variants'] as const) {
      const resolved = resolveEffectiveRouteVariants({
        route: emptyRoute,
        schemas: SAMPLE_ROUTE_SCHEMAS,
        rememberedValues: remembered,
        defaultValues: DEFAULT_VARIANTS,
      });
      assert.deepEqual(resolved, DEFAULT_VARIANTS);
      assert.notEqual(resolved, DEFAULT_VARIANTS);
    }

    // Works seamlessly with inline `as const` schema literals (extra metadata fields allowed)
    const inlineSchemas = {
      overview: { path: '/overview', variants: ['bu', 'dateRange'] },
      settings: { path: '/settings', variants: [] },
    } as const;
    const onOverview = resolveEffectiveRouteVariants({
      route: 'overview',
      schemas: inlineSchemas,
      rememberedValues: remembered,
      defaultValues: DEFAULT_VARIANTS,
    });
    assert.deepEqual(onOverview, {
      bu: 'unit-east',
      dateRange: customRange,
      periodExpense: 'cash',
    });

    // Supports interface state with default RouteVariantSchemaMap (<string, string>) without index signature
    const genericSchemas: RouteVariantSchemaMap = {
      'route-a': { variants: ['bu', 'dateRange'] },
    };
    const onGeneric = resolveEffectiveRouteVariants({
      route: 'route-a',
      schemas: genericSchemas,
      rememberedValues: remembered,
      defaultValues: DEFAULT_VARIANTS,
    });
    const genericBu: string = onGeneric.bu;
    const genericRange: SampleDateRangeState = onGeneric.dateRange;
    const genericExpense: SamplePeriodExpenseMode = onGeneric.periodExpense;
    assert.equal(genericBu, 'unit-east');
    assert.equal(genericRange, customRange);
    assert.equal(genericExpense, 'cash');

    // Supports subset batch resolution against an app-wide schema map (e.g. only bu + dateRange)
    interface SubsetVariants {
      readonly bu: string;
      readonly dateRange: SampleDateRangeState;
    }
    const subsetRemembered: SubsetVariants = { bu: 'unit-west', dateRange: customRange };
    const subsetDefaults: SubsetVariants = { bu: 'all', dateRange: DEFAULT_DATE_RANGE };
    const resolvedSubset = resolveEffectiveRouteVariants({
      route: 'route-date-only',
      schemas: SAMPLE_ROUTE_SCHEMAS,
      rememberedValues: subsetRemembered,
      defaultValues: subsetDefaults,
    });
    assert.deepEqual(resolvedSubset, {
      bu: 'all',
      dateRange: customRange,
    });
  });

  test('fail-closed edge cases: unknown routes, prototype keys, inherited variants, array inputs, null-prototype maps, and partial runtime rememberedValues', () => {
    // Unknown route fails closed (both typed cast and string-keyed schema maps)
    const unknownRoute = 'unknown-route' as SampleRouteId;
    assert.equal(routeDeclaresVariant(unknownRoute, 'bu', SAMPLE_ROUTE_SCHEMAS), false);
    assert.equal(shouldClampRememberedVariant(unknownRoute, 'bu', SAMPLE_ROUTE_SCHEMAS), false);
    assert.equal(
      resolveEffectiveRouteVariant({
        route: unknownRoute,
        variant: 'bu',
        schemas: SAMPLE_ROUTE_SCHEMAS,
        rememberedValue: 'unit-north',
        defaultValue: 'all',
      }),
      'all',
    );
    assert.deepEqual(
      resolveEffectiveRouteVariants({
        route: unknownRoute,
        schemas: SAMPLE_ROUTE_SCHEMAS,
        rememberedValues: {
          bu: 'unit-north',
          dateRange: { preset: 'last_30d', startDate: '2026-05-01', endDate: '2026-05-30' },
          periodExpense: 'amortized',
        },
        defaultValues: DEFAULT_VARIANTS,
      }),
      DEFAULT_VARIANTS,
    );

    const dynamicRouteSchemas: RouteVariantSchemaMap<string, SampleVariantKey> = {
      'route-a': { variants: ['bu'] },
    };
    assert.equal(
      routeDeclaresVariant('unregistered-dynamic-route', 'bu', dynamicRouteSchemas),
      false,
    );

    // Inherited prototype keys on schemas, routeSchema.variants, and rememberedValues all fail closed
    const protoSchemas = Object.create({
      inheritedRoute: { variants: ['bu'] },
    }) as RouteVariantSchemaMap<string, SampleVariantKey>;
    assert.equal(routeDeclaresVariant('inheritedRoute', 'bu', protoSchemas), false);

    const inheritedVariantsEntry = Object.create({
      variants: ['bu'],
    }) as RouteVariantSchema<SampleVariantKey>;
    const schemasWithInheritedVariants: RouteVariantSchemaMap<'route-proto', SampleVariantKey> = {
      'route-proto': inheritedVariantsEntry,
    };
    assert.equal(routeDeclaresVariant('route-proto', 'bu', schemasWithInheritedVariants), false);
    assert.equal(
      shouldClampRememberedVariant('route-proto', 'bu', schemasWithInheritedVariants),
      false,
    );

    const inheritedRemembered = Object.create({
      bu: 'inherited-unit',
    }) as Record<'bu', string>;
    assert.deepEqual(
      resolveEffectiveRouteVariants({
        route: 'route-a',
        schemas: SAMPLE_ROUTE_SCHEMAS,
        rememberedValues: inheritedRemembered,
        defaultValues: { bu: 'all' },
      }),
      { bu: 'all' },
    );

    for (const protoKey of ['toString', 'constructor', '__proto__', 'valueOf', 'hasOwnProperty']) {
      assert.equal(
        routeDeclaresVariant(protoKey as SampleRouteId, 'bu', SAMPLE_ROUTE_SCHEMAS),
        false,
      );
      assert.equal(
        shouldClampRememberedVariant(protoKey as SampleRouteId, 'bu', SAMPLE_ROUTE_SCHEMAS),
        false,
      );
    }

    // Empty route/variant, array inputs, or malformed runtime schema entries fail closed
    assert.equal(routeDeclaresVariant('' as SampleRouteId, 'bu', SAMPLE_ROUTE_SCHEMAS), false);
    assert.equal(
      routeDeclaresVariant('route-a', '' as SampleVariantKey, SAMPLE_ROUTE_SCHEMAS),
      false,
    );
    const arraySchemas = [{ variants: ['bu'] }] as unknown as RouteVariantSchemaMap<
      string,
      SampleVariantKey
    >;
    assert.equal(routeDeclaresVariant('0', 'bu', arraySchemas), false);
    assert.equal(shouldClampRememberedVariant('0', 'bu', arraySchemas), false);

    const malformedSchemas = {
      nullSchema: null as unknown as RouteVariantSchema<SampleVariantKey>,
      badVariants: { variants: 'bu' as unknown as readonly SampleVariantKey[] },
      arrayEntry: [] as unknown as RouteVariantSchema<SampleVariantKey>,
    };
    assert.equal(routeDeclaresVariant('nullSchema', 'bu', malformedSchemas), false);
    assert.equal(routeDeclaresVariant('badVariants', 'bu', malformedSchemas), false);
    assert.equal(routeDeclaresVariant('arrayEntry', 'bu', malformedSchemas), false);
    assert.equal(
      routeDeclaresVariant(
        'route-a',
        'bu',
        null as unknown as RouteVariantSchemaMap<SampleRouteId, SampleVariantKey>,
      ),
      false,
    );

    // Array-typed runtime rememberedValues/defaultValues fail closed without reading array indices
    assert.deepEqual(
      resolveEffectiveRouteVariants({
        route: 'route-a',
        schemas: SAMPLE_ROUTE_SCHEMAS,
        rememberedValues: ['unit-north'] as unknown as { bu: string },
        defaultValues: { bu: 'all' },
      }),
      { bu: 'all' },
    );
    assert.deepEqual(
      resolveEffectiveRouteVariants({
        route: 'route-a',
        schemas: SAMPLE_ROUTE_SCHEMAS,
        rememberedValues: { bu: 'unit-north' },
        defaultValues: ['all'] as unknown as { bu: string },
      }),
      {},
    );

    // Null-prototype schema and value maps work cleanly without throwing
    const nullProtoSchemas = Object.create(null) as Record<
      string,
      RouteVariantSchema<SampleVariantKey>
    >;
    nullProtoSchemas['route-a'] = { variants: ['bu'] };
    assert.equal(routeDeclaresVariant('route-a', 'bu', nullProtoSchemas), true);
    assert.equal(routeDeclaresVariant('route-a', 'dateRange', nullProtoSchemas), false);

    const nullProtoRemembered = Object.create(null) as Record<'bu' | 'dateRange', string>;
    nullProtoRemembered.bu = 'unit-null-proto';
    nullProtoRemembered.dateRange = 'custom-range';
    const nullProtoDefaults = Object.create(null) as Record<'bu' | 'dateRange', string>;
    nullProtoDefaults.bu = 'all';
    nullProtoDefaults.dateRange = 'default-range';
    assert.deepEqual(
      resolveEffectiveRouteVariants({
        route: 'route-a',
        schemas: nullProtoSchemas,
        rememberedValues: nullProtoRemembered,
        defaultValues: nullProtoDefaults,
      }),
      { bu: 'unit-null-proto', dateRange: 'default-range' },
    );

    // Partial runtime rememberedValues falls back to defaultValues for missing keys,
    // ignores extra undeclared keys, and preserves explicit own `undefined` values on declared variants
    const partialRemembered = {
      bu: undefined,
      extraLeak: 'should-not-appear',
    } as unknown as Record<'bu' | 'dateRange', string | undefined>;
    const resolvedPartial = resolveEffectiveRouteVariants({
      route: 'route-a',
      schemas: SAMPLE_ROUTE_SCHEMAS,
      rememberedValues: partialRemembered,
      defaultValues: { bu: 'all', dateRange: 'default-range' },
    });
    assert.equal(Object.hasOwn(resolvedPartial, 'extraLeak'), false);
    assert.equal(resolvedPartial.bu, undefined);
    assert.equal(resolvedPartial.dateRange, 'default-range');
  });

  test('exports cleanly from @local-bi/bi-shell, @local-bi/bi-shell/shell, @local-bi/app-shell, and @local-bi/app-shell/shell', async () => {
    const [appShellRoot, appShellSubpath] = await Promise.all([
      import('../../app-shell/src/index.ts'),
      import('../../app-shell/src/shell.ts'),
    ]);

    for (const [name, fn] of [
      ['routeDeclaresVariant', routeDeclaresVariant],
      ['resolveEffectiveRouteVariant', resolveEffectiveRouteVariant],
      ['resolveEffectiveRouteVariants', resolveEffectiveRouteVariants],
      ['shouldClampRememberedVariant', shouldClampRememberedVariant],
    ] as const) {
      assert.equal(routingMod[name], fn, `routing/route-state.ts must export ${name}`);
      assert.equal(shellMod[name], fn, `bi-shell/src/shell.ts must re-export ${name}`);
      assert.equal(appShellRoot[name], fn, `@local-bi/app-shell must re-export ${name}`);
      assert.equal(appShellSubpath[name], fn, `@local-bi/app-shell/shell must re-export ${name}`);
    }
  });
});
