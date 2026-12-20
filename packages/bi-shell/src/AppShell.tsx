import { Suspense, lazy, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Eye, EyeOff, LayoutGrid, Loader2, Star } from 'lucide-react';
import { MotionConfig } from 'motion/react';
import type {
  BiDomainPlugin,
  BiShellRuntimeContext,
  DomainShellConfig,
  DomainShellRouteRenderContext,
} from '@local-bi/contracts';
import { ArcProvider } from '@local-bi/ui-kit/arc/lib/arc-provider.tsx';
import {
  ScreenShell,
  type ScreenShellHeader,
  type ScreenShellIcon,
  type ScreenShellNavItem,
  type ScreenShellSection,
} from '@local-bi/ui-kit/arc/screen-shell/screen-shell.tsx';
import { ToastStack, ToastStackProvider } from '@local-bi/ui-kit/arc/toast-stack/toast-stack.tsx';
import { Tooltip } from '@local-bi/ui-kit/arc/tooltip/tooltip.tsx';
import { AppShellProvider, useAppShell, useAppShellHeaderConfig } from './AppShellContext.tsx';
import { AppSettingsModal } from './components/SettingsModal.tsx';
import {
  AppSidebarFooter,
  AppSidebarFooterCollapsed,
} from './components/AppSidebarFooter.tsx';
import { DomainPluginProvider } from './domain-context.tsx';
import { AppDeviceVerifyPage } from './pages/DeviceVerifyPage.tsx';
import { AppLoginPage } from './pages/LoginPage.tsx';
import { AppStatusPage } from './pages/StatusPage.tsx';
import { normalizeShellPath, resolveShellPostLoginPath } from './routing/route-state.ts';
import styles from './AppShell.module.css';

const LazyAppPermissionsPage = lazy(() =>
  import('./pages/PermissionsPage.tsx').then((mod) => ({
    default: mod.AppPermissionsPage,
  })),
);

function resolveNavIcon(icon: unknown): ScreenShellIcon {
  if (
    typeof icon === 'function' ||
    (typeof icon === 'object' && icon !== null && '$$typeof' in icon)
  ) {
    return icon as ScreenShellIcon;
  }
  return LayoutGrid;
}

function BuiltInPermissionsRouteView({
  runtime,
  privacyMask,
}: {
  readonly runtime: BiShellRuntimeContext;
  readonly privacyMask: boolean;
}) {
  const fetchClient = runtime.fetchProtected ?? runtime.fetchImpl;
  const roleAdmin = Boolean(runtime.user?.roles.includes('platform_admin'));
  const [effectiveAdmin, setEffectiveAdmin] = useState<boolean>(roleAdmin);

  useEffect(() => {
    setEffectiveAdmin(roleAdmin);
    if (roleAdmin || !fetchClient || typeof window === 'undefined') return;
    let cancelled = false;
    const base = runtime.apiBaseUrl ? runtime.apiBaseUrl.trim().replace(/\/+$/, '') : '';
    const url = `${base === '/' ? '' : base}/api/permissions/effective`;
    void fetchClient(url, { credentials: 'include' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { readonly isAdmin?: boolean } | null) => {
        if (!cancelled && data?.isAdmin === true) {
          setEffectiveAdmin(true);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [fetchClient, roleAdmin, runtime.apiBaseUrl, runtime.user?.userId]);

  return (
    <Suspense
      fallback={
        <div className={styles.routeLoading} role="status" aria-live="polite">
          <Loader2 size={16} strokeWidth={2} aria-hidden="true" className="app-shell-spinner" />
        </div>
      }
    >
      <LazyAppPermissionsPage
        domainId={runtime.plugin.domainId}
        locale={runtime.locale}
        privacyMask={privacyMask}
        apiBaseUrl={runtime.apiBaseUrl}
        fetchProtected={fetchClient}
        authUser={runtime.user}
        authSession={runtime.session}
        isGuest={runtime.isGuest}
        isAdmin={effectiveAdmin}
        showBuiltInTabs
      />
    </Suspense>
  );
}

function hasDeviceUserCodeInSearch(search: string): boolean {
  const value = new URLSearchParams(search).get('user_code');
  return Boolean(value && value.trim().length > 0);
}

function DefaultAppShellFrame({
  fullBleed = false,
  headerDivider,
  children,
}: {
  readonly fullBleed?: boolean;
  readonly headerDivider?: boolean;
  readonly children: ReactNode;
}) {
  const {
    plugin,
    runtime,
    shell,
    routeId,
    pathname,
    search,
    navigate,
    appearance,
    setAppearance,
    lightTheme,
    setLightTheme,
    darkTheme,
    setDarkTheme,
    contrast,
    setContrast,
    reduceMotion,
    setReduceMotion,
    resolvedTimezone,
    setTimezonePreference,
    settingsOpen,
    settingsSection,
    openSettings,
    closeSettings,
    setSettingsSection,
    favorites,
    toggleFavorite,
    isFavorited,
  } = useAppShell();
  const headerConfig = useAppShellHeaderConfig();

  const [collapsed, setCollapsed] = useState(false);
  const locale = runtime.locale;
  const isZh = locale === 'zh';
  const privacyMaskEnabled = shell?.features?.privacyMask === true;
  const effectivePrivacyMask = privacyMaskEnabled ? Boolean(runtime.privacyMask) : false;
  const permissionsEntryEnabled = shell?.features?.permissions !== false;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const inEditable = Boolean(
        typeof target?.closest === 'function' &&
          target.closest('input, textarea, select, [contenteditable]'),
      );
      if ((event.metaKey || event.ctrlKey) && event.key === ',') {
        event.preventDefault();
        openSettings('account');
        return;
      }
      if (
        privacyMaskEnabled &&
        (event.metaKey || event.ctrlKey) &&
        event.shiftKey &&
        event.key.toLowerCase() === 'm' &&
        runtime.togglePrivacyMask
      ) {
        event.preventDefault();
        runtime.togglePrivacyMask();
        return;
      }
      if (!inEditable && !event.metaKey && !event.ctrlKey && !event.altKey && event.key === '[') {
        setCollapsed((v) => !v);
      }
    };
    if (typeof window === 'undefined') return;
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [openSettings, privacyMaskEnabled, runtime.togglePrivacyMask]);

  const navItems = useMemo<ScreenShellNavItem[]>(
    () =>
      [...plugin.navigation.items]
        .sort((a, b) => a.order - b.order)
        .map((item) => ({
          id: item.id,
          label: item.label[locale],
          icon: resolveNavIcon(item.icon),
          testId: `sidebar-nav-${item.id}`,
        })),
    [locale, plugin.navigation.items],
  );

  const sections = useMemo<ScreenShellSection[]>(
    () => [
      {
        id: 'favorites-section',
        label: isZh ? '收藏' : 'Favorites',
        collapsible: false,
        items: favorites.map((fav) => ({
          id: `fav:${fav.id}`,
          label: isZh ? fav.labelZh : fav.labelEn,
          testId: `sidebar-fav-${fav.id}`,
        })),
        content:
          favorites.length === 0 ? (
            <p className={styles.emptyFavorites} data-testid="sidebar-favorites-empty">
              {isZh ? '暂无收藏视图' : 'No pinned views yet'}
            </p>
          ) : undefined,
      },
    ],
    [favorites, isZh],
  );

  const hasNavPermissions = plugin.navigation.items.some((item) => item.id === 'permissions');
  const pageTitle =
    routeId === 'permissions' && !hasNavPermissions
      ? isZh
        ? '权限管理'
        : 'Permissions'
      : plugin.getPageTitle({ locale, routeId });
  const currentFavoriteId = `route:${routeId}`;
  const currentFavorited = isFavorited(currentFavoriteId);
  const currentNavItem = plugin.navigation.items.find((item) => item.id === routeId);

  const userDisplay = useMemo(
    () => ({
      displayName: runtime.user?.displayName ?? (isZh ? '访客' : 'Guest'),
      email: runtime.user?.email,
      department: runtime.user?.departmentName ?? runtime.user?.departmentId,
      avatarUrl: runtime.user?.avatarUrl,
    }),
    [isZh, runtime.user],
  );

  const brandMark = shell?.renderBrandLogo
    ? (shell.renderBrandLogo({ size: 22 }) as ReactNode)
    : undefined;

  const effectiveHeaderDivider =
    headerConfig?.divider !== undefined
      ? headerConfig.divider
      : headerDivider;

  const effectiveFullBleed =
    headerConfig?.fullBleed !== undefined
      ? headerConfig.fullBleed
      : fullBleed;

  const handleScreenShellNavigate = useCallback(
    (id: string) => {
      if (id.startsWith('fav:')) {
        const favId = id.slice(4);
        const found = favorites.find((item) => item.id === favId);
        if (found?.routeUrl) {
          navigate(found.routeUrl);
        } else if (found?.route) {
          navigate(found.route);
        }
        return;
      }
      navigate(id);
    },
    [favorites, navigate],
  );

  const shellActions = (
    <>
      {headerConfig?.actions ?? null}
      <Tooltip
        content={
          currentFavorited
            ? isZh
              ? '取消收藏'
              : 'Remove favorite'
            : isZh
              ? '收藏当前视图'
              : 'Favorite current view'
        }
        side="bottom"
      >
        <button
          type="button"
          className={styles.headerIconBtn}
          data-testid="header-favorite-btn"
          data-active={currentFavorited ? 'true' : undefined}
          aria-pressed={currentFavorited}
          aria-label={isZh ? '收藏当前视图' : 'Favorite current view'}
          onClick={() =>
            toggleFavorite({
              id: currentFavoriteId,
              kind: 'view',
              labelZh: currentNavItem?.label.zh ?? pageTitle,
              labelEn: currentNavItem?.label.en ?? pageTitle,
              route: routeId,
              routeUrl: `${normalizeShellPath(pathname)}${search}`,
            })
          }
        >
          <Star
            size={15}
            strokeWidth={1.75}
            fill={currentFavorited ? 'currentColor' : 'none'}
            aria-hidden="true"
          />
        </button>
      </Tooltip>
      {privacyMaskEnabled && runtime.togglePrivacyMask && (
        <Tooltip
          content={
            effectivePrivacyMask
              ? isZh
                ? '关闭隐私脱敏 (⌘⇧M)'
                : 'Disable privacy mask (⌘⇧M)'
              : isZh
                ? '开启隐私脱敏 (⌘⇧M)'
                : 'Enable privacy mask (⌘⇧M)'
          }
          side="bottom"
        >
          <button
            type="button"
            className={styles.headerIconBtn}
            data-active={effectivePrivacyMask ? 'true' : undefined}
            data-privacy-toggle=""
            aria-pressed={effectivePrivacyMask}
            aria-label={isZh ? '隐私脱敏' : 'Privacy mask'}
            onClick={runtime.togglePrivacyMask}
          >
            {effectivePrivacyMask ? (
              <EyeOff size={15} strokeWidth={1.75} aria-hidden="true" />
            ) : (
              <Eye size={15} strokeWidth={1.75} aria-hidden="true" />
            )}
          </button>
        </Tooltip>
      )}
    </>
  );

  const screenHeader: ScreenShellHeader = {
    title: headerConfig?.title ?? pageTitle,
    titleTestId: headerConfig?.titleTestId,
    onBack: headerConfig?.onBack,
    backLabel: headerConfig?.backLabel,
    breadcrumbs: headerConfig?.breadcrumbs,
    breadcrumbAriaLabel: headerConfig?.breadcrumbAriaLabel,
    meta: headerConfig?.meta,
    actions: shellActions,
    divider: effectiveHeaderDivider,
  };

  return (
    <div className={styles.shellRoot} data-domain-id={plugin.domainId}>
      <ScreenShell
        aria-label={plugin.brand.name}
        locale={locale}
        variant="inset"
        padding="none"
        scroll={!effectiveFullBleed}
        collapsed={collapsed}
        onCollapsedChange={setCollapsed}
        workspace={{
          name: plugin.brand.name,
          mark: brandMark,
        }}
        nav={navItems}
        sections={sections}
        activeId={routeId}
        onNavigate={handleScreenShellNavigate}
        search={false}
        header={screenHeader}
        sidebarFooter={
          <AppSidebarFooter
            brandName={plugin.brand.name}
            locale={locale}
            onLocaleChange={runtime.setLocale}
            user={userDisplay}
            privacyMask={effectivePrivacyMask}
            appearance={appearance}
            onAppearanceChange={setAppearance}
            onOpenSettings={openSettings}
            onOpenPermissions={permissionsEntryEnabled ? () => navigate('/permissions') : undefined}
            onLogout={runtime.logout}
            signingOut={runtime.signingOut}
            authEnabled={runtime.authEnabled}
            docsUrl={shell?.docsUrl}
            statusPageUrl={shell?.statusPageUrl}
            onOpenStatus={() => navigate('/status')}
            supportsMcpWrite={shell?.supportsMcpWrite ?? true}
          />
        }
        sidebarFooterCollapsed={
          <AppSidebarFooterCollapsed
            brandName={plugin.brand.name}
            locale={locale}
            onOpenSettings={openSettings}
            supportsMcpWrite={shell?.supportsMcpWrite ?? true}
          />
        }
      >
        <main
          className={styles.main}
          data-full-bleed={effectiveFullBleed ? 'true' : 'false'}
          data-content-layout={effectiveFullBleed ? 'full-bleed' : 'standard'}
        >
          {children}
        </main>
      </ScreenShell>

      <AppSettingsModal
        open={settingsOpen}
        onClose={closeSettings}
        section={settingsSection}
        onSectionChange={setSettingsSection}
        locale={locale}
        onLocaleChange={runtime.setLocale}
        user={userDisplay}
        privacyMask={effectivePrivacyMask}
        privacyMaskEnabled={privacyMaskEnabled}
        isAuthenticated={runtime.authPhase === 'authenticated'}
        apiBaseUrl={runtime.apiBaseUrl}
        fetchProtected={runtime.fetchProtected}
        fetchImpl={runtime.fetchImpl}
        onLogout={runtime.logout}
        appearance={appearance}
        onAppearanceChange={setAppearance}
        lightTheme={lightTheme}
        onLightThemeChange={setLightTheme}
        darkTheme={darkTheme}
        onDarkThemeChange={setDarkTheme}
        contrast={contrast}
        onContrastChange={setContrast}
        reduceMotion={reduceMotion}
        onReduceMotionChange={setReduceMotion}
        resolvedTimezone={resolvedTimezone}
        onTimezoneChange={setTimezonePreference}
      />
    </div>
  );
}

function DefaultSampleOverview() {
  const { plugin, runtime } = useAppShell();
  const locale = runtime.locale;

  return (
    <div className={styles.defaultOverview} data-testid="app-shell-default-overview">
      <div className={styles.summaryGrid}>
        {(plugin.sampleSummary ?? []).map((item) => (
          <div key={item.id} className={styles.statTile} data-tone={item.tone ?? 'neutral'}>
            <span className={styles.statLabel}>{item.label[locale]}</span>
            <span className={styles.statValue}>{item.value}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function AppShellRouterView() {
  const {
    plugin,
    runtime,
    shell,
    pathname,
    search,
    routeId,
    navigate,
    resolvedScheme,
    setTheme,
    reduceMotion,
    rememberedAccount,
    clearRememberedAccount,
    openSettings,
  } = useAppShell();

  const locale = runtime.locale;
  const isZh = locale === 'zh';
  const isAuthenticated = !runtime.authEnabled || runtime.authPhase === 'authenticated';
  const hasDeviceCode = routeId === 'device' && hasDeviceUserCodeInSearch(search);
  const shouldRedirectEmptyDevice = Boolean(
    isAuthenticated &&
      routeId === 'device' &&
      !hasDeviceCode &&
      shell?.redirectEmptyDeviceToSettings,
  );
  const shouldAutoRedirectEmptyDevice = Boolean(
    shouldRedirectEmptyDevice && !shell?.renderWorkspaceShell,
  );

  useEffect(() => {
    if (!shouldAutoRedirectEmptyDevice) {
      return;
    }
    navigate(plugin.navigation.defaultRoute, { replace: true });
    openSettings('account');
  }, [navigate, openSettings, plugin.navigation.defaultRoute, shouldAutoRedirectEmptyDevice]);

  useEffect(() => {
    if (isAuthenticated && routeId === 'login' && !shell?.renderProviders) {
      const target = resolveShellPostLoginPath(
        pathname,
        search,
        plugin.navigation.defaultRoute,
      );
      navigate(target, { replace: true });
    }
  }, [
    isAuthenticated,
    navigate,
    pathname,
    plugin.navigation.defaultRoute,
    routeId,
    search,
    shell?.renderProviders,
  ]);

  const toastLabel = isZh ? '工作台提示' : 'Workspace notifications';

  if (routeId === 'status') {
    const statusNode = shell?.renderStatusPage ? (
      (shell.renderStatusPage({ runtime }) as ReactNode)
    ) : (
      <AppStatusPage
        plugin={plugin}
        locale={locale}
        onToggleLocale={runtime.toggleLocale}
        resolvedScheme={resolvedScheme}
        onSetTheme={setTheme}
        isAuthenticated={isAuthenticated}
        onBack={() => navigate(isAuthenticated ? plugin.navigation.defaultRoute : '/login')}
        apiBaseUrl={runtime.apiBaseUrl}
        fetchProtected={runtime.fetchProtected}
        fetchImpl={runtime.fetchImpl}
        brandLogo={
          shell?.renderBrandLogo ? (shell.renderBrandLogo({ size: 24 }) as ReactNode) : undefined
        }
      />
    );
    return (
      <MotionConfig reducedMotion={reduceMotion ? 'always' : 'user'}>
        {statusNode}
        <ToastStack position="bottom-center" label={toastLabel} />
      </MotionConfig>
    );
  }

  if (
    (runtime.authEnabled && runtime.authPhase === 'checking') ||
    (isAuthenticated && routeId === 'login')
  ) {
    return (
      <MotionConfig reducedMotion={reduceMotion ? 'always' : 'user'}>
        <main role="status" aria-live="polite" className={styles.checkingScreen}>
          <Loader2
            size={16}
            strokeWidth={2}
            aria-hidden="true"
            className="app-shell-spinner"
          />
          <span>
            {runtime.authPhase === 'checking'
              ? isZh
                ? '正在验证登录状态...'
                : 'Verifying session...'
              : isZh
                ? '正在进入工作台...'
                : 'Redirecting to workbench...'}
          </span>
        </main>
        <ToastStack position="bottom-center" label={toastLabel} />
      </MotionConfig>
    );
  }

  if (runtime.authEnabled && !isAuthenticated) {
    const loginNode = shell?.renderLoginPage ? (
      (shell.renderLoginPage({ runtime }) as ReactNode)
    ) : (
      <AppLoginPage
        plugin={plugin}
        locale={locale}
        onToggleLocale={runtime.toggleLocale}
        resolvedScheme={resolvedScheme}
        onSetTheme={setTheme}
        authPhase={runtime.authPhase}
        providers={runtime.providers}
        loadingProviders={runtime.loadingProviders}
        providersError={runtime.providersError}
        notice={runtime.notice}
        postLoginPath={resolveShellPostLoginPath(pathname, search, '/')}
        apiBaseUrl={runtime.apiBaseUrl}
        fetchImpl={runtime.fetchImpl}
        onRetryProviders={runtime.retryProviders}
        onLoginWithProvider={runtime.loginWithProvider}
        allowGuestLogin={shell?.allowGuestLogin ?? false}
        onGuestLogin={runtime.loginAsGuest}
        rememberedAccount={rememberedAccount}
        onClearRememberedAccount={clearRememberedAccount}
        onOpenStatus={() => navigate('/status')}
        statusPageUrl={shell?.statusPageUrl}
        brandLogo={
          shell?.renderBrandLogo ? (shell.renderBrandLogo({ size: 32 }) as ReactNode) : undefined
        }
      />
    );
    return (
      <MotionConfig reducedMotion={reduceMotion ? 'always' : 'user'}>
        {loginNode}
        <ToastStack position="bottom-center" label={toastLabel} />
      </MotionConfig>
    );
  }

  if (routeId === 'device' && !shouldRedirectEmptyDevice) {
    const deviceNode = shell?.renderDeviceVerifyPage ? (
      (shell.renderDeviceVerifyPage({ runtime }) as ReactNode)
    ) : (
      <AppDeviceVerifyPage
        plugin={plugin}
        locale={locale}
        onToggleLocale={runtime.toggleLocale}
        resolvedScheme={resolvedScheme}
        onSetTheme={setTheme}
        user={runtime.user}
        apiBaseUrl={runtime.apiBaseUrl}
        fetchImpl={runtime.fetchImpl}
        onBackToWorkbench={() => navigate(plugin.navigation.defaultRoute)}
        onMissingUserCode={
          shell?.redirectEmptyDeviceToSettings
            ? () => {
                navigate(plugin.navigation.defaultRoute, { replace: true });
                openSettings('account');
              }
            : undefined
        }
        brandLogo={
          shell?.renderBrandLogo ? (shell.renderBrandLogo({ size: 24 }) as ReactNode) : undefined
        }
      />
    );
    return (
      <MotionConfig reducedMotion={reduceMotion ? 'always' : 'user'}>
        {deviceNode}
        <ToastStack position="bottom-center" label={toastLabel} />
      </MotionConfig>
    );
  }

  const routeCtx: DomainShellRouteRenderContext = {
    runtime,
    routeId,
    pathname,
    search,
    navigate: (target) => navigate(target),
  };

  const normalizedPath = normalizeShellPath(pathname);
  const matchedDescriptor =
    (shell?.routes ?? []).find(
      (entry) =>
        entry.id === routeId ||
        (entry.path !== undefined && normalizeShellPath(entry.path) === normalizedPath),
    ) ??
    (shell?.routes ?? []).find((entry) => {
      if (entry.path === undefined) return false;
      const normalizedEntryPath = normalizeShellPath(entry.path);
      return (
        normalizedEntryPath !== '/' && normalizedPath.startsWith(`${normalizedEntryPath}/`)
      );
    });

  const privacyMaskEnabled = shell?.features?.privacyMask === true;
  const permissionsRouteEnabled = shell?.features?.permissions !== false;

  const pageContent: ReactNode = shell?.renderRoute
    ? (shell.renderRoute(routeCtx) as ReactNode)
    : matchedDescriptor
      ? (matchedDescriptor.render(routeCtx) as ReactNode)
      : routeId === 'permissions' && permissionsRouteEnabled
        ? (
            <BuiltInPermissionsRouteView
              runtime={runtime}
              privacyMask={privacyMaskEnabled ? Boolean(runtime.privacyMask) : false}
            />
          )
        : <DefaultSampleOverview />;

  const isBuiltInPermissions =
    !shell?.renderRoute && !matchedDescriptor && routeId === 'permissions' && permissionsRouteEnabled;
  const routeFullBleed = Boolean(
    matchedDescriptor?.fullBleed ||
      matchedDescriptor?.layout === 'inbox' ||
      matchedDescriptor?.layout === 'table' ||
      matchedDescriptor?.layout === 'detail' ||
      isBuiltInPermissions,
  );
  const routeHeaderDivider =
    matchedDescriptor?.headerDivider !== undefined
      ? matchedDescriptor.headerDivider
      : matchedDescriptor?.layout === 'inbox'
        ? true
        : undefined;

  const workspaceNode = shell?.renderWorkspaceShell ? (
    (shell.renderWorkspaceShell({ runtime, children: pageContent }) as ReactNode)
  ) : (
    <DefaultAppShellFrame fullBleed={routeFullBleed} headerDivider={routeHeaderDivider}>
      {pageContent}
    </DefaultAppShellFrame>
  );

  return (
    <MotionConfig reducedMotion={reduceMotion ? 'always' : 'user'}>
      {workspaceNode}
      {shell?.renderOverlays ? (shell.renderOverlays({ runtime }) as ReactNode) : null}
      <ToastStack position="bottom-center" label={toastLabel} />
    </MotionConfig>
  );
}

export interface AppShellHostProps {
  readonly plugin: BiDomainPlugin;
  readonly runtime: BiShellRuntimeContext;
  readonly shell?: DomainShellConfig;
}

export function AppShellHost({ plugin, runtime, shell }: AppShellHostProps) {
  const effectiveShell = shell ?? plugin.shell;
  const routerNode = <AppShellRouterView />;
  const body = effectiveShell?.renderProviders
    ? (effectiveShell.renderProviders({ runtime, children: routerNode }) as ReactNode)
    : routerNode;

  return (
    <DomainPluginProvider plugin={plugin}>
      <ArcProvider>
        <AppShellProvider plugin={plugin} runtime={runtime} shell={effectiveShell}>
          <ToastStackProvider duration={5500} limit={3}>
            {body}
          </ToastStackProvider>
        </AppShellProvider>
      </ArcProvider>
    </DomainPluginProvider>
  );
}
