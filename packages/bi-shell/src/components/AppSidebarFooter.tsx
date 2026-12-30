import { Suspense, lazy, useEffect, useState, type MouseEvent } from 'react';
import {
  Activity,
  ArrowUpRight,
  BookOpen,
  Bot,
  Check,
  ChevronRight,
  ExternalLink,
  Globe,
  LogOut,
  Monitor,
  Moon,
  Settings,
  ShieldCheck,
  Sun,
  SunMoon,
} from 'lucide-react';
import type { Locale } from '@local-bi/contracts';
import { Kbd } from '@local-bi/ui-kit/arc/kbd/kbd.tsx';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@local-bi/ui-kit/arc/popover/popover.tsx';
import { ScrollArea } from '@local-bi/ui-kit/arc/scroll-area';
import { useOptionalScreenShell } from '@local-bi/ui-kit/arc/screen-shell/screen-shell.tsx';
import { Tooltip } from '@local-bi/ui-kit/arc/tooltip/tooltip.tsx';
import type { Appearance } from '@local-bi/ui-kit/theme/factory-themes';
import type { SettingsSectionId, SettingsUserDisplay } from './SettingsModal.tsx';
import styles from './AppSidebarFooter.module.css';

const LazyAgentAccessDialog = lazy(() =>
  import('./AgentAccessDialog.tsx').then((mod) => ({
    default: mod.AgentAccessDialog,
  })),
);

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export interface SanitizedDocsUrl {
  readonly href: string;
  readonly isSameOrigin: boolean;
}

/**
 * Validates a documentation link fail-closed:
 * - Allows same-origin relative paths starting with a single `/` (e.g. `"/docs"`, `"/docs/overview#metric"`),
 *   rejecting protocol-relative `//` and backslashes.
 * - Allows absolute `http://` or `https://` URLs without embedded credentials.
 * - Rejects `javascript:`, `data:`, `vbscript:`, `file:`, control characters, and bare relative paths.
 */
export function sanitizeDocsUrl(rawUrl: string | null | undefined): SanitizedDocsUrl | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || trimmed.includes('\\')) return null;

  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//')) {
      return null;
    }
    try {
      const parsed = new URL(trimmed, 'https://same-origin.invalid');
      if (
        parsed.origin !== 'https://same-origin.invalid' ||
        !parsed.pathname.startsWith('/') ||
        parsed.pathname.startsWith('//')
      ) {
        return null;
      }
      return {
        href: `${parsed.pathname}${parsed.search}${parsed.hash}`,
        isSameOrigin: true,
      };
    } catch {
      return null;
    }
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (!parsed.hostname || parsed.username || parsed.password) {
      return null;
    }
    return {
      href: parsed.toString(),
      isSameOrigin: false,
    };
  } catch {
    return null;
  }
}

export interface DocsMenuEntryProps {
  readonly locale: Locale;
  readonly docsUrl?: string | null;
  readonly onNavigate?: (url: string, event: MouseEvent<HTMLAnchorElement>) => void;
  readonly openSameOriginInNewTab?: boolean;
  readonly onAfterSelect?: () => void;
}

export function DocsMenuEntry({
  locale,
  docsUrl,
  onNavigate,
  openSameOriginInNewTab,
  onAfterSelect,
}: DocsMenuEntryProps) {
  const isZh = locale === 'zh';
  const resolved = sanitizeDocsUrl(docsUrl);
  if (!resolved) {
    return null;
  }

  const openInNewTab = resolved.isSameOrigin
    ? (openSameOriginInNewTab ?? !onNavigate)
    : true;

  return (
    <a
      className={styles.menuItem}
      href={resolved.href}
      target={openInNewTab ? '_blank' : undefined}
      rel={openInNewTab ? 'noopener noreferrer' : undefined}
      data-testid="sidebar-docs-link"
      data-docs-link-mode={resolved.isSameOrigin ? 'same-origin' : 'external'}
      onClick={(event) => {
        if (resolved.isSameOrigin && onNavigate && !openInNewTab) {
          const isModified =
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey ||
            (typeof event.button === 'number' && event.button !== 0);
          if (!isModified) {
            event.preventDefault();
            onAfterSelect?.();
            onNavigate(resolved.href, event);
            return;
          }
        }
        onAfterSelect?.();
      }}
    >
      <BookOpen size={15} strokeWidth={1.75} className={styles.menuItemIcon} aria-hidden="true" />
      <span className={styles.menuItemLabel}>{isZh ? '文档' : 'Docs'}</span>
      {openInNewTab ? (
        <ArrowUpRight size={14} strokeWidth={1.75} className={styles.menuChevron} aria-hidden="true" />
      ) : null}
    </a>
  );
}

/**
 * Validates an external standalone StatusPage URL fail-closed:
 * accepts only absolute http:// or https:// URLs without embedded credentials.
 */
export function sanitizeExternalStatusPageUrl(rawUrl: string | null | undefined): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (!parsed.hostname || parsed.username || parsed.password) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function resolveConfiguredStatusPageUrl(
  explicitUrl?: string | null,
  envRecord?: Readonly<Record<string, unknown>>,
): string | null {
  if (explicitUrl !== undefined) {
    return sanitizeExternalStatusPageUrl(explicitUrl);
  }
  const sourceEnv =
    envRecord ??
    (typeof import.meta !== 'undefined'
      ? (import.meta as { env?: Record<string, unknown> }).env
      : undefined);
  const rawEnvUrl = typeof sourceEnv?.VITE_STATUS_PAGE_URL === 'string'
    ? sourceEnv.VITE_STATUS_PAGE_URL
    : undefined;
  return sanitizeExternalStatusPageUrl(rawEnvUrl);
}

export interface StatusPageMenuEntryProps {
  readonly locale: Locale;
  readonly statusPageUrl?: string | null;
  readonly envRecord?: Readonly<Record<string, unknown>>;
  readonly onOpenStatus?: () => void;
  readonly onAfterSelect?: () => void;
}

export function StatusPageMenuEntry({
  locale,
  statusPageUrl,
  envRecord,
  onOpenStatus,
  onAfterSelect,
}: StatusPageMenuEntryProps) {
  const isZh = locale === 'zh';
  const externalStatusUrl = resolveConfiguredStatusPageUrl(statusPageUrl, envRecord);

  if (externalStatusUrl) {
    return (
      <a
        className={styles.menuItem}
        href={externalStatusUrl}
        target="_blank"
        rel="noopener noreferrer"
        data-testid="sidebar-status-page-link"
        data-status-link-mode="external"
        onClick={() => onAfterSelect?.()}
      >
        <Activity size={15} strokeWidth={1.75} className={styles.menuItemIcon} aria-hidden="true" />
        <span className={styles.menuItemLabel}>{isZh ? '服务状态' : 'Service Status'}</span>
        <ArrowUpRight size={14} strokeWidth={1.75} className={styles.menuChevron} aria-hidden="true" />
      </a>
    );
  }

  if (onOpenStatus) {
    return (
      <button
        type="button"
        className={styles.menuItem}
        data-testid="sidebar-status-page-link"
        data-status-link-mode="in-app"
        onClick={() => {
          onAfterSelect?.();
          onOpenStatus();
        }}
      >
        <Activity size={15} strokeWidth={1.75} className={styles.menuItemIcon} aria-hidden="true" />
        <span className={styles.menuItemLabel}>{isZh ? '服务状态' : 'Service Status'}</span>
      </button>
    );
  }

  return null;
}

function getInitials(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return '?';
  const parts = trimmed.split(/\s+/);
  if (parts.length >= 2) {
    return `${parts[0]![0] ?? ''}${parts[1]![0] ?? ''}`.toUpperCase();
  }
  return trimmed.slice(0, 2).toUpperCase();
}

export interface AppSidebarFooterCollapsedProps {
  readonly brandName: string;
  readonly locale: Locale;
  readonly onOpenSettings: (section?: SettingsSectionId) => void;
  readonly onOpenPermissions?: () => void;
  readonly permissionsActive?: boolean;
  readonly supportsMcpWrite?: boolean;
  /** Enable AI/Agent access entry & dialog. Set false for zero-residue no-AI applications. Default true. */
  readonly aiEnabled?: boolean;
}

export function AppSidebarFooterCollapsed({
  brandName,
  locale,
  onOpenSettings,
  onOpenPermissions,
  permissionsActive = false,
  supportsMcpWrite = true,
  aiEnabled = true,
}: AppSidebarFooterCollapsedProps) {
  const [agentOpen, setAgentOpen] = useState(false);
  const [hasOpenedAgentDialog, setHasOpenedAgentDialog] = useState(false);
  const isZh = locale === 'zh';
  const settingsLabel = isZh ? '设置 (⌘,)' : 'Settings (⌘,)';
  const permissionsLabel = isZh ? '权限管理' : 'Permissions';
  const agentLabel = isZh
    ? `接入我的 AI Agent · ${brandName}`
    : `Connect My AI Agent · ${brandName}`;

  return (
    <div className={styles.collapsedWrap}>
      {aiEnabled ? (
        <button
          type="button"
          className={styles.agentCollapsedBtn}
          onClick={() => {
            setHasOpenedAgentDialog(true);
            setAgentOpen(true);
          }}
          aria-label={agentLabel}
          title={agentLabel}
          data-agent-access-banner=""
        >
          <Bot size={16} strokeWidth={1.85} aria-hidden="true" />
        </button>
      ) : null}
      {onOpenPermissions ? (
        <Tooltip content={permissionsLabel} side="right">
          <button
            type="button"
            className={styles.permissionsCollapsedBtn}
            onClick={onOpenPermissions}
            aria-label={permissionsLabel}
            data-testid="sidebar-permissions-nav-collapsed"
            data-active={permissionsActive ? 'true' : undefined}
            aria-current={permissionsActive ? 'page' : undefined}
          >
            <ShieldCheck size={16} strokeWidth={1.75} aria-hidden="true" />
          </button>
        </Tooltip>
      ) : null}
      <button
        type="button"
        className={styles.gearBtn}
        onClick={() => onOpenSettings('account')}
        aria-label={settingsLabel}
        title={settingsLabel}
        data-settings-open=""
      >
        <Settings size={16} strokeWidth={1.75} aria-hidden="true" />
      </button>
      {aiEnabled && (agentOpen || hasOpenedAgentDialog) ? (
        <Suspense fallback={null}>
          <LazyAgentAccessDialog
            open={agentOpen}
            onOpenChange={setAgentOpen}
            locale={locale}
            brandName={brandName}
            supportsWriteScope={supportsMcpWrite}
          />
        </Suspense>
      ) : null}
    </div>
  );
}

export interface AppSidebarFooterProps {
  readonly brandName: string;
  readonly locale: Locale;
  readonly onLocaleChange: (next: Locale) => void;
  readonly user: SettingsUserDisplay;
  readonly privacyMask?: boolean;
  readonly appearance: Appearance;
  readonly onAppearanceChange: (next: Appearance) => void;
  readonly onOpenSettings: (section?: SettingsSectionId) => void;
  readonly onOpenPermissions?: () => void;
  readonly permissionsActive?: boolean;
  readonly onLogout?: () => void | Promise<void>;
  readonly signingOut?: boolean;
  readonly authEnabled?: boolean;
  readonly docsUrl?: string | null;
  readonly onNavigateDocs?: (url: string, event: MouseEvent<HTMLAnchorElement>) => void;
  readonly docsOpenInNewTab?: boolean;
  readonly statusPageUrl?: string | null;
  readonly onOpenStatus?: () => void;
  readonly supportsMcpWrite?: boolean;
  /** Enable AI/Agent access entry & dialog. Set false for zero-residue no-AI applications. Default true. */
  readonly aiEnabled?: boolean;
}

export function AppSidebarFooter({
  brandName,
  locale,
  onLocaleChange,
  user,
  privacyMask = false,
  appearance,
  onAppearanceChange,
  onOpenSettings,
  onOpenPermissions,
  permissionsActive = false,
  onLogout,
  signingOut = false,
  authEnabled = true,
  docsUrl,
  onNavigateDocs,
  docsOpenInNewTab,
  statusPageUrl,
  onOpenStatus,
  supportsMcpWrite = true,
  aiEnabled = true,
}: AppSidebarFooterProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [langMenuOpen, setLangMenuOpen] = useState(false);
  const [agentOpen, setAgentOpen] = useState(false);
  const [hasOpenedAgentDialog, setHasOpenedAgentDialog] = useState(false);
  const [avatarError, setAvatarError] = useState(false);
  const screenShell = useOptionalScreenShell();

  useEffect(() => {
    setAvatarError(false);
  }, [user.avatarUrl]);

  const isZh = locale === 'zh';
  const initials = privacyMask ? '•' : (user.initials ?? getInitials(user.displayName));
  const showAvatarImg = !privacyMask && Boolean(user.avatarUrl) && !avatarError;
  const settingsAria = isZh ? '设置 (⌘,)' : 'Settings (⌘,)';

  const appearanceOptions: Array<{
    id: Appearance;
    label: string;
    icon: typeof Sun;
  }> = [
    { id: 'light', label: isZh ? '浅色' : 'Light', icon: Sun },
    { id: 'dark', label: isZh ? '深色' : 'Dark', icon: Moon },
    { id: 'system', label: isZh ? '跟随系统' : 'System', icon: Monitor },
  ];

  const bannerTitle = isZh ? '接入我的 AI Agent' : 'Connect My AI Agent';
  const bannerSubtitle = isZh
    ? '在你的 AI 助手中直接提问查数、核对指标口径并生成分析结论。'
    : 'Ask questions, verify metrics, and get instant insights right inside your AI assistant.';
  const bannerCta = isZh ? '立即接入' : 'Connect Now';
  const resolvedDocsUrl = sanitizeDocsUrl(docsUrl);
  const externalStatusUrl = resolveConfiguredStatusPageUrl(statusPageUrl);
  const showStatusEntry = Boolean(externalStatusUrl || onOpenStatus);
  const showDocsEntry = Boolean(resolvedDocsUrl);

  return (
    <div className={styles.footerStack}>
      {aiEnabled ? (
        <button
          type="button"
          className={styles.agentBanner}
          onClick={() => {
            setHasOpenedAgentDialog(true);
            setAgentOpen(true);
          }}
          aria-label={`${bannerTitle} · ${bannerSubtitle}`}
          data-agent-access-banner=""
        >
          <svg
            className={styles.agentBannerWatermark}
            viewBox="0 0 140 140"
            fill="none"
            aria-hidden="true"
          >
            <path
              d="M36 96V56c0-18 14-32 32-32s32 14 32 32v34c0 12 10 22 22 22h10"
              stroke="currentColor"
              strokeWidth="12"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              d="M12 110V56C12 25 37 0 68 0s56 25 56 56v30"
              stroke="currentColor"
              strokeWidth="12"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              d="M60 88V58c0-6 4-10 10-10s10 4 10 10v32c0 24 20 44 44 44"
              stroke="currentColor"
              strokeWidth="12"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          <span className={styles.agentBannerContent}>
            <span className={styles.agentBannerTitle}>{bannerTitle}</span>
            <span className={styles.agentBannerSubtitle}>{bannerSubtitle}</span>
            <span className={styles.agentBannerCta} data-agent-banner-cta="">
              <span>{bannerCta}</span>
              <ExternalLink size={14} strokeWidth={1.85} className={styles.agentBannerCtaIcon} aria-hidden="true" />
            </span>
          </span>
        </button>
      ) : null}

      {onOpenPermissions ? (
        <div className={styles.permissionsWrap} data-testid="sidebar-permissions-slot">
          <button
            type="button"
            className={styles.permissionsNavBtn}
            data-testid="sidebar-permissions-nav"
            data-active={permissionsActive ? 'true' : undefined}
            aria-current={permissionsActive ? 'page' : undefined}
            onClick={() => {
              if (screenShell?.compact) {
                screenShell.closeSidebar();
              }
              onOpenPermissions();
            }}
          >
            <ShieldCheck
              size={15}
              strokeWidth={1.75}
              className={styles.permissionsNavIcon}
              aria-hidden="true"
            />
            <span className={styles.permissionsNavLabel}>
              {isZh ? '权限管理' : 'Permissions'}
            </span>
          </button>
        </div>
      ) : null}

      <div className={styles.footerRow}>
        <Popover
          open={menuOpen}
          onOpenChange={(next) => {
            setMenuOpen(next);
            if (!next) setLangMenuOpen(false);
          }}
        >
          <PopoverTrigger asChild>
            <button
              type="button"
              className={styles.userTrigger}
              aria-label={user.email ? `${user.displayName} · ${user.email}` : user.displayName}
              data-user-menu=""
            >
              <span className={styles.avatarMark} aria-hidden="true">
                {showAvatarImg ? (
                  <img
                    src={user.avatarUrl}
                    alt=""
                    className={styles.avatarImg}
                    referrerPolicy="no-referrer"
                    onError={() => setAvatarError(true)}
                  />
                ) : (
                  initials
                )}
              </span>
              <span className={styles.userName}>{user.displayName}</span>
            </button>
          </PopoverTrigger>

          <PopoverContent
            side="top"
            align="start"
            sideOffset={8}
            className={styles.menuPopover}
          >
            <ScrollArea
              axis="vertical"
              overscroll="contain"
              className={styles.menuScroll}
              viewportClassName={styles.menuScrollViewport}
            >
              <button
                type="button"
                className={styles.menuHeaderBtn}
                onClick={() => {
                  setMenuOpen(false);
                  onOpenSettings('account');
                }}
              >
                <span className={`${styles.avatarMark} ${styles.avatarMarkLg}`} aria-hidden="true">
                  {showAvatarImg ? (
                    <img
                      src={user.avatarUrl}
                      alt=""
                      className={styles.avatarImg}
                      referrerPolicy="no-referrer"
                      onError={() => setAvatarError(true)}
                    />
                  ) : (
                    initials
                  )}
                </span>
                <span className={styles.menuHeaderText}>
                  <span className={styles.menuHeaderName}>{user.displayName}</span>
                  {user.email && <span className={styles.menuHeaderDetail}>{user.email}</span>}
                </span>
              </button>

              <div className={styles.separator} role="separator" />

              <button
                type="button"
                className={styles.menuItem}
                onClick={() => {
                  setMenuOpen(false);
                  onOpenSettings('account');
                }}
              >
                <Settings size={15} strokeWidth={1.75} className={styles.menuItemIcon} aria-hidden="true" />
                <span className={styles.menuItemLabel}>{isZh ? '设置' : 'Settings'}</span>
                <Kbd size="sm" keys="mod+," className={styles.menuKbd} />
              </button>

              <div className={styles.separator} role="separator" />

              <div className={styles.appearanceRow}>
                <span className={styles.appearanceLeft}>
                  <SunMoon size={15} strokeWidth={1.75} className={styles.menuItemIcon} aria-hidden="true" />
                  <span>{isZh ? '外观' : 'Appearance'}</span>
                </span>
                <div
                  className={styles.iconSwitcher}
                  role="radiogroup"
                  aria-label={isZh ? '外观' : 'Appearance'}
                >
                  {appearanceOptions.map((opt) => {
                    const Icon = opt.icon;
                    const active = appearance === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        aria-label={opt.label}
                        title={opt.label}
                        className={styles.iconSwitchBtn}
                        data-active={active ? 'true' : undefined}
                        onClick={() => onAppearanceChange(opt.id)}
                      >
                        <Icon size={14} strokeWidth={1.75} aria-hidden="true" />
                      </button>
                    );
                  })}
                </div>
              </div>

              <Popover open={langMenuOpen} onOpenChange={setLangMenuOpen}>
                <PopoverTrigger asChild>
                  <button type="button" className={styles.menuItem}>
                    <Globe size={15} strokeWidth={1.75} className={styles.menuItemIcon} aria-hidden="true" />
                    <span className={styles.menuItemLabel}>{isZh ? '语言' : 'Language'}</span>
                    <span className={styles.menuItemHint}>{isZh ? '中文' : 'EN'}</span>
                    <ChevronRight size={14} strokeWidth={1.75} className={styles.menuChevron} aria-hidden="true" />
                  </button>
                </PopoverTrigger>
                <PopoverContent
                  side="right"
                  align="start"
                  sideOffset={6}
                  className={styles.subMenuPopover}
                >
                  <div className={styles.subMenuList} role="menu" aria-label={isZh ? '语言' : 'Language'}>
                    {(
                      [
                        { value: 'zh', label: '简体中文' },
                        { value: 'en', label: 'English' },
                      ] as const
                    ).map((item) => {
                      const active = locale === item.value;
                      return (
                        <button
                          key={item.value}
                          type="button"
                          role="menuitemradio"
                          aria-checked={active}
                          className={styles.menuItem}
                          onClick={() => {
                            onLocaleChange(item.value);
                            setLangMenuOpen(false);
                          }}
                        >
                          <span className={styles.menuItemLabel}>{item.label}</span>
                          {active && (
                            <Check size={14} strokeWidth={2} className={styles.subMenuCheck} aria-hidden="true" />
                          )}
                        </button>
                      );
                    })}
                  </div>
                </PopoverContent>
              </Popover>

              {(showDocsEntry || showStatusEntry) && (
                <>
                  <div className={styles.separator} role="separator" />
                  <DocsMenuEntry
                    locale={locale}
                    docsUrl={docsUrl}
                    onNavigate={onNavigateDocs}
                    openSameOriginInNewTab={docsOpenInNewTab}
                    onAfterSelect={() => {
                      setMenuOpen(false);
                      if (screenShell?.compact) {
                        screenShell.closeSidebar();
                      }
                    }}
                  />
                  <StatusPageMenuEntry
                    locale={locale}
                    statusPageUrl={statusPageUrl}
                    onOpenStatus={onOpenStatus}
                    onAfterSelect={() => {
                      setMenuOpen(false);
                      if (screenShell?.compact) {
                        screenShell.closeSidebar();
                      }
                    }}
                  />
                </>
              )}

              {authEnabled && onLogout && (
                <>
                  <div className={styles.separator} role="separator" />
                  <button
                    type="button"
                    className={`${styles.menuItem} ${styles.signOutItem}`}
                    disabled={signingOut}
                    onClick={() => {
                      if (signingOut) return;
                      setMenuOpen(false);
                      void onLogout();
                    }}
                  >
                    <LogOut size={15} strokeWidth={1.75} className={styles.signOutIcon} aria-hidden="true" />
                    <span className={styles.menuItemLabel}>
                      {signingOut ? (isZh ? '正在退出…' : 'Signing out…') : isZh ? '退出登录' : 'Sign out'}
                    </span>
                  </button>
                </>
              )}
            </ScrollArea>
          </PopoverContent>
        </Popover>

        <button
          type="button"
          className={styles.gearBtn}
          onClick={() => onOpenSettings('account')}
          aria-label={settingsAria}
          title={settingsAria}
          data-settings-open=""
        >
          <Settings size={15} strokeWidth={1.75} aria-hidden="true" />
        </button>
      </div>

      {aiEnabled && (agentOpen || hasOpenedAgentDialog) ? (
        <Suspense fallback={null}>
          <LazyAgentAccessDialog
            open={agentOpen}
            onOpenChange={setAgentOpen}
            locale={locale}
            brandName={brandName}
            supportsWriteScope={supportsMcpWrite}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
