import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  DashboardPanel,
  DashboardPanelBlock,
  PanelBlock,
  PanelSurface,
  isChartLegendProps,
} from '../src/arc/panel-surface/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const UI_KIT_ROOT = path.resolve(TEST_DIR, '..');
const REPO_ROOT = path.resolve(UI_KIT_ROOT, '../..');
const PANEL_BLOCK_TSX_PATH = path.join(UI_KIT_ROOT, 'src/arc/panel-surface/panel-block.tsx');
const PANEL_BLOCK_CSS_PATH = path.join(UI_KIT_ROOT, 'src/arc/panel-surface/panel-block.module.css');
const BI_SHELL_LAYOUTS_PATH = path.join(REPO_ROOT, 'packages/bi-shell/src/layouts.ts');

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

function installPanelDomHarness(options?: { readonly clientWidth?: number }) {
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
    createElement: (tag: string) => makeNode(tag, 1),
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
    matchMedia: matchReducedMotion,
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    clearTimeout,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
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
  setGlobal('matchMedia', matchReducedMotion);
  setGlobal('requestAnimationFrame', fakeWindow.requestAnimationFrame);
  setGlobal('cancelAnimationFrame', fakeWindow.cancelAnimationFrame);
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

describe('PanelBlock / DashboardPanelBlock structured panel layer (#238)', () => {
  test('1. Preserves DashboardPanel === PanelSurface, exports PanelBlock / DashboardPanelBlock across barrels and @local-bi/bi-shell/layouts, and satisfies semantic CSS guardrails', async () => {
    const harness = installPanelDomHarness({ clientWidth: 640 });
    activeCleanup = harness.cleanup;

    const [
      { PanelBlock: ArcPanelBlock, DashboardPanelBlock: ArcDashboardPanelBlock },
      { PanelBlock: RootPanelBlock, DashboardPanelBlock: RootDashboardPanelBlock },
      biShellLayouts,
    ] = await Promise.all([
      import('../src/arc/index.ts'),
      import('../src/index.ts'),
      import('../../bi-shell/src/layouts.ts'),
    ]);

    assert.strictEqual(DashboardPanel, PanelSurface, 'DashboardPanel === PanelSurface MUST remain unchanged');
    assert.strictEqual(DashboardPanelBlock, PanelBlock);
    assert.strictEqual(ArcPanelBlock, PanelBlock);
    assert.strictEqual(ArcDashboardPanelBlock, PanelBlock);
    assert.strictEqual(RootPanelBlock, PanelBlock);
    assert.strictEqual(RootDashboardPanelBlock, PanelBlock);

    const biShellLayoutsSrc = fs.readFileSync(BI_SHELL_LAYOUTS_PATH, 'utf8');
    assert.match(biShellLayoutsSrc, /\bPanelBlock\b/);
    assert.match(biShellLayoutsSrc, /\bDashboardPanelBlock\b/);
    assert.match(biShellLayoutsSrc, /\bisChartLegendProps\b/);

    // Also verify runtime identity through packages/bi-shell/src/layouts.ts
    assert.strictEqual(biShellLayouts.DashboardPanel, PanelSurface);
    assert.strictEqual(biShellLayouts.PanelBlock, PanelBlock);
    assert.strictEqual(biShellLayouts.DashboardPanelBlock, PanelBlock);
    assert.strictEqual(biShellLayouts.isChartLegendProps, isChartLegendProps);

    // Type guard verification
    assert.equal(isChartLegendProps({ items: [{ key: 'a', label: 'A', color: 'var(--series-1)' }] }), true);
    assert.equal(isChartLegendProps(null), false);
    assert.equal(isChartLegendProps(undefined), false);
    assert.equal(isChartLegendProps('text'), false);
    assert.equal(isChartLegendProps([]), false);
    assert.equal(isChartLegendProps(React.createElement('div', null, 'custom')), false);
    assert.equal(isChartLegendProps({ items: 'not-array' } as unknown as React.ReactNode), false);

    // CSS guardrails
    const tsx = fs.readFileSync(PANEL_BLOCK_TSX_PATH, 'utf8');
    const css = fs.readFileSync(PANEL_BLOCK_CSS_PATH, 'utf8');
    for (const [label, src] of [
      ['panel-block.tsx', tsx],
      ['panel-block.module.css', css],
    ] as const) {
      assert.equal(/domains\//i.test(src), false, `${label} must be domain-agnostic`);
      assert.equal(/#[0-9a-f]{3,8}\b/i.test(src), false, `${label} must not hardcode raw hex colors`);
      assert.equal(/\brgba?\(/i.test(src), false, `${label} must not hardcode raw rgb/rgba colors`);
    }
    assert.equal(/overflow(?:-[xy])?:\s*(?:auto|scroll)/i.test(css), false, 'Must have zero raw scrollbars');
    assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
    assert.match(css, /:root\[data-reduce-motion="true"\]/);
    assert.match(css, /:root\[data-theme="dark"\]/);
    assert.match(css, /:root\[data-contrast="high"\]/);
  });

  test('2. Renders structured slots (title, subtitle, badges, headerActions, controls, body, footer) over PanelSurface contract', async () => {
    const harness = installPanelDomHarness({ clientWidth: 640 });
    activeCleanup = harness.cleanup;

    await act(async () => {
      activeRoot = createRoot(harness.rootContainer as unknown as Element);
      activeRoot.render(
        React.createElement(
          DashboardPanelBlock,
          {
            as: 'article',
            padding: 'lg',
            interactive: false,
            testId: 'funnel-card',
            title: 'Conversion Funnel',
            subtitle: 'Last 30 days',
            badges: React.createElement('span', { 'data-testid': 'period-badge' }, 'Live'),
            headerActions: React.createElement('button', { type: 'button', 'data-testid': 'doc-btn' }, '?'),
            controls: React.createElement('div', { 'data-testid': 'view-switcher' }, 'Total | Split'),
            footer: React.createElement('span', { 'data-testid': 'bypass-note' }, 'Bypass count: 12'),
          },
          React.createElement('div', { 'data-testid': 'chart-canvas' }, 'Chart body'),
        ),
      );
      await flushMicrotasks();
    });

    const panel = findByAttr(harness.rootContainer, 'data-testid', 'funnel-card')[0]!;
    assert.equal(panel.tagName, 'ARTICLE');
    assert.equal(panel.getAttribute('data-bi-panel'), 'false');
    assert.equal(panel.getAttribute('data-panel-padding'), 'lg');
    assert.equal(panel.hasAttribute('data-panel-block'), true);

    assert.equal(collectText(findByAttr(panel, 'data-testid', 'funnel-card-title')[0]!), 'Conversion Funnel');
    assert.equal(collectText(findByAttr(panel, 'data-testid', 'funnel-card-subtitle')[0]!), 'Last 30 days');
    assert.equal(collectText(findByAttr(panel, 'data-testid', 'period-badge')[0]!), 'Live');
    assert.ok(findByAttr(panel, 'data-testid', 'doc-btn')[0]);
    assert.equal(collectText(findByAttr(panel, 'data-testid', 'view-switcher')[0]!), 'Total | Split');
    assert.equal(collectText(findByAttr(panel, 'data-testid', 'chart-canvas')[0]!), 'Chart body');
    assert.equal(collectText(findByAttr(panel, 'data-testid', 'bypass-note')[0]!), 'Bypass count: 12');
  });

  test('3. Auto-renders ChartLegend from ChartLegendProps with bottom->row, top->row, and right->column (wide) / row (narrow), plus click-to-exclude', async () => {
    const wideHarness = installPanelDomHarness({ clientWidth: 640 });
    activeCleanup = wideHarness.cleanup;
    const toggled: string[][] = [];

    const legendSpec = {
      items: [
        { key: 'a', label: 'Alpha', color: 'var(--series-1)' },
        { key: 'b', label: 'Beta', color: 'var(--series-2)' },
      ],
      onHiddenKeysChange: (next: string[]) => toggled.push(next),
    };

    await act(async () => {
      activeRoot = createRoot(wideHarness.rootContainer as unknown as Element);
      activeRoot.render(
        React.createElement(
          PanelBlock,
          {
            testId: 'metric-panel',
            title: 'Metrics',
            legend: legendSpec,
          },
          React.createElement('div', null, 'Body'),
        ),
      );
      await flushMicrotasks();
    });

    // Default placement: bottom -> row, legend after body
    const content = findByAttr(wideHarness.rootContainer, 'data-testid', 'metric-panel-content')[0]!;
    assert.equal(content.getAttribute('data-legend-placement'), 'bottom');
    assert.equal(content.getAttribute('data-resolved-legend-orientation'), 'row');
    assert.equal(content.children[0]!.getAttribute('data-panel-block-slot'), 'body');
    assert.equal(content.children[1]!.getAttribute('data-panel-block-slot'), 'legend');

    const legend = findByAttr(wideHarness.rootContainer, 'data-testid', 'metric-panel-legend')[0]!;
    assert.equal(legend.getAttribute('data-orientation'), 'row');

    const btnA = findByAttr(legend, 'data-testid', 'metric-panel-legend-item-a')[0]!;
    await act(async () => {
      btnA.click();
      await flushMicrotasks();
    });
    assert.deepEqual(toggled.at(-1), ['a']);
    assert.equal(btnA.getAttribute('data-state'), 'disabled');
    assert.equal(btnA.hasAttribute('disabled'), false);

    // Placement: top -> row, legend before body
    await act(async () => {
      activeRoot!.render(
        React.createElement(
          PanelBlock,
          {
            testId: 'metric-panel',
            title: 'Metrics',
            legend: legendSpec,
            legendPlacement: 'top',
          },
          React.createElement('div', null, 'Body'),
        ),
      );
      await flushMicrotasks();
    });
    const topContent = findByAttr(wideHarness.rootContainer, 'data-testid', 'metric-panel-content')[0]!;
    assert.equal(topContent.getAttribute('data-legend-placement'), 'top');
    assert.equal(topContent.children[0]!.getAttribute('data-panel-block-slot'), 'legend');
    assert.equal(topContent.children[1]!.getAttribute('data-panel-block-slot'), 'body');

    // Placement: right on wide viewport (640px >= 520px) -> column
    await act(async () => {
      activeRoot!.render(
        React.createElement(
          PanelBlock,
          {
            testId: 'metric-panel',
            title: 'Metrics',
            legend: legendSpec,
            legendPlacement: 'right',
          },
          React.createElement('div', null, 'Body'),
        ),
      );
      await flushMicrotasks();
    });
    const rightLegend = findByAttr(wideHarness.rootContainer, 'data-testid', 'metric-panel-legend')[0]!;
    assert.equal(rightLegend.getAttribute('data-orientation'), 'column');

    // Narrow viewport (519px < 520px content-box threshold) with legendPlacement="right" collapses to row
    await act(async () => {
      activeRoot?.unmount();
    });
    activeRoot = null;
    wideHarness.cleanup();
    activeCleanup = null;

    const narrowHarness = installPanelDomHarness({ clientWidth: 519 });
    activeCleanup = narrowHarness.cleanup;
    await act(async () => {
      activeRoot = createRoot(narrowHarness.rootContainer as unknown as Element);
      activeRoot.render(
        React.createElement(
          PanelBlock,
          {
            testId: 'narrow-panel',
            title: 'Narrow',
            legend: legendSpec,
            legendPlacement: 'right',
          },
          React.createElement('div', null, 'Body'),
        ),
      );
      await flushMicrotasks();
    });
    const narrowLegend = findByAttr(narrowHarness.rootContainer, 'data-testid', 'narrow-panel-legend')[0]!;
    assert.equal(narrowLegend.getAttribute('data-orientation'), 'row');
  });

  test('4. Passes custom ReactNode legend through unchanged and omits ghost legend slot for empty ChartLegendProps', async () => {
    const harness = installPanelDomHarness({ clientWidth: 640 });
    activeCleanup = harness.cleanup;

    await act(async () => {
      activeRoot = createRoot(harness.rootContainer as unknown as Element);
      activeRoot.render(
        React.createElement(
          PanelBlock,
          {
            testId: 'custom-legend-panel',
            title: 'Custom Legend',
            legend: React.createElement('div', { 'data-testid': 'custom-legend-node' }, 'Custom Legend Content'),
          },
          React.createElement('div', null, 'Chart'),
        ),
      );
      await flushMicrotasks();
    });

    assert.equal(
      collectText(findByAttr(harness.rootContainer, 'data-testid', 'custom-legend-node')[0]!),
      'Custom Legend Content',
    );
    assert.equal(findByAttr(harness.rootContainer, 'data-chart-legend').length, 0);

    // Empty ChartLegendProps without trailing must NOT render a ghost legend slot or right column
    await act(async () => {
      activeRoot!.render(
        React.createElement(
          PanelBlock,
          {
            testId: 'empty-legend-panel',
            title: 'Empty Legend',
            legend: { items: [] },
            legendPlacement: 'right',
          },
          React.createElement('div', null, 'Chart'),
        ),
      );
      await flushMicrotasks();
    });

    assert.equal(findByAttr(harness.rootContainer, 'data-testid', 'empty-legend-panel-legend-slot').length, 0);
    const emptyContent = findByAttr(harness.rootContainer, 'data-testid', 'empty-legend-panel-content')[0]!;
    assert.equal(emptyContent.getAttribute('data-legend-placement'), null);
  });
});
