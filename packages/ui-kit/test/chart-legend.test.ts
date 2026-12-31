import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  ChartLegend,
  normalizeLegendKeyList,
  type ChartLegendItem,
} from '../src/arc/chart-legend/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const UI_KIT_ROOT = path.resolve(TEST_DIR, '..');
const LEGEND_TSX_PATH = path.join(UI_KIT_ROOT, 'src/arc/chart-legend/chart-legend.tsx');
const LEGEND_CSS_PATH = path.join(UI_KIT_ROOT, 'src/arc/chart-legend/chart-legend.module.css');
const PACKAGE_JSON_PATH = path.join(UI_KIT_ROOT, 'package.json');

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
  focusVisible?: boolean;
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

function installDomHarness(options?: { readonly reduceMotion?: boolean }) {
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
      focusVisible: false,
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
      matches(selector: string) {
        if (selector === ':focus-visible') return Boolean(node.focusVisible);
        return false;
      },
      focus() {
        docRef.activeElement = node;
      },
      click() {
        node.dispatchEvent({ type: 'click', bubbles: true });
      },
      getBoundingClientRect() {
        return { left: 0, top: 0, right: 640, bottom: 200, width: 640, height: 200 };
      },
    };
    return node;
  }

  const docElement = makeNode('html');
  if (options?.reduceMotion) {
    docElement.setAttribute('data-reduce-motion', 'true');
  }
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

  const matchMedia = (query: string) => ({
    matches: Boolean(options?.reduceMotion && query.includes('prefers-reduced-motion')),
    media: query,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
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
    matchMedia,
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
  setGlobal('matchMedia', matchMedia);
  setGlobal('requestAnimationFrame', fakeWindow.requestAnimationFrame);
  setGlobal('cancelAnimationFrame', fakeWindow.cancelAnimationFrame);
  setGlobal('getComputedStyle', fakeWindow.getComputedStyle);
  setGlobal('IS_REACT_ACT_ENVIRONMENT', true);

  return {
    rootContainer,
    document: docRef as { activeElement: FakeNode | null },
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

const SAMPLE_ITEMS: ChartLegendItem[] = [
  { key: 'direct', label: 'Direct', color: 'var(--series-1)', swatchVariant: 'dot', value: '120', share: '50%' },
  { key: 'partner', label: 'Partner', color: 'var(--series-2)', swatchVariant: 'square', value: '72', share: '30%', piiKind: 'money' },
  { key: 'organic', label: 'Organic', color: 'var(--series-3)', swatchVariant: 'line', value: '36', share: '15%' },
  { key: 'target', label: 'Target', color: 'var(--series-4)', swatchVariant: 'dashed', value: '12', share: '5%' },
];

describe('ChartLegend primitive', () => {
  test('1. Explicit package.json subpath, barrel re-exports, semantic CSS tokens, reduced-motion, high-contrast, and zero raw scrollbars/colors', async () => {
    const harness = installDomHarness({ reduceMotion: true });
    activeCleanup = harness.cleanup;
    const [{ ChartLegend: ArcBarrelChartLegend }, { ChartLegend: RootBarrelChartLegend }] =
      await Promise.all([import('../src/arc/index.ts'), import('../src/index.ts')]);

    assert.strictEqual(ChartLegend, ArcBarrelChartLegend);
    assert.strictEqual(ChartLegend, RootBarrelChartLegend);
    assert.deepEqual(normalizeLegendKeyList(['a', 'b', 'a']), ['a', 'b']);
    assert.deepEqual(normalizeLegendKeyList(new Set(['x', 'y'])), ['x', 'y']);

    const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, 'utf8')) as {
      exports: Record<string, string>;
    };
    assert.equal(pkg.exports['./arc/chart-legend'], './src/arc/chart-legend/index.ts');

    const tsx = fs.readFileSync(LEGEND_TSX_PATH, 'utf8');
    const css = fs.readFileSync(LEGEND_CSS_PATH, 'utf8');

    for (const [name, src] of [
      ['chart-legend.tsx', tsx],
      ['chart-legend.module.css', css],
    ] as const) {
      assert.equal(/domains\//i.test(src), false, `${name} must be 100% domain-agnostic`);
      assert.equal(/#[0-9a-f]{3,8}\b/i.test(src), false, `${name} must not hardcode raw hex colors`);
      assert.equal(/\brgba?\(/i.test(src), false, `${name} must not hardcode raw rgb/rgba colors`);
    }

    assert.equal(/overflow(?:-[xy])?:\s*(?:auto|scroll)/i.test(css), false, 'Must have zero raw scrollbars');
    assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/, 'Must respect OS prefers-reduced-motion');
    assert.match(css, /:root\[data-reduce-motion="true"\]/, 'Must respect :root[data-reduce-motion="true"]');
    assert.match(css, /:root\[data-theme="dark"\]/, 'Must support dark theme');
    assert.match(css, /:root\[data-contrast="high"\]/, 'Must support high-contrast theme');
    assert.match(
      css,
      /:root\[data-contrast="high"\]\)\s*\.swatch\[data-variant="dot"\]\[data-excluded="true"\]/,
      'High-contrast excluded box-shadow must be scoped to dot/square swatches',
    );
    assert.match(
      css,
      /:root\[data-contrast="high"\]\)\s*\.swatch\[data-variant="line"\]\[data-excluded="true"\]::before/,
      'High-contrast excluded line swatch must style ::before stroke',
    );
    assert.match(
      css,
      /:root\[data-contrast="high"\]\)\s*\.swatch\[data-variant="dashed"\]\[data-excluded="true"\]::before/,
      'High-contrast excluded dashed swatch must style ::before stroke',
    );
    assert.match(tsx, /useEffectiveReducedMotion/, 'Must use unified reduced-motion hook');
  });

  test('2. Renders row/column orientations, all swatch variants, trailing slot, and piiKind markers', async () => {
    const harness = installDomHarness({ reduceMotion: true });
    activeCleanup = harness.cleanup;

    await act(async () => {
      activeRoot = createRoot(harness.rootContainer as unknown as Element);
      activeRoot.render(
        React.createElement(ChartLegend, {
          items: SAMPLE_ITEMS,
          orientation: 'row',
          trailing: React.createElement('span', { 'data-testid': 'legend-unit' }, 'USD'),
          testId: 'demo-legend',
          ariaLabel: 'Revenue breakdown',
        }),
      );
      await flushMicrotasks();
    });

    const rootEl = findByAttr(harness.rootContainer, 'data-testid', 'demo-legend')[0]!;
    assert.equal(rootEl.getAttribute('data-orientation'), 'row');
    assert.equal(rootEl.getAttribute('data-interactive'), 'true');
    assert.ok(findByAttr(harness.rootContainer, 'data-testid', 'demo-legend-trailing')[0]);
    assert.equal(collectText(findByAttr(harness.rootContainer, 'data-testid', 'legend-unit')[0]!), 'USD');

    for (const item of SAMPLE_ITEMS) {
      const btn = findByAttr(harness.rootContainer, 'data-testid', `demo-legend-item-${item.key}`)[0]!;
      assert.equal(btn.tagName, 'BUTTON');
      assert.equal(btn.getAttribute('data-swatch-variant'), item.swatchVariant);
      assert.equal(btn.getAttribute('data-excluded'), 'false');
      assert.equal(btn.getAttribute('data-state'), 'active');
      assert.equal(btn.getAttribute('aria-pressed'), 'true');
      assert.equal(btn.hasAttribute('disabled'), false);
    }

    const piiNodes = findByAttr(harness.rootContainer, 'data-pii', 'money');
    assert.ok(piiNodes.length >= 1, 'piiKind must be propagated to data-pii');

    await act(async () => {
      activeRoot!.render(
        React.createElement(ChartLegend, {
          items: SAMPLE_ITEMS,
          orientation: 'column',
          testId: 'demo-legend',
        }),
      );
      await flushMicrotasks();
    });
    assert.equal(
      findByAttr(harness.rootContainer, 'data-testid', 'demo-legend')[0]!.getAttribute('data-orientation'),
      'column',
    );
  });

  test('3. Click-to-exclude renders disabled visual state without HTML disabled attr, supports multi-exclude, and click-to-restore', async () => {
    const harness = installDomHarness({ reduceMotion: true });
    activeCleanup = harness.cleanup;
    const changeEvents: string[][] = [];
    const toggleEvents: Array<[string, boolean]> = [];

    await act(async () => {
      activeRoot = createRoot(harness.rootContainer as unknown as Element);
      activeRoot.render(
        React.createElement(ChartLegend, {
          items: SAMPLE_ITEMS,
          testId: 'multi-legend',
          onHiddenKeysChange: (next) => changeEvents.push(next),
          onToggle: (key, nextExcluded) => toggleEvents.push([key, nextExcluded]),
        }),
      );
      await flushMicrotasks();
    });

    const getBtn = (key: string) =>
      findByAttr(harness.rootContainer, 'data-testid', `multi-legend-item-${key}`)[0]!;

    // Click A ("direct") -> excluded / disabled visual state, NEVER HTML disabled!
    await act(async () => {
      getBtn('direct').click();
      await flushMicrotasks();
    });
    assert.equal(getBtn('direct').getAttribute('data-excluded'), 'true');
    assert.equal(getBtn('direct').getAttribute('data-state'), 'disabled');
    assert.equal(getBtn('direct').getAttribute('aria-pressed'), 'false');
    assert.equal(getBtn('direct').hasAttribute('disabled'), false, 'MUST NEVER set HTML disabled attr');
    assert.deepEqual(changeEvents.at(-1), ['direct']);
    assert.deepEqual(toggleEvents.at(-1), ['direct', true]);

    // Click B ("partner") -> multi-exclude (both direct & partner excluded simultaneously!)
    await act(async () => {
      getBtn('partner').click();
      await flushMicrotasks();
    });
    assert.equal(getBtn('direct').getAttribute('data-excluded'), 'true');
    assert.equal(getBtn('partner').getAttribute('data-excluded'), 'true');
    assert.equal(getBtn('partner').getAttribute('data-state'), 'disabled');
    assert.equal(getBtn('partner').getAttribute('aria-pressed'), 'false');
    assert.equal(getBtn('partner').hasAttribute('disabled'), false);
    assert.equal(getBtn('organic').getAttribute('data-state'), 'active');
    assert.deepEqual(changeEvents.at(-1), ['direct', 'partner']);

    // Click disabled A ("direct") again -> immediately restored!
    await act(async () => {
      getBtn('direct').click();
      await flushMicrotasks();
    });
    assert.equal(getBtn('direct').getAttribute('data-excluded'), 'false');
    assert.equal(getBtn('direct').getAttribute('data-state'), 'active');
    assert.equal(getBtn('direct').getAttribute('aria-pressed'), 'true');
    assert.equal(getBtn('partner').getAttribute('data-excluded'), 'true');
    assert.deepEqual(changeEvents.at(-1), ['partner']);
    assert.deepEqual(toggleEvents.at(-1), ['direct', false]);
  });

  test('4. Controlled hiddenKeys (Set and array) and read-only mode (interactive=false)', async () => {
    const harness = installDomHarness({ reduceMotion: true });
    activeCleanup = harness.cleanup;
    const changes: string[][] = [];

    await act(async () => {
      activeRoot = createRoot(harness.rootContainer as unknown as Element);
      activeRoot.render(
        React.createElement(ChartLegend, {
          items: SAMPLE_ITEMS.slice(0, 2),
          hiddenKeys: new Set(['partner']),
          onHiddenKeysChange: (next) => changes.push(next),
          testId: 'ctrl-legend',
        }),
      );
      await flushMicrotasks();
    });

    const directBtn = findByAttr(harness.rootContainer, 'data-testid', 'ctrl-legend-item-direct')[0]!;
    const partnerBtn = findByAttr(harness.rootContainer, 'data-testid', 'ctrl-legend-item-partner')[0]!;
    assert.equal(directBtn.getAttribute('data-state'), 'active');
    assert.equal(partnerBtn.getAttribute('data-state'), 'disabled');
    assert.equal(partnerBtn.getAttribute('aria-pressed'), 'false');

    await act(async () => {
      partnerBtn.click();
      await flushMicrotasks();
    });
    assert.deepEqual(changes, [[]]);
    // Still controlled by prop until parent updates
    assert.equal(partnerBtn.getAttribute('data-state'), 'disabled');

    // Read-only mode: zero <button> elements
    await act(async () => {
      activeRoot!.render(
        React.createElement(ChartLegend, {
          items: SAMPLE_ITEMS.slice(0, 2),
          interactive: false,
          testId: 'readonly-legend',
        }),
      );
      await flushMicrotasks();
    });

    const buttons = walk(harness.rootContainer, (el) => el.tagName === 'BUTTON');
    assert.equal(buttons.length, 0, 'Read-only mode must render zero buttons');
    const items = findByAttr(harness.rootContainer, 'role', 'listitem');
    assert.equal(items.length, 2);
    assert.equal(items[0]!.getAttribute('data-state'), 'static');
  });

  test('5. Keyboard navigation (row & column arrows, Home/End) with modifier-key guard and onHoverChange', async () => {
    const harness = installDomHarness({ reduceMotion: true });
    activeCleanup = harness.cleanup;
    const hovered: Array<string | null> = [];

    await act(async () => {
      activeRoot = createRoot(harness.rootContainer as unknown as Element);
      activeRoot.render(
        React.createElement(ChartLegend, {
          items: SAMPLE_ITEMS.slice(0, 3),
          orientation: 'row',
          onHoverChange: (key) => hovered.push(key),
          testId: 'kbd-legend',
        }),
      );
      await flushMicrotasks();
    });

    const b0 = findByAttr(harness.rootContainer, 'data-testid', 'kbd-legend-item-direct')[0]!;
    const b1 = findByAttr(harness.rootContainer, 'data-testid', 'kbd-legend-item-partner')[0]!;
    const b2 = findByAttr(harness.rootContainer, 'data-testid', 'kbd-legend-item-organic')[0]!;

    b0.focus();
    assert.strictEqual(harness.document.activeElement, b0);

    // Modifier keys must NOT hijack browser shortcuts
    await act(async () => {
      const notPreventedAlt = b0.dispatchEvent({ type: 'keydown', key: 'ArrowRight', altKey: true });
      const notPreventedMeta = b0.dispatchEvent({ type: 'keydown', key: 'ArrowLeft', metaKey: true });
      const notPreventedCtrl = b0.dispatchEvent({ type: 'keydown', key: 'Home', ctrlKey: true });
      assert.equal(notPreventedAlt, true);
      assert.equal(notPreventedMeta, true);
      assert.equal(notPreventedCtrl, true);
    });
    assert.strictEqual(harness.document.activeElement, b0);

    // ArrowRight moves 0 -> 1, End -> 2, ArrowRight wraps 2 -> 0, Home -> 0, ArrowLeft wraps 0 -> 2
    await act(async () => {
      b0.dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
    });
    assert.strictEqual(harness.document.activeElement, b1);

    await act(async () => {
      b1.dispatchEvent({ type: 'keydown', key: 'End' });
    });
    assert.strictEqual(harness.document.activeElement, b2);

    await act(async () => {
      b2.dispatchEvent({ type: 'keydown', key: 'ArrowRight' });
    });
    assert.strictEqual(harness.document.activeElement, b0);

    await act(async () => {
      b0.dispatchEvent({ type: 'keydown', key: 'ArrowLeft' });
    });
    assert.strictEqual(harness.document.activeElement, b2);

    // Column orientation: ArrowDown / ArrowUp
    await act(async () => {
      activeRoot!.render(
        React.createElement(ChartLegend, {
          items: SAMPLE_ITEMS.slice(0, 3),
          orientation: 'column',
          onHoverChange: (key) => hovered.push(key),
          testId: 'kbd-legend',
        }),
      );
      await flushMicrotasks();
    });

    const c0 = findByAttr(harness.rootContainer, 'data-testid', 'kbd-legend-item-direct')[0]!;
    const c1 = findByAttr(harness.rootContainer, 'data-testid', 'kbd-legend-item-partner')[0]!;
    c0.focus();
    await act(async () => {
      c0.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
    });
    assert.strictEqual(harness.document.activeElement, c1);
    await act(async () => {
      c1.dispatchEvent({ type: 'keydown', key: 'ArrowUp' });
    });
    assert.strictEqual(harness.document.activeElement, c0);

    // Hover events via mouse pointerover/pointerout and keyboard focusin/focusout
    await act(async () => {
      c0.dispatchEvent({ type: 'pointerover', pointerType: 'mouse', bubbles: true });
      c0.dispatchEvent({ type: 'pointerout', pointerType: 'mouse', bubbles: true, relatedTarget: null });
    });
    assert.deepEqual(hovered, ['direct', null]);

    c0.focusVisible = true;
    await act(async () => {
      c0.dispatchEvent({ type: 'focusin', bubbles: true });
      c0.dispatchEvent({ type: 'focusout', bubbles: true, relatedTarget: null });
    });
    assert.deepEqual(hovered, ['direct', null, 'direct', null]);
  });
});
