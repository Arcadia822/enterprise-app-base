import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { PivotBuilder } from '../src/arc/blocks/pivot-builder/pivot-builder.tsx';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const PIVOT_DIR = path.resolve(TEST_DIR, '../src/arc/blocks/pivot-builder');

function readPivotCss(): string {
  return fs.readFileSync(path.join(PIVOT_DIR, 'pivot-builder.module.css'), 'utf8');
}

function stripAtRuleBlocks(css: string, prefix: string): string {
  let out = css;
  let idx = out.indexOf(prefix);
  while (idx !== -1) {
    const openBrace = out.indexOf('{', idx);
    if (openBrace === -1) break;
    let depth = 0;
    let end = openBrace;
    for (let i = openBrace; i < out.length; i += 1) {
      if (out[i] === '{') depth += 1;
      else if (out[i] === '}') {
        depth -= 1;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    out = out.slice(0, idx) + out.slice(end);
    idx = out.indexOf(prefix);
  }
  return out;
}

function extractBalancedBlock(css: string, header: string): string {
  const start = css.indexOf(header);
  assert.notEqual(start, -1, `Expected CSS block starting with "${header}"`);
  const openBrace = css.indexOf('{', start);
  assert.notEqual(openBrace, -1, `Expected opening brace for "${header}"`);
  let depth = 0;
  for (let i = openBrace; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(openBrace + 1, i);
    }
  }
  throw new Error(`Unbalanced CSS block for "${header}"`);
}

function parseRuleDeclarations(cssBody: string): Map<string, Map<string, string>> {
  const stripped = cssBody.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = new Map<string, Map<string, string>>();
  const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
  for (const match of stripped.matchAll(ruleRe)) {
    const rawSelector = match[1].trim().replace(/\s+/g, ' ');
    const body = match[2].trim();
    const decls = new Map<string, string>();
    for (const part of body.split(';')) {
      const idx = part.indexOf(':');
      if (idx === -1) continue;
      const prop = part.slice(0, idx).trim();
      const val = part.slice(idx + 1).trim().replace(/\s+/g, ' ');
      if (prop) decls.set(prop, val);
    }
    for (const sel of rawSelector.split(',').map((s) => s.trim())) {
      const existing = rules.get(sel) ?? new Map<string, string>();
      for (const [k, v] of decls) existing.set(k, v);
      rules.set(sel, existing);
    }
  }
  return rules;
}

class FakeStyle {
  private props = new Map<string, string>();

  get height(): string {
    return this.props.get('height') ?? '';
  }

  set height(val: string) {
    if (val === '' || val === null || val === undefined) this.props.delete('height');
    else this.props.set('height', String(val));
  }

  setProperty(name: string, value: string): void {
    if (!value) this.props.delete(name);
    else this.props.set(name, String(value));
  }

  getPropertyValue(name: string): string {
    return this.props.get(name) ?? '';
  }

  removeProperty(name: string): string {
    const prev = this.props.get(name) ?? '';
    this.props.delete(name);
    return prev;
  }
}

class FakeDomNode {
  nodeType: number;
  parentNode: FakeDomNode | null = null;
  childNodes: FakeDomNode[] = [];
  ownerDocument: Record<string, unknown> | null = null;

  constructor(nodeType: number) {
    this.nodeType = nodeType;
  }

  get firstChild(): FakeDomNode | null {
    return this.childNodes[0] ?? null;
  }

  get nextSibling(): FakeDomNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }

  appendChild<T extends FakeDomNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore<T extends FakeDomNode>(child: T, ref: FakeDomNode | null): T {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    child.parentNode = this;
    if (idx === -1) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }

  removeChild<T extends FakeDomNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
}

class FakeDomText extends FakeDomNode {
  nodeValue: string;

  constructor(text: string) {
    super(3);
    this.nodeValue = text;
  }

  get textContent(): string {
    return this.nodeValue;
  }

  set textContent(v: string) {
    this.nodeValue = v;
  }
}

class FakeDomElement extends FakeDomNode {
  tagName: string;
  attributes = new Map<string, string>();
  style = new FakeStyle();
  rectWidth = 1240;
  offsetHeight = 620;
  clientHeight = 620;
  clientWidth = 1240;
  scrollHeight = 620;
  scrollWidth = 988;
  scrollTop = 0;
  scrollLeft = 0;
  private listeners = new Map<string, Set<() => void>>();

  constructor(tag: string) {
    super(1);
    this.tagName = tag.toUpperCase();
  }

  get children(): FakeDomElement[] {
    return this.childNodes.filter((n): n is FakeDomElement => n instanceof FakeDomElement);
  }

  get className(): string {
    return this.attributes.get('class') ?? '';
  }

  set className(v: string) {
    this.attributes.set('class', String(v));
  }

  get dataset(): Record<string, string | undefined> {
    const out: Record<string, string | undefined> = {};
    for (const [k, v] of this.attributes) {
      if (!k.startsWith('data-')) continue;
      const camel = k.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
      out[camel] = v;
    }
    return out;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  getBoundingClientRect() {
    return {
      top: 0,
      left: 0,
      right: this.rectWidth,
      bottom: this.offsetHeight,
      width: this.rectWidth,
      height: this.offsetHeight,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    };
  }

  addEventListener(type: string, listener: () => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  find(predicate: (el: FakeDomElement) => boolean): FakeDomElement | null {
    if (predicate(this)) return this;
    for (const child of this.children) {
      const found = child.find(predicate);
      if (found) return found;
    }
    return null;
  }
}

interface PivotDomHarness {
  rootContainer: FakeDomElement;
  setRootWidth: (width: number) => void;
  setSizerHeight: (height: number) => void;
  flushFrames: () => Promise<void>;
  cleanup: () => void;
}

function reducedMotionMatchMedia() {
  return {
    matches: true,
    media: '(prefers-reduced-motion: reduce)',
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  };
}

function setupPivotDom(initialRootWidth: number, initialSizerHeight: number): PivotDomHarness {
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
    'matchMedia',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const;
  const saved = new Map<string, unknown>();
  for (const key of prevKeys) {
    if (key in globalThis) saved.set(key, (globalThis as Record<string, unknown>)[key]);
  }

  let currentRootWidth = initialRootWidth;
  let currentSizerHeight = initialSizerHeight;
  let nextRafId = 1;
  let rafTime = 16;
  const rafQueue = new Map<number, (ts: number) => void>();
  const requestAnimationFrame = (cb: (ts: number) => void): number => {
    const id = nextRafId;
    nextRafId += 1;
    rafQueue.set(id, cb);
    return id;
  };
  const cancelAnimationFrame = (id: number): void => {
    rafQueue.delete(id);
  };
  const flushFrames = async (): Promise<void> => {
    for (let pass = 0; pass < 4 && rafQueue.size > 0; pass += 1) {
      const pending = [...rafQueue.entries()];
      rafQueue.clear();
      rafTime += 16;
      for (const [, cb] of pending) cb(rafTime);
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  };
  const observerRecords: Array<{
    targets: Set<FakeDomElement>;
    callback: (entries: Array<{ target: FakeDomElement; contentRect: { width: number; height: number }; contentBoxSize: Array<{ inlineSize: number; blockSize: number }> }>) => void;
  }> = [];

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

  const syncElementDimensions = () => {
    const pivotRoot = rootContainer.find((el) => el.hasAttribute('data-viewport-locked') || el.find((c) => c.getAttribute('data-testid') === 'pivot-workspace') !== null);
    if (pivotRoot) {
      pivotRoot.rectWidth = currentRootWidth;
      pivotRoot.clientWidth = Math.round(currentRootWidth);
    }
    const region = rootContainer.find((el) => el.getAttribute('role') === 'region');
    if (region) {
      region.offsetHeight = 460;
      region.clientHeight = 460;
      const sizer = region.children[0];
      if (sizer) {
        sizer.offsetHeight = currentSizerHeight;
        sizer.clientHeight = currentSizerHeight;
      }
    }
  };

  const fakeWin = {
    document: fakeDoc,
    HTMLElement: FakeDomElement,
    HTMLIFrameElement: FakeDomElement,
    SVGElement: FakeDomElement,
    Element: FakeDomElement,
    Node: FakeDomNode,
    matchMedia: reducedMotionMatchMedia,
    setTimeout,
    clearTimeout,
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame,
    cancelAnimationFrame,
  };
  fakeDoc.defaultView = fakeWin;

  class FakeResizeObserver {
    private record: (typeof observerRecords)[number];

    constructor(callback: (typeof observerRecords)[number]['callback']) {
      this.record = { targets: new Set(), callback };
      observerRecords.push(this.record);
    }

    observe(target: FakeDomElement) {
      syncElementDimensions();
      this.record.targets.add(target);
    }

    disconnect() {
      this.record.targets.clear();
    }
  }

  class FakeMutationObserver {
    observe() {}
    disconnect() {}
  }

  const getComputedStyle = (el: FakeDomElement) => {
    syncElementDimensions();
    const isLockedRoot = rootContainer.find((n) => n.getAttribute('data-viewport-locked') === 'true') !== null;
    const isDesktopLocked = isLockedRoot && currentRootWidth >= 880;
    const isRegion = el.getAttribute('role') === 'region';
    return {
      maxHeight: isRegion && isDesktopLocked ? 'none' : isRegion ? '460px' : 'none',
      getPropertyValue: () => '',
    };
  };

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
    getComputedStyle,
    matchMedia: reducedMotionMatchMedia,
    requestAnimationFrame,
    cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  // Ensure initial mount measures the requested width immediately when getBoundingClientRect() is read.
  const origCreateElement = fakeDoc.createElement as (tag: string) => FakeDomElement;
  fakeDoc.createElement = (tag: string) => {
    const el = origCreateElement(tag);
    el.rectWidth = currentRootWidth;
    el.clientWidth = Math.round(currentRootWidth);
    return el;
  };

  const notifyAll = () => {
    syncElementDimensions();
    for (const rec of observerRecords) {
      if (rec.targets.size === 0) continue;
      const entries = [...rec.targets].map((target) => {
        const isSizer = target.parentNode instanceof FakeDomElement && target.parentNode.getAttribute('role') === 'region';
        const width = currentRootWidth;
        const height = isSizer ? currentSizerHeight : 620;
        return {
          target,
          contentRect: { width, height },
          contentBoxSize: [{ inlineSize: width, blockSize: height }],
        };
      });
      rec.callback(entries);
    }
  };

  return {
    rootContainer,
    setRootWidth: (width: number) => {
      currentRootWidth = width;
      notifyAll();
    },
    setSizerHeight: (height: number) => {
      currentSizerHeight = height;
      notifyAll();
    },
    flushFrames,
    cleanup: () => {
      rafQueue.clear();
      for (const key of prevKeys) {
        if (saved.has(key)) (globalThis as Record<string, unknown>)[key] = saved.get(key);
        else delete (globalThis as Record<string, unknown>)[key];
      }
    },
  };
}

let activeHarness: PivotDomHarness | null = null;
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

describe('PivotBuilder desktop viewportLocked remaining-height fill', () => {
  test('CSS rule declarations stretch mainScroll viewport, main grid, tableCard, scrollWrap, scroll, and empty state inside @container (min-width: 880px)', () => {
    const css = readPivotCss();
    const desktopRules = parseRuleDeclarations(extractBalancedBlock(css, '@container (min-width: 880px)'));

    const viewportDecls = desktopRules.get('.root[data-viewport-locked="true"] .mainScrollViewport');
    assert.ok(viewportDecls, 'Missing .mainScrollViewport rule in desktop container query');
    assert.equal(viewportDecls.get('display'), 'flex');
    assert.equal(viewportDecls.get('flex-direction'), 'column');
    assert.equal(viewportDecls.get('height'), '100%');

    const mainDecls = desktopRules.get('.root[data-viewport-locked="true"] .main');
    assert.ok(mainDecls, 'Missing .main rule in desktop container query');
    assert.equal(mainDecls.get('grid-template-rows'), 'auto minmax(260px, 1fr)');
    assert.equal(mainDecls.get('min-height'), '100%');
    assert.equal(mainDecls.get('height'), '100%');
    assert.equal(mainDecls.get('align-content'), 'stretch');

    const tableCardDecls = desktopRules.get('.root[data-viewport-locked="true"] .tableCard');
    assert.ok(tableCardDecls, 'Missing .tableCard rule in desktop container query');
    assert.equal(tableCardDecls.get('height'), '100%');
    assert.equal(tableCardDecls.get('min-height'), '260px');
    assert.equal(tableCardDecls.get('grid-template-rows'), 'minmax(0, 1fr) auto');

    const scrollWrapDecls = desktopRules.get('.root[data-viewport-locked="true"] .scrollWrap');
    assert.ok(scrollWrapDecls, 'Missing .scrollWrap rule in desktop container query');
    assert.equal(scrollWrapDecls.get('height'), '100%');
    assert.equal(scrollWrapDecls.get('min-height'), '0');

    const scrollDecls = desktopRules.get('.root[data-viewport-locked="true"] .scroll');
    assert.ok(scrollDecls, 'Missing .scroll rule in desktop container query');
    assert.equal(scrollDecls.get('max-height'), 'none');
    assert.equal(scrollDecls.get('height'), '100%');

    // Short-desktop empty/no-match regression guard: never clip CTA inside .scroll[data-empty]
    const emptyScrollDecls = desktopRules.get('.root[data-viewport-locked="true"] .scroll[data-empty]');
    assert.ok(emptyScrollDecls, 'Missing .scroll[data-empty] rule in desktop container query');
    assert.equal(emptyScrollDecls.get('overflow-y'), 'auto');
    assert.equal(emptyScrollDecls.get('scrollbar-width'), 'none');
    const emptyScrollWebkit = desktopRules.get('.root[data-viewport-locked="true"] .scroll[data-empty]::-webkit-scrollbar');
    assert.equal(emptyScrollWebkit?.get('display'), 'none');
    assert.equal(desktopRules.get('.root[data-viewport-locked="true"] .scroll[data-empty] .sizer')?.get('min-height'), '100%');
    assert.equal(desktopRules.get('.root[data-viewport-locked="true"] .scroll[data-empty] .emptyWrap')?.get('min-height'), '100%');
  });

  test('contiguous narrow @container (width < 880px) and base embedded rules preserve 460px max-height cap without dead zone', () => {
    const css = readPivotCss();
    assert.equal(
      css.includes('@container (max-width: 879px)'),
      false,
      'Must use contiguous @container (width < 880px) instead of 1px-gap max-width: 879px',
    );

    const baseRules = parseRuleDeclarations(stripAtRuleBlocks(css, '@container'));
    const baseScrollDecls = baseRules.get('.scroll');
    assert.ok(baseScrollDecls, 'Missing base .scroll rule');
    assert.equal(baseScrollDecls.get('max-height'), '460px');
    assert.equal(baseScrollDecls.get('scrollbar-width'), 'none');

    const narrowRules = parseRuleDeclarations(extractBalancedBlock(css, '@container (width < 880px)'));
    assert.equal(narrowRules.get('.root[data-viewport-locked="true"] .scroll')?.get('max-height'), undefined);
    assert.equal(narrowRules.get('.root[data-viewport-locked="true"] .workspace')?.get('flex-direction'), 'column');
    assert.equal(narrowRules.get('.root[data-viewport-locked="true"] .mainPane')?.get('height'), 'auto');
  });

  test('runtime client DOM omits inline height on desktop >= 880px, enables capped windowHeight at fractional < 880px, and clears/restores across dynamic resize', async () => {
    activeHarness = setupPivotDom(1240, 220);
    activeRoot = createRoot(activeHarness.rootContainer as unknown as Element);

    act(() => {
      activeRoot?.render(React.createElement(PivotBuilder, { viewportLocked: true, locale: 'en' }));
    });
    await activeHarness.flushFrames();

    const region = activeHarness.rootContainer.find((el) => el.getAttribute('role') === 'region');
    assert.ok(region, 'Expected pivot scroll region in mounted DOM');
    assert.equal(region.style.height, '', 'Desktop viewportLocked (>= 880px) must not pin inline height on .scroll');

    // Dynamic resize to fractional width 879.5px (< 880px): must activate measured windowHeight
    act(() => {
      activeHarness?.setSizerHeight(680);
      activeHarness?.setRootWidth(879.5);
    });
    await activeHarness.flushFrames();
    assert.equal(region.style.height, '460px', 'Fractional narrow width (879.5px) must cap .scroll inline height at 460px');

    // Dynamic resize back to desktop 880px: must clear inline height cleanly
    act(() => {
      activeHarness?.setRootWidth(880);
    });
    await activeHarness.flushFrames();
    assert.equal(region.style.height, '', 'Resizing back to >= 880px must remove inline height so CSS height: 100% governs');
  });

  test('runtime client DOM preserves useWindowHeight cap in non-viewportLocked embedded mode at desktop width', async () => {
    activeHarness = setupPivotDom(1240, 720);
    activeRoot = createRoot(activeHarness.rootContainer as unknown as Element);

    act(() => {
      activeRoot?.render(React.createElement(PivotBuilder, { viewportLocked: false, locale: 'en' }));
    });
    await activeHarness.flushFrames();

    const region = activeHarness.rootContainer.find((el) => el.getAttribute('role') === 'region');
    assert.ok(region, 'Expected pivot scroll region in embedded mode');
    assert.equal(region.style.height, '460px', 'Embedded mode at desktop width must preserve 460px capped windowHeight');
  });

  test('SSR markup stays deterministic without forced inline height on viewportLocked={true} and preserves windowHeight style when viewportLocked={false}', () => {
    const lockedHtml = renderToStaticMarkup(
      React.createElement(PivotBuilder, {
        viewportLocked: true,
        locale: 'en',
      }),
    );

    assert.ok(lockedHtml.includes('data-viewport-locked="true"'));
    const lockedRegionMatch = lockedHtml.match(/<div[^>]*role="region"[^>]*>/);
    assert.ok(lockedRegionMatch, 'Expected scrollable pivot region element');
    assert.equal(
      /style="[^"]*height\s*:/i.test(lockedRegionMatch[0]),
      false,
      `Locked SSR region must not pin inline height, got: ${lockedRegionMatch[0]}`,
    );
    assert.equal(
      lockedRegionMatch[0].includes('data-viewport-fill'),
      false,
      'Must not emit unused pre-measurement data-viewport-fill attribute on SSR',
    );

    const embeddedHtml = renderToStaticMarkup(
      React.createElement(PivotBuilder, {
        viewportLocked: false,
        locale: 'en',
      }),
    );

    assert.equal(embeddedHtml.includes('data-viewport-locked="true"'), false);
    const embeddedRegionMatch = embeddedHtml.match(/<div[^>]*role="region"[^>]*>/);
    assert.ok(embeddedRegionMatch, 'Expected scrollable pivot region element in embedded mode');
    assert.ok(
      /style="[^"]*height\s*:/i.test(embeddedRegionMatch[0]),
      `Non-viewportLocked embedded mode should preserve windowHeight inline style, got: ${embeddedRegionMatch[0]}`,
    );
  });
});
