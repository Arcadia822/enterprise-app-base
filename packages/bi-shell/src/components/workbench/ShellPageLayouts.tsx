import { useMemo, type ReactNode } from 'react';
import {
  DataViewLayoutBlock as UiKitDataViewLayoutBlock,
  EntityDetailPageLayout as UiKitEntityDetailPageLayout,
  InboxListItem,
  InboxPageLayout as UiKitInboxPageLayout,
  type DataViewLayoutBlockProps as UiKitDataViewLayoutBlockProps,
  type EntityDetailPageLayoutProps,
  type InboxPageLayoutProps as UiKitInboxPageLayoutProps,
} from '@local-bi/ui-kit/arc/page-layouts';
import {
  useAppShellHeader,
  useOptionalAppShell,
  type AppShellBreadcrumbItem,
  type AppShellHeaderConfig,
} from '../../AppShellContext.tsx';

export interface ShellInboxPageLayoutProps extends UiKitInboxPageLayoutProps {
  /**
   * Whether the enclosing AppShell main header displays a bottom hairline divider above this Inbox layout.
   * Defaults to true (matching split-pane / inbox chrome standard).
   */
  readonly headerDivider?: boolean;
}

/**
 * Shell-connected InboxPageLayout: automatically enables the AppShell main header bottom divider
 * for split-pane inbox screens unless `headerDivider={false}` is passed.
 */
export function InboxPageLayout({
  headerDivider = true,
  ...rest
}: ShellInboxPageLayoutProps) {
  const headerConfig = useMemo<AppShellHeaderConfig>(
    () => ({ divider: headerDivider, fullBleed: true, priority: 0 }),
    [headerDivider],
  );
  useAppShellHeader(headerConfig);

  return <UiKitInboxPageLayout {...rest} />;
}

/**
 * Shell-connected EntityDetailPageLayout: hoists `breadcrumbs`, `onBack`, `backLabel`,
 * `breadcrumbAriaLabel`, and `actions` directly into AppShell's native single-line ScreenShell header,
 * eliminating duplicate two-line headers, and promotes AppShell content to full-bleed so detail
 * columns align cleanly at `--shell-pad-x` with full-height rail dividers and internal scrolling.
 * Falls back to UiKitEntityDetailPageLayout's single-line standalone bar outside DefaultAppShellFrame.
 */
export function EntityDetailPageLayout({
  breadcrumbs,
  onBack,
  backLabel,
  breadcrumbAriaLabel,
  actions,
  title,
  propertiesHeading,
  propertiesAriaLabel,
  headerHoisted: explicitHeaderHoisted,
  ...rest
}: EntityDetailPageLayoutProps) {
  const appShell = useOptionalAppShell();
  const isZh = (appShell?.runtime.locale ?? 'zh') === 'zh';
  const headerHoisted =
    explicitHeaderHoisted ?? Boolean(appShell && !appShell.shell?.renderWorkspaceShell);

  const resolvedBackLabel = backLabel ?? (isZh ? '返回' : 'Back');
  const resolvedBreadcrumbAriaLabel =
    breadcrumbAriaLabel ?? (isZh ? '面包屑导航' : 'Breadcrumb');
  const resolvedPropertiesAriaLabel =
    propertiesAriaLabel ??
    (typeof propertiesHeading === 'string'
      ? propertiesHeading
      : isZh
        ? '属性'
        : 'Properties');

  const headerConfig = useMemo<AppShellHeaderConfig | null>(() => {
    if (!headerHoisted) {
      return null;
    }
    const hasCrumbs = Boolean(breadcrumbs && breadcrumbs.length > 0);
    if (!hasCrumbs && !onBack && !actions) {
      return { fullBleed: true, priority: 10 };
    }
    let parentCrumbs: AppShellHeaderConfig['breadcrumbs'] =
      breadcrumbs && breadcrumbs.length > 1 ? breadcrumbs.slice(0, -1) : undefined;
    let headerTitle: AppShellHeaderConfig['title'];
    let headerTitleTestId: string | undefined;

    if (breadcrumbs && breadcrumbs.length > 1) {
      const currentCrumb = breadcrumbs[breadcrumbs.length - 1]!;
      headerTitle = currentCrumb.label;
      headerTitleTestId = currentCrumb.testId;
    } else if (breadcrumbs && breadcrumbs.length === 1) {
      const onlyCrumb = breadcrumbs[0]!;
      if (onlyCrumb.onSelect) {
        parentCrumbs = breadcrumbs;
        headerTitle = title;
      } else {
        headerTitle = onlyCrumb.label;
        headerTitleTestId = onlyCrumb.testId;
      }
    }

    const derivedOnBack =
      onBack ??
      (parentCrumbs
        ? [...parentCrumbs].reverse().find((crumb) => Boolean(crumb.onSelect))?.onSelect
        : undefined);

    return {
      title: headerTitle,
      titleTestId: headerTitleTestId,
      breadcrumbs: parentCrumbs,
      breadcrumbAriaLabel: resolvedBreadcrumbAriaLabel,
      onBack: derivedOnBack,
      backLabel: resolvedBackLabel,
      actions,
      fullBleed: true,
      priority: 10,
    };
  }, [
    actions,
    breadcrumbs,
    headerHoisted,
    onBack,
    resolvedBackLabel,
    resolvedBreadcrumbAriaLabel,
    title,
  ]);

  useAppShellHeader(headerConfig);

  return (
    <UiKitEntityDetailPageLayout
      title={title}
      breadcrumbs={breadcrumbs}
      onBack={onBack}
      backLabel={resolvedBackLabel}
      breadcrumbAriaLabel={resolvedBreadcrumbAriaLabel}
      actions={actions}
      propertiesHeading={propertiesHeading}
      propertiesAriaLabel={resolvedPropertiesAriaLabel}
      headerHoisted={headerHoisted}
      {...rest}
    />
  );
}

export interface ShellDataViewLayoutBlockProps extends UiKitDataViewLayoutBlockProps {
  /**
   * Optional secondary generic chrome actions (`title_chrome_generic`) hoisted into AppShell's
   * single-line header (inline on desktop, overflow `...` on mobile).
   */
  readonly headerSecondaryActions?: ReactNode;
  /** Optional parent breadcrumbs hoisted into AppShell's single-line header. */
  readonly headerBreadcrumbs?: readonly AppShellBreadcrumbItem[];
  /** Optional back handler hoisted into AppShell's single-line header. */
  readonly onHeaderBack?: () => void;
  /** Optional accessible label for the hoisted back button. */
  readonly headerBackLabel?: string;
  /**
   * Controls whether the enclosing AppShell main header displays a bottom hairline divider.
   * When omitted, preserves the route/AppShell default.
   */
  readonly shellHeaderDivider?: boolean;
  /**
   * Controls whether AppShell promotes the main content container to full-bleed (`padding: 0, height: 100%`).
   * Defaults to `true` so DataViewLayoutBlock owns the exact horizontal padding (`--data-view-pad-x`)
   * with zero ad-hoc outer page margins.
   */
  readonly shellFullBleed?: boolean;
}

/**
 * Shell-connected DataViewLayoutBlock:
 * - Automatically promotes enclosing AppShell content to `fullBleed: true` so every data-table
 *   and analytical tool surface shares identical horizontal rhythm (`--data-view-pad-x`) with zero
 *   ad-hoc outer page padding.
 * - Hoists single-line header chrome (`title`, `subtitle`/`badge` as `meta`, generic `headerActions`,
 *   `headerSecondaryActions`, `headerBreadcrumbs`, `onHeaderBack`) into AppShell's native header
 *   following Stage 5A `HEADER_SLOT_DISCIPLINE` (`title_chrome_generic` vs `custom_header_business`),
 *   preventing duplicate two-line headers.
 */
export function DataViewLayoutBlock({
  title,
  subtitle,
  badge,
  headerActions,
  headerSecondaryActions,
  headerBreadcrumbs,
  onHeaderBack,
  headerBackLabel,
  headerHoisted: explicitHeaderHoisted,
  shellHeaderDivider,
  shellFullBleed = true,
  ...rest
}: ShellDataViewLayoutBlockProps) {
  const appShell = useOptionalAppShell();
  const headerHoisted =
    explicitHeaderHoisted ?? Boolean(appShell && !appShell.shell?.renderWorkspaceShell);

  const hoistedMeta = useMemo<ReactNode>(() => {
    if (!badge && !subtitle) return undefined;
    if (badge && subtitle) {
      return (
        <>
          {badge}
          <span>{subtitle}</span>
        </>
      );
    }
    return badge ?? subtitle;
  }, [badge, subtitle]);

  const headerConfig = useMemo<AppShellHeaderConfig | null>(() => {
    if (!headerHoisted) {
      return null;
    }
    const hasHoistedChrome = Boolean(
      title !== undefined ||
        hoistedMeta !== undefined ||
        headerActions !== undefined ||
        headerSecondaryActions !== undefined ||
        (headerBreadcrumbs && headerBreadcrumbs.length > 0) ||
        onHeaderBack !== undefined,
    );
    return {
      ...(title !== undefined ? { title } : null),
      ...(hoistedMeta !== undefined ? { meta: hoistedMeta } : null),
      ...(headerActions !== undefined ? { actions: headerActions } : null),
      ...(headerSecondaryActions !== undefined
        ? { secondaryActions: headerSecondaryActions }
        : null),
      ...(headerBreadcrumbs && headerBreadcrumbs.length > 0
        ? { breadcrumbs: headerBreadcrumbs }
        : null),
      ...(onHeaderBack !== undefined ? { onBack: onHeaderBack } : null),
      ...(headerBackLabel !== undefined ? { backLabel: headerBackLabel } : null),
      ...(shellHeaderDivider !== undefined ? { divider: shellHeaderDivider } : null),
      fullBleed: shellFullBleed,
      priority: hasHoistedChrome ? 10 : 0,
    };
  }, [
    headerActions,
    headerBackLabel,
    headerBreadcrumbs,
    headerHoisted,
    headerSecondaryActions,
    hoistedMeta,
    onHeaderBack,
    shellFullBleed,
    shellHeaderDivider,
    title,
  ]);

  useAppShellHeader(headerConfig);

  return (
    <UiKitDataViewLayoutBlock
      title={title}
      subtitle={subtitle}
      badge={badge}
      headerActions={headerActions}
      headerHoisted={headerHoisted}
      {...rest}
    />
  );
}

export { InboxListItem };
