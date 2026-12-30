import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  DocsSiteShell,
  buildDocsPath,
  findDocsPage,
  isDocsTableStructuredCell,
  normalizeDocsBasePath,
  parseInlineMathSegments,
  renderKatexToHtml,
  sanitizeDocsAppHref,
  sanitizeDocsExternalHref,
  searchDocsCatalog,
  type DocsCatalog,
  type DocsNavigationTarget,
  type DocsSourceBadge,
  type DocsTableCell,
} from '../src/docs/index.ts';
import {
  DocsSiteShell as AppShellDocsSiteShell,
  sanitizeDocsExternalHref as appShellSanitizeDocsExternalHref,
  searchDocsCatalog as appShellSearchDocsCatalog,
} from '../../app-shell/src/docs.ts';
import {
  sanitizeDocsExternalHref as biShellRootSanitizeDocsExternalHref,
} from '../src/index.ts';
import {
  AppSidebarFooter,
  AppSidebarFooterCollapsed,
  DocsMenuEntry,
  sanitizeDocsUrl,
} from '../src/components/AppSidebarFooter.tsx';
import { collectText, findByAttr, installMinimalDom, type MinimalElement } from './dom-harness.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '../../..');

const SAMPLE_CATALOG: DocsCatalog = {
  title: { zh: '指标与口径文档', en: 'Metrics & Rules Docs' },
  subtitle: { zh: '企业级数据口径中心', en: 'Enterprise Metric Definitions' },
  defaultSlug: 'overview',
  categories: [
    {
      id: 'core-metrics',
      title: { zh: '核心指标', en: 'Core Metrics' },
      pages: [
        {
          slug: 'overview',
          title: { zh: '经营总览口径', en: 'Executive Overview' },
          subtitle: { zh: '核心财务与增长指标', en: 'Core financial and growth KPIs' },
          updatedAt: '2026-12-20',
          keywords: ['kpi', 'finance'],
          sections: [
            {
              anchor: 'net-revenue',
              title: { zh: '净收入 (Net Revenue)', en: 'Net Revenue' },
              summary: { zh: '扣除退款后的确认收入', en: 'Recognized revenue net of refunds' },
              keywords: ['revenue', 'gmv'],
              blocks: [
                {
                  type: 'paragraph',
                  text: {
                    zh: '净收入反映报告期内扣除退款和折扣后的实际确认收入。',
                    en: 'Net revenue reflects recognized revenue after refunds and discounts.',
                  },
                },
                {
                  type: 'formula',
                  label: { zh: '计算公式', en: 'Formula' },
                  language: 'SQL',
                  expression: 'SUM(gross_amount - refund_amount - discount_amount)',
                  caption: { zh: '按财务记账日汇总', en: 'Aggregated by accounting date' },
                },
                {
                  type: 'callout',
                  tone: 'info',
                  title: { zh: '币种口径', en: 'Currency Scope' },
                  text: {
                    zh: '所有跨区订单均按当日汇率折算为本位币。',
                    en: 'Multi-region orders are converted at daily FX rates.',
                  },
                },
              ],
            },
            {
              anchor: 'gross-margin',
              title: { zh: '毛利率 (Gross Margin)', en: 'Gross Margin' },
              keywords: ['margin', 'profitability'],
              blocks: [
                {
                  type: 'formula',
                  label: { zh: '毛利率公式', en: 'Gross Margin Formula' },
                  expression: '(Net Revenue - COGS) / Net Revenue * 100%',
                },
                {
                  type: 'table',
                  caption: { zh: '字段映射', en: 'Field Mapping' },
                  headers: [
                    { zh: '字段', en: 'Field' },
                    { zh: '来源表', en: 'Source Table' },
                  ],
                  rows: [
                    ['net_revenue', 'mart_finance_daily'],
                    ['cogs_amount', 'mart_cost_daily'],
                  ],
                },
                {
                  type: 'callout',
                  tone: 'tip',
                  text: { zh: '分母为零时返回空值而非 0%。', en: 'Returns null when denominator is zero.' },
                },
                {
                  type: 'callout',
                  tone: 'warning',
                  text: { zh: '不含一次性资产减值。', en: 'Excludes one-time impairment charges.' },
                },
                {
                  type: 'list',
                  ordered: true,
                  items: [
                    { zh: '第一步：汇总净收入', en: 'Step 1: Aggregate net revenue' },
                    { zh: '第二步：扣除直接成本', en: 'Step 2: Subtract direct COGS' },
                  ],
                },
                {
                  type: 'definitionList',
                  items: [
                    {
                      term: { zh: 'COGS', en: 'COGS' },
                      description: { zh: '直接交付与基础设施成本', en: 'Direct delivery and infra cost' },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
    {
      id: 'governance',
      title: { zh: '数据治理', en: 'Data Governance' },
      pages: [
        {
          slug: 'freshness',
          title: { zh: '数据更新时效', en: 'Data Freshness SLA' },
          sections: [
            {
              anchor: 'daily-cutoff',
              title: { zh: '日结截止窗口', en: 'Daily Cutoff Window' },
              keywords: ['sla', 'cutoff', 'batch'],
              blocks: [
                {
                  type: 'code',
                  label: 'Schedule',
                  language: 'cron',
                  code: '0 19 * * * # Asia/Shanghai',
                },
              ],
            },
          ],
        },
      ],
    },
  ],
};

async function flushTimers(ms = 20): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function findReactProps(el: unknown): Record<string, unknown> | undefined {
  if (!el || typeof el !== 'object') return undefined;
  const key = Object.keys(el as Record<string, unknown>).find((k) =>
    k.startsWith('__reactProps$'),
  );
  return key ? ((el as Record<string, unknown>)[key] as Record<string, unknown>) : undefined;
}

function setInputValue(input: MinimalElement, nextValue: string): void {
  input.value = nextValue;
  input.setAttribute('value', nextValue);
  const props = findReactProps(input);
  const onChange = props?.onChange as ((event: { target: { value: string } }) => void) | undefined;
  if (onChange) {
    onChange({ target: { value: nextValue } });
  } else {
    input.dispatchEvent({ type: 'input', bubbles: true });
  }
}

function pressKey(el: MinimalElement, key: string): void {
  const props = findReactProps(el);
  const onKeyDown = props?.onKeyDown as
    | ((event: { key: string; preventDefault: () => void }) => void)
    | undefined;
  if (onKeyDown) {
    onKeyDown({ key, preventDefault() {} });
  }
}

let activeRoot: Root | null = null;
let activeCleanup: (() => void) | null = null;

afterEach(async () => {
  if (activeRoot) {
    await act(async () => {
      activeRoot?.unmount();
    });
    activeRoot = null;
  }
  activeCleanup?.();
  activeCleanup = null;
});

describe('DocsSiteShell & @local-bi/app-shell/docs', () => {
  test('re-exports cleanly from @local-bi/app-shell/docs and exposes pure catalog/search helpers', () => {
    assert.equal(AppShellDocsSiteShell, DocsSiteShell);
    assert.equal(appShellSearchDocsCatalog, searchDocsCatalog);

    const biShellPkg = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'packages/bi-shell/package.json'), 'utf8'),
    ) as { exports: Record<string, string> };
    const appShellPkg = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'packages/app-shell/package.json'), 'utf8'),
    ) as { exports: Record<string, string> };

    assert.equal(biShellPkg.exports['./docs'], './src/docs/index.ts');
    assert.equal(appShellPkg.exports['./docs'], './src/docs.ts');

    assert.equal(buildDocsPath('/docs', 'overview', 'gross-margin'), '/docs/overview#gross-margin');
    assert.equal(buildDocsPath('/docs', '../admin/secret'), '/docs/admin/secret');
    assert.equal(normalizeDocsBasePath('/docs?foo=1'), '/docs');
    assert.equal(sanitizeDocsAppHref('/..//evil.com'), '/');
    assert.equal(sanitizeDocsAppHref('/.//evil.com'), '/');
    assert.equal(findDocsPage(SAMPLE_CATALOG, 'freshness')?.page.slug, 'freshness');

    // Search across formulas, keywords, headings, and categories
    const formulaHits = searchDocsCatalog(SAMPLE_CATALOG, 'COGS', 'en');
    assert.equal(formulaHits.length, 1);
    assert.equal(formulaHits[0]?.pageSlug, 'overview');
    assert.equal(formulaHits[0]?.sectionAnchor, 'gross-margin');
    assert.equal(formulaHits[0]?.url, '/docs/overview#gross-margin');

    const keywordHits = searchDocsCatalog(SAMPLE_CATALOG, 'cutoff', 'zh');
    assert.equal(keywordHits.length, 1);
    assert.equal(keywordHits[0]?.url, '/docs/freshness#daily-cutoff');
  });

  test('renders all rich block types, deterministic section IDs, TOC, and nav tree via SSR', () => {
    const html = renderToStaticMarkup(
      React.createElement(DocsSiteShell, {
        catalog: SAMPLE_CATALOG,
        activeSlug: 'overview',
        locale: 'en',
        theme: 'light',
      }),
    );

    // Header & controls
    assert.ok(html.includes('Metrics &amp; Rules Docs'));
    assert.ok(html.includes('data-testid="docs-mobile-nav-toggle"'));
    assert.equal(html.includes('docs-sidebar-collapse-toggle'), false);
    assert.equal(html.includes('data-sidebar-collapsed'), false);
    assert.ok(html.includes('data-testid="docs-search-input"'));
    assert.ok(html.includes('data-testid="docs-back-to-app"'));
    assert.ok(html.includes('data-testid="docs-theme-toggle"'));
    assert.ok(html.includes('data-testid="docs-locale-toggle"'));

    // Deterministic section IDs & copy-anchor buttons
    assert.ok(html.includes('id="net-revenue"'));
    assert.ok(html.includes('id="gross-margin"'));
    assert.ok(html.includes('data-testid="docs-copy-anchor-net-revenue"'));
    assert.ok(html.includes('data-testid="docs-copy-anchor-gross-margin"'));

    // Rich blocks: paragraph, formula, table, callout (info/tip/warning), list, definitionList
    assert.ok(html.includes('data-docs-block="formula"'));
    assert.ok(html.includes('data-docs-block="table"'));
    assert.ok(html.includes('data-tone="info"'));
    assert.ok(html.includes('data-tone="tip"'));
    assert.ok(html.includes('data-tone="warning"'));
    assert.ok(html.includes('data-docs-block="definitionList"'));
    assert.ok(html.includes('<ol '));

    // Right-hand TOC links
    assert.ok(html.includes('On this page'));
    assert.ok(html.includes('data-testid="docs-toc-link-net-revenue"'));
    assert.ok(html.includes('data-testid="docs-toc-link-gross-margin"'));
  });

  test('supports instant search filtering, keyboard navigation jump, collapsible nav tree, and theme/locale toggles', async () => {
    const dom = installMinimalDom({ lang: 'zh' });
    activeCleanup = dom.cleanup;

    const navigated: DocsNavigationTarget[] = [];
    const themeChanges: string[] = [];
    const localeChanges: string[] = [];
    let backClicked = 0;

    activeRoot = createRoot(dom.rootContainer as unknown as Element);
    await act(async () => {
      activeRoot?.render(
        React.createElement(DocsSiteShell, {
          catalog: SAMPLE_CATALOG,
          locale: 'zh',
          theme: 'light',
          onNavigate: (target) => navigated.push(target),
          onThemeChange: (next) => themeChanges.push(next),
          onLocaleChange: (next) => localeChanges.push(next),
          onBackToApp: () => {
            backClicked += 1;
          },
        }),
      );
    });

    // Collapsible category tree
    const catToggle = findByAttr(dom.rootContainer, 'data-testid', 'docs-category-toggle-governance')[0];
    assert.ok(catToggle);
    assert.equal(catToggle.getAttribute('aria-expanded'), 'true');
    assert.equal(findByAttr(dom.rootContainer, 'data-testid', 'docs-nav-page-freshness').length, 1);

    await act(async () => {
      catToggle.dispatchEvent({ type: 'click', bubbles: true });
    });
    assert.equal(catToggle.getAttribute('aria-expanded'), 'false');
    assert.equal(findByAttr(dom.rootContainer, 'data-testid', 'docs-nav-page-freshness').length, 0);

    // Search filtering & clicking result jumps straight to /docs/:slug#anchor
    const searchInput = findByAttr(dom.rootContainer, 'data-testid', 'docs-search-input')[0];
    assert.ok(searchInput);

    await act(async () => {
      setInputValue(searchInput, 'cutoff');
    });

    const firstResult = findByAttr(dom.rootContainer, 'data-testid', 'docs-search-result-0')[0];
    assert.ok(firstResult, 'Expected matching search result for "cutoff"');
    assert.equal(firstResult.getAttribute('href'), '/docs/freshness#daily-cutoff');

    await act(async () => {
      firstResult.dispatchEvent({ type: 'click', bubbles: true });
    });

    assert.equal(navigated.length, 1);
    assert.deepEqual(navigated[0], {
      slug: 'freshness',
      anchor: 'daily-cutoff',
      url: '/docs/freshness#daily-cutoff',
    });
    // Navigating to a page inside a collapsed category auto-expands that category
    assert.equal(
      findByAttr(dom.rootContainer, 'data-testid', 'docs-nav-page-freshness').length,
      1,
    );

    // Keyboard ArrowDown + Enter on search input jumps directly to /docs/overview#gross-margin
    await act(async () => {
      setInputValue(searchInput, 'COGS');
    });
    assert.equal(findByAttr(dom.rootContainer, 'data-testid', 'docs-search-result-0').length, 1);
    await act(async () => {
      pressKey(searchInput, 'Enter');
    });
    assert.deepEqual(navigated[1], {
      slug: 'overview',
      anchor: 'gross-margin',
      url: '/docs/overview#gross-margin',
    });

    // Desktop does NOT render sidebar collapse toggle or data-sidebar-collapsed attribute
    assert.equal(
      findByAttr(dom.rootContainer, 'data-testid', 'docs-sidebar-collapse-toggle').length,
      0,
    );
    const shellRoot = findByAttr(dom.rootContainer, 'data-docs-site-shell', '')[0];
    assert.ok(shellRoot);
    assert.equal(shellRoot.getAttribute('data-sidebar-collapsed'), null);

    // Mobile drawer toggle (< 840px) remains intact and opens/closes the mobile drawer
    const mobileNavToggle = findByAttr(
      dom.rootContainer,
      'data-testid',
      'docs-mobile-nav-toggle',
    )[0];
    assert.ok(mobileNavToggle);
    assert.equal(mobileNavToggle.getAttribute('aria-expanded'), 'false');
    assert.equal(findByAttr(dom.rootContainer, 'data-testid', 'docs-mobile-drawer').length, 0);

    await act(async () => {
      mobileNavToggle.dispatchEvent({ type: 'click', bubbles: true });
    });
    assert.equal(mobileNavToggle.getAttribute('aria-expanded'), 'true');
    assert.equal(findByAttr(dom.rootContainer, 'data-testid', 'docs-mobile-drawer').length, 1);

    await act(async () => {
      mobileNavToggle.dispatchEvent({ type: 'click', bubbles: true });
    });
    assert.equal(mobileNavToggle.getAttribute('aria-expanded'), 'false');
    assert.equal(findByAttr(dom.rootContainer, 'data-testid', 'docs-mobile-drawer').length, 0);

    // Theme, locale, and Back to App controls
    const themeBtn = findByAttr(dom.rootContainer, 'data-testid', 'docs-theme-toggle')[0];
    const localeBtn = findByAttr(dom.rootContainer, 'data-testid', 'docs-locale-toggle')[0];
    const backBtn = findByAttr(dom.rootContainer, 'data-testid', 'docs-back-to-app')[0];
    assert.ok(themeBtn && localeBtn && backBtn);

    await act(async () => {
      themeBtn.dispatchEvent({ type: 'click', bubbles: true });
      localeBtn.dispatchEvent({ type: 'click', bubbles: true });
      backBtn.dispatchEvent({ type: 'click', bubbles: true });
    });

    assert.deepEqual(themeChanges, ['dark']);
    assert.deepEqual(localeChanges, ['en']);
    assert.equal(backClicked, 1);
  });

  test('scrolls smoothly and briefly highlights target #anchor on mount & hashchange, and uses auto scroll under reduced motion', async () => {
    const dom = installMinimalDom({ lang: 'en' });
    activeCleanup = dom.cleanup;

    const scrollCalls: Array<{ id: string; behavior?: string }> = [];
    const origCreateElement = dom.document.createElement.bind(dom.document);
    dom.document.createElement = (tag: string) => {
      const el = origCreateElement(tag);
      (el as unknown as { scrollIntoView?: (opts?: { behavior?: string }) => void }).scrollIntoView =
        (opts) => {
          scrollCalls.push({ id: el.getAttribute('id') ?? '', behavior: opts?.behavior });
        };
      return el;
    };

    (dom.window.location as Record<string, unknown>).hash = '#gross-margin';

    activeRoot = createRoot(dom.rootContainer as unknown as Element);
    await act(async () => {
      activeRoot?.render(
        React.createElement(DocsSiteShell, {
          catalog: SAMPLE_CATALOG,
          activeSlug: 'overview',
          locale: 'en',
          anchorHighlightMs: 40,
        }),
      );
    });

    const grossSection = findByAttr(dom.rootContainer, 'data-docs-section', 'gross-margin')[0];
    assert.ok(grossSection);
    assert.equal(grossSection.getAttribute('data-highlighted'), 'true');
    assert.equal(scrollCalls.length, 1);
    assert.deepEqual(scrollCalls[0], { id: 'gross-margin', behavior: 'smooth' });

    // Highlight clears automatically after brief duration
    await act(async () => {
      await flushTimers(60);
    });
    assert.equal(grossSection.getAttribute('data-highlighted'), null);

    // Enable reduced motion via document attribute and fire hashchange -> must use behavior: 'auto'
    dom.document.documentElement.setAttribute('data-reduce-motion', 'true');
    await act(async () => {
      activeRoot?.render(
        React.createElement(DocsSiteShell, {
          catalog: SAMPLE_CATALOG,
          activeSlug: 'overview',
          locale: 'en',
          anchorHighlightMs: 40,
        }),
      );
    });

    (dom.window.location as Record<string, unknown>).hash = '#net-revenue';
    await act(async () => {
      (dom.window.dispatchEvent as (ev: { type: string }) => void)({ type: 'hashchange' });
    });

    const netSection = findByAttr(dom.rootContainer, 'data-docs-section', 'net-revenue')[0];
    assert.ok(netSection);
    assert.equal(netSection.getAttribute('data-highlighted'), 'true');
    assert.deepEqual(scrollCalls[scrollCalls.length - 1], { id: 'net-revenue', behavior: 'auto' });

    // Copy anchor link invokes callback and updates aria-live status
    const copied: Array<{ url: string; anchor: string }> = [];
    await act(async () => {
      activeRoot?.render(
        React.createElement(DocsSiteShell, {
          catalog: SAMPLE_CATALOG,
          activeSlug: 'overview',
          locale: 'en',
          onCopyAnchorLink: (url, anchor) => copied.push({ url, anchor }),
        }),
      );
    });
    const copyBtn = findByAttr(dom.rootContainer, 'data-testid', 'docs-copy-anchor-net-revenue')[0];
    assert.ok(copyBtn);
    await act(async () => {
      copyBtn.dispatchEvent({ type: 'click', bubbles: true });
    });
    assert.deepEqual(copied, [{ url: '/docs/overview#net-revenue', anchor: 'net-revenue' }]);
    assert.equal(copyBtn.getAttribute('data-copied'), 'true');
    assert.ok(collectText(dom.rootContainer).includes('Anchor link copied'));
  });
});

describe('AppSidebarFooter same-origin docsUrl support & fail-closed sanitization', () => {
  test('sanitizeDocsUrl accepts same-origin /docs paths and http(s) URLs while rejecting //evil.com and javascript:', () => {
    assert.deepEqual(sanitizeDocsUrl('/docs'), { href: '/docs', isSameOrigin: true });
    assert.deepEqual(sanitizeDocsUrl('/docs/overview#gross-margin'), {
      href: '/docs/overview#gross-margin',
      isSameOrigin: true,
    });
    assert.deepEqual(sanitizeDocsUrl('https://docs.example.com/guide'), {
      href: 'https://docs.example.com/guide',
      isSameOrigin: false,
    });
    assert.deepEqual(sanitizeDocsUrl('http://127.0.0.1:4173/docs'), {
      href: 'http://127.0.0.1:4173/docs',
      isSameOrigin: false,
    });

    for (const bad of [
      '',
      '   ',
      '//evil.com',
      '//evil.com/docs',
      '///evil.com/docs',
      '/..//evil.com',
      '/.//evil.com/docs',
      '/docs/..//evil.com',
      '/\\evil.com',
      'javascript:alert(1)',
      'JAVASCRIPT:alert(document.domain)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      'https://user:pass@docs.example.com/',
      '/docs\r\nInjected: 1',
      'docs/no-leading-slash',
    ]) {
      assert.equal(sanitizeDocsUrl(bad), null, `sanitizeDocsUrl must reject: ${JSON.stringify(bad)}`);
    }
  });

  test('DocsMenuEntry renders same-origin /docs cleanly and fails closed on unsafe URLs', () => {
    const sameOriginHtml = renderToStaticMarkup(
      React.createElement(DocsMenuEntry, {
        locale: 'zh',
        docsUrl: '/docs',
      }),
    );
    assert.ok(sameOriginHtml.includes('<a '));
    assert.ok(sameOriginHtml.includes('data-testid="sidebar-docs-link"'));
    assert.ok(sameOriginHtml.includes('data-docs-link-mode="same-origin"'));
    assert.ok(sameOriginHtml.includes('href="/docs"'));
    assert.ok(sameOriginHtml.includes('target="_blank"'));
    assert.ok(sameOriginHtml.includes('rel="noopener noreferrer"'));
    assert.ok(sameOriginHtml.includes('文档'));
    const legacyZhDocsLabel = '\u4f7f\u7528\u6587\u6863';
    assert.equal(sameOriginHtml.includes(legacyZhDocsLabel), false);

    // With SPA onNavigate handler, same-origin /docs navigates cleanly without forced target="_blank"
    const spaHtml = renderToStaticMarkup(
      React.createElement(DocsMenuEntry, {
        locale: 'en',
        docsUrl: '/docs/overview#gross-margin',
        onNavigate: () => {},
      }),
    );
    assert.ok(spaHtml.includes('href="/docs/overview#gross-margin"'));
    assert.ok(spaHtml.includes('data-docs-link-mode="same-origin"'));
    assert.equal(spaHtml.includes('target="_blank"'), false);
    assert.ok(spaHtml.includes('Docs'));
    assert.equal(spaHtml.includes('Documentation'), false);

    // External URL always enforces target="_blank" and rel="noopener noreferrer"
    const externalHtml = renderToStaticMarkup(
      React.createElement(DocsMenuEntry, {
        locale: 'en',
        docsUrl: 'https://docs.example.org/metrics',
        onNavigate: () => {},
      }),
    );
    assert.ok(externalHtml.includes('data-docs-link-mode="external"'));
    assert.ok(externalHtml.includes('target="_blank"'));
    assert.ok(externalHtml.includes('rel="noopener noreferrer"'));

    // Fail-closed on protocol-relative //evil.com, dot-segment /..//evil.com, and javascript:alert(1)
    assert.equal(
      renderToStaticMarkup(
        React.createElement(DocsMenuEntry, { locale: 'en', docsUrl: '//evil.com' }),
      ),
      '',
    );
    assert.equal(
      renderToStaticMarkup(
        React.createElement(DocsMenuEntry, { locale: 'en', docsUrl: '/..//evil.com' }),
      ),
      '',
    );
    assert.equal(
      renderToStaticMarkup(
        React.createElement(DocsMenuEntry, { locale: 'en', docsUrl: 'javascript:alert(1)' }),
      ),
      '',
    );
  });

  test('DocsMenuEntry skips SPA onNavigate on modified clicks (Cmd/Ctrl) or openSameOriginInNewTab=true', async () => {
    const dom = installMinimalDom({ lang: 'en' });
    activeCleanup = dom.cleanup;

    const navigated: string[] = [];
    activeRoot = createRoot(dom.rootContainer as unknown as Element);

    await act(async () => {
      activeRoot?.render(
        React.createElement(DocsMenuEntry, {
          locale: 'en',
          docsUrl: '/docs',
          onNavigate: (url) => navigated.push(url),
        }),
      );
    });

    const link = findByAttr(dom.rootContainer, 'data-testid', 'sidebar-docs-link')[0];
    assert.ok(link);

    // Cmd+click (metaKey: true) must NOT fire SPA onNavigate
    const props = findReactProps(link);
    const onClick = props?.onClick as ((ev: Record<string, unknown>) => void) | undefined;
    assert.ok(onClick);
    await act(async () => {
      onClick({ metaKey: true, ctrlKey: false, shiftKey: false, altKey: false, button: 0, preventDefault() {} });
    });
    assert.equal(navigated.length, 0);

    // Normal left click fires SPA onNavigate cleanly
    let prevented = false;
    await act(async () => {
      onClick({
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        button: 0,
        preventDefault() {
          prevented = true;
        },
      });
    });
    assert.equal(prevented, true);
    assert.deepEqual(navigated, ['/docs']);
  });

  test('AppSidebarFooter keeps docs entry strictly inside the user menu popover (never a top-level sidebar button)', () => {
    const footerHtml = renderToStaticMarkup(
      React.createElement(AppSidebarFooter, {
        brandName: 'Acme BI',
        locale: 'en',
        onLocaleChange: () => {},
        user: { displayName: 'Jordan Lee', email: 'jordan@acme.test' },
        appearance: 'light',
        onAppearanceChange: () => {},
        onOpenSettings: () => {},
        docsUrl: '/docs',
      }),
    );
    assert.ok(footerHtml.includes('data-user-menu=""'));
    // Closed popover means docs link is NOT rendered in the main sidebar surface
    assert.equal(footerHtml.includes('sidebar-docs-link'), false);
    // Reference-matched deep-teal AI Agent promo card banner with business copy (ZERO MCP jargon)
    assert.ok(footerHtml.includes('Connect My AI Agent'));
    assert.ok(footerHtml.includes('Ask questions, verify metrics, and get instant insights right inside your AI assistant.'));
    assert.ok(footerHtml.includes('Connect Now'));
    assert.equal(footerHtml.includes('MCP'), false, 'Agent banner subtitle must stay plain business copy');
    assert.equal(footerHtml.includes('agentBannerBadge'), false, 'Must not render cramped boxed icon next to banner title');

    // Collapsed sidebar Agent button uses dedicated themed style & updated label
    const collapsedZh = renderToStaticMarkup(
      React.createElement(AppSidebarFooterCollapsed, {
        brandName: 'Acme BI',
        locale: 'zh',
        onOpenSettings: () => {},
      }),
    );
    assert.ok(collapsedZh.includes('data-agent-access-banner=""'));
    assert.ok(collapsedZh.includes('接入我的 AI Agent · Acme BI'));

    const footerCss = fs.readFileSync(
      path.join(REPO_ROOT, 'packages/bi-shell/src/components/AppSidebarFooter.module.css'),
      'utf8',
    );
    assert.ok(footerCss.includes('.agentBannerWatermark'));
    assert.ok(footerCss.includes('.agentBannerSubtitle'));
    assert.ok(footerCss.includes('.agentBannerCta'));
    assert.ok(footerCss.includes('.agentCollapsedBtn'));
    // Permissions nav unified with ScreenShell primary sidebar tokens (--ss-row, --ss-hover, --ss-active)
    assert.ok(footerCss.includes('var(--ss-row, 32px)'));
    assert.ok(footerCss.includes('var(--ss-hover,'));
    assert.ok(footerCss.includes('var(--ss-active,'));
    assert.equal(
      /\.permissionsNavBtn\[data-active="true"\][^}]*--accent-subtle/.test(footerCss),
      false,
      'permissionsNavBtn[data-active="true"] must use ScreenShell --ss-active instead of --accent-subtle',
    );
    assert.ok(footerCss.includes('data-contrast="high"'));
    assert.ok(footerCss.includes('data-reduce-motion="true"'));
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(footerCss), false, 'Must not hardcode hex colors');
  });

  test('renders offline KaTeX display formulas (latex & legacy expression) and safe inline $...$ math with XSS escaping', () => {
    const mathCatalog: DocsCatalog = {
      title: { zh: '数学公式测试', en: 'Math Docs' },
      defaultSlug: 'math',
      categories: [
        {
          id: 'math-cat',
          title: { zh: '公式', en: 'Formulas' },
          pages: [
            {
              slug: 'math',
              title: { zh: '指标公式', en: 'Metric Formulas' },
              sections: [
                {
                  anchor: 'katex-blocks',
                  title: { zh: 'KaTeX 块级与行内公式', en: 'KaTeX Display & Inline' },
                  blocks: [
                    {
                      type: 'formula',
                      label: { zh: '净利率 (LaTeX)', en: 'Net Margin (LaTeX)' },
                      latex: String.raw`\text{Net Margin} = \frac{\sum_{i=1}^{n} (R_i - C_i)}{\sum_{i=1}^{n} R_i} \times 100\%`,
                    },
                    {
                      type: 'formula',
                      label: { zh: '兼容旧字段 (expression)', en: 'Legacy expression' },
                      expression: String.raw`\alpha + \beta = \gamma`,
                    },
                    {
                      type: 'paragraph',
                      text: String.raw`当 $R > 0$ 且预算在 $100-$200（或 \$50）区间时，利润率为 $\frac{R-C}{R}$。恶意负载 <script>alert(1)</script> 与 <img src=x onerror=alert(1)> 必须转义。`,
                    },
                    {
                      type: 'callout',
                      tone: 'info',
                      title: String.raw`公式说明 $N \ge 1$`,
                      text: String.raw`禁止注入 $\href{javascript:alert(1)}{click}$ 与 $<script>alert(2)</script>$。`,
                    },
                    {
                      type: 'table',
                      headers: ['Metric', 'Formula'],
                      rows: [
                        ['Margin', String.raw`$\frac{R-C}{R}$`],
                        ['Safe Text', '<img src=x onerror=alert(3)>'],
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };

    const html = renderToStaticMarkup(
      React.createElement(DocsSiteShell, {
        catalog: mathCatalog,
        activeSlug: 'math',
        locale: 'zh',
        theme: 'light',
      }),
    );

    // Both `latex` and legacy `expression` render KaTeX display markup
    assert.ok(html.includes('data-docs-katex-display=""'));
    assert.ok(html.includes('class="katex-display"'));
    assert.ok(html.includes('class="katex"'));
    // Legacy expression rendered via KaTeX too (at least 2 display blocks)
    const displayCount = (html.match(/data-docs-katex-display=""/g) ?? []).length;
    assert.equal(displayCount, 2);

    // Inline math rendered in paragraph, callout, and table
    assert.ok(html.includes('data-docs-inline-math=""'));
    // Currency ranges and escaped dollar stay plain text (not turned into math)
    assert.ok(html.includes('$100-$200'));
    assert.ok(html.includes('$50'));

    // XSS payloads in plain text MUST be escaped and never injected as raw HTML
    assert.equal(html.includes('<script>alert(1)</script>'), false);
    assert.equal(html.includes('<script>alert(2)</script>'), false);
    assert.equal(html.includes('<img src=x onerror=alert(1)>'), false);
    assert.equal(html.includes('<img src=x onerror=alert(3)>'), false);
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
    // KaTeX trust: false MUST block executable href/anchor injection
    assert.equal(/<a\b[^>]*href\s*=\s*["']?javascript:/i.test(html), false);
    assert.equal(/href\s*=\s*["']?javascript:/i.test(html), false);

    // Search indexes both `latex` and `expression`
    const latexSearchHits = searchDocsCatalog(mathCatalog, 'Net Margin', 'zh');
    assert.equal(latexSearchHits.length, 1);

    // Direct parser edge cases
    assert.deepEqual(parseInlineMathSegments('Cost is $100 to $200 and \\$50.'), [
      { type: 'text', value: 'Cost is $100 to $200 and $50.' },
    ]);
    assert.deepEqual(parseInlineMathSegments('Value $x > 0$ done.'), [
      { type: 'text', value: 'Value ' },
      { type: 'math', value: 'x > 0' },
      { type: 'text', value: ' done.' },
    ]);
    const untrustedHtml = renderKatexToHtml(String.raw`\href{javascript:alert(1)}{bad}`, false);
    assert.ok(untrustedHtml !== null);
    assert.equal(/<a\b/i.test(untrustedHtml), false);
    assert.equal(/href\s*=/i.test(untrustedHtml), false);
  });

  test('DocsSiteShell.module.css uses zero undefined CSS tokens, zero negative section margins, and zero external CDN links', () => {
    const foundationCss = fs.readFileSync(
      path.join(REPO_ROOT, 'packages/ui-kit/src/arc/foundation.css'),
      'utf8',
    );
    const docsCss = fs.readFileSync(
      path.join(REPO_ROOT, 'packages/bi-shell/src/docs/DocsSiteShell.module.css'),
      'utf8',
    );
    const katexMathSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'packages/bi-shell/src/docs/katex-math.tsx'),
      'utf8',
    );
    const footerSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'packages/bi-shell/src/components/AppSidebarFooter.tsx'),
      'utf8',
    );

    const definedFoundationTokens = new Set<string>();
    for (const match of foundationCss.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)) {
      definedFoundationTokens.add(match[1]!);
    }

    const undefinedTokens: string[] = [];
    for (const match of docsCss.matchAll(/var\((--[a-zA-Z0-9_-]+)/g)) {
      const token = match[1]!;
      if (!definedFoundationTokens.has(token)) {
        undefinedTokens.push(token);
      }
    }

    assert.deepEqual(
      undefinedTokens,
      [],
      `DocsSiteShell.module.css references undefined CSS tokens: ${undefinedTokens.join(', ')}`,
    );
    assert.equal(docsCss.includes('--popover'), false, 'Must not reference undefined --popover');
    assert.equal(
      /margin:\s*calc\(var\(--space-4\)\s*\*\s*-1\)/.test(docsCss),
      false,
      'Must not use negative margins on .section',
    );
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(docsCss), false, 'Must not hardcode hex colors');
    assert.ok(docsCss.includes('prefers-reduced-motion: reduce'));
    assert.ok(docsCss.includes('data-reduce-motion="true"'));
    assert.ok(docsCss.includes('data-contrast="high"'));

    // Offline KaTeX CSS imported locally, zero external CDN URLs
    assert.ok(katexMathSrc.includes("import 'katex/dist/katex.min.css'"));
    assert.equal(/https?:\/\//i.test(katexMathSrc), false);
    assert.equal(/https?:\/\//i.test(docsCss), false);

    // Zero legacy label remnants in AppSidebarFooter
    const legacyZhDocsLabel = '\u4f7f\u7528\u6587\u6863';
    assert.equal(footerSrc.includes(legacyZhDocsLabel), false);
  });

  test('DocsSiteShell.module.css enforces sidebar/TOC overflow containment, CJK wrapping, widened grid, typography scale, and zero desktop collapse rules', () => {
    const docsCss = fs.readFileSync(
      path.join(REPO_ROOT, 'packages/bi-shell/src/docs/DocsSiteShell.module.css'),
      'utf8',
    );

    const extractRuleBody = (selector: string): string => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const match = docsCss.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`));
      assert.ok(match?.[1], `Expected CSS rule for ${selector}`);
      return match[1];
    };

    // 1. Implicit grid track containment on nav & TOC lists
    for (const sel of ['.navTree', '.navCategory', '.navPageList', '.tocList']) {
      const body = extractRuleBody(sel);
      assert.match(body, /grid-template-columns:\s*minmax\(0,\s*1fr\);/, `${sel} must constrain grid track`);
      assert.match(body, /width:\s*100%;/, `${sel} must set width: 100%`);
      assert.match(body, /max-width:\s*100%;/, `${sel} must set max-width: 100%`);
      assert.match(body, /min-width:\s*0;/, `${sel} must set min-width: 0`);
    }

    // 2. Sidebar and TOC outer containers clip overflow cleanly
    for (const sel of ['.sidebar', '.tocAside']) {
      const body = extractRuleBody(sel);
      assert.match(body, /overflow:\s*hidden;/, `${sel} must set overflow: hidden`);
      assert.match(body, /max-width:\s*100%;/, `${sel} must set max-width: 100%`);
    }

    // 3. Scroll wrappers, viewports, items, and .tocAside nav constrain width
    for (const sel of [
      '.sidebarScroll',
      '.tocScroll',
      '.sidebarViewport',
      '.tocViewport',
      '.navPageItem',
      '.tocItem',
      '.tocAside nav',
    ]) {
      const body = extractRuleBody(sel);
      assert.match(body, /width:\s*100%;/, `${sel} must set width: 100%`);
      assert.match(body, /max-width:\s*100%;/, `${sel} must set max-width: 100%`);
      assert.match(body, /min-width:\s*0;/, `${sel} must set min-width: 0`);
    }
    assert.match(extractRuleBody('.sidebarViewport'), /box-sizing:\s*border-box;/);
    assert.match(extractRuleBody('.tocViewport'), /box-sizing:\s*border-box;/);

    // 4. Natural CJK wrapping on nav & TOC text (no nowrap clipping)
    for (const sel of ['.navCategoryTitle', '.navPageLabel', '.tocLink']) {
      const body = extractRuleBody(sel);
      assert.equal(/white-space:\s*nowrap/.test(body), false, `${sel} must not use white-space: nowrap`);
      assert.equal(/text-overflow:\s*ellipsis/.test(body), false, `${sel} must not truncate with ellipsis`);
      assert.equal(/overflow:\s*hidden/.test(body), false, `${sel} must not clip wrapped lines`);
      assert.match(body, /white-space:\s*normal;/, `${sel} must set white-space: normal`);
      assert.match(body, /overflow-wrap:\s*anywhere;/, `${sel} must set overflow-wrap: anywhere`);
      assert.match(body, /word-break:\s*break-word;/, `${sel} must set word-break: break-word`);
    }

    // 5. Widened ultrawide 3-column grid, 1280px & 1120px breakpoints, tightened article width
    const bodyGrid = extractRuleBody('.bodyGrid');
    assert.match(
      bodyGrid,
      /grid-template-columns:\s*clamp\(296px,\s*18vw,\s*360px\)\s+minmax\(0,\s*1fr\)\s+clamp\(276px,\s*16vw,\s*340px\);/,
    );
    assert.match(
      docsCss,
      /@media\s*\(max-width:\s*1280px\)\s*\{[\s\S]*?\.bodyGrid\s*\{[^}]*grid-template-columns:\s*272px\s+minmax\(0,\s*1fr\)\s+244px;/,
    );
    assert.match(
      docsCss,
      /@media\s*\(max-width:\s*1120px\)\s*\{[\s\S]*?\.bodyGrid\s*\{[^}]*grid-template-columns:\s*264px\s+minmax\(0,\s*1fr\);/,
    );
    assert.match(extractRuleBody('.article'), /max-width:\s*760px;/);
    assert.match(
      extractRuleBody('.mainViewport'),
      /padding:\s*var\(--space-8\)\s+var\(--space-10\)\s+var\(--space-16\);/,
    );

    // 6. CJK typography scale calibration, fluid formula sizing/padding, & zero negative margin on .tocLink
    assert.match(extractRuleBody('.root'), /letter-spacing:\s*0;/);
    assert.match(
      extractRuleBody('.pageTitle'),
      /font-size:\s*clamp\(1\.5rem,\s*1\.35rem\s*\+\s*0\.5vw,\s*1\.75rem\);/,
    );
    assert.match(extractRuleBody('.sectionTitle'), /font-size:\s*1\.125rem;/);
    assert.match(extractRuleBody('.paragraph'), /line-height:\s*1\.8;/);
    assert.match(
      extractRuleBody('.formulaMath'),
      /padding:\s*var\(--space-5\)\s+var\(--space-6\);/,
    );
    assert.match(
      extractRuleBody('.formulaMath :global(.katex)'),
      /font-size:\s*clamp\(0\.9rem,\s*0\.85rem\s*\+\s*0\.18vw,\s*1\.02rem\);/,
    );
    assert.equal(/margin-left:\s*-/.test(extractRuleBody('.tocLink')), false);

    // 7. Zero desktop sidebar collapse remnants
    assert.equal(docsCss.includes('.desktopCollapseBtn'), false);
    assert.equal(docsCss.includes('data-sidebar-collapsed'), false);
    assert.equal(docsCss.includes('data-collapsed="true"'), false);
  });

  test('sanitizeDocsExternalHref strictly allows absolute http(s) URLs and fails closed on unsafe or malformed inputs', () => {
    assert.equal(appShellSanitizeDocsExternalHref, sanitizeDocsExternalHref);
    assert.equal(biShellRootSanitizeDocsExternalHref, sanitizeDocsExternalHref);

    // Valid absolute https:// and http:// URLs
    assert.equal(
      sanitizeDocsExternalHref('https://docs.example.com/tables/orders?view=summary#top'),
      'https://docs.example.com/tables/orders?view=summary#top',
    );
    assert.equal(
      sanitizeDocsExternalHref('  https://example.org/data-catalog  '),
      'https://example.org/data-catalog',
    );
    assert.equal(
      sanitizeDocsExternalHref('http://127.0.0.1:4173/reference'),
      'http://127.0.0.1:4173/reference',
    );
    assert.equal(
      sanitizeDocsExternalHref('HTTPS://EXAMPLE.COM/Case-Preserved/Path'),
      'https://example.com/Case-Preserved/Path',
    );

    // Fail-closed rejections
    const rejectedInputs: Array<string | undefined> = [
      undefined,
      '',
      '   ',
      'javascript:alert(1)',
      'JAVASCRIPT:alert(document.domain)',
      'java\tscript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'data:application/json,{}',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      'ftp://files.example.com/export.csv',
      '//evil.example/path',
      '///evil.example/path',
      '/relative/path',
      'relative/path',
      'https:example.com/missing-slashes',
      'https://example.com/path with space',
      'https://example.com/newline\nheader',
      'https://example.com/cr\rheader',
      'https://example.com/null\u0000byte',
      'https://example.com/tab\tchar',
      '\nhttps://example.com/leading-newline',
      'https://example.com/trailing-cr\r',
      'https://user:pass@example.com/secret',
      'https://trusted.example@evil.example/',
      'https://example.com\\backslash',
      'https://',
      'http://',
      'not a valid url',
    ];

    for (const raw of rejectedInputs) {
      assert.equal(
        sanitizeDocsExternalHref(raw),
        undefined,
        `sanitizeDocsExternalHref must reject: ${JSON.stringify(raw)}`,
      );
    }
  });

  test('renders section.sourceBadges and structured DocsTableBlock cells cleanly with fail-closed links and full-text search', async () => {
    const badges: readonly DocsSourceBadge[] = [
      {
        id: 'orders-source',
        label: { zh: '订单明细主表', en: 'Orders Ledger' },
        badgeText: { zh: '主表', en: 'Primary' },
        href: 'https://catalog.example.com/tables/orders?view=daily',
        title: { zh: '打开订单明细主表', en: 'Open Orders Ledger' },
        tone: 'info',
      },
      {
        id: 'local-snapshot',
        label: { zh: '日结快照视图', en: 'Daily Snapshot View' },
        tone: 'success',
      },
      {
        id: 'unsafe-js',
        label: { zh: '恶意脚本来源', en: 'Malicious Script Source' },
        href: 'javascript:alert(1)',
        tone: 'warning',
      },
      {
        id: 'unsafe-proto-rel',
        label: { zh: '协议相对来源', en: 'Protocol Relative Source' },
        href: '//evil.example/leak',
        tone: 'accent',
      },
    ];

    const tableRows: readonly (readonly DocsTableCell[])[] = [
      [
        'net_revenue',
        {
          text: { zh: '财务汇总表', en: 'Finance Summary Table' },
          href: 'https://catalog.example.com/tables/finance-summary',
          title: { zh: '查看财务汇总表', en: 'Inspect Finance Summary Table' },
        },
        {
          badges: [
            {
              id: 'cell-badge-ok',
              label: { zh: '收入原表', en: 'Revenue Raw Sheet' },
              href: 'https://catalog.example.com/sheets/revenue-raw',
              tone: 'accent',
            },
            {
              id: 'cell-badge-unsafe',
              label: { zh: '不可信数据源', en: 'Untrusted Feed' },
              href: 'data:text/html,<script>alert(1)</script>',
              tone: 'neutral',
            },
          ],
        },
      ],
      [
        { zh: '成本字段', en: 'Cost Column' },
        {
          text: { zh: '仅文本链接降级', en: 'Downgraded Link Text' },
          href: 'vbscript:msgbox(1)',
        },
        {
          text: { zh: '混合说明', en: 'Combined Note' },
          href: 'http://127.0.0.1:4173/cost-ledger',
          badges: [
            {
              id: 'cell-badge-static',
              label: { zh: '只读核对表', en: 'Readonly Audit Sheet' },
              tone: 'info',
            },
          ],
        },
      ],
    ];

    assert.equal(isDocsTableStructuredCell('net_revenue'), false);
    assert.equal(isDocsTableStructuredCell({ zh: '成本字段', en: 'Cost Column' }), false);
    assert.equal(isDocsTableStructuredCell({ text: 'Sheet', href: 'https://example.com' }), true);
    assert.equal(isDocsTableStructuredCell({ badges: [{ label: 'Source' }] }), true);

    const richCatalog: DocsCatalog = {
      title: { zh: '数据口径手册', en: 'Data Rules Handbook' },
      defaultSlug: 'lineage',
      categories: [
        {
          id: 'lineage-cat',
          title: { zh: '数据血缘', en: 'Data Lineage' },
          pages: [
            {
              slug: 'lineage',
              title: { zh: '来源与字段映射', en: 'Sources & Field Mapping' },
              sections: [
                {
                  anchor: 'revenue-lineage',
                  title: { zh: '收入口径来源', en: 'Revenue Lineage' },
                  sourceBadgesLabel: { zh: '数据来源', en: 'Data Sources' },
                  sourceBadges: badges,
                  summary: { zh: '列出关联源表与字段映射。', en: 'Lists upstream sources and mapping.' },
                  blocks: [
                    {
                      type: 'table',
                      caption: { zh: '核心字段来源矩阵', en: 'Core Field Source Matrix' },
                      headers: [
                        { zh: '指标字段', en: 'Metric Field' },
                        { zh: '目标明细表', en: 'Target Table' },
                        { zh: '上游来源', en: 'Upstream Sources' },
                      ],
                      rows: tableRows,
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };

    // 1. SSR verification: clickable <a> with target/rel & external-link SVG vs non-clickable <span>
    const html = renderToStaticMarkup(
      React.createElement(DocsSiteShell, {
        catalog: richCatalog,
        activeSlug: 'lineage',
        locale: 'en',
        theme: 'dark',
      }),
    );

    assert.ok(html.includes('data-docs-source-badges="revenue-lineage"'));
    assert.ok(html.includes('Data Sources'));
    assert.ok(
      html.includes(
        '<a href="https://catalog.example.com/tables/orders?view=daily" target="_blank" rel="noopener noreferrer"',
      ),
    );
    assert.ok(html.includes('data-badge-id="orders-source"'));
    assert.ok(html.includes('Primary'));
    assert.ok(html.includes('Orders Ledger'));
    assert.ok(html.includes('aria-label="Open Orders Ledger (opens in new tab)"'));

    // Non-clickable badges (missing href or unsafe href) MUST render as <span> with data-clickable="false"
    assert.match(
      html,
      /<span[^>]*data-docs-source-badge=""[^>]*data-tone="success"[^>]*data-clickable="false"[^>]*data-badge-id="local-snapshot"/,
    );
    assert.match(
      html,
      /<span[^>]*data-docs-source-badge=""[^>]*data-tone="warning"[^>]*data-clickable="false"[^>]*data-badge-id="unsafe-js"/,
    );
    assert.match(
      html,
      /<span[^>]*data-docs-source-badge=""[^>]*data-tone="accent"[^>]*data-clickable="false"[^>]*data-badge-id="unsafe-proto-rel"/,
    );

    // Zero unsafe hrefs anywhere in rendered HTML
    assert.equal(/href\s*=\s*["']?\s*(javascript|data|vbscript|file):/i.test(html), false);
    assert.equal(/href\s*=\s*["']?\/\/evil\.example/i.test(html), false);

    // Structured table cells: plain string, localized text, clickable cell link, downgraded link text, and cell badges
    assert.ok(html.includes('net_revenue'));
    assert.ok(html.includes('Cost Column'));
    assert.ok(
      html.includes(
        '<a href="https://catalog.example.com/tables/finance-summary" target="_blank" rel="noopener noreferrer"',
      ),
    );
    assert.ok(html.includes('Finance Summary Table'));
    assert.ok(
      html.includes(
        '<a href="https://catalog.example.com/sheets/revenue-raw" target="_blank" rel="noopener noreferrer"',
      ),
    );
    assert.ok(html.includes('Revenue Raw Sheet'));
    assert.ok(html.includes('Downgraded Link Text'));
    assert.ok(html.includes('Combined Note'));
    assert.ok(html.includes('href="http://127.0.0.1:4173/cost-ledger"'));
    assert.ok(html.includes('Readonly Audit Sheet'));
    assert.ok(html.includes('Untrusted Feed'));

    // 2. DOM verification: check exact element tags, SVG external-link icons, and live search filtering
    const dom = installMinimalDom({ lang: 'zh' });
    activeCleanup = dom.cleanup;

    activeRoot = createRoot(dom.rootContainer as unknown as Element);
    await act(async () => {
      activeRoot?.render(
        React.createElement(DocsSiteShell, {
          catalog: richCatalog,
          activeSlug: 'lineage',
          locale: 'zh',
          theme: 'light',
        }),
      );
    });

    const ordersBadgeEl = findByAttr(dom.rootContainer, 'data-badge-id', 'orders-source')[0];
    assert.ok(ordersBadgeEl);
    assert.equal(ordersBadgeEl.tagName, 'A');
    assert.equal(
      ordersBadgeEl.getAttribute('href'),
      'https://catalog.example.com/tables/orders?view=daily',
    );
    assert.equal(ordersBadgeEl.getAttribute('target'), '_blank');
    assert.equal(ordersBadgeEl.getAttribute('rel'), 'noopener noreferrer');
    assert.equal(ordersBadgeEl.getAttribute('data-clickable'), 'true');
    // Clickable badge includes external-link SVG icon
    assert.ok(ordersBadgeEl.querySelectorAll('svg').length >= 1);

    const unsafeJsBadgeEl = findByAttr(dom.rootContainer, 'data-badge-id', 'unsafe-js')[0];
    assert.ok(unsafeJsBadgeEl);
    assert.equal(unsafeJsBadgeEl.tagName, 'SPAN');
    assert.equal(unsafeJsBadgeEl.getAttribute('href'), null);
    assert.equal(unsafeJsBadgeEl.getAttribute('data-clickable'), 'false');
    // Non-clickable badge does NOT include external-link SVG icon
    assert.equal(unsafeJsBadgeEl.querySelectorAll('svg').length, 0);

    const staticSnapshotEl = findByAttr(dom.rootContainer, 'data-badge-id', 'local-snapshot')[0];
    assert.ok(staticSnapshotEl);
    assert.equal(staticSnapshotEl.tagName, 'SPAN');
    assert.equal(staticSnapshotEl.getAttribute('data-clickable'), 'false');
    assert.equal(staticSnapshotEl.querySelectorAll('svg').length, 0);

    // Search indexing works across section.sourceBadges AND structured table cells (text + badges) without crashing
    const badgeSearchZh = searchDocsCatalog(richCatalog, '订单明细主表', 'zh');
    assert.equal(badgeSearchZh.length, 1);
    assert.equal(badgeSearchZh[0]?.sectionAnchor, 'revenue-lineage');

    const badgeSearchEn = searchDocsCatalog(richCatalog, 'Daily Snapshot View', 'en');
    assert.equal(badgeSearchEn.length, 1);
    assert.equal(badgeSearchEn[0]?.sectionAnchor, 'revenue-lineage');

    const cellTextSearch = searchDocsCatalog(richCatalog, 'Finance Summary Table', 'en');
    assert.equal(cellTextSearch.length, 1);
    assert.equal(cellTextSearch[0]?.sectionAnchor, 'revenue-lineage');

    const cellBadgeSearch = searchDocsCatalog(richCatalog, '只读核对表', 'zh');
    assert.equal(cellBadgeSearch.length, 1);
    assert.equal(cellBadgeSearch[0]?.sectionAnchor, 'revenue-lineage');

    // Interactive DOM search input finds structured table badge cleanly
    const searchInput = findByAttr(dom.rootContainer, 'data-testid', 'docs-search-input')[0];
    assert.ok(searchInput);
    await act(async () => {
      setInputValue(searchInput, '收入原表');
    });
    const hit = findByAttr(dom.rootContainer, 'data-testid', 'docs-search-result-0')[0];
    assert.ok(hit, 'Expected live search dropdown to match structured table cell badge');
    assert.equal(hit.getAttribute('href'), '/docs/lineage#revenue-lineage');

    // 3. Edge cases: default omitted sourceBadgesLabel, empty sourceBadgesLabel: '', and href-only cell with '$'
    const edgeCatalog: DocsCatalog = {
      title: { zh: '边界测试', en: 'Edge Cases' },
      defaultSlug: 'edges',
      categories: [
        {
          id: 'edge-cat',
          title: { zh: '边界', en: 'Edges' },
          pages: [
            {
              slug: 'edges',
              title: { zh: '来源与空文本链接', en: 'Badges & Href-Only Cells' },
              sections: [
                {
                  anchor: 'default-prefix',
                  title: { zh: '默认前缀', en: 'Default Prefix' },
                  sourceBadges: [{ label: { zh: '默认源', en: 'Default Source' } }],
                  blocks: [
                    {
                      type: 'table',
                      headers: ['Reference'],
                      rows: [[{ href: 'https://catalog.example.com/view/$a$/$b$' }]],
                    },
                  ],
                },
                {
                  anchor: 'no-prefix',
                  title: { zh: '隐藏前缀', en: 'Hidden Prefix' },
                  sourceBadgesLabel: '',
                  sourceBadges: [{ label: { zh: '无前缀源', en: 'Prefixless Source' } }],
                  blocks: [],
                },
              ],
            },
          ],
        },
      ],
    };

    const edgeHtmlZh = renderToStaticMarkup(
      React.createElement(DocsSiteShell, { catalog: edgeCatalog, activeSlug: 'edges', locale: 'zh' }),
    );
    // Default omitted prefix renders once (for default-prefix) and is suppressed when sourceBadgesLabel === ''
    assert.equal((edgeHtmlZh.match(/>数据来源<\/span>/g) ?? []).length, 1);
    assert.ok(edgeHtmlZh.includes('data-docs-source-badges="no-prefix"'));
    assert.ok(edgeHtmlZh.includes('无前缀源'));
    assert.ok(edgeHtmlZh.includes('href="https://catalog.example.com/view/$a$/$b$"'));
    assert.ok(edgeHtmlZh.includes('>https://catalog.example.com/view/$a$/$b$</span>'));
    assert.equal(edgeHtmlZh.includes('data-docs-inline-math=""'), false);

    const edgeHtmlEn = renderToStaticMarkup(
      React.createElement(DocsSiteShell, { catalog: edgeCatalog, activeSlug: 'edges', locale: 'en' }),
    );
    assert.equal((edgeHtmlEn.match(/>Sources<\/span>/g) ?? []).length, 1);
    assert.ok(edgeHtmlEn.includes('Prefixless Source'));
  });

  test('DocsSiteShell.module.css enforces source badge & structured table cell wrapping, dark/high-contrast themes, and reduced-motion rules', () => {
    const docsCss = fs.readFileSync(
      path.join(REPO_ROOT, 'packages/bi-shell/src/docs/DocsSiteShell.module.css'),
      'utf8',
    );

    const extractRuleBody = (selector: string): string => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const match = docsCss.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`));
      assert.ok(match?.[1], `Expected CSS rule for ${selector}`);
      return match[1];
    };

    // Flex-wrap and zero-overflow containment on source badges and table cells
    for (const sel of ['.sourceBadgesRow', '.sourceBadgesList', '.tableCellBadges']) {
      const body = extractRuleBody(sel);
      assert.match(body, /flex-wrap:\s*wrap;/, `${sel} must set flex-wrap: wrap`);
      assert.match(body, /min-width:\s*0;/, `${sel} must set min-width: 0`);
      assert.match(body, /max-width:\s*100%;/, `${sel} must set max-width: 100%`);
    }

    const tableTd = extractRuleBody('.table td');
    assert.match(tableTd, /min-width:\s*0;/);
    assert.match(tableTd, /overflow-wrap:\s*anywhere;/);

    const tableTh = extractRuleBody('.table th');
    assert.equal(/white-space:\s*nowrap/.test(tableTh), false);
    assert.match(tableTh, /overflow-wrap:\s*anywhere;/);

    const tableWrap = extractRuleBody('.tableWrap');
    assert.match(tableWrap, /min-width:\s*0;/);
    assert.match(tableWrap, /max-width:\s*100%;/);

    // Semantic tone variants, dark-theme tuning, high-contrast overrides, and reduced-motion rules
    for (const tone of ['accent', 'info', 'success', 'warning']) {
      assert.ok(docsCss.includes(`.sourceBadge[data-tone="${tone}"]`));
    }
    assert.ok(docsCss.includes('.root[data-theme-mode="dark"] .sourceBadge[data-tone="info"]'));
    assert.ok(docsCss.includes(':global(:root[data-theme="dark"]) .sourceBadge[data-tone="info"]'));
    assert.ok(docsCss.includes(':global(:root[data-contrast="high"]) .sourceBadge'));
    assert.ok(docsCss.includes(':global(:root[data-contrast="high"]) .tableCellLink'));
    assert.match(
      docsCss,
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.sourceBadge[\s\S]*?\.tableCellLink[\s\S]*?transition:\s*none;/,
    );
    assert.match(
      docsCss,
      /:global\(:root\[data-reduce-motion="true"\]\)\s*\.sourceBadge[\s\S]*?transition:\s*none;/,
    );
  });
});
