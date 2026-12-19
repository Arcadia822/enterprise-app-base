"use client";

import type { ReactNode } from "react";
import styles from "./entity-detail-page-layout.module.css";

export interface EntityBreadcrumbItem {
  readonly id: string;
  readonly label: ReactNode;
  readonly onSelect?: () => void;
  readonly testId?: string;
}

export interface EntityPropertyItem {
  readonly key: string;
  readonly label: ReactNode;
  readonly value: ReactNode;
  readonly testId?: string;
}

export interface EntityDetailPageLayoutProps {
  /**
   * Breadcrumb trail hoisted into the AppShell single-line header when rendered via @local-bi/app-shell/layouts.
   * EntityDetailPageLayout itself never renders a duplicate second header bar inside the page body.
   */
  readonly breadcrumbs?: readonly EntityBreadcrumbItem[];
  /** Optional back handler hoisted into the AppShell single-line header. */
  readonly onBack?: () => void;
  readonly backLabel?: string;
  readonly breadcrumbAriaLabel?: string;
  /** Single-line entity title displayed at the top of the left main column. */
  readonly title: ReactNode;
  /** Optional inline badges rendered next to the single-line entity title. */
  readonly badges?: ReactNode;
  /** Optional right-aligned actions hoisted into the AppShell single-line header (or rendered inline if inlineActions is set). */
  readonly actions?: ReactNode;
  /** Optional secondary actions kept inline next to the entity title inside the left main column. */
  readonly inlineActions?: ReactNode;
  /** Optional status/error banners displayed cleanly at the top of the detail body. */
  readonly banners?: ReactNode;
  /** Primary left column content. */
  readonly children: ReactNode;
  /** Optional heading for the right properties rail. */
  readonly propertiesHeading?: ReactNode;
  readonly propertiesAriaLabel?: string;
  /** Declarative key-value property rows rendered in the right rail. */
  readonly properties?: readonly EntityPropertyItem[];
  /** Optional additional or custom content rendered in the right rail. */
  readonly propertiesRailExtra?: ReactNode;
  readonly className?: string;
  readonly testId?: string;
}

export function EntityDetailPageLayout({
  title,
  badges,
  inlineActions,
  banners,
  children,
  propertiesHeading,
  propertiesAriaLabel,
  properties,
  propertiesRailExtra,
  className,
  testId,
}: EntityDetailPageLayoutProps) {
  return (
    <div
      className={[styles.root, className].filter(Boolean).join(" ")}
      data-layout="entity-detail"
      data-testid={testId}
    >
      {banners ? <div className={styles.banners}>{banners}</div> : null}

      <div className={styles.body}>
        <div className={styles.mainColumn} data-testid="entity-detail-main">
          <div className={styles.entityHeader}>
            <div className={styles.entityTitleGroup}>
              <h2 className={styles.entityTitle}>{title}</h2>
              {badges}
            </div>
            {inlineActions ? <div className={styles.inlineActions}>{inlineActions}</div> : null}
          </div>
          {children}
        </div>

        <aside
          className={styles.propertiesRail}
          data-testid="entity-detail-properties-rail"
          aria-label={
            propertiesAriaLabel ??
            (typeof propertiesHeading === "string" ? propertiesHeading : "Properties")
          }
        >
          {propertiesHeading ? (
            <h3 className={styles.railHeading}>{propertiesHeading}</h3>
          ) : null}
          {properties && properties.length > 0 ? (
            <dl className={styles.propertyList}>
              {properties.map((prop) => (
                <div key={prop.key} className={styles.propertyRow} data-testid={prop.testId}>
                  <dt className={styles.propertyLabel}>{prop.label}</dt>
                  <dd className={styles.propertyValue}>{prop.value}</dd>
                </div>
              ))}
            </dl>
          ) : null}
          {propertiesRailExtra}
        </aside>
      </div>
    </div>
  );
}

export default EntityDetailPageLayout;
