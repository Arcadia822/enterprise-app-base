import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, test } from 'node:test';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  AuthProvidersResponse,
  AuthUserIdentity,
  BiDomainPlugin,
  BiShellRuntimeContext,
  PlatformStatusResponse,
  SavedViewRecord,
} from '@local-bi/contracts';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

interface FakeElement {
  nodeType: number;
  tagName: string;
  nodeName: string;
  ownerDocument: FakeDocument;
  parentNode: FakeElement | null;
  childNodes: FakeElement[];
  children: FakeElement[];
  style: Record<string, unknown> & {
    setProperty(name: string, value: string): void;
    removeProperty(name: string): void;
    getPropertyValue(name: string): string;
  };
  attributes: Map<string, string>;
  listeners: Map<string, Set<(event: unknown) => void>>;
  textContent: string;
  disabled?: boolean;
  value?: string;
  className: string;
  dataset: Record<string, string>;
  scrollTop: number;
  scrollLeft: number;
  scrollHeight: number;
  scrollWidth: number;
  clientHeight: number;
  clientWidth: number;
  readonly firstChild: FakeElement | null;
  readonly lastChild: FakeElement | null;
  readonly firstElementChild: FakeElement | null;
  readonly lastElementChild: FakeElement | null;
  readonly parentElement: FakeElement | null;
  insertAdjacentElement(pos: string, node: FakeElement): FakeElement;
  remove(): void;
  querySelector(selector: string): FakeElement | null;
  querySelectorAll(selector: string): FakeElement[];
  closest(selector: string): FakeElement | null;
  matches(selector: string): boolean;
  appendChild(child: FakeElement): FakeElement;
  insertBefore(child: FakeElement, ref: FakeElement | null): FakeElement;
  removeChild(child: FakeElement): FakeElement;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  removeAttribute(name: string): void;
  hasAttribute(name: string): boolean;
  toggleAttribute(name: string, force?: boolean): boolean;
  addEventListener(type: string, fn: (event: unknown) => void): void;
  removeEventListener(type: string, fn: (event: unknown) => void): void;
  dispatchEvent(event: { type: string; bubbles?: boolean; target?: unknown }): boolean;
  contains(other: FakeElement | null): boolean;
  focus(): void;
  blur(): void;
  select?(): void;
  setSelectionRange?(): void;
  getBoundingClientRect(): {
    top: number;
    left: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
    x: number;
    y: number;
    toJSON(): object;
  };
}

interface FakeDocument {
  nodeType: number;
  defaultView: unknown;
  documentElement: FakeElement;
  head: FakeElement;
  body: FakeElement;
  activeElement: FakeElement | null;
  visibilityState: string;
  title: string;
  createElement(tag: string): FakeElement;
  createElementNS(_ns: string, tag: string): FakeElement;
  createTextNode(text: string): FakeElement;
  createComment(text: string): FakeElement;
  createRange(): {
    selectNodeContents(node: FakeElement): void;
  };
  createTreeWalker(
    root: FakeElement,
    whatToShow?: number,
    filter?: { acceptNode?: (node: FakeElement) => number },
  ): { nextNode(): FakeElement | null };
  querySelector(selector: string): FakeElement | null;
  querySelectorAll(selector: string): FakeElement[];
  execCommand(cmd: string): boolean;
  addEventListener(type: string, fn: (event: unknown) => void): void;
  removeEventListener(type: string, fn: (event: unknown) => void): void;
  dispatchEvent(event: { type: string }): boolean;
  contains(node: FakeElement | null): boolean;
}

function matchesSimpleSelector(el: FakeElement, selector: string): boolean {
  if (el.nodeType !== 1) return false;
  const parts = selector.split(',').map((s) => s.trim()).filter(Boolean);
  for (const part of parts) {
    if (part === '*') return true;
    const attrMatch = /^\[([^=\]]+)(?:=["']?([^"'\]]*)["']?)?\]$/.exec(part);
    if (attrMatch) {
      const [, attr, expected] = attrMatch;
      if (!attr) continue;
      if (expected === undefined) {
        if (el.hasAttribute(attr)) return true;
      } else if (el.getAttribute(attr) === expected) {
        return true;
      }
      continue;
    }
    if (el.tagName.toLowerCase() === part.toLowerCase()) {
      return true;
    }
  }
  return false;
}

function collectMatching(root: FakeElement, selector: string, out: FakeElement[] = []): FakeElement[] {
  for (const child of root.childNodes) {
    if (matchesSimpleSelector(child, selector)) {
      out.push(child);
    }
    collectMatching(child, selector, out);
  }
  return out;
}

function createFakeElement(tag: string, ownerDocument: FakeDocument, nodeType = 1): FakeElement {
  const el: FakeElement = {
    nodeType,
    tagName: nodeType === 1 ? tag.toUpperCase() : '',
    nodeName: nodeType === 1 ? tag.toUpperCase() : tag,
    ownerDocument,
    parentNode: null,
    childNodes: [],
    children: [],
    style: {
      setProperty(name: string, value: string) {
        this[name] = value;
      },
      removeProperty(name: string) {
        delete this[name];
      },
      getPropertyValue(name: string) {
        return typeof this[name] === 'string' ? (this[name] as string) : '';
      },
    },
    attributes: new Map<string, string>(),
    listeners: new Map<string, Set<(event: unknown) => void>>(),
    textContent: '',
    className: '',
    dataset: {},
    scrollTop: 0,
    scrollLeft: 0,
    scrollHeight: 0,
    scrollWidth: 0,
    clientHeight: 600,
    clientWidth: 1000,
    get firstChild() {
      return el.childNodes[0] ?? null;
    },
    get lastChild() {
      return el.childNodes[el.childNodes.length - 1] ?? null;
    },
    get firstElementChild() {
      return el.childNodes.find((n) => n.nodeType === 1) ?? null;
    },
    get lastElementChild() {
      for (let i = el.childNodes.length - 1; i >= 0; i -= 1) {
        if (el.childNodes[i]?.nodeType === 1) return el.childNodes[i]!;
      }
      return null;
    },
    get parentElement() {
      return el.parentNode && el.parentNode.nodeType === 1 ? el.parentNode : null;
    },
    insertAdjacentElement(pos: string, node: FakeElement) {
      if (pos === 'beforeend' || pos === 'afterbegin') {
        el.appendChild(node);
      }
      return node;
    },
    remove() {
      if (el.parentNode) {
        el.parentNode.removeChild(el);
      }
    },
    querySelector(selector: string) {
      return collectMatching(el, selector)[0] ?? null;
    },
    querySelectorAll(selector: string) {
      return collectMatching(el, selector);
    },
    closest(selector: string) {
      let cur: FakeElement | null = el;
      while (cur) {
        if (matchesSimpleSelector(cur, selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    },
    matches(selector: string) {
      return matchesSimpleSelector(el, selector);
    },
    appendChild(child: FakeElement) {
      if (child.parentNode) {
        child.parentNode.removeChild(child);
      }
      child.parentNode = el;
      el.childNodes.push(child);
      if (child.nodeType === 1) {
        el.children.push(child);
      }
      return child;
    },
    insertBefore(child: FakeElement, ref: FakeElement | null) {
      if (!ref) return el.appendChild(child);
      if (child.parentNode) {
        child.parentNode.removeChild(child);
      }
      child.parentNode = el;
      const idx = el.childNodes.indexOf(ref);
      if (idx >= 0) {
        el.childNodes.splice(idx, 0, child);
      } else {
        el.childNodes.push(child);
      }
      el.children = el.childNodes.filter((n) => n.nodeType === 1);
      return child;
    },
    removeChild(child: FakeElement) {
      const idx = el.childNodes.indexOf(child);
      if (idx >= 0) el.childNodes.splice(idx, 1);
      const cIdx = el.children.indexOf(child);
      if (cIdx >= 0) el.children.splice(cIdx, 1);
      child.parentNode = null;
      return child;
    },
    setAttribute(name: string, value: string) {
      el.attributes.set(name, String(value));
      if (name === 'class') el.className = String(value);
      if (name === 'value') el.value = String(value);
      if (name === 'disabled') el.disabled = true;
      if (name.startsWith('data-')) {
        const key = name
          .slice(5)
          .replace(/-([a-z])/g, (_m, ch: string) => ch.toUpperCase());
        el.dataset[key] = String(value);
      }
    },
    getAttribute(name: string) {
      if (name === 'class') return el.className || el.attributes.get(name) || null;
      return el.attributes.get(name) ?? null;
    },
    removeAttribute(name: string) {
      el.attributes.delete(name);
      if (name === 'disabled') el.disabled = false;
    },
    hasAttribute(name: string) {
      return el.attributes.has(name);
    },
    toggleAttribute(name: string, force?: boolean) {
      const next = force !== undefined ? Boolean(force) : !el.attributes.has(name);
      if (next) {
        el.setAttribute(name, '');
      } else {
        el.removeAttribute(name);
      }
      return next;
    },
    addEventListener(type: string, fn: (event: unknown) => void) {
      let set = el.listeners.get(type);
      if (!set) {
        set = new Set();
        el.listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (event: unknown) => void) {
      el.listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event: { type: string; bubbles?: boolean; target?: unknown }) {
      const ev = {
        ...event,
        target: event.target ?? el,
        currentTarget: el,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {},
      };
      let cur: FakeElement | null = el;
      while (cur) {
        ev.currentTarget = cur;
        for (const fn of Array.from(cur.listeners.get(event.type) ?? [])) {
          fn(ev);
        }
        if (event.bubbles === false) break;
        cur = cur.parentNode;
      }
      return !ev.defaultPrevented;
    },
    contains(other: FakeElement | null) {
      let cur = other;
      while (cur) {
        if (cur === el) return true;
        cur = cur.parentNode;
      }
      return false;
    },
    focus() {
      ownerDocument.activeElement = el;
    },
    blur() {
      if (ownerDocument.activeElement === el) {
        ownerDocument.activeElement = ownerDocument.body;
      }
    },
    select() {},
    setSelectionRange() {},
    getBoundingClientRect() {
      return {
        top: 0,
        left: 0,
        right: 120,
        bottom: 32,
        width: 120,
        height: 32,
        x: 0,
        y: 0,
        toJSON() {
          return {};
        },
      };
    },
  };
  return el;
}

class MemoryStorage implements Storage {
  private readonly map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  clear() {
    this.map.clear();
  }
  getItem(k: string) {
    return this.map.get(k) ?? null;
  }
  key(i: number) {
    return Array.from(this.map.keys())[i] ?? null;
  }
  removeItem(k: string) {
    this.map.delete(k);
  }
  setItem(k: string, v: string) {
    this.map.set(k, v);
  }
}

interface DomHarness {
  document: FakeDocument;
  body: FakeElement;
  rootContainer: FakeElement;
  window: Record<string, unknown>;
  clipboardWrites: string[];
  cleanup: () => void;
}

function installDomHarness(options: { readonly href?: string; readonly clipboardWrites?: string[] } = {}): DomHarness {
  const g = globalThis as Record<string, unknown>;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const setGlobal = (key: string, val: unknown) => {
    if (!saved.has(key)) {
      saved.set(key, Object.getOwnPropertyDescriptor(g, key));
    }
    Object.defineProperty(g, key, {
      configurable: true,
      writable: true,
      value: val,
    });
  };

  const clipboardWrites = options.clipboardWrites ?? [];
  const docListeners = new Map<string, Set<(ev: unknown) => void>>();
  const winListeners = new Map<string, Set<(ev: unknown) => void>>();

  const fakeDoc: FakeDocument = {
    nodeType: 9,
    defaultView: null,
    documentElement: null as unknown as FakeElement,
    head: null as unknown as FakeElement,
    body: null as unknown as FakeElement,
    activeElement: null,
    visibilityState: 'visible',
    title: '',
    createElement(tag: string) {
      return createFakeElement(tag, fakeDoc, 1);
    },
    createElementNS(_ns: string, tag: string) {
      return createFakeElement(tag, fakeDoc, 1);
    },
    createTextNode(text: string) {
      const node = createFakeElement('#text', fakeDoc, 3);
      node.textContent = text;
      return node;
    },
    createComment(text: string) {
      const node = createFakeElement('#comment', fakeDoc, 8);
      node.textContent = text;
      return node;
    },
    createRange() {
      return {
        selectNodeContents() {},
      };
    },
    createTreeWalker(
      root: FakeElement,
      _whatToShow?: number,
      filter?: { acceptNode?: (node: FakeElement) => number },
    ) {
      const nodes: FakeElement[] = [];
      const walk = (n: FakeElement) => {
        for (const child of n.childNodes) {
          if (child.nodeType === 1) {
            const verdict = filter?.acceptNode ? filter.acceptNode(child) : 1;
            if (verdict === 1) {
              nodes.push(child);
            }
            if (verdict !== 2) {
              walk(child);
            }
          }
        }
      };
      walk(root);
      let idx = 0;
      return {
        nextNode() {
          if (idx >= nodes.length) return null;
          const next = nodes[idx]!;
          idx += 1;
          return next;
        },
      };
    },
    querySelector(selector: string) {
      return fakeDoc.body.querySelector(selector);
    },
    querySelectorAll(selector: string) {
      return fakeDoc.body.querySelectorAll(selector);
    },
    execCommand(cmd: string) {
      if (cmd === 'copy') {
        const active = fakeDoc.activeElement;
        if (active && typeof active.value === 'string') {
          clipboardWrites.push(active.value);
          return true;
        }
      }
      return false;
    },
    addEventListener(type: string, fn: (event: unknown) => void) {
      let set = docListeners.get(type);
      if (!set) {
        set = new Set();
        docListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (event: unknown) => void) {
      docListeners.get(type)?.delete(fn);
    },
    dispatchEvent(event: { type: string }) {
      for (const fn of Array.from(docListeners.get(event.type) ?? [])) {
        fn(event);
      }
      return true;
    },
    contains(node: FakeElement | null) {
      return fakeDoc.documentElement.contains(node);
    },
  };

  fakeDoc.documentElement = createFakeElement('html', fakeDoc, 1);
  fakeDoc.head = createFakeElement('head', fakeDoc, 1);
  fakeDoc.body = createFakeElement('body', fakeDoc, 1);
  fakeDoc.documentElement.appendChild(fakeDoc.head);
  fakeDoc.documentElement.appendChild(fakeDoc.body);
  const rootContainer = createFakeElement('div', fakeDoc, 1);
  fakeDoc.body.appendChild(rootContainer);

  const parsedUrl = new URL(options.href ?? 'https://workspace.example.test/');
  const locationObj = {
    href: parsedUrl.href,
    origin: parsedUrl.origin,
    protocol: parsedUrl.protocol,
    host: parsedUrl.host,
    hostname: parsedUrl.hostname,
    pathname: parsedUrl.pathname,
    search: parsedUrl.search,
    hash: parsedUrl.hash,
    assign(next: string) {
      const nextUrl = new URL(next, locationObj.origin);
      locationObj.href = nextUrl.href;
      locationObj.pathname = nextUrl.pathname;
      locationObj.search = nextUrl.search;
      locationObj.hash = nextUrl.hash;
    },
    replace(next: string) {
      locationObj.assign(next);
    },
  };

  const historyObj = {
    state: null as unknown,
    pushState(state: unknown, _title: string, url?: string | URL | null) {
      historyObj.state = state;
      if (url) {
        const nextUrl = new URL(String(url), locationObj.origin);
        locationObj.href = nextUrl.href;
        locationObj.pathname = nextUrl.pathname;
        locationObj.search = nextUrl.search;
        locationObj.hash = nextUrl.hash;
      }
    },
    replaceState(state: unknown, _title: string, url?: string | URL | null) {
      historyObj.pushState(state, _title, url);
    },
  };

  const localStorageObj = new MemoryStorage();
  const sessionStorageObj = new MemoryStorage();

  const fakeWindow: Record<string, unknown> = {
    document: fakeDoc,
    location: locationObj,
    history: historyObj,
    localStorage: localStorageObj,
    sessionStorage: sessionStorageObj,
    innerWidth: 1280,
    innerHeight: 800,
    isSecureContext: true,
    navigator: {
      userAgent: 'Mozilla/5.0 (Macintosh) Chrome/130.0',
      clipboard: {
        async writeText(text: string) {
          clipboardWrites.push(text);
        },
      },
    },
    matchMedia: () => ({
      matches: false,
      media: '',
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }),
    getComputedStyle: () => ({
      getPropertyValue: () => '',
      overflowY: 'visible',
      overflowX: 'visible',
    }),
    getSelection: () => ({
      removeAllRanges() {},
      addRange() {},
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
    dispatchEvent(ev: { type: string }) {
      for (const fn of Array.from(winListeners.get(ev.type) ?? [])) {
        fn(ev);
      }
      return true;
    },
    requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    setTimeout,
    clearTimeout,
    HTMLElement: class FakeHTMLElement {},
    HTMLIFrameElement: class FakeHTMLIFrameElement {},
    HTMLFormElement: class FakeHTMLFormElement {},
    Element: class FakeElementClass {},
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    Event: class FakeEvent {
      type: string;
      constructor(type: string) {
        this.type = type;
      }
    },
    MouseEvent: class FakeMouseEvent {
      type: string;
      bubbles: boolean;
      constructor(type: string, init?: { bubbles?: boolean }) {
        this.type = type;
        this.bubbles = init?.bubbles ?? true;
      }
    },
  };

  fakeDoc.defaultView = fakeWindow;

  setGlobal('window', fakeWindow);
  setGlobal('document', fakeDoc);
  setGlobal('navigator', fakeWindow.navigator);
  setGlobal('localStorage', localStorageObj);
  setGlobal('sessionStorage', sessionStorageObj);
  setGlobal('HTMLElement', fakeWindow.HTMLElement);
  setGlobal('HTMLIFrameElement', fakeWindow.HTMLIFrameElement);
  setGlobal('HTMLFormElement', fakeWindow.HTMLFormElement);
  setGlobal('Element', fakeWindow.Element);
  setGlobal('Node', fakeWindow.Node);
  setGlobal('NodeFilter', {
    SHOW_ELEMENT: 1,
    FILTER_ACCEPT: 1,
    FILTER_REJECT: 2,
    FILTER_SKIP: 3,
  });
  setGlobal('CustomEvent', class FakeCustomEvent {
    type: string;
    detail: unknown;
    constructor(type: string, init?: { detail?: unknown }) {
      this.type = type;
      this.detail = init?.detail;
    }
  });
  setGlobal('Event', fakeWindow.Event);
  setGlobal('getComputedStyle', fakeWindow.getComputedStyle);
  setGlobal('ResizeObserver', class FakeResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  setGlobal('MutationObserver', class FakeMutationObserver {
    observe() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  });
  setGlobal('IS_REACT_ACT_ENVIRONMENT', true);

  return {
    document: fakeDoc,
    body: fakeDoc.body,
    rootContainer,
    window: fakeWindow,
    clipboardWrites,
    cleanup() {
      for (const [key, desc] of saved.entries()) {
        if (desc) {
          Object.defineProperty(g, key, desc);
        } else {
          Reflect.deleteProperty(g, key);
        }
      }
    },
  };
}

function collectText(node: FakeElement | null | undefined): string {
  if (!node) return '';
  if (node.nodeType === 3) return node.textContent || '';
  if (node.childNodes.length === 0) return node.textContent || '';
  return node.childNodes.map((child) => collectText(child)).join('');
}

function findByAttr(root: FakeElement, attr: string, value: string): FakeElement[] {
  const out: FakeElement[] = [];
  const walk = (node: FakeElement) => {
    if (node.nodeType === 1 && node.getAttribute(attr) === value) {
      out.push(node);
    }
    for (const child of node.childNodes) {
      walk(child);
    }
  };
  walk(root);
  return out;
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function createSyntheticPlugin(withBatchFacet: boolean): BiDomainPlugin {
  return {
    domainId: 'acme-ops',
    storagePrefix: 'acme_ops',
    brand: {
      name: 'Acme Ops Console',
      shortName: 'AOC',
      defaultLocale: 'en',
      disclaimer: {
        zh: '合成测试控制台（非业务域）',
        en: 'Synthetic platform console (domain-agnostic)',
      },
    },
    navigation: {
      defaultRoute: 'dashboard',
      items: [
        { id: 'dashboard', menuCode: 'dashboard', label: { zh: '总览', en: 'Dashboard' }, order: 1 },
        { id: 'alerts', menuCode: 'alerts', label: { zh: '告警', en: 'Alerts' }, order: 2 },
      ],
    },
    search: { fieldAliases: {} },
    sampleSummary: [
      { id: 'healthy', label: { zh: '健康服务', en: 'Healthy Services' }, value: '4/4', tone: 'positive' },
    ],
    getPageTitle: ({ locale, routeId }: { readonly locale: 'zh' | 'en'; readonly routeId: string }) => {
      if (routeId === 'alerts') return locale === 'zh' ? '告警中心' : 'Alerts Center';
      return locale === 'zh' ? '总览' : 'Dashboard';
    },
    shell: {
      allowGuestLogin: true,
      supportsMcpWrite: true,
      routes: [
        {
          id: 'dashboard',
          path: '/dashboard',
          render: () => React.createElement('div', { 'data-testid': 'synthetic-dashboard-view' }, 'Acme Dashboard Body'),
        },
        {
          id: 'alerts',
          path: '/alerts',
          render: () => React.createElement('div', { 'data-testid': 'synthetic-alerts-view' }, 'Acme Alerts Body'),
        },
      ],
    },
    ...(withBatchFacet
      ? {
          observability: {
            schemaVersion: 1 as const,
            services: [
              {
                id: 'api',
                nameZh: '平台 API',
                nameEn: 'Platform API',
                detailZh: '核心接口网关',
                detailEn: 'Core API gateway',
                slaTargetMs: 250,
                baseLatencyMs: 22,
                spread: 8,
                signalSource: 'api' as const,
              },
              {
                id: 'batch',
                nameZh: '离线批处理',
                nameEn: 'Batch ETL',
                detailZh: '每日湖仓任务',
                detailEn: 'Daily lakehouse job',
                slaTargetMs: 1000,
                baseLatencyMs: 45,
                spread: 12,
                signalSource: 'batch' as const,
              },
            ],
            batch: {
              rollbackSlaMs: 1000,
              batchWindow: '09:00',
              killSwitchSlaMinutes: 15,
              qualityGateThresholds: [
                {
                  id: 'events-freshness',
                  labelZh: '事件表行数下限',
                  labelEn: 'Minimum event rows',
                  metric: 'events_fact.rows',
                  comparator: '>=' as const,
                  value: 10,
                },
              ],
            },
          },
        }
      : {}),
  };
}

const SAMPLE_USER: AuthUserIdentity = {
  userId: 'usr_synth_ops',
  externalProvider: 'oidc',
  externalSubjectId: 'sub_ops_1',
  displayName: 'Morgan Lee',
  email: 'morgan@acme.test',
  departmentId: 'dept_platform',
  departmentName: 'Platform Engineering',
  ancestorDeptIds: ['dept_root', 'dept_platform'],
  roles: ['platform_admin'],
  activeSecurityEpoch: 1,
  permVersion: 1,
  isSynthetic: true,
};

let activeDom: DomHarness | null = null;
let activeRoot: Root | null = null;

afterEach(async () => {
  if (activeRoot) {
    await act(async () => {
      activeRoot!.unmount();
    });
    activeRoot = null;
  }
  activeDom?.cleanup();
  activeDom = null;
});

describe('CBI-119: @local-bi/app-shell extraction, arc unification, and legacy ui-kit retirement', () => {
  test('1. @local-bi/app-shell and @local-bi/bi-shell expose unified symbols with zero reverse domain imports', async () => {
    activeDom = installDomHarness();
    const appShell = await import('../src/index.ts');
    const biShell = await import('../../bi-shell/src/index.ts');
    const feishuSubpath = await import('../src/feishu-h5.ts');

    assert.equal(appShell.AppShell, biShell.BiShellApp);
    assert.equal(appShell.AppShellHost, biShell.AppShellHost);
    assert.equal(appShell.AppLoginPage, biShell.AppLoginPage);
    assert.equal(appShell.LoginPage, biShell.LoginPage);
    assert.equal(appShell.AppDeviceVerifyPage, biShell.AppDeviceVerifyPage);
    assert.equal(appShell.DeviceVerifyPage, biShell.DeviceVerifyPage);
    assert.equal(appShell.AppStatusPage, biShell.AppStatusPage);
    assert.equal(appShell.StatusPage, biShell.StatusPage);
    assert.equal(appShell.AppSettingsModal, biShell.AppSettingsModal);
    assert.equal(appShell.SettingsModal, biShell.SettingsModal);
    assert.equal(appShell.AgentAccessDialog, biShell.AgentAccessDialog);
    assert.equal(appShell.createDomainFavoritesClient, biShell.createDomainFavoritesClient);
    assert.equal(appShell.buildFavoriteSavedViewId, biShell.buildFavoriteSavedViewId);
    assert.equal(typeof feishuSubpath.registerFeishuH5ClientAuthHook, 'function');

    // Verify packages/app-shell & packages/bi-shell contain ZERO reverse domain imports
    const scanFiles = (dir: string, out: string[] = []): string[] => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) scanFiles(full, out);
        else if (/\.(ts|tsx|css)$/.test(entry.name)) out.push(full);
      }
      return out;
    };
    const shellFiles = [
      ...scanFiles(resolve(REPO_ROOT, 'packages/app-shell/src')),
      ...scanFiles(resolve(REPO_ROOT, 'packages/bi-shell/src')),
    ];
    const forbiddenDomainImport = new RegExp(['@local-bi', 'domain-'].join('/'), 'i');
    for (const file of shellFiles) {
      const content = readFileSync(file, 'utf8');
      assert.doesNotMatch(content, forbiddenDomainImport, `${file} must not import domain package`);
    }
  });

  test('2. Legacy packages/ui-kit primitives.tsx and tokens.css are completely retired', () => {
    assert.equal(
      existsSync(resolve(REPO_ROOT, 'packages/ui-kit/src/primitives.tsx')),
      false,
      'packages/ui-kit/src/primitives.tsx must be deleted',
    );
    assert.equal(
      existsSync(resolve(REPO_ROOT, 'packages/ui-kit/src/tokens.css')),
      false,
      'packages/ui-kit/src/tokens.css must be deleted',
    );

    const uiKitPkg = JSON.parse(
      readFileSync(resolve(REPO_ROOT, 'packages/ui-kit/package.json'), 'utf8'),
    ) as { exports: Record<string, unknown> };
    assert.equal('./primitives' in uiKitPkg.exports, false);
    assert.equal('./tokens.css' in uiKitPkg.exports, false);

    const uiKitIndex = readFileSync(resolve(REPO_ROOT, 'packages/ui-kit/src/index.ts'), 'utf8');
    assert.doesNotMatch(uiKitIndex, /primitives\.tsx/);
  });

  test('3. Synthetic domain boots inside <AppShell /> without plugin.renderApp bypass, switches routes, and toggles favorites', async () => {
    activeDom = installDomHarness({ href: 'https://workspace.example.test/dashboard' });
    const { AppShell } = await import('../src/index.ts');
    const plugin = createSyntheticPlugin(false);
    assert.equal(plugin.renderApp, undefined);

    const savedViewsUpserts: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/saved-views') && init?.method === 'PUT') {
        savedViewsUpserts.push({
          url,
          body: JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>,
        });
        return new Response(
          JSON.stringify({ ok: true, view: { id: 'sv_1', domainId: 'acme-ops', scope: 'favorites', name: 'Dashboard', config: {} } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/api/saved-views')) {
        return new Response(JSON.stringify({ ok: true, views: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    activeRoot = createRoot(activeDom.rootContainer as unknown as Element);
    await act(async () => {
      activeRoot!.render(
        React.createElement(AppShell, {
          plugin,
          auth: {
            enabled: false,
            fetchImpl: fetchStub,
            clientAuthHooks: [],
          },
        }),
      );
      await flushMicrotasks();
    });

    assert.equal(
      findByAttr(activeDom.body, 'data-testid', 'synthetic-dashboard-view').length,
      1,
      'Default declared route must render without renderApp bypass',
    );
    assert.match(collectText(activeDom.body), /Acme Ops Console/);
    assert.match(collectText(activeDom.body), /Acme Dashboard Body/);

    const alertsNav = findByAttr(activeDom.body, 'data-testid', 'sidebar-nav-alerts')[0];
    assert.ok(alertsNav, 'Sidebar nav item for alerts must render');
    await act(async () => {
      alertsNav.dispatchEvent({ type: 'click', bubbles: true });
      await flushMicrotasks();
    });
    assert.equal(
      findByAttr(activeDom.body, 'data-testid', 'synthetic-alerts-view').length,
      1,
      'Clicking sidebar nav item must switch to declared alerts route',
    );

    const favBtn = findByAttr(activeDom.body, 'data-testid', 'header-favorite-btn')[0];
    assert.ok(favBtn, 'Header favorite toggle must render');
    await act(async () => {
      favBtn.dispatchEvent({ type: 'click', bubbles: true });
      await flushMicrotasks();
    });
    assert.equal(favBtn.getAttribute('data-active'), 'true');
  });

  test('4. AppLoginPage renders generic OIDC, Feishu, Mock, and opt-in Guest mode (disabled by default)', async () => {
    activeDom = installDomHarness();
    const { AppLoginPage } = await import('../src/index.ts');
    const plugin = createSyntheticPlugin(false);

    const oidcProviders: AuthProvidersResponse = {
      ok: true,
      activeProvider: 'oidc',
      providerDisplayName: 'Okta Enterprise',
      supportsMockLogin: false,
      guestEnabled: true,
    };

    const htmlDefault = renderToStaticMarkup(
      React.createElement(AppLoginPage, {
        plugin,
        locale: 'en',
        onToggleLocale: () => {},
        resolvedScheme: 'light',
        onSetTheme: () => {},
        authPhase: 'unauthenticated',
        providers: oidcProviders,
        loadingProviders: false,
        providersError: null,
        notice: null,
        postLoginPath: '/',
        onRetryProviders: () => {},
        onLoginWithProvider: async () => {},
        rememberedAccount: null,
        onClearRememberedAccount: () => {},
      }),
    );
    assert.match(htmlDefault, /Sign in with Okta Enterprise/);
    assert.doesNotMatch(htmlDefault, /guest-login-btn/, 'Guest button must stay hidden unless allowGuestLogin=true');

    const htmlGuest = renderToStaticMarkup(
      React.createElement(AppLoginPage, {
        plugin,
        locale: 'en',
        onToggleLocale: () => {},
        resolvedScheme: 'light',
        onSetTheme: () => {},
        authPhase: 'unauthenticated',
        providers: oidcProviders,
        loadingProviders: false,
        providersError: null,
        notice: null,
        postLoginPath: '/',
        onRetryProviders: () => {},
        onLoginWithProvider: async () => {},
        allowGuestLogin: true,
        onGuestLogin: async () => ({ ok: true }),
        rememberedAccount: null,
        onClearRememberedAccount: () => {},
      }),
    );
    assert.match(htmlGuest, /guest-login-btn/);

    const htmlRemembered = renderToStaticMarkup(
      React.createElement(AppLoginPage, {
        plugin,
        locale: 'en',
        onToggleLocale: () => {},
        resolvedScheme: 'light',
        onSetTheme: () => {},
        authPhase: 'unauthenticated',
        providers: oidcProviders,
        loadingProviders: false,
        providersError: null,
        notice: null,
        postLoginPath: '/',
        onRetryProviders: () => {},
        onLoginWithProvider: async () => {},
        rememberedAccount: {
          displayName: 'Morgan Lee',
          providerId: 'oidc',
          lastUsedAt: '2026-12-01T00:00:00.000Z',
        },
        onClearRememberedAccount: () => {},
      }),
    );
    assert.match(htmlRemembered, /Continue as Morgan Lee/);
  });

  test('5. AppDeviceVerifyPage differentiates mcp:read vs mcp:write with distinct warning badge & alert, plus manual code entry', async () => {
    activeDom = installDomHarness({
      href: 'https://workspace.example.test/device?user_code=WRIT-9001',
    });
    const { AppDeviceVerifyPage } = await import('../src/index.ts');
    const plugin = createSyntheticPlugin(false);

    let approvedCode: string | null = null;
    const makeFetch = (scope: string): typeof fetch =>
      (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/auth/device/verify') && (!init?.method || init.method === 'GET')) {
          return new Response(
            JSON.stringify({
              ok: true,
              userCode: 'WRIT-9001',
              clientId: 'mcp-cli-bridge',
              scope,
              status: 'PENDING',
              expiresAt: new Date(Date.now() + 600_000).toISOString(),
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.includes('/api/auth/device/verify') && init?.method === 'POST') {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { user_code?: string; decision?: string };
          approvedCode = parsed.user_code ?? null;
          return new Response(
            JSON.stringify({
              ok: true,
              userCode: parsed.user_code ?? 'WRIT-9001',
              status: parsed.decision === 'deny' ? 'DENIED' : 'APPROVED',
              clientId: 'mcp-cli-bridge',
              scope,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch;

    // Case A: mcp:read + mcp:write MUST show write warning badge & alert
    activeRoot = createRoot(activeDom.rootContainer as unknown as Element);
    await act(async () => {
      activeRoot!.render(
        React.createElement(AppDeviceVerifyPage, {
          plugin,
          locale: 'en',
          onToggleLocale: () => {},
          resolvedScheme: 'light',
          onSetTheme: () => {},
          user: SAMPLE_USER,
          fetchImpl: makeFetch('mcp:read mcp:write'),
          onBackToWorkbench: () => {},
        }),
      );
      await flushMicrotasks(12);
    });

    assert.equal(findByAttr(activeDom.body, 'data-testid', 'device-scope-write-badge').length, 1);
    assert.equal(findByAttr(activeDom.body, 'data-testid', 'device-write-scope-warning').length, 1);
    assert.equal(findByAttr(activeDom.body, 'data-testid', 'device-scope-readonly-badge').length, 0);
    assert.match(collectText(activeDom.body), /Write access requested \(mcp:write\)/);

    const approveBtn = findByAttr(activeDom.body, 'data-testid', 'device-approve-btn')[0];
    assert.ok(approveBtn);
    await act(async () => {
      approveBtn.dispatchEvent({ type: 'click', bubbles: true });
      await flushMicrotasks(12);
    });
    assert.equal(approvedCode, 'WRIT-9001');
    assert.match(collectText(activeDom.body), /AI Assistant is signed in/);

    // Case B: read-only mcp:read MUST show read-only badge and ZERO write warnings
    await act(async () => {
      activeRoot!.unmount();
    });
    activeRoot = createRoot(activeDom.rootContainer as unknown as Element);
    await act(async () => {
      activeRoot!.render(
        React.createElement(AppDeviceVerifyPage, {
          plugin,
          locale: 'en',
          onToggleLocale: () => {},
          resolvedScheme: 'light',
          onSetTheme: () => {},
          user: SAMPLE_USER,
          fetchImpl: makeFetch('mcp:read'),
          onBackToWorkbench: () => {},
        }),
      );
      await flushMicrotasks(12);
    });

    assert.equal(findByAttr(activeDom.body, 'data-testid', 'device-scope-readonly-badge').length, 1);
    assert.equal(findByAttr(activeDom.body, 'data-testid', 'device-scope-write-badge').length, 0);
    assert.equal(findByAttr(activeDom.body, 'data-testid', 'device-write-scope-warning').length, 0);
  });

  test('6. AppStatusPage gracefully handles domains WITH and WITHOUT BatchObservabilityFacet', async () => {
    activeDom = installDomHarness();
    const { AppStatusPage } = await import('../src/index.ts');

    const mockStatus: PlatformStatusResponse = {
      ok: true,
      schemaVersion: 1,
      generatedAt: '2026-12-17T08:00:00.000Z',
      domainId: 'acme-ops',
      overallStatus: 'operational',
      batchHealth: {
        status: 'healthy',
        retainedFallbackActive: false,
        window: {
          windowId: 'daily-0900',
          timezone: 'Asia/Shanghai',
          batchStartHhmm: '09:00',
          reportDispatchHhmm: '09:00',
        },
        latestBatch: null,
        latestSchedulerRun: null,
        recentBatches: [],
      },
      controlPlaneHealth: {
        status: 'ok',
        authProvider: 'oidc',
        controlPlaneDriver: 'file',
        mcpEnabled: true,
        securityEpoch: 3,
        policyRevision: 2,
        killSwitchActive: false,
        updatedAt: '2026-12-17T08:00:00.000Z',
      },
      releasePointer: {
        releaseExists: true,
        storageBackend: 'local',
        activeVersion: '20261217_0900',
        previousVersion: null,
        pointerRevision: 1,
        switchedAt: '2026-12-17T01:00:00.000Z',
        isSynthetic: true,
        sourceMode: 'local-synthetic',
        manifestSha256: 'abc',
        artifactCount: 1,
        availableVersions: [],
        recentHistory: [],
        latestRollbackDrill: null,
      },
      warmupTelemetry: {
        dcdnEnabled: false,
        edgeSlicePathStyle: 'version_prefix',
        enforceActiveVersion: true,
        latestReceipt: null,
        edgeSignatureMetrics: {
          totalRequests: 0,
          allowedRequests: 0,
          deniedRequests: 0,
        },
      },
      diagnostics: {
        uptimeSeconds: 3600,
        syntheticDataOnly: true,
        redactedSecrets: true,
        viewerRole: 'platform_admin',
        canTriggerRollback: true,
      },
    };

    const nonBiHtml = renderToStaticMarkup(
      React.createElement(AppStatusPage, {
        plugin: createSyntheticPlugin(false),
        locale: 'en',
        onToggleLocale: () => {},
        resolvedScheme: 'light',
        onSetTheme: () => {},
        isAuthenticated: true,
        onBack: () => {},
        initialStatus: mockStatus,
      }),
    );
    assert.match(nonBiHtml, /data-batch-facet="false"/);
    assert.match(nonBiHtml, /status-platform-readiness-grid/);
    assert.doesNotMatch(nonBiHtml, /status-quality-gates/);
    assert.doesNotMatch(nonBiHtml, /status-release-versions/);

    const biHtml = renderToStaticMarkup(
      React.createElement(AppStatusPage, {
        plugin: createSyntheticPlugin(true),
        locale: 'en',
        onToggleLocale: () => {},
        resolvedScheme: 'light',
        onSetTheme: () => {},
        isAuthenticated: true,
        onBack: () => {},
        initialStatus: mockStatus,
      }),
    );
    assert.match(biHtml, /data-batch-facet="true"/);
    assert.match(biHtml, /status-quality-gates/);
    assert.match(biHtml, /status-release-versions/);
    assert.match(biHtml, /status-domain-thresholds/);
  });

  test('7. AgentAccessDialog uses plain business copy without scope/MCP jargon and CopyButton works in Radix Dialog FocusScope', async () => {
    const writes: string[] = [];
    activeDom = installDomHarness({
      href: 'https://ops.acme.test/',
      clipboardWrites: writes,
    });
    const { AgentAccessDialog } = await import('../src/index.ts');

    activeRoot = createRoot(activeDom.rootContainer as unknown as Element);
    await act(async () => {
      activeRoot!.render(
        React.createElement(AgentAccessDialog, {
          open: true,
          onOpenChange: () => {},
          locale: 'en',
          brandName: 'Acme Ops',
          supportsWriteScope: true,
        }),
      );
      await flushMicrotasks();
    });

    const dialog = findByAttr(activeDom.body, 'role', 'dialog')[0];
    assert.ok(dialog, 'AgentAccessDialog must render dialog role');
    assert.equal(
      findByAttr(dialog, 'data-testid', 'agent-scope-notes').length,
      0,
      'Authorization scope notes block must be completely removed from AgentAccessDialog',
    );
    const dialogText = collectText(dialog);
    assert.match(dialogText, /https:\/\/ops\.acme\.test\/agent-guide\/mcp\.md/);
    assert.doesNotMatch(dialogText, /mcp:read|mcp:write|--allow-write|controlled server endpoints|device revocation/i);
    assert.doesNotMatch(dialogText, /Claude Code|Cursor|Workbuddy|mcpServers/i);

    // Also check Chinese business copy is jargon-free
    await act(async () => {
      activeRoot!.render(
        React.createElement(AgentAccessDialog, {
          open: true,
          onOpenChange: () => {},
          locale: 'zh',
          brandName: '运营工作台',
          supportsWriteScope: true,
        }),
      );
      await flushMicrotasks();
    });
    const zhDialog = findByAttr(activeDom.body, 'role', 'dialog')[0];
    assert.ok(zhDialog);
    assert.equal(findByAttr(zhDialog, 'data-testid', 'agent-scope-notes').length, 0);
    const zhDialogText = collectText(zhDialog);
    assert.match(zhDialogText, /像聊天一样随时查数/);
    assert.doesNotMatch(zhDialogText, /MCP 协议|mcp:read|mcp:write|--allow-write|服务端受控接口|设备会话|吊销|设备授权页/);

    const copyBtn = findByAttr(zhDialog, 'data-testid', 'agent-prompt-copy-btn')[0];
    assert.ok(copyBtn, 'CopyButton must render inside AgentAccessDialog');
    await act(async () => {
      copyBtn.dispatchEvent({ type: 'click', bubbles: true });
      await flushMicrotasks();
    });
    assert.equal(writes.length, 1);
    assert.match(writes[0]!, /https:\/\/ops\.acme\.test\/agent-guide\/mcp\.md/);
  });

  test('8. URL route state sanitization and domainId-isolated favorites client enforce strict isolation', async () => {
    activeDom = installDomHarness();
    const {
      buildFavoriteSavedViewId,
      createDomainFavoritesClient,
      normalizeSafeRelativeUrl,
      savedViewRecordToFavoriteEntry,
    } = await import('../src/index.ts');

    // URL route sanitization
    assert.equal(normalizeSafeRelativeUrl('/dashboard?tab=1#top'), '/dashboard?tab=1');
    assert.equal(normalizeSafeRelativeUrl('javascript:alert(1)'), null);
    assert.equal(normalizeSafeRelativeUrl('//evil.example/phish'), null);
    assert.equal(normalizeSafeRelativeUrl('https://evil.example/phish'), null);

    // Domain-isolated deterministic favorite IDs
    const idA = buildFavoriteSavedViewId('usr_1', 'route:overview', 'domain-a');
    const idB = buildFavoriteSavedViewId('usr_1', 'route:overview', 'domain-b');
    const idLegacy = buildFavoriteSavedViewId('usr_1', 'route:overview');
    const idDefault = buildFavoriteSavedViewId('usr_1', 'route:overview', 'default');
    assert.notEqual(idA, idB, 'Different domainIds must produce distinct saved_view IDs');
    assert.equal(idLegacy, idDefault, '2-arg call must stay backward compatible with default domain');

    // Record domain guard rejects foreign domain records
    const foreignRec: SavedViewRecord = {
      id: idB,
      userId: 'usr_1',
      domainId: 'domain-b',
      scope: 'favorites',
      name: 'Foreign View',
      config: {
        id: 'route:overview',
        kind: 'view',
        labelZh: '外域视图',
        labelEn: 'Foreign View',
        route: 'overview',
      },
      orderIndex: 0,
      createdAt: '2026-12-17T00:00:00.000Z',
      updatedAt: '2026-12-17T00:00:00.000Z',
    };
    assert.equal(savedViewRecordToFavoriteEntry(foreignRec, undefined, 'domain-a'), null);
    assert.ok(savedViewRecordToFavoriteEntry(foreignRec, undefined, 'domain-b'));

    // Client forwards domainId to saved-views endpoints
    const seenUrls: string[] = [];
    const seenBodies: Record<string, unknown>[] = [];
    const fetchMock = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      seenUrls.push(url);
      if (init?.body) {
        seenBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      }
      if (init?.method === 'PUT' && url.includes('/reorder')) {
        return new Response(JSON.stringify({ ok: true, views: [] }), { status: 200 });
      }
      if (init?.method === 'PUT') {
        return new Response(JSON.stringify({ ok: true, view: foreignRec }), { status: 200 });
      }
      if (init?.method === 'DELETE') {
        return new Response(JSON.stringify({ ok: true, id: idA }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, views: [foreignRec] }), { status: 200 });
    }) as typeof fetch;

    const clientA = createDomainFavoritesClient({
      domainId: 'domain-a',
      clientOptions: { apiBaseUrl: 'https://api.acme.test', fetchImpl: fetchMock },
    });
    const listedA = await clientA.list();
    assert.equal(listedA.length, 0, 'domain-a client must filter out domain-b records');
    assert.match(seenUrls[0]!, /domainId=domain-a/);

    await clientA.upsert('usr_1', {
      id: 'route:alerts',
      kind: 'view',
      labelZh: '告警',
      labelEn: 'Alerts',
      route: 'alerts',
    });
    assert.equal(seenBodies[0]?.domainId, 'domain-a');
    assert.match(seenUrls[1]!, new RegExp(encodeURIComponent(buildFavoriteSavedViewId('usr_1', 'route:alerts', 'domain-a'))));
  });

  test('9. AppSettingsModal renders unified arc General/Appearance/Account/Shortcuts driven by shell config', async () => {
    activeDom = installDomHarness();
    const { AppSettingsModal } = await import('../src/index.ts');

    let activeContrast: 'default' | 'high' = 'default';
    let activeLocale: 'zh' | 'en' = 'en';

    const renderModal = async (section: 'general' | 'account' | 'appearance' | 'shortcuts') => {
      if (activeRoot) {
        await act(async () => {
          activeRoot!.unmount();
        });
      }
      activeRoot = createRoot(activeDom!.rootContainer as unknown as Element);
      await act(async () => {
        activeRoot!.render(
          React.createElement(AppSettingsModal, {
            open: true,
            onClose: () => {},
            section,
            onSectionChange: () => {},
            locale: activeLocale,
            onLocaleChange: (next) => {
              activeLocale = next;
            },
            user: {
              displayName: 'Morgan Lee',
              email: 'morgan@acme.test',
              department: 'Platform Engineering',
            },
            privacyMask: false,
            isAuthenticated: true,
            fetchImpl: (async () =>
              new Response(
                JSON.stringify({
                  ok: true,
                  sessions: [
                    {
                      sessionId: 'sess_browser_1',
                      kind: 'browser',
                      label: 'Chrome on macOS',
                      isCurrent: true,
                      createdAt: '2026-12-17T00:00:00.000Z',
                      expiresAt: '2026-12-18T08:00:00.000Z',
                    },
                    {
                      sessionId: 'sess_mcp_1',
                      kind: 'mcp',
                      label: 'MCP CLI Bridge',
                      isCurrent: false,
                      createdAt: '2026-12-17T01:00:00.000Z',
                      expiresAt: '2026-12-18T07:30:00.000Z',
                    },
                  ],
                }),
                { status: 200, headers: { 'content-type': 'application/json' } },
              )) as typeof fetch,
            onLogout: async () => {},
            appearance: 'light',
            onAppearanceChange: () => {},
            lightTheme: 'paper',
            onLightThemeChange: () => {},
            darkTheme: 'midnight',
            onDarkThemeChange: () => {},
            contrast: activeContrast,
            onContrastChange: (next) => {
              activeContrast = next;
            },
            reduceMotion: false,
            onReduceMotionChange: () => {},
            resolvedTimezone: 'Asia/Shanghai',
            onTimezoneChange: () => {},
            shortcutGroups: [
              {
                id: 'ops-nav',
                heading: 'Ops Navigation',
                items: [
                  {
                    id: 'shortcut-open-alerts',
                    label: 'Open Alerts',
                    keywords: 'alerts ops navigation',
                    keys: 'G A',
                  },
                ],
              },
            ],
          }),
        );
        await flushMicrotasks(10);
      });
    };

    await renderModal('appearance');
    assert.ok(findByAttr(activeDom.body, 'id', 'setting-contrast')[0], 'setting-contrast must render in Appearance tab');

    await renderModal('shortcuts');
    assert.match(collectText(activeDom.body), /Ops Navigation/);
    assert.match(collectText(activeDom.body), /Open Alerts/);

    await renderModal('account');
    assert.match(collectText(activeDom.body), /Morgan Lee/);
    assert.match(collectText(activeDom.body), /Chrome on macOS/);
    assert.match(collectText(activeDom.body), /MCP CLI Bridge/);
  });

  test('10. CR Round 1 regressions: navigate rejects unsafe/malformed URLs, favorites & modals purge across logout/StrictMode, and manual device error allows retry', async () => {
    activeDom = installDomHarness({ href: 'https://workspace.example.test/dashboard' });
    const {
      AppDeviceVerifyPage,
      AppShellProvider,
      readAppRouteHistoryState,
      useAppShell,
    } = await import('../src/index.ts');
    const plugin = createSyntheticPlugin(false);

    // 10a: route-state no longer accepts legacy domain-prefixed history marker
    assert.equal(
      readAppRouteHistoryState({ __cwRouteState: 1, entryId: 'x', route: 'overview', fullPath: '/' }),
      null,
    );

    // 10b: AppShellProvider navigate rejects unsafe/malformed URLs, purges state on logout, and calls upsert once under StrictMode
    let upsertCalls = 0;
    const purgeHooks: Array<() => void> = [];
    let shellCtx: ReturnType<typeof useAppShell> | null = null;

    function Probe() {
      shellCtx = useAppShell();
      return React.createElement('div', { 'data-testid': 'probe-route' }, shellCtx.routeId);
    }

    const makeRuntime = (authPhase: 'authenticated' | 'unauthenticated', user: AuthUserIdentity | null): BiShellRuntimeContext => ({
      plugin,
      authEnabled: true,
      authPhase,
      user,
      session: null,
      providers: null,
      loadingProviders: false,
      providersError: null,
      notice: null,
      signingOut: false,
      locale: 'en',
      setLocale: () => {},
      toggleLocale: () => {},
      privacyMask: false,
      setPrivacyMask: () => {},
      togglePrivacyMask: () => {},
      apiBaseUrl: 'https://api.acme.test',
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes('/api/saved-views') && init?.method === 'PUT') {
          upsertCalls += 1;
          return new Response(JSON.stringify({ ok: true, view: { id: 'sv_1', domainId: 'acme-ops', scope: 'favorites', name: 'Alerts', config: {} } }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true, views: [] }), { status: 200 });
      }) as typeof fetch,
      fetchProtected: (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input).includes('/api/saved-views') && init?.method === 'PUT') {
          upsertCalls += 1;
          return new Response(JSON.stringify({ ok: true, view: { id: 'sv_1', domainId: 'acme-ops', scope: 'favorites', name: 'Alerts', config: {} } }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true, views: [] }), { status: 200 });
      }) as typeof fetch,
      getAccessToken: () => 'tok',
      getSessionAbortSignal: () => null,
      loginWithProvider: async () => {},
      loginAsGuest: async () => ({ ok: false }),
      logout: async () => {},
      retryProviders: () => {},
      registerCachePurgeHook: (hook) => {
        purgeHooks.push(hook);
        return () => {};
      },
      storage: { get: () => null, set: () => {}, remove: () => {} },
    });

    activeRoot = createRoot(activeDom.rootContainer as unknown as Element);
    await act(async () => {
      activeRoot!.render(
        React.createElement(
          React.StrictMode,
          null,
          React.createElement(AppShellProvider, {
            plugin,
            runtime: makeRuntime('authenticated', SAMPLE_USER),
            children: React.createElement(Probe),
          }),
        ),
      );
      await flushMicrotasks();
    });

    assert.ok(shellCtx);
    const ctx = shellCtx as ReturnType<typeof useAppShell>;
    await act(async () => {
      ctx.navigate('//evil.example/status');
      ctx.navigate('//[::1');
      ctx.openSettings('appearance');
      ctx.setAgentDialogOpen(true);
      ctx.toggleFavorite({
        id: 'route:alerts',
        kind: 'view',
        labelZh: '告警',
        labelEn: 'Alerts',
        route: 'alerts',
      });
      await flushMicrotasks();
    });

    assert.equal((shellCtx as ReturnType<typeof useAppShell>).routeId, 'dashboard', 'Unsafe/malformed URLs must not alter routeId');
    assert.equal(upsertCalls, 1, 'toggleFavorite must invoke upsert strictly once even inside React.StrictMode');
    assert.equal((shellCtx as ReturnType<typeof useAppShell>).favorites.length, 1);
    assert.equal((shellCtx as ReturnType<typeof useAppShell>).settingsOpen, true);
    assert.equal((shellCtx as ReturnType<typeof useAppShell>).agentDialogOpen, true);

    // Transition to unauthenticated must purge in-memory favorites and close modals
    await act(async () => {
      activeRoot!.render(
        React.createElement(
          React.StrictMode,
          null,
          React.createElement(AppShellProvider, {
            plugin,
            runtime: makeRuntime('unauthenticated', null),
            children: React.createElement(Probe),
          }),
        ),
      );
      await flushMicrotasks();
    });

    assert.equal((shellCtx as ReturnType<typeof useAppShell>).favorites.length, 0);
    assert.equal((shellCtx as ReturnType<typeof useAppShell>).settingsOpen, false);
    assert.equal((shellCtx as ReturnType<typeof useAppShell>).agentDialogOpen, false);
    assert.ok(purgeHooks.length >= 1, 'AppShellProvider must register a cache purge hook');

    // 10c: Manual device code error renders retry button that resets back to idle form
    await act(async () => {
      activeRoot!.unmount();
    });
    (activeDom.window.location as { assign(u: string): void }).assign('https://workspace.example.test/device');
    activeRoot = createRoot(activeDom.rootContainer as unknown as Element);
    await act(async () => {
      activeRoot!.render(
        React.createElement(AppDeviceVerifyPage, {
          plugin,
          locale: 'en',
          onToggleLocale: () => {},
          resolvedScheme: 'light',
          onSetTheme: () => {},
          user: SAMPLE_USER,
          fetchImpl: (async () =>
            new Response(JSON.stringify({ ok: false, code: 'DEVICE_CODE_NOT_FOUND' }), { status: 404 })) as typeof fetch,
          onBackToWorkbench: () => {},
        }),
      );
      await flushMicrotasks();
    });

    const codeForm = findByAttr(activeDom.body, 'data-testid', 'device-code-form')[0];
    assert.ok(codeForm, 'Manual device code form must render when no user_code query param is present');
    await act(async () => {
      codeForm.dispatchEvent({ type: 'submit', bubbles: true });
      await flushMicrotasks();
    });
    const retryBtn = findByAttr(activeDom.body, 'data-testid', 'device-retry-code-btn')[0];
    assert.ok(retryBtn, 'Error state in manual entry mode must render retry button');
    await act(async () => {
      retryBtn.dispatchEvent({ type: 'click', bubbles: true });
      await flushMicrotasks();
    });
    assert.equal(findByAttr(activeDom.body, 'data-testid', 'device-code-form').length, 1, 'Clicking retry must return to manual code form');
  });

  test('11. CBI-75: Starter resolveShellPostLoginPath and AppShellHost preserve /device?user_code=... and /?query returnTo while rejecting open redirects', async () => {
    const { resolveShellPostLoginPath } = await import('../src/index.ts');

    assert.equal(
      resolveShellPostLoginPath('/device', '?user_code=ABCD-2345', '/'),
      '/device?user_code=ABCD-2345',
    );
    assert.equal(
      resolveShellPostLoginPath('/device', '?user_code=ABCD-2345&error=LOGIN_NOT_ALLOWED&auth_error=1', '/'),
      '/device?user_code=ABCD-2345',
    );
    assert.equal(
      resolveShellPostLoginPath('/device', '?user_code=ABCD-2345&error=NOT_IN_ALLOWLIST', '/'),
      '/device?user_code=ABCD-2345',
    );
    assert.equal(
      resolveShellPostLoginPath(
        '/login',
        `?returnTo=${encodeURIComponent('/device?user_code=ABCD-2345')}`,
        'overview',
      ),
      '/device?user_code=ABCD-2345',
    );
    assert.equal(
      resolveShellPostLoginPath(
        '/login',
        `?returnTo=${encodeURIComponent('/?datePreset=this_month')}`,
        'overview',
      ),
      '/?datePreset=this_month',
    );
    assert.equal(resolveShellPostLoginPath('/login', '', 'overview'), 'overview');
    assert.equal(resolveShellPostLoginPath('/status', '', 'overview'), 'overview');

    for (const unsafe of [
      'https://evil.example/device?user_code=ABCD-2345',
      '//evil.example/device?user_code=ABCD-2345',
      '/\\evil.example/device',
      '/%2f%2fevil.example/device',
      '/..//evil.example/device',
      '/login?returnTo=/device',
      '/status',
    ]) {
      assert.equal(
        resolveShellPostLoginPath('/login', `?returnTo=${encodeURIComponent(unsafe)}`, 'overview'),
        'overview',
        `Expected unsafe returnTo "${unsafe}" to fall back to default route`,
      );
    }

    // Mounted AppShell: authenticated landing on /login?returnTo=/device?user_code=ABCD-2345 redirects straight to /device?user_code=ABCD-2345
    activeDom = installDomHarness({
      href: `https://bi.example.org/login?returnTo=${encodeURIComponent('/device?user_code=ABCD-2345')}`,
    });
    const { AppShell } = await import('../src/index.ts');
    const plugin = createSyntheticPlugin(false);
    const verifyUrls: string[] = [];
    const fetchStub = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/auth/device/verify')) {
        verifyUrls.push(url);
        return new Response(
          JSON.stringify({
            ok: true,
            userCode: 'ABCD-2345',
            clientId: 'bi-mcp-cli',
            scope: 'mcp:read',
            status: 'PENDING',
            expiresIn: 300,
            activeProvider: 'mock',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true, views: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    activeRoot = createRoot(activeDom.rootContainer as unknown as Element);
    await act(async () => {
      activeRoot!.render(
        React.createElement(AppShell, {
          plugin,
          auth: { enabled: false, fetchImpl: fetchStub, clientAuthHooks: [] },
        }),
      );
      await flushMicrotasks(12);
    });

    const loc = activeDom.window.location as { pathname: string; search: string };
    assert.equal(loc.pathname, '/device');
    assert.equal(loc.search, '?user_code=ABCD-2345');
    assert.ok(
      verifyUrls.some((u) => u.includes('/api/auth/device/verify?user_code=ABCD-2345')),
      'AppShell must auto-load /api/auth/device/verify?user_code=ABCD-2345 after redirecting from /login?returnTo=...',
    );

    // Mounted AppShell (unauthenticated, auth enabled): landing on /login?returnTo=/device?user_code=ABCD-2345
    // passes resolved postLoginPath into <AppLoginPage> so clicking primary SSO forwards returnTo cleanly
    await act(async () => {
      activeRoot!.unmount();
    });
    activeDom.cleanup();
    activeDom = installDomHarness({
      href: `https://bi.example.org/login?returnTo=${encodeURIComponent('/device?user_code=ABCD-2345')}`,
    });
    const unauthFetchStub = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/auth/session')) {
        return new Response(JSON.stringify({ ok: false, authenticated: false }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/api/auth/providers')) {
        return new Response(
          JSON.stringify({
            ok: true,
            activeProvider: 'oidc',
            providers: [
              {
                id: 'oidc',
                displayName: 'Okta Enterprise',
                kind: 'oidc',
                enabled: true,
                configured: true,
                supportsDirectLogin: false,
                supportsRedirectLogin: true,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    activeRoot = createRoot(activeDom.rootContainer as unknown as Element);
    await act(async () => {
      activeRoot!.render(
        React.createElement(AppShell, {
          plugin,
          auth: { enabled: true, fetchImpl: unauthFetchStub, clientAuthHooks: [] },
        }),
      );
      await flushMicrotasks(12);
    });

    const primarySsoBtn = findByAttr(activeDom.body, 'data-testid', 'login-primary-sso-btn')[0];
    assert.ok(primarySsoBtn, 'Unauthenticated AppShell must render AppLoginPage primary SSO button');
    await act(async () => {
      primarySsoBtn.dispatchEvent({ type: 'click', bubbles: true });
      await flushMicrotasks(8);
    });

    const unauthLoc = activeDom.window.location as { pathname: string; search: string };
    assert.equal(unauthLoc.pathname, '/api/auth/oidc/login');
    assert.equal(
      new URLSearchParams(unauthLoc.search).get('returnTo'),
      '/device?user_code=ABCD-2345',
      'AppLoginPage must preserve resolved returnTo=/device?user_code=ABCD-2345 on SSO login redirect',
    );
  });
});
