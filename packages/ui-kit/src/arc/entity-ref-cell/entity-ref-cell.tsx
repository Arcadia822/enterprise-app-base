"use client";

import * as React from "react";
import type {
  CSSProperties,
  KeyboardEvent,
  MouseEvent,
  ReactElement,
  ReactNode,
} from "react";
import { Box, Briefcase, Building2, Link2, User } from "lucide-react";
import type { EntityRelationBinding, EntityRefType } from "../../lib/table-schema";
import { Avatar } from "../avatar/avatar";
import {
  isMaskedOrRedactedValue,
  useEntityRelationBeforeNavigate,
  useEntityRelationResolver,
  useResolvedEntityRelation,
  type EntityRelationResolveInput,
} from "../entity-relation/entity-relation-context";
import { HoverCard, HoverCardProfile } from "../hover-card/hover-card";
import { formatSingleLineCellValue } from "../single-line-cell/single-line-cell";
import {
  useEntityRefRegistry,
  type EntityRefHoverCardData,
  type EntityRefLookupInput,
  type ResolvedEntityRefData,
} from "./entity-ref-registry";
import styles from "./entity-ref-cell.module.css";

export const ENTITY_REF_CELL_ATTR = "data-entity-ref-cell";

export type BuiltinEntityRefVisualKind = "person" | "org" | "project" | "client" | "generic";

export function normalizeEntityRefVisualKind(
  entityType: EntityRefType,
): BuiltinEntityRefVisualKind {
  const normalized = entityType.trim().toLowerCase();
  if (normalized === "person" || normalized === "user" || normalized === "member") {
    return "person";
  }
  if (
    normalized === "org" ||
    normalized === "organization" ||
    normalized === "department" ||
    normalized === "dept"
  ) {
    return "org";
  }
  if (normalized === "project") return "project";
  if (normalized === "client" || normalized === "customer" || normalized === "account") {
    return "client";
  }
  return "generic";
}

export interface EntityRefCellBaseProps {
  /** Target entity identifier; falls back to label/name when omitted. */
  readonly entityId?: string | null;
  /** Primary single-line display text. */
  readonly label?: string | null;
  /** Fallback text when empty (default `"—"`). */
  readonly fallback?: string;
  /** Optional hover-card / tooltip secondary metadata (NEVER rendered as a second line in the cell). */
  readonly hoverSubtitle?: string | null;
  /** Optional native tooltip override (takes precedence over `title`, omitted when masked). */
  readonly tooltip?: string;
  /** Optional native title attribute fallback (omitted when masked). */
  readonly title?: string;
  /** Optional accessible label override (omitted when masked). */
  readonly ariaLabel?: string;
  /** Optional explicit hover card content or structured hover card data (`null` disables hover card). */
  readonly hoverCard?: ReactNode | EntityRefHoverCardData | null;
  /** Enable/disable hover preview card trigger (default `true` when hover card content is available). */
  readonly showHoverCard?: boolean;
  /** Interactive element semantics when navigable (`"button"` default, `"link"` or `"auto"` uses `<a>` when `href` is present). */
  readonly as?: "button" | "link" | "auto";
  /** Optional direct navigation href (used when navigable and not masked). */
  readonly href?: string;
  /** Optional explicit navigation callback (overrides registry / EntityRelationProvider navigation). */
  readonly onNavigate?: () => void;
  /** Optional hook executed right before navigation (e.g. closing a drilldown modal). */
  readonly onBeforeNavigate?: () => void;
  /** Stop pointer/keyboard propagation to parent clickable rows (default `true`). */
  readonly stopPropagation?: boolean;
  /** Disable navigation while retaining single-line display. */
  readonly disabled?: boolean;
  /** Explicitly flag this cell as privacy-masked/redacted (monotonic: cannot unmask globally masked state). */
  readonly masked?: boolean;
  /** Optional source row forwarded to domain registries/resolvers. */
  readonly row?: Readonly<Record<string, unknown>>;
  /** Optional declarative relation binding forwarded to EntityRelationProvider. */
  readonly relation?: EntityRelationBinding;
  /** Optional surface/route context forwarded to registries/resolvers. */
  readonly sourceContext?: string;
  /** Optional domain-defined metadata forwarded to registries/resolvers. */
  readonly meta?: Readonly<Record<string, unknown>>;
  readonly className?: string;
  readonly style?: CSSProperties;
  readonly testId?: string;
  /** Strictly forbidden: entity reference cells are single-line primitives and cannot wrap JSX children. */
  readonly children?: never;
  /** Strictly forbidden: multi-line subtext is disallowed in data table cells. */
  readonly subText?: never;
  /** Strictly forbidden: multi-line subtitles are disallowed in data table cells (use `hoverSubtitle`). */
  readonly subtitle?: never;
}

export interface PersonRefCellProps extends EntityRefCellBaseProps {
  /** Person display name (convenience alias for `label`; `name` takes precedence when both are provided). */
  readonly name?: string | null;
  /** Optional avatar image URL (may also be resolved automatically by `EntityRefRegistryProvider`). */
  readonly avatarUrl?: string | null;
  /** Render compact single-line avatar before the person's name (default `true`). */
  readonly showAvatar?: boolean;
  /** Optional avatar presence status dot. */
  readonly status?: "online" | "offline";
  /** Optional entityType override (defaults to `"person"`). */
  readonly entityType?: EntityRefType;
}

export interface OrgRefCellProps extends EntityRefCellBaseProps {
  /** Organization / department display name (convenience alias for `label`). */
  readonly name?: string | null;
  /** Optional canonical organization path (e.g. `"BU / Sub-Dept"`), surfaced in tooltip/hover card or as display fallback. */
  readonly orgPath?: string | null;
  /** Render compact single-line organization icon badge (default `true`). */
  readonly showIcon?: boolean;
  /** Optional entityType override (defaults to `"org"`). */
  readonly entityType?: EntityRefType;
}

export interface EntityRefCellProps extends EntityRefCellBaseProps {
  /** Declarative entity reference type (`"person"` | `"org"` | `"project"` | `"client"` | custom). */
  readonly entityType: EntityRefType;
  /** Optional avatar URL (used for person refs or hover cards). */
  readonly avatarUrl?: string | null;
  /** Optional canonical organization path (used for org/department refs). */
  readonly orgPath?: string | null;
  /** Show compact leading visual (avatar for person, icon badge for org/project/client; default `true`). */
  readonly showVisual?: boolean;
  /** Optional custom compact leading icon for generic/custom entity types. */
  readonly icon?: ReactNode;
  /** Optional avatar presence status dot (for person refs). */
  readonly status?: "online" | "offline";
}

function isHoverCardData(value: unknown): value is EntityRefHoverCardData {
  return (
    typeof value === "object" &&
    value !== null &&
    !React.isValidElement(value) &&
    "title" in value &&
    typeof (value as EntityRefHoverCardData).title === "string"
  );
}

function renderKindIcon(kind: BuiltinEntityRefVisualKind, customIcon?: ReactNode): ReactNode {
  if (customIcon !== undefined) return customIcon;
  switch (kind) {
    case "person":
      return <User aria-hidden="true" strokeWidth={1.75} />;
    case "org":
      return <Building2 aria-hidden="true" strokeWidth={1.75} />;
    case "project":
      return <Box aria-hidden="true" strokeWidth={1.75} />;
    case "client":
      return <Briefcase aria-hidden="true" strokeWidth={1.75} />;
    default:
      return <Link2 aria-hidden="true" strokeWidth={1.75} />;
  }
}

function renderStructuredHoverCard(
  kind: BuiltinEntityRefVisualKind,
  data: EntityRefHoverCardData,
  customIcon?: ReactNode,
): ReactNode {
  if (data.content !== undefined && data.content !== null) {
    return data.content;
  }
  if (kind === "person") {
    return (
      <HoverCardProfile
        name={data.title}
        role={data.subtitle}
        avatar={data.avatarUrl}
        bio={data.description}
        stats={data.stats ? [...data.stats] : undefined}
        meta={data.meta}
      />
    );
  }
  return (
    <div className={styles.hoverSummary} data-entity-hover-card={kind}>
      <div className={styles.hoverHead}>
        <span className={styles.hoverIcon} aria-hidden="true">
          {renderKindIcon(kind, customIcon)}
        </span>
        <div className={styles.hoverIdentity}>
          <div className={styles.hoverTitleRow}>
            <span className={styles.hoverTitle}>{data.title}</span>
            {data.badge ? <span className={styles.hoverBadge}>{data.badge}</span> : null}
          </div>
          {data.subtitle ? <span className={styles.hoverSubtitle}>{data.subtitle}</span> : null}
        </div>
      </div>
      {data.description ? <p className={styles.hoverDescription}>{data.description}</p> : null}
      {data.stats && data.stats.length > 0 ? (
        <dl className={styles.hoverStats}>
          {data.stats.map((stat) => (
            <div key={stat.label} className={styles.hoverStat}>
              <dt>{stat.label}</dt>
              <dd>{stat.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {data.meta ? <div className={styles.hoverMeta}>{data.meta}</div> : null}
    </div>
  );
}

interface InternalResolvedCellState {
  readonly visualKind: BuiltinEntityRefVisualKind;
  readonly effectiveEntityType: EntityRefType;
  readonly entityId: string;
  readonly displayText: string;
  readonly rawLabel: string;
  readonly isEmpty: boolean;
  readonly isMasked: boolean;
  readonly navigable: boolean;
  readonly hasNavHandler: boolean;
  readonly stateReason: string;
  readonly href?: string;
  readonly avatarUrl?: string;
  readonly resolvedPath?: string;
  readonly safeTitle?: string;
  readonly safeAriaLabel?: string;
  readonly hoverCardNode: ReactNode | null;
  readonly registryResolved: ResolvedEntityRefData | null;
  readonly runBeforeNavigate: () => void;
  readonly performNavigate: () => void;
}

function useEntityRefCellResolution(params: {
  readonly entityType: EntityRefType;
  readonly visualKindOverride?: BuiltinEntityRefVisualKind;
  readonly entityId?: string | null;
  readonly rawLabel?: string | null;
  readonly fallback: string;
  readonly avatarUrl?: string | null;
  readonly hoverSubtitle?: string | null;
  readonly orgPath?: string | null;
  readonly tooltip?: string;
  readonly title?: string;
  readonly ariaLabel?: string;
  readonly hoverCard?: ReactNode | EntityRefHoverCardData | null;
  readonly showHoverCard: boolean;
  readonly href?: string;
  readonly onNavigate?: () => void;
  readonly onBeforeNavigate?: () => void;
  readonly disabled: boolean;
  readonly masked?: boolean;
  readonly row?: Readonly<Record<string, unknown>>;
  readonly relation?: EntityRelationBinding;
  readonly sourceContext?: string;
  readonly meta?: Readonly<Record<string, unknown>>;
  readonly customIcon?: ReactNode;
}): InternalResolvedCellState {
  const registry = useEntityRefRegistry();
  const relationResolver = useEntityRelationResolver();
  const contextBeforeNavigate = useEntityRelationBeforeNavigate();

  const rawType = params.entityType.trim() || "generic";
  const visualKind = params.visualKindOverride ?? normalizeEntityRefVisualKind(rawType);
  const normalizedType = registry?.normalizeEntityType
    ? registry.normalizeEntityType(rawType)
    : rawType;

  const formattedLabel = formatSingleLineCellValue(params.rawLabel, params.fallback);
  const rawLabelText = formattedLabel.isEmpty ? "" : formattedLabel.text;
  const trimmedId = typeof params.entityId === "string" ? params.entityId.trim() : "";
  const effectiveLookupId = trimmedId || rawLabelText;
  const trimmedAvatar = typeof params.avatarUrl === "string" ? params.avatarUrl.trim() : "";
  const trimmedSubtitle =
    typeof params.hoverSubtitle === "string"
      ? params.hoverSubtitle.replace(/[\r\n]+/g, " ").trim()
      : "";
  const trimmedOrgPath =
    typeof params.orgPath === "string"
      ? params.orgPath.replace(/[\r\n]+/g, " ").trim()
      : "";

  // Evaluate raw value redaction BEFORE any registry lookup so a registry cannot unmask a redacted cell.
  const rawValueRedacted =
    isMaskedOrRedactedValue(rawLabelText) || isMaskedOrRedactedValue(trimmedId);
  const preLookupMasked = params.masked === true || rawValueRedacted;

  const lookupInput = React.useMemo<EntityRefLookupInput>(
    () => ({
      entityType: normalizedType,
      entityId: effectiveLookupId,
      label: rawLabelText || undefined,
      avatarUrl: trimmedAvatar || undefined,
      subtitle: trimmedSubtitle || undefined,
      orgPath: trimmedOrgPath || undefined,
      row: params.row,
      sourceContext: params.sourceContext,
      meta: params.meta ?? params.relation?.meta,
    }),
    [
      effectiveLookupId,
      normalizedType,
      params.meta,
      params.relation?.meta,
      params.row,
      params.sourceContext,
      rawLabelText,
      trimmedAvatar,
      trimmedOrgPath,
      trimmedSubtitle,
    ],
  );

  const registryResolved = React.useMemo<ResolvedEntityRefData | null>(() => {
    if (preLookupMasked || !registry?.resolveEntity || !effectiveLookupId) return null;
    return registry.resolveEntity(lookupInput) ?? null;
  }, [effectiveLookupId, lookupInput, preLookupMasked, registry]);

  const effectiveEntityType = (
    registryResolved?.entityType?.trim() || normalizedType
  ) as EntityRefType;

  const resolvedLabelCandidate = preLookupMasked
    ? rawLabelText
    : (registryResolved?.label ?? rawLabelText);
  const formattedResolvedLabel = formatSingleLineCellValue(
    resolvedLabelCandidate,
    params.fallback,
  );
  const isEmpty = formattedResolvedLabel.isEmpty;

  const relationInput = React.useMemo<EntityRelationResolveInput>(
    () => ({
      entityType: effectiveEntityType,
      entityId: preLookupMasked
        ? ""
        : (registryResolved?.entityId?.trim() || effectiveLookupId),
      displayLabel: formattedResolvedLabel.isEmpty ? undefined : formattedResolvedLabel.text,
      row: preLookupMasked ? undefined : params.row,
      relation: params.relation,
      sourceContext: params.sourceContext,
      meta: preLookupMasked ? undefined : (params.meta ?? params.relation?.meta),
    }),
    [
      effectiveEntityType,
      effectiveLookupId,
      formattedResolvedLabel.isEmpty,
      formattedResolvedLabel.text,
      params.meta,
      params.relation,
      params.row,
      params.sourceContext,
      preLookupMasked,
      registryResolved?.entityId,
    ],
  );

  const resolvedRelation = useResolvedEntityRelation(relationInput, {
    disabled: params.disabled || isEmpty,
    masked: preLookupMasked,
  });

  const valueRedacted =
    rawValueRedacted ||
    isMaskedOrRedactedValue(formattedResolvedLabel.text) ||
    isMaskedOrRedactedValue(effectiveLookupId);
  const registryEntitySensitive =
    registryResolved?.sensitive ??
    (relationResolver?.isEntityTypeSensitive
      ? relationResolver.isEntityTypeSensitive(effectiveEntityType)
      : true);
  const registryMasked = Boolean(registry?.isPrivacyMasked && registryEntitySensitive);
  const isMasked = Boolean(
    preLookupMasked || valueRedacted || registryMasked || resolvedRelation.isMasked,
  );

  const rowUnavailable = Boolean(
    params.relation?.availabilityField &&
      params.row &&
      params.row[params.relation.availabilityField] === false,
  );

  let navigable = false;
  let stateReason = "plain";
  let navHandler: (() => void) | undefined;
  let resolvedHref: string | undefined;

  if (isEmpty) {
    navigable = false;
    stateReason = "empty";
  } else if (params.disabled) {
    navigable = false;
    stateReason = "disabled";
  } else if (rowUnavailable) {
    navigable = false;
    stateReason = "unauthorized";
  } else if (isMasked) {
    navigable = false;
    stateReason = "masked";
  } else if (params.onNavigate) {
    navigable = true;
    stateReason = "navigable";
    navHandler = params.onNavigate;
    resolvedHref = params.href ?? registryResolved?.href ?? resolvedRelation.href;
  } else if (registryResolved?.navigable === false) {
    navigable = false;
    stateReason = "unauthorized";
  } else if (registryResolved?.onNavigate) {
    navigable = true;
    stateReason = "navigable";
    navHandler = registryResolved.onNavigate;
    resolvedHref = params.href ?? registryResolved.href ?? resolvedRelation.href;
  } else if (resolvedRelation.navigable) {
    navigable = true;
    stateReason = "navigable";
    navHandler = resolvedRelation.navigate;
    resolvedHref = params.href ?? registryResolved?.href ?? resolvedRelation.href;
  } else if (
    registry?.onNavigate &&
    (registryResolved?.navigable === true || !relationResolver)
  ) {
    navigable = true;
    stateReason = "navigable";
    navHandler = () => registry.onNavigate?.(lookupInput, registryResolved);
    resolvedHref = params.href ?? registryResolved?.href;
  } else if (params.href || (registryResolved?.navigable === true && registryResolved?.href)) {
    navigable = true;
    stateReason = "navigable";
    resolvedHref = params.href ?? registryResolved?.href;
  } else {
    navigable = false;
    stateReason = resolvedRelation.reason ?? "plain";
  }

  const displayText = isEmpty
    ? formattedResolvedLabel.text
    : isMasked
      ? registry?.maskDisplayValue
        ? registry.maskDisplayValue(formattedResolvedLabel.text, effectiveEntityType)
        : relationResolver?.maskDisplayValue
          ? relationResolver.maskDisplayValue(formattedResolvedLabel.text, effectiveEntityType)
          : "•••"
      : formattedResolvedLabel.text;

  const resolvedAvatarUrl = isMasked
    ? undefined
    : (trimmedAvatar || registryResolved?.avatarUrl?.trim() || undefined);
  const resolvedPath = isMasked
    ? undefined
    : (trimmedOrgPath || registryResolved?.path?.trim() || undefined);

  const rawTooltipCandidate =
    params.tooltip ??
    params.title ??
    registryResolved?.tooltip ??
    resolvedRelation.title ??
    (resolvedPath && resolvedPath !== displayText ? resolvedPath : undefined) ??
    (!isEmpty ? displayText : undefined);

  const safeTitle =
    isMasked || !rawTooltipCandidate
      ? undefined
      : rawTooltipCandidate.replace(/[\r\n]+/g, " ").trim() || undefined;

  const safeAriaLabel = isMasked
    ? undefined
    : (params.ariaLabel ?? registryResolved?.ariaLabel ?? resolvedRelation.ariaLabel);

  // Build HoverCard content strictly when unmasked, non-empty, and hover cards are enabled.
  let hoverCardNode: ReactNode | null = null;
  if (!isMasked && !isEmpty && params.showHoverCard && params.hoverCard !== null) {
    if (params.hoverCard !== undefined) {
      hoverCardNode = isHoverCardData(params.hoverCard)
        ? renderStructuredHoverCard(visualKind, params.hoverCard, params.customIcon)
        : params.hoverCard;
    } else if (registryResolved?.hoverCard === null) {
      // Explicit `hoverCard: null` from the registry suppresses fallback hover cards for this entity.
      hoverCardNode = null;
    } else if (registryResolved?.hoverCard) {
      hoverCardNode = renderStructuredHoverCard(
        visualKind,
        registryResolved.hoverCard,
        params.customIcon,
      );
    } else if (registry?.renderHoverCard) {
      hoverCardNode = registry.renderHoverCard(lookupInput, registryResolved) ?? null;
    } else {
      const effectiveHoverSub = trimmedSubtitle || registryResolved?.subtitle?.trim() || undefined;
      const effectiveOrgHoverPath =
        visualKind === "org" && resolvedPath && resolvedPath !== displayText
          ? resolvedPath
          : undefined;
      if (effectiveHoverSub || effectiveOrgHoverPath) {
        hoverCardNode = renderStructuredHoverCard(
          visualKind,
          {
            title: displayText,
            subtitle: effectiveHoverSub ?? effectiveOrgHoverPath,
            avatarUrl: resolvedAvatarUrl,
          },
          params.customIcon,
        );
      }
    }
  }

  const runBeforeNavigate = React.useCallback(() => {
    params.onBeforeNavigate?.();
    contextBeforeNavigate?.();
  }, [contextBeforeNavigate, params.onBeforeNavigate]);

  const performNavigate = React.useCallback(() => {
    runBeforeNavigate();
    navHandler?.();
  }, [navHandler, runBeforeNavigate]);

  return {
    visualKind,
    effectiveEntityType,
    entityId: isMasked ? "" : (registryResolved?.entityId?.trim() || effectiveLookupId),
    displayText,
    rawLabel: isMasked ? "" : (formattedResolvedLabel.isEmpty ? "" : formattedResolvedLabel.text),
    isEmpty,
    isMasked,
    navigable,
    hasNavHandler: Boolean(navHandler),
    stateReason,
    href: isMasked ? undefined : resolvedHref,
    avatarUrl: resolvedAvatarUrl,
    resolvedPath,
    safeTitle,
    safeAriaLabel,
    hoverCardNode,
    registryResolved: isMasked ? null : registryResolved,
    runBeforeNavigate,
    performNavigate,
  };
}

function renderCellShell(params: {
  readonly state: InternalResolvedCellState;
  readonly leading: ReactNode;
  readonly body: ReactNode;
  readonly as: "button" | "link" | "auto";
  readonly stopPropagation: boolean;
  readonly className?: string;
  readonly style?: CSSProperties;
  readonly testId?: string;
}): ReactElement {
  const { state, leading, body, as, stopPropagation, className, style, testId } = params;

  const baseClasses = [
    styles.cell,
    state.navigable ? styles.interactive : styles.plain,
    className,
  ]
    .filter(Boolean)
    .join(" ");

  const sharedDataAttrs = {
    [ENTITY_REF_CELL_ATTR]: state.visualKind,
    "data-single-line-cell": "true",
    "data-entity-type": state.effectiveEntityType,
    "data-entity-relation": state.effectiveEntityType,
    "data-entity-relation-state": state.stateReason,
    "data-entity-ref-state": state.stateReason,
    "data-empty": state.isEmpty ? "true" : undefined,
    "data-testid": testId,
  };

  const hasHoverCard = state.hoverCardNode !== null;
  // Suppress native browser title tooltip whenever a rich HoverCard is attached so they never overlap.
  const triggerTitle = hasHoverCard ? undefined : state.safeTitle;

  let triggerEl: ReactElement;

  if (!state.navigable) {
    const handlePlainClick = hasHoverCard
      ? (event: MouseEvent<HTMLSpanElement>) => {
          if (stopPropagation) event.stopPropagation();
        }
      : undefined;
    triggerEl = (
      <span
        className={baseClasses}
        style={style}
        title={triggerTitle}
        tabIndex={hasHoverCard ? 0 : undefined}
        onClick={handlePlainClick}
        {...sharedDataAttrs}
      >
        {leading}
        {body}
      </span>
    );
  } else {
    // Always use native <a> when href is the sole navigation mechanism (no JS navHandler),
    // or when caller explicitly requests `as="link"` / `as="auto"` with a resolved href.
    const useAnchor =
      Boolean(state.href) &&
      !state.isMasked &&
      (!state.hasNavHandler || as === "link" || as === "auto");
    if (useAnchor && state.href) {
      const handleAnchorClick = (event: MouseEvent<HTMLAnchorElement>) => {
        const isPrimaryUnmodified =
          !event.metaKey &&
          !event.ctrlKey &&
          !event.shiftKey &&
          !event.altKey &&
          event.button === 0;
        if (stopPropagation) event.stopPropagation();
        if (isPrimaryUnmodified) {
          if (state.hasNavHandler) {
            event.preventDefault();
            state.performNavigate();
          } else {
            // Let the browser follow native href navigation while still running pre-nav hooks.
            state.runBeforeNavigate();
          }
        }
      };

      const handleAnchorKeyDown = (event: KeyboardEvent<HTMLAnchorElement>) => {
        const isUnmodified =
          !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
        if (!isUnmodified) return;
        if (event.key === "Enter" || event.key === " ") {
          if (stopPropagation) event.stopPropagation();
          if (state.hasNavHandler) {
            event.preventDefault();
            state.performNavigate();
          } else if (event.key === "Enter") {
            state.runBeforeNavigate();
          }
        }
      };

      triggerEl = (
        <a
          href={state.href}
          className={baseClasses}
          style={style}
          title={triggerTitle}
          aria-label={state.safeAriaLabel}
          data-entity-link={state.effectiveEntityType}
          onClick={handleAnchorClick}
          onKeyDown={handleAnchorKeyDown}
          {...sharedDataAttrs}
        >
          {leading}
          {body}
        </a>
      );
    } else {
      const handleButtonClick = (event: MouseEvent<HTMLButtonElement>) => {
        if (stopPropagation) event.stopPropagation();
        state.performNavigate();
      };

      const handleButtonKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          if (stopPropagation) event.stopPropagation();
          state.performNavigate();
        }
      };

      triggerEl = (
        <button
          type="button"
          className={baseClasses}
          style={style}
          title={triggerTitle}
          aria-label={state.safeAriaLabel}
          data-entity-link={state.effectiveEntityType}
          onClick={handleButtonClick}
          onKeyDown={handleButtonKeyDown}
          {...sharedDataAttrs}
        >
          {leading}
          {body}
        </button>
      );
    }
  }

  if (hasHoverCard) {
    return (
      <HoverCard content={state.hoverCardNode} openOnClick={!state.navigable}>
        {triggerEl}
      </HoverCard>
    );
  }

  return triggerEl;
}

/**
 * Standard strictly single-line person reference cell:
 * compact 18px avatar + truncated single-line person name + optional navigation & HoverCard preview.
 */
export function PersonRefCell(props: PersonRefCellProps): ReactElement {
  const {
    name,
    label,
    entityId,
    avatarUrl,
    showAvatar = true,
    status,
    entityType = "person",
    fallback = "—",
    hoverSubtitle,
    tooltip,
    title,
    ariaLabel,
    hoverCard,
    showHoverCard = true,
    as = "button",
    href,
    onNavigate,
    onBeforeNavigate,
    stopPropagation = true,
    disabled = false,
    masked,
    row,
    relation,
    sourceContext,
    meta,
    className,
    style,
    testId,
    children: _forbiddenChildren,
    subText: _forbiddenSubText,
    subtitle: _forbiddenSubtitle,
  } = props;

  const state = useEntityRefCellResolution({
    entityType,
    visualKindOverride: "person",
    entityId,
    rawLabel: name ?? label,
    fallback,
    avatarUrl,
    hoverSubtitle,
    tooltip,
    title,
    ariaLabel,
    hoverCard,
    showHoverCard,
    href,
    onNavigate,
    onBeforeNavigate,
    disabled,
    masked,
    row,
    relation,
    sourceContext,
    meta,
  });

  const leading =
    !state.isEmpty && showAvatar ? (
      <Avatar
        name={state.isMasked ? "•" : (state.rawLabel || state.displayText)}
        src={state.avatarUrl}
        size="sm"
        status={state.isMasked ? undefined : status}
        masked={state.isMasked}
        className={styles.avatar}
      />
    ) : null;

  const body = (
    <span className={styles.label} data-pii={state.isMasked ? "person" : undefined}>
      {state.displayText}
    </span>
  );

  return renderCellShell({
    state,
    leading,
    body,
    as,
    stopPropagation,
    className,
    style,
    testId,
  });
}

PersonRefCell.displayName = "PersonRefCell";

/**
 * Standard strictly single-line organization/department reference cell:
 * compact org icon badge + canonical single-line display name/path + optional navigation & HoverCard preview.
 */
export function OrgRefCell(props: OrgRefCellProps): ReactElement {
  const {
    name,
    label,
    orgPath,
    entityId,
    showIcon = true,
    entityType = "org",
    fallback = "—",
    hoverSubtitle,
    tooltip,
    title,
    ariaLabel,
    hoverCard,
    showHoverCard = true,
    as = "button",
    href,
    onNavigate,
    onBeforeNavigate,
    stopPropagation = true,
    disabled = false,
    masked,
    row,
    relation,
    sourceContext,
    meta,
    className,
    style,
    testId,
    children: _forbiddenChildren,
    subText: _forbiddenSubText,
    subtitle: _forbiddenSubtitle,
  } = props;

  const state = useEntityRefCellResolution({
    entityType,
    visualKindOverride: "org",
    entityId,
    rawLabel: name ?? label ?? orgPath,
    fallback,
    orgPath,
    hoverSubtitle,
    tooltip,
    title,
    ariaLabel,
    hoverCard,
    showHoverCard,
    href,
    onNavigate,
    onBeforeNavigate,
    disabled,
    masked,
    row,
    relation,
    sourceContext,
    meta,
  });

  const leading =
    !state.isEmpty && showIcon ? (
      <span className={styles.iconBadge} aria-hidden="true">
        <Building2 strokeWidth={1.75} />
      </span>
    ) : null;

  const body = <span className={styles.label}>{state.displayText}</span>;

  return renderCellShell({
    state,
    leading,
    body,
    as,
    stopPropagation,
    className,
    style,
    testId,
  });
}

OrgRefCell.displayName = "OrgRefCell";

/**
 * Unified declarative single-line entity reference cell router.
 * Dispatches by `entityType` (`person` -> `<PersonRefCell>`, `org`/`department` -> `<OrgRefCell>`,
 * `project`/`client` -> icon-badged single-line cell, or custom renderer registered in `EntityRefRegistryContext`).
 */
export function EntityRefCell(props: EntityRefCellProps): ReactElement {
  const {
    entityType,
    entityId,
    label,
    avatarUrl,
    orgPath,
    showVisual = true,
    icon,
    status,
    fallback = "—",
    hoverSubtitle,
    tooltip,
    title,
    ariaLabel,
    hoverCard,
    showHoverCard = true,
    as = "button",
    href,
    onNavigate,
    onBeforeNavigate,
    stopPropagation = true,
    disabled = false,
    masked,
    row,
    relation,
    sourceContext,
    meta,
    className,
    style,
    testId,
    children: _forbiddenChildren,
    subText: _forbiddenSubText,
    subtitle: _forbiddenSubtitle,
  } = props;

  const registry = useEntityRefRegistry();
  const trimmedType = entityType.trim();
  const normalizedType = registry?.normalizeEntityType
    ? registry.normalizeEntityType(trimmedType)
    : trimmedType;
  const customRenderer =
    registry?.customRenderers?.[trimmedType] ??
    registry?.customRenderers?.[normalizedType];

  const visualKind = normalizeEntityRefVisualKind(trimmedType);

  if (!customRenderer && visualKind === "person") {
    return (
      <PersonRefCell
        entityType={entityType}
        entityId={entityId}
        name={label}
        avatarUrl={avatarUrl}
        showAvatar={showVisual}
        status={status}
        fallback={fallback}
        hoverSubtitle={hoverSubtitle}
        tooltip={tooltip}
        title={title}
        ariaLabel={ariaLabel}
        hoverCard={hoverCard}
        showHoverCard={showHoverCard}
        as={as}
        href={href}
        onNavigate={onNavigate}
        onBeforeNavigate={onBeforeNavigate}
        stopPropagation={stopPropagation}
        disabled={disabled}
        masked={masked}
        row={row}
        relation={relation}
        sourceContext={sourceContext}
        meta={meta}
        className={className}
        style={style}
        testId={testId}
      />
    );
  }

  if (!customRenderer && visualKind === "org") {
    return (
      <OrgRefCell
        entityType={entityType}
        entityId={entityId}
        name={label}
        orgPath={orgPath}
        showIcon={showVisual}
        fallback={fallback}
        hoverSubtitle={hoverSubtitle}
        tooltip={tooltip}
        title={title}
        ariaLabel={ariaLabel}
        hoverCard={hoverCard}
        showHoverCard={showHoverCard}
        as={as}
        href={href}
        onNavigate={onNavigate}
        onBeforeNavigate={onBeforeNavigate}
        stopPropagation={stopPropagation}
        disabled={disabled}
        masked={masked}
        row={row}
        relation={relation}
        sourceContext={sourceContext}
        meta={meta}
        className={className}
        style={style}
        testId={testId}
      />
    );
  }

  return (
    <GenericOrCustomEntityRefCell
      entityType={entityType}
      visualKind={visualKind}
      customRenderer={customRenderer}
      entityId={entityId}
      label={label}
      avatarUrl={avatarUrl}
      orgPath={orgPath}
      showVisual={showVisual}
      icon={icon}
      fallback={fallback}
      hoverSubtitle={hoverSubtitle}
      tooltip={tooltip}
      title={title}
      ariaLabel={ariaLabel}
      hoverCard={hoverCard}
      showHoverCard={showHoverCard}
      as={as}
      href={href}
      onNavigate={onNavigate}
      onBeforeNavigate={onBeforeNavigate}
      stopPropagation={stopPropagation}
      disabled={disabled}
      masked={masked}
      row={row}
      relation={relation}
      sourceContext={sourceContext}
      meta={meta}
      className={className}
      style={style}
      testId={testId}
    />
  );
}

EntityRefCell.displayName = "EntityRefCell";

function GenericOrCustomEntityRefCell(props: {
  readonly entityType: EntityRefType;
  readonly visualKind: BuiltinEntityRefVisualKind;
  readonly customRenderer?: NonNullable<
    NonNullable<ReturnType<typeof useEntityRefRegistry>>["customRenderers"]
  >[string];
  readonly entityId?: string | null;
  readonly label?: string | null;
  readonly avatarUrl?: string | null;
  readonly orgPath?: string | null;
  readonly showVisual: boolean;
  readonly icon?: ReactNode;
  readonly fallback: string;
  readonly hoverSubtitle?: string | null;
  readonly tooltip?: string;
  readonly title?: string;
  readonly ariaLabel?: string;
  readonly hoverCard?: ReactNode | EntityRefHoverCardData | null;
  readonly showHoverCard: boolean;
  readonly as: "button" | "link" | "auto";
  readonly href?: string;
  readonly onNavigate?: () => void;
  readonly onBeforeNavigate?: () => void;
  readonly stopPropagation: boolean;
  readonly disabled: boolean;
  readonly masked?: boolean;
  readonly row?: Readonly<Record<string, unknown>>;
  readonly relation?: EntityRelationBinding;
  readonly sourceContext?: string;
  readonly meta?: Readonly<Record<string, unknown>>;
  readonly className?: string;
  readonly style?: CSSProperties;
  readonly testId?: string;
}): ReactElement {
  const state = useEntityRefCellResolution({
    entityType: props.entityType,
    visualKindOverride: props.visualKind,
    entityId: props.entityId,
    rawLabel: props.label,
    fallback: props.fallback,
    avatarUrl: props.avatarUrl,
    hoverSubtitle: props.hoverSubtitle,
    orgPath: props.orgPath,
    tooltip: props.tooltip,
    title: props.title,
    ariaLabel: props.ariaLabel,
    hoverCard: props.hoverCard,
    showHoverCard: props.showHoverCard,
    href: props.href,
    onNavigate: props.onNavigate,
    onBeforeNavigate: props.onBeforeNavigate,
    disabled: props.disabled,
    masked: props.masked,
    row: props.row,
    relation: props.relation,
    sourceContext: props.sourceContext,
    meta: props.meta,
    customIcon: props.icon,
  });

  if (props.customRenderer && !state.isEmpty) {
    const customNode = props.customRenderer({
      entityType: state.effectiveEntityType,
      entityId: state.isMasked ? "" : state.entityId,
      label: state.displayText,
      avatarUrl: state.isMasked ? undefined : state.avatarUrl,
      hoverSubtitle: state.isMasked ? undefined : (props.hoverSubtitle ?? undefined),
      orgPath: state.isMasked ? undefined : state.resolvedPath,
      row: state.isMasked ? undefined : props.row,
      sourceContext: props.sourceContext,
      meta: state.isMasked ? undefined : props.meta,
      resolved: state.isMasked ? null : state.registryResolved,
      navigable: state.navigable,
      masked: state.isMasked,
      fallback: props.fallback,
      className: props.className,
      testId: props.testId,
    });
    return renderCellShell({
      state,
      leading: null,
      body: <span className={styles.customWrap}>{customNode}</span>,
      as: props.as,
      stopPropagation: props.stopPropagation,
      className: props.className,
      style: props.style,
      testId: props.testId,
    });
  }

  const leading =
    !state.isEmpty && props.showVisual ? (
      <span className={styles.iconBadge} aria-hidden="true">
        {renderKindIcon(state.visualKind, props.icon)}
      </span>
    ) : null;

  const piiKind =
    state.isMasked
      ? state.visualKind === "project" || state.visualKind === "client"
        ? "project"
        : undefined
      : undefined;

  const body = (
    <span className={styles.label} data-pii={piiKind}>
      {state.displayText}
    </span>
  );

  return renderCellShell({
    state,
    leading,
    body,
    as: props.as,
    stopPropagation: props.stopPropagation,
    className: props.className,
    style: props.style,
    testId: props.testId,
  });
}

export default EntityRefCell;
