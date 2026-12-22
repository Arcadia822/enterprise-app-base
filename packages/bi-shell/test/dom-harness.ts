export interface MinimalElement {
  nodeType: number;
  tagName: string;
  nodeName: string;
  ownerDocument: MinimalDocument;
  parentNode: MinimalElement | null;
  childNodes: MinimalElement[];
  children: MinimalElement[];
  style: Record<string, unknown> & {
    setProperty(name: string, value: string): void;
    removeProperty(name: string): void;
    getPropertyValue(name: string): string;
  };
  attributes: Map<string, string>;
  listeners: Map<string, Set<(event: unknown) => void>>;
  textContent: string;
  className: string;
  dataset: Record<string, string>;
  disabled?: boolean;
  value?: string;
  readonly firstChild: MinimalElement | null;
  readonly lastChild: MinimalElement | null;
  readonly firstElementChild: MinimalElement | null;
  readonly lastElementChild: MinimalElement | null;
  readonly parentElement: MinimalElement | null;
  appendChild(child: MinimalElement): MinimalElement;
  insertBefore(child: MinimalElement, ref: MinimalElement | null): MinimalElement;
  removeChild(child: MinimalElement): MinimalElement;
  remove(): void;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  removeAttribute(name: string): void;
  hasAttribute(name: string): boolean;
  addEventListener(type: string, fn: (event: unknown) => void): void;
  removeEventListener(type: string, fn: (event: unknown) => void): void;
  dispatchEvent(event: { type: string; bubbles?: boolean; target?: unknown }): boolean;
  contains(other: MinimalElement | null): boolean;
  focus(): void;
  blur(): void;
  querySelector(selector: string): MinimalElement | null;
  querySelectorAll(selector: string): MinimalElement[];
  getBoundingClientRect(): { top: number; left: number; right: number; bottom: number; width: number; height: number; x: number; y: number; toJSON(): object };
}

export interface MinimalDocument {
  nodeType: number;
  defaultView: unknown;
  documentElement: MinimalElement;
  head: MinimalElement;
  body: MinimalElement;
  activeElement: MinimalElement | null;
  visibilityState: string;
  readyState: string;
  title: string;
  createElement(tag: string): MinimalElement;
  createElementNS(_ns: string, tag: string): MinimalElement;
  createTextNode(text: string): MinimalElement;
  createComment(text: string): MinimalElement;
  querySelector(selector: string): MinimalElement | null;
  querySelectorAll(selector: string): MinimalElement[];
  addEventListener(type: string, fn: (event: unknown) => void): void;
  removeEventListener(type: string, fn: (event: unknown) => void): void;
  dispatchEvent(event: { type: string }): boolean;
  contains(node: MinimalElement | null): boolean;
}

export class MemoryStorage implements Storage {
  private readonly map = new Map<string, string>();

  get length(): number {
    return this.map.size;
  }

  clear(): void {
    this.map.clear();
  }

  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }

  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null;
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }

  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
}

function matchesSimpleSelector(el: MinimalElement, selector: string): boolean {
  if (el.nodeType !== 1) return false;
  for (const part of selector.split(',').map((s) => s.trim()).filter(Boolean)) {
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
    if (el.tagName.toLowerCase() === part.toLowerCase()) return true;
  }
  return false;
}

function collectMatching(
  root: MinimalElement,
  selector: string,
  out: MinimalElement[] = [],
): MinimalElement[] {
  for (const child of root.childNodes) {
    if (matchesSimpleSelector(child, selector)) out.push(child);
    collectMatching(child, selector, out);
  }
  return out;
}

function createElement(tag: string, ownerDocument: MinimalDocument, nodeType = 1): MinimalElement {
  const el: MinimalElement = {
    nodeType,
    tagName: nodeType === 1 ? tag.toUpperCase() : '',
    nodeName: nodeType === 1 ? tag.toUpperCase() : tag,
    ownerDocument,
    parentNode: null,
    childNodes: [],
    children: [],
    style: {
      setProperty(name: string, value: string) {
        (this as Record<string, unknown>)[name] = value;
      },
      removeProperty(name: string) {
        delete (this as Record<string, unknown>)[name];
      },
      getPropertyValue(name: string) {
        return typeof (this as Record<string, unknown>)[name] === 'string'
          ? ((this as Record<string, unknown>)[name] as string)
          : '';
      },
    },
    attributes: new Map(),
    listeners: new Map(),
    textContent: '',
    className: '',
    dataset: {},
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
    appendChild(child: MinimalElement) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = el;
      el.childNodes.push(child);
      if (child.nodeType === 1) el.children.push(child);
      return child;
    },
    insertBefore(child: MinimalElement, ref: MinimalElement | null) {
      if (!ref) return el.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = el;
      const idx = el.childNodes.indexOf(ref);
      if (idx >= 0) el.childNodes.splice(idx, 0, child);
      else el.childNodes.push(child);
      el.children = el.childNodes.filter((n) => n.nodeType === 1);
      return child;
    },
    removeChild(child: MinimalElement) {
      const idx = el.childNodes.indexOf(child);
      if (idx >= 0) el.childNodes.splice(idx, 1);
      const cIdx = el.children.indexOf(child);
      if (cIdx >= 0) el.children.splice(cIdx, 1);
      child.parentNode = null;
      return child;
    },
    remove() {
      if (el.parentNode) el.parentNode.removeChild(el);
    },
    setAttribute(name: string, value: string) {
      el.attributes.set(name, String(value));
      if (name === 'class') el.className = String(value);
      if (name === 'value') el.value = String(value);
      if (name === 'disabled') el.disabled = true;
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
      let cur: MinimalElement | null = el;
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
    contains(other: MinimalElement | null) {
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
      if (ownerDocument.activeElement === el) ownerDocument.activeElement = ownerDocument.body;
    },
    querySelector(selector: string) {
      return collectMatching(el, selector)[0] ?? null;
    },
    querySelectorAll(selector: string) {
      return collectMatching(el, selector);
    },
    getBoundingClientRect() {
      return { top: 0, left: 0, right: 120, bottom: 32, width: 120, height: 32, x: 0, y: 0, toJSON() { return {}; } };
    },
  };
  return el;
}

export interface MinimalDom {
  readonly document: MinimalDocument;
  readonly window: Record<string, unknown>;
  readonly rootContainer: MinimalElement;
  readonly localStorage: MemoryStorage;
  readonly sessionStorage: MemoryStorage;
  cleanup(): void;
}

export function installMinimalDom(options: { readonly lang?: string } = {}): MinimalDom {
  const g = globalThis as Record<string, unknown>;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const setGlobal = (key: string, value: unknown) => {
    if (!saved.has(key)) {
      saved.set(key, Object.getOwnPropertyDescriptor(g, key));
    }
    Object.defineProperty(g, key, { configurable: true, writable: true, value });
  };

  const docListeners = new Map<string, Set<(ev: unknown) => void>>();
  const winListeners = new Map<string, Set<(ev: unknown) => void>>();

  const doc = {
    nodeType: 9,
    defaultView: null,
    documentElement: null,
    head: null,
    body: null,
    activeElement: null,
    visibilityState: 'visible',
    readyState: 'complete',
    title: '',
    createElement(tag: string) {
      return createElement(tag, doc, 1);
    },
    createElementNS(_ns: string, tag: string) {
      return createElement(tag, doc, 1);
    },
    createTextNode(text: string) {
      const node = createElement('#text', doc, 3);
      node.textContent = text;
      return node;
    },
    createComment(text: string) {
      const node = createElement('#comment', doc, 8);
      node.textContent = text;
      return node;
    },
    querySelector(selector: string) {
      return doc.body.querySelector(selector);
    },
    querySelectorAll(selector: string) {
      return doc.body.querySelectorAll(selector);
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
      for (const fn of Array.from(docListeners.get(event.type) ?? [])) fn(event);
      return true;
    },
    contains(node: MinimalElement | null) {
      return doc.documentElement.contains(node);
    },
  } as unknown as MinimalDocument;

  doc.documentElement = createElement('html', doc, 1);
  Object.defineProperty(doc.documentElement, 'lang', {
    configurable: true,
    get() {
      return doc.documentElement.getAttribute('lang') ?? '';
    },
    set(value: string) {
      doc.documentElement.setAttribute('lang', String(value));
    },
  });
  doc.head = createElement('head', doc, 1);
  doc.body = createElement('body', doc, 1);
  if (options.lang) doc.documentElement.setAttribute('lang', options.lang);
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);
  const rootContainer = createElement('div', doc, 1);
  doc.body.appendChild(rootContainer);

  const localStorage = new MemoryStorage();
  const sessionStorage = new MemoryStorage();

  const winListenersMap = winListeners;
  const fakeWindow: Record<string, unknown> = {
    document: doc,
    location: {
      href: 'https://workspace.example.test/',
      reload() {},
    },
    history: { pushState() {}, replaceState() {} },
    localStorage,
    sessionStorage,
    innerWidth: 1280,
    innerHeight: 800,
    navigator: { userAgent: 'Mozilla/5.0 Chrome/130.0', language: 'zh-CN' },
    matchMedia: () => ({
      matches: false,
      media: '',
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }),
    addEventListener(type: string, fn: (ev: unknown) => void) {
      let set = winListenersMap.get(type);
      if (!set) {
        set = new Set();
        winListenersMap.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (ev: unknown) => void) {
      winListenersMap.get(type)?.delete(fn);
    },
    dispatchEvent(ev: { type: string }) {
      for (const fn of Array.from(winListenersMap.get(ev.type) ?? [])) fn(ev);
      return true;
    },
    requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    setTimeout,
    clearTimeout,
    HTMLElement: class FakeHTMLElement {},
    HTMLIFrameElement: class FakeIFrameElement {},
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
  doc.defaultView = fakeWindow;

  setGlobal('window', fakeWindow);
  setGlobal('document', doc);
  setGlobal('navigator', fakeWindow.navigator);
  setGlobal('localStorage', localStorage);
  setGlobal('sessionStorage', sessionStorage);
  setGlobal('HTMLElement', fakeWindow.HTMLElement);
  setGlobal('HTMLIFrameElement', fakeWindow.HTMLIFrameElement);
  setGlobal('HTMLFormElement', fakeWindow.HTMLFormElement);
  setGlobal('Element', fakeWindow.Element);
  setGlobal('Node', fakeWindow.Node);
  setGlobal('Event', fakeWindow.Event);
  setGlobal('MouseEvent', fakeWindow.MouseEvent);
  setGlobal('IS_REACT_ACT_ENVIRONMENT', true);

  return {
    document: doc,
    window: fakeWindow,
    rootContainer,
    localStorage,
    sessionStorage,
    cleanup() {
      for (const [key, desc] of saved.entries()) {
        if (desc) Object.defineProperty(g, key, desc);
        else Reflect.deleteProperty(g, key);
      }
    },
  };
}

export function collectText(node: MinimalElement | null | undefined): string {
  if (!node) return '';
  if (node.nodeType === 3) return node.textContent || '';
  if (node.childNodes.length === 0) return node.textContent || '';
  return node.childNodes.map((child) => collectText(child)).join('');
}

export function findByAttr(
  root: MinimalElement,
  attr: string,
  value: string,
): MinimalElement[] {
  const out: MinimalElement[] = [];
  const walk = (node: MinimalElement) => {
    if (node.nodeType === 1 && node.getAttribute(attr) === value) out.push(node);
    for (const child of node.childNodes) walk(child);
  };
  walk(root);
  return out;
}
