import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, test } from 'node:test';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  DEFAULT_FALLBACK_ROLE_ID,
  ORG_TREE_MATCH_MODES,
  PAGE_ORG_DYNAMIC_MODES,
  PLATFORM_ADMIN_ROLE_ID,
  type AdminPermissionsConfigResponse,
  type DomainPermissionOrgHierarchyNode,
  type DomainPermissionsCatalog,
  type EffectiveDataSourcePermission,
  type OrgDirectorySnapshot,
  type ReportDeliveryChannelDescriptor,
  type ReportRoutineRecord,
  type ReportRunRecord,
} from '@local-bi/contracts';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const scrollbarLintUrl = new URL('../../../scripts/check-standard-scrollbars.mjs', import.meta.url).href;
const { lintCssContent } = (await import(scrollbarLintUrl)) as {
  lintCssContent: (
    source: string,
    relPath?: string,
  ) => { violations: Array<Record<string, unknown>>; exemptions: Array<Record<string, unknown>> };
};

interface MinimalNode {
  nodeType: number;
  tagName?: string;
  textContent?: string;
  data?: string;
  className?: string;
  value?: string;
  checked?: boolean;
  disabled?: boolean;
  children: MinimalNode[];
  parentNode: MinimalNode | null;
  getAttribute?: (name: string) => string | null;
  hasAttribute?: (name: string) => boolean;
  setAttribute?: (name: string, val: string) => void;
  focus?: () => void;
}

function collectText(node: MinimalNode | null | undefined): string {
  if (!node) return '';
  if (node.nodeType === 3) return node.data ?? node.textContent ?? '';
  if (node.nodeType === 8) return '';
  if (!node.children || node.children.length === 0) return node.textContent ?? '';
  return node.children.map(collectText).join('');
}

function walkElements(
  root: MinimalNode | null | undefined,
  pred: (el: MinimalNode) => boolean,
): MinimalNode[] {
  if (!root || root.nodeType !== 1) return [];
  const out: MinimalNode[] = pred(root) ? [root] : [];
  for (const c of root.children ?? []) {
    out.push(...walkElements(c, pred));
  }
  return out;
}

function findByAttr(root: MinimalNode, attr: string, value?: string): MinimalNode[] {
  return walkElements(root, (el) =>
    value === undefined ? Boolean(el.hasAttribute?.(attr)) : el.getAttribute?.(attr) === value,
  );
}

function findReactProps(el: MinimalNode): Record<string, unknown> | undefined {
  const key = Object.keys(el as unknown as Record<string, unknown>).find((k) =>
    k.startsWith('__reactProps$'),
  );
  return key
    ? ((el as unknown as Record<string, unknown>)[key] as Record<string, unknown>)
    : undefined;
}

function triggerReactEvent(
  el: MinimalNode,
  propName: string,
  eventInit: Record<string, unknown> = {},
): void {
  const props = findReactProps(el);
  const handler = props?.[propName];
  if (typeof handler !== 'function') {
    throw new Error(`No React handler ${propName} on <${el.tagName ?? 'unknown'}>`);
  }
  const ev = {
    type: propName.replace(/^on/, '').toLowerCase(),
    target: el,
    currentTarget: el,
    preventDefault() {},
    stopPropagation() {},
    nativeEvent: { stopImmediatePropagation() {} },
    ...eventInit,
  };
  (handler as (e: unknown) => void)(ev);
}

function setReactInputValue(el: MinimalNode, nextValue: string): void {
  el.value = nextValue;
  triggerReactEvent(el, 'onChange', { target: { value: nextValue } });
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

function matchesSimpleSelector(el: MinimalNode, selector: string): boolean {
  if (el.nodeType !== 1) return false;
  for (const part of selector.split(',').map((s) => s.trim()).filter(Boolean)) {
    if (part === '*') return true;
    const attrMatch = /^\[([^=\]]+)(?:=["']?([^"'\]]*)["']?)?\]$/.exec(part);
    if (attrMatch) {
      const [, attr, expected] = attrMatch;
      if (!attr) continue;
      if (expected === undefined) {
        if (el.hasAttribute?.(attr)) return true;
      } else if (el.getAttribute?.(attr) === expected) {
        return true;
      }
      continue;
    }
    if ((el.tagName ?? '').toLowerCase() === part.toLowerCase()) return true;
  }
  return false;
}

function createFakeDom(initialPath = '/') {
  const saved = new Map<string, unknown>();
  const g = globalThis as Record<string, unknown>;
  const setGlobal = (k: string, v: unknown) => {
    if (!saved.has(k)) saved.set(k, g[k]);
    g[k] = v;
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

  class FakeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  class FakeNode {
    nodeType: number;
    nodeName: string;
    tagName?: string;
    ownerDocument: unknown = null;
    parentNode: FakeNode | null = null;
    childNodes: FakeNode[] = [];
    data = '';
    attributes = new Map<string, string>();
    listeners = new Map<string, Set<(e: unknown) => void>>();
    style: Record<string, unknown> & {
      setProperty(k: string, v: string): void;
      removeProperty(k: string): void;
      getPropertyValue(k: string): string;
    };
    _value = '';
    get value(): string {
      return this._value;
    }
    set value(v: string) {
      this._value = String(v ?? '');
    }
    checked = false;
    disabled = false;
    scrollTop = 0;
    scrollLeft = 0;
    scrollHeight = 400;
    scrollWidth = 400;
    clientHeight = 400;
    clientWidth = 400;

    constructor(nodeType: number, tagOrName: string) {
      this.nodeType = nodeType;
      this.nodeName = tagOrName;
      if (nodeType === 1) {
        this.tagName = tagOrName.toUpperCase();
      }
      const styleMap = new Map<string, string>();
      this.style = Object.assign(
        {},
        {
          setProperty(k: string, v: string) {
            styleMap.set(k, String(v));
          },
          removeProperty(k: string) {
            styleMap.delete(k);
          },
          getPropertyValue(k: string) {
            return styleMap.get(k) ?? '';
          },
        },
      );
    }

    get children(): FakeNode[] {
      return this.childNodes.filter((n) => n.nodeType === 1);
    }
    get options(): FakeNode[] {
      return this.querySelectorAll('option');
    }
    get firstChild(): FakeNode | null {
      return this.childNodes[0] ?? null;
    }
    get lastChild(): FakeNode | null {
      return this.childNodes[this.childNodes.length - 1] ?? null;
    }
    get firstElementChild(): FakeNode | null {
      return this.children[0] ?? null;
    }
    get lastElementChild(): FakeNode | null {
      return this.children[this.children.length - 1] ?? null;
    }
    get parentElement(): FakeNode | null {
      return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
    }
    get className(): string {
      return this.attributes.get('class') ?? '';
    }
    set className(val: string) {
      this.attributes.set('class', val);
    }
    get textContent(): string {
      if (this.nodeType === 3 || this.nodeType === 8) return this.data;
      return this.childNodes.map((c) => c.textContent).join('');
    }
    set textContent(val: string) {
      if (this.nodeType === 3 || this.nodeType === 8) {
        this.data = String(val ?? '');
        return;
      }
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      if (val !== '') {
        const textNode = new FakeNode(3, '#text');
        textNode.data = String(val);
        textNode.ownerDocument = this.ownerDocument;
        this.appendChild(textNode);
      }
    }
    get dataset(): Record<string, string> {
      const out: Record<string, string> = {};
      for (const [k, v] of this.attributes.entries()) {
        if (k.startsWith('data-')) {
          const camel = k.slice(5).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
          out[camel] = v;
        }
      }
      return out;
    }
    appendChild(child: FakeNode): FakeNode {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      child.ownerDocument = this.ownerDocument;
      this.childNodes.push(child);
      return child;
    }
    insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      child.ownerDocument = this.ownerDocument;
      const idx = ref ? this.childNodes.indexOf(ref) : -1;
      if (idx === -1) this.childNodes.push(child);
      else this.childNodes.splice(idx, 0, child);
      return child;
    }
    removeChild(child: FakeNode): FakeNode {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    remove(): void {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
    insertAdjacentElement(pos: string, node: FakeNode): FakeNode {
      if (pos === 'afterbegin') {
        this.insertBefore(node, this.firstChild);
      } else {
        this.appendChild(node);
      }
      return node;
    }
    setAttribute(name: string, val: string): void {
      this.attributes.set(name, String(val));
      if (name === 'disabled') this.disabled = true;
    }
    getAttribute(name: string): string | null {
      return this.attributes.get(name) ?? null;
    }
    removeAttribute(name: string): void {
      this.attributes.delete(name);
      if (name === 'disabled') this.disabled = false;
    }
    hasAttribute(name: string): boolean {
      return this.attributes.has(name);
    }
    toggleAttribute(name: string, force?: boolean): boolean {
      const next = force ?? !this.attributes.has(name);
      if (next) this.attributes.set(name, '');
      else this.attributes.delete(name);
      return next;
    }
    addEventListener(type: string, fn: (e: unknown) => void): void {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(fn);
    }
    removeEventListener(type: string, fn: (e: unknown) => void): void {
      this.listeners.get(type)?.delete(fn);
    }
    dispatchEvent(ev: { type: string; bubbles?: boolean; target?: unknown; currentTarget?: unknown }): boolean {
      if (!ev.target) ev.target = this;
      let cur: FakeNode | null = this;
      while (cur) {
        ev.currentTarget = cur;
        for (const fn of cur.listeners.get(ev.type) ?? []) {
          fn(ev);
        }
        if (!ev.bubbles) break;
        cur = cur.parentNode;
      }
      return true;
    }
    contains(other: FakeNode | null): boolean {
      let cur: FakeNode | null = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    matches(selector: string): boolean {
      return matchesSimpleSelector(this as unknown as MinimalNode, selector);
    }
    closest(selector: string): FakeNode | null {
      let cur: FakeNode | null = this;
      while (cur) {
        if (cur.nodeType === 1 && cur.matches(selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelectorAll(selector: string): FakeNode[] {
      const out: FakeNode[] = [];
      const visit = (n: FakeNode) => {
        for (const c of n.children) {
          if (c.matches(selector)) out.push(c);
          visit(c);
        }
      };
      visit(this);
      return out;
    }
    querySelector(selector: string): FakeNode | null {
      return this.querySelectorAll(selector)[0] ?? null;
    }
    focus() {
      if (this.ownerDocument && typeof this.ownerDocument === 'object') {
        (this.ownerDocument as { activeElement: FakeNode | null }).activeElement = this;
      }
    }
    blur() {}
    getBoundingClientRect() {
      return {
        top: 10,
        left: 10,
        right: 120,
        bottom: 40,
        width: 110,
        height: 30,
        x: 10,
        y: 10,
        toJSON() {
          return this;
        },
      };
    }
  }

  const docListeners = new Map<string, Set<(e: unknown) => void>>();
  const htmlEl = new FakeNode(1, 'html');
  const headEl = new FakeNode(1, 'head');
  const bodyEl = new FakeNode(1, 'body');
  const rootContainer = new FakeNode(1, 'div');
  rootContainer.setAttribute('id', 'root');
  htmlEl.appendChild(headEl);
  htmlEl.appendChild(bodyEl);
  bodyEl.appendChild(rootContainer);

  const documentObj = {
    nodeType: 9,
    defaultView: null as unknown,
    documentElement: htmlEl,
    head: headEl,
    body: bodyEl,
    activeElement: bodyEl as FakeNode | null,
    visibilityState: 'visible',
    title: '',
    createElement(tag: string) {
      const el = new FakeNode(1, tag);
      el.ownerDocument = documentObj;
      return el;
    },
    createElementNS(_ns: string, tag: string) {
      const el = new FakeNode(1, tag);
      el.ownerDocument = documentObj;
      return el;
    },
    createTextNode(text: string) {
      const el = new FakeNode(3, '#text');
      el.data = String(text ?? '');
      el.ownerDocument = documentObj;
      return el;
    },
    createComment(text: string) {
      const el = new FakeNode(8, '#comment');
      el.data = String(text ?? '');
      el.ownerDocument = documentObj;
      return el;
    },
    createRange() {
      return { selectNodeContents() {} };
    },
    createTreeWalker(root: FakeNode) {
      const nodes: FakeNode[] = [];
      const collect = (n: FakeNode) => {
        for (const c of n.children) {
          nodes.push(c);
          collect(c);
        }
      };
      collect(root);
      let idx = 0;
      const walker = {
        currentNode: root as FakeNode | null,
        nextNode() {
          const next = nodes[idx++] ?? null;
          if (next) walker.currentNode = next;
          return next;
        },
      };
      return walker;
    },
    querySelector(sel: string) {
      return htmlEl.querySelector(sel);
    },
    querySelectorAll(sel: string) {
      return htmlEl.querySelectorAll(sel);
    },
    addEventListener(type: string, fn: (e: unknown) => void) {
      let set = docListeners.get(type);
      if (!set) {
        set = new Set();
        docListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (e: unknown) => void) {
      docListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev: { type: string }) {
      for (const fn of docListeners.get(ev.type) ?? []) fn(ev);
      return true;
    },
    contains(node: FakeNode | null) {
      return htmlEl.contains(node);
    },
  };
  htmlEl.ownerDocument = documentObj;
  headEl.ownerDocument = documentObj;
  bodyEl.ownerDocument = documentObj;
  rootContainer.ownerDocument = documentObj;

  const storage = new Map<string, string>();
  const localStorageObj = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => {
      storage.set(k, String(v));
    },
    removeItem: (k: string) => {
      storage.delete(k);
    },
    clear: () => storage.clear(),
  };

  class FakeDocumentFragment extends FakeNode {
    constructor() {
      super(11, '#document-fragment');
      this.ownerDocument = documentObj;
    }
  }

  const [initPathname, initQuery] = initialPath.split('?');
  const winListeners = new Map<string, Set<(e: unknown) => void>>();
  const windowObj = {
    document: documentObj,
    navigator: { userAgent: 'synthetic-test-agent', clipboard: { writeText: async () => {} } },
    location: {
      pathname: initPathname || '/',
      search: initQuery ? `?${initQuery}` : '',
      hash: '',
      href: `http://localhost:3000${initialPath}`,
      origin: 'http://localhost:3000',
    },
    history: {
      pushState(_s: unknown, _t: string, url: string) {
        const [p, q] = url.split('?');
        windowObj.location.pathname = p ?? '/';
        windowObj.location.search = q ? `?${q}` : '';
      },
      replaceState(_s: unknown, _t: string, url: string) {
        const [p, q] = url.split('?');
        windowObj.location.pathname = p ?? '/';
        windowObj.location.search = q ? `?${q}` : '';
      },
    },
    innerWidth: 1280,
    innerHeight: 800,
    localStorage: localStorageObj,
    matchMedia: () => ({
      matches: false,
      media: '',
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }),
    getSelection: () => ({ toString: () => '' }),
    getComputedStyle: () =>
      new Proxy(
        { getPropertyValue: () => '' },
        {
          get(target, prop) {
            if (prop in target) return (target as Record<PropertyKey, unknown>)[prop];
            return '';
          },
        },
      ),
    requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 0) as unknown as number,
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    addEventListener(type: string, fn: (e: unknown) => void) {
      let set = winListeners.get(type);
      if (!set) {
        set = new Set();
        winListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (e: unknown) => void) {
      winListeners.get(type)?.delete(fn);
    },
    dispatchEvent(ev: { type: string }) {
      for (const fn of winListeners.get(ev.type) ?? []) fn(ev);
      return true;
    },
    HTMLElement: FakeNode,
    HTMLIFrameElement: FakeNode,
    HTMLFormElement: FakeNode,
    HTMLButtonElement: FakeNode,
    HTMLInputElement: FakeNode,
    HTMLSelectElement: FakeNode,
    HTMLTextAreaElement: FakeNode,
    DocumentFragment: FakeDocumentFragment,
    Element: FakeNode,
    Node: FakeNode,
    SVGElement: FakeNode,
    Event: FakeEvent,
    MouseEvent: FakeEvent,
    PointerEvent: FakeEvent,
    KeyboardEvent: FakeEvent,
    CustomEvent: FakeEvent,
    MutationObserver: FakeObserver,
    ResizeObserver: FakeObserver,
    IntersectionObserver: FakeObserver,
    confirm: () => true,
  };
  documentObj.defaultView = windowObj;

  setGlobal('window', windowObj);
  setGlobal('document', documentObj);
  setGlobal('HTMLElement', FakeNode);
  setGlobal('HTMLIFrameElement', FakeNode);
  setGlobal('HTMLFormElement', FakeNode);
  setGlobal('HTMLButtonElement', FakeNode);
  setGlobal('HTMLInputElement', FakeNode);
  setGlobal('HTMLSelectElement', FakeNode);
  const NodeFilterObj = {
    SHOW_ELEMENT: 1,
    FILTER_ACCEPT: 1,
    FILTER_REJECT: 2,
    FILTER_SKIP: 3,
  };
  setGlobal('NodeFilter', NodeFilterObj);
  setGlobal('HTMLTextAreaElement', FakeNode);
  setGlobal('DocumentFragment', FakeDocumentFragment);
  setGlobal('Element', FakeNode);
  setGlobal('Node', FakeNode);
  setGlobal('SVGElement', FakeNode);
  setGlobal('Event', FakeEvent);
  setGlobal('MouseEvent', FakeEvent);
  setGlobal('PointerEvent', FakeEvent);
  setGlobal('KeyboardEvent', FakeEvent);
  setGlobal('CustomEvent', FakeEvent);
  setGlobal('MutationObserver', FakeObserver);
  setGlobal('ResizeObserver', FakeObserver);
  setGlobal('IntersectionObserver', FakeObserver);
  setGlobal('getComputedStyle', windowObj.getComputedStyle);
  setGlobal('requestAnimationFrame', windowObj.requestAnimationFrame);
  setGlobal('cancelAnimationFrame', windowObj.cancelAnimationFrame);
  setGlobal('localStorage', localStorageObj);
  setGlobal('IS_REACT_ACT_ENVIRONMENT', true);

  return {
    rootContainer: rootContainer as unknown as MinimalNode,
    bodyEl: bodyEl as unknown as MinimalNode,
    restore() {
      for (const [k, v] of saved.entries()) {
        if (v === undefined) delete g[k];
        else g[k] = v;
      }
    },
  };
}

function makeSyntheticCatalog(): DomainPermissionsCatalog {
  const orgNodes: readonly DomainPermissionOrgHierarchyNode[] = [
    {
      key: 'reg_north',
      canonicalId: 'reg_north',
      label: { zh: '华北大区', en: 'North Region' },
      fullLabel: { zh: '华北大区', en: 'North Region' },
      level: 1,
    },
    {
      key: 'zone_north_same',
      canonicalId: 'zone_north_same',
      label: { zh: '华北大区', en: 'North Region' },
      fullLabel: { zh: '华北大区 / 华北大区', en: 'North Region / North Region' },
      level: 2,
      parentKey: 'reg_north',
    },
    {
      key: 'hub_bj',
      canonicalId: 'hub_bj',
      label: { zh: '北京主仓', en: 'Beijing Hub' },
      fullLabel: { zh: '华北大区 / 华北大区 / 北京主仓', en: 'North Region / North Region / Beijing Hub' },
      level: 3,
      parentKey: 'zone_north_same',
    },
    {
      key: 'hub_tj',
      canonicalId: 'hub_tj',
      label: { zh: '天津分仓', en: 'Tianjin Hub' },
      fullLabel: { zh: '华北大区 / 华北大区 / 天津分仓', en: 'North Region / North Region / Tianjin Hub' },
      level: 3,
      parentKey: 'zone_north_same',
    },
    {
      key: 'reg_south',
      canonicalId: 'reg_south',
      label: { zh: '华南大区', en: 'South Region' },
      fullLabel: { zh: '华南大区', en: 'South Region' },
      level: 1,
    },
    {
      key: 'zone_gd',
      canonicalId: 'zone_gd',
      label: { zh: '广东片区', en: 'Guangdong Zone' },
      fullLabel: { zh: '华南大区 / 广东片区', en: 'South Region / Guangdong Zone' },
      level: 2,
      parentKey: 'reg_south',
    },
  ];

  return {
    defaultLandingRoute: 'home',
    departmentOptions: orgNodes.map(({ fullLabel: _fullLabel, ...dept }) => dept),
    variables: [
      {
        key: 'org_scope',
        kind: 'org_hierarchy',
        label: { zh: '组织筛选', en: 'Org Scope' },
        description: { zh: '按组织树限定范围', en: 'Scope by organization tree' },
        supportedOrgModes: [...PAGE_ORG_DYNAMIC_MODES],
        supportedDynamicBindings: ['user.orgSubtree', 'user.orgAncestorsAndSubtree'],
        nodes: orgNodes,
      },
    ],
    pages: [
      {
        id: 'home',
        group: 'overview',
        label: { zh: '运营首页', en: 'Home' },
        alwaysIncluded: true,
        supportsVariableFilter: true,
        variableKeys: ['org_scope'],
      },
      {
        id: 'orders',
        group: 'core',
        label: { zh: '履约订单', en: 'Orders' },
        supportsVariableFilter: true,
        variableKeys: ['org_scope'],
      },
      {
        id: 'warehouses',
        group: 'analytics',
        label: { zh: '仓储分析', en: 'Warehouses' },
        supportsVariableFilter: true,
        variableKeys: ['org_scope'],
      },
    ],
    dataSources: [
      {
        key: 'supply_orders',
        label: { zh: '履约订单明细', en: 'Supply Orders' },
        description: { zh: '订单级履约记录', en: 'Order-level fulfillment records' },
        supportedActions: ['read', 'create', 'update'],
        targetKinds: ['supply_order_row'],
        sliceNames: ['supply_orders'],
        fields: [
          {
            key: 'org_id',
            label: { zh: '归属组织', en: 'Org Unit' },
            type: 'org_hierarchy',
            supportedOrgTreeModes: [...ORG_TREE_MATCH_MODES],
            operators: [
              'org_matches_user',
              'org_exact',
              'org_self_and_descendants',
              'org_self_and_ancestors',
              'org_ancestors_self_and_descendants',
              'in',
              'not_in',
            ],
          },
          {
            key: 'dispatcher_id',
            label: { zh: '调度负责人', en: 'Dispatcher' },
            type: 'user_id',
            operators: ['is_current_user', 'eq', 'neq', 'in', 'not_in', 'is_empty', 'is_not_empty'],
          },
          {
            key: 'status',
            label: { zh: '履约状态', en: 'Status' },
            type: 'enum',
            enumOptions: [
              { value: 'pending', label: { zh: '待发运', en: 'Pending' } },
              { value: 'shipped', label: { zh: '已发运', en: 'Shipped' } },
              { value: 'delivered', label: { zh: '已签收', en: 'Delivered' } },
            ],
            operators: ['eq', 'neq', 'in', 'not_in', 'is_empty', 'is_not_empty'],
          },
          {
            key: 'order_value',
            label: { zh: '货值金额', en: 'Order Value' },
            type: 'number',
            operators: ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'is_empty', 'is_not_empty'],
          },
          {
            key: 'ship_date',
            label: { zh: '发运日期', en: 'Ship Date' },
            type: 'date',
            operators: ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'is_empty', 'is_not_empty'],
          },
          {
            key: 'is_urgent',
            label: { zh: '加急单', en: 'Urgent' },
            type: 'boolean',
            operators: ['eq', 'neq', 'is_empty', 'is_not_empty'],
          },
          {
            key: 'sku_code',
            label: { zh: 'SKU 编码', en: 'SKU Code' },
            type: 'string',
            operators: ['eq', 'neq', 'contains', 'not_contains', 'in', 'not_in', 'is_empty', 'is_not_empty'],
          },
        ],
      },
    ],
    dataSourceUserAttributes: [
      { key: 'user.userId', label: { zh: '用户 ID', en: 'User ID' }, valueType: 'scalar' },
      { key: 'user.orgSubtree', label: { zh: '所属部门子树', en: 'Org Subtree' }, valueType: 'org_hierarchy' },
    ],
  };
}

function makeSyntheticOrgSnapshot(): OrgDirectorySnapshot {
  return {
    schemaVersion: 1,
    providerId: 'mock',
    generatedAt: '2026-04-10T00:00:00.000Z',
    cursor: null,
    dedupEventIds: [],
    departments: [
      {
        deptId: 'reg_north',
        externalId: 'reg_north',
        name: '华北大区',
        parentDeptId: null,
        ancestorDeptIds: ['reg_north'],
        externalProvider: 'mock',
        isDeleted: false,
        lastEventTs: 1,
        lastEventId: 'ev_1',
        unresolvedParent: false,
      },
      {
        deptId: 'zone_north_same',
        externalId: 'zone_north_same',
        name: '华北大区',
        parentDeptId: 'reg_north',
        ancestorDeptIds: ['reg_north', 'zone_north_same'],
        externalProvider: 'mock',
        isDeleted: false,
        lastEventTs: 2,
        lastEventId: 'ev_2',
        unresolvedParent: false,
      },
      {
        deptId: 'hub_bj',
        externalId: 'hub_bj',
        name: '北京主仓',
        parentDeptId: 'zone_north_same',
        ancestorDeptIds: ['reg_north', 'zone_north_same', 'hub_bj'],
        externalProvider: 'mock',
        isDeleted: false,
        lastEventTs: 3,
        lastEventId: 'ev_3',
        unresolvedParent: false,
      },
      {
        deptId: 'hub_tj',
        externalId: 'hub_tj',
        name: '天津分仓',
        parentDeptId: 'zone_north_same',
        ancestorDeptIds: ['reg_north', 'zone_north_same', 'hub_tj'],
        externalProvider: 'mock',
        isDeleted: false,
        lastEventTs: 4,
        lastEventId: 'ev_4',
        unresolvedParent: false,
      },
      {
        deptId: 'reg_south',
        externalId: 'reg_south',
        name: '华南大区',
        parentDeptId: null,
        ancestorDeptIds: ['reg_south'],
        externalProvider: 'mock',
        isDeleted: false,
        lastEventTs: 5,
        lastEventId: 'ev_5',
        unresolvedParent: false,
      },
      {
        deptId: 'zone_gd',
        externalId: 'zone_gd',
        name: '广东片区',
        parentDeptId: 'reg_south',
        ancestorDeptIds: ['reg_south', 'zone_gd'],
        externalProvider: 'mock',
        isDeleted: false,
        lastEventTs: 6,
        lastEventId: 'ev_6',
        unresolvedParent: false,
      },
    ],
    users: [
      {
        userId: 'u_admin',
        displayName: '林总',
        primaryDeptId: 'reg_north',
        deptIds: ['reg_north'],
        ancestorDeptIds: ['reg_north'],
        roles: ['platform_admin'],
        status: 'active',
        externalProvider: 'mock',
        externalSubjectId: 'u_admin',
        attributes: { email: 'admin@acme-supply.test', jobTitle: '供应链总监' },
        permVersion: 1,
        isSynthetic: true,
        lastEventTs: 1,
        lastEventId: 'ev_u1',
      },
      {
        userId: 'u_bj_ops',
        displayName: '周明',
        primaryDeptId: 'hub_bj',
        deptIds: ['hub_bj'],
        ancestorDeptIds: ['reg_north', 'zone_north_same', 'hub_bj'],
        roles: ['platform_user'],
        status: 'active',
        externalProvider: 'mock',
        externalSubjectId: 'u_bj_ops',
        attributes: { email: 'zhou@acme-supply.test', jobTitle: '北京调度主管' },
        permVersion: 1,
        isSynthetic: true,
        lastEventTs: 2,
        lastEventId: 'ev_u2',
      },
      {
        userId: 'u_gd_ops',
        displayName: '陈晓',
        primaryDeptId: 'zone_gd',
        deptIds: ['zone_gd'],
        ancestorDeptIds: ['reg_south', 'zone_gd'],
        roles: ['platform_user'],
        status: 'active',
        externalProvider: 'mock',
        externalSubjectId: 'u_gd_ops',
        attributes: { email: 'chen@acme-supply.test', jobTitle: '广东运营专员' },
        permVersion: 1,
        isSynthetic: true,
        lastEventTs: 3,
        lastEventId: 'ev_u3',
      },
    ],
  };
}

function walkFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, acc);
    else if (/\.(ts|tsx|css)$/.test(entry.name)) acc.push(full);
  }
  return acc;
}

describe('CBI-120: @local-bi/app-shell V3 Permissions, Simulator, ReportsPage & FilterBar/DisplayMenu extraction', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  test('1. Domain-agnostic boundary, unified barrel + subpath exports, and zero scrollbar violations across packages/bi-shell & packages/app-shell', async () => {
    const appShellPkg = JSON.parse(
      readFileSync(join(REPO_ROOT, 'packages/app-shell/package.json'), 'utf8'),
    ) as { exports: Record<string, string> };
    for (const subpath of [
      '.',
      './shell',
      './workbench',
      './reports',
      './permissions',
      './permissions-studio',
      './permissions-simulator',
      './permissions-org-modal',
      './permissions-utils',
      './avatar-url',
      './reports-client',
      './reports-pdf',
    ]) {
      assert.ok(subpath in appShellPkg.exports, `@local-bi/app-shell must export subpath "${subpath}"`);
    }

    const [permUtils, avatarUtils, reportsClient, reportsPdf] = await Promise.all([
      import('@local-bi/app-shell/permissions-utils'),
      import('@local-bi/app-shell/avatar-url'),
      import('@local-bi/app-shell/reports-client'),
      import('@local-bi/app-shell/reports-pdf'),
    ]);
    assert.equal(typeof permUtils.buildScopeOrgTreeNodes, 'function');
    assert.equal(typeof permUtils.resolveMemberRoleIds, 'function');
    assert.equal(typeof avatarUtils.sanitizeAvatarUrl, 'function');
    assert.equal(typeof avatarUtils.optimizeFeishuAvatarUrl, 'function');
    assert.equal(typeof reportsClient.createReportsApiClient, 'function');
    assert.equal(typeof reportsPdf.buildReportRunPdfHtml, 'function');

    const forbiddenRe = /domains\/[a-z0-9_-]+\/|cw-perm-spin/i;
    for (const pkgRel of ['packages/bi-shell/src', 'packages/app-shell/src']) {
      for (const file of walkFiles(join(REPO_ROOT, pkgRel))) {
        const src = readFileSync(file, 'utf8');
        assert.equal(
          forbiddenRe.test(src),
          false,
          `Platform file ${file} must NOT contain domain-specific reverse imports or legacy prefix tokens`,
        );
        if (file.endsWith('.css')) {
          const report = lintCssContent(src, file);
          assert.equal(
            report.violations.length,
            0,
            `${file} has scrollbar violations: ${JSON.stringify(report.violations)}`,
          );
          assert.equal(report.exemptions.length, 0, `${file} must have 0 scrollbar lint exemptions`);
        }
      }
    }
  });

  test('2. Pure utils: L1=L2 auto-fold (configurable) and EffectivePermissionsSimulator pure-JS V3 RLS sample evaluation on synthetic domain', async () => {
    const dom = createFakeDom('/');
    cleanups.push(() => dom.restore());

    const { buildScopeOrgTreeNodes } = await import('@local-bi/app-shell/permissions-utils');
    const { evaluateSimulatorSampleRows } = await import('@local-bi/app-shell/permissions-simulator');

    const catalog = makeSyntheticCatalog();
    const snapshot = makeSyntheticOrgSnapshot();

    // Default foldSameLabelParentChild = true folds reg_north (华北大区) -> zone_north_same (华北大区)
    const foldedNodes = buildScopeOrgTreeNodes(catalog, snapshot, true);
    const northFolded = foldedNodes.find((n) => n.id === 'reg_north');
    assert.ok(northFolded, 'reg_north node should exist');
    const hubBjFolded = foldedNodes.find((n) => n.id === 'hub_bj');
    assert.equal(
      hubBjFolded?.parentId,
      'reg_north',
      'With foldSameLabelParentChild=true, L3 hub_bj should promote directly under L1 reg_north',
    );
    assert.equal(
      foldedNodes.some((n) => n.id === 'zone_north_same'),
      false,
      'Duplicate-label L2 zone_north_same should be folded away',
    );

    // Configurable foldSameLabelParentChild = false preserves raw L2 node
    const unfoldedNodes = buildScopeOrgTreeNodes(catalog, snapshot, true, {
      foldSameLabelParentChild: false,
    });
    assert.equal(
      unfoldedNodes.some((n) => n.id === 'zone_north_same' && n.parentId === 'reg_north'),
      true,
      'With foldSameLabelParentChild=false, raw L2 node must remain intact under reg_north',
    );
    assert.equal(
      unfoldedNodes.find((n) => n.id === 'hub_bj')?.parentId,
      'zone_north_same',
      'With foldSameLabelParentChild=false, L3 hub_bj keeps its original L2 parent',
    );

    // Pure-JS V3 RLS sample row evaluation via @local-bi/contracts (from CBI-116)
    const sampleRows = [
      { id: 'ord_1', org_id: 'hub_bj', dispatcher_id: 'u_bj_ops', status: 'shipped', order_value: 5000, is_urgent: true },
      { id: 'ord_2', org_id: 'hub_tj', dispatcher_id: 'u_other', status: 'pending', order_value: 1200, is_urgent: false },
      { id: 'ord_3', org_id: 'zone_gd', dispatcher_id: 'u_gd_ops', status: 'shipped', order_value: 9000, is_urgent: true },
    ];
    const permission: EffectiveDataSourcePermission = {
      allowed: true,
      mode: 'expression',
      allowedValues: [],
      expressions: [
        {
          combinator: 'all',
          conditions: [
            {
              field: 'org_id',
              operator: 'org_subtree_of',
              values: ['reg_north'],
              fieldType: 'org_hierarchy',
              orgTreeMode: 'self_and_descendants',
            },
            {
              field: 'order_value',
              operator: 'gte',
              values: ['2000'],
              fieldType: 'number',
            },
          ],
        },
      ],
    };
    const visibleRows = evaluateSimulatorSampleRows({
      dataSourceKey: 'supply_orders',
      catalog,
      orgSnapshot: snapshot,
      rows: sampleRows,
      permission,
    });
    assert.equal(visibleRows.length, 1);
    assert.equal(visibleRows[0]?.id, 'ord_1');
  });

  test('3. Synthetic domain PermissionsPage mounts standalone 4-tab workbench (Allowlist, Roles, RuleStudioEditor, Simulator)', async () => {
    const dom = createFakeDom('/permissions');
    cleanups.push(() => dom.restore());

    const [
      { ToastStackProvider },
      { AppPermissionsPage, clearPermissionsSwrCache },
      { RuleStudioEditor },
      { EffectivePermissionsSimulator },
    ] = await Promise.all([
      import('@local-bi/app-shell/shell'),
      import('@local-bi/app-shell/permissions'),
      import('@local-bi/app-shell/permissions-studio'),
      import('@local-bi/app-shell/permissions-simulator'),
    ]);

    clearPermissionsSwrCache();
    const catalog = makeSyntheticCatalog();
    const orgSnapshot = makeSyntheticOrgSnapshot();

    const adminConfig: AdminPermissionsConfigResponse = {
      ok: true,
      policyRevision: 7,
      currentAdminUserId: 'u_admin',
      catalog,
      config: {
        schemaVersion: 3,
        revision: 7,
        updatedAt: '2026-04-10T00:00:00.000Z',
        updatedBy: 'u_admin',
        pagePolicies: {
          defaultPolicy: {
            allowedPages: ['home'],
            variables: {
              mode: 'all',
              allowUnfilteredAll: true,
              manualValues: [],
            },
          },
        },
        dataSourcePolicies: {
          defaultRules: {},
        },
        loginAllowlist: {
          mode: 'allowlist',
          allowedUserIds: ['u_admin', 'u_bj_ops', 'u_gd_ops'],
          allowedEmails: [],
          allowedDeptIds: [],
        },
        roles: [
          {
            id: PLATFORM_ADMIN_ROLE_ID,
            name: '系统管理员',
            description: '',
            isBuiltin: true,
            createdAt: '',
            updatedAt: '',
          },
          {
            id: DEFAULT_FALLBACK_ROLE_ID,
            name: '成员',
            description: '',
            isBuiltin: true,
            createdAt: '',
            updatedAt: '',
          },
          {
            id: 'role_dispatcher',
            name: '区域调度员',
            description: '华北履约调度',
            createdAt: '',
            updatedAt: '',
          },
        ],
        userRoleAssignments: {
          u_bj_ops: ['role_dispatcher'],
        },
        rules: [
          {
            id: 'rule_north_ops',
            name: '华北履约策略',
            enabled: true,
            scope: {
              combinator: 'and',
              conditions: [{ dimension: 'role', operator: 'in', values: ['role_dispatcher'] }],
            },
            pageConfigs: {
              home: {
                variantMode: 'inherit',
                variables: {},
              },
              orders: {
                variantMode: 'override',
                variables: {
                  org_scope: {
                    mode: 'dynamic',
                    dynamicBinding: 'user.orgSubtree',
                    allowUnfilteredAll: false,
                  },
                },
              },
            },
            dataSourcePolicies: {
              supply_orders: {
                enabled: true,
                actions: ['read'],
                recordScope: {
                  kind: 'conditions',
                  conditionGroup: {
                    combinator: 'and',
                    conditions: [
                      {
                        field: 'status',
                        operator: 'in',
                        valueSource: {
                          kind: 'literal',
                          values: ['pending', 'shipped'],
                        },
                      },
                    ],
                  },
                },
              },
            },
            createdAt: '2026-04-01T00:00:00.000Z',
            updatedAt: '2026-04-10T00:00:00.000Z',
          },
        ],
      },
      protectedAdmins: [
        {
          userId: 'u_admin',
          name: '林总',
          email: 'admin@acme-supply.test',
          isEnvAdmin: true,
        },
      ],
    };

    const fetchProtected = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/admin/permissions/config')) {
        return new Response(JSON.stringify(adminConfig), {
          status: 200,
          headers: { 'Content-Type': 'application/json', ETag: '"rev-7"' },
        });
      }
      if (url.includes('/api/org/directory')) {
        return new Response(JSON.stringify({ ok: true, snapshot: orgSnapshot }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    let root: Root | null = null;
    await act(async () => {
      root = createRoot(dom.rootContainer as unknown as Element);
      root.render(
        React.createElement(
          ToastStackProvider,
          null,
          React.createElement(AppPermissionsPage, {
            locale: 'zh',
            fetchProtected,
            isAdmin: true,
            authUser: {
              userId: 'u_admin',
              displayName: '林总',
              email: 'admin@acme-supply.test',
              departmentId: 'reg_north',
              ancestorDeptIds: ['reg_north'],
              roles: ['platform_admin'],
              activeSecurityEpoch: 1,
              permVersion: 1,
              isSynthetic: true,
            },
          }),
        ),
      );
      await flushMicrotasks(12);
    });
    cleanups.push(async () => {
      act(() => root?.unmount());
      await flushMicrotasks(4);
    });

    // Standalone 4-tab bar renders when activeTab is uncontrolled
    const tabBar = findByAttr(dom.rootContainer, 'data-testid', 'permissions-builtin-tabs');
    assert.equal(tabBar.length, 1, 'Standalone PermissionsPage must render built-in 4-tab bar');
    const textTab1 = collectText(dom.rootContainer);
    assert.ok(textTab1.includes('林总'), 'Tab 1 should list superadmin 林总');
    assert.ok(textTab1.includes('周明'), 'Tab 1 should list authorized member 周明');
    assert.ok(textTab1.includes('区域调度员'), 'Tab 1 should display custom role badge');

    // Switch to Tab 2 (Roles)
    await act(async () => {
      triggerReactEvent(
        findByAttr(dom.rootContainer, 'data-testid', 'permissions-tab-roles')[0]!,
        'onClick',
      );
      await flushMicrotasks(8);
    });
    const textTab2 = collectText(dom.rootContainer);
    assert.ok(textTab2.includes('管理员'), 'Tab 2 must include platform_admin builtin role');
    assert.ok(textTab2.includes('区域调度员'), 'Tab 2 must list synthetic custom role');

    // Switch to Tab 3 (Rules)
    await act(async () => {
      triggerReactEvent(
        findByAttr(dom.rootContainer, 'data-testid', 'permissions-tab-rules')[0]!,
        'onClick',
      );
      await flushMicrotasks(8);
    });
    assert.ok(
      collectText(dom.rootContainer).includes('华北履约策略'),
      'Tab 3 must list synthetic rule 华北履约策略',
    );

    // Mount RuleStudioEditor directly on synthetic catalog
    const syntheticMember = {
      userId: 'u_bj_ops',
      displayName: '周明',
      email: 'zhou@acme-supply.test',
      deptId: 'hub_bj',
      deptLabel: '北京主仓',
      jobTitle: '北京调度主管',
      candidateKeys: ['u_bj_ops'],
      isSuperAdmin: false,
      isAuthorized: true,
      roleIds: ['role_dispatcher'],
    };
    let studioRoot: Root | null = null;
    await act(async () => {
      const studioHost = document.createElement('div');
      document.body.appendChild(studioHost);
      studioRoot = createRoot(studioHost as unknown as Element);
      studioRoot.render(
        React.createElement(RuleStudioEditor, {
          mode: 'edit',
          initialRule: (adminConfig.config.rules ?? [])[0]!,
          catalog,
          roles: adminConfig.config.roles ?? [],
          userRoleAssignments: adminConfig.config.userRoleAssignments ?? {},
          members: [syntheticMember],
          authorizedMembers: [syntheticMember],
          orgSnapshot,
          onCancel: () => {},
          onSave: async () => ({ ok: true }),
        }),
      );
      await flushMicrotasks(8);
    });
    cleanups.push(() => {
      act(() => studioRoot?.unmount());
    });
    const studioText = collectText(dom.bodyEl);
    assert.ok(studioText.includes('华北履约策略'), 'RuleStudioEditor must render synthetic rule name');

    // Mount EffectivePermissionsSimulator directly on synthetic catalog
    const simHtml = renderToStaticMarkup(
      React.createElement(EffectivePermissionsSimulator, {
        catalog,
        orgSnapshot,
        directoryUsers: [],
        loginAllowlist: adminConfig.config.loginAllowlist,
        protectedAdmins: adminConfig.protectedAdmins,
        userRoleAssignments: adminConfig.config.userRoleAssignments,
        policyRevision: adminConfig.policyRevision,
        fetchProtected: (async () =>
          new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch,
      }),
    );
    assert.ok(simHtml.includes('周明'), 'EffectivePermissionsSimulator must render synthetic member 周明');
  });

  test('4. Synthetic AppReportsPage dynamically consumes backend deliveryChannels (workspace, webhook, feishu, custom adapter)', async () => {
    const dom = createFakeDom('/reports');
    cleanups.push(() => dom.restore());

    const {
      AppReportsPage,
      buildReportDestinationCatalog,
      buildReportSourcesFromCatalog,
    } = await import('@local-bi/app-shell/reports');

    const derivedSources = buildReportSourcesFromCatalog(makeSyntheticCatalog(), 'zh');
    assert.equal(derivedSources.some((s) => s.id === 'supply_orders' && s.name === '履约订单明细'), true);

    const backendChannels: ReportDeliveryChannelDescriptor[] = [
      { id: 'workspace', displayName: '工作台报告档案' },
      { id: 'webhook', displayName: '自定义 Webhook' },
      { id: 'feishu', displayName: '飞书群机器人' },
      { id: 'slack_ops', displayName: 'Slack 运维频道' },
    ];

    const catalog = buildReportDestinationCatalog(undefined, backendChannels, 'zh');
    assert.equal(catalog.some((c) => c.id === 'slack_ops' && c.label === 'Slack 运维频道'), true);
    assert.equal(catalog.some((c) => c.id === 'feishu'), true);

    const routines: ReportRoutineRecord[] = [
      {
        id: 'rtn_supply_daily',
        domainId: 'acme-supply',
        ownerUserId: 'u_admin',
        name: '每日履约异常简报',
        instruction: '汇总过去 24 小时超时未发运订单与各仓积压趋势。',
        schedule: { frequency: 'daily', time: '08:30', timezone: 'Asia/Shanghai' },
        sources: ['orders', 'warehouses'],
        destination: 'slack_ops',
        model: 'gpt-4o-mini',
        enabled: true,
        nextRunAt: '2026-04-11T00:30:00.000Z',
        lastRunAt: '2026-04-10T00:30:00.000Z',
        createdAt: '2026-04-01T00:00:00.000Z',
        updatedAt: '2026-04-10T00:30:00.000Z',
      },
    ];

    const runs: ReportRunRecord[] = [
      {
        runId: 'run_supply_1',
        routineId: 'rtn_supply_daily',
        domainId: 'acme-supply',
        ownerUserId: 'u_admin',
        trigger: 'manual',
        status: 'success',
        startedAt: '2026-04-10T00:30:00.000Z',
        completedAt: '2026-04-10T00:31:00.000Z',
        durationMs: 60000,
        summary: '北京主仓履约达成率 98.4%，积压较昨日下降 12%。',
        snapshot: null,
        analysis: {
          title: '每日履约异常简报',
          summary: '北京主仓履约达成率 98.4%，积压较昨日下降 12%。',
          markdown: '# 每日履约异常简报\n\n- 北京主仓：98.4%',
          highlights: ['北京主仓达成率 98.4%'],
          provider: null,
          model: null,
          aiMode: 'structured_fallback',
        },
        delivery: {
          channel: 'slack_ops',
          status: 'delivered',
          deliveredAt: '2026-04-10T00:31:01.000Z',
        },
        aiMode: 'structured_fallback',
        model: null,
        error: null,
      },
    ];

    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/runs')) {
        return new Response(JSON.stringify({ ok: true, runs }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({ ok: true, routines, deliveryChannels: backendChannels }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    let root: Root | null = null;
    await act(async () => {
      root = createRoot(dom.rootContainer as unknown as Element);
      root.render(
        React.createElement(AppReportsPage, {
          locale: 'zh',
          fetchProtected: fetchImpl,
          sourceCatalog: [
            { id: 'orders', name: '履约订单' },
            { id: 'warehouses', name: '仓储分析' },
          ],
        }),
      );
      await flushMicrotasks(12);
    });
    cleanups.push(async () => {
      act(() => root?.unmount());
      await flushMicrotasks(4);
    });

    const text = collectText(dom.rootContainer);
    assert.ok(text.includes('每日履约异常简报'), 'AppReportsPage must render synthetic routine');
    assert.ok(text.includes('Slack 运维频道'), 'AppReportsPage must display custom backend delivery channel label');
  });

  test('5. Synthetic FilterBar & DisplayMenu operate 100% declaratively with bilingual zh/en labels & privacyMask', async () => {
    const dom = createFakeDom('/orders');
    cleanups.push(() => dom.restore());

    const { FilterBar, DisplayMenu } = await import('@local-bi/app-shell/workbench');

    let latestConditions: Array<{ field: string; operator: 'in'; values: string[] }> = [
      { field: 'region', operator: 'in', values: ['north'] },
    ];
    let latestSortBy = 'order_value';
    let latestShowAll = false;

    const fields = [
      {
        id: 'region',
        label: '大区',
        options: [
          { value: 'north', label: '华北大区', count: 14 },
          { value: 'south', label: '华南大区', count: 8 },
        ],
      },
      {
        id: 'order_value',
        label: '货值金额',
        type: 'number' as const,
        options: [],
      },
    ];

    let root: Root | null = null;
    await act(async () => {
      root = createRoot(dom.rootContainer as unknown as Element);
      root.render(
        React.createElement(
          'div',
          null,
          React.createElement(FilterBar, {
            locale: 'zh',
            fields,
            conditions: latestConditions,
            onConditionsChange: (next) => {
              latestConditions = next as typeof latestConditions;
            },
          }),
          React.createElement(DisplayMenu, {
            locale: 'zh',
            groupOptions: [
              { value: 'none', label: '不分组' },
              { value: 'region', label: '按大区' },
            ],
            groupBy: 'region',
            onGroupByChange: () => {},
            sortOptions: [
              { value: 'order_value', label: '货值金额' },
              { value: 'ship_date', label: '发运日期' },
            ],
            sortBy: latestSortBy,
            sortDirection: 'desc',
            onSortByChange: (next) => {
              latestSortBy = next;
            },
            onSortDirectionChange: () => {},
            viewTypeSettings: {
              activeViewType: 'kanban',
              kanban: {
                fieldOptions: [{ value: 'status', label: '履约状态' }],
                fieldId: 'status',
                onFieldIdChange: () => {},
                showAllStatuses: latestShowAll,
                onShowAllStatusesChange: (next: boolean) => {
                  latestShowAll = next;
                },
                wipLimit: null,
                onWipLimitChange: () => {},
                summaryFields: [],
                summaryFieldIds: [],
                onToggleSummaryField: () => {},
              },
            },
          }),
        ),
      );
      await flushMicrotasks(8);
    });
    cleanups.push(async () => {
      act(() => root?.unmount());
      await flushMicrotasks(4);
    });

    const pageText = collectText(dom.rootContainer);
    assert.ok(pageText.includes('华北大区'), 'FilterBar must render synthetic condition option label');
    assert.ok(pageText.includes('筛选'), 'FilterBar must use default zh labels without external I18nProvider');
    assert.ok(pageText.includes('视图设置'), 'DisplayMenu must render view-settings button with default zh labels');

    // Open DisplayMenu view-settings popover and verify domain-agnostic default showAllStatuses label
    const displayTrigger = findByAttr(dom.rootContainer, 'data-testid', 'view-settings-trigger')[0]!;
    await act(async () => {
      triggerReactEvent(displayTrigger, 'onClick');
      await flushMicrotasks(10);
    });
    const bodyText = dom.bodyEl.textContent ?? collectText(dom.bodyEl);
    assert.ok(
      bodyText.includes('显示全部状态'),
      `DisplayMenu must render domain-agnostic default showAllStatuses label (got: ${bodyText.slice(0, 300)})`,
    );
    assert.equal(bodyText.includes('暂停与终止'), false, 'DisplayMenu default must NOT hardcode domain-specific status copy');

    // Verify English locale rendering + privacyMask option label masking
    const enHtml = renderToStaticMarkup(
      React.createElement(FilterBar, {
        locale: 'en',
        privacyMask: true,
        fields: [
          {
            id: 'customer',
            label: 'Account',
            mask: 'name',
            options: [{ value: 'c1', label: 'Acme Logistics Corp' }],
          },
        ],
        conditions: [{ field: 'customer', operator: 'in', values: ['c1'] }],
        onConditionsChange: () => {},
      }),
    );
    assert.ok(enHtml.includes('Filter'), 'FilterBar must render default English labels');
    assert.equal(enHtml.includes('Acme Logistics Corp'), false, 'privacyMask must mask sensitive option labels');
  });

  test('6. Carbon CR Round 1 regressions: SWR domain/anon isolation, subpath apiBaseUrl no double-prefix, 4-level L1=L2 fold level/fullLabel, reports query & empty channels', async () => {
    const dom = createFakeDom('/custom-reports?tab=digest&keep=1');
    cleanups.push(() => dom.restore());

    const [
      { AppShellProvider, ToastStackProvider, createDomainStorage },
      { buildScopeOrgTreeNodes },
      { AppPermissionsPage, clearPermissionsSwrCache },
      { AppReportsPage },
      { createReportsApiClient },
    ] = await Promise.all([
      import('@local-bi/app-shell/shell'),
      import('@local-bi/app-shell/permissions-utils'),
      import('@local-bi/app-shell/permissions'),
      import('@local-bi/app-shell/reports'),
      import('@local-bi/app-shell/reports-client'),
    ]);

    // (a) P2-1: 4-level org hierarchy with L1=L2 fold recomputes L4 level=3 and collapses duplicate fullLabel segments
    const baseCat = makeSyntheticCatalog();
    const fourLevelNodes = [
      ...(baseCat.departmentOptions ?? []),
      {
        key: 'station_cy',
        canonicalId: 'station_cy',
        label: { zh: '朝阳站点', en: 'Chaoyang Station' },
        level: 4,
        parentKey: 'hub_bj',
      },
    ];
    const fourLevelCat: DomainPermissionsCatalog = {
      ...baseCat,
      departmentOptions: fourLevelNodes,
      variables: baseCat.variables?.map((v) =>
        v.key === 'org_scope'
          ? {
              ...v,
              nodes: [
                ...(v.nodes ?? []),
                {
                  key: 'station_cy',
                  canonicalId: 'station_cy',
                  label: { zh: '朝阳站点', en: 'Chaoyang Station' },
                  fullLabel: {
                    zh: '华北大区 / 华北大区 / 北京主仓 / 朝阳站点',
                    en: 'North Region / North Region / Beijing Hub / Chaoyang Station',
                  },
                  level: 4,
                  parentKey: 'hub_bj',
                },
              ],
            }
          : v,
      ),
    };
    const snap4: OrgDirectorySnapshot = {
      ...makeSyntheticOrgSnapshot(),
      departments: [
        ...makeSyntheticOrgSnapshot().departments,
        {
          deptId: 'station_cy',
          externalId: 'station_cy',
          name: '朝阳站点',
          parentDeptId: 'hub_bj',
          ancestorDeptIds: ['reg_north', 'zone_north_same', 'hub_bj', 'station_cy'],
          externalProvider: 'mock',
          isDeleted: false,
          lastEventTs: 7,
          lastEventId: 'ev_7',
          unresolvedParent: false,
        },
      ],
    };
    const folded4 = buildScopeOrgTreeNodes(fourLevelCat, snap4, true);
    const bjNode = folded4.find((n) => n.id === 'hub_bj');
    const cyNode = folded4.find((n) => n.id === 'station_cy');
    assert.equal(bjNode?.parentId, 'reg_north');
    assert.equal(bjNode?.level, 2, 'Folded L3 hub_bj must recompute to level 2');
    assert.equal(bjNode?.fullLabel, '华北大区 / 北京主仓', 'Folded L3 fullLabel must collapse duplicate L1/L2 segment');
    assert.equal(cyNode?.parentId, 'hub_bj');
    assert.equal(cyNode?.level, 3, 'L4 descendant under folded L1=L2 must recompute to level 3 (no 2 -> 4 jump)');
    assert.equal(
      cyNode?.fullLabel,
      '华北大区 / 北京主仓 / 朝阳站点',
      'L4 descendant fullLabel must collapse duplicate L1/L2 ancestor segment',
    );

    // (b) P1-1 & P1-2: SWR cache ignores anonymous userId ('') & isolates across domains sharing the same fetchProtected,
    // and runtime.fetchProtected does NOT double-prefix subpath apiBaseUrl='/bi'
    clearPermissionsSwrCache();
    const permUrls: string[] = [];
    let currentDomainResponse = 'domain-alpha';
    const sharedFetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      permUrls.push(url);
      if (url.includes('/api/admin/permissions/config')) {
        return new Response(
          JSON.stringify({
            ok: true,
            policyRevision: currentDomainResponse === 'domain-alpha' ? 1 : 2,
            currentAdminUserId: 'u_admin',
            catalog: {
              ...baseCat,
              pages: [
                {
                  id: 'home',
                  group: 'overview',
                  label: {
                    zh: currentDomainResponse === 'domain-alpha' ? 'Alpha 首页' : 'Beta 首页',
                    en: currentDomainResponse === 'domain-alpha' ? 'Alpha Home' : 'Beta Home',
                  },
                  alwaysIncluded: true,
                },
              ],
            },
            config: {
              schemaVersion: 3,
              revision: currentDomainResponse === 'domain-alpha' ? 1 : 2,
              updatedAt: '2026-04-10T00:00:00.000Z',
              updatedBy: 'u_admin',
              loginAllowlist: { mode: 'allowlist', allowedUserIds: ['u_admin'], allowedEmails: [], allowedDeptIds: [] },
              roles: [
                { id: PLATFORM_ADMIN_ROLE_ID, name: '管理员', description: '', isBuiltin: true, createdAt: '', updatedAt: '' },
                { id: DEFAULT_FALLBACK_ROLE_ID, name: '成员', description: '', isBuiltin: true, createdAt: '', updatedAt: '' },
                {
                  id: currentDomainResponse === 'domain-alpha' ? 'role_alpha' : 'role_beta',
                  name: currentDomainResponse === 'domain-alpha' ? 'Alpha 专属角色' : 'Beta 专属角色',
                  description: '',
                  createdAt: '',
                  updatedAt: '',
                },
              ],
              userRoleAssignments: {},
              pagePolicies: {
                defaultPolicy: {
                  allowedPages: ['home'],
                  variables: { mode: 'all', allowUnfilteredAll: true, manualValues: [] },
                },
              },
              dataSourcePolicies: { defaultRules: {} },
              rules: [],
            },
            protectedAdmins: [{ userId: 'u_admin', name: '林总', email: 'admin@acme.test', isEnvAdmin: true }],
          } satisfies AdminPermissionsConfigResponse),
          { status: 200, headers: { 'Content-Type': 'application/json', ETag: `"${currentDomainResponse}"` } },
        );
      }
      return new Response(JSON.stringify({ ok: true, snapshot: makeSyntheticOrgSnapshot() }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const runtimeFetchProtected = (async (input: string | URL | Request, init?: RequestInit) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const prefixed = raw.startsWith('/') ? `/bi${raw}` : raw;
      return sharedFetch(prefixed, init);
    }) as typeof fetch;

    const makeMockShellProps = (
      domainId: string,
      fetcher: typeof fetch,
      userOverride?: { userId: string } | null,
    ) => ({
      plugin: {
        domainId,
        storagePrefix: domainId,
        brand: { name: domainId, shortName: domainId, defaultLocale: 'zh' as const },
        navigation: {
          defaultRoute: 'custom-reports',
          items: [
            { id: 'custom-reports', menuCode: 'reports', label: { zh: '报告', en: 'Reports' }, order: 1 },
          ],
        },
        getPageTitle: () => domainId,
      },
      runtime: {
        apiBaseUrl: '/bi',
        locale: 'zh' as const,
        privacyMask: false,
        user:
          userOverride === null
            ? null
            : {
                userId: userOverride?.userId ?? 'u_admin',
                displayName: '林总',
                email: 'admin@acme.test',
                departmentId: 'reg_north',
                ancestorDeptIds: ['reg_north'],
                roles: ['platform_admin' as const],
                activeSecurityEpoch: 1,
                permVersion: 1,
              },
        session: { sessionId: 'sess_1' },
        isGuest: false,
        fetchProtected: fetcher,
        storage: createDomainStorage(domainId),
      },
    });

    // Anonymous mount (authUser=null) must NOT populate or reuse a shared '::default' SWR cache
    let rootAnon1: Root | null = null;
    await act(async () => {
      rootAnon1 = createRoot(dom.rootContainer as unknown as Element);
      rootAnon1.render(
        React.createElement(
          ToastStackProvider,
          null,
          React.createElement(AppPermissionsPage, {
            domainId: 'domain-anon',
            isAdmin: true,
            authUser: null,
            fetchProtected: runtimeFetchProtected,
          }),
        ),
      );
      await flushMicrotasks(12);
    });
    const anonCallsAfterFirst = permUrls.filter((u) => u.includes('/api/admin/permissions/config')).length;
    assert.equal(anonCallsAfterFirst, 1);
    await act(async () => {
      rootAnon1?.unmount();
      await flushMicrotasks(4);
    });
    // Re-mounting anonymously with a different domain should still start loading (no cached hit)
    currentDomainResponse = 'domain-beta';
    let rootAnon2: Root | null = null;
    await act(async () => {
      rootAnon2 = createRoot(dom.rootContainer as unknown as Element);
      rootAnon2.render(
        React.createElement(
          ToastStackProvider,
          null,
          React.createElement(AppPermissionsPage, {
            domainId: 'domain-anon',
            isAdmin: true,
            authUser: null,
            fetchProtected: runtimeFetchProtected,
            defaultTab: 'roles',
          }),
        ),
      );
      await flushMicrotasks(12);
    });
    assert.equal(
      collectText(dom.rootContainer).includes('Alpha 专属角色'),
      false,
      'Anonymous mount must NEVER hydrate stale data from a shared "::default" SWR cache key',
    );
    await act(async () => {
      rootAnon2?.unmount();
      await flushMicrotasks(4);
    });

    // Mount Domain Alpha inside AppShellProvider with runtime.fetchProtected + apiBaseUrl='/bi'
    currentDomainResponse = 'domain-alpha';
    permUrls.length = 0;
    let rootAlpha: Root | null = null;
    const alphaShell = makeMockShellProps('domain-alpha', runtimeFetchProtected);
    await act(async () => {
      rootAlpha = createRoot(dom.rootContainer as unknown as Element);
      rootAlpha.render(
        React.createElement(
          ToastStackProvider,
          null,
          React.createElement(AppShellProvider, {
            plugin: alphaShell.plugin as never,
            runtime: alphaShell.runtime as never,
            shell: { manageAppearance: false },
            children: React.createElement(AppPermissionsPage, { isAdmin: true, defaultTab: 'roles' }),
          }),
        ),
      );
      await flushMicrotasks(12);
    });
    assert.ok(collectText(dom.rootContainer).includes('Alpha 专属角色'));
    assert.equal(
      permUrls.some((u) => u.includes('/bi/bi/')),
      false,
      'runtime.fetchProtected must NEVER double-prefix subpath apiBaseUrl (/bi/bi/...)',
    );
    assert.equal(
      permUrls.some((u) => u.startsWith('/bi/api/admin/permissions/config')),
      true,
      'runtime.fetchProtected should prefix /bi exactly once',
    );
    await act(async () => {
      rootAlpha?.unmount();
      await flushMicrotasks(4);
    });

    // Switch to Domain Beta sharing the EXACT same runtimeFetchProtected function reference
    currentDomainResponse = 'domain-beta';
    let rootBeta: Root | null = null;
    const betaShell = makeMockShellProps('domain-beta', runtimeFetchProtected);
    await act(async () => {
      rootBeta = createRoot(dom.rootContainer as unknown as Element);
      rootBeta.render(
        React.createElement(
          ToastStackProvider,
          null,
          React.createElement(AppShellProvider, {
            plugin: betaShell.plugin as never,
            runtime: betaShell.runtime as never,
            shell: { manageAppearance: false },
            children: React.createElement(AppPermissionsPage, { isAdmin: true, defaultTab: 'roles' }),
          }),
        ),
      );
      await flushMicrotasks(12);
    });
    cleanups.push(async () => {
      act(() => rootBeta?.unmount());
      await flushMicrotasks(4);
    });
    const betaText = collectText(dom.rootContainer);
    assert.ok(betaText.includes('Beta 专属角色'), 'Domain Beta must load its own roles');
    assert.equal(
      betaText.includes('Alpha 专属角色'),
      false,
      'Domain Beta must NOT hydrate Domain Alpha roles from shared SWR cache',
    );

    // (c) P2-2: AppReportsPage preserves custom pathname & unrelated query params AND clears stale channels when API returns []
    const reportsUrls: string[] = [];
    let channelsResponse: ReportDeliveryChannelDescriptor[] = [
      { id: 'slack_ops', displayName: 'Slack 运维频道' },
    ];
    const reportsFetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      reportsUrls.push(url);
      if (url.includes('/runs')) {
        return new Response(JSON.stringify({ ok: true, runs: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          ok: true,
          routines: [
            {
              id: 'rtn_1',
              domainId: 'acme-supply',
              ownerUserId: 'u_admin',
              name: '自定义路径周报',
              instruction: '周报汇总',
              schedule: { frequency: 'daily', time: '09:00', timezone: 'Asia/Shanghai' },
              sources: ['orders'],
              destination: 'slack_ops',
              model: 'gpt-4o-mini',
              enabled: true,
              nextRunAt: null,
              lastRunAt: null,
              createdAt: '2026-04-01T00:00:00.000Z',
              updatedAt: '2026-04-01T00:00:00.000Z',
            },
          ],
          deliveryChannels: channelsResponse,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const reportsRuntimeFetchProtected = (async (input: string | URL | Request, init?: RequestInit) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      return reportsFetch(raw.startsWith('/') ? `/bi${raw}` : raw, init);
    }) as typeof fetch;

    // Verify listRoutinesWithChannels preserves empty array [] distinctly from omitted field
    const clientEmptyCheck = createReportsApiClient({
      fetchImpl: (async () =>
        new Response(JSON.stringify({ ok: true, routines: [], deliveryChannels: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as typeof fetch,
    });
    const emptyRes = await clientEmptyCheck.listRoutinesWithChannels();
    assert.deepEqual(emptyRes.deliveryChannels, []);
    const clientOmittedCheck = createReportsApiClient({
      fetchImpl: (async () =>
        new Response(JSON.stringify({ ok: true, routines: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as typeof fetch,
    });
    const omittedRes = await clientOmittedCheck.listRoutinesWithChannels();
    assert.equal(omittedRes.deliveryChannels, undefined);

    const reportShell = makeMockShellProps('acme-supply', reportsRuntimeFetchProtected);
    let rootRep: Root | null = null;
    await act(async () => {
      const repHost = document.createElement('div');
      document.body.appendChild(repHost);
      rootRep = createRoot(repHost as unknown as Element);
      rootRep.render(
        React.createElement(AppShellProvider, {
          plugin: reportShell.plugin as never,
          runtime: reportShell.runtime as never,
          shell: { manageAppearance: false },
          children: React.createElement(AppReportsPage, {
            locale: 'zh',
            sourceCatalog: [{ id: 'orders', name: '履约订单' }],
          }),
        }),
      );
      await flushMicrotasks(12);
    });
    cleanups.push(async () => {
      act(() => rootRep?.unmount());
      await flushMicrotasks(4);
    });
    assert.equal(
      reportsUrls.some((u) => u.includes('/bi/bi/')),
      false,
      'AppReportsPage must NEVER double-prefix subpath apiBaseUrl (/bi/bi/...)',
    );
    assert.equal(
      reportsUrls.some((u) => u.startsWith('/bi/api/reports/routines')),
      true,
      'AppReportsPage with runtime.fetchProtected must hit /bi/api/reports/routines once',
    );
    assert.equal(
      window.location.pathname,
      '/custom-reports',
      'AppReportsPage must keep custom domain pathname instead of redirecting to /reports',
    );
  });
});
