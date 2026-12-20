import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_KIT_ROOT = path.resolve(__dirname, '..');
const BLOCK_DIR = path.join(UI_KIT_ROOT, 'src/arc/blocks/agent-routines');

interface MiniNode {
  nodeType: number;
  tagName?: string;
  children?: MiniNode[];
  parentNode: MiniNode | null;
  textContent: string;
  data?: string;
  className?: string;
  style?: Record<string, string>;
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

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function installDomHarness(): {
  rootContainer: MiniNode;
  cleanup: () => void;
} {
  const prevGlobals = {
    window: (globalThis as Record<string, unknown>).window,
    document: (globalThis as Record<string, unknown>).document,
    HTMLElement: (globalThis as Record<string, unknown>).HTMLElement,
    HTMLIFrameElement: (globalThis as Record<string, unknown>).HTMLIFrameElement,
    HTMLFormElement: (globalThis as Record<string, unknown>).HTMLFormElement,
    SVGElement: (globalThis as Record<string, unknown>).SVGElement,
    Element: (globalThis as Record<string, unknown>).Element,
    Node: (globalThis as Record<string, unknown>).Node,
    Event: (globalThis as Record<string, unknown>).Event,
    KeyboardEvent: (globalThis as Record<string, unknown>).KeyboardEvent,
    ResizeObserver: (globalThis as Record<string, unknown>).ResizeObserver,
    IntersectionObserver: (globalThis as Record<string, unknown>).IntersectionObserver,
    matchMedia: (globalThis as Record<string, unknown>).matchMedia,
    requestAnimationFrame: (globalThis as Record<string, unknown>).requestAnimationFrame,
    cancelAnimationFrame: (globalThis as Record<string, unknown>).cancelAnimationFrame,
    getComputedStyle: (globalThis as Record<string, unknown>).getComputedStyle,
    CSS: (globalThis as Record<string, unknown>).CSS,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
  };

  class FakeEvent {
    type: string;
    bubbles: boolean;
    cancelable: boolean;
    defaultPrevented = false;
    target: unknown = null;
    currentTarget: unknown = null;
    constructor(type: string, init?: { bubbles?: boolean; cancelable?: boolean }) {
      this.type = type;
      this.bubbles = Boolean(init?.bubbles);
      this.cancelable = Boolean(init?.cancelable);
    }
    preventDefault() {
      this.defaultPrevented = true;
    }
    stopPropagation() {}
  }

  class FakeKeyboardEvent extends FakeEvent {
    key: string;
    constructor(type: string, init?: { key?: string; bubbles?: boolean; cancelable?: boolean }) {
      super(type, init);
      this.key = init?.key ?? '';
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
    get previousSibling(): FakeNode | null {
      if (!this.parentNode) return null;
      const idx = this.parentNode.children.indexOf(this);
      return idx > 0 ? this.parentNode.children[idx - 1] ?? null : null;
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
      if (!target) return false;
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
    style: Record<string, unknown> = {
      setProperty(prop: string, val: string) {
        (this as Record<string, unknown>)[prop] = val;
      },
      removeProperty(prop: string) {
        delete (this as Record<string, unknown>)[prop];
      },
      getPropertyValue(prop: string) {
        return String((this as Record<string, unknown>)[prop] ?? '');
      },
    };
    listeners = new Map<string, Set<(ev: unknown) => void>>();
    dataset: Record<string, string> = {};
    value = '';
    tabIndex = -1;
    offsetWidth = 80;
    offsetHeight = 32;
    scrollWidth = 200;
    clientWidth = 200;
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
    get id() {
      return this.attributes.get('id') ?? '';
    }
    set id(v: string) {
      this.attributes.set('id', String(v));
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
    toggleAttribute(name: string, force?: boolean): boolean {
      const next = force === undefined ? !this.attributes.has(name) : Boolean(force);
      if (next) this.setAttribute(name, '');
      else this.removeAttribute(name);
      return next;
    }
    getAttribute(name: string): string | null {
      return this.attributes.has(name) ? this.attributes.get(name)! : null;
    }
    hasAttribute(name: string): boolean {
      return this.attributes.has(name);
    }
    addEventListener(type: string, fn: (ev: unknown) => void) {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(fn);
    }
    removeEventListener(type: string, fn: (ev: unknown) => void) {
      this.listeners.get(type)?.delete(fn);
    }
    dispatchEvent(ev: FakeEvent): boolean {
      ev.target = this;
      ev.currentTarget = this;
      for (const fn of this.listeners.get(ev.type) ?? []) {
        fn(ev);
      }
      return !ev.defaultPrevented;
    }
    focus() {}
    blur() {}
    scrollTo() {}
    closest() {
      return null;
    }
    getBoundingClientRect() {
      return { top: 0, left: 0, right: 80, bottom: 32, width: 80, height: 32 };
    }
    querySelector() {
      return null;
    }
    querySelectorAll() {
      return [];
    }
  }

  class FakeHTMLElement extends FakeElement {}
  class FakeHTMLIFrameElement extends FakeHTMLElement {}
  class FakeHTMLFormElement extends FakeHTMLElement {}
  class FakeSVGElement extends FakeElement {}

  const fakeHtml = new FakeHTMLElement('html');
  const fakeBody = new FakeHTMLElement('body');
  const rootContainer = new FakeHTMLElement('div');
  fakeHtml.appendChild(fakeBody);
  fakeBody.appendChild(rootContainer);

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
    getElementById() {
      return null;
    },
  };
  fakeHtml.ownerDocument = fakeDoc;
  fakeBody.ownerDocument = fakeDoc;
  rootContainer.ownerDocument = fakeDoc;

  const fakeMatchMedia = (query: string) => ({
    matches: query.includes('prefers-reduced-motion'),
    media: query,
    addEventListener() {},
    removeEventListener() {},
  });

  const fakeWin: Record<string, unknown> = {
    document: fakeDoc,
    HTMLElement: FakeHTMLElement,
    HTMLIFrameElement: FakeHTMLIFrameElement,
    HTMLFormElement: FakeHTMLFormElement,
    SVGElement: FakeSVGElement,
    Element: FakeElement,
    Node: FakeNode,
    Event: FakeEvent,
    KeyboardEvent: FakeKeyboardEvent,
    navigator: { userAgent: 'node-test' },
    matchMedia: fakeMatchMedia,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    getSelection: () => null,
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame(cb: (t: number) => void) {
      return setTimeout(() => cb(performance.now()), 0) as unknown as number;
    },
    cancelAnimationFrame(id: number) {
      clearTimeout(id);
    },
    getComputedStyle() {
      return { getPropertyValue: () => '', opacity: '1' };
    },
  };
  fakeDoc.defaultView = fakeWin;

  class FakeResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  class FakeIntersectionObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  Object.assign(globalThis, {
    window: fakeWin,
    document: fakeDoc,
    HTMLElement: FakeHTMLElement,
    HTMLIFrameElement: FakeHTMLIFrameElement,
    HTMLFormElement: FakeHTMLFormElement,
    SVGElement: FakeSVGElement,
    Element: FakeElement,
    Node: FakeNode,
    Event: FakeEvent,
    KeyboardEvent: FakeKeyboardEvent,
    ResizeObserver: FakeResizeObserver,
    IntersectionObserver: FakeIntersectionObserver,
    matchMedia: fakeMatchMedia,
    requestAnimationFrame: fakeWin.requestAnimationFrame,
    cancelAnimationFrame: fakeWin.cancelAnimationFrame,
    getComputedStyle: fakeWin.getComputedStyle,
    CSS: { escape: (val: string) => val },
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  return {
    rootContainer: rootContainer as unknown as MiniNode,
    cleanup() {
      for (const [key, value] of Object.entries(prevGlobals)) {
        if (value === undefined) delete (globalThis as Record<string, unknown>)[key];
        else (globalThis as Record<string, unknown>)[key] = value;
      }
    },
  };
}

const cleanups: Array<() => Promise<void> | void> = [];

describe('CBI-92: @local-bi/ui-kit agent-routines block', () => {
  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  test('1. Domain-agnostic boundary hygiene: zero tenant vocabulary or reverse domain imports in agent-routines', () => {
    const files = fs.readdirSync(BLOCK_DIR).filter((f) => /\.(tsx?|css)$/.test(f));
    assert.ok(files.length >= 10, 'Expected complete ported agent-routines block files');
    const reverseDomainPrefix = ['domains', ''].join('/');
    const guardrailScript = fs.readFileSync(
      path.resolve(UI_KIT_ROOT, '../../scripts/check-no-prod-leakage.py'),
      'utf8',
    );
    const termsBlock = /FORBIDDEN_CORE_TERMS\s*=\s*\(([\s\S]*?)\)/.exec(guardrailScript)?.[1] ?? '';
    const forbiddenTerms = Array.from(termsBlock.matchAll(/"([^"]+)"/g), (m) => m[1]!);
    assert.ok(forbiddenTerms.length > 0, 'Expected FORBIDDEN_CORE_TERMS in guardrail script');
    for (const file of files) {
      const content = fs.readFileSync(path.join(BLOCK_DIR, file), 'utf8').toLowerCase();
      assert.equal(
        content.includes(reverseDomainPrefix),
        false,
        `${file} must not reverse-import domain code`,
      );
      for (const term of forbiddenTerms) {
        assert.equal(
          content.includes(term),
          false,
          `${file} must not include forbidden term: ${term}`,
        );
      }
    }
  });

  test('2. Schedule helpers and EN/ZH natural-language sentence parser work cleanly', async () => {
    const { cronFor, describeSchedule, parseRoutineSentence } = await import(
      '../src/arc/blocks/agent-routines/index.ts'
    );

    assert.equal(cronFor({ frequency: 'weekdays', time: '09:00' }), '0 9 * * 1-5');
    assert.equal(cronFor({ frequency: 'weekly', day: 5, time: '16:30' }), '30 16 * * 5');
    assert.equal(cronFor({ frequency: 'hourly', time: '00:15' }), '15 * * * *');
    assert.equal(describeSchedule({ frequency: 'weekdays', time: '09:00' }, 'zh'), '工作日 09:00');
    assert.equal(describeSchedule({ frequency: 'weekdays', time: '09:00' }, 'en'), 'Weekdays at 9:00');

    const parsedZh = parseRoutineSentence('每周五 16:00 汇总部门收益与项目进度', {
      locale: 'zh',
      sourceCatalog: [
        { id: 'dept', name: '部门汇总', keywords: ['部门'] },
        { id: 'proj', name: '项目合同', keywords: ['项目'] },
      ],
      defaultDestination: 'workspace',
    });
    assert.equal(parsedZh.schedule.frequency, 'weekly');
    assert.equal(parsedZh.schedule.day, 5);
    assert.equal(parsedZh.schedule.time, '16:00');
    assert.deepEqual(parsedZh.sources, ['dept', 'proj']);
  });

  test('3. Renders AgentRoutines in zh/en, supports clickable 14-run RoutineTicks, RoutineComposer, and Run Now', async () => {
    const harness = installDomHarness();
    let root: Root | null = null;
    cleanups.push(async () => {
      await act(async () => {
        root?.unmount();
        await flushMicrotasks();
      });
      harness.cleanup();
    });

    const { MotionConfig } = await import('motion/react');
    const { AgentRoutines } = await import('../src/arc/blocks/agent-routines/index.ts');

    const now = Date.parse('2026-12-16T08:00:00.000Z');
    const selectedRunIds: Array<string | null> = [];
    const savedNames: string[] = [];

    const initialRoutines = [
      {
        id: 'rtn-1',
        name: '早间经营快报',
        instruction: '每日汇总核心指标',
        schedule: { frequency: 'weekdays' as const, time: '09:00' },
        sources: ['metrics'],
        destination: 'workspace',
        model: 'auto',
        enabled: true,
        history: [
          {
            id: 'run-old',
            status: 'success' as const,
            at: Date.parse('2026-12-15T01:00:00.000Z'),
            durationMs: 1200,
            summary: '昨日快照汇总',
            report: '昨日报告标题\n- 昨日核心指标正常',
          },
          {
            id: 'run-latest',
            status: 'success' as const,
            at: Date.parse('2026-12-16T01:00:00.000Z'),
            durationMs: 900,
            summary: '今日快照汇总',
            report: '今日报告标题\n- 今日核心指标增长',
          },
        ],
        report: '今日报告标题\n- 今日核心指标增长',
      },
    ];

    await act(async () => {
      root = createRoot(harness.rootContainer as unknown as Element);
      root.render(
        React.createElement(
          MotionConfig,
          { reducedMotion: 'always' },
          React.createElement(AgentRoutines, {
            routines: initialRoutines,
            locale: 'zh',
            now,
            defaultOpenId: 'rtn-1',
            sourceCatalog: [{ id: 'metrics', name: '核心指标' }],
            destinationCatalog: [{ id: 'workspace', label: '工作台档案' }],
            onSelectRun: (_routine, run) => {
              selectedRunIds.push(run?.id ?? null);
            },
            onSave: (routine) => {
              savedNames.push(routine.name);
            },
            onRun: async () => ({
              run: {
                id: 'run-live',
                status: 'success' as const,
                at: now,
                durationMs: 420,
                summary: '刚刚执行完成',
                report: '实时快照报告\n- 新增实时指标项',
              },
              report: '实时快照报告\n- 新增实时指标项',
            }),
          }),
        ),
      );
      await flushMicrotasks();
    });

    const blockText = collectText(harness.rootContainer);
    assert.ok(blockText.includes('早间经营快报'));
    assert.ok(blockText.includes('今日报告标题'));

    const oldTick = findByAttr(harness.rootContainer, 'data-testid', 'routine-tick-run-old')[0];
    assert.ok(oldTick, 'Expected historical tick button for run-old');
    await act(async () => {
      triggerReactEvent(oldTick, 'onClick');
      await flushMicrotasks();
    });
    assert.deepEqual(selectedRunIds, ['run-old']);
    assert.ok(collectText(harness.rootContainer).includes('昨日报告标题'));

    const backBtn = findByAttr(harness.rootContainer, 'data-testid', 'routine-back-to-latest')[0];
    assert.ok(backBtn, 'Expected Back to Latest button while inspecting historical run');
    await act(async () => {
      triggerReactEvent(backBtn, 'onClick');
      await flushMicrotasks();
    });
    assert.ok(collectText(harness.rootContainer).includes('今日报告标题'));

    const runBtn = findByAttr(harness.rootContainer, 'data-testid', 'routine-run-rtn-1')[0];
    assert.ok(runBtn, 'Expected Run Now button');
    await act(async () => {
      triggerReactEvent(runBtn, 'onClick');
      await new Promise((resolve) => setTimeout(resolve, 60));
      await flushMicrotasks(6);
    });
    assert.ok(collectText(harness.rootContainer).includes('实时快照报告'));

    const newBtn = findByAttr(harness.rootContainer, 'data-testid', 'agent-routines-new-btn')[0];
    assert.ok(newBtn, 'Expected New Routine button');
    await act(async () => {
      triggerReactEvent(newBtn, 'onClick');
      await flushMicrotasks();
    });
    const composer = findByAttr(harness.rootContainer, 'data-testid', 'routine-composer')[0];
    assert.ok(composer, 'Expected RoutineComposer to open');
    const inputs = walkElements(composer, (el) => el.tagName === 'INPUT');
    assert.ok(inputs.length >= 2, 'Expected name and sentence inputs in RoutineComposer');
    await act(async () => {
      triggerReactEvent(inputs[0]!, 'onChange', { target: { value: '每周复盘' } });
      triggerReactEvent(inputs[1]!, 'onChange', { target: { value: '每周五 16:00 汇总核心指标' } });
      await flushMicrotasks();
    });
    await act(async () => {
      triggerReactEvent(composer, 'onSubmit');
      await flushMicrotasks();
    });
    assert.ok(savedNames.includes('每周复盘'), 'Expected created routine to invoke onSave');
  });

  test('4. aiEnabled=false emits zero LLM model names or agent copy across populated rows, details, and empty states', async () => {
    const harness = installDomHarness();
    let root: Root | null = null;
    cleanups.push(async () => {
      await act(async () => {
        root?.unmount();
        await flushMicrotasks();
      });
      harness.cleanup();
    });

    const { MotionConfig } = await import('motion/react');
    const { AgentRoutines } = await import('../src/arc/blocks/agent-routines/index.ts');

    await act(async () => {
      root = createRoot(harness.rootContainer as unknown as Element);
      root.render(
        React.createElement(
          MotionConfig,
          { reducedMotion: 'always' },
          React.createElement(AgentRoutines, {
            locale: 'en',
            aiEnabled: false,
            defaultOpenId: 'rtn-noai-1',
            routines: [
              {
                id: 'rtn-noai-1',
                name: 'Daily Digest',
                instruction: 'Summarize daily operational metrics',
                schedule: { frequency: 'daily', time: '09:00' },
                sources: ['workspace'],
                destination: 'workspace',
                model: 'gemini-3-8-flash',
                enabled: true,
                history: [
                  {
                    id: 'run-noai-1',
                    status: 'success',
                    at: '2026-12-20T09:00:00Z',
                    durationMs: 1200,
                    summary: 'Structured metrics captured.',
                    model: 'gemini-3-8-flash',
                  },
                ],
              },
            ],
          }),
        ),
      );
      await flushMicrotasks();
    });

    const populatedText = collectText(harness.rootContainer);
    assert.ok(populatedText.includes('Daily Digest'));
    assert.doesNotMatch(
      populatedText,
      /Gemini 3\.8 Flash|Claude|GPT-6|Auto \(Server Default\)|analytical agent|Agents that run/i,
      'Populated AgentRoutines with aiEnabled=false must not emit model names even in .srOnly text',
    );

    await act(async () => {
      root?.render(
        React.createElement(
          MotionConfig,
          { reducedMotion: 'always' },
          React.createElement(AgentRoutines, {
            locale: 'en',
            aiEnabled: false,
            routines: [],
          }),
        ),
      );
      await flushMicrotasks();
    });

    const emptyEnText = collectText(harness.rootContainer);
    assert.doesNotMatch(
      emptyEnText,
      /Agents that run|analytical agent/i,
      'Empty English AgentRoutines with aiEnabled=false must omit agent copy',
    );
  });
});
