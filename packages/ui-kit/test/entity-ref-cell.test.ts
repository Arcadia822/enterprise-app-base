import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { PII_SENTINEL } from '../src/lib/privacy-obfuscation.ts';
import {
  ENTITY_REF_CELL_ATTR,
  EntityRefCell,
  EntityRefRegistryProvider,
  EntityRelationProvider,
  OrgRefCell,
  PersonRefCell,
  SINGLE_LINE_CELL_ATTR,
  extractRowEntityRef,
  extractRowEntityRelation,
  inferTableSchema,
  normalizeEntityRefVisualKind,
  resolveColumnEntityRef,
  resolveColumnEntityRelation,
  type EntityRefRegistry,
  type EntityRefSpec,
  type EntityRelationResolver,
  type TableColumnOverride,
} from '../src/index.ts';
import {
  SortableDataTable,
  type DataColumn,
} from '../src/arc/sortable-data-table/sortable-data-table.tsx';
import {
  DataTablePageLayout,
  type DataTableColumn,
} from '../src/arc/page-layouts/data-table-page-layout.tsx';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');
const UI_KIT_ROOT = path.resolve(__dirname, '..');
const GUARD_SCRIPT = path.join(REPO_ROOT, 'scripts/check-single-line-cells.mjs');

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

function triggerReactEvent(
  el: MiniNode,
  handlerName: string,
  extra?: Record<string, unknown>,
): { prevented: boolean; stopped: boolean } {
  const state = { prevented: false, stopped: false };
  const key = Object.keys(el).find((prop) => prop.startsWith('__reactProps$'));
  if (!key) return state;
  const props = (el as unknown as Record<string, Record<string, unknown>>)[key];
  const fn = props?.[handlerName];
  if (typeof fn === 'function') {
    fn({
      button: 0,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      pointerType: 'mouse',
      preventDefault() {
        state.prevented = true;
      },
      stopPropagation() {
        state.stopped = true;
      },
      target: el,
      currentTarget: el,
      ...extra,
    });
  }
  return state;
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
    CSS: (globalThis as Record<string, unknown>).CSS,
    getComputedStyle: (globalThis as Record<string, unknown>).getComputedStyle,
    requestAnimationFrame: (globalThis as Record<string, unknown>).requestAnimationFrame,
    cancelAnimationFrame: (globalThis as Record<string, unknown>).cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  };

  class FakeNode {
    nodeType: number;
    parentNode: FakeNode | null = null;
    children: FakeNode[] = [];
    ownerDocument: unknown = null;
    constructor(nodeType: number) {
      this.nodeType = nodeType;
    }
    get firstChild() {
      return this.children[0] ?? null;
    }
    get lastChild() {
      return this.children[this.children.length - 1] ?? null;
    }
    get firstElementChild(): FakeNode | null {
      return this.children.find((c) => c.nodeType === 1) ?? null;
    }
    get lastElementChild(): FakeNode | null {
      for (let i = this.children.length - 1; i >= 0; i -= 1) {
        if (this.children[i]!.nodeType === 1) return this.children[i]!;
      }
      return null;
    }
    remove() {
      this.parentNode?.removeChild(this);
    }
    insertAdjacentElement(position: string, element: FakeNode) {
      if (position === 'afterbegin') {
        this.insertBefore(element, this.firstChild);
      } else {
        this.appendChild(element);
      }
      return element;
    }
    get childNodes() {
      return this.children;
    }
    get nextSibling(): FakeNode | null {
      if (!this.parentNode) return null;
      const idx = this.parentNode.children.indexOf(this);
      return idx >= 0 ? this.parentNode.children[idx + 1] ?? null : null;
    }
    appendChild(child: FakeNode) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child: FakeNode, ref: FakeNode | null) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      if (!ref) {
        this.children.push(child);
      } else {
        const idx = this.children.indexOf(ref);
        if (idx >= 0) this.children.splice(idx, 0, child);
        else this.children.push(child);
      }
      return child;
    }
    removeChild(child: FakeNode) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
      child.parentNode = null;
      return child;
    }
    contains(other: FakeNode | null): boolean {
      let cur: FakeNode | null = other;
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
      this.data = String(v ?? '');
    }
    get textContent() {
      return this.data;
    }
    set textContent(v: string) {
      this.data = String(v ?? '');
    }
  }

  class FakeElement extends FakeNode {
    tagName: string;
    nodeName: string;
    namespaceURI = 'http://www.w3.org/1999/xhtml';
    attributes = new Map<string, string>();
    style: Record<string, unknown> = {
      setProperty(name: string, value: string) {
        this[name] = value;
      },
      removeProperty(name: string) {
        delete this[name];
      },
      getPropertyValue(name: string) {
        return typeof this[name] === 'string' ? (this[name] as string) : '';
      },
    };
    dataset: Record<string, string> = {};
    listeners = new Map<string, Set<(e: unknown) => void>>();
    constructor(tag: string) {
      super(1);
      this.tagName = tag.toUpperCase();
      this.nodeName = this.tagName;
    }
    get className() {
      return this.attributes.get('class') ?? '';
    }
    set className(v: string) {
      this.attributes.set('class', String(v ?? ''));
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
    getAttribute(name: string) {
      return this.attributes.has(name) ? this.attributes.get(name)! : null;
    }
    hasAttribute(name: string) {
      return this.attributes.has(name);
    }
    removeAttribute(name: string) {
      this.attributes.delete(name);
    }
    addEventListener(type: string, fn: (e: unknown) => void) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type)!.add(fn);
    }
    removeEventListener(type: string, fn: (e: unknown) => void) {
      this.listeners.get(type)?.delete(fn);
    }
    dispatchEvent(event: { type: string }) {
      for (const fn of this.listeners.get(event.type) ?? []) {
        fn(event);
      }
      return true;
    }
    focus() {}
    blur() {}
    matches() {
      return false;
    }
    closest(selector: string): FakeElement | null {
      const tokens = selector.split(',').map((s) => s.trim().toLowerCase());
      let cur: FakeNode | null = this;
      while (cur) {
        if (cur instanceof FakeElement) {
          const tag = cur.tagName.toLowerCase();
          for (const tok of tokens) {
            if (tok === tag) return cur;
            if (tok === "[role='button']" && cur.getAttribute('role') === 'button') return cur;
          }
        }
        cur = cur.parentNode;
      }
      return null;
    }
    getBoundingClientRect() {
      return { width: 120, height: 28, top: 0, left: 0, right: 120, bottom: 28 };
    }
    querySelectorAll() {
      return [];
    }
    querySelector() {
      return null;
    }
  }

  class FakeSVGElement extends FakeElement {}
  class FakeIFrameElement extends FakeElement {}

  const body = new FakeElement('body');
  const head = new FakeElement('head');
  const html = new FakeElement('html');
  html.appendChild(head);
  html.appendChild(body);
  const rootContainer = new FakeElement('div');
  body.appendChild(rootContainer);

  const fakeDoc = {
    nodeType: 9,
    documentElement: html,
    body,
    head,
    defaultView: null as unknown,
    createElement(tag: string) {
      const el = new FakeElement(tag);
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
    createComment(text: string) {
      const t = new FakeText(text);
      t.nodeType = 8;
      t.ownerDocument = fakeDoc;
      return t;
    },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true;
    },
    querySelectorAll() {
      return [];
    },
    querySelector() {
      return null;
    },
  };
  html.ownerDocument = fakeDoc;
  head.ownerDocument = fakeDoc;
  body.ownerDocument = fakeDoc;
  rootContainer.ownerDocument = fakeDoc;

  const fakeWindow = {
    document: fakeDoc,
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeIFrameElement,
    SVGElement: FakeSVGElement,
    Element: FakeElement,
    Node: FakeNode,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true;
    },
    getSelection: () => ({ toString: () => '' }),
    matchMedia: () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }),
    getComputedStyle: () => ({ display: 'table', getPropertyValue: () => '' }),
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
  };
  fakeDoc.defaultView = fakeWindow;

  (globalThis as Record<string, unknown>).window = fakeWindow;
  (globalThis as Record<string, unknown>).document = fakeDoc;
  (globalThis as Record<string, unknown>).HTMLElement = FakeElement;
  (globalThis as Record<string, unknown>).HTMLIFrameElement = FakeIFrameElement;
  (globalThis as Record<string, unknown>).SVGElement = FakeSVGElement;
  (globalThis as Record<string, unknown>).Element = FakeElement;
  (globalThis as Record<string, unknown>).Node = FakeNode;
  (globalThis as Record<string, unknown>).ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  (globalThis as Record<string, unknown>).CSS = { escape: (v: string) => v };
  (globalThis as Record<string, unknown>).getComputedStyle = fakeWindow.getComputedStyle;
  (globalThis as Record<string, unknown>).requestAnimationFrame = fakeWindow.requestAnimationFrame;
  (globalThis as Record<string, unknown>).cancelAnimationFrame = fakeWindow.cancelAnimationFrame;
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

  return {
    rootContainer: rootContainer as unknown as MiniNode,
    cleanup: () => {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete (globalThis as Record<string, unknown>)[k];
        else (globalThis as Record<string, unknown>)[k] = v;
      }
    },
  };
}

function typecheckVirtualSnippet(snippet: string): readonly ts.Diagnostic[] {
  const virtualFile = path.join(REPO_ROOT, 'packages/ui-kit/test/__virtual_entity_ref_cell__.tsx');
  const configPath = path.join(REPO_ROOT, 'packages/ui-kit/tsconfig.json');
  const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(
    configFile.config,
    ts.sys,
    path.dirname(configPath),
  );
  const host = ts.createCompilerHost(parsed.options);
  const origGetSourceFile = host.getSourceFile.bind(host);
  const origFileExists = host.fileExists.bind(host);
  const origReadFile = host.readFile.bind(host);

  host.getSourceFile = (fileName, languageVersion, onError, shouldCreateNewSourceFile) => {
    if (path.resolve(fileName) === path.resolve(virtualFile)) {
      return ts.createSourceFile(fileName, snippet, languageVersion, true, ts.ScriptKind.TSX);
    }
    return origGetSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
  };
  host.fileExists = (fileName) =>
    path.resolve(fileName) === path.resolve(virtualFile) || origFileExists(fileName);
  host.readFile = (fileName) =>
    path.resolve(fileName) === path.resolve(virtualFile) ? snippet : origReadFile(fileName);

  const program = ts.createProgram([virtualFile], { ...parsed.options, noEmit: true }, host);
  const sf = program.getSourceFile(virtualFile);
  assert.ok(sf, 'Virtual TSX source file must load in TypeScript program');
  return [
    ...program.getSyntacticDiagnostics(sf),
    ...program.getSemanticDiagnostics(sf),
  ];
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

describe('CBI-97 Base-First Entity Reference Primitives (<PersonRefCell>, <OrgRefCell>, <EntityRefCell>)', () => {
  test('1. PersonRefCell renders compact avatar + single-line name, collapses newlines, handles null/empty fallback & privacy mask', () => {
    assert.equal(ENTITY_REF_CELL_ATTR, 'data-entity-ref-cell');
    assert.equal(SINGLE_LINE_CELL_ATTR, 'data-single-line-cell');

    const html = renderToStaticMarkup(
      React.createElement(PersonRefCell, {
        entityId: 'usr-101',
        name: 'Alice\nChen',
        avatarUrl: 'https://cdn.example.com/avatars/alice.png',
        testId: 'person-cell-1',
      }),
    );
    assert.match(html, /data-entity-ref-cell="person"/);
    assert.match(html, /data-single-line-cell="true"/);
    assert.match(html, /data-testid="person-cell-1"/);
    assert.match(html, /role="img"/);
    assert.match(html, /https:\/\/cdn\.example\.com\/avatars\/alice\.png/);
    assert.match(html, />Alice Chen</);

    // Null / blank fallback renders read-only empty state with no avatar
    for (const emptyVal of [null, undefined, '', '   \n\t  ']) {
      const emptyHtml = renderToStaticMarkup(
        React.createElement(PersonRefCell, {
          name: emptyVal,
          fallback: '—',
        }),
      );
      assert.match(emptyHtml, /data-empty="true"/);
      assert.match(emptyHtml, /data-entity-ref-state="empty"/);
      assert.doesNotMatch(emptyHtml, /role="img"/);
      assert.match(emptyHtml, />—</);
    }

    // Privacy masking strips avatar URL, title, aria-label, disables navigation, and masks text
    const maskedHtml = renderToStaticMarkup(
      React.createElement(PersonRefCell, {
        entityId: 'usr-101',
        name: 'Secret Person',
        avatarUrl: 'https://cdn.example.com/secret.png',
        masked: true,
        href: '/people/usr-101',
        onNavigate: () => {},
        tooltip: 'Secret Person tooltip',
      }),
    );
    assert.match(maskedHtml, /^<span\b/);
    assert.match(maskedHtml, /data-entity-ref-state="masked"/);
    assert.doesNotMatch(maskedHtml, /Secret Person/);
    assert.doesNotMatch(maskedHtml, /secret\.png/);
    assert.doesNotMatch(maskedHtml, /\btitle=/);
    assert.doesNotMatch(maskedHtml, /href=/);
    assert.match(maskedHtml, /•••/);
  });

  test('2. OrgRefCell renders compact org icon + canonical single-line name/path & falls back cleanly on empty', () => {
    // Test 2 assertion: OrgRefCell with orgPath suppresses native title when HoverCard is attached
    const html = renderToStaticMarkup(
      React.createElement(OrgRefCell, {
        entityId: 'org-east',
        name: 'East Region',
        orgPath: 'Enterprise / East Region',
        testId: 'org-cell-1',
      }),
    );
    assert.match(html, /data-entity-ref-cell="org"/);
    assert.match(html, /data-single-line-cell="true"/);
    assert.match(html, /data-testid="org-cell-1"/);
    assert.match(html, /<svg\b/);
    assert.doesNotMatch(html, /\btitle=/, 'Native title must be suppressed when HoverCard is active');
    assert.match(html, /tabindex="0"/i, 'Non-navigable HoverCard trigger must be keyboard focusable');
    assert.match(html, />East Region</);

    // When showHoverCard is false, native title falls back to orgPath
    const noHoverHtml = renderToStaticMarkup(
      React.createElement(OrgRefCell, {
        entityId: 'org-east',
        name: 'East Region',
        orgPath: 'Enterprise / East Region',
        showHoverCard: false,
      }),
    );
    assert.match(noHoverHtml, /title="Enterprise \/ East Region"/);

    // Falls back to orgPath when name/label omitted
    const pathOnlyHtml = renderToStaticMarkup(
      React.createElement(OrgRefCell, {
        orgPath: 'Platform / Core Eng',
      }),
    );
    assert.match(pathOnlyHtml, />Platform \/ Core Eng</);

    // Empty fallback omits icon and stamps data-empty="true"
    const emptyHtml = renderToStaticMarkup(
      React.createElement(OrgRefCell, {
        name: null,
        fallback: 'Unassigned',
      }),
    );
    assert.match(emptyHtml, /data-empty="true"/);
    assert.doesNotMatch(emptyHtml, /<svg\b/);
    assert.match(emptyHtml, />Unassigned</);
  });

  test('3. EntityRefCell routes person/org/project/client/custom types, invokes registry navigation & hover card hooks', async () => {
    assert.equal(normalizeEntityRefVisualKind('person'), 'person');
    assert.equal(normalizeEntityRefVisualKind('org'), 'org');
    assert.equal(normalizeEntityRefVisualKind('department'), 'org');
    assert.equal(normalizeEntityRefVisualKind('project'), 'project');
    assert.equal(normalizeEntityRefVisualKind('client'), 'client');
    assert.equal(normalizeEntityRefVisualKind('ticket'), 'generic');

    const harness = installDomHarness();
    cleanups.push(harness.cleanup);

    const navigated: string[] = [];
    const hoverCalls: string[] = [];

    const registry: EntityRefRegistry = {
      normalizeEntityType: (t) => (t === 'org' ? 'department' : t),
      resolveEntity: (input) => {
        if (input.entityType === 'person') {
          return {
            avatarUrl: 'https://cdn.example.com/feishu/u-1.png',
            subtitle: 'Account Lead · Enterprise',
            href: `/people/${input.entityId}`,
            navigable: true,
            hoverCard: {
              title: input.label ?? input.entityId,
              subtitle: 'Account Lead · Enterprise',
              avatarUrl: 'https://cdn.example.com/feishu/u-1.png',
            },
            onNavigate: () => navigated.push(`person:${input.entityId}`),
          };
        }
        if (input.entityType === 'department') {
          return {
            path: 'Enterprise / South',
            href: `/departments/${input.entityId}`,
            navigable: true,
            onNavigate: () => navigated.push(`dept:${input.entityId}`),
          };
        }
        if (input.entityType === 'project') {
          return {
            href: `/projects/${input.entityId}`,
            navigable: true,
            onNavigate: () => navigated.push(`project:${input.entityId}`),
          };
        }
        if (input.entityType === 'client') {
          return {
            href: `/clients/${input.entityId}`,
            navigable: true,
            onNavigate: () => navigated.push(`client:${input.entityId}`),
          };
        }
        return {
          navigable: true,
          onNavigate: () => navigated.push(`${input.entityType}:${input.entityId}`),
        };
      },
      renderHoverCard: (input) => {
        hoverCalls.push(`${input.entityType}:${input.entityId}`);
        return React.createElement('div', { 'data-testid': 'custom-hover-card' }, `Preview ${input.label}`);
      },
      customRenderers: {
        ticket: ({ label }) =>
          React.createElement('span', { 'data-testid': 'custom-ticket-renderer' }, `#${label}`),
      },
    };

    let root: Root | null = null;
    await act(async () => {
      root = createRoot(harness.rootContainer as unknown as Element);
      cleanups.push(() => {
        act(() => {
          root?.unmount();
        });
      });
      root.render(
        React.createElement(EntityRefRegistryProvider, {
          registry,
          children: React.createElement(
            'div',
            null,
            React.createElement(EntityRefCell, {
              entityType: 'person',
              entityId: 'u-1',
              label: 'Alex Lin',
              testId: 'ref-person',
            }),
            React.createElement(EntityRefCell, {
              entityType: 'org',
              entityId: 'dept-south',
              label: 'South Division',
              testId: 'ref-org',
            }),
            React.createElement(EntityRefCell, {
              entityType: 'project',
              entityId: 'PRJ-42',
              label: 'Apollo Rollout',
              testId: 'ref-project',
            }),
            React.createElement(EntityRefCell, {
              entityType: 'client',
              entityId: 'CLT-9',
              label: 'Northstar Bank',
              testId: 'ref-client',
            }),
            React.createElement(EntityRefCell, {
              entityType: 'ticket',
              entityId: 'TK-7',
              label: 'TK-7',
              testId: 'ref-ticket',
            }),
          ),
        }),
      );
      await flushMicrotasks(4);
    });

    const personEl = findByAttr(harness.rootContainer, 'data-testid', 'ref-person')[0]!;
    const orgEl = findByAttr(harness.rootContainer, 'data-testid', 'ref-org')[0]!;
    const projectEl = findByAttr(harness.rootContainer, 'data-testid', 'ref-project')[0]!;
    const clientEl = findByAttr(harness.rootContainer, 'data-testid', 'ref-client')[0]!;
    const ticketEl = findByAttr(harness.rootContainer, 'data-testid', 'ref-ticket')[0]!;

    assert.equal(personEl.getAttribute?.('data-entity-ref-cell'), 'person');
    assert.equal(personEl.getAttribute?.('data-entity-link'), 'person');
    assert.equal(orgEl.getAttribute?.('data-entity-ref-cell'), 'org');
    assert.equal(orgEl.getAttribute?.('data-entity-link'), 'department');
    assert.equal(projectEl.getAttribute?.('data-entity-ref-cell'), 'project');
    assert.equal(projectEl.getAttribute?.('data-entity-link'), 'project');
    assert.equal(clientEl.getAttribute?.('data-entity-ref-cell'), 'client');
    assert.equal(clientEl.getAttribute?.('data-entity-link'), 'client');
    assert.equal(collectText(ticketEl), '#TK-7');

    // HoverCard hook was invoked for entities without inline hoverCard data
    assert.ok(hoverCalls.includes('department:dept-south'));
    assert.ok(hoverCalls.includes('project:PRJ-42'));
    assert.ok(hoverCalls.includes('client:CLT-9'));

    await act(async () => {
      triggerReactEvent(personEl, 'onClick');
      triggerReactEvent(orgEl, 'onClick');
      triggerReactEvent(projectEl, 'onClick');
      triggerReactEvent(clientEl, 'onClick');
      triggerReactEvent(ticketEl, 'onClick');
      await flushMicrotasks(2);
    });
    assert.deepEqual(navigated, [
      'person:u-1',
      'dept:dept-south',
      'project:PRJ-42',
      'client:CLT-9',
      'ticket:TK-7',
    ]);
  });

  test('4. Declarative table-schema entityType/entityRef extracts row metadata and routes SortableDataTable & DataTablePageLayout automatically', async () => {
    const entityRefSpec: EntityRefSpec = {
      type: 'person',
      idField: 'ownerId',
      labelField: 'ownerName',
      avatarField: 'ownerAvatar',
      subtitleField: 'ownerRole',
      availabilityField: '_canOpenOwner',
    };
    const rows = [
      {
        id: 'row-1',
        ownerId: 'u-1',
        ownerName: 'Grace Wu',
        ownerAvatar: 'https://cdn.example.com/grace.png',
        ownerRole: 'Sales Director',
        orgId: 'org-north',
        orgName: 'North BU',
        _canOpenOwner: true,
      },
      {
        id: 'row-2',
        ownerId: 'u-2',
        ownerName: 'Restricted User',
        ownerAvatar: 'https://cdn.example.com/restricted.png',
        ownerRole: 'Staff',
        orgId: 'org-north',
        orgName: 'North BU',
        _canOpenOwner: false,
      },
    ];
    const overrides: Record<string, TableColumnOverride> = {
      ownerName: { entityRef: entityRefSpec },
      orgName: { entityType: 'org' },
    };
    const schema = inferTableSchema(rows, overrides);
    const ownerCol = schema.find((c) => c.id === 'ownerName')!;
    const orgCol = schema.find((c) => c.id === 'orgName')!;

    assert.deepEqual(resolveColumnEntityRef(ownerCol), entityRefSpec);
    assert.deepEqual(resolveColumnEntityRef(orgCol), {
      type: 'org',
      idField: 'orgName',
      labelField: 'orgName',
    });
    assert.equal(resolveColumnEntityRelation(ownerCol)?.entityType, 'person');
    assert.equal(resolveColumnEntityRelation(orgCol)?.entityType, 'org');

    const extractedOk = extractRowEntityRef(rows[0]!, ownerCol)!;
    assert.equal(extractedOk.entityType, 'person');
    assert.equal(extractedOk.entityId, 'u-1');
    assert.equal(extractedOk.label, 'Grace Wu');
    assert.equal(extractedOk.avatarUrl, 'https://cdn.example.com/grace.png');
    assert.equal(extractedOk.subtitle, 'Sales Director');
    assert.equal(extractedOk.available, true);

    const extractedDenied = extractRowEntityRef(rows[1]!, ownerCol)!;
    assert.equal(extractedDenied.available, false);
    assert.equal(extractRowEntityRelation(rows[0]!, ownerCol)?.entityId, 'u-1');

    // Mount SortableDataTable and DataTablePageLayout with declarative entityType / entityRef columns
    const harness = installDomHarness();
    cleanups.push(harness.cleanup);

    const events: string[] = [];
    const relationResolver: EntityRelationResolver = {
      resolve: (input) => ({
        navigable: input.entityId === 'u-1' || input.entityId === 'North BU',
        href: `/${input.entityType}/${encodeURIComponent(input.entityId)}`,
        onNavigate: () => events.push(`rel:${input.entityType}:${input.entityId}`),
      }),
    };

    const sortableColumns: DataColumn<(typeof rows)[number]>[] = [
      { key: 'ownerName', label: 'Owner', entityRef: entityRefSpec },
      { key: 'orgName', label: 'Org', entityType: 'org' },
    ];
    const bitableColumns: DataTableColumn<(typeof rows)[number]>[] = sortableColumns;

    let root: Root | null = null;
    await act(async () => {
      root = createRoot(harness.rootContainer as unknown as Element);
      cleanups.push(() => {
        act(() => {
          root?.unmount();
        });
      });
      root.render(
        React.createElement(EntityRelationProvider, {
          resolver: relationResolver,
          onBeforeNavigate: () => events.push('before'),
          children: React.createElement(
            'div',
            null,
            React.createElement(SortableDataTable<(typeof rows)[number]>, {
              rows,
              columns: sortableColumns,
              rowKey: 'id',
              tableTestId: 'declarative-sortable-table',
            }),
            React.createElement(DataTablePageLayout<(typeof rows)[number]>, {
              bitable: true,
              rows,
              columns: bitableColumns,
              rowKey: 'id',
              tableTestId: 'declarative-bitable-table',
            }),
          ),
        }),
      );
      await flushMicrotasks(4);
    });

    const sortableTable = findByAttr(harness.rootContainer, 'data-testid', 'declarative-sortable-table')[0]!;
    const bitableTable = findByAttr(harness.rootContainer, 'data-testid', 'declarative-bitable-table')[0]!;

    // Both tables automatically route columns to <EntityRefCell>
    assert.equal(findByAttr(sortableTable, 'data-entity-ref-cell', 'person').length, 2);
    assert.equal(findByAttr(sortableTable, 'data-entity-ref-cell', 'org').length, 2);
    assert.equal(findByAttr(bitableTable, 'data-entity-ref-cell', 'person').length, 2);
    assert.equal(findByAttr(bitableTable, 'data-entity-ref-cell', 'org').length, 2);

    // Row 2 has _canOpenOwner = false so only Row 1's person cell is navigable
    const navigablePersonLinks = findByAttr(sortableTable, 'data-entity-link', 'person');
    assert.equal(navigablePersonLinks.length, 1);
    assert.equal(collectText(navigablePersonLinks[0]!), 'Grace Wu');

    await act(async () => {
      triggerReactEvent(navigablePersonLinks[0]!, 'onClick');
      await flushMicrotasks(2);
    });
    assert.deepEqual(events, ['before', 'rel:person:u-1']);
  });

  test('5. Single-line CSS guarantees, compile-time prop bans, and check-single-line-cells.mjs compatibility', async () => {
    const css = fs.readFileSync(
      path.join(UI_KIT_ROOT, 'src/arc/entity-ref-cell/entity-ref-cell.module.css'),
      'utf-8',
    );
    assert.match(css, /white-space:\s*nowrap;/);
    assert.match(css, /overflow:\s*hidden;/);
    assert.match(css, /text-overflow:\s*ellipsis;/);
    assert.match(css, /height:\s*var\(--single-line-cell-height,\s*1\.5em\);/);
    assert.match(css, /max-height:\s*var\(--single-line-cell-height,\s*1\.5em\);/);
    assert.match(css, /\.cell\s+\.avatar\s*\{/);
    assert.doesNotMatch(css, /\bcellSub\b/);

    // Compile-time check: children, subText, and subtitle must be rejected by TypeScript
    const badSnippet = `
      import React from 'react';
      import { EntityRefCell, PersonRefCell, OrgRefCell } from '../src/index.ts';
      export const bad1 = <PersonRefCell name="Alice"><span>Extra</span></PersonRefCell>;
      export const bad2 = <OrgRefCell name="BU" subText="Two lines" />;
      export const bad3 = <EntityRefCell entityType="project" label="P1" subtitle="Second line" />;
    `;
    const diagnostics = typecheckVirtualSnippet(badSnippet);
    assert.ok(
      diagnostics.length >= 3,
      `Expected >= 3 TS diagnostics for forbidden multi-line props, got ${diagnostics.length}`,
    );

    // Static guard compatibility: valid usages pass with 0 violations; forbidden children/props fail
    const guard = (await import(pathToFileURL(GUARD_SCRIPT).href)) as {
      lintSingleLineCellsSource: (
        content: string,
        relPath: string,
      ) => { violations: Array<{ code: string }> };
    };

    const validPageSource = `
      import { EntityRefCell, PersonRefCell, OrgRefCell } from '@local-bi/ui-kit';
      export function SamplePage() {
        return (
          <>
            <PersonRefCell entityId="u1" name="Alice" hoverSubtitle="Sales" />
            <OrgRefCell entityId="d1" name="East" orgPath="Enterprise / East" />
            <EntityRefCell entityType="project" entityId="P1" label="Apollo" />
          </>
        );
      }
    `;
    const samplePageRelPath = ['dom' + 'ains', 'demo', 'web', 'pages', 'SamplePage.tsx'].join('/');
    const validResult = guard.lintSingleLineCellsSource(
      validPageSource,
      samplePageRelPath,
    );
    assert.equal(validResult.violations.length, 0, 'Valid EntityRefCell/PersonRefCell/OrgRefCell must have 0 violations');

    const invalidPageSource = `
      import { EntityRefCell, PersonRefCell, OrgRefCell } from '@local-bi/ui-kit';
      export function BadPage() {
        return (
          <>
            <PersonRefCell name="Alice"><div>Wrapped</div></PersonRefCell>
            <OrgRefCell name="East" subText="Extra line" />
            <EntityRefCell entityType="client" label="Corp" subtitle="Sub" />
          </>
        );
      }
    `;
    const badPageRelPath = ['dom' + 'ains', 'demo', 'web', 'pages', 'BadPage.tsx'].join('/');
    const invalidResult = guard.lintSingleLineCellsSource(
      invalidPageSource,
      badPageRelPath,
    );
    const codes = new Set(invalidResult.violations.map((v) => v.code));
    assert.ok(codes.has('FORBIDDEN_SINGLE_LINE_CELL_CHILDREN'));
    assert.ok(codes.has('FORBIDDEN_NESTED_DIV_IN_SINGLE_LINE_CELL'));
    assert.ok(codes.has('FORBIDDEN_SINGLE_LINE_CELL_PROP'));
  });

  test('6. CR Round 1 regressions: monotonic privacy masking, redaction bypass prevention, customRenderer scrubbing & hoverCard=null suppression', () => {
    const customRendererSnapshots: Array<Record<string, unknown>> = [];
    let fallbackHoverCalled = false;

    const registry: EntityRefRegistry = {
      resolveEntity: (input) => ({
        label: 'Cleartext Unmasked Name',
        avatarUrl: 'https://cdn.example.com/cleartext.png',
        subtitle: 'Executive Role',
        path: 'Secret / Org',
        href: `/people/${input.entityId}`,
        navigable: true,
        hoverCard:
          input.entityId === 'suppress-hover'
            ? null
            : {
                title: 'Cleartext Unmasked Name',
                subtitle: 'Executive Role',
                avatarUrl: 'https://cdn.example.com/cleartext.png',
              },
        onNavigate: () => {},
      }),
      renderHoverCard: () => {
        fallbackHoverCalled = true;
        return React.createElement('div', null, 'Should Not Render');
      },
      customRenderers: {
        ticket: (props) => {
          customRendererSnapshots.push({ ...props });
          return React.createElement('span', null, props.label);
        },
      },
    };

    // 1. Redacted raw label ("张**" or PII_SENTINEL) MUST NOT be unmasked by registry.resolveEntity
    for (const redactedLabel of ['张**', `${PII_SENTINEL}Secret`]) {
      const html = renderToStaticMarkup(
        React.createElement(EntityRefRegistryProvider, {
          registry,
          children: React.createElement(PersonRefCell, {
            entityId: 'usr-101',
            name: redactedLabel,
            masked: false, // explicit masked=false must NOT unmask a redacted value
          }),
        }),
      );
      assert.match(html, /^<span\b/);
      assert.match(html, /data-entity-ref-state="masked"/);
      assert.doesNotMatch(html, /Cleartext Unmasked Name/);
      assert.doesNotMatch(html, /cleartext\.png/);
      assert.doesNotMatch(html, /\btitle=/);
      assert.doesNotMatch(html, /data-hover-card=/);
    }

    // 2. Global privacyMask on EntityRefRegistry & EntityRelationResolver cannot be bypassed with masked=false
    const maskedRegistry: EntityRefRegistry = {
      ...registry,
      isPrivacyMasked: true,
      maskDisplayValue: () => 'M***',
    };
    const globalMaskedHtml = renderToStaticMarkup(
      React.createElement(EntityRefRegistryProvider, {
        registry: maskedRegistry,
        children: React.createElement(EntityRefCell, {
          entityType: 'ticket',
          entityId: 'TK-SECRET-99',
          label: 'Confidential Deal',
          hoverSubtitle: 'Secret Note',
          row: { secretField: 'TOP_SECRET' },
          meta: { internalCode: 'X99' },
          masked: false,
        }),
      }),
    );
    assert.match(globalMaskedHtml, /data-entity-ref-state="masked"/);
    assert.doesNotMatch(globalMaskedHtml, /Confidential Deal/);
    assert.doesNotMatch(globalMaskedHtml, /TK-SECRET-99/);
    const customRendererSnapshot = customRendererSnapshots[0];
    assert.ok(customRendererSnapshot, 'customRenderer must have been invoked');
    assert.equal(customRendererSnapshot.masked, true);
    assert.equal(customRendererSnapshot.entityId, '');
    assert.equal(customRendererSnapshot.hoverSubtitle, undefined);
    assert.equal(customRendererSnapshot.resolved, null);
    assert.equal(customRendererSnapshot.row, undefined);
    assert.equal(customRendererSnapshot.meta, undefined);

    const maskedRelationResolver: EntityRelationResolver = {
      isPrivacyMasked: true,
      resolve: () => ({ navigable: true, href: '/people/u-1' }),
      maskDisplayValue: () => 'R***',
    };
    const relMaskedHtml = renderToStaticMarkup(
      React.createElement(EntityRelationProvider, {
        resolver: maskedRelationResolver,
        children: React.createElement(PersonRefCell, {
          entityId: 'u-1',
          name: 'Real Person',
          masked: false,
        }),
      }),
    );
    assert.match(relMaskedHtml, /data-entity-ref-state="masked"/);
    assert.doesNotMatch(relMaskedHtml, /Real Person/);
    assert.match(relMaskedHtml, /R\*\*\*/);

    // 3. registryResolved.hoverCard === null suppresses renderHoverCard and default hover card
    fallbackHoverCalled = false;
    const suppressedHoverHtml = renderToStaticMarkup(
      React.createElement(EntityRefRegistryProvider, {
        registry,
        children: React.createElement(PersonRefCell, {
          entityId: 'suppress-hover',
          name: 'Quiet Person',
          hoverSubtitle: 'Should not trigger fallback hover card',
        }),
      }),
    );
    assert.equal(fallbackHoverCalled, false, 'registryResolved.hoverCard === null must suppress renderHoverCard');
    assert.doesNotMatch(suppressedHoverHtml, /data-hover-card=/);
  });

  test('7. CR Round 1 regressions: href-only native anchors, modifier clicks, keyboard nav, row stopPropagation & combined entityRef+entityRelation schema', async () => {
    // Combined entityRef + entityRelation preserves availabilityField, keyField, displayField, targetTableId, meta
    const combinedCol = {
      id: 'ownerLabel',
      entityRef: 'person' as const,
      entityRelation: {
        entityType: 'person',
        keyField: 'ownerId',
        displayField: 'ownerDisplay',
        availabilityField: '_canOpenOwner',
        targetTableId: 'people',
        meta: { origin: 'directory' },
      },
    };
    const resolvedShorthand = resolveColumnEntityRef(combinedCol)!;
    assert.equal(resolvedShorthand.idField, 'ownerId');
    assert.equal(resolvedShorthand.labelField, 'ownerDisplay');
    assert.equal(resolvedShorthand.availabilityField, '_canOpenOwner');
    assert.equal(resolvedShorthand.targetTableId, 'people');
    assert.deepEqual(resolvedShorthand.meta, { origin: 'directory' });

    const combinedObjCol = {
      id: 'ownerLabel',
      entityRef: { type: 'person' as const, avatarField: 'ownerAvatar' },
      entityRelation: combinedCol.entityRelation,
    };
    const resolvedObj = resolveColumnEntityRef(combinedObjCol)!;
    assert.equal(resolvedObj.avatarField, 'ownerAvatar');
    assert.equal(resolvedObj.idField, 'ownerId');
    assert.equal(resolvedObj.labelField, 'ownerDisplay');
    assert.equal(resolvedObj.availabilityField, '_canOpenOwner');

    // Mount interactive DOM harness for href-only anchor, as="link", keyboard Enter/Space, modifier click & row click isolation
    const harness = installDomHarness();
    cleanups.push(harness.cleanup);

    const events: string[] = [];
    const rowClicks: string[] = [];

    let root: Root | null = null;
    await act(async () => {
      root = createRoot(harness.rootContainer as unknown as Element);
      cleanups.push(() => {
        act(() => {
          root?.unmount();
        });
      });
      root.render(
        React.createElement(
          'div',
          { onClick: () => rowClicks.push('parent-row') },
          // href-only with default as="button": MUST render native <a href> and NOT preventDefault
          React.createElement(PersonRefCell, {
            entityId: 'u-href',
            name: 'Native Link User',
            href: '/people/u-href',
            onBeforeNavigate: () => events.push('before:href-only'),
            testId: 'cell-href-only',
          }),
          // as="link" with onNavigate + href: primary click calls preventDefault + onNavigate; ctrl/meta click lets browser open new tab
          React.createElement(PersonRefCell, {
            entityId: 'u-nav',
            name: 'SPA Link User',
            as: 'link',
            href: '/people/u-nav',
            onBeforeNavigate: () => events.push('before:spa'),
            onNavigate: () => events.push('nav:spa'),
            hoverSubtitle: 'Lead Engineer',
            testId: 'cell-spa-link',
          }),
          // Non-navigable cell with HoverCard: click must stopPropagation (never trigger parent row)
          React.createElement(OrgRefCell, {
            entityId: 'org-hover',
            name: 'Hover Only Org',
            orgPath: 'Corp / Hover Only Org',
            testId: 'cell-hover-only',
          }),
        ),
      );
      await flushMicrotasks(4);
    });

    const hrefOnlyEl = findByAttr(harness.rootContainer, 'data-testid', 'cell-href-only')[0]!;
    assert.equal(hrefOnlyEl.tagName, 'A', 'href-only cell must render native <a> even with default as="button"');
    assert.equal(hrefOnlyEl.getAttribute?.('href'), '/people/u-href');

    let hrefClickState = { prevented: false, stopped: false };
    await act(async () => {
      hrefClickState = triggerReactEvent(hrefOnlyEl, 'onClick');
      await flushMicrotasks(2);
    });
    assert.equal(hrefClickState.prevented, false, 'href-only anchor must NOT call preventDefault on primary click');
    assert.equal(hrefClickState.stopped, true, 'href-only anchor must stopPropagation');
    assert.deepEqual(events, ['before:href-only']);

    const spaLinkEl = findByAttr(harness.rootContainer, 'data-testid', 'cell-spa-link')[0]!;
    assert.equal(spaLinkEl.tagName, 'A');
    assert.equal(spaLinkEl.getAttribute?.('title'), null, 'Native title must be omitted when HoverCard is attached');

    // Ctrl+click on SPA anchor does NOT preventDefault or invoke onNavigate
    let modClickState = { prevented: false, stopped: false };
    await act(async () => {
      modClickState = triggerReactEvent(spaLinkEl, 'onClick', { ctrlKey: true });
      await flushMicrotasks(2);
    });
    assert.equal(modClickState.prevented, false, 'Modifier click on <a> must preserve browser open-in-tab');
    assert.equal(modClickState.stopped, true);
    assert.deepEqual(events, ['before:href-only']);

    // Primary click and keyboard Enter/Space trigger onNavigate and do NOT open HoverCard
    let primaryClickState = { prevented: false, stopped: false };
    await act(async () => {
      primaryClickState = triggerReactEvent(spaLinkEl, 'onClick');
      await flushMicrotasks(2);
    });
    assert.equal(primaryClickState.prevented, true);
    assert.equal(primaryClickState.stopped, true);
    assert.equal(
      spaLinkEl.getAttribute?.('data-hover-card'),
      'closed',
      'Clicking navigable cell with HoverCard must NOT open the HoverCard',
    );

    await act(async () => {
      triggerReactEvent(spaLinkEl, 'onKeyDown', { key: 'Enter' });
      triggerReactEvent(spaLinkEl, 'onKeyDown', { key: ' ' });
      await flushMicrotasks(2);
    });
    assert.deepEqual(events, [
      'before:href-only',
      'before:spa',
      'nav:spa',
      'before:spa',
      'nav:spa',
      'before:spa',
      'nav:spa',
    ]);

    // Non-navigable HoverCard trigger is keyboard-focusable and stops click propagation
    const hoverOnlyEl = findByAttr(harness.rootContainer, 'data-testid', 'cell-hover-only')[0]!;
    assert.equal(hoverOnlyEl.tagName, 'SPAN');
    assert.equal(hoverOnlyEl.getAttribute?.('tabindex'), '0');
    let hoverClickState = { prevented: false, stopped: false };
    await act(async () => {
      hoverClickState = triggerReactEvent(hoverOnlyEl, 'onClick');
      await flushMicrotasks(2);
    });
    assert.equal(hoverClickState.stopped, true, 'Non-navigable HoverCard trigger must stopPropagation');
    assert.deepEqual(rowClicks, []);
  });
});
