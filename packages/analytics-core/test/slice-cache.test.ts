import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  AnalyticsEngineError,
  DEFAULT_INDEXEDDB_CACHE_NAME,
  DEFAULT_OPFS_CACHE_DIR,
  computeSha256Hex,
  computeSha256HexFallback,
  createTieredSliceCache,
  verifySliceSha256,
  type IDBDatabaseLike,
  type IDBFactoryLike,
  type IDBOpenRequestLike,
  type IDBRequestLike,
  type IDBTransactionLike,
  type OpfsDirectoryHandleLike,
  type OpfsFileHandleLike,
  type SliceCacheKey,
} from '../src/index.ts';

function createDomError(name: string, message: string): Error {
  const err = new Error(message);
  err.name = name;
  return err;
}

class InMemoryOpfsDirectory implements OpfsDirectoryHandleLike {
  readonly dirs = new Map<string, InMemoryOpfsDirectory>();
  readonly files = new Map<string, Uint8Array>();
  failWithError: Error | null = null;

  async getDirectoryHandle(
    name: string,
    options?: { create?: boolean },
  ): Promise<OpfsDirectoryHandleLike> {
    if (this.failWithError) {
      throw this.failWithError;
    }
    const existing = this.dirs.get(name);
    if (existing) {
      return existing;
    }
    if (!options?.create) {
      throw createDomError('NotFoundError', `Directory "${name}" not found`);
    }
    const created = new InMemoryOpfsDirectory();
    this.dirs.set(name, created);
    return created;
  }

  async getFileHandle(
    name: string,
    options?: { create?: boolean },
  ): Promise<OpfsFileHandleLike> {
    if (this.failWithError) {
      throw this.failWithError;
    }
    if (!this.files.has(name)) {
      if (!options?.create) {
        throw createDomError('NotFoundError', `File "${name}" not found`);
      }
      this.files.set(name, new Uint8Array(0));
    }

    const filesMap = this.files;
    return {
      async getFile() {
        const bytes = filesMap.get(name);
        if (!bytes) {
          throw createDomError('NotFoundError', `File "${name}" deleted`);
        }
        return {
          async arrayBuffer() {
            return bytes.slice().buffer;
          },
        };
      },
      async createWritable() {
        let pending: Uint8Array | null = null;
        return {
          async write(data: Uint8Array | ArrayBuffer) {
            pending = data instanceof Uint8Array ? data.slice() : new Uint8Array(data.slice(0));
          },
          async close() {
            if (pending !== null) {
              filesMap.set(name, pending);
            }
          },
        };
      },
    };
  }

  async removeEntry(name: string, options?: { recursive?: boolean }): Promise<void> {
    if (this.failWithError) {
      throw this.failWithError;
    }
    if (this.files.delete(name)) {
      return;
    }
    if (this.dirs.has(name)) {
      if (!options?.recursive) {
        throw createDomError('InvalidModificationError', 'Directory not empty');
      }
      this.dirs.delete(name);
      return;
    }
    throw createDomError('NotFoundError', `Entry "${name}" not found`);
  }
}

class InMemoryIdbFactory implements IDBFactoryLike {
  readonly databases = new Map<string, Map<string, Map<string, unknown>>>();
  readonly openConnections = new Map<string, Set<IDBDatabaseLike>>();
  deleteBlockedWithoutClose = false;
  failOpenError: Error | null = null;

  open(name: string): IDBOpenRequestLike<IDBDatabaseLike> {
    const req: IDBOpenRequestLike<IDBDatabaseLike> = {
      result: undefined as unknown as IDBDatabaseLike,
      error: null,
      onsuccess: null,
      onerror: null,
      onupgradeneeded: null,
      onblocked: null,
    };

    queueMicrotask(() => {
      if (this.failOpenError) {
        (req as { error: unknown }).error = this.failOpenError;
        req.onerror?.({});
        return;
      }

      let stores = this.databases.get(name);
      const needsUpgrade = !stores;
      if (!stores) {
        stores = new Map();
        this.databases.set(name, stores);
      }

      let closed = false;
      const factory = this;

      const db: IDBDatabaseLike = {
        objectStoreNames: {
          contains: (storeName: string) => stores!.has(storeName),
        },
        createObjectStore(storeName: string) {
          if (!stores!.has(storeName)) {
            stores!.set(storeName, new Map());
          }
          return {};
        },
        transaction(storeNames: string | string[]) {
          if (closed) {
            throw createDomError('InvalidStateError', 'IDBDatabase is closed');
          }
          const targetStoreName = Array.isArray(storeNames) ? storeNames[0]! : storeNames;
          const storeMap = stores!.get(targetStoreName);
          if (!storeMap) {
            throw createDomError('NotFoundError', `Store "${targetStoreName}" missing`);
          }
          const tx: IDBTransactionLike = {
            error: null,
            oncomplete: null,
            onerror: null,
            onabort: null,
            objectStore() {
              const makeReq = <T>(fn: () => T): IDBRequestLike<T> => {
                const opReq: IDBRequestLike<T> = {
                  result: undefined as unknown as T,
                  error: null,
                  onsuccess: null,
                  onerror: null,
                };
                queueMicrotask(() => {
                  try {
                    (opReq as { result: T }).result = fn();
                    opReq.onsuccess?.({});
                    queueMicrotask(() => tx.oncomplete?.({}));
                  } catch (err) {
                    (opReq as { error: unknown }).error = err;
                    (tx as { error: unknown }).error = err;
                    opReq.onerror?.({});
                    tx.onerror?.({});
                  }
                });
                return opReq;
              };

              return {
                get: (key: string) => makeReq(() => storeMap.get(key)),
                put: (value: unknown, key?: string) =>
                  makeReq(() => {
                    storeMap.set(key!, value);
                    return key;
                  }),
                delete: (key: string) =>
                  makeReq(() => {
                    storeMap.delete(key);
                    return undefined;
                  }),
                clear: () =>
                  makeReq(() => {
                    storeMap.clear();
                    return undefined;
                  }),
              };
            },
          };
          return tx;
        },
        close() {
          closed = true;
          factory.openConnections.get(name)?.delete(db);
        },
        onversionchange: null,
      };

      let connSet = this.openConnections.get(name);
      if (!connSet) {
        connSet = new Set();
        this.openConnections.set(name, connSet);
      }
      connSet.add(db);

      (req as { result: IDBDatabaseLike }).result = db;
      if (needsUpgrade) {
        req.onupgradeneeded?.({});
      }
      req.onsuccess?.({});
    });

    return req;
  }

  deleteDatabase(name: string): IDBOpenRequestLike<unknown> {
    const req: IDBOpenRequestLike<unknown> = {
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null,
      onupgradeneeded: null,
      onblocked: null,
    };

    queueMicrotask(() => {
      const active = this.openConnections.get(name);
      if (active && active.size > 0) {
        this.deleteBlockedWithoutClose = true;
        req.onblocked?.({});
        return;
      }
      this.databases.delete(name);
      req.onsuccess?.({});
    });

    return req;
  }
}

describe('integrity: SHA-256 verification and pure-TS fallback', () => {
  test('pure-TS SHA-256 fallback matches WebCrypto across boundary lengths and runs when crypto.subtle is absent', async () => {
    const lengths = [0, 1, 3, 55, 56, 63, 64, 65, 128, 1025];
    for (const len of lengths) {
      const payload = new Uint8Array(len);
      for (let i = 0; i < len; i += 1) {
        payload[i] = (i * 31 + 7) & 0xff;
      }
      const subtleHex = await computeSha256Hex(payload);
      const fallbackHex = computeSha256HexFallback(payload);
      assert.equal(fallbackHex, subtleHex, `Mismatch at length ${len}`);
      assert.match(fallbackHex, /^[0-9a-f]{64}$/);
    }

    const originalCryptoDesc = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
    Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });
    try {
      const sample = new TextEncoder().encode('non-secure-context');
      assert.equal(await computeSha256Hex(sample), computeSha256HexFallback(sample));
    } finally {
      if (originalCryptoDesc) {
        Object.defineProperty(globalThis, 'crypto', originalCryptoDesc);
      }
    }
  });

  test('verifySliceSha256 rejects empty, uninitialized, malformed, and mismatched digests', async () => {
    const bytes = new TextEncoder().encode('parquet-payload');
    const validHash = await computeSha256Hex(bytes);

    await verifySliceSha256(bytes, validHash.toUpperCase(), 'summary');

    for (const badHash of ['', 'uninitialized', 'abc123', 'z'.repeat(64), '0'.repeat(64)]) {
      await assert.rejects(
        () => verifySliceSha256(bytes, badHash, 'summary'),
        (err) => err instanceof AnalyticsEngineError && err.code === 'INTEGRITY_MISMATCH',
      );
    }
  });
});

describe('slice-cache: tiered OPFS -> IndexedDB -> Memory store', () => {
  const baseKey: SliceCacheKey = {
    domainId: 'demo-domain',
    dataVersion: '2026-12-10-01',
    permHash: 'perm_abc_123',
    sliceName: 'summary_cube',
    format: 'parquet',
  };

  test('OPFS hit/miss, immutable version isolation, integrity before write, and corrupt eviction', async () => {
    const opfsRoot = new InMemoryOpfsDirectory();
    const idbFactory = new InMemoryIdbFactory();
    const store = createTieredSliceCache({
      opfsRootGetter: async () => opfsRoot,
      indexedDbFactory: idbFactory,
    });

    const bytes = new TextEncoder().encode('valid-parquet-bytes-v1');
    const sha = await computeSha256Hex(bytes);

    assert.equal(await store.get(baseKey, sha), null);

    const wrongSha = '0'.repeat(64);
    await assert.rejects(
      () => store.put(baseKey, bytes, wrongSha),
      (err) => err instanceof AnalyticsEngineError && err.code === 'INTEGRITY_MISMATCH',
    );
    assert.equal(opfsRoot.dirs.has(DEFAULT_OPFS_CACHE_DIR), false);

    const tier = await store.put(baseKey, bytes, sha);
    assert.equal(tier, 'opfs');
    assert.equal(store.activeTier(), 'opfs');

    const hit = await store.get(baseKey, sha);
    assert.deepEqual(hit, bytes);

    assert.equal(
      await store.get({ ...baseKey, dataVersion: '2026-12-10-02' }, sha),
      null,
    );
    assert.equal(
      await store.get({ ...baseKey, permHash: 'perm_other' }, sha),
      null,
    );

    const sliceDir = opfsRoot.dirs
      .get(DEFAULT_OPFS_CACHE_DIR)!
      .dirs.get(baseKey.domainId)!
      .dirs.get(baseKey.dataVersion)!
      .dirs.get(baseKey.permHash)!;
    sliceDir.files.set(`${baseKey.sliceName}.parquet`, new TextEncoder().encode('corrupted!'));

    assert.equal(await store.get(baseKey, sha), null);
    assert.equal(sliceDir.files.has(`${baseKey.sliceName}.parquet`), false);

    await store.close();
  });

  test('rejects path traversal and unsafe key segments', async () => {
    const opfsRoot = new InMemoryOpfsDirectory();
    const store = createTieredSliceCache({ opfsRootGetter: async () => opfsRoot });
    const bytes = new Uint8Array([1, 2, 3]);
    const sha = await computeSha256Hex(bytes);

    for (const bad of ['', '..', '../escape', 'a/b', 'a\\b', 'has space']) {
      await assert.rejects(
        () => store.put({ ...baseKey, sliceName: bad }, bytes, sha),
        (err) => err instanceof AnalyticsEngineError && err.code === 'INVALID_QUERY',
      );
      await assert.rejects(
        () => store.get({ ...baseKey, dataVersion: bad }, sha),
        (err) => err instanceof AnalyticsEngineError && err.code === 'INVALID_QUERY',
      );
    }
  });

  test('gracefully cascades OPFS -> IndexedDB -> bounded LRU Memory and purges all 3 tiers', async () => {
    const opfsRoot = new InMemoryOpfsDirectory();
    const idbFactory = new InMemoryIdbFactory();

    const store = createTieredSliceCache({
      opfsRootGetter: async () => opfsRoot,
      indexedDbFactory: idbFactory,
      maxMemoryEntries: 2,
    });

    const p1 = new TextEncoder().encode('slice-one');
    const s1 = await computeSha256Hex(p1);
    assert.equal(await store.put(baseKey, p1, s1), 'opfs');

    opfsRoot.failWithError = createDomError('SecurityError', 'OPFS blocked in private context');
    const p2 = new TextEncoder().encode('slice-two');
    const s2 = await computeSha256Hex(p2);
    const key2: SliceCacheKey = { ...baseKey, sliceName: 'slice_two' };

    assert.equal(await store.put(key2, p2, s2), 'indexeddb');
    assert.equal(store.activeTier(), 'indexeddb');
    assert.deepEqual(await store.get(key2, s2), p2);
    assert.equal(idbFactory.databases.has(DEFAULT_INDEXEDDB_CACHE_NAME), true);

    await store.close();
    idbFactory.failOpenError = createDomError('NotAllowedError', 'IDB disabled');

    const p3 = new TextEncoder().encode('slice-three');
    const s3 = await computeSha256Hex(p3);
    const key3: SliceCacheKey = { ...baseKey, sliceName: 'slice_three' };
    const key4: SliceCacheKey = { ...baseKey, sliceName: 'slice_four' };
    const key5: SliceCacheKey = { ...baseKey, sliceName: 'slice_five' };

    assert.equal(await store.put(key3, p3, s3), 'memory');
    assert.equal(store.activeTier(), 'memory');
    assert.equal(await store.put(key4, p3, s3), 'memory');
    assert.deepEqual(await store.get(key3, s3), p3);
    assert.equal(await store.put(key5, p3, s3), 'memory');
    assert.equal(await store.get(key4, s3), null);
    assert.deepEqual(await store.get(key3, s3), p3);

    opfsRoot.failWithError = null;
    idbFactory.failOpenError = null;
    await store.purgeAll();

    assert.equal(idbFactory.deleteBlockedWithoutClose, false);
    assert.equal(opfsRoot.dirs.has(DEFAULT_OPFS_CACHE_DIR), false);
    assert.equal(idbFactory.databases.has(DEFAULT_INDEXEDDB_CACHE_NAME), false);
    assert.equal(await store.get(key3, s3), null);
    assert.equal(await store.get(baseKey, s1), null);
  });

  test('post-purge put() race fails closed without cascading into IDB or memory, and purgeAll avoids creating unused IDB', async () => {
    const opfsRoot = new InMemoryOpfsDirectory();
    const idbFactory = new InMemoryIdbFactory();

    let releaseSlowOpfs!: () => void;
    let enteredSlowOpfs!: () => void;
    const slowOpfsStarted = new Promise<void>((resolve) => {
      enteredSlowOpfs = resolve;
    });
    const slowOpfsGate = new Promise<void>((resolve) => {
      releaseSlowOpfs = resolve;
    });

    const wrapDir = (dir: OpfsDirectoryHandleLike): OpfsDirectoryHandleLike => ({
      async getDirectoryHandle(name, options) {
        return wrapDir(await dir.getDirectoryHandle(name, options));
      },
      async getFileHandle(name, options) {
        const handle = await dir.getFileHandle(name, options);
        return {
          getFile: () => handle.getFile(),
          async createWritable() {
            const writable = await handle.createWritable();
            return {
              async write(data) {
                enteredSlowOpfs();
                await slowOpfsGate;
                await writable.write(data);
              },
              close: () => writable.close(),
            };
          },
        };
      },
      removeEntry: (name, options) => dir.removeEntry?.(name, options) ?? Promise.resolve(),
    });
    const slowOpfsRoot = wrapDir(opfsRoot);

    const store = createTieredSliceCache({
      opfsRootGetter: async () => slowOpfsRoot,
      indexedDbFactory: idbFactory,
    });

    const payload = new TextEncoder().encode('raced-slice-bytes');
    const sha = await computeSha256Hex(payload);

    const putPromise = store.put(baseKey, payload, sha);
    await slowOpfsStarted;
    await store.purgeAll();
    releaseSlowOpfs();

    await assert.rejects(
      () => putPromise,
      (err) => err instanceof AnalyticsEngineError && err.code === 'ENGINE_TERMINATED',
    );
    assert.equal(opfsRoot.dirs.has(DEFAULT_OPFS_CACHE_DIR), false);
    assert.equal(idbFactory.databases.has(DEFAULT_INDEXEDDB_CACHE_NAME), false);
    assert.equal(await store.get(baseKey, sha), null);
  });

  test('evicts non-buffer corruption in IndexedDB, evicts mismatched entries in memory, and bounds blocked deleteDatabase', async () => {
    const idbFactory = new InMemoryIdbFactory();
    const store = createTieredSliceCache({
      preferredTier: 'indexeddb',
      indexedDbFactory: idbFactory,
    });

    const payload = new TextEncoder().encode('valid-idb-slice');
    const sha = await computeSha256Hex(payload);
    assert.equal(await store.put(baseKey, payload, sha), 'indexeddb');

    const fullPath = `${DEFAULT_OPFS_CACHE_DIR}/${baseKey.domainId}/${baseKey.dataVersion}/${baseKey.permHash}/${baseKey.sliceName}.parquet`;
    const slicesMap = idbFactory.databases.get(DEFAULT_INDEXEDDB_CACHE_NAME)!.get('slices')!;
    slicesMap.set(fullPath, { corrupted: 'non-binary-object' });

    assert.equal(await store.get(baseKey, sha), null);
    assert.equal(slicesMap.has(fullPath), false);

    const memStore = createTieredSliceCache({ preferredTier: 'memory' });
    assert.equal(await memStore.put(baseKey, payload, sha), 'memory');
    assert.equal(await memStore.get(baseKey, 'f'.repeat(64)), null);
    assert.equal(await memStore.get(baseKey, sha), null);

    const stalledFactory: IDBFactoryLike = {
      open: (name) => idbFactory.open(name),
      deleteDatabase: () => ({
        result: undefined,
        error: null,
        onsuccess: null,
        onerror: null,
        onupgradeneeded: null,
        onblocked: null,
      }),
    };
    const stalledStore = createTieredSliceCache({
      preferredTier: 'indexeddb',
      indexedDbFactory: stalledFactory,
    });
    const t0 = performance.now();
    await stalledStore.purgeAll();
    const elapsed = performance.now() - t0;
    assert.ok(elapsed < 1000, `Expected bounded purgeAll timeout, took ${elapsed}ms`);
    await store.close();
  });
});
