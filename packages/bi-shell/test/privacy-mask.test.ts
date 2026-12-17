import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  AuthLogoutResponse,
  AuthProvidersResponse,
  AuthRefreshResponse,
  AuthSessionResponse,
  BiDomainPlugin,
  BiShellRuntimeContext,
} from '@local-bi/contracts';
import {
  BiShellApp,
  PII_SENTINEL,
  formatDisplayAmount,
  formatPlainAmount,
  maskDisplayValue,
  maskSensitiveEmail,
  maskSensitiveName,
  maskSensitiveText,
  obfuscateDigits,
  obfuscateMoney,
  obfuscateNumber,
} from '../src/index.ts';
import {
  getPrivacySessionSalt,
  hashSeed,
  resetPrivacySessionSalt,
  setPrivacySessionSalt,
} from '@local-bi/ui-kit/privacy';

class SeededRng {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  next(): number {
    this.state = (Math.imul(this.state, 1664525) + 1013904223) >>> 0;
    return this.state / 0x100000000;
  }

  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }

  pick<T>(items: readonly T[]): T {
    return items[this.int(0, items.length - 1)]!;
  }
}

class MemoryStorage implements Storage {
  private readonly store = new Map<string, string>();

  constructor(initial: Record<string, string> = {}) {
    for (const [k, v] of Object.entries(initial)) {
      this.store.set(k, v);
    }
  }

  get length(): number {
    return this.store.size;
  }

  clear(): void {
    this.store.clear();
  }

  getItem(key: string): string | null {
    return this.store.get(key) ?? null;
  }

  key(index: number): string | null {
    return Array.from(this.store.keys())[index] ?? null;
  }

  removeItem(key: string): void {
    this.store.delete(key);
  }

  setItem(key: string, value: string): void {
    this.store.set(key, value);
  }
}

const GENERIC_PLUGIN: BiDomainPlugin = {
  domainId: 'sample-bi',
  storagePrefix: 'sample_bi',
  brand: { name: 'Sample BI', shortName: 'SBI', defaultLocale: 'en' },
  navigation: {
    defaultRoute: 'overview',
    items: [{ id: 'overview', menuCode: 'overview', label: { zh: '总览', en: 'Overview' }, order: 1 }],
  },
  search: { fieldAliases: {} },
  i18n: { formatEnumLabel: (_group, code) => code },
  sampleSummary: [],
  getPageTitle: () => 'Sample BI',
};

function installMinimalDom(initialLocal: Record<string, string> = {}) {
  const g = globalThis as Record<string, unknown>;
  const saved = new Map<string, unknown>();
  const setGlobal = (key: string, val: unknown) => {
    if (!saved.has(key)) {
      saved.set(key, key in g ? g[key] : undefined);
    }
    g[key] = val;
  };

  const localStorage = new MemoryStorage(initialLocal);
  const sessionStorage = new MemoryStorage();

  const documentObj = {
    nodeType: 9,
    defaultView: null as unknown,
    activeElement: null as unknown,
    visibilityState: 'visible',
    documentElement: null as unknown,
    head: null as unknown,
    body: null as unknown,
    createElement: (tag: string) => makeEl(tag),
    createTextNode: (text: string) => ({
      nodeType: 3,
      defaultView: null,
      ownerDocument: documentObj,
      textContent: text,
      data: text,
      parentNode: null,
    }),
    createComment: (text: string) => ({
      nodeType: 8,
      defaultView: null,
      ownerDocument: documentObj,
      textContent: text,
      data: text,
      parentNode: null,
    }),
    addEventListener() {},
    removeEventListener() {},
  };

  function makeEl(tag: string): Record<string, unknown> {
    const el: Record<string, unknown> = {
      nodeType: 1,
      defaultView: null,
      ownerDocument: documentObj,
      tagName: tag.toUpperCase(),
      children: [] as unknown[],
      parentNode: null,
      style: {},
      attributes: new Map<string, string>(),
      appendChild(child: Record<string, unknown>) {
        child.parentNode = el;
        (el.children as unknown[]).push(child);
        return child;
      },
      insertBefore(child: Record<string, unknown>) {
        child.parentNode = el;
        (el.children as unknown[]).push(child);
        return child;
      },
      removeChild(child: Record<string, unknown>) {
        const children = el.children as Record<string, unknown>[];
        const idx = children.indexOf(child);
        if (idx >= 0) children.splice(idx, 1);
        child.parentNode = null;
        return child;
      },
      setAttribute(name: string, val: string) {
        (el.attributes as Map<string, string>).set(name, String(val));
      },
      getAttribute(name: string) {
        return (el.attributes as Map<string, string>).get(name) ?? null;
      },
      removeAttribute(name: string) {
        (el.attributes as Map<string, string>).delete(name);
      },
      addEventListener() {},
      removeEventListener() {},
    };
    return el;
  }

  documentObj.documentElement = makeEl('html');
  documentObj.head = makeEl('head');
  documentObj.body = makeEl('body');
  const rootContainer = makeEl('div');

  const windowObj = {
    location: {
      href: 'http://127.0.0.1:5173/overview',
      origin: 'http://127.0.0.1:5173',
      pathname: '/overview',
      search: '',
      hash: '',
      assign() {},
    },
    HTMLIFrameElement: class HTMLIFrameElement {},
    localStorage,
    sessionStorage,
    document: documentObj,
    addEventListener() {},
    removeEventListener() {},
  };
  documentObj.defaultView = windowObj;

  setGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  setGlobal('window', windowObj);
  setGlobal('document', documentObj);
  setGlobal('localStorage', localStorage);
  setGlobal('sessionStorage', sessionStorage);

  return {
    localStorage,
    sessionStorage,
    rootContainer,
    cleanup: () => {
      for (const [key, prev] of saved.entries()) {
        if (prev === undefined) {
          delete g[key];
        } else {
          g[key] = prev;
        }
      }
    },
  };
}

let activeRoot: Root | null = null;
let activeDom: ReturnType<typeof installMinimalDom> | null = null;

afterEach(async () => {
  if (activeRoot) {
    await act(async () => {
      activeRoot?.unmount();
    });
    activeRoot = null;
  }
  activeDom?.cleanup();
  activeDom = null;
});

describe('bi-shell privacy primitives', () => {
  test('re-exports @local-bi/ui-kit privacy helpers and masks emails, amounts, and display kinds without mutating inputs', () => {
    assert.equal(PII_SENTINEL, '\u2060');
    assert.notEqual(obfuscateDigits('123456'), '123456');
    assert.notEqual(obfuscateNumber(9876.54, 2), 9876.54);
    assert.ok(obfuscateMoney('¥12,345.67').startsWith(PII_SENTINEL));

    assert.equal(maskSensitiveName('Alex Chen'), 'A***');
    assert.equal(maskSensitiveText('Contract-2026-009'), 'Co***09');
    assert.equal(formatPlainAmount(1234.5, 2), '1,234.50');

    assert.equal(maskSensitiveEmail('alex.chen@synthetic.local', false), 'alex.chen@synthetic.local');
    const maskedEmail = maskSensitiveEmail('alex.chen@synthetic.local', true);
    assert.equal(maskedEmail, 'a***@s***.local');
    assert.equal(maskedEmail.includes('alex.chen'), false);

    assert.equal(formatDisplayAmount(54321.89, false, 2), '54,321.89');
    const maskedAmt = formatDisplayAmount(54321.89, true, 2);
    assert.ok(maskedAmt.startsWith(PII_SENTINEL));
    assert.equal(maskedAmt.includes('54,321.89'), false);

    assert.equal(maskDisplayValue('Morgan Lee', false, 'name'), 'Morgan Lee');
    assert.equal(maskDisplayValue('Morgan Lee', true, 'name'), 'M***');
    assert.equal(maskDisplayValue('Secret Memo', false, 'text'), 'Secret Memo');
    assert.equal(maskDisplayValue('Secret Memo', true, 'text'), 'Se***mo');
    assert.equal(maskDisplayValue('a@b.io', true, 'email'), '*@*.io');
    assert.ok(maskDisplayValue('$9,999.00', true, 'money').startsWith(PII_SENTINEL));
  });

  test('Tier 1 property (>= 240 seeded inputs): round-trip restores byte-identical values and never mutates records', () => {
    const rng = new SeededRng(0x5eed1234);
    const firstNames = ['Alex', 'Morgan', 'Taylor', 'Jordan', 'Riley', 'Casey', '林晨', '陈明'];
    const lastNames = ['Chen', 'Lee', 'Wu', 'Park', 'Patel', 'Silva', '远', '安'];
    const domains = ['synthetic.local', 'example.org', 'tenant.io', 'bi.dev'];

    for (let i = 0; i < 240; i += 1) {
      const name = `${rng.pick(firstNames)} ${rng.pick(lastNames)} ${i}`;
      const localPart = `user.${i}.${rng.int(10, 999)}`;
      const email = `${localPart}@${rng.pick(domains)}`;
      const memo = `REF-${rng.int(10000, 99999)}-ITEM-${i}`;
      const amount = rng.int(100, 9_999_999) / 100;
      const record = Object.freeze({ name, email, memo, amount });
      const snapshot = { ...record };

      assert.equal(maskDisplayValue(record.name, false, 'name'), name);
      assert.equal(maskSensitiveEmail(record.email, false), email);
      assert.equal(maskDisplayValue(record.memo, false, 'text'), memo);
      assert.equal(formatDisplayAmount(record.amount, false, 2), formatPlainAmount(amount, 2));

      const maskedName = maskDisplayValue(record.name, true, 'name');
      const maskedEmail = maskSensitiveEmail(record.email, true);
      const maskedMemo = maskDisplayValue(record.memo, true, 'text');
      const maskedMoney = formatDisplayAmount(record.amount, true, 2);

      assert.notEqual(maskedName, name);
      assert.equal(maskedEmail.includes(localPart), false);
      assert.notEqual(maskedMemo, memo);
      assert.ok(maskedMoney.startsWith(PII_SENTINEL));
      assert.notEqual(maskedMoney.slice(1), formatPlainAmount(amount, 2));

      assert.equal(formatDisplayAmount(record.amount, true, 2), maskedMoney);
      assert.deepEqual(record, snapshot);
    }
  });

  test('salted FNV-1a privacy obfuscation rotates session salt and produces distinct per-salt outputs', () => {
    const initialSalt = getPrivacySessionSalt();
    assert.equal(Number.isInteger(initialSalt), true);
    assert.ok(initialSalt >= 0 && initialSalt <= 0xffff_ffff);

    try {
      setPrivacySessionSalt(0x11223344);
      assert.equal(getPrivacySessionSalt(), 0x11223344);
      const digitsA1 = obfuscateDigits('98765432');
      const digitsA2 = obfuscateDigits('98765432');
      const numA = obfuscateNumber(123456.78, 2);
      const moneyA = obfuscateMoney('¥123,456.78');
      const hashA = hashSeed('sample-input');
      assert.equal(digitsA1, digitsA2);

      setPrivacySessionSalt(0x99aabbcc);
      assert.equal(getPrivacySessionSalt(), 0x99aabbcc);
      const digitsB = obfuscateDigits('98765432');
      const numB = obfuscateNumber(123456.78, 2);
      const moneyB = obfuscateMoney('¥123,456.78');
      const hashB = hashSeed('sample-input');

      assert.notEqual(hashA, hashB);
      assert.notEqual(digitsA1, digitsB);
      assert.notEqual(numA, numB);
      assert.notEqual(moneyA, moneyB);

      const rotated = resetPrivacySessionSalt();
      assert.equal(Number.isInteger(rotated), true);
      assert.ok(rotated >= 0 && rotated <= 0xffff_ffff);
      assert.notEqual(rotated, 0x99aabbcc);
      assert.equal(getPrivacySessionSalt(), rotated);
    } finally {
      setPrivacySessionSalt(initialSalt);
    }
  });
});

describe('BiShellApp privacyMask persistence and purge preservation', () => {
  test('persists privacyMask in storage and preserves privacyMask + privacy-mask-v1 across purgeLocalAuthAndDataCaches', async () => {
    activeDom = installMinimalDom({
      'sample_bi:privacyMask': 'true',
      'sample_bi:privacy-mask-v1': 'true',
      'sample_bi:cached-rows': '{"secret":1}',
    });

    let capturedRuntime = null as BiShellRuntimeContext | null;
    const plugin: BiDomainPlugin = {
      ...GENERIC_PLUGIN,
      renderApp(runtime) {
        capturedRuntime = runtime;
        return React.createElement('div', { id: 'probe' }, String(runtime.privacyMask));
      },
    };

    const providersPayload: AuthProvidersResponse = {
      ok: true,
      activeProvider: 'mock',
      supportsMockLogin: true,
      guestEnabled: false,
      mockPersonas: [],
    };
    const sessionPayload: AuthSessionResponse = {
      ok: true,
      user: {
        userId: 'u_test',
        displayName: 'Alex Chen',
        departmentId: 'dept_demo',
        ancestorDeptIds: ['dept_demo'],
        roles: ['platform_user'],
        activeSecurityEpoch: 1,
        permVersion: 1,
        isSynthetic: true,
      },
      session: {
        sessionId: 'sess_1',
        providerId: 'mock',
        expiresAt: '2099-12-31T00:00:00.000Z',
        securityEpoch: 1,
        permHash: 'ph_1',
        isSynthetic: true,
      },
    };
    const refreshPayload: AuthRefreshResponse = {
      ok: true,
      accessToken: 'tok_1',
      tokenType: 'Bearer',
      expiresIn: 300,
      user: sessionPayload.user,
      securityEpoch: 1,
      permHash: 'ph_1',
    };
    const logoutPayload: AuthLogoutResponse = {
      ok: true,
      action: 'PURGE_LOCAL_CACHE',
    };

    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes('/api/auth/providers')) {
        return new Response(JSON.stringify(providersPayload), { status: 200 });
      }
      if (url.includes('/api/auth/session')) {
        return new Response(JSON.stringify(sessionPayload), { status: 200 });
      }
      if (url.includes('/api/auth/refresh')) {
        return new Response(JSON.stringify(refreshPayload), { status: 200 });
      }
      if (url.includes('/api/auth/heartbeat')) {
        return new Response(
          JSON.stringify({ ok: true, status: 'active', permHash: 'ph_1', securityEpoch: 1 }),
          { status: 200 },
        );
      }
      if (url.includes('/api/auth/logout')) {
        return new Response(JSON.stringify(logoutPayload), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 });
    };

    await act(async () => {
      activeRoot = createRoot(activeDom!.rootContainer as unknown as Element);
      activeRoot.render(
        React.createElement(BiShellApp, {
          plugin,
          auth: { enabled: true, fetchImpl },
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    assert.ok(capturedRuntime);
    assert.equal(capturedRuntime!.privacyMask, true);

    await act(async () => {
      capturedRuntime!.togglePrivacyMask?.();
      await Promise.resolve();
    });
    assert.equal(capturedRuntime!.privacyMask, false);
    assert.equal(activeDom.localStorage.getItem('sample_bi:privacyMask'), 'false');

    await act(async () => {
      capturedRuntime!.setPrivacyMask?.(true);
      await Promise.resolve();
    });
    assert.equal(capturedRuntime!.privacyMask, true);
    assert.equal(activeDom.localStorage.getItem('sample_bi:privacyMask'), 'true');

    await act(async () => {
      await capturedRuntime!.logout();
      await Promise.resolve();
    });

    assert.equal(activeDom.localStorage.getItem('sample_bi:cached-rows'), null);
    assert.equal(activeDom.localStorage.getItem('sample_bi:privacyMask'), 'true');
    assert.equal(activeDom.localStorage.getItem('sample_bi:privacy-mask-v1'), 'true');
  });

  test('falls back to legacy privacy-mask-v1 on cold boot when privacyMask is unset', async () => {
    activeDom = installMinimalDom({
      'sample_bi:privacy-mask-v1': 'true',
    });

    let capturedRuntime = null as BiShellRuntimeContext | null;
    const plugin: BiDomainPlugin = {
      ...GENERIC_PLUGIN,
      renderApp(runtime) {
        capturedRuntime = runtime;
        return React.createElement('div', { id: 'legacy-probe' }, String(runtime.privacyMask));
      },
    };

    await act(async () => {
      activeRoot = createRoot(activeDom!.rootContainer as unknown as Element);
      activeRoot.render(
        React.createElement(BiShellApp, {
          plugin,
          auth: { enabled: false },
        }),
      );
      await Promise.resolve();
    });

    assert.ok(capturedRuntime);
    assert.equal(capturedRuntime!.privacyMask, true);
  });
});
