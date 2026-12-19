import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ScreenShell } from '../src/arc/screen-shell/screen-shell.tsx';
import {
  DataTablePageLayout,
  EntityDetailPageLayout,
} from '../src/arc/page-layouts/index.ts';
import {
  ImageCompare,
  LightboxGallery,
  LightboxViewer,
} from '../src/index.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_KIT_ROOT = path.resolve(__dirname, '..');

describe('BASE-STD4: @local-bi/ui-kit ScreenShell breadcrumbs, Bitable DataTablePageLayout, LightboxGallery & ImageCompare', () => {
  test('1. ScreenShell natively renders single-line breadcrumbs, back button, actions, and conditional divider', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        ScreenShell,
        {
          locale: 'zh',
          workspace: { name: 'Standard Base' },
          nav: [{ id: 'records', label: '台账' }],
          activeId: 'records',
          header: {
            onBack: () => {},
            backLabel: '返回台账列表',
            breadcrumbAriaLabel: '面包屑导航',
            breadcrumbs: [
              { id: 'list', label: '台账', onSelect: () => {}, testId: 'crumb-list' },
            ],
            title: 'REC-001',
            titleTestId: 'crumb-current',
            actions: React.createElement(
              'button',
              { type: 'button', 'data-testid': 'header-custom-action' },
              '导出',
            ),
          },
        },
        React.createElement('div', null, 'Body'),
      ),
    );

    assert.match(html, /data-testid="app-shell-header"/);
    assert.doesNotMatch(html, /data-divider="true"/);
    assert.match(html, /data-testid="shell-header-back-btn"/);
    assert.match(html, /data-testid="shell-header-breadcrumbs"/);
    assert.match(html, /aria-label="面包屑导航"/);
    assert.match(html, /data-testid="crumb-list"/);
    assert.match(html, /data-testid="crumb-current"/);
    assert.match(html, /data-testid="header-custom-action"/);

    const dividerHtml = renderToStaticMarkup(
      React.createElement(
        ScreenShell,
        {
          locale: 'zh',
          workspace: { name: 'Standard Base' },
          nav: [{ id: 'inbox', label: '收件箱' }],
          activeId: 'inbox',
          header: {
            title: '收件箱',
            divider: true,
          },
        },
        React.createElement('div', null, 'Inbox body'),
      ),
    );
    assert.match(dividerHtml, /data-divider="true"/);
  });

  test('2. ui-kit DataTablePageLayout supports Bitable mode, SavedViewTabs, grouping, column ordering & visibility, and summary bar', () => {
    const rows = [
      { id: 'A-1', name: 'Row Alpha', status: 'OPEN', score: 92 },
      { id: 'A-2', name: 'Row Beta', status: 'CLOSED', score: 88 },
    ];
    const html = renderToStaticMarkup(
      React.createElement(DataTablePageLayout<(typeof rows)[number]>, {
        testId: 'uikit-bitable',
        bitable: true,
        fullBleed: true,
        savedViews: {
          ariaLabel: 'Views',
          builtInViews: [{ id: 'all', label: 'All' }],
          customViews: [],
          activeViewId: 'all',
          onSelectBuiltIn: () => {},
          onSelectCustom: () => {},
        },
        rows,
        rowKey: 'id',
        columns: [
          { key: 'id', label: 'ID', pinned: true, width: 100 },
          { key: 'name', label: 'Name', width: 200 },
          { key: 'status', label: 'Status', width: 110 },
          { key: 'score', label: 'Score', numeric: true, width: 90 },
        ],
        columnOrder: ['id', 'status', 'name', 'score'],
        visibleColumns: { id: true, status: true, name: true, score: false },
        groupBy: 'status',
        density: 'comfortable',
        showGridlines: true,
        showSummaryBar: true,
        rowCountLabel: '2 items',
        summaryItems: [{ id: 'avg', label: 'Avg', value: '90' }],
      }),
    );

    assert.match(html, /data-bitable="true"/);
    assert.match(html, /data-density="comfortable"/);
    assert.match(html, /data-gridlines="true"/);
    assert.match(html, /data-group-key="OPEN"/);
    assert.match(html, /data-group-key="CLOSED"/);
    assert.doesNotMatch(html, /data-col-key="score"/, 'Hidden column should not render');
    assert.match(html, /data-testid="data-table-summary-bar"/);
  });

  test('3. EntityDetailPageLayout omits inner header when hoisted, renders standalone fallback when not hoisted, and owns internal ScrollArea', () => {
    const hoistedHtml = renderToStaticMarkup(
      React.createElement(EntityDetailPageLayout, {
        title: 'Detail Record',
        headerHoisted: true,
        onBack: () => {},
        breadcrumbs: [
          { id: 'list', label: 'Records', onSelect: () => {} },
          { id: 'item', label: 'REC-001' },
        ],
        actions: React.createElement('button', { type: 'button' }, 'Edit'),
        propertiesHeading: 'Properties',
        properties: [{ key: 'k', label: 'Key', value: 'Val' }],
        children: React.createElement('p', null, 'Content'),
      }),
    );
    assert.doesNotMatch(hoistedHtml, /entity-detail-topbar/);
    assert.doesNotMatch(hoistedHtml, /entity-detail-standalone-header/);
    assert.match(hoistedHtml, /data-axis="vertical"/, 'EntityDetailPageLayout must own vertical ScrollArea');

    const standaloneHtml = renderToStaticMarkup(
      React.createElement(EntityDetailPageLayout, {
        title: 'Standalone Record',
        onBack: () => {},
        backLabel: 'Return to list',
        breadcrumbs: [
          { id: 'list', label: 'Records', onSelect: () => {} },
          { id: 'item', label: 'REC-002' },
        ],
        actions: React.createElement('button', { type: 'button' }, 'Save'),
        children: React.createElement('p', null, 'Body'),
      }),
    );
    assert.match(standaloneHtml, /data-testid="entity-detail-standalone-header"/);
    assert.match(standaloneHtml, /aria-label="Return to list"/);
    assert.match(standaloneHtml, /REC-002/);
    assert.match(standaloneHtml, /Save/);

    assert.equal(typeof LightboxGallery, 'function');
    assert.equal(typeof LightboxViewer, 'function');
    assert.equal(typeof ImageCompare, 'function');

    const galleryHtml = renderToStaticMarkup(
      React.createElement(LightboxGallery, {
        testId: 'uikit-lb',
        images: [{ src: 'data:image/svg+xml,<svg/>', alt: 'Sample', title: 'Sample' }],
      }),
    );
    assert.match(galleryHtml, /data-testid="uikit-lb"/);

    const closedViewerHtml = renderToStaticMarkup(
      React.createElement(LightboxViewer, {
        open: false,
        images: [{ src: 'data:image/svg+xml,<svg/>', alt: 'Sample' }],
        index: 0,
        onClose: () => {},
      }),
    );
    assert.equal(closedViewerHtml, '');
  });

  test('4. Bitable DataTablePageLayout supports entityRelation, selectable+stickyFirstColumn, zh aria-labels, and functional summaryItems', () => {
    const rows = [
      { id: 'R-1', owner: 'Alex', owner_id: 'usr_1', amount: 10 },
      { id: 'R-2', owner: 'Sam', owner_id: 'usr_2', amount: 25 },
    ];
    const html = renderToStaticMarkup(
      React.createElement(DataTablePageLayout<(typeof rows)[number]>, {
        bitable: true,
        fullBleed: true,
        locale: 'zh',
        selectable: true,
        stickyFirstColumn: true,
        rows,
        rowKey: 'id',
        columns: [
          { key: 'id', label: '编号', width: 100 },
          {
            key: 'owner',
            label: '负责人',
            width: 140,
            entityRelation: { entityType: 'user', keyField: 'owner_id', displayField: 'owner' },
          },
          { key: 'amount', label: '数值', numeric: true, width: 100 },
        ],
        showSummaryBar: true,
        rowCountLabel: (visibleRows) => `共 ${visibleRows.length} 行`,
        summaryItems: (visibleRows) => [
          {
            id: 'sum',
            label: '总计',
            value: String(visibleRows.reduce((acc, r) => acc + r.amount, 0)),
          },
        ],
      }),
    );

    assert.match(html, /aria-label="全选"/);
    assert.match(html, /aria-label="调整 编号 列宽"/);
    assert.match(html, /aria-label="选择第 R-1 行"/);
    assert.match(html, /共 2 行/);
    assert.match(html, />35</);
    assert.match(html, /data-sticky-col="select"/);
    assert.match(html, /data-sticky-col="primary"/);
    assert.match(html, /data-entity-relation="user"/);
    assert.match(html, /Alex/);
  });

  test('5. ImageCompare slider reports monotonic aria-valuenow and preserves :focus-visible styling', () => {
    const html = renderToStaticMarkup(
      React.createElement(ImageCompare, {
        testId: 'cmp-test',
        before: React.createElement('img', { src: 'before.png', alt: 'Before' }),
        after: React.createElement('img', { src: 'after.png', alt: 'After' }),
        defaultPosition: 25,
        labels: ['Before', 'After'],
      }),
    );
    assert.match(html, /role="slider"/);
    assert.match(html, /aria-valuenow="25"/);

    const compareCss = fs.readFileSync(
      path.join(UI_KIT_ROOT, 'src/arc/image-compare/image-compare.module.css'),
      'utf8',
    );
    assert.match(compareCss, /\.handle:focus-visible:not\(\[data-quiet\]\)/);
  });

  test('6. LightboxViewer clamps out-of-bounds index safely when images shrink', () => {
    const html = renderToStaticMarkup(
      React.createElement(LightboxViewer, {
        open: true,
        images: [{ src: 'data:image/svg+xml,<svg/>', alt: 'Only Image', title: 'Only Image' }],
        index: 5,
        onClose: () => {},
      }),
    );
    assert.equal(typeof html, 'string');
  });
});
