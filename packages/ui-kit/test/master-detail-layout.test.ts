import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_KIT_ROOT = path.resolve(__dirname, '..');
const LAYOUT_TSX_PATH = path.join(UI_KIT_ROOT, 'src/arc/master-detail-layout/master-detail-layout.tsx');
const LAYOUT_CSS_PATH = path.join(
  UI_KIT_ROOT,
  'src/arc/master-detail-layout/master-detail-layout.module.css',
);
const ARC_INDEX_PATH = path.join(UI_KIT_ROOT, 'src/arc/index.ts');
const ROOT_INDEX_PATH = path.join(UI_KIT_ROOT, 'src/index.ts');

interface MiniNode {
  nodeType: number;
  tagName?: string;
  children?: MiniNode[];
  parentNode: MiniNode | null;
  textContent: string;
  data?: string;
  style?: Record<string, string>;
  attributes?: Map<string, string>;
  getAttribute?: (name: string) => string | null;
  hasAttribute?: (name: string) => boolean;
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

function triggerReactEvent(el: MiniNode, handlerName: string): void {
  const key = Object.keys(el).find((prop) => prop.startsWith('__reactProps$'));
  if (!key) return;
  const props = (el as unknown as Record<string, Record<string, unknown>>)[key];
  const fn = props?.[handlerName];
  if (typeof fn === 'function') {
    fn({ preventDefault() {}, stopPropagation() {}, target: el, currentTarget: el });
  }
}

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function installDomHarness(): { rootContainer: MiniNode; cleanup: () => void } {
  const prev = {
    window: (globalThis as Record<string, unknown>).window,
    document: (globalThis as Record<string, unknown>).document,
    HTMLElement: (globalThis as Record<string, unknown>).HTMLElement,
    HTMLIFrameElement: (globalThis as Record<string, unknown>).HTMLIFrameElement,
    SVGElement: (globalThis as Record<string, unknown>).SVGElement,
    Element: (globalThis as Record<string, unknown>).Element,
    Node: (globalThis as Record<string, unknown>).Node,
    Event: (globalThis as Record<string, unknown>).Event,
    ResizeObserver: (globalThis as Record<string, unknown>).ResizeObserver,
    requestAnimationFrame: (globalThis as Record<string, unknown>).requestAnimationFrame,
    cancelAnimationFrame: (globalThis as Record<string, unknown>).cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  };

  class FakeEvent {
    type: string;
    constructor(type: string) {
      this.type = type;
    }
    preventDefault() {}
    stopPropagation() {}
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
      return idx >= 0 ? (this.parentNode.children[idx + 1] ?? null) : null;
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
    dataset: Record<string, string> = {};
    scrollHeight = 400;
    clientHeight = 400;
    scrollWidth = 400;
    clientWidth = 400;
    scrollTop = 0;
    scrollLeft = 0;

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
    }
    removeAttribute(name: string) {
      this.attributes.delete(name);
    }
    getAttribute(name: string): string | null {
      return this.attributes.has(name) ? this.attributes.get(name)! : null;
    }
    hasAttribute(name: string): boolean {
      return this.attributes.has(name);
    }
    addEventListener() {}
    removeEventListener() {}
  }

  class FakeSvgElement extends FakeElement {}
  class FakeIframeElement extends FakeElement {}

  const fakeDoc: Record<string, unknown> = {
    nodeType: 9,
    hidden: false,
    defaultView: null,
    documentElement: new FakeElement('html'),
    body: new FakeElement('body'),
    createElement(tag: string) {
      const el = new FakeElement(tag);
      el.ownerDocument = fakeDoc;
      return el;
    },
    createElementNS(_ns: string, tag: string) {
      const el = new FakeSvgElement(tag);
      el.ownerDocument = fakeDoc;
      return el;
    },
    createTextNode(text: string) {
      const node = new FakeText(text);
      node.ownerDocument = fakeDoc;
      return node;
    },
    addEventListener() {},
    removeEventListener() {},
  };

  const rootContainer = (fakeDoc.createElement as (tag: string) => FakeElement)('div');
  (fakeDoc.body as FakeElement).appendChild(rootContainer);

  const fakeWin = {
    document: fakeDoc,
    HTMLIFrameElement: FakeIframeElement,
    HTMLElement: FakeElement,
    SVGElement: FakeSvgElement,
    Element: FakeElement,
    Node: FakeNode,
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
  };
  fakeDoc.defaultView = fakeWin;

  Object.assign(globalThis, {
    window: fakeWin,
    document: fakeDoc,
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeIframeElement,
    SVGElement: FakeSvgElement,
    Element: FakeElement,
    Node: FakeNode,
    Event: FakeEvent,
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  return {
    rootContainer: rootContainer as unknown as MiniNode,
    cleanup: () => {
      for (const [key, val] of Object.entries(prev)) {
        if (val === undefined) delete (globalThis as Record<string, unknown>)[key];
        else (globalThis as Record<string, unknown>)[key] = val;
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

describe('MasterDetailLayout & MasterDetailItem (#191/#192)', () => {
  test('1. Encapsulates Linear T-junction, padded inset rounded items, theme tokens, zero native overflow, and 100% domain-agnostic exports', () => {
    const tsx = fs.readFileSync(LAYOUT_TSX_PATH, 'utf8');
    const css = fs.readFileSync(LAYOUT_CSS_PATH, 'utf8');
    const arcIndex = fs.readFileSync(ARC_INDEX_PATH, 'utf8');
    const rootIndex = fs.readFileSync(ROOT_INDEX_PATH, 'utf8');

    for (const [label, src] of [
      ['master-detail-layout.tsx', tsx],
      ['master-detail-layout.module.css', css],
      ['arc/index.ts', arcIndex],
    ] as const) {
      assert.equal(/domains\//i.test(src), false, `${label} must remain 100% domain-agnostic`);
    }

    assert.match(arcIndex, /master-detail-layout/);
    assert.match(rootIndex, /master-detail-layout/);

    assert.match(css, /\.root\s*\{[^}]*border-top:\s*1px solid var\(--border-subtle\);/s);
    assert.match(css, /\.listPane\s*\{[^}]*border-right:\s*1px solid var\(--border-subtle\);/s);
    assert.match(
      css,
      /\.listInner\s*\{[^}]*gap:\s*2px;[^}]*padding:\s*6px 8px var\(--space-5\);/s,
    );

    const itemMatch = css.match(/\.item\s*\{([^}]*)\}/s);
    assert.ok(itemMatch, '.item rule must exist');
    assert.equal(itemMatch[1].includes('border-left'), false, '.item must NOT have left accent bar');
    assert.equal(itemMatch[1].includes('border-bottom'), false, '.item must NOT have bottom border divider');
    assert.match(itemMatch[1], /border-radius:\s*8px;/);
    assert.match(
      css,
      /:where\(\.item\)\s*\{[^}]*padding:\s*9px 10px;[^}]*\}/s,
      ':where(.item) must provide zero-specificity default padding: 9px 10px',
    );

    assert.match(
      css,
      /\.item:hover:not\(\[data-selected="true"\]\)\s*\{[^}]*background:\s*color-mix\(in oklab,\s*var\(--foreground\)\s*2\.5%,\s*transparent\);/s,
    );
    assert.match(
      css,
      /\.item\[data-selected="true"\]\s*\{[^}]*background:\s*color-mix\(in oklab,\s*var\(--foreground\)\s*4\.5%,\s*var\(--surface\)\);/s,
    );
    assert.match(css, /:global\(:root\[data-theme="dark"\]\)\s*\.item\[data-selected="true"\]/);
    assert.match(css, /:global\(:root\[data-contrast="high"\]\)\s*\.item\[data-selected="true"\]/);
    assert.match(css, /:global\(:root\[data-reduce-motion="true"\]\)\s*\.item/);
    assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
    assert.match(
      css,
      /@container\s+screen-main\s*\(max-width:\s*960px\)\s*\{[\s\S]*\.root\[data-variant="framed"\]\s*\{\s*max-height:\s*none;\s*\}[\s\S]*\.root\[data-variant="framed"\]\s+\.listPane\s*\{\s*max-height:\s*clamp\(240px,\s*38dvh,\s*320px\);/,
      'Framed MasterDetailLayout must clear root max-height and cap listPane height in @container stacked mode',
    );
    assert.match(
      css,
      /@media\s*\(max-width:\s*960px\)\s*\{[\s\S]*\.root\[data-variant="framed"\]\s*\{\s*max-height:\s*none;\s*\}[\s\S]*\.root\[data-variant="framed"\]\s+\.listPane\s*\{\s*max-height:\s*clamp\(240px,\s*38dvh,\s*320px\);/,
      'Framed MasterDetailLayout must clear root max-height and cap listPane height in @media stacked mode',
    );
    assert.match(css, /\.listPane\s*>\s*\.listScroll\s*\{[^}]*flex:\s*1\s+1\s+0;/s);
    assert.match(css, /\.detailPane\s*>\s*\.detailScroll\s*\{[^}]*flex:\s*1\s+1\s+0;/s);
    assert.equal(
      /overflow(-[xy])?:\s*(auto|scroll)/.test(css),
      false,
      'master-detail-layout.module.css must delegate scrolling to ScrollArea (0 native scrollbars)',
    );
  });

  test('2. Renders listHeader, selectable MasterDetailItem rows with ref forwarding, and scrollable detail pane across flush and framed variants', async () => {
    const harness = installDomHarness();
    cleanups.push(harness.cleanup);

    const { MasterDetailLayout, MasterDetailItem } = await import('../src/arc/index.ts');

    const capturedRefs: Array<HTMLButtonElement | null> = [];
    function DemoSplit({ variant }: { variant: 'flush' | 'framed' }) {
      const [activeId, setActiveId] = React.useState('item-1');
      const items = [
        { id: 'item-1', title: 'First Entry', detail: 'Detail body 1' },
        { id: 'item-2', title: 'Second Entry', detail: 'Detail body 2' },
      ];
      const current = items.find((i) => i.id === activeId)!;
      return React.createElement(MasterDetailLayout, {
        variant,
        testId: 'md-root',
        listPaneTestId: 'md-list-pane',
        listTestId: 'md-list-scroll',
        detailTestId: 'md-detail-pane',
        listWidth: variant === 'framed' ? 'compact' : 'wide',
        listHeader: React.createElement('div', { 'data-testid': 'md-header' }, 'Header Slot'),
        list: items.map((item) =>
          React.createElement(
            MasterDetailItem,
            {
              key: item.id,
              ref: (node: HTMLButtonElement | null) => {
                if (item.id === 'item-1') capturedRefs.push(node);
              },
              selected: item.id === activeId,
              align: variant === 'framed' ? 'center' : 'start',
              ...({ 'data-testid': `md-item-${item.id}` } as Record<string, string>),
              onClick: () => setActiveId(item.id),
            },
            item.title,
          ),
        ),
        detail: React.createElement('div', { 'data-testid': 'md-detail-content' }, current.detail),
      });
    }

    let root: Root | null = null;
    await act(async () => {
      root = createRoot(harness.rootContainer as unknown as Element);
      cleanups.push(() => {
        act(() => {
          root?.unmount();
        });
      });
      root.render(React.createElement(DemoSplit, { variant: 'flush' }));
      await flushMicrotasks(4);
    });

    const rootEl = findByAttr(harness.rootContainer, 'data-testid', 'md-root')[0]!;
    assert.equal(rootEl.getAttribute?.('data-variant'), 'flush');
    assert.ok(findByAttr(harness.rootContainer, 'data-testid', 'md-header')[0]);
    assert.ok(capturedRefs.some((r) => r !== null), 'MasterDetailItem must forward button ref');

    const item1 = findByAttr(harness.rootContainer, 'data-testid', 'md-item-item-1')[0]!;
    const item2 = findByAttr(harness.rootContainer, 'data-testid', 'md-item-item-2')[0]!;
    assert.equal(item1.getAttribute?.('data-selected'), 'true');
    assert.equal(item2.getAttribute?.('data-selected'), null);
    assert.equal(
      collectText(findByAttr(harness.rootContainer, 'data-testid', 'md-detail-content')[0]!),
      'Detail body 1',
    );

    await act(async () => {
      triggerReactEvent(item2, 'onClick');
      await flushMicrotasks(4);
    });
    assert.equal(item1.getAttribute?.('data-selected'), null);
    assert.equal(item2.getAttribute?.('data-selected'), 'true');
    assert.equal(
      collectText(findByAttr(harness.rootContainer, 'data-testid', 'md-detail-content')[0]!),
      'Detail body 2',
    );

    await act(async () => {
      root!.render(React.createElement(DemoSplit, { variant: 'framed' }));
      await flushMicrotasks(4);
    });
    assert.equal(rootEl.getAttribute?.('data-variant'), 'framed');
    assert.equal(
      findByAttr(harness.rootContainer, 'data-testid', 'md-item-item-1')[0]?.getAttribute?.('data-align'),
      'center',
    );
  });
});
