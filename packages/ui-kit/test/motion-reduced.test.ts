import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React, { act, useContext } from 'react';
import { createRoot, hydrateRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup, renderToString } from 'react-dom/server';
import { MotionConfig, MotionConfigContext, type Transition } from 'motion/react';
import { motionTokens as arcMotionTokens } from '../src/arc/motion-tokens.ts';
import { motionTokens as legacyArcLibMotionTokens } from '../src/arc/lib/motion-tokens.ts';
import {
  MOTION_PRESETS,
  MOTION_TRANSITIONS,
  MotionRoot,
  motionTokens as indexMotionTokens,
  useEffectiveReducedMotion as indexUseEffectiveReducedMotion,
  useSafeTransition as indexUseSafeTransition,
} from '../src/index.ts';
import {
  MOTION_PRESETS as DIRECT_MOTION_PRESETS,
  MOTION_TRANSITIONS as DIRECT_MOTION_TRANSITIONS,
  MotionRoot as DirectMotionRoot,
  motionTokens,
  useEffectiveReducedMotion,
  useSafeTransition,
} from '../src/motion.ts';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const UI_KIT_ROOT = path.resolve(TEST_DIR, '..');
const REPO_ROOT = path.resolve(UI_KIT_ROOT, '../..');

const THEME_CSS_PATH = path.join(UI_KIT_ROOT, 'src/theme/theme.css');
const REDUCED_MOTION_CSS_PATH = path.join(UI_KIT_ROOT, 'src/theme/reduced-motion.css');
const UI_KIT_PACKAGE_JSON_PATH = path.join(UI_KIT_ROOT, 'package.json');
const BI_SHELL_CSS_PATH = path.join(REPO_ROOT, 'packages/bi-shell/src/shell.css');

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

interface MotionDomHarness {
  readonly rootContainer: Element;
  readonly documentElement: {
    setAttribute(name: string, value: string): void;
    removeAttribute(name: string): void;
    getAttribute(name: string): string | null;
  };
  setOsReducedMotion(next: boolean): void;
  getActiveMediaListenerCount(): number;
  getActiveObserverCount(): number;
  getDisconnectCallCount(): number;
  getRemoveListenerCallCount(): number;
  setContainerSsrSpan(text: string): void;
  cleanup(): void;
}

function installMotionDomHarness(options?: {
  readonly initialOsReduced?: boolean;
  readonly initialAttrValue?: string | null;
  readonly legacyMediaListenerOnly?: boolean;
}): MotionDomHarness {
  const prevGlobals = {
    window: (globalThis as Record<string, unknown>).window,
    document: (globalThis as Record<string, unknown>).document,
    HTMLElement: (globalThis as Record<string, unknown>).HTMLElement,
    HTMLIFrameElement: (globalThis as Record<string, unknown>).HTMLIFrameElement,
    SVGElement: (globalThis as Record<string, unknown>).SVGElement,
    Element: (globalThis as Record<string, unknown>).Element,
    Node: (globalThis as Record<string, unknown>).Node,
    MutationObserver: (globalThis as Record<string, unknown>).MutationObserver,
    matchMedia: (globalThis as Record<string, unknown>).matchMedia,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  };

  type AttrObserverEntry = {
    readonly target: FakeElement;
    readonly filter?: readonly string[];
    readonly callback: (records: Array<{ attributeName: string }>) => void;
  };
  const mutationObservers = new Set<AttrObserverEntry>();
  let disconnectCallCount = 0;
  let removeListenerCallCount = 0;

  class FakeMutationObserver {
    private readonly callback: (records: Array<{ attributeName: string }>) => void;
    private entry: AttrObserverEntry | null = null;

    constructor(callback: (records: Array<{ attributeName: string }>) => void) {
      this.callback = callback;
    }

    observe(target: FakeElement, init?: { attributes?: boolean; attributeFilter?: string[] }) {
      this.disconnectInternal(false);
      this.entry = {
        target,
        filter: init?.attributeFilter,
        callback: this.callback,
      };
      mutationObservers.add(this.entry);
    }

    private disconnectInternal(countCall: boolean) {
      if (countCall) {
        disconnectCallCount += 1;
      }
      if (this.entry) {
        mutationObservers.delete(this.entry);
        this.entry = null;
      }
    }

    disconnect() {
      this.disconnectInternal(true);
    }
  }

  function notifyAttributeChange(target: FakeElement, attributeName: string): void {
    for (const observer of mutationObservers) {
      if (observer.target !== target) continue;
      if (observer.filter && !observer.filter.includes(attributeName)) continue;
      observer.callback([{ attributeName }]);
    }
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
      return idx >= 0 ? this.parentNode.children[idx + 1] ?? null : null;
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

    constructor(tagName: string) {
      super(1);
      this.tagName = tagName.toUpperCase();
    }
    get nodeName() {
      return this.tagName;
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
      notifyAttributeChange(this, name);
    }
    removeAttribute(name: string) {
      this.attributes.delete(name);
      notifyAttributeChange(this, name);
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

  class FakeHTMLElement extends FakeElement {}
  class FakeHTMLIFrameElement extends FakeHTMLElement {}
  class FakeSVGElement extends FakeElement {}

  const fakeHtml = new FakeHTMLElement('html');
  const fakeBody = new FakeHTMLElement('body');
  const rootContainer = new FakeHTMLElement('div');
  fakeHtml.appendChild(fakeBody);
  fakeBody.appendChild(rootContainer);

  if (options?.initialAttrValue !== undefined && options.initialAttrValue !== null) {
    fakeHtml.setAttribute('data-reduce-motion', options.initialAttrValue);
  }

  const fakeDoc: Record<string, unknown> = {
    nodeType: 9,
    documentElement: fakeHtml,
    body: fakeBody,
    activeElement: fakeBody,
    createElement(tag: string) {
      const el = new FakeHTMLElement(tag);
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
    addEventListener() {},
    removeEventListener() {},
  };
  fakeHtml.ownerDocument = fakeDoc;
  fakeBody.ownerDocument = fakeDoc;
  rootContainer.ownerDocument = fakeDoc;

  let osReducedMatches = Boolean(options?.initialOsReduced);
  const mediaListeners = new Set<(event: { matches: boolean; media: string }) => void>();

  const fakeMatchMedia = (query: string) => {
    const isReducedQuery = query.includes('prefers-reduced-motion');
    const list: Record<string, unknown> = {
      get matches() {
        return isReducedQuery ? osReducedMatches : false;
      },
      media: query,
    };
    if (options?.legacyMediaListenerOnly) {
      list.addListener = (fn: (event: { matches: boolean; media: string }) => void) => {
        if (isReducedQuery) mediaListeners.add(fn);
      };
      list.removeListener = (fn: (event: { matches: boolean; media: string }) => void) => {
        removeListenerCallCount += 1;
        mediaListeners.delete(fn);
      };
    } else {
      list.addEventListener = (
        type: string,
        fn: (event: { matches: boolean; media: string }) => void,
      ) => {
        if (type === 'change' && isReducedQuery) {
          mediaListeners.add(fn);
        }
      };
      list.removeEventListener = (
        type: string,
        fn: (event: { matches: boolean; media: string }) => void,
      ) => {
        if (type === 'change') {
          removeListenerCallCount += 1;
          mediaListeners.delete(fn);
        }
      };
    }
    return list;
  };

  const fakeWin: Record<string, unknown> = {
    document: fakeDoc,
    HTMLElement: FakeHTMLElement,
    HTMLIFrameElement: FakeHTMLIFrameElement,
    SVGElement: FakeSVGElement,
    Element: FakeElement,
    Node: FakeNode,
    MutationObserver: FakeMutationObserver,
    matchMedia: fakeMatchMedia,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    addEventListener() {},
    removeEventListener() {},
  };
  fakeDoc.defaultView = fakeWin;

  Object.assign(globalThis, {
    window: fakeWin,
    document: fakeDoc,
    HTMLElement: FakeHTMLElement,
    HTMLIFrameElement: FakeHTMLIFrameElement,
    SVGElement: FakeSVGElement,
    Element: FakeElement,
    Node: FakeNode,
    MutationObserver: FakeMutationObserver,
    matchMedia: fakeMatchMedia,
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  return {
    rootContainer: rootContainer as unknown as Element,
    documentElement: fakeHtml,
    setOsReducedMotion(next: boolean) {
      osReducedMatches = next;
      const event = { matches: next, media: '(prefers-reduced-motion: reduce)' };
      for (const fn of mediaListeners) {
        fn(event);
      }
    },
    getActiveMediaListenerCount() {
      return mediaListeners.size;
    },
    getActiveObserverCount() {
      return mutationObservers.size;
    },
    getDisconnectCallCount() {
      return disconnectCallCount;
    },
    getRemoveListenerCallCount() {
      return removeListenerCallCount;
    },
    setContainerSsrSpan(text: string) {
      rootContainer.children = [];
      const span = new FakeHTMLElement('span');
      span.ownerDocument = fakeDoc;
      const textNode = new FakeText(text);
      textNode.ownerDocument = fakeDoc;
      span.appendChild(textNode);
      rootContainer.appendChild(span);
    },
    cleanup() {
      mutationObservers.clear();
      mediaListeners.clear();
      for (const [key, value] of Object.entries(prevGlobals)) {
        if (value === undefined) {
          delete (globalThis as Record<string, unknown>)[key];
        } else {
          (globalThis as Record<string, unknown>)[key] = value;
        }
      }
    },
  };
}

const cleanups: Array<() => Promise<void> | void> = [];

function SsrProbe() {
  const { reducedMotion } = useContext(MotionConfigContext);
  const effective = useEffectiveReducedMotion();
  const transition = useSafeTransition(MOTION_TRANSITIONS.fast);
  const duration = 'duration' in transition ? transition.duration : -1;
  return React.createElement('span', null, `${reducedMotion}:${effective}:${duration}`);
}

describe('#13-W4-T2: Centralized theme.css, reduced-motion.css, and @local-bi/ui-kit/motion', () => {
  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) {
        await fn();
      }
    }
  });

  test('1. theme.css, reduced-motion.css, package exports, and bi-shell/shell.css enforce deterministic cascade & zero-ms reduced-motion invariants', () => {
    const themeCss = fs.readFileSync(THEME_CSS_PATH, 'utf8');
    const reducedMotionCss = fs.readFileSync(REDUCED_MOTION_CSS_PATH, 'utf8');
    const pkgJson = JSON.parse(fs.readFileSync(UI_KIT_PACKAGE_JSON_PATH, 'utf8')) as {
      exports: Record<string, string>;
    };

    // Public package exports
    assert.equal(pkgJson.exports['./theme.css'], './src/theme/theme.css');
    assert.equal(pkgJson.exports['./motion'], './src/motion.ts');
    assert.equal(pkgJson.exports['./arc/foundation.css'], './src/arc/foundation.css');
    assert.equal(pkgJson.exports['./theme/factory-themes.css'], './src/theme/factory-themes.css');

    // Layer order statement + deterministic unlayered stylesheet order in theme.css
    const layerIdx = themeCss.indexOf(
      '@layer ui-reset, ui-tokens, ui-palettes, ui-components, ui-utilities;',
    );
    const foundationIdx = themeCss.indexOf("@import '../arc/foundation.css';");
    const factoryThemesIdx = themeCss.indexOf("@import './factory-themes.css';");
    const reducedMotionIdx = themeCss.indexOf("@import './reduced-motion.css';");
    assert.ok(layerIdx >= 0, 'theme.css must declare canonical @layer order');
    assert.ok(foundationIdx > layerIdx, 'theme.css must import ../arc/foundation.css after @layer');
    assert.ok(factoryThemesIdx > foundationIdx, 'factory-themes.css must load after foundation.css');
    assert.ok(
      reducedMotionIdx > factoryThemesIdx,
      'reduced-motion.css must load after factory-themes.css',
    );

    // reduced-motion.css must clamp all foundation duration tokens to 0ms and scroll-behavior: auto for BOTH selectors
    const mediaBlock = /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?:root\s*\{([\s\S]*?)\}\s*\}/.exec(
      reducedMotionCss,
    )?.[1];
    const attrBlock = /:root\[data-reduce-motion="true"\]\s*\{([\s\S]*?)\}/.exec(
      reducedMotionCss,
    )?.[1];
    assert.ok(mediaBlock, 'reduced-motion.css must define @media (prefers-reduced-motion: reduce) :root block');
    assert.ok(attrBlock, 'reduced-motion.css must define :root[data-reduce-motion="true"] block');

    const requiredClampedTokens = [
      '--duration-instant: 0ms;',
      '--duration-fast: 0ms;',
      '--duration-standard: 0ms;',
      '--duration-considered: 0ms;',
      '--duration-spring: 0ms;',
      'scroll-behavior: auto;',
    ];
    for (const declaration of requiredClampedTokens) {
      assert.ok(
        mediaBlock.includes(declaration),
        `reduced-motion.css @media block must include "${declaration}"`,
      );
      assert.ok(
        attrBlock.includes(declaration),
        `reduced-motion.css [data-reduce-motion="true"] block must include "${declaration}"`,
      );
    }
    assert.equal(
      reducedMotionCss.includes('--duration-slow'),
      false,
      'reduced-motion.css must not declare dead duration tokens absent from foundation.css',
    );

    // bi-shell/src/shell.css (when present in workspace) imports canonical @local-bi/ui-kit/theme.css
    if (fs.existsSync(BI_SHELL_CSS_PATH)) {
      const biShellCss = fs.readFileSync(BI_SHELL_CSS_PATH, 'utf8');
      assert.ok(
        biShellCss.includes("@import '@local-bi/ui-kit/theme.css';"),
        'packages/bi-shell/src/shell.css must import @local-bi/ui-kit/theme.css',
      );
      assert.equal(
        biShellCss.includes("@import '@local-bi/ui-kit/arc/foundation.css';"),
        false,
        'shell.css should rely on @local-bi/ui-kit/theme.css instead of duplicating foundation.css import',
      );
      assert.equal(
        biShellCss.includes("@import '@local-bi/ui-kit/theme/factory-themes.css';"),
        false,
        'shell.css should rely on @local-bi/ui-kit/theme.css instead of duplicating factory-themes.css import',
      );
      assert.match(
        biShellCss,
        /@layer\s+ui-reset\s*\{[\s\S]*#root[\s\S]*\}/,
        'shell.css must wrap base reset rules inside @layer ui-reset',
      );
      assert.doesNotMatch(
        biShellCss,
        /--duration-[a-z-]+\s*:\s*[1-9]\d*m?s/i,
        'shell.css must not override reduced-motion 0ms clamping with non-zero durations',
      );
      assert.ok(biShellCss.includes('--font-display:'), 'shell.css must preserve font-family overrides');
      assert.match(
        biShellCss,
        /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{\s*\.app-shell-spinner\s*\{\s*animation:\s*none;\s*\}\s*\}/,
        'shell.css must preserve OS reduced-motion guard for .app-shell-spinner',
      );
      assert.match(
        biShellCss,
        /:root\[data-reduce-motion="true"\]\s+\.app-shell-spinner\s*\{\s*animation:\s*none;\s*\}/,
        'shell.css must preserve attribute reduced-motion guard for .app-shell-spinner',
      );
    }
  });

  test('2. MOTION_TRANSITIONS, MOTION_PRESETS, and backward-compatible motionTokens exports are frozen and match contract', () => {
    // Barrel & backward-compatible re-exports reference the exact same objects/functions
    assert.strictEqual(motionTokens, arcMotionTokens);
    assert.strictEqual(motionTokens, legacyArcLibMotionTokens);
    assert.strictEqual(indexMotionTokens, motionTokens);
    assert.strictEqual(MOTION_TRANSITIONS, DIRECT_MOTION_TRANSITIONS);
    assert.strictEqual(MOTION_PRESETS, DIRECT_MOTION_PRESETS);
    assert.strictEqual(MotionRoot, DirectMotionRoot);
    assert.strictEqual(indexUseEffectiveReducedMotion, useEffectiveReducedMotion);
    assert.strictEqual(indexUseSafeTransition, useSafeTransition);

    // Runtime immutability
    assert.equal(Object.isFrozen(MOTION_TRANSITIONS), true);
    assert.equal(Object.isFrozen(MOTION_TRANSITIONS.none), true);
    assert.equal(Object.isFrozen(MOTION_TRANSITIONS.enter), true);
    assert.equal(Object.isFrozen(MOTION_TRANSITIONS.enter.ease), true);
    assert.equal(Object.isFrozen(MOTION_TRANSITIONS.snappySpring), true);
    assert.equal(Object.isFrozen(MOTION_PRESETS), true);
    assert.equal(Object.isFrozen(MOTION_PRESETS.fadeIn), true);
    assert.equal(Object.isFrozen(MOTION_PRESETS.fadeIn.initial), true);

    // MOTION_TRANSITIONS structure
    assert.equal(MOTION_TRANSITIONS.instant.duration, motionTokens.duration.instant);
    assert.equal(MOTION_TRANSITIONS.fast.duration, motionTokens.duration.fast);
    assert.equal(MOTION_TRANSITIONS.enter.duration, motionTokens.duration.standard);
    assert.equal(MOTION_TRANSITIONS.exit.duration, motionTokens.duration.exit);
    assert.equal(MOTION_TRANSITIONS.considered.duration, motionTokens.duration.considered);
    assert.deepEqual(MOTION_TRANSITIONS.snappySpring, motionTokens.spring.snappy);
    assert.deepEqual(MOTION_TRANSITIONS.smoothSpring, motionTokens.spring.smooth);
    assert.deepEqual(MOTION_TRANSITIONS.morphSpring, motionTokens.spring.morph);
    assert.deepEqual(MOTION_TRANSITIONS.none, { duration: 0 });

    // MOTION_PRESETS structure
    assert.deepEqual(MOTION_PRESETS.fadeIn, {
      initial: { opacity: 0 },
      animate: { opacity: 1 },
      exit: { opacity: 0 },
    });
    assert.deepEqual(MOTION_PRESETS.slideUpSubtle, {
      initial: { opacity: 0, y: 6 },
      animate: { opacity: 1, y: 0 },
      exit: { opacity: 0, y: -4 },
    });
    assert.deepEqual(MOTION_PRESETS.scalePopover, {
      initial: { opacity: 0, scale: 0.98 },
      animate: { opacity: 1, scale: 1 },
      exit: { opacity: 0, scale: 0.98 },
    });
  });

  test('3. useEffectiveReducedMotion & useSafeTransition honor OS media query, MotionConfig, and :root[data-reduce-motion="true"] simultaneously, reactively, and fail-safely', async () => {
    const harness = installMotionDomHarness({ initialOsReduced: false });
    let root: Root | null = null;
    cleanups.push(async () => {
      try {
        await act(async () => {
          root?.unmount();
          await flushMicrotasks();
        });
      } finally {
        harness.cleanup();
      }
    });

    const sampleTransition: Transition = MOTION_TRANSITIONS.enter;
    const springTransition: Transition = MOTION_TRANSITIONS.snappySpring;
    let latestReduced: boolean | null = null;
    let latestTransition: Transition | null = null;
    let latestSpring: Transition | null = null;

    function Probe() {
      latestReduced = useEffectiveReducedMotion();
      latestTransition = useSafeTransition(sampleTransition);
      latestSpring = useSafeTransition(springTransition);
      return React.createElement('span', null, String(latestReduced));
    }

    // Default: all 3 sources off
    await act(async () => {
      root = createRoot(harness.rootContainer);
      root.render(React.createElement(Probe));
      await flushMicrotasks();
    });
    assert.equal(latestReduced, false);
    assert.strictEqual(latestTransition, sampleTransition);
    assert.strictEqual(latestSpring, springTransition);

    // Guarantee 1: Dynamic OS prefers-reduced-motion: reduce change (even without MotionConfig!)
    await act(async () => {
      harness.setOsReducedMotion(true);
      await flushMicrotasks();
    });
    assert.equal(latestReduced, true);
    assert.strictEqual(latestTransition, MOTION_TRANSITIONS.none);
    assert.strictEqual(latestSpring, MOTION_TRANSITIONS.none);

    // Under MotionConfig reducedMotion="never", OS preference remains fail-safe honored
    await act(async () => {
      root!.render(
        React.createElement(
          MotionConfig,
          { reducedMotion: 'never' },
          React.createElement(Probe),
        ),
      );
      await flushMicrotasks();
    });
    assert.equal(latestReduced, true);
    assert.strictEqual(latestSpring, MOTION_TRANSITIONS.none);

    await act(async () => {
      harness.setOsReducedMotion(false);
      await flushMicrotasks();
    });
    assert.equal(latestReduced, false);
    assert.strictEqual(latestTransition, sampleTransition);
    assert.strictEqual(latestSpring, springTransition);

    // Guarantee 2: <MotionConfig reducedMotion="always"> ancestor
    await act(async () => {
      root!.render(
        React.createElement(
          MotionConfig,
          { reducedMotion: 'always' },
          React.createElement(Probe),
        ),
      );
      await flushMicrotasks();
    });
    assert.equal(latestReduced, true);
    assert.strictEqual(latestTransition, MOTION_TRANSITIONS.none);
    assert.strictEqual(latestSpring, MOTION_TRANSITIONS.none);

    await act(async () => {
      root!.render(
        React.createElement(
          MotionConfig,
          { reducedMotion: 'user' },
          React.createElement(Probe),
        ),
      );
      await flushMicrotasks();
    });
    assert.equal(latestReduced, false);
    assert.strictEqual(latestTransition, sampleTransition);

    // Guarantee 3: Dynamic :root[data-reduce-motion="true"] attribute toggle
    await act(async () => {
      harness.documentElement.setAttribute('data-reduce-motion', 'true');
      await flushMicrotasks();
    });
    assert.equal(latestReduced, true);
    assert.strictEqual(latestTransition, MOTION_TRANSITIONS.none);

    // Multiple sources active at once: turning off attribute while OS is true keeps reduced=true
    await act(async () => {
      harness.setOsReducedMotion(true);
      await flushMicrotasks();
    });
    await act(async () => {
      harness.documentElement.removeAttribute('data-reduce-motion');
      await flushMicrotasks();
    });
    assert.equal(latestReduced, true);
    assert.strictEqual(latestTransition, MOTION_TRANSITIONS.none);

    // Once all sources turn off, reduced flips back to false
    await act(async () => {
      harness.setOsReducedMotion(false);
      await flushMicrotasks();
    });
    assert.equal(latestReduced, false);
    assert.strictEqual(latestTransition, sampleTransition);
  });

  test('4. Shared ref-counted store detects initial OS/attribute states, avoids fan-out across consumers, and cleans up modern & legacy listeners on unmount', async () => {
    // 4a. Initial OS reduced-motion=true + shared listener ref-counting across 2 sibling consumers
    const harnessA = installMotionDomHarness({ initialOsReduced: true });
    let rootA: Root | null = null;
    cleanups.push(async () => {
      try {
        await act(async () => {
          rootA?.unmount();
          await flushMicrotasks();
        });
      } finally {
        harnessA.cleanup();
      }
    });

    const firstRenderA: boolean[] = [];
    function Consumer({ id }: { readonly id: string }) {
      const reduced = useEffectiveReducedMotion();
      firstRenderA.push(reduced);
      return React.createElement('span', { 'data-id': id }, String(reduced));
    }

    await act(async () => {
      rootA = createRoot(harnessA.rootContainer);
      rootA.render(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(Consumer, { id: 'one' }),
          React.createElement(Consumer, { id: 'two' }),
        ),
      );
      await flushMicrotasks();
    });
    assert.equal(firstRenderA[0], true, 'First render must immediately detect initial OS reduced motion');
    assert.equal(
      harnessA.getActiveMediaListenerCount(),
      1,
      'Multiple consumers must share a single matchMedia listener',
    );
    assert.equal(
      harnessA.getActiveObserverCount(),
      1,
      'Multiple consumers must share a single MutationObserver',
    );

    // Unmounting one consumer keeps the shared listener/observer active
    await act(async () => {
      rootA!.render(React.createElement(Consumer, { id: 'one' }));
      await flushMicrotasks();
    });
    assert.equal(harnessA.getActiveMediaListenerCount(), 1);
    assert.equal(harnessA.getActiveObserverCount(), 1);

    // Unmounting the last consumer cleanly tears down BOTH listener and observer BEFORE harness.cleanup()
    await act(async () => {
      rootA!.unmount();
      rootA = null;
      await flushMicrotasks();
    });
    assert.equal(harnessA.getActiveMediaListenerCount(), 0);
    assert.equal(harnessA.getActiveObserverCount(), 0);
    assert.equal(harnessA.getRemoveListenerCallCount(), 1);
    assert.equal(harnessA.getDisconnectCallCount(), 1);
    harnessA.cleanup();
    cleanups.pop();

    // 4b. Initial data-reduce-motion="true" + legacy MediaQueryList.addListener/removeListener
    const harnessB = installMotionDomHarness({
      initialOsReduced: false,
      initialAttrValue: 'true',
      legacyMediaListenerOnly: true,
    });
    let rootB: Root | null = null;
    cleanups.push(async () => {
      try {
        await act(async () => {
          rootB?.unmount();
          await flushMicrotasks();
        });
      } finally {
        harnessB.cleanup();
      }
    });

    const observations: boolean[] = [];
    function ProbeB() {
      const reduced = useEffectiveReducedMotion();
      observations.push(reduced);
      return React.createElement('div', null, reduced ? 'reduced' : 'normal');
    }

    await act(async () => {
      rootB = createRoot(harnessB.rootContainer);
      rootB.render(React.createElement(ProbeB));
      await flushMicrotasks();
    });
    assert.equal(observations[0], true);
    assert.equal(harnessB.getActiveMediaListenerCount(), 1);

    await act(async () => {
      harnessB.documentElement.setAttribute('data-reduce-motion', 'false');
      await flushMicrotasks();
    });
    assert.equal(observations.at(-1), false);

    await act(async () => {
      harnessB.setOsReducedMotion(true);
      await flushMicrotasks();
    });
    assert.equal(observations.at(-1), true);

    // Explicit unmount verifies legacy removeListener & observer.disconnect()
    await act(async () => {
      rootB!.unmount();
      rootB = null;
      await flushMicrotasks();
    });
    assert.equal(harnessB.getActiveMediaListenerCount(), 0);
    assert.equal(harnessB.getActiveObserverCount(), 0);
    assert.equal(harnessB.getRemoveListenerCallCount(), 1);
    assert.equal(harnessB.getDisconnectCallCount(), 1);
  });

  test('5. MotionRoot preserves ancestor reducedMotion="always", works in SSR, and hydrates without mismatch when client prefers reduced motion', async () => {
    // 5a. Pure SSR check (no window / document globals installed)
    const ssrDefault = renderToStaticMarkup(
      React.createElement(MotionRoot, null, React.createElement(SsrProbe)),
    );
    assert.equal(ssrDefault, `<span>user:false:${MOTION_TRANSITIONS.fast.duration}</span>`);

    const ssrForced = renderToStaticMarkup(
      React.createElement(MotionRoot, { reduceMotion: true }, React.createElement(SsrProbe)),
    );
    assert.equal(ssrForced, '<span>always:true:0</span>');

    // Render server HTML while no DOM exists, then hydrate on client where OS reduced motion = true
    const serverHtml = renderToString(
      React.createElement(MotionRoot, { reduceMotion: false }, React.createElement(SsrProbe)),
    );
    assert.equal(serverHtml, `<span>user:false:${MOTION_TRANSITIONS.fast.duration}</span>`);

    const harness = installMotionDomHarness({
      initialOsReduced: true,
      initialAttrValue: 'true',
    });
    let hydratedRoot: Root | null = null;
    cleanups.push(async () => {
      try {
        await act(async () => {
          hydratedRoot?.unmount();
          await flushMicrotasks();
        });
      } finally {
        harness.cleanup();
      }
    });

    harness.setContainerSsrSpan(`user:false:${MOTION_TRANSITIONS.fast.duration}`);
    const hydrationErrors: unknown[] = [];
    await act(async () => {
      hydratedRoot = hydrateRoot(
        harness.rootContainer,
        React.createElement(MotionRoot, { reduceMotion: false }, React.createElement(SsrProbe)),
        {
          onRecoverableError(error) {
            hydrationErrors.push(error);
          },
        },
      );
      await flushMicrotasks();
    });
    assert.equal(
      hydrationErrors.length,
      0,
      `Hydration with client reduced motion must produce 0 recoverable errors, got: ${String(hydrationErrors[0] ?? '')}`,
    );
    assert.equal(
      (harness.rootContainer as unknown as { textContent: string }).textContent,
      'user:true:0',
      'After hydration completes, client snapshot must update smoothly to reduced motion',
    );

    // 5b. Nested MotionRoot under <MotionConfig reducedMotion="always"> never downgrades to "user"
    await act(async () => {
      hydratedRoot!.unmount();
      hydratedRoot = null;
      await flushMicrotasks();
    });
    harness.setOsReducedMotion(false);
    harness.documentElement.removeAttribute('data-reduce-motion');

    let seenConfig: string | undefined;
    let seenEffective = false;
    function ClientProbe() {
      seenConfig = useContext(MotionConfigContext).reducedMotion;
      seenEffective = useEffectiveReducedMotion();
      return React.createElement('span', null, `${seenConfig}:${seenEffective}`);
    }

    await act(async () => {
      hydratedRoot = createRoot(harness.rootContainer);
      hydratedRoot.render(
        React.createElement(MotionRoot, { reduceMotion: false }, React.createElement(ClientProbe)),
      );
      await flushMicrotasks();
    });
    assert.equal(seenConfig, 'user');
    assert.equal(seenEffective, false);

    await act(async () => {
      hydratedRoot!.render(
        React.createElement(MotionRoot, { reduceMotion: true }, React.createElement(ClientProbe)),
      );
      await flushMicrotasks();
    });
    assert.equal(seenConfig, 'always');
    assert.equal(seenEffective, true);

    // Ancestor reducedMotion="always" is preserved even when nested MotionRoot passes reduceMotion={false}
    await act(async () => {
      hydratedRoot!.render(
        React.createElement(
          MotionConfig,
          { reducedMotion: 'always' },
          React.createElement(MotionRoot, { reduceMotion: false }, React.createElement(ClientProbe)),
        ),
      );
      await flushMicrotasks();
    });
    assert.equal(seenConfig, 'always');
    assert.equal(seenEffective, true);
  });
});
