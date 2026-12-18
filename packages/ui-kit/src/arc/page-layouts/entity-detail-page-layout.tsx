"use client";

import type { ReactNode } from "react";
import { ArrowLeft, ChevronRight } from "lucide-react";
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
  /** Breadcrumb trail shown in the top navigation bar. */
  readonly breadcrumbs: readonly EntityBreadcrumbItem[];
  /** Optional back handler rendered as a compact arrow button before the breadcrumbs. */
  readonly onBack?: () => void;
  readonly backLabel?: string;
  readonly breadcrumbAriaLabel?: string;
  /** Single-line entity title displayed at the top of the left main column. */
  readonly title: ReactNode;
  /** Optional inline badges rendered next to the single-line entity title. */
  readonly badges?: ReactNode;
  /** Optional right-aligned actions in the top breadcrumb bar. */
  readonly actions?: ReactNode;
  /** Optional status/error banners displayed cleanly below the top bar. */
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
  breadcrumbs,
  onBack,
  backLabel = "Back",
  breadcrumbAriaLabel = "Breadcrumb",
  title,
  badges,
  actions,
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
      <div className={styles.topBar} data-testid="entity-detail-topbar">
        <nav className={styles.breadcrumbNav} aria-label={breadcrumbAriaLabel}>
          {onBack ? (
            <button
              type="button"
              className={styles.backBtn}
              onClick={onBack}
              aria-label={backLabel}
              data-testid="entity-detail-back-btn"
            >
              <ArrowLeft size={15} strokeWidth={1.75} aria-hidden="true" />
            </button>
          ) : null}
          <ol className={styles.crumbList}>
            {breadcrumbs.map((crumb, index) => {
              const isLast = index === breadcrumbs.length - 1;
              return (
                <li key={crumb.id} className={styles.crumbItem}>
                  {index > 0 ? (
                    <ChevronRight
                      size={13}
                      strokeWidth={1.75}
                      className={styles.crumbSep}
                      aria-hidden="true"
                    />
                  ) : null}
                  {crumb.onSelect && !isLast ? (
                    <button
                      type="button"
                      className={styles.crumbLink}
                      onClick={crumb.onSelect}
                      data-testid={crumb.testId}
                    >
                      {crumb.label}
                    </button>
                  ) : (
                    <span
                      className={styles.crumbCurrent}
                      aria-current={isLast ? "page" : undefined}
                      data-testid={crumb.testId}
                    >
                      {crumb.label}
                    </span>
                  )}
                </li>
              );
            })}
          </ol>
        </nav>

        {actions ? <div className={styles.topActions}>{actions}</div> : null}
      </div>

      {banners ? <div className={styles.banners}>{banners}</div> : null}

      <div className={styles.body}>
        <div className={styles.mainColumn} data-testid="entity-detail-main">
          <div className={styles.entityHeader}>
            <div className={styles.entityTitleGroup}>
              <h2 className={styles.entityTitle}>{title}</h2>
              {badges}
            </div>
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
