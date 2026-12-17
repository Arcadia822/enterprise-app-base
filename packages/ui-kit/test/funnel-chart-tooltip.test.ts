import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_KIT_ROOT = path.resolve(__dirname, '..');
const FUNNEL_TSX_PATH = path.join(UI_KIT_ROOT, 'src/arc/funnel-chart/funnel-chart.tsx');
const FUNNEL_CSS_PATH = path.join(UI_KIT_ROOT, 'src/arc/funnel-chart/funnel-chart.module.css');

interface MiniNode {
  nodeType: number;
  tagName?: string;
  children?: MiniNode[];
  parentNode: MiniNode | null;
  textContent: string;
  data?: string;
  attributes?: Map<string, string>;
  getAttribute?: (name: string) => string | null;
  hasAttribute?: (name: string) => boolean;
}

function walkElements(root: MiniNode, predicate: (el: MiniNode) => boolean): MiniNode[] {
  if (root.nodeType !== 1) return [];
  const matches: MiniNode[] = predicate(root) ? [root] : [];
  for (const child of root.children ?? []) {
    matches.push(...walkElements(child, predicate));
  }
  return matches;
}

function findByAttr(root: MiniNode, attr: string, value?: string): MiniNode[] {
  return walkElements(root, (el) =>
    value === undefined
      ? Boolean(el.hasAttribute?.(attr))
      : el.getAttribute?.(attr) === value,
  );
}

function collectText(node: MiniNode): string {
  if (node.nodeType === 3) return node.data ?? node.textContent ?? '';
  if (!node.children || node.children.length === 0) return node.textContent ?? '';
  return node.children.map(collectText).join('');
}

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function installDomHarness(): { rootContainer: MiniNode; cleanup: () => void } {
  const prev = {
    window: (globalThis as Record<string, unknown>).window,
    document: (globalThis as Record<string, unknown>).document,
    HTMLElement: (globalThis as Record<string, unknown>).HTMLElement,
    HTMLIFrameElement: (globalThis as Record<string, unknown>).HTMLIFrameElement,
    SVGElement: (globalThis as Record<string, unknown>).SVGElement,
    Element: (globalThis as Record<string, unknown>).Element,
    Node: (globalThis as Record<string, unknown>).Node,
    Event: (globalThis as Record<string, unknown>).Event,
    ResizeObserver: (globalThis as Record<string, unknown>).ResizeObserver,
    IntersectionObserver: (globalThis as Record<string, unknown>).IntersectionObserver,
    matchMedia: (globalThis as Record<string, unknown>).matchMedia,
    requestAnimationFrame: (globalThis as Record<string, unknown>).requestAnimationFrame,
    cancelAnimationFrame: (globalThis as Record<string, unknown>).cancelAnimationFrame,
    getComputedStyle: (globalThis as Record<string, unknown>).getComputedStyle,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  };

  class FakeEvent {
    type: string;
    constructor(type: string) {
      this.type = type;
    }
    preventDefault() {}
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
    get nextSibling(): FakeNode | null {
      if (!this.parentNode) return null;
      const idx = this.parentNode.children.indexOf(this);
      return idx >= 0 ? (this.parentNode.children[idx + 1] ?? null) : null;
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
    contains(target: FakeNode | null): boolean {
      let cur: FakeNode | null = target;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
  }

  class FakeText extends FakeNode {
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

  class FakeElement extends FakeNode {
    tagName: string;
    attributes = new Map<string, string>();
    style: Record<string, string> = {};
    dataset: Record<string, string> = {};
    clientWidth = 640;
    clientHeight = 280;
    offsetWidth = 260;
    offsetHeight = 110;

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
        .map((c) => (c instanceof FakeText ? c.data : (c as FakeElement).textContent))
        .join('');
    }
    set textContent(v: string) {
      this.children = v ? [new FakeText(String(v))] : [];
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
    addEventListener() {}
    removeEventListener() {}
    matches() {
      return false;
    }
    getBoundingClientRect() {
      return { left: 0, top: 0, right: this.clientWidth, bottom: this.clientHeight, width: this.clientWidth, height: this.clientHeight };
    }
  }

  class FakeSvgElement extends FakeElement {}
  class FakeIframeElement extends FakeElement {}

  const fakeDoc: Record<string, unknown> = {
    nodeType: 9,
    hidden: false,
    defaultView: null,
    documentElement: new FakeElement('html'),
    body: new FakeElement('body'),
    createElement(tag: string) {
      const el = new FakeElement(tag);
      el.ownerDocument = fakeDoc;
      return el;
    },
    createElementNS(_ns: string, tag: string) {
      const el = new FakeSvgElement(tag);
      el.ownerDocument = fakeDoc;
      return el;
    },
    createTextNode(text: string) {
      const node = new FakeText(text);
      node.ownerDocument = fakeDoc;
      return node;
    },
    addEventListener() {},
    removeEventListener() {},
  };

  const rootContainer = (fakeDoc.createElement as (tag: string) => FakeElement)('div');
  (fakeDoc.body as FakeElement).appendChild(rootContainer);

  const matchMedia = () => ({
    matches: true,
    media: '(prefers-reduced-motion: reduce)',
    addEventListener() {},
    removeEventListener() {},
  });

  const fakeWin = {
    document: fakeDoc,
    HTMLIFrameElement: FakeIframeElement,
    HTMLElement: FakeElement,
    SVGElement: FakeSvgElement,
    Element: FakeElement,
    Node: FakeNode,
    devicePixelRatio: 1,
    matchMedia,
    addEventListener() {},
    removeEventListener() {},
    getComputedStyle: () => ({ color: 'rgb(0, 0, 0)' }),
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
  };
  fakeDoc.defaultView = fakeWin;

  Object.assign(globalThis, {
    window: fakeWin,
    document: fakeDoc,
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeIframeElement,
    SVGElement: FakeSvgElement,
    Element: FakeElement,
    Node: FakeNode,
    Event: FakeEvent,
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    IntersectionObserver: class {
      observe() {}
      disconnect() {}
    },
    matchMedia,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    getComputedStyle: fakeWin.getComputedStyle,
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  return {
    rootContainer: rootContainer as unknown as MiniNode,
    cleanup: () => {
      for (const [key, val] of Object.entries(prev)) {
        if (val === undefined) delete (globalThis as Record<string, unknown>)[key];
        else (globalThis as Record<string, unknown>)[key] = val;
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

describe('FunnelChart 4-column tabular tooltip (#186)', () => {
  test('1. CSS Grid 4-column tabular layout, tabular-nums, zero legacy tipMeta footer, and 100% domain-agnostic', () => {
    const tsx = fs.readFileSync(FUNNEL_TSX_PATH, 'utf8');
    const css = fs.readFileSync(FUNNEL_CSS_PATH, 'utf8');

    for (const [label, src] of [
      ['funnel-chart.tsx', tsx],
      ['funnel-chart.module.css', css],
    ] as const) {
      assert.equal(
        /domains\//i.test(src),
        false,
        `${label} must remain 100% domain-agnostic`,
      );
    }

    assert.equal(tsx.includes('tipMeta'), false, 'funnel-chart.tsx must remove legacy tipMeta bottom summary row');
    assert.equal(css.includes('.tipMeta'), false, 'funnel-chart.module.css must remove legacy .tipMeta CSS');
    assert.match(
      css,
      /\.tipTable\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*minmax\([^)]+\)\s+auto\s+auto\s+auto;[^}]*font-variant-numeric:\s*tabular-nums;/s,
      'tipTable must define a 4-column CSS Grid with tabular-nums',
    );
    assert.match(
      css,
      /\.tipHeaderRow,\s*\.tipRow\s*\{[^}]*display:\s*contents;/s,
      'Header and data rows must share the same 4-column CSS Grid tracks via display: contents',
    );
  });

  test('2. Renders 4 aligned columns across total, split, and isolated views in both zh and en with exact step & overall conversion math', async () => {
    const harness = installDomHarness();
    cleanups.push(harness.cleanup);

    const { FunnelChart } = await import('../src/arc/funnel-chart/funnel-chart.tsx');

    const segments = [
      { key: 'direct', label: 'Direct' },
      { key: 'partner', label: 'Partner' },
    ];
    const stages = [
      { key: 'visit', label: 'Visit', values: { direct: 100, partner: 100 } },
      { key: 'signup', label: 'Signup', values: { direct: 80, partner: 50 } },
      { key: 'paid', label: 'Paid', values: { direct: 60, partner: 20 } },
    ];

    let root: Root | null = null;
    await act(async () => {
      root = createRoot(harness.rootContainer as unknown as Element);
      cleanups.push(() => {
        act(() => {
          root?.unmount();
        });
      });
      root.render(
        React.createElement(FunnelChart, {
          stages,
          segments,
          view: 'total',
          activeIndex: 0,
          label: 'Pipeline',
          locale: 'en',
        }),
      );
      await flushMicrotasks(4);
    });

    const getHeaderCols = () => {
      const header = findByAttr(harness.rootContainer, 'data-testid', 'funnel-chart-tooltip-header')[0]!;
      return (header.children ?? []).map((child) => collectText(child).trim());
    };

    const getRowCols = (rowIndex: number) => {
      const row = findByAttr(harness.rootContainer, 'data-testid', `funnel-chart-tooltip-row-${rowIndex}`)[0]!;
      assert.ok(row, `Expected tooltip row at index ${rowIndex}`);
      return (row.children ?? []).map((child) => collectText(child).trim());
    };

    // Total view @ stage 0 (en)
    assert.deepEqual(getHeaderCols(), ['Group', 'Value', 'Step', 'Overall']);
    assert.deepEqual(getRowCols(0), ['Total', '200', '—', '100%']);
    const tooltipTextTotal0 = collectText(
      findByAttr(harness.rootContainer, 'data-testid', 'funnel-chart-tooltip')[0]!,
    );
    assert.equal(tooltipTextTotal0.includes('Entry step'), false);
    assert.equal(tooltipTextTotal0.includes('kept from'), false);

    // Total view @ stage 2 (en): 200 -> 130 -> 80 => step 80/130=62%, overall 80/200=40%
    await act(async () => {
      root!.render(
        React.createElement(FunnelChart, {
          stages,
          segments,
          view: 'total',
          activeIndex: 2,
          label: 'Pipeline',
          locale: 'en',
        }),
      );
      await flushMicrotasks(4);
    });
    assert.deepEqual(getRowCols(0), ['Total', '80', '62%', '40%']);

    // Split view @ stage 2 (zh):
    // direct: 100 -> 80 -> 60 => step 60/80=75%, overall 60/100=60%
    // partner: 100 -> 50 -> 20 => step 20/50=40%, overall 20/100=20%
    await act(async () => {
      root!.render(
        React.createElement(FunnelChart, {
          stages,
          segments,
          view: 'split',
          activeIndex: 2,
          label: '转化漏斗',
          locale: 'zh',
        }),
      );
      await flushMicrotasks(4);
    });
    assert.deepEqual(getHeaderCols(), ['分组', '数值', '较上步', '总转化']);
    assert.deepEqual(getRowCols(0), ['Direct', '60', '75%', '60%']);
    assert.deepEqual(getRowCols(1), ['Partner', '20', '40%', '20%']);
    const splitTooltipText = collectText(
      findByAttr(harness.rootContainer, 'data-testid', 'funnel-chart-tooltip')[0]!,
    );
    assert.equal(splitTooltipText.includes('较「'), false, 'Legacy bottom summary row must be gone');

    // Isolated single segment ('partner') @ stage 1 (zh):
    // partner: 100 -> 50 => step 50%, overall 50%
    await act(async () => {
      root!.render(
        React.createElement(FunnelChart, {
          stages,
          segments,
          view: 'partner',
          activeIndex: 1,
          label: '转化漏斗',
          locale: 'zh',
        }),
      );
      await flushMicrotasks(4);
    });
    const isolatedRow = findByAttr(harness.rootContainer, 'data-testid', 'funnel-chart-tooltip-row-0')[0]!;
    assert.equal(isolatedRow.getAttribute?.('data-index'), '1', 'Isolated segment must retain its series color index');
    assert.deepEqual(getRowCols(0), ['Partner', '50', '50%', '50%']);
    assert.equal(
      findByAttr(harness.rootContainer, 'data-testid', 'funnel-chart-tooltip-row-1').length,
      0,
      'Isolated view must render only the isolated segment row',
    );
  });

  test('3. Handles zero denominators cleanly without NaN or Infinity', async () => {
    const harness = installDomHarness();
    cleanups.push(harness.cleanup);
    const { FunnelChart } = await import('../src/arc/funnel-chart/funnel-chart.tsx');

    const segments = [
      { key: 'a', label: 'Alpha' },
      { key: 'b', label: 'Beta' },
    ];
    const stages = [
      { key: 's0', label: 'Start', values: { a: 50, b: 0 } },
      { key: 's1', label: 'Next', values: { a: 0, b: 10 } },
      { key: 's2', label: 'End', values: { a: 5, b: 5 } },
    ];

    let root: Root | null = null;
    await act(async () => {
      root = createRoot(harness.rootContainer as unknown as Element);
      cleanups.push(() => {
        act(() => {
          root?.unmount();
        });
      });
      root.render(
        React.createElement(FunnelChart, {
          stages,
          segments,
          view: 'split',
          activeIndex: 2,
          label: 'Sparse',
          locale: 'en',
        }),
      );
      await flushMicrotasks(4);
    });

    const getRowCols = (rowIndex: number) => {
      const row = findByAttr(harness.rootContainer, 'data-testid', `funnel-chart-tooltip-row-${rowIndex}`)[0]!;
      return (row.children ?? []).map((child) => collectText(child).trim());
    };
    assert.deepEqual(getRowCols(0), ['Alpha', '5', '—', '10%']);
    assert.deepEqual(getRowCols(1), ['Beta', '5', '50%', '—']);
  });
});
