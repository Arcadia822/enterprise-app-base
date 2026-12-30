import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React, { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  OrgCascadeSelectorProps,
  OrgTreeNode,
} from '../src/arc/org-tree-picker/index.ts';

let RootOrgCascadeSelector: typeof import('../src/index.ts').OrgCascadeSelector;
let RootOrgScopeSelect: typeof import('../src/index.ts').OrgScopeSelect;
let RootOrgTreePicker: typeof import('../src/index.ts').OrgTreePicker;
let rootResolveOrgCascadeState: typeof import('../src/index.ts').resolveOrgCascadeState;
let ArcOrgCascadeSelector: typeof import('../src/arc/index.ts').OrgCascadeSelector;
let OrgCascadeSelector: typeof import('../src/arc/org-tree-picker/index.ts').OrgCascadeSelector;
let buildAuthorizedOrgHierarchy: typeof import('../src/arc/org-tree-picker/index.ts').buildAuthorizedOrgHierarchy;
let resolveAuthorizedNodeIdSet: typeof import('../src/arc/org-tree-picker/index.ts').resolveAuthorizedNodeIdSet;
let resolveOrgCascadeState: typeof import('../src/arc/org-tree-picker/index.ts').resolveOrgCascadeState;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_KIT_ROOT = path.resolve(__dirname, '..');
const CASCADE_TSX_PATH = path.join(
  UI_KIT_ROOT,
  'src/arc/org-tree-picker/org-cascade-selector.tsx',
);
const CASCADE_CSS_PATH = path.join(
  UI_KIT_ROOT,
  'src/arc/org-tree-picker/org-cascade-selector.module.css',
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
  { id: 'l1-finance', label: '财务中心' },
];

interface MiniNode {
  nodeType: number;
  tagName?: string;
  children?: MiniNode[];
  parentNode: MiniNode | null;
  textContent: string;
  data?: string;
  disabled?: boolean;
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

function findByTestId(root: MiniNode, testId: string): MiniNode | null {
  return walkElements(root, (el) => el.getAttribute?.('data-testid') === testId)[0] ?? null;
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

function triggerReactHandler(
  el: MiniNode,
  handlerName: string,
  eventInit: Record<string, unknown> = {},
): { defaultPrevented: boolean } {
  let defaultPrevented = false;
  const key = Object.keys(el).find((prop) => prop.startsWith('__reactProps$'));
  if (!key) return { defaultPrevented };
  const props = (el as unknown as Record<string, Record<string, unknown>>)[key];
  const fn = props?.[handlerName];
  if (typeof fn === 'function') {
    fn({
      preventDefault() {
        defaultPrevented = true;
      },
      stopPropagation() {},
      target: el,
      currentTarget: el,
      ...eventInit,
    });
  }
  return { defaultPrevented };
}

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function installDomHarness(): {
  doc: { activeElement: MiniNode | null };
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
    constructor(
      type: string,
      init: { key?: string; bubbles?: boolean; cancelable?: boolean } = {},
    ) {
      super(type, init);
      this.key = init.key ?? '';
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
    disabled = false;
    constructor(tagName: string, doc: FakeDocument) {
      super(1, doc);
      this.tagName = tagName.toUpperCase();
    }
    get className(): string {
      return this.attributes.get('class') ?? '';
    }
    set className(val: string) {
      this.setAttribute('class', val);
    }
    get textContent(): string {
      return this.children
        .map((c) => (c as MiniText | MiniElement).textContent ?? '')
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
    addEventListener(type: string, fn: (e: unknown) => void) {
      const set = this.listeners.get(type) ?? new Set();
      set.add(fn);
      this.listeners.set(type, set);
    }
    removeEventListener(type: string, fn: (e: unknown) => void) {
      this.listeners.get(type)?.delete(fn);
    }
    focus() {
      if (this.ownerDocument) this.ownerDocument.activeElement = this;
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
    addEventListener() {}
    removeEventListener() {}
  }

  const doc = new FakeDocument();
  const rootContainer = doc.createElement('div');
  doc.body.appendChild(rootContainer);

  const win = {
    document: doc,
    Event: MiniEvent,
    KeyboardEvent: MiniKeyboardEvent,
    HTMLElement: MiniElement,
    HTMLIFrameElement: FakeHTMLIFrameElement,
    SVGElement: FakeSVGElement,
    Element: MiniElement,
    Node: BaseNode,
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
    KeyboardEvent: MiniKeyboardEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  return {
    doc: doc as unknown as { activeElement: MiniNode | null },
    rootContainer: rootContainer as unknown as MiniNode,
    cleanup() {
      for (const [k, v] of Object.entries(prevGlobals)) {
        if (v === undefined) delete (globalThis as Record<string, unknown>)[k];
        else (globalThis as Record<string, unknown>)[k] = v;
      }
    },
  };
}

function StatefulCascadeHarness(
  props: Omit<OrgCascadeSelectorProps, 'value' | 'onValueChange'> & {
    readonly initialValue: string;
    readonly onChangeLog?: (next: string) => void;
  },
) {
  const { initialValue, onChangeLog, ...rest } = props;
  const [value, setValue] = useState(initialValue);
  return React.createElement(OrgCascadeSelector, {
    ...rest,
    value,
    onValueChange: (next) => {
      onChangeLog?.(next);
      setValue(next);
    },
  });
}

describe('OrgCascadeSelector (ui-kit): 3-row auto-expanding cascade, deep-link, RLS & a11y', () => {
  let root: Root | null = null;
  let dom: ReturnType<typeof installDomHarness> | null = null;

  before(async () => {
    const bootstrapDom = installDomHarness();
    try {
      const rootMod = await import('../src/index.ts');
      const arcMod = await import('../src/arc/index.ts');
      const subpathMod = await import('../src/arc/org-tree-picker/index.ts');
      RootOrgCascadeSelector = rootMod.OrgCascadeSelector;
      RootOrgScopeSelect = rootMod.OrgScopeSelect;
      RootOrgTreePicker = rootMod.OrgTreePicker;
      rootResolveOrgCascadeState = rootMod.resolveOrgCascadeState;
      ArcOrgCascadeSelector = arcMod.OrgCascadeSelector;
      OrgCascadeSelector = subpathMod.OrgCascadeSelector;
      buildAuthorizedOrgHierarchy = subpathMod.buildAuthorizedOrgHierarchy;
      resolveAuthorizedNodeIdSet = subpathMod.resolveAuthorizedNodeIdSet;
      resolveOrgCascadeState = subpathMod.resolveOrgCascadeState;
    } finally {
      bootstrapDom.cleanup();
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

  test('1. Public barrel exports, backwards compatibility, semantic tokens, reduced-motion & zero domain leakage', () => {
    assert.equal(RootOrgCascadeSelector, OrgCascadeSelector);
    assert.equal(ArcOrgCascadeSelector, OrgCascadeSelector);
    assert.equal(rootResolveOrgCascadeState, resolveOrgCascadeState);
    assert.ok(RootOrgScopeSelect);
    assert.equal(RootOrgScopeSelect.displayName, 'OrgScopeSelect');
    assert.equal(typeof RootOrgTreePicker, 'function');

    const tsx = fs.readFileSync(CASCADE_TSX_PATH, 'utf8');
    const css = fs.readFileSync(CASCADE_CSS_PATH, 'utf8');

    assert.doesNotMatch(tsx, /domains\//, 'OrgCascadeSelector TSX must stay 100% domain-agnostic');
    assert.doesNotMatch(
      css,
      /#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(|\bhsla?\s*\(/,
      'OrgCascadeSelector CSS must use semantic tokens with zero hardcoded hex/rgb/hsl colors',
    );
    assert.doesNotMatch(
      css,
      /overflow(-x|-y)?\s*:\s*(auto|scroll)/i,
      'OrgCascadeSelector CSS must not introduce raw scrollbars',
    );
    assert.match(css, /flex-wrap:\s*wrap;/, 'Cascade rows must wrap cleanly on narrow viewports');
    assert.match(
      css,
      /:global\(:root\[data-theme="dark"\]\)/,
      'OrgCascadeSelector CSS must tune active/hover states for dark theme',
    );
    assert.match(
      css,
      /@media\s*\(prefers-reduced-motion:\s*reduce\)/,
      'OrgCascadeSelector CSS must honor prefers-reduced-motion',
    );
    assert.match(
      css,
      /:global\(:root\[data-reduce-motion="true"\]\)/,
      'OrgCascadeSelector CSS must honor user data-reduce-motion override',
    );
    assert.match(
      css,
      /:global\(:root\[data-contrast="high"\]\)/,
      'OrgCascadeSelector CSS must include high-contrast border overrides',
    );
    assert.match(
      css,
      /\.rowLabel\s*\{[\s\S]*?max-width:\s*100%;[\s\S]*?overflow:\s*hidden;[\s\S]*?text-overflow:\s*ellipsis;/,
      '.rowLabel must guard against horizontal overflow on narrow viewports',
    );

    const ssrHtml = renderToStaticMarkup(
      React.createElement(OrgCascadeSelector, {
        nodes: SAMPLE_ORG_NODES,
        value: 'l3-north',
        onValueChange: () => {},
      }),
    );
    assert.match(ssrHtml, /data-org-cascade-row="1"/);
    assert.match(ssrHtml, /data-org-cascade-row="2"/);
    assert.match(ssrHtml, /data-org-cascade-row="3"/);
    assert.match(ssrHtml, /全部组织/);
    assert.match(ssrHtml, /全部集团总部/);
    assert.match(ssrHtml, /全部交付中心/);
  });

  test('2. Row 1 always renders; selecting L1 -> Row 2 and L2 -> Row 3 auto-expands; switching back to all or leaf collapses child rows', async () => {
    dom = installDomHarness();
    const changeLog: string[] = [];

    root = createRoot(dom.rootContainer as unknown as Element);
    await act(async () => {
      root!.render(
        React.createElement(StatefulCascadeHarness, {
          nodes: SAMPLE_ORG_NODES,
          initialValue: 'all',
          onChangeLog: (next) => changeLog.push(next),
        }),
      );
      await flushMicrotasks();
    });

    // Initial state: only Row 1 rendered with 全部组织 active
    assert.equal(findByAttr(dom.rootContainer, 'data-org-cascade-row').length, 1);
    const allBtn = findByTestId(dom.rootContainer, 'org-cascade-selector-all-option')!;
    assert.equal(collectText(allBtn), '全部组织');
    assert.equal(allBtn.getAttribute?.('aria-pressed'), 'true');
    assert.equal(findByTestId(dom.rootContainer, 'org-cascade-selector-row-2'), null);
    assert.equal(findByTestId(dom.rootContainer, 'org-cascade-selector-row-3'), null);

    // Select L1 with L2 children -> Row 2 auto-expands showing 全部集团总部 + L2 children
    const hqBtn = findByTestId(dom.rootContainer, 'org-cascade-selector-option-l1-hq')!;
    await act(async () => {
      triggerReactHandler(hqBtn, 'onClick');
      await flushMicrotasks();
    });

    assert.equal(findByAttr(dom.rootContainer, 'data-org-cascade-row').length, 2);
    assert.equal(allBtn.getAttribute?.('aria-pressed'), 'false');
    assert.equal(hqBtn.getAttribute?.('aria-pressed'), 'true');
    assert.equal(hqBtn.getAttribute?.('data-selection-state'), 'selected');
    const row2All = findByTestId(dom.rootContainer, 'org-cascade-selector-row-2-all-option')!;
    assert.equal(collectText(row2All), '全部集团总部');
    assert.equal(row2All.getAttribute?.('aria-pressed'), 'true');
    assert.ok(findByTestId(dom.rootContainer, 'org-cascade-selector-option-l2-delivery'));
    assert.ok(findByTestId(dom.rootContainer, 'org-cascade-selector-option-l2-platform'));
    assert.equal(findByTestId(dom.rootContainer, 'org-cascade-selector-row-3'), null);

    // Select L2 with L3 children -> Row 3 auto-expands showing 全部交付中心 + L3 children
    const deliveryBtn = findByTestId(dom.rootContainer, 'org-cascade-selector-option-l2-delivery')!;
    await act(async () => {
      triggerReactHandler(deliveryBtn, 'onClick');
      await flushMicrotasks();
    });

    assert.equal(findByAttr(dom.rootContainer, 'data-org-cascade-row').length, 3);
    assert.equal(hqBtn.getAttribute?.('aria-pressed'), 'true');
    assert.equal(hqBtn.getAttribute?.('data-ancestor'), 'true');
    assert.equal(hqBtn.getAttribute?.('data-selection-state'), 'ancestor');
    assert.equal(deliveryBtn.getAttribute?.('aria-pressed'), 'true');
    assert.equal(deliveryBtn.getAttribute?.('data-selection-state'), 'selected');
    const row3All = findByTestId(dom.rootContainer, 'org-cascade-selector-row-3-all-option')!;
    assert.equal(collectText(row3All), '全部交付中心');
    assert.equal(row3All.getAttribute?.('aria-pressed'), 'true');
    assert.ok(findByTestId(dom.rootContainer, 'org-cascade-selector-option-l3-north'));
    assert.ok(findByTestId(dom.rootContainer, 'org-cascade-selector-option-l3-south'));

    // Select L3 node -> ancestor chain stays active, L3 is exact selection
    const northBtn = findByTestId(dom.rootContainer, 'org-cascade-selector-option-l3-north')!;
    await act(async () => {
      triggerReactHandler(northBtn, 'onClick');
      await flushMicrotasks();
    });

    assert.equal(findByAttr(dom.rootContainer, 'data-org-cascade-row').length, 3);
    assert.equal(hqBtn.getAttribute?.('data-selection-state'), 'ancestor');
    assert.equal(deliveryBtn.getAttribute?.('data-selection-state'), 'ancestor');
    assert.equal(row3All.getAttribute?.('aria-pressed'), 'false');
    assert.equal(northBtn.getAttribute?.('aria-pressed'), 'true');
    assert.equal(northBtn.getAttribute?.('data-selection-state'), 'selected');

    // Click 全部交付中心 in Row 3 -> selects L2 while keeping Row 3 open with 全部交付中心 active
    await act(async () => {
      triggerReactHandler(row3All, 'onClick');
      await flushMicrotasks();
    });
    assert.equal(findByAttr(dom.rootContainer, 'data-org-cascade-row').length, 3);
    assert.equal(row3All.getAttribute?.('aria-pressed'), 'true');
    assert.equal(northBtn.getAttribute?.('aria-pressed'), 'false');
    assert.equal(deliveryBtn.getAttribute?.('data-selection-state'), 'selected');

    // Click 全部集团总部 in Row 2 -> Row 3 auto-collapses, Row 2 stays expanded
    await act(async () => {
      triggerReactHandler(row2All, 'onClick');
      await flushMicrotasks();
    });
    assert.equal(findByAttr(dom.rootContainer, 'data-org-cascade-row').length, 2);
    assert.equal(findByTestId(dom.rootContainer, 'org-cascade-selector-row-3'), null);
    assert.equal(row2All.getAttribute?.('aria-pressed'), 'true');

    // Select leaf L1 (财务中心, no children) -> Row 2 auto-collapses
    const financeBtn = findByTestId(dom.rootContainer, 'org-cascade-selector-option-l1-finance')!;
    await act(async () => {
      triggerReactHandler(financeBtn, 'onClick');
      await flushMicrotasks();
    });
    assert.equal(findByAttr(dom.rootContainer, 'data-org-cascade-row').length, 1);
    assert.equal(financeBtn.getAttribute?.('aria-pressed'), 'true');

    // Expand L1 -> L2 -> L3 again, then click 全部组织 -> collapses back to 1 row
    await act(async () => {
      triggerReactHandler(hqBtn, 'onClick');
      await flushMicrotasks();
    });
    assert.equal(findByAttr(dom.rootContainer, 'data-org-cascade-row').length, 2);

    await act(async () => {
      triggerReactHandler(allBtn, 'onClick');
      await flushMicrotasks();
    });
    assert.equal(findByAttr(dom.rootContainer, 'data-org-cascade-row').length, 1);
    assert.equal(allBtn.getAttribute?.('aria-pressed'), 'true');

    assert.deepEqual(changeLog, [
      'l1-hq',
      'l2-delivery',
      'l3-north',
      'l2-delivery',
      'l1-hq',
      'l1-finance',
      'l1-hq',
      'all',
    ]);
  });

  test('3. URL deep-link external value (L2 & L3) immediately expands ancestor chain and highlights active path', async () => {
    dom = installDomHarness();
    root = createRoot(dom.rootContainer as unknown as Element);

    // Mount directly with deep-linked L3 value
    await act(async () => {
      root!.render(
        React.createElement(OrgCascadeSelector, {
          nodes: SAMPLE_ORG_NODES,
          value: 'l3-south',
          onValueChange: () => {},
        }),
      );
      await flushMicrotasks();
    });

    assert.equal(findByAttr(dom.rootContainer, 'data-org-cascade-row').length, 3);
    assert.equal(
      findByTestId(dom.rootContainer, 'org-cascade-selector-all-option')?.getAttribute?.('aria-pressed'),
      'false',
    );
    assert.equal(
      findByTestId(dom.rootContainer, 'org-cascade-selector-option-l1-hq')?.getAttribute?.('data-ancestor'),
      'true',
    );
    assert.equal(
      findByTestId(dom.rootContainer, 'org-cascade-selector-option-l2-delivery')?.getAttribute?.('data-ancestor'),
      'true',
    );
    assert.equal(
      findByTestId(dom.rootContainer, 'org-cascade-selector-option-l3-south')?.getAttribute?.('aria-pressed'),
      'true',
    );
    assert.equal(
      findByTestId(dom.rootContainer, 'org-cascade-selector-option-l3-south')?.getAttribute?.('title'),
      '集团总部 / 交付中心 / 华南交付大区',
    );

    // External URL update to L2 that has L3 children -> Row 2 AND Row 3 expand immediately
    await act(async () => {
      root!.render(
        React.createElement(OrgCascadeSelector, {
          nodes: SAMPLE_ORG_NODES,
          value: 'l2-platform',
          onValueChange: () => {},
        }),
      );
      await flushMicrotasks();
    });

    assert.equal(findByAttr(dom.rootContainer, 'data-org-cascade-row').length, 3);
    assert.equal(
      findByTestId(dom.rootContainer, 'org-cascade-selector-option-l2-platform')?.getAttribute?.('data-selection-state'),
      'selected',
    );
    assert.equal(
      collectText(findByTestId(dom.rootContainer, 'org-cascade-selector-row-3-all-option')!),
      '全部平台研发中心',
    );
    assert.equal(
      findByTestId(dom.rootContainer, 'org-cascade-selector-row-3-all-option')?.getAttribute?.('aria-pressed'),
      'true',
    );

    // External URL update to leaf L2 (no L3 children) -> only Row 1 & Row 2 expand
    await act(async () => {
      root!.render(
        React.createElement(OrgCascadeSelector, {
          nodes: SAMPLE_ORG_NODES,
          value: 'l2-enterprise',
          onValueChange: () => {},
        }),
      );
      await flushMicrotasks();
    });

    assert.equal(findByAttr(dom.rootContainer, 'data-org-cascade-row').length, 2);
    assert.equal(
      findByTestId(dom.rootContainer, 'org-cascade-selector-option-l1-sales')?.getAttribute?.('data-ancestor'),
      'true',
    );
    assert.equal(
      findByTestId(dom.rootContainer, 'org-cascade-selector-option-l2-enterprise')?.getAttribute?.('aria-pressed'),
      'true',
    );
  });

  test('4. V3 RLS safeguards: allowAll=false, selectableNodeIds/allowedNodeIds pruning, and unresolved non-all values NEVER highlight 全部组织', async () => {
    dom = installDomHarness();
    const unresolvedCalls: string[] = [];
    const selectedCalls: string[] = [];

    // Pure helper verification: intersection when both allowlists are specified
    const intersected = resolveAuthorizedNodeIdSet(
      ['l1-hq', 'l2-delivery', 'l3-north'],
      new Set(['l2-delivery', 'l3-north', 'l1-sales']),
    );
    assert.deepEqual([...(intersected ?? [])].sort(), ['l2-delivery', 'l3-north']);

    // Pruning intermediate ancestor promotes authorized child under nearest authorized ancestor
    const gapHierarchy = buildAuthorizedOrgHierarchy(
      SAMPLE_ORG_NODES,
      new Set(['l1-hq', 'l3-north']),
    );
    assert.equal(gapHierarchy.roots.length, 1);
    assert.equal(gapHierarchy.roots[0]?.id, 'l1-hq');
    assert.equal(gapHierarchy.roots[0]?.children.length, 1);
    assert.equal(gapHierarchy.roots[0]?.children[0]?.id, 'l3-north');

    // Empty allowlist is fail-closed (0 nodes)
    const emptyState = resolveOrgCascadeState({
      nodes: SAMPLE_ORG_NODES,
      value: 'l1-hq',
      allowAll: true,
      allValue: 'all',
      selectableNodeIds: [],
    });
    assert.equal(emptyState.row1Nodes.length, 0);
    assert.equal(emptyState.isAllSelected, false);
    assert.equal(emptyState.isUnresolved, true);

    root = createRoot(dom.rootContainer as unknown as Element);

    // Case A: allowAll=true, value is a missing/unauthorized org ID -> 全部组织 MUST NOT be highlighted
    await act(async () => {
      root!.render(
        React.createElement(OrgCascadeSelector, {
          nodes: SAMPLE_ORG_NODES,
          value: 'l1-sales',
          allowAll: true,
          selectableNodeIds: ['l1-hq', 'l2-delivery', 'l3-north'],
          unresolvedHint: '当前筛选组织不在授权范围内',
          onUnresolvedValue: (val) => unresolvedCalls.push(val),
          onValueChange: (next) => selectedCalls.push(next),
        }),
      );
      await flushMicrotasks();
    });

    const container = findByTestId(dom.rootContainer, 'org-cascade-selector')!;
    assert.equal(container.getAttribute?.('data-unresolved-value'), 'true');
    const allOption = findByTestId(dom.rootContainer, 'org-cascade-selector-all-option')!;
    assert.equal(
      allOption.getAttribute?.('aria-pressed'),
      'false',
      'Unresolved non-all value must NEVER mark 全部组织 as aria-pressed="true"',
    );
    assert.equal(
      allOption.getAttribute?.('data-active'),
      null,
      'Unresolved non-all value must NEVER mark 全部组织 as data-active',
    );
    assert.equal(
      findByTestId(dom.rootContainer, 'org-cascade-selector-option-l1-sales'),
      null,
      'Unauthorized L1 node must be hidden from DOM',
    );
    assert.equal(
      findByTestId(dom.rootContainer, 'org-cascade-selector-option-l1-finance'),
      null,
      'Unauthorized sibling L1 node must be hidden from DOM',
    );
    assert.ok(findByTestId(dom.rootContainer, 'org-cascade-selector-option-l1-hq'));
    assert.equal(
      collectText(findByTestId(dom.rootContainer, 'org-cascade-selector-unresolved-hint')!),
      '当前筛选组织不在授权范围内',
    );
    assert.deepEqual(unresolvedCalls, ['l1-sales']);

    // Case B: allowAll=false + restricted sub-tree (only L2 + L3 authorized -> L2 promoted to Row 1)
    await act(async () => {
      root!.render(
        React.createElement(OrgCascadeSelector, {
          nodes: SAMPLE_ORG_NODES,
          value: 'l3-north',
          allowAll: false,
          allowedNodeIds: ['l2-delivery', 'l3-north'],
          onUnresolvedValue: (val) => unresolvedCalls.push(val),
          onValueChange: (next) => selectedCalls.push(next),
        }),
      );
      await flushMicrotasks();
    });

    assert.equal(findByTestId(dom.rootContainer, 'org-cascade-selector-all-option'), null);
    assert.equal(findByAttr(dom.rootContainer, 'data-org-cascade-row').length, 2);
    assert.equal(
      findByTestId(dom.rootContainer, 'org-cascade-selector-option-l2-delivery')?.getAttribute?.('data-ancestor'),
      'true',
    );
    assert.equal(
      findByTestId(dom.rootContainer, 'org-cascade-selector-option-l3-north')?.getAttribute?.('aria-pressed'),
      'true',
    );

    // Case C: allowAll=false with value='all' -> unresolved, zero active pills
    await act(async () => {
      root!.render(
        React.createElement(OrgCascadeSelector, {
          nodes: SAMPLE_ORG_NODES,
          value: 'all',
          allowAll: false,
          allowedNodeIds: ['l2-delivery', 'l3-north'],
          onUnresolvedValue: (val) => unresolvedCalls.push(val),
          onValueChange: (next) => selectedCalls.push(next),
        }),
      );
      await flushMicrotasks();
    });

    assert.equal(container.getAttribute?.('data-unresolved-value'), 'true');
    assert.equal(findByAttr(dom.rootContainer, 'aria-pressed', 'true').length, 0);
    assert.deepEqual(unresolvedCalls, ['l1-sales', 'all']);
    assert.deepEqual(selectedCalls, []);

    // Case D: Recovering from an unresolved value by clicking 全部组织 succeeds cleanly
    const recoveredCalls: string[] = [];
    await act(async () => {
      root!.render(
        React.createElement(StatefulCascadeHarness, {
          nodes: SAMPLE_ORG_NODES,
          initialValue: 'l1-sales',
          allowAll: true,
          selectableNodeIds: ['l1-hq', 'l2-delivery', 'l3-north'],
          onChangeLog: (next) => recoveredCalls.push(next),
        }),
      );
      await flushMicrotasks();
    });
    const recoverAllBtn = findByTestId(dom.rootContainer, 'org-cascade-selector-all-option')!;
    assert.equal(recoverAllBtn.getAttribute?.('aria-pressed'), 'false');
    await act(async () => {
      triggerReactHandler(recoverAllBtn, 'onClick');
      await flushMicrotasks();
    });
    assert.equal(recoverAllBtn.getAttribute?.('aria-pressed'), 'true');
    assert.equal(
      findByTestId(dom.rootContainer, 'org-cascade-selector')?.getAttribute?.('data-unresolved-value'),
      null,
    );
    assert.deepEqual(recoveredCalls, ['all']);

    // Case E: allowAll=false with empty selectableNodeIds renders 0 visible rows fail-closed
    await act(async () => {
      root!.render(
        React.createElement(OrgCascadeSelector, {
          nodes: SAMPLE_ORG_NODES,
          value: 'l1-hq',
          allowAll: false,
          selectableNodeIds: [],
          onValueChange: () => {},
        }),
      );
      await flushMicrotasks();
    });
    assert.equal(
      findByTestId(dom.rootContainer, 'org-cascade-selector')?.getAttribute?.('data-visible-rows'),
      '0',
    );
    assert.equal(findByAttr(dom.rootContainer, 'data-org-cascade-row').length, 0);
  });

  test('5. Keyboard navigation (ArrowRight, ArrowLeft, Home, End) moves focus cleanly within a row and skips disabled pills', async () => {
    dom = installDomHarness();
    const nodesWithDisabled: readonly OrgTreeNode[] = [
      { id: 'l1-hq', label: '集团总部' },
      { id: 'l1-disabled', label: '停用部门', disabled: true },
      { id: 'l1-sales', label: '销售事业部' },
    ];
    const selected: string[] = [];

    root = createRoot(dom.rootContainer as unknown as Element);
    await act(async () => {
      root!.render(
        React.createElement(OrgCascadeSelector, {
          nodes: nodesWithDisabled,
          value: 'all',
          onValueChange: (next) => selected.push(next),
        }),
      );
      await flushMicrotasks();
    });

    const allBtn = findByTestId(dom.rootContainer, 'org-cascade-selector-all-option')!;
    const hqBtn = findByTestId(dom.rootContainer, 'org-cascade-selector-option-l1-hq')!;
    const disabledBtn = findByTestId(dom.rootContainer, 'org-cascade-selector-option-l1-disabled')!;
    const salesBtn = findByTestId(dom.rootContainer, 'org-cascade-selector-option-l1-sales')!;

    // Clicking disabled pill must not fire onValueChange
    await act(async () => {
      triggerReactHandler(disabledBtn, 'onClick');
      await flushMicrotasks();
    });
    assert.deepEqual(selected, []);

    // ArrowRight from 全部组织 -> 集团总部
    allBtn.focus?.();
    let res = triggerReactHandler(allBtn, 'onKeyDown', { key: 'ArrowRight' });
    assert.equal(res.defaultPrevented, true);
    assert.equal(dom.doc.activeElement, hqBtn);

    // ArrowRight from 集团总部 -> skips disabled 停用部门 -> focuses 销售事业部
    res = triggerReactHandler(hqBtn, 'onKeyDown', { key: 'ArrowRight' });
    assert.equal(res.defaultPrevented, true);
    assert.equal(dom.doc.activeElement, salesBtn);

    // ArrowRight from last enabled pill wraps back to 全部组织
    res = triggerReactHandler(salesBtn, 'onKeyDown', { key: 'ArrowRight' });
    assert.equal(res.defaultPrevented, true);
    assert.equal(dom.doc.activeElement, allBtn);

    // ArrowLeft from first pill wraps to last enabled pill (销售事业部)
    res = triggerReactHandler(allBtn, 'onKeyDown', { key: 'ArrowLeft' });
    assert.equal(res.defaultPrevented, true);
    assert.equal(dom.doc.activeElement, salesBtn);

    // Home jumps to first enabled pill, End jumps to last enabled pill
    res = triggerReactHandler(salesBtn, 'onKeyDown', { key: 'Home' });
    assert.equal(res.defaultPrevented, true);
    assert.equal(dom.doc.activeElement, allBtn);

    res = triggerReactHandler(allBtn, 'onKeyDown', { key: 'End' });
    assert.equal(res.defaultPrevented, true);
    assert.equal(dom.doc.activeElement, salesBtn);

    // Modified browser shortcuts (Alt/Meta/Ctrl + Arrow/Home) must NOT be intercepted
    salesBtn.focus?.();
    assert.equal(
      triggerReactHandler(salesBtn, 'onKeyDown', { key: 'ArrowLeft', altKey: true }).defaultPrevented,
      false,
    );
    assert.equal(dom.doc.activeElement, salesBtn);
    assert.equal(
      triggerReactHandler(salesBtn, 'onKeyDown', { key: 'ArrowRight', metaKey: true }).defaultPrevented,
      false,
    );
    assert.equal(dom.doc.activeElement, salesBtn);
    assert.equal(
      triggerReactHandler(salesBtn, 'onKeyDown', { key: 'Home', ctrlKey: true }).defaultPrevented,
      false,
    );
    assert.equal(dom.doc.activeElement, salesBtn);

    // Keyboard navigation works cleanly inside expanded Row 2 & Row 3 as well
    await act(async () => {
      root!.render(
        React.createElement(OrgCascadeSelector, {
          nodes: SAMPLE_ORG_NODES,
          value: 'l3-north',
          onValueChange: () => {},
        }),
      );
      await flushMicrotasks();
    });
    const row2All = findByTestId(dom.rootContainer, 'org-cascade-selector-row-2-all-option')!;
    const row2Delivery = findByTestId(dom.rootContainer, 'org-cascade-selector-option-l2-delivery')!;
    row2All.focus?.();
    assert.equal(triggerReactHandler(row2All, 'onKeyDown', { key: 'ArrowRight' }).defaultPrevented, true);
    assert.equal(dom.doc.activeElement, row2Delivery);

    const row3All = findByTestId(dom.rootContainer, 'org-cascade-selector-row-3-all-option')!;
    const row3South = findByTestId(dom.rootContainer, 'org-cascade-selector-option-l3-south')!;
    row3All.focus?.();
    assert.equal(triggerReactHandler(row3All, 'onKeyDown', { key: 'ArrowLeft' }).defaultPrevented, true);
    assert.equal(dom.doc.activeElement, row3South);
  });
});
