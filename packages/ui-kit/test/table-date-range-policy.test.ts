import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  DEFAULT_LOCAL_MAX_ROWS,
  DEFAULT_LOCAL_WINDOW_DAYS,
  countCalendarDaysInclusive,
  isEventOrRecordTable,
  resolveEffectiveDateRangePolicy,
  resolveInitialTableDateRange,
  shouldUseServerDrilldownFallback,
  type TableDataset,
} from '../src/lib/table-schema.ts';
import {
  SCREEN_SHELL_HEADER_SLOT_CONTRACT,
  ScreenShell,
} from '../src/arc/screen-shell/screen-shell.tsx';

describe('Table kind & dateRangePolicy contracts (ui-kit)', () => {
  test('event and record tables strictly default to latest_business_day (today only), never full history', () => {
    assert.equal(isEventOrRecordTable('event'), true);
    assert.equal(isEventOrRecordTable('record'), true);
    assert.equal(isEventOrRecordTable('entity'), false);
    assert.equal(isEventOrRecordTable(undefined), false);

    // Even if a caller attempts to pass defaultPreset: 'all' or 'year', event/record tables enforce latest_business_day.
    const eventPolicy = resolveEffectiveDateRangePolicy({
      tableKind: 'event',
      dateRangePolicy: { defaultPreset: 'all', dateColumn: 'event_date' },
    });
    assert.equal(eventPolicy.defaultPreset, 'latest_business_day');
    assert.equal(eventPolicy.dateColumn, 'event_date');
    assert.equal(eventPolicy.localWindowDays, DEFAULT_LOCAL_WINDOW_DAYS);
    assert.equal(eventPolicy.localMaxRows, DEFAULT_LOCAL_MAX_ROWS);
    assert.equal(eventPolicy.autoMountDateRangePicker, true);

    const recordInit = resolveInitialTableDateRange({
      tableKind: 'record',
      dateRangePolicy: { defaultPreset: 'year', dateColumn: 'biz_date' },
      latestBusinessDay: '2026-12-28',
    });
    assert.deepEqual(recordInit.range, {
      startDate: '2026-12-28',
      endDate: '2026-12-28',
    });
    assert.equal(recordInit.presetId, 'today');
    assert.equal(recordInit.policy.defaultPreset, 'latest_business_day');
  });

  test('entity tables respect explicit dateRangePolicy presets and default to all', () => {
    const entityDefault = resolveInitialTableDateRange({
      tableKind: 'entity',
      latestBusinessDay: '2026-12-28',
    });
    assert.deepEqual(entityDefault.range, { startDate: '', endDate: '' });
    assert.equal(entityDefault.presetId, 'all');
    assert.equal(entityDefault.policy.autoMountDateRangePicker, false);

    const entityMonth = resolveInitialTableDateRange({
      tableKind: 'entity',
      dateRangePolicy: { defaultPreset: 'month', dateColumn: 'updated_at' },
      latestBusinessDay: '2026-12-28',
    });
    assert.deepEqual(entityMonth.range, {
      startDate: '2026-12-01',
      endDate: '2026-12-28',
    });
    assert.equal(entityMonth.presetId, 'this_month');
    assert.equal(entityMonth.policy.autoMountDateRangePicker, true);

    const dataset: TableDataset = {
      id: 'ledger_records',
      label: 'Ledger Records',
      tableKind: 'record',
      dateRangePolicy: {
        defaultPreset: 'latest_business_day',
        dateColumn: 'biz_date',
        localWindowDays: 90,
        localMaxRows: 200_000,
      },
      rows: [],
      schema: [],
    };
    assert.equal(dataset.tableKind, 'record');
    assert.equal(dataset.dateRangePolicy?.localWindowDays, 90);
  });

  test('shouldUseServerDrilldownFallback enforces >90d and >200,000 rows thresholds', () => {
    assert.equal(
      countCalendarDaysInclusive({ startDate: '2026-12-28', endDate: '2026-12-28' }),
      1,
    );
    assert.equal(
      countCalendarDaysInclusive({ startDate: '2026-09-30', endDate: '2026-12-28' }),
      90,
    );
    assert.equal(
      countCalendarDaysInclusive({ startDate: '2026-09-29', endDate: '2026-12-28' }),
      91,
    );

    const withinWindow = shouldUseServerDrilldownFallback({
      range: { startDate: '2026-09-30', endDate: '2026-12-28' },
      tableKind: 'record',
      estimatedRows: 50_000,
    });
    assert.equal(withinWindow.useServer, false);
    assert.equal(withinWindow.windowDays, 90);

    const exceedsWindow = shouldUseServerDrilldownFallback({
      range: { startDate: '2026-09-29', endDate: '2026-12-28' },
      tableKind: 'record',
      estimatedRows: 50_000,
    });
    assert.equal(exceedsWindow.useServer, true);
    assert.equal(exceedsWindow.reason, 'window_exceeded');
    assert.equal(exceedsWindow.windowDays, 91);

    const exceedsRows = shouldUseServerDrilldownFallback({
      range: { startDate: '2026-12-28', endDate: '2026-12-28' },
      tableKind: 'record',
      estimatedRows: 200_001,
    });
    assert.equal(exceedsRows.useServer, true);
    assert.equal(exceedsRows.reason, 'row_limit_exceeded');

    const unboundedEvent = shouldUseServerDrilldownFallback({
      range: { startDate: '', endDate: '' },
      tableKind: 'event',
    });
    assert.equal(unboundedEvent.useServer, true);
    assert.equal(unboundedEvent.reason, 'window_exceeded');
  });

  test('ScreenShell stamps explicit header slot discipline attributes', () => {
    assert.equal(SCREEN_SHELL_HEADER_SLOT_CONTRACT.titleRightSlot, 'title_chrome_generic');
    assert.equal(SCREEN_SHELL_HEADER_SLOT_CONTRACT.customHeaderSlot, 'custom_header_business');

    const html = renderToStaticMarkup(
      React.createElement(ScreenShell, {
        workspace: { name: 'Demo BI' },
        nav: [{ id: 'records', label: 'Records' }],
        activeId: 'records',
        header: {
          title: 'Records',
          actions: React.createElement('button', { type: 'button' }, 'Export'),
          below: React.createElement('div', { 'data-testid': 'business-toggle' }, 'Mode'),
        },
        children: React.createElement('div', null, 'Body'),
      }),
    );

    assert.match(html, /data-header-slot="title-chrome"/);
    assert.match(html, /data-header-slot="custom-business"/);
  });
});
