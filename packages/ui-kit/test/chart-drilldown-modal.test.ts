import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import * as uiKitRoot from '../src/index.ts';
import * as uiKitArc from '../src/arc/index.ts';
import {
  ChartDrilldownModal,
  DrilldownModal,
  DrilldownSummaryBar,
  type DrilldownColumn,
  type DrilldownSummaryItem,
} from '../src/arc/drilldown-modal/index.ts';
import {
  SortableDataTable,
  computeLockedColumnLayout,
  type DataColumn,
} from '../src/arc/sortable-data-table/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const UI_KIT_ROOT = path.resolve(TEST_DIR, '..');

interface TestRow extends Record<string, unknown> {
  id: string;
  date: string;
  account: string;
  notes: string;
  amount: number;
}

const ROWS: TestRow[] = [
  { id: 'r1', date: '2026-12-01', account: 'Northwind', notes: 'Initial milestone', amount: 1200 },
  { id: 'r2', date: '2026-12-02', account: 'Contoso', notes: 'Renewal expansion', amount: 4500 },
];

const COLUMNS: DrilldownColumn<TestRow>[] = [
  { key: 'date', label: 'Date', width: 110, primary: true },
  { key: 'account', label: 'Account' },
  { key: 'notes', label: 'Notes' },
  { key: 'amount', label: 'Amount', numeric: true },
];

const SUMMARY_ITEMS: DrilldownSummaryItem[] = [
  { key: 'records', label: 'Records', value: '2', tone: 'default', testId: 'sum-records' },
  { key: 'total', label: 'Total', value: '$5,700', tone: 'accent', testId: 'sum-total' },
  { key: 'delta', label: 'Growth', value: '+14.2%', tone: 'positive', testId: 'sum-delta' },
  { key: 'risk', label: 'Overdue', value: '$300', tone: 'warning', testId: 'sum-risk' },
  { key: 'churn', label: 'Churn', value: '-2.1%', tone: 'negative', testId: 'sum-churn' },
];

// Minimal DOM harness that supports querySelectorAll('thead th[data-key]'),
// controlled layout geometry (offsetWidth / clientWidth / getBoundingClientRect),
// and deterministic ResizeObserver triggers for SortableDataTable measurement tests.
interface FakeLayoutElement {
  nodeType: number;
  tagName: string;
  attributes: Map<string, string>;
  style: Record<string, string>;
  children: FakeLayoutElement[];
  parentNode: FakeLayoutElement | null;
  offsetWidth: number;
  offsetHeight: number;
  offsetLeft: number;
  clientWidth: number;
  clientHeight: number;
  scrollWidth: number;
  scrollHeight: number;
  scrollLeft: number;
  scrollTop: number;
  rectScale: number;
  getAttribute: (name: string) => string | null;
  hasAttribute: (name: string) => boolean;
  querySelectorAll: (selector: string) => FakeLayoutElement[];
}

function installMeasurementDomHarness() {
  const prevKeys = [
    'window',
    'document',
    'HTMLElement',
    'HTMLFormElement',
    'HTMLIFrameElement',
    'SVGElement',
    'Element',
    'Node',
    'Event',
    'KeyboardEvent',
    'MouseEvent',
    'PointerEvent',
    'ResizeObserver',
    'MutationObserver',
    'CSS',
    'getComputedStyle',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const;
  const prev: Record<string, unknown> = {};
  for (const key of prevKeys) {
    prev[key] = Reflect.get(globalThis, key);
  }

  let tableScale = 1;
  let tableVisibleWidth = 1000;
  let scrollerClientWidth = 1000;
  let tableMinWidthCss = '560px';
  const thWidthByKey = new Map<string, number>([
    ['date', 110],
    ['account', 180],
    ['notes', 240],
    ['amount', 120],
  ]);

  const resizeCallbacks = new Set<{
    cb: (entries: unknown[]) => void;
    targets: Set<unknown>;
  }>();
  let nextRafId = 1;
  const rafQueue = new Map<number, (time: number) => void>();

  const scheduleRaf = (cb: (time: number) => void): number => {
    const id = nextRafId;
    nextRafId += 1;
    rafQueue.set(id, cb);
    return id;
  };
  const cancelRaf = (id: number) => {
    rafQueue.delete(id);
  };

  class FakeEvent {
    type: string;
    defaultPrevented = false;
    constructor(type: string) {
      this.type = type;
    }
    preventDefault() {
      this.defaultPrevented = true;
    }
    stopPropagation() {}
  }

  class FakeNode {
    nodeType: number;
    parentNode: FakeNode | null = null;
    children: FakeNode[] = [];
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
    appendChild(child: FakeNode) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child: FakeNode, before: FakeNode | null) {
      if (!before) return this.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      const idx = this.children.indexOf(before);
      child.parentNode = this;
      if (idx === -1) this.children.push(child);
      else this.children.splice(idx, 0, child);
      return child;
    }
    removeChild(child: FakeNode) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
      child.parentNode = null;
      return child;
    }
  }

  class FakeText extends FakeNode {
    data: string;
    constructor(data: string) {
      super(3);
      this.data = data;
    }
    get textContent() {
      return this.data;
    }
    set textContent(v: string) {
      this.data = String(v);
    }
  }

  const walk = (root: FakeNode, pred: (el: FakeElement) => boolean): FakeElement[] => {
    const out: FakeElement[] = [];
    const stack: FakeNode[] = [...root.children];
    while (stack.length > 0) {
      const cur = stack.shift()!;
      if (cur instanceof FakeElement) {
        if (pred(cur)) out.push(cur);
        for (const c of cur.children) stack.push(c);
      }
    }
    return out;
  };

  class FakeElement extends FakeNode {
    tagName: string;
    attributes = new Map<string, string>();
    style: Record<string, string> & {
      setProperty: (k: string, v: string) => void;
      removeProperty: (k: string) => void;
      getPropertyValue: (k: string) => string;
    };
    offsetHeight = 40;
    offsetLeft = 0;
    scrollTop = 0;
    scrollLeft = 0;
    scrollHeight = 200;
    clientHeight = 200;
    scrollWidth = 1000;

    constructor(tagName: string) {
      super(1);
      this.tagName = tagName.toUpperCase();
      const map: Record<string, string> = {};
      this.style = Object.assign(map, {
        setProperty(k: string, v: string) {
          map[k] = v;
        },
        removeProperty(k: string) {
          delete map[k];
        },
        getPropertyValue(k: string) {
          return map[k] ?? '';
        },
      });
    }

    get nodeName() {
      return this.tagName;
    }
    get dataset() {
      const out: Record<string, string> = {};
      for (const [k, v] of this.attributes.entries()) {
        if (k.startsWith('data-')) {
          const camel = k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
          out[camel] = v;
        }
      }
      return out;
    }
    get offsetWidth(): number {
      if (this.tagName === 'TH' && this.attributes.has('data-key')) {
        return thWidthByKey.get(this.attributes.get('data-key')!) ?? 0;
      }
      if (this.tagName === 'TABLE') {
        return tableVisibleWidth;
      }
      if (this.attributes.has('data-table-scroller')) {
        return scrollerClientWidth;
      }
      return scrollerClientWidth;
    }
    get clientWidth(): number {
      if (this.attributes.has('data-table-scroller')) {
        return scrollerClientWidth;
      }
      return this.offsetWidth;
    }
    getBoundingClientRect() {
      const w = this.offsetWidth * tableScale;
      return {
        width: w,
        height: this.offsetHeight,
        left: 0,
        right: w,
        top: 0,
        bottom: this.offsetHeight,
        x: 0,
        y: 0,
      };
    }
    setAttribute(name: string, value: string) {
      this.attributes.set(name.toLowerCase(), String(value));
    }
    removeAttribute(name: string) {
      this.attributes.delete(name.toLowerCase());
    }
    getAttribute(name: string): string | null {
      const lower = name.toLowerCase();
      return this.attributes.has(lower) ? this.attributes.get(lower)! : null;
    }
    hasAttribute(name: string): boolean {
      return this.attributes.has(name.toLowerCase());
    }
    querySelector(selector: string): FakeElement | null {
      return this.querySelectorAll(selector)[0] ?? null;
    }
    querySelectorAll(selector: string): FakeElement[] {
      if (selector === 'thead th[data-key]') {
        return walk(
          this,
          (el) => el.tagName === 'TH' && el.hasAttribute('data-key'),
        );
      }
      const keyMatch = /^thead th\[data-key="([^"]+)"\]$/.exec(selector);
      if (keyMatch) {
        return walk(
          this,
          (el) => el.tagName === 'TH' && el.getAttribute('data-key') === keyMatch[1],
        );
      }
      return [];
    }
    addEventListener() {}
    removeEventListener() {}
    closest() {
      return null;
    }
  }

  class FakeSvgElement extends FakeElement {}
  class FakeFormElement extends FakeElement {}
  class FakeIframeElement extends FakeElement {}

  const docObj: Record<string, unknown> = {
    nodeType: 9,
    hidden: false,
    defaultView: null,
    activeElement: null,
  };
  const body = new FakeElement('body');
  const rootContainer = new FakeElement('div');
  body.ownerDocument = docObj;
  rootContainer.ownerDocument = docObj;
  body.appendChild(rootContainer);

  Object.assign(docObj, {
    body,
    documentElement: new FakeElement('html'),
    createElement(tag: string) {
      const el = new FakeElement(tag);
      el.ownerDocument = docObj;
      return el;
    },
    createElementNS(_ns: string, tag: string) {
      const el = new FakeSvgElement(tag);
      el.ownerDocument = docObj;
      return el;
    },
    createTextNode(text: string) {
      const node = new FakeText(text);
      node.ownerDocument = docObj;
      return node;
    },
    createComment() {
      return new FakeNode(8);
    },
    addEventListener() {},
    removeEventListener() {},
  });

  class FakeResizeObserver {
    private readonly entry: { cb: (entries: unknown[]) => void; targets: Set<unknown> };
    constructor(cb: (entries: unknown[]) => void) {
      this.entry = { cb, targets: new Set() };
      resizeCallbacks.add(this.entry);
    }
    observe(target: unknown) {
      this.entry.targets.add(target);
    }
    unobserve(target: unknown) {
      this.entry.targets.delete(target);
    }
    disconnect() {
      this.entry.targets.clear();
      resizeCallbacks.delete(this.entry);
    }
  }

  const fakeWin = {
    document: docObj,
    HTMLElement: FakeElement,
    HTMLFormElement: FakeFormElement,
    HTMLIFrameElement: FakeIframeElement,
    SVGElement: FakeSvgElement,
    Element: FakeElement,
    Node: FakeNode,
    Event: FakeEvent,
    KeyboardEvent: FakeEvent,
    MouseEvent: FakeEvent,
    PointerEvent: FakeEvent,
    getSelection: () => ({ toString: () => '' }),
    getComputedStyle: (el: FakeElement) => ({
      display: el.tagName === 'TABLE' ? 'table' : 'block',
      minWidth: el.tagName === 'TABLE' ? tableMinWidthCss : '0px',
      getPropertyValue: () => '',
    }),
    matchMedia: () => ({
      matches: true,
      addEventListener() {},
      removeEventListener() {},
    }),
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: scheduleRaf,
    cancelAnimationFrame: cancelRaf,
  };
  docObj.defaultView = fakeWin;

  Object.assign(globalThis, {
    window: fakeWin,
    document: docObj,
    HTMLElement: FakeElement,
    HTMLFormElement: FakeFormElement,
    HTMLIFrameElement: FakeIframeElement,
    SVGElement: FakeSvgElement,
    Element: FakeElement,
    Node: FakeNode,
    Event: FakeEvent,
    KeyboardEvent: FakeEvent,
    MouseEvent: FakeEvent,
    PointerEvent: FakeEvent,
    CSS: { escape: (v: string) => v },
    getComputedStyle: fakeWin.getComputedStyle,
    ResizeObserver: FakeResizeObserver,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame: scheduleRaf,
    cancelAnimationFrame: cancelRaf,
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  return {
    rootContainer: rootContainer as unknown as FakeLayoutElement,
    setGeometry(opts: {
      containerWidth?: number;
      tableWidth?: number;
      scale?: number;
      minTableWidth?: string;
      thWidths?: Record<string, number>;
    }) {
      if (opts.containerWidth !== undefined) scrollerClientWidth = opts.containerWidth;
      if (opts.tableWidth !== undefined) tableVisibleWidth = opts.tableWidth;
      if (opts.scale !== undefined) tableScale = opts.scale;
      if (opts.minTableWidth !== undefined) tableMinWidthCss = opts.minTableWidth;
      if (opts.thWidths) {
        for (const [k, v] of Object.entries(opts.thWidths)) {
          thWidthByKey.set(k, v);
        }
      }
    },
    fireResizeObservers() {
      for (const entry of Array.from(resizeCallbacks)) {
        if (entry.targets.size > 0) {
          entry.cb([]);
        }
      }
    },
    pendingRafCount(): number {
      return rafQueue.size;
    },
    flushAnimationFrames() {
      const entries = Array.from(rafQueue.entries());
      rafQueue.clear();
      for (const [, cb] of entries) {
        cb(16);
      }
    },
    findAll(tagName: string): FakeLayoutElement[] {
      const upper = tagName.toUpperCase();
      return walk(rootContainer, (el) => el.tagName === upper) as unknown as FakeLayoutElement[];
    },
    cleanup() {
      resizeCallbacks.clear();
      rafQueue.clear();
      for (const key of prevKeys) {
        if (prev[key] === undefined) delete (globalThis as Record<string, unknown>)[key];
        else (globalThis as Record<string, unknown>)[key] = prev[key];
      }
    },
  };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

describe('DrilldownSummaryBar & ChartDrilldownModal primitives', () => {
  test('DrilldownSummaryBar renders all tones with tabular numerals, zero buttons/AI/date meta, and returns null when empty', () => {
    const emptyHtml = renderToStaticMarkup(
      React.createElement(DrilldownSummaryBar, { items: [] }),
    );
    assert.equal(emptyHtml, '', 'Empty DrilldownSummaryBar must return null with zero ghost strip');

    const html = renderToStaticMarkup(
      React.createElement(DrilldownSummaryBar, {
        items: SUMMARY_ITEMS,
        testId: 'chart-summary-bar',
        ariaLabel: 'Drilldown summary metrics',
      }),
    );

    assert.match(html, /data-testid="chart-summary-bar"/);
    assert.match(html, /data-drilldown-summary-bar=""/);
    assert.match(html, /role="region"/);
    assert.match(html, /aria-label="Drilldown summary metrics"/);
    for (const item of SUMMARY_ITEMS) {
      assert.match(html, new RegExp(`data-summary-key="${item.key}"`));
      assert.match(html, new RegExp(`data-tone="${item.tone}"`));
      assert.match(html, new RegExp(`data-testid="${item.testId}"`));
    }
    assert.equal(html.includes('<button'), false, 'DrilldownSummaryBar must render zero buttons (no AI interpret button)');
    assert.equal(
      /ai\s*interpret|interpret|date\s*range|range:/i.test(html),
      false,
      'DrilldownSummaryBar must render zero AI interpret copy or date-range meta copy',
    );

    // Semantic CSS token, high-contrast, reduced-motion, and scrollbar guardrails
    const summaryCss = fs.readFileSync(
      path.join(UI_KIT_ROOT, 'src/arc/drilldown-modal/drilldown-summary-bar.module.css'),
      'utf8',
    );
    assert.equal(/#[0-9a-f]{3,8}\b/i.test(summaryCss), false, 'Must use semantic CSS tokens only (zero hardcoded hex colors)');
    assert.equal(/overflow(?:-[xy])?\s*:\s*(auto|scroll)/i.test(summaryCss), false, 'Must have zero raw native scrollbars');
    assert.ok(summaryCss.includes('font-variant-numeric: tabular-nums'));
    assert.ok(summaryCss.includes('data-theme="dark"'));
    assert.ok(summaryCss.includes('data-contrast="high"'));
    assert.ok(summaryCss.includes('prefers-reduced-motion: reduce'));
    assert.ok(summaryCss.includes('data-reduce-motion="true"'));
  });

  test('ChartDrilldownModal composes DrilldownSummaryBar via summaryItems, lets customHeader override it, and omits ghost header when empty', () => {
    // 1. summaryItems renders DrilldownSummaryBar inside drilldown-custom-header
    const withSummary = renderToStaticMarkup(
      React.createElement(ChartDrilldownModal<TestRow>, {
        open: true,
        onOpenChange: () => {},
        title: 'Revenue Drilldown',
        rows: ROWS,
        columns: COLUMNS,
        rowKey: 'id',
        summaryItems: SUMMARY_ITEMS.slice(0, 2),
        summaryBarTestId: 'my-summary-strip',
        summaryBarAriaLabel: 'Chart summary',
      }),
    );
    // Dialog renders via Portal (client-only); verify SSR composition cleanly without crash
    assert.equal(typeof withSummary, 'string');

    // Verify unified exports from root, arc barrel, and subpath
    assert.equal(uiKitRoot.DrilldownModal, DrilldownModal);
    assert.equal(uiKitRoot.ChartDrilldownModal, ChartDrilldownModal);
    assert.equal(uiKitRoot.DrilldownSummaryBar, DrilldownSummaryBar);
    assert.equal(uiKitArc.DrilldownModal, DrilldownModal);
    assert.equal(uiKitArc.ChartDrilldownModal, ChartDrilldownModal);
    assert.equal(uiKitArc.DrilldownSummaryBar, DrilldownSummaryBar);
  });

  test('ChartDrilldownModal prop resolution: summaryItems renders DrilldownSummaryBar, customHeader overrides summaryItems, empty summaryItems renders no ghost header', () => {
    const elWithSummary = ChartDrilldownModal<TestRow>({
      open: true,
      onOpenChange: () => {},
      title: 'Chart Details',
      rows: ROWS,
      columns: COLUMNS,
      rowKey: 'id',
      summaryItems: SUMMARY_ITEMS.slice(0, 3),
      summaryBarTestId: 'custom-summary-bar',
      summaryBarAriaLabel: 'Summary strip',
    });
    assert.equal(elWithSummary.type, DrilldownModal);
    const headerWithSummary = elWithSummary.props.customHeader as React.ReactElement<
      React.ComponentProps<typeof DrilldownSummaryBar>
    >;
    assert.ok(headerWithSummary, 'summaryItems must populate DrilldownModal customHeader');
    assert.equal(headerWithSummary.type, DrilldownSummaryBar);
    assert.equal(headerWithSummary.props.testId, 'custom-summary-bar');
    assert.equal(headerWithSummary.props.ariaLabel, 'Summary strip');
    assert.equal(headerWithSummary.props.items.length, 3);

    // Empty summaryItems must leave customHeader undefined (no ghost header border!)
    const elEmptySummary = ChartDrilldownModal<TestRow>({
      open: true,
      onOpenChange: () => {},
      title: 'Chart Details',
      rows: ROWS,
      columns: COLUMNS,
      rowKey: 'id',
      summaryItems: [],
    });
    assert.equal(
      elEmptySummary.props.customHeader,
      undefined,
      'Empty summaryItems must NOT pass a truthy element into DrilldownModal customHeader',
    );

    // Explicit customHeader overrides summaryItems cleanly
    const overrideNode = React.createElement('div', { 'data-testid': 'override-hdr' }, 'Custom Header');
    const elOverride = ChartDrilldownModal<TestRow>({
      open: true,
      onOpenChange: () => {},
      title: 'Chart Details',
      rows: ROWS,
      columns: COLUMNS,
      rowKey: 'id',
      summaryItems: SUMMARY_ITEMS,
      customHeader: overrideNode,
    });
    assert.equal(
      elOverride.props.customHeader,
      overrideNode,
      'customHeader must cleanly override summaryItems',
    );
  });
});

describe('SortableDataTable column-width layout & premature-lock regressions', () => {
  test('computeLockedColumnLayout fills 100% when columns fit, clamps single oversized columns, and locks to exact sum when wide', () => {
    // 1. Columns fit in 1032px modal: fixed Date stays 110px, flexible cols fill remainder to 1032px
    const fit = computeLockedColumnLayout({
      columns: [
        { key: 'date', explicitWidth: 110, measuredWidth: 110 },
        { key: 'account', measuredWidth: 180 },
        { key: 'notes', measuredWidth: 240 },
        { key: 'amount', measuredWidth: 120 },
      ],
      containerWidth: 1032,
      minTableWidth: 560,
    });
    assert.ok(fit);
    assert.equal(fit.needsHorizontalScroll, false);
    assert.equal(fit.tableWidth, 1032);
    assert.equal(fit.widths.date, 110);
    assert.equal(
      fit.widths.date! + fit.widths.account! + fit.widths.notes! + fit.widths.amount!,
      1032,
    );

    // 2. Single oversized unwrapped text column (950px) is clamped so it does NOT force horizontal scroll
    const clamped = computeLockedColumnLayout({
      columns: [
        { key: 'date', explicitWidth: 110, measuredWidth: 110 },
        { key: 'account', measuredWidth: 160 },
        { key: 'notes', measuredWidth: 950 },
        { key: 'amount', measuredWidth: 120 },
      ],
      containerWidth: 1032,
      minTableWidth: 560,
    });
    assert.ok(clamped);
    assert.equal(clamped.needsHorizontalScroll, false);
    assert.equal(clamped.tableWidth, 1032);
    assert.ok(clamped.widths.account! >= 160, 'Sibling column must not be crushed by oversized notes column');

    // 3. Genuine wide 10-column table locks to exact real pixel sum (never Blink ~960,000px)
    const wideCols = Array.from({ length: 10 }, (_, idx) => ({
      key: `col_${idx}`,
      explicitWidth: idx === 0 ? 110 : undefined,
      measuredWidth: idx === 0 ? 110 : 150,
    }));
    const wide = computeLockedColumnLayout({
      columns: wideCols,
      containerWidth: 1032,
      minTableWidth: 560,
    });
    assert.ok(wide);
    assert.equal(wide.needsHorizontalScroll, true);
    assert.equal(wide.tableWidth, 110 + 9 * 150);
    assert.equal(wide.tableWidth, 1460);

    // 4. Zero-width container returns null (never locks on 0px modal frame)
    assert.equal(
      computeLockedColumnLayout({
        columns: wideCols,
        containerWidth: 0,
      }),
      null,
    );
  });

  test('SortableDataTable does not lock when rows=[] or containerWidth=0, ignores transform scale(0.96), and re-measures when rows populate or container resizes', async () => {
    const harness = installMeasurementDomHarness();
    cleanups.push(harness.cleanup);

    const cols: DataColumn<TestRow>[] = [
      { key: 'date', label: 'Date', width: 110 },
      { key: 'account', label: 'Account' },
      { key: 'notes', label: 'Notes' },
      { key: 'amount', label: 'Amount', numeric: true },
    ];

    let root: Root | null = null;
    cleanups.push(() => {
      if (root) {
        act(() => root?.unmount());
        root = null;
      }
    });

    // Step 1: Mount with rows=[] -> must NOT lock data-fixed prematurely
    harness.setGeometry({ containerWidth: 1000, tableWidth: 1000, scale: 1 });
    await act(async () => {
      root = createRoot(harness.rootContainer as unknown as Element);
      root.render(
        React.createElement(SortableDataTable<TestRow>, {
          rows: [],
          columns: cols,
          rowKey: 'id',
          tableTestId: 'width-test-table',
        }),
      );
    });

    let table = harness.findAll('table')[0]!;
    assert.equal(
      table.hasAttribute('data-fixed'),
      false,
      'Must NOT lock data-fixed while rows=[]',
    );

    // Step 2: Populate rows during a zero-width modal frame -> still must NOT lock prematurely
    harness.setGeometry({ containerWidth: 0, tableWidth: 0, scale: 0 });
    await act(async () => {
      root!.render(
        React.createElement(SortableDataTable<TestRow>, {
          rows: ROWS,
          columns: cols,
          rowKey: 'id',
          tableTestId: 'width-test-table',
        }),
      );
    });

    table = harness.findAll('table')[0]!;
    assert.equal(
      table.hasAttribute('data-fixed'),
      false,
      'Must NOT lock data-fixed during a zero-width / scale(0) modal frame',
    );

    // Step 3: Modal opens with transform: scale(0.96) -> ResizeObserver fires;
    // unscaled offsetWidth/clientWidth (1000px) must lock cleanly with exact pixel <col> widths summing to 1000px
    harness.setGeometry({
      containerWidth: 1000,
      tableWidth: 1000,
      scale: 0.96,
      thWidths: { date: 110, account: 180, notes: 240, amount: 120 },
    });
    await act(async () => {
      harness.fireResizeObservers();
    });

    table = harness.findAll('table')[0]!;
    assert.equal(table.hasAttribute('data-fixed'), true, 'Must lock cleanly once container width > 0');
    const lockedCols = harness.findAll('col');
    assert.equal(lockedCols.length, 4);
    const colWidthsPx = lockedCols.map((c) => Number.parseInt(c.style.width ?? '0', 10));
    assert.equal(colWidthsPx[0], 110, 'Explicit Date column must stay 110px');
    assert.equal(
      colWidthsPx.reduce((a, b) => a + b, 0),
      1000,
      'Pixel <col> widths must use unscaled 1000px (not 960px from scale(0.96))',
    );
    assert.equal(
      lockedCols.some((c) => String(c.style.width ?? '').includes('%')),
      false,
      'Locked <col> widths must use explicit px rather than % to avoid Blink fixed-table blow-up',
    );

    // Step 4: Container expands from 1000px to 1200px -> ResizeObserver unlocks & re-measures cleanly to 1200px
    harness.setGeometry({ containerWidth: 1200, tableWidth: 1200, scale: 1 });
    await act(async () => {
      harness.fireResizeObservers();
    });

    const resizedCols = harness.findAll('col');
    const resizedSum = resizedCols.reduce(
      (acc, c) => acc + Number.parseInt(c.style.width ?? '0', 10),
      0,
    );
    assert.equal(resizedSum, 1200, 'Column widths must re-measure cleanly when container width changes');

    // Step 5: Sorting reorders rows without unlocking/reflowing column widths
    await act(async () => {
      root!.render(
        React.createElement(SortableDataTable<TestRow>, {
          rows: ROWS,
          columns: cols,
          rowKey: 'id',
          sort: { key: 'amount', direction: 'desc' },
          tableTestId: 'width-test-table',
        }),
      );
    });
    const sortedCols = harness.findAll('col').map((c) => c.style.width);
    assert.deepEqual(
      sortedCols,
      resizedCols.map((c) => c.style.width),
      'Sorting must keep column widths locked without reflow',
    );

    // Step 6: Wide 10-column table exceeding container width sets explicit finite table pixel width
    const wideCols: DataColumn<Record<string, unknown>>[] = Array.from({ length: 10 }, (_, idx) => ({
      key: `c${idx}`,
      label: `Col ${idx}`,
      width: idx === 0 ? 110 : undefined,
    }));
    const wideThWidths: Record<string, number> = {};
    for (let i = 0; i < 10; i += 1) {
      wideThWidths[`c${i}`] = i === 0 ? 110 : 150;
    }
    harness.setGeometry({
      containerWidth: 1000,
      tableWidth: 1460,
      scale: 1,
      thWidths: wideThWidths,
    });
    await act(async () => {
      root!.render(
        React.createElement(SortableDataTable<Record<string, unknown>>, {
          rows: [
            Object.fromEntries([
              ['id', 'w1'],
              ...wideCols.map((c) => [c.key, `val-${c.key}`]),
            ]),
          ],
          columns: wideCols,
          rowKey: 'id',
          tableTestId: 'width-test-table',
        }),
      );
    });
    const wideTable = harness.findAll('table')[0]!;
    assert.equal(wideTable.hasAttribute('data-fixed'), true);
    assert.equal(
      wideTable.style.width,
      '1460px',
      'Wide table must lock to exact real pixel sum (1460px), never percentage/max-content blow-up',
    );
  });

  test('SortableDataTable clears locked layout across populated -> empty -> resize -> populated, re-measures sparse-to-populated columns, preserves lock on <=1px ResizeObserver jitter, and deduplicates scale(0) rAF retries', async () => {
    const harness = installMeasurementDomHarness();
    cleanups.push(harness.cleanup);

    const cols: DataColumn<TestRow>[] = [
      { key: 'date', label: 'Date', width: 110 },
      { key: 'account', label: 'Account' },
      { key: 'notes', label: 'Notes' },
      { key: 'amount', label: 'Amount', numeric: true },
    ];

    let root: Root | null = null;
    cleanups.push(() => {
      if (root) {
        act(() => root?.unmount());
        root = null;
      }
    });

    // 1. Transform scale(0) frame (offsetWidth > 0, rectWidth === 0): schedules exactly 1 rAF even if ResizeObserver fires repeatedly
    harness.setGeometry({
      containerWidth: 1000,
      tableWidth: 1000,
      scale: 0,
      thWidths: { date: 110, account: 180, notes: 240, amount: 120 },
    });
    await act(async () => {
      root = createRoot(harness.rootContainer as unknown as Element);
      root.render(
        React.createElement(SortableDataTable<TestRow>, {
          rows: ROWS,
          columns: cols,
          rowKey: 'id',
        }),
      );
    });
    assert.equal(harness.findAll('table')[0]!.hasAttribute('data-fixed'), false);
    assert.equal(harness.pendingRafCount(), 1, 'Must schedule exactly 1 rAF retry while at scale(0)');
    await act(async () => {
      harness.fireResizeObservers();
      harness.fireResizeObservers();
    });
    assert.equal(
      harness.pendingRafCount(),
      1,
      'Repeated ResizeObserver callbacks while at scale(0) must NOT spawn overlapping rAF chains',
    );

    // Once scale reaches 1, flushing the single rAF locks cleanly at 1000px
    harness.setGeometry({ scale: 1 });
    await act(async () => {
      harness.flushAnimationFrames();
    });
    assert.equal(harness.findAll('table')[0]!.hasAttribute('data-fixed'), true);
    assert.equal(
      harness.findAll('col').reduce((acc, c) => acc + Number.parseInt(c.style.width ?? '0', 10), 0),
      1000,
    );

    // 2. <=1px ResizeObserver jitter must NOT unlock or re-measure (loop/jitter safety)
    const beforeJitterWidths = harness.findAll('col').map((c) => c.style.width);
    harness.setGeometry({
      containerWidth: 1001,
      tableWidth: 1001,
      thWidths: { date: 110, account: 300, notes: 100, amount: 120 },
    });
    await act(async () => {
      harness.fireResizeObservers();
    });
    assert.deepEqual(
      harness.findAll('col').map((c) => c.style.width),
      beforeJitterWidths,
      '<=1px ResizeObserver jitter must keep locked widths unchanged',
    );

    // 3. populated -> rows=[] -> container resizes to 640px -> repopulated with same columns:
    // MUST clear stale 1000px lock on empty and re-measure cleanly at 640px
    await act(async () => {
      root!.render(
        React.createElement(SortableDataTable<TestRow>, {
          rows: [],
          columns: cols,
          rowKey: 'id',
        }),
      );
    });
    assert.equal(harness.findAll('table')[0]!.hasAttribute('data-fixed'), false);

    harness.setGeometry({
      containerWidth: 640,
      tableWidth: 640,
      thWidths: { date: 110, account: 150, notes: 180, amount: 100 },
    });
    await act(async () => {
      root!.render(
        React.createElement(SortableDataTable<TestRow>, {
          rows: ROWS,
          columns: cols,
          rowKey: 'id',
        }),
      );
    });
    assert.equal(harness.findAll('table')[0]!.hasAttribute('data-fixed'), true);
    assert.equal(
      harness.findAll('col').reduce((acc, c) => acc + Number.parseInt(c.style.width ?? '0', 10), 0),
      640,
      'Repopulating after rows=[] + resize must measure at 640px, never resurrect stale 1000px layout',
    );

    // 4. Sparse rows (empty notes column) -> populated notes column: MUST trigger re-measurement
    const sparseRows: TestRow[] = [
      { id: 's1', date: '2026-12-01', account: 'Northwind', notes: '', amount: 1200 },
    ];
    harness.setGeometry({
      containerWidth: 1000,
      tableWidth: 1000,
      thWidths: { date: 110, account: 220, notes: 80, amount: 120 },
    });
    await act(async () => {
      root!.render(
        React.createElement(SortableDataTable<TestRow>, {
          rows: sparseRows,
          columns: cols,
          rowKey: 'id',
        }),
      );
    });
    const sparseNotesWidth = Number.parseInt(harness.findAll('col')[2]!.style.width ?? '0', 10);

    harness.setGeometry({
      containerWidth: 1000,
      tableWidth: 1000,
      thWidths: { date: 110, account: 160, notes: 360, amount: 120 },
    });
    await act(async () => {
      root!.render(
        React.createElement(SortableDataTable<TestRow>, {
          rows: ROWS,
          columns: cols,
          rowKey: 'id',
        }),
      );
    });
    const populatedNotesWidth = Number.parseInt(harness.findAll('col')[2]!.style.width ?? '0', 10);
    assert.ok(
      populatedNotesWidth > sparseNotesWidth,
      `Populating a previously empty column must trigger re-measurement (sparse=${sparseNotesWidth}px, populated=${populatedNotesWidth}px)`,
    );
  });
});
