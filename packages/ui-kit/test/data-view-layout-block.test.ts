import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DataViewLayoutBlock } from '../src/arc/page-layouts/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));

describe('DataViewLayoutBlock (@local-bi/ui-kit)', () => {
  test('table variant defaults to flushBody=true, bodyScroll=none, and renders toolbar/banners/body/summary footer', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        DataViewLayoutBlock,
        {
          variant: 'table',
          toolbarFlush: true,
          toolbarAriaLabel: 'Table filters',
          toolbar: React.createElement('div', { 'data-testid': 'mock-filter-bar' }, 'FilterBar'),
          secondaryToolbarPosition: 'above',
          secondaryToolbar: React.createElement(
            'div',
            { 'data-testid': 'mock-saved-views' },
            'SavedViews',
          ),
          banners: React.createElement('div', { role: 'status' }, 'Status notice'),
          footerStart: React.createElement('span', null, '42 records'),
          summaryItems: [
            { id: 'total', label: 'Total', value: '$120k', subValue: '(80%)' },
            { id: 'gap', label: 'Gap', value: '-$12k', tone: 'danger', testId: 'metric-gap' },
          ],
          dataAttributes: { 'cost-mode': 'full', invalid_key: 'ignored' },
          testId: 'sample-table-view',
        },
        React.createElement('div', { 'data-testid': 'table-frame' }, 'Table Grid'),
      ),
    );

    assert.match(html, /data-testid="sample-table-view"/);
    assert.match(html, /data-layout="data-view"/);
    assert.match(html, /data-variant="table"/);
    assert.match(html, /data-flush-body="true"/);
    assert.match(html, /data-body-scroll="none"/);
    assert.match(html, /data-cost-mode="full"/);
    assert.doesNotMatch(html, /invalid_key/);

    // Secondary toolbar positioned above primary toolbar
    const secondaryIdx = html.indexOf('data-slot="secondary-toolbar"');
    const primaryIdx = html.indexOf('data-slot="toolbar"');
    assert.ok(secondaryIdx > -1 && primaryIdx > -1 && secondaryIdx < primaryIdx);

    // Stage 5A header slot contract: toolbar is custom-business
    assert.match(html, /data-slot="toolbar"[^>]*data-header-slot="custom-business"/);
    assert.match(html, /data-slot="toolbar"[^>]*data-flush="true"/);

    // Banners, body, and structured 38px summary footer
    assert.match(html, /data-slot="banners"/);
    assert.match(html, /Status notice/);
    assert.match(html, /data-testid="table-frame"/);
    assert.match(html, /data-slot="footer"[^>]*data-tone="muted"/);
    assert.match(html, /42 records/);
    assert.match(html, /data-summary-metric="total"/);
    assert.match(html, /data-testid="metric-gap"/);
    assert.match(html, /data-tone="danger"/);
    assert.match(html, /\(80%\)/);
  });

  test('tool variant defaults to padded body with ScrollArea and supports structured toolbar slots & detail drawer', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        DataViewLayoutBlock,
        {
          variant: 'tool',
          title: 'Funnel Workbench',
          badge: React.createElement('span', null, 'Beta'),
          subtitle: 'Updated 5m ago',
          headerActions: React.createElement('button', { type: 'button' }, 'Export'),
          viewSwitcher: React.createElement('div', { 'data-testid': 'switcher' }, 'Table A | Table B'),
          filters: React.createElement('div', { 'data-testid': 'filters' }, 'Date filter'),
          toolbarActions: React.createElement('button', { type: 'button' }, 'Settings'),
          secondaryToolbar: React.createElement('div', null, 'View Tabs'),
          detailSlot: React.createElement('div', { 'data-testid': 'inspector-content' }, 'Inspector'),
          detailLabel: 'Stage Inspector',
          detailWidth: 360,
        },
        React.createElement('div', { 'data-testid': 'tool-canvas' }, 'Analytics Canvas'),
      ),
    );

    assert.match(html, /data-variant="tool"/);
    assert.match(html, /data-flush-body="false"/);
    assert.match(html, /data-body-scroll="vertical"/);

    // Standalone single-line header with title-chrome actions slot
    assert.match(html, /data-slot="header"/);
    assert.match(html, /Funnel Workbench/);
    assert.match(html, /data-slot="header-badge"/);
    assert.match(html, /data-slot="header-subtitle"/);
    assert.match(html, /data-header-slot="title-chrome"/);

    // Structured toolbar slots and secondaryToolbar below primary toolbar
    const primaryIdx = html.indexOf('data-slot="toolbar"');
    const secondaryIdx = html.indexOf('data-slot="secondary-toolbar"');
    assert.ok(primaryIdx > -1 && secondaryIdx > -1 && primaryIdx < secondaryIdx);
    assert.match(html, /data-slot="view-switcher"/);
    assert.match(html, /data-slot="filters"/);
    assert.match(html, /data-slot="toolbar-actions"/);

    // Detail drawer rendered with clamped width custom property
    assert.match(html, /data-detail-open="true"/);
    assert.match(html, /aria-label="Stage Inspector"/);
    assert.match(html, /--data-view-drawer-width:360px/);
    assert.match(html, /data-testid="inspector-content"/);

    // ScrollArea mounted for vertical tool scrolling
    assert.match(html, /data-scroll-area/);
  });

  test('headerHoisted suppresses standalone header and detailOpen=false hides drawer alias', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        DataViewLayoutBlock,
        {
          title: 'Hoisted Title',
          headerActions: React.createElement('button', { type: 'button' }, 'Share'),
          headerHoisted: true,
          drawer: React.createElement('div', null, 'Hidden drawer'),
          detailOpen: false,
          footer: React.createElement('div', { 'data-testid': 'custom-footer' }, 'Page 1 of 5'),
          footerTone: 'surface',
          footerFlush: true,
        },
        React.createElement('div', null, 'Body'),
      ),
    );

    assert.doesNotMatch(html, /data-slot="header"/);
    assert.doesNotMatch(html, /data-slot="detail"/);
    assert.doesNotMatch(html, /Hidden drawer/);
    assert.match(html, /data-slot="footer"[^>]*data-tone="surface"[^>]*data-flush="true"/);
    assert.match(html, /data-testid="custom-footer"/);
  });

  test('semantic layout CSS tokens exist in foundation.css for light, dark, and high-contrast themes without raw native scrollbars', () => {
    const foundationCss = fs.readFileSync(
      path.resolve(TEST_DIR, '../src/arc/foundation.css'),
      'utf-8',
    );
    assert.match(foundationCss, /--data-view-pad-x:/);
    assert.match(foundationCss, /--data-view-toolbar-min-height:/);
    assert.match(foundationCss, /--data-view-footer-min-height:\s*38px;/);
    assert.match(foundationCss, /:root\[data-contrast="high"\]/);
    assert.match(foundationCss, /:root\[data-palette\$="-high-contrast"\]/);
    assert.match(foundationCss, /@media\s*\(prefers-contrast:\s*more\)/);

    const moduleCss = fs.readFileSync(
      path.resolve(TEST_DIR, '../src/arc/page-layouts/data-view-layout-block.module.css'),
      'utf-8',
    );
    assert.doesNotMatch(moduleCss, /overflow(?:-[xy])?\s*:\s*(?:auto|scroll)/);
    assert.doesNotMatch(moduleCss, /cellSub/);
  });
});
