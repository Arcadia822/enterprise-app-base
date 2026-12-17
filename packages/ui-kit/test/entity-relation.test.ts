import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { PII_SENTINEL } from '../src/lib/privacy-obfuscation.ts';
import {
  extractRowEntityRelation,
  inferTableSchema,
  resolveColumnEntityRelation,
  type EntityRelationBinding,
  type TableColumnOverride,
} from '../src/lib/table-schema.ts';
import {
  EntityRelationProvider,
  EntityRelationValue,
  isMaskedOrRedactedValue,
  type EntityRelationResolver,
} from '../src/arc/entity-relation/index.ts';
import {
  SortableDataTable,
  type DataColumn,
} from '../src/arc/sortable-data-table/sortable-data-table.tsx';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_KIT_ROOT = path.resolve(__dirname, '..');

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
    offsetLeft = 0;
    offsetWidth = 100;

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
    getBoundingClientRect() {
      return { width: 120, height: 32, left: 0, right: 120, top: 0, bottom: 32 };
    }
    querySelector() {
      return null;
    }
    querySelectorAll() {
      return [];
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
    getSelection: () => ({ toString: () => '' }),
    getComputedStyle: () => ({ display: 'table', getPropertyValue: () => '' }),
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
    CSS: { escape: (v: string) => v },
    getComputedStyle: () => ({ display: 'table', getPropertyValue: () => '' }),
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

describe('Platform-Generic EntityRelation Contract & Component (CBI-97)', () => {
  test('1. Platform boundary: ui-kit entity-relation & table-schema contain zero domain hardcoding or native scrollbars', () => {
    const files = [
      'src/arc/entity-relation/entity-relation-context.tsx',
      'src/arc/entity-relation/entity-relation-value.tsx',
      'src/arc/entity-relation/entity-relation-value.module.css',
      'src/arc/entity-relation/index.ts',
      'src/lib/table-schema.ts',
    ];
    const forbiddenDomainPathPattern = new RegExp(['dom', 'ains/'].join(''), 'i');
    for (const rel of files) {
      const src = fs.readFileSync(path.join(UI_KIT_ROOT, rel), 'utf8');
      assert.equal(forbiddenDomainPathPattern.test(src), false, `${rel} must not import domain layers`);
      if (rel.startsWith('src/arc/entity-relation/')) {
        assert.equal(
          /['"](?:project|client|department|person)['"]/.test(src),
          false,
          `${rel} must not hardcode domain entity types`,
        );
      }
      if (rel.endsWith('.css')) {
        assert.equal(
          /overflow(-[xy])?:\s*(auto|scroll)/.test(src),
          false,
          `${rel} must have zero native scrollbars`,
        );
      }
    }
    const tableSchemaSrc = fs.readFileSync(path.join(UI_KIT_ROOT, 'src/lib/table-schema.ts'), 'utf8');
    assert.equal(
      /EntityLinkKind\s*=\s*["']project["']/.test(tableSchemaSrc),
      false,
      'EntityLinkKind must be generic string alias, not hardcoded domain union',
    );
  });

  test('2. table-schema declarative entityRelation inference, legacy normalization & row extraction', () => {
    const rows = [
      {
        orderId: 'ORD-100',
        accountCode: 'ACC-42',
        accountName: 'Acme Corp',
        assignee: 'Ada Lovelace',
        _canOpenAccount: true,
      },
      {
        orderId: 'ORD-101',
        accountCode: 'ACC-99',
        accountName: 'Restricted Corp',
        assignee: '',
        _canOpenAccount: false,
      },
    ];
    const binding: EntityRelationBinding = {
      entityType: 'account',
      keyField: 'accountCode',
      displayField: 'accountName',
      targetTableId: 'accounts',
      availabilityField: '_canOpenAccount',
    };
    const overrides: Record<string, TableColumnOverride> = {
      accountName: {
        labelEn: 'Account',
        entityRelation: binding,
      },
      assignee: {
        labelEn: 'Assignee',
        entityLinkKind: 'member',
        entityLinkKeyField: 'assignee',
      },
    };
    const schema = inferTableSchema(rows, overrides, 'en');
    const accountCol = schema.find((c) => c.id === 'accountName')!;
    const assigneeCol = schema.find((c) => c.id === 'assignee')!;
    const orderCol = schema.find((c) => c.id === 'orderId')!;

    assert.deepEqual(resolveColumnEntityRelation(accountCol), binding);
    assert.deepEqual(resolveColumnEntityRelation(assigneeCol), {
      entityType: 'member',
      keyField: 'assignee',
      displayField: 'assignee',
    });
    assert.equal(resolveColumnEntityRelation(orderCol), undefined);

    const extractedOk = extractRowEntityRelation(rows[0]!, accountCol)!;
    assert.equal(extractedOk.entityType, 'account');
    assert.equal(extractedOk.entityId, 'ACC-42');
    assert.equal(extractedOk.displayValue, 'Acme Corp');
    assert.equal(extractedOk.available, true);

    const extractedDenied = extractRowEntityRelation(rows[1]!, accountCol)!;
    assert.equal(extractedDenied.entityId, 'ACC-99');
    assert.equal(extractedDenied.available, false);
  });

  test('3. EntityRelationValue: clickable link, keyboard Enter/Space, stopPropagation, onBeforeNavigate & missing fallback', async () => {
    const harness = installDomHarness();
    cleanups.push(harness.cleanup);

    const navigated: string[] = [];
    const beforeCalls: number[] = [];
    let parentRowClicks = 0;

    const resolver: EntityRelationResolver = {
      registeredEntityTypes: ['widget', 'workspace'],
      resolve: (input) => {
        if (input.entityType === 'widget' && input.entityId === 'W-1') {
          return {
            navigable: true,
            resolvedId: 'W-1',
            href: '/widgets/W-1',
            onNavigate: () => navigated.push(`widget:${input.entityId}`),
          };
        }
        if (input.entityType === 'workspace' && input.entityId === 'WS-7') {
          return {
            navigable: true,
            resolvedId: 'WS-7',
            href: '/workspaces/WS-7',
            onNavigate: () => navigated.push(`workspace:${input.entityId}`),
          };
        }
        return { navigable: false, reason: 'unauthorized' };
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
        React.createElement(EntityRelationProvider, {
          resolver,
          children: React.createElement(
            'div',
            {
              onClick: () => {
                parentRowClicks += 1;
              },
            },
            React.createElement(EntityRelationValue, {
              entityType: 'widget',
              entityId: 'W-1',
              label: 'Quantum Widget',
              testId: 'rel-btn',
              onBeforeNavigate: () => beforeCalls.push(1),
            }),
            React.createElement(EntityRelationValue, {
              entityType: 'workspace',
              entityId: 'WS-7',
              label: 'Core Space',
              as: 'link',
              testId: 'rel-anchor',
            }),
            React.createElement(EntityRelationValue, {
              entityType: 'widget',
              entityId: 'W-FORBIDDEN',
              label: 'Secret Widget',
              testId: 'rel-denied',
            }),
            React.createElement(EntityRelationValue, {
              entityType: 'widget',
              entityId: '',
              label: '',
              testId: 'rel-empty',
            }),
          ),
        }),
      );
      await flushMicrotasks(4);
    });

    const btn = findByAttr(harness.rootContainer, 'data-testid', 'rel-btn')[0]!;
    assert.equal(btn.tagName, 'BUTTON');
    assert.equal(btn.getAttribute?.('type'), 'button');
    assert.equal(btn.getAttribute?.('data-entity-link'), 'widget');
    assert.equal(btn.getAttribute?.('data-entity-relation-state'), 'navigable');

    const clickRes = triggerReactEvent(btn, 'onClick');
    assert.equal(clickRes.stopped, true, 'Button click must call stopPropagation');
    assert.equal(parentRowClicks, 0);
    assert.deepEqual(beforeCalls, [1]);
    assert.deepEqual(navigated, ['widget:W-1']);

    const enterRes = triggerReactEvent(btn, 'onKeyDown', { key: 'Enter' });
    assert.equal(enterRes.prevented, true);
    assert.equal(enterRes.stopped, true);
    assert.deepEqual(navigated, ['widget:W-1', 'widget:W-1']);

    const spaceRes = triggerReactEvent(btn, 'onKeyDown', { key: ' ' });
    assert.equal(spaceRes.prevented, true);
    assert.equal(spaceRes.stopped, true);
    assert.deepEqual(navigated, ['widget:W-1', 'widget:W-1', 'widget:W-1']);

    const anchor = findByAttr(harness.rootContainer, 'data-testid', 'rel-anchor')[0]!;
    assert.equal(anchor.tagName, 'A');
    assert.equal(anchor.getAttribute?.('href'), '/workspaces/WS-7');
    assert.equal(anchor.getAttribute?.('data-entity-link'), 'workspace');
    const anchorClick = triggerReactEvent(anchor, 'onClick');
    assert.equal(anchorClick.prevented, true);
    assert.equal(anchorClick.stopped, true);
    assert.deepEqual(navigated.slice(-1), ['workspace:WS-7']);

    const denied = findByAttr(harness.rootContainer, 'data-testid', 'rel-denied')[0]!;
    assert.equal(denied.tagName, 'SPAN');
    assert.equal(denied.getAttribute?.('data-entity-link'), null);
    assert.equal(denied.getAttribute?.('data-entity-relation-state'), 'unauthorized');
    assert.equal(denied.getAttribute?.('href'), null);
    assert.equal(collectText(denied), 'Secret Widget');

    const empty = findByAttr(harness.rootContainer, 'data-testid', 'rel-empty')[0]!;
    assert.equal(empty.tagName, 'SPAN');
    assert.equal(empty.getAttribute?.('data-entity-relation-state'), 'empty');
    assert.equal(collectText(empty), '—');
  });

  test('4. Privacy masking & redaction: blocks navigation, masks cleartext labels, detects partial redactions, and never leaks raw IDs/hrefs/titles to DOM', async () => {
    const harness = installDomHarness();
    cleanups.push(harness.cleanup);

    assert.equal(isMaskedOrRedactedValue(`${PII_SENTINEL}Masked`), true);
    assert.equal(isMaskedOrRedactedValue('***'), true);
    assert.equal(isMaskedOrRedactedValue('•••'), true);
    assert.equal(isMaskedOrRedactedValue('[REDACTED]'), true);
    // Partial server/ETL redactions MUST also be detected (including single-middle-asterisk CJK masks)
    assert.equal(isMaskedOrRedactedValue('张*'), true);
    assert.equal(isMaskedOrRedactedValue('张*三'), true);
    assert.equal(isMaskedOrRedactedValue('华**科技'), true);
    assert.equal(isMaskedOrRedactedValue('CW-****-01'), true);
    assert.equal(isMaskedOrRedactedValue('Normal Label'), false);

    const navigated: string[] = [];
    const resolver: EntityRelationResolver = {
      isPrivacyMasked: true,
      isEntityTypeSensitive: (type) => type !== 'public_org',
      scrubTooltip: () => '••••',
      maskDisplayValue: (_val, type) => `[MASKED:${type}]`,
      resolve: (input) => ({
        navigable: true,
        resolvedId: input.entityId,
        href: `/entities/${encodeURIComponent(input.entityId)}`,
        title: `Secret ${input.entityId}`,
        onNavigate: () => navigated.push(`${input.entityType}:${input.entityId}`),
      }),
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
        React.createElement(EntityRelationProvider, {
          resolver,
          children: React.createElement(
            React.Fragment,
            null,
            React.createElement(EntityRelationValue, {
              entityType: 'secret_item',
              entityId: 'RAW-SECRET-999',
              label: 'Cleartext Secret Name',
              title: '华为',
              ariaLabel: 'Open 华为',
              as: 'link',
              testId: 'masked-blocked',
            }),
            // Monotonic masked: masked={false} MUST NOT override global isPrivacyMasked
            React.createElement(EntityRelationValue, {
              entityType: 'secret_item',
              entityId: 'RAW-SECRET-888',
              label: 'Attempted Unmask',
              masked: false,
              as: 'link',
              testId: 'masked-monotonic',
            }),
            React.createElement(EntityRelationValue, {
              entityType: 'public_org',
              entityId: 'ORG-1',
              label: 'Public Org',
              as: 'link',
              testId: 'non-sensitive-org',
            }),
          ),
        }),
      );
      await flushMicrotasks(4);
    });

    const blocked = findByAttr(harness.rootContainer, 'data-testid', 'masked-blocked')[0]!;
    assert.equal(blocked.tagName, 'SPAN');
    assert.equal(blocked.getAttribute?.('data-entity-relation-state'), 'masked');
    assert.equal(blocked.getAttribute?.('href'), null);
    assert.equal(blocked.getAttribute?.('title'), null, 'Masked span must omit title completely');
    assert.equal(blocked.getAttribute?.('aria-label'), null, 'Masked span must omit aria-label completely');
    assert.equal(blocked.getAttribute?.('data-entity-link'), null);
    assert.equal(collectText(blocked), '[MASKED:secret_item]', 'Cleartext label must be masked when no custom children');
    triggerReactEvent(blocked, 'onClick');
    assert.equal(navigated.length, 0, 'Masked blocked value must not navigate');

    const monotonic = findByAttr(harness.rootContainer, 'data-testid', 'masked-monotonic')[0]!;
    assert.equal(monotonic.tagName, 'SPAN');
    assert.equal(monotonic.getAttribute?.('data-entity-relation-state'), 'masked');
    assert.equal(monotonic.getAttribute?.('href'), null);
    assert.equal(monotonic.getAttribute?.('data-entity-link'), null);
    assert.equal(collectText(monotonic), '[MASKED:secret_item]');

    // Non-sensitive entityType remains navigable even when global isPrivacyMasked is true
    const pubOrg = findByAttr(harness.rootContainer, 'data-testid', 'non-sensitive-org')[0]!;
    assert.equal(pubOrg.tagName, 'A');
    assert.equal(pubOrg.getAttribute?.('href'), '/entities/ORG-1');

    // Assert zero raw sensitive IDs or cleartext labels leaked anywhere in DOM attributes or text
    const allEls = walkElements(harness.rootContainer, () => true);
    for (const el of allEls) {
      for (const [, val] of el.attributes ?? []) {
        assert.equal(val.includes('RAW-SECRET-999'), false, 'Raw ID leaked into DOM attribute');
        assert.equal(val.includes('RAW-SECRET-888'), false, 'Raw ID leaked into DOM attribute');
        assert.equal(val.includes('华为'), false, 'Raw 2-char title leaked into DOM attribute');
      }
    }
    const fullText = collectText(harness.rootContainer);
    assert.equal(fullText.includes('Cleartext Secret Name'), false, 'Cleartext label leaked into DOM text');
    assert.equal(fullText.includes('Attempted Unmask'), false, 'Cleartext label leaked when masked=false passed');
  });

  test('5. SortableDataTable declarative column.entityRelation renders EntityRelationValue, respects row availability & triggers CBI-98 modal close hooks', async () => {
    const harness = installDomHarness();
    cleanups.push(harness.cleanup);

    const events: string[] = [];
    const rowClicks: string[] = [];
    const resolver: EntityRelationResolver = {
      resolve: (input) => ({
        navigable: input.entityId === 'ACC-1',
        href: `/accounts/${input.entityId}`,
        onNavigate: () => events.push(`navigate:${input.entityId}`),
        reason: input.entityId === 'ACC-1' ? undefined : 'unauthorized',
      }),
    };

    type SampleRow = {
      id: string;
      accountId: string;
      accountName: string;
      _allowed: boolean;
    };
    const rows: SampleRow[] = [
      { id: 'r1', accountId: 'ACC-1', accountName: 'Allowed Corp', _allowed: true },
      { id: 'r2', accountId: 'ACC-1', accountName: 'Row-Flag Denied Corp', _allowed: false },
      { id: 'r3', accountId: 'ACC-2', accountName: 'Resolver Denied Corp', _allowed: true },
    ];
    const columns: DataColumn<SampleRow>[] = [
      {
        key: 'accountName',
        label: 'Account',
        entityRelation: {
          entityType: 'account',
          keyField: 'accountId',
          displayField: 'accountName',
          availabilityField: '_allowed',
        },
      },
    ];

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
          resolver,
          onBeforeNavigate: () => {
            events.push('provider:before');
          },
          children: React.createElement(SortableDataTable<SampleRow>, {
            rows,
            columns,
            rowKey: 'id',
            onRowClick: (row) => rowClicks.push(row.id),
            onBeforeEntityNavigate: () => events.push('table:before'),
          }),
        }),
      );
      await flushMicrotasks(4);
    });

    const links = findByAttr(harness.rootContainer, 'data-entity-link', 'account');
    assert.equal(links.length, 1, 'Only the single authorized row must render a clickable link');
    assert.equal(collectText(links[0]!), 'Allowed Corp');

    triggerReactEvent(links[0]!, 'onClick');
    assert.deepEqual(events, ['table:before', 'provider:before', 'navigate:ACC-1']);
    assert.deepEqual(rowClicks, [], 'Clicking EntityRelationValue inside SortableDataTable must not trigger onRowClick');

    const degraded = findByAttr(harness.rootContainer, 'data-entity-relation', 'account').filter(
      (el) => el.getAttribute?.('data-entity-link') === null,
    );
    assert.equal(degraded.length, 2);
  });
});
