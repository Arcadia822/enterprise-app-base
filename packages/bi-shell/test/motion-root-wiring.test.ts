import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import React, { act, useContext } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MotionConfig, MotionConfigContext } from 'motion/react';
import type {
  BiDomainPlugin,
  BiShellRuntimeContext,
  DomainShellConfig,
} from '@local-bi/contracts';
import { shellPermissionsEn, shellPermissionsZh } from '@local-bi/i18n/namespaces/shell';
import { useEffectiveReducedMotion } from '@local-bi/ui-kit/motion';
import { AppShellHost } from '../src/AppShell.tsx';
import { AppShellProvider, useAppShell } from '../src/AppShellContext.tsx';
import {
  DEFAULT_PERMISSIONS_PAGE_COPY_EN,
  DEFAULT_PERMISSIONS_PAGE_COPY_ZH,
  SHELL_PERMISSIONS_NAMESPACE,
} from '../src/components/permissions/permissions-i18n.tsx';
import {
  APPEARANCE_STORAGE_KEY,
  saveAppearancePreferences,
} from '../src/preferences/appearance-manager.ts';
import { createDomainStorage } from '../src/storage.ts';
import { installMinimalDom } from './dom-harness.ts';

function makePlugin(shell?: DomainShellConfig): BiDomainPlugin {
  return {
    domainId: 'motion-root-test',
    storagePrefix: 'motion_root_test',
    brand: {
      name: 'Motion Root Test',
      shortName: 'MRT',
      defaultLocale: 'en',
    },
    navigation: {
      defaultRoute: 'overview',
      items: [
        {
          id: 'overview',
          menuCode: 'overview',
          label: { zh: '总览', en: 'Overview' },
          order: 1,
        },
      ],
    },
    getPageTitle: () => 'Overview',
    shell,
  };
}

function makeRuntime(plugin: BiDomainPlugin): BiShellRuntimeContext {
  return {
    plugin,
    authEnabled: false,
    authPhase: 'authenticated',
    user: null,
    session: null,
    providers: null,
    loadingProviders: false,
    providersError: null,
    notice: null,
    signingOut: false,
    locale: 'en',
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

describe('#13-W4-T4: AppShellProvider <MotionRoot> & permissions-i18n @local-bi/i18n wiring', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const fn of cleanups.splice(0).reverse()) {
      fn();
    }
  });

  test('AppShellProvider mounts <MotionRoot> and synchronizes reduceMotion across MotionConfig, useEffectiveReducedMotion, and :root[data-reduce-motion]', async () => {
    const dom = installMinimalDom();
    cleanups.push(dom.cleanup);

    const plugin = makePlugin();
    const runtime = makeRuntime(plugin);

    let observedConfig: string | undefined;
    let observedEffective = false;
    let setReduceMotionRef: ((next: boolean) => void) | null = null;

    function MotionProbe() {
      const shell = useAppShell();
      const { reducedMotion } = useContext(MotionConfigContext);
      const effective = useEffectiveReducedMotion();
      observedConfig = reducedMotion;
      observedEffective = effective;
      setReduceMotionRef = shell.setReduceMotion;
      return React.createElement('span', null, `${reducedMotion}:${effective}`);
    }

    let root: Root | null = null;
    cleanups.push(() => {
      act(() => {
        root?.unmount();
      });
    });

    await act(async () => {
      root = createRoot(dom.rootContainer as unknown as Element);
      root.render(
        React.createElement(AppShellProvider, {
          plugin,
          runtime,
          children: React.createElement(MotionProbe),
        }),
      );
    });

    assert.equal(observedConfig, 'user');
    assert.equal(observedEffective, false);
    assert.equal(document.documentElement.getAttribute('data-reduce-motion'), null);

    await act(async () => {
      setReduceMotionRef?.(true);
    });

    assert.equal(observedConfig, 'always');
    assert.equal(observedEffective, true);
    assert.equal(document.documentElement.getAttribute('data-reduce-motion'), 'true');

    await act(async () => {
      setReduceMotionRef?.(false);
    });

    assert.equal(observedConfig, 'user');
    assert.equal(observedEffective, false);
    assert.equal(document.documentElement.getAttribute('data-reduce-motion'), null);
  });

  test('AppShellHost does not shadow <MotionRoot>: honors manageAppearance=false with stored reduceMotion=true and monotonically preserves ancestor MotionConfig reducedMotion="always"', async () => {
    const dom = installMinimalDom();
    cleanups.push(dom.cleanup);

    let observedConfig: string | undefined;
    let observedEffective = false;

    function RouteProbe() {
      const { reducedMotion } = useContext(MotionConfigContext);
      const effective = useEffectiveReducedMotion();
      observedConfig = reducedMotion;
      observedEffective = effective;
      return React.createElement('div', null, `${reducedMotion}:${effective}`);
    }

    const pluginUnmanaged = makePlugin({
      manageAppearance: false,
      renderWorkspaceShell: ({ children }) =>
        React.createElement('div', null, children as React.ReactNode),
      routes: [
        {
          id: 'overview',
          path: '/overview',
          render: () => React.createElement(RouteProbe),
        },
      ],
    });
    const runtimeUnmanaged = makeRuntime(pluginUnmanaged);
    saveAppearancePreferences(runtimeUnmanaged.storage, {
      appearance: 'system',
      contrast: 'default',
      lightTheme: 'paper',
      darkTheme: 'midnight',
      reduceMotion: true,
    });
    assert.ok(runtimeUnmanaged.storage.get(APPEARANCE_STORAGE_KEY));

    let root: Root | null = null;
    cleanups.push(() => {
      act(() => {
        root?.unmount();
      });
    });

    // 1. manageAppearance=false must NOT let stored reduceMotion=true override MotionConfig to 'always'
    await act(async () => {
      root = createRoot(dom.rootContainer as unknown as Element);
      root.render(
        React.createElement(AppShellHost, {
          plugin: pluginUnmanaged,
          runtime: runtimeUnmanaged,
        }),
      );
    });
    assert.equal(observedConfig, 'user');
    assert.equal(observedEffective, false);

    // 2. Ancestor <MotionConfig reducedMotion="always"> must NOT be downgraded to 'user' inside AppShellHost
    const pluginManaged = makePlugin({
      manageAppearance: true,
      renderWorkspaceShell: ({ children }) =>
        React.createElement('div', null, children as React.ReactNode),
      routes: [
        {
          id: 'overview',
          path: '/overview',
          render: () => React.createElement(RouteProbe),
        },
      ],
    });
    const runtimeManaged = makeRuntime(pluginManaged);
    saveAppearancePreferences(runtimeManaged.storage, {
      appearance: 'system',
      contrast: 'default',
      lightTheme: 'paper',
      darkTheme: 'midnight',
      reduceMotion: false,
    });

    await act(async () => {
      root!.render(
        React.createElement(
          MotionConfig,
          { reducedMotion: 'always' },
          React.createElement(AppShellHost, {
            plugin: pluginManaged,
            runtime: runtimeManaged,
          }),
        ),
      );
    });
    assert.equal(observedConfig, 'always');
    assert.equal(observedEffective, true);
  });

  test('permissions-i18n consumes @local-bi/i18n/namespaces/shell defaults cleanly without copy drift', () => {
    assert.equal(SHELL_PERMISSIONS_NAMESPACE.name, 'permissions');
    assert.equal(DEFAULT_PERMISSIONS_PAGE_COPY_ZH.title, shellPermissionsZh.title);
    assert.equal(DEFAULT_PERMISSIONS_PAGE_COPY_EN.title, shellPermissionsEn.title);
    assert.equal(DEFAULT_PERMISSIONS_PAGE_COPY_ZH.tabs.roles, shellPermissionsZh.tabs.roles);
    assert.equal(DEFAULT_PERMISSIONS_PAGE_COPY_EN.tabs.roles, shellPermissionsEn.tabs.roles);
    assert.equal(
      DEFAULT_PERMISSIONS_PAGE_COPY_ZH.rolesTab.builtinBadge,
      shellPermissionsZh.roles.builtinBadge,
    );
    assert.equal(
      DEFAULT_PERMISSIONS_PAGE_COPY_EN.rolesTab.builtinBadge,
      shellPermissionsEn.roles.builtinBadge,
    );
  });
});
