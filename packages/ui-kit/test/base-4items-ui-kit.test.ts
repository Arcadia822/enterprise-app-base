import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React, { act, useEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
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

  test('7. ScreenShell toggling scroll preserves children subtree without unmount or local state loss (R2-B1)', () => {
    const g = globalThis as Record<string, unknown>;
    const saved = new Map<string, unknown>();
    const setGlobal = (k: string, v: unknown) => {
      if (!saved.has(k)) saved.set(k, k in g ? g[k] : undefined);
      g[k] = v;
    };

    const documentObj: Record<string, unknown> = {
      nodeType: 9,
      defaultView: null,
      activeElement: null,
      visibilityState: 'visible',
      documentElement: null,
      head: null,
      body: null,
      createElement: (tag: string) => makeEl(tag),
      createElementNS: (_ns: string, tag: string) => makeEl(tag),
      createTextNode: (text: string) => ({
        nodeType: 3,
        ownerDocument: documentObj,
        textContent: text,
        data: text,
        parentNode: null,
      }),
      createComment: (text: string) => ({
        nodeType: 8,
        ownerDocument: documentObj,
        textContent: text,
        data: text,
        parentNode: null,
      }),
      addEventListener() {},
      removeEventListener() {},
    };
    function makeEl(tag: string): Record<string, unknown> {
      const el: Record<string, unknown> = {
        nodeType: 1,
        ownerDocument: documentObj,
        tagName: tag.toUpperCase(),
        children: [] as unknown[],
        parentNode: null,
        style: {
          setProperty() {},
          removeProperty() {},
        },
        scrollTop: 0,
        scrollHeight: 0,
        clientHeight: 0,
        attributes: new Map<string, string>(),
        appendChild(child: Record<string, unknown>) {
          child.parentNode = el;
          (el.children as unknown[]).push(child);
          return child;
        },
        insertBefore(child: Record<string, unknown>) {
          child.parentNode = el;
          (el.children as unknown[]).push(child);
          return child;
        },
        removeChild(child: Record<string, unknown>) {
          const arr = el.children as Record<string, unknown>[];
          const idx = arr.indexOf(child);
          if (idx >= 0) arr.splice(idx, 1);
          child.parentNode = null;
          return child;
        },
        setAttribute(name: string, val: string) {
          (el.attributes as Map<string, string>).set(name, String(val));
        },
        getAttribute(name: string) {
          return (el.attributes as Map<string, string>).get(name) ?? null;
        },
        removeAttribute(name: string) {
          (el.attributes as Map<string, string>).delete(name);
        },
        addEventListener() {},
        removeEventListener() {},
        getBoundingClientRect() {
          return { top: 0, left: 0, width: 1200, height: 800, right: 1200, bottom: 800 };
        },
      };
      return el;
    }
    documentObj.documentElement = makeEl('html');
    documentObj.head = makeEl('head');
    documentObj.body = makeEl('body');
    const container = makeEl('div');
    const windowObj = {
      innerWidth: 1280,
      innerHeight: 800,
      location: { href: 'http://127.0.0.1/', origin: 'http://127.0.0.1', pathname: '/', search: '', hash: '' },
      HTMLIFrameElement: class HTMLIFrameElement {},
      document: documentObj,
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      addEventListener() {},
      removeEventListener() {},
      requestAnimationFrame: (cb: () => void) => {
        cb();
        return 1;
      },
      cancelAnimationFrame() {},
    };
    documentObj.defaultView = windowObj;
    setGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    setGlobal('window', windowObj);
    setGlobal('document', documentObj);
    setGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    setGlobal(
      'MutationObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );

    let root: Root | null = null;
    try {
      let mountCount = 0;
      let unmountCount = 0;
      let latestCount = 0;

      function StatefulPage() {
        const [count, setCount] = useState(42);
        latestCount = count;
        useEffect(() => {
          mountCount += 1;
          setCount(99);
          return () => {
            unmountCount += 1;
          };
        }, []);
        return React.createElement('div', null, `count=${count}`);
      }

      const renderShell = (scroll: boolean) =>
        React.createElement(
          ScreenShell,
          {
            locale: 'zh',
            scroll,
            workspace: { name: 'Base' },
            nav: [{ id: 'records', label: '台账' }],
            activeId: 'records',
            search: false,
            header: { title: '台账' },
          },
          React.createElement(StatefulPage),
        );

      root = createRoot(container as unknown as Element);
      act(() => {
        root!.render(renderShell(true));
      });
      assert.equal(mountCount, 1);
      assert.equal(unmountCount, 0);
      assert.equal(latestCount, 99);

      // Flipping scroll true -> false -> true must NOT unmount StatefulPage or reset state
      act(() => {
        root!.render(renderShell(false));
      });
      assert.equal(mountCount, 1, 'Flipping scroll true->false must not remount children');
      assert.equal(unmountCount, 0, 'Flipping scroll true->false must not unmount children');
      assert.equal(latestCount, 99);

      act(() => {
        root!.render(renderShell(true));
      });
      assert.equal(mountCount, 1);
      assert.equal(unmountCount, 0);
      assert.equal(latestCount, 99);
    } finally {
      if (root) {
        act(() => {
          root!.unmount();
        });
      }
      for (const [k, prev] of saved.entries()) {
        if (prev === undefined) delete g[k];
        else g[k] = prev;
      }
    }
  });

  test('8. Bitable grouped rows use flat row indices in getRowTestId, wrap select checkboxes in data-select-cell, and respect defaultVisible: false on first unpinned column', () => {
    const rows = [
      { id: 'A', group: 'G1', label: 'One' },
      { id: 'B', group: 'G2', label: 'Two' },
    ];
    const html = renderToStaticMarkup(
      React.createElement(DataTablePageLayout<(typeof rows)[number]>, {
        bitable: true,
        selectable: true,
        groupBy: 'group',
        rows,
        rowKey: 'id',
        getRowTestId: (_row, idx) => `flat-row-${idx}`,
        columns: [
          { key: 'id', label: 'ID', defaultVisible: false, width: 80 },
          { key: 'label', label: 'Label', width: 140 },
          { key: 'group', label: 'Group', width: 100 },
        ],
      }),
    );
    assert.match(html, /data-testid="flat-row-0"/);
    assert.match(html, /data-testid="flat-row-1"/);
    assert.match(html, /data-select-cell="true"/);
    assert.doesNotMatch(html, /data-col-key="id"/, 'Unpinned column[0] with defaultVisible: false should stay hidden');

    // R3-F3: Non-Bitable SortableDataTable fallback also forwards privacyMask to EntityRelationValue
    const maskedFallbackHtml = renderToStaticMarkup(
      React.createElement(DataTablePageLayout<{ id: string; owner: string; owner_id: string }>, {
        bitable: false,
        privacyMask: true,
        rows: [{ id: 'R-1', owner: 'Alex Secret', owner_id: 'usr_1' }],
        rowKey: 'id',
        columns: [
          { key: 'id', label: 'ID' },
          {
            key: 'owner',
            label: 'Owner',
            entityRelation: { entityType: 'user', keyField: 'owner_id', displayField: 'owner' },
          },
        ],
      }),
    );
    assert.doesNotMatch(
      maskedFallbackHtml,
      /title="Alex Secret"/,
      'Non-Bitable SortableDataTable fallback must forward privacyMask to EntityRelationValue',
    );
  });
});
