import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { BiDomainPlugin, BiShellRuntimeContext } from '@local-bi/contracts';
import {
  AppShellHost,
  createDomainStorage,
  useAppShellHeader,
} from '../src/shell.ts';
import {
  DataTablePageLayout,
  EntityDetailPageLayout,
  ImageCompare,
  InboxListItem,
  InboxPageLayout,
  LightboxGallery,
  LightboxViewer,
  SavedViewTabs,
  StandardDataTablePageLayout,
} from '../src/layouts.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');

function makeTestPlugin(
  routes: NonNullable<NonNullable<BiDomainPlugin['shell']>['routes']>,
  defaultRoute = 'overview',
): BiDomainPlugin {
  return {
    domainId: 'base-std4-test',
    storagePrefix: 'base_std4_test',
    brand: {
      name: 'Standard Base Test',
      shortName: 'STD',
      defaultLocale: 'zh',
    },
    navigation: {
      defaultRoute,
      items: [
        { id: 'overview', menuCode: 'overview', label: { zh: '工作台', en: 'Overview' }, order: 1 },
        { id: 'inbox', menuCode: 'inbox', label: { zh: '收件箱', en: 'Inbox' }, order: 2 },
        { id: 'records', menuCode: 'records', label: { zh: '台账', en: 'Records' }, order: 3 },
      ],
    },
    getPageTitle: ({ locale, routeId }) => {
      if (routeId === 'inbox') return locale === 'zh' ? '收件箱' : 'Inbox';
      if (routeId === 'records') return locale === 'zh' ? '台账' : 'Records';
      return locale === 'zh' ? '工作台' : 'Overview';
    },
    shell: {
      routes,
    },
  };
}

function makeRuntime(plugin: BiDomainPlugin, locale: 'zh' | 'en' = 'zh'): BiShellRuntimeContext {
  return {
    plugin,
    authEnabled: false,
    authPhase: 'authenticated',
    user: {
      userId: 'usr_std4_tester',
      displayName: 'Alex Chen',
      departmentId: 'dept_ops',
      departmentName: 'Operations',
      ancestorDeptIds: ['dept_root', 'dept_ops'],
      roles: ['platform_user'],
      activeSecurityEpoch: 1,
      permVersion: 1,
      isSynthetic: true,
    },
    session: null,
    providers: null,
    loadingProviders: false,
    providersError: null,
    notice: null,
    signingOut: false,
    locale,
    setLocale: () => {},
    toggleLocale: () => {},
    privacyMask: false,
    setPrivacyMask: () => {},
    togglePrivacyMask: () => {},
    retryProviders: () => {},
    loginWithProvider: () => {},
    logout: async () => {},
    getAccessToken: () => null,
    storage: createDomainStorage(plugin.storagePrefix),
  };
}

describe('BASE-STD4 Phase 1: 4-Item Layout / Table / Header / Lightbox Standardization', () => {
  test('1. DataTablePageLayout renders Showcase-grade Helper Header (SavedViewTabs + FilterBar + DisplayMenu) + Bitable table', () => {
    assert.equal(DataTablePageLayout, StandardDataTablePageLayout);
    assert.equal(typeof SavedViewTabs, 'function');

    const rows = [
      { id: 'REC-001', title: 'Alpha Task', status: 'OPEN', category: 'OPS', amount: 120 },
      { id: 'REC-002', title: 'Beta Task', status: 'CLOSED', category: 'SUPPORT', amount: 240 },
    ];

    const html = renderToStaticMarkup(
      React.createElement(DataTablePageLayout<(typeof rows)[number]>, {
        testId: 'std-table-page',
        tableTestId: 'std-bitable-table',
        locale: 'zh',
        savedViews: {
          ariaLabel: '视图标签',
          builtInViews: [
            { id: 'all', label: '全部' },
            { id: 'open', label: '处理中' },
          ],
          customViews: [{ id: 'v1', label: '自定义视图' }],
          activeViewId: 'all',
          onSelectBuiltIn: () => {},
          onSelectCustom: () => {},
          testIdPrefix: 'std-view',
        },
        search: {
          placeholder: '搜索记录...',
        },
        filterFields: [
          {
            id: 'status',
            label: '状态',
            options: [
              { value: 'OPEN', label: '处理中' },
              { value: 'CLOSED', label: '已完成' },
            ],
          },
        ],
        displayMenu: {
          groupOptions: [
            { value: 'none', label: '不分组' },
            { value: 'status', label: '状态' },
          ],
          showSummaryBarControl: true,
        },
        defaultGroupBy: 'status',
        defaultDensity: 'compact',
        defaultShowGridlines: true,
        defaultShowSummaryBar: true,
        rowCountLabel: '2 条记录',
        summaryItems: [{ id: 'sum', label: '合计', value: '360' }],
        rows,
        rowKey: 'id',
        columns: [
          { key: 'id', label: '编号', width: 120, pinned: true },
          { key: 'title', label: '标题', width: 220 },
          { key: 'status', label: '状态', width: 100 },
          { key: 'amount', label: '数值', width: 100, numeric: true },
        ],
      }),
    );

    assert.match(html, /data-testid="data-table-helper-header"/);
    assert.match(html, /data-testid="data-table-views-row"/);
    assert.match(html, /data-testid="std-view-all"/);
    assert.match(html, /data-testid="std-view-v1"/);
    assert.match(html, /data-testid="data-table-filter-bar-wrap"/);
    assert.match(html, /data-bitable="true"/);
    assert.match(html, /data-full-bleed="true"/);
    assert.match(html, /data-single-line-cells="true"/);
    assert.match(html, /data-density="compact"/);
    assert.match(html, /data-gridlines="true"/);
    assert.match(html, /data-group-key="OPEN"/);
    assert.match(html, /data-group-key="CLOSED"/);
    assert.match(html, /data-testid="data-table-summary-bar"/);
    assert.match(html, /2 条记录/);
    assert.match(html, /360/);
    assert.match(html, /role="separator"/, 'Expected interactive column resize handles');
    assert.match(html, /显示|Display/, 'Expected DisplayMenu trigger in Helper Header');
  });

  test('2. AppShell hides main header bottom divider by default, enables it for Inbox layout, and separates standard vs fullBleed content spacing', () => {
    const overviewPlugin = makeTestPlugin(
      [
        {
          id: 'overview',
          path: '/overview',
          render: () => React.createElement('div', { 'data-testid': 'std-overview' }, 'Overview'),
        },
      ],
      'overview',
    );
    const overviewHtml = renderToStaticMarkup(
      React.createElement(AppShellHost, {
        plugin: overviewPlugin,
        runtime: makeRuntime(overviewPlugin, 'zh'),
      }),
    );

    assert.match(overviewHtml, /data-testid="app-shell-header"/);
    assert.doesNotMatch(
      overviewHtml,
      /data-divider="true"/,
      'Standard overview page must hide AppShell main header bottom divider by default',
    );
    assert.match(
      overviewHtml,
      /data-full-bleed="false"/,
      'Standard overview page must use standard AppShell content spacing container',
    );
    assert.match(overviewHtml, /data-content-layout="standard"/);

    const inboxPlugin = makeTestPlugin(
      [
        {
          id: 'inbox',
          path: '/inbox',
          layout: 'inbox',
          render: () =>
            React.createElement(InboxPageLayout, {
              testId: 'std-inbox',
              list: React.createElement(InboxListItem, { selected: true }, 'Item 1'),
              detail: React.createElement('div', null, 'Detail 1'),
            }),
        },
      ],
      'inbox',
    );
    const inboxHtml = renderToStaticMarkup(
      React.createElement(AppShellHost, {
        plugin: inboxPlugin,
        runtime: makeRuntime(inboxPlugin, 'zh'),
      }),
    );

    assert.match(
      inboxHtml,
      /data-divider="true"/,
      'Inbox layout route must display AppShell main header bottom divider',
    );
    assert.match(
      inboxHtml,
      /data-full-bleed="true"/,
      'Inbox layout route must use fullBleed AppShell container',
    );
    assert.match(inboxHtml, /data-content-layout="full-bleed"/);

    const tablePlugin = makeTestPlugin(
      [
        {
          id: 'records',
          path: '/records',
          layout: 'table',
          render: () => React.createElement('div', { 'data-testid': 'std-table-route' }, 'Table'),
        },
      ],
      'records',
    );
    const tableRouteHtml = renderToStaticMarkup(
      React.createElement(AppShellHost, {
        plugin: tablePlugin,
        runtime: makeRuntime(tablePlugin, 'zh'),
      }),
    );
    assert.match(tableRouteHtml, /data-full-bleed="true"/);
    assert.doesNotMatch(
      tableRouteHtml,
      /data-divider="true"/,
      'Table route keeps main header divider hidden so Helper Header sits seamlessly underneath',
    );
  });

  test('3. EntityDetailPageLayout removes duplicate inner topBar and exposes useAppShellHeader for single-line AppShell breadcrumbs', () => {
    assert.equal(typeof useAppShellHeader, 'function');

    const detailBodyHtml = renderToStaticMarkup(
      React.createElement(EntityDetailPageLayout, {
        testId: 'std-detail',
        onBack: () => {},
        breadcrumbs: [
          { id: 'list', label: '台账', onSelect: () => {} },
          { id: 'item', label: 'REC-001' },
        ],
        title: 'Alpha Task',
        propertiesHeading: '基础属性',
        properties: [{ key: 'status', label: '状态', value: '处理中' }],
        children: React.createElement('div', null, 'Detail content'),
      }),
    );

    assert.doesNotMatch(
      detailBodyHtml,
      /entity-detail-topbar/,
      'EntityDetailPageLayout must not render an inner topBar creating a two-line header',
    );
    assert.match(detailBodyHtml, /Alpha Task/);
    assert.match(detailBodyHtml, /entity-detail-properties-rail/);
  });

  test('4. LightboxGallery, LightboxViewer, and ImageCompare are exported from @local-bi/app-shell/layouts with theme-token styling', () => {
    assert.equal(typeof LightboxGallery, 'function');
    assert.equal(typeof LightboxViewer, 'function');
    assert.equal(typeof ImageCompare, 'function');

    const galleryHtml = renderToStaticMarkup(
      React.createElement(LightboxGallery, {
        testId: 'std-lightbox',
        locale: 'zh',
        images: [
          {
            id: 'img-1',
            src: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>',
            width: 1200,
            height: 800,
            alt: 'Before photo',
            title: '整改前',
          },
          {
            id: 'img-2',
            src: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>',
            alt: 'After photo without explicit dimensions',
            title: '整改后',
          },
        ],
      }),
    );
    assert.match(galleryHtml, /data-testid="std-lightbox"/);
    assert.match(galleryHtml, /data-testid="std-lightbox-thumb-0"/);
    assert.match(galleryHtml, /data-testid="std-lightbox-thumb-1"/);
    assert.match(galleryHtml, /照片画廊/);

    const compareHtml = renderToStaticMarkup(
      React.createElement(ImageCompare, {
        testId: 'std-compare',
        before: React.createElement('img', { src: 'before.png', alt: 'Before' }),
        after: React.createElement('img', { src: 'after.png', alt: 'After' }),
        labels: ['整改前', '整改后'],
        label: '前后对比',
      }),
    );
    assert.match(compareHtml, /data-testid="std-compare"/);
    assert.match(compareHtml, /role="slider"/);
    assert.match(compareHtml, /整改前/);
    assert.match(compareHtml, /整改后/);

    const lightboxCss = fs.readFileSync(
      path.join(REPO_ROOT, 'packages/ui-kit/src/arc/lightbox-gallery/lightbox-gallery.module.css'),
      'utf8',
    );
    assert.match(lightboxCss, /var\(--background\)/, 'Lightbox veil must use semantic --background token');
    assert.doesNotMatch(
      lightboxCss,
      /#000|rgb\(0,\s*0,\s*0|rgba\(0,\s*0,\s*0/i,
      'Lightbox CSS must not hardcode dark black backgrounds',
    );
  });
});
