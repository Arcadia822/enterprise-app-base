import type { Locale } from '@local-bi/contracts';

export type DocsLocalizedText =
  | string
  | {
      readonly zh: string;
      readonly en: string;
    };

export interface DocsParagraphBlock {
  readonly type: 'paragraph';
  readonly text: DocsLocalizedText;
}

export interface DocsFormulaBlock {
  readonly type: 'formula';
  /** LaTeX source expression rendered via KaTeX in display mode. */
  readonly latex?: DocsLocalizedText;
  /** Backward-compatible expression field rendered via KaTeX when `latex` is omitted. */
  readonly expression?: DocsLocalizedText;
  readonly label?: DocsLocalizedText;
  readonly language?: string;
  readonly caption?: DocsLocalizedText;
}

export interface DocsCodeBlock {
  readonly type: 'code';
  readonly code: string;
  readonly label?: DocsLocalizedText;
  readonly language?: string;
  readonly caption?: DocsLocalizedText;
}

export type DocsSourceBadgeTone = 'neutral' | 'accent' | 'info' | 'success' | 'warning';

export interface DocsSourceBadge {
  readonly id?: string;
  readonly label: DocsLocalizedText;
  readonly href?: string;
  readonly title?: DocsLocalizedText;
  readonly badgeText?: DocsLocalizedText;
  readonly tone?: DocsSourceBadgeTone;
}

export interface DocsTableBadgeCell {
  readonly badges: readonly DocsSourceBadge[];
  readonly text?: DocsLocalizedText;
  readonly href?: string;
  readonly title?: DocsLocalizedText;
}

export interface DocsTableRichCell {
  readonly text?: DocsLocalizedText;
  readonly href?: string;
  readonly title?: DocsLocalizedText;
  readonly badges?: readonly DocsSourceBadge[];
}

export type DocsTableCell = DocsLocalizedText | DocsTableBadgeCell | DocsTableRichCell;

export interface DocsTableBlock {
  readonly type: 'table';
  readonly caption?: DocsLocalizedText;
  readonly headers: readonly DocsLocalizedText[];
  readonly rows: readonly (readonly DocsTableCell[])[];
}

export type DocsCalloutTone = 'info' | 'tip' | 'warning';

export interface DocsCalloutBlock {
  readonly type: 'callout';
  readonly tone: DocsCalloutTone;
  readonly title?: DocsLocalizedText;
  readonly text: DocsLocalizedText;
}

export interface DocsListBlock {
  readonly type: 'list';
  readonly ordered?: boolean;
  readonly items: readonly DocsLocalizedText[];
}

export interface DocsDefinitionItem {
  readonly term: DocsLocalizedText;
  readonly description: DocsLocalizedText;
}

export interface DocsDefinitionListBlock {
  readonly type: 'definitionList';
  readonly items: readonly DocsDefinitionItem[];
}

export type DocsBlock =
  | DocsParagraphBlock
  | DocsFormulaBlock
  | DocsCodeBlock
  | DocsTableBlock
  | DocsCalloutBlock
  | DocsListBlock
  | DocsDefinitionListBlock;

export interface DocsSection {
  readonly anchor: string;
  readonly title: DocsLocalizedText;
  readonly summary?: DocsLocalizedText;
  readonly sourceBadgesLabel?: DocsLocalizedText;
  readonly sourceBadges?: readonly DocsSourceBadge[];
  readonly keywords?: readonly string[];
  readonly blocks: readonly DocsBlock[];
}

export interface DocsPage {
  readonly slug: string;
  readonly title: DocsLocalizedText;
  readonly subtitle?: DocsLocalizedText;
  readonly description?: DocsLocalizedText;
  readonly keywords?: readonly string[];
  readonly updatedAt?: string;
  readonly sections: readonly DocsSection[];
}

export interface DocsCategory {
  readonly id: string;
  readonly title: DocsLocalizedText;
  readonly description?: DocsLocalizedText;
  readonly defaultCollapsed?: boolean;
  readonly pages: readonly DocsPage[];
}

export interface DocsCatalog {
  readonly title: DocsLocalizedText;
  readonly subtitle?: DocsLocalizedText;
  readonly defaultSlug?: string;
  readonly categories: readonly DocsCategory[];
}

export type DocsThemeMode = 'light' | 'dark';

export interface DocsNavigationTarget {
  readonly slug: string;
  readonly anchor?: string;
  readonly url: string;
}

export interface DocsSearchResult {
  readonly id: string;
  readonly categoryId: string;
  readonly categoryTitle: string;
  readonly pageSlug: string;
  readonly pageTitle: string;
  readonly sectionAnchor?: string;
  readonly sectionTitle?: string;
  readonly snippet: string;
  readonly url: string;
  readonly score: number;
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const SAFE_ANCHOR_RAW_RE = /^[A-Za-z0-9_\-:.]+$/;
const HTTP_OR_HTTPS_PREFIX_RE = /^https?:\/\//i;

function isDocsLocalizedObject(
  value: unknown,
): value is { readonly zh: string; readonly en: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { zh?: unknown }).zh === 'string' &&
    typeof (value as { en?: unknown }).en === 'string'
  );
}

export function isDocsTableStructuredCell(
  cell: DocsTableCell,
): cell is DocsTableBadgeCell | DocsTableRichCell {
  return typeof cell === 'object' && cell !== null && !isDocsLocalizedObject(cell);
}

export function resolveDocsText(text: DocsLocalizedText | undefined, locale: Locale): string {
  if (text == null) return '';
  if (typeof text === 'string') return text;
  if (isDocsLocalizedObject(text)) {
    return locale === 'zh' ? text.zh : text.en;
  }
  return '';
}

/**
 * Strict fail-closed external URL sanitizer for documentation source badges and table links.
 * Permits ONLY absolute `https://` and `http://` URLs with a non-empty hostname and no embedded
 * credentials, control characters, internal whitespace, or backslashes.
 */
export function sanitizeDocsExternalHref(raw?: string): string | undefined {
  if (typeof raw !== 'string') return undefined;
  if (CONTROL_CHAR_RE.test(raw)) return undefined;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    /\s/.test(trimmed) ||
    trimmed.includes('\\') ||
    !HTTP_OR_HTTPS_PREFIX_RE.test(trimmed)
  ) {
    return undefined;
  }
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
      parsed.hostname.length > 0 &&
      !parsed.username &&
      !parsed.password
    ) {
      return parsed.toString();
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function normalizeDocsBasePath(basePath: unknown = '/docs'): string {
  if (typeof basePath !== 'string') return '/docs';
  const trimmed = basePath.trim();
  if (
    !trimmed ||
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    CONTROL_CHAR_RE.test(trimmed) ||
    /[?#\s\\]/.test(trimmed)
  ) {
    return '/docs';
  }
  try {
    const parsed = new URL(trimmed, 'https://same-origin.invalid');
    if (
      parsed.origin !== 'https://same-origin.invalid' ||
      !parsed.pathname.startsWith('/') ||
      parsed.pathname.startsWith('//')
    ) {
      return '/docs';
    }
    const withoutTrailing = parsed.pathname.replace(/\/+$/, '');
    return withoutTrailing || '/docs';
  } catch {
    return '/docs';
  }
}

export function sanitizeDocsAppHref(appHref: unknown = '/'): string {
  if (typeof appHref !== 'string') return '/';
  const trimmed = appHref.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || trimmed.includes('\\')) {
    return '/';
  }
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//')) {
      return '/';
    }
    try {
      const parsed = new URL(trimmed, 'https://same-origin.invalid');
      if (
        parsed.origin !== 'https://same-origin.invalid' ||
        !parsed.pathname.startsWith('/') ||
        parsed.pathname.startsWith('//')
      ) {
        return '/';
      }
      return `${parsed.pathname}${parsed.search}${parsed.hash}`;
    } catch {
      return '/';
    }
  }
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.hostname &&
      !parsed.username &&
      !parsed.password
    ) {
      return parsed.toString();
    }
  } catch {
    // Fall back fail-closed to root path.
  }
  return '/';
}

export function buildDocsPath(basePath: string, slug: string, anchor?: string): string {
  const normalizedBase = normalizeDocsBasePath(basePath);
  const rawSlug = typeof slug === 'string' ? slug : '';
  const cleanSlug = rawSlug
    .trim()
    .replace(/^\/+|\/+$/g, '')
    .split('/')
    .filter((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  const pathPart = cleanSlug ? `${normalizedBase}/${cleanSlug}` : normalizedBase;

  if (!anchor) {
    return pathPart;
  }
  const cleanAnchor = anchor.trim().replace(/^#+/, '');
  if (
    !cleanAnchor ||
    CONTROL_CHAR_RE.test(cleanAnchor) ||
    cleanAnchor.includes('#') ||
    cleanAnchor.includes('\\') ||
    /\s/.test(cleanAnchor)
  ) {
    return pathPart;
  }
  const encodedAnchor = SAFE_ANCHOR_RAW_RE.test(cleanAnchor)
    ? cleanAnchor
    : encodeURIComponent(cleanAnchor);
  return `${pathPart}#${encodedAnchor}`;
}

export function flattenDocsPages(
  catalog: DocsCatalog,
): readonly { readonly category: DocsCategory; readonly page: DocsPage }[] {
  const items: Array<{ readonly category: DocsCategory; readonly page: DocsPage }> = [];
  for (const category of catalog.categories) {
    for (const page of category.pages) {
      items.push({ category, page });
    }
  }
  return items;
}

export function findDocsPage(
  catalog: DocsCatalog,
  slug?: string,
): { readonly category: DocsCategory; readonly page: DocsPage } | null {
  const flat = flattenDocsPages(catalog);
  if (flat.length === 0) return null;

  const targetSlug = slug?.trim().replace(/^\/+|\/+$/g, '');
  if (targetSlug) {
    const exact = flat.find((entry) => entry.page.slug === targetSlug);
    if (exact) return exact;
  }

  if (catalog.defaultSlug) {
    const defaultMatch = flat.find((entry) => entry.page.slug === catalog.defaultSlug);
    if (defaultMatch) return defaultMatch;
  }

  return flat[0] ?? null;
}

function extractSourceBadgesSearchText(
  badges: readonly DocsSourceBadge[] | undefined,
  locale: Locale,
): string {
  if (!badges || badges.length === 0) return '';
  return badges
    .flatMap((badge) => [
      resolveDocsText(badge.label, locale),
      resolveDocsText(badge.badgeText, locale),
      resolveDocsText(badge.title, locale),
    ])
    .filter(Boolean)
    .join(' ');
}

function extractTableCellSearchText(cell: DocsTableCell, locale: Locale): string {
  if (!isDocsTableStructuredCell(cell)) {
    return resolveDocsText(cell, locale);
  }
  return [
    resolveDocsText(cell.text, locale),
    resolveDocsText(cell.title, locale),
    extractSourceBadgesSearchText(cell.badges, locale),
  ]
    .filter(Boolean)
    .join(' ');
}

function extractBlockSearchText(block: DocsBlock, locale: Locale): string {
  switch (block.type) {
    case 'paragraph':
      return resolveDocsText(block.text, locale);
    case 'formula':
      return [
        resolveDocsText(block.label, locale),
        resolveDocsText(block.latex, locale),
        resolveDocsText(block.expression, locale),
        resolveDocsText(block.caption, locale),
      ]
        .filter(Boolean)
        .join(' ');
    case 'code':
      return [
        resolveDocsText(block.label, locale),
        block.code,
        resolveDocsText(block.caption, locale),
      ]
        .filter(Boolean)
        .join(' ');
    case 'table':
      return [
        resolveDocsText(block.caption, locale),
        ...block.headers.map((h) => resolveDocsText(h, locale)),
        ...block.rows.flatMap((row) =>
          row.map((cell) => extractTableCellSearchText(cell, locale)),
        ),
      ]
        .filter(Boolean)
        .join(' ');
    case 'callout':
      return [resolveDocsText(block.title, locale), resolveDocsText(block.text, locale)]
        .filter(Boolean)
        .join(' ');
    case 'list':
      return block.items.map((item) => resolveDocsText(item, locale)).join(' ');
    case 'definitionList':
      return block.items
        .map(
          (item) =>
            `${resolveDocsText(item.term, locale)} ${resolveDocsText(item.description, locale)}`,
        )
        .join(' ');
  }
}

function buildSnippet(source: string, lowerTokens: readonly string[]): string {
  const normalized = source.replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  if (normalized.length <= 120) return normalized;

  const lower = normalized.toLowerCase();
  let matchIdx = -1;
  for (const token of lowerTokens) {
    const idx = lower.indexOf(token);
    if (idx >= 0 && (matchIdx === -1 || idx < matchIdx)) {
      matchIdx = idx;
    }
  }
  if (matchIdx <= 32) {
    return `${normalized.slice(0, 118).trimEnd()}…`;
  }
  const start = Math.max(0, matchIdx - 32);
  const slice = normalized.slice(start, start + 116).trim();
  return `${start > 0 ? '…' : ''}${slice}${start + 116 < normalized.length ? '…' : ''}`;
}

const DEFAULT_MAX_SEARCH_RESULTS = 40;

/**
 * Instant client-side search across categories, pages, sections, headings, formulas, and keywords.
 */
export function searchDocsCatalog(
  catalog: DocsCatalog,
  query: string,
  locale: Locale,
  basePath = '/docs',
  maxResults = DEFAULT_MAX_SEARCH_RESULTS,
): readonly DocsSearchResult[] {
  const trimmed = typeof query === 'string' ? query.trim() : '';
  if (!trimmed) return [];

  const tokens = trimmed
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return [];

  const results: DocsSearchResult[] = [];

  for (const category of catalog.categories) {
    const categoryTitle = resolveDocsText(category.title, locale);
    const categoryHaystack = `${categoryTitle} ${resolveDocsText(category.description, locale)}`.toLowerCase();

    for (const page of category.pages) {
      const pageTitle = resolveDocsText(page.title, locale);
      const pageSubtitle = resolveDocsText(page.subtitle, locale);
      const pageDescription = resolveDocsText(page.description, locale);
      const pageKeywords = (page.keywords ?? []).join(' ');
      const pageMetaHaystack = [
        categoryHaystack,
        pageTitle,
        pageSubtitle,
        pageDescription,
        pageKeywords,
      ]
        .join(' ')
        .toLowerCase();

      let matchedDirectSection = false;

      for (const section of page.sections) {
        const sectionTitle = resolveDocsText(section.title, locale);
        const sectionSummary = resolveDocsText(section.summary, locale);
        const sectionSourceBadgesLabel = resolveDocsText(section.sourceBadgesLabel, locale);
        const sectionSourceBadgesText = extractSourceBadgesSearchText(section.sourceBadges, locale);
        const sectionKeywords = (section.keywords ?? []).join(' ');
        const blocksText = section.blocks
          .map((block) => extractBlockSearchText(block, locale))
          .filter(Boolean)
          .join(' ');

        const sectionOwnHaystack = [
          sectionTitle,
          sectionSummary,
          sectionSourceBadgesLabel,
          sectionSourceBadgesText,
          sectionKeywords,
          section.anchor,
          blocksText,
        ]
          .join(' ')
          .toLowerCase();

        const sectionCombined = `${pageMetaHaystack} ${sectionOwnHaystack}`;
        if (!tokens.every((token) => sectionCombined.includes(token))) {
          continue;
        }
        // Only emit section-level hits when at least one token matches the section itself
        // so category/page-title queries emit a single clean page hit instead of flooding every section.
        if (!tokens.some((token) => sectionOwnHaystack.includes(token))) {
          continue;
        }

        matchedDirectSection = true;
        const lowerTitle = sectionTitle.toLowerCase();
        const lowerPageTitle = pageTitle.toLowerCase();
        const lowerKeywords = `${sectionKeywords} ${pageKeywords}`.toLowerCase();
        const lowerSourceBadges = sectionSourceBadgesText.toLowerCase();
        const lowerBlocks = blocksText.toLowerCase();

        let score = 12;
        for (const token of tokens) {
          if (lowerTitle.includes(token)) score += 32;
          if (lowerPageTitle.includes(token)) score += 18;
          if (lowerKeywords.includes(token)) score += 18;
          if (lowerSourceBadges.includes(token)) score += 16;
          if (lowerBlocks.includes(token)) score += 10;
        }

        const snippetSource =
          [blocksText, sectionSourceBadgesText].filter(Boolean).join(' ') ||
          sectionSummary ||
          pageDescription ||
          pageSubtitle;
        results.push({
          id: `${page.slug}#${section.anchor}`,
          categoryId: category.id,
          categoryTitle,
          pageSlug: page.slug,
          pageTitle,
          sectionAnchor: section.anchor,
          sectionTitle,
          snippet: buildSnippet(snippetSource, tokens),
          url: buildDocsPath(basePath, page.slug, section.anchor),
          score,
        });
      }

      if (!matchedDirectSection && tokens.every((token) => pageMetaHaystack.includes(token))) {
        let score = 15;
        const lowerPageTitle = pageTitle.toLowerCase();
        for (const token of tokens) {
          if (lowerPageTitle.includes(token)) score += 25;
        }
        results.push({
          id: page.slug,
          categoryId: category.id,
          categoryTitle,
          pageSlug: page.slug,
          pageTitle,
          snippet: buildSnippet(pageDescription || pageSubtitle || categoryTitle, tokens),
          url: buildDocsPath(basePath, page.slug),
          score,
        });
      }
    }
  }

  return results
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, Math.max(1, maxResults));
}
