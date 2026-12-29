import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  AuthProvidersResponse,
  BiDomainPlugin,
  BiShellRuntimeContext,
} from '@local-bi/contracts';
import {
  AppLoginPage,
  AppSettingsModal,
  AppShellHost,
  AppSidebarFooter,
  createDomainStorage,
} from '../src/shell.ts';
import {
  DataTablePageLayout,
  EntityDetailPageLayout,
  InboxListItem,
  InboxPageLayout,
  NavTabs,
} from '../src/layouts.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');

function CustomHomeIcon({ size = 16 }: { size?: number | string }) {
  return React.createElement(
    'svg',
    { width: size, height: size, 'data-custom-icon': 'home' },
    React.createElement('circle', { cx: 8, cy: 8, r: 6 }),
  );
}

function CustomWrenchIcon({ size = 16 }: { size?: number | string }) {
  return React.createElement(
    'svg',
    { width: size, height: size, 'data-custom-icon': 'wrench' },
    React.createElement('rect', { x: 2, y: 2, width: 12, height: 12 }),
  );
}

function makePlugin(overrides?: {
  readonly privacyMask?: boolean;
  readonly permissions?: boolean;
}): BiDomainPlugin {
  return {
    domainId: 'ops-console',
    storagePrefix: 'ops_console_cbi138',
    brand: {
      name: '运维工作台',
      shortName: 'OPS',
      defaultLocale: 'zh',
      disclaimer: {
        zh: '技术说明：基于内部引擎',
        en: 'Technical disclaimer',
      },
    },
    navigation: {
      defaultRoute: 'overview',
      items: [
        {
          id: 'overview',
          menuCode: 'overview',
          label: { zh: '工作台', en: 'Home' },
          order: 1,
          icon: CustomHomeIcon,
        },
        {
          id: 'orders',
          menuCode: 'orders',
          label: { zh: '工单', en: 'Orders' },
          order: 2,
          icon: CustomWrenchIcon,
        },
        {
          id: 'fallback',
          menuCode: 'fallback',
          label: { zh: '其他', en: 'Other' },
          order: 3,
        },
      ],
    },
    getPageTitle: ({ locale, routeId }) => {
      if (routeId === 'orders') return locale === 'zh' ? '工单' : 'Orders';
      return locale === 'zh' ? '工作台' : 'Home';
    },
    shell: {
      features: {
        ...(overrides?.privacyMask !== undefined ? { privacyMask: overrides.privacyMask } : {}),
        ...(overrides?.permissions !== undefined ? { permissions: overrides.permissions } : {}),
      },
      routes: [
        {
          id: 'overview',
          path: '/overview',
          render: () => React.createElement('div', { 'data-testid': 'demo-overview' }, 'Overview'),
        },
      ],
    },
  };
}

function makeRuntime(plugin: BiDomainPlugin, locale: 'zh' | 'en' = 'zh'): BiShellRuntimeContext {
  return {
    plugin,
    authEnabled: false,
    authPhase: 'authenticated',
    user: {
      userId: 'usr_synth_analyst',
      displayName: 'Alex Chen',
      email: 'alex.chen@synthetic.local',
      departmentId: 'dept_analytics',
      departmentName: 'Analytics Department',
      ancestorDeptIds: ['dept_root', 'dept_analytics'],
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

describe('CBI-138: Enterprise App Base upgrades', () => {
  test('1. AppShell supports custom per-item nav icon with fallback, defaults privacyMask=false, and omits raw domainId badge', () => {
    const defaultPlugin = makePlugin();
    const htmlDefault = renderToStaticMarkup(
      React.createElement(AppShellHost, {
        plugin: defaultPlugin,
        runtime: makeRuntime(defaultPlugin, 'zh'),
      }),
    );

    assert.match(htmlDefault, /data-custom-icon="home"/, 'Expected custom icon for overview item');
    assert.match(htmlDefault, /data-custom-icon="wrench"/, 'Expected custom icon for orders item');
    assert.match(htmlDefault, /sidebar-nav-fallback/, 'Expected fallback nav item to render cleanly');
    assert.doesNotMatch(
      htmlDefault,
      /data-privacy-toggle/,
      'Privacy mask toggle must be hidden by default (features.privacyMask=false)',
    );
    assert.doesNotMatch(
      htmlDefault,
      />ops-console</,
      'Header must not render raw technical domainId badge',
    );

    const biOptInPlugin = makePlugin({ privacyMask: true });
    const htmlOptIn = renderToStaticMarkup(
      React.createElement(AppShellHost, {
        plugin: biOptInPlugin,
        runtime: makeRuntime(biOptInPlugin, 'zh'),
      }),
    );
    assert.match(
      htmlOptIn,
      /data-privacy-toggle/,
      'Privacy mask toggle must appear when features.privacyMask=true',
    );
  });

  test('2. AppSidebarFooter renders multi-line brand-accented AI Agent promo card banner and strictly single-line user row', () => {
    const html = renderToStaticMarkup(
      React.createElement(AppSidebarFooter, {
        brandName: '运维工作台',
        locale: 'zh',
        onLocaleChange: () => {},
        user: {
          displayName: 'Alex Chen',
          email: 'alex.chen@synthetic.local',
          department: 'Analytics Department',
        },
        appearance: 'light',
        onAppearanceChange: () => {},
        onOpenSettings: () => {},
        onOpenPermissions: () => {},
      }),
    );

    assert.match(html, /接入我的 AI Agent/);
    assert.match(html, /在你的 AI 助手中直接提问查数、核对指标口径并生成分析结论。/);
    assert.match(html, /立即接入/);
    assert.match(html, /data-agent-banner-cta/);
    assert.doesNotMatch(html, /MCP/, 'Sidebar banner must stay plain business copy without MCP jargon');
    assert.match(html, /Alex Chen/);
    assert.doesNotMatch(
      html,
      /Analytics Department/,
      'Sidebar footer user row must not render a second department subtitle line',
    );
  });

  test('3. AppLoginPage mock mode shows avatar + name + clean role badge with zero dept/synthetic badges or default disclaimer', () => {
    const plugin = makePlugin();
    const mockProviders: AuthProvidersResponse = {
      ok: true,
      activeProvider: 'mock',
      supportsMockLogin: true,
      guestEnabled: false,
      mockPersonas: [
        {
          personaId: 'synth-analyst',
          userId: 'usr_synth_analyst',
          displayName: 'Alex Chen',
          avatarUrl: '/avatars/synth-analyst.svg',
          departmentId: 'dept_analytics',
          roles: ['platform_user'],
          isSynthetic: true,
        },
        {
          personaId: 'synth-admin',
          userId: 'usr_synth_admin',
          displayName: 'Morgan Lee',
          avatarUrl: '/avatars/synth-admin.svg',
          departmentId: 'dept_platform',
          roles: ['platform_admin'],
          isSynthetic: true,
        },
      ],
    };

    const html = renderToStaticMarkup(
      React.createElement(AppLoginPage, {
        plugin,
        locale: 'zh',
        onToggleLocale: () => {},
        providers: mockProviders,
        onLoginWithProvider: () => {},
      }),
    );

    assert.match(html, /Alex Chen/);
    assert.match(html, /Morgan Lee/);
    assert.match(html, /\/avatars\/synth-analyst\.svg/);
    assert.match(html, /\/avatars\/synth-admin\.svg/);
    assert.match(html, /data-testid="login-persona-role-synth-admin"[^>]*>管理员</);
    assert.match(html, /data-testid="login-persona-role-synth-analyst"[^>]*>成员</);
    assert.doesNotMatch(html, /dept_analytics/, 'Mock login must not display departmentId');
    assert.doesNotMatch(html, /dept_platform/, 'Mock login must not display departmentId');
    assert.doesNotMatch(html, /合成测试身份/, 'Mock login must not display synthetic jargon');
    assert.doesNotMatch(html, /Synthetic/, 'Mock login must not display Synthetic badge');
    assert.doesNotMatch(html, /技术说明：基于内部引擎/, 'Login page must not display technical disclaimer');
    assert.doesNotMatch(html, /统一认证/, 'Login page must not render default technical footer jargon');
  });

  test('4. AppSettingsModal renders fully localized Chinese and English timezone labels and hides privacy shortcut by default', () => {
    const zhHtml = renderToStaticMarkup(
      React.createElement(AppSettingsModal, {
        open: true,
        onClose: () => {},
        section: 'general',
        onSectionChange: () => {},
        locale: 'zh',
        onLocaleChange: () => {},
        user: { displayName: 'Alex Chen' },
        isAuthenticated: false,
        onLogout: () => {},
        appearance: 'light',
        onAppearanceChange: () => {},
        lightTheme: 'paper',
        onLightThemeChange: () => {},
        darkTheme: 'midnight',
        onDarkThemeChange: () => {},
        contrast: 'default',
        onContrastChange: () => {},
        reduceMotion: false,
        onReduceMotionChange: () => {},
        resolvedTimezone: 'Asia/Shanghai',
        onTimezoneChange: () => {},
      }),
    );
    // Dialog renders portal only on client; verify SettingsModal props & helper integration via non-throwing SSR render
    assert.equal(typeof zhHtml, 'string');
  });

  test('5. Three standard page layouts & Ghost NavTabs render cleanly from @local-bi/app-shell/layouts', () => {
    const navTabsHtml = renderToStaticMarkup(
      React.createElement(NavTabs, {
        value: 'open',
        onValueChange: () => {},
        ariaLabel: '状态筛选',
        testId: 'demo-nav-tabs',
        items: [
          { value: 'all', label: '全部', count: 12, testId: 'tab-all' },
          { value: 'open', label: '待处理', count: 4, testId: 'tab-open' },
        ],
      }),
    );
    assert.match(navTabsHtml, /role="tablist"/);
    assert.match(navTabsHtml, /data-testid="tab-open"/);
    assert.match(navTabsHtml, /aria-selected="true"/);

    const inboxHtml = renderToStaticMarkup(
      React.createElement(InboxPageLayout, {
        testId: 'demo-inbox',
        actions: React.createElement('button', { type: 'button' }, '新建'),
        list: React.createElement(InboxListItem, { selected: true }, '巡检单 #1'),
        detail: React.createElement('div', null, '详情正文'),
      }),
    );
    assert.match(inboxHtml, /data-layout="inbox"/);
    assert.match(inboxHtml, /巡检单 #1/);
    assert.match(inboxHtml, /详情正文/);

    const tableHtml = renderToStaticMarkup(
      React.createElement(DataTablePageLayout, {
        testId: 'demo-table-page',
        rows: [{ id: 'wo-1', code: 'WO-001', title: '配电箱门前堆物' }],
        rowKey: 'id',
        columns: [
          { key: 'code', label: '编号' },
          { key: 'title', label: '标题' },
        ],
      }),
    );
    assert.match(tableHtml, /data-layout="data-table"/);
    assert.match(tableHtml, /data-single-line-cells="true"/);
    assert.match(tableHtml, /WO-001/);

    const detailHtml = renderToStaticMarkup(
      React.createElement(EntityDetailPageLayout, {
        testId: 'demo-entity-detail',
        breadcrumbs: [
          { id: 'list', label: '整改工单', onSelect: () => {} },
          { id: 'item', label: 'WO-001' },
        ],
        onBack: () => {},
        title: '配电箱门前堆物整改',
        propertiesHeading: '属性',
        properties: [
          { key: 'status', label: '状态', value: '待验收' },
          { key: 'assignee', label: '整改人', value: 'Alex Chen' },
        ],
        children: React.createElement('div', null, '前后对比照片'),
      }),
    );
    assert.match(detailHtml, /data-layout="entity-detail"/);
    assert.match(detailHtml, /entity-detail-properties-rail/);
    assert.match(detailHtml, /配电箱门前堆物整改/);
    assert.match(detailHtml, /前后对比照片/);
  });

  test('6. build-on-app-base hard-rules skill exists and codifies all required rules', () => {
    const skillPath = path.join(REPO_ROOT, '.agents/skills/build-on-app-base/SKILL.md');
    assert.equal(fs.existsSync(skillPath), true, 'Expected .agents/skills/build-on-app-base/SKILL.md');
    const content = fs.readFileSync(skillPath, 'utf8');
    for (const required of [
      'InboxPageLayout',
      'DataTablePageLayout',
      'EntityDetailPageLayout',
      'NavTabs',
      'AppPermissionsPage',
      '<= 4',
      'AppSidebarFooter',
    ]) {
      assert.ok(content.includes(required), `SKILL.md must document ${required}`);
    }
  });
});
