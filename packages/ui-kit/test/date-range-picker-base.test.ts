import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  ALL_TIME_DATE_RANGE_PRESETS,
  DEFAULT_DATE_RANGE_PRESETS,
  DateRangePicker as RootDateRangePicker,
  computeDateRangePreset,
  inferMatchingPreset,
} from '../src/index.ts';
import { DateRangePicker as ArcDateRangePicker } from '../src/arc/index.ts';
import { DateRangePicker as SubpathDateRangePicker } from '../src/arc/date-range-picker/index.ts';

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
  });
});
