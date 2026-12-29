import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  BI_PANEL_ATTR,
  BI_PANEL_SURFACE_CLASS,
  DashboardPanel,
  PanelSurface,
  ScrollArea,
} from '../src/index.ts';
import { MetricCard } from '../src/arc/metric-card/metric-card.tsx';
import { SortableDataTable } from '../src/arc/sortable-data-table/sortable-data-table.tsx';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');
const UI_KIT_SRC = path.join(REPO_ROOT, 'packages/ui-kit/src');
const BI_SHELL_SRC = path.join(REPO_ROOT, 'packages/bi-shell/src');

function readRel(base: string, relPath: string): string {
  return fs.readFileSync(path.join(base, relPath), 'utf-8');
}

function countScrollAreaTags(source: string): { total: number; withContain: number } {
  const tags = source.match(/<ScrollArea\b[\s\S]*?>/g) ?? [];
  const withContain = tags.filter((tag) => /\boverscroll="contain"/.test(tag)).length;
  return { total: tags.length, withContain };
}

interface MiniDomHarness {
  rootContainer: FakeDomElement;
  triggerResize: () => void;
  cleanup: () => void;
}

class FakeDomNode {
  nodeType: number;
  children: FakeDomNode[] = [];
  parentNode: FakeDomNode | null = null;
  ownerDocument: unknown = null;

  constructor(nodeType: number) {
    this.nodeType = nodeType;
  }

  get childNodes() {
    return this.children;
  }
  get firstChild() {
    return this.children[0] ?? null;
  }
  get lastChild() {
    return this.children[this.children.length - 1] ?? null;
  }
  get nextSibling(): FakeDomNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.children.indexOf(this);
    return idx >= 0 ? (this.parentNode.children[idx + 1] ?? null) : null;
  }
  appendChild(child: FakeDomNode) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  insertBefore(child: FakeDomNode, before: FakeDomNode | null) {
    if (!before) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.children.indexOf(before);
    child.parentNode = this;
    if (idx === -1) this.children.push(child);
    else this.children.splice(idx, 0, child);
    return child;
  }
  removeChild(child: FakeDomNode) {
    const idx = this.children.indexOf(child);
    if (idx >= 0) this.children.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
}

class FakeDomText extends FakeDomNode {
  data: string;
  constructor(text: string) {
    super(3);
    this.data = text;
  }
  get nodeValue() {
    return this.data;
  }
  set nodeValue(v: string) {
    this.data = String(v);
  }
  get textContent() {
    return this.data;
  }
  set textContent(v: string) {
    this.data = String(v);
  }
}

class FakeDomElement extends FakeDomNode {
  tagName: string;
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  listeners = new Map<string, Set<() => void>>();
  scrollHeight = 200;
  clientHeight = 200;
  scrollWidth = 200;
  clientWidth = 200;
  scrollTop = 0;
  scrollLeft = 0;

  constructor(tagName: string) {
    super(1);
    this.tagName = tagName.toUpperCase();
  }
  get nodeName() {
    return this.tagName;
  }
  get className() {
    return this.attributes.get('class') ?? '';
  }
  set className(v: string) {
    this.attributes.set('class', String(v));
  }
  get textContent(): string {
    return this.children
      .map((c) => (c instanceof FakeDomText ? c.data : (c as FakeDomElement).textContent))
      .join('');
  }
  set textContent(v: string) {
    this.children = v ? [new FakeDomText(String(v))] : [];
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, String(value));
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  getAttribute(name: string): string | null {
    return this.attributes.has(name) ? this.attributes.get(name)! : null;
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }
  addEventListener(type: string, listener: () => void) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }
  removeEventListener(type: string, listener: () => void) {
    this.listeners.get(type)?.delete(listener);
  }
  dispatchSimpleEvent(type: string) {
    for (const fn of this.listeners.get(type) ?? []) {
      fn();
    }
  }
}

function setupMiniDom(): MiniDomHarness {
  const prevKeys = [
    'window',
    'document',
    'HTMLElement',
    'HTMLIFrameElement',
    'SVGElement',
    'Element',
    'Node',
    'ResizeObserver',
    'MutationObserver',
    'getComputedStyle',
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const;
  const saved = new Map<string, unknown>();
  for (const key of prevKeys) {
    if (key in globalThis) saved.set(key, (globalThis as Record<string, unknown>)[key]);
  }

  const resizeCallbacks = new Set<() => void>();

  const fakeDoc: Record<string, unknown> = {
    nodeType: 9,
    hidden: false,
    defaultView: null,
    documentElement: new FakeDomElement('html'),
    body: new FakeDomElement('body'),
    createElement(tag: string) {
      const el = new FakeDomElement(tag);
      el.ownerDocument = fakeDoc;
      return el;
    },
    createElementNS(_ns: string, tag: string) {
      const el = new FakeDomElement(tag);
      el.ownerDocument = fakeDoc;
      return el;
    },
    createTextNode(text: string) {
      const node = new FakeDomText(text);
      node.ownerDocument = fakeDoc;
      return node;
    },
    addEventListener() {},
    removeEventListener() {},
  };

  const rootContainer = (fakeDoc.createElement as (tag: string) => FakeDomElement)('div');
  (fakeDoc.body as FakeDomElement).appendChild(rootContainer);

  const fakeWin = {
    document: fakeDoc,
    HTMLElement: FakeDomElement,
    HTMLIFrameElement: FakeDomElement,
    SVGElement: FakeDomElement,
    Element: FakeDomElement,
    Node: FakeDomNode,
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
  };
  fakeDoc.defaultView = fakeWin;

  class FakeResizeObserver {
    private cb: () => void;
    constructor(cb: () => void) {
      this.cb = cb;
      resizeCallbacks.add(cb);
    }
    observe() {
      resizeCallbacks.add(this.cb);
    }
    disconnect() {
      resizeCallbacks.delete(this.cb);
    }
  }

  class FakeMutationObserver {
    observe() {}
    disconnect() {}
  }

  Object.assign(globalThis, {
    window: fakeWin,
    document: fakeDoc,
    HTMLElement: FakeDomElement,
    HTMLIFrameElement: FakeDomElement,
    SVGElement: FakeDomElement,
    Element: FakeDomElement,
    Node: FakeDomNode,
    ResizeObserver: FakeResizeObserver,
    MutationObserver: FakeMutationObserver,
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  return {
    rootContainer,
    triggerResize: () => {
      for (const cb of [...resizeCallbacks]) cb();
    },
    cleanup: () => {
      for (const key of prevKeys) {
        if (saved.has(key)) (globalThis as Record<string, unknown>)[key] = saved.get(key);
        else delete (globalThis as Record<string, unknown>)[key];
      }
    },
  };
}

let activeHarness: MiniDomHarness | null = null;
let activeRoot: Root | null = null;

afterEach(() => {
  if (activeRoot) {
    act(() => {
      activeRoot?.unmount();
    });
    activeRoot = null;
  }
  if (activeHarness) {
    activeHarness.cleanup();
    activeHarness = null;
  }
});

describe('BASE-PANEL-HOVER-SCROLL: Scroll chaining & unified Base dashboard panel hover contract', () => {
  test('1. ScrollArea defaults to non-modal scroll chaining (overscroll="auto"), preserves managed attributes, and supports contain/none/panel & opt-out', () => {
    const defaultHtml = renderToStaticMarkup(
      React.createElement(
        ScrollArea,
        {
          axis: 'vertical',
          'data-testid': 'panel-scroll',
          // Caller attempting to clobber managed attributes must not override internal state
          'data-overscroll': 'bogus',
          'data-scrollable': 'bogus',
        } as React.ComponentProps<typeof ScrollArea>,
        React.createElement('div', null, 'Panel body'),
      ),
    );
    assert.match(defaultHtml, /data-scroll-area=""/);
    assert.match(defaultHtml, /data-axis="vertical"/);
    assert.match(defaultHtml, /data-overscroll="auto"/);
    assert.match(defaultHtml, /data-scrollable="false"/);
    assert.match(defaultHtml, /data-scrollable-y="false"/);
    assert.match(defaultHtml, /data-scrollable-x="false"/);
    assert.doesNotMatch(defaultHtml, /data-bi-panel=/);

    const modalHtml = renderToStaticMarkup(
      React.createElement(
        ScrollArea,
        { axis: 'vertical', overscroll: 'contain' },
        React.createElement('div', null, 'Modal body'),
      ),
    );
    assert.match(modalHtml, /data-overscroll="contain"/);

    const panelScrollHtml = renderToStaticMarkup(
      React.createElement(
        ScrollArea,
        { axis: 'vertical', surface: 'panel' },
        React.createElement('div', null, 'Interactive panel scroll'),
      ),
    );
    assert.match(panelScrollHtml, /data-bi-panel="true"/);
    assert.match(panelScrollHtml, /bi-panel-surface/);
    assert.match(panelScrollHtml, /data-overscroll="auto"/);

    const optOutPanelScrollHtml = renderToStaticMarkup(
      React.createElement(
        ScrollArea,
        { axis: 'vertical', surface: 'panel', 'data-bi-panel': false } as unknown as React.ComponentProps<
          typeof ScrollArea
        >,
        React.createElement('div', null, 'Opt-out panel scroll'),
      ),
    );
    assert.match(optOutPanelScrollHtml, /data-scroll-surface="panel"/);
    assert.match(optOutPanelScrollHtml, /data-bi-panel="false"/);
    assert.doesNotMatch(optOutPanelScrollHtml, /bi-panel-surface/);
  });

  test('2. scroll-area.module.css enforces vertical scroll chaining, horizontal swipe-back protection, overlay defense-in-depth, and monotonic thumb specificity', () => {
    const css = readRel(UI_KIT_SRC, 'arc/scroll-area/scroll-area.module.css');

    // Default viewport allows vertical scroll chaining
    assert.match(css, /^\.viewport\s*\{[^}]*overscroll-behavior:\s*auto;/m);
    assert.doesNotMatch(css, /^\.viewport\s*\{[^}]*overscroll-behavior:\s*contain;/m);

    // Horizontal & dual-axis preserve horizontal swipe-back protection while chaining vertical scroll
    assert.match(
      css,
      /\.root\[data-axis="horizontal"\]\s*>\s*\.viewport,\s*\.root\[data-axis="both"\]\s*>\s*\.viewport\s*\{\s*overscroll-behavior-x:\s*contain;\s*overscroll-behavior-y:\s*auto;\s*\}/,
    );

    // Explicit overscroll modes appear AFTER horizontal/both rule
    const horizIdx = css.indexOf('.root[data-axis="horizontal"] > .viewport');
    const containIdx = css.indexOf('.root[data-overscroll="contain"] > .viewport');
    const noneIdx = css.indexOf('.root[data-overscroll="none"] > .viewport');
    assert.ok(horizIdx > 0 && containIdx > horizIdx && noneIdx > containIdx);

    // Overlay defense-in-depth rules include alertdialog and both arc/generic floating-layer attrs
    for (const overlaySelector of [
      ':global([role="dialog"])',
      ':global([role="alertdialog"])',
      ':global([aria-modal="true"])',
      ':global([data-radix-popper-content-wrapper])',
      ':global([data-arc-floating-layer="true"])',
      ':global([data-floating-layer="true"])',
      ':global([data-sheet])',
      ':global([data-overlay-scroll-trap="true"])',
    ]) {
      assert.ok(
        css.includes(overlaySelector),
        `scroll-area.module.css must include overlay defense-in-depth selector ${overlaySelector}`,
      );
    }

    // Monotonic thumb specificity ladder: hover-peek uses :where(...) and precedes visible / thumb:hover / dragging
    const peekIdx = css.indexOf(':where(.root[data-scrollable="true"]):hover > .thumb');
    const visibleIdx = css.indexOf('.root > .thumb[data-visible="true"]');
    const thumbHoverIdx = css.indexOf('.root > .thumb:hover');
    const draggingIdx = css.indexOf('.root > .thumb[data-dragging="true"]');
    assert.ok(peekIdx > 0 && visibleIdx > peekIdx && thumbHoverIdx > visibleIdx && draggingIdx > thumbHoverIdx);

    // High-contrast mode follows same monotonic ladder + reduced motion rules
    assert.ok(css.includes(':global(:where(:root[data-contrast="high"])) .root > .thumb[data-dragging="true"]'));
    assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
    assert.match(css, /:global\(:root\[data-reduce-motion="true"\]\)\s+\.thumb/);
  });

  test('3. Modal / Dialog / Popover / Drawer / Sheet overlays trap overscroll across EVERY overlay ScrollArea, while non-modal inline blocks allow vertical scroll chaining', () => {
    const overlayCssChecks: ReadonlyArray<readonly [string, RegExp]> = [
      ['arc/dialog/dialog.module.css', /\.body\s*\{[^}]*overscroll-behavior:\s*contain;/],
      ['arc/popover/popover.module.css', /\.content\s*\{[^}]*overscroll-behavior:\s*contain;/],
      ['arc/dropdown-menu/dropdown-menu.module.css', /\.menu\s*\{[^}]*overscroll-behavior:\s*contain;/],
      ['arc/select/select.module.css', /\.content\s*\{[^}]*overscroll-behavior:\s*contain;/],
      ['arc/date-picker/date-picker.module.css', /\.popover\s*\{[^}]*overscroll-behavior:\s*contain;/],
      ['arc/date-range-picker/date-range-picker.module.css', /\.panel\s*\{[^}]*overscroll-behavior:\s*contain;/],
      ['arc/hover-card/hover-card.module.css', /\.card\s*\{[^}]*overscroll-behavior:\s*contain;/],
      ['arc/lightbox-gallery/lightbox-gallery.module.css', /\.overlay\s*\{[^}]*overscroll-behavior:\s*contain;/],
      ['arc/screen-shell/screen-shell.module.css', /\.panel\[data-sheet\]\s+\.panelInner\s*\{[^}]*overscroll-behavior:\s*contain;/],
    ];
    for (const [relPath, pattern] of overlayCssChecks) {
      const css = readRel(UI_KIT_SRC, relPath);
      assert.match(css, pattern, `${relPath} must preserve overscroll-behavior: contain on overlay`);
    }

    // Pure-overlay files: EVERY <ScrollArea> instance must carry overscroll="contain"
    const pureOverlayUiKit: ReadonlyArray<readonly [string, number]> = [
      ['arc/command-palette/command-palette.tsx', 1],
      ['arc/select/select.tsx', 1],
      ['arc/date-picker/date-picker.tsx', 2],
      ['arc/drilldown-modal/drilldown-modal.tsx', 3],
      ['arc/filter-toolbar/filter-toolbar.tsx', 1],
    ];
    for (const [relPath, expectedCount] of pureOverlayUiKit) {
      const counts = countScrollAreaTags(readRel(UI_KIT_SRC, relPath));
      assert.equal(counts.total, expectedCount, `${relPath} ScrollArea count mismatch`);
      assert.equal(
        counts.withContain,
        counts.total,
        `Every overlay <ScrollArea> in ${relPath} must set overscroll="contain"`,
      );
    }

    const pureOverlayBiShell: ReadonlyArray<readonly [string, number]> = [
      ['components/SettingsModal.tsx', 4],
      ['components/NotificationInboxBell.tsx', 1],
      ['components/workbench/DisplayMenu.tsx', 3],
      ['components/workbench/FilterBar.tsx', 2],
      ['components/AppSidebarFooter.tsx', 1],
      ['components/permissions/LoginAuthOrgModal.tsx', 2],
      ['pages/ReportsPage.tsx', 1],
    ];
    for (const [relPath, expectedCount] of pureOverlayBiShell) {
      const counts = countScrollAreaTags(readRel(BI_SHELL_SRC, relPath));
      assert.equal(counts.total, expectedCount, `bi-shell ${relPath} ScrollArea count mismatch`);
      assert.equal(
        counts.withContain,
        counts.total,
        `Every overlay <ScrollArea> in bi-shell ${relPath} must set overscroll="contain"`,
      );
    }

    // Mixed inline/overlay files: exact contain counts
    const pivotCounts = countScrollAreaTags(readRel(UI_KIT_SRC, 'arc/blocks/pivot-builder/pivot-builder.tsx'));
    assert.equal(pivotCounts.total, 3);
    assert.equal(pivotCounts.withContain, 1, 'pivot-builder menuScroll must be contain; inline panes auto');

    const rolesCounts = countScrollAreaTags(readRel(BI_SHELL_SRC, 'components/permissions/RolesManagementPanel.tsx'));
    assert.equal(rolesCounts.total, 2);
    assert.equal(rolesCounts.withContain, 1, 'RolesManagementPanel membersPopoverScroll must be contain; inline list auto');

    // EnumMultiSelectMenu supports configurable overscroll (default contain for popovers, auto inline in RulePagesStudioTab)
    const enumMenuTsx = readRel(BI_SHELL_SRC, 'components/workbench/EnumMultiSelectMenu.tsx');
    assert.match(enumMenuTsx, /overscroll\s*=\s*'contain'/);
    assert.match(enumMenuTsx, /<ScrollArea[^>]*overscroll=\{overscroll\}/);
    const rulePagesTabTsx = readRel(BI_SHELL_SRC, 'components/permissions/RulePagesStudioTab.tsx');
    assert.equal(
      (rulePagesTabTsx.match(/overscroll="auto"/g) ?? []).length,
      2,
      'Inline EnumMultiSelectMenu call sites in RulePagesStudioTab must pass overscroll="auto"',
    );

    // Non-modal inline block scrollers allow vertical scroll chaining; overlay popovers/sheets keep contain
    const activityFeedCss = readRel(UI_KIT_SRC, 'arc/blocks/activity-feed/activity-feed.module.css');
    assert.match(activityFeedCss, /\.scroller\s*\{[^}]*overscroll-behavior:\s*auto;/);

    const pivotCss = readRel(UI_KIT_SRC, 'arc/blocks/pivot-builder/pivot-builder.module.css');
    assert.match(pivotCss, /\.scroll\s*\{[^}]*overscroll-behavior-x:\s*contain;\s*overscroll-behavior-y:\s*auto;/);

    const ganttCss = readRel(UI_KIT_SRC, 'arc/blocks/gantt-timeline/gantt-timeline.module.css');
    assert.match(ganttCss, /\.panelScroll\s*\{[^}]*overscroll-behavior:\s*auto;/);
    assert.match(ganttCss, /\.panelScroll\[data-sheet\]\s*\{\s*overscroll-behavior:\s*contain;\s*\}/);
    assert.match(ganttCss, /\.pickerList\s*\{[^}]*overscroll-behavior:\s*contain;/);
    assert.match(ganttCss, /\.ownerList\s*\{[^}]*overscroll-behavior:\s*contain;/);

    const kanbanCss = readRel(UI_KIT_SRC, 'arc/blocks/kanban-board/kanban-board.module.css');
    assert.match(kanbanCss, /\.board\[data-mode="status"\]\s+\.cell\s*\{[^}]*overscroll-behavior:\s*auto;/);
    assert.match(kanbanCss, /\.peekScroll\s*\{[^}]*overscroll-behavior:\s*contain;/);

    const calCss = readRel(UI_KIT_SRC, 'arc/blocks/month-calendar/month-calendar.module.css');
    assert.match(calCss, /\.paneScroll\s*\{[^}]*overscroll-behavior:\s*auto;/);
    assert.match(calCss, /:global\(aside\[data-sheet\]\)\s+\.paneScroll\s*\{\s*overscroll-behavior:\s*contain;\s*\}/);

    const chatCss = readRel(UI_KIT_SRC, 'arc/blocks/ai-chat/chat.module.css');
    assert.match(chatCss, /\.scroller\s*\{[^}]*overscroll-behavior:\s*auto;/);
    assert.match(chatCss, /\.menu\s*\{[^}]*overscroll-behavior:\s*contain;/);
  });

  test('4. PanelSurface / DashboardPanel and Base panel primitives emit the unified data-bi-panel contract cleanly', () => {
    assert.equal(BI_PANEL_SURFACE_CLASS, 'bi-panel-surface');
    assert.equal(BI_PANEL_ATTR, 'data-bi-panel');
    assert.equal(DashboardPanel, PanelSurface);

    const panelHtml = renderToStaticMarkup(
      React.createElement(
        PanelSurface,
        { as: 'article', padding: 'sm', 'data-testid': 'kpi-panel' } as React.ComponentProps<
          typeof PanelSurface<'article'>
        >,
        React.createElement('p', null, 'KPI content'),
      ),
    );
    assert.match(panelHtml, /^<article\b/);
    assert.match(panelHtml, /class="[^"]*bi-panel-surface[^"]*"/);
    assert.match(panelHtml, /data-bi-panel="true"/);
    assert.match(panelHtml, /data-panel-padding="sm"/);

    const staticPanelHtml = renderToStaticMarkup(
      React.createElement(PanelSurface, { interactive: false }, 'Static panel'),
    );
    assert.match(staticPanelHtml, /data-bi-panel="false"/);
    assert.doesNotMatch(staticPanelHtml, /bi-panel-surface/);

    const explicitOptOutHtml = renderToStaticMarkup(
      React.createElement(
        PanelSurface,
        { 'data-bi-panel': 'false' } as React.ComponentProps<typeof PanelSurface>,
        'Explicit opt-out panel',
      ),
    );
    assert.match(explicitOptOutHtml, /data-bi-panel="false"/);
    assert.doesNotMatch(explicitOptOutHtml, /bi-panel-surface/);

    // PanelSurface CSS uses overflow: clip so position: sticky descendants keep working
    const panelSurfaceCss = readRel(UI_KIT_SRC, 'arc/panel-surface/panel-surface.module.css');
    assert.match(panelSurfaceCss, /overflow:\s*clip;/);
    assert.doesNotMatch(panelSurfaceCss, /overflow:\s*hidden;/);

    const metricHtml = renderToStaticMarkup(
      React.createElement(MetricCard, {
        label: 'Active Users',
        value: 1280,
        context: 'Last 30 days',
      }),
    );
    assert.match(metricHtml, /data-bi-panel="true"/);

    const tableHtml = renderToStaticMarkup(
      React.createElement(SortableDataTable<{ id: string; name: string }>, {
        rows: [{ id: '1', name: 'Alpha' }],
        columns: [{ key: 'name', label: 'Name' }],
        rowKey: 'id',
      }),
    );
    assert.match(tableHtml, /data-bi-panel="auto-nested"/);

    for (const relPath of [
      'arc/blocks/mrr-waterfall/mrr-waterfall.tsx',
      'arc/blocks/budget-variance/budget-variance.tsx',
      'arc/blocks/small-multiples/small-multiples.tsx',
      'arc/blocks/kpi-drilldown/kpi-drilldown.tsx',
      'arc/blocks/revenue-globe/revenue-globe.tsx',
      'arc/blocks/activity-feed/activity-feed.tsx',
      'arc/blocks/uptime-status/uptime-status.tsx',
      'arc/blocks/pivot-builder/pivot-builder.tsx',
    ]) {
      const tsx = readRel(UI_KIT_SRC, relPath);
      assert.match(tsx, /data-bi-panel="true"/, `${relPath} must emit data-bi-panel="true"`);
    }

    const biShellLayouts = readRel(BI_SHELL_SRC, 'layouts.ts');
    assert.match(biShellLayouts, /DashboardPanel/);
    assert.match(biShellLayouts, /PanelSurface/);
    assert.match(biShellLayouts, /BI_PANEL_SURFACE_CLASS/);
  });

  test('5. foundation.css and factory-themes.css remove panel :hover highlight while keeping :focus-visible, tone-aware, high-contrast, reduced-motion, and scrollbar rules intact', () => {
    const foundationCss = readRel(UI_KIT_SRC, 'arc/foundation.css');
    const factoryThemesCss = readRel(UI_KIT_SRC, 'theme/factory-themes.css');

    for (const token of [
      '--panel-hover-border',
      '--panel-hover-ring',
      '--panel-hover-elevation',
      '--panel-hover-shadow',
      '--panel-scroll-hover-border',
      '--panel-scroll-hover-ring',
      '--panel-scroll-hover-shadow',
      '--panel-transition',
    ]) {
      assert.ok(foundationCss.includes(`${token}:`), `foundation.css must define ${token}`);
    }

    // Focus-visible rules evaluate var(--panel-hover-ring) / var(--panel-scroll-hover-ring) directly
    // so semantic [data-tone] and per-panel ring overrides take effect on keyboard focus
    assert.ok(
      foundationCss.includes('box-shadow: 0 0 0 1px var(--panel-hover-ring), var(--panel-hover-elevation);'),
    );
    assert.ok(
      foundationCss.includes(
        'box-shadow: 0 0 0 2px var(--panel-scroll-hover-ring), var(--panel-hover-elevation);',
      ),
    );

    // Opt-out :not([data-bi-panel="false"]) sits OUTSIDE :is(...) so [data-surface="card"][data-bi-panel="false"] opts out cleanly
    const canonicalSelector =
      ':is([data-bi-panel], .bi-panel-surface, [data-surface="card"]):not([data-bi-panel="false"])';
    assert.ok(foundationCss.includes(canonicalSelector));
    assert.doesNotMatch(foundationCss, /:is\(\[data-bi-panel\]:not\(\[data-bi-panel="false"\]\),/);

    // Panel :hover highlight rules MUST be removed (pointer hover stays calm),
    // while :focus-visible keyboard accessibility outline/ring remains intact.
    const panelSection = foundationCss.slice(
      foundationCss.indexOf('Unified Base Dashboard Panel'),
    );
    assert.doesNotMatch(
      panelSection,
      /:hover\b/,
      'Panel :hover border/ring/shadow highlight rules must be removed from foundation.css',
    );
    assert.ok(
      panelSection.includes(':focus-visible') && panelSection.includes(':has(:focus-visible)'),
      'Keyboard :focus-visible panel rules must remain intact',
    );
    assert.ok(
      foundationCss.includes(':focus-visible {\n  outline:'),
      'Global keyboard :focus-visible outline must remain intact',
    );

    // Semantic tone borders preserved for keyboard focus
    for (const tone of ['danger', 'warning', 'success']) {
      assert.ok(
        foundationCss.includes(`${canonicalSelector}[data-tone="${tone}"]`),
        `foundation.css must preserve semantic border tokens for data-tone="${tone}"`,
      );
    }

    // Nested auto-nested suppresses focus-visible, focus-within, and scrollable focus variants
    assert.ok(foundationCss.includes('[data-bi-panel="auto-nested"]:is('));
    assert.ok(foundationCss.includes(':has([data-scroll-area][data-scrollable="true"]):is(:focus-visible, :has(:focus-visible))'));

    // Standalone midnight dark palette & high-contrast rules in factory-themes.css
    assert.match(
      factoryThemesCss,
      /:root\[data-palette="midnight"\]:not\(\[data-theme="light"\]\)\s*\{[^}]*--panel-hover-border:/,
    );
    assert.ok(
      factoryThemesCss.includes(':root[data-palette="midnight"]:not([data-theme="light"])[data-contrast="high"]'),
      'factory-themes.css must preserve high-contrast panel tokens for standalone midnight palette',
    );
    assert.match(foundationCss, /:root\[data-contrast="high"\]\s*\{[^}]*--panel-hover-border:/);
    assert.match(factoryThemesCss, /:root\[data-theme="light"\]\[data-contrast="high"\][^{]*\{[^}]*--panel-hover-border:/);
    assert.match(factoryThemesCss, /:root\[data-theme="dark"\]\[data-contrast="high"\][^{]*\{[^}]*--panel-hover-border:/);

    // Reduced motion via both media query and data-reduce-motion attribute
    assert.match(foundationCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[^}]*transition:\s*none;/);
    assert.match(foundationCss, /:root\[data-reduce-motion="true"\][^}]*transition:\s*none;/);

    // Zero layout shift: panel block must not use transform
    assert.doesNotMatch(panelSection, /\btransform\s*:/, 'Base panel rules must not shift layout via transform');
  });

  test('6. Runtime ScrollArea + ScrollThumb lifecycle updates data-scrollable, clears data-scroll-focus, and avoids stuck flags across axis switches and shrinking', () => {
    const harness = setupMiniDom();
    activeHarness = harness;
    const root = createRoot(harness.rootContainer as unknown as Element);
    activeRoot = root;

    const viewportBox: { current: FakeDomElement | null } = { current: null };
    const captureViewport = (el: HTMLDivElement | null) => {
      viewportBox.current = el as unknown as FakeDomElement | null;
    };

    act(() => {
      root.render(
        React.createElement(
          ScrollArea,
          { axis: 'vertical', viewportRef: captureViewport },
          React.createElement('div', null, 'Tall content'),
        ),
      );
    });

    const scrollRoot = harness.rootContainer.children[0] as FakeDomElement;
    assert.ok(scrollRoot, 'ScrollArea root element must mount');
    const viewportEl = viewportBox.current;
    assert.ok(viewportEl, 'ScrollArea viewport ref must resolve');
    assert.equal(scrollRoot.getAttribute('data-scrollable'), 'false');

    // Simulate vertical overflow growth -> data-scrollable & data-scrollable-y flip true
    viewportEl.clientHeight = 160;
    viewportEl.scrollHeight = 480;
    act(() => {
      harness.triggerResize();
    });
    assert.equal(scrollRoot.getAttribute('data-scrollable'), 'true');
    assert.equal(scrollRoot.getAttribute('data-scrollable-y'), 'true');
    assert.equal(scrollRoot.getAttribute('data-scrollable-x'), 'false');

    // Simulate user scrolling -> data-scroll-focus="true"
    viewportEl.scrollTop = 60;
    act(() => {
      viewportEl.dispatchSimpleEvent('scroll');
    });
    assert.equal(scrollRoot.getAttribute('data-scroll-focus'), 'true');

    // Switch axis from "vertical" to "horizontal" where horizontal does NOT overflow ->
    // data-scrollable, data-scrollable-y, and data-scroll-focus must all clear cleanly!
    viewportEl.clientWidth = 300;
    viewportEl.scrollWidth = 300;
    act(() => {
      root.render(
        React.createElement(
          ScrollArea,
          { axis: 'horizontal', viewportRef: captureViewport },
          React.createElement('div', null, 'Horizontal content'),
        ),
      );
    });
    assert.equal(scrollRoot.getAttribute('data-axis'), 'horizontal');
    assert.equal(scrollRoot.getAttribute('data-scrollable'), 'false');
    assert.equal(scrollRoot.getAttribute('data-scrollable-y'), 'false');
    assert.equal(scrollRoot.getAttribute('data-scrollable-x'), 'false');
    assert.equal(
      scrollRoot.getAttribute('data-scroll-focus'),
      null,
      'data-scroll-focus must not stay stuck true after axis switch',
    );

    // Shrink vertical content while in horizontal mode, then switch back to vertical -> must stay false (never stuck true)
    viewportEl.scrollHeight = 160;
    act(() => {
      root.render(
        React.createElement(
          ScrollArea,
          { axis: 'vertical', viewportRef: captureViewport },
          React.createElement('div', null, 'Short content'),
        ),
      );
    });
    assert.equal(scrollRoot.getAttribute('data-scrollable'), 'false');
    assert.equal(scrollRoot.getAttribute('data-scrollable-y'), 'false');

    // Dual-axis (axis="both") with ONLY vertical overflow: scrolling must not set active state on non-overflowing
    // horizontal axis, and shrinking vertical overflow must immediately clear data-scroll-focus & thumb data-visible.
    viewportEl.clientHeight = 160;
    viewportEl.scrollHeight = 420;
    viewportEl.clientWidth = 300;
    viewportEl.scrollWidth = 300;
    act(() => {
      root.render(
        React.createElement(
          ScrollArea,
          { axis: 'both', viewportRef: captureViewport },
          React.createElement('div', null, 'Dual-axis content'),
        ),
      );
      harness.triggerResize();
    });
    assert.equal(scrollRoot.getAttribute('data-scrollable-y'), 'true');
    assert.equal(scrollRoot.getAttribute('data-scrollable-x'), 'false');

    viewportEl.scrollTop = 40;
    act(() => {
      viewportEl.dispatchSimpleEvent('scroll');
    });
    assert.equal(scrollRoot.getAttribute('data-scroll-focus'), 'true');

    // Shrink vertical content -> data-scroll-focus clears immediately (not kept alive by horizontal listener)
    viewportEl.scrollHeight = 160;
    act(() => {
      harness.triggerResize();
    });
    assert.equal(scrollRoot.getAttribute('data-scrollable'), 'false');
    assert.equal(
      scrollRoot.getAttribute('data-scroll-focus'),
      null,
      'Non-overflowing horizontal thumb must not keep data-scroll-focus alive when vertical shrinks',
    );

    // Regrow vertical content -> remounted thumb starts hidden (data-visible is not stale from prior scroll)
    viewportEl.scrollHeight = 420;
    act(() => {
      harness.triggerResize();
    });
    const thumbEl = scrollRoot.children.find(
      (child) => child instanceof FakeDomElement && child.hasAttribute('data-scroll-thumb'),
    ) as FakeDomElement | undefined;
    assert.ok(thumbEl, 'Vertical scroll thumb must remount when content regrows');
    assert.equal(
      thumbEl.getAttribute('data-visible'),
      null,
      'Remounted thumb after shrink->regrow must not retain stale data-visible="true"',
    );
  });
});
