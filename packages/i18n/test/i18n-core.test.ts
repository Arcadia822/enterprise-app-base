import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  composeNamespaces,
  createI18nRegistry,
  defineNamespace,
  interpolate,
  isSupportedLocale,
  resolveMessagePath,
  SUPPORTED_LOCALES,
  type ExactLocaleShape,
  type ExtractParamNames,
  type MessageParams,
  type MessageTree,
  type PathKeys,
} from '../src/index.ts';
import {
  createLocaleFormatters,
  defaultMaskDigits,
  formatCompactCurrency,
  formatCurrency,
  formatDate,
  formatMonth,
  formatNumber,
} from '../src/formatters.ts';
import {
  SHELL_MESSAGES,
  SHELL_NAMESPACES,
  shellAuthNamespace,
  shellCommonNamespace,
  shellDisplayMenuNamespace,
  shellFilterBarNamespace,
  shellPermissionsNamespace,
  shellSettingsNamespace,
  shellStatusNamespace,
} from '../src/namespaces/shell/index.ts';

function collectLeafEntries(tree: MessageTree, prefix = ''): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, value] of Object.entries(tree)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') {
      out.set(fullKey, value);
    } else {
      for (const [childKey, childVal] of collectLeafEntries(value, fullKey)) {
        out.set(childKey, childVal);
      }
    }
  }
  return out;
}

function extractPlaceholderSet(template: string): Set<string> {
  const withoutEscaped = template.replace(/\{\{|\}\}/g, '');
  const matches = withoutEscaped.matchAll(/\{([A-Za-z0-9_.-]+)\}/g);
  return new Set(Array.from(matches, (m) => m[1] as string));
}

function formatCustomMask(val: string): string {
  return `[MASKED:${val.length}]`;
}

describe('@local-bi/i18n core types & namespace composition', () => {
  test('SUPPORTED_LOCALES and isSupportedLocale validate locale literals', () => {
    assert.deepEqual(SUPPORTED_LOCALES, ['zh', 'en']);
    assert.equal(isSupportedLocale('zh'), true);
    assert.equal(isSupportedLocale('en'), true);
    assert.equal(isSupportedLocale('fr'), false);
    assert.equal(isSupportedLocale('zh-CN'), false);
    assert.equal(isSupportedLocale(null), false);
    assert.equal(isSupportedLocale(123), false);
  });

  test('defineNamespace & composeNamespaces preserve direct object access and compile-time parity', () => {
    const overviewNs = defineNamespace({
      name: 'overview',
      zh: {
        title: '数据概览',
        totalMetric: '核心指标',
        summary: '共 {count} 条记录，更新于 {month}',
        nested: {
          heading: '关键指标',
        },
      },
      en: {
        title: 'Data Overview',
        totalMetric: 'Total Metric',
        summary: '{count} records updated in {month}',
        nested: {
          heading: 'Key Metrics',
        },
      },
    });

    const billingNs = defineNamespace({
      name: 'billing',
      zh: {
        invoiceCount: '{count} 张发票',
      },
      en: {
        invoiceCount: '{count} invoices',
      },
    });

    const composed = composeNamespaces([overviewNs, billingNs] as const);

    // Direct object access preserves full static typing
    const zhTitle: '数据概览' = composed.zh.overview.title;
    const enTitle: string = composed.en.overview.title;
    assert.equal(zhTitle, '数据概览');
    assert.equal(enTitle, 'Data Overview');
    assert.equal(composed.zh.overview.totalMetric, '核心指标');
    assert.equal(composed.en.overview.totalMetric, 'Total Metric');
    assert.equal(composed.zh.billing.invoiceCount, '{count} 张发票');
    assert.equal(composed.en.billing.invoiceCount, '{count} invoices');

    // Verify PathKeys & MessageParams compile-time inference
    type ComposedPaths = PathKeys<typeof composed.zh>;
    const validPath: ComposedPaths = 'overview.nested.heading';
    assert.equal(validPath, 'overview.nested.heading');

    type SummaryParams = MessageParams<typeof composed.zh.overview.summary>;
    const validParams: SummaryParams = { count: 12, month: '2026-12' };
    assert.equal(validParams.count, 12);

    // Escaped-brace and lone-brace ExtractParamNames parity with runtime interpolate
    type TripleBraceParam = ExtractParamNames<'{{{value}}}'>;
    const tripleParam: TripleBraceParam = 'value';
    assert.equal(tripleParam, 'value');

    type WrappedEscapedParam = ExtractParamNames<'Open {{ {name} }}'>;
    const wrappedParam: WrappedEscapedParam = 'name';
    assert.equal(wrappedParam, 'name');

    type LoneOpenParam = ExtractParamNames<'a { b {target}'>;
    const loneParam: LoneOpenParam = 'target';
    assert.equal(loneParam, 'target');

    // Widened `string` leaves accept optional interpolation params on registry.t() & translator.tr()
    const widenedZh: { readonly dynamicLabel: string } = { dynamicLabel: '共 {count} 项' };
    const widenedEn: { readonly dynamicLabel: string } = { dynamicLabel: '{count} items' };
    const widenedNs = defineNamespace({ name: 'widened', zh: widenedZh, en: widenedEn });
    const widenedReg = createI18nRegistry([widenedNs] as const, { silent: true });
    assert.equal(widenedReg.t('en', 'widened.dynamicLabel', { count: 5 }), '5 items');
    assert.equal(
      widenedReg.createTranslator('zh').tr('widened.dynamicLabel', { count: 5 }),
      '共 5 项',
    );

    // Compile-time negative checks (verified by `tsc --noEmit`)
    const compileTimeParityChecks = () => {
      // 1. Missing top-level key in `en` MUST fail compile-time check
      defineNamespace({
        name: 'missingTop',
        zh: { a: '甲', b: '乙' },
        // @ts-expect-error Missing key 'b' in `en`
        en: { a: 'A' },
      });

      // 2. Missing nested key in `en` MUST fail compile-time check
      defineNamespace({
        name: 'missingNested',
        zh: { section: { title: '标题', subtitle: '副标题' } },
        en: {
          // @ts-expect-error Missing nested key 'subtitle' in `en.section`
          section: { title: 'Title' },
        },
      });

      // 3. Extra key in fresh object literal `en` MUST fail compile-time check
      defineNamespace({
        name: 'extraFresh',
        zh: { only: '唯一' },
        en: {
          only: 'Only',
          // @ts-expect-error Extra key 'rogue' in `en`
          rogue: 'Rogue',
        },
      });

      // 4. Extra key in pre-declared const variable `en` MUST fail compile-time check
      const zhConst = { only: '唯一' } as const;
      const enConstWithExtra = { only: 'Only', extra: 'Extra' } as const;
      defineNamespace({
        name: 'extraConst',
        zh: zhConst,
        // @ts-expect-error Extra key 'extra' on non-fresh `en` object
        en: enConstWithExtra,
      });

      // 5. Structural mismatch (leaf string vs nested object) MUST fail compile-time check
      defineNamespace({
        name: 'shapeMismatch',
        zh: { group: { item: '条目' } },
        en: {
          // @ts-expect-error `group` must be a nested object, not a string
          group: 'Item',
        },
      });

      // 6. ExactLocaleShape direct assignment catches missing keys
      // @ts-expect-error Missing 'cancel' in ExactLocaleShape
      const badShape: ExactLocaleShape<{ readonly save: string; readonly cancel: string }> = {
        save: 'Save',
      };

      // 7. Invalid dot-path is rejected by PathKeys
      // @ts-expect-error 'overview.doesNotExist' is not a valid PathKey
      const badPath: ComposedPaths = 'overview.doesNotExist';

      // 8. Missing required interpolation parameter is rejected by MessageParams
      // @ts-expect-error Missing 'month' param in MessageParams
      const badParams: SummaryParams = { count: 1 };

      void badShape;
      void badPath;
      void badParams;
    };

    assert.equal(typeof compileTimeParityChecks, 'function');
  });

  test('defineNamespace validates namespace names and dictionary shapes at runtime', () => {
    assert.throws(
      () =>
        defineNamespace({
          name: '',
          zh: { a: 'a' },
          en: { a: 'a' },
        }),
      /non-empty/,
    );

    assert.throws(
      () =>
        defineNamespace({
          name: ' spaced ',
          zh: { a: 'a' },
          en: { a: 'a' },
        }),
      /whitespace/,
    );

    assert.throws(
      () =>
        defineNamespace({
          name: 'bad.name',
          zh: { a: 'a' },
          en: { a: 'a' },
        }),
      /path separator/,
    );

    for (const forbidden of ['__proto__', 'constructor', 'prototype']) {
      assert.throws(
        () =>
          defineNamespace({
            name: forbidden,
            zh: { a: 'a' },
            en: { a: 'a' },
          }),
        /reserved/,
      );
    }

    assert.throws(
      () =>
        defineNamespace({
          name: 'badDict',
          zh: null as unknown as MessageTree,
          en: {} as ExactLocaleShape<MessageTree>,
        }),
      /plain objects/,
    );
  });

  test('composeNamespaces throws on duplicate namespace names', () => {
    const nsA = defineNamespace({
      name: 'metrics',
      zh: { label: '指标' },
      en: { label: 'Metrics' },
    });
    const nsDup = defineNamespace({
      name: 'metrics',
      zh: { label: '重复指标' },
      en: { label: 'Duplicate Metrics' },
    });

    assert.throws(
      () => composeNamespaces([nsA, nsDup] as const),
      /Duplicate i18n namespace: "metrics"/,
    );
  });

  test('createI18nRegistry supports direct access, namespace lookup, dot-path t(), and extend()', () => {
    const missingKeys: Array<{ path: string; locale?: string }> = [];
    const baseNs = defineNamespace({
      name: 'overview',
      zh: {
        totalMetric: '核心指标',
        greeting: '你好，{name}（{count} 条）',
      },
      en: {
        totalMetric: 'Total Metric',
        greeting: 'Hello, {name} ({count} items)',
      },
    });
    const extraNs = defineNamespace({
      name: 'reports',
      zh: { title: '报表中心' },
      en: { title: 'Reports' },
    });

    const registry = createI18nRegistry([baseNs] as const, {
      silent: true,
      onMissingKey: (path, locale) => missingKeys.push({ path, locale }),
    });

    assert.equal(registry.hasNamespace('overview'), true);
    assert.equal(registry.hasNamespace('reports'), false);
    assert.deepEqual(registry.namespaceNames, ['overview']);

    assert.equal(registry.getDictionary('zh').overview.totalMetric, '核心指标');
    assert.equal(registry.getDictionary('en').overview.totalMetric, 'Total Metric');
    assert.equal(registry.getNamespace('overview', 'en').totalMetric, 'Total Metric');
    assert.throws(
      () => registry.getNamespace('unknown' as 'overview', 'en'),
      /Unknown i18n namespace/,
    );

    // Strongly-typed dot-path translation with parameters
    assert.equal(
      registry.t('zh', 'overview.greeting', { name: 'Alice', count: 3 }),
      '你好，Alice（3 条）',
    );
    assert.equal(
      registry.t('en', 'overview.greeting', { name: 'Alice', count: 3 }),
      'Hello, Alice (3 items)',
    );

    // Dynamic fallback & missing-key callback
    assert.equal(registry.tDynamic('en', 'overview.missingKey', undefined, 'Fallback'), 'Fallback');
    assert.deepEqual(missingKeys, [{ path: 'overview.missingKey', locale: 'en' }]);

    // Bound translator
    const enTranslator = registry.createTranslator('en');
    assert.equal(enTranslator.locale, 'en');
    assert.equal(enTranslator.messages.overview.totalMetric, 'Total Metric');
    assert.equal(enTranslator.namespace('overview').totalMetric, 'Total Metric');
    assert.equal(enTranslator.tr('overview.totalMetric'), 'Total Metric');
    assert.equal(
      enTranslator.tr('overview.greeting', { name: 'Bob', count: 0 }),
      'Hello, Bob (0 items)',
    );

    // Immutable extend()
    const extended = registry.extend([extraNs] as const);
    assert.equal(registry.hasNamespace('reports'), false);
    assert.equal(extended.hasNamespace('reports'), true);
    assert.equal(extended.getDictionary('en').reports.title, 'Reports');
    assert.equal(extended.getDictionary('zh').overview.totalMetric, '核心指标');

    // Extending with duplicate namespace name throws
    assert.throws(() => extended.extend([extraNs] as const), /Duplicate i18n namespace: "reports"/);
  });
});

describe('@local-bi/i18n interpolate & resolveMessagePath', () => {
  test('interpolates parameters in a single pass with brace escaping and prototype safety', () => {
    assert.equal(interpolate('Plain text'), 'Plain text');
    assert.equal(interpolate('Hello {name}!', { name: 'Ada' }), 'Hello Ada!');
    assert.equal(interpolate('Count: {n}, Delta: {d}', { n: 0, d: -5 }), 'Count: 0, Delta: -5');

    // Escaped braces (including triple braces and lone open braces)
    assert.equal(interpolate('Use {{name}} for {name}', { name: 'Ada' }), 'Use {name} for Ada');
    assert.equal(interpolate('{{literal}}'), '{literal}');
    assert.equal(interpolate('{{{value}}}', { value: 'x' }), '{x}');
    assert.equal(interpolate('Open {{ {name} }}', { name: 'Ada' }), 'Open { Ada }');
    assert.equal(interpolate('a { b {name}', { name: 'Ada' }), 'a { b Ada');

    // Null parameter from untyped JS callers is treated as missing (never outputs "null")
    const nullMissing: string[] = [];
    assert.equal(
      interpolate(
        'Hello {name}',
        { name: null as unknown as string },
        {
          silent: true,
          onMissingParam: (p) => nullMissing.push(p),
        },
      ),
      'Hello {name}',
    );
    assert.deepEqual(nullMissing, ['name']);

    // Single-pass safety: param value containing `{other}` or `{{` MUST NOT be re-interpolated
    assert.equal(
      interpolate('User: {first}, Note: {second}', {
        first: '{second}',
        second: 'SECRET',
      }),
      'User: {second}, Note: SECRET',
    );
    assert.equal(interpolate('Raw: {val}', { val: '{{escaped}}' }), 'Raw: {{escaped}}');

    // Prototype keys must never resolve to Object.prototype properties
    const missingParams: string[] = [];
    assert.equal(
      interpolate(
        '{toString} {constructor} {__proto__}',
        {},
        {
          silent: true,
          onMissingParam: (p) => missingParams.push(p),
        },
      ),
      '{toString} {constructor} {__proto__}',
    );
    assert.deepEqual(missingParams, ['toString']);
  });

  test('resolveMessagePath handles valid paths, branch paths, prototype guards, and dev-only warnings without PII', () => {
    const tree = {
      auth: {
        welcome: 'Welcome, {user}',
        nested: { deep: 'Deep value' },
      },
    } as const;

    assert.equal(
      resolveMessagePath(tree, 'auth.welcome', { params: { user: 'Lin' }, silent: true }),
      'Welcome, Lin',
    );
    // Omitting `params` on a template with placeholders still fires `onMissingParam`
    const omittedParamNames: string[] = [];
    assert.equal(
      resolveMessagePath(tree, 'auth.welcome', {
        silent: true,
        onMissingParam: (name) => omittedParamNames.push(name),
      }),
      'Welcome, {user}',
    );
    assert.deepEqual(omittedParamNames, ['user']);
    assert.equal(resolveMessagePath(tree, 'auth.nested.deep', { silent: true }), 'Deep value');

    // Branch node is NOT a leaf string -> falls back safely
    assert.equal(
      resolveMessagePath(tree, 'auth.nested', { fallback: 'Safe fallback', silent: true }),
      'Safe fallback',
    );

    // Prototype-pollution segments are blocked
    assert.equal(
      resolveMessagePath(tree, '__proto__.toString', { fallback: 'blocked', silent: true }),
      'blocked',
    );
    assert.equal(
      resolveMessagePath(tree, 'auth.constructor', { fallback: 'blocked', silent: true }),
      'blocked',
    );

    // Dev-only warning logs key name & locale ONLY — never param values / secrets
    const prevNodeEnv = process.env.NODE_ENV;
    const origWarn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    };

    try {
      process.env.NODE_ENV = 'development';
      resolveMessagePath(tree, 'auth.missingKey', {
        locale: 'en',
        params: { secretToken: 'SUPER_SECRET_PII_12345' },
      });
      assert.equal(warnings.length, 1);
      assert.match(warnings[0]!, /auth\.missingKey/);
      assert.match(warnings[0]!, /locale="en"/);
      assert.equal(warnings[0]!.includes('SUPER_SECRET_PII_12345'), false);

      // Missing param warning also never leaks other param values
      warnings.length = 0;
      interpolate('Hello {missingField} and {presentField}', {
        presentField: 'SENSITIVE_USER_NAME',
      });
      assert.equal(warnings.length, 1);
      assert.match(warnings[0]!, /missingField/);
      assert.equal(warnings[0]!.includes('SENSITIVE_USER_NAME'), false);

      // Production suppresses console.warn
      warnings.length = 0;
      process.env.NODE_ENV = 'production';
      resolveMessagePath(tree, 'auth.missingInProd', { locale: 'zh' });
      assert.equal(warnings.length, 0);
    } finally {
      console.warn = origWarn;
      if (prevNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = prevNodeEnv;
      }
    }
  });
});

describe('@local-bi/i18n formatters', () => {
  test('formatDate & formatMonth are deterministic across styles and handle invalid dates safely', () => {
    assert.equal(formatDate('2026-12-28', 'zh'), '2026年12月28日');
    assert.equal(formatDate('2026-12-28', 'zh', { style: 'short' }), '2026/12/28');
    assert.equal(formatDate('2026-12-28', 'zh', { style: 'iso' }), '2026-12-28');

    assert.equal(formatDate('2026-01-05', 'en'), 'Jan 5, 2026');
    assert.equal(formatDate('2026-01-05', 'en', { style: 'long' }), 'January 5, 2026');
    assert.equal(formatDate('2026-01-05', 'en', { style: 'short' }), '01/05/2026');
    assert.equal(formatDate('2026-01-05', 'en', { style: 'iso' }), '2026-01-05');

    // Explicit timezone on UTC timestamp
    assert.equal(
      formatDate('2026-01-01T01:00:00Z', 'en', { style: 'iso', timeZone: 'UTC' }),
      '2026-01-01',
    );
    assert.equal(
      formatDate('2026-01-01T01:00:00Z', 'en', { style: 'iso', timeZone: 'America/Los_Angeles' }),
      '2025-12-31',
    );

    // Invalid calendar dates & empty inputs, plus full 4-digit year < 100 support
    assert.equal(formatDate('0050-06-15', 'zh', { style: 'iso' }), '0050-06-15');
    assert.equal(formatDate('2026-02-30', 'zh'), '-');
    assert.equal(formatDate('not-a-date', 'en', { fallback: 'N/A' }), 'N/A');
    assert.equal(formatDate(null, 'zh'), '-');
    assert.equal(formatDate(Number.NaN, 'en'), '-');

    // formatMonth
    assert.equal(formatMonth('2026-03', 'zh'), '2026年3月');
    assert.equal(formatMonth('2026-03', 'en'), 'Mar 2026');
    assert.equal(formatMonth('2026-03', 'en', { style: 'long' }), 'March 2026');
    assert.equal(formatMonth('2026-03-19', 'en', { style: 'iso' }), '2026-03');
    assert.equal(formatMonth('2026-13', 'zh'), '-');
    assert.equal(formatMonth(new Date('2026-11-15T00:00:00Z'), 'en'), 'Nov 2026');
  });

  test('formatCurrency, formatCompactCurrency, and formatNumber support locale rules and privacy masking', () => {
    // Currency preserves unit across locale switches
    assert.equal(formatCurrency(12345.67, 'zh'), '¥12,345.67');
    assert.equal(formatCurrency(12345.67, 'en'), '¥12,345.67');
    assert.equal(formatCurrency(12345.67, 'en', { currency: 'USD' }), '$12,345.67');
    assert.equal(formatCurrency(-98.5, 'zh', { currency: 'EUR' }), '-€98.50');
    assert.equal(formatCurrency(42, 'en', { currency: 'USD', showSign: true }), '+$42.00');
    assert.equal(formatCurrency(-0, 'zh'), '¥0.00');
    assert.equal(formatCurrency(-0.001, 'zh'), '¥0.00');
    assert.equal(formatCurrency(0.001, 'en', { currency: 'USD', showSign: true }), '$0.00');
    assert.equal(formatCurrency(1234.56, 'zh', { maximumFractionDigits: 0 }), '¥1,235');
    assert.equal(formatCurrency(1234.56, 'zh', { maximumFractionDigits: 1 }), '¥1,234.6');
    assert.equal(formatCurrency(1234.56, 'zh', { maximumFractionDigits: Number.NaN }), '¥1,234.56');
    assert.equal(formatCurrency(Number.POSITIVE_INFINITY, 'zh'), '-');

    // Privacy mask OFF vs ON (default mask & custom mask callback)
    assert.equal(
      formatCurrency(1234.56, 'zh', { privacyMask: false, mask: formatCustomMask }),
      '¥1,234.56',
    );
    assert.equal(formatCurrency(1234.56, 'zh', { privacyMask: true }), '¥*,***.**');
    assert.equal(
      formatCurrency(1234.56, 'zh', { privacyMask: true, mask: formatCustomMask }),
      '[MASKED:9]',
    );
    assert.equal(defaultMaskDigits('¥12.5万'), '¥**.*万');

    // Compact currency: zh uses 万/亿, en uses K/M/B, with boundary rollover
    assert.equal(formatCompactCurrency(850, 'zh'), '¥850');
    assert.equal(formatCompactCurrency(125_000, 'zh'), '¥12.5万');
    assert.equal(formatCompactCurrency(250_000_000, 'zh'), '¥2.5亿');
    assert.equal(formatCompactCurrency(-125_000, 'zh'), '-¥12.5万');
    assert.equal(formatCompactCurrency(99_999_999, 'zh'), '¥1亿');

    assert.equal(formatCompactCurrency(850, 'en', { currency: 'USD' }), '$850');
    assert.equal(formatCompactCurrency(12_500, 'en', { currency: 'USD' }), '$12.5K');
    assert.equal(formatCompactCurrency(3_450_000, 'en', { currency: 'USD' }), '$3.45M');
    assert.equal(formatCompactCurrency(1_200_000_000, 'en', { currency: 'USD' }), '$1.2B');
    assert.equal(formatCompactCurrency(999_999.999, 'en', { currency: 'USD' }), '$1M');
    assert.equal(formatCompactCurrency(999.999, 'en', { currency: 'USD' }), '$1K');

    assert.equal(formatCompactCurrency(125_000, 'zh', { privacyMask: true }), '¥**.*万');
    assert.equal(
      formatCompactCurrency(3_450_000, 'en', { currency: 'USD', privacyMask: true }),
      '$*.**M',
    );

    // formatNumber & signed-zero suppression after rounding
    assert.equal(formatNumber(1234567.891, 'en'), '1,234,567.89');
    assert.equal(
      formatNumber(0.256, 'en', { style: 'percent', maximumFractionDigits: 1 }),
      '25.6%',
    );
    assert.equal(formatNumber(-0, 'zh'), '0');
    assert.equal(formatNumber(-0.001, 'en', { maximumFractionDigits: 2 }), '0');
    assert.equal(formatNumber(-0.0001, 'en', { style: 'percent', maximumFractionDigits: 1 }), '0%');
    assert.equal(formatCompactCurrency(-0.001, 'zh'), '¥0');
    assert.equal(formatNumber(1234, 'en', { privacyMask: true }), '*,***');
    assert.equal(formatNumber(undefined, 'en', { fallback: '—' }), '—');

    // Bound locale formatters
    const zhMasked = createLocaleFormatters('zh', {
      currency: 'CNY',
      privacyMask: true,
    });
    assert.equal(zhMasked.formatDate('2026-12-28'), '2026年12月28日');
    assert.equal(zhMasked.formatMonth('2026-12'), '2026年12月');
    assert.equal(zhMasked.formatCurrency(5000), '¥*,***.**');
    assert.equal(zhMasked.formatCompactCurrency(50_000), '¥*万');
    assert.equal(zhMasked.formatNumber(1234), '*,***');
    assert.equal(zhMasked.formatCurrency(5000, { privacyMask: false }), '¥5,000.00');
  });
});

describe('@local-bi/i18n shell namespaces parity', () => {
  test('all 7 shared base shell namespaces have 100% zh/en key and placeholder parity', () => {
    assert.deepEqual(
      SHELL_NAMESPACES.map((ns) => ns.name),
      ['common', 'auth', 'settings', 'permissions', 'filterBar', 'displayMenu', 'status'],
    );
    assert.equal(SHELL_NAMESPACES[0], shellCommonNamespace);
    assert.equal(SHELL_NAMESPACES[1], shellAuthNamespace);
    assert.equal(SHELL_NAMESPACES[2], shellSettingsNamespace);
    assert.equal(SHELL_NAMESPACES[3], shellPermissionsNamespace);
    assert.equal(SHELL_NAMESPACES[4], shellFilterBarNamespace);
    assert.equal(SHELL_NAMESPACES[5], shellDisplayMenuNamespace);
    assert.equal(SHELL_NAMESPACES[6], shellStatusNamespace);

    const zhLeaves = collectLeafEntries(SHELL_MESSAGES.zh);
    const enLeaves = collectLeafEntries(SHELL_MESSAGES.en);

    assert.ok(zhLeaves.size > 100, 'Expected substantial shared shell message catalog');
    assert.deepEqual(new Set(zhLeaves.keys()), new Set(enLeaves.keys()));

    for (const [key, zhValue] of zhLeaves) {
      const enValue = enLeaves.get(key);
      assert.equal(typeof enValue, 'string', `Missing en leaf for "${key}"`);
      assert.ok(zhValue.trim().length > 0, `Empty zh leaf for "${key}"`);
      assert.ok(enValue!.trim().length > 0, `Empty en leaf for "${key}"`);

      const zhPlaceholders = extractPlaceholderSet(zhValue);
      const enPlaceholders = extractPlaceholderSet(enValue!);
      assert.deepEqual(
        zhPlaceholders,
        enPlaceholders,
        `Placeholder mismatch between zh and en for key "${key}"`,
      );
    }
  });
});
