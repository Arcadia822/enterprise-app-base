import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { DomainSqlExecutor, DomainSqlQueryResult } from '@local-bi/contracts';
import {
  ENTITY_TRIPLES_TABLE,
  MemoryTripleStore,
  PgTripleStore,
  TripleStoreConflictError,
  TripleStoreValidationError,
  assertDomainSqlAllowed,
  assertValidTriplePredicate,
  createDomainDbExecutor,
  createEntityTripleStore,
  createReadOnlyDomainDbExecutor,
  decodeTripleValue,
  encodeTripleValue,
  loadDomainTripleMigrations,
  type EntityTripleStore,
} from '../src/index.ts';

interface StoredTripleRow {
  domain_id: string;
  entity_type: string;
  subject_id: string;
  predicate: string;
  object_type: 'text' | 'num' | 'bool' | 'json' | 'ref';
  object_text: string | null;
  object_num: number | null;
  object_bool: boolean | null;
  object_json: unknown | null;
  object_ref: string | null;
  version: number;
  created_at: string;
  updated_at: string;
  updated_by: string;
}

interface FakePgTripleDb {
  readonly executor: DomainSqlExecutor;
  readonly guardedExecutor: DomainSqlExecutor;
  readonly readOnlyExecutor: DomainSqlExecutor;
  readonly queries: Array<{ readonly sql: string; readonly params: readonly unknown[] }>;
  readonly rows: () => StoredTripleRow[];
  setFailOnQueryIndex(index: number | null, message?: string): void;
}

function createFakePgTripleDb(): FakePgTripleDb {
  let table = new Map<string, StoredTripleRow>();
  const queries: Array<{ readonly sql: string; readonly params: readonly unknown[] }> = [];
  let failOnQueryIndex: number | null = null;
  let failMessage = 'Simulated PG mid-transaction failure';

  const keyOf = (r: Pick<StoredTripleRow, 'domain_id' | 'entity_type' | 'subject_id' | 'predicate'>) =>
    `${r.domain_id}\u0000${r.entity_type}\u0000${r.subject_id}\u0000${r.predicate}`;

  const cloneTable = (src: Map<string, StoredTripleRow>): Map<string, StoredTripleRow> => {
    const out = new Map<string, StoredTripleRow>();
    for (const [k, v] of src.entries()) {
      out.set(k, structuredClone(v));
    }
    return out;
  };

  const executeOn = async <Row = Record<string, unknown>>(
    target: Map<string, StoredTripleRow>,
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<DomainSqlQueryResult<Row>> => {
    const qIdx = queries.length;
    queries.push({ sql, params: [...params] });
    for (const param of params) {
      if (typeof param === 'string' && param.includes('\u0000')) {
        throw Object.assign(new Error('invalid byte sequence for encoding "UTF8": 0x00'), {
          code: '22021',
        });
      }
    }
    if (failOnQueryIndex !== null && qIdx === failOnQueryIndex) {
      throw new Error(failMessage);
    }

    const trimmed = sql.trim();
    const upper = trimmed.toUpperCase();

    if (upper.startsWith('SELECT PG_ADVISORY_XACT_LOCK(')) {
      return { rowCount: 1, rows: [{ pg_advisory_xact_lock: '' } as unknown as Row] };
    }

    if (!trimmed.includes(ENTITY_TRIPLES_TABLE)) {
      throw new Error(`Unexpected SQL target (expected ${ENTITY_TRIPLES_TABLE}): ${trimmed}`);
    }

    if (upper.startsWith('INSERT INTO')) {
      const [
        domainId,
        entityType,
        subjectId,
        predicate,
        objectType,
        objectText,
        objectNum,
        objectBool,
        objectJsonRaw,
        objectRef,
        version,
        createdAt,
        updatedAt,
        updatedBy,
      ] = params;

      const parsedJson =
        objectJsonRaw === null || objectJsonRaw === undefined
          ? null
          : typeof objectJsonRaw === 'string'
            ? JSON.parse(objectJsonRaw)
            : objectJsonRaw;

      const row: StoredTripleRow = {
        domain_id: String(domainId),
        entity_type: String(entityType),
        subject_id: String(subjectId),
        predicate: String(predicate),
        object_type: String(objectType) as StoredTripleRow['object_type'],
        object_text: objectText === null || objectText === undefined ? null : String(objectText),
        object_num: objectNum === null || objectNum === undefined ? null : Number(objectNum),
        object_bool: objectBool === null || objectBool === undefined ? null : Boolean(objectBool),
        object_json: parsedJson,
        object_ref: objectRef === null || objectRef === undefined ? null : String(objectRef),
        version: Number(version),
        created_at: String(createdAt),
        updated_at: String(updatedAt),
        updated_by: String(updatedBy),
      };
      const k = keyOf(row);
      const isUpsert = upper.includes('ON CONFLICT');
      const existing = target.get(k);
      if (existing && !isUpsert) {
        throw new Error(`duplicate key value violates unique constraint (${k})`);
      }
      if (existing && isUpsert) {
        row.created_at = existing.created_at;
      }
      target.set(k, row);
      return { rowCount: 1, rows: [structuredClone(row) as unknown as Row] };
    }

    if (upper.startsWith('UPDATE')) {
      const [domainId, entityType, subjectId, nextVersion, updatedAt, updatedBy] = params;
      let count = 0;
      for (const row of target.values()) {
        if (
          row.domain_id === String(domainId) &&
          row.entity_type === String(entityType) &&
          row.subject_id === String(subjectId) &&
          row.version !== Number(nextVersion)
        ) {
          row.version = Number(nextVersion);
          row.updated_at = String(updatedAt);
          row.updated_by = String(updatedBy);
          count += 1;
        }
      }
      return { rowCount: count, rows: [] };
    }

    if (upper.startsWith('DELETE FROM')) {
      const domainId = String(params[0]);
      const entityType = String(params[1]);
      const subjectId = String(params[2]);
      const predicateSubset =
        upper.includes('PREDICATE IN') ? new Set(params.slice(3).map(String)) : null;

      const deletedRows: Array<{ subject_id: string }> = [];
      for (const [k, row] of Array.from(target.entries())) {
        if (
          row.domain_id === domainId &&
          row.entity_type === entityType &&
          row.subject_id === subjectId &&
          (!predicateSubset || predicateSubset.has(row.predicate))
        ) {
          target.delete(k);
          deletedRows.push({ subject_id: row.subject_id });
        }
      }
      return {
        rowCount: deletedRows.length,
        rows: upper.includes('RETURNING') ? (deletedRows as unknown as Row[]) : [],
      };
    }

    if (upper.startsWith('SELECT')) {
      const whereMatch = trimmed.match(/WHERE\s+([\s\S]+?)(?:\s+ORDER BY|\s+LIMIT|\s+FOR UPDATE|;|$)/i);
      const whereClause = whereMatch?.[1] ?? '';
      const conditions = whereClause
        .split(/\s+AND\s+/i)
        .map((c) => c.trim())
        .filter(Boolean);

      let matched = Array.from(target.values());
      for (const cond of conditions) {
        const eqMatch = cond.match(/^([a-z_]+)\s*=\s*\$(\d+)$/i);
        if (eqMatch) {
          const col = eqMatch[1] as keyof StoredTripleRow;
          const val = params[Number(eqMatch[2]) - 1];
          matched = matched.filter((r) => r[col] === val);
          continue;
        }
        const inMatch = cond.match(/^([a-z_]+)\s+IN\s*\(([^)]+)\)$/i);
        if (inMatch) {
          const col = inMatch[1] as keyof StoredTripleRow;
          const idxs = Array.from(inMatch[2]!.matchAll(/\$(\d+)/g)).map((m) => Number(m[1]) - 1);
          const allowed = new Set(idxs.map((i) => params[i]));
          matched = matched.filter((r) => allowed.has(r[col]));
          continue;
        }
        throw new Error(`Unsupported WHERE clause in fake PG triple executor: ${cond}`);
      }

      if (upper.includes('ORDER BY UPDATED_AT DESC')) {
        matched.sort(
          (a, b) =>
            b.updated_at.localeCompare(a.updated_at) ||
            a.subject_id.localeCompare(b.subject_id) ||
            a.predicate.localeCompare(b.predicate),
        );
      } else {
        matched.sort(
          (a, b) => a.subject_id.localeCompare(b.subject_id) || a.predicate.localeCompare(b.predicate),
        );
      }

      const limitParamMatch = trimmed.match(/\bLIMIT\s+\$(\d+)/i);
      const limitLiteralMatch = trimmed.match(/\bLIMIT\s+(\d+)/i);
      if (limitParamMatch) {
        matched = matched.slice(0, Number(params[Number(limitParamMatch[1]) - 1]));
      } else if (limitLiteralMatch) {
        matched = matched.slice(0, Number(limitLiteralMatch[1]));
      }

      if (upper.startsWith('SELECT SUBJECT_ID FROM')) {
        return {
          rowCount: matched.length,
          rows: matched.map((r) => ({ subject_id: r.subject_id }) as unknown as Row),
        };
      }
      return {
        rowCount: matched.length,
        rows: matched.map((r) => structuredClone(r) as unknown as Row),
      };
    }

    throw new Error(`Unsupported SQL statement in fake PG triple executor: ${trimmed}`);
  };

  const rawExecutor: DomainSqlExecutor = {
    async query<Row = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) {
      return executeOn<Row>(table, sql, params);
    },
    async withTransaction<T>(fn: (tx: DomainSqlExecutor) => Promise<T>): Promise<T> {
      const txCopy = cloneTable(table);
      const txExecutor: DomainSqlExecutor = {
        async query<Row = Record<string, unknown>>(sql: string, params: readonly unknown[] = []) {
          return executeOn<Row>(txCopy, sql, params);
        },
      };
      const result = await fn(txExecutor);
      table = txCopy;
      return result;
    },
  };

  return {
    executor: rawExecutor,
    guardedExecutor: createDomainDbExecutor({ executor: rawExecutor }),
    readOnlyExecutor: createReadOnlyDomainDbExecutor(rawExecutor),
    queries,
    rows: () => Array.from(table.values()).map((r) => structuredClone(r)),
    setFailOnQueryIndex(index: number | null, message?: string) {
      failOnQueryIndex = index;
      if (message) failMessage = message;
    },
  };
}

describe('PostgreSQL Universal Triple-Store (EntityTripleStore / PgTripleStore / MemoryTripleStore)', () => {
  test('db/domain-migrations/0001_domain_triples.sql isolates domain_oltp.entity_triples and passes domain-db SQL guard', () => {
    const migrations = loadDomainTripleMigrations();
    assert.ok(migrations.length >= 1, 'Expected at least 0001_domain_triples.sql');
    const first = migrations[0]!;
    assert.equal(first.filename, '0001_domain_triples.sql');
    assert.match(first.sql, /CREATE SCHEMA IF NOT EXISTS domain_oltp/i);
    assert.match(first.sql, /CREATE TABLE IF NOT EXISTS domain_oltp\.entity_triples/i);
    assert.match(
      first.sql,
      /PRIMARY KEY\s*\(\s*domain_id\s*,\s*entity_type\s*,\s*subject_id\s*,\s*predicate\s*\)/i,
    );
    assert.match(first.sql, /idx_entity_triples_domain_entity_pred_text/i);
    assert.match(first.sql, /idx_entity_triples_domain_entity_pred_ref/i);
    assert.match(first.sql, /idx_entity_triples_domain_entity_updated/i);

    // Confirm every DDL statement in the migration passes the domain-db SQL isolation guard
    const statements = first.sql
      .split(';')
      .map((s) =>
        s
          .split('\n')
          .filter((line) => !line.trim().startsWith('--'))
          .join('\n')
          .trim(),
      )
      .filter(Boolean);
    assert.ok(statements.length >= 6);
    for (const stmt of statements) {
      assert.doesNotThrow(() => assertDomainSqlAllowed(`${stmt};`), `Failed guard on: ${stmt}`);
    }
  });

  test('PgTripleStore and MemoryTripleStore share full CRUD, 5 typed slots, queryTriples, optimistic locking, and V3 RLS parity', async () => {
    const fakePg = createFakePgTripleDb();
    const stores: Array<{ readonly label: string; readonly store: EntityTripleStore; readonly expectedMode: string }> = [
      {
        label: 'PgTripleStore (guarded)',
        store: createEntityTripleStore({
          domainId: 'crm-demo',
          entityType: 'crm_account',
          domainDb: fakePg.guardedExecutor,
        }),
        expectedMode: 'pg_triple_store',
      },
      {
        label: 'MemoryTripleStore',
        store: createEntityTripleStore({
          domainId: 'crm-demo',
          entityType: 'crm_account',
        }),
        expectedMode: 'memory_triple',
      },
    ];

    for (const { label, store, expectedMode } of stores) {
      assert.equal(store.storageMode, expectedMode, label);

      // 1. Create subject covering all 5 typed slots: text, num, bool, json, ref
      const created = await store.createSubject(
        'ACC-100',
        {
          account_name: 'Northwind Global',
          annual_value: 245000.5,
          is_enterprise: true,
          tags: ['strategic', 'apac'],
          metadata: { tier: 1, regions: ['north'] },
          parent_account: { $ref: 'crm_account:ACC-001' },
          org_unit: 'org_north_enterprise',
        },
        { updatedBy: 'usr_synth_analyst', now: '2026-12-16T08:00:00.000Z' },
      );

      assert.equal(created.subjectId, 'ACC-100', label);
      assert.equal(created.version, 1, label);
      assert.equal(created.attributes.account_name, 'Northwind Global', label);
      assert.equal(created.attributes.annual_value, 245000.5, label);
      assert.equal(created.attributes.is_enterprise, true, label);
      assert.deepEqual(created.attributes.tags, ['strategic', 'apac'], label);
      assert.deepEqual(created.attributes.metadata, { tier: 1, regions: ['north'] }, label);
      assert.equal(created.attributes.parent_account, 'crm_account:ACC-001', label);

      const refTriples = await store.queryTriples({
        predicate: 'parent_account',
        objectType: 'ref',
        objectRef: 'crm_account:ACC-001',
      });
      assert.equal(refTriples.length, 1, label);
      assert.equal(refTriples[0]?.subjectId, 'ACC-100', label);

      const boolTriples = await store.queryTriples({
        predicate: 'is_enterprise',
        objectBool: true,
      });
      assert.equal(boolTriples.length, 1, label);

      const numTriples = await store.queryTriples({
        predicate: 'annual_value',
        objectNum: 245000.5,
      });
      assert.equal(numTriples.length, 1, label);

      // 2. Duplicate create fails with TripleStoreConflictError (subject_exists)
      await assert.rejects(
        () =>
          store.createSubject(
            'ACC-100',
            { account_name: 'Dup' },
            { updatedBy: 'usr_synth_analyst' },
          ),
        (err: unknown) =>
          err instanceof TripleStoreConflictError &&
          err.code === 'TRIPLE_SUBJECT_EXISTS' &&
          err.conflictKind === 'subject_exists',
        label,
      );

      // 3. Patch with stale expectedVersion fails with TripleStoreConflictError (version_mismatch)
      await assert.rejects(
        () =>
          store.patchSubject(
            'ACC-100',
            { annual_value: 300000 },
            { expectedVersion: 99, updatedBy: 'usr_synth_analyst' },
          ),
        (err: unknown) =>
          err instanceof TripleStoreConflictError &&
          err.code === 'TRIPLE_VERSION_CONFLICT' &&
          err.expectedVersion === 99 &&
          err.actualVersion === 1,
        label,
      );

      // 4. Patch with matching expectedVersion updates predicates, unsets null predicate, and bumps version -> 2
      const patched = await store.patchSubject(
        'ACC-100',
        {
          annual_value: 320000,
          custom_tier: 'platinum',
          tags: null,
        },
        {
          expectedVersion: 1,
          updatedBy: 'usr_synth_admin',
          now: '2026-12-16T09:00:00.000Z',
        },
      );
      assert.ok(patched, label);
      assert.equal(patched.version, 2, label);
      assert.equal(patched.attributes.annual_value, 320000, label);
      assert.equal(patched.attributes.custom_tier, 'platinum', label);
      assert.equal('tags' in patched.attributes, false, label);
      assert.equal(patched.updatedBy, 'usr_synth_admin', label);
      assert.equal(
        patched.triples.every((t) => t.version === 2),
        true,
        label,
      );

      // 5. Generic V3 RLS row predicate filters both listSubjects and getSubject
      await store.createSubject(
        'ACC-200',
        {
          account_name: 'Southside Retail',
          annual_value: 50000,
          org_unit: 'org_south_smb',
        },
        { updatedBy: 'usr_synth_admin', now: '2026-12-16T10:00:00.000Z' },
      );

      const northOnly = await store.listSubjects({
        rlsPredicate: (subject) => String(subject.attributes.org_unit ?? '').startsWith('org_north'),
      });
      assert.deepEqual(
        northOnly.map((s) => s.subjectId),
        ['ACC-100'],
        label,
      );

      const deniedGet = await store.getSubject('ACC-200', {
        rlsPredicate: (subject) => String(subject.attributes.org_unit ?? '').startsWith('org_north'),
      });
      assert.equal(deniedGet, null, label);

      // 6. Delete with stale expectedVersion throws conflict; delete with current version succeeds
      await assert.rejects(
        () => store.deleteSubject('ACC-100', { expectedVersion: 1 }),
        (err: unknown) =>
          err instanceof TripleStoreConflictError && err.code === 'TRIPLE_VERSION_CONFLICT',
        label,
      );
      assert.equal(await store.deleteSubject('ACC-100', { expectedVersion: 2 }), true, label);
      assert.equal(await store.getSubject('ACC-100'), null, label);
      assert.equal(await store.deleteSubject('ACC-100'), false, label);
    }

    // Read-only guarded executor still supports getSubject / listSubjects / queryTriples
    const roStore = new PgTripleStore({
      domainId: 'crm-demo',
      entityType: 'crm_account',
      domainDb: fakePg.readOnlyExecutor,
    });
    const remaining = await roStore.listSubjects();
    assert.deepEqual(
      remaining.map((s) => s.subjectId),
      ['ACC-200'],
    );
  });

  test('enforces strict domain_id and entity_type isolation across stores sharing the same PG table', async () => {
    const fakePg = createFakePgTripleDb();
    const crmAccounts = new PgTripleStore({
      domainId: 'crm-alpha',
      entityType: 'account',
      domainDb: fakePg.guardedExecutor,
    });
    const crmContacts = new PgTripleStore({
      domainId: 'crm-alpha',
      entityType: 'contact',
      domainDb: fakePg.guardedExecutor,
    });
    const otherDomainAccounts = new PgTripleStore({
      domainId: 'ops-beta',
      entityType: 'account',
      domainDb: fakePg.guardedExecutor,
    });

    await crmAccounts.createSubject('S-1', { title: 'CRM Alpha Account' }, { updatedBy: 'u1' });
    await crmContacts.createSubject('S-1', { title: 'CRM Alpha Contact' }, { updatedBy: 'u1' });
    await otherDomainAccounts.createSubject('S-1', { title: 'Ops Beta Account' }, { updatedBy: 'u2' });

    assert.equal((await crmAccounts.getSubject('S-1'))?.attributes.title, 'CRM Alpha Account');
    assert.equal((await crmContacts.getSubject('S-1'))?.attributes.title, 'CRM Alpha Contact');
    assert.equal((await otherDomainAccounts.getSubject('S-1'))?.attributes.title, 'Ops Beta Account');

    // Deleting S-1 in crmAccounts MUST NOT affect crmContacts or otherDomainAccounts
    assert.equal(await crmAccounts.deleteSubject('S-1'), true);
    assert.equal(await crmAccounts.getSubject('S-1'), null);
    assert.equal((await crmContacts.getSubject('S-1'))?.attributes.title, 'CRM Alpha Contact');
    assert.equal((await otherDomainAccounts.getSubject('S-1'))?.attributes.title, 'Ops Beta Account');
  });

  test('rejects SQL/predicate injection attempts, prototype pollution keys, invalid identifiers, and non-finite numbers', async () => {
    const fakePg = createFakePgTripleDb();
    const store = new PgTripleStore({
      domainId: 'safe-domain',
      entityType: 'work_item',
      domainDb: fakePg.guardedExecutor,
    });

    const badPredicates = [
      "name'; DROP TABLE domain_oltp.entity_triples; --",
      'UPPER_CASE',
      '1starts_with_digit',
      'has-hyphen',
      'has space',
      '__proto__',
      'prototype',
      'constructor',
      'a'.repeat(65),
      '',
    ];

    for (const bad of badPredicates) {
      assert.throws(() => assertValidTriplePredicate(bad), TripleStoreValidationError);
      await assert.rejects(
        () => store.createSubject('SUB-1', { [bad]: 'x' }, { updatedBy: 'u1' }),
        TripleStoreValidationError,
      );
      await assert.rejects(() => store.queryTriples({ predicate: bad }), TripleStoreValidationError);
    }

    // Invalid domain_id / entity_type rejected at construction
    assert.throws(
      () => new PgTripleStore({ domainId: 'bad; DROP', entityType: 'ok', domainDb: fakePg.guardedExecutor }),
      TripleStoreValidationError,
    );
    assert.throws(
      () => new PgTripleStore({ domainId: 'ok', entityType: 'BadEntity', domainDb: fakePg.guardedExecutor }),
      TripleStoreValidationError,
    );

    // Non-finite numbers, NUL bytes, and invalid subject_id rejected (PG 22021 / 22P05 parity)
    assert.throws(() => encodeTripleValue(Number.NaN), TripleStoreValidationError);
    assert.throws(() => encodeTripleValue(Number.POSITIVE_INFINITY), TripleStoreValidationError);
    assert.throws(() => encodeTripleValue('bad\u0000text'), TripleStoreValidationError);
    assert.throws(() => encodeTripleValue({ nested: ['bad\u0000json'] }), TripleStoreValidationError);
    await assert.rejects(
      () => store.createSubject('SUB-NUL-TEXT', { title: 'abc\u0000def' }, { updatedBy: 'u1' }),
      TripleStoreValidationError,
    );
    await assert.rejects(
      () => store.createSubject('SUB-NUL-JSON', { payload: { k: 'a\u0000b' } }, { updatedBy: 'u1' }),
      TripleStoreValidationError,
    );
    await assert.rejects(
      () => store.createSubject('  leading-space  ', { title: 'x' }, { updatedBy: 'u1' }),
      TripleStoreValidationError,
    );

    // Value containing SQL metacharacters is stored safely via $N bind parameters (zero SQL injection)
    const injectionText = "'; DELETE FROM domain_oltp.entity_triples; --";
    const created = await store.createSubject(
      'SUB-SQL-SAFE',
      { title: injectionText },
      { updatedBy: 'u1' },
    );
    assert.equal(created.attributes.title, injectionText);
    assert.equal(
      fakePg.queries.every((q) => !q.sql.includes(injectionText)),
      true,
      'User text must never be interpolated into SQL text',
    );
    assert.equal(
      decodeTripleValue(encodeTripleValue({ $ref: 'org:123' }) as never),
      'org:123',
    );
  });

  test('PgTripleStore rolls back entire transaction atomically on mid-batch failure', async () => {
    const fakePg = createFakePgTripleDb();
    const store = new PgTripleStore({
      domainId: 'tx-domain',
      entityType: 'account',
      domainDb: fakePg.guardedExecutor,
    });

    // Fail on the 4th SQL query (after advisory lock + existence check + first predicate INSERT, before second predicate INSERT)
    fakePg.setFailOnQueryIndex(3, 'Simulated disk full mid-create');
    await assert.rejects(
      () =>
        store.createSubject(
          'TX-1',
          { account_name: 'Rolled Back', annual_value: 999, org_unit: 'org_north' },
          { updatedBy: 'u1' },
        ),
      /Simulated disk full mid-create/,
    );

    // Zero partial triples persisted!
    fakePg.setFailOnQueryIndex(null);
    assert.equal(fakePg.rows().length, 0);
    assert.equal(await store.getSubject('TX-1'), null);

    // Now create cleanly, then fail mid-patch -> original version & values preserved
    await store.createSubject(
      'TX-2',
      { account_name: 'Original Name', annual_value: 100, status: 'OPEN' },
      { updatedBy: 'u1' },
    );
    const nextFailIdx = fakePg.queries.length + 2; // lock SELECT + first UPSERT succeed, second fails
    fakePg.setFailOnQueryIndex(nextFailIdx, 'Simulated failure mid-patch');
    await assert.rejects(
      () =>
        store.patchSubject(
          'TX-2',
          { account_name: 'Mutated Name', annual_value: 999 },
          { expectedVersion: 1, updatedBy: 'u2' },
        ),
      /Simulated failure mid-patch/,
    );

    fakePg.setFailOnQueryIndex(null);
    const afterFailedPatch = await store.getSubject('TX-2');
    assert.ok(afterFailedPatch);
    assert.equal(afterFailedPatch.version, 1);
    assert.equal(afterFailedPatch.attributes.account_name, 'Original Name');
    assert.equal(afterFailedPatch.attributes.annual_value, 100);
  });

  test('MemoryTripleStore supports initialSubjects, reset(), hasSubject(), and rejects scope mismatch in createEntityTripleStore', async () => {
    const mem = new MemoryTripleStore({
      domainId: 'mem-domain',
      entityType: 'item',
      initialSubjects: [
        {
          subjectId: 'SEED-1',
          attributes: { title: 'Seeded', score: 10 },
          updatedBy: 'seed',
        },
      ],
    });
    assert.equal(mem.hasSubject('SEED-1'), true);
    await mem.createSubject('NEW-1', { title: 'Added' }, { updatedBy: 'u1' });
    assert.equal(mem.hasSubject('NEW-1'), true);
    mem.reset();
    assert.equal(mem.hasSubject('NEW-1'), false);
    assert.equal(mem.hasSubject('SEED-1'), true);

    assert.throws(
      () =>
        createEntityTripleStore({
          domainId: 'other-domain',
          entityType: 'item',
          memoryStore: mem,
        }),
      TripleStoreValidationError,
    );
  });

  test('CR Round 2 P1: listSubjects evaluates equals and positive/negative rlsPredicate on FULL subject BEFORE projecting predicates', async () => {
    const fakePg = createFakePgTripleDb();
    const stores: Array<{ readonly label: string; readonly store: EntityTripleStore }> = [
      {
        label: 'PgTripleStore',
        store: new PgTripleStore({
          domainId: 'proj-rls-domain',
          entityType: 'account',
          domainDb: fakePg.guardedExecutor,
        }),
      },
      {
        label: 'MemoryTripleStore',
        store: new MemoryTripleStore({
          domainId: 'proj-rls-domain',
          entityType: 'account',
        }),
      },
    ];

    for (const { label, store } of stores) {
      await store.createSubject(
        'S-PUBLIC-NORTH',
        {
          account_name: 'Public North Co',
          org_unit: 'org_north',
          annual_value: 1000,
        },
        { updatedBy: 'u1', now: '2026-12-16T08:00:00.000Z' },
      );
      await store.createSubject(
        'S-SECRET-NORTH',
        {
          account_name: 'Restricted North Co',
          org_unit: 'org_north',
          restricted_tag: 'CONFIDENTIAL',
          annual_value: 9000,
        },
        { updatedBy: 'u1', now: '2026-12-16T09:00:00.000Z' },
      );
      await store.createSubject(
        'S-PUBLIC-SOUTH',
        {
          account_name: 'Public South Co',
          org_unit: 'org_south',
          annual_value: 2000,
        },
        { updatedBy: 'u1', now: '2026-12-16T10:00:00.000Z' },
      );

      // 1. Negative / is_empty RLS predicate on unprojected `restricted_tag` MUST NOT bypass RLS
      const nonRestrictedOnly = await store.listSubjects({
        predicates: ['account_name'],
        rlsPredicate: (subject) => subject.attributes.restricted_tag === undefined,
      });
      assert.deepEqual(
        nonRestrictedOnly.map((s) => s.subjectId),
        ['S-PUBLIC-SOUTH', 'S-PUBLIC-NORTH'],
        `${label}: negative/is_empty RLS on unprojected attribute must exclude S-SECRET-NORTH`,
      );
      for (const s of nonRestrictedOnly) {
        assert.deepEqual(Object.keys(s.attributes), ['account_name'], label);
        assert.deepEqual(
          s.triples.map((t) => t.predicate),
          ['account_name'],
          label,
        );
      }

      // 2. Positive RLS + equals on unprojected `org_unit` MUST still match and project only `account_name`
      const projectedNorthPublic = await store.listSubjects({
        predicates: ['account_name'],
        equals: { org_unit: 'org_north' },
        rlsPredicate: (subject) =>
          subject.attributes.org_unit === 'org_north' && subject.attributes.restricted_tag === undefined,
      });
      assert.deepEqual(
        projectedNorthPublic.map((s) => s.subjectId),
        ['S-PUBLIC-NORTH'],
        `${label}: equals + positive/negative RLS on unprojected predicates must return S-PUBLIC-NORTH`,
      );
      assert.deepEqual(projectedNorthPublic[0]?.attributes, { account_name: 'Public North Co' }, label);
    }
  });

  test('CR Round 2 P2: PgTripleStore.createSubject acquires pg_advisory_xact_lock and translates PG 23505 to TripleStoreConflictError', async () => {
    const fakePg = createFakePgTripleDb();
    const store = new PgTripleStore({
      domainId: 'lock-domain',
      entityType: 'account',
      domainDb: fakePg.guardedExecutor,
    });

    await store.createSubject('LOCK-1', { account_name: 'Locked Co' }, { updatedBy: 'u1' });
    const lockQuery = fakePg.queries.find((q) =>
      q.sql.includes('pg_advisory_xact_lock(hashtext($1), hashtext($2))'),
    );
    assert.ok(
      lockQuery,
      'createSubject must acquire per-(domain_id, entity_type, subject_id) advisory transaction lock',
    );
    assert.deepEqual(lockQuery.params, ['lock-domain:account', 'LOCK-1']);

    // Simulate concurrent PG unique violation (SQLSTATE 23505) on INSERT
    const racingExecutor: DomainSqlExecutor = createDomainDbExecutor({
      executor: {
        async query(sql) {
          const upper = sql.trim().toUpperCase();
          if (upper.startsWith('INSERT INTO')) {
            const pgErr = Object.assign(new Error('duplicate key value violates unique constraint'), {
              code: '23505',
            });
            throw pgErr;
          }
          return { rowCount: 0, rows: [] };
        },
      },
    });
    const racingStore = new PgTripleStore({
      domainId: 'lock-domain',
      entityType: 'account',
      domainDb: racingExecutor,
    });
    await assert.rejects(
      () => racingStore.createSubject('RACE-1', { account_name: 'Race Co' }, { updatedBy: 'u1' }),
      (err: unknown) =>
        err instanceof TripleStoreConflictError &&
        err.code === 'TRIPLE_SUBJECT_EXISTS' &&
        err.conflictKind === 'subject_exists',
    );
  });
});
