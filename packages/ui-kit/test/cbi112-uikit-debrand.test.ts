import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  ActivityRings,
  isSensitiveActivityMetric,
  type ActivityMetric,
  type ActivityRingsDay,
} from '../src/arc/activity-rings/activity-rings.tsx';
import {
  DEFAULT_GLOBE_DATASET,
  formatCompact,
  formatMoney,
  resolveCurrencySymbol,
  type GlobeCurrencyConfig,
} from '../src/arc/blocks/revenue-globe/globe-data.ts';
import { RevenueGlobe } from '../src/arc/blocks/revenue-globe/revenue-globe.tsx';
import {
  SERVICES,
  deriveOverallStatus,
} from '../src/arc/blocks/uptime-status/uptime-data.ts';
import { UptimeStatus } from '../src/arc/blocks/uptime-status/uptime-status.tsx';
import { TimezoneProvider } from '../src/arc/localized-timestamp/index.ts';

const UI_KIT_ARC_ROOT = resolve(import.meta.dirname, '../src/arc');

describe('CBI-112 ui-kit debranding & configurable formatting', () => {
  test('target ui-kit arc modules contain zero hardcoded 19:00 batch label, CNY/¥/万, or forbidden finance terms', () => {
    const forbiddenFinanceTerm = 'cash' + 'flow';
    const files = [
      'blocks/uptime-status/uptime-data.ts',
      'activity-rings/activity-rings.tsx',
      'blocks/revenue-globe/globe-data.ts',
      'blocks/revenue-globe/revenue-globe.tsx',
    ];
    for (const rel of files) {
      const source = readFileSync(resolve(UI_KIT_ARC_ROOT, rel), 'utf8');
      assert.equal(source.includes('19:00 例行同步批次'), false, `${rel} must not hardcode 19:00 例行同步批次`);
      assert.equal(source.includes('¥'), false, `${rel} must not hardcode ¥`);
      assert.equal(source.includes('CNY'), false, `${rel} must not hardcode CNY`);
      assert.equal(source.includes('万'), false, `${rel} must not hardcode 万`);
      assert.equal(source.toLowerCase().includes(forbiddenFinanceTerm), false, `${rel} must not contain ${forbiddenFinanceTerm}`);
    }
  });

  test('uptime-data and UptimeStatus use availability-only neutral defaults and support configurable schedule labels', () => {
    assert.ok(SERVICES.length >= 3);
    assert.equal(deriveOverallStatus(SERVICES), 'operational');
    for (const svc of SERVICES) {
      assert.equal(svc.detailZh.includes('19:00'), false);
      assert.equal(svc.detailEn.includes('19:00'), false);
    }

    const html = renderToStaticMarkup(
      React.createElement(TimezoneProvider, {
        preference: 'UTC',
        children: React.createElement(UptimeStatus, {
          locale: 'en',
          scheduleLabelEn: 'scheduled 02:30 nightly batches',
          baselineUpdatedAt: '2026-11-30T02:30:00Z',
        }),
      }),
    );
    assert.ok(html.includes('scheduled 02:30 nightly batches'));
    assert.ok(html.includes('02:30 (UTC'), `Expected formatted baseline timestamp in UTC, got snippet: ${html.slice(0, 400)}`);
    assert.equal(html.toLowerCase().includes('p95'), false, 'UptimeStatus must not render latency p95');
    assert.equal(html.toLowerCase().includes('incidents'), false, 'UptimeStatus must not render incidents section');
  });

  test('ActivityRings parameterizes sensitive metric masking and value formatting without hardcoded CNY/万 rules', () => {
    const metricPlainScaled: ActivityMetric = { id: 'scaled', label: 'Volume', unit: 'x10k', goal: 50 };
    const metricExplicitSensitive: ActivityMetric = {
      id: 'rev',
      label: 'Revenue',
      unit: 'x10k',
      goal: 50,
      sensitive: true,
    };
    const metricCurrencySymbol: ActivityMetric = { id: 'usd', label: 'Spend', unit: '$', goal: 100 };
    const metricExplicitPublic: ActivityMetric = {
      id: 'publicUsd',
      label: 'Budget',
      unit: '$',
      goal: 100,
      sensitive: false,
    };

    assert.equal(isSensitiveActivityMetric(metricPlainScaled), false);
    assert.equal(isSensitiveActivityMetric(metricExplicitSensitive), true);
    assert.equal(isSensitiveActivityMetric(metricCurrencySymbol), true);
    assert.equal(isSensitiveActivityMetric(metricExplicitPublic), false);
    assert.equal(
      isSensitiveActivityMetric(metricPlainScaled, (m) => m.unit === 'x10k'),
      true,
    );

    const days: ActivityRingsDay[] = [
      { id: '2026-12-01', label: 'Dec 1', short: '12-01', values: { rev: 25, count: 12 } },
    ];
    const metrics: ActivityMetric[] = [
      metricExplicitSensitive,
      { id: 'count', label: 'Count', unit: 'items', goal: 20, sensitive: false },
    ];
    const html = renderToStaticMarkup(
      React.createElement(ActivityRings, {
        metrics,
        days,
        masked: true,
        formatValue: (v, m) => (m.id === 'count' ? `#${v}` : String(v)),
      }),
    );
    // Only the sensitive metric carries data-pii="money"
    const piiMatches = html.match(/data-pii="money"/g) ?? [];
    assert.equal(piiMatches.length, 1);
    assert.ok(html.includes('#20 items'));
  });

  test('RevenueGlobe and globe-data default to neutral USD formatting and accept custom GlobeCurrencyConfig', () => {
    assert.equal(resolveCurrencySymbol(), '$');
    assert.equal(formatMoney(1_250_000), '$1,250,000');
    assert.equal(formatCompact(1_250_000, 'en'), '$1.25M');
    assert.equal(formatCompact(1_250_000, 'zh'), '$1.25M');
    assert.equal(formatCompact(-25_000, 'en'), '-$25.0k');

    const eurConfig: GlobeCurrencyConfig = {
      currency: 'EUR',
      currencySymbol: '€',
      numberLocale: 'en-IE',
    };
    assert.equal(resolveCurrencySymbol(eurConfig), '€');
    assert.equal(formatMoney(50_000, eurConfig), '€50,000');
    assert.equal(formatCompact(2_500_000, 'en', eurConfig), '€2.50M');

    const customUnitsConfig: GlobeCurrencyConfig = {
      currencySymbol: 'pts ',
      compactUnitsByLocale: {
        zh: {
          majorDivisor: 1e6,
          majorSuffix: '百万',
          majorDecimals: 1,
          minorDivisor: 1e3,
          minorSuffix: '千',
          minorDecimals: 0,
        },
      },
    };
    assert.equal(formatMoney(4_200, customUnitsConfig), 'pts 4,200');
    assert.equal(formatCompact(2_500_000, 'zh', customUnitsConfig), 'pts 2.5百万');
    assert.equal(formatCompact(15_000, 'zh', customUnitsConfig), 'pts 15千');

    const defaultHtml = renderToStaticMarkup(
      React.createElement(RevenueGlobe, {
        locale: 'en',
        dataset: DEFAULT_GLOBE_DATASET,
      }),
    );
    assert.ok(defaultHtml.includes('$'), 'Default RevenueGlobe should render neutral $ currency');
    assert.equal(defaultHtml.includes('¥'), false, 'Default RevenueGlobe must not hardcode ¥');

    const eurHtml = renderToStaticMarkup(
      React.createElement(RevenueGlobe, {
        locale: 'en',
        dataset: DEFAULT_GLOBE_DATASET,
        currencyConfig: eurConfig,
        masked: true,
      }),
    );
    assert.ok(eurHtml.includes('€'), 'Configured RevenueGlobe should render custom € currency');
    assert.ok(eurHtml.includes('data-pii="money"'), 'Masked RevenueGlobe should mark monetary stats as PII');
  });
});
