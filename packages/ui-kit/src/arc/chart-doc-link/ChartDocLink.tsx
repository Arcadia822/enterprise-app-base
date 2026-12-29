"use client";

import { forwardRef, type CSSProperties, type MouseEvent } from "react";
import { CircleHelp } from "lucide-react";
import { MOTION_TRANSITIONS, useEffectiveReducedMotion, useSafeTransition } from "../../motion.ts";
import { Tooltip, type TooltipProps } from "../tooltip/index.ts";
import styles from "./ChartDocLink.module.css";

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const SAFE_ANCHOR_RAW_RE = /^[A-Za-z0-9_\-:.]+$/;

export type ChartDocLinkSize = "sm" | "md";

export interface ChartDocLinkProps {
  /** Direct URL to documentation (same-origin `/...`, `#anchor`, or `http(s)://...`). */
  readonly href?: string;
  /** Same-origin documentation route path (e.g. `"/docs/overview"`). */
  readonly docPath?: string;
  /** Optional section anchor without or with leading `#` (e.g. `"gross-margin"`). */
  readonly anchor?: string;
  /** Accessible label used for `aria-label` and default hover tooltip text. */
  readonly label: string;
  /** Optional explicit hover tooltip text; falls back to `label`. */
  readonly tooltip?: string;
  /** Open documentation in a new tab with mandatory `rel="noopener noreferrer"`. Default `true`. */
  readonly newTab?: boolean;
  /** Optional click interceptor/observer receiving the sanitized resolved URL and mouse event. */
  readonly onNavigate?: (url: string, event: MouseEvent<HTMLAnchorElement>) => void;
  /** Icon button size preset. Default `"sm"`. */
  readonly size?: ChartDocLinkSize;
  /** Tooltip placement side. Default `"top"`. */
  readonly tooltipSide?: TooltipProps["side"];
  readonly className?: string;
  readonly "data-testid"?: string;
}

function normalizeAnchor(rawAnchor: string | null | undefined): string | null | undefined {
  if (rawAnchor == null) return undefined;
  const trimmed = rawAnchor.trim();
  if (!trimmed) return undefined;
  if (CONTROL_CHAR_RE.test(trimmed) || trimmed.includes("\\")) {
    return null;
  }
  const stripped = trimmed.replace(/^#+/, "");
  if (!stripped || stripped.includes("#") || /\s/.test(stripped)) {
    return null;
  }
  return SAFE_ANCHOR_RAW_RE.test(stripped) ? stripped : encodeURIComponent(stripped);
}

/**
 * Validates a documentation URL fail-closed:
 * - Allows same-origin absolute paths starting with a single `/` (rejects `//` and `/\`)
 * - Allows same-page fragment links `#section`
 * - Allows absolute `http://` and `https://` URLs without embedded credentials
 * - Rejects `javascript:`, `data:`, `vbscript:`, `file:`, control characters, and backslashes
 */
export function sanitizeChartDocUrl(rawUrl: string | null | undefined): string | null {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || trimmed.includes("\\")) {
    return null;
  }

  // Same-page fragment anchor
  if (trimmed.startsWith("#")) {
    const normalized = normalizeAnchor(trimmed);
    return normalized ? `#${normalized}` : null;
  }

  // Same-origin absolute path (reject protocol-relative `//` before and after WHATWG dot-segment normalization)
  if (trimmed.startsWith("/")) {
    if (trimmed.startsWith("//")) {
      return null;
    }
    try {
      const parsed = new URL(trimmed, "https://same-origin.invalid");
      if (
        parsed.origin !== "https://same-origin.invalid" ||
        !parsed.pathname.startsWith("/") ||
        parsed.pathname.startsWith("//")
      ) {
        return null;
      }
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    } catch {
      return null;
    }
  }

  // Absolute http(s) URL without embedded credentials
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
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

/**
 * Resolves `href`, `docPath`, and optional `anchor` into a validated URL, or `null` fail-closed.
 */
export function resolveChartDocUrl(params: {
  readonly href?: string;
  readonly docPath?: string;
  readonly anchor?: string;
}): string | null {
  const rawBase = params.href !== undefined ? params.href : params.docPath;
  const sanitizedBase = sanitizeChartDocUrl(rawBase);
  if (!sanitizedBase) {
    return null;
  }

  const normalizedAnchor = normalizeAnchor(params.anchor);
  if (normalizedAnchor === null) {
    return null;
  }
  if (!normalizedAnchor) {
    return sanitizedBase;
  }

  const hashIdx = sanitizedBase.indexOf("#");
  const baseWithoutHash = hashIdx >= 0 ? sanitizedBase.slice(0, hashIdx) : sanitizedBase;
  return `${baseWithoutHash}#${normalizedAnchor}`;
}

/**
 * Subtle top-right help/rule-jump icon link primitive for visualization charts and analytical cards.
 * Fails closed (renders nothing) if the target URL or anchor is missing or uses an unsafe protocol.
 */
export const ChartDocLink = forwardRef<HTMLAnchorElement, ChartDocLinkProps>(function ChartDocLink(
  {
    href,
    docPath,
    anchor,
    label,
    tooltip,
    newTab = true,
    onNavigate,
    size = "sm",
    tooltipSide = "top",
    className,
    "data-testid": testId,
  },
  forwardedRef,
) {
  const reducedMotion = useEffectiveReducedMotion();
  const safeTransition = useSafeTransition(MOTION_TRANSITIONS.fast);
  const resolvedUrl = resolveChartDocUrl({ href, docPath, anchor });

  if (!resolvedUrl) {
    return null;
  }

  const tooltipText = tooltip?.trim() || label;
  const iconSize = size === "md" ? 16 : 14;
  const classes = [styles.link, styles[size], className].filter(Boolean).join(" ");
  const transitionDuration =
    typeof safeTransition === "object" &&
    safeTransition !== null &&
    "duration" in safeTransition &&
    typeof safeTransition.duration === "number"
      ? `${Math.round(safeTransition.duration * 1000)}ms`
      : undefined;
  const linkStyle = transitionDuration
    ? ({ "--chart-doc-duration": transitionDuration } as CSSProperties)
    : undefined;

  return (
    <Tooltip content={tooltipText} side={tooltipSide}>
      <a
        ref={forwardedRef}
        href={resolvedUrl}
        target={newTab ? "_blank" : undefined}
        rel={newTab ? "noopener noreferrer" : undefined}
        aria-label={label}
        data-chart-doc-link=""
        data-size={size}
        data-tooltip={tooltipText}
        data-reduced-motion={reducedMotion ? "true" : "false"}
        data-testid={testId ?? "chart-doc-link"}
        className={classes}
        style={linkStyle}
        onClick={(event) => {
          onNavigate?.(resolvedUrl, event);
        }}
      >
        <CircleHelp size={iconSize} strokeWidth={1.75} aria-hidden="true" className={styles.icon} />
      </a>
    </Tooltip>
  );
});

ChartDocLink.displayName = "ChartDocLink";

export default ChartDocLink;
