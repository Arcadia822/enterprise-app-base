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
  normalizeDocsBasePath,
  sanitizeDocsAppHref,
  searchDocsCatalog,
  type DocsCatalog,
  type DocsNavigationTarget,
} from '../src/docs/index.ts';
import {
  DocsSiteShell as AppShellDocsSiteShell,
  searchDocsCatalog as appShellSearchDocsCatalog,
} from '../../app-shell/src/docs.ts';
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

    // Desktop sidebar collapse toggle hides nav tree and toggles aria-expanded
    const sidebarCollapseBtn = findByAttr(
      dom.rootContainer,
      'data-testid',
      'docs-sidebar-collapse-toggle',
    )[0];
    assert.ok(sidebarCollapseBtn);
    assert.equal(sidebarCollapseBtn.getAttribute('aria-expanded'), 'true');
    await act(async () => {
      sidebarCollapseBtn.dispatchEvent({ type: 'click', bubbles: true });
    });
    assert.equal(sidebarCollapseBtn.getAttribute('aria-expanded'), 'false');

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
    assert.ok(sameOriginHtml.includes('使用文档'));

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
    assert.ok(spaHtml.includes('Documentation'));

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
    // Upgraded English AI Agent promo card banner
    assert.ok(footerHtml.includes('Connect My AI Agent'));
    assert.ok(footerHtml.includes('1-click MCP · Live metrics &amp; rules'));
    assert.ok(footerHtml.includes('Connect ↗'));

    // Collapsed sidebar Agent button uses dedicated accent-tinted style & updated label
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
    assert.ok(footerCss.includes('.agentBannerSubtitle'));
    assert.ok(footerCss.includes('.agentBannerCta'));
    assert.ok(footerCss.includes('.agentCollapsedBtn'));
    assert.ok(footerCss.includes('data-contrast="high"'));
    assert.ok(footerCss.includes('data-reduce-motion="true"'));
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(footerCss), false, 'Must not hardcode hex colors');
  });
});
