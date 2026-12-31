import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  CommandPalette,
  type CommandItem,
} from '../src/arc/command-palette/command-palette.tsx';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_KIT_ROOT = path.resolve(__dirname, '..');
const PALETTE_TSX_PATH = path.join(UI_KIT_ROOT, 'src/arc/command-palette/command-palette.tsx');
const PALETTE_CSS_PATH = path.join(UI_KIT_ROOT, 'src/arc/command-palette/command-palette.module.css');
const DIALOG_CSS_PATH = path.join(UI_KIT_ROOT, 'src/arc/dialog/dialog.module.css');
const DIALOG_TSX_PATH = path.join(UI_KIT_ROOT, 'src/arc/dialog/dialog.tsx');

interface MiniNode {
  nodeType: number;
  tagName?: string;
  children?: MiniNode[];
  parentNode: MiniNode | null;
  textContent: string;
  data?: string;
  className?: string;
  value?: string;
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
    value === undefined ? Boolean(el.hasAttribute?.(attr)) : el.getAttribute?.(attr) === value,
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

function installDomHarness(): {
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
    CustomEvent: (globalThis as Record<string, unknown>).CustomEvent,
    KeyboardEvent: (globalThis as Record<string, unknown>).KeyboardEvent,
    NodeFilter: (globalThis as Record<string, unknown>).NodeFilter,
    ResizeObserver: (globalThis as Record<string, unknown>).ResizeObserver,
    matchMedia: (globalThis as Record<string, unknown>).matchMedia,
    requestAnimationFrame: (globalThis as Record<string, unknown>).requestAnimationFrame,
    cancelAnimationFrame: (globalThis as Record<string, unknown>).cancelAnimationFrame,
    getComputedStyle: (globalThis as Record<string, unknown>).getComputedStyle,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  };

  class MiniEvent {
    type: string;
    bubbles: boolean;
    cancelable: boolean;
    defaultPrevented = false;
    constructor(type: string, init: { bubbles?: boolean; cancelable?: boolean } = {}) {
      this.type = type;
      this.bubbles = Boolean(init.bubbles);
      this.cancelable = Boolean(init.cancelable);
    }
    preventDefault() {
      this.defaultPrevented = true;
    }
    stopPropagation() {}
  }

  class MiniKeyboardEvent extends MiniEvent {
    key: string;
    metaKey: boolean;
    ctrlKey: boolean;
    altKey: boolean;
    shiftKey: boolean;
    constructor(
      type: string,
      init: {
        key?: string;
        metaKey?: boolean;
        ctrlKey?: boolean;
        altKey?: boolean;
        shiftKey?: boolean;
        bubbles?: boolean;
        cancelable?: boolean;
      } = {},
    ) {
      super(type, init);
      this.key = init.key ?? '';
      this.metaKey = Boolean(init.metaKey);
      this.ctrlKey = Boolean(init.ctrlKey);
      this.altKey = Boolean(init.altKey);
      this.shiftKey = Boolean(init.shiftKey);
    }
  }

  class BaseNode {
    nodeType: number;
    parentNode: BaseNode | null = null;
    children: BaseNode[] = [];
    ownerDocument: FakeDocument | null = null;
    constructor(nodeType: number, doc: FakeDocument | null) {
      this.nodeType = nodeType;
      this.ownerDocument = doc;
    }
    get childNodes(): BaseNode[] {
      return this.children;
    }
    get parentElement(): MiniElement | null {
      return this.parentNode instanceof MiniElement ? this.parentNode : null;
    }
    contains(other: unknown): boolean {
      let cur = other as BaseNode | null;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    get firstChild(): BaseNode | null {
      return this.children[0] ?? null;
    }
    get lastChild(): BaseNode | null {
      return this.children[this.children.length - 1] ?? null;
    }
    get nextSibling(): BaseNode | null {
      if (!this.parentNode) return null;
      const idx = this.parentNode.children.indexOf(this);
      return idx >= 0 ? this.parentNode.children[idx + 1] ?? null : null;
    }
    appendChild<T extends BaseNode>(child: T): T {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    insertBefore<T extends BaseNode>(child: T, ref: BaseNode | null): T {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx === -1) this.children.push(child);
      else this.children.splice(idx, 0, child);
      return child;
    }
    removeChild<T extends BaseNode>(child: T): T {
      const idx = this.children.indexOf(child);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
  }

  class MiniText extends BaseNode {
    data: string;
    constructor(text: string, doc: FakeDocument) {
      super(3, doc);
      this.data = String(text);
    }
    get nodeValue(): string {
      return this.data;
    }
    set nodeValue(val: string) {
      this.data = String(val);
    }
    get textContent(): string {
      return this.data;
    }
    set textContent(val: string) {
      this.data = String(val);
    }
  }

  class MiniElement extends BaseNode {
    tagName: string;
    attributes = new Map<string, string>();
    style: Record<string, string> = {};
    listeners = new Map<string, Set<(e: unknown) => void>>();
    value = '';
    offsetTop = 0;
    offsetHeight = 38;
    clientTop = 0;
    clientHeight = 342;
    scrollHeight = 342;
    scrollTop = 0;
    offsetParent: MiniElement | null = null;
    tabIndex = 0;
    disabled = false;
    constructor(tagName: string, doc: FakeDocument) {
      super(1, doc);
      this.tagName = tagName.toUpperCase();
    }
    get nodeName(): string {
      return this.tagName;
    }
    get firstElementChild(): MiniElement | null {
      return (this.children.find((c) => c instanceof MiniElement) as MiniElement | undefined) ?? null;
    }
    get lastElementChild(): MiniElement | null {
      for (let i = this.children.length - 1; i >= 0; i -= 1) {
        if (this.children[i] instanceof MiniElement) return this.children[i] as MiniElement;
      }
      return null;
    }
    insertAdjacentElement(position: string, el: MiniElement): MiniElement {
      if (position === 'afterbegin') {
        this.insertBefore(el, this.firstChild);
      } else if (position === 'beforeend') {
        this.appendChild(el);
      } else if (position === 'beforebegin' && this.parentNode) {
        this.parentNode.insertBefore(el, this);
      } else if (position === 'afterend' && this.parentNode) {
        this.parentNode.insertBefore(el, this.nextSibling);
      }
      return el;
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
    querySelectorAll() {
      return [];
    }
    closest() {
      return null;
    }
    get id(): string {
      return this.attributes.get('id') ?? '';
    }
    set id(val: string) {
      this.setAttribute('id', val);
    }
    get className(): string {
      return this.attributes.get('class') ?? '';
    }
    set className(val: string) {
      this.setAttribute('class', val);
    }
    get textContent(): string {
      return this.children
        .map((c) => ((c as MiniText | MiniElement).textContent ?? ''))
        .join('');
    }
    set textContent(val: string) {
      this.children = [];
      if (val) this.appendChild(new MiniText(val, this.ownerDocument!));
    }
    setAttribute(name: string, val: string) {
      this.attributes.set(name, String(val));
    }
    getAttribute(name: string): string | null {
      return this.attributes.has(name) ? this.attributes.get(name)! : null;
    }
    hasAttribute(name: string): boolean {
      return this.attributes.has(name);
    }
    removeAttribute(name: string) {
      this.attributes.delete(name);
    }
    addEventListener(type: string, fn: (e: unknown) => void) {
      const set = this.listeners.get(type) ?? new Set();
      set.add(fn);
      this.listeners.set(type, set);
    }
    removeEventListener(type: string, fn: (e: unknown) => void) {
      this.listeners.get(type)?.delete(fn);
    }
    dispatchEvent(event: MiniEvent) {
      for (const fn of this.listeners.get(event.type) ?? []) fn(event);
      return !event.defaultPrevented;
    }
    focus() {
      if (this.ownerDocument) this.ownerDocument.activeElement = this;
    }
    blur() {}
    scrollIntoView() {}
    getBoundingClientRect() {
      return { top: 0, left: 0, right: 620, bottom: 342, width: 620, height: 342, x: 0, y: 0 };
    }
  }

  class FakeHTMLIFrameElement extends MiniElement {}
  class FakeSVGElement extends MiniElement {}

  class FakeDocument {
    nodeType = 9;
    documentElement: MiniElement;
    head: MiniElement;
    body: MiniElement;
    activeElement: MiniElement | null = null;
    listeners = new Map<string, Set<(e: unknown) => void>>();
    defaultView: unknown = null;
    constructor() {
      this.documentElement = new MiniElement('html', this);
      this.head = new MiniElement('head', this);
      this.body = new MiniElement('body', this);
      this.documentElement.appendChild(this.head);
      this.documentElement.appendChild(this.body);
    }
    createElement(tag: string) {
      return new MiniElement(tag, this);
    }
    createElementNS(_ns: string, tag: string) {
      return new MiniElement(tag, this);
    }
    createTextNode(text: string) {
      return new MiniText(text, this);
    }
    createComment(text: string) {
      const comment = new BaseNode(8, this);
      (comment as unknown as { data: string }).data = String(text);
      return comment;
    }
    createTreeWalker() {
      return {
        currentNode: null,
        nextNode: () => null,
      };
    }
    getElementById(id: string): MiniElement | null {
      const found = walkElements(this.body as unknown as MiniNode, (el) => el.getAttribute?.('id') === id);
      return (found[0] as unknown as MiniElement) ?? null;
    }
    addEventListener(type: string, fn: (e: unknown) => void) {
      const set = this.listeners.get(type) ?? new Set();
      set.add(fn);
      this.listeners.set(type, set);
    }
    removeEventListener(type: string, fn: (e: unknown) => void) {
      this.listeners.get(type)?.delete(fn);
    }
    dispatchEvent(event: MiniEvent) {
      for (const fn of this.listeners.get(event.type) ?? []) fn(event);
      return !event.defaultPrevented;
    }
  }

  class FakeResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  const doc = new FakeDocument();
  const rootContainer = doc.createElement('div');
  doc.body.appendChild(rootContainer);

  const FakeNodeFilter = {
    SHOW_ELEMENT: 1,
    FILTER_ACCEPT: 1,
    FILTER_REJECT: 2,
    FILTER_SKIP: 3,
  };

  const win = {
    document: doc,
    Event: MiniEvent,
    CustomEvent: MiniEvent,
    KeyboardEvent: MiniKeyboardEvent,
    NodeFilter: FakeNodeFilter,
    HTMLElement: MiniElement,
    HTMLIFrameElement: FakeHTMLIFrameElement,
    SVGElement: FakeSVGElement,
    Element: MiniElement,
    Node: BaseNode,
    ResizeObserver: FakeResizeObserver,
    matchMedia: () => ({
      matches: true,
      media: '(prefers-reduced-motion: reduce)',
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }),
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener() {},
    removeEventListener() {},
  };
  doc.defaultView = win;

  Object.assign(globalThis, {
    window: win,
    document: doc,
    HTMLElement: MiniElement,
    HTMLIFrameElement: FakeHTMLIFrameElement,
    SVGElement: FakeSVGElement,
    Element: MiniElement,
    Node: BaseNode,
    Event: MiniEvent,
    CustomEvent: MiniEvent,
    KeyboardEvent: MiniKeyboardEvent,
    NodeFilter: FakeNodeFilter,
    ResizeObserver: FakeResizeObserver,
    matchMedia: win.matchMedia,
    requestAnimationFrame: win.requestAnimationFrame,
    cancelAnimationFrame: win.cancelAnimationFrame,
    getComputedStyle: win.getComputedStyle,
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  return {
    rootContainer: rootContainer as unknown as MiniNode,
    cleanup() {
      for (const [k, v] of Object.entries(prevGlobals)) {
        if (v === undefined) delete (globalThis as Record<string, unknown>)[k];
        else (globalThis as Record<string, unknown>)[k] = v;
      }
    },
  };
}

describe('CommandPalette (ui-kit): diffuse shadow, search-first empty state, caps & desc removal', () => {
  let root: Root | null = null;
  let dom: ReturnType<typeof installDomHarness> | null = null;

  before(async () => {
    if (typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined') {
      const bunTestSpec = ['bun', 'test'].join(':');
      const bunTest = (await import(bunTestSpec)) as {
        mock?: { module?: (spec: string, factory: () => Record<string, unknown>) => void };
      };
      const makeLayoutEffectMock = () => ({
        useLayoutEffect: (effect: React.EffectCallback, deps?: React.DependencyList) =>
          typeof globalThis.document !== 'undefined'
            ? React.useLayoutEffect(effect, deps)
            : undefined,
      });
      try {
        const uiKitRequire = createRequire(path.join(UI_KIT_ROOT, 'package.json'));
        const dialogPkgPath = uiKitRequire.resolve('@radix-ui/react-dialog');
        const portalPkgPath = createRequire(dialogPkgPath).resolve('@radix-ui/react-portal');
        const uleJsPath = createRequire(portalPkgPath).resolve('@radix-ui/react-use-layout-effect');
        const uleMjsPath = uleJsPath.replace(/\.js$/, '.mjs');
        bunTest.mock?.module?.('@radix-ui/react-use-layout-effect', makeLayoutEffectMock);
        bunTest.mock?.module?.(uleJsPath, makeLayoutEffectMock);
        bunTest.mock?.module?.(uleMjsPath, makeLayoutEffectMock);
      } catch {
        bunTest.mock?.module?.('@radix-ui/react-use-layout-effect', makeLayoutEffectMock);
      }
    }
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    dom?.cleanup();
    dom = null;
  });

  test('1. CSS defines light & dark ambient diffuse shadow, crisp 1px border, zero raw overflow scrollbars, zero desc styles & zero domain imports', () => {
    const css = fs.readFileSync(PALETTE_CSS_PATH, 'utf-8');
    const tsx = fs.readFileSync(PALETTE_TSX_PATH, 'utf-8');

    assert.match(css, /--palette-shadow\s*:/, 'CommandPalette CSS must define multi-layer --palette-shadow');
    assert.match(
      css,
      /:global\(:root\[data-theme="dark"\]\)\s*\.palette\s*\{[\s\S]*?--palette-shadow\s*:/,
      'CommandPalette CSS must tune --palette-shadow for dark theme',
    );
    assert.match(css, /border:\s*1px solid var\(--border\);/, 'CommandPalette panel must keep a crisp 1px border');
    assert.doesNotMatch(css, /backdrop-filter/i, 'CommandPalette panel CSS must not introduce backdrop-filter blur');
    assert.doesNotMatch(css, /overflow(-x|-y)?\s*:\s*(auto|scroll)/i, 'CommandPalette CSS must keep zero raw overflow scrollbars');
    assert.doesNotMatch(css, /\.resultDescription\b/, 'CommandPalette CSS must remove .resultDescription');
    assert.doesNotMatch(tsx, /resultDescription/, 'CommandPalette TSX must not render resultDescription');
    assert.doesNotMatch(tsx, /domains\//, 'ui-kit CommandPalette must remain 100% domain-agnostic');
  });

  test('2. Empty query shows only curated emptyQueryItems & hint bar; non-empty query searches full catalog including keywords with caps and zero rendered desc', async () => {
    dom = installDomHarness();
    const curatedItems: CommandItem[] = Array.from({ length: 6 }, (_, i) => ({
      id: `nav-${i + 1}`,
      label: `Quick Page ${i + 1}`,
      description: `Hidden nav desc ${i + 1}`,
      group: 'Quick Navigation',
      tag: 'Page',
    }));
    const fullItems: CommandItem[] = [
      ...curatedItems,
      ...Array.from({ length: 12 }, (_, i) => ({
        id: `proj-${i + 1}`,
        label: `Project Alpha ${i + 1}`,
        description: `Verbose project description ${i + 1}`,
        group: 'Projects',
        tag: 'Project',
        keywords: ['alpha', '核心交付', `PRJ-${i + 1}`],
      })),
      ...Array.from({ length: 10 }, (_, i) => ({
        id: `client-${i + 1}`,
        label: `Client Alpha ${i + 1}`,
        description: `Verbose client description ${i + 1}`,
        group: 'Clients',
        tag: 'Client',
        keywords: ['alpha', '星云金融集团'],
      })),
      {
        id: 'act-settings',
        label: 'Open Settings',
        description: 'Should never render',
        group: 'Actions',
        shortcut: '⌘,',
        keywords: ['alpha', 'prefs'],
      },
    ];

    const selected: string[] = [];
    let closedCount = 0;

    root = createRoot(dom.rootContainer as unknown as Element);
    await act(async () => {
      root!.render(
        React.createElement(CommandPalette, {
          items: fullItems,
          emptyQueryItems: curatedItems,
          emptyQueryHint: 'Type to search across all catalog entries',
          maxResultsPerGroup: 4,
          maxResultsTotal: 7,
          onSelect: (item) => selected.push(item.id),
          onClose: () => {
            closedCount += 1;
          },
        }),
      );
      await flushMicrotasks();
    });

    const emptyOptions = findByAttr(dom.rootContainer, 'role', 'option');
    assert.equal(emptyOptions.length, 6, 'Empty query must render only the 6 curated items');
    const emptyText = collectText(dom.rootContainer);
    assert.equal(emptyText.includes('Project Alpha'), false, 'Empty query must not dump full catalog entities');
    assert.equal(emptyText.includes('Client Alpha'), false, 'Empty query must not dump clients');
    assert.equal(emptyText.includes('Hidden nav desc'), false, 'Result rows must never render description text');
    assert.ok(emptyText.includes('Type to search across all catalog entries'), 'Empty query must display subtle hint');
    assert.equal(findByAttr(dom.rootContainer, 'data-palette-hint').length, 1);

    const input = findByAttr(dom.rootContainer, 'role', 'combobox')[0]!;
    await act(async () => {
      input.value = 'alpha';
      triggerReactEvent(input, 'onChange', { target: { value: 'alpha' } });
      await flushMicrotasks();
    });

    assert.equal(findByAttr(dom.rootContainer, 'data-palette-hint').length, 0, 'Hint bar must hide while searching');
    const alphaOptions = findByAttr(dom.rootContainer, 'role', 'option');
    assert.equal(alphaOptions.length, 7, 'Non-empty search must enforce maxResultsTotal=7');
    const alphaGroups = findByAttr(dom.rootContainer, 'role', 'group');
    for (const grp of alphaGroups) {
      const grpOptions = findByAttr(grp, 'role', 'option');
      assert.ok(grpOptions.length <= 4, `Each group must enforce maxResultsPerGroup=4, got ${grpOptions.length}`);
    }
    const alphaText = collectText(dom.rootContainer);
    assert.equal(alphaText.includes('Verbose project description'), false, 'Search rows must never render project description');
    assert.equal(alphaText.includes('Verbose client description'), false, 'Search rows must never render client description');

    await act(async () => {
      input.value = '金融';
      triggerReactEvent(input, 'onChange', { target: { value: '金融' } });
      await flushMicrotasks();
    });
    const cjkKeywordOptions = findByAttr(dom.rootContainer, 'role', 'option');
    assert.equal(cjkKeywordOptions.length, 4, 'CJK substring in keywords must match clients and respect per-group cap');
    assert.ok(collectText(cjkKeywordOptions[0]!).includes('Client Alpha 1'));
    assert.ok(collectText(cjkKeywordOptions[0]!).includes('Client'), 'Right-hand restrained tag should render');

    await act(async () => {
      input.value = 'prefs';
      triggerReactEvent(input, 'onChange', { target: { value: 'prefs' } });
      await flushMicrotasks();
    });
    const shortcutOptions = findByAttr(dom.rootContainer, 'role', 'option');
    assert.equal(shortcutOptions.length, 1);
    const shortcutRowText = collectText(shortcutOptions[0]!);
    assert.ok(shortcutRowText.includes('Open Settings'));
    assert.ok(shortcutRowText.includes('⌘,'));
    assert.equal(shortcutRowText.includes('Should never render'), false);

    await act(async () => {
      triggerReactEvent(input, 'onKeyDown', { key: 'Escape' });
      await flushMicrotasks();
    });
    assert.equal(closedCount, 0, 'First Escape with non-empty query clears query before closing');
    assert.equal(findByAttr(dom.rootContainer, 'role', 'option').length, 6, 'Clearing query returns to curated items');

    await act(async () => {
      triggerReactEvent(input, 'onKeyDown', { key: 'Escape' });
      await flushMicrotasks();
    });
    assert.equal(closedCount, 1, 'Second Escape on empty query closes the palette');

    await act(async () => {
      triggerReactEvent(input, 'onKeyDown', { key: 'Enter' });
      await flushMicrotasks();
    });
    assert.deepEqual(selected, ['nav-1']);
  });

  test('3. Empty curated list shows clean idle hint instead of No results for empty query', async () => {
    dom = installDomHarness();
    root = createRoot(dom.rootContainer as unknown as Element);
    await act(async () => {
      root!.render(
        React.createElement(CommandPalette, {
          items: [{ id: 'x', label: 'Hidden Entity', group: 'Entities' }],
          emptyQueryItems: [],
          emptyQueryHint: 'Start typing to search',
        }),
      );
      await flushMicrotasks();
    });

    const text = collectText(dom.rootContainer);
    assert.equal(text.includes('No results'), false, 'Empty query must not display No results');
    assert.ok(text.includes('Start typing to search'), 'Idle hint must render when emptyQueryItems is empty');
  });

  test('4. Lighter --palette-shadow in Light & Dark themes and flush DialogContent corner-shadow non-clipping contract', () => {
    const paletteCss = fs.readFileSync(PALETTE_CSS_PATH, 'utf-8');
    const foundationCss = fs.readFileSync(
      path.resolve(path.dirname(PALETTE_CSS_PATH), '../foundation.css'),
      'utf-8',
    );
    const dialogCss = fs.readFileSync(DIALOG_CSS_PATH, 'utf-8');
    const dialogTsx = fs.readFileSync(DIALOG_TSX_PATH, 'utf-8');

    assert.ok(
      paletteCss.includes('var(--shadow-palette'),
      'CommandPalette must reference semantic --shadow-palette token from foundation.css',
    );
    assert.doesNotMatch(
      paletteCss,
      /oklch\(/i,
      'CommandPalette module CSS must not contain hardcoded raw oklch() shadow literals',
    );

    const lightRoot = foundationCss.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
    const darkRoot =
      foundationCss.match(/:root\[data-theme="dark"\]\s*\{([\s\S]*?)\n\}/)?.[1] ?? '';
    const lightShadow = lightRoot.match(/--shadow-palette:([\s\S]*?);/)?.[1] ?? '';
    const darkShadow = darkRoot.match(/--shadow-palette:([\s\S]*?);/)?.[1] ?? '';

    const extractDarkAlphas = (block: string) =>
      [...block.matchAll(/oklch\(0%\s+0\s+0\s*\/\s*([0-9.]+)\)/g)].map((m) => Number(m[1]));

    const lightAlphas = extractDarkAlphas(lightShadow);
    const darkAlphas = extractDarkAlphas(darkShadow);

    assert.ok(lightAlphas.length >= 3, 'Light --shadow-palette must remain multi-layered');
    assert.ok(
      Math.max(...lightAlphas) <= 0.08,
      `Light --shadow-palette should stay soft/airy (max alpha <= 0.08, got ${Math.max(...lightAlphas)})`,
    );
    assert.ok(darkAlphas.length >= 3, 'Dark --shadow-palette must remain multi-layered');
    assert.ok(
      Math.max(...darkAlphas) <= 0.3,
      `Dark --shadow-palette should stay refined/lighter (max alpha <= 0.30, got ${Math.max(...darkAlphas)})`,
    );

    const flushBodyRule =
      dialogCss.match(/\.content\[data-flush="true"\]\s+\.body\s*\{([^}]*)\}/)?.[1] ?? '';
    assert.match(
      flushBodyRule,
      /overflow:\s*visible;/,
      'Flush DialogContent .body must use overflow: visible so child rounded shadows are not corner-clipped',
    );
    assert.doesNotMatch(
      flushBodyRule,
      /overflow:\s*hidden;/,
      'Flush DialogContent .body must not clip corner shadows with overflow: hidden',
    );
    assert.match(
      flushBodyRule,
      /border-radius:\s*inherit;/,
      'Flush DialogContent .body must inherit border-radius for clean corner alignment',
    );

    const flushHeaderBodyRule =
      dialogCss.match(/\.content\[data-flush="true"\]\s+\.header\s*\+\s*\.body\s*\{([^}]*)\}/)?.[1] ??
      '';
    assert.match(
      flushHeaderBodyRule,
      /overflow:\s*hidden;/,
      'Flush DialogContent .body preceded by .header must re-apply overflow: hidden to protect header chrome',
    );
    const flushFooterBodyRule =
      dialogCss.match(/\.content\[data-flush="true"\]\s+\.body:has\(\+\s*\.footer\)\s*\{([^}]*)\}/)?.[1] ??
      '';
    assert.match(
      flushFooterBodyRule,
      /overflow:\s*hidden;/,
      'Flush DialogContent .body followed by .footer must re-apply overflow: hidden to protect footer chrome',
    );

    const flushPaletteRule =
      dialogCss.match(
        /\.content\[data-flush="true"\]:has\(\[data-command-palette\]\):not\(:has\(\.header\)\):not\(:has\(\.footer\)\)\s*\{([^}]*)\}/,
      )?.[1] ?? '';
    assert.match(flushPaletteRule, /overflow:\s*visible;/);
    assert.match(flushPaletteRule, /border:\s*0;/);
    assert.match(flushPaletteRule, /background:\s*transparent;/);
    assert.match(flushPaletteRule, /box-shadow:\s*none;/);
    assert.match(flushPaletteRule, /border-radius:\s*var\(--radius-panel\);/);

    assert.match(
      dialogTsx,
      /data-flush=\{flush \? "true" : undefined\}/,
      'DialogContent must emit data-flush="true" when flush is enabled',
    );
  });

  test('5. Flush hideHeader DialogContent wraps CommandPalette with data-flush="true" and data-command-palette="" intact', async () => {
    dom = installDomHarness();
    const { Dialog, DialogContent } = await import('../src/arc/dialog/dialog.tsx');
    const docBody = (globalThis.document as unknown as { body: MiniNode }).body;

    root = createRoot(dom.rootContainer as unknown as Element);
    await act(async () => {
      root!.render(
        React.createElement(
          Dialog,
          { open: true, modal: false },
          React.createElement(DialogContent, {
            title: 'Quick Command Palette',
            description: 'Search pages and actions',
            flush: true,
            hideHeader: true,
            children: React.createElement(CommandPalette, {
              items: [{ id: 'cmd-1', label: 'Open Dashboard', group: 'Navigation' }],
            }),
          }),
        ),
      );
      await flushMicrotasks();
    });

    const flushNodes = findByAttr(docBody, 'data-flush', 'true');
    assert.equal(flushNodes.length, 1, 'Flush DialogContent should mount with data-flush="true"');
    const paletteNodes = findByAttr(flushNodes[0]!, 'data-command-palette');
    assert.equal(
      paletteNodes.length,
      1,
      'CommandPalette root with data-command-palette must render inside flush DialogContent',
    );
    assert.ok(collectText(flushNodes[0]!).includes('Open Dashboard'));
  });
});
