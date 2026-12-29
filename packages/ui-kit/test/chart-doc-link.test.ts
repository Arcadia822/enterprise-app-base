import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { MotionConfig } from 'motion/react';
import {
  ChartDocLink,
  resolveChartDocUrl,
  sanitizeChartDocUrl,
} from '../src/arc/chart-doc-link/index.ts';
import { ChartDocLink as RootBarrelChartDocLink } from '../src/index.ts';
import { ChartDocLink as ArcBarrelChartDocLink } from '../src/arc/index.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const UI_KIT_ROOT = path.resolve(TEST_DIR, '..');

function installMinimalDomForChartDocLink(options?: { readonly reduceMotion?: boolean }) {
  const g = globalThis as Record<string, unknown>;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const setGlobal = (key: string, value: unknown) => {
    if (!saved.has(key)) {
      saved.set(key, Object.getOwnPropertyDescriptor(g, key));
    }
    Object.defineProperty(g, key, { configurable: true, writable: true, value });
  };

  interface FakeNode {
    nodeType: number;
    tagName: string;
    nodeName: string;
    ownerDocument: unknown;
    parentNode: FakeNode | null;
    childNodes: FakeNode[];
    attributes: Map<string, string>;
    listeners: Map<string, Set<(ev: unknown) => void>>;
    style: Record<string, unknown> & {
      setProperty(name: string, value: string): void;
      removeProperty(name: string): void;
    };
    textContent: string;
    className: string;
    appendChild(child: FakeNode): FakeNode;
    insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode;
    removeChild(child: FakeNode): FakeNode;
    setAttribute(name: string, value: string): void;
    getAttribute(name: string): string | null;
    removeAttribute(name: string): void;
    hasAttribute(name: string): boolean;
    addEventListener(type: string, fn: (ev: unknown) => void): void;
    removeEventListener(type: string, fn: (ev: unknown) => void): void;
    dispatchEvent(event: { type: string; bubbles?: boolean }): boolean;
    focus(): void;
  }

  const docRef: Record<string, unknown> = {};

  function makeNode(tag: string, nodeType = 1): FakeNode {
    const node: FakeNode = {
      nodeType,
      tagName: nodeType === 1 ? tag.toUpperCase() : '',
      nodeName: nodeType === 1 ? tag.toUpperCase() : tag,
      ownerDocument: docRef,
      parentNode: null,
      childNodes: [],
      attributes: new Map(),
      listeners: new Map(),
      style: {
        setProperty(name: string, value: string) {
          (this as Record<string, unknown>)[name] = value;
        },
        removeProperty(name: string) {
          delete (this as Record<string, unknown>)[name];
        },
      },
      textContent: '',
      className: '',
      appendChild(child) {
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = node;
        node.childNodes.push(child);
        return child;
      },
      insertBefore(child, ref) {
        if (!ref) return node.appendChild(child);
        if (child.parentNode) child.parentNode.removeChild(child);
        child.parentNode = node;
        const idx = node.childNodes.indexOf(ref);
        if (idx >= 0) node.childNodes.splice(idx, 0, child);
        else node.childNodes.push(child);
        return child;
      },
      removeChild(child) {
        const idx = node.childNodes.indexOf(child);
        if (idx >= 0) node.childNodes.splice(idx, 1);
        child.parentNode = null;
        return child;
      },
      setAttribute(name, value) {
        node.attributes.set(name, String(value));
        if (name === 'class') node.className = String(value);
      },
      getAttribute(name) {
        if (name === 'class') return node.className || node.attributes.get(name) || null;
        return node.attributes.get(name) ?? null;
      },
      removeAttribute(name) {
        node.attributes.delete(name);
      },
      hasAttribute(name) {
        return node.attributes.has(name);
      },
      addEventListener(type, fn) {
        let set = node.listeners.get(type);
        if (!set) {
          set = new Set();
          node.listeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener(type, fn) {
        node.listeners.get(type)?.delete(fn);
      },
      dispatchEvent(event) {
        const ev = {
          ...event,
          target: node,
          currentTarget: node,
          defaultPrevented: false,
          preventDefault() {
            this.defaultPrevented = true;
          },
          stopPropagation() {},
        };
        let cur: FakeNode | null = node;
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
      focus() {
        docRef.activeElement = node;
      },
    };
    return node;
  }

  const docElement = makeNode('html');
  if (options?.reduceMotion) {
    docElement.setAttribute('data-reduce-motion', 'true');
  }
  const head = makeNode('head');
  const body = makeNode('body');
  docElement.appendChild(head);
  docElement.appendChild(body);
  const rootContainer = makeNode('div');
  body.appendChild(rootContainer);

  Object.assign(docRef, {
    nodeType: 9,
    documentElement: docElement,
    head,
    body,
    activeElement: null,
    createElement: (tag: string) => makeNode(tag, 1),
    createElementNS: (_ns: string, tag: string) => makeNode(tag, 1),
    createTextNode: (text: string) => {
      const t = makeNode('#text', 3);
      t.textContent = text;
      return t;
    },
    createComment: (text: string) => {
      const c = makeNode('#comment', 8);
      c.textContent = text;
      return c;
    },
    addEventListener() {},
    removeEventListener() {},
  });

  const fakeWindow = {
    document: docRef,
    matchMedia: (query: string) => ({
      matches: Boolean(options?.reduceMotion && query.includes('prefers-reduced-motion')),
      media: query,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }),
    addEventListener() {},
    removeEventListener() {},
    setTimeout,
    clearTimeout,
    HTMLElement: class FakeHTMLElement {},
    HTMLIFrameElement: class FakeIFrameElement {},
    SVGElement: class FakeSVGElement {},
    Element: class FakeElement {},
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
  };
  docRef.defaultView = fakeWindow;

  setGlobal('window', fakeWindow);
  setGlobal('document', docRef);
  setGlobal('HTMLElement', fakeWindow.HTMLElement);
  setGlobal('HTMLIFrameElement', fakeWindow.HTMLIFrameElement);
  setGlobal('SVGElement', fakeWindow.SVGElement);
  setGlobal('Element', fakeWindow.Element);
  setGlobal('Node', fakeWindow.Node);
  setGlobal('IS_REACT_ACT_ENVIRONMENT', true);

  function findFirstTag(node: FakeNode, tag: string): FakeNode | null {
    if (node.nodeType === 1 && node.tagName === tag.toUpperCase()) return node;
    for (const child of node.childNodes) {
      const found = findFirstTag(child, tag);
      if (found) return found;
    }
    return null;
  }

  return {
    rootContainer,
    documentElement: docElement,
    findFirstAnchor: () => findFirstTag(rootContainer, 'a'),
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
    });
    activeRoot = null;
  }
  activeCleanup?.();
  activeCleanup = null;
});

describe('ChartDocLink primitive (@local-bi/ui-kit/arc/chart-doc-link)', () => {
  test('re-exports cleanly from root, arc barrel, and package.json subpath', () => {
    assert.equal(RootBarrelChartDocLink, ChartDocLink);
    assert.equal(ArcBarrelChartDocLink, ChartDocLink);

    const pkgJson = JSON.parse(fs.readFileSync(path.join(UI_KIT_ROOT, 'package.json'), 'utf8')) as {
      exports: Record<string, string>;
    };
    assert.equal(pkgJson.exports['./arc/chart-doc-link'], './src/arc/chart-doc-link/index.ts');
  });

  test('builds safe URLs from docPath + anchor and href while preserving queries', () => {
    assert.equal(
      resolveChartDocUrl({ docPath: '/docs/overview', anchor: 'gross-margin' }),
      '/docs/overview#gross-margin',
    );
    assert.equal(
      resolveChartDocUrl({ docPath: '/docs/overview', anchor: '#gross-margin' }),
      '/docs/overview#gross-margin',
    );
    assert.equal(
      resolveChartDocUrl({ docPath: '/docs/metrics?tab=finance', anchor: 'ebitda' }),
      '/docs/metrics?tab=finance#ebitda',
    );
    assert.equal(
      resolveChartDocUrl({ href: '/docs/overview#old', anchor: 'new-section' }),
      '/docs/overview#new-section',
    );
    assert.equal(
      resolveChartDocUrl({ href: 'https://docs.example.com/metrics', anchor: 'net-rev' }),
      'https://docs.example.com/metrics#net-rev',
    );
    assert.equal(resolveChartDocUrl({ href: '#local-section' }), '#local-section');
    assert.equal(
      resolveChartDocUrl({ docPath: '/docs/overview', anchor: '毛利率' }),
      '/docs/overview#%E6%AF%9B%E5%88%A9%E7%8E%87',
    );
  });

  test('rejects unsafe protocols, protocol-relative URLs, embedded credentials, and control chars fail-closed', () => {
    const unsafeInputs = [
      '',
      '   ',
      'javascript:alert(1)',
      'JAVASCRIPT:alert(document.domain)',
      '  javascript:void(0)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      'blob:https://example.com/123',
      '//evil.example/docs',
      '///evil.example/docs',
      '/..//evil.example/docs',
      '/.//evil.example/docs',
      '/docs/..//evil.example/docs',
      '/\\evil.example/docs',
      'https://user:pass@docs.example.com/metrics',
      '/docs/overview\r\nSet-Cookie: a=b',
      'docs/relative-without-leading-slash',
    ];

    for (const bad of unsafeInputs) {
      assert.equal(sanitizeChartDocUrl(bad), null, `sanitizeChartDocUrl must reject: ${JSON.stringify(bad)}`);
      assert.equal(
        resolveChartDocUrl({ href: bad }),
        null,
        `resolveChartDocUrl(href) must reject: ${JSON.stringify(bad)}`,
      );
      assert.equal(
        resolveChartDocUrl({ docPath: bad }),
        null,
        `resolveChartDocUrl(docPath) must reject: ${JSON.stringify(bad)}`,
      );

      const html = renderToStaticMarkup(
        React.createElement(ChartDocLink, {
          href: bad,
          label: 'Metric definition',
        }),
      );
      assert.equal(html, '', `ChartDocLink must fail closed (render empty) for unsafe href: ${JSON.stringify(bad)}`);
    }

    // Explicit unsafe href must not fall back to docPath
    assert.equal(
      resolveChartDocUrl({ href: 'javascript:alert(1)', docPath: '/docs/overview' }),
      null,
    );

    // Unsafe anchor fails closed
    assert.equal(
      resolveChartDocUrl({ docPath: '/docs/overview', anchor: 'bad\nanchor' }),
      null,
    );
    assert.equal(
      resolveChartDocUrl({ docPath: '/docs/overview', anchor: 'bad anchor with spaces' }),
      null,
    );
  });

  test('renders accessible anchor with aria-label, tooltip metadata, size, and mandatory rel="noopener noreferrer" when newTab=true', () => {
    const htmlDefault = renderToStaticMarkup(
      React.createElement(ChartDocLink, {
        docPath: '/docs/overview',
        anchor: 'gross-margin',
        label: 'View gross margin calculation',
        tooltip: 'Gross margin rule & formula',
        size: 'md',
      }),
    );

    assert.ok(htmlDefault.includes('<a '));
    assert.ok(htmlDefault.includes('href="/docs/overview#gross-margin"'));
    assert.ok(htmlDefault.includes('target="_blank"'));
    assert.ok(htmlDefault.includes('rel="noopener noreferrer"'));
    assert.ok(htmlDefault.includes('aria-label="View gross margin calculation"'));
    assert.ok(htmlDefault.includes('data-tooltip="Gross margin rule &amp; formula"'));
    assert.ok(htmlDefault.includes('data-size="md"'));

    const htmlSameTab = renderToStaticMarkup(
      React.createElement(ChartDocLink, {
        docPath: '/docs/overview',
        anchor: 'gross-margin',
        label: 'View gross margin calculation',
        newTab: false,
      }),
    );
    assert.ok(htmlSameTab.includes('href="/docs/overview#gross-margin"'));
    assert.equal(htmlSameTab.includes('target="_blank"'), false);
    assert.equal(htmlSameTab.includes('rel="noopener noreferrer"'), false);
    // Tooltip falls back to label when tooltip prop omitted
    assert.ok(htmlSameTab.includes('data-tooltip="View gross margin calculation"'));
  });

  test('invokes onNavigate with sanitized URL on click and respects reduced-motion + focus-visible contract', async () => {
    const dom = installMinimalDomForChartDocLink({ reduceMotion: true });
    activeCleanup = dom.cleanup;

    const navigated: string[] = [];
    activeRoot = createRoot(dom.rootContainer as unknown as Element);

    await act(async () => {
      activeRoot?.render(
        React.createElement(
          MotionConfig,
          { reducedMotion: 'always' },
          React.createElement(ChartDocLink, {
            docPath: '/docs/revenue',
            anchor: 'net-margin',
            label: 'Net margin rule',
            newTab: false,
            onNavigate: (url, event) => {
              event.preventDefault();
              navigated.push(url);
            },
          }),
        ),
      );
    });

    const anchor = dom.findFirstAnchor();
    assert.ok(anchor, 'Expected rendered <a> element');
    assert.equal(anchor.getAttribute('href'), '/docs/revenue#net-margin');
    assert.equal(anchor.getAttribute('aria-label'), 'Net margin rule');
    assert.equal(anchor.getAttribute('data-reduced-motion'), 'true');

    await act(async () => {
      anchor.dispatchEvent({ type: 'click', bubbles: true });
    });

    assert.deepEqual(navigated, ['/docs/revenue#net-margin']);

    // Verify stylesheet uses semantic CSS tokens, focus-visible ring, and reduced-motion rules (zero hex colors)
    const css = fs.readFileSync(
      path.join(UI_KIT_ROOT, 'src/arc/chart-doc-link/ChartDocLink.module.css'),
      'utf8',
    );
    assert.ok(css.includes(':focus-visible'));
    assert.ok(css.includes('prefers-reduced-motion: reduce'));
    assert.ok(css.includes('data-reduce-motion="true"'));
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(css), false, 'Must not hardcode hex colors');
  });
});
