import { useMemo } from 'react';
import {
  EntityDetailPageLayout as UiKitEntityDetailPageLayout,
  InboxListItem,
  InboxPageLayout as UiKitInboxPageLayout,
  type EntityDetailPageLayoutProps,
  type InboxPageLayoutProps as UiKitInboxPageLayoutProps,
} from '@local-bi/ui-kit/arc/page-layouts';
import {
  useAppShellHeader,
  useOptionalAppShell,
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
    () => ({ divider: headerDivider, fullBleed: true }),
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
  headerHoisted: explicitHeaderHoisted,
  ...rest
}: EntityDetailPageLayoutProps) {
  const appShell = useOptionalAppShell();
  const headerHoisted =
    explicitHeaderHoisted ?? Boolean(appShell && !appShell.shell?.renderWorkspaceShell);

  const headerConfig = useMemo<AppShellHeaderConfig | null>(() => {
    if (!headerHoisted) {
      return null;
    }
    const hasCrumbs = Boolean(breadcrumbs && breadcrumbs.length > 0);
    if (!hasCrumbs && !onBack && !actions) {
      return { fullBleed: true };
    }
    const parentCrumbs =
      breadcrumbs && breadcrumbs.length > 1 ? breadcrumbs.slice(0, -1) : undefined;
    const currentCrumb =
      breadcrumbs && breadcrumbs.length > 0
        ? breadcrumbs[breadcrumbs.length - 1]
        : undefined;
    return {
      title: currentCrumb?.label ?? title,
      titleTestId: currentCrumb?.testId,
      breadcrumbs: parentCrumbs,
      breadcrumbAriaLabel,
      onBack,
      backLabel,
      actions,
      fullBleed: true,
    };
  }, [actions, backLabel, breadcrumbAriaLabel, breadcrumbs, headerHoisted, onBack, title]);

  useAppShellHeader(headerConfig);

  return (
    <UiKitEntityDetailPageLayout
      title={title}
      breadcrumbs={breadcrumbs}
      onBack={onBack}
      backLabel={backLabel}
      breadcrumbAriaLabel={breadcrumbAriaLabel}
      actions={actions}
      headerHoisted={headerHoisted}
      {...rest}
    />
  );
}

export { InboxListItem };
