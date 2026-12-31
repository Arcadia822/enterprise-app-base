import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { HorizontalBarChart } from '../src/arc/horizontal-bar-chart/index.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_KIT_ROOT = path.resolve(__dirname, '..');
const COMPONENT_DIR = path.join(UI_KIT_ROOT, 'src/arc/horizontal-bar-chart');
const CSS_PATH = path.join(COMPONENT_DIR, 'horizontal-bar-chart.module.css');
const FOUNDATION_CSS_PATH = path.join(UI_KIT_ROOT, 'src/arc/foundation.css');

interface MinimalNode {
  nodeType: number;
  tagName?: string;
  children?: MinimalNode[];
  parentNode: MinimalNode | null;
  textContent: string;
  data?: string;
  className?: string;
  style?: Record<string, string>;
  attributes?: Map<string, string>;
  getAttribute?: (name: string) => string | null;
  hasAttribute?: (name: string) => boolean;
  focus?: () => void;
}

function walkElements(root: MinimalNode, predicate: (el: MinimalNode) => boolean): MinimalNode[] {
  if (root.nodeType !== 1) return [];
  const matches: MinimalNode[] = predicate(root) ? [root] : [];
  for (const child of root.children ?? []) {
    matches.push(...walkElements(child, predicate));
  }
  return matches;
}

function findByAttr(root: MinimalNode, attr: string, value?: string): MinimalNode[] {
  return walkElements(root, (el) =>
    value === undefined ? Boolean(el.hasAttribute?.(attr)) : el.getAttribute?.(attr) === value,
  );
}

function triggerReactEvent(
  el: MinimalNode,
  handlerName: string,
  eventInit: Record<string, unknown> = {},
): void {
  const key = Object.keys(el).find((prop) => prop.startsWith('__reactProps$'));
  if (!key) return;
  const props = (el as unknown as Record<string, Record<string, unknown>>)[key];
  const fn = props?.[handlerName];
  if (typeof fn === 'function') {
    fn({
      preventDefault() {},
      stopPropagation() {},
      target: el,
      currentTarget: el,
      ...eventInit,
    });
  }
}

function installDomHarness(): {
  rootContainer: MinimalNode;
  getFocused: () => MinimalNode | null;
  restore: () => void;
} {
  let focusedNode: MinimalNode | null = null;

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

  class MiniNode {
    nodeType: number;
    parentNode: MiniNode | null = null;
    ownerDocument: MiniDocument | null = null;
    children: MiniNode[] = [];
    data = '';
    listeners = new Map<string, Set<(ev: unknown) => void>>();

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
    get nextSibling(): MiniNode | null {
      if (!this.parentNode) return null;
      const idx = this.parentNode.children.indexOf(this);
      return idx >= 0 ? (this.parentNode.children[idx + 1] ?? null) : null;
    }
    get previousSibling(): MiniNode | null {
      if (!this.parentNode) return null;
      const idx = this.parentNode.children.indexOf(this);
      return idx > 0 ? (this.parentNode.children[idx - 1] ?? null) : null;
    }
    get nodeValue() {
      return this.data;
    }
    set nodeValue(val: string) {
      this.data = String(val ?? '');
    }
    get textContent(): string {
      if (this.nodeType === 3 || this.nodeType === 8) return this.data;
      return this.children.map((c) => c.textContent).join('');
    }
    set textContent(val: string) {
      if (this.nodeType === 3 || this.nodeType === 8) {
        this.data = String(val ?? '');
        return;
      }
      this.children.length = 0;
      if (val) {
        const text = new MiniNode(3);
        text.data = String(val);
        text.ownerDocument = this.ownerDocument;
        this.appendChild(text);
      }
    }
    appendChild<T extends MiniNode>(child: T): T {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    insertBefore<T extends MiniNode>(child: T, ref: MiniNode | null): T {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx === -1) this.children.push(child);
      else this.children.splice(idx, 0, child);
      return child;
    }
    removeChild<T extends MiniNode>(child: T): T {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
      child.parentNode = null;
      return child;
    }
    addEventListener(type: string, fn: (ev: unknown) => void) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type)!.add(fn);
    }
    removeEventListener(type: string, fn: (ev: unknown) => void) {
      this.listeners.get(type)?.delete(fn);
    }
    dispatchEvent(ev: MiniEvent) {
      for (const fn of this.listeners.get(ev.type) ?? []) {
        fn(ev);
      }
      return !ev.defaultPrevented;
    }
  }

  class MiniElement extends MiniNode {
    tagName: string;
    nodeName: string;
    attributes = new Map<string, string>();
    style: Record<string, string> & {
      setProperty: (k: string, v: string) => void;
      removeProperty: (k: string) => void;
    };

    constructor(tag: string) {
      super(1);
      this.tagName = tag.toUpperCase();
      this.nodeName = this.tagName;
      const styleStore: Record<string, string> = {};
      this.style = Object.assign(styleStore, {
        setProperty(k: string, v: string) {
          if (v === '' || v == null) delete styleStore[k];
          else styleStore[k] = String(v);
        },
        removeProperty(k: string) {
          delete styleStore[k];
        },
      });
    }

    get className() {
      return this.attributes.get('class') ?? '';
    }
    set className(val: string) {
      this.attributes.set('class', String(val ?? ''));
    }
    get id() {
      return this.attributes.get('id') ?? '';
    }
    set id(val: string) {
      this.attributes.set('id', String(val ?? ''));
    }
    setAttribute(name: string, value: string) {
      this.attributes.set(name.toLowerCase(), String(value));
    }
    getAttribute(name: string) {
      return this.attributes.get(name.toLowerCase()) ?? null;
    }
    hasAttribute(name: string) {
      return this.attributes.has(name.toLowerCase());
    }
    removeAttribute(name: string) {
      this.attributes.delete(name.toLowerCase());
    }
    focus() {
      focusedNode = this as unknown as MinimalNode;
    }
    querySelectorAll(selector: string): MiniElement[] {
      if (selector === 'button[data-hbar-row]') {
        return walkElements(
          this as unknown as MinimalNode,
          (el) => el.tagName === 'BUTTON' && Boolean(el.hasAttribute?.('data-hbar-row')),
        ) as unknown as MiniElement[];
      }
      return [];
    }
  }

  class MiniDocument extends MiniNode {
    documentElement: MiniElement;
    body: MiniElement;
    head: MiniElement;
    defaultView: unknown;

    constructor() {
      super(9);
      this.ownerDocument = this;
      this.documentElement = this.createElement('html');
      this.head = this.createElement('head');
      this.body = this.createElement('body');
      this.documentElement.appendChild(this.head);
      this.documentElement.appendChild(this.body);
    }

    createElement(tag: string) {
      const el = new MiniElement(tag);
      el.ownerDocument = this;
      return el;
    }
    createElementNS(_ns: string, tag: string) {
      return this.createElement(tag);
    }
    createTextNode(text: string) {
      const node = new MiniNode(3);
      node.data = String(text ?? '');
      node.ownerDocument = this;
      return node;
    }
    createComment(text: string) {
      const node = new MiniNode(8);
      node.data = String(text ?? '');
      node.ownerDocument = this;
      return node;
    }
  }

  const doc = new MiniDocument();
  const rootContainer = doc.createElement('div');
  doc.body.appendChild(rootContainer);

  const g = globalThis as Record<string, unknown>;
  const saved = {
    window: g.window,
    document: g.document,
    Element: g.Element,
    HTMLElement: g.HTMLElement,
    Node: g.Node,
    Event: g.Event,
    IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
  };

  class MiniIFrameElement extends MiniElement {}

  const win = {
    document: doc,
    Event: MiniEvent,
    Element: MiniElement,
    HTMLElement: MiniElement,
    HTMLIFrameElement: MiniIFrameElement,
    Node: MiniNode,
    addEventListener() {},
    removeEventListener() {},
  };
  doc.defaultView = win;

  g.window = win;
  g.document = doc;
  g.Element = MiniElement;
  g.HTMLElement = MiniElement;
  g.Node = MiniNode;
  g.Event = MiniEvent;
  g.IS_REACT_ACT_ENVIRONMENT = true;

  return {
    rootContainer: rootContainer as unknown as MinimalNode,
    getFocused: () => focusedNode,
    restore() {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete g[k];
        else g[k] = v;
      }
    },
  };
}

function findChromiumBinary(): string {
  const candidates: string[] = [];
  const cacheRoots = [
    path.join(os.homedir(), 'Library/Caches/ms-playwright'),
    path.join(os.homedir(), '.cache/ms-playwright'),
  ];
  for (const root of cacheRoots) {
    if (!fs.existsSync(root)) continue;
    const dirs = fs.readdirSync(root).sort().reverse();
    for (const dir of dirs) {
      if (dir.startsWith('chromium_headless_shell-')) {
        candidates.push(
          path.join(root, dir, 'chrome-headless-shell-mac-arm64/chrome-headless-shell'),
          path.join(root, dir, 'chrome-headless-shell-mac-x64/chrome-headless-shell'),
          path.join(root, dir, 'chrome-linux/headless_shell'),
        );
      } else if (dir.startsWith('chromium-')) {
        candidates.push(
          path.join(root, dir, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
          path.join(root, dir, 'chrome-linux/chrome'),
        );
      }
    }
  }
  candidates.push(
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/chromium',
    '/usr/bin/google-chrome',
  );
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error('Headless Chromium binary not found for HorizontalBarChart geometry verification');
}

function extractCssBlock(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, 'm'));
  assert.ok(match, `Expected CSS rule block for ${selector}`);
  return match[1]!;
}

interface RowGeometry {
  key: string;
  tag: string;
  rowLeft: number;
  rowRight: number;
  rowWidth: number;
  labelLeft: number;
  labelRight: number;
  labelWidth: number;
  labelTop: number;
  labelTextTitle: string | null;
  labelTextOverflow: string;
  labelTextRight: number;
  labelTruncated: boolean;
  trackLeft: number;
  trackRight: number;
  trackWidth: number;
  trackTop: number;
  avgLeft: number | null;
  zeroLeft: number | null;
  valueLeft: number;
  valueRight: number;
  valueWidth: number;
}

interface ScenarioGeometry {
  containerRight: number;
  listClientWidth: number;
  listScrollWidth: number;
  hasLeadingAttr: string | null;
  rows: RowGeometry[];
}

interface BunRuntimeLike {
  spawn(
    cmd: string[],
    opts: { stderr: 'pipe'; stdout: 'pipe' },
  ): {
    stderr: ReadableStream<Uint8Array>;
    kill(): void;
    exited: Promise<number>;
  };
  build(opts: {
    entrypoints: string[];
    target: 'browser';
    format: 'esm';
  }): Promise<{
    success: boolean;
    outputs: Array<{ path: string; text(): Promise<string> }>;
  }>;
}

function getBunRuntime(): BunRuntimeLike {
  const runtime = (globalThis as { Bun?: BunRuntimeLike }).Bun;
  assert.ok(runtime, 'This test requires the Bun runtime');
  return runtime;
}

async function runChromiumGeometryCheck(
  html: string,
  scenarioIds: string[],
): Promise<Record<string, ScenarioGeometry>> {
  const binary = findChromiumBinary();
  const proc = getBunRuntime().spawn(
    [
      binary,
      '--headless',
      '--remote-debugging-port=0',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      'about:blank',
    ],
    { stderr: 'pipe', stdout: 'pipe' },
  );

  let ws: WebSocket | null = null;
  try {
    const reader = proc.stderr.getReader();
    let stderrBuf = '';
    let wsUrl = '';
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      stderrBuf += new TextDecoder().decode(value);
      const match = stderrBuf.match(/ws:\/\/[^\s]+/);
      if (match) {
        wsUrl = match[0];
        break;
      }
    }
    reader.releaseLock();
    if (!wsUrl) {
      throw new Error(`Chromium did not emit DevTools WebSocket URL: ${stderrBuf}`);
    }

    const port = new URL(wsUrl).port;
    let targets: Array<{ id: string; type: string; webSocketDebuggerUrl: string }> = [];
    let lastTargetsErr: unknown = null;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        targets = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as typeof targets;
        if (targets.length > 0) break;
      } catch (err) {
        lastTargetsErr = err;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    if (targets.length === 0 && lastTargetsErr) {
      throw lastTargetsErr;
    }
    const pageTarget = targets.find((t) => t.type === 'page') ?? targets[0];
    assert.ok(pageTarget, 'Expected an active Chromium page target');

    ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      ws!.onopen = () => resolve();
      ws!.onerror = (err) => reject(err);
    });

    let msgId = 0;
    const send = (method: string, params: Record<string, unknown> = {}) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const id = ++msgId;
        const onMessage = (ev: MessageEvent) => {
          const payload = JSON.parse(String(ev.data)) as {
            id?: number;
            result?: Record<string, unknown>;
            error?: { message: string };
          };
          if (payload.id !== id) return;
          ws!.removeEventListener('message', onMessage);
          if (payload.error) reject(new Error(payload.error.message));
          else resolve(payload.result ?? {});
        };
        ws!.addEventListener('message', onMessage);
        ws!.send(JSON.stringify({ id, method, params }));
      });

    await send('Page.enable');
    await send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 1600,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await send('Page.setDocumentContent', { frameId: pageTarget.id, html });

    const evalRes = await send('Runtime.evaluate', {
      returnByValue: true,
      awaitPromise: true,
      expression: `(async () => {
        const ids = ${JSON.stringify(scenarioIds)};
        const mountDeadline = Date.now() + 5000;
        while (Date.now() < mountDeadline) {
          const allReady = ids.every((id) => {
            const box = document.getElementById(id);
            return Boolean(box && box.querySelector('figure ul [data-hbar-row]'));
          });
          if (allReady) break;
          await new Promise((r) => setTimeout(r, 20));
        }
        if (document.fonts && document.fonts.ready) {
          await document.fonts.ready;
        }
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const out = {};
        for (const id of ids) {
          const box = document.getElementById(id);
          const figure = box.querySelector('figure');
          const list = figure.querySelector('ul');
          const rows = Array.from(list.querySelectorAll('[data-hbar-row]')).map((row) => {
            const cells = Array.from(row.children);
            const labelCell = cells[0];
            const trackCell = cells[1];
            const valueCell = cells[2];
            const labelText = labelCell.querySelector('[title]');
            const track = trackCell.children[0];
            const overlays = Array.from(trackCell.children).slice(1);
            let zeroEl = null;
            let avgEl = null;
            for (const ov of overlays) {
              const cs = getComputedStyle(ov);
              if (cs.borderLeftStyle === 'dashed') avgEl = ov;
              else zeroEl = ov;
            }
            const rr = row.getBoundingClientRect();
            const lr = labelCell.getBoundingClientRect();
            const ltr = labelText.getBoundingClientRect();
            const tr = track.getBoundingClientRect();
            const vr = valueCell.getBoundingClientRect();
            return {
              key: row.getAttribute('data-hbar-row'),
              tag: row.tagName,
              rowLeft: rr.left,
              rowRight: rr.right,
              rowWidth: rr.width,
              labelLeft: lr.left,
              labelRight: lr.right,
              labelWidth: lr.width,
              labelTop: lr.top,
              labelTextTitle: labelText.getAttribute('title'),
              labelTextOverflow: getComputedStyle(labelText).textOverflow,
              labelTextRight: ltr.right,
              labelTruncated: labelText.scrollWidth > labelText.clientWidth,
              trackLeft: tr.left,
              trackRight: tr.right,
              trackWidth: tr.width,
              trackTop: tr.top,
              avgLeft: avgEl ? avgEl.getBoundingClientRect().left : null,
              zeroLeft: zeroEl ? zeroEl.getBoundingClientRect().left : null,
              valueLeft: vr.left,
              valueRight: vr.right,
              valueWidth: vr.width,
            };
          });
          out[id] = {
            containerRight: box.getBoundingClientRect().right,
            listClientWidth: list.clientWidth,
            listScrollWidth: list.scrollWidth,
            hasLeadingAttr: figure.getAttribute('data-has-leading'),
            rows,
          };
        }
        return out;
      })()`,
    });

    const exceptionDetails = evalRes.exceptionDetails as
      | { text?: string; exception?: { description?: string } }
      | undefined;
    if (exceptionDetails) {
      throw new Error(
        `Chromium geometry evaluation failed: ${exceptionDetails.exception?.description ?? exceptionDetails.text ?? 'unknown error'}`,
      );
    }
    const resultObj = evalRes.result as { value?: Record<string, ScenarioGeometry> } | undefined;
    assert.ok(resultObj?.value, 'Expected geometry evaluation payload from headless Chromium');
    return resultObj.value;
  } finally {
    if (ws) {
      try {
        ws.close();
      } catch {}
    }
    try {
      proc.kill();
    } catch {}
    await proc.exited.catch(() => {});
  }
}

let activeCleanup: (() => void) | null = null;

afterEach(() => {
  if (activeCleanup) {
    activeCleanup();
    activeCleanup = null;
  }
});

describe('HorizontalBarChart subgrid alignment & compact label width (CBI-84)', () => {
  test('1. CSS contract: unified 3-column .list grid, nested subgrid on .item/.row, compact defaults, ellipsis, and narrow container reset', () => {
    const css = fs.readFileSync(CSS_PATH, 'utf8');

    const figureBlock = extractCssBlock(css, '.figure');
    const leadingFigureBlock = extractCssBlock(css, ".figure[data-has-leading='true']");
    const listBlock = extractCssBlock(css, '.list');
    const itemBlock = extractCssBlock(css, '.item');
    const rowBlock = extractCssBlock(css, '.row');
    const labelTextBlock = extractCssBlock(css, '.labelText');

    const plainDefaultMatch = figureBlock.match(/--hbar-default-label-width:\s*(\d+)px/);
    assert.ok(plainDefaultMatch, '.figure must define compact --hbar-default-label-width');
    const plainDefaultPx = Number(plainDefaultMatch[1]);
    assert.ok(
      plainDefaultPx >= 88 && plainDefaultPx <= 96,
      `Plain default label width (${plainDefaultPx}px) must sit within 88px–96px`,
    );

    const leadingDefaultMatch = leadingFigureBlock.match(/--hbar-default-label-width:\s*(\d+)px/);
    assert.ok(leadingDefaultMatch, '.figure[data-has-leading="true"] must define compact leading default width');
    const leadingDefaultPx = Number(leadingDefaultMatch[1]);
    assert.ok(
      leadingDefaultPx >= 100 && leadingDefaultPx <= 112,
      `Leading-slot default label width (${leadingDefaultPx}px) must sit within 100px–112px`,
    );

    assert.equal(css.includes('136px'), false, 'Legacy 136px wide label default must be removed');
    assert.match(listBlock, /display:\s*grid;/);
    assert.match(listBlock, /grid-template-columns:/);
    assert.match(listBlock, /minmax\(84px,\s*1fr\)/);
    assert.match(listBlock, /max-content/);
    assert.match(listBlock, /var\(--hbar-label-width,\s*var\(--hbar-default-label-width/);

    assert.match(itemBlock, /grid-column:\s*1\s*\/\s*-1;/);
    assert.match(itemBlock, /display:\s*grid;/);
    assert.match(itemBlock, /grid-template-columns:\s*subgrid;/);

    assert.match(rowBlock, /grid-column:\s*1\s*\/\s*-1;/);
    assert.match(rowBlock, /display:\s*grid;/);
    assert.match(rowBlock, /grid-template-columns:\s*subgrid;/);

    assert.match(labelTextBlock, /overflow:\s*hidden;/);
    assert.match(labelTextBlock, /text-overflow:\s*ellipsis;/);
    assert.match(labelTextBlock, /white-space:\s*nowrap;/);

    const containerIdx = css.indexOf('@container (max-width: 480px)');
    assert.ok(containerIdx >= 0, 'Must retain @container (max-width: 480px) narrow breakpoint');
    const containerTail = css.slice(containerIdx);
    assert.match(containerTail, /\.list\s*\{[\s\S]*grid-template-columns:\s*minmax\(0,\s*1fr\);/);
    assert.match(containerTail, /\.item\s*\{[\s\S]*display:\s*block;/);
    assert.match(containerTail, /grid-template-areas:\s*'label value'\s*'track track';/);

    assert.equal(/\boverflow(?:-[xy])?:\s*(auto|scroll)\b/.test(css), false, 'Must not declare raw scrollbars');
    assert.equal(/\bscrollbar-width\b/.test(css), false, 'Must not declare raw scrollbar-width');
  });

  test('2. Mounted DOM contract: plain vs leading attribute, labelWidth override/guard, complete title tooltips, keyboard nav, and mixed rows', async () => {
    const harness = installDomHarness();
    let root: Root | null = null;
    activeCleanup = () => {
      if (root) {
        act(() => {
          root!.unmount();
        });
        root = null;
      }
      harness.restore();
    };

    const longLabel = 'Enterprise Platform Infrastructure & Observability Operations Group';
    const clicked: string[] = [];

    await act(async () => {
      root = createRoot(harness.rootContainer as unknown as Element);
      root.render(
        React.createElement(HorizontalBarChart, {
          label: 'Division Spend',
          period: 'Q4',
          onBarClick: (d) => clicked.push(d.key),
          data: [
            { key: 'a', label: 'Core', value: 0, formattedValue: '$0', meta: '$65.0k' },
            { key: 'b', label: longLabel, value: 172.9, formattedValue: '$172.9k', meta: '$260.0k' },
            { key: 'c', label: 'Pool', value: 42, formattedValue: '$42.0k', interactive: false },
          ],
        }),
      );
    });

    const figurePlain = walkElements(harness.rootContainer, (el) => el.tagName === 'FIGURE')[0]!;
    assert.ok(figurePlain);
    assert.equal(figurePlain.getAttribute?.('data-has-leading'), null, 'Plain rows must omit data-has-leading');
    assert.equal(figurePlain.style?.['--hbar-label-width'], undefined, 'Default render must not hardcode inline --hbar-label-width');

    const titleNodes = findByAttr(harness.rootContainer, 'title');
    assert.deepEqual(
      titleNodes.map((n) => n.getAttribute?.('title')),
      ['Core', longLabel, 'Pool'],
      'Every row label must carry its complete un-truncated title attribute',
    );

    const rowA = findByAttr(harness.rootContainer, 'data-hbar-row', 'a')[0]!;
    const rowB = findByAttr(harness.rootContainer, 'data-hbar-row', 'b')[0]!;
    const rowC = findByAttr(harness.rootContainer, 'data-hbar-row', 'c')[0]!;
    assert.equal(rowA.tagName, 'BUTTON');
    assert.equal(rowB.tagName, 'BUTTON');
    assert.equal(rowC.tagName, 'DIV', 'interactive: false row must render non-interactive div');

    await act(async () => {
      triggerReactEvent(rowA, 'onKeyDown', { key: 'ArrowDown' });
    });
    assert.equal(harness.getFocused(), rowB, 'ArrowDown must move focus to next interactive button');

    await act(async () => {
      triggerReactEvent(rowB, 'onKeyDown', { key: 'Home' });
    });
    assert.equal(harness.getFocused(), rowA, 'Home must move focus to first interactive button');

    await act(async () => {
      triggerReactEvent(rowA, 'onKeyDown', { key: 'End' });
    });
    assert.equal(harness.getFocused(), rowB, 'End must skip non-interactive rows and focus last interactive button');

    await act(async () => {
      triggerReactEvent(rowB, 'onClick');
    });
    assert.deepEqual(clicked, ['b']);

    await act(async () => {
      root!.render(
        React.createElement(HorizontalBarChart, {
          label: 'Team Leads',
          labelWidth: 144,
          data: [
            {
              key: 'lead-1',
              label: 'Avery Lin',
              value: 80,
              leading: React.createElement('span', { 'data-testid': 'avatar-1' }, 'AL'),
            },
            { key: 'lead-2', label: 'Morgan Patel', value: -25 },
          ],
        }),
      );
    });

    const figureLeading = walkElements(harness.rootContainer, (el) => el.tagName === 'FIGURE')[0]!;
    assert.equal(figureLeading.getAttribute?.('data-has-leading'), 'true', 'Rows with leading slot must emit data-has-leading="true"');
    assert.equal(figureLeading.style?.['--hbar-label-width'], '144px', 'Positive labelWidth prop must override --hbar-label-width');
    assert.equal(findByAttr(harness.rootContainer, 'data-tone', 'danger').length, 1);

    for (const invalidWidth of [-10, 0, Number.NaN, Number.POSITIVE_INFINITY]) {
      await act(async () => {
        root!.render(
          React.createElement(HorizontalBarChart, {
            label: 'Invalid Width Fallback',
            labelWidth: invalidWidth,
            data: [{ key: 'x', label: 'Item X', value: 10 }],
          }),
        );
      });
      const figureInvalid = walkElements(harness.rootContainer, (el) => el.tagName === 'FIGURE')[0]!;
      assert.equal(
        figureInvalid.style?.['--hbar-label-width'],
        undefined,
        `Invalid labelWidth (${String(invalidWidth)}) must safely fall back to CSS default`,
      );
    }

    await act(async () => {
      root!.render(
        React.createElement(HorizontalBarChart, {
          label: 'Empty Chart',
          emptyLabel: 'Nothing to show',
          data: [],
        }),
      );
    });
    assert.ok(harness.rootContainer.textContent.includes('Nothing to show'));
  });

  test('3. Platform-generic boundary: component imports strictly stay within react and local sibling modules', () => {
    const files = fs.readdirSync(COMPONENT_DIR);
    for (const file of files) {
      const content = fs.readFileSync(path.join(COMPONENT_DIR, file), 'utf8');
      for (const match of content.matchAll(/(?:import|export)\s+[^'"]*?\sfrom\s+['"]([^'"]+)['"]/g)) {
        const specifier = match[1]!;
        assert.ok(
          specifier === 'react' || specifier.startsWith('./'),
          `${file} imported disallowed external dependency "${specifier}"`,
        );
      }
      assert.equal(
        /\.\.\/.*(?:app|domain)/i.test(content),
        false,
        `${file} must remain 100% platform-generic`,
      );
    }
  });

  test(
    '4. Headless Chromium sub-pixel geometry: aligned label/track/avgLine/zeroLine across uneven values, truncation, leading slots, custom labelWidth, themes, and narrow breakpoint',
    { timeout: 30_000 },
    async () => {
    const foundationCss = fs.readFileSync(FOUNDATION_CSS_PATH, 'utf8');
    const reactPath = fileURLToPath(import.meta.resolve('react'));
    const reactDomClientPath = fileURLToPath(import.meta.resolve('react-dom/client'));

    const bundleEntryCode = `
      import React from ${JSON.stringify(reactPath)};
      import { createRoot } from ${JSON.stringify(reactDomClientPath)};
      import { HorizontalBarChart } from ${JSON.stringify(path.join(COMPONENT_DIR, 'index.ts'))};

      const longLabel = 'Enterprise Platform Infrastructure Engineering & Reliability Division';
      const scenarios = [
        {
          id: 'desktop-light-plain',
          props: {
            label: 'Division Comparison',
            period: 'FY2026',
            showAverage: true,
            onBarClick: () => {},
            data: [
              { key: 'r1', label: '研发', value: 0, formattedValue: '¥0', meta: '¥65.0万' },
              { key: 'r2', label: longLabel, value: 172.9, formattedValue: '¥172.9万', meta: '¥260.0万' },
              { key: 'r3', label: '销售部', value: 12.4, formattedValue: '¥12.4万', interactive: false },
              { key: 'r4', label: '交付中心', value: 94.6, formattedValue: '¥94.6万', meta: '34.2% · 12人' },
            ],
          },
        },
        {
          id: 'desktop-dark-leading-diverging',
          props: {
            label: 'Net Contribution',
            period: 'Q4',
            showAverage: true,
            onBarClick: () => {},
            data: [
              {
                key: 'd1',
                label: '陈默',
                value: 185,
                formattedValue: '+$185.0k',
                meta: 'Margin 48.2%',
                leading: React.createElement('span', { style: { display: 'inline-block', width: '20px', height: '20px', borderRadius: '999px', background: '#4f46e5' } }),
              },
              {
                key: 'd2',
                label: 'Alexandria Montgomery-Fitzgerald',
                value: -42,
                formattedValue: '-$42.0k',
                meta: 'Loss',
                leading: React.createElement('span', { style: { display: 'inline-block', width: '20px', height: '20px', borderRadius: '999px', background: '#dc2626' } }),
              },
              {
                key: 'd3',
                label: 'Sam',
                value: 9,
                formattedValue: '$9',
                interactive: false,
                leading: React.createElement('span', { style: { display: 'inline-block', width: '20px', height: '20px', borderRadius: '999px', background: '#059669' } }),
              },
            ],
          },
        },
        {
          id: 'desktop-custom-wide-label',
          props: {
            label: 'Custom Label Width',
            showAverage: true,
            labelWidth: 140,
            onBarClick: () => {},
            data: [
              { key: 'w1', label: 'Short', value: 10, formattedValue: '$10' },
              { key: 'w2', label: 'Medium Team Name', value: 100, formattedValue: '$100,000', meta: 'Top 1%' },
            ],
          },
        },
        {
          id: 'desktop-custom-tight-label',
          props: {
            label: 'Tight Custom Label Width',
            showAverage: true,
            labelWidth: 52,
            onBarClick: () => {},
            data: [
              { key: 't1', label: 'A', value: 30, formattedValue: '30%' },
              { key: 't2', label: 'Very Long Category Label', value: 90, formattedValue: '90.0%', meta: 'Target 85%' },
            ],
          },
        },
        {
          id: 'narrow-mobile-stacked',
          props: {
            label: 'Mobile Stacked View',
            period: 'Q4',
            showAverage: true,
            onBarClick: () => {},
            data: [
              { key: 'm1', label: '研发', value: 0, formattedValue: '¥0', meta: '¥65.0万' },
              { key: 'm2', label: longLabel, value: 172.9, formattedValue: '¥172.9万', meta: '¥260.0万' },
              { key: 'm3', label: '销售', value: 58.2, formattedValue: '¥58.2万', interactive: false },
            ],
          },
        },
      ];

      for (const s of scenarios) {
        const mount = document.getElementById(s.id);
        createRoot(mount).render(React.createElement(HorizontalBarChart, s.props));
      }
    `;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hbar-subgrid-'));
    const entryFile = path.join(tmpDir, 'entry.tsx');
    let browserJs = '';
    let browserCss = '';
    try {
      fs.writeFileSync(entryFile, bundleEntryCode, 'utf8');
      const bundle = await getBunRuntime().build({
        entrypoints: [entryFile],
        target: 'browser',
        format: 'esm',
      });
      assert.equal(bundle.success, true, 'Browser bundle for HorizontalBarChart must compile');
      const jsOut = bundle.outputs.find((o) => o.path.endsWith('.js'));
      const cssOut = bundle.outputs.find((o) => o.path.endsWith('.css'));
      assert.ok(jsOut && cssOut, 'Browser bundle must emit both JS and CSS');
      browserJs = await jsOut.text();
      browserCss = await cssOut.text();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    const html = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <style>${foundationCss}\n${browserCss}
      body { margin: 0; padding: 16px; background: var(--background); color: var(--foreground); }
      .box-wide { width: 640px; margin-bottom: 24px; }
      .box-narrow { width: 360px; margin-bottom: 24px; }
    </style>
  </head>
  <body>
    <div id="desktop-light-plain" class="box-wide"></div>
    <div data-theme="dark" style="background: #141416; padding: 12px; width: 664px;">
      <div id="desktop-dark-leading-diverging" class="box-wide"></div>
    </div>
    <div id="desktop-custom-wide-label" class="box-wide"></div>
    <div id="desktop-custom-tight-label" class="box-wide"></div>
    <div id="narrow-mobile-stacked" class="box-narrow"></div>
    <script type="module">${browserJs.replace(/<\/script>/gi, '<\\/script>')}</script>
  </body>
</html>`;

    const geometry = await runChromiumGeometryCheck(html, [
      'desktop-light-plain',
      'desktop-dark-leading-diverging',
      'desktop-custom-wide-label',
      'desktop-custom-tight-label',
      'narrow-mobile-stacked',
    ]);

    const assertSubpixelEqual = (values: number[], metric: string) => {
      assert.ok(values.length >= 2, `${metric} requires at least 2 rows`);
      const base = values[0]!;
      for (let i = 1; i < values.length; i++) {
        assert.ok(
          Math.abs(values[i]! - base) < 0.01,
          `${metric} diverged between row 0 (${base}) and row ${i} (${values[i]})`,
        );
      }
    };

    const plain = geometry['desktop-light-plain']!;
    assert.equal(plain.hasLeadingAttr, null);
    assert.equal(plain.rows.length, 4);
    assert.ok(plain.listScrollWidth <= plain.listClientWidth + 0.5, 'Desktop plain list must not overflow horizontally');
    assertSubpixelEqual(plain.rows.map((r) => r.labelLeft), 'desktop-light-plain labelLeft');
    assertSubpixelEqual(plain.rows.map((r) => r.labelWidth), 'desktop-light-plain labelWidth');
    assert.ok(
      Math.abs(plain.rows[0]!.labelWidth - 92) < 0.5,
      `Plain default label column width should be ~92px, got ${plain.rows[0]!.labelWidth}`,
    );
    assertSubpixelEqual(plain.rows.map((r) => r.trackLeft), 'desktop-light-plain trackLeft');
    assertSubpixelEqual(plain.rows.map((r) => r.trackWidth), 'desktop-light-plain trackWidth');
    assertSubpixelEqual(
      plain.rows.map((r) => r.avgLeft!),
      'desktop-light-plain avgLine.left',
    );
    assertSubpixelEqual(plain.rows.map((r) => r.valueRight), 'desktop-light-plain valueRight');
    const longRow = plain.rows[1]!;
    assert.equal(longRow.labelTruncated, true, 'Overlong label must truncate cleanly');
    assert.equal(longRow.labelTextOverflow, 'ellipsis');
    assert.equal(
      longRow.labelTextTitle,
      'Enterprise Platform Infrastructure Engineering & Reliability Division',
    );
    assert.ok(longRow.labelTextRight <= longRow.labelRight + 0.5, 'Truncated label must not escape labelCell');

    const leadingDark = geometry['desktop-dark-leading-diverging']!;
    assert.equal(leadingDark.hasLeadingAttr, 'true');
    assert.equal(leadingDark.rows.length, 3);
    assertSubpixelEqual(leadingDark.rows.map((r) => r.labelLeft), 'desktop-dark-leading labelLeft');
    assertSubpixelEqual(leadingDark.rows.map((r) => r.labelWidth), 'desktop-dark-leading labelWidth');
    assert.ok(
      Math.abs(leadingDark.rows[0]!.labelWidth - 108) < 0.5,
      `Leading-slot default label column width should be ~108px, got ${leadingDark.rows[0]!.labelWidth}`,
    );
    assertSubpixelEqual(leadingDark.rows.map((r) => r.trackLeft), 'desktop-dark-leading trackLeft');
    assertSubpixelEqual(leadingDark.rows.map((r) => r.trackWidth), 'desktop-dark-leading trackWidth');
    assertSubpixelEqual(
      leadingDark.rows.map((r) => r.avgLeft!),
      'desktop-dark-leading avgLine.left',
    );
    assertSubpixelEqual(
      leadingDark.rows.map((r) => r.zeroLeft!),
      'desktop-dark-leading zeroLine.left',
    );
    assertSubpixelEqual(leadingDark.rows.map((r) => r.valueRight), 'desktop-dark-leading valueRight');
    assert.equal(leadingDark.rows[1]!.labelTruncated, true, 'Overlong leading-row label must truncate cleanly');

    const customWide = geometry['desktop-custom-wide-label']!;
    assertSubpixelEqual(customWide.rows.map((r) => r.labelWidth), 'custom-wide labelWidth');
    assert.ok(
      Math.abs(customWide.rows[0]!.labelWidth - 140) < 0.5,
      `Custom labelWidth=140 must produce 140px labelCell, got ${customWide.rows[0]!.labelWidth}`,
    );
    assertSubpixelEqual(customWide.rows.map((r) => r.trackLeft), 'custom-wide trackLeft');
    assertSubpixelEqual(customWide.rows.map((r) => r.trackWidth), 'custom-wide trackWidth');
    assertSubpixelEqual(customWide.rows.map((r) => r.avgLeft!), 'custom-wide avgLine.left');

    const customTight = geometry['desktop-custom-tight-label']!;
    assertSubpixelEqual(customTight.rows.map((r) => r.labelWidth), 'custom-tight labelWidth');
    assert.ok(
      Math.abs(customTight.rows[0]!.labelWidth - 52) < 0.5,
      `Custom labelWidth=52 must be respected below min fallback, got ${customTight.rows[0]!.labelWidth}`,
    );
    assertSubpixelEqual(customTight.rows.map((r) => r.trackLeft), 'custom-tight trackLeft');
    assertSubpixelEqual(customTight.rows.map((r) => r.trackWidth), 'custom-tight trackWidth');

    const narrow = geometry['narrow-mobile-stacked']!;
    assert.equal(narrow.rows.length, 3);
    assert.ok(narrow.listScrollWidth <= narrow.listClientWidth + 0.5, 'Narrow mobile list must not overflow horizontally');
    for (const row of narrow.rows) {
      assert.ok(
        row.trackTop > row.labelTop + 8,
        `Narrow mobile row ${row.key} must stack track below label`,
      );
    }
    assertSubpixelEqual(narrow.rows.map((r) => r.trackLeft), 'narrow-mobile trackLeft');
    assertSubpixelEqual(narrow.rows.map((r) => r.trackWidth), 'narrow-mobile trackWidth');
    assertSubpixelEqual(
      narrow.rows.map((r) => r.avgLeft!),
      'narrow-mobile avgLine.left',
    );
  });
});
