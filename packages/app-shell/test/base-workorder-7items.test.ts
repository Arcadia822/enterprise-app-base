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
  MockPersonaSummary,
  PlatformRole,
} from '@local-bi/contracts';
import {
  ALL_TIME_DATE_RANGE_PRESETS,
  DEFAULT_DATE_RANGE_PRESETS,
  DateRangePicker as ShellLayoutsDateRangePicker,
  computeDateRangePreset,
  inferMatchingPreset,
} from '../src/layouts.ts';
import {
  ActivitiesPage,
  AppActivitiesPage,
  AppLoginPage,
  AppSettingsModal,
  AppShellHost,
  AppSidebarFooter,
  AppSidebarFooterCollapsed,
  createDomainStorage,
  resolvePersonaRoleBadge,
  resolveSafeActivityHref,
  type ActivityFeedItem,
} from '../src/shell.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');

function makeTestPlugin(options?: {
  readonly permissions?: boolean;
  readonly defaultRoute?: string;
}): BiDomainPlugin {
  return {
    domainId: 'base-7items-test',
    storagePrefix: 'base_7items_test',
    brand: {
      name: { zh: '运营底座演示', en: 'Base Ops Demo' },
      shortName: 'OPS',
      defaultLocale: 'zh',
    },
    navigation: {
      defaultRoute: options?.defaultRoute ?? 'overview',
      items: [
        { id: 'overview', menuCode: 'overview', label: { zh: '工作台', en: 'Overview' }, order: 1 },
        { id: 'activities', menuCode: 'activities', label: { zh: '动态', en: 'Activities' }, order: 2 },
      ],
    },
    getPageTitle: ({ locale, routeId }) => {
      if (routeId === 'activities') return locale === 'zh' ? '动态' : 'Activities';
      return locale === 'zh' ? '工作台' : 'Overview';
    },
    shell: {
      features: {
        permissions: options?.permissions ?? true,
        aiEnabled: false,
      },
      routes: [
        {
          id: 'overview',
          path: '/overview',
          render: () => React.createElement('div', { 'data-testid': 'route-overview' }, 'Overview'),
        },
        {
          id: 'activities',
          path: '/activities',
          layout: 'inbox',
          fullBleed: true,
          render: ({ runtime }) =>
            React.createElement(AppActivitiesPage, {
              locale: runtime.locale,
              items: SAMPLE_ACTIVITIES,
            }),
        },
      ],
    },
  };
}

function makeRuntime(
  plugin: BiDomainPlugin,
  options?: {
    readonly locale?: 'zh' | 'en';
    readonly roles?: readonly PlatformRole[];
    readonly authEnabled?: boolean;
  },
): BiShellRuntimeContext {
  return {
    plugin,
    authEnabled: options?.authEnabled ?? false,
    authPhase: 'authenticated',
    user: {
      userId: 'usr_demo_1',
      displayName: 'Morgan Lee',
      email: 'morgan.lee@example.com',
      departmentId: 'dept_ops',
      departmentName: 'Operations',
      ancestorDeptIds: ['dept_root', 'dept_ops'],
      roles: [...(options?.roles ?? ['platform_admin'])],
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
    locale: options?.locale ?? 'zh',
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

const SAMPLE_ACTIVITIES: readonly ActivityFeedItem[] = [
  {
    id: 'act-1',
    title: '配电间隐患已提交整改验收',
    summary: 'Alex Chen 上传整改后照片，等待验收确认',
    description: '配电间门前杂物已清理完毕并补充警示标识，请于今日 18:00 前复核闭环。',
    timestamp: '2026-12-21T09:15:00Z',
    read: false,
    tone: 'warning',
    categoryId: 'approval',
    categoryLabel: '待验收',
    actorName: 'Alex Chen',
    badges: [{ label: '高危', tone: 'danger' }],
    properties: [
      { key: 'code', label: '工单编号', value: 'WO-2026-001' },
      { key: 'site', label: '站点', value: 'A 栋一层' },
    ],
    route: '/work-orders/wo-1',
    actionLabel: '前往验收',
  },
  {
    id: 'act-2',
    title: '本周例行安全巡检已完成',
    summary: '检查 18 项，合格率 94.4%',
    timestamp: '2026-12-20T16:40:00Z',
    read: true,
    tone: 'success',
    categoryId: 'inspection',
    categoryLabel: '巡检',
    actorName: 'Taylor Wu',
    route: '/inspections/insp-2',
  },
];

describe('BASE-WORKORDER-7ITEMS: Shared Base capabilities and SettingsModal two-column fix', () => {
  test('1. Item #7: SettingsModal enforces desktop two-column horizontal layout above Dialog flush specificity and preserves mobile stack', () => {
    const cssPath = path.join(
      REPO_ROOT,
      'packages/bi-shell/src/components/SettingsModal.module.css',
    );
    const tsxPath = path.join(REPO_ROOT, 'packages/bi-shell/src/components/SettingsModal.tsx');
    const css = fs.readFileSync(cssPath, 'utf8');
    const tsx = fs.readFileSync(tsxPath, 'utf8');

    // Dedicated horizontal wrapper inside DialogContent immune to Dialog .body flex-direction: column
    assert.match(tsx, /data-testid="settings-modal-layout"/);
    assert.match(tsx, /className=\{styles\.splitLayout\}/);

    // High-specificity override beating ui-kit dialog.module.css `.content[data-flush="true"] .body` (0,3,0)
    assert.match(
      css,
      /\.content\[data-flush="true"\]\s*>\s*\.dialogBody\.dialogBody\s*\{[\s\S]*?display:\s*flex;[\s\S]*?flex-direction:\s*row;/,
      'SettingsModal dialogBody rule must explicitly declare flex-direction: row with higher specificity than Dialog flush body',
    );
    assert.match(
      css,
      /\.splitLayout\s*\{[\s\S]*?display:\s*flex;[\s\S]*?flex-direction:\s*row;/,
      'SettingsModal splitLayout must lay out left rail and right panel horizontally on desktop',
    );
    assert.match(
      css,
      /\.rail\s*\{[\s\S]*?flex:\s*0\s+0\s+232px;[\s\S]*?height:\s*100%;/,
      'SettingsModal rail must span full modal height on desktop without shrinking',
    );
    assert.match(
      css,
      /@media\s*\(max-width:\s*680px\)\s*\{[\s\S]*?\.splitLayout\s*\{[\s\S]*?flex-direction:\s*column;/,
      'SettingsModal mobile media query must degrade splitLayout cleanly to vertical stack',
    );
    // Preserve high-contrast polish rules
    assert.match(css, /:global\(:root\[data-contrast="high"\]\)\s*\.closeBtn/);
    assert.match(css, /:global\(:root\[data-contrast="high"\]\)\s*\.group\b/);

    // Verify SSR render does not throw
    const html = renderToStaticMarkup(
      React.createElement(AppSettingsModal, {
        open: true,
        onClose: () => {},
        section: 'general',
        onSectionChange: () => {},
        locale: 'zh',
        onLocaleChange: () => {},
        user: { displayName: 'Morgan Lee', email: 'morgan.lee@example.com' },
        isAuthenticated: true,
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
    assert.equal(typeof html, 'string');
  });

  test('2. Item #3: Base fixed Permissions entry renders directly above sidebar footer (expanded & collapsed) and stays strictly admin-gated', () => {
    const adminExpandedHtml = renderToStaticMarkup(
      React.createElement(AppSidebarFooter, {
        brandName: '运营底座演示',
        locale: 'zh',
        onLocaleChange: () => {},
        user: { displayName: 'Morgan Lee' },
        appearance: 'light',
        onAppearanceChange: () => {},
        onOpenSettings: () => {},
        onOpenPermissions: () => {},
        permissionsActive: true,
        aiEnabled: false,
      }),
    );

    assert.match(adminExpandedHtml, /data-testid="sidebar-permissions-slot"/);
    assert.match(adminExpandedHtml, /data-testid="sidebar-permissions-nav"/);
    assert.match(adminExpandedHtml, /data-active="true"/);
    assert.match(adminExpandedHtml, /aria-current="page"/);
    assert.match(adminExpandedHtml, />权限管理</);
    assert.doesNotMatch(
      adminExpandedHtml,
      /sidebar-permissions-entry/,
      'Duplicate permissions entry inside avatar popover must be removed',
    );
    const permIdx = adminExpandedHtml.indexOf('sidebar-permissions-nav');
    const userIdx = adminExpandedHtml.indexOf('data-user-menu');
    assert.ok(
      permIdx > 0 && userIdx > permIdx,
      'Fixed Permissions entry must appear directly ABOVE the sidebar footer user row',
    );

    const adminCollapsedHtml = renderToStaticMarkup(
      React.createElement(AppSidebarFooterCollapsed, {
        brandName: 'Base Ops Demo',
        locale: 'en',
        onOpenSettings: () => {},
        onOpenPermissions: () => {},
        permissionsActive: true,
        aiEnabled: false,
      }),
    );
    assert.match(adminCollapsedHtml, /data-testid="sidebar-permissions-nav-collapsed"/);
    assert.match(adminCollapsedHtml, /aria-label="Permissions"/);
    assert.match(adminCollapsedHtml, /data-active="true"/);
    assert.match(adminCollapsedHtml, /aria-current="page"/);

    const nonAdminCollapsedHtml = renderToStaticMarkup(
      React.createElement(AppSidebarFooterCollapsed, {
        brandName: 'Base Ops Demo',
        locale: 'en',
        onOpenSettings: () => {},
        onOpenPermissions: undefined,
        aiEnabled: false,
      }),
    );
    assert.doesNotMatch(nonAdminCollapsedHtml, /sidebar-permissions-nav-collapsed/);

    // AppShellHost RBAC gate: visible for admin, hidden for non-admin (when authEnabled=true) and when features.permissions=false
    const pluginPermsRoute = makeTestPlugin({ defaultRoute: 'permissions' });
    const adminShellHtml = renderToStaticMarkup(
      React.createElement(AppShellHost, {
        plugin: pluginPermsRoute,
        runtime: makeRuntime(pluginPermsRoute, {
          locale: 'zh',
          roles: ['platform_admin'],
          authEnabled: true,
        }),
      }),
    );
    assert.match(adminShellHtml, /data-testid="sidebar-permissions-nav"[^>]*data-active="true"/);
    assert.match(
      adminShellHtml,
      /data-testid="sidebar-permissions-nav-collapsed"[^>]*data-active="true"/,
    );

    const nonAdminShellHtml = renderToStaticMarkup(
      React.createElement(AppShellHost, {
        plugin: makeTestPlugin(),
        runtime: makeRuntime(makeTestPlugin(), {
          locale: 'zh',
          roles: ['platform_user'],
          authEnabled: true,
        }),
      }),
    );
    assert.doesNotMatch(nonAdminShellHtml, /sidebar-permissions-nav/);

    const disabledPermsPlugin = makeTestPlugin({ permissions: false });
    const disabledPermsHtml = renderToStaticMarkup(
      React.createElement(AppShellHost, {
        plugin: disabledPermsPlugin,
        runtime: makeRuntime(disabledPermsPlugin, {
          locale: 'zh',
          roles: ['platform_admin'],
          authEnabled: true,
        }),
      }),
    );
    assert.doesNotMatch(disabledPermsHtml, /sidebar-permissions-nav/);
  });

  test('3. Item #1: LoginPage displays pre-login persona role badges with bilingual roleLabel, tone, and graceful fallbacks', () => {
    const personas: readonly MockPersonaSummary[] = [
      {
        personaId: 'synth-admin',
        userId: 'usr_synth_admin',
        displayName: 'Morgan Lee',
        avatarUrl: '/avatars/synth-admin.svg',
        departmentId: 'dept_platform',
        roles: ['platform_admin'],
        role: 'platform_admin',
        roleLabel: { zh: '系统管理员', en: 'System Admin' },
        roleTone: 'accent',
        isSynthetic: true,
      },
      {
        personaId: 'synth-analyst',
        userId: 'usr_synth_analyst',
        displayName: 'Alex Chen',
        avatarUrl: '/avatars/synth-analyst.svg',
        departmentId: 'dept_analytics',
        roles: ['platform_user'],
        role: 'field_inspector',
        roleLabel: { zh: '巡检负责人', en: 'Inspector' },
        roleTone: 'info',
        isSynthetic: true,
      },
      {
        personaId: 'synth-viewer',
        userId: 'usr_synth_viewer',
        displayName: 'Taylor Wu',
        avatarUrl: '/avatars/synth-viewer.svg',
        departmentId: 'dept_operations',
        roles: ['platform_user'],
        role: 'rectification_owner',
        roleTone: 'warning',
        isSynthetic: true,
      },
    ];
    const adminPersona = personas[0]!;
    const analystPersona = personas[1]!;
    const viewerPersona = personas[2]!;

    assert.deepEqual(resolvePersonaRoleBadge(adminPersona, 'zh'), {
      label: '系统管理员',
      tone: 'accent',
    });
    assert.deepEqual(resolvePersonaRoleBadge(analystPersona, 'en'), {
      label: 'Inspector',
      tone: 'info',
    });
    assert.deepEqual(resolvePersonaRoleBadge(viewerPersona, 'zh'), {
      label: 'Rectification Owner',
      tone: 'warning',
    });
    assert.deepEqual(resolvePersonaRoleBadge({ roles: ['platform_admin'] }, 'en'), {
      label: 'Admin',
      tone: 'accent',
    });
    assert.deepEqual(resolvePersonaRoleBadge({ roles: ['platform_user'] }, 'zh'), {
      label: '成员',
      tone: 'neutral',
    });

    const mockProviders: AuthProvidersResponse = {
      ok: true,
      activeProvider: 'mock',
      supportsMockLogin: true,
      mockPersonas: personas,
    };
    const plugin = makeTestPlugin();
    const zhHtml = renderToStaticMarkup(
      React.createElement(AppLoginPage, {
        plugin,
        locale: 'zh',
        onToggleLocale: () => {},
        providers: mockProviders,
        onLoginWithProvider: () => {},
      }),
    );

    assert.match(
      zhHtml,
      /data-tone="accent"[^>]*data-testid="login-persona-role-synth-admin"[^>]*>系统管理员</,
    );
    assert.match(
      zhHtml,
      /data-tone="info"[^>]*data-testid="login-persona-role-synth-analyst"[^>]*>巡检负责人</,
    );
    assert.match(
      zhHtml,
      /data-tone="warning"[^>]*data-testid="login-persona-role-synth-viewer"[^>]*>Rectification Owner</,
    );

    // Remembered account card also displays matched persona role badge
    const rememberedHtml = renderToStaticMarkup(
      React.createElement(AppLoginPage, {
        plugin,
        locale: 'en',
        onToggleLocale: () => {},
        providers: mockProviders,
        rememberedAccount: {
          providerId: 'mock',
          personaId: 'synth-analyst',
          displayName: 'Alex Chen',
          email: 'alex.chen@example.com',
          lastUsedAt: '2026-12-21T00:00:00.000Z',
        },
        onLoginWithProvider: () => {},
      }),
    );
    assert.match(
      rememberedHtml,
      /data-testid="remembered-account-role-badge"[^>]*>Inspector</,
    );
  });

  test('4. Item #4: AppActivitiesPage renders Base timeline, filters, unread controls, detail jump, and AppShell renders zero bell when unconfigured', () => {
    assert.equal(AppActivitiesPage, ActivitiesPage);

    // URL sanitization checks
    assert.deepEqual(resolveSafeActivityHref('/work-orders/wo-1'), {
      kind: 'relative',
      url: '/work-orders/wo-1',
    });
    assert.deepEqual(resolveSafeActivityHref('https://example.com/item/1'), {
      kind: 'external',
      url: 'https://example.com/item/1',
    });
    assert.equal(resolveSafeActivityHref('javascript:alert(1)'), null);
    assert.equal(resolveSafeActivityHref('//evil.example/path'), null);
    assert.equal(resolveSafeActivityHref('/bad\npath'), null);

    // AppShell without notifications renders ZERO bell button
    const plugin = makeTestPlugin({ defaultRoute: 'activities' });
    const shellHtml = renderToStaticMarkup(
      React.createElement(AppShellHost, {
        plugin,
        runtime: makeRuntime(plugin, { locale: 'zh' }),
      }),
    );
    assert.doesNotMatch(shellHtml, /shell-notification-bell/);
    assert.match(shellHtml, /data-testid="app-activities-page"/);
    assert.match(shellHtml, /data-testid="app-activities-page-filters"/);
    assert.match(shellHtml, /data-testid="app-activities-page-unread-filter"/);
    assert.match(shellHtml, /1 条未读/);
    assert.match(shellHtml, /全部标为已读/);
    assert.match(shellHtml, /配电间隐患已提交整改验收/);
    assert.match(shellHtml, /data-testid="app-activities-page-deep-link-btn"[^>]*>[\s\S]*?前往验收/);
    assert.match(shellHtml, /WO-2026-001/);

    // Empty state & bilingual EN rendering
    const emptyEnHtml = renderToStaticMarkup(
      React.createElement(AppActivitiesPage, {
        locale: 'en',
        items: [],
      }),
    );
    assert.match(emptyEnHtml, /data-testid="app-activities-page-empty"/);
    assert.match(emptyEnHtml, /No activities yet/);
    assert.match(emptyEnHtml, /Unread only/);
  });

  test('5. Item #5: DateRangePicker is exported from app-shell/layouts with all-time preset, clearable, and bilingual labels', () => {
    assert.equal(typeof ShellLayoutsDateRangePicker, 'function');

    assert.deepEqual(DEFAULT_DATE_RANGE_PRESETS, [
      'today',
      'last_7_days',
      'last_30_days',
      'this_month',
      'last_month',
      'this_quarter',
      'ytd',
    ]);
    assert.equal(ALL_TIME_DATE_RANGE_PRESETS[0], 'all');

    assert.deepEqual(computeDateRangePreset('all', '2026-12-21'), {
      startDate: '',
      endDate: '',
    });
    assert.deepEqual(computeDateRangePreset('last_7_days', '2026-12-21'), {
      startDate: '2026-12-15',
      endDate: '2026-12-21',
    });
    assert.equal(
      inferMatchingPreset({ startDate: '', endDate: '' }, '2026-12-21', ALL_TIME_DATE_RANGE_PRESETS),
      'all',
    );
    assert.equal(
      inferMatchingPreset({ startDate: '', endDate: '' }, '2026-12-21', DEFAULT_DATE_RANGE_PRESETS),
      'custom',
    );

    const zhAllHtml = renderToStaticMarkup(
      React.createElement(ShellLayoutsDateRangePicker, {
        value: { startDate: '', endDate: '' },
        onChange: () => {},
        presets: ALL_TIME_DATE_RANGE_PRESETS,
        referenceDate: '2026-12-21',
        locale: 'zh-CN',
        clearable: true,
        showCustomInputs: true,
      }),
    );
    assert.match(zhAllHtml, /data-active-preset="all"/);
    assert.match(zhAllHtml, />全部时间</);

    const enAllHtml = renderToStaticMarkup(
      React.createElement(ShellLayoutsDateRangePicker, {
        value: { startDate: '', endDate: '' },
        onChange: () => {},
        presets: ALL_TIME_DATE_RANGE_PRESETS,
        referenceDate: '2026-12-21',
        locale: 'en-US',
        clearable: true,
        showCustomInputs: true,
      }),
    );
    assert.match(enAllHtml, /data-active-preset="all"/);
    assert.match(enAllHtml, />All time</);

    const customRangeHtml = renderToStaticMarkup(
      React.createElement(ShellLayoutsDateRangePicker, {
        value: { startDate: '2026-11-01', endDate: '2026-11-15' },
        onChange: () => {},
        presets: ALL_TIME_DATE_RANGE_PRESETS,
        referenceDate: '2026-12-21',
        locale: 'zh-CN',
      }),
    );
    assert.match(customRangeHtml, /data-active-preset="custom"/);
    assert.match(customRangeHtml, /2026-11-01 ~ 2026-11-15/);
  });
});
