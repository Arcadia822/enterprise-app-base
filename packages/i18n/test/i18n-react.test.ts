import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { defineNamespace, type SupportedLocale } from '../src/index.ts';
import {
  BaseI18nProvider,
  createDomainI18n,
  useBaseI18n,
  useNamespace,
  useOptionalBaseI18n,
  type BaseI18nContextValue,
} from '../src/react.tsx';
import { SHELL_NAMESPACES, shellCommonNamespace } from '../src/namespaces/shell/index.ts';

interface MinimalDomNode {
  nodeType: number;
  tagName?: string;
  nodeName?: string;
  data?: string;
  lang?: string;
  children: MinimalDomNode[];
  parentNode: MinimalDomNode | null;
  ownerDocument: MinimalDocument | null;
  textContent: string;
  firstChild: MinimalDomNode | null;
  appendChild(child: MinimalDomNode): MinimalDomNode;
  insertBefore(child: MinimalDomNode, ref: MinimalDomNode | null): MinimalDomNode;
  removeChild(child: MinimalDomNode): MinimalDomNode;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  removeAttribute(name: string): void;
  addEventListener(): void;
  removeEventListener(): void;
}

interface MinimalDocument {
  nodeType: number;
  defaultView: unknown;
  documentElement: MinimalDomNode;
  body: MinimalDomNode;
  activeElement: MinimalDomNode | null;
  createElement(tag: string): MinimalDomNode;
  createTextNode(text: string): MinimalDomNode;
  createComment(text: string): MinimalDomNode;
  addEventListener(): void;
  removeEventListener(): void;
}

function collectText(node: MinimalDomNode): string {
  if (node.nodeType === 3) {
    return node.data ?? node.textContent ?? '';
  }
  if (node.children.length === 0) {
    return node.textContent;
  }
  return node.children.map(collectText).join('');
}

function FakeHTMLIFrameElement() {}

function OptionalProbe() {
  const optional = useOptionalBaseI18n();
  return React.createElement('span', null, optional === null ? 'none' : optional.locale);
}

function StrictProbe() {
  useBaseI18n();
  return null;
}

function SsrProbe() {
  const { locale, tr } = useBaseI18n();
  return React.createElement('div', null, `${locale}:${tr('common.actions.confirm')}`);
}

function installMinimalDom() {
  const g = globalThis as Record<string, unknown>;
  const saved = new Map<string, unknown>();
  const setG = (key: string, value: unknown) => {
    if (!saved.has(key)) {
      saved.set(key, key in g ? g[key] : undefined);
    }
    g[key] = value;
  };

  let docRef: MinimalDocument | null = null;

  const makeEl = (tag: string): MinimalDomNode => {
    const children: MinimalDomNode[] = [];
    const attrs = new Map<string, string>();
    const el: MinimalDomNode = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      nodeName: tag.toUpperCase(),
      lang: '',
      children,
      parentNode: null,
      get ownerDocument() {
        return docRef;
      },
      set ownerDocument(_v) {
        // Controlled via docRef
      },
      textContent: '',
      get firstChild() {
        return children[0] ?? null;
      },
      appendChild(child: MinimalDomNode) {
        child.parentNode = el;
        children.push(child);
        return child;
      },
      insertBefore(child: MinimalDomNode, ref: MinimalDomNode | null) {
        child.parentNode = el;
        const idx = ref ? children.indexOf(ref) : -1;
        if (idx >= 0) {
          children.splice(idx, 0, child);
        } else {
          children.push(child);
        }
        return child;
      },
      removeChild(child: MinimalDomNode) {
        const idx = children.indexOf(child);
        if (idx >= 0) {
          children.splice(idx, 1);
        }
        child.parentNode = null;
        return child;
      },
      setAttribute(name: string, value: string) {
        attrs.set(name, String(value));
      },
      getAttribute(name: string) {
        return attrs.get(name) ?? null;
      },
      removeAttribute(name: string) {
        attrs.delete(name);
      },
      addEventListener() {},
      removeEventListener() {},
    };
    return el;
  };

  const makeText = (text: string): MinimalDomNode => {
    let data = String(text);
    return {
      nodeType: 3,
      nodeName: '#text',
      get data() {
        return data;
      },
      set data(next: string) {
        data = String(next);
      },
      get textContent() {
        return data;
      },
      set textContent(next: string) {
        data = String(next);
      },
      children: [],
      parentNode: null,
      get ownerDocument() {
        return docRef;
      },
      set ownerDocument(_v) {},
      firstChild: null,
      appendChild(c) {
        return c;
      },
      insertBefore(c) {
        return c;
      },
      removeChild(c) {
        return c;
      },
      setAttribute() {},
      getAttribute() {
        return null;
      },
      removeAttribute() {},
      addEventListener() {},
      removeEventListener() {},
    };
  };

  const documentElement = makeEl('html');
  const body = makeEl('body');
  const container = makeEl('div');
  body.appendChild(container);
  documentElement.appendChild(body);

  const win: Record<string, unknown> = {
    HTMLIFrameElement: FakeHTMLIFrameElement,
    addEventListener() {},
    removeEventListener() {},
  };

  const doc: MinimalDocument = {
    nodeType: 9,
    defaultView: win,
    documentElement,
    body,
    activeElement: null,
    createElement: makeEl,
    createTextNode: makeText,
    createComment: (text: string) => ({
      ...makeText(text),
      nodeType: 8,
      nodeName: '#comment',
    }),
    addEventListener() {},
    removeEventListener() {},
  };
  docRef = doc;
  win.document = doc;

  setG('IS_REACT_ACT_ENVIRONMENT', true);
  setG('HTMLIFrameElement', FakeHTMLIFrameElement);
  setG('window', win);
  setG('document', doc);

  return {
    doc,
    container,
    restore() {
      for (const [key, value] of saved.entries()) {
        if (value === undefined) {
          delete g[key];
        } else {
          g[key] = value;
        }
      }
    },
  };
}

let activeCleanup: (() => Promise<void>) | null = null;

afterEach(async () => {
  if (activeCleanup) {
    const fn = activeCleanup;
    activeCleanup = null;
    await fn();
  }
});

async function mount(element: React.ReactElement) {
  const dom = installMinimalDom();
  let root: Root | null = null;

  try {
    await act(async () => {
      root = createRoot(dom.container as unknown as Element);
      root.render(element);
    });
  } catch (err) {
    dom.restore();
    throw err;
  }

  const cleanup = async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    dom.restore();
  };
  activeCleanup = cleanup;

  return {
    dom,
    rerender: async (nextElement: React.ReactElement) => {
      await act(async () => {
        root?.render(nextElement);
      });
    },
    text: () => collectText(dom.container),
  };
}

describe('@local-bi/i18n React provider & hooks', () => {
  test('BaseI18nProvider manages uncontrolled locale, toggles, callbacks, and document.documentElement.lang', async () => {
    const localeChanges: SupportedLocale[] = [];
    let latestCtx: BaseI18nContextValue | null = null;

    function Probe() {
      const ctx = useBaseI18n();
      latestCtx = ctx;
      const common = useNamespace<typeof shellCommonNamespace.zh>('common');
      return React.createElement(
        'span',
        null,
        `${ctx.locale}|${common.actions.save}|${ctx.tr('common.pagination.totalItems', { count: 7 })}`,
      );
    }

    const view = await mount(
      React.createElement(BaseI18nProvider, {
        namespaces: SHELL_NAMESPACES,
        defaultLocale: 'zh',
        onLocaleChange: (next) => localeChanges.push(next),
        children: React.createElement(Probe),
      }),
    );

    assert.equal(view.text(), 'zh|保存|共 7 条');
    assert.equal(view.dom.doc.documentElement.lang, 'zh-CN');

    // Toggle to English
    await act(async () => {
      latestCtx!.toggleLocale();
    });
    assert.equal(view.text(), 'en|Save|7 items');
    assert.equal(view.dom.doc.documentElement.lang, 'en');
    assert.deepEqual(localeChanges, ['en']);

    // Setting same locale is a no-op for callback; invalid locale is ignored
    await act(async () => {
      latestCtx!.setLocale('en');
      latestCtx!.setLocale('jp' as SupportedLocale);
    });
    assert.equal(view.text(), 'en|Save|7 items');
    assert.deepEqual(localeChanges, ['en']);

    // Switch back to zh explicitly
    await act(async () => {
      latestCtx!.setLocale('zh');
    });
    assert.equal(view.text(), 'zh|保存|共 7 条');
    assert.equal(view.dom.doc.documentElement.lang, 'zh-CN');
    assert.deepEqual(localeChanges, ['en', 'zh']);

    // Batched uncontrolled updates deduplicate repeated setLocale and apply sequential toggles cleanly
    localeChanges.length = 0;
    await act(async () => {
      latestCtx!.setLocale('en');
      latestCtx!.setLocale('en');
      latestCtx!.toggleLocale();
    });
    assert.equal(view.text(), 'zh|保存|共 7 条');
    assert.deepEqual(localeChanges, ['en', 'zh']);
  });

  test('BaseI18nProvider supports controlled locale and syncDocumentLang=false', async () => {
    const requestedChanges: SupportedLocale[] = [];
    let ctxRef: BaseI18nContextValue | null = null;

    function Probe() {
      ctxRef = useBaseI18n();
      return React.createElement(
        'span',
        null,
        `${ctxRef.locale}:${ctxRef.tr('common.actions.cancel')}`,
      );
    }

    const view = await mount(
      React.createElement(BaseI18nProvider, {
        namespaces: [shellCommonNamespace] as const,
        locale: 'en',
        syncDocumentLang: false,
        onLocaleChange: (next) => requestedChanges.push(next),
        children: React.createElement(Probe),
      }),
    );

    assert.equal(view.text(), 'en:Cancel');
    // syncDocumentLang=false leaves documentElement.lang untouched
    assert.equal(view.dom.doc.documentElement.lang, '');

    // Calling setLocale in controlled mode notifies parent without mutating internal state
    await act(async () => {
      ctxRef!.setLocale('zh');
    });
    assert.deepEqual(requestedChanges, ['zh']);
    assert.equal(view.text(), 'en:Cancel');

    // Parent updates controlled prop -> view updates
    await view.rerender(
      React.createElement(BaseI18nProvider, {
        namespaces: [shellCommonNamespace] as const,
        locale: 'zh',
        syncDocumentLang: false,
        onLocaleChange: (next) => requestedChanges.push(next),
        children: React.createElement(Probe),
      }),
    );
    assert.equal(view.text(), 'zh:取消');
    assert.equal(view.dom.doc.documentElement.lang, '');
  });

  test('useNamespace supports standalone lazy namespaces and provider-level overrides', async () => {
    const lazyFeatureNs = defineNamespace({
      name: 'featureA',
      zh: { heading: '特性 A' },
      en: { heading: 'Feature A' },
    });

    const overrideFeatureNs = defineNamespace({
      name: 'featureA',
      zh: { heading: '覆盖特性 A' },
      en: { heading: 'Overridden Feature A' },
    });

    let ctxRef: BaseI18nContextValue | null = null;

    function Probe() {
      ctxRef = useBaseI18n();
      const ns = useNamespace(lazyFeatureNs);
      return React.createElement('span', null, ns.heading);
    }

    // Standalone namespace not registered in provider resolves from namespace object directly
    const view = await mount(
      React.createElement(BaseI18nProvider, {
        namespaces: [shellCommonNamespace] as const,
        defaultLocale: 'zh',
        children: React.createElement(Probe),
      }),
    );
    assert.equal(view.text(), '特性 A');

    await act(async () => {
      ctxRef!.setLocale('en');
    });
    assert.equal(view.text(), 'Feature A');

    // When provider registers the same namespace name, provider override takes precedence
    await view.rerender(
      React.createElement(BaseI18nProvider, {
        namespaces: [shellCommonNamespace, overrideFeatureNs] as const,
        defaultLocale: 'zh',
        children: React.createElement(Probe),
      }),
    );
    assert.equal(view.text(), 'Overridden Feature A');
  });

  test('useBaseI18n throws outside provider while useOptionalBaseI18n returns null', () => {
    assert.equal(renderToStaticMarkup(React.createElement(OptionalProbe)), '<span>none</span>');

    assert.throws(() => renderToStaticMarkup(React.createElement(StrictProbe)), /BaseI18nProvider/);
  });

  test('BaseI18nProvider renders cleanly in SSR when document is undefined', () => {
    assert.equal(typeof document, 'undefined');

    const html = renderToStaticMarkup(
      React.createElement(BaseI18nProvider, {
        namespaces: [shellCommonNamespace] as const,
        defaultLocale: 'en',
        children: React.createElement(SsrProbe),
      }),
    );
    assert.equal(html, '<div>en:Confirm</div>');
  });

  test('createDomainI18n provides strongly-typed Provider, useI18n, and useNamespace sharing BaseI18nProvider state', async () => {
    const overviewNs = defineNamespace({
      name: 'overview',
      zh: {
        totalMetric: '核心指标',
        summary: '共 {count} 项',
      },
      en: {
        totalMetric: 'Total Metric',
        summary: '{count} total',
      },
    });

    const domainI18n = createDomainI18n([shellCommonNamespace, overviewNs] as const);

    let toggleFn: (() => void) | null = null;

    function DomainProbe() {
      const { locale, t, tr, toggleLocale } = domainI18n.useI18n();
      const overview = domainI18n.useNamespace('overview');
      const base = useBaseI18n();
      toggleFn = toggleLocale;

      // Direct strongly-typed object access + dot-path interpolation + shared BaseI18n context
      return React.createElement(
        'span',
        null,
        `${locale}|${t.overview.totalMetric}|${overview.totalMetric}|${tr('overview.summary', { count: 42 })}|${base.tr('common.actions.save')}`,
      );
    }

    const view = await mount(
      React.createElement(domainI18n.Provider, {
        defaultLocale: 'zh',
        children: React.createElement(DomainProbe),
      }),
    );

    assert.equal(view.text(), 'zh|核心指标|核心指标|共 42 项|保存');
    assert.equal(view.dom.doc.documentElement.lang, 'zh-CN');

    await act(async () => {
      toggleFn!();
    });

    assert.equal(view.text(), 'en|Total Metric|Total Metric|42 total|Save');
    assert.equal(view.dom.doc.documentElement.lang, 'en');

    // Calling domainI18n.useI18n() outside domainI18n.Provider throws clearly
    function OrphanDomainProbe() {
      domainI18n.useI18n();
      return null;
    }

    assert.throws(
      () =>
        renderToStaticMarkup(
          React.createElement(BaseI18nProvider, {
            namespaces: [shellCommonNamespace] as const,
            children: React.createElement(OrphanDomainProbe),
          }),
        ),
      /domain I18n Provider/,
    );
  });
});
