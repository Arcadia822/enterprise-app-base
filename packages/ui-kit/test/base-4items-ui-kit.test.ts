import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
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

  test('3. EntityDetailPageLayout has no duplicate topBar and LightboxGallery/LightboxViewer/ImageCompare export cleanly', () => {
    const detailHtml = renderToStaticMarkup(
      React.createElement(EntityDetailPageLayout, {
        title: 'Detail Record',
        propertiesHeading: 'Properties',
        properties: [{ key: 'k', label: 'Key', value: 'Val' }],
        children: React.createElement('p', null, 'Content'),
      }),
    );
    assert.doesNotMatch(detailHtml, /entity-detail-topbar/);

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
});
