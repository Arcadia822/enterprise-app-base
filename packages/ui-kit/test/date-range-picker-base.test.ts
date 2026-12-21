import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  ALL_TIME_DATE_RANGE_PRESETS,
  DEFAULT_DATE_RANGE_PRESETS,
  DateRangePicker as RootDateRangePicker,
  computeDateRangePreset,
  inferMatchingPreset,
  normalizeDateRange,
} from '../src/index.ts';
import { DateRangePicker as ArcDateRangePicker } from '../src/arc/index.ts';
import { DateRangePicker as SubpathDateRangePicker } from '../src/arc/date-range-picker/index.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe('DateRangePicker base re-exports, all-time preset, clearable, and custom inputs', () => {
  test('re-exports DateRangePicker identically from root, /arc, and /arc/date-range-picker', () => {
    assert.equal(RootDateRangePicker, ArcDateRangePicker);
    assert.equal(RootDateRangePicker, SubpathDateRangePicker);
  });

  test('supports all-time preset while keeping DEFAULT_DATE_RANGE_PRESETS backward compatible', () => {
    assert.deepEqual(DEFAULT_DATE_RANGE_PRESETS, [
      'today',
      'last_7_days',
      'last_30_days',
      'this_month',
      'last_month',
      'this_quarter',
      'ytd',
    ]);
    assert.equal(ALL_TIME_DATE_RANGE_PRESETS[0], 'all');
    assert.deepEqual(computeDateRangePreset('all', '2026-12-21'), {
      startDate: '',
      endDate: '',
    });
    assert.equal(
      inferMatchingPreset({ startDate: '', endDate: '' }, '2026-12-21', ALL_TIME_DATE_RANGE_PRESETS),
      'all',
    );
    assert.equal(
      inferMatchingPreset({ startDate: '', endDate: '' }, '2026-12-21', DEFAULT_DATE_RANGE_PRESETS),
      'custom',
    );

    const zhHtml = renderToStaticMarkup(
      React.createElement(RootDateRangePicker, {
        value: { startDate: '', endDate: '' },
        onChange: () => {},
        presets: ALL_TIME_DATE_RANGE_PRESETS,
        referenceDate: '2026-12-21',
        locale: 'zh-CN',
        clearable: true,
        showCustomInputs: true,
      }),
    );
    assert.match(zhHtml, /data-active-preset="all"/);
    assert.match(zhHtml, />全部时间</);

    const enHtml = renderToStaticMarkup(
      React.createElement(RootDateRangePicker, {
        value: { startDate: '2026-12-15', endDate: '2026-12-21' },
        onChange: () => {},
        presets: ALL_TIME_DATE_RANGE_PRESETS,
        referenceDate: '2026-12-21',
        locale: 'en-US',
        clearable: true,
        showCustomInputs: true,
      }),
    );
    assert.match(enHtml, /data-active-preset="last_7_days"/);
    assert.match(enHtml, />Last 7 days</);

    // SSR hydration safety: without explicit referenceDate, concrete value stays "custom" (never calls new Date())
    const ssrConcreteHtml = renderToStaticMarkup(
      React.createElement(RootDateRangePicker, {
        value: { startDate: '2026-12-21', endDate: '2026-12-21' },
        onChange: () => {},
        presets: ALL_TIME_DATE_RANGE_PRESETS,
        locale: 'zh-CN',
      }),
    );
    assert.match(ssrConcreteHtml, /data-active-preset="custom"/);
    assert.match(ssrConcreteHtml, /2026-12-21 ~ 2026-12-21/);

    // SSR hydration safety: without explicit referenceDate, empty range with "all" preset still resolves to "all"
    const ssrAllHtml = renderToStaticMarkup(
      React.createElement(RootDateRangePicker, {
        value: { startDate: '', endDate: '' },
        onChange: () => {},
        presets: ALL_TIME_DATE_RANGE_PRESETS,
        locale: 'zh-CN',
      }),
    );
    assert.match(ssrAllHtml, /data-active-preset="all"/);
    assert.match(ssrAllHtml, />全部时间</);
  });

  test('supports defaultOpen, custom date inputs with Enter/Apply, and clearable reset wiring', () => {
    const openHtml = renderToStaticMarkup(
      React.createElement(RootDateRangePicker, {
        value: { startDate: '2026-11-01', endDate: '2026-11-10' },
        onChange: () => {},
        presets: ALL_TIME_DATE_RANGE_PRESETS,
        referenceDate: '2026-12-21',
        locale: 'zh-CN',
        clearable: true,
        showCustomInputs: true,
        defaultOpen: true,
      }),
    );
    assert.match(openHtml, /aria-expanded="true"/);

    // Verify custom input normalization & min/max clamping used by handleApplyCustomInputs
    assert.deepEqual(
      normalizeDateRange({ startDate: '2026-11-20', endDate: '2026-11-05' }, '2026-11-01', '2026-11-15'),
      { startDate: '2026-11-05', endDate: '2026-11-15' },
    );

    // Verify Enter key prevention, calendar-click input sync, and clearable footer markup in DateRangePicker
    const pickerSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/arc/date-range-picker/date-range-picker.tsx'),
      'utf8',
    );
    assert.match(pickerSrc, /data-testid=\{`\$\{testId\}-custom-inputs`\}/);
    assert.match(pickerSrc, /data-testid=\{`\$\{testId\}-start-input`\}/);
    assert.match(pickerSrc, /data-testid=\{`\$\{testId\}-end-input`\}/);
    assert.match(pickerSrc, /data-testid=\{`\$\{testId\}-apply-custom`\}/);
    assert.match(pickerSrc, /data-testid=\{`\$\{testId\}-clear`\}/);
    assert.match(pickerSrc, /if \(e\.key === "Enter"\)\s*\{\s*e\.preventDefault\(\);/);
  });
});
