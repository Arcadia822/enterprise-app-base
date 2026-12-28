import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type { BiDomainPlugin, BiShellRuntimeContext } from '@local-bi/contracts';
import {
  AppShellProvider,
  useAppShellHeader,
  useAppShellHeaderConfig,
  type AppShellHeaderConfig,
} from '../src/AppShellContext.tsx';
import { DataViewLayoutBlock } from '../src/layouts.ts';
import { installMinimalDom } from './dom-harness.ts';

function createStubPlugin(): BiDomainPlugin {
  return {
    domainId: 'sample-domain',
    displayName: { zh: '示例应用', en: 'Sample App' },
    navigation: {
      defaultRoute: 'records',
      items: [{ id: 'records', label: { zh: '台账', en: 'Records' } }],
    },
    getPageTitle: () => 'Records',
  } as unknown as BiDomainPlugin;
}

function createStubRuntime(): BiShellRuntimeContext {
  const storageMap = new Map<string, string>();
  return {
    locale: 'en',
    setLocale: () => {},
    privacyMask: false,
    setPrivacyMask: () => {},
    authEnabled: false,
    authPhase: 'authenticated',
    user: null,
    session: null,
    providers: null,
    apiBaseUrl: '',
    storage: {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storageMap.set(k, v);
      },
      removeItem: (k: string) => {
        storageMap.delete(k);
      },
    },
  } as unknown as BiShellRuntimeContext;
}

describe('Shell-connected DataViewLayoutBlock (@local-bi/bi-shell/layouts)', () => {
  test('renders standalone header cleanly when mounted outside AppShellProvider', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        DataViewLayoutBlock,
        {
          title: 'Standalone Ledger',
          subtitle: '10 rows',
          headerActions: React.createElement('button', { type: 'button' }, 'Export'),
          toolbar: React.createElement('div', null, 'Filters'),
        },
        React.createElement('div', null, 'Grid Body'),
      ),
    );

    assert.match(html, /data-slot="header"/);
    assert.match(html, /<h2[^>]*>Standalone Ledger<\/h2>/);
    assert.match(html, /data-header-slot="title-chrome"/);
    assert.match(html, /data-header-slot="custom-business"/);
  });

  test('hoists header chrome cleanly, preserves fullBleed when headerHoisted=false, ignores falsy titles, and yields to route headers at priority 0', async () => {
    const dom = installMinimalDom({ lang: 'en' });
    const root = createRoot(dom.rootContainer as unknown as Element);
    let capturedHeader: AppShellHeaderConfig | null = null;

    function HeaderSpy() {
      capturedHeader = useAppShellHeaderConfig();
      return null;
    }

    function RouteHeaderHost({ title }: { readonly title: string }) {
      useAppShellHeader({ title, priority: 10 });
      return null;
    }

    const plugin = createStubPlugin();
    const runtime = createStubRuntime();

    try {
      // 1. No title/headerActions (and falsy title="") -> fullBleed: true at priority 0, never overrides route title
      await act(async () => {
        root.render(
          React.createElement(AppShellProvider, {
            plugin,
            runtime,
            children: [
              React.createElement(HeaderSpy, { key: 'spy' }),
              React.createElement(RouteHeaderHost, { key: 'route-hdr', title: 'Route Title' }),
              React.createElement(
                DataViewLayoutBlock,
                {
                  key: 'layout',
                  variant: 'table',
                  title: '   ',
                  shellHeaderDivider: true,
                  toolbar: React.createElement('div', null, 'FilterBar'),
                },
                React.createElement('div', null, 'Table Content'),
              ),
            ],
          }),
        );
      });

      assert.ok(capturedHeader !== null);
      assert.equal((capturedHeader as AppShellHeaderConfig).fullBleed, true);
      assert.equal((capturedHeader as AppShellHeaderConfig).divider, true);
      assert.equal((capturedHeader as AppShellHeaderConfig).title, 'Route Title');
      assert.equal((capturedHeader as AppShellHeaderConfig).actions, undefined);

      // 2. Explicit headerHoisted={false} inside default AppShell still registers fullBleed: true (no double padding)
      //    while rendering the standalone header inside the block.
      await act(async () => {
        root.render(
          React.createElement(AppShellProvider, {
            plugin,
            runtime,
            children: [
              React.createElement(HeaderSpy, { key: 'spy' }),
              React.createElement(
                DataViewLayoutBlock,
                {
                  key: 'layout',
                  variant: 'table',
                  headerHoisted: false,
                  title: 'Inline Header',
                },
                React.createElement('div', null, 'Table Content'),
              ),
            ],
          }),
        );
      });

      assert.ok(capturedHeader !== null);
      assert.equal((capturedHeader as AppShellHeaderConfig).fullBleed, true);
      assert.equal((capturedHeader as AppShellHeaderConfig).title, undefined);
      assert.ok(dom.rootContainer.querySelector('[data-slot="header"]') !== null);

      // 3. With title, badge, subtitle, and generic headerActions -> hoisted into AppShell header at priority 10, zero inner header
      let backCalled = false;
      await act(async () => {
        root.render(
          React.createElement(AppShellProvider, {
            plugin,
            runtime,
            children: [
              React.createElement(HeaderSpy, { key: 'spy' }),
              React.createElement(
                DataViewLayoutBlock,
                {
                  key: 'layout',
                  variant: 'tool',
                  title: 'Pivot Explorer',
                  badge: React.createElement('span', null, 'Live'),
                  subtitle: '3 datasets',
                  headerActions: React.createElement('button', { type: 'button' }, 'Export'),
                  headerSecondaryActions: React.createElement('button', { type: 'button' }, 'Share'),
                  onHeaderBack: () => {
                    backCalled = true;
                  },
                  headerBackLabel: 'Back to list',
                },
                React.createElement('div', null, 'Pivot Canvas'),
              ),
            ],
          }),
        );
      });

      assert.ok(capturedHeader !== null);
      const hoisted = capturedHeader as AppShellHeaderConfig;
      assert.equal(hoisted.fullBleed, true);
      assert.equal(hoisted.title, 'Pivot Explorer');
      assert.ok(hoisted.meta !== undefined);
      assert.ok(hoisted.actions !== undefined);
      assert.ok(hoisted.secondaryActions !== undefined);
      assert.equal(hoisted.backLabel, 'Back to list');
      hoisted.onBack?.();
      assert.equal(backCalled, true);

      // Inner standalone header MUST NOT render when hoisted into AppShell
      assert.equal(dom.rootContainer.querySelector('[data-slot="header"]'), null);
      assert.ok(dom.rootContainer.querySelector('[data-layout="data-view"]') !== null);

      // 4. Unmounting DataViewLayoutBlock cleans up header override
      await act(async () => {
        root.render(
          React.createElement(AppShellProvider, {
            plugin,
            runtime,
            children: React.createElement(HeaderSpy),
          }),
        );
      });
      assert.equal(capturedHeader, null);
    } finally {
      await act(async () => {
        root.unmount();
      });
      dom.cleanup();
    }
  });
});
