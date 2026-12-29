import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  resolveBrandName,
  validateBiDomainPlugin,
  type BiDomainPlugin,
  type BiShellRuntimeContext,
  type EffectivePermissionsResponse,
  type PlatformRole,
} from '@local-bi/contracts';
import {
  AppDeviceVerifyPage,
  AppLoginPage,
  AppSettingsModal,
  AppShellHost,
  AppSidebarFooter,
  AppSidebarFooterCollapsed,
  AppStatusPage,
  NotificationInboxBell,
  ToastStackProvider,
  createDomainStorage,
  filterFavoritesByAllowedPages,
  filterNavItemsByAllowedPages,
  formatShellDocumentTitle,
  isShellRouteAllowedByPages,
  isUnrestrictedShellPermissions,
  resolveFirstAllowedShellRoute,
} from '../src/shell.ts';
import { AppPermissionsPage } from '../src/permissions.ts';
import { AppReportsPage } from '../src/reports.ts';
import { buildReportRunPdfHtml } from '../src/reports-pdf.ts';
import { DataTablePageLayout } from '../src/layouts.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');

function makeBilingualPlugin(overrides?: {
  readonly aiEnabled?: boolean;
  readonly featuresAiEnabled?: boolean;
  readonly notifications?: BiDomainPlugin['shell'] extends infer S
    ? S extends { readonly notifications?: infer N }
      ? N
      : never
    : never;
}): BiDomainPlugin {
  return {
    domainId: 'ops-wave0',
    storagePrefix: 'ops_wave0_test',
    brand: {
      name: { zh: '企业运营平台', en: 'Enterprise Ops Hub' },
      shortName: 'OPS',
      defaultLocale: 'zh',
    },
    navigation: {
      defaultRoute: 'overview',
      items: [
        { id: 'overview', menuCode: 'overview', label: { zh: '工作台', en: 'Overview' }, order: 1 },
        { id: 'tasks', menuCode: 'tasks', label: { zh: '任务', en: 'Tasks' }, order: 2 },
        { id: 'records', menuCode: 'records', label: { zh: '台账', en: 'Records' }, order: 3 },
      ],
    },
    getPageTitle: ({ locale, routeId }) => {
      if (routeId === 'tasks') return locale === 'zh' ? '任务' : 'Tasks';
      if (routeId === 'records') return locale === 'zh' ? '台账' : 'Records';
      return locale === 'zh' ? '工作台' : 'Overview';
    },
    shell: {
      ...(overrides?.aiEnabled !== undefined ? { aiEnabled: overrides.aiEnabled } : {}),
      ...(overrides?.notifications !== undefined ? { notifications: overrides.notifications } : {}),
      features: {
        permissions: true,
        ...(overrides?.featuresAiEnabled !== undefined
          ? { aiEnabled: overrides.featuresAiEnabled }
          : {}),
      },
      routes: [
        {
          id: 'overview',
          path: '/overview',
          render: () => React.createElement('div', { 'data-testid': 'route-overview' }, 'Overview'),
        },
        {
          id: 'tasks',
          path: '/tasks',
          render: () => React.createElement('div', { 'data-testid': 'route-tasks' }, 'Tasks'),
        },
        {
          id: 'records',
          path: '/records',
          render: () => React.createElement('div', { 'data-testid': 'route-records' }, 'Records'),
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
      userId: 'usr_member_1',
      displayName: 'Taylor Wu',
      email: 'taylor@example.com',
      departmentId: 'dept_ops',
      departmentName: '运营一部',
      ancestorDeptIds: ['dept_root', 'dept_ops'],
      roles: [...(options?.roles ?? ['platform_user'])],
      activeSecurityEpoch: 1,
      permVersion: 1,
      isSynthetic: false,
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

describe('BASE-WAVE0: Permissions UX, Mobile Table, Bilingual Brand/Title, Zero-Residue AI Gate, Inbox Bell & pyproject', () => {
  test('1. BASE-01: pyproject.toml declares workspace source for feishu-bitable-kit and AppShell permission helpers enforce allowedPages & defaultLandingRoute', () => {
    const pyproject = fs.readFileSync(path.join(REPO_ROOT, 'pyproject.toml'), 'utf8');
    assert.match(pyproject, /\[tool\.uv\.sources\]/);
    assert.match(pyproject, /feishu-bitable-kit\s*=\s*\{\s*workspace\s*=\s*true\s*\}/);

    const plugin = makeBilingualPlugin();
    const filteredNav = filterNavItemsByAllowedPages(plugin.navigation.items, ['tasks']);
    assert.deepEqual(
      filteredNav.map((item) => item.id),
      ['tasks'],
    );

    const filteredFavs = filterFavoritesByAllowedPages(
      [
        { id: 'f1', kind: 'view', labelZh: '工作台', labelEn: 'Overview', route: 'overview' },
        { id: 'f2', kind: 'view', labelZh: '任务', labelEn: 'Tasks', route: 'tasks' },
      ],
      ['tasks'],
      plugin.navigation.items,
    );
    assert.deepEqual(
      filteredFavs.map((f) => f.id),
      ['f2'],
    );

    assert.equal(isShellRouteAllowedByPages('overview', plugin.navigation.items, ['tasks'], true), false);
    assert.equal(isShellRouteAllowedByPages('tasks', plugin.navigation.items, ['tasks'], true), true);
    assert.equal(isShellRouteAllowedByPages('permissions', plugin.navigation.items, ['tasks'], true), true);

    assert.equal(resolveFirstAllowedShellRoute(plugin, ['tasks', 'records'], 'records'), '/records');
    assert.equal(resolveFirstAllowedShellRoute(plugin, ['tasks', 'records'], 'overview'), '/tasks');
    assert.equal(resolveFirstAllowedShellRoute(plugin, ['*'], 'tasks'), '/tasks');
    assert.equal(resolveFirstAllowedShellRoute(plugin, []), null);

    assert.equal(
      isUnrestrictedShellPermissions({
        ok: true,
        userId: 'u1',
        isAdmin: false,
        isGuest: false,
        loginAllowed: true,
        permHash: 'h',
        policyRevision: 1,
        allowedPages: ['tasks'],
        variables: { mode: 'all', allowUnfilteredAll: true, allowedValues: [] },
        dataSources: {},
      }),
      false,
    );
  });

  test('2. BASE-02: Non-admin hides Permissions menu in footer and renders friendly read-only summary on /permissions (fixes BUG-10)', () => {
    const footerNonAdminHtml = renderToStaticMarkup(
      React.createElement(AppSidebarFooter, {
        brandName: '企业运营平台',
        locale: 'zh',
        onLocaleChange: () => {},
        user: { displayName: 'Taylor Wu' },
        appearance: 'light',
        onAppearanceChange: () => {},
        onOpenSettings: () => {},
        // AppShell omits onOpenPermissions whenever !effectiveIsAdmin
        onOpenPermissions: undefined,
      }),
    );
    assert.doesNotMatch(footerNonAdminHtml, /sidebar-permissions-nav/);
    assert.doesNotMatch(footerNonAdminHtml, /sidebar-permissions-entry/);

    const effectivePerms: EffectivePermissionsResponse = {
      ok: true,
      userId: 'usr_member_1',
      isAdmin: false,
      isGuest: false,
      loginAllowed: true,
      permHash: 'h1',
      policyRevision: 2,
      allowedPages: ['tasks', 'records'],
      defaultLandingRoute: 'tasks',
      variables: { mode: 'all', allowUnfilteredAll: true, allowedValues: [] },
      dataSources: {
        work_items: {
          allowed: true,
          mode: 'all',
          allowedValues: [],
          actions: ['read', 'update'],
        },
      },
    };

    const nonAdminPageHtml = renderToStaticMarkup(
      React.createElement(
        ToastStackProvider,
        null,
        React.createElement(AppPermissionsPage, {
          domainId: 'ops-wave0',
          locale: 'zh',
          isAdmin: false,
          authUser: makeRuntime(makeBilingualPlugin()).user,
          effectivePermissions: effectivePerms,
          pageLabelFallbacks: { tasks: '任务中心', records: '台账列表' },
        }),
      ),
    );

    assert.match(nonAdminPageHtml, /data-testid="permissions-non-admin-notice"/);
    assert.match(nonAdminPageHtml, /仅管理员可管理权限配置/);
    assert.match(nonAdminPageHtml, /Taylor Wu/);
    assert.match(nonAdminPageHtml, /运营一部/);
    assert.match(nonAdminPageHtml, /普通成员/);
    assert.doesNotMatch(nonAdminPageHtml, />platform_user</, 'Non-admin Chinese UI must localize built-in role IDs');
    assert.doesNotMatch(nonAdminPageHtml, />work_items</, 'Non-admin Chinese UI must not expose raw internal dataSource keys');
    assert.match(nonAdminPageHtml, /任务中心/);
    assert.match(nonAdminPageHtml, /台账列表/);
    assert.doesNotMatch(
      nonAdminPageHtml,
      /无法加载权限配置/,
      'Non-admin /permissions view must NEVER show fake load error state (BUG-10)',
    );
  });

  test('3. BASE-03 Part C: StandardDataTablePageLayout renders mobile card stream and compact filter drawer toolbar when mobileCardRenderer is active', () => {
    const mobileHtml = renderToStaticMarkup(
      React.createElement(DataTablePageLayout, {
        locale: 'zh',
        forceMobileMode: true,
        rows: [
          { id: 'r1', code: 'REC-001', title: '巡检任务 A', status: 'open' },
          { id: 'r2', code: 'REC-002', title: '巡检任务 B', status: 'closed' },
        ],
        rowKey: 'id',
        columns: [
          { key: 'code', label: '编号' },
          { key: 'title', label: '标题' },
          { key: 'status', label: '状态' },
        ],
        search: { placeholder: '搜索编号或标题...' },
        filterFields: [
          {
            id: 'status',
            label: '状态',
            kind: 'enum',
            options: [
              { value: 'open', label: '待处理' },
              { value: 'closed', label: '已完成' },
            ],
          },
        ],
        mobileCardRenderer: (row) =>
          React.createElement(
            'article',
            { 'data-testid': `mobile-card-${String(row.id)}` },
            `${String(row.code)} · ${String(row.title)}`,
          ),
      }),
    );

    assert.match(mobileHtml, /data-testid="data-table-mobile-toolbar"/);
    assert.match(mobileHtml, /data-testid="data-table-mobile-search"/);
    assert.match(mobileHtml, /data-testid="data-table-mobile-filter-trigger"/);
    assert.match(mobileHtml, /data-testid="data-table-mobile-card-list"/);
    assert.match(mobileHtml, /data-testid="mobile-card-r1"/);
    assert.match(mobileHtml, /REC-001 · 巡检任务 A/);
    assert.doesNotMatch(
      mobileHtml,
      /<table\b/i,
      'Mobile card mode must NOT render horizontal PC Bitable <table>',
    );
  });

  test('4. BASE-04: Bilingual brand.name ({ zh, en }) validates cleanly, renders per locale, and vite.config respects defaultLocale for initial HTML title', async () => {
    const plugin = makeBilingualPlugin();
    const validation = validateBiDomainPlugin(plugin);
    assert.equal(validation.ok, true, `Expected valid bilingual brand.name plugin: ${JSON.stringify(validation.issues)}`);

    assert.equal(resolveBrandName(plugin.brand.name, 'zh'), '企业运营平台');
    assert.equal(resolveBrandName(plugin.brand.name, 'en'), 'Enterprise Ops Hub');
    assert.equal(resolveBrandName('Legacy Brand', 'zh'), 'Legacy Brand');

    const zhShellHtml = renderToStaticMarkup(
      React.createElement(AppShellHost, {
        plugin,
        runtime: makeRuntime(plugin, { locale: 'zh' }),
      }),
    );
    assert.match(zhShellHtml, /企业运营平台/);
    assert.doesNotMatch(zhShellHtml, /Enterprise Ops Hub/);

    const enShellHtml = renderToStaticMarkup(
      React.createElement(AppShellHost, {
        plugin,
        runtime: makeRuntime(plugin, { locale: 'en' }),
      }),
    );
    assert.match(enShellHtml, /Enterprise Ops Hub/);
    assert.doesNotMatch(enShellHtml, /企业运营平台/);

    const enLoginHtml = renderToStaticMarkup(
      React.createElement(AppLoginPage, {
        plugin,
        locale: 'en',
        providers: null,
        onToggleLocale: () => {},
        onLoginWithProvider: () => {},
      }),
    );
    assert.match(enLoginHtml, /Enterprise Ops Hub/);

    const enDeviceHtml = renderToStaticMarkup(
      React.createElement(AppDeviceVerifyPage, {
        plugin,
        locale: 'en',
        onToggleLocale: () => {},
        onBackToWorkbench: () => {},
      }),
    );
    assert.match(enDeviceHtml, /Enterprise Ops Hub/);

    assert.equal(
      formatShellDocumentTitle({
        brandName: '企业运营平台',
        pageTitle: '工作台',
        routeId: 'overview',
        locale: 'zh',
      }),
      '工作台 · 企业运营平台',
    );
    assert.equal(
      formatShellDocumentTitle({
        brandName: 'Enterprise Ops Hub',
        pageTitle: 'Tasks',
        routeId: 'tasks',
        locale: 'en',
      }),
      'Tasks · Enterprise Ops Hub',
    );

    const { resolveInitialHtmlTitle } = await import('../../../apps/web/vite.config.ts');
    assert.equal(
      resolveInitialHtmlTitle({
        defaultLocale: 'zh',
        displayName: { zh: '中文应用标题', en: 'English App Title' },
      }),
      '中文应用标题',
    );
    assert.equal(
      resolveInitialHtmlTitle({
        defaultLocale: 'en',
        displayName: { zh: '中文应用标题', en: 'English App Title' },
      }),
      'English App Title',
    );
  });

  test('5. Zero-Residue AI Gate: aiEnabled=false eliminates all AI banners, AgentAccessDialog, MCP assistant UI, and Sparkles icons', () => {
    const noAiPlugin = makeBilingualPlugin({ featuresAiEnabled: false });
    const shellHtml = renderToStaticMarkup(
      React.createElement(AppShellHost, {
        plugin: noAiPlugin,
        runtime: makeRuntime(noAiPlugin, { locale: 'zh', roles: ['platform_admin'] }),
      }),
    );
    assert.doesNotMatch(shellHtml, /data-agent-access-banner/);
    assert.doesNotMatch(shellHtml, /接入我的 AI Agent/);
    assert.doesNotMatch(shellHtml, /Connect My AI Agent/);
    assert.doesNotMatch(shellHtml, /使用我的 Agent/);
    assert.doesNotMatch(shellHtml, /Use Your Agent/);
    assert.doesNotMatch(shellHtml, /AI 助手/);
    assert.doesNotMatch(shellHtml, /AI Assistant/);

    const collapsedNoAiHtml = renderToStaticMarkup(
      React.createElement(AppSidebarFooterCollapsed, {
        brandName: '企业运营平台',
        locale: 'zh',
        onOpenSettings: () => {},
        aiEnabled: false,
      }),
    );
    assert.doesNotMatch(collapsedNoAiHtml, /data-agent-access-banner/);
    assert.doesNotMatch(collapsedNoAiHtml, /Agent/);

    // Verify default aiEnabled=true preserves backward compatibility
    const defaultPlugin = makeBilingualPlugin();
    const defaultShellHtml = renderToStaticMarkup(
      React.createElement(AppShellHost, {
        plugin: defaultPlugin,
        runtime: makeRuntime(defaultPlugin, { locale: 'zh', roles: ['platform_admin'] }),
      }),
    );
    assert.match(defaultShellHtml, /data-agent-access-banner/);

    // SettingsModal with aiEnabled=false stays SSR-safe without errors
    const settingsHtml = renderToStaticMarkup(
      React.createElement(AppSettingsModal, {
        open: true,
        onClose: () => {},
        section: 'account',
        onSectionChange: () => {},
        locale: 'zh',
        onLocaleChange: () => {},
        user: { displayName: 'Taylor Wu' },
        aiEnabled: false,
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
    assert.equal(typeof settingsHtml, 'string');

    // ReportsPage, PDF HTML, and StatusPage with aiEnabled=false leave zero AI/LLM/MCP residue
    const reportsNoAiHtml = renderToStaticMarkup(
      React.createElement(AppReportsPage, {
        locale: 'zh',
        aiEnabled: false,
      }),
    );
    assert.doesNotMatch(reportsNoAiHtml, /结合 AI 生成分析报告/);
    assert.doesNotMatch(reportsNoAiHtml, /Gemini|Claude|OpenAI|lucide-sparkles/);

    const pdfNoAiHtml = buildReportRunPdfHtml(
      {
        id: 'rtn-1',
        name: '周报',
        instruction: '汇总周度指标',
        sources: ['work_items'],
        destination: 'workspace',
        model: 'auto',
      },
      {
        runId: 'run-1',
        routineId: 'rtn-1',
        domainId: 'ops-wave0',
        ownerUserId: 'usr_member_1',
        trigger: 'manual',
        status: 'success',
        startedAt: '2026-12-20T10:00:00Z',
        completedAt: '2026-12-20T10:00:02Z',
        durationMs: 2000,
        aiMode: 'llm',
        model: 'gemini-3-8-flash',
        summary: '完成',
        snapshot: null,
        error: null,
        analysis: {
          title: '周度汇总',
          summary: '指标平稳',
          highlights: ['一切正常'],
          provider: 'google',
          model: 'gemini-3-8-flash',
          aiMode: 'llm',
          markdown: '一切正常',
          fallbackNotice: {
            zh: '未配置 LLM 环境变量',
            en: 'LLM env vars missing',
            envVars: ['LLM_API_KEY'],
          },
        },
        delivery: null,
      },
      'zh',
      { aiEnabled: false },
    );
    assert.doesNotMatch(pdfNoAiHtml, /AI 合成|AI 深度分析|LLM/);
    assert.match(pdfNoAiHtml, /结构化数据快照/);

    const statusNoAiHtml = renderToStaticMarkup(
      React.createElement(AppStatusPage, {
        plugin: noAiPlugin,
        locale: 'zh',
        onToggleLocale: () => {},
        isAuthenticated: true,
        onBack: () => {},
        skipInitialFetch: true,
        aiEnabled: false,
      }),
    );
    assert.doesNotMatch(statusNoAiHtml, /控制面存储与 MCP|MCP:/);
    assert.match(statusNoAiHtml, /控制面存储/);

    // Verify stable ScreenShellMark across zh/en on AppStatusPage & AppShell
    const statusZhHtml = renderToStaticMarkup(
      React.createElement(AppStatusPage, {
        plugin: noAiPlugin,
        locale: 'zh',
        onToggleLocale: () => {},
        isAuthenticated: true,
        onBack: () => {},
        skipInitialFetch: true,
        aiEnabled: false,
      }),
    );
    const statusEnHtml = renderToStaticMarkup(
      React.createElement(AppStatusPage, {
        plugin: noAiPlugin,
        locale: 'en',
        onToggleLocale: () => {},
        isAuthenticated: true,
        onBack: () => {},
        skipInitialFetch: true,
        aiEnabled: false,
      }),
    );
    const zhMarkPath = statusZhHtml.match(/viewBox="0 0 24 24"[^>]*><path d="([^"]+)"/)?.[1];
    const enMarkPath = statusEnHtml.match(/viewBox="0 0 24 24"[^>]*><path d="([^"]+)"/)?.[1];
    assert.ok(zhMarkPath, 'Expected ScreenShellMark path in zh StatusPage');
    assert.equal(zhMarkPath, enMarkPath, 'ScreenShellMark must remain identical across zh/en locales');
  });

  test('6. BASE-06 UI: Lightweight In-App Notification Inbox Bell SPI renders nothing when unconfigured and unread badge when configured', () => {
    const emptyBellHtml = renderToStaticMarkup(
      React.createElement(NotificationInboxBell, {
        notifications: null,
        locale: 'zh',
      }),
    );
    assert.equal(emptyBellHtml, '', 'NotificationInboxBell must render nothing when unconfigured');

    const pluginWithoutBell = makeBilingualPlugin();
    const shellWithoutBell = renderToStaticMarkup(
      React.createElement(AppShellHost, {
        plugin: pluginWithoutBell,
        runtime: makeRuntime(pluginWithoutBell),
      }),
    );
    assert.doesNotMatch(shellWithoutBell, /shell-notification-bell/);

    const pluginWithBell = makeBilingualPlugin({
      notifications: {
        items: [
          {
            id: 'n1',
            title: '新任务待处理',
            description: '有一项新记录分配给您',
            timestamp: '10:30',
            read: false,
            tone: 'warning',
          },
          {
            id: 'n2',
            title: '审批已通过',
            read: true,
            tone: 'success',
          },
        ],
        onSelectNotification: () => {},
        onMarkAllRead: () => {},
      },
    });
    const shellWithBell = renderToStaticMarkup(
      React.createElement(AppShellHost, {
        plugin: pluginWithBell,
        runtime: makeRuntime(pluginWithBell),
      }),
    );
    assert.match(shellWithBell, /data-testid="shell-notification-bell"/);
    assert.match(shellWithBell, /data-testid="shell-notification-unread-badge"[^>]*>1</);

    const cappedBellHtml = renderToStaticMarkup(
      React.createElement(NotificationInboxBell, {
        locale: 'en',
        notifications: {
          items: [],
          unreadCount: 128,
        },
      }),
    );
    assert.match(cappedBellHtml, /99\+/);
  });
});
