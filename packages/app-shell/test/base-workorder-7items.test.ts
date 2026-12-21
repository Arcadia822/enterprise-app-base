import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  AuthProvidersResponse,
  BiDomainPlugin,
  BiShellRuntimeContext,
  MockPersonaSummary,
  PlatformRole,
} from '@local-bi/contracts';
import type { ActivityFeedItem } from '../src/shell.ts';

// Guard @radix-ui/react-use-layout-effect module initialization so importing shell/layouts
// does not permanently cache a no-op useLayoutEffect before sibling Portal DOM tests run.
const hadDocumentBeforeImport = 'document' in globalThis;
if (!hadDocumentBeforeImport) {
  (globalThis as Record<string, unknown>).document = {};
}
const [layoutsMod, shellMod] = await Promise.all([
  import('../src/layouts.ts'),
  import('../src/shell.ts'),
]);
if (!hadDocumentBeforeImport) {
  delete (globalThis as Record<string, unknown>).document;
}

const {
  ALL_TIME_DATE_RANGE_PRESETS,
  DEFAULT_DATE_RANGE_PRESETS,
  DateRangePicker: ShellLayoutsDateRangePicker,
  computeDateRangePreset,
  inferMatchingPreset,
} = layoutsMod;

const {
  ActivitiesPage,
  AppActivitiesPage,
  AppLoginPage,
  AppSettingsModal,
  AppShellHost,
  AppSidebarFooter,
  AppSidebarFooterCollapsed,
  TIMEZONE_STORAGE_KEY,
  createDomainStorage,
  isValidShellRouteDatePreset,
  parseShellRouteDateRangeParams,
  resolvePersonaRoleBadge,
  resolveSafeActivityHref,
  resolveSafeActivityRoute,
  serializeShellRouteDateRangeParams,
} = shellMod;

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

    // Deduplication: plugins that already declare id='permissions' in navigation.items must NOT render a duplicate fixed slot
    const legacyPermsNavPlugin: BiDomainPlugin = {
      ...makeTestPlugin(),
      navigation: {
        defaultRoute: 'overview',
        items: [
          { id: 'overview', menuCode: 'overview', label: { zh: '工作台', en: 'Overview' }, order: 1 },
          { id: 'permissions', menuCode: 'permissions', label: { zh: '权限管理', en: 'Permissions' }, order: 2 },
        ],
      },
    };
    const legacyPermsHtml = renderToStaticMarkup(
      React.createElement(AppShellHost, {
        plugin: legacyPermsNavPlugin,
        runtime: makeRuntime(legacyPermsNavPlugin, {
          locale: 'zh',
          roles: ['platform_admin'],
          authEnabled: true,
        }),
      }),
    );
    assert.match(legacyPermsHtml, /sidebar-nav-permissions/);
    assert.doesNotMatch(legacyPermsHtml, /sidebar-permissions-nav/);

    // Collapsed permissions button must not stack native title attribute over <Tooltip>
    assert.doesNotMatch(adminCollapsedHtml, /title="Permissions"/);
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

    // Defensive handling for malformed/partial JSON from /api/auth/providers
    assert.deepEqual(
      resolvePersonaRoleBadge(
        {
          roleLabel: null as unknown as string,
          role: 'OPS_INSPECTOR',
          roleTone: 'not-a-valid-tone' as unknown as 'info',
          roles: undefined as unknown as readonly PlatformRole[],
        },
        'zh',
      ),
      { label: 'Ops Inspector', tone: 'neutral' },
    );
    assert.deepEqual(
      resolvePersonaRoleBadge(
        {
          roleLabel: { zh: '巡检员\u0007' } as unknown as { zh: string; en: string },
          roles: ['platform_user'],
        },
        'en',
      ),
      { label: '巡检员', tone: 'neutral' },
    );
    assert.equal(resolvePersonaRoleBadge({}, 'zh'), null);
    assert.equal(resolvePersonaRoleBadge(null, 'zh'), null);
    // Malformed non-string roles elements must never coerce to "[Object Object]" or throw on null-prototype objects
    assert.equal(
      resolvePersonaRoleBadge(
        { roles: [{}, Object.create(null)] as unknown as readonly PlatformRole[] },
        'zh',
      ),
      null,
    );
    // Case-insensitive platform_admin role gets accent tone
    assert.deepEqual(
      resolvePersonaRoleBadge(
        { roles: ['PLATFORM_ADMIN'] as unknown as readonly PlatformRole[] },
        'en',
      ),
      { label: 'Admin', tone: 'accent' },
    );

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

    // URL & route sanitization checks
    assert.deepEqual(resolveSafeActivityHref('/work-orders/wo-1'), {
      kind: 'relative',
      url: '/work-orders/wo-1',
    });
    assert.deepEqual(resolveSafeActivityHref('https://example.com/item/1'), {
      kind: 'external',
      url: 'https://example.com/item/1',
    });
    assert.equal(resolveSafeActivityHref('https://user:pass@evil.example/path'), null);
    assert.equal(resolveSafeActivityHref('https://trusted.com@evil.example/path'), null);
    assert.equal(resolveSafeActivityHref('javascript:alert(1)'), null);
    assert.equal(resolveSafeActivityHref('//evil.example/path'), null);
    assert.equal(resolveSafeActivityHref('/bad\npath'), null);

    assert.equal(resolveSafeActivityRoute('/work-orders/wo-1?tab=photos'), '/work-orders/wo-1?tab=photos');
    assert.equal(resolveSafeActivityRoute('work-orders'), '/work-orders');
    assert.equal(resolveSafeActivityRoute('work-orders/wo-1?tab=photos'), '/work-orders/wo-1?tab=photos');
    assert.equal(resolveSafeActivityRoute('   '), null);
    assert.equal(resolveSafeActivityRoute('//evil.example/path'), null);
    assert.equal(resolveSafeActivityRoute('https://evil.example/path'), null);
    assert.equal(resolveSafeActivityRoute('javascript:alert(1)'), null);

    // Controlled selectedId={null} must keep detail empty & first row tabbable (tabIndex=0)
    const controlledNullHtml = renderToStaticMarkup(
      React.createElement(AppActivitiesPage, {
        locale: 'zh',
        items: SAMPLE_ACTIVITIES,
        selectedId: null,
        categories: [
          { id: 'all', label: '重复全部' },
          { id: 'approval', label: '待验收', count: 1 },
        ],
      }),
    );
    assert.match(controlledNullHtml, /data-testid="app-activities-page-detail-empty"/);
    assert.match(controlledNullHtml, /role="group" aria-label="/);
    assert.match(
      controlledNullHtml,
      /role="option"[^>]*tabindex="0"[^>]*data-testid="app-activities-page-item-act-1"/i,
    );

    // Explicit categories={[]} hides category NavTabs
    const noCatHtml = renderToStaticMarkup(
      React.createElement(AppActivitiesPage, {
        locale: 'zh',
        items: SAMPLE_ACTIVITIES,
        categories: [],
      }),
    );
    assert.doesNotMatch(noCatHtml, /app-activities-page-cat-all/);

    // Timezone consistency: standalone defaults to UTC consistently across list & detail; inside AppShellHost honors active TimezoneProvider
    const tzDefaultHtml = renderToStaticMarkup(
      React.createElement(AppActivitiesPage, {
        locale: 'zh',
        items: SAMPLE_ACTIVITIES,
      }),
    );
    assert.match(tzDefaultHtml, />09:15</);
    assert.match(tzDefaultHtml, /2026-12-21 09:15/);

    // Explicit Asia/Shanghai timezone via AppShellHost / TimezoneProvider shifts BOTH list and detail identically (+8h -> 17:15)
    const shanghaiPlugin = makeTestPlugin({ defaultRoute: 'activities' });
    const shanghaiStore = new Map<string, string>([[TIMEZONE_STORAGE_KEY, 'Asia/Shanghai']]);
    const shanghaiRuntime: BiShellRuntimeContext = {
      ...makeRuntime(shanghaiPlugin, { locale: 'zh' }),
      storage: {
        get: (key) => shanghaiStore.get(key) ?? null,
        set: (key, val) => {
          shanghaiStore.set(key, val);
        },
        remove: (key) => {
          shanghaiStore.delete(key);
        },
      },
    };
    const tzShanghaiHtml = renderToStaticMarkup(
      React.createElement(AppShellHost, {
        plugin: shanghaiPlugin,
        runtime: shanghaiRuntime,
      }),
    );
    assert.match(tzShanghaiHtml, />17:15</);
    assert.match(tzShanghaiHtml, /2026-12-21 17:15/);
    assert.doesNotMatch(tzShanghaiHtml, />09:15</);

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

    // URL route-state round-trip for ?datePreset=all
    assert.equal(isValidShellRouteDatePreset('all'), true);
    const serializedAll = serializeShellRouteDateRangeParams({
      isCustomized: true,
      preset: 'all',
      range: { startDate: '', endDate: '' },
    });
    assert.equal(serializedAll.datePreset, 'all');
    const parsedAll = parseShellRouteDateRangeParams(
      new URLSearchParams(`datePreset=${serializedAll.datePreset}`),
    );
    assert.deepEqual(parsedAll, { preset: 'all' });
  });

  test('6. Item #4 interactive DOM: unreadOnly retains active clicked item for reading/deep-link without snapping back or flashing empty', () => {
    const g = globalThis as Record<string, unknown>;
    const savedGlobals = new Map<string, unknown>();
    const setGlobal = (k: string, v: unknown) => {
      if (!savedGlobals.has(k)) savedGlobals.set(k, k in g ? g[k] : undefined);
      g[k] = v;
    };

    const listenersByEl = new WeakMap<object, Map<string, Array<(ev: unknown) => void>>>();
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
        children: [] as Record<string, unknown>[],
        parentNode: null,
        style: {},
        attributes: new Map<string, string>(),
        appendChild(child: Record<string, unknown>) {
          child.parentNode = el;
          (el.children as Record<string, unknown>[]).push(child);
          return child;
        },
        insertBefore(child: Record<string, unknown>, ref: Record<string, unknown> | null) {
          child.parentNode = el;
          const arr = el.children as Record<string, unknown>[];
          const idx = ref ? arr.indexOf(ref) : -1;
          if (idx >= 0) arr.splice(idx, 0, child);
          else arr.push(child);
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
        setAttributeNS(_ns: string | null, name: string, val: string) {
          (el.attributes as Map<string, string>).set(name, String(val));
        },
        getAttribute(name: string) {
          return (el.attributes as Map<string, string>).get(name) ?? null;
        },
        removeAttribute(name: string) {
          (el.attributes as Map<string, string>).delete(name);
        },
        removeAttributeNS(_ns: string | null, name: string) {
          (el.attributes as Map<string, string>).delete(name);
        },
        getBoundingClientRect() {
          return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0 };
        },
        addEventListener(type: string, fn: (ev: unknown) => void) {
          let map = listenersByEl.get(el);
          if (!map) {
            map = new Map();
            listenersByEl.set(el, map);
          }
          const arr = map.get(type) ?? [];
          arr.push(fn);
          map.set(type, arr);
        },
        removeEventListener(type: string, fn: (ev: unknown) => void) {
          const arr = listenersByEl.get(el)?.get(type);
          if (!arr) return;
          const idx = arr.indexOf(fn);
          if (idx >= 0) arr.splice(idx, 1);
        },
        focus() {},
        scrollIntoView() {},
      };
      return el;
    }
    const findByTestId = (node: Record<string, unknown>, id: string): Record<string, unknown> | null => {
      const attrs = node.attributes as Map<string, string> | undefined;
      if (attrs?.get('data-testid') === id) return node;
      const children = (node.children as Record<string, unknown>[] | undefined) ?? [];
      for (const child of children) {
        if (child.nodeType === 1) {
          const hit = findByTestId(child, id);
          if (hit) return hit;
        }
      }
      return null;
    };
    const collectText = (node: Record<string, unknown>): string => {
      if (node.nodeType === 3) return String(node.textContent ?? '');
      const children = (node.children as Record<string, unknown>[] | undefined) ?? [];
      if (children.length === 0 && typeof node.textContent === 'string') {
        return node.textContent;
      }
      return children.map((c) => collectText(c)).join('');
    };
    const findReactProps = (node: Record<string, unknown>): Record<string, unknown> | null => {
      for (const key of Object.keys(node)) {
        if (key.startsWith('__reactProps$')) {
          return node[key] as Record<string, unknown>;
        }
      }
      return null;
    };

    documentObj.documentElement = makeEl('html');
    documentObj.head = makeEl('head');
    documentObj.body = makeEl('body');
    const container = makeEl('div');
    class FakeElementBase {}
    class FakeHTMLElement extends FakeElementBase {}
    class FakeSVGElement extends FakeElementBase {}
    const windowObj = {
      location: { href: 'http://127.0.0.1/activities', origin: 'http://127.0.0.1', pathname: '/activities', search: '', hash: '' },
      HTMLIFrameElement: class HTMLIFrameElement {},
      Element: FakeElementBase,
      HTMLElement: FakeHTMLElement,
      SVGElement: FakeSVGElement,
      Node: class Node {},
      document: documentObj,
      matchMedia: () => ({
        matches: false,
        addEventListener() {},
        removeEventListener() {},
        addListener() {},
        removeListener() {},
      }),
      requestAnimationFrame: (cb: () => void) => {
        cb();
        return 1;
      },
      cancelAnimationFrame() {},
      addEventListener() {},
      removeEventListener() {},
    };
    documentObj.defaultView = windowObj;
    setGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    setGlobal('window', windowObj);
    setGlobal('document', documentObj);
    setGlobal('HTMLElement', FakeHTMLElement);
    setGlobal('SVGElement', FakeSVGElement);
    setGlobal(
      'ResizeObserver',
      class ResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    setGlobal(
      'MutationObserver',
      class MutationObserver {
        observe() {}
        disconnect() {}
      },
    );

    const unreadItems: readonly ActivityFeedItem[] = [
      {
        id: 'u1',
        title: '未读动态一',
        summary: '第一条摘要',
        timestamp: '2026-12-21T08:00:00Z',
        read: false,
        route: '/orders/u1',
      },
      {
        id: 'u2',
        title: '未读动态二',
        summary: '第二条摘要',
        timestamp: '2026-12-21T09:00:00Z',
        read: false,
        route: '/orders/u2',
      },
    ];
    const navigated: string[] = [];

    let root: Root | null = null;
    try {
      root = createRoot(container as unknown as Element);
      act(() => {
        root!.render(
          React.createElement(AppActivitiesPage, {
            locale: 'zh',
            items: unreadItems,
            onNavigate: (target) => navigated.push(target),
          }),
        );
      });

      // Enable unread-only filter
      const unreadToggle = findByTestId(container, 'app-activities-page-unread-filter');
      assert.ok(unreadToggle, 'Expected unread-only toggle button');
      act(() => {
        (findReactProps(unreadToggle)?.onClick as (() => void) | undefined)?.();
      });

      // Click second unread item: must mark u2 read AND retain u2 in detail pane (not snap back to u1!)
      const item2Btn = findByTestId(container, 'app-activities-page-item-u2');
      assert.ok(item2Btn, 'Expected second unread row u2');
      act(() => {
        (findReactProps(item2Btn)?.onClick as (() => void) | undefined)?.();
      });

      const detailPane = findByTestId(container, 'app-activities-page-detail');
      assert.ok(detailPane, 'Detail pane must stay visible after clicking unread item in unreadOnly mode');
      assert.match(collectText(detailPane), /未读动态二/, 'Detail pane must display clicked unread item u2 without snapping back to u1');

      const deepLinkBtn = findByTestId(container, 'app-activities-page-deep-link-btn');
      assert.ok(deepLinkBtn, 'Deep-link button must remain clickable for retained item u2');
      act(() => {
        (findReactProps(deepLinkBtn)?.onClick as (() => void) | undefined)?.();
      });
      assert.deepEqual(navigated, ['/orders/u2']);

      // Keyboard navigation (Home / End / ArrowUp / ArrowDown) follows grouped visual order and focused option even under controlled selectedId={null}
      const listbox = findByTestId(container, 'app-activities-page-list');
      assert.ok(listbox, 'Expected listbox element');
      act(() => {
        (
          findReactProps(listbox)?.onKeyDown as
            | ((ev: { key: string; target?: unknown; preventDefault: () => void }) => void)
            | undefined
        )?.({ key: 'Home', preventDefault() {} });
      });
      const detailAfterHome = findByTestId(container, 'app-activities-page-detail');
      assert.ok(detailAfterHome);
      assert.match(collectText(detailAfterHome), /未读动态一/);

      // Non-contiguous date order [d1, d2, d1] groups visually as [g1, g3, g2]; ArrowDown from focused g1 under controlled selectedId={null} must select g3 (not g2 or trapped at g1!)
      const selectedVisual: string[] = [];
      const nonContiguousItems: readonly ActivityFeedItem[] = [
        { id: 'g1', title: '组一首条', timestamp: '2026-12-21T08:00:00Z', read: false },
        { id: 'g2', title: '组二条', timestamp: '2026-12-20T08:00:00Z', read: false },
        { id: 'g3', title: '组一次条', timestamp: '2026-12-21T09:00:00Z', read: false },
      ];
      act(() => {
        root!.render(
          React.createElement(AppActivitiesPage, {
            locale: 'zh',
            items: nonContiguousItems,
            selectedId: null,
            onSelectItem: (item) => selectedVisual.push(item.id),
          }),
        );
      });
      const groupedListbox = findByTestId(container, 'app-activities-page-list');
      const g1Btn = findByTestId(container, 'app-activities-page-item-g1');
      assert.ok(groupedListbox && g1Btn);
      act(() => {
        (
          findReactProps(groupedListbox)?.onKeyDown as
            | ((ev: { key: string; target: unknown; preventDefault: () => void }) => void)
            | undefined
        )?.({ key: 'ArrowDown', target: g1Btn, preventDefault() {} });
      });
      assert.deepEqual(
        selectedVisual,
        ['g3'],
        'ArrowDown from focused row g1 under controlled selectedId={null} must advance to next visual grouped item g3',
      );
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
});
