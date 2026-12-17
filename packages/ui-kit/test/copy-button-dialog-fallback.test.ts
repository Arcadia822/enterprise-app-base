import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CopyButton } from '../src/arc/copy-button/copy-button.tsx';
import {
  useCopyFeedback,
  writeClipboard,
} from '../src/arc/lib/use-copy-feedback.ts';

interface ExecCommandSnapshot {
  command: string;
  activeElement: FakeElement | null;
  activeTagName: string | null;
  activeParent: FakeElement | null;
  activeInsideDialog: boolean;
  readOnly: boolean | undefined;
  contentEditable: string | undefined;
  value: string | undefined;
  textContent: string;
  selectionStart: number | undefined;
  selectionEnd: number | undefined;
  styleCssText: string;
  selectionRanges: FakeRange[];
  opLog: string[];
}

class FakeRange {
  targetNode: FakeNode | null = null;

  selectNodeContents(node: FakeNode): void {
    this.targetNode = node;
    node._ownerDoc?.opLog.push(`range.selectNodeContents:${node.tagName ?? 'TEXT'}`);
  }

  cloneRange(): FakeRange {
    const clone = new FakeRange();
    clone.targetNode = this.targetNode;
    return clone;
  }
}

class FakeSelection {
  ranges: FakeRange[] = [];

  get rangeCount(): number {
    return this.ranges.length;
  }

  getRangeAt(index: number): FakeRange {
    return this.ranges[index]!;
  }

  removeAllRanges(): void {
    this.ranges = [];
  }

  addRange(range: FakeRange): void {
    this.ranges.push(range);
  }
}

class FakeNode {
  nodeType: number;
  tagName?: string;
  parentNode: FakeElement | null = null;
  children: FakeNode[] = [];
  data?: string;
  _textContent = '';
  _ownerDoc: FakeDocument | null = null;

  constructor(nodeType: number, ownerDoc: FakeDocument | null) {
    this.nodeType = nodeType;
    this._ownerDoc = ownerDoc;
  }

  get isConnected(): boolean {
    let cur: FakeNode | null = this;
    while (cur) {
      if (cur === this._ownerDoc?.documentElement) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  get childNodes(): FakeNode[] {
    return this.children;
  }

  get firstChild(): FakeNode | null {
    return this.children[0] ?? null;
  }

  get lastChild(): FakeNode | null {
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

  get ownerDocument(): FakeDocument | null {
    return this._ownerDoc;
  }

  get textContent(): string {
    if (this.nodeType === 3) return this.data ?? this._textContent;
    if (this.children.length === 0) return this._textContent;
    return this.children.map((c) => c.textContent).join('');
  }

  set textContent(val: string) {
    this._textContent = String(val ?? '');
    if (this.nodeType === 3) {
      this.data = this._textContent;
    } else {
      for (const child of this.children) {
        child.parentNode = null;
      }
      this.children = [];
    }
  }

  get nodeValue(): string | null {
    return this.nodeType === 3 ? (this.data ?? '') : null;
  }

  set nodeValue(val: string | null) {
    if (this.nodeType === 3) {
      this.data = val ?? '';
      this._textContent = this.data;
    }
  }

  remove(): void {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
    this._ownerDoc?.opLog.push(`remove:${this.tagName ?? 'TEXT'}`);
  }
}

class FakeElement extends FakeNode {
  override tagName: string;
  attributes = new Map<string, string>();
  style: {
    cssText: string;
    setProperty: (k: string, v: string) => void;
    removeProperty: (k: string) => void;
    [key: string]: unknown;
  };
  listeners = new Map<string, Set<(event: unknown) => void>>();
  value = '';
  readOnly: boolean | undefined = undefined;
  contentEditable = 'inherit';
  tabIndex = 0;
  selectionStart = 0;
  selectionEnd = 0;
  disabled = false;
  focusCalls: Array<{ preventScroll?: boolean } | undefined> = [];

  constructor(tagName: string, ownerDoc: FakeDocument) {
    super(1, ownerDoc);
    this.tagName = tagName.toUpperCase();
    this.style = {
      cssText: '',
      setProperty(k: string, v: string) {
        this[k] = v;
      },
      removeProperty(k: string) {
        delete this[k];
      },
    };
  }

  get className(): string {
    return this.attributes.get('class') ?? '';
  }

  set className(val: string) {
    this.attributes.set('class', String(val ?? ''));
  }

  get nodeName(): string {
    return this.tagName;
  }

  get localName(): string {
    return this.tagName.toLowerCase();
  }

  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) child.remove();
    child.parentNode = this;
    this.children.push(child);
    this._ownerDoc?.opLog.push(`appendChild:${this.tagName}->${child.tagName ?? 'TEXT'}`);
    return child;
  }

  insertBefore<T extends FakeNode>(child: T, before: FakeNode | null): T {
    if (child.parentNode) child.remove();
    child.parentNode = this;
    if (!before) {
      this.children.push(child);
    } else {
      const idx = this.children.indexOf(before);
      if (idx >= 0) this.children.splice(idx, 0, child);
      else this.children.push(child);
    }
    return child;
  }

  removeChild<T extends FakeNode>(child: T): T {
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

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  matchesSelectorPart(part: string): boolean {
    const attrMatches = [...part.matchAll(/\[([^=\]]+)(?:="([^"]*)")?\]/g)];
    if (attrMatches.length === 0) return false;
    for (const [, name, expected] of attrMatches) {
      if (!name) return false;
      if (expected === undefined) {
        if (!this.hasAttribute(name)) return false;
      } else if (this.getAttribute(name) !== expected) {
        return false;
      }
    }
    return true;
  }

  matches(selector: string): boolean {
    return selector
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .some((part) => this.matchesSelectorPart(part));
  }

  closest(selector: string): FakeElement | null {
    let cur: FakeElement | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  focus(options?: { preventScroll?: boolean }): void {
    this.focusCalls.push(options);
    this._ownerDoc?.opLog.push(`focus:${this.tagName}`);
    if (this._ownerDoc) {
      this._ownerDoc.setActiveElement(this);
    }
  }

  select(): void {
    this.selectionStart = 0;
    this.selectionEnd = this.value.length;
    this._ownerDoc?.opLog.push(`select:${this.tagName}`);
  }

  setSelectionRange(start: number, end: number): void {
    this.selectionStart = start;
    this.selectionEnd = end;
    this._ownerDoc?.opLog.push(`setSelectionRange:${start}:${end}`);
  }
}

class FakeIFrameElement extends FakeElement {}

class FakeDocument {
  nodeType = 9;
  defaultView: unknown = null;
  documentElement: FakeElement;
  body: FakeElement;
  activeElement: FakeElement | null;
  selection = new FakeSelection();
  opLog: string[] = [];
  execSnapshots: ExecCommandSnapshot[] = [];
  execHandler: (snapshot: ExecCommandSnapshot) => boolean;
  /** Simulates Radix Dialog FocusScope: if an element outside an active trapped dialog receives focus, steals focus back to the dialog. */
  focusTrapDialog: FakeElement | null = null;

  constructor(execHandler: (snapshot: ExecCommandSnapshot) => boolean = () => true) {
    this.execHandler = execHandler;
    this.documentElement = new FakeElement('html', this);
    this.body = new FakeElement('body', this);
    this.documentElement.appendChild(this.body);
    this.activeElement = this.body;
    this.opLog = [];
  }

  setActiveElement(target: FakeElement): void {
    if (
      this.focusTrapDialog &&
      this.focusTrapDialog.isConnected &&
      !this.focusTrapDialog.contains(target)
    ) {
      // Simulate Radix FocusScope focusin interception stealing focus back into the modal dialog.
      this.activeElement = this.focusTrapDialog;
      this.opLog.push('focusScope:stoleFocusBackToDialog');
      return;
    }
    this.activeElement = target;
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  createElementNS(_ns: string, tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  createTextNode(text: string): FakeNode {
    const node = new FakeNode(3, this);
    node.data = String(text ?? '');
    node._textContent = node.data;
    return node;
  }

  createComment(text: string): FakeNode {
    const node = new FakeNode(8, this);
    node.data = String(text ?? '');
    return node;
  }

  createRange(): FakeRange {
    return new FakeRange();
  }

  getSelection(): FakeSelection {
    return this.selection;
  }

  contains(node: FakeNode | null): boolean {
    return this.documentElement.contains(node);
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const visit = (node: FakeNode) => {
      if (node instanceof FakeElement) {
        if (node.matches(selector)) out.push(node);
        for (const child of node.children) visit(child);
      }
    };
    visit(this.documentElement);
    return out;
  }

  execCommand(command: string): boolean {
    this.opLog.push(`execCommand:${command}`);
    const active = this.activeElement;
    const dialogAncestor = active?.closest('[role="dialog"], [role="alertdialog"]') ?? null;
    const snapshot: ExecCommandSnapshot = {
      command,
      activeElement: active,
      activeTagName: active?.tagName ?? null,
      activeParent: active?.parentNode ?? null,
      activeInsideDialog: Boolean(dialogAncestor),
      readOnly: active?.readOnly,
      contentEditable: active?.contentEditable,
      value: active?.value,
      textContent: active?.textContent ?? '',
      selectionStart: active?.selectionStart,
      selectionEnd: active?.selectionEnd,
      styleCssText: active?.style.cssText ?? '',
      selectionRanges: [...this.selection.ranges],
      opLog: [...this.opLog],
    };
    this.execSnapshots.push(snapshot);
    return this.execHandler(snapshot);
  }

  addEventListener(): void {}
  removeEventListener(): void {}
}

function findByAttr(root: FakeNode, attr: string, value?: string): FakeElement[] {
  const results: FakeElement[] = [];
  const visit = (node: FakeNode) => {
    if (node instanceof FakeElement) {
      const matched =
        value === undefined ? node.hasAttribute(attr) : node.getAttribute(attr) === value;
      if (matched) results.push(node);
      for (const child of node.children) visit(child);
    }
  };
  visit(root);
  return results;
}

function triggerReactClick(el: FakeElement): void {
  const key = Object.keys(el).find((prop) => prop.startsWith('__reactProps$'));
  assert.ok(key, 'Expected React props key on button element');
  const props = (el as unknown as Record<string, Record<string, unknown>>)[key]!;
  const onClick = props.onClick;
  assert.equal(typeof onClick, 'function', 'Expected onClick handler on button');
  (onClick as (event: unknown) => void)({
    preventDefault() {},
    stopPropagation() {},
    target: el,
    currentTarget: el,
  });
}

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

interface HarnessOptions {
  isSecureContext?: boolean;
  clipboard?: { writeText: (text: string) => Promise<void> } | undefined;
  execHandler?: (snapshot: ExecCommandSnapshot) => boolean;
}

function installTestDom(options: HarnessOptions = {}) {
  const g = globalThis as Record<string, unknown>;
  const prevDescriptorNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const prevGlobals = {
    window: g.window,
    document: g.document,
    HTMLElement: g.HTMLElement,
    HTMLIFrameElement: g.HTMLIFrameElement,
    HTMLButtonElement: g.HTMLButtonElement,
    HTMLTextAreaElement: g.HTMLTextAreaElement,
    SVGElement: g.SVGElement,
    Element: g.Element,
    Node: g.Node,
    matchMedia: g.matchMedia,
    requestAnimationFrame: g.requestAnimationFrame,
    cancelAnimationFrame: g.cancelAnimationFrame,
    getComputedStyle: g.getComputedStyle,
    IS_REACT_ACT_ENVIRONMENT: g.IS_REACT_ACT_ENVIRONMENT,
  };

  const doc = new FakeDocument(options.execHandler);
  const fakeWindow = {
    document: doc,
    isSecureContext: options.isSecureContext ?? false,
    scrollY: 0,
    matchMedia: () => ({
      matches: true,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }),
    addEventListener() {},
    removeEventListener() {},
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    HTMLElement: FakeElement,
    HTMLIFrameElement: FakeIFrameElement,
    Element: FakeElement,
    Node: FakeNode,
    SVGElement: FakeElement,
  };
  doc.defaultView = fakeWindow;

  g.window = fakeWindow;
  g.document = doc;
  g.HTMLElement = FakeElement;
  g.HTMLIFrameElement = FakeIFrameElement;
  g.HTMLButtonElement = FakeElement;
  g.HTMLTextAreaElement = FakeElement;
  g.SVGElement = FakeElement;
  g.Element = FakeElement;
  g.Node = FakeNode;
  g.matchMedia = fakeWindow.matchMedia;
  g.requestAnimationFrame = (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 0);
  g.cancelAnimationFrame = (id: ReturnType<typeof setTimeout>) => clearTimeout(id);
  g.getComputedStyle = fakeWindow.getComputedStyle;
  g.IS_REACT_ACT_ENVIRONMENT = true;

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    writable: true,
    value: {
      clipboard: options.clipboard,
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    },
  });

  return {
    doc,
    cleanup() {
      for (const [key, value] of Object.entries(prevGlobals)) {
        if (value === undefined) delete g[key];
        else g[key] = value;
      }
      if (prevDescriptorNavigator) {
        Object.defineProperty(globalThis, 'navigator', prevDescriptorNavigator);
      } else {
        delete g.navigator;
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
      await flushMicrotasks(2);
    });
    activeRoot = null;
  }
  activeCleanup?.();
  activeCleanup = null;
});

describe('CBI-101: CopyButton & writeClipboard non-HTTPS Radix Dialog FocusScope fallback', () => {
  test('mounts <textarea> inside [role="dialog"] (NOT document.body), preserves focus/selection order, transitions to copied, cleans up & restores focus', async () => {
    const harness = installTestDom({
      isSecureContext: false,
      clipboard: undefined,
      execHandler: (snap) => snap.activeTagName === 'TEXTAREA' && snap.activeInsideDialog,
    });
    activeCleanup = harness.cleanup;

    const dialog = harness.doc.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('data-state', 'open');
    const mountHost = harness.doc.createElement('div');
    dialog.appendChild(mountHost);
    harness.doc.body.appendChild(dialog);
    // Enable Radix FocusScope simulation: focusing anything outside dialog steals focus back to dialog.
    harness.doc.focusTrapDialog = dialog;

    // Seed an existing selection range to verify restoration.
    const existingText = harness.doc.createElement('p');
    existingText.textContent = 'existing selection';
    dialog.appendChild(existingText);
    const initialRange = harness.doc.createRange();
    initialRange.selectNodeContents(existingText);
    harness.doc.selection.addRange(initialRange);

    const refHolder: { current: HTMLButtonElement | null } = { current: null };
    let copiedEvents = 0;

    activeRoot = createRoot(mountHost as unknown as Element);
    await act(async () => {
      activeRoot!.render(
        React.createElement(CopyButton, {
          ref: refHolder,
          value: 'http://10.1.23.78:3000/mcp',
          label: 'Copy',
          copiedLabel: 'Copied',
          'data-testid': 'dialog-copy-btn',
          onCopied: () => {
            copiedEvents += 1;
          },
        }),
      );
      await flushMicrotasks();
    });

    const btn = findByAttr(dialog, 'data-testid', 'dialog-copy-btn')[0]!;
    assert.ok(btn, 'CopyButton must render inside dialog');
    assert.equal(refHolder.current as unknown, btn, 'CopyButton must forward ref cleanly');

    // Focus button inside dialog before clicking (Chrome/desktop path).
    btn.focus();
    harness.doc.opLog = [];

    await act(async () => {
      triggerReactClick(btn);
      await flushMicrotasks();
    });

    assert.equal(harness.doc.execSnapshots.length, 1, 'Primary textarea execCommand should succeed on first try');
    const snap = harness.doc.execSnapshots[0]!;
    assert.equal(snap.command, 'copy');
    assert.equal(snap.activeTagName, 'TEXTAREA');
    assert.equal(snap.activeParent, dialog, '<textarea> must be mounted inside [role="dialog"], not document.body');
    assert.equal(snap.activeInsideDialog, true);
    assert.equal(snap.readOnly, false, '<textarea> must keep readOnly === false during execCommand');
    assert.notEqual(snap.contentEditable, 'false', '<textarea> must never set contentEditable="false"');
    assert.equal(snap.value, 'http://10.1.23.78:3000/mcp');
    assert.equal(snap.selectionStart, 0);
    assert.equal(snap.selectionEnd, 'http://10.1.23.78:3000/mcp'.length);
    assert.match(snap.styleCssText, /position:fixed/);
    assert.match(snap.styleCssText, /opacity:0/);
    assert.match(snap.styleCssText, /font-size:16px/);
    assert.doesNotMatch(snap.styleCssText, /display:\s*none|visibility:\s*hidden/i);

    // Verify strict operation order before execCommand: appendChild -> focus -> select -> setSelectionRange -> execCommand
    // and NO range.selectNodeContents(TEXTAREA).
    assert.ok(
      !snap.opLog.includes('range.selectNodeContents:TEXTAREA'),
      'Must NOT call range.selectNodeContents(textarea) before execCommand',
    );
    const focusIdx = snap.opLog.indexOf('focus:TEXTAREA');
    const selectIdx = snap.opLog.indexOf('select:TEXTAREA');
    const rangeIdx = snap.opLog.indexOf(`setSelectionRange:0:${'http://10.1.23.78:3000/mcp'.length}`);
    const execIdx = snap.opLog.indexOf('execCommand:copy');
    assert.ok(focusIdx >= 0 && selectIdx > focusIdx && rangeIdx > selectIdx && execIdx > rangeIdx, `Unexpected op order: ${snap.opLog.join(' -> ')}`);

    // Button state updated, temporary nodes cleaned up, focus and selection restored.
    assert.equal(btn.getAttribute('data-copy-state'), 'copied');
    assert.equal(copiedEvents, 1);
    assert.equal(
      dialog.children.some((c) => c.tagName === 'TEXTAREA' || c.tagName === 'SPAN'),
      false,
      'Temporary nodes must be removed from dialog after copy',
    );
    assert.equal(
      harness.doc.body.children.some((c) => c.tagName === 'TEXTAREA' || c.tagName === 'SPAN'),
      false,
      'No temporary nodes may remain on document.body',
    );
    assert.equal(harness.doc.activeElement, btn, 'Previous activeElement focus must be restored');
    assert.equal(harness.doc.selection.rangeCount, 1, 'Previous selection range must be restored');
    assert.equal(harness.doc.selection.getRangeAt(0).targetNode, existingText);
  });

  test('Safari / Feishu WebView case (activeElement === document.body): resolves top-most open [role="dialog"] without explicit container', async () => {
    const harness = installTestDom({
      isSecureContext: false,
      clipboard: undefined,
      execHandler: (snap) => snap.activeTagName === 'TEXTAREA' && snap.activeInsideDialog,
    });
    activeCleanup = harness.cleanup;

    const firstDialog = harness.doc.createElement('div');
    firstDialog.setAttribute('role', 'dialog');
    firstDialog.setAttribute('data-state', 'open');
    harness.doc.body.appendChild(firstDialog);

    const topOpenDialog = harness.doc.createElement('div');
    topOpenDialog.setAttribute('role', 'dialog');
    topOpenDialog.setAttribute('data-state', 'open');
    harness.doc.body.appendChild(topOpenDialog);

    // Closed force-mounted dialog later in DOM should NOT be picked over open dialog.
    const closedDialog = harness.doc.createElement('div');
    closedDialog.setAttribute('role', 'dialog');
    closedDialog.setAttribute('data-state', 'closed');
    harness.doc.body.appendChild(closedDialog);

    harness.doc.focusTrapDialog = topOpenDialog;
    // Simulate Safari / Feishu WebView where clicking a button leaves document.activeElement as document.body.
    harness.doc.activeElement = harness.doc.body;

    await writeClipboard('feishu-webview-payload');

    assert.equal(harness.doc.execSnapshots.length, 1);
    const snap = harness.doc.execSnapshots[0]!;
    assert.equal(snap.activeTagName, 'TEXTAREA');
    assert.equal(
      snap.activeParent,
      topOpenDialog,
      'Must mount inside top-most open [role="dialog"], not document.body or closed dialog',
    );
    assert.equal(snap.value, 'feishu-webview-payload');
    assert.equal(topOpenDialog.children.length, 0, 'Temporary textarea must be cleaned up');
  });

  test('mountTarget resolution covers active popper scope, disconnected container fallback, and document.body fallback', async () => {
    const harness = installTestDom({
      isSecureContext: false,
      clipboard: undefined,
      execHandler: () => true,
    });
    activeCleanup = harness.cleanup;

    // 1. Disconnected container param should be ignored in favor of active element popper wrapper.
    const popper = harness.doc.createElement('div');
    popper.setAttribute('data-radix-popper-content-wrapper', '');
    const innerBtn = harness.doc.createElement('button');
    popper.appendChild(innerBtn);
    harness.doc.body.appendChild(popper);
    innerBtn.focus();

    const detachedContainer = harness.doc.createElement('div');
    await writeClipboard('popper-text', detachedContainer as unknown as HTMLElement);
    assert.equal(harness.doc.execSnapshots.at(-1)?.activeParent, popper);

    // 2. When no dialog or popper exists, falls back to document.body.
    popper.remove();
    harness.doc.activeElement = harness.doc.body;
    await writeClipboard('body-text');
    assert.equal(harness.doc.execSnapshots.at(-1)?.activeParent, harness.doc.body);
  });

  test('secondary contentEditable <span> fallback runs inside the SAME mountTarget when textarea execCommand returns false', async () => {
    const harness = installTestDom({
      isSecureContext: false,
      clipboard: undefined,
      execHandler: (snap) => snap.activeTagName === 'SPAN' && snap.activeInsideDialog,
    });
    activeCleanup = harness.cleanup;

    const dialog = harness.doc.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('data-state', 'open');
    const mountHost = harness.doc.createElement('div');
    dialog.appendChild(mountHost);
    harness.doc.body.appendChild(dialog);
    harness.doc.focusTrapDialog = dialog;

    activeRoot = createRoot(mountHost as unknown as Element);
    await act(async () => {
      activeRoot!.render(
        React.createElement(CopyButton, {
          value: 'line1\nline2',
          'data-testid': 'span-fallback-btn',
        }),
      );
      await flushMicrotasks();
    });

    const btn = findByAttr(dialog, 'data-testid', 'span-fallback-btn')[0]!;
    btn.focus();
    harness.doc.opLog = [];

    await act(async () => {
      triggerReactClick(btn);
      await flushMicrotasks();
    });

    assert.equal(harness.doc.execSnapshots.length, 2, 'Expected textarea attempt followed by span secondary fallback');
    const [firstAttempt, secondAttempt] = harness.doc.execSnapshots;
    assert.equal(firstAttempt!.activeTagName, 'TEXTAREA');
    assert.equal(firstAttempt!.activeParent, dialog);

    assert.equal(secondAttempt!.activeTagName, 'SPAN');
    assert.equal(secondAttempt!.activeParent, dialog, 'Secondary <span> must mount inside the SAME mountTarget');
    assert.equal(secondAttempt!.contentEditable, 'true');
    assert.equal(secondAttempt!.textContent, 'line1\nline2');
    assert.equal(secondAttempt!.selectionRanges.length, 1);
    assert.equal(secondAttempt!.selectionRanges[0]!.targetNode, secondAttempt!.activeElement);
    assert.match(secondAttempt!.styleCssText, /position:fixed/);
    assert.match(secondAttempt!.styleCssText, /opacity:0/);

    // Verify textarea was removed before span was appended.
    const removeTextareaIdx = harness.doc.opLog.indexOf('remove:TEXTAREA');
    const appendSpanIdx = harness.doc.opLog.indexOf('appendChild:DIV->SPAN');
    assert.ok(removeTextareaIdx >= 0 && appendSpanIdx > removeTextareaIdx);

    assert.equal(btn.getAttribute('data-copy-state'), 'copied');
    assert.equal(
      dialog.children.some((c) => c.tagName === 'TEXTAREA' || c.tagName === 'SPAN'),
      false,
      'Temporary span must be cleaned up after secondary fallback',
    );
    assert.equal(harness.doc.activeElement, btn, 'Focus must be restored after secondary fallback');
  });

  test('transitions CopyButton to error state and cleans up when both fallbacks return false', async () => {
    const harness = installTestDom({
      isSecureContext: false,
      clipboard: undefined,
      execHandler: () => false,
    });
    activeCleanup = harness.cleanup;

    const dialog = harness.doc.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('data-state', 'open');
    const mountHost = harness.doc.createElement('div');
    dialog.appendChild(mountHost);
    harness.doc.body.appendChild(dialog);

    activeRoot = createRoot(mountHost as unknown as Element);
    await act(async () => {
      activeRoot!.render(
        React.createElement(CopyButton, {
          value: 'fail-me',
          'data-testid': 'fail-btn',
        }),
      );
      await flushMicrotasks();
    });

    const btn = findByAttr(dialog, 'data-testid', 'fail-btn')[0]!;
    btn.focus();

    await act(async () => {
      triggerReactClick(btn);
      await flushMicrotasks();
    });

    assert.equal(harness.doc.execSnapshots.length, 2);
    assert.equal(btn.getAttribute('data-copy-state'), 'error');
    assert.equal(
      dialog.children.some((c) => c.tagName === 'TEXTAREA' || c.tagName === 'SPAN'),
      false,
    );
    assert.equal(harness.doc.activeElement, btn);
  });

  test('secure-context navigator.clipboard.writeText remains primary and falls back cleanly if rejected', async () => {
    const writes: string[] = [];
    const harness = installTestDom({
      isSecureContext: true,
      clipboard: {
        writeText: async (text: string) => {
          writes.push(text);
        },
      },
      execHandler: () => true,
    });
    activeCleanup = harness.cleanup;

    await writeClipboard('secure-payload');
    assert.deepEqual(writes, ['secure-payload']);
    assert.equal(harness.doc.execSnapshots.length, 0, 'Must not invoke execCommand when Clipboard API succeeds');

    // Now test rejection fallback inside an open dialog.
    harness.cleanup();
    const fallbackHarness = installTestDom({
      isSecureContext: true,
      clipboard: {
        writeText: async () => {
          throw new Error('NotAllowedError');
        },
      },
      execHandler: (snap) => snap.activeTagName === 'TEXTAREA' && snap.activeInsideDialog,
    });
    activeCleanup = fallbackHarness.cleanup;

    const dialog = fallbackHarness.doc.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('data-state', 'open');
    fallbackHarness.doc.body.appendChild(dialog);
    fallbackHarness.doc.focusTrapDialog = dialog;

    await writeClipboard('rejected-clipboard-fallback');
    assert.equal(fallbackHarness.doc.execSnapshots.length, 1);
    assert.equal(fallbackHarness.doc.execSnapshots[0]!.activeParent, dialog);
  });

  test('useCopyFeedback().copy supports backward-compatible 1-arg, 2-arg, and 3-arg calls', async () => {
    const harness = installTestDom({
      isSecureContext: false,
      clipboard: undefined,
      execHandler: () => true,
    });
    activeCleanup = harness.cleanup;

    const explicitContainer = harness.doc.createElement('div');
    explicitContainer.setAttribute('role', 'alertdialog');
    harness.doc.body.appendChild(explicitContainer);

    let api: ReturnType<typeof useCopyFeedback> | null = null;
    function Probe() {
      api = useCopyFeedback(5000);
      return React.createElement('div', { 'data-state': api.state, 'data-key': api.activeKey ?? '' });
    }

    const host = harness.doc.createElement('div');
    harness.doc.body.appendChild(host);
    activeRoot = createRoot(host as unknown as Element);
    await act(async () => {
      activeRoot!.render(React.createElement(Probe));
      await flushMicrotasks();
    });

    await act(async () => {
      assert.equal(await api!.copy('one-arg'), true);
      assert.equal(await api!.copy('two-arg', 'custom-key'), true);
      assert.equal(
        await api!.copy('three-arg', undefined, explicitContainer as unknown as HTMLElement),
        true,
      );
      await flushMicrotasks();
    });

    assert.equal(api!.state, 'copied');
    assert.equal(api!.activeKey, 'default');
    assert.equal(harness.doc.execSnapshots.at(-1)?.activeParent, explicitContainer);
  });
});
