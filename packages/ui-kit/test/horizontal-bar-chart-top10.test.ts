import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  DEFAULT_HORIZONTAL_BAR_MAX_ITEMS,
  HorizontalBarChart,
  type HorizontalBarDatum,
} from '../src/arc/horizontal-bar-chart/index.ts';
import {
  DEFAULT_HORIZONTAL_BAR_MAX_ITEMS as ROOT_DEFAULT_MAX_ITEMS,
  HorizontalBarChart as RootHorizontalBarChart,
} from '../src/index.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_KIT_ROOT = path.resolve(__dirname, '..');
const COMPONENT_DIR = path.join(UI_KIT_ROOT, 'src/arc/horizontal-bar-chart');
const CSS_PATH = path.join(COMPONENT_DIR, 'horizontal-bar-chart.module.css');
const TSX_PATH = path.join(COMPONENT_DIR, 'horizontal-bar-chart.tsx');

function makeItems(count: number): HorizontalBarDatum[] {
  return Array.from({ length: count }, (_, idx) => ({
    key: `item-${idx + 1}`,
    label: `Category ${idx + 1}`,
    value: (count - idx) * 10,
  }));
}

interface MinimalNode {
  nodeType: number;
  tagName?: string;
  children?: MinimalNode[];
  parentNode: MinimalNode | null;
  textContent: string;
  data?: string;
  attributes?: Map<string, string>;
  style?: Record<string, string>;
  getAttribute?: (name: string) => string | null;
  hasAttribute?: (name: string) => boolean;
}

function walkElements(root: MinimalNode, predicate: (el: MinimalNode) => boolean): MinimalNode[] {
  if (root.nodeType !== 1) return [];
  const matches: MinimalNode[] = predicate(root) ? [root] : [];
  for (const child of root.children ?? []) {
    matches.push(...walkElements(child, predicate));
  }
  return matches;
}

function findByAttr(root: MinimalNode, attr: string, value?: string): MinimalNode[] {
  return walkElements(root, (el) =>
    value === undefined ? Boolean(el.hasAttribute?.(attr)) : el.getAttribute?.(attr) === value,
  );
}

function triggerReactEvent(el: MinimalNode, handlerName: string): void {
  const key = Object.keys(el).find((prop) => prop.startsWith('__reactProps$'));
  if (!key) return;
  const props = (el as unknown as Record<string, Record<string, unknown>>)[key];
  const fn = props?.[handlerName];
  if (typeof fn === 'function') {
    fn({
      preventDefault() {},
      stopPropagation() {},
      target: el,
      currentTarget: el,
    });
  }
}

function installDomHarness(): { rootContainer: MinimalNode; restore: () => void } {
  class MiniEvent {
    type: string;
    constructor(type: string) {
      this.type = type;
    }
    preventDefault() {}
    stopPropagation() {}
  }

  class MiniNode {
    nodeType: number;
    parentNode: MiniNode | null = null;
    ownerDocument: MiniDocument | null = null;
    children: MiniNode[] = [];
    data = '';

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
    get nextSibling(): MiniNode | null {
      if (!this.parentNode) return null;
      const idx = this.parentNode.children.indexOf(this);
      return idx >= 0 ? (this.parentNode.children[idx + 1] ?? null) : null;
    }
    get nodeValue() {
      return this.data;
    }
    set nodeValue(val: string) {
      this.data = String(val ?? '');
    }
    get textContent(): string {
      if (this.nodeType === 3 || this.nodeType === 8) return this.data;
      return this.children.map((c) => c.textContent).join('');
    }
    set textContent(val: string) {
      if (this.nodeType === 3 || this.nodeType === 8) {
        this.data = String(val ?? '');
        return;
      }
      this.children.length = 0;
      if (val) {
        const text = new MiniNode(3);
        text.data = String(val);
        text.ownerDocument = this.ownerDocument;
        this.appendChild(text);
      }
    }
    appendChild<T extends MiniNode>(child: T): T {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    insertBefore<T extends MiniNode>(child: T, ref: MiniNode | null): T {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx === -1) this.children.push(child);
      else this.children.splice(idx, 0, child);
      return child;
    }
    removeChild<T extends MiniNode>(child: T): T {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
      child.parentNode = null;
      return child;
    }
    addEventListener() {}
    removeEventListener() {}
  }

  class MiniElement extends MiniNode {
    tagName: string;
    nodeName: string;
    attributes = new Map<string, string>();
    style: Record<string, string> & {
      setProperty: (k: string, v: string) => void;
      removeProperty: (k: string) => void;
    };

    constructor(tag: string) {
      super(1);
      this.tagName = tag.toUpperCase();
      this.nodeName = this.tagName;
      const styleStore: Record<string, string> = {};
      this.style = Object.assign(styleStore, {
        setProperty(k: string, v: string) {
          if (v === '' || v == null) delete styleStore[k];
          else styleStore[k] = String(v);
        },
        removeProperty(k: string) {
          delete styleStore[k];
        },
      });
    }

    get className() {
      return this.attributes.get('class') ?? '';
    }
    set className(val: string) {
      this.attributes.set('class', String(val ?? ''));
    }
    get id() {
      return this.attributes.get('id') ?? '';
    }
    set id(val: string) {
      this.attributes.set('id', String(val ?? ''));
    }
    setAttribute(name: string, value: string) {
      this.attributes.set(name.toLowerCase(), String(value));
    }
    getAttribute(name: string) {
      return this.attributes.get(name.toLowerCase()) ?? null;
    }
    hasAttribute(name: string) {
      return this.attributes.has(name.toLowerCase());
    }
    removeAttribute(name: string) {
      this.attributes.delete(name.toLowerCase());
    }
    querySelectorAll() {
      return [];
    }
  }

  class MiniDocument extends MiniNode {
    documentElement: MiniElement;
    body: MiniElement;
    head: MiniElement;
    defaultView: unknown;

    constructor() {
      super(9);
      this.ownerDocument = this;
      this.documentElement = this.createElement('html');
      this.head = this.createElement('head');
      this.body = this.createElement('body');
      this.documentElement.appendChild(this.head);
      this.documentElement.appendChild(this.body);
    }

    createElement(tag: string) {
      const el = new MiniElement(tag);
      el.ownerDocument = this;
      return el;
    }
    createElementNS(_ns: string, tag: string) {
      return this.createElement(tag);
    }
    createTextNode(text: string) {
      const node = new MiniNode(3);
      node.data = String(text ?? '');
      node.ownerDocument = this;
      return node;
    }
    createComment(text: string) {
      const node = new MiniNode(8);
      node.data = String(text ?? '');
      node.ownerDocument = this;
      return node;
    }
  }

  const doc = new MiniDocument();
  const rootContainer = doc.createElement('div');
  doc.body.appendChild(rootContainer);

  const g = globalThis as Record<string, unknown>;
  const saved = {
    window: g.window,
    document: g.document,
    Element: g.Element,
    HTMLElement: g.HTMLElement,
    Node: g.Node,
    Event: g.Event,
    IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
  };

  class MiniIFrameElement extends MiniElement {}

  const win = {
    document: doc,
    Event: MiniEvent,
    Element: MiniElement,
    HTMLElement: MiniElement,
    HTMLIFrameElement: MiniIFrameElement,
    Node: MiniNode,
    addEventListener() {},
    removeEventListener() {},
  };
  doc.defaultView = win;

  g.window = win;
  g.document = doc;
  g.Element = MiniElement;
  g.HTMLElement = MiniElement;
  g.Node = MiniNode;
  g.Event = MiniEvent;
  g.IS_REACT_ACT_ENVIRONMENT = true;

  return {
    rootContainer: rootContainer as unknown as MinimalNode,
    restore() {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete g[k];
        else g[k] = v;
      }
    },
  };
}

let activeCleanup: (() => void) | null = null;

afterEach(() => {
  if (activeCleanup) {
    activeCleanup();
    activeCleanup = null;
  }
});

describe('HorizontalBarChart default maxItems = 10 Top-N cap (#28-Base)', () => {
  test('1. Exports DEFAULT_HORIZONTAL_BAR_MAX_ITEMS = 10 from subpath and root package barrel', () => {
    assert.equal(DEFAULT_HORIZONTAL_BAR_MAX_ITEMS, 10);
    assert.equal(ROOT_DEFAULT_MAX_ITEMS, 10);
    assert.equal(RootHorizontalBarChart, HorizontalBarChart);
  });

  test('2. Default maxItems = 10 truncates 15 items to 10 rendered rows and renders accessible hint outside subgrid list', async () => {
    const harness = installDomHarness();
    let root: Root | null = null;
    activeCleanup = () => {
      if (root) {
        act(() => {
          root!.unmount();
        });
        root = null;
      }
      harness.restore();
    };

    const items = makeItems(15);

    await act(async () => {
      root = createRoot(harness.rootContainer as unknown as Element);
      root.render(
        React.createElement(HorizontalBarChart, {
          label: 'Revenue by Region',
          data: items,
        }),
      );
    });

    const figure = walkElements(harness.rootContainer, (el) => el.tagName === 'FIGURE')[0]!;
    assert.equal(figure.getAttribute?.('data-truncated'), 'true');

    const rows = findByAttr(harness.rootContainer, 'data-hbar-row');
    assert.equal(rows.length, 10, 'Default cap must render exactly 10 rows');
    assert.deepEqual(
      rows.map((r) => r.getAttribute?.('data-hbar-row')),
      items.slice(0, 10).map((d) => d.key),
    );

    const srTableRows = walkElements(
      harness.rootContainer,
      (el) => el.tagName === 'TR' && el.parentNode?.tagName === 'TBODY',
    );
    assert.equal(srTableRows.length, 10, 'Screen-reader table must align with visible slice');

    const hints = findByAttr(
      harness.rootContainer,
      'data-testid',
      'horizontal-bar-chart-truncated-hint',
    );
    assert.equal(hints.length, 1);
    const hint = hints[0]!;
    assert.equal(hint.getAttribute?.('data-shown'), '10');
    assert.equal(hint.getAttribute?.('data-total'), '15');
    assert.equal(hint.textContent, 'Top 10 / 15');
    assert.equal(
      hint.parentNode,
      figure,
      'Truncated hint must sit directly inside <figure>, cleanly outside the CSS subgrid <ul>',
    );
  });

  test('3. Data length <= 10 renders all rows with NO truncation hint', async () => {
    const harness = installDomHarness();
    let root: Root | null = null;
    activeCleanup = () => {
      if (root) {
        act(() => {
          root!.unmount();
        });
        root = null;
      }
      harness.restore();
    };

    for (const count of [1, 4, 10]) {
      await act(async () => {
        if (!root) root = createRoot(harness.rootContainer as unknown as Element);
        root.render(
          React.createElement(HorizontalBarChart, {
            label: `Items ${count}`,
            data: makeItems(count),
          }),
        );
      });

      const figure = walkElements(harness.rootContainer, (el) => el.tagName === 'FIGURE')[0]!;
      assert.equal(figure.getAttribute?.('data-truncated'), null);
      assert.equal(findByAttr(harness.rootContainer, 'data-hbar-row').length, count);
      assert.equal(
        findByAttr(harness.rootContainer, 'data-testid', 'horizontal-bar-chart-truncated-hint')
          .length,
        0,
        `Count ${count} <= 10 must not render truncation hint`,
      );
    }
  });

  test('4. Custom maxItems, Infinity opt-out, formatTruncatedLabel, and showTruncatedHint=false', async () => {
    const harness = installDomHarness();
    let root: Root | null = null;
    activeCleanup = () => {
      if (root) {
        act(() => {
          root!.unmount();
        });
        root = null;
      }
      harness.restore();
    };

    const items = makeItems(15);

    // Custom maxItems = 5
    await act(async () => {
      root = createRoot(harness.rootContainer as unknown as Element);
      root.render(
        React.createElement(HorizontalBarChart, {
          label: 'Custom Cap',
          data: items,
          maxItems: 5,
        }),
      );
    });
    assert.equal(findByAttr(harness.rootContainer, 'data-hbar-row').length, 5);
    const hint5 = findByAttr(
      harness.rootContainer,
      'data-testid',
      'horizontal-bar-chart-truncated-hint',
    )[0]!;
    assert.equal(hint5.getAttribute?.('data-shown'), '5');
    assert.equal(hint5.getAttribute?.('data-total'), '15');
    assert.equal(hint5.textContent, 'Top 5 / 15');

    // Fractional positive maxItems = 5.9 floors cleanly to 5
    await act(async () => {
      root!.render(
        React.createElement(HorizontalBarChart, {
          label: 'Fractional Cap',
          data: items,
          maxItems: 5.9,
        }),
      );
    });
    assert.equal(findByAttr(harness.rootContainer, 'data-hbar-row').length, 5);

    // Custom formatTruncatedLabel
    await act(async () => {
      root!.render(
        React.createElement(HorizontalBarChart, {
          label: 'Localized Cap',
          data: items,
          maxItems: 7,
          formatTruncatedLabel: (shown, total) => `Showing ${shown} of ${total}`,
        }),
      );
    });
    const customHint = findByAttr(
      harness.rootContainer,
      'data-testid',
      'horizontal-bar-chart-truncated-hint',
    )[0]!;
    assert.equal(customHint.textContent, 'Showing 7 of 15');
    assert.equal(customHint.getAttribute?.('data-shown'), '7');
    assert.equal(customHint.getAttribute?.('data-total'), '15');

    // showTruncatedHint = false hides hint while keeping row cap
    await act(async () => {
      root!.render(
        React.createElement(HorizontalBarChart, {
          label: 'Hidden Hint Cap',
          data: items,
          maxItems: 6,
          showTruncatedHint: false,
        }),
      );
    });
    const figureHiddenHint = walkElements(
      harness.rootContainer,
      (el) => el.tagName === 'FIGURE',
    )[0]!;
    assert.equal(figureHiddenHint.getAttribute?.('data-truncated'), 'true');
    assert.equal(findByAttr(harness.rootContainer, 'data-hbar-row').length, 6);
    assert.equal(
      findByAttr(harness.rootContainer, 'data-testid', 'horizontal-bar-chart-truncated-hint')
        .length,
      0,
    );

    // maxItems = Infinity disables truncation completely
    await act(async () => {
      root!.render(
        React.createElement(HorizontalBarChart, {
          label: 'Uncapped',
          data: items,
          maxItems: Number.POSITIVE_INFINITY,
        }),
      );
    });
    const figureUncapped = walkElements(harness.rootContainer, (el) => el.tagName === 'FIGURE')[0]!;
    assert.equal(figureUncapped.getAttribute?.('data-truncated'), null);
    assert.equal(findByAttr(harness.rootContainer, 'data-hbar-row').length, 15);
    assert.equal(
      findByAttr(harness.rootContainer, 'data-testid', 'horizontal-bar-chart-truncated-hint')
        .length,
      0,
    );

    // maxItems = 1 hides average indicator because fewer than 2 visible rows remain
    await act(async () => {
      root!.render(
        React.createElement(HorizontalBarChart, {
          label: 'Single Visible',
          data: items,
          maxItems: 1,
          showAverage: true,
        }),
      );
    });
    assert.equal(findByAttr(harness.rootContainer, 'data-hbar-row').length, 1);
    assert.equal(harness.rootContainer.textContent.includes('Average'), false);
    assert.equal(
      findByAttr(harness.rootContainer, 'data-testid', 'horizontal-bar-chart-truncated-hint')[0]
        ?.textContent,
      'Top 1 / 15',
    );
  });

  test('5. Invalid maxItems edge cases (0, negative, fractional < 1, NaN, -Infinity) and empty data are handled safely', () => {
    const items = makeItems(12);

    for (const invalidMax of [0, -1, -10, 0.5, Number.NaN, Number.NEGATIVE_INFINITY]) {
      const html = renderToStaticMarkup(
        React.createElement(HorizontalBarChart, {
          label: 'Edge Max',
          data: items,
          maxItems: invalidMax,
        }),
      );
      const rowMatches = html.match(/data-hbar-row="/g) ?? [];
      assert.equal(
        rowMatches.length,
        12,
        `Invalid maxItems (${String(invalidMax)}) must safely fall back to rendering all 12 rows`,
      );
      assert.equal(
        html.includes('horizontal-bar-chart-truncated-hint'),
        false,
        `Invalid maxItems (${String(invalidMax)}) must not render truncation hint`,
      );
      assert.equal(html.includes('NaN'), false, 'Rendered markup must never contain NaN');
    }

    const emptyHtml = renderToStaticMarkup(
      React.createElement(HorizontalBarChart, {
        label: 'Empty Dataset',
        emptyLabel: 'No items available',
        data: [],
        maxItems: 10,
      }),
    );
    assert.ok(emptyHtml.includes('No items available'));
    assert.equal(emptyHtml.includes('horizontal-bar-chart-truncated-hint'), false);
    assert.equal(emptyHtml.includes('NaN'), false);
  });

  test('6. Bar scaling, stats/average calculation, and leading detection align deterministically with visibleData', async () => {
    const harness = installDomHarness();
    let root: Root | null = null;
    activeCleanup = () => {
      if (root) {
        act(() => {
          root!.unmount();
        });
        root = null;
      }
      harness.restore();
    };

    // Visible Top-10 values: 100, 90, ..., 10 (sum = 550, mean = 55, min = 0, max = 100, no negative, no leading).
    // Hidden rows #11 and #12 have extreme outlier values (500 and -300) and a leading element.
    const dataset: HorizontalBarDatum[] = [
      ...Array.from({ length: 10 }, (_, idx) => ({
        key: `top-${idx + 1}`,
        label: `Top ${idx + 1}`,
        value: (10 - idx) * 10,
      })),
      {
        key: 'hidden-high',
        label: 'Hidden High',
        value: 500,
        leading: React.createElement('span', null, 'H'),
      },
      {
        key: 'hidden-neg',
        label: 'Hidden Negative',
        value: -300,
      },
    ];

    await act(async () => {
      root = createRoot(harness.rootContainer as unknown as Element);
      root.render(
        React.createElement(HorizontalBarChart, {
          label: 'Scaled Top 10',
          data: dataset,
          showAverage: true,
          formatValue: (v) => v.toFixed(1),
        }),
      );
    });

    const figureTruncated = walkElements(
      harness.rootContainer,
      (el) => el.tagName === 'FIGURE',
    )[0]!;
    assert.equal(
      figureTruncated.getAttribute?.('data-has-leading'),
      null,
      'Hidden row leading slot must not widen visible rows',
    );
    assert.ok(
      harness.rootContainer.textContent.includes('Average55.0'),
      'Header average must reflect mean of visible Top-10 rows (55.0)',
    );

    const firstRow = findByAttr(harness.rootContainer, 'data-hbar-row', 'top-1')[0]!;
    const firstRowStyledSpans = walkElements(
      firstRow,
      (el) => el.tagName === 'SPAN' && Boolean(el.style?.width || el.style?.left),
    );
    const barEl = firstRowStyledSpans.find((el) => Boolean(el.style?.width));
    assert.ok(barEl, 'Top visible row must render a bar element');
    assert.equal(barEl.style?.left, '0.00%');
    assert.equal(
      barEl.style?.width,
      '100.00%',
      'Top visible bar (100) must fill 100% of track without being squished by hidden 500 outlier',
    );

    const avgOverlay = firstRowStyledSpans.find(
      (el) => !el.style?.width && el.style?.left === '55.00%',
    );
    assert.ok(avgOverlay, 'Average line must sit at 55.00% for visible Top-10 slice');

    // Now render uncapped (maxItems = Infinity): scale expands to [-300, 500] (span 800),
    // mean = (550 + 500 - 300) / 12 = 62.5, zeroPct = 37.50%, avgPct = 45.31%, and leading is detected.
    await act(async () => {
      root!.render(
        React.createElement(HorizontalBarChart, {
          label: 'Scaled Uncapped',
          data: dataset,
          maxItems: Number.POSITIVE_INFINITY,
          showAverage: true,
          formatValue: (v) => v.toFixed(1),
        }),
      );
    });

    const figureUncapped = walkElements(harness.rootContainer, (el) => el.tagName === 'FIGURE')[0]!;
    assert.equal(figureUncapped.getAttribute?.('data-has-leading'), 'true');
    assert.ok(
      harness.rootContainer.textContent.includes('Average62.5'),
      'Uncapped average must reflect all 12 rows (62.5)',
    );

    const uncappedTopRow = findByAttr(harness.rootContainer, 'data-hbar-row', 'top-1')[0]!;
    const uncappedSpans = walkElements(
      uncappedTopRow,
      (el) => el.tagName === 'SPAN' && Boolean(el.style?.width || el.style?.left),
    );
    const uncappedBar = uncappedSpans.find((el) => Boolean(el.style?.width));
    assert.equal(uncappedBar?.style?.left, '37.50%');
    assert.equal(uncappedBar?.style?.width, '12.50%');
    assert.ok(
      uncappedSpans.some((el) => !el.style?.width && el.style?.left === '37.50%'),
      'Zero reference line must sit at 37.50%',
    );
    assert.ok(
      uncappedSpans.some((el) => !el.style?.width && el.style?.left === '45.31%'),
      'Uncapped average line must sit at 45.31%',
    );

    // All-zero visible slice with non-zero hidden row must never produce NaN or divide-by-zero
    const zeroVisibleHtml = renderToStaticMarkup(
      React.createElement(HorizontalBarChart, {
        label: 'Zero Visible',
        maxItems: 2,
        data: [
          { key: 'z1', label: 'Zero 1', value: 0 },
          { key: 'z2', label: 'Zero 2', value: 0 },
          { key: 'z3', label: 'Hidden 100', value: 100 },
        ],
      }),
    );
    assert.equal(zeroVisibleHtml.includes('NaN'), false);
    assert.ok(zeroVisibleHtml.includes('left:0.00%'));
  });

  test('7. Dynamic maxItems shrink and data replacement clear stale activeKey without resurrecting hover on re-expand', async () => {
    const harness = installDomHarness();
    let root: Root | null = null;
    activeCleanup = () => {
      if (root) {
        act(() => {
          root!.unmount();
        });
        root = null;
      }
      harness.restore();
    };

    const items = makeItems(8);
    await act(async () => {
      root = createRoot(harness.rootContainer as unknown as Element);
      root.render(
        React.createElement(HorizontalBarChart, {
          label: 'Dynamic Cap',
          data: items,
          maxItems: 8,
        }),
      );
    });

    const row8 = findByAttr(harness.rootContainer, 'data-hbar-row', 'item-8')[0]!;
    await act(async () => {
      triggerReactEvent(row8, 'onPointerEnter');
    });
    const listBefore = walkElements(harness.rootContainer, (el) => el.tagName === 'UL')[0]!;
    assert.equal(listBefore.getAttribute?.('data-hovering'), 'true');
    assert.equal(row8.getAttribute?.('data-active'), 'true');

    // Shrink maxItems so item-8 is truncated out
    await act(async () => {
      root!.render(
        React.createElement(HorizontalBarChart, {
          label: 'Dynamic Cap',
          data: items,
          maxItems: 5,
        }),
      );
    });
    const listShrunk = walkElements(harness.rootContainer, (el) => el.tagName === 'UL')[0]!;
    assert.equal(
      listShrunk.getAttribute?.('data-hovering'),
      null,
      'Shrinking maxItems past activeKey must not leave all visible bars dimmed',
    );

    // Re-expand maxItems: previously hovered row must NOT resurrect data-active or data-hovering
    await act(async () => {
      root!.render(
        React.createElement(HorizontalBarChart, {
          label: 'Dynamic Cap',
          data: items,
          maxItems: 8,
        }),
      );
    });
    const listReexpanded = walkElements(harness.rootContainer, (el) => el.tagName === 'UL')[0]!;
    assert.equal(
      listReexpanded.getAttribute?.('data-hovering'),
      null,
      'Re-expanding maxItems must not resurrect stale data-hovering',
    );
    assert.equal(
      findByAttr(harness.rootContainer, 'data-active', 'true').length,
      0,
      'Re-expanding maxItems must not resurrect stale data-active on previously truncated row',
    );

    // Also verify data replacement removing active key then re-introducing it stays cleared
    const row2 = findByAttr(harness.rootContainer, 'data-hbar-row', 'item-2')[0]!;
    await act(async () => {
      triggerReactEvent(row2, 'onPointerEnter');
    });
    assert.equal(listReexpanded.getAttribute?.('data-hovering'), 'true');

    await act(async () => {
      root!.render(
        React.createElement(HorizontalBarChart, {
          label: 'Dynamic Cap',
          data: items.filter((d) => d.key !== 'item-2'),
          maxItems: 8,
        }),
      );
    });
    assert.equal(
      walkElements(harness.rootContainer, (el) => el.tagName === 'UL')[0]?.getAttribute?.(
        'data-hovering',
      ),
      null,
    );

    await act(async () => {
      root!.render(
        React.createElement(HorizontalBarChart, {
          label: 'Dynamic Cap',
          data: items,
          maxItems: 8,
        }),
      );
    });
    assert.equal(
      walkElements(harness.rootContainer, (el) => el.tagName === 'UL')[0]?.getAttribute?.(
        'data-hovering',
      ),
      null,
      'Re-adding removed active datum must not resurrect stale data-hovering',
    );
    assert.equal(findByAttr(harness.rootContainer, 'data-active', 'true').length, 0);
  });

  test('8. CSS token hygiene and domain-agnostic guardrails', () => {
    const css = fs.readFileSync(CSS_PATH, 'utf8');
    const tsx = fs.readFileSync(TSX_PATH, 'utf8');

    assert.equal(
      /#[0-9a-fA-F]{3,8}\b/.test(css),
      false,
      'horizontal-bar-chart.module.css must not contain hardcoded hex colors',
    );
    assert.match(css, /\.truncatedHint\s*\{[\s\S]*color:\s*var\(--text-muted\);/);
    assert.equal(/\boverflow(?:-[xy])?:\s*(auto|scroll)\b/.test(css), false);
    assert.equal(/\bscrollbar-width\b/.test(css), false);
    assert.equal(/\bfeishu\b/i.test(css), false);
    assert.equal(/\bfeishu\b/i.test(tsx), false);
    assert.equal(/\.\.\/.*(?:app|domain)/i.test(tsx), false);
  });
});
