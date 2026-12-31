import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type {
  ApiDomainExtension,
  DomainCerbosPolicyBundle,
  DomainPermissionsCatalog,
  DomainSqlExecutor,
  DomainSqlQueryResult,
  EffectivePermissionsResponse,
  McpToolExecutionContext,
} from '@local-bi/contracts';
import { z } from 'zod';
import { resolveAuthConfigFromEnv } from '../src/auth/config.ts';
import { InMemoryControlPlaneStore } from '../src/control-plane/index.ts';
import {
  assertSafeDomainEntityTableName,
  defineDomainEntity,
  DomainEntityError,
  type DomainEntityContext,
} from '../src/data/domain-entity-kit.ts';
import { InMemoryEventOutboxStore } from '../src/events/index.ts';
import { createMcpToolRegistry } from '../src/mcp/registry.ts';
import { createPlatformServer } from '../src/server/create-platform-server.ts';

const TEST_SECRET = 'domain-entity-kit-test-secret-0123456789abcdef01234567';
const ALLOWED_ORIGIN = 'http://127.0.0.1:3000';

const TaskCreateSchema = z.object({
  title: z.string().trim().min(1).max(200),
  status: z.enum(['open', 'in_progress', 'done']).default('open'),
  priority: z.number().int().min(1).max(5).default(3),
  owner_dept_id: z.string().trim().min(1),
  owner_user_id: z.string().trim().min(1),
  due_date: z.string().nullable().optional().default(null),
  is_urgent: z.boolean().optional().default(false),
  tags_json: z.array(z.string()).optional().default([]),
});

const TaskUpdateSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    status: z.enum(['open', 'in_progress', 'done']).optional(),
    priority: z.number().int().min(1).max(5).optional(),
    owner_dept_id: z.string().trim().min(1).optional(),
    due_date: z.string().nullable().optional(),
    is_urgent: z.boolean().optional(),
    tags_json: z.array(z.string()).optional(),
  })
  .strict();

const TaskRowSchema = z.object({
  id: z.string(),
  title: z.string(),
  status: z.enum(['open', 'in_progress', 'done']),
  priority: z.number().int(),
  owner_dept_id: z.string(),
  owner_user_id: z.string(),
  due_date: z.string().nullable(),
  is_urgent: z.boolean(),
  tags_json: z.array(z.string()),
  version: z.number().int().positive(),
  deleted_at: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
  created_by: z.string(),
  updated_by: z.string(),
});

const SAMPLE_CATALOG: DomainPermissionsCatalog = {
  pages: [{ id: 'tasks', group: 'core', label: { zh: '任务', en: 'Tasks' } }],
  departmentOptions: [
    { key: 'dept_east', canonicalId: 'dept_east', level: 1, label: { zh: '华东', en: 'East' } },
    { key: 'dept_west', canonicalId: 'dept_west', level: 1, label: { zh: '华西', en: 'West' } },
  ],
  dataSources: [
    {
      key: 'tasks',
      label: { zh: '任务台账', en: 'Tasks' },
      supportedActions: ['read', 'create', 'update', 'delete'],
      fields: [
        { key: 'dept', label: { zh: '部门', en: 'Department' }, type: 'org_hierarchy' },
        { key: 'owner', label: { zh: '负责人', en: 'Owner' }, type: 'user_id' },
        { key: 'status', label: { zh: '状态', en: 'Status' }, type: 'enum' },
      ],
    },
  ],
};

function createTaskEntity(options?: {
  readonly softDelete?: boolean;
  readonly optimisticLocking?: boolean;
  readonly outboxEventPrefix?: string;
  readonly memoryOutboxStore?: InMemoryEventOutboxStore;
  readonly mcp?: { readonly enabled?: boolean; readonly toolPrefix?: string };
}) {
  return defineDomainEntity({
    domainId: 'ops-app',
    entityKey: 'tasks',
    tableName: 'domain_ops.tasks',
    dataSourceKey: 'tasks',
    columns: [
      { name: 'title', type: 'text', searchable: true, sortable: true, updatable: true },
      { name: 'status', type: 'text', filterable: true, sortable: true, updatable: true, rlsField: 'status' },
      { name: 'priority', type: 'number', filterable: true, sortable: true, updatable: true },
      {
        name: 'owner_dept_id',
        type: 'text',
        filterable: true,
        sortable: true,
        updatable: true,
        rlsField: 'dept',
        rlsFieldType: 'org_hierarchy',
      },
      {
        name: 'owner_user_id',
        type: 'text',
        filterable: true,
        updatable: false,
        rlsField: 'owner',
        rlsFieldType: 'user_id',
      },
      { name: 'due_date', type: 'date', filterable: true, sortable: true, updatable: true },
      { name: 'is_urgent', type: 'boolean', filterable: true, updatable: true },
      { name: 'tags_json', type: 'json', updatable: true },
    ],
    createSchema: TaskCreateSchema,
    updateSchema: TaskUpdateSchema,
    rowSchema: TaskRowSchema,
    permissionsCatalog: SAMPLE_CATALOG,
    ...(options?.softDelete !== undefined ? { softDelete: options.softDelete } : {}),
    ...(options?.optimisticLocking !== undefined
      ? { optimisticLocking: options.optimisticLocking }
      : {}),
    ...(options?.outboxEventPrefix !== undefined
      ? { outboxEventPrefix: options.outboxEventPrefix }
      : {}),
    ...(options?.memoryOutboxStore ? { memoryOutboxStore: options.memoryOutboxStore } : {}),
    ...(options?.mcp ? { mcp: options.mcp } : {}),
  });
}

function makeEntityContext(input: {
  readonly userId: string;
  readonly deptId: string;
  readonly isAdmin?: boolean;
  readonly actions?: readonly ('read' | 'create' | 'update' | 'delete')[];
  readonly allowedDepts?: readonly string[];
  readonly domainDb?: DomainSqlExecutor | null;
  readonly outboxStore?: InMemoryEventOutboxStore | null;
  readonly nowMs?: () => number;
}): DomainEntityContext {
  const isAdmin = input.isAdmin === true;
  const actions = input.actions ?? ['read', 'create', 'update', 'delete'];
  const allowedDepts = input.allowedDepts ?? [input.deptId];
  const effectivePermissions: EffectivePermissionsResponse = {
    ok: true,
    userId: input.userId,
    isAdmin,
    isGuest: false,
    loginAllowed: true,
    policyRevision: 1,
    permHash: 'hash_v1',
    allowedPages: ['tasks'],
    variables: {
      mode: isAdmin ? 'all' : 'org_bound',
      allowUnfilteredAll: isAdmin,
      allowedValues: isAdmin ? ['*'] : [...allowedDepts],
    },
    dataSources: {
      tasks: isAdmin
        ? {
            allowed: true,
            enabled: true,
            mode: 'all',
            allowedValues: ['*'],
            actions: ['read', 'create', 'update', 'delete'],
          }
        : {
            allowed: true,
            enabled: true,
            mode: 'org_bound',
            allowedValues: [...allowedDepts],
            actions: [...actions],
          },
    },
  };

  return {
    domainId: 'ops-app',
    user: {
      userId: input.userId,
      departmentId: input.deptId,
      ancestorDeptIds: [],
      roles: isAdmin ? ['platform_admin'] : ['platform_user'],
    },
    isAdmin,
    effectivePermissions,
    domainDb: input.domainDb ?? null,
    ...(input.outboxStore !== undefined ? { outboxStore: input.outboxStore } : {}),
    ...(input.nowMs ? { nowMs: input.nowMs } : {}),
  };
}

describe('defineDomainEntity — table validation, PG SQL pushdown, memory parity, HTTP OpenAPI, and MCP tools', () => {
  test('strictly validates domain_* schema.table names and rejects platform/unsafe tables', () => {
    assert.deepEqual(assertSafeDomainEntityTableName('domain_oltp.tasks'), {
      schema: 'domain_oltp',
      table: 'tasks',
      qualifiedSql: '"domain_oltp"."tasks"',
    });
    assert.deepEqual(assertSafeDomainEntityTableName('domain_crm_2.accounts'), {
      schema: 'domain_crm_2',
      table: 'accounts',
      qualifiedSql: '"domain_crm_2"."accounts"',
    });

    for (const badTable of [
      'auth.auth_session',
      'control.saved_views',
      'public.tasks',
      'cerbos_policies.policy',
      'tasks',
      'domain_oltp.tasks; DROP TABLE auth.auth_session',
      'DOMAIN_OLTP.tasks',
      'domain_.tasks',
      'domain_oltp."tasks"',
    ]) {
      assert.throws(() => assertSafeDomainEntityTableName(badTable), DomainEntityError);
    }
  });

  test('Zero-Docker memory mode: full CRUD, V3 RLS scoping, optimistic locking, soft delete, restore, and outbox', async () => {
    let clockMs = Date.parse('2026-12-31T09:00:00.000Z');
    const outbox = new InMemoryEventOutboxStore({
      tableName: 'domain_oltp.event_outbox',
      nowMs: () => clockMs,
    });
    const tasks = createTaskEntity({
      outboxEventPrefix: 'ops.task',
      memoryOutboxStore: outbox,
    });

    const eastUser = makeEntityContext({
      userId: 'u_east',
      deptId: 'dept_east',
      allowedDepts: ['dept_east'],
      nowMs: () => clockMs,
    });
    const westUser = makeEntityContext({
      userId: 'u_west',
      deptId: 'dept_west',
      allowedDepts: ['dept_west'],
      nowMs: () => clockMs,
    });
    const adminUser = makeEntityContext({
      userId: 'u_admin',
      deptId: 'dept_hq',
      isAdmin: true,
      nowMs: () => clockMs,
    });

    // Cross-scope create is blocked by V3 RLS
    await assert.rejects(
      () =>
        tasks.repository.create(eastUser, {
          title: 'Sneaky West Task',
          owner_dept_id: 'dept_west',
          owner_user_id: 'u_east',
        }),
      (err: unknown) => err instanceof DomainEntityError && err.statusCode === 403 && err.code === 'FORBIDDEN',
    );

    const t1 = await tasks.repository.create(eastUser, {
      title: 'East Onboarding Ticket',
      status: 'open',
      priority: 1,
      owner_dept_id: 'dept_east',
      owner_user_id: 'u_east',
      is_urgent: true,
      tags_json: ['vip', 'onboarding'],
    });
    clockMs += 1_000;
    const t2 = await tasks.repository.create(westUser, {
      title: 'West Renewal Check',
      status: 'in_progress',
      priority: 2,
      owner_dept_id: 'dept_west',
      owner_user_id: 'u_west',
    });
    clockMs += 1_000;
    const t3 = await tasks.repository.create(eastUser, {
      title: 'East Follow-up Call',
      status: 'done',
      priority: 4,
      owner_dept_id: 'dept_east',
      owner_user_id: 'u_east',
    });

    assert.equal(t1.version, 1);
    assert.equal(t1.deleted_at, null);
    assert.equal(t1.created_by, 'u_east');

    // V3 RLS isolation in list & getById
    const eastList = await tasks.repository.list(eastUser, { sortBy: 'priority', sortDir: 'asc' });
    assert.equal(eastList.storageMode, 'memory');
    assert.equal(eastList.total, 2);
    assert.deepEqual(
      eastList.items.map((r) => r.id),
      [t1.id, t3.id],
    );
    assert.equal(await tasks.repository.getById(eastUser, t2.id), null);

    // Admin sees all 3 rows, supports filters, search, sort, pagination
    const adminFiltered = await tasks.repository.list(adminUser, {
      filters: { status: ['open', 'in_progress'] },
      search: 'Renewal',
      limit: 10,
      offset: 0,
    });
    assert.equal(adminFiltered.total, 1);
    assert.equal(adminFiltered.items[0]?.id, t2.id);

    // Non-filterable / non-sortable rejected with 400 INVALID_REQUEST
    await assert.rejects(
      () => tasks.repository.list(adminUser, { filters: { title: 'x' } }),
      (err: unknown) => err instanceof DomainEntityError && err.statusCode === 400 && err.code === 'INVALID_REQUEST',
    );
    await assert.rejects(
      () => tasks.repository.list(adminUser, { sortBy: 'tags_json' }),
      (err: unknown) => err instanceof DomainEntityError && err.statusCode === 400 && err.code === 'INVALID_REQUEST',
    );

    // Optimistic locking update & 409 VERSION_CONFLICT
    clockMs += 1_000;
    const updated = await tasks.repository.update(eastUser, t1.id, { status: 'in_progress' }, 1);
    assert.equal(updated.version, 2);
    assert.equal(updated.status, 'in_progress');

    await assert.rejects(
      () => tasks.repository.update(eastUser, t1.id, { status: 'done' }, 1),
      (err: unknown) => err instanceof DomainEntityError && err.statusCode === 409 && err.code === 'VERSION_CONFLICT',
    );

    // Cross-scope update returns 404 RECORD_NOT_FOUND (never 409 existence leak)
    await assert.rejects(
      () => tasks.repository.update(eastUser, t2.id, { status: 'done' }, 999),
      (err: unknown) => err instanceof DomainEntityError && err.statusCode === 404 && err.code === 'RECORD_NOT_FOUND',
    );

    // Attempting to move record outside caller's RLS scope fails with 403 FORBIDDEN
    await assert.rejects(
      () => tasks.repository.update(eastUser, t1.id, { owner_dept_id: 'dept_west' }, 2),
      (err: unknown) => err instanceof DomainEntityError && err.statusCode === 403 && err.code === 'FORBIDDEN',
    );

    // Soft delete with stale version -> 409; valid version -> deleted_at set and excluded from list
    await assert.rejects(
      () => tasks.repository.softDelete(eastUser, t1.id, 1),
      (err: unknown) => err instanceof DomainEntityError && err.statusCode === 409 && err.code === 'VERSION_CONFLICT',
    );
    clockMs += 1_000;
    const delRes = await tasks.repository.softDelete(eastUser, t1.id, 2);
    assert.equal(delRes.deleted, true);
    assert.equal(delRes.version, 3);
    assert.equal(await tasks.repository.getById(eastUser, t1.id), null);
    assert.equal((await tasks.repository.list(eastUser)).total, 1);

    // Restore brings record back and bumps version
    clockMs += 1_000;
    const restored = await tasks.repository.restore(eastUser, t1.id);
    assert.equal(restored.deleted_at, null);
    assert.equal(restored.version, 4);
    assert.equal((await tasks.repository.list(eastUser)).total, 2);

    // Outbox events emitted for every lifecycle transition
    const pendingEvents = await outbox.listByStatus('pending', 50);
    const eventTypes = pendingEvents.map((e) => e.eventType);
    assert.ok(eventTypes.includes('ops.task.created'));
    assert.ok(eventTypes.includes('ops.task.updated'));
    assert.ok(eventTypes.includes('ops.task.deleted'));
    assert.ok(eventTypes.includes('ops.task.restored'));
  });

  test('PostgreSQL mode pushes V3 RLS SQL WHERE, filters, ILIKE search, sort, pagination, optimistic locking, and transactional outbox SQL', async () => {
    const queries: Array<{ readonly sql: string; readonly params: readonly unknown[]; readonly inTx: boolean }> = [];
    let txCount = 0;

    const sampleRow = {
      id: 'tasks_pg_1',
      title: 'PG Account Audit',
      status: 'open',
      priority: 1,
      owner_dept_id: 'dept_east',
      owner_user_id: 'u_east',
      due_date: '2026-12-31',
      is_urgent: true,
      tags_json: ['finance'],
      version: 1,
      deleted_at: null,
      created_at: new Date('2026-12-31T08:00:00.000Z'),
      updated_at: new Date('2026-12-31T08:00:00.000Z'),
      created_by: 'u_east',
      updated_by: 'u_east',
    };

    let simulateVersionConflict = false;

    const makeExecutor = (inTx: boolean): DomainSqlExecutor => ({
      async query<Row = Record<string, unknown>>(
        sql: string,
        params: readonly unknown[] = [],
      ): Promise<DomainSqlQueryResult<Row>> {
        queries.push({ sql, params: [...params], inTx });
        if (sql.includes('INSERT INTO domain_oltp.event_outbox')) {
          return {
            rows: [
              {
                outbox_id: 'obx_1',
                event_id: String(params[1] ?? 'evt_1'),
                domain_id: String(params[2] ?? 'ops-app'),
                event_type: String(params[3] ?? 'ops.task.created'),
                source: String(params[4] ?? 'domain:ops-app'),
                aggregate_type: params[5] ?? null,
                aggregate_id: params[6] ?? null,
                actor_user_id: params[7] ?? null,
                payload_json: {},
                metadata_json: {},
                status: 'pending',
                attempts: 0,
                max_attempts: 5,
                next_attempt_at: '2026-12-31T08:00:00.000Z',
                locked_at: null,
                locked_by: null,
                last_error: null,
                occurred_at: '2026-12-31T08:00:00.000Z',
                created_at: '2026-12-31T08:00:00.000Z',
                dispatched_at: null,
              } as unknown as Row,
            ],
            rowCount: 1,
          };
        }
        if (sql.startsWith('SELECT pg_notify')) {
          return { rows: [], rowCount: 1 };
        }
        if (sql.startsWith('SELECT COUNT(*)::int AS total')) {
          return { rows: [{ total: 1 } as unknown as Row], rowCount: 1 };
        }
        if (sql.startsWith('SELECT * FROM "domain_ops"."tasks"')) {
          return { rows: [sampleRow as unknown as Row], rowCount: 1 };
        }
        if (sql.startsWith('INSERT INTO "domain_ops"."tasks"')) {
          return { rows: [sampleRow as unknown as Row], rowCount: 1 };
        }
        if (sql.startsWith('UPDATE "domain_ops"."tasks"')) {
          if (simulateVersionConflict) {
            return { rows: [], rowCount: 0 };
          }
          return {
            rows: [{ ...sampleRow, status: 'done', version: 2 } as unknown as Row],
            rowCount: 1,
          };
        }
        if (sql.startsWith('SELECT "id", "version" FROM "domain_ops"."tasks"')) {
          return { rows: [{ id: 'tasks_pg_1', version: 5 } as unknown as Row], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
      async withTransaction<T>(fn: (tx: DomainSqlExecutor) => Promise<T>): Promise<T> {
        txCount += 1;
        return fn(makeExecutor(true));
      },
    });

    const pgDb = makeExecutor(false);
    const tasks = createTaskEntity({ outboxEventPrefix: 'ops.task' });
    const eastCtx = makeEntityContext({
      userId: 'u_east',
      deptId: 'dept_east',
      allowedDepts: ['dept_east'],
      domainDb: pgDb,
    });

    // 1. list() pushes V3 RLS SQL WHERE + filters + ILIKE search + ORDER BY + LIMIT/OFFSET directly into SQL
    const listed = await tasks.repository.list(eastCtx, {
      filters: { status: 'open', is_urgent: true },
      search: 'Audit_50%',
      sortBy: 'priority',
      sortDir: 'asc',
      limit: 25,
      offset: 10,
    });
    assert.equal(listed.storageMode, 'postgres');
    assert.equal(listed.total, 1);
    assert.equal(listed.items.length, 1);
    assert.equal(listed.items[0]?.created_at, '2026-12-31T08:00:00.000Z');

    const countQuery = queries.find((q) => q.sql.startsWith('SELECT COUNT(*)::int AS total'));
    const selectQuery = queries.find((q) => q.sql.startsWith('SELECT * FROM "domain_ops"."tasks"'));
    assert.ok(countQuery, 'Expected SQL COUNT query');
    assert.ok(selectQuery, 'Expected SQL SELECT query');
    assert.match(selectQuery.sql, /"deleted_at" IS NULL/);
    assert.match(selectQuery.sql, /"owner_dept_id"/);
    assert.match(selectQuery.sql, /"status" = \$\d+/);
    assert.match(selectQuery.sql, /"is_urgent" = \$\d+/);
    assert.match(selectQuery.sql, /CAST\("title" AS TEXT\) ILIKE \$\d+ ESCAPE '\\'/);
    assert.match(selectQuery.sql, /ORDER BY "priority" ASC LIMIT \$\d+ OFFSET \$\d+/);
    assert.ok(selectQuery.params.includes('%Audit\\_50\\%%'), 'Search LIKE wildcards must be escaped');
    assert.ok(
      selectQuery.params.some(
        (p) => p === 'dept_east' || (Array.isArray(p) && p.includes('dept_east')),
      ),
      `V3 RLS dept value must be parameterized (got params=${JSON.stringify(selectQuery.params)})`,
    );

    // 2. create() runs INSERT + domain_oltp.event_outbox inside the SAME DB transaction
    queries.length = 0;
    const created = await tasks.repository.create(eastCtx, {
      title: 'PG Account Audit',
      status: 'open',
      priority: 1,
      owner_dept_id: 'dept_east',
      owner_user_id: 'u_east',
      tags_json: ['finance'],
    });
    assert.equal(created.id, 'tasks_pg_1');
    assert.equal(txCount, 1);
    assert.ok(queries.some((q) => q.inTx && q.sql.startsWith('INSERT INTO "domain_ops"."tasks"')));
    assert.ok(queries.some((q) => q.inTx && q.sql.includes('INSERT INTO domain_oltp.event_outbox')));

    // 3. update() with stale version disambiguates 409 VERSION_CONFLICT in SQL
    simulateVersionConflict = true;
    await assert.rejects(
      () => tasks.repository.update(eastCtx, 'tasks_pg_1', { status: 'done' }, 1),
      (err: unknown) => err instanceof DomainEntityError && err.statusCode === 409 && err.code === 'VERSION_CONFLICT',
    );
  });

  test('HTTP registerRoutes integrates with router.typedRoute, GET /api/openapi.json, CSRF, V3 RBAC/RLS, and neutral error codes', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'entity-kit-http-'));
    try {
      const tasks = createTaskEntity({ outboxEventPrefix: 'ops.task' });

      const cerbosBundle: DomainCerbosPolicyBundle = {
        domainId: 'ops-app',
        defaultMenus: ['tasks'],
        policies: [],
      };

      const domainExtension: ApiDomainExtension = {
        domainId: 'ops-app',
        slices: [],
        mcpTools: tasks.createMcpTools(),
        cerbos: cerbosBundle,
        permissionsCatalog: SAMPLE_CATALOG,
        registerRoutes: (router) => {
          tasks.registerRoutes(router, '/tasks');
        },
      };

      const authConfig = resolveAuthConfigFromEnv({
        AUTH_SESSION_SECRET: TEST_SECRET,
        AUTH_ALLOWED_ORIGINS: ALLOWED_ORIGIN,
        AUTH_PROVIDER: 'mock',
      });
      const controlPlaneStore = new InMemoryControlPlaneStore();
      const server = createPlatformServer({
        domainExtension,
        lakeRoot: tmpDir,
        env: { APP_ENV: 'development' },
        auth: { config: authConfig },
        controlPlane: { store: controlPlaneStore },
      });

      await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
      const addr = server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      try {
        // 1. OpenAPI 3.1 includes all 6 CRUD + restore routes automatically
        const openApiRes = await fetch(`${baseUrl}/api/openapi.json`);
        assert.equal(openApiRes.status, 200);
        const doc = (await openApiRes.json()) as {
          readonly paths: Record<string, Record<string, unknown>>;
        };
        assert.ok(doc.paths['/api/domain/tasks']?.get, 'GET /api/domain/tasks in OpenAPI');
        assert.ok(doc.paths['/api/domain/tasks']?.post, 'POST /api/domain/tasks in OpenAPI');
        assert.ok(doc.paths['/api/domain/tasks/{id}']?.get, 'GET /api/domain/tasks/{id} in OpenAPI');
        assert.ok(doc.paths['/api/domain/tasks/{id}']?.patch, 'PATCH /api/domain/tasks/{id} in OpenAPI');
        assert.ok(doc.paths['/api/domain/tasks/{id}']?.delete, 'DELETE /api/domain/tasks/{id} in OpenAPI');
        assert.ok(
          doc.paths['/api/domain/tasks/{id}/restore']?.post,
          'POST /api/domain/tasks/{id}/restore in OpenAPI',
        );

        // 2. Unauthenticated request is rejected (401)
        const unauthRes = await fetch(`${baseUrl}/api/domain/tasks`);
        assert.equal(unauthRes.status, 401);

        // 3. Login as mock admin
        const loginRes = await fetch(`${baseUrl}/api/auth/mock/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: ALLOWED_ORIGIN },
          body: JSON.stringify({ personaId: 'synth-admin' }),
        });
        assert.equal(loginRes.status, 200);
        const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;

        // 4. CSRF check enforced on POST without Origin header
        const csrfFailRes = await fetch(`${baseUrl}/api/domain/tasks`, {
          method: 'POST',
          headers: { cookie, 'content-type': 'application/json' },
          body: JSON.stringify({
            title: 'No Origin',
            owner_dept_id: 'dept_east',
            owner_user_id: 'u_admin',
          }),
        });
        assert.equal(csrfFailRes.status, 403);
        assert.equal(((await csrfFailRes.json()) as { code: string }).code, 'INVALID_CSRF_ORIGIN');

        // 5. POST create -> 201
        const createRes = await fetch(`${baseUrl}/api/domain/tasks`, {
          method: 'POST',
          headers: { cookie, origin: ALLOWED_ORIGIN, 'content-type': 'application/json' },
          body: JSON.stringify({
            title: 'Prepare Quarterly Close',
            status: 'open',
            priority: 1,
            owner_dept_id: 'dept_east',
            owner_user_id: 'u_admin',
          }),
        });
        assert.equal(createRes.status, 201);
        const createdBody = (await createRes.json()) as { ok: true; item: { id: string; version: number } };
        const id = createdBody.item.id;
        assert.equal(createdBody.item.version, 1);

        // 6. GET list with filter & search
        const listRes = await fetch(
          `${baseUrl}/api/domain/tasks?status=open&search=Quarterly&sortBy=priority&sortDir=asc`,
          { headers: { cookie } },
        );
        assert.equal(listRes.status, 200);
        const listBody = (await listRes.json()) as { ok: true; total: number; items: readonly { id: string }[] };
        assert.equal(listBody.total, 1);
        assert.equal(listBody.items[0]?.id, id);

        // 7. Invalid filter column -> 400 INVALID_REQUEST
        const badFilterRes = await fetch(`${baseUrl}/api/domain/tasks?tags_json=foo`, {
          headers: { cookie },
        });
        assert.equal(badFilterRes.status, 400);
        assert.equal(((await badFilterRes.json()) as { code: string }).code, 'INVALID_REQUEST');

        // 8. PATCH with If-Match header & version conflict -> 409 VERSION_CONFLICT
        const patchOkRes = await fetch(`${baseUrl}/api/domain/tasks/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          headers: {
            cookie,
            origin: ALLOWED_ORIGIN,
            'content-type': 'application/json',
            'if-match': '"1"',
          },
          body: JSON.stringify({ status: 'in_progress' }),
        });
        assert.equal(patchOkRes.status, 200);
        const patched = (await patchOkRes.json()) as { ok: true; item: { version: number; status: string } };
        assert.equal(patched.item.version, 2);
        assert.equal(patched.item.status, 'in_progress');

        const patchConflictRes = await fetch(`${baseUrl}/api/domain/tasks/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          headers: { cookie, origin: ALLOWED_ORIGIN, 'content-type': 'application/json' },
          body: JSON.stringify({ status: 'done', expectedVersion: 1 }),
        });
        assert.equal(patchConflictRes.status, 409);
        assert.equal(((await patchConflictRes.json()) as { code: string }).code, 'VERSION_CONFLICT');

        // 9. DELETE soft-delete + 404 RECORD_NOT_FOUND + POST restore
        const delRes = await fetch(
          `${baseUrl}/api/domain/tasks/${encodeURIComponent(id)}?expectedVersion=2`,
          {
            method: 'DELETE',
            headers: { cookie, origin: ALLOWED_ORIGIN },
          },
        );
        assert.equal(delRes.status, 200);

        const getDeletedRes = await fetch(`${baseUrl}/api/domain/tasks/${encodeURIComponent(id)}`, {
          headers: { cookie },
        });
        assert.equal(getDeletedRes.status, 404);
        assert.equal(((await getDeletedRes.json()) as { code: string }).code, 'RECORD_NOT_FOUND');

        const restoreRes = await fetch(
          `${baseUrl}/api/domain/tasks/${encodeURIComponent(id)}/restore`,
          {
            method: 'POST',
            headers: { cookie, origin: ALLOWED_ORIGIN },
          },
        );
        assert.equal(restoreRes.status, 200);
        const restoredBody = (await restoreRes.json()) as { ok: true; item: { version: number; deleted_at: null } };
        assert.equal(restoredBody.item.version, 4);
        assert.equal(restoredBody.item.deleted_at, null);
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('createMcpTools registers cleanly in McpToolRegistry and enforces V3 actions + RLS', async () => {
    const tasks = createTaskEntity({ mcp: { enabled: true, toolPrefix: 'ops_tasks' } });
    const tools = tasks.createMcpTools();
    assert.deepEqual(
      tools.map((t) => ({ name: t.name, readOnly: t.readOnly, requiredAction: t.requiredAction })),
      [
        { name: 'ops_tasks_list', readOnly: true, requiredAction: undefined },
        { name: 'ops_tasks_get', readOnly: true, requiredAction: undefined },
        { name: 'ops_tasks_create', readOnly: false, requiredAction: 'create' },
        { name: 'ops_tasks_update', readOnly: false, requiredAction: 'update' },
        { name: 'ops_tasks_delete', readOnly: false, requiredAction: 'delete' },
      ],
    );

    const registry = createMcpToolRegistry(
      { domainId: 'ops-app', mcpTools: tools },
      { includeStarterTools: false },
    );
    assert.equal(registry.list().length, 5);

    const disabledTasks = createTaskEntity({ mcp: { enabled: false } });
    assert.equal(disabledTasks.createMcpTools().length, 0);

    const mcpCtx: McpToolExecutionContext = {
      domainId: 'ops-app',
      dataVersion: 'oltp',
      principal: {
        id: 'u_east',
        roles: ['platform_user'],
        attr: {
          status: 'active',
          env: 'dev',
          is_synthetic: true,
          primary_dept_id: 'dept_east',
          dept_ids: ['dept_east'],
          ancestor_dept_ids: [],
          allowed_dept_ids: ['dept_east'],
          allowed_agg_dept_ids: ['dept_east'],
          allowed_menus: ['tasks'],
          delegated_user_ids: [],
          allowed_project_ids: [],
          allow_detail_drilldown: true,
          perm_version: 1,
          security_epoch: 1,
          custom: {},
        },
      },
      whereSql: '1 = 1',
      whereParams: [],
      maxRows: 50,
      effectivePermissions: makeEntityContext({
        userId: 'u_east',
        deptId: 'dept_east',
        allowedDepts: ['dept_east'],
      }).effectivePermissions,
      domainDb: null,
      readSliceRows: () => [],
    };

    const createTool = registry.get('ops_tasks_create')!;
    const listTool = registry.get('ops_tasks_list')!;
    const created = (await createTool.execute!(
      {
        title: 'MCP Created Task',
        owner_dept_id: 'dept_east',
        owner_user_id: 'u_east',
      },
      mcpCtx,
    )) as { item: { id: string } };
    assert.ok(created.item.id);

    const listed = (await listTool.execute!({ search: 'MCP Created' }, mcpCtx)) as {
      total: number;
      items: readonly { id: string }[];
    };
    assert.equal(listed.total, 1);
    assert.equal(listed.items[0]?.id, created.item.id);
  });
});
