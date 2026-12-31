import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  ApiDomainExtension,
  ColumnWhitelist,
  DomainCerbosPolicyBundle,
  DomainPermissionsCatalog,
  IdentityOrgProvider,
  OrgDepartmentNode,
  OrgUserNode,
  PermissionsPolicyConfig,
  SavedViewsListResponse,
  SavedViewUpsertResponse,
} from '@local-bi/contracts';
import {
  ControlPlaneOrgDirectoryBridge,
  FileControlPlaneStore,
  InMemoryControlPlaneStore,
  PostgresControlPlaneStore,
  SavedViewNotFoundError,
  SavedViewOwnershipError,
  createControlPlaneStoreFromConfig,
  createDefaultPermissionsConfig,
  createMockIdentityProvider,
  createPgPoolExecutor,
  createPlatformServer,
  loadControlPlaneMigrations,
  reconcileOrgSnapshotIntoControlPlane,
  redactPostgresUrl,
  resolveAuthConfigFromEnv,
  runOrgSyncCli,
  verifyPostgresControlPlaneReadiness,
  type ControlPlaneStore,
  type NodePgClientLike,
  type NodePgPoolLike,
} from '../src/index.ts';

const TEST_SECRET = 'cbi113-control-plane-test-secret-0123456789abcdef';
const ORIGIN = 'http://127.0.0.1:3000';

const SAMPLE_CATALOG: DomainPermissionsCatalog = {
  pages: [
    { id: 'overview', label: { zh: '概览', en: 'Overview' }, group: 'overview', alwaysIncluded: true },
    { id: 'items', label: { zh: '明细', en: 'Items' }, group: 'core' },
  ],
  departmentOptions: [],
  variables: [],
  dataSources: [
    {
      key: 'ledger_row',
      label: { zh: '台账', en: 'Ledger' },
      description: { zh: '台账明细', en: 'Ledger detail' },
      targetKinds: ['ledger_row'],
      sliceNames: ['summary_cube'],
    },
  ],
};

const SAMPLE_WHITELIST: ColumnWhitelist = {
  ledger_row: {
    owner_dept_id: { col: 'attribution_dept', duckdbType: 'VARCHAR' },
    is_synthetic: { col: 'is_synthetic', duckdbType: 'BOOLEAN' },
  },
};

function createTestExtension(domainId: string): ApiDomainExtension {
  const cerbos: DomainCerbosPolicyBundle = {
    domainId,
    defaultMenus: ['overview'],
    policies: [
      {
        id: `${domainId}.ledger_row`,
        kind: 'resource',
        resource: 'ledger_row',
        version: 'default',
        layer: 'layer2_row',
        rules: [
          {
            id: 'allow-admin',
            actions: ['*'],
            effect: 'EFFECT_ALLOW',
            roles: ['platform_admin'],
            condition: { kind: 'principal_attr_eq', attr: 'status', value: 'active' },
          },
          {
            id: 'allow-user',
            actions: ['view_detail'],
            effect: 'EFFECT_ALLOW',
            roles: ['platform_user'],
            condition: { kind: 'principal_attr_eq', attr: 'status', value: 'active' },
          },
        ],
      },
    ],
  };
  return {
    domainId,
    slices: [
      {
        name: 'summary_cube',
        lakeArtifact: 'ads/summary_cube.json',
        wave: 1,
        cerbosResource: 'bi_dashboard',
        cerbosAction: 'view_agg_cube',
        targetKind: 'ledger_row',
        orderBy: ['biz_month'],
      },
    ],
    columnWhitelists: SAMPLE_WHITELIST,
    drilldownConfig: {
      lakeGlob: 'dwd/biz_month=*/part-*.json',
      searchDocColumn: '_search_doc',
      defaultOrderBy: 'biz_date DESC',
    },
    mcpTools: [
      {
        name: 'query_summary',
        description: 'Read summary metrics',
        readOnly: true,
        sliceName: 'summary_cube',
        inputSchema: { type: 'object', properties: {} },
      },
    ],
    cerbos,
  };
}

function seedLake(lakeRoot: string, domainId: string, version = '2026-12-17-001'): void {
  const domainDir = join(lakeRoot, domainId);
  const versionDir = join(domainDir, 'lake', `v=${version}`);
  mkdirSync(join(versionDir, 'ads'), { recursive: true });
  writeFileSync(
    join(domainDir, 'current-pointer.json'),
    JSON.stringify({
      domainId,
      activeVersion: version,
      previousVersion: null,
      switchedAt: '2026-12-17T00:00:00.000Z',
      manifestPath: `lake/v=${version}/release-manifest.json`,
      isSynthetic: true,
    }),
  );
  writeFileSync(
    join(versionDir, 'release-manifest.json'),
    JSON.stringify({
      domainId,
      dataVersion: version,
      generatedAt: '2026-12-17T00:00:00.000Z',
      artifacts: [],
    }),
  );
  writeFileSync(
    join(versionDir, 'ads', 'summary_cube.json'),
    JSON.stringify({ rows: [{ biz_month: '2026-12', metric_value: 100 }] }),
  );
}

interface FakeNodePgState {
  migrations: Map<string, string>;
  tables: Set<string>;
  epoch: {
    id: number;
    global_epoch: number;
    mcp_enabled: boolean;
    kill_switch_active: boolean;
    policy_revision: number;
    session_revision?: number;
    org_revision?: number;
    triggered_by: string | null;
    reason: string | null;
    updated_at: string;
  } | null;
  departments: Map<string, Record<string, unknown>>;
  users: Map<string, Record<string, unknown>>;
  cursors: Map<string, Record<string, unknown>>;
  eventDedup: Set<string>;
  permissionsConfigs: Map<string, Record<string, unknown>>;
  userRoleAssignments: Map<string, Record<string, unknown>>;
  loginAllowlist: Map<string, Record<string, unknown>>;
  savedViews: Map<string, Record<string, unknown>>;
}

function cloneFakePgState(s: FakeNodePgState): FakeNodePgState {
  return {
    migrations: new Map(s.migrations),
    tables: new Set(s.tables),
    epoch: s.epoch ? { ...s.epoch } : null,
    departments: new Map(Array.from(s.departments.entries(), ([k, v]) => [k, structuredClone(v)])),
    users: new Map(Array.from(s.users.entries(), ([k, v]) => [k, structuredClone(v)])),
    cursors: new Map(Array.from(s.cursors.entries(), ([k, v]) => [k, structuredClone(v)])),
    eventDedup: new Set(s.eventDedup),
    permissionsConfigs: new Map(
      Array.from(s.permissionsConfigs.entries(), ([k, v]) => [k, structuredClone(v)]),
    ),
    userRoleAssignments: new Map(
      Array.from(s.userRoleAssignments.entries(), ([k, v]) => [k, structuredClone(v)]),
    ),
    loginAllowlist: new Map(
      Array.from(s.loginAllowlist.entries(), ([k, v]) => [k, structuredClone(v)]),
    ),
    savedViews: new Map(Array.from(s.savedViews.entries(), ([k, v]) => [k, structuredClone(v)])),
  };
}

class FakeNodePgPool implements NodePgPoolLike {
  state: FakeNodePgState;
  readonly executedSql: string[] = [];
  ended = false;
  releasedCount = 0;
  readonly releaseArgs: Array<Error | boolean | undefined> = [];
  readonly errorListeners: Array<(err: Error) => void> = [];
  failNextRollback = false;
  private seq = 1;

  constructor(options: { readonly seededSchema?: boolean } = {}) {
    const seeded = options.seededSchema ?? true;
    const defaultTables = [
      'control.schema_migrations',
      'auth.auth_security_epoch',
      'auth.org_department',
      'auth.org_user',
      'auth.auth_session',
      'auth.auth_oauth_transaction',
      'control.permissions_policy_config',
      'control.user_role_assignments',
      'control.login_allowlist',
      'control.saved_views',
      'control.data_release_pointer',
    ];
    this.state = {
      migrations: new Map(seeded ? [['0010_roles_saved_views_domain_and_normalize_permissions', 'seed']] : []),
      tables: new Set(seeded ? defaultTables : []),
      epoch: seeded
        ? {
            id: 1,
            global_epoch: 1,
            mcp_enabled: true,
            kill_switch_active: false,
            policy_revision: 1,
            triggered_by: null,
            reason: null,
            updated_at: '2026-12-17T00:00:00.000Z',
          }
        : null,
      departments: new Map(),
      users: new Map(),
      cursors: new Map(),
      eventDedup: new Set(),
      permissionsConfigs: new Map(),
      userRoleAssignments: new Map(),
      loginAllowlist: new Map(),
      savedViews: new Map(),
    };
  }

  private nextIso(): string {
    const ts = new Date(Date.UTC(2026, 11, 17, 1, 0, 0) + this.seq * 1000).toISOString();
    this.seq += 1;
    return ts;
  }

  private runQueryOnState(
    st: FakeNodePgState,
    sql: string,
    values: unknown[] = [],
  ): { readonly rows: unknown[]; readonly rowCount: number } {
    const norm = sql.replace(/\s+/g, ' ').trim();
    this.executedSql.push(norm);

    if (norm === 'BEGIN' || norm === 'COMMIT' || norm === 'ROLLBACK') {
      return { rows: [], rowCount: 0 };
    }
    if (norm === 'SELECT 1 AS ok;') {
      return { rows: [{ ok: 1 }], rowCount: 1 };
    }
    if (norm.startsWith('SELECT to_regclass($1) AS rel')) {
      const tbl = String(values[0]);
      return { rows: [{ rel: st.tables.has(tbl) ? tbl : null }], rowCount: 1 };
    }
    if (norm.startsWith('SELECT id FROM auth.auth_security_epoch WHERE id = 1')) {
      return { rows: st.epoch ? [{ id: 1 }] : [], rowCount: st.epoch ? 1 : 0 };
    }
    if (norm.startsWith('SELECT COUNT(*) AS cnt FROM control.schema_migrations')) {
      return { rows: [{ cnt: st.migrations.size }], rowCount: 1 };
    }
    if (
      norm.startsWith('CREATE SCHEMA') ||
      norm.startsWith('CREATE TABLE') ||
      norm.includes('CREATE TABLE IF NOT EXISTS') ||
      norm.includes('ALTER TABLE') ||
      norm.includes('CREATE ROLE')
    ) {
      for (const m of norm.matchAll(/CREATE TABLE IF NOT EXISTS\s+([a-z_]+\.[a-z_]+)/g)) {
        st.tables.add(m[1]!);
      }
      if (norm.includes('INSERT INTO auth.auth_security_epoch') && !st.epoch) {
        st.epoch = {
          id: 1,
          global_epoch: 1,
          mcp_enabled: true,
          kill_switch_active: false,
          policy_revision: 1,
          session_revision: 1,
          org_revision: 1,
          triggered_by: null,
          reason: null,
          updated_at: this.nextIso(),
        };
      }
      return { rows: [], rowCount: 0 };
    }
    if (norm.startsWith('SELECT version, checksum FROM control.schema_migrations')) {
      const rows = Array.from(st.migrations.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([version, checksum]) => ({ version, checksum }));
      return { rows, rowCount: rows.length };
    }
    if (norm.startsWith('INSERT INTO control.schema_migrations')) {
      const version = String(values[0]);
      if (!st.migrations.has(version)) {
        st.migrations.set(version, String(values[1]));
      }
      return { rows: [], rowCount: 1 };
    }
    if (norm.startsWith('SELECT global_epoch, mcp_enabled')) {
      return { rows: st.epoch ? [{ ...st.epoch }] : [], rowCount: st.epoch ? 1 : 0 };
    }
    if (norm.startsWith('UPDATE auth.auth_security_epoch SET policy_revision = policy_revision + 1')) {
      if (!st.epoch) return { rows: [], rowCount: 0 };
      st.epoch.policy_revision += 1;
      st.epoch.triggered_by = values[0] !== undefined ? (values[0] as string | null) : null;
      if (values[1] !== null && values[1] !== undefined) st.epoch.reason = String(values[1]);
      st.epoch.updated_at = this.nextIso();
      return { rows: [{ ...st.epoch }], rowCount: 1 };
    }
    if (norm.startsWith('UPDATE auth.auth_security_epoch SET session_revision = session_revision + 1')) {
      if (!st.epoch) return { rows: [], rowCount: 0 };
      st.epoch.session_revision = (st.epoch.session_revision ?? 1) + 1;
      st.epoch.updated_at = this.nextIso();
      return { rows: [{ ...st.epoch }], rowCount: 1 };
    }
    if (norm.startsWith('UPDATE auth.auth_security_epoch SET org_revision = org_revision + 1')) {
      if (!st.epoch) return { rows: [], rowCount: 0 };
      st.epoch.org_revision = (st.epoch.org_revision ?? 1) + 1;
      st.epoch.updated_at = this.nextIso();
      return { rows: [{ ...st.epoch }], rowCount: 1 };
    }

    // Permissions policy & normalized tables
    if (norm.includes('FROM control.permissions_policy_config WHERE domain_id = $1')) {
      const row = st.permissionsConfigs.get(String(values[0]));
      return { rows: row ? [structuredClone(row)] : [], rowCount: row ? 1 : 0 };
    }
    if (norm.startsWith('INSERT INTO control.permissions_policy_config')) {
      const domainId = String(values[0]);
      const row = {
        domain_id: domainId,
        config_json: values[1],
        updated_by: values[2],
        updated_at: values[3],
      };
      st.permissionsConfigs.set(domainId, row);
      return { rows: [structuredClone(row)], rowCount: 1 };
    }
    if (norm.includes('FROM control.user_role_assignments WHERE domain_id = $1')) {
      const domainId = String(values[0]);
      if (norm.startsWith('DELETE')) {
        for (const [k, v] of st.userRoleAssignments.entries()) {
          if (v.domain_id === domainId) st.userRoleAssignments.delete(k);
        }
        return { rows: [], rowCount: 0 };
      }
      const rows = Array.from(st.userRoleAssignments.values())
        .filter((r) => r.domain_id === domainId)
        .sort(
          (a, b) =>
            String(a.user_id).localeCompare(String(b.user_id)) ||
            Number(a.order_index ?? 0) - Number(b.order_index ?? 0) ||
            String(a.role_id).localeCompare(String(b.role_id)),
        );
      return { rows: structuredClone(rows), rowCount: rows.length };
    }
    if (norm.startsWith('INSERT INTO control.user_role_assignments')) {
      const domainId = String(values[0]);
      const userId = String(values[1]);
      const roleId = String(values[2]);
      const row = {
        domain_id: domainId,
        user_id: userId,
        role_id: roleId,
        order_index: Number(values[3] ?? 0),
        assigned_by: values[4],
        assigned_at: values[5],
      };
      st.userRoleAssignments.set(`${domainId}\u0000${userId}\u0000${roleId}`, row);
      return { rows: [structuredClone(row)], rowCount: 1 };
    }
    if (norm.includes('FROM control.login_allowlist WHERE domain_id = $1')) {
      const domainId = String(values[0]);
      if (norm.startsWith('DELETE')) {
        for (const [k, v] of st.loginAllowlist.entries()) {
          if (v.domain_id === domainId) st.loginAllowlist.delete(k);
        }
        return { rows: [], rowCount: 0 };
      }
      const rows = Array.from(st.loginAllowlist.values())
        .filter((r) => r.domain_id === domainId)
        .sort(
          (a, b) =>
            String(a.entry_type).localeCompare(String(b.entry_type)) ||
            String(a.entry_value).localeCompare(String(b.entry_value)),
        );
      return { rows: structuredClone(rows), rowCount: rows.length };
    }
    if (norm.startsWith('INSERT INTO control.login_allowlist')) {
      const domainId = String(values[0]);
      const entryType = String(values[1]);
      const entryValue = String(values[2]);
      const row = {
        domain_id: domainId,
        entry_type: entryType,
        entry_value: entryValue,
        created_by: values[3],
        created_at: values[4],
      };
      st.loginAllowlist.set(`${domainId}\u0000${entryType}\u0000${entryValue}`, row);
      return { rows: [structuredClone(row)], rowCount: 1 };
    }

    // Saved views with domain_id
    if (norm.startsWith('SELECT COALESCE(MAX(order_index), -1) + 1 AS next_order FROM control.saved_views')) {
      const domainId = String(values[0]);
      const userId = String(values[1]);
      const scope = String(values[2]);
      const excludeId = String(values[3]);
      let maxOrder = -1;
      for (const row of st.savedViews.values()) {
        if (
          (row.domain_id ?? 'default') === domainId &&
          row.user_id === userId &&
          row.scope === scope &&
          row.id !== excludeId
        ) {
          maxOrder = Math.max(maxOrder, Number(row.order_index));
        }
      }
      return { rows: [{ next_order: maxOrder + 1 }], rowCount: 1 };
    }
    if (norm.startsWith('SELECT') && norm.includes('FROM control.saved_views')) {
      if (norm.includes('WHERE domain_id = $1 AND id = ANY($2::text[])')) {
        const domainId = String(values[0]);
        const ids = Array.isArray(values[1]) ? values[1].map(String) : [];
        const rows = ids.map((id) => st.savedViews.get(`${domainId}\u0000${id}`)).filter(Boolean);
        return { rows: structuredClone(rows), rowCount: rows.length };
      }
      if (norm.includes('WHERE id = ANY($1::text[])')) {
        const ids = Array.isArray(values[0]) ? values[0].map(String) : [];
        const rows = ids
          .map((id) => Array.from(st.savedViews.values()).find((r) => r.id === id))
          .filter(Boolean);
        return { rows: structuredClone(rows), rowCount: rows.length };
      }
      if (norm.includes('WHERE domain_id = $1 AND id = $2')) {
        const row = st.savedViews.get(`${String(values[0])}\u0000${String(values[1])}`);
        return { rows: row ? [structuredClone(row)] : [], rowCount: row ? 1 : 0 };
      }
      if (norm.includes('WHERE id = $1 AND domain_id = $2')) {
        const row = st.savedViews.get(`${String(values[1])}\u0000${String(values[0])}`);
        return { rows: row ? [structuredClone(row)] : [], rowCount: row ? 1 : 0 };
      }
      if (norm.includes('WHERE id = $1')) {
        const targetId = String(values[0]);
        const row =
          st.savedViews.get(`default\u0000${targetId}`) ??
          Array.from(st.savedViews.values()).find((r) => r.id === targetId);
        return { rows: row ? [structuredClone(row)] : [], rowCount: row ? 1 : 0 };
      }
      const sortRows = (rows: Record<string, unknown>[]) =>
        rows.sort(
          (a, b) =>
            Number(a.order_index) - Number(b.order_index) ||
            String(a.created_at).localeCompare(String(b.created_at)) ||
            String(a.id).localeCompare(String(b.id)),
        );
      if (norm.includes('WHERE domain_id = $1 AND user_id = $2 AND scope = $3')) {
        const rows = sortRows(
          Array.from(st.savedViews.values()).filter(
            (r) =>
              (r.domain_id ?? 'default') === String(values[0]) &&
              r.user_id === String(values[1]) &&
              r.scope === String(values[2]),
          ),
        );
        return { rows: structuredClone(rows), rowCount: rows.length };
      }
      if (norm.includes('WHERE domain_id = $1 AND user_id = $2')) {
        const rows = sortRows(
          Array.from(st.savedViews.values()).filter(
            (r) =>
              (r.domain_id ?? 'default') === String(values[0]) && r.user_id === String(values[1]),
          ),
        );
        return { rows: structuredClone(rows), rowCount: rows.length };
      }
      if (norm.includes('WHERE user_id = $1 AND scope = $2')) {
        const rows = sortRows(
          Array.from(st.savedViews.values()).filter(
            (r) => r.user_id === String(values[0]) && r.scope === String(values[1]),
          ),
        );
        return { rows: structuredClone(rows), rowCount: rows.length };
      }
      if (norm.includes('WHERE user_id = $1')) {
        const rows = sortRows(
          Array.from(st.savedViews.values()).filter((r) => r.user_id === String(values[0])),
        );
        return { rows: structuredClone(rows), rowCount: rows.length };
      }
    }
    if (norm.startsWith('INSERT INTO control.saved_views')) {
      const id = String(values[0]);
      const domainId = String(values[1]);
      const userId = String(values[2]);
      const key = `${domainId}\u0000${id}`;
      const existing = st.savedViews.get(key);
      if (existing && existing.user_id !== userId) {
        return { rows: [], rowCount: 0 };
      }
      const row = {
        id,
        domain_id: domainId,
        user_id: userId,
        scope: String(values[3]),
        name: String(values[4]),
        config_json: typeof values[5] === 'string' ? JSON.parse(values[5]) : values[5],
        order_index: Number(values[6]),
        created_at: existing ? existing.created_at : String(values[7]),
        updated_at: String(values[8]),
      };
      st.savedViews.set(key, row);
      return { rows: [structuredClone(row)], rowCount: 1 };
    }
    if (norm.startsWith('DELETE FROM control.saved_views')) {
      const domainId = String(values[0]);
      const id = String(values[1]);
      const userId = String(values[2]);
      const key = `${domainId}\u0000${id}`;
      const existing = st.savedViews.get(key);
      if (!existing || existing.user_id !== userId) return { rows: [], rowCount: 0 };
      st.savedViews.delete(key);
      return { rows: [], rowCount: 1 };
    }
    if (norm.startsWith('UPDATE control.saved_views SET order_index = $1')) {
      const existing = st.savedViews.get(`${String(values[2])}\u0000${String(values[3])}`);
      if (existing && existing.user_id === String(values[4]) && existing.scope === String(values[5])) {
        existing.order_index = Number(values[0]);
        existing.updated_at = String(values[1]);
        return { rows: [structuredClone(existing)], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }

    // Org directory tables (for org-reconcile Postgres test)
    if (norm.startsWith('INSERT INTO auth.org_department')) {
      const row: Record<string, unknown> = {
        dept_id: values[0],
        external_provider: values[1],
        external_id: values[2],
        dept_name: values[3],
        parent_dept_id: values[4],
        ancestor_ids: values[5],
        is_deleted: values[6],
        unresolved_parent: values[7],
        last_event_ts: values[8],
        last_event_id: values[9],
        department_id: values[10] ?? null,
      };
      st.departments.set(String(row.dept_id), row);
      return { rows: [], rowCount: 1 };
    }
    if (norm.includes('FROM auth.org_department')) {
      const rows = Array.from(st.departments.values()).sort((a, b) =>
        String(a.dept_id).localeCompare(String(b.dept_id)),
      );
      return { rows: structuredClone(rows), rowCount: rows.length };
    }
    if (norm.startsWith('INSERT INTO auth.org_user')) {
      const row: Record<string, unknown> = {
        user_id: values[0],
        external_provider: values[1],
        external_subject_id: values[2],
        display_name: values[3],
        primary_dept_id: values[4],
        dept_ids: values[5],
        ancestor_dept_ids: values[6],
        status: values[7],
        roles: values[8],
        attributes: typeof values[9] === 'string' ? JSON.parse(values[9]) : values[9],
        perm_version: values[10],
        is_synthetic: values[11],
        last_event_ts: values[12],
        last_event_id: values[13],
      };
      st.users.set(String(row.user_id), row);
      return { rows: [], rowCount: 1 };
    }
    if (norm.includes('FROM auth.org_user')) {
      const rows = Array.from(st.users.values()).sort((a, b) =>
        String(a.user_id).localeCompare(String(b.user_id)),
      );
      return { rows: structuredClone(rows), rowCount: rows.length };
    }
    if (norm.startsWith('INSERT INTO auth.org_sync_cursor')) {
      const providerId = String(values[0]);
      st.cursors.set(providerId, {
        provider_id: providerId,
        cursor: values[1],
        watermark_ts: values[2],
        updated_at: values[3],
      });
      return { rows: [], rowCount: 1 };
    }
    if (norm.includes('FROM auth.org_sync_cursor')) {
      if (norm.includes('WHERE provider_id = $1')) {
        const row = st.cursors.get(String(values[0]));
        return { rows: row ? [structuredClone(row)] : [], rowCount: row ? 1 : 0 };
      }
      const rows = Array.from(st.cursors.values());
      return { rows: rows.length > 0 ? [structuredClone(rows[0]!)] : [], rowCount: rows.length > 0 ? 1 : 0 };
    }
    if (norm.startsWith('INSERT INTO auth.org_event_dedup')) {
      st.eventDedup.add(String(values[0]));
      return { rows: [], rowCount: 1 };
    }
    if (norm.includes('FROM auth.org_event_dedup')) {
      const rows = Array.from(st.eventDedup).map((event_id) => ({ event_id }));
      return { rows, rowCount: rows.length };
    }
    if (norm.includes('FROM auth.auth_session') || norm.includes('FROM cerbos_policies.policy') || norm.includes('FROM control.data_release_pointer')) {
      return { rows: [], rowCount: 0 };
    }

    throw new Error(`FakeNodePgPool unhandled SQL: ${norm}`);
  }

  async query(text: string, values?: unknown[]): Promise<{ readonly rows: unknown[]; readonly rowCount: number }> {
    return this.runQueryOnState(this.state, text, values);
  }

  async connect(): Promise<NodePgClientLike> {
    let workingState: FakeNodePgState | null = null;
    const self = this;
    return {
      async query(text: string, values?: unknown[]) {
        const norm = text.trim().toUpperCase();
        if (norm === 'BEGIN') {
          workingState = cloneFakePgState(self.state);
          self.executedSql.push('BEGIN');
          return { rows: [], rowCount: 0 };
        }
        if (norm === 'COMMIT') {
          if (workingState) {
            self.state = workingState;
            workingState = null;
          }
          self.executedSql.push('COMMIT');
          return { rows: [], rowCount: 0 };
        }
        if (norm === 'ROLLBACK') {
          workingState = null;
          self.executedSql.push('ROLLBACK');
          if (self.failNextRollback) {
            self.failNextRollback = false;
            throw new Error('simulated-rollback-disconnect');
          }
          return { rows: [], rowCount: 0 };
        }
        return self.runQueryOnState(workingState ?? self.state, text, values);
      },
      release(err?: Error | boolean) {
        self.releasedCount += 1;
        self.releaseArgs.push(err);
      },
    };
  }

  on(event: 'error', listener: (err: Error) => void): void {
    if (event === 'error') {
      this.errorListeners.push(listener);
    }
  }

  async end(): Promise<void> {
    this.ended = true;
  }
}

async function runDomainSavedViewsParitySuite(store: ControlPlaneStore): Promise<void> {
  // Two domains share the same user and scope without collision
  const alpha1 = await store.upsertSavedView({
    id: 'sv_alpha_1',
    domainId: 'alpha',
    userId: 'u_shared',
    scope: 'favorites',
    name: 'Alpha First',
    config: { app: 'alpha', idx: 1 },
  });
  const alpha2 = await store.upsertSavedView({
    id: 'sv_alpha_2',
    domainId: 'alpha',
    userId: 'u_shared',
    scope: 'favorites',
    name: 'Alpha Second',
    config: { app: 'alpha', idx: 2 },
  });
  const beta1 = await store.upsertSavedView({
    id: 'sv_beta_1',
    domainId: 'beta',
    userId: 'u_shared',
    scope: 'favorites',
    name: 'Beta First',
    config: { app: 'beta', idx: 1 },
  });

  assert.equal(alpha1.domainId, 'alpha');
  assert.equal(alpha1.orderIndex, 0);
  assert.equal(alpha2.orderIndex, 1);
  // Beta orderIndex restarts at 0 within beta domain
  assert.equal(beta1.domainId, 'beta');
  assert.equal(beta1.orderIndex, 0);

  // Scoped listing by domainId
  assert.deepEqual(
    (await store.listSavedViews('u_shared', 'favorites', 'alpha')).map((v) => v.id),
    ['sv_alpha_1', 'sv_alpha_2'],
  );
  assert.deepEqual(
    (await store.listSavedViews('u_shared', 'favorites', 'beta')).map((v) => v.id),
    ['sv_beta_1'],
  );
  // Unfiltered listing returns all domains (backward compatibility)
  assert.equal((await store.listSavedViews('u_shared', 'favorites')).length, 3);

  // Composite PK (domain_id, id): same user & same logical id in alpha and beta coexist cleanly without 403!
  const sharedIdAlpha = await store.upsertSavedView({
    id: 'sv_same_id',
    domainId: 'alpha',
    userId: 'u_shared',
    scope: 'favorites',
    name: 'Alpha Same ID',
    config: { app: 'alpha' },
  });
  const sharedIdBeta = await store.upsertSavedView({
    id: 'sv_same_id',
    domainId: 'beta',
    userId: 'u_shared',
    scope: 'favorites',
    name: 'Beta Same ID',
    config: { app: 'beta' },
  });
  assert.equal(sharedIdAlpha.domainId, 'alpha');
  assert.equal(sharedIdBeta.domainId, 'beta');
  assert.equal((await store.getSavedView('sv_same_id', 'alpha'))?.name, 'Alpha Same ID');
  assert.equal((await store.getSavedView('sv_same_id', 'beta'))?.name, 'Beta Same ID');
  // Cross-user ownership within the SAME domain still throws SavedViewOwnershipError
  await assert.rejects(
    () =>
      store.upsertSavedView({
        id: 'sv_same_id',
        domainId: 'alpha',
        userId: 'u_other',
        scope: 'favorites',
        name: 'Hijack',
        config: {},
      }),
    SavedViewOwnershipError,
  );
  // Deleting sv_same_id in alpha leaves beta's sv_same_id intact
  assert.deepEqual(await store.deleteSavedView('u_shared', 'sv_same_id', 'alpha'), { deleted: true });
  assert.equal(await store.getSavedView('sv_same_id', 'alpha'), null);
  assert.equal((await store.getSavedView('sv_same_id', 'beta'))?.name, 'Beta Same ID');
  assert.deepEqual(await store.deleteSavedView('u_shared', 'sv_same_id', 'beta'), { deleted: true });

  // Cross-domain get/delete/reorder isolation
  assert.equal(await store.getSavedView('sv_beta_1', 'alpha'), null);
  assert.equal((await store.getSavedView('sv_beta_1', 'beta'))?.name, 'Beta First');
  assert.deepEqual(await store.deleteSavedView('u_shared', 'sv_beta_1', 'alpha'), {
    deleted: false,
    reason: 'not_found',
  });
  await assert.rejects(
    () => store.reorderSavedViews('u_shared', 'favorites', ['sv_beta_1'], 'alpha'),
    SavedViewNotFoundError,
  );

  // Reorder within alpha does not disturb beta
  const reorderedAlpha = await store.reorderSavedViews(
    'u_shared',
    'favorites',
    ['sv_alpha_2', 'sv_alpha_1'],
    'alpha',
  );
  assert.deepEqual(
    reorderedAlpha.map((v) => [v.id, v.orderIndex]),
    [
      ['sv_alpha_2', 0],
      ['sv_alpha_1', 1],
    ],
  );
  assert.deepEqual(
    (await store.listSavedViews('u_shared', 'favorites', 'beta')).map((v) => [v.id, v.orderIndex]),
    [['sv_beta_1', 0]],
  );

  // Legacy default-domain row stays intact under copy-on-write when concrete domain writes same id
  const legacyDefault = await store.upsertSavedView({
    id: 'sv_legacy_1',
    userId: 'u_shared',
    scope: 'funnel:items',
    name: 'Legacy View',
    config: { legacy: true },
  });
  assert.equal(legacyDefault.domainId, 'default');
  const upgraded = await store.upsertSavedView({
    id: 'sv_legacy_1',
    domainId: 'alpha',
    userId: 'u_shared',
    scope: 'funnel:items',
    name: 'Upgraded View',
    config: { legacy: false },
  });
  assert.equal(upgraded.domainId, 'alpha');
  assert.equal((await store.getSavedView('sv_legacy_1', 'default'))?.name, 'Legacy View');
  assert.equal((await store.listSavedViews('u_shared', 'funnel:items', 'alpha')).length, 1);
}

async function runNormalizedPermissionsParitySuite(store: ControlPlaneStore): Promise<void> {
  const baseCfg = createDefaultPermissionsConfig(SAMPLE_CATALOG);
  const richCfg: PermissionsPolicyConfig = {
    ...baseCfg,
    userRoleAssignments: {
      u_alice: ['role_analyst', 'platform_admin'],
      u_bob: ['role_viewer'],
    },
    loginAllowlist: {
      mode: 'allowlist',
      allowedUserIds: ['u_alice', 'u_bob'],
      allowedEmails: ['Alice@Example.COM', 'bob@example.com'],
      allowedDeptIds: ['dept_eng', 'dept_fin'],
    },
  };

  const saved = await store.savePermissionsConfig('alpha', richCfg, 'u_admin', 'cbi113-sync');
  // Exact order-preserving parity across Memory, File, and Postgres without masking with .sort()!
  assert.deepEqual(saved.config.userRoleAssignments, {
    u_alice: ['role_analyst', 'platform_admin'],
    u_bob: ['role_viewer'],
  });
  assert.deepEqual(saved.config.loginAllowlist, {
    mode: 'allowlist',
    allowedUserIds: ['u_alice', 'u_bob'],
    allowedEmails: ['alice@example.com', 'bob@example.com'],
    allowedDeptIds: ['dept_eng', 'dept_fin'],
  });

  // Normalized row tables are synced in exact order_index order
  const assignments = await store.listUserRoleAssignments('alpha');
  assert.deepEqual(
    assignments.map((r) => [r.domainId, r.userId, r.roleId, r.orderIndex, r.assignedBy]),
    [
      ['alpha', 'u_alice', 'role_analyst', 0, 'u_admin'],
      ['alpha', 'u_alice', 'platform_admin', 1, 'u_admin'],
      ['alpha', 'u_bob', 'role_viewer', 0, 'u_admin'],
    ],
  );
  const allowlist = await store.listLoginAllowlistEntries('alpha');
  assert.deepEqual(
    allowlist.map((r) => [r.domainId, r.entryType, r.entryValue, r.createdBy]),
    [
      ['alpha', 'dept_id', 'dept_eng', 'u_admin'],
      ['alpha', 'dept_id', 'dept_fin', 'u_admin'],
      ['alpha', 'email', 'alice@example.com', 'u_admin'],
      ['alpha', 'email', 'bob@example.com', 'u_admin'],
      ['alpha', 'user_id', 'u_alice', 'u_admin'],
      ['alpha', 'user_id', 'u_bob', 'u_admin'],
    ],
  );

  // Full config read deep-equals savePermissionsConfig().config identically!
  const reloaded = await store.getPermissionsConfig('alpha');
  assert.ok(reloaded);
  assert.deepEqual(reloaded.userRoleAssignments, saved.config.userRoleAssignments);
  assert.deepEqual(reloaded.loginAllowlist, saved.config.loginAllowlist);
  assert.deepEqual(reloaded.loginAllowlist, {
    mode: 'allowlist',
    allowedUserIds: ['u_alice', 'u_bob'],
    allowedEmails: ['alice@example.com', 'bob@example.com'],
    allowedDeptIds: ['dept_eng', 'dept_fin'],
  });

  // Clearing assignments & allowlist deletes normalized rows and does not resurrect old values
  const clearedCfg: PermissionsPolicyConfig = {
    ...reloaded,
    userRoleAssignments: {},
    loginAllowlist: {
      mode: 'allowlist',
      allowedUserIds: [],
      allowedEmails: [],
      allowedDeptIds: [],
    },
  };
  await store.savePermissionsConfig('alpha', clearedCfg, 'u_admin', 'cbi113-clear');
  assert.deepEqual(await store.listUserRoleAssignments('alpha'), []);
  assert.deepEqual(await store.listLoginAllowlistEntries('alpha'), []);
  const afterClear = await store.getPermissionsConfig('alpha');
  assert.deepEqual(afterClear?.userRoleAssignments, {});
  assert.deepEqual(afterClear?.loginAllowlist, {
    mode: 'allowlist',
    allowedUserIds: [],
    allowedEmails: [],
    allowedDeptIds: [],
  });
}

async function loginMockPersona(
  baseUrl: string,
  personaId: string,
): Promise<{ readonly cookie: string; readonly userId: string }> {
  const res = await fetch(`${baseUrl}/api/auth/mock/login`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ personaId }),
  });
  assert.equal(res.status, 200);
  const setCookies = res.headers.getSetCookie?.() ?? [];
  const cookie = setCookies
    .map((h) => h.split(';', 1)[0]?.trim() ?? '')
    .find((pair) => pair.startsWith('bi_sid='));
  assert.ok(cookie, 'Expected bi_sid cookie');
  const body = (await res.json()) as { readonly user: { readonly userId: string } };
  return { cookie, userId: body.user.userId };
}

describe('CBI-113 (W1-C): Real PG Control Plane Wiring, Role Split, domain_id Isolation & Normalized Permissions', () => {
  test('1. Migration 0010 enforces 3-way role split, revokes bi_readonly writes, adds saved_views.domain_id, and normalizes permissions tables', () => {
    const migrations = loadControlPlaneMigrations();
    const mig0010 = migrations.find(
      (m) => m.fileName === '0010_roles_saved_views_domain_and_normalize_permissions.sql',
    );
    assert.ok(mig0010, 'Expected migration 0010 to be loaded');
    const sql = mig0010.sql;

    // 1. saved_views domain_id isolation + composite PK (domain_id, id) + composite index
    assert.match(sql, /ALTER TABLE control\.saved_views[\s\S]*ADD COLUMN IF NOT EXISTS domain_id TEXT NOT NULL DEFAULT 'default'/);
    assert.match(sql, /ADD CONSTRAINT saved_views_pkey PRIMARY KEY \(domain_id, id\)/);
    assert.match(sql, /CREATE INDEX IF NOT EXISTS idx_saved_views_domain_user_scope_order[\s\S]*ON control\.saved_views \(domain_id, user_id, scope, order_index ASC, created_at ASC\)/);

    // 2. Normalized tables with FKs, PKs, checks, order_index, indexes, and guarded JSONB backfill
    assert.match(sql, /CREATE TABLE IF NOT EXISTS control\.user_role_assignments/);
    assert.match(sql, /order_index INTEGER NOT NULL DEFAULT 0/);
    assert.match(sql, /REFERENCES control\.permissions_policy_config \(domain_id\) ON DELETE CASCADE/);
    assert.match(sql, /PRIMARY KEY \(domain_id, user_id, role_id\)/);
    assert.match(sql, /CREATE TABLE IF NOT EXISTS control\.login_allowlist/);
    assert.match(sql, /CHECK \(entry_type IN \('user_id', 'email', 'dept_id'\)\)/);
    assert.match(sql, /PRIMARY KEY \(domain_id, entry_type, entry_value\)/);
    assert.match(sql, /INSERT INTO control\.user_role_assignments[\s\S]*ON CONFLICT \(domain_id, user_id, role_id\) DO NOTHING/);
    assert.match(sql, /INSERT INTO control\.login_allowlist[\s\S]*ON CONFLICT \(domain_id, entry_type, entry_value\) DO NOTHING/);
    assert.match(sql, /jsonb_typeof\(config_json #> '\{loginAllowlist,allowedUserIds\}'\) = 'array'/);
    assert.match(sql, /jsonb_typeof\(config_json #> '\{loginAllowlist,allowedEmails\}'\) = 'array'/);
    assert.match(sql, /jsonb_typeof\(config_json #> '\{loginAllowlist,allowedDeptIds\}'\) = 'array'/);

    // 3. Role split + bi_readonly write-revocation + secret table exclusion
    assert.match(sql, /CREATE ROLE app_control_rw NOLOGIN/);
    assert.match(sql, /CREATE ROLE app_domain_rw NOLOGIN/);
    assert.match(sql, /CREATE ROLE bi_analytics_ro NOLOGIN/);
    assert.match(
      sql,
      /REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA auth, cerbos_policies, control[\s\S]*FROM bi_readonly, bi_analytics_ro;/,
    );
    assert.match(
      sql,
      /REVOKE ALL PRIVILEGES ON auth\.auth_session, auth\.auth_device_code[\s\S]*FROM bi_analytics_ro, bi_readonly;/,
    );
    assert.match(
      sql,
      /REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA auth, cerbos_policies, control[\s\S]*FROM app_domain_rw;/,
    );
    assert.match(
      sql,
      /REVOKE UPDATE, DELETE, TRUNCATE ON auth\.auth_perm_audit_log[\s\S]*FROM app_control_rw, app_domain_rw, bi_analytics_ro, bi_readonly, etl_writer;/,
    );

    // 4. Domain-agnostic check (zero domain-specific hardcoding)
    const guardrailScript = readFileSync(
      fileURLToPath(new URL('../../../scripts/check-no-prod-leakage.py', import.meta.url)),
      'utf8',
    );
    const termsBlock = /FORBIDDEN_CORE_TERMS\s*=\s*\(([\s\S]*?)\)/.exec(guardrailScript)?.[1] ?? '';
    const forbiddenTerms = Array.from(termsBlock.matchAll(/"([^"]+)"/g), (m) => m[1]!);
    const lowered = sql.toLowerCase();
    for (const term of forbiddenTerms) {
      assert.equal(lowered.includes(term), false, `Forbidden term found in migration 0010: ${term}`);
    }
  });

  test('2. Real pg.Pool executor wrapper, readiness check, URL redaction, and CONTROL_PLANE_DRIVER=postgres|file|memory factory wiring', async () => {
    const secretPassword = 'super-secret-db-password-999';
    const pgUrl = `postgresql://app_control_rw:${secretPassword}@db.internal:5432/bi_control`;
    const redacted = redactPostgresUrl(pgUrl);
    assert.equal(redacted.includes(secretPassword), false);
    assert.ok(redacted.includes('db.internal:5432/bi_control'));

    // Config resolves postgres from DATABASE_URL fallback as well as CONTROL_PLANE_PG_URL, plus 'file' driver
    const cfgFromDatabaseUrl = resolveAuthConfigFromEnv({
      CONTROL_PLANE_DRIVER: 'postgres',
      DATABASE_URL: pgUrl,
      CONTROL_PLANE_AUTO_MIGRATE: 'true',
    });
    assert.equal(cfgFromDatabaseUrl.controlPlane.driver, 'postgres');
    assert.equal(cfgFromDatabaseUrl.controlPlane.pgUrl, pgUrl);
    assert.equal(cfgFromDatabaseUrl.controlPlane.autoMigrate, true);

    const cfgFile = resolveAuthConfigFromEnv({
      CONTROL_PLANE_DRIVER: 'file',
      CONTROL_PLANE_STATE_PATH: '/tmp/custom-cp.json',
    });
    assert.equal(cfgFile.controlPlane.driver, 'file');

    // Mocked NodePgPoolLike verifies BEGIN/COMMIT/ROLLBACK, release(), end(), autoMigrate, and fail-closed readiness
    const unmigratedPool = new FakeNodePgPool({ seededSchema: false });
    const executor = createPgPoolExecutor({
      connectionString: pgUrl,
      poolFactory: () => unmigratedPool,
    });

    // Fail-closed when schema missing and autoMigrate=false
    await assert.rejects(
      () => verifyPostgresControlPlaneReadiness(executor, { autoMigrate: false }),
      /schema is not ready.*missing tables/i,
    );

    // Idle pool error listener is attached so idle disconnects never crash Node
    assert.equal(unmigratedPool.errorListeners.length, 1);

    // Rollback on transaction error releases client cleanly; failed rollback evicts poisoned client via release(err)
    await assert.rejects(
      () =>
        executor.withTransaction(async () => {
          throw new Error('boom-tx');
        }),
      /boom-tx/,
    );
    assert.ok(unmigratedPool.executedSql.includes('ROLLBACK'));
    assert.equal(unmigratedPool.releasedCount, 1);
    assert.equal(unmigratedPool.releaseArgs[0], undefined);

    unmigratedPool.failNextRollback = true;
    await assert.rejects(
      () =>
        executor.withTransaction(async () => {
          throw new Error('boom-tx-2');
        }),
      /boom-tx-2/,
    );
    assert.equal(unmigratedPool.releasedCount, 2);
    assert.ok(unmigratedPool.releaseArgs[1] instanceof Error, 'Failed ROLLBACK must pass Error to client.release(err)');

    // Readiness with autoMigrate=true runs all 13 migrations and becomes ready
    const readyRes = await verifyPostgresControlPlaneReadiness(executor, { autoMigrate: true });
    assert.equal(readyRes.ready, true);
    assert.equal(readyRes.securityEpochPresent, true);
    assert.equal(readyRes.migrationResult?.applied.length, 13);
    assert.equal(readyRes.appliedMigrationsCount, 13);

    // Factory wiring for postgres
    const handle = createControlPlaneStoreFromConfig({
      config: { driver: 'postgres', pgUrl, autoMigrate: false },
      tokenEncryptionSecret: TEST_SECRET,
      poolFactory: () => unmigratedPool,
    });
    assert.equal(handle.driver, 'postgres');
    assert.equal(handle.redactedPgUrl?.includes(secretPassword), false);
    const check = await handle.ensureReady();
    assert.equal(check?.ready, true);
    assert.ok(handle.store instanceof PostgresControlPlaneStore);
    await handle.close();
    assert.equal(unmigratedPool.ended, true);

    // Factory wiring preserves zero-config memory & file modes
    const dir = mkdtempSync(join(tmpdir(), 'cbi113-factory-'));
    try {
      const memHandle = createControlPlaneStoreFromConfig({
        config: { driver: 'memory' },
        defaultStatePath: null,
      });
      assert.equal(memHandle.driver, 'memory');
      assert.ok(memHandle.store instanceof InMemoryControlPlaneStore);
      assert.equal(await memHandle.ensureReady(), null);

      const fileHandle = createControlPlaneStoreFromConfig({
        config: { driver: 'file' },
        defaultStatePath: join(dir, 'cp-state.json'),
        tokenEncryptionSecret: TEST_SECRET,
      });
      assert.equal(fileHandle.driver, 'file');
      assert.ok(fileHandle.store instanceof FileControlPlaneStore);
      assert.equal(await fileHandle.ensureReady(), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('3. Memory, File (across disk reload), and Postgres stores maintain identical parity for saved_views domain_id isolation and normalized permissions tables', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cbi113-parity-'));
    try {
      // (a) InMemoryControlPlaneStore
      const memStore = new InMemoryControlPlaneStore();
      await runDomainSavedViewsParitySuite(memStore);
      await runNormalizedPermissionsParitySuite(memStore);

      // (b) FileControlPlaneStore + disk persistence & reload + legacy dual-read
      const filePath = join(dir, 'control-plane-state.json');
      const fileStore1 = new FileControlPlaneStore({ filePath, tokenEncryptionSecret: TEST_SECRET });
      await runDomainSavedViewsParitySuite(fileStore1);
      await runNormalizedPermissionsParitySuite(fileStore1);

      // Re-save rich permissions config to verify slimmed blob + top-level normalized arrays on disk
      const baseCfg = createDefaultPermissionsConfig(SAMPLE_CATALOG);
      await fileStore1.savePermissionsConfig(
        'alpha',
        {
          ...baseCfg,
          userRoleAssignments: { u_persist: ['role_ops'] },
          loginAllowlist: {
            mode: 'allowlist',
            allowedUserIds: ['u_persist'],
            allowedEmails: ['persist@example.com'],
            allowedDeptIds: ['dept_ops'],
          },
        },
        'u_admin',
        'disk-verify',
      );
      const rawDiskJson = JSON.parse(readFileSync(filePath, 'utf8')) as {
        permissionsConfigs: Record<string, PermissionsPolicyConfig>;
        userRoleAssignments: unknown[];
        loginAllowlist: unknown[];
      };
      // Slimmed permissionsConfigs blob on disk alongside normalized top-level tables (zero 2x duplication!)
      assert.deepEqual(rawDiskJson.permissionsConfigs.alpha?.userRoleAssignments, {});
      assert.deepEqual(rawDiskJson.permissionsConfigs.alpha?.loginAllowlist.allowedUserIds, []);
      assert.equal(rawDiskJson.userRoleAssignments.length, 1);
      assert.equal(rawDiskJson.loginAllowlist.length, 3);

      // Reload from disk and verify full reconstruction + domain_id saved views
      const fileStore2 = new FileControlPlaneStore({ filePath, tokenEncryptionSecret: TEST_SECRET });
      const reloadedCfg = await fileStore2.getPermissionsConfig('alpha');
      assert.deepEqual(reloadedCfg?.userRoleAssignments, { u_persist: ['role_ops'] });
      assert.deepEqual(reloadedCfg?.loginAllowlist.allowedEmails, ['persist@example.com']);
      assert.deepEqual(
        (await fileStore2.listSavedViews('u_shared', 'favorites', 'alpha')).map((v) => v.id),
        ['sv_alpha_2', 'sv_alpha_1'],
      );
      assert.deepEqual(
        (await fileStore2.listSavedViews('u_shared', 'favorites', 'beta')).map((v) => v.id),
        ['sv_beta_1'],
      );

      // (c) PostgresControlPlaneStore backed by mocked pg.Pool
      const fakePool = new FakeNodePgPool({ seededSchema: true });
      const pgExec = createPgPoolExecutor({
        connectionString: 'postgresql://app_control_rw:pass@127.0.0.1:5432/bi_control',
        poolFactory: () => fakePool,
      });
      const pgStore = new PostgresControlPlaneStore(pgExec, { tokenEncryptionSecret: TEST_SECRET });
      await runDomainSavedViewsParitySuite(pgStore);
      await runNormalizedPermissionsParitySuite(pgStore);

      // Verify Postgres slimmed permissions_policy_config.config_json AND supports direct single-row mutation (W2-A)
      await pgStore.savePermissionsConfig(
        'alpha',
        {
          ...baseCfg,
          userRoleAssignments: { u_pg1: ['role_a'] },
          loginAllowlist: {
            mode: 'allowlist',
            allowedUserIds: ['u_pg1'],
            allowedEmails: ['pg1@example.com'],
            allowedDeptIds: [],
          },
        },
        'u_admin',
        'pg-slim-check',
      );
      const rawPgBlob = JSON.parse(
        String(fakePool.state.permissionsConfigs.get('alpha')?.config_json),
      ) as PermissionsPolicyConfig;
      assert.deepEqual(rawPgBlob.userRoleAssignments, {});
      assert.deepEqual(rawPgBlob.loginAllowlist.allowedUserIds, []);
      assert.equal(fakePool.state.userRoleAssignments.size, 1);
      assert.equal(fakePool.state.loginAllowlist.size, 2);

      // Simulate W2-A single-row INSERT directly into control.user_role_assignments
      fakePool.state.userRoleAssignments.set('alpha\u0000u_pg2\u0000role_b', {
        domain_id: 'alpha',
        user_id: 'u_pg2',
        role_id: 'role_b',
        assigned_by: 'w2a_actor',
        assigned_at: '2026-12-17T02:00:00.000Z',
      });
      const pgAfterDirectRow = await pgStore.getPermissionsConfig('alpha');
      assert.deepEqual(pgAfterDirectRow?.userRoleAssignments, {
        u_pg1: ['role_a'],
        u_pg2: ['role_b'],
      });

      // Legacy pre-0010 blob fallback (unmigrated config_json with empty normalized tables)
      fakePool.state.permissionsConfigs.set('legacy_dom', {
        domain_id: 'legacy_dom',
        config_json: JSON.stringify({
          ...baseCfg,
          userRoleAssignments: { u_old: ['role_legacy'] },
          loginAllowlist: {
            mode: 'allowlist',
            allowedUserIds: ['u_old'],
            allowedEmails: [],
            allowedDeptIds: [],
          },
        }),
        updated_by: 'legacy',
        updated_at: '2026-12-01T00:00:00.000Z',
      });
      const legacyRead = await pgStore.getPermissionsConfig('legacy_dom');
      assert.deepEqual(legacyRead?.userRoleAssignments, { u_old: ['role_legacy'] });
      assert.deepEqual(legacyRead?.loginAllowlist.allowedUserIds, ['u_old']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('4. Multi-domain HTTP /api/saved-views isolates alpha vs beta sharing one ControlPlaneStore while keeping legacy default views readable', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi113-http-views-'));
    seedLake(lakeRoot, 'alpha');
    seedLake(lakeRoot, 'beta');
    const sharedStore = new InMemoryControlPlaneStore();
    const authConfig = resolveAuthConfigFromEnv({
      AUTH_PROVIDER: 'mock',
      AUTH_SESSION_SECRET: TEST_SECRET,
      AUTH_ALLOWED_ORIGINS: ORIGIN,
    });

    const serverAlpha = createPlatformServer({
      domainExtension: createTestExtension('alpha'),
      lakeRoot,
      auth: { config: authConfig },
      controlPlane: { store: sharedStore },
    });
    const serverBeta = createPlatformServer({
      domainExtension: createTestExtension('beta'),
      lakeRoot,
      auth: { config: authConfig },
      controlPlane: { store: sharedStore },
    });

    try {
      await new Promise<void>((resolve) => serverAlpha.listen(0, '127.0.0.1', () => resolve()));
      await new Promise<void>((resolve) => serverBeta.listen(0, '127.0.0.1', () => resolve()));
      const addrA = serverAlpha.address();
      const addrB = serverBeta.address();
      assert.ok(addrA && typeof addrA !== 'string' && addrB && typeof addrB !== 'string');
      const urlAlpha = `http://127.0.0.1:${addrA.port}`;
      const urlBeta = `http://127.0.0.1:${addrB.port}`;

      const userAlpha = await loginMockPersona(urlAlpha, 'synth-admin');
      const userBeta = await loginMockPersona(urlBeta, 'synth-admin');
      assert.equal(userAlpha.userId, userBeta.userId);

      // Save in alpha and beta
      const putA = await fetch(`${urlAlpha}/api/saved-views/sv_a1`, {
        method: 'PUT',
        headers: { cookie: userAlpha.cookie, origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ scope: 'favorites', name: 'Alpha View', config: { k: 'a' } }),
      });
      assert.equal(putA.status, 200);
      assert.equal(((await putA.json()) as SavedViewUpsertResponse).view.domainId, 'alpha');

      const putB = await fetch(`${urlBeta}/api/saved-views/sv_b1`, {
        method: 'PUT',
        headers: { cookie: userBeta.cookie, origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ scope: 'favorites', name: 'Beta View', config: { k: 'b' } }),
      });
      assert.equal(putB.status, 200);
      assert.equal(((await putB.json()) as SavedViewUpsertResponse).view.domainId, 'beta');

      // Each domain lists ONLY its own views
      const listA = (await (
        await fetch(`${urlAlpha}/api/saved-views?scope=favorites`, {
          headers: { cookie: userAlpha.cookie },
        })
      ).json()) as SavedViewsListResponse;
      assert.deepEqual(
        listA.views.map((v) => v.id),
        ['sv_a1'],
      );

      const listB = (await (
        await fetch(`${urlBeta}/api/saved-views?scope=favorites`, {
          headers: { cookie: userBeta.cookie },
        })
      ).json()) as SavedViewsListResponse;
      assert.deepEqual(
        listB.views.map((v) => v.id),
        ['sv_b1'],
      );

      // Cross-domain query parameter mismatch is rejected with 403
      const mismatchGet = await fetch(`${urlAlpha}/api/saved-views?domainId=beta`, {
        headers: { cookie: userAlpha.cookie },
      });
      assert.equal(mismatchGet.status, 403);

      // Alpha cannot delete Beta's view; and putting the SAME id in Alpha creates an isolated (alpha, sv_b1) row without affecting Beta!
      const crossDelete = await fetch(`${urlAlpha}/api/saved-views/sv_b1`, {
        method: 'DELETE',
        headers: { cookie: userAlpha.cookie, origin: ORIGIN },
      });
      assert.equal(crossDelete.status, 404);
      const sameIdAlphaPut = await fetch(`${urlAlpha}/api/saved-views/sv_b1`, {
        method: 'PUT',
        headers: { cookie: userAlpha.cookie, origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ scope: 'favorites', name: 'Alpha Same ID', config: { k: 'a-same' } }),
      });
      assert.equal(sameIdAlphaPut.status, 200);
      assert.equal(((await sameIdAlphaPut.json()) as SavedViewUpsertResponse).view.domainId, 'alpha');
      // Beta's sv_b1 remains untouched!
      const listBAfter = (await (
        await fetch(`${urlBeta}/api/saved-views?scope=favorites`, {
          headers: { cookie: userBeta.cookie },
        })
      ).json()) as SavedViewsListResponse;
      assert.equal(listBAfter.views[0]?.name, 'Beta View');

      // [CR R2 P1-A & P2-A] Legacy 'default' views: partial reorder preserves unlisted legacy views,
      // and DELETE after CoW edit/reorder does NOT resurrect stale 'default' view!
      await sharedStore.upsertSavedView({
        id: 'sv_leg_1',
        userId: userAlpha.userId,
        scope: 'funnel:items',
        name: 'Legacy 1',
        config: { n: 1 },
      });
      await sharedStore.upsertSavedView({
        id: 'sv_leg_2',
        userId: userAlpha.userId,
        scope: 'funnel:items',
        name: 'Legacy 2',
        config: { n: 2 },
      });
      const partialReorderRes = await fetch(`${urlAlpha}/api/saved-views/reorder`, {
        method: 'PUT',
        headers: { cookie: userAlpha.cookie, origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ scope: 'funnel:items', orderedIds: ['sv_leg_2'] }),
      });
      assert.equal(partialReorderRes.status, 200);
      const partialReorderPayload = (await partialReorderRes.json()) as SavedViewsListResponse;
      assert.deepEqual(
        partialReorderPayload.views.map((v) => [v.id, v.orderIndex]),
        [
          ['sv_leg_2', 0],
          ['sv_leg_1', 1],
        ],
      );
      const delCowRes = await fetch(`${urlAlpha}/api/saved-views/sv_leg_2`, {
        method: 'DELETE',
        headers: { cookie: userAlpha.cookie, origin: ORIGIN },
      });
      assert.equal(delCowRes.status, 200);
      const afterDelList = (await (
        await fetch(`${urlAlpha}/api/saved-views?scope=funnel:items`, {
          headers: { cookie: userAlpha.cookie },
        })
      ).json()) as SavedViewsListResponse;
      assert.deepEqual(
        afterDelList.views.map((v) => v.id),
        ['sv_leg_1'],
        'Deleted CoW-promoted legacy view must NOT resurrect on next GET',
      );
    } finally {
      await new Promise<void>((resolve) => serverAlpha.close(() => resolve()));
      await new Promise<void>((resolve) => serverBeta.close(() => resolve()));
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('5. Unified org-directory reconciliation updates control-plane-state.json & Postgres repeatedly without split-brain, and server hydration absorbs newer snapshots', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi113-org-unify-'));
    try {
      const snapshotPath = join(lakeRoot, '_platform', 'org-directory.json');
      const cpStatePath = join(lakeRoot, '_platform', 'control-plane-state.json');

      let version = 1;
      const baseMockProvider = createMockIdentityProvider();
      const mutableProvider: IdentityOrgProvider = {
        ...baseMockProvider,
        providerId: 'mock',
        supportsOrgSync: true,
        async syncDepartments(): Promise<readonly OrgDepartmentNode[]> {
          return [
            {
              deptId: 'd_root',
              parentDeptId: null,
              name: version === 1 ? 'HQ v1' : 'HQ v2 Renamed',
              ancestorDeptIds: ['d_root'],
            },
          ];
        },
        async syncUsers(): Promise<readonly OrgUserNode[]> {
          const users: OrgUserNode[] = [
            {
              userId: 'mock:u_1',
              displayName: version === 1 ? 'Alice v1' : 'Alice v2',
              primaryDeptId: 'd_root',
              status: 'active',
              externalProvider: 'mock',
              externalSubjectId: 'u_1',
              attributes: { isSynthetic: true },
            },
          ];
          if (version >= 2) {
            users.push({
              userId: 'mock:u_2',
              displayName: 'Bob Added in v2',
              primaryDeptId: 'd_root',
              status: 'active',
              externalProvider: 'mock',
              externalSubjectId: 'u_2',
              attributes: { isSynthetic: true },
            });
          }
          return users;
        },
      };

      // [CR R2 P2-B] Invalid CONTROL_PLANE_DRIVER fails closed (no silent local fallback)
      const badDriverErrs: string[] = [];
      const badDriverCode = await runOrgSyncCli(
        ['reconcile', '--provider', 'mock', '--out', snapshotPath],
        {
          env: { CONTROL_PLANE_DRIVER: 'postgresql' },
          providerOverride: mutableProvider,
          stdout: () => {},
          stderr: (l) => badDriverErrs.push(l),
        },
      );
      assert.equal(badDriverCode, 1);
      assert.match(badDriverErrs.join('\n'), /Invalid CONTROL_PLANE_DRIVER/);

      // Dry-run writes zero files
      const dryErrs: string[] = [];
      const dryCode = await runOrgSyncCli(
        ['reconcile', '--provider', 'mock', '--out', snapshotPath, '--dry-run'],
        {
          env: {},
          providerOverride: mutableProvider,
          stdout: () => {},
          stderr: (l) => dryErrs.push(l),
        },
      );
      assert.equal(dryCode, 0, `dry-run failed: ${dryErrs.join('\n')}`);
      assert.equal(existsSync(snapshotPath), false);
      assert.equal(existsSync(cpStatePath), false);

      // Run 1: writes both org-directory.json and control-plane-state.json
      const run1Code = await runOrgSyncCli(
        ['reconcile', '--provider', 'mock', '--out', snapshotPath],
        { env: {}, providerOverride: mutableProvider, stdout: () => {}, stderr: () => {} },
      );
      assert.equal(run1Code, 0);
      assert.equal(existsSync(snapshotPath), true);
      assert.equal(existsSync(cpStatePath), true);

      const cpAfterRun1 = new FileControlPlaneStore({ filePath: cpStatePath });
      assert.equal((await cpAfterRun1.listDepartments())[0]?.name, 'HQ v1');
      assert.equal((await cpAfterRun1.listUsers()).length, 1);

      // Run 2 (provider mutated): repeated reconcile MUST update control-plane-state.json (no split-brain!)
      version = 2;
      const run2Code = await runOrgSyncCli(
        ['reconcile', '--provider', 'mock', '--out', snapshotPath],
        { env: {}, providerOverride: mutableProvider, stdout: () => {}, stderr: () => {} },
      );
      assert.equal(run2Code, 0);

      const cpAfterRun2 = new FileControlPlaneStore({ filePath: cpStatePath });
      assert.equal((await cpAfterRun2.listDepartments())[0]?.name, 'HQ v2 Renamed');
      const usersAfterRun2 = await cpAfterRun2.listUsers();
      assert.equal(usersAfterRun2.length, 2);
      assert.equal(usersAfterRun2.find((u) => u.userId === 'mock:u_1')?.displayName, 'Alice v2');
      assert.equal(usersAfterRun2.find((u) => u.userId === 'mock:u_2')?.displayName, 'Bob Added in v2');

      // Postgres driver repeated reconcile through org-sync CLI
      const fakePool = new FakeNodePgPool({ seededSchema: true });
      const pgErrs: string[] = [];
      const pgCode = await runOrgSyncCli(
        ['reconcile', '--provider', 'mock', '--out', snapshotPath],
        {
          env: {
            CONTROL_PLANE_DRIVER: 'postgres',
            CONTROL_PLANE_PG_URL: 'postgresql://app_control_rw:pass@127.0.0.1:5432/bi_control',
          },
          providerOverride: mutableProvider,
          pgPoolFactory: () => fakePool,
          stdout: () => {},
          stderr: (l) => pgErrs.push(l),
        },
      );
      assert.equal(pgCode, 0, `pg org-reconcile failed: ${pgErrs.join('\n')}`);
      assert.equal(fakePool.state.departments.get('d_root')?.dept_name, 'HQ v2 Renamed');
      assert.equal(fakePool.state.users.size, 2);
      assert.equal(fakePool.ended, true);

      // reconcileOrgSnapshotIntoControlPlane: newer snapshot updates non-empty store, older snapshot does NOT clobber
      const memCp = new InMemoryControlPlaneStore();
      const bridge = new ControlPlaneOrgDirectoryBridge(memCp);
      const snapV1 = {
        schemaVersion: 1 as const,
        providerId: 'mock',
        generatedAt: '2026-12-17T01:00:00.000Z',
        cursor: {
          providerId: 'mock',
          cursor: 'c1',
          watermarkTs: 100,
          updatedAt: '2026-12-17T01:00:00.000Z',
        },
        departments: [
          {
            deptId: 'd1',
            parentDeptId: null,
            name: 'Dept V1',
            ancestorDeptIds: ['d1'],
            externalProvider: 'mock',
            isDeleted: false,
            lastEventTs: 100,
            lastEventId: 'e1',
            unresolvedParent: false,
          },
        ],
        users: [],
        dedupEventIds: ['e1'],
      };
      const snapV2 = {
        ...snapV1,
        generatedAt: '2026-12-17T02:00:00.000Z',
        cursor: {
          providerId: 'mock',
          cursor: 'c2',
          watermarkTs: 200,
          updatedAt: '2026-12-17T02:00:00.000Z',
        },
        departments: [{ ...snapV1.departments[0]!, name: 'Dept V2', lastEventTs: 200, lastEventId: 'e2' }],
        dedupEventIds: ['e1', 'e2'],
      };

      const r1 = await bridge.syncSnapshot(snapV1);
      assert.equal(r1.applied, true);
      assert.equal(r1.reason, 'empty_store');
      assert.equal(bridge.getDepartment('d1')?.name, 'Dept V1');

      const r2 = await bridge.syncSnapshot(snapV2);
      assert.equal(r2.applied, true);
      assert.equal(r2.reason, 'newer_snapshot');
      assert.equal(bridge.getDepartment('d1')?.name, 'Dept V2');
      assert.equal((await memCp.listDepartments())[0]?.name, 'Dept V2');

      // Stale v1 snapshot must NOT overwrite newer v2 store state
      const rStale = await reconcileOrgSnapshotIntoControlPlane(memCp, snapV1);
      assert.equal(rStale.applied, false);
      assert.equal(rStale.reason, 'store_up_to_date');
      assert.equal((await memCp.listDepartments())[0]?.name, 'Dept V2');
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('6. Vercel handler wires CONTROL_PLANE_DRIVER=postgres with lazy startup readiness check', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'cbi113-vercel-pg-'));
    try {
      seedLake(lakeRoot, 'template-demo');
      const fakePool = new FakeNodePgPool({ seededSchema: true });
      const { createVercelHandler } = await import('../../../apps/api/src/vercel-handler.ts');
      const handler = createVercelHandler({
        domainId: 'template-demo',
        lakeRoot,
        duckdbDistDir: '',
        pgPoolFactory: () => fakePool,
        env: {
          NODE_ENV: 'development',
          AUTH_PROVIDER: 'mock',
          AUTH_SESSION_SECRET: TEST_SECRET,
          CONTROL_PLANE_DRIVER: 'postgres',
          CONTROL_PLANE_PG_URL: 'postgresql://app_control_rw:secret@127.0.0.1:5432/bi_control',
        },
      });

      // Dispatch a synthetic GET /api/auth/providers request
      const socket = new Socket();
      const req = new IncomingMessage(socket);
      req.method = 'GET';
      req.url = '/api/auth/providers';
      req.headers = { host: '127.0.0.1' };
      const res = new ServerResponse(req);
      let body = '';
      res.write = ((chunk: string | Uint8Array) => {
        body += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        return true;
      }) as typeof res.write;
      res.end = ((chunk?: string | Uint8Array) => {
        if (chunk) {
          body += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        }
        return res;
      }) as typeof res.end;

      await handler(req, res);
      assert.equal(res.statusCode, 200);
      assert.ok(fakePool.executedSql.includes('SELECT 1 AS ok;'));
      assert.ok(fakePool.executedSql.some((q) => q.includes('to_regclass')));
      assert.ok(body.includes('"ok":true'));

      // [CR R2 P2-C] Readiness failure returns structured 503 JSON envelope instead of uncaught rejection
      const failingPool = new FakeNodePgPool({ seededSchema: false });
      const failingHandler = createVercelHandler({
        domainId: 'template-demo',
        lakeRoot,
        duckdbDistDir: '',
        pgPoolFactory: () => failingPool,
        env: {
          NODE_ENV: 'development',
          AUTH_PROVIDER: 'mock',
          AUTH_SESSION_SECRET: TEST_SECRET,
          CONTROL_PLANE_DRIVER: 'postgres',
          CONTROL_PLANE_PG_URL: 'postgresql://app_control_rw:secret@127.0.0.1:5432/bi_control',
        },
      });
      const req2 = new IncomingMessage(new Socket());
      req2.method = 'GET';
      req2.url = '/api/auth/providers';
      req2.headers = { host: '127.0.0.1' };
      const res2 = new ServerResponse(req2);
      let body2 = '';
      res2.write = ((chunk: string | Uint8Array) => {
        body2 += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        return true;
      }) as typeof res2.write;
      res2.end = ((chunk?: string | Uint8Array) => {
        if (chunk) {
          body2 += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        }
        return res2;
      }) as typeof res2.end;
      await failingHandler(req2, res2);
      assert.equal(res2.statusCode, 503);
      assert.equal(res2.getHeader('cache-control'), 'no-store');
      assert.ok(body2.includes('"code":"CONTROL_PLANE_UNAVAILABLE"'));
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });
});
