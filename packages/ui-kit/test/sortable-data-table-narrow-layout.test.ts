import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SortableDataTable } from '../src/arc/sortable-data-table/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const UI_KIT_SRC = path.resolve(TEST_DIR, '../src');

describe('SortableDataTable narrow-screen unified aligned table regression', () => {
  test('removes all <=620px detached-header, flex-wrap fold, tr::after, and stripFade rules', () => {
    const tableCss = fs.readFileSync(
      path.join(UI_KIT_SRC, 'arc/sortable-data-table/sortable-data-table.module.css'),
      'utf8',
    );
    const tableTsx = fs.readFileSync(
      path.join(UI_KIT_SRC, 'arc/sortable-data-table/sortable-data-table.tsx'),
      'utf8',
    );

    assert.equal(
      tableCss.includes('max-width: 620px'),
      false,
      'Must not contain <=620px detached-header/fold media query',
    );
    assert.equal(
      tableCss.includes('flex-wrap: wrap'),
      false,
      'Must not fold table rows via flex-wrap',
    );
    assert.equal(
      tableCss.includes('flex-basis: 100%'),
      false,
      'Must not inject tr::after flex-basis: 100% line break',
    );
    assert.equal(
      tableCss.includes('stripFade'),
      false,
      'Must not retain obsolete @keyframes stripFade or animation-timeline strip fade',
    );
    assert.equal(
      tableCss.includes('display: block; width: 100%; min-width: 0;'),
      false,
      'Must keep true HTML <table> display across all viewport widths',
    );

    // Must preserve sticky header and single-line non-wrapping cells in unified lockstep scroller
    assert.ok(tableCss.includes('.table thead th { position: sticky; top: 0; z-index: 2; }'));
    assert.ok(tableCss.includes('white-space: nowrap'));
    assert.ok(tableCss.includes('min-width: 560px'));
    assert.ok(tableCss.includes('.scroller { position: relative; overflow-x: auto;'));
    assert.ok(tableCss.includes('scrollbar-width: none;'));
    assert.ok(tableCss.includes('.scroller::-webkit-scrollbar { display: none; }'));
    assert.ok(tableCss.includes('data-reduce-motion="true"'));

    // Must remove mobile header strip auto-scroll logic from TSX
    assert.equal(
      tableTsx.includes('strip.scrollTo'),
      false,
      'Must remove obsolete mobile header strip auto-scroll logic',
    );
    assert.equal(
      tableTsx.includes('seenSort'),
      false,
      'Must remove obsolete seenSort ref used only for mobile strip scrolling',
    );
  });

  test('DrilldownModal unifies 2D scrolling on its ScrollArea viewport without width: max-content Blink fixed-table blow-up', () => {
    const modalCss = fs.readFileSync(
      path.join(UI_KIT_SRC, 'arc/drilldown-modal/drilldown-modal.module.css'),
      'utf8',
    );
    const modalCssNoComments = modalCss.replace(/\/\*[\s\S]*?\*\//g, '');

    assert.ok(modalCssNoComments.includes('.tableScroll [data-table-wrapper]'));
    assert.equal(
      /width\s*:\s*max-content/i.test(modalCssNoComments),
      false,
      'drilldown-modal.module.css must NOT set width: max-content around a table-layout: fixed table (triggers Blink ~960,000px blow-up)',
    );
    assert.ok(modalCssNoComments.includes('width: 100%;'));
    assert.ok(modalCssNoComments.includes('min-width: 100%;'));
    assert.ok(modalCssNoComments.includes('.tableScroll [data-table-scroller]'));
    assert.ok(modalCssNoComments.includes('overflow: visible;'));
  });

  test('renders true unified <table>/<thead>/<tbody> with data-table-wrapper and data-table-scroller attributes', () => {
    const html = renderToStaticMarkup(
      React.createElement(SortableDataTable, {
        rowKey: 'id',
        columns: [
          { key: 'name', label: 'Account' },
          { key: 'region', label: 'Region' },
          { key: 'revenue', label: 'Revenue', numeric: true },
        ],
        rows: [
          { id: 'r1', name: 'Acme Corp', region: 'APAC', revenue: 125000 },
          { id: 'r2', name: 'Northwind', region: 'EMEA', revenue: 98000 },
        ],
      }),
    );

    assert.ok(html.includes('data-table-wrapper=""'));
    assert.ok(html.includes('data-table-scroller=""'));
    assert.ok(html.includes('<table '));
    assert.ok(html.includes('<thead '));
    assert.ok(html.includes('<tbody '));
    assert.ok(html.includes('Acme Corp'));
    assert.ok(html.includes('Northwind'));
  });
});
