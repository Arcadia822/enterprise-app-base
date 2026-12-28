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
          dataAttributes: {
            'cost-mode': 'full',
            'data-density': 'compact',
            'data-': 'empty-suffix-ignored',
            Upper: 'uppercase-ignored',
            'DATA-foo': 'uppercase-prefix-ignored',
            invalid_key: 'underscore-ignored',
            variant: 'reserved-ignored',
          },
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
    assert.match(html, /data-density="compact"/);
    assert.doesNotMatch(html, /empty-suffix-ignored/);
    assert.doesNotMatch(html, /uppercase-ignored/);
    assert.doesNotMatch(html, /uppercase-prefix-ignored/);
    assert.doesNotMatch(html, /underscore-ignored/);
    assert.doesNotMatch(html, /reserved-ignored/);

    // Secondary toolbar positioned above primary toolbar
    const secondaryIdx = html.indexOf('data-slot="secondary-toolbar"');
    const primaryIdx = html.indexOf('data-slot="toolbar"');
    assert.ok(secondaryIdx > -1 && primaryIdx > -1 && secondaryIdx < primaryIdx);

    // Stage 5A header slot contract: toolbar is custom-business without ARIA roving-tabindex role="toolbar"
    assert.match(html, /data-slot="toolbar"[^>]*data-header-slot="custom-business"/);
    assert.match(html, /data-slot="toolbar"[^>]*data-flush="true"/);
    assert.match(html, /role="region"[^>]*aria-label="Table filters"/);
    assert.doesNotMatch(html, /role="toolbar"/);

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

    // Standalone single-line header uses <h2> (never duplicate <h1>) with title-chrome actions slot
    assert.match(html, /data-slot="header"/);
    assert.match(html, /<h2[^>]*>Funnel Workbench<\/h2>/);
    assert.doesNotMatch(html, /<h1[\s>]/);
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

    // Whitespace-only title must not emit an empty <h2> or standalone header
    const blankTitleHtml = renderToStaticMarkup(
      React.createElement(
        DataViewLayoutBlock,
        { title: '   ' },
        React.createElement('div', null, 'Body'),
      ),
    );
    assert.doesNotMatch(blankTitleHtml, /data-slot="header"/);
    assert.doesNotMatch(blankTitleHtml, /<h2/);
  });

  test('theme tokens and responsive padding cascade cleanly across light, dark, high-contrast, and ScreenShell phone container queries', () => {
    const foundationCss = fs.readFileSync(
      path.resolve(TEST_DIR, '../src/arc/foundation.css'),
      'utf-8',
    );
    // Horizontal padding token must NOT be frozen on :root so ScreenShell's @container --shell-pad-x (12px on phone) inherits cleanly
    assert.doesNotMatch(foundationCss, /--data-view-pad-x\s*:/);
    assert.match(foundationCss, /--data-view-toolbar-min-height:\s*44px;/);
    assert.match(foundationCss, /--data-view-footer-min-height:\s*38px;/);

    // Dark theme defines calibrated surface/muted/border tokens consumed by DataViewLayoutBlock
    const darkBlockMatch = foundationCss.match(/:root\[data-theme="dark"\]\s*\{([\s\S]*?)\n\}/);
    assert.ok(darkBlockMatch, 'Expected :root[data-theme="dark"] block in foundation.css');
    assert.match(darkBlockMatch[1]!, /--surface:\s*oklch\(/);
    assert.match(darkBlockMatch[1]!, /--surface-muted:\s*oklch\(/);
    assert.match(darkBlockMatch[1]!, /--border:\s*oklch\(/);
    assert.match(darkBlockMatch[1]!, /--border-subtle:\s*oklch\(/);

    // Explicit data-contrast="high" must appear AFTER -high-contrast palette so --foreground divider wins
    const paletteHighIdx = foundationCss.indexOf(':root[data-palette$="-high-contrast"]');
    const explicitHighIdx = foundationCss.indexOf(':root[data-contrast="high"]');
    assert.ok(paletteHighIdx > -1 && explicitHighIdx > -1 && explicitHighIdx > paletteHighIdx);
    assert.match(foundationCss, /@media\s*\(prefers-contrast:\s*more\)/);

    const moduleCss = fs.readFileSync(
      path.resolve(TEST_DIR, '../src/arc/page-layouts/data-view-layout-block.module.css'),
      'utf-8',
    );
    assert.match(moduleCss, /var\(--data-view-pad-x,\s*var\(--shell-pad-x,\s*20px\)\)/);
    assert.match(moduleCss, /@container\s+screen-shell\s*\(max-width:\s*768px\)/);
    // Must not hardcode a 640px --data-view-pad-x override that diverges from ScreenShell's 12px --shell-pad-x
    assert.doesNotMatch(moduleCss, /--data-view-pad-x\s*:/);
    assert.doesNotMatch(moduleCss, /overflow(?:-[xy])?\s*:\s*(?:auto|scroll)/);
    assert.doesNotMatch(moduleCss, /cellSub/);
  });
});
