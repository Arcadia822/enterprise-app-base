import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_KIT_ROOT = path.resolve(__dirname, '..');

const TABS_TSX_PATH = path.join(UI_KIT_ROOT, 'src/arc/tabs/tabs.tsx');
const TABS_CSS_PATH = path.join(UI_KIT_ROOT, 'src/arc/tabs/tabs.module.css');
const SEGMENTED_TSX_PATH = path.join(
  UI_KIT_ROOT,
  'src/arc/segmented-control/segmented-control.tsx',
);
const SEGMENTED_CSS_PATH = path.join(
  UI_KIT_ROOT,
  'src/arc/segmented-control/segmented-control.module.css',
);
const KPI_TSX_PATH = path.join(
  UI_KIT_ROOT,
  'src/arc/blocks/kpi-drilldown/kpi-drilldown.tsx',
);
const KPI_CSS_PATH = path.join(
  UI_KIT_ROOT,
  'src/arc/blocks/kpi-drilldown/kpi-drilldown.module.css',
);

interface MiniNode {
  nodeType: number;
  tagName?: string;
  children?: MiniNode[];
  parentNode: MiniNode | null;
  textContent: string;
  data?: string;
  className?: string;
  style?: Record<string, string>;
  attributes?: Map<string, string>;
  getAttribute?: (name: string) => string | null;
  hasAttribute?: (name: string) => boolean;
  focus?: () => void;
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

function triggerReactEvent(
  el: MiniNode,
  handlerName: string,
  eventInit: Record<string, unknown> = {},
): void {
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
      ...eventInit,
    });
  }
}

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function installDomHarness(reducedMotion = false): {
  rootContainer: MiniNode;
  cleanup: () => void;
} {
  const prevGlobals = {
    window: (globalThis as Record<string, unknown>).window,
    document: (globalThis as Record<string, unknown>).document,
    HTMLElement: (globalThis as Record<string, unknown>).HTMLElement,
    HTMLIFrameElement: (globalThis as Record<string, unknown>).HTMLIFrameElement,
    SVGElement: (globalThis as Record<string, unknown>).SVGElement,
    Element: (globalThis as Record<string, unknown>).Element,
    Node: (globalThis as Record<string, unknown>).Node,
    Event: (globalThis as Record<string, unknown>).Event,
    KeyboardEvent: (globalThis as Record<string, unknown>).KeyboardEvent,
    ResizeObserver: (globalThis as Record<string, unknown>).ResizeObserver,
    matchMedia: (globalThis as Record<string, unknown>).matchMedia,
    requestAnimationFrame: (globalThis as Record<string, unknown>).requestAnimationFrame,
    cancelAnimationFrame: (globalThis as Record<string, unknown>).cancelAnimationFrame,
    getComputedStyle: (globalThis as Record<string, unknown>).getComputedStyle,
    CSS: (globalThis as Record<string, unknown>).CSS,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>)
      .IS_REACT_ACT_ENVIRONMENT,
  };

  class FakeEvent {
    type: string;
    bubbles: boolean;
    cancelable: boolean;
    defaultPrevented = false;
    target: unknown = null;
    currentTarget: unknown = null;
    constructor(type: string, init?: { bubbles?: boolean; cancelable?: boolean }) {
      this.type = type;
      this.bubbles = Boolean(init?.bubbles);
      this.cancelable = Boolean(init?.cancelable);
    }
    preventDefault() {
      this.defaultPrevented = true;
    }
    stopPropagation() {}
  }

  class FakeKeyboardEvent extends FakeEvent {
    key: string;
    constructor(type: string, init?: { key?: string; bubbles?: boolean; cancelable?: boolean }) {
      super(type, init);
      this.key = init?.key ?? '';
    }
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
      return idx >= 0 ? this.parentNode.children[idx + 1] ?? null : null;
    }
    get previousSibling(): FakeNode | null {
      if (!this.parentNode) return null;
      const idx = this.parentNode.children.indexOf(this);
      return idx > 0 ? this.parentNode.children[idx - 1] ?? null : null;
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
      if (!target) return false;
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
    listeners = new Map<string, Set<(ev: unknown) => void>>();
    dataset: Record<string, string> = {};
    tabIndex = -1;
    scrollWidth = 200;
    clientWidth = 200;
    scrollLeft = 0;
    offsetLeft = 0;
    offsetWidth = 80;
    offsetHeight = 32;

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
    get id() {
      return this.attributes.get('id') ?? '';
    }
    set id(v: string) {
      this.attributes.set('id', String(v));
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
      if (name.startsWith('data-')) {
        const camel = name
          .slice(5)
          .replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
        this.dataset[camel] = String(value);
      }
    }
    removeAttribute(name: string) {
      this.attributes.delete(name);
      if (name.startsWith('data-')) {
        const camel = name
          .slice(5)
          .replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
        delete this.dataset[camel];
      }
    }
    toggleAttribute(name: string, force?: boolean): boolean {
      const next = force === undefined ? !this.attributes.has(name) : Boolean(force);
      if (next) this.setAttribute(name, '');
      else this.removeAttribute(name);
      return next;
    }
    getAttribute(name: string): string | null {
      return this.attributes.has(name) ? this.attributes.get(name)! : null;
    }
    hasAttribute(name: string): boolean {
      return this.attributes.has(name);
    }
    addEventListener(type: string, fn: (ev: unknown) => void) {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(fn);
    }
    removeEventListener(type: string, fn: (ev: unknown) => void) {
      this.listeners.get(type)?.delete(fn);
    }
    dispatchEvent(ev: FakeEvent): boolean {
      ev.target = this;
      ev.currentTarget = this;
      for (const fn of this.listeners.get(ev.type) ?? []) {
        fn(ev);
      }
      return !ev.defaultPrevented;
    }
    focus() {
      fakeDoc.activeElement = this;
    }
    blur() {
      if (fakeDoc.activeElement === this) fakeDoc.activeElement = fakeBody;
    }
    scrollTo() {}
    scrollBy() {}
    getBoundingClientRect() {
      return { top: 0, left: 0, right: 80, bottom: 32, width: 80, height: 32 };
    }
    querySelector(selector: string): FakeElement | null {
      const attrMatch = selector.match(/^\[([^=\]]+)="([^"]*)"\]$/);
      if (attrMatch) {
        const [, attr, val] = attrMatch;
        return (
          (walkElements(
            this as unknown as MiniNode,
            (el) => el.getAttribute?.(attr!) === val,
          )[0] as unknown as FakeElement) ?? null
        );
      }
      if (selector === '[role="tab"][data-state="active"]') {
        return (
          (walkElements(
            this as unknown as MiniNode,
            (el) =>
              el.getAttribute?.('role') === 'tab' &&
              el.getAttribute?.('data-state') === 'active',
          )[0] as unknown as FakeElement) ?? null
        );
      }
      return null;
    }
    querySelectorAll(): FakeElement[] {
      return [];
    }
  }

  class FakeHTMLElement extends FakeElement {}
  class FakeSVGElement extends FakeElement {}
  class FakeHTMLIFrameElement extends FakeHTMLElement {}

  const fakeHtml = new FakeHTMLElement('html');
  const fakeBody = new FakeHTMLElement('body');
  const rootContainer = new FakeHTMLElement('div');
  fakeHtml.appendChild(fakeBody);
  fakeBody.appendChild(rootContainer);

  const fakeDoc: Record<string, unknown> = {
    nodeType: 9,
    documentElement: fakeHtml,
    body: fakeBody,
    activeElement: fakeBody,
    createElement(tag: string) {
      const el = new FakeHTMLElement(tag);
      el.ownerDocument = fakeDoc;
      return el;
    },
    createElementNS(_ns: string, tag: string) {
      const el = new FakeSVGElement(tag);
      el.ownerDocument = fakeDoc;
      return el;
    },
    createTextNode(text: string) {
      const t = new FakeText(text);
      t.ownerDocument = fakeDoc;
      return t;
    },
    addEventListener() {},
    removeEventListener() {},
    getElementById() {
      return null;
    },
  };
  fakeHtml.ownerDocument = fakeDoc;
  fakeBody.ownerDocument = fakeDoc;
  rootContainer.ownerDocument = fakeDoc;

  const fakeMatchMedia = (query: string) => ({
    matches: reducedMotion && query.includes('prefers-reduced-motion'),
    media: query,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  });

  const fakeWin: Record<string, unknown> = {
    document: fakeDoc,
    HTMLElement: FakeHTMLElement,
    HTMLIFrameElement: FakeHTMLIFrameElement,
    SVGElement: FakeSVGElement,
    Element: FakeElement,
    Node: FakeNode,
    Event: FakeEvent,
    KeyboardEvent: FakeKeyboardEvent,
    navigator: { userAgent: 'node-test' },
    matchMedia: fakeMatchMedia,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame(cb: (t: number) => void) {
      return setTimeout(() => cb(performance.now()), 16) as unknown as number;
    },
    cancelAnimationFrame(id: number) {
      clearTimeout(id);
    },
    getComputedStyle(el: FakeElement) {
      return {
        getPropertyValue: (prop: string) => el?.style?.[prop] ?? '',
        opacity: el?.style?.opacity ?? '1',
      };
    },
  };
  fakeDoc.defaultView = fakeWin;

  class FakeResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  Object.assign(globalThis, {
    window: fakeWin,
    document: fakeDoc,
    HTMLElement: FakeHTMLElement,
    HTMLIFrameElement: FakeHTMLIFrameElement,
    SVGElement: FakeSVGElement,
    Element: FakeElement,
    Node: FakeNode,
    Event: FakeEvent,
    KeyboardEvent: FakeKeyboardEvent,
    ResizeObserver: FakeResizeObserver,
    matchMedia: fakeMatchMedia,
    requestAnimationFrame: fakeWin.requestAnimationFrame,
    cancelAnimationFrame: fakeWin.cancelAnimationFrame,
    getComputedStyle: fakeWin.getComputedStyle,
    CSS: { escape: (val: string) => val },
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  return {
    rootContainer: rootContainer as unknown as MiniNode,
    cleanup() {
      for (const [key, value] of Object.entries(prevGlobals)) {
        if (value === undefined) {
          delete (globalThis as Record<string, unknown>)[key];
        } else {
          (globalThis as Record<string, unknown>)[key] = value;
        }
      }
    },
  };
}

const activeCleanups: Array<() => Promise<void> | void> = [];

describe('CBI-87: @local-bi/ui-kit Ghost Button open-track & pure Fade motion contract', () => {
  afterEach(async () => {
    while (activeCleanups.length > 0) {
      const fn = activeCleanups.pop();
      if (fn) {
        await fn();
      }
    }
  });

  test('1. Zero layoutId sliding pills and zero X/Y/scale displacement across Tabs, SegmentedControl, and KpiDrilldown', () => {
    const tabsTsx = fs.readFileSync(TABS_TSX_PATH, 'utf8');
    const segmentedTsx = fs.readFileSync(SEGMENTED_TSX_PATH, 'utf8');
    const kpiTsx = fs.readFileSync(KPI_TSX_PATH, 'utf8');

    for (const [name, src] of [
      ['tabs.tsx', tabsTsx],
      ['segmented-control.tsx', segmentedTsx],
    ] as const) {
      assert.equal(src.includes('layoutId'), false, `${name} must NOT contain layoutId sliding pill`);
      assert.equal(src.includes('LayoutGroup'), false, `${name} must NOT wrap in LayoutGroup`);
      assert.equal(src.includes('layoutScroll'), false, `${name} must NOT use layoutScroll`);
      assert.equal(src.includes('layoutDependency'), false, `${name} must NOT use layoutDependency`);
      assert.equal(src.includes('styles.selection'), false, `${name} must NOT render a sliding .selection span`);
      assert.equal(src.includes('translateX'), false, `${name} must NOT use translateX`);
      assert.equal(src.includes('translateY'), false, `${name} must NOT use translateY`);
      assert.equal(src.includes('style.translate'), false, `${name} must NOT set inline translate`);
      assert.match(
        src,
        /useReducedMotionConfig/,
        `${name} must read useReducedMotionConfig() to honor both OS and MotionConfig reducedMotion`,
      );
    }

    assert.equal(
      /x:\s*direction/.test(tabsTsx),
      false,
      'tabs.tsx must NOT animate TabsContent along x axis',
    );
    assert.equal(
      /\bx:\s*-?\d/.test(tabsTsx),
      false,
      'tabs.tsx panel animation must NOT contain x displacement',
    );
    assert.equal(
      /\by:\s*-?\d/.test(tabsTsx),
      false,
      'tabs.tsx panel animation must NOT contain y displacement',
    );
    assert.equal(
      /\bscale\b/.test(tabsTsx),
      false,
      'tabs.tsx panel animation must NOT contain scale bounce',
    );
    assert.match(
      tabsTsx,
      /data-fade=\{shouldFade\s*\?\s*"true"\s*:\s*undefined\}/,
      'tabs.tsx TabsContent must drive pure opacity fade via data-fade only on post-initial non-reduced switches',
    );
    assert.equal(
      tabsTsx.includes('motion.div'),
      false,
      'tabs.tsx TabsContent must use pure CSS opacity fade without motion.div JS RAF lockups',
    );

    assert.equal(
      kpiTsx.includes('styles.indicator'),
      false,
      'kpi-drilldown.tsx must NOT render a gliding .indicator span on tabs',
    );
    assert.match(
      kpiTsx,
      /useReducedMotionConfig/,
      'kpi-drilldown.tsx must honor MotionConfig reducedMotion via useReducedMotionConfig()',
    );
  });

  test('2. Unified Ghost Button open-track CSS rules across Tabs, SegmentedControl, and KpiDrilldown', () => {
    const tabsCss = fs.readFileSync(TABS_CSS_PATH, 'utf8');
    const segmentedCss = fs.readFileSync(SEGMENTED_CSS_PATH, 'utf8');
    const kpiCss = fs.readFileSync(KPI_CSS_PATH, 'utf8');

    assert.match(
      tabsCss,
      /\.listShell\s*\{[^}]*border:\s*0;[^}]*background:\s*transparent;/,
      'tabs.module.css .listShell must be open-track (border: 0; background: transparent)',
    );
    assert.match(
      tabsCss,
      /\.list\s*\{[^}]*padding:\s*0;/,
      'tabs.module.css .list must have zero outer track padding',
    );
    assert.equal(
      tabsCss.includes('.selection'),
      false,
      'tabs.module.css must NOT define legacy boxed .selection class',
    );
    assert.equal(
      tabsCss.includes('var(--shadow-resting)'),
      false,
      'tabs.module.css must NOT apply boxed shadow-resting on active tabs',
    );

    assert.match(
      segmentedCss,
      /\.root\s*\{[^}]*border:\s*0;[^}]*background:\s*transparent;/,
      'segmented-control.module.css .root must be open-track',
    );
    assert.equal(
      segmentedCss.includes('.selection'),
      false,
      'segmented-control.module.css must NOT define legacy .selection class',
    );
    assert.equal(
      segmentedCss.includes('var(--shadow-resting)'),
      false,
      'segmented-control.module.css must NOT apply boxed shadow-resting',
    );

    for (const [name, css, activeSel, hoverSel] of [
      [
        'tabs.module.css',
        tabsCss,
        /\.trigger\[data-state="active"\]\s*\{[^}]*background:\s*color-mix\(in oklab,\s*var\(--foreground\)\s*7\.5%,\s*transparent\);[^}]*color:\s*var\(--foreground\);/,
        /\.trigger:hover:not\(\[data-state="active"\]\)\s*\{[^}]*background:\s*color-mix\(in oklab,\s*var\(--foreground\)\s*4\.5%,\s*transparent\);/,
      ],
      [
        'segmented-control.module.css',
        segmentedCss,
        /\.button\[aria-pressed="true"\]\s*\{[^}]*background:\s*color-mix\(in oklab,\s*var\(--foreground\)\s*7\.5%,\s*transparent\);[^}]*color:\s*var\(--foreground\);/,
        /\.button:hover:not\(\[aria-pressed="true"\]\)\s*\{[^}]*background:\s*color-mix\(in oklab,\s*var\(--foreground\)\s*4\.5%,\s*transparent\);/,
      ],
      [
        'kpi-drilldown.module.css',
        kpiCss,
        /\.tab\[aria-pressed="true"\]\s*\{[^}]*background:\s*color-mix\(in oklab,\s*var\(--foreground\)\s*7\.5%,\s*transparent\);[^}]*color:\s*var\(--foreground\);/,
        /\.tab:hover:not\(\[aria-pressed="true"\]\)\s*\{[^}]*background:\s*color-mix\(in oklab,\s*var\(--foreground\)\s*4\.5%,\s*transparent\);/,
      ],
    ] as const) {
      assert.match(css, activeSel, `${name} must use unified ghost active surface fill`);
      assert.match(css, hoverSel, `${name} must use unified subtle ghost hover fill`);
      assert.match(
        css,
        /:global\(:root\[data-theme="dark"\]\)/,
        `${name} must tune dark theme ghost contrast`,
      );
      assert.match(
        css,
        /:global\(:root\[data-contrast="high"\]\)/,
        `${name} must tune high-contrast ghost surface`,
      );
      assert.match(
        css,
        /:global\(:root\[data-reduce-motion="true"\]\)[^{]*\{[^}]*transition:\s*none;/,
        `${name} must disable transitions under data-reduce-motion="true"`,
      );
      assert.match(
        css,
        /outline:\s*2px solid var\(--ring,\s*var\(--accent-strong\)\)/,
        `${name} must provide consistent focus-visible ring`,
      );
      assert.match(
        css,
        /background-color var\(--duration-fast\) var\(--ease-standard\)/,
        `${name} must transition background-color smoothly`,
      );
      assert.match(
        css,
        /opacity var\(--duration-fast\) var\(--ease-standard\)/,
        `${name} must transition opacity cleanly`,
      );
      assert.match(
        css,
        /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[^}]*transition:\s*none;/,
        `${name} must disable transitions under prefers-reduced-motion: reduce`,
      );
    }

    assert.match(
      tabsCss,
      /@keyframes\s+tabPanelFadeIn\s*\{\s*from\s*\{\s*opacity:\s*0;\s*\}\s*to\s*\{\s*opacity:\s*1;\s*\}\s*\}/,
      'tabs.module.css must define pure opacity-only @keyframes tabPanelFadeIn (zero x/y/scale)',
    );
    assert.match(
      tabsCss,
      /\.content\[data-fade="true"\]\s*\{[^}]*animation:\s*tabPanelFadeIn\s+(?:1[5-8]0ms|var\(--duration-(?:fast|standard)\))\s+var\(--ease-standard\)/,
      'tabs.module.css must apply 150ms-180ms ease-out pure fade animation to switched TabsContent',
    );
    assert.match(
      tabsCss,
      /:global\(:root\[data-reduce-motion="true"\]\)\s*\.content\[data-fade="true"\]\s*\{[^}]*animation:\s*none;/,
      'tabs.module.css must disable panel fade animation under data-reduce-motion="true"',
    );
    assert.match(
      tabsCss,
      /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*\.content\[data-fade="true"\]\s*\{[^}]*animation:\s*none;/,
      'tabs.module.css must disable panel fade animation under prefers-reduced-motion: reduce',
    );
    assert.equal(
      tabsCss.includes('translateX') || tabsCss.includes('translateY'),
      false,
      'tabs.module.css must NOT contain X/Y translation',
    );
    assert.equal(
      segmentedCss.includes('translateX') || segmentedCss.includes('translateY'),
      false,
      'segmented-control.module.css must NOT contain X/Y translation',
    );
  });

  test('3. Runtime SegmentedControl renders zero sliding pill nodes and supports click + keyboard switching', async () => {
    const harness = installDomHarness(false);
    let root: Root | null = null;
    activeCleanups.push(async () => {
      await act(async () => {
        root?.unmount();
        await flushMicrotasks();
      });
      harness.cleanup();
    });

    const { default: SegmentedControl } = await import(
      '../src/arc/segmented-control/segmented-control.tsx'
    );

    const changes: string[] = [];
    function Wrapper() {
      const [val, setVal] = React.useState('alpha');
      return React.createElement(SegmentedControl, {
        label: 'View switch',
        testId: 'demo-seg',
        value: val,
        onValueChange: (next) => {
          changes.push(next);
          setVal(next);
        },
        options: [
          { value: 'alpha', label: 'Alpha', testId: 'seg-alpha' },
          { value: 'beta', label: 'Beta', testId: 'seg-beta' },
          { value: 'gamma', label: 'Gamma', testId: 'seg-gamma' },
        ],
      });
    }

    await act(async () => {
      root = createRoot(harness.rootContainer as unknown as Element);
      root.render(React.createElement(Wrapper));
      await flushMicrotasks();
    });

    const group = findByAttr(harness.rootContainer, 'data-testid', 'demo-seg')[0];
    assert.ok(group, 'Expected SegmentedControl root with data-testid');
    assert.equal(group.getAttribute?.('data-value'), 'alpha');

    const alphaBtn = findByAttr(harness.rootContainer, 'data-testid', 'seg-alpha')[0]!;
    const betaBtn = findByAttr(harness.rootContainer, 'data-testid', 'seg-beta')[0]!;
    assert.equal(alphaBtn.getAttribute?.('aria-pressed'), 'true');
    assert.equal(betaBtn.getAttribute?.('aria-pressed'), 'false');
    assert.equal(
      alphaBtn.children?.length,
      1,
      'Active ghost button must contain only the label span (no extra sliding selection pill)',
    );

    await act(async () => {
      triggerReactEvent(betaBtn, 'onClick');
      await flushMicrotasks();
    });
    assert.equal(group.getAttribute?.('data-value'), 'beta');
    assert.equal(betaBtn.getAttribute?.('aria-pressed'), 'true');
    assert.equal(alphaBtn.getAttribute?.('aria-pressed'), 'false');

    await act(async () => {
      triggerReactEvent(betaBtn, 'onKeyDown', { key: 'ArrowRight' });
      await flushMicrotasks();
    });
    assert.equal(group.getAttribute?.('data-value'), 'gamma');
    assert.deepEqual(changes, ['beta', 'gamma']);
  });

  test('4. Runtime Tabs enforces zero fade on initial mount & re-render, pure CSS fade on normal switch, and zero fade under MotionConfig reducedMotion="always"', async () => {
    const harness = installDomHarness(false);
    let root: Root | null = null;
    activeCleanups.push(async () => {
      await act(async () => {
        root?.unmount();
        await flushMicrotasks();
      });
      harness.cleanup();
    });

    const { MotionConfig } = await import('motion/react');
    const { Tabs, TabsContent, TabsList, TabsTrigger } = await import(
      '../src/arc/tabs/tabs.tsx'
    );

    function DemoTabs({
      reducedMotion,
      tick = 0,
    }: {
      reducedMotion: 'never' | 'always';
      tick?: number;
    }) {
      const [tab, setTab] = React.useState('first');
      return React.createElement(
        MotionConfig,
        { reducedMotion },
        React.createElement(
          Tabs,
          { value: tab, onValueChange: setTab },
          React.createElement(
            TabsList,
            { 'data-testid': 'demo-tabs-list' } as Record<string, unknown>,
            React.createElement(
              TabsTrigger,
              {
                value: 'first',
                ...({ 'data-testid': 'demo-tab-first' } as Record<string, string>),
                onClick: () => setTab('first'),
              },
              'First',
            ),
            React.createElement(
              TabsTrigger,
              {
                value: 'second',
                ...({ 'data-testid': 'demo-tab-second' } as Record<string, string>),
                onClick: () => setTab('second'),
              },
              'Second',
            ),
          ),
          React.createElement(TabsContent, { value: 'first' }, `Panel One (${tick})`),
          React.createElement(TabsContent, { value: 'second' }, `Panel Two (${tick})`),
        ),
      );
    }

    await act(async () => {
      root = createRoot(harness.rootContainer as unknown as Element);
      root.render(React.createElement(DemoTabs, { reducedMotion: 'never', tick: 0 }));
      await flushMicrotasks();
    });

    const firstTrigger = findByAttr(harness.rootContainer, 'data-testid', 'demo-tab-first')[0]!;
    const secondTrigger = findByAttr(harness.rootContainer, 'data-testid', 'demo-tab-second')[0]!;
    assert.equal(firstTrigger.getAttribute?.('role'), 'tab');
    assert.equal(firstTrigger.getAttribute?.('data-state'), 'active');
    assert.equal(
      firstTrigger.children?.length,
      1,
      'Active TabsTrigger must contain only the triggerLabel span (zero sliding selection pill)',
    );

    const initialPanel = findByAttr(harness.rootContainer, 'role', 'tabpanel')[0]!;
    assert.ok(initialPanel, 'Expected initial tabpanel');
    assert.equal(
      initialPanel.getAttribute?.('data-fade'),
      null,
      'Initial mount must NOT trigger fade-in flash (data-fade absent)',
    );
    assert.equal(initialPanel.style?.transform ?? '', '', 'Initial tabpanel must have zero transform displacement');

    await act(async () => {
      root!.render(React.createElement(DemoTabs, { reducedMotion: 'never', tick: 1 }));
      await flushMicrotasks();
    });
    const rerenderedInitialPanel = findByAttr(harness.rootContainer, 'role', 'tabpanel')[0]!;
    assert.equal(
      rerenderedInitialPanel.getAttribute?.('data-fade'),
      null,
      'Re-render without switching tabs must NOT spuriously trigger panel fade',
    );

    await act(async () => {
      triggerReactEvent(secondTrigger, 'onClick');
      await flushMicrotasks();
    });

    const switchedPanel = findByAttr(harness.rootContainer, 'role', 'tabpanel')[0]!;
    assert.ok(switchedPanel, 'Expected incoming tabpanel after normal switch');
    assert.ok(collectText(switchedPanel).includes('Panel Two'));
    assert.equal(collectText(harness.rootContainer).includes('Panel One'), false);
    assert.equal(
      switchedPanel.getAttribute?.('data-fade'),
      'true',
      'Normal tab switch must enable pure CSS opacity fade via data-fade="true"',
    );
    assert.equal(
      switchedPanel.style?.transform ?? '',
      '',
      'Normal tab switch must NOT apply transform X/Y displacement',
    );

    await act(async () => {
      root!.render(React.createElement(DemoTabs, { reducedMotion: 'always', tick: 2 }));
      await flushMicrotasks();
    });

    await act(async () => {
      triggerReactEvent(firstTrigger, 'onClick');
      await flushMicrotasks();
    });

    const reducedPanel = findByAttr(harness.rootContainer, 'role', 'tabpanel')[0]!;
    assert.ok(reducedPanel, 'Expected tabpanel after reduced-motion switch');
    assert.ok(collectText(reducedPanel).includes('Panel One'));
    assert.equal(collectText(harness.rootContainer).includes('Panel Two'), false);
    assert.equal(
      reducedPanel.getAttribute?.('data-fade'),
      null,
      'MotionConfig reducedMotion="always" must disable panel fade (data-fade absent)',
    );
  });

  test('5. Boundary guard: packages/ui-kit tabs & segmented-control remain 100% domain-agnostic', () => {
    for (const filePath of [
      TABS_TSX_PATH,
      TABS_CSS_PATH,
      SEGMENTED_TSX_PATH,
      SEGMENTED_CSS_PATH,
      KPI_TSX_PATH,
      KPI_CSS_PATH,
    ]) {
      const src = fs.readFileSync(filePath, 'utf8');
      assert.equal(
        /domains\//i.test(src),
        false,
        `${path.relative(UI_KIT_ROOT, filePath)} must NOT reference domain packages`,
      );
    }
  });
});
