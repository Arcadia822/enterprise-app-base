import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type { BiDomainPlugin, BiShellRuntimeContext } from '@local-bi/contracts';
import {
  AppShellHeaderStore,
  AppShellHost,
  AppShellProvider,
  createDomainStorage,
  useAppShellHeader,
  useAppShellHeaderConfig,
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

    const detailPlugin = makeTestPlugin(
      [
        {
          id: 'records',
          path: '/records',
          layout: 'detail',
          render: () =>
            React.createElement(EntityDetailPageLayout, {
              testId: 'std-detail-route',
              title: 'Record Detail',
              children: React.createElement('div', null, 'Detail body'),
            }),
        },
      ],
      'records',
    );
    const detailRouteHtml = renderToStaticMarkup(
      React.createElement(AppShellHost, {
        plugin: detailPlugin,
        runtime: makeRuntime(detailPlugin, 'zh'),
      }),
    );
    assert.match(
      detailRouteHtml,
      /data-full-bleed="true"/,
      'layout: detail routes must use fullBleed AppShell container to avoid double padding',
    );
    assert.match(
      detailRouteHtml,
      /data-header-hoisted="true"/,
      'EntityDetailPageLayout inside AppShellHost must hoist header into AppShell',
    );
    assert.doesNotMatch(detailRouteHtml, /entity-detail-standalone-header/);

    const permissionsPlugin = makeTestPlugin(
      [
        {
          id: 'permissions',
          path: '/permissions',
          fullBleed: true,
          render: () => React.createElement('div', { 'data-testid': 'custom-perms' }, 'Perms'),
        },
      ],
      'permissions',
    );
    const permsRouteHtml = renderToStaticMarkup(
      React.createElement(AppShellHost, {
        plugin: permissionsPlugin,
        runtime: makeRuntime(permissionsPlugin, 'zh'),
      }),
    );
    assert.match(
      permsRouteHtml,
      /data-full-bleed="true"/,
      'Explicit fullBleed permissions route must use fullBleed AppShell container',
    );

    const builtInPermsPlugin = makeTestPlugin([], 'permissions');
    const builtInPermsHtml = renderToStaticMarkup(
      React.createElement(AppShellHost, {
        plugin: builtInPermsPlugin,
        runtime: makeRuntime(builtInPermsPlugin, 'zh'),
      }),
    );
    assert.match(
      builtInPermsHtml,
      /data-full-bleed="true"/,
      'Built-in AppShell /permissions route must default to fullBleed',
    );

    const customStandardPermsPlugin = makeTestPlugin(
      [
        {
          id: 'permissions',
          path: '/permissions',
          render: () => React.createElement('div', { 'data-testid': 'custom-standard-perms' }, 'Custom'),
        },
      ],
      'permissions',
    );
    const customStandardPermsHtml = renderToStaticMarkup(
      React.createElement(AppShellHost, {
        plugin: customStandardPermsPlugin,
        runtime: makeRuntime(customStandardPermsPlugin, 'zh'),
      }),
    );
    assert.match(
      customStandardPermsHtml,
      /data-full-bleed="false"/,
      'Custom non-AppPermissionsPage /permissions route without fullBleed must not be forcibly clipped',
    );
  });

  test('3. AppShellHeaderStore merges nested overrides with deterministic priority, suppresses JSX loops, and hoists/cleans up at runtime in DOM', () => {
    assert.equal(typeof useAppShellHeader, 'function');

    // Unit test AppShellHeaderStore priority merging (I1: child priority 10 beats parent priority 0 even on simultaneous mount)
    const store = new AppShellHeaderStore();
    let notifyCount = 0;
    const unsub = store.subscribe(() => {
      notifyCount += 1;
    });
    const backFn = () => {};
    // Simultaneous mount: child effect fires BEFORE parent effect
    store.setOverride('child-detail', {
      title: 'REC-001',
      onBack: backFn,
      breadcrumbs: [{ id: 'list', label: '台账' }],
      divider: false,
      fullBleed: true,
      priority: 10,
    });
    store.setOverride('parent-inbox', {
      title: 'Parent Inbox',
      divider: true,
      fullBleed: true,
      priority: 0,
    });
    const merged = store.getSnapshot();
    assert.equal(merged?.title, 'REC-001', 'Child detail priority (10) must win over parent container (0) even on simultaneous mount');
    assert.equal(merged?.divider, false, 'Child explicit divider must beat parent container divider');
    assert.equal(merged?.fullBleed, true);
    assert.equal(merged?.breadcrumbs?.length, 1);
    // Parent priority-0 fields were all shadowed by child priority-10 fields, so merged snapshot didn't change -> 1 notification!
    assert.equal(notifyCount, 1);

    // Identical re-registration must NOT re-notify subscribers
    store.setOverride('parent-inbox', { title: 'Parent Inbox', divider: true, fullBleed: true, priority: 0 });
    assert.equal(notifyCount, 1);

    // Unmounting child restores parent divider & title
    store.setOverride('child-detail', null);
    assert.equal(store.getSnapshot()?.title, 'Parent Inbox');
    assert.equal(store.getSnapshot()?.divider, true);
    assert.equal(notifyCount, 2);

    // Unmounting parent clears snapshot completely
    store.setOverride('parent-inbox', null);
    assert.equal(store.getSnapshot(), null);
    assert.equal(notifyCount, 3);
    unsub();

    // Runtime React createRoot DOM test for useAppShellHeader hoisting, cleanup, and zero infinite loop
    const g = globalThis as Record<string, unknown>;
    const savedGlobals = new Map<string, unknown>();
    const setGlobal = (k: string, v: unknown) => {
      if (!savedGlobals.has(k)) savedGlobals.set(k, k in g ? g[k] : undefined);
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
        style: {},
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
      };
      return el;
    }
    documentObj.documentElement = makeEl('html');
    documentObj.head = makeEl('head');
    documentObj.body = makeEl('body');
    const container = makeEl('div');
    const windowObj = {
      location: { href: 'http://127.0.0.1/records', origin: 'http://127.0.0.1', pathname: '/records', search: '', hash: '' },
      HTMLIFrameElement: class HTMLIFrameElement {},
      document: documentObj,
      addEventListener() {},
      removeEventListener() {},
    };
    documentObj.defaultView = windowObj;
    setGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    setGlobal('window', windowObj);
    setGlobal('document', documentObj);

    let root: Root | null = null;
    try {
      const observedSnapshots: Array<ReturnType<typeof useAppShellHeaderConfig>> = [];
      let renderCount = 0;
      const submittedDrafts: string[] = [];

      function HeaderReader() {
        const cfg = useAppShellHeaderConfig();
        observedSnapshots.push(cfg);
        return React.createElement('div', null, cfg?.actions ?? null, String(cfg?.title ?? 'none'));
      }

      function DetailWithInlineCallbacks({ count, draft }: { readonly count: number; readonly draft: string }) {
        renderCount += 1;
        // Intentionally reads header config AND pushes deeply nested (>depth 4) JSX actions with inline onClick closure
        // to verify BOTH zero render loop AND zero stale closure when `draft` updates without changing Button key/props (R3-F1)
        useAppShellHeaderConfig();
        useAppShellHeader({
          title: `REC-${count}`,
          onBack: () => {},
          breadcrumbs: [{ id: 'list', label: '台账', onSelect: () => {} }],
          actions: React.createElement(
            React.Fragment,
            null,
            React.createElement(
              'div',
              null,
              React.createElement(
                'div',
                null,
                React.createElement(
                  'div',
                  null,
                  React.createElement(
                    'button',
                    {
                      type: 'button',
                      'data-testid': 'hoisted-submit-btn',
                      onClick: () => submittedDrafts.push(draft),
                    },
                    'Submit',
                  ),
                ),
              ),
            ),
          ),
          fullBleed: true,
        });
        return React.createElement('div', null, 'detail');
      }

      const plugin = makeTestPlugin([], 'records');
      const runtime = makeRuntime(plugin, 'zh');
      root = createRoot(container as unknown as Element);

      act(() => {
        root!.render(
          React.createElement(AppShellProvider, {
            plugin,
            runtime,
            shell: { manageAppearance: false },
            children: React.createElement(
              React.Fragment,
              null,
              React.createElement(HeaderReader),
              React.createElement(DetailWithInlineCallbacks, { count: 1, draft: 'v1' }),
            ),
          }),
        );
      });

      assert.equal(observedSnapshots.at(-1)?.title, 'REC-1');
      assert.equal(observedSnapshots.at(-1)?.breadcrumbs?.length, 1);
      assert.equal(observedSnapshots.at(-1)?.fullBleed, true);
      assert.ok(renderCount <= 3, `Expected bounded renders without loop, got ${renderCount}`);

      // Re-render with updated closed-over `draft='v2'` (no key/prop change on Button):
      // Hoisted button's stabilized onClick MUST invoke latest 'v2' closure without stale closure!
      act(() => {
        root!.render(
          React.createElement(AppShellProvider, {
            plugin,
            runtime,
            shell: { manageAppearance: false },
            children: React.createElement(
              React.Fragment,
              null,
              React.createElement(HeaderReader),
              React.createElement(DetailWithInlineCallbacks, { count: 1, draft: 'v2' }),
            ),
          }),
        );
      });
      const findActionOnClick = (node: unknown): (() => void) | null => {
        if (!node || typeof node !== 'object') return null;
        if (Array.isArray(node)) {
          for (const item of node) {
            const found = findActionOnClick(item);
            if (found) return found;
          }
          return null;
        }
        if (React.isValidElement(node)) {
          const props = node.props as Record<string, unknown>;
          if (typeof props.onClick === 'function') return props.onClick as () => void;
          return findActionOnClick(props.children);
        }
        return null;
      };
      const hoistedOnClick = findActionOnClick(observedSnapshots.at(-1)?.actions);
      assert.ok(hoistedOnClick, 'Expected stabilized onClick on hoisted action button');
      hoistedOnClick();
      assert.deepEqual(
        submittedDrafts,
        ['v2'],
        'Hoisted JSX action must invoke latest closed-over draft without requiring a synthetic key',
      );
      assert.ok(renderCount <= 5, `Expected bounded renders after state update, got ${renderCount}`);

      // Unmounting detail clears hoisted header cleanly
      act(() => {
        root!.render(
          React.createElement(AppShellProvider, {
            plugin,
            runtime,
            shell: { manageAppearance: false },
            children: React.createElement(HeaderReader),
          }),
        );
      });
      assert.equal(observedSnapshots.at(-1), null);
    } finally {
      if (root) {
        act(() => {
          root!.unmount();
        });
      }
      for (const [k, prev] of savedGlobals.entries()) {
        if (prev === undefined) delete g[k];
        else g[k] = prev;
      }
    }
  });

  test('4. DataTablePageLayout updates functional summaryItems under client-side filtering and preserves legacy title/search', () => {
    const rows = [
      { id: 'REC-1', title: 'Alpha', status: 'OPEN', amount: 100 },
      { id: 'REC-2', title: 'Beta', status: 'CLOSED', amount: 250 },
    ];
    const html = renderToStaticMarkup(
      React.createElement(DataTablePageLayout<(typeof rows)[number]>, {
        locale: 'zh',
        title: '自定义标题',
        bitable: true,
        search: React.createElement('input', { 'data-testid': 'legacy-search-input' }),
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
        defaultConditions: [{ field: 'status', operator: 'in', values: ['OPEN'] }],
        defaultShowSummaryBar: true,
        rowCountLabel: (visibleRows) => `${visibleRows.length} 条可见`,
        summaryItems: (visibleRows) => [
          {
            id: 'total',
            label: '合计',
            value: String(visibleRows.reduce((s, r) => s + r.amount, 0)),
          },
        ],
        rows,
        rowKey: 'id',
        columns: [
          { key: 'id', label: '编号', width: 100 },
          { key: 'title', label: '标题', width: 160 },
          { key: 'status', label: '状态', width: 100 },
          { key: 'amount', label: '数值', numeric: true, width: 100 },
        ],
      }),
    );

    assert.match(html, /自定义标题/, 'title must be preserved in Helper Header');
    assert.match(html, /data-testid="legacy-search-input"/, 'legacy ReactNode search must be preserved');
    assert.match(html, /1 条可见/, 'rowCountLabel callback must reflect filtered rows');
    assert.match(html, />100</, 'summaryItems callback must compute total on filtered rows only');
    assert.doesNotMatch(html, />350</, 'summaryItems must not display unfiltered total');
    assert.doesNotMatch(
      html,
      /data-active="true"[^>]*>[\s\S]*?排序/,
      'Unsorted DisplayMenu trigger must not appear active when defaultSort is null (R2-I3)',
    );

    // R2-B2 & R2-I4 & R2-I6: layout:'table' route without Helper Header still activates Bitable; privacyMask masks EntityRelationValue; zh SavedViewTabs labels localized
    const minimalTablePlugin = makeTestPlugin(
      [
        {
          id: 'records',
          path: '/records',
          layout: 'table',
          render: () =>
            React.createElement(DataTablePageLayout<(typeof rows)[number]>, {
              locale: 'zh',
              privacyMask: true,
              rows,
              rowKey: 'id',
              savedViews: {
                ariaLabel: '视图',
                builtInViews: [{ id: 'all', label: '全部' }],
                customViews: [{ id: 'v1', label: '自定义视图' }],
                activeViewId: 'all',
                onSelectBuiltIn: () => {},
                onSelectCustom: () => {},
                onDeleteCustom: () => {},
                onReorderCustom: () => {},
              },
              columns: [
                { key: 'id', label: '编号', width: 100 },
                {
                  key: 'title',
                  label: '标题',
                  width: 160,
                  entityRelation: { entityType: 'record', keyField: 'id', displayField: 'title' },
                },
              ],
            }),
        },
      ],
      'records',
    );
    const minimalTableHtml = renderToStaticMarkup(
      React.createElement(AppShellHost, {
        plugin: minimalTablePlugin,
        runtime: makeRuntime(minimalTablePlugin, 'zh'),
      }),
    );
    assert.match(minimalTableHtml, /data-bitable="true"/);
    assert.match(minimalTableHtml, /aria-label="删除 自定义视图"/);
    assert.match(minimalTableHtml, /title="拖动调整 自定义视图 顺序"/);
    assert.doesNotMatch(minimalTableHtml, /title="Alpha"/, 'privacyMask=true must suppress raw entity title');
  });

  test('5. LightboxGallery, LightboxViewer, and ImageCompare are exported from @local-bi/app-shell/layouts with theme-token styling', () => {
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
            title: '变更前',
          },
          {
            id: 'img-2',
            src: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>',
            alt: 'After photo without explicit dimensions',
            title: '变更后',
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
        labels: ['变更前', '变更后'],
        label: '变更前后对比',
      }),
    );
    assert.match(compareHtml, /data-testid="std-compare"/);
    assert.match(compareHtml, /role="slider"/);
    assert.match(compareHtml, /变更前/);
    assert.match(compareHtml, /变更后/);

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
