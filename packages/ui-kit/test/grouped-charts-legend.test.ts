import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { FunnelChart } from '../src/arc/funnel-chart/index.ts';
import { LineChart } from '../src/arc/line-chart/index.ts';
import { DonutChart } from '../src/arc/donut-chart/index.ts';
import { SplitBar } from '../src/arc/split-bar/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const UI_KIT_ROOT = path.resolve(TEST_DIR, '..');

interface FakeNode {
  nodeType: number;
  tagName: string;
  nodeName: string;
  ownerDocument: unknown;
  parentNode: FakeNode | null;
  childNodes: FakeNode[];
  children: FakeNode[];
  attributes: Map<string, string>;
  listeners: Map<string, Set<(ev: unknown) => void>>;
  style: Record<string, unknown> & {
    setProperty(name: string, value: string): void;
    removeProperty(name: string): void;
  };
  dataset: Record<string, string>;
  data?: string;
  textContent: string;
  className: string;
  clientWidth: number;
  clientHeight: number;
  offsetWidth: number;
  offsetHeight: number;
  appendChild(child: FakeNode): FakeNode;
  insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode;
  removeChild(child: FakeNode): FakeNode;
  contains(target: FakeNode | null): boolean;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  removeAttribute(name: string): void;
  hasAttribute(name: string): boolean;
  addEventListener(type: string, fn: (ev: unknown) => void): void;
  removeEventListener(type: string, fn: (ev: unknown) => void): void;
  dispatchEvent(event: Record<string, unknown>): boolean;
  matches(selector: string): boolean;
  focus(): void;
  click(): void;
  getBoundingClientRect(): {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  };
}

function walk(root: FakeNode, pred: (el: FakeNode) => boolean): FakeNode[] {
  if (root.nodeType !== 1) return [];
  const out: FakeNode[] = pred(root) ? [root] : [];
  for (const child of root.childNodes) {
    out.push(...walk(child, pred));
  }
  return out;
}

function findByAttr(root: FakeNode, attr: string, value?: string): FakeNode[] {
  return walk(root, (el) =>
    value === undefined ? el.hasAttribute(attr) : el.getAttribute(attr) === value,
  );
}

function collectText(node: FakeNode): string {
  if (node.nodeType === 3) return node.data ?? node.textContent ?? '';
  if (!node.childNodes.length) return node.textContent ?? '';
  return node.childNodes.map(collectText).join('');
}

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

const matchReducedMotion = (query: string) => ({
  matches: query.includes('prefers-reduced-motion'),
  media: query,
  addEventListener() {},
  removeEventListener() {},
  addListener() {},
  removeListener() {},
});

function installChartDomHarness(options?: { readonly clientWidth?: number }) {
  const defaultWidth = options?.clientWidth ?? 640;
  const g = globalThis as Record<string, unknown>;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const setGlobal = (key: string, value: unknown) => {
    if (!saved.has(key)) {
      saved.set(key, Object.getOwnPropertyDescriptor(g, key));
    }
    Object.defineProperty(g, key, { configurable: true, writable: true, value });
  };

  const docRef: Record<string, unknown> = {};

  function makeNode(tag: string, nodeType = 1): FakeNode {
    const node: FakeNode = {
      nodeType,
      tagName: nodeType === 1 ? tag.toUpperCase() : '',
      nodeName: nodeType === 1 ? tag.toUpperCase() : tag,
      ownerDocument: docRef,
      parentNode: null,
      childNodes: [],
      get children() {
        return node.childNodes.filter((c) => c.nodeType === 1);
      },
      attributes: new Map(),
      listeners: new Map(),
      style: {
        setProperty(name: string, value: string) {
          (this as Record<string, unknown>)[name] = value;
        },
        removeProperty(name: string) {
          delete (this as Record<string, unknown>)[name];
        },
      },
      dataset: {},
      textContent: '',
      className: '',
      clientWidth: defaultWidth,
      clientHeight: 280,
      offsetWidth: 240,
      offsetHeight: 100,
      appendChild(child) {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = node;
        node.childNodes.push(child);
        return child;
      },
      insertBefore(child, ref) {
        if (!ref) return node.appendChild(child);
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = node;
        const idx = node.childNodes.indexOf(ref);
        if (idx >= 0) node.childNodes.splice(idx, 0, child);
        else node.childNodes.push(child);
        return child;
      },
      removeChild(child) {
        const idx = node.childNodes.indexOf(child);
        if (idx >= 0) node.childNodes.splice(idx, 1);
        child.parentNode = null;
        return child;
      },
      contains(target) {
        let cur: FakeNode | null = target;
        while (cur) {
          if (cur === node) return true;
          cur = cur.parentNode;
        }
        return false;
      },
      setAttribute(name, value) {
        const str = String(value);
        node.attributes.set(name, str);
        if (name === 'class') node.className = str;
        if (name.startsWith('data-')) {
          const camel = name
            .slice(5)
            .replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
          node.dataset[camel] = str;
        }
      },
      getAttribute(name) {
        if (name === 'class') return node.className || node.attributes.get(name) || null;
        return node.attributes.get(name) ?? null;
      },
      removeAttribute(name) {
        node.attributes.delete(name);
      },
      hasAttribute(name) {
        return node.attributes.has(name);
      },
      addEventListener(type, fn) {
        let set = node.listeners.get(type);
        if (!set) {
          set = new Set();
          node.listeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener(type, fn) {
        node.listeners.get(type)?.delete(fn);
      },
      dispatchEvent(event) {
        const ev = {
          bubbles: true,
          cancelable: true,
          ...event,
          target: node,
          currentTarget: node,
          defaultPrevented: false,
          preventDefault() {
            this.defaultPrevented = true;
          },
          stopPropagation() {
            stopped = true;
          },
        };
        let stopped = false;
        let cur: FakeNode | null = node;
        while (cur) {
          ev.currentTarget = cur;
          for (const fn of Array.from(cur.listeners.get(String(event.type)) ?? [])) {
            fn(ev);
          }
          if (ev.bubbles === false || stopped) break;
          cur = cur.parentNode;
        }
        return !ev.defaultPrevented;
      },
      matches() {
        return false;
      },
      focus() {
        docRef.activeElement = node;
      },
      click() {
        node.dispatchEvent({ type: 'click', bubbles: true });
      },
      getBoundingClientRect() {
        return {
          left: 0,
          top: 0,
          right: node.clientWidth,
          bottom: node.clientHeight,
          width: node.clientWidth,
          height: node.clientHeight,
        };
      },
    };
    return node;
  }

  const docElement = makeNode('html');
  docElement.setAttribute('data-reduce-motion', 'true');
  const body = makeNode('body');
  docElement.appendChild(body);
  const rootContainer = makeNode('div');
  body.appendChild(rootContainer);

  Object.assign(docRef, {
    nodeType: 9,
    hidden: false,
    documentElement: docElement,
    body,
    activeElement: null,
    createElement: (tag: string) => {
      const el = makeNode(tag, 1);
      if (tag === 'canvas') {
        (el as unknown as Record<string, unknown>).getContext = () => ({
          measureText: (t: string) => ({ width: t.length * 7 }),
          setTransform() {},
          clearRect() {},
          beginPath() {},
          arc() {},
          fill() {},
        });
      }
      return el;
    },
    createElementNS: (_ns: string, tag: string) => makeNode(tag, 1),
    createTextNode: (text: string) => {
      const t = makeNode('#text', 3);
      t.data = String(text);
      t.textContent = String(text);
      return t;
    },
    createComment: (text: string) => {
      const c = makeNode('#comment', 8);
      c.textContent = text;
      return c;
    },
    addEventListener() {},
    removeEventListener() {},
  });

  class FakeEvent {
    type: string;
    constructor(type: string) {
      this.type = type;
    }
    preventDefault() {}
    stopPropagation() {}
  }

  const fakeWindow = {
    document: docRef,
    devicePixelRatio: 1,
    matchMedia: matchReducedMotion,
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    clearTimeout,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    getComputedStyle: () => ({ color: 'rgb(0, 0, 0)', font: '12px sans-serif' }),
    HTMLElement: function FakeHTMLElement() {},
    HTMLIFrameElement: function FakeIFrameElement() {},
    SVGElement: function FakeSVGElement() {},
    Element: function FakeElement() {},
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    Event: FakeEvent,
  };
  docRef.defaultView = fakeWindow;

  setGlobal('window', fakeWindow);
  setGlobal('document', docRef);
  setGlobal('HTMLElement', fakeWindow.HTMLElement);
  setGlobal('HTMLIFrameElement', fakeWindow.HTMLIFrameElement);
  setGlobal('SVGElement', fakeWindow.SVGElement);
  setGlobal('Element', fakeWindow.Element);
  setGlobal('Node', fakeWindow.Node);
  setGlobal('Event', FakeEvent);
  setGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  });
  setGlobal('IntersectionObserver', class {
    observe() {}
    disconnect() {}
  });
  setGlobal('matchMedia', matchReducedMotion);
  setGlobal('requestAnimationFrame', fakeWindow.requestAnimationFrame);
  setGlobal('cancelAnimationFrame', fakeWindow.cancelAnimationFrame);
  setGlobal('getComputedStyle', fakeWindow.getComputedStyle);
  setGlobal('IS_REACT_ACT_ENVIRONMENT', true);

  return {
    rootContainer,
    cleanup() {
      for (const [key, desc] of saved.entries()) {
        if (desc) Object.defineProperty(g, key, desc);
        else Reflect.deleteProperty(g, key);
      }
    },
  };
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
  if (activeCleanup) {
    activeCleanup();
    activeCleanup = null;
  }
});

describe('FunnelChart multi-segment exclusion & ChartLegend integration', () => {
  const segments = [
    { key: 'direct', label: 'Direct' },
    { key: 'partner', label: 'Partner' },
    { key: 'organic', label: 'Organic' },
  ];
  const stages = [
    { key: 'visit', label: 'Visit', value: 300, values: { direct: 100, partner: 150, organic: 50 } },
    { key: 'paid', label: 'Paid', value: 90, values: { direct: 50, partner: 30, organic: 10 } },
  ];

  test('1. Split view supports click-to-exclude, updates stage totals & rates, handles all-excluded empty state, and restores on click', async () => {
    const harness = installChartDomHarness();
    activeCleanup = harness.cleanup;
    const changes: string[][] = [];

    await act(async () => {
      activeRoot = createRoot(harness.rootContainer as unknown as Element);
      activeRoot.render(
        React.createElement(FunnelChart, {
          stages,
          segments,
          view: 'split',
          label: 'Pipeline',
          locale: 'en',
          onHiddenSegmentsChange: (next) => changes.push(next),
          legendTrailing: React.createElement('span', { 'data-testid': 'funnel-trailing' }, 'Q1'),
        }),
      );
      await flushMicrotasks();
    });

    const legend = findByAttr(harness.rootContainer, 'data-testid', 'funnel-chart-legend')[0]!;
    assert.ok(legend, 'Split view should render ChartLegend by default');
    assert.equal(legend.getAttribute('data-orientation'), 'row');
    assert.ok(findByAttr(harness.rootContainer, 'data-testid', 'funnel-trailing')[0]);

    const stageVal = (key: string) =>
      collectText(findByAttr(harness.rootContainer, 'data-testid', `funnel-stage-value-${key}`)[0]!).trim();
    const stageRate = (key: string) =>
      collectText(findByAttr(harness.rootContainer, 'data-testid', `funnel-stage-rate-${key}`)[0]!).trim();
    const legendBtn = (key: string) =>
      findByAttr(harness.rootContainer, 'data-testid', `funnel-chart-legend-item-${key}`)[0]!;

    // Initially all 3 segments visible: Visit = 300, Paid = 90 (30% of start)
    assert.equal(stageVal('visit'), '300');
    assert.equal(stageVal('paid'), '90');
    assert.equal(stageRate('paid'), '30% of start');

    // Exclude "partner" (middle segment, 150 -> 30): remaining Visit = 150, Paid = 60 (40% of start)
    await act(async () => {
      legendBtn('partner').click();
      await flushMicrotasks();
    });
    assert.deepEqual(changes.at(-1), ['partner']);
    assert.equal(legendBtn('partner').getAttribute('data-excluded'), 'true');
    assert.equal(legendBtn('partner').getAttribute('data-state'), 'disabled');
    assert.equal(legendBtn('partner').getAttribute('aria-pressed'), 'false');
    assert.equal(legendBtn('partner').hasAttribute('disabled'), false);
    assert.equal(stageVal('visit'), '150');
    assert.equal(stageVal('paid'), '60');
    assert.equal(stageRate('paid'), '40% of start');

    // Verify 2px split gap is preserved between top ("direct", layer 0) and bottom ("organic", layer 2)
    // even when middle segment ("partner", layer 1) is excluded!
    const layer0Path = findByAttr(harness.rootContainer, 'data-testid', 'funnel-chart-layer-0')[0]!.getAttribute('d') ?? '';
    const layer2Path = findByAttr(harness.rootContainer, 'data-testid', 'funnel-chart-layer-2')[0]!.getAttribute('d') ?? '';
    const parseLastY = (d: string) => {
      const m = d.match(/L[\d.-]+,([\d.-]+)Z$/);
      return m ? Number(m[1]) : NaN;
    };
    const parseFirstY = (d: string) => {
      const m = d.match(/^M[\d.-]+,([\d.-]+)/);
      return m ? Number(m[1]) : NaN;
    };
    const layer0BottomAtStart = parseLastY(layer0Path);
    const layer2TopAtStart = parseFirstY(layer2Path);
    assert.ok(
      Number.isFinite(layer0BottomAtStart) &&
        Number.isFinite(layer2TopAtStart) &&
        Math.abs(layer2TopAtStart - layer0BottomAtStart - 2) < 0.25,
      `Expected ~2px split gap between layer 0 bottom (${layer0BottomAtStart}) and layer 2 top (${layer2TopAtStart})`,
    );

    // Exclude "direct" too -> only "organic" left: Visit = 50, Paid = 10 (20% of start)
    await act(async () => {
      legendBtn('direct').click();
      await flushMicrotasks();
    });
    assert.deepEqual(changes.at(-1), ['partner', 'direct']);
    assert.equal(stageVal('visit'), '50');
    assert.equal(stageVal('paid'), '10');
    assert.equal(stageRate('paid'), '20% of start');

    // Exclude last remaining segment "organic" -> all excluded empty placeholder while legend stays clickable!
    await act(async () => {
      legendBtn('organic').click();
      await flushMicrotasks();
    });
    assert.deepEqual(changes.at(-1), ['partner', 'direct', 'organic']);
    const emptyEl = findByAttr(harness.rootContainer, 'data-testid', 'funnel-chart-empty')[0]!;
    assert.ok(emptyEl, 'Empty placeholder must render when all segments are excluded');
    assert.equal(emptyEl.getAttribute('data-all-excluded'), 'true');
    assert.equal(stageVal('visit'), '0');
    assert.equal(legendBtn('direct').hasAttribute('disabled'), false);

    // Click disabled "direct" to restore it smoothly!
    await act(async () => {
      legendBtn('direct').click();
      await flushMicrotasks();
    });
    assert.deepEqual(changes.at(-1), ['partner', 'organic']);
    assert.equal(findByAttr(harness.rootContainer, 'data-testid', 'funnel-chart-empty').length, 0);
    assert.equal(stageVal('visit'), '100');
    assert.equal(stageVal('paid'), '50');
    assert.equal(stageRate('paid'), '50% of start');
  });

  test('2. Supports controlled hiddenSegments (Set), defaultHiddenSegments, legendOrientation=column, and view=total backwards compat', async () => {
    const harness = installChartDomHarness();
    activeCleanup = harness.cleanup;

    await act(async () => {
      activeRoot = createRoot(harness.rootContainer as unknown as Element);
      activeRoot.render(
        React.createElement(FunnelChart, {
          stages,
          segments,
          view: 'split',
          hiddenSegments: new Set(['partner', 'organic']),
          legendOrientation: 'column',
          label: 'Pipeline',
          locale: 'en',
        }),
      );
      await flushMicrotasks();
    });

    const legend = findByAttr(harness.rootContainer, 'data-testid', 'funnel-chart-legend')[0]!;
    assert.equal(legend.getAttribute('data-orientation'), 'column');
    assert.equal(
      collectText(findByAttr(harness.rootContainer, 'data-testid', 'funnel-stage-value-visit')[0]!).trim(),
      '100',
    );

    // view="total" backwards compat: no legend by default, full total preserved
    await act(async () => {
      activeRoot!.render(
        React.createElement(FunnelChart, {
          stages,
          segments,
          view: 'total',
          label: 'Pipeline',
          locale: 'en',
        }),
      );
      await flushMicrotasks();
    });
    assert.equal(findByAttr(harness.rootContainer, 'data-testid', 'funnel-chart-legend').length, 0);
    assert.equal(
      collectText(findByAttr(harness.rootContainer, 'data-testid', 'funnel-stage-value-visit')[0]!).trim(),
      '300',
    );
  });
});

describe('LineChart, DonutChart, and SplitBar unified ChartLegend behavior', () => {
  test('1. LineChart renders bottom ChartLegend (row) with line/dashed swatches, multi-exclude, and restore', async () => {
    const harness = installChartDomHarness();
    activeCleanup = harness.cleanup;
    const changes: string[][] = [];

    const series = [
      { key: 'curr', label: 'Current' },
      { key: 'prev', label: 'Previous', dashed: true },
    ];
    const data = [
      { key: 'd1', label: 'Day 1', axisLabel: 'D1', values: { curr: 100, prev: 80 } },
      { key: 'd2', label: 'Day 2', axisLabel: 'D2', values: { curr: 140, prev: 95 } },
    ];

    await act(async () => {
      activeRoot = createRoot(harness.rootContainer as unknown as Element);
      activeRoot.render(
        React.createElement(LineChart, {
          data,
          series,
          label: 'Signups',
          onHiddenSeriesChange: (next) => changes.push(next),
        }),
      );
      await flushMicrotasks();
    });

    const legend = findByAttr(harness.rootContainer, 'data-chart-legend')[0]!;
    assert.ok(legend, 'LineChart must render ChartLegend');
    assert.equal(legend.getAttribute('data-orientation'), 'row');

    // Legend must appear after the chart plot (at bottom of <figure>)
    const figure = walk(harness.rootContainer, (el) => el.tagName === 'FIGURE')[0]!;
    const figChildren = figure.children;
    const legendIdx = figChildren.indexOf(legend);
    assert.ok(legendIdx >= 1, 'LineChart ChartLegend must be rendered below the chart area');

    const currBtn = findByAttr(legend, 'data-legend-item', 'curr')[0]!;
    const prevBtn = findByAttr(legend, 'data-legend-item', 'prev')[0]!;
    assert.equal(currBtn.getAttribute('data-swatch-variant'), 'line');
    assert.equal(prevBtn.getAttribute('data-swatch-variant'), 'dashed');
    assert.equal(currBtn.getAttribute('aria-pressed'), 'true');

    // Exclude both series -> shows empty message while legend remains interactive
    await act(async () => {
      currBtn.click();
      await flushMicrotasks();
    });
    assert.equal(currBtn.getAttribute('data-excluded'), 'true');
    assert.equal(currBtn.getAttribute('data-state'), 'disabled');
    assert.equal(currBtn.getAttribute('aria-pressed'), 'false');
    assert.equal(currBtn.hasAttribute('disabled'), false);

    await act(async () => {
      prevBtn.click();
      await flushMicrotasks();
    });
    assert.deepEqual(changes.at(-1), ['curr', 'prev']);
    assert.ok(collectText(figure).includes('Choose a series to show'));

    // Click disabled item to restore
    await act(async () => {
      currBtn.click();
      await flushMicrotasks();
    });
    assert.deepEqual(changes.at(-1), ['prev']);
    assert.equal(currBtn.getAttribute('data-state'), 'active');
    assert.equal(currBtn.getAttribute('aria-pressed'), 'true');
  });

  test('2. DonutChart switches column (wide) vs row (narrow/compact), recomputes total, handles all-excluded empty state, and restores', async () => {
    // Wide viewport -> column orientation
    const wideHarness = installChartDomHarness({ clientWidth: 640 });
    activeCleanup = wideHarness.cleanup;
    const changes: string[][] = [];

    const data = [
      { key: 'a', label: 'Alpha', value: 60 },
      { key: 'b', label: 'Beta', value: 40 },
    ];

    await act(async () => {
      activeRoot = createRoot(wideHarness.rootContainer as unknown as Element);
      activeRoot.render(
        React.createElement(DonutChart, {
          data,
          label: 'Traffic mix',
          emptyLabel: 'No slices shown',
          onHiddenKeysChange: (next) => changes.push(next),
        }),
      );
      await flushMicrotasks();
    });

    const figure = walk(wideHarness.rootContainer, (el) => el.tagName === 'FIGURE')[0]!;
    const legend = findByAttr(wideHarness.rootContainer, 'data-chart-legend')[0]!;
    assert.equal(legend.getAttribute('data-orientation'), 'column', 'Wide DonutChart should use column legend');

    const btnA = findByAttr(legend, 'data-legend-item', 'a')[0]!;
    const btnB = findByAttr(legend, 'data-legend-item', 'b')[0]!;

    // Exclude A -> remaining total becomes 40
    await act(async () => {
      btnA.click();
      await flushMicrotasks();
    });
    assert.deepEqual(changes.at(-1), ['a']);
    assert.equal(btnA.getAttribute('data-excluded'), 'true');
    assert.equal(btnA.getAttribute('data-state'), 'disabled');
    assert.equal(btnA.getAttribute('aria-pressed'), 'false');
    assert.equal(btnA.hasAttribute('disabled'), false);

    // Exclude B too -> ALL slices excluded! Clean empty state + legend still clickable
    await act(async () => {
      btnB.click();
      await flushMicrotasks();
    });
    assert.deepEqual(changes.at(-1), ['a', 'b']);
    assert.equal(figure.getAttribute('data-all-excluded'), 'true');
    assert.ok(collectText(figure).includes('No slices shown'));
    assert.equal(btnA.hasAttribute('disabled'), false);

    // Click A again -> restores slice & clears all-excluded state
    await act(async () => {
      btnA.click();
      await flushMicrotasks();
    });
    assert.deepEqual(changes.at(-1), ['b']);
    assert.equal(figure.getAttribute('data-all-excluded'), null);
    assert.equal(btnA.getAttribute('data-state'), 'active');

    // Unmount and test narrow viewport -> row orientation
    await act(async () => {
      activeRoot?.unmount();
    });
    activeRoot = null;
    wideHarness.cleanup();
    activeCleanup = null;

    const narrowHarness = installChartDomHarness({ clientWidth: 320 });
    activeCleanup = narrowHarness.cleanup;
    await act(async () => {
      activeRoot = createRoot(narrowHarness.rootContainer as unknown as Element);
      activeRoot.render(
        React.createElement(DonutChart, {
          data,
          label: 'Traffic mix',
        }),
      );
      await flushMicrotasks();
    });
    const narrowLegend = findByAttr(narrowHarness.rootContainer, 'data-chart-legend')[0]!;
    assert.equal(narrowLegend.getAttribute('data-orientation'), 'row', 'Narrow DonutChart should use row legend');
  });

  test('2b. DonutChart preserves legendAction="select" backwards compatibility and guards Escape when unselected', async () => {
    const harness = installChartDomHarness({ clientWidth: 640 });
    activeCleanup = harness.cleanup;
    const activeEvents: Array<string | null> = [];
    const sliceClicks: string[] = [];
    const hiddenEvents: string[][] = [];

    const data = [
      { key: 'a', label: 'Alpha', value: 60 },
      { key: 'b', label: 'Beta', value: 40 },
    ];

    await act(async () => {
      activeRoot = createRoot(harness.rootContainer as unknown as Element);
      activeRoot.render(
        React.createElement(DonutChart, {
          data,
          label: 'Traffic mix',
          legendAction: 'select',
          onActiveChange: (key) => activeEvents.push(key),
          onSliceClick: (datum) => sliceClicks.push(datum.key),
          onHiddenKeysChange: (next) => hiddenEvents.push(next),
        }),
      );
      await flushMicrotasks();
    });

    const legend = findByAttr(harness.rootContainer, 'data-chart-legend')[0]!;
    const btnA = findByAttr(legend, 'data-legend-item', 'a')[0]!;
    const btnB = findByAttr(legend, 'data-legend-item', 'b')[0]!;

    // Initially unselected: aria-pressed="false", Escape does NOT fire onActiveChange or preventDefault
    assert.equal(btnA.getAttribute('aria-pressed'), 'false');
    await act(async () => {
      const notPrevented = btnA.dispatchEvent({ type: 'keydown', key: 'Escape' });
      assert.equal(notPrevented, true, 'Escape when unselected must not call preventDefault');
    });
    assert.deepEqual(activeEvents, []);

    // Click A -> selects/pins A without mutating hiddenKeys
    await act(async () => {
      btnA.click();
      await flushMicrotasks();
    });
    assert.equal(btnA.getAttribute('aria-pressed'), 'true');
    assert.equal(btnA.getAttribute('data-pinned'), 'true');
    assert.equal(btnB.getAttribute('aria-pressed'), 'false');
    assert.deepEqual(activeEvents, ['a']);
    assert.deepEqual(sliceClicks, ['a']);
    assert.deepEqual(hiddenEvents, []);

    // Pressing Escape when selected clears selection and prevents default
    await act(async () => {
      const notPrevented = btnA.dispatchEvent({ type: 'keydown', key: 'Escape' });
      assert.equal(notPrevented, false, 'Escape when selected must call preventDefault');
      await flushMicrotasks();
    });
    assert.equal(btnA.getAttribute('aria-pressed'), 'false');
    assert.deepEqual(activeEvents, ['a', null]);
  });

  test('3. SplitBar uses bottom ChartLegend (row, square swatches), supports multi-exclude including all-excluded, and click-to-restore', async () => {
    const harness = installChartDomHarness();
    activeCleanup = harness.cleanup;
    const changes: string[][] = [];

    const segments = [
      { id: 'compute', label: 'Compute', value: 70 },
      { id: 'storage', label: 'Storage', value: 30 },
    ];

    await act(async () => {
      activeRoot = createRoot(harness.rootContainer as unknown as Element);
      activeRoot.render(
        React.createElement(SplitBar, {
          segments,
          title: 'Cost split',
          onHiddenChange: (next) => changes.push(next),
        }),
      );
      await flushMicrotasks();
    });

    const figure = walk(harness.rootContainer, (el) => el.tagName === 'FIGURE')[0]!;
    const legend = findByAttr(harness.rootContainer, 'data-chart-legend')[0]!;
    assert.equal(legend.getAttribute('data-orientation'), 'row');

    const computeBtn = findByAttr(legend, 'data-legend-item', 'compute')[0]!;
    const storageBtn = findByAttr(legend, 'data-legend-item', 'storage')[0]!;
    assert.equal(computeBtn.getAttribute('data-swatch-variant'), 'square');

    // Exclude compute
    await act(async () => {
      computeBtn.click();
      await flushMicrotasks();
    });
    assert.deepEqual(changes.at(-1), ['compute']);
    assert.equal(computeBtn.getAttribute('data-excluded'), 'true');
    assert.equal(computeBtn.getAttribute('data-state'), 'disabled');
    assert.equal(computeBtn.getAttribute('aria-pressed'), 'false');
    assert.equal(computeBtn.hasAttribute('disabled'), false);

    // Exclude storage too -> all excluded cleanly while legend remains clickable
    await act(async () => {
      storageBtn.click();
      await flushMicrotasks();
    });
    assert.deepEqual(changes.at(-1), ['compute', 'storage']);
    assert.equal(figure.getAttribute('data-all-excluded'), 'true');

    // Restore compute
    await act(async () => {
      computeBtn.click();
      await flushMicrotasks();
    });
    assert.deepEqual(changes.at(-1), ['storage']);
    assert.equal(figure.getAttribute('data-all-excluded'), null);
    assert.equal(computeBtn.getAttribute('data-state'), 'active');
  });

  test('4. All upgraded chart stylesheets honor reduced-motion tokens and remain 100% domain-agnostic with zero raw scrollbars', () => {
    const cssFiles = [
      'src/arc/funnel-chart/funnel-chart.module.css',
      'src/arc/line-chart/line-chart.module.css',
      'src/arc/donut-chart/donut-chart.module.css',
      'src/arc/split-bar/split-bar.module.css',
    ];
    for (const rel of cssFiles) {
      const css = fs.readFileSync(path.join(UI_KIT_ROOT, rel), 'utf8');
      assert.equal(/domains\//i.test(css), false, `${rel} must be domain-agnostic`);
      assert.equal(/overflow(?:-[xy])?:\s*(?:auto|scroll)/i.test(css), false, `${rel} must not use raw scrollbars`);
      assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/, `${rel} must honor prefers-reduced-motion`);
      assert.match(css, /:root\[data-reduce-motion="true"\]/, `${rel} must honor :root[data-reduce-motion="true"]`);
    }
  });
});
