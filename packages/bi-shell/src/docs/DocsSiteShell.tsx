"use client";

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Globe,
  Info,
  Lightbulb,
  Link2,
  Menu,
  Moon,
  Search,
  Sun,
  X,
} from 'lucide-react';
import type { Locale } from '@local-bi/contracts';
import { Button } from '@local-bi/ui-kit/arc/button';
import { IconButton } from '@local-bi/ui-kit/arc/icon-button';
import { ScrollArea } from '@local-bi/ui-kit/arc/scroll-area';
import { useEffectiveReducedMotion } from '@local-bi/ui-kit/motion';
import { DocsDisplayFormula, DocsInlineMathText } from './katex-math.tsx';
import {
  buildDocsPath,
  findDocsPage,
  flattenDocsPages,
  isDocsTableStructuredCell,
  normalizeDocsBasePath,
  resolveDocsText,
  sanitizeDocsAppHref,
  sanitizeDocsExternalHref,
  searchDocsCatalog,
  type DocsBlock,
  type DocsCatalog,
  type DocsLocalizedText,
  type DocsNavigationTarget,
  type DocsSearchResult,
  type DocsSection,
  type DocsSourceBadge,
  type DocsTableCell,
  type DocsThemeMode,
} from './types.ts';
import styles from './DocsSiteShell.module.css';

export interface DocsSiteShellProps {
  readonly catalog: DocsCatalog;
  /** Controlled active document slug. When omitted, defaults to catalog.defaultSlug / first page. */
  readonly activeSlug?: string;
  /** Optional explicit section anchor (without `#`). Also responds to `window.location.hash`. */
  readonly activeAnchor?: string;
  /** Base route prefix for docs links. Defaults to `"/docs"`. */
  readonly basePath?: string;
  /** Header brand/docs title override; defaults to `catalog.title`. */
  readonly brandTitle?: DocsLocalizedText;
  /** Optional brand mark rendered before the docs title. */
  readonly brandMark?: ReactNode;
  /** Active UI locale (`"zh"` | `"en"`). Defaults to `"zh"`. */
  readonly locale?: Locale;
  /** Called when the user switches locale. */
  readonly onLocaleChange?: (next: Locale) => void;
  /** Active theme (`"light"` | `"dark"`). */
  readonly theme?: DocsThemeMode;
  /** Called when the user toggles light/dark theme. */
  readonly onThemeChange?: (next: DocsThemeMode) => void;
  /** Same-origin or safe http(s) URL for the "Back to App" link. Defaults to `"/"`. */
  readonly appHref?: string;
  /** Optional click handler for "Back to App" (e.g. SPA router navigation). */
  readonly onBackToApp?: () => void;
  /** Called whenever the user navigates to a page or section anchor. */
  readonly onNavigate?: (target: DocsNavigationTarget) => void;
  /** Optional hook invoked when copying a section anchor link. */
  readonly onCopyAnchorLink?: (url: string, anchor: string) => void;
  /** Duration in milliseconds for the brief deep-link section highlight. Default `1800`. */
  readonly anchorHighlightMs?: number;
  /** Optional footer slot rendered beneath article content. */
  readonly footer?: ReactNode;
  readonly className?: string;
}

const DEFAULT_ANCHOR_HIGHLIGHT_MS = 1800;

function readWindowHashAnchor(): string | null {
  if (typeof window === 'undefined' || !window.location?.hash) {
    return null;
  }
  const raw = window.location.hash.replace(/^#+/, '').trim();
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function readDocumentTheme(): DocsThemeMode | null {
  if (typeof document !== 'undefined') {
    const attr = document.documentElement?.getAttribute('data-theme');
    if (attr === 'dark' || attr === 'light') {
      return attr;
    }
  }
  return null;
}

function parseSlugFromPathname(pathname: string, basePath: string): string | null {
  const cleanPath = pathname.replace(/\/+$/, '');
  const cleanBase = basePath.replace(/\/+$/, '');
  if (cleanPath === cleanBase) return '';
  if (!cleanPath.startsWith(`${cleanBase}/`)) return null;
  const rawSlug = cleanPath.slice(cleanBase.length + 1);
  try {
    return decodeURIComponent(rawSlug);
  } catch {
    return rawSlug;
  }
}

function findSectionElement(container: HTMLElement | null, anchor: string): HTMLElement | null {
  if (!anchor) return null;
  if (typeof document !== 'undefined' && typeof document.getElementById === 'function') {
    const byId = document.getElementById(anchor);
    if (byId && (!container || container.contains(byId))) {
      return byId;
    }
  }
  if (!container) return null;
  const nodes = container.querySelectorAll('[data-docs-section]');
  for (let i = 0; i < nodes.length; i += 1) {
    const candidate = nodes[i] as HTMLElement | undefined;
    if (candidate && candidate.getAttribute('id') === anchor) {
      return candidate;
    }
  }
  return null;
}

function isModifiedClick(event: MouseEvent<HTMLAnchorElement>): boolean {
  return (
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey ||
    (typeof event.button === 'number' && event.button !== 0)
  );
}

function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as { tagName?: string; isContentEditable?: boolean };
  if (el.isContentEditable) return true;
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

function DocsSourceBadgePill({
  badge,
  locale,
  compact = false,
}: {
  readonly badge: DocsSourceBadge;
  readonly locale: Locale;
  readonly compact?: boolean;
}) {
  const label = resolveDocsText(badge.label, locale).trim();
  if (!label) return null;

  const badgeText = resolveDocsText(badge.badgeText, locale).trim();
  const explicitTitle = resolveDocsText(badge.title, locale).trim();
  const tone = badge.tone ?? 'neutral';
  const safeHref = sanitizeDocsExternalHref(badge.href);
  const badgeClassName = compact
    ? `${styles.sourceBadge} ${styles.sourceBadgeCompact}`
    : styles.sourceBadge;

  if (safeHref) {
    const openSuffix = locale === 'zh' ? '（新窗口打开）' : ' (opens in new tab)';
    const accessibleLabel = explicitTitle
      ? `${explicitTitle}${openSuffix}`
      : badgeText
        ? `${badgeText}: ${label}${openSuffix}`
        : `${label}${openSuffix}`;

    return (
      <a
        href={safeHref}
        target="_blank"
        rel="noopener noreferrer"
        className={badgeClassName}
        data-docs-source-badge=""
        data-tone={tone}
        data-clickable="true"
        data-badge-id={badge.id}
        title={explicitTitle || label}
        aria-label={accessibleLabel}
      >
        {badgeText ? <span className={styles.sourceBadgeTag}>{badgeText}</span> : null}
        <span className={styles.sourceBadgeLabel}>{label}</span>
        <ExternalLink
          size={11}
          strokeWidth={1.85}
          className={styles.sourceBadgeExternalIcon}
          aria-hidden="true"
        />
      </a>
    );
  }

  return (
    <span
      className={badgeClassName}
      data-docs-source-badge=""
      data-tone={tone}
      data-clickable="false"
      data-badge-id={badge.id}
      title={explicitTitle || undefined}
    >
      {badgeText ? <span className={styles.sourceBadgeTag}>{badgeText}</span> : null}
      <span className={styles.sourceBadgeLabel}>{label}</span>
    </span>
  );
}

function DocsTableCellView({
  cell,
  locale,
}: {
  readonly cell: DocsTableCell;
  readonly locale: Locale;
}) {
  if (!isDocsTableStructuredCell(cell)) {
    return (
      <DocsInlineMathText
        text={resolveDocsText(cell, locale)}
        mathClassName={styles.inlineMath}
      />
    );
  }

  const rawText = resolveDocsText(cell.text, locale);
  const trimmedText = rawText.trim();
  const explicitTitle = resolveDocsText(cell.title, locale).trim();
  const safeHref = sanitizeDocsExternalHref(cell.href);
  const validBadges = (cell.badges ?? []).filter(
    (badge) => resolveDocsText(badge.label, locale).trim().length > 0,
  );
  const shouldRenderLink = Boolean(safeHref && (trimmedText || validBadges.length === 0));

  if (!shouldRenderLink && !trimmedText && validBadges.length === 0) {
    return null;
  }

  const openSuffix = locale === 'zh' ? '（新窗口打开）' : ' (opens in new tab)';

  return (
    <div className={styles.tableCellRich} data-docs-table-cell="structured">
      {shouldRenderLink && safeHref ? (
        <a
          href={safeHref}
          target="_blank"
          rel="noopener noreferrer"
          className={styles.tableCellLink}
          data-docs-table-link=""
          title={explicitTitle || trimmedText || safeHref}
          aria-label={
            explicitTitle
              ? `${explicitTitle}${openSuffix}`
              : `${trimmedText || safeHref}${openSuffix}`
          }
        >
          <span className={styles.tableCellLinkText}>
            {trimmedText ? (
              <DocsInlineMathText text={rawText} mathClassName={styles.inlineMath} />
            ) : (
              safeHref
            )}
          </span>
          <ExternalLink
            size={12}
            strokeWidth={1.85}
            className={styles.tableCellExternalIcon}
            aria-hidden="true"
          />
        </a>
      ) : trimmedText ? (
        <span className={styles.tableCellText} title={explicitTitle || undefined}>
          <DocsInlineMathText text={rawText} mathClassName={styles.inlineMath} />
        </span>
      ) : null}

      {validBadges.length > 0 ? (
        <div className={styles.tableCellBadges} data-docs-table-badges="">
          {validBadges.map((badge, badgeIdx) => (
            <DocsSourceBadgePill
              key={badge.id ?? `${badgeIdx}-${resolveDocsText(badge.label, locale)}`}
              badge={badge}
              locale={locale}
              compact
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function DocsBlockView({ block, locale }: { readonly block: DocsBlock; readonly locale: Locale }) {
  switch (block.type) {
    case 'paragraph':
      return (
        <p className={styles.paragraph}>
          <DocsInlineMathText
            text={resolveDocsText(block.text, locale)}
            mathClassName={styles.inlineMath}
          />
        </p>
      );

    case 'formula': {
      const label = resolveDocsText(block.label, locale);
      const caption = resolveDocsText(block.caption, locale);
      const formulaText =
        resolveDocsText(block.latex, locale) || resolveDocsText(block.expression, locale);
      const badgeText = block.language || (block.latex ? 'LaTeX' : '');
      return (
        <figure className={styles.formulaBlock} data-docs-block="formula">
          {(label || badgeText) && (
            <div className={styles.blockHeader}>
              {label ? <span className={styles.blockLabel}>{label}</span> : <span />}
              {badgeText ? <span className={styles.blockLang}>{badgeText}</span> : null}
            </div>
          )}
          <ScrollArea axis="horizontal" overscroll="contain" className={styles.horizontalScroll}>
            <DocsDisplayFormula
              formula={formulaText}
              className={styles.formulaMath}
              fallbackClassName={styles.formulaPre}
            />
          </ScrollArea>
          {caption ? (
            <figcaption className={styles.blockCaption}>
              <DocsInlineMathText text={caption} mathClassName={styles.inlineMath} />
            </figcaption>
          ) : null}
        </figure>
      );
    }

    case 'code': {
      const label = resolveDocsText(block.label, locale);
      const caption = resolveDocsText(block.caption, locale);
      return (
        <figure className={styles.codeBlock} data-docs-block="code">
          {(label || block.language) && (
            <div className={styles.blockHeader}>
              {label ? <span className={styles.blockLabel}>{label}</span> : <span />}
              {block.language ? <span className={styles.blockLang}>{block.language}</span> : null}
            </div>
          )}
          <ScrollArea axis="horizontal" overscroll="contain" className={styles.horizontalScroll}>
            <pre className={styles.codePre}>
              <code>{block.code}</code>
            </pre>
          </ScrollArea>
          {caption ? (
            <figcaption className={styles.blockCaption}>
              <DocsInlineMathText text={caption} mathClassName={styles.inlineMath} />
            </figcaption>
          ) : null}
        </figure>
      );
    }

    case 'table': {
      const caption = resolveDocsText(block.caption, locale);
      return (
        <div className={styles.tableWrap} data-docs-block="table">
          <ScrollArea axis="horizontal" overscroll="contain" className={styles.horizontalScroll}>
            <table className={styles.table}>
              {caption ? (
                <caption className={styles.tableCaption}>
                  <DocsInlineMathText text={caption} mathClassName={styles.inlineMath} />
                </caption>
              ) : null}
              <thead>
                <tr>
                  {block.headers.map((header, idx) => (
                    <th key={idx} scope="col">
                      <DocsInlineMathText
                        text={resolveDocsText(header, locale)}
                        mathClassName={styles.inlineMath}
                      />
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, rowIdx) => (
                  <tr key={rowIdx}>
                    {row.map((cell, cellIdx) => (
                      <td key={cellIdx}>
                        <DocsTableCellView cell={cell} locale={locale} />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollArea>
        </div>
      );
    }

    case 'callout': {
      const title = resolveDocsText(block.title, locale);
      const text = resolveDocsText(block.text, locale);
      const Icon =
        block.tone === 'warning' ? AlertTriangle : block.tone === 'tip' ? Lightbulb : Info;
      return (
        <aside
          className={styles.callout}
          data-docs-block="callout"
          data-tone={block.tone}
          role="note"
        >
          <span className={styles.calloutIcon} aria-hidden="true">
            <Icon size={15} strokeWidth={1.85} />
          </span>
          <div className={styles.calloutBody}>
            {title ? (
              <div className={styles.calloutTitle}>
                <DocsInlineMathText text={title} mathClassName={styles.inlineMath} />
              </div>
            ) : null}
            <p className={styles.calloutText}>
              <DocsInlineMathText text={text} mathClassName={styles.inlineMath} />
            </p>
          </div>
        </aside>
      );
    }

    case 'list': {
      const ListTag = block.ordered ? 'ol' : 'ul';
      return (
        <ListTag className={block.ordered ? styles.orderedList : styles.unorderedList}>
          {block.items.map((item, idx) => (
            <li key={idx}>
              <DocsInlineMathText
                text={resolveDocsText(item, locale)}
                mathClassName={styles.inlineMath}
              />
            </li>
          ))}
        </ListTag>
      );
    }

    case 'definitionList':
      return (
        <dl className={styles.definitionList} data-docs-block="definitionList">
          {block.items.map((item, idx) => (
            <div key={idx} className={styles.definitionRow}>
              <dt className={styles.definitionTerm}>
                <DocsInlineMathText
                  text={resolveDocsText(item.term, locale)}
                  mathClassName={styles.inlineMath}
                />
              </dt>
              <dd className={styles.definitionDesc}>
                <DocsInlineMathText
                  text={resolveDocsText(item.description, locale)}
                  mathClassName={styles.inlineMath}
                />
              </dd>
            </div>
          ))}
        </dl>
      );
  }
}

export function DocsSiteShell({
  catalog,
  activeSlug,
  activeAnchor,
  basePath = '/docs',
  brandTitle,
  brandMark,
  locale: controlledLocale,
  onLocaleChange,
  theme: controlledTheme,
  onThemeChange,
  appHref = '/',
  onBackToApp,
  onNavigate,
  onCopyAnchorLink,
  anchorHighlightMs = DEFAULT_ANCHOR_HIGHLIGHT_MS,
  footer,
  className,
}: DocsSiteShellProps) {
  const normalizedBasePath = useMemo(() => normalizeDocsBasePath(basePath), [basePath]);
  const safeAppHref = useMemo(() => sanitizeDocsAppHref(appHref), [appHref]);
  const reducedMotion = useEffectiveReducedMotion();

  const [internalLocale, setInternalLocale] = useState<Locale>(controlledLocale ?? 'zh');
  const locale = controlledLocale ?? internalLocale;
  const isZh = locale === 'zh';

  const [internalTheme, setInternalTheme] = useState<DocsThemeMode>(
    () => controlledTheme ?? 'light',
  );
  const theme = controlledTheme ?? internalTheme;

  // Sync uncontrolled theme after hydration so SSR and initial client render always match
  useEffect(() => {
    if (controlledTheme !== undefined) return;
    const docTheme = readDocumentTheme();
    if (docTheme) {
      setInternalTheme(docTheme);
    }
  }, [controlledTheme]);

  const [internalSlug, setInternalSlug] = useState<string>(
    () => activeSlug ?? findDocsPage(catalog)?.page.slug ?? '',
  );
  const resolvedEntry = useMemo(
    () => findDocsPage(catalog, activeSlug ?? internalSlug),
    [catalog, activeSlug, internalSlug],
  );
  const activePage = resolvedEntry?.page ?? null;
  const activeCategory = resolvedEntry?.category ?? null;

  const flatPages = useMemo(() => flattenDocsPages(catalog), [catalog]);
  const activePageIndex = useMemo(
    () => (activePage ? flatPages.findIndex((item) => item.page.slug === activePage.slug) : -1),
    [flatPages, activePage],
  );
  const prevEntry = activePageIndex > 0 ? flatPages[activePageIndex - 1] : null;
  const nextEntry =
    activePageIndex >= 0 && activePageIndex < flatPages.length - 1
      ? flatPages[activePageIndex + 1]
      : null;

  // Sidebar states: mobile drawer + per-category collapse
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [collapsedCategories, setCollapsedCategories] = useState<ReadonlySet<string>>(() => {
    const initial = new Set<string>();
    for (const cat of catalog.categories) {
      if (cat.defaultCollapsed) {
        initial.add(cat.id);
      }
    }
    return initial;
  });

  // Search & focus refs
  const searchInputId = useId();
  const searchListboxId = useId();
  const mobileDrawerId = useId();
  const searchContainerRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchOptionRefs = useRef<Array<HTMLAnchorElement | null>>([]);
  const mobileToggleRef = useRef<HTMLButtonElement>(null);
  const mobileCloseRef = useRef<HTMLButtonElement>(null);
  const mainViewportRef = useRef<HTMLDivElement>(null);
  const articleRef = useRef<HTMLElement>(null);
  const wasMobileNavOpenRef = useRef(false);
  const mountedRef = useRef(true);
  const reducedMotionRef = useRef(reducedMotion);
  reducedMotionRef.current = reducedMotion;
  const anchorHighlightMsRef = useRef(anchorHighlightMs);
  anchorHighlightMsRef.current = anchorHighlightMs;
  const prevRenderedSlugRef = useRef<string | null>(activePage?.slug ?? null);

  const [searchQuery, setSearchQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [activeResultIdx, setActiveResultIdx] = useState(0);

  // Anchor highlight & TOC state
  const [highlightedAnchor, setHighlightedAnchor] = useState<string | null>(null);
  const [activeTocAnchor, setActiveTocAnchor] = useState<string | null>(
    () => activeAnchor ?? activePage?.sections[0]?.anchor ?? null,
  );
  const [copiedAnchor, setCopiedAnchor] = useState<string | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingAnchorRef = useRef<{ readonly anchor: string; readonly focusTarget: boolean } | null>(
    null,
  );

  const searchResults = useMemo(
    () => searchDocsCatalog(catalog, searchQuery, locale, normalizedBasePath),
    [catalog, searchQuery, locale, normalizedBasePath],
  );

  // Keep active page's category expanded when navigating
  useEffect(() => {
    if (!activeCategory) return;
    setCollapsedCategories((prev) => {
      if (!prev.has(activeCategory.id)) return prev;
      const next = new Set(prev);
      next.delete(activeCategory.id);
      return next;
    });
  }, [activeCategory]);

  // Reset active search index when query changes
  useEffect(() => {
    setActiveResultIdx(0);
  }, [searchQuery, locale]);

  // Global keyboard shortcut (`/` or `⌘K` / `Ctrl+K`) focuses docs search cleanly
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
      return;
    }
    const handleGlobalKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const isCmdK =
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        typeof event.key === 'string' &&
        event.key.toLowerCase() === 'k';
      const isSlash =
        event.key === '/' &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !isEditableEventTarget(event.target);

      if (isCmdK || isSlash) {
        event.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select?.();
      }
    };
    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => {
      window.removeEventListener('keydown', handleGlobalKeyDown);
    };
  }, []);

  // Close search dropdown on outside pointer click (works for both mouse & touch)
  useEffect(() => {
    if (!searchOpen || typeof document === 'undefined') return;
    const handlePointerDown = (event: Event) => {
      const target = event.target as Node | null;
      if (searchContainerRef.current && target && !searchContainerRef.current.contains(target)) {
        setSearchOpen(false);
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
    };
  }, [searchOpen]);

  // Mobile drawer focus placement on open & focus restoration on close, plus Escape dismiss
  useEffect(() => {
    if (mobileNavOpen) {
      wasMobileNavOpenRef.current = true;
      mobileCloseRef.current?.focus();
    } else if (wasMobileNavOpenRef.current) {
      wasMobileNavOpenRef.current = false;
      mobileToggleRef.current?.focus();
    }
  }, [mobileNavOpen]);

  useEffect(() => {
    if (!mobileNavOpen || typeof window === 'undefined') return;
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        setMobileNavOpen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [mobileNavOpen]);

  // Cleanup highlight & copy timers on unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (highlightTimerRef.current !== null) {
        clearTimeout(highlightTimerRef.current);
      }
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const scrollAndHighlightAnchor = useCallback(
    (anchor: string, options?: { readonly focusTarget?: boolean }) => {
      const cleanAnchor = anchor.trim().replace(/^#+/, '');
      if (!cleanAnchor) return false;
      const targetEl = findSectionElement(articleRef.current, cleanAnchor);
      if (!targetEl) return false;

      if (typeof targetEl.scrollIntoView === 'function') {
        targetEl.scrollIntoView({
          behavior: reducedMotionRef.current ? 'auto' : 'smooth',
          block: 'start',
        });
      }
      if (options?.focusTarget && typeof targetEl.focus === 'function') {
        try {
          targetEl.focus({ preventScroll: true });
        } catch {
          targetEl.focus();
        }
      }

      setActiveTocAnchor(cleanAnchor);
      setHighlightedAnchor(cleanAnchor);

      if (highlightTimerRef.current !== null) {
        clearTimeout(highlightTimerRef.current);
      }
      const duration = Math.max(0, anchorHighlightMsRef.current);
      highlightTimerRef.current = setTimeout(() => {
        if (!mountedRef.current) return;
        setHighlightedAnchor((current) => (current === cleanAnchor ? null : current));
        highlightTimerRef.current = null;
      }, duration);

      return true;
    },
    [],
  );

  // Sync anchor deep-link on initial mount, slug change, or explicit activeAnchor change
  useEffect(() => {
    const pending = pendingAnchorRef.current;
    pendingAnchorRef.current = null;

    const candidateAnchor =
      pending?.anchor ??
      (activeAnchor ? activeAnchor.trim().replace(/^#+/, '') : null) ??
      readWindowHashAnchor();

    const slugChanged = prevRenderedSlugRef.current !== (activePage?.slug ?? null);
    prevRenderedSlugRef.current = activePage?.slug ?? null;

    if (candidateAnchor) {
      const matched = scrollAndHighlightAnchor(candidateAnchor, {
        focusTarget: pending?.focusTarget ?? false,
      });
      if (matched) return;
    }

    if (slugChanged) {
      const viewport = mainViewportRef.current;
      if (viewport && typeof viewport.scrollTo === 'function') {
        viewport.scrollTo({ top: 0, behavior: 'auto' });
      } else if (viewport) {
        viewport.scrollTop = 0;
      }
    }

    setActiveTocAnchor(activePage?.sections[0]?.anchor ?? null);
  }, [activePage?.slug, activeAnchor, scrollAndHighlightAnchor]);

  // Listen to browser hashchange events for deep-link jumps
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
      return;
    }
    const handleHashChange = () => {
      const anchor = readWindowHashAnchor();
      if (anchor) {
        scrollAndHighlightAnchor(anchor, { focusTarget: true });
      }
    };
    window.addEventListener('hashchange', handleHashChange);
    return () => {
      window.removeEventListener('hashchange', handleHashChange);
    };
  }, [scrollAndHighlightAnchor]);

  // Keep uncontrolled history.pushState navigation synchronized on browser Back/Forward (popstate)
  useEffect(() => {
    if (
      activeSlug !== undefined ||
      onNavigate !== undefined ||
      typeof window === 'undefined' ||
      typeof window.addEventListener !== 'function'
    ) {
      return;
    }
    const handlePopState = () => {
      const pathname = window.location?.pathname ?? '';
      const parsedSlug = parseSlugFromPathname(pathname, normalizedBasePath);
      const anchor = readWindowHashAnchor();
      if (parsedSlug !== null) {
        const nextEntry = findDocsPage(catalog, parsedSlug || undefined);
        if (nextEntry) {
          if (nextEntry.page.slug === prevRenderedSlugRef.current) {
            if (anchor) {
              scrollAndHighlightAnchor(anchor, { focusTarget: true });
            }
          } else {
            pendingAnchorRef.current = anchor ? { anchor, focusTarget: true } : null;
            setInternalSlug(nextEntry.page.slug);
          }
          return;
        }
      }
      if (anchor) {
        scrollAndHighlightAnchor(anchor, { focusTarget: true });
      }
    };
    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
    };
  }, [activeSlug, catalog, normalizedBasePath, onNavigate, scrollAndHighlightAnchor]);

  // Track visible section in right-hand TOC when IntersectionObserver is available
  useEffect(() => {
    if (
      !activePage ||
      activePage.sections.length === 0 ||
      typeof IntersectionObserver === 'undefined' ||
      !articleRef.current
    ) {
      return;
    }
    const sectionNodes: HTMLElement[] = [];
    for (const section of activePage.sections) {
      const el = findSectionElement(articleRef.current, section.anchor);
      if (el) sectionNodes.push(el);
    }
    if (sectionNodes.length === 0) return;

    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((entry) => entry.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        const topEntry = visible[0];
        const anchorId = topEntry?.target?.getAttribute('id');
        if (anchorId) {
          setActiveTocAnchor(anchorId);
        }
      },
      {
        rootMargin: '-72px 0px -65% 0px',
        threshold: 0,
      },
    );

    for (const node of sectionNodes) {
      observer.observe(node);
    }
    return () => {
      observer.disconnect();
    };
  }, [activePage]);

  const navigateToTarget = useCallback(
    (slug: string, anchor?: string, options?: { readonly focusTarget?: boolean }) => {
      const cleanAnchor = anchor?.trim().replace(/^#+/, '') || undefined;
      const url = buildDocsPath(normalizedBasePath, slug, cleanAnchor);
      const isSamePage = activePage?.slug === slug;
      const focusTarget = options?.focusTarget ?? Boolean(cleanAnchor);

      if (activeSlug === undefined) {
        setInternalSlug(slug);
      }
      setMobileNavOpen(false);

      if (cleanAnchor) {
        if (isSamePage) {
          scrollAndHighlightAnchor(cleanAnchor, { focusTarget });
        } else {
          pendingAnchorRef.current = { anchor: cleanAnchor, focusTarget };
        }
      } else {
        pendingAnchorRef.current = null;
      }

      if (onNavigate) {
        onNavigate({ slug, anchor: cleanAnchor, url });
      } else if (typeof window !== 'undefined' && typeof window.history?.pushState === 'function') {
        try {
          window.history.pushState(null, '', url);
        } catch {
          // Ignore synthetic or restricted history environments.
        }
      }
    },
    [activePage?.slug, activeSlug, normalizedBasePath, onNavigate, scrollAndHighlightAnchor],
  );

  const handleThemeToggle = useCallback(() => {
    const next: DocsThemeMode = theme === 'dark' ? 'light' : 'dark';
    if (controlledTheme === undefined) {
      setInternalTheme(next);
      if (typeof document !== 'undefined' && document.documentElement) {
        document.documentElement.setAttribute('data-theme', next);
      }
    }
    onThemeChange?.(next);
  }, [controlledTheme, onThemeChange, theme]);

  const handleLocaleToggle = useCallback(() => {
    const next: Locale = locale === 'zh' ? 'en' : 'zh';
    if (controlledLocale === undefined) {
      setInternalLocale(next);
    }
    onLocaleChange?.(next);
  }, [controlledLocale, locale, onLocaleChange]);

  const handleToggleCategory = useCallback((categoryId: string) => {
    setCollapsedCategories((prev) => {
      const next = new Set(prev);
      if (next.has(categoryId)) {
        next.delete(categoryId);
      } else {
        next.add(categoryId);
      }
      return next;
    });
  }, []);

  const handleSelectSearchResult = useCallback(
    (result: DocsSearchResult) => {
      setSearchOpen(false);
      setSearchQuery('');
      navigateToTarget(result.pageSlug, result.sectionAnchor);
    },
    [navigateToTarget],
  );

  const handleSearchKeyDown = useCallback(
    (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.key === 'Escape') {
        setSearchOpen(false);
        return;
      }
      if (!searchQuery.trim() || searchResults.length === 0) {
        return;
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setSearchOpen(true);
        const nextIdx = (activeResultIdx + 1) % searchResults.length;
        setActiveResultIdx(nextIdx);
        const optEl = searchOptionRefs.current[nextIdx];
        if (optEl && typeof optEl.scrollIntoView === 'function') {
          optEl.scrollIntoView({ block: 'nearest' });
        }
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        setSearchOpen(true);
        const nextIdx = (activeResultIdx - 1 + searchResults.length) % searchResults.length;
        setActiveResultIdx(nextIdx);
        const optEl = searchOptionRefs.current[nextIdx];
        if (optEl && typeof optEl.scrollIntoView === 'function') {
          optEl.scrollIntoView({ block: 'nearest' });
        }
      } else if (event.key === 'Enter') {
        event.preventDefault();
        const chosen = searchResults[activeResultIdx] ?? searchResults[0];
        if (chosen) {
          handleSelectSearchResult(chosen);
        }
      }
    },
    [activeResultIdx, handleSelectSearchResult, searchQuery, searchResults],
  );

  const handleCopyAnchor = useCallback(
    async (section: DocsSection) => {
      if (!activePage) return;
      const relativeUrl = buildDocsPath(normalizedBasePath, activePage.slug, section.anchor);
      let fullUrl = relativeUrl;
      if (
        typeof window !== 'undefined' &&
        window.location?.origin &&
        (window.location.origin.startsWith('http://') ||
          window.location.origin.startsWith('https://'))
      ) {
        fullUrl = `${window.location.origin}${relativeUrl}`;
      }

      let copiedOk = false;
      if (
        typeof navigator !== 'undefined' &&
        navigator.clipboard &&
        typeof navigator.clipboard.writeText === 'function'
      ) {
        try {
          await navigator.clipboard.writeText(fullUrl);
          copiedOk = true;
        } catch {
          copiedOk = false;
        }
      } else if (onCopyAnchorLink) {
        copiedOk = true;
      }

      if (!mountedRef.current || !copiedOk) {
        return;
      }

      onCopyAnchorLink?.(relativeUrl, section.anchor);
      setCopiedAnchor(section.anchor);
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        if (!mountedRef.current) return;
        setCopiedAnchor((current) => (current === section.anchor ? null : current));
        copyTimerRef.current = null;
      }, 1800);
    },
    [activePage, normalizedBasePath, onCopyAnchorLink],
  );

  const headerTitle = resolveDocsText(brandTitle ?? catalog.title, locale);
  const showSearchDropdown = searchOpen && searchQuery.trim().length > 0;
  const hasSearchListbox = showSearchDropdown && searchResults.length > 0;
  const activeOptionId =
    hasSearchListbox && searchResults[activeResultIdx]
      ? `${searchListboxId}-opt-${activeResultIdx}`
      : undefined;

  const sidebarContent = (
    <ScrollArea
      axis="vertical"
      overscroll="contain"
      className={styles.sidebarScroll}
      viewportClassName={styles.sidebarViewport}
    >
      <nav aria-label={isZh ? '文档目录' : 'Documentation navigation'} className={styles.navTree}>
        {catalog.categories.map((category) => {
          const isCollapsed = collapsedCategories.has(category.id);
          const catTitle = resolveDocsText(category.title, locale);
          return (
            <div key={category.id} className={styles.navCategory} data-docs-category={category.id}>
              <button
                type="button"
                className={styles.navCategoryToggle}
                aria-expanded={!isCollapsed}
                data-testid={`docs-category-toggle-${category.id}`}
                onClick={() => handleToggleCategory(category.id)}
              >
                {isCollapsed ? (
                  <ChevronRight size={13} strokeWidth={2} className={styles.navChevron} aria-hidden="true" />
                ) : (
                  <ChevronDown size={13} strokeWidth={2} className={styles.navChevron} aria-hidden="true" />
                )}
                <span className={styles.navCategoryTitle}>{catTitle}</span>
              </button>

              {!isCollapsed && (
                <ul className={styles.navPageList} role="list">
                  {category.pages.map((page) => {
                    const isActive = activePage?.slug === page.slug;
                    const pageUrl = buildDocsPath(normalizedBasePath, page.slug);
                    const pageLabel = resolveDocsText(page.title, locale);
                    return (
                      <li key={page.slug} className={styles.navPageItem}>
                        <a
                          href={pageUrl}
                          className={styles.navPageLink}
                          data-active={isActive ? 'true' : undefined}
                          data-testid={`docs-nav-page-${page.slug}`}
                          aria-current={isActive ? 'page' : undefined}
                          onClick={(event) => {
                            if (isModifiedClick(event)) return;
                            event.preventDefault();
                            navigateToTarget(page.slug);
                          }}
                        >
                          <span className={styles.navPageLabel}>{pageLabel}</span>
                        </a>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          );
        })}
      </nav>
    </ScrollArea>
  );

  return (
    <div
      className={[styles.root, className].filter(Boolean).join(' ')}
      data-docs-site-shell=""
      data-theme-mode={theme}
      data-reduced-motion={reducedMotion ? 'true' : 'false'}
    >
      <header className={styles.header}>
        <div className={styles.headerLeft}>
          <IconButton
            ref={mobileToggleRef}
            variant="ghost"
            size="md"
            className={styles.mobileMenuBtn}
            aria-label={isZh ? '切换文档导航' : 'Toggle documentation navigation'}
            aria-expanded={mobileNavOpen}
            aria-controls={mobileNavOpen ? mobileDrawerId : undefined}
            data-testid="docs-mobile-nav-toggle"
            onClick={() => setMobileNavOpen((prev) => !prev)}
          >
            {mobileNavOpen ? (
              <X size={16} strokeWidth={1.75} aria-hidden="true" />
            ) : (
              <Menu size={16} strokeWidth={1.75} aria-hidden="true" />
            )}
          </IconButton>

          <div className={styles.brand}>
            <span className={styles.brandMark} aria-hidden="true">
              {brandMark ?? <BookOpen size={15} strokeWidth={1.85} />}
            </span>
            <span className={styles.brandTitle}>{headerTitle}</span>
          </div>
        </div>

        <div className={styles.searchContainer} ref={searchContainerRef}>
          <div className={styles.searchInputWrap}>
            <Search size={15} strokeWidth={1.75} className={styles.searchIcon} aria-hidden="true" />
            <input
              ref={searchInputRef}
              id={searchInputId}
              type="search"
              role="combobox"
              aria-autocomplete="list"
              aria-expanded={showSearchDropdown}
              aria-controls={hasSearchListbox ? searchListboxId : undefined}
              aria-activedescendant={activeOptionId}
              aria-label={isZh ? '搜索文档、指标、公式' : 'Search docs, metrics, formulas'}
              placeholder={isZh ? '搜索指标、口径、公式…' : 'Search docs, metrics, formulas…'}
              value={searchQuery}
              data-testid="docs-search-input"
              className={styles.searchInput}
              onFocus={() => {
                if (searchQuery.trim()) setSearchOpen(true);
              }}
              onChange={(event) => {
                const next = event.target.value;
                setSearchQuery(next);
                setSearchOpen(next.trim().length > 0);
              }}
              onKeyDown={handleSearchKeyDown}
            />
            {searchQuery ? (
              <button
                type="button"
                className={styles.searchClearBtn}
                aria-label={isZh ? '清空搜索' : 'Clear search'}
                onClick={() => {
                  setSearchQuery('');
                  setSearchOpen(false);
                  searchInputRef.current?.focus();
                }}
              >
                <X size={13} strokeWidth={1.75} aria-hidden="true" />
              </button>
            ) : (
              <kbd className={styles.searchShortcutHint} aria-hidden="true">
                /
              </kbd>
            )}
          </div>

          {showSearchDropdown && (
            <div
              className={styles.searchDropdown}
              data-testid="docs-search-results"
            >
              {searchResults.length === 0 ? (
                <div className={styles.searchEmpty} role="status">
                  {isZh ? '未找到匹配的文档内容' : 'No matching documentation found'}
                </div>
              ) : (
                <ScrollArea
                  axis="vertical"
                  overscroll="contain"
                  className={styles.searchResultsScroll}
                >
                  <ul
                    id={searchListboxId}
                    role="listbox"
                    aria-label={isZh ? '搜索结果' : 'Search results'}
                    className={styles.searchResultList}
                  >
                    {searchResults.map((result, idx) => {
                      const isSelected = idx === activeResultIdx;
                      return (
                        <li
                          key={result.id}
                          role="none"
                          className={styles.searchResultRow}
                        >
                          <a
                            ref={(node) => {
                              searchOptionRefs.current[idx] = node;
                            }}
                            id={`${searchListboxId}-opt-${idx}`}
                            role="option"
                            aria-selected={isSelected}
                            tabIndex={-1}
                            href={result.url}
                            className={styles.searchResultLink}
                            data-selected={isSelected ? 'true' : undefined}
                            data-testid={`docs-search-result-${idx}`}
                            onMouseEnter={() => setActiveResultIdx(idx)}
                            onClick={(event) => {
                              if (isModifiedClick(event)) return;
                              event.preventDefault();
                              handleSelectSearchResult(result);
                            }}
                          >
                            <span className={styles.searchResultMeta}>
                              <span>{result.categoryTitle}</span>
                              <span aria-hidden="true">/</span>
                              <span>{result.pageTitle}</span>
                            </span>
                            {result.sectionTitle ? (
                              <span className={styles.searchResultHeading}>
                                {result.sectionTitle}
                              </span>
                            ) : null}
                            {result.snippet ? (
                              <span className={styles.searchResultSnippet}>{result.snippet}</span>
                            ) : null}
                          </a>
                        </li>
                      );
                    })}
                  </ul>
                </ScrollArea>
              )}
            </div>
          )}
        </div>

        <div className={styles.headerActions}>
          {onBackToApp ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className={styles.backBtn}
              data-testid="docs-back-to-app"
              onClick={onBackToApp}
            >
              <ArrowLeft size={14} strokeWidth={1.75} aria-hidden="true" />
              <span className={styles.backLabel}>{isZh ? '返回应用' : 'Back to App'}</span>
            </Button>
          ) : (
            <a href={safeAppHref} className={styles.backLink} data-testid="docs-back-to-app">
              <ArrowLeft size={14} strokeWidth={1.75} aria-hidden="true" />
              <span className={styles.backLabel}>{isZh ? '返回应用' : 'Back to App'}</span>
            </a>
          )}

          <div className={styles.actionDivider} aria-hidden="true" />

          <IconButton
            variant="ghost"
            size="md"
            className={styles.headerIconBtn}
            aria-label={
              theme === 'dark'
                ? isZh
                  ? '切换浅色主题'
                  : 'Switch to light theme'
                : isZh
                  ? '切换深色主题'
                  : 'Switch to dark theme'
            }
            data-testid="docs-theme-toggle"
            data-theme-mode={theme}
            onClick={handleThemeToggle}
          >
            {theme === 'dark' ? (
              <Sun size={15} strokeWidth={1.75} aria-hidden="true" />
            ) : (
              <Moon size={15} strokeWidth={1.75} aria-hidden="true" />
            )}
          </IconButton>

          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={styles.localeBtn}
            aria-label={isZh ? 'Switch language to English' : '切换语言为简体中文'}
            data-testid="docs-locale-toggle"
            data-locale={locale}
            onClick={handleLocaleToggle}
          >
            <Globe size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>{isZh ? 'EN' : '中文'}</span>
          </Button>
        </div>
      </header>

      <div className={styles.bodyGrid}>
        <aside className={styles.sidebar}>
          {sidebarContent}
        </aside>

        {mobileNavOpen && (
          <div className={styles.mobileDrawerLayer} data-testid="docs-mobile-drawer">
            <div
              className={styles.mobileBackdrop}
              aria-hidden="true"
              onClick={() => setMobileNavOpen(false)}
            />
            <aside
              id={mobileDrawerId}
              role="dialog"
              aria-modal="true"
              className={styles.mobileDrawer}
              aria-label={isZh ? '文档导航' : 'Docs navigation'}
            >
              <div className={styles.mobileDrawerHeader}>
                <div className={styles.brand}>
                  <span className={styles.brandMark} aria-hidden="true">
                    {brandMark ?? <BookOpen size={15} strokeWidth={1.85} />}
                  </span>
                  <span className={styles.mobileDrawerTitle}>{headerTitle}</span>
                </div>
                <IconButton
                  ref={mobileCloseRef}
                  variant="ghost"
                  size="md"
                  aria-label={isZh ? '关闭导航' : 'Close navigation'}
                  onClick={() => setMobileNavOpen(false)}
                >
                  <X size={16} strokeWidth={1.75} aria-hidden="true" />
                </IconButton>
              </div>
              {sidebarContent}
            </aside>
          </div>
        )}

        <ScrollArea
          axis="vertical"
          overscroll="auto"
          className={styles.mainScroll}
          viewportClassName={styles.mainViewport}
          viewportRef={mainViewportRef}
        >
          <main ref={articleRef} className={styles.article}>
            {activePage ? (
              <>
                <header className={styles.pageHeader}>
                  {activeCategory ? (
                    <div className={styles.pageCategoryEyebrow}>
                      {resolveDocsText(activeCategory.title, locale)}
                    </div>
                  ) : null}
                  <h1 className={styles.pageTitle}>{resolveDocsText(activePage.title, locale)}</h1>
                  {activePage.subtitle ? (
                    <p className={styles.pageSubtitle}>
                      <DocsInlineMathText
                        text={resolveDocsText(activePage.subtitle, locale)}
                        mathClassName={styles.inlineMath}
                      />
                    </p>
                  ) : null}
                  {activePage.description ? (
                    <p className={styles.pageDescription}>
                      <DocsInlineMathText
                        text={resolveDocsText(activePage.description, locale)}
                        mathClassName={styles.inlineMath}
                      />
                    </p>
                  ) : null}
                  {activePage.updatedAt ? (
                    <div className={styles.pageMeta}>
                      {isZh ? '最后更新：' : 'Last updated: '}
                      <time dateTime={activePage.updatedAt}>{activePage.updatedAt}</time>
                    </div>
                  ) : null}
                </header>

                <div className={styles.sectionList}>
                  {activePage.sections.map((section) => {
                    const isHighlighted = highlightedAnchor === section.anchor;
                    const isCopied = copiedAnchor === section.anchor;
                    const sectionTitle = resolveDocsText(section.title, locale);
                    const copyLabel = isZh
                      ? `复制「${sectionTitle}」锚点链接`
                      : `Copy anchor link for ${sectionTitle}`;
                    const validSourceBadges = (section.sourceBadges ?? []).filter(
                      (badge) => resolveDocsText(badge.label, locale).trim().length > 0,
                    );
                    const sourceBadgesPrefix =
                      section.sourceBadgesLabel !== undefined
                        ? resolveDocsText(section.sourceBadgesLabel, locale).trim()
                        : isZh
                          ? '数据来源'
                          : 'Sources';

                    return (
                      <section
                        key={section.anchor}
                        id={section.anchor}
                        tabIndex={-1}
                        className={styles.section}
                        data-docs-section={section.anchor}
                        data-highlighted={isHighlighted ? 'true' : undefined}
                      >
                        <div className={styles.sectionHeader}>
                          <h2 className={styles.sectionTitle}>{sectionTitle}</h2>
                          <IconButton
                            variant="ghost"
                            size="sm"
                            className={styles.copyAnchorBtn}
                            aria-label={copyLabel}
                            title={isCopied ? (isZh ? '已复制链接' : 'Link copied') : copyLabel}
                            data-testid={`docs-copy-anchor-${section.anchor}`}
                            data-copied={isCopied ? 'true' : undefined}
                            onClick={() => void handleCopyAnchor(section)}
                          >
                            {isCopied ? (
                              <Check size={14} strokeWidth={2} aria-hidden="true" />
                            ) : (
                              <Link2 size={14} strokeWidth={1.75} aria-hidden="true" />
                            )}
                          </IconButton>
                        </div>

                        {validSourceBadges.length > 0 ? (
                          <div
                            className={styles.sourceBadgesRow}
                            data-docs-source-badges={section.anchor}
                            role="group"
                            aria-label={sourceBadgesPrefix || (isZh ? '数据来源' : 'Sources')}
                          >
                            {sourceBadgesPrefix ? (
                              <span className={styles.sourceBadgesLabel}>{sourceBadgesPrefix}</span>
                            ) : null}
                            <div className={styles.sourceBadgesList}>
                              {validSourceBadges.map((badge, badgeIdx) => (
                                <DocsSourceBadgePill
                                  key={
                                    badge.id ??
                                    `${badgeIdx}-${resolveDocsText(badge.label, locale)}`
                                  }
                                  badge={badge}
                                  locale={locale}
                                />
                              ))}
                            </div>
                          </div>
                        ) : null}

                        {section.summary ? (
                          <p className={styles.sectionSummary}>
                            <DocsInlineMathText
                              text={resolveDocsText(section.summary, locale)}
                              mathClassName={styles.inlineMath}
                            />
                          </p>
                        ) : null}

                        <div className={styles.sectionBlocks}>
                          {section.blocks.map((block, idx) => (
                            <DocsBlockView key={idx} block={block} locale={locale} />
                          ))}
                        </div>
                      </section>
                    );
                  })}
                </div>

                {(prevEntry || nextEntry) && (
                  <nav
                    className={styles.pager}
                    aria-label={isZh ? '文档翻页' : 'Page navigation'}
                  >
                    {prevEntry ? (
                      <a
                        href={buildDocsPath(normalizedBasePath, prevEntry.page.slug)}
                        className={styles.pagerCard}
                        data-testid="docs-pager-prev"
                        onClick={(event) => {
                          if (isModifiedClick(event)) return;
                          event.preventDefault();
                          navigateToTarget(prevEntry.page.slug);
                        }}
                      >
                        <span className={styles.pagerLabel}>
                          <ArrowLeft size={13} strokeWidth={1.75} aria-hidden="true" />
                          <span>{isZh ? '上一篇' : 'Previous'}</span>
                        </span>
                        <span className={styles.pagerTitle}>
                          {resolveDocsText(prevEntry.page.title, locale)}
                        </span>
                      </a>
                    ) : (
                      <span />
                    )}

                    {nextEntry ? (
                      <a
                        href={buildDocsPath(normalizedBasePath, nextEntry.page.slug)}
                        className={`${styles.pagerCard} ${styles.pagerCardNext}`}
                        data-testid="docs-pager-next"
                        onClick={(event) => {
                          if (isModifiedClick(event)) return;
                          event.preventDefault();
                          navigateToTarget(nextEntry.page.slug);
                        }}
                      >
                        <span className={styles.pagerLabel}>
                          <span>{isZh ? '下一篇' : 'Next'}</span>
                          <ArrowRight size={13} strokeWidth={1.75} aria-hidden="true" />
                        </span>
                        <span className={styles.pagerTitle}>
                          {resolveDocsText(nextEntry.page.title, locale)}
                        </span>
                      </a>
                    ) : (
                      <span />
                    )}
                  </nav>
                )}

                {footer ? <div className={styles.articleFooter}>{footer}</div> : null}
              </>
            ) : (
              <div className={styles.emptyState}>
                {isZh ? '暂无可展示的文档页面。' : 'No documentation pages available.'}
              </div>
            )}
          </main>
        </ScrollArea>

        <aside className={styles.tocAside} aria-label={isZh ? '本页目录' : 'On this page'}>
          {activePage && activePage.sections.length > 0 ? (
            <ScrollArea
              axis="vertical"
              overscroll="contain"
              className={styles.tocScroll}
              viewportClassName={styles.tocViewport}
            >
              <div className={styles.tocTitle}>{isZh ? '本页目录' : 'On this page'}</div>
              <nav aria-label={isZh ? '本页章节导航' : 'On this page sections'}>
                <ul className={styles.tocList} role="list">
                  {activePage.sections.map((section) => {
                    const isActive = activeTocAnchor === section.anchor;
                    const url = buildDocsPath(normalizedBasePath, activePage.slug, section.anchor);
                    return (
                      <li key={section.anchor} className={styles.tocItem}>
                        <a
                          href={url}
                          className={styles.tocLink}
                          data-active={isActive ? 'true' : undefined}
                          data-testid={`docs-toc-link-${section.anchor}`}
                          aria-current={isActive ? 'location' : undefined}
                          onClick={(event) => {
                            if (isModifiedClick(event)) return;
                            event.preventDefault();
                            navigateToTarget(activePage.slug, section.anchor);
                          }}
                        >
                          {resolveDocsText(section.title, locale)}
                        </a>
                      </li>
                    );
                  })}
                </ul>
              </nav>
            </ScrollArea>
          ) : null}
        </aside>
      </div>

      <span className={styles.srOnly} role="status" aria-live="polite">
        {copiedAnchor
          ? isZh
            ? '锚点链接已复制到剪贴板'
            : 'Anchor link copied to clipboard'
          : ''}
      </span>
    </div>
  );
}

export default DocsSiteShell;
