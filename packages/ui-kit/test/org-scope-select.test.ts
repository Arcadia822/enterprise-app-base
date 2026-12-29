import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React, { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type { OrgScopeSelectProps, OrgTreeNode } from '../src/arc/org-tree-picker/index.ts';

let RootOrgScopeSelect: typeof import('../src/index.ts').OrgScopeSelect;
let RootOrgTreePicker: typeof import('../src/index.ts').OrgTreePicker;
let rootResolveOrgScopeDisplayLabel: typeof import('../src/index.ts').resolveOrgScopeDisplayLabel;
let OrgScopeSelect: typeof import('../src/arc/org-tree-picker/index.ts').OrgScopeSelect;
let OrgTreePicker: typeof import('../src/arc/org-tree-picker/index.ts').OrgTreePicker;
let buildOrgTreeHierarchy: typeof import('../src/arc/org-tree-picker/index.ts').buildOrgTreeHierarchy;
let resolveOrgScopeDisplayLabel: typeof import('../src/arc/org-tree-picker/index.ts').resolveOrgScopeDisplayLabel;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_KIT_ROOT = path.resolve(__dirname, '..');
const SCOPE_TSX_PATH = path.join(UI_KIT_ROOT, 'src/arc/org-tree-picker/org-scope-select.tsx');
const SCOPE_CSS_PATH = path.join(
  UI_KIT_ROOT,
  'src/arc/org-tree-picker/org-scope-select.module.css',
);
const PICKER_CSS_PATH = path.join(
  UI_KIT_ROOT,
  'src/arc/org-tree-picker/org-tree-picker.module.css',
);

const SAMPLE_ORG_NODES: readonly OrgTreeNode[] = [
  { id: 'l1-hq', label: '集团总部' },
  { id: 'l2-delivery', label: '交付中心', parentId: 'l1-hq' },
  { id: 'l3-north', label: '华北区', parentId: 'l2-delivery' },
  {
    id: 'l3-south',
    label: '华南区',
    fullLabel: '集团总部 / 交付中心 / 华南交付大区',
    parentId: 'l2-delivery',
  },
  { id: 'l2-platform', label: '平台研发中心', parentId: 'l1-hq' },
  { id: 'l3-core', label: '核心架构组', parentId: 'l2-platform' },
  { id: 'l1-sales', label: '销售事业部' },
  { id: 'l2-enterprise', label: '政企客户部', parentId: 'l1-sales' },
];

interface MiniNode {
  nodeType: number;
  tagName?: string;
  children?: MiniNode[];
  parentNode: MiniNode | null;
  textContent: string;
  data?: string;
  value?: string;
  disabled?: boolean;
  attributes?: Map<string, string>;
  getAttribute?: (name: string) => string | null;
  hasAttribute?: (name: string) => boolean;
  focus?: (opts?: { preventScroll?: boolean }) => void;
}

function walkElements(root: MiniNode, predicate: (el: MiniNode) => boolean): MiniNode[] {
  if (root.nodeType !== 1) return [];
  const matches: MiniNode[] = predicate(root) ? [root] : [];
  for (const child of root.children ?? []) {
    matches.push(...walkElements(child, predicate));
  }
  return matches;
}

function findByTestId(root: MiniNode, testId: string): MiniNode | null {
  return walkElements(root, (el) => el.getAttribute?.('data-testid') === testId)[0] ?? null;
}

function collectText(node: MiniNode): string {
  if (node.nodeType === 3) return node.data ?? node.textContent ?? '';
  if (!node.children || node.children.length === 0) return node.textContent ?? '';
  return node.children.map(collectText).join('');
}

function triggerReactHandler(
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
      nativeEvent: {},
      ...eventInit,
    });
  }
}

async function flushMicrotasks(rounds = 5): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function installPopoverDomHarness() {
  const g = globalThis as Record<string, unknown>;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const setGlobal = (key: string, value: unknown) => {
    if (!saved.has(key)) {
      saved.set(key, Object.getOwnPropertyDescriptor(g, key));
    }
    Object.defineProperty(g, key, { configurable: true, writable: true, value });
  };

  class MiniEvent {
    type: string;
    bubbles: boolean;
    cancelable: boolean;
    defaultPrevented = false;
    propagationStopped = false;
    target: unknown = null;
    currentTarget: unknown = null;
    constructor(type: string, init: { bubbles?: boolean; cancelable?: boolean } = {}) {
      this.type = type;
      this.bubbles = Boolean(init.bubbles);
      this.cancelable = Boolean(init.cancelable);
    }
    preventDefault() {
      this.defaultPrevented = true;
    }
    stopPropagation() {
      this.propagationStopped = true;
    }
    stopImmediatePropagation() {
      this.propagationStopped = true;
    }
  }

  class MiniKeyboardEvent extends MiniEvent {
    key: string;
    code: string;
    constructor(
      type: string,
      init: { key?: string; code?: string; bubbles?: boolean; cancelable?: boolean } = {},
    ) {
      super(type, init);
      this.key = init.key ?? '';
      this.code = init.code ?? init.key ?? '';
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
    get parentElement(): MiniElement | null {
      return this.parentNode instanceof MiniElement ? this.parentNode : null;
    }
    get childNodes(): BaseNode[] {
      return this.children;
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
      return idx >= 0 ? (this.parentNode.children[idx + 1] ?? null) : null;
    }
    get previousSibling(): BaseNode | null {
      if (!this.parentNode) return null;
      const idx = this.parentNode.children.indexOf(this);
      return idx > 0 ? (this.parentNode.children[idx - 1] ?? null) : null;
    }
    contains(other: unknown): boolean {
      let cur = other as BaseNode | null;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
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

  class MiniComment extends BaseNode {
    data: string;
    constructor(text: string, doc: FakeDocument) {
      super(8, doc);
      this.data = String(text);
    }
  }

  class MiniElement extends BaseNode {
    tagName: string;
    attributes = new Map<string, string>();
    listeners = new Map<string, Set<(e: unknown) => void>>();
    value = '';
    disabled = false;
    tabIndex = 0;
    clientWidth = 320;
    clientHeight = 280;
    scrollWidth = 320;
    scrollHeight = 280;
    scrollTop = 0;
    scrollLeft = 0;
    offsetWidth = 320;
    offsetHeight = 32;
    style: Record<string, unknown> & {
      setProperty(name: string, value: string): void;
      removeProperty(name: string): void;
      getPropertyValue(name: string): string;
    };

    constructor(tagName: string, doc: FakeDocument) {
      super(1, doc);
      this.tagName = tagName.toUpperCase();
      this.style = {
        setProperty(name: string, value: string) {
          (this as Record<string, unknown>)[name] = value;
        },
        removeProperty(name: string) {
          delete (this as Record<string, unknown>)[name];
        },
        getPropertyValue(name: string) {
          return String((this as Record<string, unknown>)[name] ?? '');
        },
      };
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
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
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
    get nodeName(): string {
      return this.tagName;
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
      if (name === 'disabled') this.disabled = true;
    }
    getAttribute(name: string): string | null {
      return this.attributes.has(name) ? this.attributes.get(name)! : null;
    }
    hasAttribute(name: string): boolean {
      return this.attributes.has(name);
    }
    removeAttribute(name: string) {
      this.attributes.delete(name);
      if (name === 'disabled') this.disabled = false;
    }
    matches(selector: string): boolean {
      const s = selector.trim();
      if (s === 'button') return this.tagName === 'BUTTON';
      if (s === 'input') return this.tagName === 'INPUT';
      const attrMatch = /^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/.exec(s);
      if (attrMatch) {
        const [, attr, expected] = attrMatch;
        if (expected === undefined) return this.hasAttribute(attr!);
        return this.getAttribute(attr!) === expected;
      }
      return false;
    }
    closest(selector: string): MiniElement | null {
      let cur: BaseNode | null = this;
      while (cur) {
        if (cur instanceof MiniElement && cur.matches(selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelector(selector: string): MiniElement | null {
      return this.querySelectorAll(selector)[0] ?? null;
    }
    querySelectorAll(selector: string): MiniElement[] {
      const out: MiniElement[] = [];
      const visit = (node: BaseNode) => {
        for (const child of node.children) {
          if (child instanceof MiniElement) {
            if (child.matches(selector)) out.push(child);
            visit(child);
          }
        }
      };
      visit(this);
      return out;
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
      event.target = this;
      let cur: BaseNode | null = this;
      while (cur) {
        if (cur instanceof MiniElement) {
          event.currentTarget = cur;
          for (const fn of Array.from(cur.listeners.get(event.type) ?? [])) {
            fn(event);
          }
        }
        if (!event.bubbles || event.propagationStopped) break;
        cur = cur.parentNode;
      }
      if (event.bubbles && !event.propagationStopped && this.ownerDocument) {
        this.ownerDocument.dispatchEvent(event);
      }
      return !event.defaultPrevented;
    }
    focus() {
      if (this.ownerDocument) this.ownerDocument.activeElement = this;
    }
    blur() {
      if (this.ownerDocument && this.ownerDocument.activeElement === this) {
        this.ownerDocument.activeElement = this.ownerDocument.body;
      }
    }
    scrollIntoView() {}
    getBoundingClientRect() {
      return { top: 40, left: 20, right: 220, bottom: 72, width: 200, height: 32, x: 20, y: 40 };
    }
    getClientRects() {
      return [this.getBoundingClientRect()];
    }
  }

  class FakeHTMLElement extends MiniElement {}
  class FakeHTMLButtonElement extends FakeHTMLElement {}
  class FakeHTMLInputElement extends FakeHTMLElement {}
  class FakeHTMLIFrameElement extends FakeHTMLElement {}
  class FakeSVGElement extends MiniElement {}

  class FakeDocument {
    nodeType = 9;
    documentElement: FakeHTMLElement;
    head: FakeHTMLElement;
    body: FakeHTMLElement;
    activeElement: MiniElement | null = null;
    listeners = new Map<string, Set<(e: unknown) => void>>();
    defaultView: unknown = null;
    constructor() {
      this.documentElement = new FakeHTMLElement('html', this);
      this.head = new FakeHTMLElement('head', this);
      this.body = new FakeHTMLElement('body', this);
      this.documentElement.appendChild(this.head);
      this.documentElement.appendChild(this.body);
      this.activeElement = this.body;
    }
    createElement(tag: string) {
      const lower = tag.toLowerCase();
      if (lower === 'button') return new FakeHTMLButtonElement(tag, this);
      if (lower === 'input') return new FakeHTMLInputElement(tag, this);
      return new FakeHTMLElement(tag, this);
    }
    createElementNS(_ns: string, tag: string) {
      return new FakeSVGElement(tag, this);
    }
    createTextNode(text: string) {
      return new MiniText(text, this);
    }
    createComment(text: string) {
      return new MiniComment(text, this);
    }
    createTreeWalker(
      root: BaseNode,
      _whatToShow?: number,
      filter?: { acceptNode?: (node: BaseNode) => number },
    ) {
      const items: BaseNode[] = [];
      const collect = (n: BaseNode) => {
        for (const c of n.children) {
          if (c.nodeType === 1) {
            const verdict = filter?.acceptNode ? filter.acceptNode(c) : 1;
            if (verdict === 1) items.push(c);
          }
          collect(c);
        }
      };
      collect(root);
      let idx = -1;
      return {
        currentNode: root,
        nextNode() {
          idx += 1;
          if (idx < items.length) {
            this.currentNode = items[idx]!;
            return this.currentNode;
          }
          return null;
        },
      };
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
      event.currentTarget = this;
      for (const fn of Array.from(this.listeners.get(event.type) ?? [])) {
        fn(event);
      }
      return !event.defaultPrevented;
    }
    contains(other: unknown) {
      return this.documentElement.contains(other);
    }
    querySelector(selector: string) {
      return this.documentElement.querySelector(selector);
    }
    querySelectorAll(selector: string) {
      return this.documentElement.querySelectorAll(selector);
    }
  }

  class FakeResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  class FakeMutationObserver {
    observe() {}
    disconnect() {}
  }

  const doc = new FakeDocument();
  const rootContainer = doc.createElement('div');
  doc.body.appendChild(rootContainer);

  const fakeWindow = {
    document: doc,
    innerWidth: 1280,
    innerHeight: 800,
    scrollX: 0,
    scrollY: 0,
    devicePixelRatio: 1,
    Node: BaseNode,
    Element: MiniElement,
    HTMLElement: FakeHTMLElement,
    HTMLButtonElement: FakeHTMLButtonElement,
    HTMLInputElement: FakeHTMLInputElement,
    HTMLIFrameElement: FakeHTMLIFrameElement,
    SVGElement: FakeSVGElement,
    Event: MiniEvent,
    CustomEvent: MiniEvent,
    KeyboardEvent: MiniKeyboardEvent,
    MouseEvent: MiniEvent,
    PointerEvent: MiniEvent,
    FocusEvent: MiniEvent,
    ResizeObserver: FakeResizeObserver,
    MutationObserver: FakeMutationObserver,
    matchMedia: (query: string) => ({
      matches: false,
      media: query,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }),
    getComputedStyle: () => ({
      display: 'block',
      visibility: 'visible',
      position: 'static',
      overflow: 'visible',
      overflowX: 'visible',
      overflowY: 'visible',
      transform: 'none',
      filter: 'none',
      perspective: 'none',
      contain: 'none',
      willChange: 'auto',
      animationName: 'none',
      paddingTop: '0px',
      paddingLeft: '0px',
      paddingRight: '0px',
      paddingBottom: '0px',
      borderTopWidth: '0px',
      borderLeftWidth: '0px',
      borderRightWidth: '0px',
      borderBottomWidth: '0px',
      getPropertyValue: () => '',
    }),
    requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    setTimeout,
    clearTimeout,
    addEventListener() {},
    removeEventListener() {},
  };
  doc.defaultView = fakeWindow;

  const fakeNodeFilter = {
    SHOW_ALL: 0xffffffff,
    SHOW_ELEMENT: 1,
    FILTER_ACCEPT: 1,
    FILTER_REJECT: 2,
    FILTER_SKIP: 3,
  };

  setGlobal('window', fakeWindow);
  setGlobal('document', doc);
  setGlobal('Node', BaseNode);
  setGlobal('NodeFilter', fakeNodeFilter);
  setGlobal('Element', MiniElement);
  setGlobal('HTMLElement', FakeHTMLElement);
  setGlobal('HTMLButtonElement', FakeHTMLButtonElement);
  setGlobal('HTMLInputElement', FakeHTMLInputElement);
  setGlobal('HTMLIFrameElement', FakeHTMLIFrameElement);
  setGlobal('SVGElement', FakeSVGElement);
  setGlobal('Event', MiniEvent);
  setGlobal('CustomEvent', MiniEvent);
  setGlobal('KeyboardEvent', MiniKeyboardEvent);
  setGlobal('MouseEvent', MiniEvent);
  setGlobal('PointerEvent', MiniEvent);
  setGlobal('FocusEvent', MiniEvent);
  setGlobal('ResizeObserver', FakeResizeObserver);
  setGlobal('MutationObserver', FakeMutationObserver);
  setGlobal('getComputedStyle', fakeWindow.getComputedStyle);
  setGlobal('requestAnimationFrame', fakeWindow.requestAnimationFrame);
  setGlobal('cancelAnimationFrame', fakeWindow.cancelAnimationFrame);
  setGlobal('matchMedia', fakeWindow.matchMedia);
  setGlobal('IS_REACT_ACT_ENVIRONMENT', true);

  return {
    doc,
    body: doc.body as unknown as MiniNode,
    rootContainer: rootContainer as unknown as MiniNode,
    KeyboardEventCtor: MiniKeyboardEvent,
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
      await flushMicrotasks(2);
    });
    activeRoot = null;
  }
  activeCleanup?.();
  activeCleanup = null;
});

describe('OrgScopeSelect primitive (@local-bi/ui-kit/arc/org-tree-picker)', () => {
  before(async () => {
    // @radix-ui/react-use-layout-effect binds React.useLayoutEffect vs noop once at module load
    // based on `Boolean(globalThis.document)`. If an earlier test file in the same Bun process
    // imported a Radix primitive while `document` was undefined, patch the cached binding so
    // Radix Portal mounts deterministically regardless of test execution order.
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
        const popoverPkgPath = uiKitRequire.resolve('@radix-ui/react-popover');
        const portalPkgPath = createRequire(popoverPkgPath).resolve('@radix-ui/react-portal');
        const uleJsPath = createRequire(portalPkgPath).resolve('@radix-ui/react-use-layout-effect');
        const uleMjsPath = uleJsPath.replace(/\.js$/, '.mjs');
        bunTest.mock?.module?.('@radix-ui/react-use-layout-effect', makeLayoutEffectMock);
        bunTest.mock?.module?.(uleJsPath, makeLayoutEffectMock);
        bunTest.mock?.module?.(uleMjsPath, makeLayoutEffectMock);
      } catch {
        bunTest.mock?.module?.('@radix-ui/react-use-layout-effect', makeLayoutEffectMock);
      }
    }
    const bootstrapDom = installPopoverDomHarness();
    try {
      const rootMod = await import('../src/index.ts');
      const subpathMod = await import('../src/arc/org-tree-picker/index.ts');
      RootOrgScopeSelect = rootMod.OrgScopeSelect;
      RootOrgTreePicker = rootMod.OrgTreePicker;
      rootResolveOrgScopeDisplayLabel = rootMod.resolveOrgScopeDisplayLabel;
      OrgScopeSelect = subpathMod.OrgScopeSelect;
      OrgTreePicker = subpathMod.OrgTreePicker;
      buildOrgTreeHierarchy = subpathMod.buildOrgTreeHierarchy;
      resolveOrgScopeDisplayLabel = subpathMod.resolveOrgScopeDisplayLabel;
    } finally {
      bootstrapDom.cleanup();
    }
  });

  test('1. Exports OrgScopeSelect, resolveOrgScopeDisplayLabel, and OrgTreePicker identically from root and subpath', () => {
    assert.equal(RootOrgScopeSelect, OrgScopeSelect);
    assert.equal(RootOrgTreePicker, OrgTreePicker);
    assert.equal(rootResolveOrgScopeDisplayLabel, resolveOrgScopeDisplayLabel);

    const pkgJson = JSON.parse(fs.readFileSync(path.join(UI_KIT_ROOT, 'package.json'), 'utf8')) as {
      exports: Record<string, string>;
    };
    assert.equal(pkgJson.exports['.'], './src/index.ts');
    assert.equal(pkgJson.exports['./arc/org-tree-picker'], './src/arc/org-tree-picker/index.ts');
  });

  test('2. Resolves trigger display label, fullLabel, breadcrumb path, and title attribute', () => {
    const hierarchy = buildOrgTreeHierarchy(SAMPLE_ORG_NODES);

    assert.deepEqual(
      resolveOrgScopeDisplayLabel({
        hierarchy,
        value: 'all',
        allowAll: true,
        allValue: 'all',
        allLabel: '全部组织',
      }),
      { label: '全部组织', isPlaceholder: false },
    );

    assert.deepEqual(
      resolveOrgScopeDisplayLabel({
        hierarchy,
        value: 'l1-hq',
        allowAll: true,
        allValue: 'all',
        allLabel: '全部组织',
      }),
      { label: '集团总部', isPlaceholder: false },
    );

    assert.deepEqual(
      resolveOrgScopeDisplayLabel({
        hierarchy,
        value: 'l2-delivery',
        allowAll: true,
        allValue: 'all',
        allLabel: '全部组织',
      }),
      { label: '集团总部 / 交付中心', isPlaceholder: false },
    );

    assert.deepEqual(
      resolveOrgScopeDisplayLabel({
        hierarchy,
        value: 'l3-north',
        allowAll: true,
        allValue: 'all',
        allLabel: '全部组织',
      }),
      { label: '集团总部 / 交付中心 / 华北区', isPlaceholder: false },
    );

    assert.deepEqual(
      resolveOrgScopeDisplayLabel({
        hierarchy,
        value: 'l3-south',
        allowAll: true,
        allValue: 'all',
        allLabel: '全部组织',
      }),
      { label: '集团总部 / 交付中心 / 华南交付大区', isPlaceholder: false },
    );

    assert.deepEqual(
      resolveOrgScopeDisplayLabel({
        hierarchy,
        value: 'all',
        allowAll: false,
        allValue: 'all',
        allLabel: '全部组织',
        placeholder: '请选择组织',
      }),
      { label: '请选择组织', isPlaceholder: true },
    );

    const htmlBreadcrumb = renderToStaticMarkup(
      React.createElement(OrgScopeSelect, {
        nodes: SAMPLE_ORG_NODES,
        value: 'l3-north',
        onValueChange: () => {},
        allLabel: '全部组织',
      }),
    );
    assert.ok(htmlBreadcrumb.includes('data-testid="org-scope-select-trigger"'));
    assert.ok(htmlBreadcrumb.includes('title="集团总部 / 交付中心 / 华北区"'));
    assert.ok(htmlBreadcrumb.includes('>集团总部 / 交付中心 / 华北区<'));
    assert.ok(htmlBreadcrumb.includes('aria-haspopup="dialog"'));
    assert.ok(htmlBreadcrumb.includes('aria-expanded="false"'));

    const htmlFullLabel = renderToStaticMarkup(
      React.createElement(OrgScopeSelect, {
        nodes: SAMPLE_ORG_NODES,
        value: 'l3-south',
        onValueChange: () => {},
      }),
    );
    assert.ok(htmlFullLabel.includes('title="集团总部 / 交付中心 / 华南交付大区"'));
    assert.ok(htmlFullLabel.includes('>集团总部 / 交付中心 / 华南交付大区<'));
  });

  test('3. Renders root allLabel option when allowAll=true and completely hides it when allowAll=false', async () => {
    const dom = installPopoverDomHarness();
    activeCleanup = dom.cleanup;
    activeRoot = createRoot(dom.rootContainer as unknown as Element);

    const changes: string[] = [];

    await act(async () => {
      activeRoot!.render(
        React.createElement(OrgScopeSelect, {
          nodes: SAMPLE_ORG_NODES,
          value: 'all',
          onValueChange: (next) => changes.push(next),
          allowAll: true,
          allLabel: '全部组织',
          defaultOpen: true,
        }),
      );
      await flushMicrotasks();
    });

    const allOption = findByTestId(dom.body, 'org-scope-select-all-option');
    assert.ok(allOption, 'Expected root all-option to render when allowAll=true');
    assert.equal(allOption.getAttribute?.('role'), 'option');
    assert.equal(allOption.getAttribute?.('aria-selected'), 'true');
    assert.ok(collectText(allOption).includes('全部组织'));

    // Click allOption -> invokes onValueChange("all") and closes popover
    await act(async () => {
      triggerReactHandler(allOption, 'onClick');
      await flushMicrotasks();
    });
    assert.deepEqual(changes, ['all']);
    assert.equal(findByTestId(dom.body, 'org-scope-select-popover'), null);

    // Re-render with allowAll=false (RLS-restricted scope) and open popover
    await act(async () => {
      activeRoot!.render(
        React.createElement(OrgScopeSelect, {
          nodes: SAMPLE_ORG_NODES,
          value: 'l1-hq',
          onValueChange: (next) => changes.push(next),
          allowAll: false,
          allLabel: '全部组织',
          open: true,
        }),
      );
      await flushMicrotasks();
    });

    assert.ok(findByTestId(dom.body, 'org-scope-select-popover'), 'Popover should be open');
    assert.equal(
      findByTestId(dom.body, 'org-scope-select-all-option'),
      null,
      'Root all-option must be completely hidden when allowAll=false',
    );
  });

  test('4. Expands L1 -> L2 -> L3 via chevrons, selects nodes, invokes onValueChange, and auto-closes popover', async () => {
    const dom = installPopoverDomHarness();
    activeCleanup = dom.cleanup;
    activeRoot = createRoot(dom.rootContainer as unknown as Element);

    const changes: string[] = [];

    function Harness() {
      const [val, setVal] = useState('all');
      return React.createElement(OrgScopeSelect, {
        nodes: SAMPLE_ORG_NODES,
        value: val,
        onValueChange: (next) => {
          changes.push(next);
          setVal(next);
        },
        allLabel: '全部组织',
      });
    }

    await act(async () => {
      activeRoot!.render(React.createElement(Harness));
      await flushMicrotasks();
    });

    const trigger = findByTestId(dom.body, 'org-scope-select-trigger');
    assert.ok(trigger);
    assert.equal(trigger.getAttribute?.('aria-expanded'), 'false');
    assert.equal(findByTestId(dom.body, 'org-scope-select-popover'), null);

    // Open popover by clicking trigger
    await act(async () => {
      triggerReactHandler(trigger, 'onClick');
      await flushMicrotasks();
    });

    assert.equal(trigger.getAttribute?.('aria-expanded'), 'true');
    assert.ok(findByTestId(dom.body, 'org-scope-select-popover'));

    // L1 nodes are visible and collapsed by default when value === 'all'
    assert.ok(findByTestId(dom.body, 'org-scope-select-option-l1-hq'));
    assert.ok(findByTestId(dom.body, 'org-scope-select-option-l1-sales'));
    assert.equal(findByTestId(dom.body, 'org-scope-select-option-l2-delivery'), null);
    assert.equal(findByTestId(dom.body, 'org-scope-select-option-l3-north'), null);

    // Expand L1 -> L2 becomes visible, L3 stays collapsed
    const l1Toggle = findByTestId(dom.body, 'org-scope-select-toggle-l1-hq');
    assert.ok(l1Toggle);
    assert.equal(l1Toggle.getAttribute?.('aria-expanded'), 'false');
    await act(async () => {
      triggerReactHandler(l1Toggle, 'onClick');
      await flushMicrotasks();
    });
    assert.equal(l1Toggle.getAttribute?.('aria-expanded'), 'true');
    assert.ok(findByTestId(dom.body, 'org-scope-select-option-l2-delivery'));
    assert.ok(findByTestId(dom.body, 'org-scope-select-option-l2-platform'));
    assert.equal(findByTestId(dom.body, 'org-scope-select-option-l3-north'), null);

    // Expand L2 -> L3 becomes visible
    const l2Toggle = findByTestId(dom.body, 'org-scope-select-toggle-l2-delivery');
    assert.ok(l2Toggle);
    await act(async () => {
      triggerReactHandler(l2Toggle, 'onClick');
      await flushMicrotasks();
    });
    const l3North = findByTestId(dom.body, 'org-scope-select-option-l3-north');
    assert.ok(l3North, 'Expected L3 node to appear after expanding L2');

    // Select L3 -> invokes onValueChange('l3-north'), closes popover, updates trigger breadcrumb
    await act(async () => {
      triggerReactHandler(l3North, 'onClick');
      await flushMicrotasks();
    });

    assert.deepEqual(changes, ['l3-north']);
    assert.equal(trigger.getAttribute?.('aria-expanded'), 'false');
    assert.equal(findByTestId(dom.body, 'org-scope-select-popover'), null);
    assert.equal(trigger.getAttribute?.('title'), '集团总部 / 交付中心 / 华北区');
    assert.ok(collectText(trigger).includes('集团总部 / 交付中心 / 华北区'));

    // Reopen and click already-selected L3 node -> still emits 'l3-north' (never deselects to empty) and closes
    await act(async () => {
      triggerReactHandler(trigger, 'onClick');
      await flushMicrotasks();
    });
    const l3NorthAgain = findByTestId(dom.body, 'org-scope-select-option-l3-north');
    assert.ok(l3NorthAgain, 'Reopening with L3 selected must auto-expand its ancestor chain');
    await act(async () => {
      triggerReactHandler(l3NorthAgain, 'onClick');
      await flushMicrotasks();
    });
    assert.deepEqual(changes, ['l3-north', 'l3-north']);
    assert.equal(findByTestId(dom.body, 'org-scope-select-popover'), null);
  });

  test('5. Auto-expands ancestor chain for L2/L3 initial value while keeping sibling L1/L2 branches collapsed', async () => {
    const dom = installPopoverDomHarness();
    activeCleanup = dom.cleanup;
    activeRoot = createRoot(dom.rootContainer as unknown as Element);

    // Case A: Initialized with L3 value
    await act(async () => {
      activeRoot!.render(
        React.createElement(OrgScopeSelect, {
          nodes: SAMPLE_ORG_NODES,
          value: 'l3-north',
          onValueChange: () => {},
          defaultOpen: true,
        }),
      );
      await flushMicrotasks();
    });

    // Ancestor chain L1 -> L2 is auto-expanded; L3 is visible and checked
    assert.equal(
      findByTestId(dom.body, 'org-scope-select-toggle-l1-hq')?.getAttribute?.('aria-expanded'),
      'true',
    );
    assert.equal(
      findByTestId(dom.body, 'org-scope-select-toggle-l2-delivery')?.getAttribute?.('aria-expanded'),
      'true',
    );
    const l3North = findByTestId(dom.body, 'org-scope-select-option-l3-north');
    assert.ok(l3North);
    assert.equal(l3North.getAttribute?.('aria-checked'), 'true');

    // Sibling L1 and sibling L2 stay collapsed
    assert.equal(
      findByTestId(dom.body, 'org-scope-select-toggle-l1-sales')?.getAttribute?.('aria-expanded'),
      'false',
    );
    assert.equal(findByTestId(dom.body, 'org-scope-select-option-l2-enterprise'), null);
    assert.equal(
      findByTestId(dom.body, 'org-scope-select-toggle-l2-platform')?.getAttribute?.('aria-expanded'),
      'false',
    );
    assert.equal(findByTestId(dom.body, 'org-scope-select-option-l3-core'), null);

    // User can still manually collapse an auto-expanded ancestor
    const l2Toggle = findByTestId(dom.body, 'org-scope-select-toggle-l2-delivery')!;
    await act(async () => {
      triggerReactHandler(l2Toggle, 'onClick');
      await flushMicrotasks();
    });
    assert.equal(l2Toggle.getAttribute?.('aria-expanded'), 'false');
    assert.equal(findByTestId(dom.body, 'org-scope-select-option-l3-north'), null);

    // Case B: Initialized with L2 value -> L1 expands, L2 itself stays collapsed, sibling L1 stays collapsed
    await act(async () => {
      activeRoot!.render(
        React.createElement(OrgScopeSelect, {
          key: 'case-l2',
          nodes: SAMPLE_ORG_NODES,
          value: 'l2-delivery',
          onValueChange: () => {},
          defaultOpen: true,
        }),
      );
      await flushMicrotasks();
    });
    assert.equal(
      findByTestId(dom.body, 'org-scope-select-toggle-l1-hq')?.getAttribute?.('aria-expanded'),
      'true',
    );
    assert.ok(findByTestId(dom.body, 'org-scope-select-option-l2-delivery'));
    assert.equal(
      findByTestId(dom.body, 'org-scope-select-toggle-l2-delivery')?.getAttribute?.('aria-expanded'),
      'false',
    );
    assert.equal(findByTestId(dom.body, 'org-scope-select-option-l3-north'), null);
    assert.equal(findByTestId(dom.body, 'org-scope-select-option-l2-enterprise'), null);

    // Case C: Initialized with L1 value -> all L1 nodes stay collapsed
    await act(async () => {
      activeRoot!.render(
        React.createElement(OrgScopeSelect, {
          key: 'case-l1',
          nodes: SAMPLE_ORG_NODES,
          value: 'l1-hq',
          onValueChange: () => {},
          defaultOpen: true,
        }),
      );
      await flushMicrotasks();
    });
    assert.equal(
      findByTestId(dom.body, 'org-scope-select-toggle-l1-hq')?.getAttribute?.('aria-expanded'),
      'false',
    );
    assert.equal(findByTestId(dom.body, 'org-scope-select-option-l2-delivery'), null);
  });

  test('6. Supports search filtering inside popover and configurable searchable=false', async () => {
    const dom = installPopoverDomHarness();
    activeCleanup = dom.cleanup;
    activeRoot = createRoot(dom.rootContainer as unknown as Element);

    const selected: string[] = [];

    await act(async () => {
      activeRoot!.render(
        React.createElement(OrgScopeSelect, {
          nodes: SAMPLE_ORG_NODES,
          value: 'all',
          onValueChange: (next) => selected.push(next),
          defaultOpen: true,
          emptyText: '暂无匹配组织',
        }),
      );
      await flushMicrotasks();
    });

    const popover = findByTestId(dom.body, 'org-scope-select-popover');
    assert.ok(popover);
    const searchInput = walkElements(popover, (el) => el.tagName === 'INPUT')[0];
    assert.ok(searchInput, 'Expected search input inside popover when searchable=true');

    // Type "核心架构" -> auto-expands L1 -> L2 -> L3 match, hides non-matching branches
    await act(async () => {
      searchInput.value = '核心架构';
      triggerReactHandler(searchInput, 'onChange', { target: searchInput });
      await flushMicrotasks();
    });

    assert.ok(findByTestId(dom.body, 'org-scope-select-option-l3-core'));
    assert.ok(findByTestId(dom.body, 'org-scope-select-option-l2-platform'));
    assert.ok(findByTestId(dom.body, 'org-scope-select-option-l1-hq'));
    assert.equal(findByTestId(dom.body, 'org-scope-select-option-l1-sales'), null);
    assert.equal(findByTestId(dom.body, 'org-scope-select-option-l2-delivery'), null);

    // Non-matching search displays emptyText
    await act(async () => {
      searchInput.value = '不存在的部门';
      triggerReactHandler(searchInput, 'onChange', { target: searchInput });
      await flushMicrotasks();
    });
    assert.ok(collectText(popover).includes('暂无匹配组织'));

    // Clear and re-search, then select matched node -> closes popover
    await act(async () => {
      searchInput.value = '政企';
      triggerReactHandler(searchInput, 'onChange', { target: searchInput });
      await flushMicrotasks();
    });
    const enterpriseOpt = findByTestId(dom.body, 'org-scope-select-option-l2-enterprise');
    assert.ok(enterpriseOpt);
    await act(async () => {
      triggerReactHandler(enterpriseOpt, 'onClick');
      await flushMicrotasks();
    });
    assert.deepEqual(selected, ['l2-enterprise']);
    assert.equal(findByTestId(dom.body, 'org-scope-select-popover'), null);

    // searchable=false hides search input
    await act(async () => {
      activeRoot!.render(
        React.createElement(OrgScopeSelect, {
          key: 'no-search',
          nodes: SAMPLE_ORG_NODES,
          value: 'all',
          onValueChange: () => {},
          searchable: false,
          open: true,
        }),
      );
      await flushMicrotasks();
    });
    const popoverNoSearch = findByTestId(dom.body, 'org-scope-select-popover')!;
    assert.equal(walkElements(popoverNoSearch, (el) => el.tagName === 'INPUT').length, 0);
  });

  test('7. Keyboard accessibility (Escape closes and returns focus to trigger), custom data-testid, and disabled guard', async () => {
    const dom = installPopoverDomHarness();
    activeCleanup = dom.cleanup;
    activeRoot = createRoot(dom.rootContainer as unknown as Element);

    const props: OrgScopeSelectProps = {
      nodes: SAMPLE_ORG_NODES,
      value: 'all',
      onValueChange: () => {},
      'aria-label': 'Organization scope',
      'data-testid': 'toolbar-org',
    };

    await act(async () => {
      activeRoot!.render(React.createElement(OrgScopeSelect, props));
      await flushMicrotasks();
    });

    const trigger = findByTestId(dom.body, 'toolbar-org-trigger');
    assert.ok(trigger);
    assert.equal(trigger.getAttribute?.('aria-label'), 'Organization scope');
    assert.equal(trigger.getAttribute?.('aria-haspopup'), 'dialog');
    assert.equal(trigger.getAttribute?.('aria-expanded'), 'false');

    // Open popover
    await act(async () => {
      triggerReactHandler(trigger, 'onClick');
      await flushMicrotasks();
    });
    const popover = findByTestId(dom.body, 'toolbar-org-popover');
    assert.ok(popover);
    assert.ok(findByTestId(dom.body, 'toolbar-org-all-option'));
    assert.equal(trigger.getAttribute?.('aria-expanded'), 'true');

    // Escape closes popover and returns focus to trigger
    await act(async () => {
      triggerReactHandler(popover, 'onKeyDown', { key: 'Escape' });
      await flushMicrotasks();
    });
    assert.equal(trigger.getAttribute?.('aria-expanded'), 'false');
    assert.equal(findByTestId(dom.body, 'toolbar-org-popover'), null);
    assert.equal(dom.doc.activeElement, trigger);

    // Disabled state blocks opening
    await act(async () => {
      activeRoot!.render(
        React.createElement(OrgScopeSelect, {
          ...props,
          key: 'disabled-case',
          disabled: true,
        }),
      );
      await flushMicrotasks();
    });
    const disabledTrigger = findByTestId(dom.body, 'toolbar-org-trigger')!;
    assert.equal(disabledTrigger.hasAttribute?.('disabled'), true);
    await act(async () => {
      triggerReactHandler(disabledTrigger, 'onClick');
      await flushMicrotasks();
    });
    assert.equal(disabledTrigger.getAttribute?.('aria-expanded'), 'false');
    assert.equal(findByTestId(dom.body, 'toolbar-org-popover'), null);
  });

  test('8. Stylesheets strictly use semantic tokens, support high contrast & reduced motion, and have zero raw scrollbar violations', () => {
    const scopeCss = fs.readFileSync(SCOPE_CSS_PATH, 'utf8');
    const pickerCss = fs.readFileSync(PICKER_CSS_PATH, 'utf8');
    const scopeTsx = fs.readFileSync(SCOPE_TSX_PATH, 'utf8');

    for (const [name, css] of [
      ['org-scope-select.module.css', scopeCss],
      ['org-tree-picker.module.css', pickerCss],
    ] as const) {
      assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(css), false, `${name} must not hardcode hex colors`);
      assert.equal(/\brgba?\s*\(/i.test(css), false, `${name} must not hardcode rgb/rgba colors`);
      assert.equal(/\bhsla?\s*\(/i.test(css), false, `${name} must not hardcode hsl/hsla colors`);
      assert.ok(
        css.includes('prefers-reduced-motion: reduce'),
        `${name} must honor @media (prefers-reduced-motion: reduce)`,
      );
      assert.ok(
        css.includes('data-reduce-motion="true"'),
        `${name} must honor [data-reduce-motion="true"]`,
      );
      assert.ok(
        css.includes('data-contrast="high"'),
        `${name} must support [data-contrast="high"]`,
      );
    }

    // Trigger height strictly matches FilterToolbar (--control-height-sm)
    assert.match(scopeCss, /height:\s*var\(--control-height-sm\)/);
    // Popover width accommodates long department names comfortably
    assert.match(scopeCss, /min-width:\s*280px/);
    assert.match(scopeCss, /max-width:\s*min\(380px,\s*calc\(100vw\s*-\s*24px\)\)/);
    // Single-line ellipsis truncation on trigger label
    assert.match(scopeCss, /overflow:\s*hidden;/);
    assert.match(scopeCss, /text-overflow:\s*ellipsis;/);
    assert.match(scopeCss, /white-space:\s*nowrap;/);
    // Zero raw scrollbar overrides in OrgScopeSelect CSS (delegates to ScrollArea)
    assert.equal(scopeCss.includes('scrollbar-width'), false);
    assert.equal(/overflow(?:-[xy])?:\s*(?:auto|scroll)/.test(scopeCss), false);
    // Domain-agnostic primitive: zero domain/vendor identifiers
    const combined = `${scopeTsx}\n${scopeCss}`.toLowerCase();
    assert.equal(combined.includes('feishu'), false);
    assert.equal(combined.includes('lark'), false);
  });
});
