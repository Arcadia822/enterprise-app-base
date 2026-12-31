import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, before as beforeAll, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DrilldownColumn,
  DrilldownExportPayload,
} from '../src/arc/drilldown-modal/index.ts';
import type { EntityRelationResolver } from '../src/arc/entity-relation/index.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_KIT_ROOT = path.resolve(__dirname, '..');

interface MinimalNode {
  nodeType: number;
  tagName?: string;
  textContent: string;
  data?: string;
  value?: string;
  children: MinimalNode[];
  parentNode: MinimalNode | null;
  disabled?: boolean;
  style?: Record<string, unknown>;
  getAttribute?: (name: string) => string | null;
  hasAttribute?: (name: string) => boolean;
}

function walkElements(
  root: MinimalNode | null,
  predicate: (el: MinimalNode) => boolean,
): MinimalNode[] {
  const out: MinimalNode[] = [];
  if (!root || root.nodeType !== 1) return out;
  const stack: MinimalNode[] = [root];
  while (stack.length > 0) {
    const cur = stack.shift()!;
    if (cur.nodeType === 1 && predicate(cur)) out.push(cur);
    if (Array.isArray(cur.children)) {
      for (const child of cur.children) stack.push(child);
    }
  }
  return out;
}

function findByTag(root: MinimalNode | null, tag: string): MinimalNode[] {
  const upper = tag.toUpperCase();
  return walkElements(root, (el) => el.tagName === upper);
}

function findByAttr(
  root: MinimalNode | null,
  attr: string,
  expected?: string,
): MinimalNode[] {
  const lower = attr.toLowerCase();
  return walkElements(root, (el) => {
    const val = el.getAttribute?.(lower) ?? el.getAttribute?.(attr);
    if (expected === undefined) return val !== null && val !== undefined;
    return val === expected;
  });
}

function collectText(node: MinimalNode | null): string {
  if (!node) return '';
  if (node.nodeType === 3) return node.data ?? node.textContent ?? '';
  if (node.nodeType === 8) return '';
  if (!Array.isArray(node.children) || node.children.length === 0) {
    return node.textContent ?? '';
  }
  return node.children.map((c) => collectText(c)).join('');
}

function triggerReactEvent(
  el: MinimalNode,
  handlerName: string,
  extra?: Record<string, unknown>,
): { prevented: boolean; stopped: boolean } {
  const state = { prevented: false, stopped: false };
  if (handlerName === 'onClick' && (el.disabled === true || el.hasAttribute?.('disabled'))) {
    return state;
  }
  const key = Object.keys(el).find((prop) => prop.startsWith('__reactProps$'));
  if (!key) return state;
  const props = Reflect.get(el, key) as Record<string, unknown> | undefined;
  const fn = props?.[handlerName];
  if (typeof fn === 'function') {
    fn({
      button: 0,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      preventDefault() {
        state.prevented = true;
      },
      stopPropagation() {
        state.stopped = true;
      },
      isPropagationStopped: () => state.stopped,
      isDefaultPrevented: () => state.prevented,
      target: el,
      currentTarget: el,
      ...extra,
    });
  }
  return state;
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function installDomHarness(): {
  rootContainer: MinimalNode;
  body: MinimalNode;
  dispatchDocumentKeyDown: (key: string) => void;
  cleanup: () => void;
} {
  const prevKeys = [
    'window',
    'document',
    'HTMLElement',
    'HTMLFormElement',
    'HTMLIFrameElement',
    'SVGElement',
    'Element',
    'Node',
    'NodeFilter',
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
  for (const k of prevKeys) {
    prev[k] = Reflect.get(globalThis, k);
  }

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
    code: string;
    metaKey: boolean;
    ctrlKey: boolean;
    shiftKey: boolean;
    altKey: boolean;
    constructor(
      type: string,
      init?: {
        key?: string;
        code?: string;
        metaKey?: boolean;
        ctrlKey?: boolean;
        shiftKey?: boolean;
        altKey?: boolean;
        bubbles?: boolean;
        cancelable?: boolean;
      },
    ) {
      super(type, init);
      this.key = init?.key ?? '';
      this.code = init?.code ?? this.key;
      this.metaKey = Boolean(init?.metaKey);
      this.ctrlKey = Boolean(init?.ctrlKey);
      this.shiftKey = Boolean(init?.shiftKey);
      this.altKey = Boolean(init?.altKey);
    }
  }

  const docListeners = new Map<string, Set<(ev: unknown) => void>>();
  const winListeners = new Map<string, Set<(ev: unknown) => void>>();

  class FakeNode {
    nodeType: number;
    parentNode: FakeNode | null = null;
    children: FakeNode[] = [];
    ownerDocument: unknown = null;
    isConnected = true;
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
      if (child.nodeType === 11) {
        for (const c of [...child.children]) this.appendChild(c);
        return child;
      }
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child: FakeNode, before: FakeNode | null) {
      if (!before) return this.appendChild(child);
      if (child.nodeType === 11) {
        for (const c of [...child.children]) this.insertBefore(c, before);
        return child;
      }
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

  const docObj: Record<string, unknown> = {
    nodeType: 9,
    hidden: false,
    defaultView: null,
    activeElement: null,
  };

  class FakeElement extends FakeNode {
    tagName: string;
    attributes = new Map<string, string>();
    style: Record<string, string> & {
      setProperty: (k: string, v: string) => void;
      removeProperty: (k: string) => void;
      getPropertyValue: (k: string) => string;
    };
    value = '';
    disabled = false;
    tabIndex = 0;
    scrollHeight = 400;
    clientHeight = 400;
    scrollWidth = 600;
    clientWidth = 600;
    scrollTop = 0;
    scrollLeft = 0;
    offsetLeft = 0;
    offsetWidth = 120;
    offsetHeight = 36;
    private readonly elListeners = new Map<string, Set<(ev: unknown) => void>>();

    constructor(tagName: string) {
      super(1);
      this.tagName = tagName.toUpperCase();
      const styleMap: Record<string, string> = {};
      this.style = Object.assign(styleMap, {
        setProperty(k: string, v: string) {
          styleMap[k] = v;
        },
        removeProperty(k: string) {
          delete styleMap[k];
        },
        getPropertyValue(k: string) {
          return styleMap[k] ?? '';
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
      const lower = name.toLowerCase();
      this.attributes.set(lower, String(value));
      if (lower === 'disabled') this.disabled = true;
    }
    removeAttribute(name: string) {
      const lower = name.toLowerCase();
      this.attributes.delete(lower);
      if (lower === 'disabled') this.disabled = false;
    }
    toggleAttribute(name: string, force?: boolean) {
      const lower = name.toLowerCase();
      const next = force ?? !this.attributes.has(lower);
      if (next) this.setAttribute(lower, '');
      else this.removeAttribute(lower);
      return next;
    }
    getAttribute(name: string): string | null {
      const lower = name.toLowerCase();
      return this.attributes.has(lower) ? this.attributes.get(lower)! : null;
    }
    hasAttribute(name: string): boolean {
      return this.attributes.has(name.toLowerCase());
    }
    get firstElementChild() {
      return this.children.find((c) => c.nodeType === 1) ?? null;
    }
    get lastElementChild() {
      for (let i = this.children.length - 1; i >= 0; i -= 1) {
        if (this.children[i]?.nodeType === 1) return this.children[i]!;
      }
      return null;
    }
    insertAdjacentElement(position: string, element: FakeNode) {
      if (position === 'afterbegin') {
        return this.insertBefore(element, this.firstChild);
      }
      return this.appendChild(element);
    }
    getBoundingClientRect() {
      return {
        width: this.offsetWidth,
        height: this.offsetHeight,
        left: 0,
        right: this.offsetWidth,
        top: 0,
        bottom: this.offsetHeight,
        x: 0,
        y: 0,
      };
    }
    getClientRects() {
      return [this.getBoundingClientRect()];
    }
    querySelector() {
      return null;
    }
    querySelectorAll() {
      return [];
    }
    matches() {
      return false;
    }
    closest(selector: string): FakeElement | null {
      const tokens = selector.split(',').map((s) => s.trim().toLowerCase());
      let cur: FakeNode | null = this;
      while (cur && cur.nodeType === 1) {
        const el = cur as FakeElement;
        const tag = el.tagName.toLowerCase();
        if (
          tokens.includes(tag) ||
          (tokens.includes("[role='button']") && el.getAttribute('role') === 'button')
        ) {
          return el;
        }
        cur = cur.parentNode;
      }
      return null;
    }
    focus() {
      docObj.activeElement = this;
    }
    blur() {
      if (docObj.activeElement === this) docObj.activeElement = null;
    }
    remove() {
      this.parentNode?.removeChild(this);
    }
    addEventListener(type: string, fn: (ev: unknown) => void) {
      let set = this.elListeners.get(type);
      if (!set) {
        set = new Set();
        this.elListeners.set(type, set);
      }
      set.add(fn);
    }
    removeEventListener(type: string, fn: (ev: unknown) => void) {
      this.elListeners.get(type)?.delete(fn);
    }
    dispatchEvent(ev: FakeEvent) {
      try {
        if (!ev.target) ev.target = this;
        ev.currentTarget = this;
      } catch {}
      const set = this.elListeners.get(ev.type);
      if (set) {
        for (const fn of [...set]) fn(ev);
      }
      return !ev.defaultPrevented;
    }
  }

  class FakeSvgElement extends FakeElement {}
  class FakeFormElement extends FakeElement {}
  class FakeIframeElement extends FakeElement {}

  const documentElement = new FakeElement('html');
  const head = new FakeElement('head');
  const body = new FakeElement('body');
  documentElement.ownerDocument = docObj;
  head.ownerDocument = docObj;
  body.ownerDocument = docObj;
  documentElement.appendChild(head);
  documentElement.appendChild(body);

  Object.assign(docObj, {
    documentElement,
    head,
    body,
    activeElement: body,
    visibilityState: 'visible',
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
    createComment(text = '') {
      const node = new FakeNode(8);
      (node as unknown as { data: string; nodeValue: string }).data = text;
      (node as unknown as { data: string; nodeValue: string }).nodeValue = text;
      node.ownerDocument = docObj;
      return node;
    },
    createDocumentFragment() {
      const frag = new FakeNode(11);
      frag.ownerDocument = docObj;
      return frag;
    },
    createTreeWalker(root: FakeNode) {
      const elements = walkElements(root as unknown as MinimalNode, () => true);
      let idx = -1;
      return {
        currentNode: root,
        nextNode() {
          idx += 1;
          if (idx >= elements.length) return null;
          this.currentNode = elements[idx] as unknown as FakeNode;
          return this.currentNode;
        },
      };
    },
    addEventListener(type: string, fn: (ev: unknown) => void) {
      let set = docListeners.get(type);
      if (!set) {
        set = new Set();
        docListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (ev: unknown) => void) {
      docListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev: FakeEvent) {
      try {
        if (!ev.target) ev.target = body;
      } catch {}
      const set = docListeners.get(ev.type);
      if (set) {
        for (const fn of [...set]) fn(ev);
      }
      return !ev.defaultPrevented;
    },
    querySelectorAll() {
      return [];
    },
  });

  const rootContainer = (docObj.createElement as (tag: string) => FakeElement)('div');
  body.appendChild(rootContainer);

  const fakeWin = {
    document: docObj,
    HTMLIFrameElement: FakeIframeElement,
    HTMLElement: FakeElement,
    SVGElement: FakeSvgElement,
    Element: FakeElement,
    Node: FakeNode,
    NodeFilter: { SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_SKIP: 3, FILTER_REJECT: 2 },
    Event: FakeEvent,
    KeyboardEvent: FakeKeyboardEvent,
    MouseEvent: FakeEvent,
    PointerEvent: FakeEvent,
    innerWidth: 1280,
    innerHeight: 800,
    getSelection: () => ({ toString: () => '' }),
    getComputedStyle: () => ({
      display: 'table',
      visibility: 'visible',
      getPropertyValue: () => '',
    }),
    matchMedia: () => ({
      matches: true,
      addEventListener() {},
      removeEventListener() {},
    }),
    addEventListener(type: string, fn: (ev: unknown) => void) {
      let set = winListeners.get(type);
      if (!set) {
        set = new Set();
        winListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (ev: unknown) => void) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev: FakeEvent) {
      const set = winListeners.get(ev.type);
      if (set) {
        for (const fn of [...set]) fn(ev);
      }
      return !ev.defaultPrevented;
    },
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    setTimeout,
    clearTimeout,
  };
  docObj.defaultView = fakeWin;

  Object.assign(globalThis, {
    window: fakeWin,
    document: docObj,
    navigator: { userAgent: 'Mozilla/5.0' },
    HTMLElement: FakeElement,
    HTMLFormElement: FakeFormElement,
    HTMLIFrameElement: FakeIframeElement,
    SVGElement: FakeSvgElement,
    Element: FakeElement,
    Node: FakeNode,
    NodeFilter: { SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_SKIP: 3, FILTER_REJECT: 2 },
    Event: FakeEvent,
    KeyboardEvent: FakeKeyboardEvent,
    MouseEvent: FakeEvent,
    PointerEvent: FakeEvent,
    CSS: { escape: (v: string) => v },
    getComputedStyle: fakeWin.getComputedStyle,
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  return {
    rootContainer: rootContainer as unknown as MinimalNode,
    body: body as unknown as MinimalNode,
    dispatchDocumentKeyDown(key: string) {
      const ev = new FakeKeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      (docObj.dispatchEvent as (e: FakeEvent) => boolean)(ev);
    },
    cleanup() {
      for (const k of prevKeys) {
        if (prev[k] === undefined) delete (globalThis as Record<string, unknown>)[k];
        else (globalThis as Record<string, unknown>)[k] = prev[k];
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

interface SampleOrderRow extends Record<string, unknown> {
  id: string;
  orderCode: string;
  accountId: string;
  accountName: string;
  ownerId: string;
  ownerName: string;
  region: string;
  amount: number;
  _canOpenOwner?: boolean;
}

const SAMPLE_ROWS: SampleOrderRow[] = [
  {
    id: 'ord-1',
    orderCode: 'ORD-101',
    accountId: 'acc-alpha',
    accountName: 'Alpha Orbital',
    ownerId: 'usr-dana',
    ownerName: 'Dana Park',
    region: 'North',
    amount: 2500,
    _canOpenOwner: true,
  },
  {
    id: 'ord-2',
    orderCode: 'ORD-102',
    accountId: 'acc-beta',
    accountName: 'Beta Photonics',
    ownerId: 'usr-locked',
    ownerName: 'Eli Vance',
    region: 'South',
    amount: 9200,
    _canOpenOwner: false,
  },
  {
    id: 'ord-3',
    orderCode: 'ORD-103',
    accountId: 'acc-gamma',
    accountName: 'Gamma Robotics',
    ownerId: 'usr-fiona',
    ownerName: 'Fiona Lin',
    region: 'North',
    amount: 4800,
    _canOpenOwner: true,
  },
];

const SAMPLE_COLUMNS: DrilldownColumn<SampleOrderRow>[] = [
  { key: 'orderCode', label: 'Order', primary: true, sortable: true },
  {
    key: 'accountName',
    label: 'Account',
    sortable: true,
    entityRelation: { entityType: 'account', keyField: 'accountId', displayField: 'accountName' },
  },
  {
    key: 'ownerName',
    label: 'Owner',
    sortable: true,
    entityRelation: {
      entityType: 'owner',
      keyField: 'ownerId',
      displayField: 'ownerName',
      availabilityField: '_canOpenOwner',
    },
  },
  { key: 'region', label: 'Region', sortable: true },
  {
    key: 'amount',
    label: 'Amount',
    sortable: true,
    numeric: true,
    defaultSortDirection: 'desc',
  },
];

function makeLayoutEffectMock() {
  return {
    useLayoutEffect: (effect: React.EffectCallback, deps?: React.DependencyList) =>
      typeof globalThis.document !== 'undefined' ? React.useLayoutEffect(effect, deps) : undefined,
  };
}

describe('Platform-Generic DrilldownModal (CBI-98)', () => {
  beforeAll(async () => {
    if (typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined') {
      const bunTestSpec = ['bun', 'test'].join(':');
      const bunTest = (await import(bunTestSpec)) as {
        mock?: { module?: (spec: string, factory: () => Record<string, unknown>) => void };
      };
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

  test('1. Platform boundary guardrails: zero domain hardcoding, zero reverse imports, zero native scrollbars', () => {
    const files = [
      'src/arc/drilldown-modal/drilldown-modal.tsx',
      'src/arc/drilldown-modal/drilldown-modal.module.css',
      'src/arc/drilldown-modal/drilldown-summary-bar.tsx',
      'src/arc/drilldown-modal/drilldown-summary-bar.module.css',
      'src/arc/drilldown-modal/chart-drilldown-modal.tsx',
      'src/arc/drilldown-modal/index.ts',
    ];
    const forbiddenDomainPattern = new RegExp(
      [
        ['dom', 'ains/'].join(''),
        ['cloud', 'wise'].join(''),
        ['cash', 'flow'].join(''),
        ['watt', '_ai'].join(''),
        ['rd_period', '_pool'].join(''),
        'FilterBar',
        'FilterConditionsBar',
      ].join('|'),
      'i',
    );
    for (const rel of files) {
      const src = fs.readFileSync(path.join(UI_KIT_ROOT, rel), 'utf8');
      assert.equal(
        forbiddenDomainPattern.test(src),
        false,
        `${rel} must remain 100% domain-agnostic and free of FilterBar/domain references`,
      );
      if (rel.endsWith('.css')) {
        assert.equal(
          /overflow(?:-[xy])?\s*:\s*(auto|scroll)/i.test(src),
          false,
          `${rel} must use <ScrollArea> instead of raw native overflow: auto/scroll`,
        );
      }
    }
  });

  test('2. Renders with and without customHeader slot and exposes ONLY Quick Search, Sort, and Display Columns in toolbar', async () => {
    const harness = installDomHarness();
    cleanups.push(harness.cleanup);
    const { DrilldownModal } = await import('../src/arc/drilldown-modal/index.ts');

    let root: Root | null = null;
    cleanups.push(() => {
      if (root) {
        act(() => root?.unmount());
        root = null;
      }
    });

    // 2a. Without customHeader
    await act(async () => {
      root = createRoot(harness.rootContainer as unknown as Element);
      root.render(
        React.createElement(DrilldownModal<SampleOrderRow>, {
          open: true,
          onOpenChange: () => {},
          title: 'Generic Order Drilldown',
          rows: SAMPLE_ROWS,
          columns: SAMPLE_COLUMNS,
          rowKey: 'id',
          defaultSort: { key: 'amount', direction: 'desc' },
        }),
      );
      await flushMicrotasks();
    });

    const modal = findByAttr(harness.body, 'data-testid', 'drilldown-modal')[0]!;
    assert.ok(modal, 'Expected drilldown-modal to mount');
    assert.equal(
      findByAttr(modal, 'data-testid', 'drilldown-custom-header').length,
      0,
      'customHeader slot must NOT render when customHeader prop is omitted',
    );

    const toolbar = findByAttr(modal, 'data-testid', 'drilldown-toolbar')[0]!;
    assert.ok(toolbar, 'Expected streamlined drilldown-toolbar');
    assert.equal(findByAttr(toolbar, 'data-testid', 'drilldown-quick-search').length, 1);
    assert.equal(findByAttr(toolbar, 'data-testid', 'drilldown-sort-trigger').length, 1);
    assert.equal(findByAttr(toolbar, 'data-testid', 'drilldown-columns-trigger').length, 1);
    // Explicitly assert NO complex filter builders, filter-chip rows, or <select> filter dropdowns
    assert.equal(findByTag(toolbar, 'select').length, 0, 'Toolbar must have zero <select> filter dropdowns');
    assert.equal(findByAttr(toolbar, 'data-filter-condition').length, 0, 'Toolbar must have zero filter condition pills');
    assert.equal(findByAttr(modal, 'data-testid', 'filter-bar').length, 0, 'Modal must NOT mount FilterBar');
    assert.equal(findByAttr(toolbar, 'role', 'radiogroup').length, 0, 'Toolbar must NOT mount direction/filter SegmentedControl');
    assert.equal(findByTag(toolbar, 'button').length, 2, 'Toolbar without onExport must contain ONLY Sort and Display Columns triggers');

    // 2b. With customHeader
    await act(async () => {
      root!.render(
        React.createElement(DrilldownModal<SampleOrderRow>, {
          open: true,
          onOpenChange: () => {},
          title: 'Order Drilldown With Summary',
          customHeader: React.createElement(
            'div',
            { 'data-testid': 'custom-kpi-strip' },
            'Total Orders: 3 · Volume: $16,500',
          ),
          rows: SAMPLE_ROWS,
          columns: SAMPLE_COLUMNS,
          rowKey: 'id',
          defaultSort: { key: 'amount', direction: 'desc' },
        }),
      );
      await flushMicrotasks();
    });

    const headerSlot = findByAttr(harness.body, 'data-testid', 'drilldown-custom-header')[0]!;
    assert.ok(headerSlot, 'customHeader slot must render when provided');
    assert.ok(collectText(headerSlot).includes('Total Orders: 3'));
  });

  test('3. Quick Search, bidirectional Sort (header click + Sort picker), Display Columns toggle, Pagination, Export & Escape dismissal', async () => {
    const harness = installDomHarness();
    cleanups.push(harness.cleanup);
    const { DrilldownModal } = await import('../src/arc/drilldown-modal/index.ts');

    const manyRows: SampleOrderRow[] = Array.from({ length: 5 }, (_, idx) => ({
      id: `row-${idx + 1}`,
      orderCode: `ORD-${200 + idx}`,
      accountId: `acc-${idx}`,
      accountName: idx % 2 === 0 ? `Northwind ${idx}` : `Contoso ${idx}`,
      ownerId: `usr-${idx}`,
      ownerName: `Owner ${idx}`,
      region: idx % 2 === 0 ? 'North' : 'West',
      amount: (idx + 1) * 1000,
    }));

    const exportedPayloads: DrilldownExportPayload<SampleOrderRow>[] = [];
    let isOpen = true;
    const onOpenChange = (next: boolean) => {
      isOpen = next;
    };

    let root: Root | null = null;
    cleanups.push(() => {
      if (root) {
        act(() => root?.unmount());
        root = null;
      }
    });

    const renderModal = () =>
      React.createElement(DrilldownModal<SampleOrderRow>, {
        open: isOpen,
        onOpenChange,
        title: 'Paginated Orders',
        rows: manyRows,
        columns: SAMPLE_COLUMNS,
        rowKey: 'id',
        pageSize: 2,
        defaultSort: { key: 'amount', direction: 'desc' },
        onExport: (payload) => exportedPayloads.push(payload),
        getRowTestId: (row) => `order-row-${row.id}`,
      });

    await act(async () => {
      root = createRoot(harness.rootContainer as unknown as Element);
      root.render(renderModal());
      await flushMicrotasks();
    });

    const getVisibleRowIds = () =>
      findByAttr(harness.body, 'data-testid')
        .map((el) => el.getAttribute?.('data-testid') ?? '')
        .filter((id) => id.startsWith('order-row-'));

    // Sorting must apply BEFORE pagination: top 2 of 5 sorted desc by amount are row-5 (5000), row-4 (4000)
    assert.deepEqual(getVisibleRowIds(), ['order-row-row-5', 'order-row-row-4']);
    assert.ok(findByAttr(harness.body, 'data-testid', 'drilldown-pagination')[0]);

    // Click Load More -> 4 rows visible
    await act(async () => {
      triggerReactEvent(findByAttr(harness.body, 'data-testid', 'drilldown-load-more')[0]!, 'onClick');
      await flushMicrotasks();
    });
    assert.equal(getVisibleRowIds().length, 4);

    // Click Show All -> all 5 rows visible, pagination hides
    await act(async () => {
      triggerReactEvent(findByAttr(harness.body, 'data-testid', 'drilldown-show-all')[0]!, 'onClick');
      await flushMicrotasks();
    });
    assert.equal(getVisibleRowIds().length, 5);
    assert.equal(findByAttr(harness.body, 'data-testid', 'drilldown-pagination').length, 0);

    // Sort picker popover: change sort field to orderCode ascending
    const sortTrigger = findByAttr(harness.body, 'data-testid', 'drilldown-sort-trigger')[0]!;
    await act(async () => {
      triggerReactEvent(sortTrigger, 'onClick');
      await flushMicrotasks();
    });
    const sortPopover = findByAttr(harness.body, 'data-testid', 'drilldown-sort-popover')[0]!;
    assert.ok(sortPopover, 'Expected Sort popover to open');
    const ascBtn = findByTag(sortPopover, 'button').find((b) => collectText(b).includes('Ascending'))!;
    assert.ok(ascBtn, 'Expected Ascending button in Sort popover');
    await act(async () => {
      triggerReactEvent(ascBtn, 'onClick');
      await flushMicrotasks();
    });
    assert.deepEqual(getVisibleRowIds(), [
      'order-row-row-1',
      'order-row-row-2',
      'order-row-row-3',
      'order-row-row-4',
      'order-row-row-5',
    ]);
    // Synchronized with SortableDataTable aria-sort
    const amountTh = findByTag(harness.body, 'th').find((th) => collectText(th).includes('Amount'))!;
    assert.equal(amountTh.getAttribute?.('aria-sort'), 'ascending');

    // Display Columns popover: hide "Region" column, verify primary "Order" is locked
    const columnsTrigger = findByAttr(harness.body, 'data-testid', 'drilldown-columns-trigger')[0]!;
    assert.ok(collectText(columnsTrigger).includes('5/5'));
    await act(async () => {
      triggerReactEvent(columnsTrigger, 'onClick');
      await flushMicrotasks();
    });
    const orderSwitch = findByAttr(harness.body, 'data-testid', 'drilldown-column-toggle-orderCode')[0]!;
    assert.equal(
      orderSwitch.disabled === true || orderSwitch.hasAttribute?.('disabled'),
      true,
      'Primary column toggle must be locked/disabled',
    );
    const regionSwitch = findByAttr(harness.body, 'data-testid', 'drilldown-column-toggle-region')[0]!;
    await act(async () => {
      triggerReactEvent(regionSwitch, 'onClick');
      await flushMicrotasks();
    });
    assert.ok(collectText(columnsTrigger).includes('4/5'), 'Column count badge must update to 4/5');
    assert.equal(
      findByTag(harness.body, 'th').some((th) => collectText(th).includes('Region')),
      false,
      'Hidden Region column must be removed from SortableDataTable',
    );

    // Quick Search filters rows instantaneously
    const searchInput = findByAttr(harness.body, 'data-testid', 'drilldown-quick-search')[0]!;
    await act(async () => {
      searchInput.value = 'Contoso';
      triggerReactEvent(searchInput, 'onChange', { target: searchInput, currentTarget: searchInput });
      await flushMicrotasks();
    });
    assert.deepEqual(getVisibleRowIds(), ['order-row-row-2', 'order-row-row-4']);

    // Export receives filtered & sorted rows + current visible columns (4 columns)
    const exportBtn = findByAttr(harness.body, 'data-testid', 'drilldown-export-btn')[0]!;
    await act(async () => {
      triggerReactEvent(exportBtn, 'onClick');
      await flushMicrotasks();
    });
    assert.equal(exportedPayloads.length, 1);
    assert.deepEqual(
      exportedPayloads[0]!.rows.map((r) => r.id),
      ['row-2', 'row-4'],
    );
    assert.equal(exportedPayloads[0]!.visibleColumns.length, 4);

    // Show All columns restores Region
    const showAllColsBtn = findByAttr(harness.body, 'data-testid', 'drilldown-columns-show-all')[0]!;
    await act(async () => {
      triggerReactEvent(showAllColsBtn, 'onClick');
      await flushMicrotasks();
    });
    assert.ok(collectText(columnsTrigger).includes('5/5'));

    // Close via Escape key (first Escape closes open Columns popover, second Escape closes DrilldownModal)
    await act(async () => {
      harness.dispatchDocumentKeyDown('Escape');
      await flushMicrotasks();
    });
    assert.equal(isOpen, true, 'First Escape must dismiss the open Columns popover without closing the modal');
    assert.equal(findByAttr(harness.body, 'data-testid', 'drilldown-columns-popover').length, 0);
    await act(async () => {
      harness.dispatchDocumentKeyDown('Escape');
      await flushMicrotasks();
    });
    assert.equal(isOpen, false, 'Second Escape key must invoke onOpenChange(false)');
  });

  test('4. CBI-97 entityRelation links inside DrilldownModal close modal before navigating & respect permission degradation and privacy masking', async () => {
    const harness = installDomHarness();
    cleanups.push(harness.cleanup);
    const { DrilldownModal } = await import('../src/arc/drilldown-modal/index.ts');
    const { EntityRelationProvider } = await import('../src/arc/entity-relation/index.ts');

    const events: string[] = [];
    let isOpen = true;
    let privacyMasked = false;

    const makeResolver = (masked: boolean): EntityRelationResolver => ({
      registeredEntityTypes: ['account', 'owner'],
      isPrivacyMasked: masked,
      isEntityTypeSensitive: (entityType) => entityType === 'owner',
      maskDisplayValue: (val) => `MASK(${val.slice(0, 1)})`,
      resolve: (input) => {
        if (input.entityType === 'account' && input.entityId === 'acc-alpha') {
          return {
            navigable: true,
            resolvedId: 'acc-alpha',
            href: '/accounts/acc-alpha',
            onNavigate: () => events.push('navigate:account:acc-alpha'),
          };
        }
        if (input.entityType === 'owner' && input.entityId === 'usr-dana') {
          return {
            navigable: true,
            resolvedId: 'usr-dana',
            href: '/owners/usr-dana',
            onNavigate: () => events.push('navigate:owner:usr-dana'),
          };
        }
        return { navigable: false, reason: 'unauthorized' };
      },
    });

    let root: Root | null = null;
    cleanups.push(() => {
      if (root) {
        act(() => root?.unmount());
        root = null;
      }
    });

    const renderTree = () =>
      React.createElement(EntityRelationProvider, {
        resolver: makeResolver(privacyMasked),
        children: React.createElement(DrilldownModal<SampleOrderRow>, {
          open: isOpen,
          onOpenChange: (next) => {
            isOpen = next;
            if (!next) events.push('modal:close');
          },
          title: 'Entity Links Drilldown',
          rows: SAMPLE_ROWS,
          columns: SAMPLE_COLUMNS,
          rowKey: 'id',
        }),
      });

    await act(async () => {
      root = createRoot(harness.rootContainer as unknown as Element);
      root.render(renderTree());
      await flushMicrotasks();
    });

    // Authorized account & owner are navigable; unauthorized/unavailable degrade cleanly
    const accountLinks = findByAttr(harness.body, 'data-entity-link', 'account');
    assert.equal(accountLinks.length, 1, 'Only authorized account acc-alpha must be clickable');
    const ownerLinks = findByAttr(harness.body, 'data-entity-link', 'owner');
    assert.equal(ownerLinks.length, 1, 'Only authorized & available owner usr-dana must be clickable');

    // Unavailable row-level _canOpenOwner=false degrades to plain text
    const degradedOwners = findByAttr(harness.body, 'data-entity-relation', 'owner').filter(
      (el) => el.getAttribute?.('data-entity-relation-state') === 'unauthorized',
    );
    assert.ok(degradedOwners.length >= 1, 'Unavailable owner must degrade with state=unauthorized');

    // Clicking navigable owner link closes modal BEFORE navigating
    await act(async () => {
      triggerReactEvent(ownerLinks[0]!, 'onClick');
      await flushMicrotasks();
    });
    assert.deepEqual(
      events,
      ['modal:close', 'navigate:owner:usr-dana'],
      'Entity link click inside DrilldownModal must close modal BEFORE navigating',
    );
    assert.equal(isOpen, false);

    // Reopen under privacyMask=true: sensitive owner degrades & masks, non-sensitive account stays navigable
    isOpen = true;
    privacyMasked = true;
    await act(async () => {
      root!.render(renderTree());
      await flushMicrotasks();
    });

    assert.equal(
      findByAttr(harness.body, 'data-entity-link', 'owner').length,
      0,
      'Sensitive owner entity links must degrade to non-clickable under privacyMask=true',
    );
    assert.equal(
      collectText(harness.body).includes('Dana Park'),
      false,
      'Masked sensitive owner name must NOT appear in plaintext',
    );
    assert.equal(
      findByAttr(harness.body, 'data-entity-link', 'account').length,
      1,
      'Non-sensitive account entity link remains navigable under privacyMask=true',
    );
  });

  test('5. CR Round 1 regressions: sortTableRows ignores missing/non-sortable keys, Quick Search never falls back to hidden columns, and unsorted Sort picker direction buttons work cleanly', async () => {
    const harness = installDomHarness();
    cleanups.push(harness.cleanup);
    const { DrilldownModal } = await import('../src/arc/drilldown-modal/index.ts');
    const { sortTableRows } = await import(
      '../src/arc/sortable-data-table/sortable-data-table.tsx'
    );

    const cols: DrilldownColumn<SampleOrderRow>[] = [
      { key: 'orderCode', label: 'Order', primary: true, sortable: true, searchable: false },
      { key: 'region', label: 'Region', sortable: false, searchable: true },
      { key: 'amount', label: 'Amount', sortable: true, numeric: true, defaultSortDirection: 'desc', searchable: false },
    ];

    // P2 #3: sortTableRows must not sort on missing or sortable:false keys
    assert.deepEqual(
      sortTableRows(SAMPLE_ROWS, cols, { key: 'accountName', direction: 'asc' }).map((r) => r.id),
      SAMPLE_ROWS.map((r) => r.id),
      'sortTableRows must ignore sort keys absent from columns',
    );
    assert.deepEqual(
      sortTableRows(SAMPLE_ROWS, cols, { key: 'region', direction: 'desc' }).map((r) => r.id),
      SAMPLE_ROWS.map((r) => r.id),
      'sortTableRows must ignore columns with sortable: false',
    );

    let root: Root | null = null;
    cleanups.push(() => {
      if (root) {
        act(() => root?.unmount());
        root = null;
      }
    });

    await act(async () => {
      root = createRoot(harness.rootContainer as unknown as Element);
      root.render(
        React.createElement(DrilldownModal<SampleOrderRow>, {
          open: true,
          onOpenChange: () => {},
          title: 'Regression Check',
          rows: SAMPLE_ROWS,
          columns: cols,
          rowKey: 'id',
          defaultSort: null,
          getRowTestId: (row) => `reg-row-${row.id}`,
        }),
      );
      await flushMicrotasks();
    });

    // P2 #5: When defaultSort=null, neither direction button is checked, and clicking Descending immediately sorts
    const sortTrigger = findByAttr(harness.body, 'data-testid', 'drilldown-sort-trigger')[0]!;
    await act(async () => {
      triggerReactEvent(sortTrigger, 'onClick');
      await flushMicrotasks();
    });
    const ascBtn = findByAttr(harness.body, 'data-testid', 'drilldown-sort-dir-asc')[0]!;
    const descBtn = findByAttr(harness.body, 'data-testid', 'drilldown-sort-dir-desc')[0]!;
    assert.equal(ascBtn.getAttribute?.('aria-checked'), 'false');
    assert.equal(descBtn.getAttribute?.('aria-checked'), 'false');
    await act(async () => {
      triggerReactEvent(descBtn, 'onClick');
      await flushMicrotasks();
    });
    assert.equal(descBtn.getAttribute?.('aria-checked'), 'true', 'Clicking Descending from unsorted state must activate desc sort');
    const sortedIds = findByAttr(harness.body, 'data-testid')
      .map((el) => el.getAttribute?.('data-testid') ?? '')
      .filter((id) => id.startsWith('reg-row-'));
    assert.deepEqual(sortedIds, ['reg-row-ord-3', 'reg-row-ord-2', 'reg-row-ord-1']);

    // P2 #4: Hide the only searchable column ("region"); searching "North" must NOT fall back to hidden column
    const colsTrigger = findByAttr(harness.body, 'data-testid', 'drilldown-columns-trigger')[0]!;
    await act(async () => {
      triggerReactEvent(colsTrigger, 'onClick');
      await flushMicrotasks();
    });
    await act(async () => {
      triggerReactEvent(findByAttr(harness.body, 'data-testid', 'drilldown-column-toggle-region')[0]!, 'onClick');
      await flushMicrotasks();
    });
    const searchInput = findByAttr(harness.body, 'data-testid', 'drilldown-quick-search')[0]!;
    await act(async () => {
      searchInput.value = 'North';
      triggerReactEvent(searchInput, 'onChange', { target: searchInput, currentTarget: searchInput });
      await flushMicrotasks();
    });
    const matchedAfterHide = findByAttr(harness.body, 'data-testid')
      .map((el) => el.getAttribute?.('data-testid') ?? '')
      .filter((id) => id.startsWith('reg-row-'));
    assert.equal(
      matchedAfterHide.length,
      0,
      'Quick Search must NOT fall back to searching hidden columns when visible columns have searchable: false',
    );
  });

  test('6. ChartDrilldownModal mounts DrilldownSummaryBar in DOM, omits ghost header when empty, and lets customHeader override summaryItems', async () => {
    const harness = installDomHarness();
    cleanups.push(harness.cleanup);
    const { ChartDrilldownModal } = await import('../src/arc/drilldown-modal/index.ts');

    let root: Root | null = null;
    cleanups.push(() => {
      if (root) {
        act(() => root?.unmount());
        root = null;
      }
    });

    // 6a. With summaryItems -> renders DrilldownSummaryBar with zero buttons/AI/date meta
    await act(async () => {
      root = createRoot(harness.rootContainer as unknown as Element);
      root.render(
        React.createElement(ChartDrilldownModal<SampleOrderRow>, {
          open: true,
          onOpenChange: () => {},
          title: 'Chart Order Drilldown',
          rows: SAMPLE_ROWS,
          columns: SAMPLE_COLUMNS,
          rowKey: 'id',
          summaryItems: [
            { key: 'count', label: 'Orders', value: '3', tone: 'default', testId: 'kpi-count' },
            { key: 'volume', label: 'Volume', value: '$16,500', tone: 'positive', testId: 'kpi-volume' },
          ],
          summaryBarTestId: 'chart-summary-strip',
          summaryBarAriaLabel: 'Order metrics',
        }),
      );
      await flushMicrotasks();
    });

    const headerSlot = findByAttr(harness.body, 'data-testid', 'drilldown-custom-header')[0]!;
    assert.ok(headerSlot, 'Expected drilldown-custom-header when summaryItems is non-empty');
    const summaryBar = findByAttr(headerSlot, 'data-testid', 'chart-summary-strip')[0]!;
    assert.ok(summaryBar, 'Expected DrilldownSummaryBar mounted inside customHeader slot');
    assert.equal(summaryBar.getAttribute?.('aria-label'), 'Order metrics');
    assert.equal(findByTag(summaryBar, 'button').length, 0, 'Summary bar must render zero buttons');
    assert.ok(collectText(findByAttr(summaryBar, 'data-testid', 'kpi-volume')[0]!).includes('$16,500'));

    // 6b. With empty summaryItems -> NO ghost drilldown-custom-header
    await act(async () => {
      root!.render(
        React.createElement(ChartDrilldownModal<SampleOrderRow>, {
          open: true,
          onOpenChange: () => {},
          title: 'Chart Order Drilldown',
          rows: SAMPLE_ROWS,
          columns: SAMPLE_COLUMNS,
          rowKey: 'id',
          summaryItems: [],
        }),
      );
      await flushMicrotasks();
    });
    assert.equal(
      findByAttr(harness.body, 'data-testid', 'drilldown-custom-header').length,
      0,
      'Empty summaryItems must not render a ghost drilldown-custom-header strip',
    );

    // 6c. With customHeader + summaryItems -> customHeader wins cleanly
    await act(async () => {
      root!.render(
        React.createElement(ChartDrilldownModal<SampleOrderRow>, {
          open: true,
          onOpenChange: () => {},
          title: 'Chart Order Drilldown',
          rows: SAMPLE_ROWS,
          columns: SAMPLE_COLUMNS,
          rowKey: 'id',
          summaryItems: [{ key: 'count', label: 'Orders', value: '3' }],
          customHeader: React.createElement('div', { 'data-testid': 'override-header' }, 'Custom Banner'),
        }),
      );
      await flushMicrotasks();
    });
    assert.equal(findByAttr(harness.body, 'data-testid', 'override-header').length, 1);
    assert.equal(findByAttr(harness.body, 'data-testid', 'drilldown-summary-bar').length, 0);
  });
});
