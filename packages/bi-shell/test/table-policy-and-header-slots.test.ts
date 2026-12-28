import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { HEADER_SLOT_DISCIPLINE } from '@local-bi/contracts';
import type { DateRangeValue } from '@local-bi/ui-kit/arc/date-range-picker';
import { StandardDataTablePageLayout } from '../src/components/workbench/StandardDataTablePageLayout.tsx';
import { installMinimalDom } from './dom-harness.ts';

interface SampleRecordRow extends Record<string, unknown> {
  readonly id: string;
  readonly biz_date: string;
  readonly label: string;
  readonly amount: number;
}

const SAMPLE_ROWS: SampleRecordRow[] = [
  { id: 'r-old', biz_date: '2026-01-15', label: 'Historical Jan Row', amount: 100 },
  { id: 'r-prev', biz_date: '2026-12-27', label: 'Yesterday Row', amount: 200 },
  { id: 'r-today', biz_date: '2026-12-28', label: 'Latest Business Day Row', amount: 300 },
];

describe('StandardDataTablePageLayout tableKind/dateRangePolicy & Header Slot Discipline (bi-shell)', () => {
  test('event/record table auto-mounts unified DateRangePicker and filters initial paint strictly to latestBusinessDay', () => {
    const html = renderToStaticMarkup(
      React.createElement(StandardDataTablePageLayout<SampleRecordRow>, {
        tableKind: 'record',
        dateRangePolicy: {
          defaultPreset: 'all', // must be overridden to latest_business_day for record tables
          dateColumn: 'biz_date',
        },
        latestBusinessDay: '2026-12-28',
        filterBarCustom: React.createElement(
          'div',
          { 'data-testid': 'custom-cost-mode' },
          'Cost Mode',
        ),
        rows: SAMPLE_ROWS,
        columns: [
          { key: 'biz_date', label: 'Date' },
          { key: 'label', label: 'Label' },
          { key: 'amount', label: 'Amount', numeric: true },
        ],
        rowKey: 'id',
        locale: 'en',
      }),
    );

    assert.match(html, /data-table-kind="record"/);
    assert.match(html, /data-testid="table-date-range-picker-trigger"/);
    assert.match(html, /data-active-preset="today"/);
    assert.match(html, /Latest Business Day Row/);
    assert.doesNotMatch(html, /Historical Jan Row/);
    assert.doesNotMatch(html, /Yesterday Row/);
    // Business controls mount in custom header slot (`custom-business`)
    assert.match(html, /data-header-slot="custom-business"/);
    assert.match(html, /data-testid="custom-cost-mode"/);
  });

  test('entity table does NOT force-filter rows or auto-mount DateRangePicker when dateRangePolicy is omitted', () => {
    const html = renderToStaticMarkup(
      React.createElement(StandardDataTablePageLayout<SampleRecordRow>, {
        tableKind: 'entity',
        latestBusinessDay: '2026-12-28',
        rows: SAMPLE_ROWS,
        columns: [
          { key: 'biz_date', label: 'Date' },
          { key: 'label', label: 'Label' },
        ],
        rowKey: 'id',
        locale: 'en',
      }),
    );

    assert.match(html, /data-table-kind="entity"/);
    assert.doesNotMatch(html, /data-testid="table-date-range-picker"/);
    assert.match(html, /Historical Jan Row/);
    assert.match(html, /Latest Business Day Row/);
    assert.equal(HEADER_SLOT_DISCIPLINE.titleHeaderRightSlot, 'title_chrome_generic');
    assert.equal(HEADER_SLOT_DISCIPLINE.customHeaderSlot, 'custom_header_business');
  });

  test('event table infers date column when omitted and exposes mobile filter drawer trigger in mobile card mode', () => {
    const inferredHtml = renderToStaticMarkup(
      React.createElement(StandardDataTablePageLayout<SampleRecordRow>, {
        tableKind: 'event',
        latestBusinessDay: '2026-12-28',
        rows: SAMPLE_ROWS,
        columns: [
          { key: 'biz_date', label: 'Date' },
          { key: 'label', label: 'Label' },
        ],
        rowKey: 'id',
        locale: 'en',
      }),
    );
    assert.match(inferredHtml, /Latest Business Day Row/);
    assert.doesNotMatch(inferredHtml, /Historical Jan Row/);

    const mobileHtml = renderToStaticMarkup(
      React.createElement(StandardDataTablePageLayout<SampleRecordRow>, {
        tableKind: 'record',
        latestBusinessDay: '2026-12-28',
        rows: SAMPLE_ROWS,
        columns: [
          { key: 'biz_date', label: 'Date' },
          { key: 'label', label: 'Label' },
        ],
        rowKey: 'id',
        locale: 'en',
        forceMobileMode: true,
        mobileCardRenderer: (row) => React.createElement('div', null, row.label),
      }),
    );
    assert.match(mobileHtml, /data-testid="data-table-mobile-filter-trigger"/);
    assert.match(mobileHtml, /Latest Business Day Row/);
  });

  test('externalFilter consumer is re-notified when latestBusinessDay resolves asynchronously after mount', async () => {
    const dom = installMinimalDom({ lang: 'en' });
    const received: DateRangeValue[] = [];
    const root = createRoot(dom.rootContainer as unknown as Element);

    try {
      await act(async () => {
        root.render(
          React.createElement(StandardDataTablePageLayout<SampleRecordRow>, {
            tableKind: 'record',
            externalFilter: true,
            latestBusinessDay: undefined,
            onDateRangeChange: (next) => {
              received.push(next);
            },
            rows: SAMPLE_ROWS,
            columns: [
              { key: 'biz_date', label: 'Date' },
              { key: 'label', label: 'Label' },
            ],
            rowKey: 'id',
            locale: 'en',
          }),
        );
      });
      assert.equal(received.length, 1);

      await act(async () => {
        root.render(
          React.createElement(StandardDataTablePageLayout<SampleRecordRow>, {
            tableKind: 'record',
            externalFilter: true,
            latestBusinessDay: '2026-12-20',
            onDateRangeChange: (next) => {
              received.push(next);
            },
            rows: SAMPLE_ROWS,
            columns: [
              { key: 'biz_date', label: 'Date' },
              { key: 'label', label: 'Label' },
            ],
            rowKey: 'id',
            locale: 'en',
          }),
        );
      });

      assert.ok(received.length >= 2, `Expected re-notification when latestBusinessDay resolved, got ${JSON.stringify(received)}`);
      assert.deepEqual(received[received.length - 1], {
        startDate: '2026-12-20',
        endDate: '2026-12-20',
      });
    } finally {
      await act(async () => {
        root.unmount();
      });
      dom.cleanup();
    }
  });
});
