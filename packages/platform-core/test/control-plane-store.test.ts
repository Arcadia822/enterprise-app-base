import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  AuthUserIdentity,
  ControlReleasePointerRecord,
  DailyReportArchiveRecord,
  DeclarativeCerbosPolicy,
  DeviceCodeRecord,
  EtlBatchAuditRecord,
  EtlFieldBindingRecord,
  LoginAllowlistConfig,
  OrgDirectoryDepartmentRecord,
  OrgDirectoryUserRecord,
  OrgSyncCursor,
  StoredCerbosPolicyRecord,
} from '@local-bi/contracts';
import {
  ControlPlaneAuditLogger,
  ControlPlaneOrgDirectoryBridge,
  ControlPlaneReleasePointerAdapter,
  ControlPlaneSessionStoreBridge,
  FileControlPlaneStore,
  InMemoryControlPlaneStore,
  loadControlPlaneMigrations,
  PostgresControlPlaneStore,
  runControlPlaneMigrations,
  type ControlPlaneMigration,
  type ControlPlaneStore,
  type PersistedSessionRecord,
  type PgPoolLike,
  type PgQueryResult,
  type PgSqlExecutor,
} from '../src/control-plane/index.ts';
import { FileReleasePointerStore } from '../src/lake/release-pointer.ts';

interface RecordedQuery {
  readonly sql: string;
  readonly params: readonly unknown[];
}

interface MockPgState {
  schemas: Set<string>;
  schemaMigrations: Map<string, string>;
  securityEpoch: {
    id: number;
    global_epoch: number;
    mcp_enabled: boolean;
    kill_switch_active: boolean;
    policy_revision: number;
    session_revision: number;
    org_revision: number;
    triggered_by: string | null;
    reason: string | null;
    updated_at: string;
  } | null;
  departments: Map<string, Record<string, unknown>>;
  users: Map<string, Record<string, unknown>>;
  cursors: Map<string, Record<string, unknown>>;
  eventDedup: Map<string, { event_id: string; provider_id: string; event_type: string; received_at: string }>;
  sessions: Map<string, Record<string, unknown>>;
  oauthTransactions: Map<string, Record<string, unknown>>;
  deviceCodes: Map<string, Record<string, unknown>>;
  policies: Map<string, Record<string, unknown>>;
  policyRevisions: Record<string, unknown>[];
  releasePointers: Map<string, Record<string, unknown>>;
  lakeVersions: Map<string, Record<string, unknown>>;
  releasePointerHistory: Record<string, unknown>[];
  nextPointerHistoryId: number;
  fieldBindings: Map<string, Record<string, unknown>>;
  batchAudits: Map<string, Record<string, unknown>>;
  dailyReports: Map<string, Record<string, unknown>>;
  permissionsPolicyConfigs: Map<string, Record<string, unknown>>;
  userRoleAssignments: Map<string, Record<string, unknown>>;
  loginAllowlist: Map<string, Record<string, unknown>>;
  savedViews: Map<string, Record<string, unknown>>;
  nextReportId: number;
  auditLogs: Record<string, unknown>[];
  nextAuditId: number;
}

function cloneMockState(state: MockPgState): MockPgState {
  return {
    schemas: new Set(state.schemas),
    schemaMigrations: new Map(state.schemaMigrations),
    securityEpoch: state.securityEpoch ? { ...state.securityEpoch } : null,
    departments: new Map(
      Array.from(state.departments.entries(), ([k, v]) => [k, structuredClone(v)]),
    ),
    users: new Map(Array.from(state.users.entries(), ([k, v]) => [k, structuredClone(v)])),
    cursors: new Map(Array.from(state.cursors.entries(), ([k, v]) => [k, structuredClone(v)])),
    eventDedup: new Map(
      Array.from(state.eventDedup.entries(), ([k, v]) => [k, { ...v }]),
    ),
    sessions: new Map(Array.from(state.sessions.entries(), ([k, v]) => [k, structuredClone(v)])),
    oauthTransactions: new Map(
      Array.from(state.oauthTransactions.entries(), ([k, v]) => [k, structuredClone(v)]),
    ),
    deviceCodes: new Map(
      Array.from(state.deviceCodes.entries(), ([k, v]) => [k, structuredClone(v)]),
    ),
    policies: new Map(Array.from(state.policies.entries(), ([k, v]) => [k, structuredClone(v)])),
    policyRevisions: structuredClone(state.policyRevisions),
    releasePointers: new Map(
      Array.from(state.releasePointers.entries(), ([k, v]) => [k, structuredClone(v)]),
    ),
    lakeVersions: new Map(
      Array.from(state.lakeVersions.entries(), ([k, v]) => [k, structuredClone(v)]),
    ),
    releasePointerHistory: structuredClone(state.releasePointerHistory),
    nextPointerHistoryId: state.nextPointerHistoryId,
    fieldBindings: new Map(
      Array.from(state.fieldBindings.entries(), ([k, v]) => [k, structuredClone(v)]),
    ),
    batchAudits: new Map(
      Array.from(state.batchAudits.entries(), ([k, v]) => [k, structuredClone(v)]),
    ),
    dailyReports: new Map(
      Array.from(state.dailyReports.entries(), ([k, v]) => [k, structuredClone(v)]),
    ),
    permissionsPolicyConfigs: new Map(
      Array.from(state.permissionsPolicyConfigs.entries(), ([k, v]) => [k, structuredClone(v)]),
    ),
    userRoleAssignments: new Map(
      Array.from(state.userRoleAssignments.entries(), ([k, v]) => [k, structuredClone(v)]),
    ),
    loginAllowlist: new Map(
      Array.from(state.loginAllowlist.entries(), ([k, v]) => [k, structuredClone(v)]),
    ),
    savedViews: new Map(
      Array.from(state.savedViews.entries(), ([k, v]) => [k, structuredClone(v)]),
    ),
    nextReportId: state.nextReportId,
    auditLogs: structuredClone(state.auditLogs),
    nextAuditId: state.nextAuditId,
  };
}

class MockPgPoolLike implements PgPoolLike {
  private state: MockPgState = {
    schemas: new Set(),
    schemaMigrations: new Map(),
    securityEpoch: null,
    departments: new Map(),
    users: new Map(),
    cursors: new Map(),
    eventDedup: new Map(),
    sessions: new Map(),
    oauthTransactions: new Map(),
    deviceCodes: new Map(),
    policies: new Map(),
    policyRevisions: [],
    releasePointers: new Map(),
    lakeVersions: new Map(),
    releasePointerHistory: [],
    nextPointerHistoryId: 1,
    fieldBindings: new Map(),
    batchAudits: new Map(),
    dailyReports: new Map(),
    permissionsPolicyConfigs: new Map(),
    userRoleAssignments: new Map(),
    loginAllowlist: new Map(),
    savedViews: new Map(),
    nextReportId: 1,
    auditLogs: [],
    nextAuditId: 1,
  };

  readonly recordedQueries: RecordedQuery[] = [];
  private clockSeq = 1;

  private nextIso(): string {
    const ts = new Date(Date.UTC(2026, 11, 10, 8, 0, 0) + this.clockSeq * 1000).toISOString();
    this.clockSeq += 1;
    return ts;
  }

  async query<Row = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<PgQueryResult<Row>> {
    return this.executeOnState<Row>(this.state, sql, params);
  }

  async withTransaction<T>(fn: (tx: PgSqlExecutor) => Promise<T>): Promise<T> {
    const working = cloneMockState(this.state);
    const tx: PgSqlExecutor = {
      query: async <Row = Record<string, unknown>>(
        sql: string,
        params: readonly unknown[] = [],
      ) => this.executeOnState<Row>(working, sql, params),
    };
    const result = await fn(tx);
    this.state = working;
    return result;
  }

  getSecurityEpochRow(): MockPgState['securityEpoch'] {
    return this.state.securityEpoch ? { ...this.state.securityEpoch } : null;
  }

  private async executeOnState<Row>(
    state: MockPgState,
    sql: string,
    params: readonly unknown[],
  ): Promise<PgQueryResult<Row>> {
    this.recordedQueries.push({ sql, params: [...params] });
    const norm = sql.replace(/\s+/g, ' ').trim();

    if (norm === 'CREATE SCHEMA IF NOT EXISTS control;') {
      state.schemas.add('control');
      return { rows: [], rowCount: 0 };
    }

    if (norm.startsWith('CREATE TABLE IF NOT EXISTS control.schema_migrations')) {
      state.schemas.add('control');
      return { rows: [], rowCount: 0 };
    }

    if (
      norm.includes('CREATE SCHEMA IF NOT EXISTS auth;') ||
      norm.includes('CREATE TABLE IF NOT EXISTS') ||
      norm.includes('CREATE ROLE bi_readonly') ||
      norm.includes('ALTER TABLE auth.org_department')
    ) {
      if (norm.includes('CREATE SCHEMA IF NOT EXISTS auth;')) state.schemas.add('auth');
      if (norm.includes('CREATE SCHEMA IF NOT EXISTS cerbos_policies;')) state.schemas.add('cerbos_policies');
      if (norm.includes('CREATE SCHEMA IF NOT EXISTS control;')) state.schemas.add('control');
      if (norm.includes('INSERT INTO auth.auth_security_epoch') && !state.securityEpoch) {
        state.securityEpoch = {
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
      const rows = Array.from(state.schemaMigrations.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([version, checksum]) => ({ version, checksum }));
      return { rows: rows as unknown as Row[], rowCount: rows.length };
    }

    if (norm.startsWith('INSERT INTO control.schema_migrations')) {
      const version = String(params[0]);
      const checksum = String(params[1]);
      if (!state.schemaMigrations.has(version)) {
        state.schemaMigrations.set(version, checksum);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }

    if (norm.includes('FROM auth.auth_security_epoch WHERE id = 1')) {
      const rows = state.securityEpoch ? [{ ...state.securityEpoch }] : [];
      return { rows: rows as unknown as Row[], rowCount: rows.length };
    }

    if (norm.startsWith('UPDATE auth.auth_security_epoch SET global_epoch = $1, triggered_by = $2')) {
      if (!state.securityEpoch) return { rows: [], rowCount: 0 };
      state.securityEpoch = {
        ...state.securityEpoch,
        global_epoch: Number(params[0]),
        session_revision: state.securityEpoch.session_revision + 1,
        triggered_by: params[1] as string | null,
        reason: params[2] as string | null,
        updated_at: this.nextIso(),
      };
      return { rows: [{ ...state.securityEpoch }] as unknown as Row[], rowCount: 1 };
    }

    if (norm.startsWith('UPDATE auth.auth_security_epoch SET global_epoch = $1, mcp_enabled = $2')) {
      if (!state.securityEpoch) return { rows: [], rowCount: 0 };
      state.securityEpoch = {
        ...state.securityEpoch,
        global_epoch: Number(params[0]),
        mcp_enabled: Boolean(params[1]),
        kill_switch_active: true,
        session_revision: state.securityEpoch.session_revision + 1,
        triggered_by: params[2] as string | null,
        reason: params[3] as string | null,
        updated_at: this.nextIso(),
      };
      return { rows: [{ ...state.securityEpoch }] as unknown as Row[], rowCount: 1 };
    }

    if (norm.startsWith('UPDATE auth.auth_security_epoch SET mcp_enabled = $1, kill_switch_active = FALSE')) {
      if (!state.securityEpoch) return { rows: [], rowCount: 0 };
      state.securityEpoch = {
        ...state.securityEpoch,
        mcp_enabled: Boolean(params[0]),
        kill_switch_active: false,
        session_revision: state.securityEpoch.session_revision + 1,
        triggered_by: params[1] as string | null,
        reason: params[2] as string | null,
        updated_at: this.nextIso(),
      };
      return { rows: [{ ...state.securityEpoch }] as unknown as Row[], rowCount: 1 };
    }

    if (norm.startsWith('UPDATE auth.auth_security_epoch SET policy_revision = policy_revision + 1')) {
      if (!state.securityEpoch) return { rows: [], rowCount: 0 };
      const nextTriggeredBy = (params[0] as string | null) ?? state.securityEpoch.triggered_by;
      const nextReason =
        params.length > 1 && params[1] !== null
          ? (params[1] as string)
          : state.securityEpoch.reason;
      state.securityEpoch = {
        ...state.securityEpoch,
        policy_revision: state.securityEpoch.policy_revision + 1,
        triggered_by: nextTriggeredBy,
        reason: nextReason,
        updated_at: this.nextIso(),
      };
      return { rows: [{ ...state.securityEpoch }] as unknown as Row[], rowCount: 1 };
    }

    if (norm.startsWith('UPDATE auth.auth_security_epoch SET session_revision = session_revision + 1')) {
      if (!state.securityEpoch) return { rows: [], rowCount: 0 };
      state.securityEpoch = {
        ...state.securityEpoch,
        session_revision: state.securityEpoch.session_revision + 1,
        updated_at: this.nextIso(),
      };
      return { rows: [{ ...state.securityEpoch }] as unknown as Row[], rowCount: 1 };
    }

    if (norm.startsWith('UPDATE auth.auth_security_epoch SET org_revision = org_revision + 1')) {
      if (!state.securityEpoch) return { rows: [], rowCount: 0 };
      state.securityEpoch = {
        ...state.securityEpoch,
        org_revision: state.securityEpoch.org_revision + 1,
        updated_at: this.nextIso(),
      };
      return { rows: [{ ...state.securityEpoch }] as unknown as Row[], rowCount: 1 };
    }

    if (norm.startsWith('DELETE FROM auth.auth_oauth_transaction WHERE state IN (')) {
      const cutoffMs = Date.parse(String(params[0]));
      let count = 0;
      for (const [k, row] of state.oauthTransactions.entries()) {
        if (Date.parse(String(row.expires_at)) <= cutoffMs && count < 64) {
          state.oauthTransactions.delete(k);
          count += 1;
        }
      }
      return { rows: [], rowCount: count };
    }

    if (norm.startsWith('INSERT INTO auth.auth_oauth_transaction')) {
      const txState = String(params[0]);
      state.oauthTransactions.set(txState, {
        state: txState,
        provider_id: params[1],
        return_to: params[2],
        code_verifier: params[3],
        code_challenge: params[4],
        redirect_uri: params[5],
        nonce: params[6],
        persona_id: params[7],
        bind_token_hash: params[8],
        created_at: params[9],
        expires_at: params[10],
      });
      return { rows: [], rowCount: 1 };
    }

    if (norm.startsWith('DELETE FROM auth.auth_oauth_transaction WHERE state = $1')) {
      const txState = String(params[0]);
      const bindHash = String(params[1]);
      const nowCutoffMs = Date.parse(String(params[2]));
      const existing = state.oauthTransactions.get(txState);
      if (
        !existing ||
        existing.bind_token_hash !== bindHash ||
        Date.parse(String(existing.expires_at)) <= nowCutoffMs
      ) {
        return { rows: [], rowCount: 0 };
      }
      state.oauthTransactions.delete(txState);
      return { rows: [structuredClone(existing)] as unknown as Row[], rowCount: 1 };
    }

    if (norm.startsWith('INSERT INTO auth.org_department')) {
      const deptId = String(params[0]);
      state.departments.set(deptId, {
        dept_id: deptId,
        external_provider: params[1],
        external_id: params[2],
        dept_name: params[3],
        parent_dept_id: params[4],
        ancestor_ids: [...(params[5] as string[])],
        is_deleted: Boolean(params[6]),
        unresolved_parent: Boolean(params[7]),
        last_event_ts: Number(params[8]),
        last_event_id: String(params[9]),
        department_id: params[10] ?? null,
      });
      return { rows: [], rowCount: 1 };
    }

    if (norm.includes('FROM auth.org_department')) {
      const rows = Array.from(state.departments.values()).sort((a, b) =>
        String(a.dept_id).localeCompare(String(b.dept_id)),
      );
      return { rows: structuredClone(rows) as Row[], rowCount: rows.length };
    }

    if (norm.startsWith('INSERT INTO auth.org_user')) {
      const userId = String(params[0]);
      state.users.set(userId, {
        user_id: userId,
        external_provider: params[1],
        external_subject_id: params[2],
        display_name: params[3],
        primary_dept_id: params[4],
        dept_ids: [...(params[5] as string[])],
        ancestor_dept_ids: [...(params[6] as string[])],
        status: params[7],
        roles: [...(params[8] as string[])],
        attributes: params[9],
        perm_version: Number(params[10]),
        is_synthetic: Boolean(params[11]),
        last_event_ts: Number(params[12]),
        last_event_id: String(params[13]),
      });
      return { rows: [], rowCount: 1 };
    }

    if (norm.includes('FROM auth.org_user WHERE user_id = $1')) {
      const found = state.users.get(String(params[0]));
      return { rows: found ? ([structuredClone(found)] as Row[]) : [], rowCount: found ? 1 : 0 };
    }

    if (
      norm.includes('FROM auth.org_user WHERE external_provider = $1 AND external_subject_id = $2') ||
      norm.includes("attributes->'externalIdentities'->>lower($1) = $2")
    ) {
      const targetProvider = String(params[0]).toLowerCase();
      const targetSubject = String(params[1]);
      const users = Array.from(state.users.values());
      const primaryMatch = users.find(
        (u) =>
          String(u.external_provider).toLowerCase() === targetProvider &&
          String(u.external_subject_id) === targetSubject,
      );
      const extMatch =
        primaryMatch ??
        users.find((u) => {
          const attrs = (u.attributes ?? {}) as Record<string, unknown>;
          const ext = (attrs.externalIdentities ?? {}) as Record<string, unknown>;
          return ext[targetProvider] === targetSubject;
        });
      return {
        rows: extMatch ? ([structuredClone(extMatch)] as Row[]) : [],
        rowCount: extMatch ? 1 : 0,
      };
    }

    if (norm.includes('FROM auth.org_user ORDER BY user_id ASC')) {
      const rows = Array.from(state.users.values()).sort((a, b) =>
        String(a.user_id).localeCompare(String(b.user_id)),
      );
      return { rows: structuredClone(rows) as Row[], rowCount: rows.length };
    }

    if (norm.includes('FROM auth.org_sync_cursor WHERE provider_id = $1')) {
      const found = state.cursors.get(String(params[0]));
      return { rows: found ? ([structuredClone(found)] as Row[]) : [], rowCount: found ? 1 : 0 };
    }

    if (norm.includes('FROM auth.org_sync_cursor ORDER BY updated_at DESC')) {
      const rows = Array.from(state.cursors.values()).sort((a, b) =>
        String(b.updated_at).localeCompare(String(a.updated_at)),
      );
      const top = rows[0] ? [structuredClone(rows[0])] : [];
      return { rows: top as Row[], rowCount: top.length };
    }

    if (norm.startsWith('DELETE FROM auth.org_sync_cursor WHERE provider_id = $1')) {
      const deleted = state.cursors.delete(String(params[0])) ? 1 : 0;
      return { rows: [], rowCount: deleted };
    }

    if (norm === 'DELETE FROM auth.org_sync_cursor;') {
      const count = state.cursors.size;
      state.cursors.clear();
      return { rows: [], rowCount: count };
    }

    if (norm.startsWith('INSERT INTO auth.org_sync_cursor')) {
      const providerId = String(params[0]);
      state.cursors.set(providerId, {
        provider_id: providerId,
        cursor: params[1],
        watermark_ts: Number(params[2]),
        updated_at: String(params[3]),
      });
      return { rows: [], rowCount: 1 };
    }

    if (norm.startsWith('SELECT event_id FROM auth.org_event_dedup WHERE event_id = $1')) {
      const found = state.eventDedup.get(String(params[0]));
      return { rows: found ? ([{ event_id: found.event_id }] as Row[]) : [], rowCount: found ? 1 : 0 };
    }

    if (norm.startsWith('INSERT INTO auth.org_event_dedup')) {
      const eventId = String(params[0]);
      if (!state.eventDedup.has(eventId)) {
        state.eventDedup.set(eventId, {
          event_id: eventId,
          provider_id: String(params[1]),
          event_type: String(params[2]),
          received_at: this.nextIso(),
        });
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }

    if (norm.startsWith('SELECT event_id FROM auth.org_event_dedup ORDER BY received_at ASC')) {
      const rows = Array.from(state.eventDedup.values()).map((r) => ({ event_id: r.event_id }));
      return { rows: rows as Row[], rowCount: rows.length };
    }

    if (norm.startsWith('INSERT INTO auth.auth_session')) {
      const sessionId = String(params[0]);
      state.sessions.set(sessionId, {
        session_id: sessionId,
        user_id: params[1],
        provider_id: params[2],
        client_type: params[3],
        device_code_id: params[4],
        status: params[5],
        user_snapshot_json: params[6],
        upstream_tokens_enc: null,
        upstream_token_version: 1,
        security_epoch: Number(params[7]),
        perm_version: Number(params[8]),
        perm_hash: params[9],
        expires_at: params[10],
        revoked_at: params[11],
        revoke_reason: params[12],
        created_at: params[13],
      });
      return { rows: [], rowCount: 1 };
    }

    if (norm.includes('FROM auth.auth_session WHERE session_id = $1;') && !norm.includes('upstream_tokens_enc')) {
      const found = state.sessions.get(String(params[0]));
      return { rows: found ? ([structuredClone(found)] as Row[]) : [], rowCount: found ? 1 : 0 };
    }

    if (norm.includes('FROM auth.auth_session WHERE user_id = $1') && !norm.includes("status = 'active'")) {
      const userId = String(params[0]);
      const filterClientType = norm.includes('AND client_type = $2') ? String(params[1]) : null;
      let rows = Array.from(state.sessions.values()).filter(
        (s) => s.user_id === userId && (filterClientType === null || s.client_type === filterClientType),
      );
      rows.sort(
        (a, b) =>
          Date.parse(String(b.created_at)) - Date.parse(String(a.created_at)) ||
          String(b.session_id).localeCompare(String(a.session_id)),
      );
      if (norm.includes('LIMIT 1')) {
        rows = rows.slice(0, 1);
      }
      return { rows: structuredClone(rows) as Row[], rowCount: rows.length };
    }

    if (norm.includes("FROM auth.auth_session WHERE status = 'active'")) {
      const rows = Array.from(state.sessions.values()).filter((s) => s.status === 'active');
      return { rows: structuredClone(rows) as Row[], rowCount: rows.length };
    }

    if (norm.includes("SELECT session_id, user_snapshot_json FROM auth.auth_session WHERE user_id = $1 AND status = 'active'")) {
      const rows = Array.from(state.sessions.values())
        .filter((s) => s.user_id === params[0] && s.status === 'active')
        .map((s) => ({
          session_id: s.session_id,
          user_snapshot_json: s.user_snapshot_json,
        }));
      return { rows: structuredClone(rows) as Row[], rowCount: rows.length };
    }

    if (norm.startsWith('UPDATE auth.auth_session SET user_snapshot_json = $2::jsonb')) {
      const session = state.sessions.get(String(params[0]));
      if (!session || session.status !== 'active') return { rows: [], rowCount: 0 };
      session.user_snapshot_json = params[1];
      session.perm_version = Number(params[2]);
      session.perm_hash = params[3];
      return { rows: [], rowCount: 1 };
    }

    if (norm.startsWith("UPDATE auth.auth_session SET status = 'revoked'") && norm.includes('WHERE session_id = $1;')) {
      const session = state.sessions.get(String(params[0]));
      if (!session) return { rows: [], rowCount: 0 };
      session.status = 'revoked';
      session.upstream_tokens_enc = null;
      session.revoked_at = session.revoked_at ?? this.nextIso();
      session.revoke_reason = params[1] ?? session.revoke_reason ?? null;
      return { rows: [], rowCount: 1 };
    }

    if (norm.startsWith("UPDATE auth.auth_session SET status = 'revoked'") && norm.includes("WHERE user_id = $1 AND status = 'active';")) {
      let count = 0;
      for (const session of state.sessions.values()) {
        if (session.user_id === params[0] && session.status === 'active') {
          session.status = 'revoked';
          session.upstream_tokens_enc = null;
          session.revoked_at = this.nextIso();
          session.revoke_reason = params[1] ?? null;
          count += 1;
        }
      }
      return { rows: [], rowCount: count };
    }

    if (norm.startsWith("UPDATE auth.auth_session SET status = 'revoked'") && norm.includes("WHERE status = 'active';")) {
      let count = 0;
      for (const session of state.sessions.values()) {
        if (session.status === 'active') {
          session.status = 'revoked';
          session.upstream_tokens_enc = null;
          session.revoked_at = this.nextIso();
          session.revoke_reason = params[0] ?? null;
          count += 1;
        }
      }
      return { rows: [], rowCount: count };
    }

    if (norm.startsWith('UPDATE auth.auth_session SET upstream_tokens_enc = $2, upstream_token_version = $3')) {
      const session = state.sessions.get(String(params[0]));
      if (!session || session.status !== 'active') return { rows: [], rowCount: 0 };
      session.upstream_tokens_enc = Buffer.from(params[1] as Buffer);
      session.upstream_token_version = Number(params[2]);
      return { rows: [], rowCount: 1 };
    }

    if (norm.startsWith('SELECT upstream_tokens_enc FROM auth.auth_session')) {
      const session = state.sessions.get(String(params[0]));
      if (!session || session.status !== 'active') return { rows: [], rowCount: 0 };
      return {
        rows: [{ upstream_tokens_enc: session.upstream_tokens_enc }] as Row[],
        rowCount: 1,
      };
    }

    if (norm.startsWith('UPDATE auth.auth_session SET upstream_tokens_enc = $3, upstream_token_version = $4')) {
      const session = state.sessions.get(String(params[0]));
      if (
        !session ||
        session.status !== 'active' ||
        session.upstream_tokens_enc === null ||
        Number(session.upstream_token_version) !== Number(params[1])
      ) {
        return { rows: [], rowCount: 0 };
      }
      session.upstream_tokens_enc = Buffer.from(params[2] as Buffer);
      session.upstream_token_version = Number(params[3]);
      return { rows: [], rowCount: 1 };
    }

    if (norm.startsWith('INSERT INTO auth.auth_device_code')) {
      const deviceCodeId = String(params[0]);
      const deviceCodeHash = String(params[1]);
      const userCode = String(params[2]);
      for (const existing of state.deviceCodes.values()) {
        if (
          existing.device_code_id === deviceCodeId ||
          existing.device_code_hash === deviceCodeHash ||
          existing.user_code === userCode
        ) {
          throw new Error('duplicate key value violates unique constraint on auth.auth_device_code');
        }
      }
      state.deviceCodes.set(deviceCodeId, {
        device_code_id: deviceCodeId,
        device_code_hash: deviceCodeHash,
        user_code: userCode,
        client_id: params[3],
        scope: params[4],
        status: params[5],
        approved_user_id: params[6],
        interval_sec: Number(params[7]),
        last_polled_at: params[8],
        expires_at: params[9],
        created_at: params[10],
      });
      return { rows: [], rowCount: 1 };
    }

    if (norm.includes('FROM auth.auth_device_code WHERE device_code_hash = $1')) {
      const found = Array.from(state.deviceCodes.values()).find(
        (dc) => dc.device_code_hash === params[0],
      );
      return { rows: found ? ([structuredClone(found)] as Row[]) : [], rowCount: found ? 1 : 0 };
    }

    if (norm.includes('FROM auth.auth_device_code WHERE user_code = $1')) {
      const found = Array.from(state.deviceCodes.values()).find(
        (dc) => dc.user_code === params[0],
      );
      return { rows: found ? ([structuredClone(found)] as Row[]) : [], rowCount: found ? 1 : 0 };
    }

    if (norm.startsWith("UPDATE auth.auth_device_code SET status = 'EXPIRED', approved_user_id = NULL WHERE status IN ('PENDING', 'APPROVED')")) {
      let count = 0;
      for (const row of state.deviceCodes.values()) {
        if (row.status === 'PENDING' || row.status === 'APPROVED') {
          row.status = 'EXPIRED';
          row.approved_user_id = null;
          count += 1;
        }
      }
      return { rows: [], rowCount: count };
    }

    if (norm.startsWith("UPDATE auth.auth_device_code SET status = 'EXPIRED' WHERE device_code_id = $1")) {
      const row = state.deviceCodes.get(String(params[0]));
      if (!row) return { rows: [], rowCount: 0 };
      row.status = 'EXPIRED';
      return {
        rows: norm.includes('RETURNING') ? ([structuredClone(row)] as Row[]) : [],
        rowCount: 1,
      };
    }

    if (norm.startsWith("UPDATE auth.auth_device_code SET status = 'APPROVED', approved_user_id = $2 WHERE device_code_id = $1")) {
      const row = state.deviceCodes.get(String(params[0]));
      if (!row) return { rows: [], rowCount: 0 };
      row.status = 'APPROVED';
      row.approved_user_id = params[1];
      return { rows: [structuredClone(row)] as Row[], rowCount: 1 };
    }

    if (norm.startsWith("UPDATE auth.auth_device_code SET status = 'DENIED', approved_user_id = NULL WHERE device_code_id = $1")) {
      const row = state.deviceCodes.get(String(params[0]));
      if (!row) return { rows: [], rowCount: 0 };
      row.status = 'DENIED';
      row.approved_user_id = null;
      return { rows: [structuredClone(row)] as Row[], rowCount: 1 };
    }

    if (norm.startsWith('UPDATE auth.auth_device_code SET interval_sec = $2, last_polled_at = $3::timestamptz WHERE device_code_id = $1')) {
      const row = state.deviceCodes.get(String(params[0]));
      if (!row) return { rows: [], rowCount: 0 };
      row.interval_sec = Number(params[1]);
      row.last_polled_at = params[2];
      return { rows: [], rowCount: 1 };
    }

    if (norm.startsWith('UPDATE auth.auth_device_code SET last_polled_at = $2::timestamptz WHERE device_code_id = $1')) {
      const row = state.deviceCodes.get(String(params[0]));
      if (!row) return { rows: [], rowCount: 0 };
      row.last_polled_at = params[1];
      return { rows: [], rowCount: 1 };
    }

    if (norm.startsWith("UPDATE auth.auth_device_code SET status = 'CONSUMED', last_polled_at = $2::timestamptz WHERE device_code_id = $1")) {
      const row = state.deviceCodes.get(String(params[0]));
      if (!row) return { rows: [], rowCount: 0 };
      row.status = 'CONSUMED';
      row.last_polled_at = params[1];
      return { rows: [structuredClone(row)] as Row[], rowCount: 1 };
    }

    if (norm === 'SELECT id FROM cerbos_policies.policy WHERE policy_key = $1;') {
      const found = state.policies.get(String(params[0]));
      return { rows: found ? ([{ id: found.id }] as Row[]) : [], rowCount: found ? 1 : 0 };
    }

    if (norm.startsWith('INSERT INTO cerbos_policies.policy (')) {
      const policyKey = String(params[1]);
      state.policies.set(policyKey, {
        id: String(params[0]),
        policy_key: policyKey,
        domain_id: params[2],
        kind: params[3],
        name: params[4],
        version: params[5],
        scope: params[6],
        description: params[7],
        disabled: Boolean(params[8]),
        definition: Buffer.from(params[9] as Buffer),
        definition_json: params[10],
        updated_at: params[11],
      });
      return { rows: [], rowCount: 1 };
    }

    if (norm.startsWith('INSERT INTO cerbos_policies.policy_revision')) {
      state.policyRevisions.push({ action: params[0], id: params[1] });
      return { rows: [], rowCount: 1 };
    }

    if (norm.includes('FROM cerbos_policies.policy WHERE domain_id = $1')) {
      const rows = Array.from(state.policies.values())
        .filter((p) => p.domain_id === params[0])
        .sort((a, b) => String(a.policy_key).localeCompare(String(b.policy_key)));
      return { rows: structuredClone(rows) as Row[], rowCount: rows.length };
    }

    if (norm.includes('FROM cerbos_policies.policy ORDER BY policy_key ASC')) {
      const rows = Array.from(state.policies.values()).sort((a, b) =>
        String(a.policy_key).localeCompare(String(b.policy_key)),
      );
      return { rows: structuredClone(rows) as Row[], rowCount: rows.length };
    }

    if (norm.startsWith('DELETE FROM cerbos_policies.policy WHERE policy_key = $1')) {
      const policyKey = String(params[0]);
      const found = state.policies.get(policyKey);
      if (!found) return { rows: [], rowCount: 0 };
      state.policies.delete(policyKey);
      return { rows: [structuredClone(found)] as Row[], rowCount: 1 };
    }

    if (norm.includes('FROM control.data_release_pointer WHERE domain_id = $1')) {
      const found = state.releasePointers.get(String(params[0]));
      return { rows: found ? ([structuredClone(found)] as Row[]) : [], rowCount: found ? 1 : 0 };
    }

    if (norm.startsWith('INSERT INTO control.data_release_pointer (')) {
      const domainId = String(params[0]);
      const switchedAt = norm.includes('VALUES ($1, $2, $3, $4, $5, now()')
        ? this.nextIso()
        : String(params[5]);
      const row = norm.includes('VALUES ($1, $2, $3, $4, $5, now()')
        ? {
            domain_id: domainId,
            active_version: params[1],
            previous_version: params[2],
            manifest_path: params[3],
            switched_by: params[4],
            switched_at: switchedAt,
            manifest_sha256: params[5],
            storage_backend: params[6],
            storage_bucket: params[7],
            storage_prefix: params[8],
            is_synthetic: Boolean(params[9]),
            source_mode: params[10],
            pointer_revision: Number(params[11]),
            batch_id: params[12],
          }
        : {
            domain_id: domainId,
            active_version: params[1],
            previous_version: params[2],
            manifest_path: params[3],
            switched_by: params[4],
            switched_at: switchedAt,
            manifest_sha256: params[6] ?? null,
            storage_backend: params[7] ?? 'local',
            storage_bucket: params[8] ?? null,
            storage_prefix: params[9] ?? '',
            is_synthetic: params[10] !== undefined ? Boolean(params[10]) : true,
            source_mode: params[11] ?? 'local-synthetic',
            pointer_revision: params[12] !== undefined ? Number(params[12]) : 0,
            batch_id: params[13] ?? null,
          };
      state.releasePointers.set(domainId, row);
      return {
        rows: norm.includes('RETURNING') ? ([structuredClone(row)] as Row[]) : [],
        rowCount: 1,
      };
    }

    if (norm.startsWith('UPDATE control.data_release_pointer')) {
      const domainId = String(params[0]);
      const existing = state.releasePointers.get(domainId);
      if (!existing) {
        return { rows: [], rowCount: 0 };
      }
      const row = {
        domain_id: domainId,
        active_version: params[1],
        previous_version: params[2],
        manifest_path: params[3],
        switched_by: params[4],
        switched_at: this.nextIso(),
        manifest_sha256: params[5],
        storage_backend: params[6],
        storage_bucket: params[7],
        storage_prefix: params[8],
        is_synthetic: Boolean(params[9]),
        source_mode: params[10],
        pointer_revision: Number(params[11]),
        batch_id: null,
      };
      state.releasePointers.set(domainId, row);
      return { rows: [structuredClone(row)] as Row[], rowCount: 1 };
    }

    if (norm.startsWith('INSERT INTO control.lake_release_version')) {
      const key = `${params[0]}\u0000${params[1]}`;
      if (state.lakeVersions.has(key)) {
        return { rows: [], rowCount: 0 };
      }
      state.lakeVersions.set(key, {
        domain_id: params[0],
        data_version: params[1],
        manifest_path: params[2],
        manifest_sha256: params[3],
        artifact_count: Number(params[4]),
        total_byte_size: Number(params[5]),
        storage_backend: params[6],
        storage_bucket: params[7],
        storage_prefix: params[8],
        is_synthetic: Boolean(params[9]),
        source_mode: params[10],
        manifest_json: params[11],
        published_by: params[12],
        published_at: params[13],
        verified_at: params[14],
      });
      return { rows: [{ domain_id: params[0] }] as Row[], rowCount: 1 };
    }

    if (norm.includes('FROM control.lake_release_version WHERE domain_id = $1 AND data_version = $2')) {
      const found = state.lakeVersions.get(`${params[0]}\u0000${params[1]}`);
      return { rows: found ? ([structuredClone(found)] as Row[]) : [], rowCount: found ? 1 : 0 };
    }

    if (norm.includes('FROM control.lake_release_version WHERE domain_id = $1')) {
      let rows = Array.from(state.lakeVersions.values()).filter((v) => v.domain_id === params[0]);
      rows.sort(
        (a, b) =>
          String(b.published_at).localeCompare(String(a.published_at)) ||
          String(b.data_version).localeCompare(String(a.data_version)),
      );
      if (norm.includes('LIMIT $2')) {
        rows = rows.slice(0, Number(params[1]));
      }
      return { rows: structuredClone(rows) as Row[], rowCount: rows.length };
    }

    if (norm.startsWith('INSERT INTO control.data_release_pointer_history')) {
      const action = norm.includes("'ROLLBACK'")
        ? 'ROLLBACK'
        : norm.includes("'BOOTSTRAP'")
          ? 'BOOTSTRAP'
          : 'PROMOTE';
      const row = {
        history_id: state.nextPointerHistoryId++,
        domain_id: params[0],
        action,
        from_version: params[1],
        to_version: params[2],
        manifest_path: params[3],
        manifest_sha256: params[4],
        pointer_revision: Number(params[5]),
        switched_by: params[6],
        reason: params[7],
        switched_at: params[8],
      };
      state.releasePointerHistory.push(row);
      return { rows: [], rowCount: 1 };
    }

    if (norm.includes('FROM control.data_release_pointer_history WHERE domain_id = $1')) {
      let rows = state.releasePointerHistory.filter((h) => h.domain_id === params[0]);
      rows.sort(
        (a, b) =>
          String(b.switched_at).localeCompare(String(a.switched_at)) ||
          Number(b.history_id) - Number(a.history_id),
      );
      if (norm.includes('LIMIT $2')) {
        rows = rows.slice(0, Number(params[1]));
      }
      return { rows: structuredClone(rows) as Row[], rowCount: rows.length };
    }

    if (norm.startsWith('INSERT INTO control.etl_field_binding')) {
      const key = `${params[0]}\u0000${params[1]}\u0000${params[2]}\u0000${params[3]}`;
      state.fieldBindings.set(key, {
        domain_id: params[0],
        source_app_token: params[1],
        source_table_id: params[2],
        field_id: params[3],
        field_key: params[4],
        canonical_column: params[5],
        field_type: Number(params[6]),
        etl_contract: params[7],
        display_name: params[8],
        updated_at: params[9],
      });
      return { rows: [], rowCount: 1 };
    }

    if (norm.includes('FROM control.etl_field_binding')) {
      const rows = Array.from(state.fieldBindings.entries())
        .filter(([, row]) => !norm.includes('WHERE domain_id = $1') || row.domain_id === params[0])
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([, row]) => structuredClone(row));
      return { rows: rows as Row[], rowCount: rows.length };
    }

    if (norm.startsWith('INSERT INTO control.etl_batch_audit')) {
      const batchId = String(params[0]);
      state.batchAudits.set(batchId, {
        batch_id: batchId,
        domain_id: params[1],
        status: params[2],
        gate_summary: params[3],
        row_counts: params[4],
        started_at: params[5],
        completed_at: params[6],
      });
      return { rows: [], rowCount: 1 };
    }

    if (norm.includes('FROM control.etl_batch_audit')) {
      let rows = Array.from(state.batchAudits.values());
      let idx = 0;
      if (norm.includes('domain_id = $1')) {
        const domainId = params[idx++];
        rows = rows.filter((r) => r.domain_id === domainId);
      }
      rows.sort(
        (a, b) =>
          String(b.started_at).localeCompare(String(a.started_at)) ||
          String(b.batch_id).localeCompare(String(a.batch_id)),
      );
      if (norm.includes('LIMIT $')) {
        const limit = Number(params[idx]);
        rows = rows.slice(0, limit);
      }
      return { rows: structuredClone(rows) as Row[], rowCount: rows.length };
    }

    if (norm.startsWith('INSERT INTO control.daily_report_archive')) {
      const key = `${params[0]}\u0000${params[1]}\u0000${params[2]}\u0000${params[3]}`;
      const existing = state.dailyReports.get(key);
      const reportId = existing ? Number(existing.report_id) : state.nextReportId++;
      const row = {
        report_id: reportId,
        domain_id: params[0],
        report_date: params[1],
        dept_id: params[2],
        report_type: params[3],
        data_cutoff_date: params[4],
        is_fallback_yesterday: Boolean(params[5]),
        metrics_json: params[6],
        rendered_zh: params[7],
        rendered_en: params[8],
        created_at: existing ? existing.created_at : params[9],
      };
      state.dailyReports.set(key, row);
      return { rows: [structuredClone(row)] as Row[], rowCount: 1 };
    }

    if (norm.includes('FROM control.daily_report_archive')) {
      let rows = Array.from(state.dailyReports.values());
      let pIdx = 0;
      if (norm.includes('domain_id = $')) {
        const v = params[pIdx++];
        rows = rows.filter((r) => r.domain_id === v);
      }
      if (norm.includes('report_date = $')) {
        const v = params[pIdx++];
        rows = rows.filter((r) => r.report_date === v);
      }
      if (norm.includes('dept_id = $')) {
        const v = params[pIdx++];
        rows = rows.filter((r) => r.dept_id === v);
      }
      if (norm.includes('report_type = $')) {
        const v = params[pIdx++];
        rows = rows.filter((r) => r.report_type === v);
      }
      rows.sort(
        (a, b) =>
          String(b.report_date).localeCompare(String(a.report_date)) ||
          Number(b.report_id) - Number(a.report_id),
      );
      if (norm.includes('LIMIT $')) {
        const limit = Number(params[pIdx]);
        rows = rows.slice(0, limit);
      }
      return { rows: structuredClone(rows) as Row[], rowCount: rows.length };
    }

    if (norm.includes('FROM control.permissions_policy_config WHERE domain_id = $1')) {
      const domainId = String(params[0]);
      const row = state.permissionsPolicyConfigs.get(domainId);
      return {
        rows: row ? ([structuredClone(row)] as Row[]) : [],
        rowCount: row ? 1 : 0,
      };
    }

    if (norm.startsWith('INSERT INTO control.permissions_policy_config')) {
      const domainId = String(params[0]);
      const row = {
        domain_id: domainId,
        config_json: params[1],
        updated_by: params[2],
        updated_at: params[3],
      };
      state.permissionsPolicyConfigs.set(domainId, row);
      return { rows: [structuredClone(row)] as Row[], rowCount: 1 };
    }

    if (norm.startsWith('SELECT domain_id, user_id, role_id, order_index, assigned_by, assigned_at FROM control.user_role_assignments')) {
      const domainId = String(params[0]);
      const rows = Array.from(state.userRoleAssignments.values())
        .filter((r) => r.domain_id === domainId)
        .sort(
          (a, b) =>
            String(a.user_id).localeCompare(String(b.user_id)) ||
            Number(a.order_index ?? 0) - Number(b.order_index ?? 0) ||
            String(a.role_id).localeCompare(String(b.role_id)),
        );
      return { rows: structuredClone(rows) as Row[], rowCount: rows.length };
    }

    if (norm.startsWith('DELETE FROM control.user_role_assignments WHERE domain_id = $1')) {
      const domainId = String(params[0]);
      let deleted = 0;
      for (const [key, row] of state.userRoleAssignments.entries()) {
        if (row.domain_id === domainId) {
          state.userRoleAssignments.delete(key);
          deleted += 1;
        }
      }
      return { rows: [], rowCount: deleted };
    }

    if (norm.startsWith('INSERT INTO control.user_role_assignments')) {
      const domainId = String(params[0]);
      const userId = String(params[1]);
      const roleId = String(params[2]);
      const row = {
        domain_id: domainId,
        user_id: userId,
        role_id: roleId,
        order_index: Number(params[3] ?? 0),
        assigned_by: params[4],
        assigned_at: params[5],
      };
      state.userRoleAssignments.set(`${domainId}\u0000${userId}\u0000${roleId}`, row);
      return { rows: [structuredClone(row)] as Row[], rowCount: 1 };
    }

    if (norm.startsWith('SELECT domain_id, entry_type, entry_value, created_by, created_at FROM control.login_allowlist')) {
      const domainId = String(params[0]);
      const rows = Array.from(state.loginAllowlist.values())
        .filter((r) => r.domain_id === domainId)
        .sort(
          (a, b) =>
            String(a.entry_type).localeCompare(String(b.entry_type)) ||
            String(a.entry_value).localeCompare(String(b.entry_value)),
        );
      return { rows: structuredClone(rows) as Row[], rowCount: rows.length };
    }

    if (norm.startsWith('DELETE FROM control.login_allowlist WHERE domain_id = $1')) {
      const domainId = String(params[0]);
      let deleted = 0;
      for (const [key, row] of state.loginAllowlist.entries()) {
        if (row.domain_id === domainId) {
          state.loginAllowlist.delete(key);
          deleted += 1;
        }
      }
      return { rows: [], rowCount: deleted };
    }

    if (norm.startsWith('INSERT INTO control.login_allowlist')) {
      const domainId = String(params[0]);
      const entryType = String(params[1]);
      const entryValue = String(params[2]);
      const row = {
        domain_id: domainId,
        entry_type: entryType,
        entry_value: entryValue,
        created_by: params[3],
        created_at: params[4],
      };
      state.loginAllowlist.set(`${domainId}\u0000${entryType}\u0000${entryValue}`, row);
      return { rows: [structuredClone(row)] as Row[], rowCount: 1 };
    }

    if (norm.startsWith('INSERT INTO auth.auth_perm_audit_log')) {
      const hasOccurredAt = norm.includes('( occurred_at,');
      let p = 0;
      const occurredAt = hasOccurredAt ? String(params[p++]) : this.nextIso();
      const row = {
        audit_id: state.nextAuditId++,
        occurred_at: occurredAt,
        actor_user_id: params[p++],
        target_user_id: params[p++],
        event_action: params[p++],
        channel: params[p++],
        resource_kind: params[p++],
        perm_hash: params[p++],
        decision: params[p++],
        detail_json: params[p++],
      };
      state.auditLogs.push(row);
      return { rows: [structuredClone(row)] as Row[], rowCount: 1 };
    }

    if (norm.includes('FROM auth.auth_perm_audit_log')) {
      let rows = [...state.auditLogs];
      let pIdx = 0;
      if (norm.includes('actor_user_id = $')) {
        const v = params[pIdx++];
        rows = rows.filter((r) => r.actor_user_id === v);
      }
      if (norm.includes('target_user_id = $')) {
        const v = params[pIdx++];
        rows = rows.filter((r) => r.target_user_id === v);
      }
      if (norm.includes('event_action = $')) {
        const v = params[pIdx++];
        rows = rows.filter((r) => r.event_action === v);
      }
      if (norm.includes('channel = $')) {
        const v = params[pIdx++];
        rows = rows.filter((r) => r.channel === v);
      }
      rows.sort((a, b) => Number(b.audit_id) - Number(a.audit_id));
      if (norm.includes('LIMIT $')) {
        const limit = Number(params[pIdx]);
        rows = rows.slice(0, limit);
      }
      return { rows: structuredClone(rows) as Row[], rowCount: rows.length };
    }

    if (norm.startsWith('SELECT COALESCE(MAX(order_index), -1) + 1 AS next_order FROM control.saved_views')) {
      const hasDomain = norm.includes('WHERE domain_id = $1 AND user_id = $2');
      const domainId = hasDomain ? String(params[0]) : undefined;
      const userId = String(params[hasDomain ? 1 : 0]);
      const scope = String(params[hasDomain ? 2 : 1]);
      const excludeId = String(params[hasDomain ? 3 : 2]);
      let maxOrder = -1;
      for (const row of state.savedViews.values()) {
        if (
          (!hasDomain || (row.domain_id ?? 'default') === domainId) &&
          row.user_id === userId &&
          row.scope === scope &&
          row.id !== excludeId
        ) {
          const order = Number(row.order_index);
          if (order > maxOrder) maxOrder = order;
        }
      }
      return { rows: [{ next_order: maxOrder + 1 }] as Row[], rowCount: 1 };
    }

    if (norm.startsWith('SELECT') && norm.includes('FROM control.saved_views')) {
      if (norm.includes('WHERE domain_id = $1 AND id = ANY($2::text[])')) {
        const domainId = String(params[0]);
        const ids = Array.isArray(params[1]) ? params[1].map((v) => String(v)) : [];
        const rows = ids
          .map((id) => state.savedViews.get(`${domainId}\u0000${id}`))
          .filter((r): r is Record<string, unknown> => Boolean(r));
        return { rows: structuredClone(rows) as Row[], rowCount: rows.length };
      }
      if (norm.includes('WHERE id = ANY($1::text[])')) {
        const ids = Array.isArray(params[0]) ? params[0].map((v) => String(v)) : [];
        const rows = ids
          .map((id) =>
            Array.from(state.savedViews.values()).find((r) => r.id === id),
          )
          .filter((r): r is Record<string, unknown> => Boolean(r));
        return { rows: structuredClone(rows) as Row[], rowCount: rows.length };
      }
      if (norm.includes('WHERE domain_id = $1 AND id = $2')) {
        const found = state.savedViews.get(`${String(params[0])}\u0000${String(params[1])}`);
        return { rows: found ? ([structuredClone(found)] as Row[]) : [], rowCount: found ? 1 : 0 };
      }
      if (norm.includes('WHERE id = $1 AND domain_id = $2')) {
        const found = state.savedViews.get(`${String(params[1])}\u0000${String(params[0])}`);
        return { rows: found ? ([structuredClone(found)] as Row[]) : [], rowCount: found ? 1 : 0 };
      }
      if (norm.includes('WHERE id = $1')) {
        const targetId = String(params[0]);
        const found =
          state.savedViews.get(`default\u0000${targetId}`) ??
          Array.from(state.savedViews.values()).find((r) => r.id === targetId);
        return { rows: found ? ([structuredClone(found)] as Row[]) : [], rowCount: found ? 1 : 0 };
      }
      if (norm.includes('WHERE domain_id = $1 AND user_id = $2 AND scope = $3')) {
        const domainId = String(params[0]);
        const userId = String(params[1]);
        const scope = String(params[2]);
        const rows = Array.from(state.savedViews.values())
          .filter(
            (r) =>
              (r.domain_id ?? 'default') === domainId && r.user_id === userId && r.scope === scope,
          )
          .sort(
            (a, b) =>
              Number(a.order_index) - Number(b.order_index) ||
              String(a.created_at).localeCompare(String(b.created_at)) ||
              String(a.id).localeCompare(String(b.id)),
          );
        return { rows: structuredClone(rows) as Row[], rowCount: rows.length };
      }
      if (norm.includes('WHERE domain_id = $1 AND user_id = $2')) {
        const domainId = String(params[0]);
        const userId = String(params[1]);
        const rows = Array.from(state.savedViews.values())
          .filter((r) => (r.domain_id ?? 'default') === domainId && r.user_id === userId)
          .sort(
            (a, b) =>
              Number(a.order_index) - Number(b.order_index) ||
              String(a.created_at).localeCompare(String(b.created_at)) ||
              String(a.id).localeCompare(String(b.id)),
          );
        return { rows: structuredClone(rows) as Row[], rowCount: rows.length };
      }
      if (norm.includes('WHERE user_id = $1 AND scope = $2')) {
        const userId = String(params[0]);
        const scope = String(params[1]);
        const rows = Array.from(state.savedViews.values())
          .filter((r) => r.user_id === userId && r.scope === scope)
          .sort(
            (a, b) =>
              Number(a.order_index) - Number(b.order_index) ||
              String(a.created_at).localeCompare(String(b.created_at)) ||
              String(a.id).localeCompare(String(b.id)),
          );
        return { rows: structuredClone(rows) as Row[], rowCount: rows.length };
      }
      if (norm.includes('WHERE user_id = $1')) {
        const userId = String(params[0]);
        const rows = Array.from(state.savedViews.values())
          .filter((r) => r.user_id === userId)
          .sort(
            (a, b) =>
              Number(a.order_index) - Number(b.order_index) ||
              String(a.created_at).localeCompare(String(b.created_at)) ||
              String(a.id).localeCompare(String(b.id)),
          );
        return { rows: structuredClone(rows) as Row[], rowCount: rows.length };
      }
    }

    if (norm.startsWith('INSERT INTO control.saved_views')) {
      const id = String(params[0]);
      const domainId = String(params[1]);
      const userId = String(params[2]);
      const key = `${domainId}\u0000${id}`;
      const existing = state.savedViews.get(key);
      if (existing && existing.user_id !== userId) {
        return { rows: [], rowCount: 0 };
      }
      const row = {
        id,
        domain_id: domainId,
        user_id: userId,
        scope: String(params[3]),
        name: String(params[4]),
        config_json: typeof params[5] === 'string' ? JSON.parse(params[5]) : params[5],
        order_index: Number(params[6]),
        created_at: existing ? existing.created_at : String(params[7]),
        updated_at: String(params[8]),
      };
      state.savedViews.set(key, row);
      return { rows: [structuredClone(row)] as Row[], rowCount: 1 };
    }

    if (norm.startsWith('DELETE FROM control.saved_views')) {
      const domainId = String(params[0]);
      const id = String(params[1]);
      const userId = String(params[2]);
      const key = `${domainId}\u0000${id}`;
      const existing = state.savedViews.get(key);
      if (!existing || existing.user_id !== userId) {
        return { rows: [], rowCount: 0 };
      }
      state.savedViews.delete(key);
      return { rows: [], rowCount: 1 };
    }

    if (norm.startsWith('UPDATE control.saved_views SET order_index = $1')) {
      const orderIndex = Number(params[0]);
      const updatedAt = String(params[1]);
      const domainId = String(params[2]);
      const id = String(params[3]);
      const userId = String(params[4]);
      const scope = String(params[5]);
      const existing = state.savedViews.get(`${domainId}\u0000${id}`);
      if (!existing || existing.user_id !== userId || existing.scope !== scope) {
        return { rows: [], rowCount: 0 };
      }
      existing.order_index = orderIndex;
      existing.updated_at = updatedAt;
      return { rows: [structuredClone(existing)] as Row[], rowCount: 1 };
    }

    throw new Error(`MockPgPoolLike unhandled SQL: ${norm}`);
  }
}

function createPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function makeSyntheticUser(userId: string, deptId = 'dept-root'): OrgDirectoryUserRecord {
  return {
    userId,
    displayName: `Synthetic ${userId}`,
    primaryDeptId: deptId,
    status: 'active',
    externalProvider: 'mock',
    externalSubjectId: `ext-${userId}`,
    ancestorDeptIds: ['dept-root'],
    deptIds: [deptId],
    roles: ['platform_user'],
    permVersion: 1,
    isSynthetic: true,
    lastEventTs: 1000,
    lastEventId: `evt-${userId}`,
    attributes: { level: 2, flags: ['alpha'] },
  };
}

function makePersistedSession(
  sessionId: string,
  userId: string,
  epoch: number,
): PersistedSessionRecord {
  const user: AuthUserIdentity = {
    userId,
    displayName: `Synthetic ${userId}`,
    departmentId: 'dept-analytics',
    ancestorDeptIds: ['dept-root', 'dept-analytics'],
    roles: ['platform_user'],
    activeSecurityEpoch: epoch,
    permVersion: 1,
    isSynthetic: true,
    externalProvider: 'mock',
    externalSubjectId: `ext-${userId}`,
  };
  return {
    sessionId,
    userId,
    providerId: 'mock',
    clientType: 'WEB',
    user,
    status: 'active',
    securityEpoch: epoch,
    permVersion: 1,
    permHash: `hash-${userId}-v1`,
    createdAtMs: 1_700_000_000_000,
    expiresAtMs: 1_700_086_400_000,
  };
}

async function runControlPlaneParitySuite(
  createStore: () => Promise<ControlPlaneStore>,
): Promise<void> {
  const store = await createStore();

  const initialEpoch = await store.getSecurityEpoch();
  assert.equal(initialEpoch.globalEpoch, 1);
  assert.equal(initialEpoch.mcpEnabled, true);
  assert.equal(initialEpoch.killSwitchActive, false);
  assert.equal(initialEpoch.policyRevision, 1);

  const childDept: OrgDirectoryDepartmentRecord = {
    deptId: 'dept-child',
    parentDeptId: 'dept-missing-parent',
    name: 'Analytics Child',
    ancestorDeptIds: ['dept-root', 'dept-missing-parent'],
    externalProvider: 'mock',
    externalId: 'ext-child',
    isDeleted: false,
    lastEventTs: 101,
    lastEventId: 'evt-d1',
    unresolvedParent: true,
  };
  await store.upsertDepartment(childDept);
  const depts = await store.listDepartments();
  assert.equal(depts.length, 1);
  assert.deepEqual(depts[0]?.ancestorDeptIds, ['dept-root', 'dept-missing-parent']);
  assert.equal(depts[0]?.unresolvedParent, true);

  const injectedName = "Alice'; DROP TABLE auth.org_user; --";
  const user: OrgDirectoryUserRecord = {
    ...makeSyntheticUser('u-alice', 'dept-child'),
    displayName: injectedName,
  };
  await store.upsertUser(user);
  const fetchedById = await store.getUser('u-alice');
  const fetchedByExt = await store.getUserByExternalSubject('mock', 'ext-u-alice');
  assert.equal(fetchedById?.displayName, injectedName);
  assert.equal(fetchedByExt?.userId, 'u-alice');
  assert.deepEqual(fetchedById?.attributes, { level: 2, flags: ['alpha'] });

  const cursor: OrgSyncCursor = {
    providerId: 'mock',
    cursor: 'cur-42',
    watermarkTs: 999,
    updatedAt: '2026-12-10T08:00:00.000Z',
  };
  await store.setOrgCursor(cursor);
  assert.deepEqual(await store.getOrgCursor('mock'), cursor);
  assert.equal(await store.hasProcessedOrgEvent('evt-100'), false);
  await store.recordProcessedOrgEvent('evt-100', 'mock', 'user.created');
  assert.equal(await store.hasProcessedOrgEvent('evt-100'), true);
  assert.deepEqual(await store.listProcessedOrgEventIds(), ['evt-100']);

  const s1 = makePersistedSession('sess-1', 'u-alice', 1);
  const s2 = makePersistedSession('sess-2', 'u-alice', 1);
  const s3 = makePersistedSession('sess-3', 'u-bob', 1);
  await store.createSession(s1);
  await store.createSession(s2);
  await store.createSession(s3);

  assert.equal((await store.listActiveSessions()).length, 3);
  assert.equal(
    await store.compareAndSwapUpstreamTokens('sess-1', 1, {
      accessToken: 'should-fail-before-set',
      expiresAtMs: 2_000_000,
      tokenVersion: 2,
    }),
    false,
  );

  await store.setUpstreamTokens('sess-1', {
    accessToken: 'tok-v1',
    refreshToken: 'ref-v1',
    expiresAtMs: 2_000_000,
    tokenVersion: 1,
  });
  assert.equal((await store.getUpstreamTokens('sess-1'))?.accessToken, 'tok-v1');

  assert.equal(
    await store.compareAndSwapUpstreamTokens('sess-1', 1, {
      accessToken: 'tok-v2',
      refreshToken: 'ref-v2',
      expiresAtMs: 2_500_000,
      tokenVersion: 2,
    }),
    true,
  );
  assert.equal(
    await store.compareAndSwapUpstreamTokens('sess-1', 1, {
      accessToken: 'tok-stale',
      expiresAtMs: 3_000_000,
      tokenVersion: 3,
    }),
    false,
  );
  assert.equal((await store.getUpstreamTokens('sess-1'))?.accessToken, 'tok-v2');

  const syncedCount = await store.syncUserSessions(
    'u-alice',
    {
      departmentId: 'dept-new',
      ancestorDeptIds: ['dept-root', 'dept-new'],
      permVersion: 4,
      roles: ['platform_admin'],
    },
    'permhash-v4',
  );
  assert.equal(syncedCount, 2);
  const reloadedS1 = await store.getSession('sess-1');
  assert.equal(reloadedS1?.permVersion, 4);
  assert.equal(reloadedS1?.permHash, 'permhash-v4');
  assert.deepEqual(reloadedS1?.user.roles, ['platform_admin']);

  assert.equal(await store.revokeSession('sess-2', 'manual_logout'), true);
  assert.equal((await store.getSession('sess-2'))?.status, 'revoked');
  assert.equal(await store.getUpstreamTokens('sess-2'), null);

  const declarativePolicy: DeclarativeCerbosPolicy = {
    id: 'sample-domain:ledger_row',
    kind: 'resource',
    resource: 'ledger_row',
    version: 'default',
    layer: 'layer2_row',
    rules: [
      {
        id: 'allow-dept',
        actions: ['view_detail'],
        effect: 'EFFECT_ALLOW',
        roles: ['platform_user'],
        condition: {
          kind: 'resource_attr_in_principal_list',
          resourceAttr: 'owner_dept_id',
          principalAttr: 'allowed_dept_ids',
        },
      },
    ],
  };
  const policyRecord: StoredCerbosPolicyRecord = {
    id: 'sample-domain:ledger_row',
    domainId: 'sample-domain',
    kind: 'resource',
    resource: 'ledger_row',
    version: 'default',
    scope: 'sample',
    description: 'Generic row scope',
    disabled: false,
    policy: declarativePolicy,
    updatedAt: '2026-12-10T08:05:00.000Z',
  };
  const afterPolicyUpsert = await store.upsertPolicy(policyRecord, 'u-admin');
  assert.equal(afterPolicyUpsert.policyRevision, 2);
  const policies = await store.listPolicies('sample-domain');
  assert.equal(policies.length, 1);
  assert.deepEqual(policies[0]?.policy, declarativePolicy);

  assert.equal(await store.deletePolicy('sample-domain:ledger_row', 'u-admin'), true);
  assert.equal(await store.deletePolicy('sample-domain:ledger_row', 'u-admin'), false);
  assert.equal((await store.listPolicies('sample-domain')).length, 0);

  const pointer: ControlReleasePointerRecord = {
    domainId: 'sample-domain',
    activeVersion: '2026-12-10-02',
    previousVersion: '2026-12-10-01',
    manifestPath: 'lake/v=2026-12-10-02/release-manifest.json',
    switchedBy: 'u-admin',
    switchedAt: '2026-12-10T08:10:00.000Z',
  };
  await store.upsertReleasePointer(pointer);
  assert.deepEqual(await store.getReleasePointer('sample-domain'), pointer);

  const binding: EtlFieldBindingRecord = {
    domainId: 'sample-domain',
    sourceAppToken: 'app-1',
    sourceTableId: 'tbl-1',
    fieldId: 'fld-1',
    fieldKey: 'owner_dept',
    canonicalColumn: 'owner_dept_id',
    fieldType: 1,
    etlContract: 'CRITICAL',
    displayName: 'Owner Dept',
    updatedAt: '2026-12-10T08:11:00.000Z',
  };
  await store.upsertFieldBinding(binding);
  assert.deepEqual(await store.listFieldBindings('sample-domain'), [binding]);

  const batchAudit: EtlBatchAuditRecord = {
    batchId: 'batch-001',
    domainId: 'sample-domain',
    status: 'PASSED',
    gateSummary: { nullRate: 0 },
    rowCounts: { ods: 120, dwd: 120 },
    startedAt: '2026-12-10T08:12:00.000Z',
    completedAt: '2026-12-10T08:13:00.000Z',
  };
  await store.upsertBatchAudit(batchAudit);
  assert.deepEqual(await store.listBatchAudits('sample-domain', 10), [batchAudit]);

  const report1: DailyReportArchiveRecord = {
    domainId: 'sample-domain',
    reportDate: '2026-12-10',
    deptId: 'dept-root',
    reportType: 'DAILY',
    dataCutoffDate: '2026-12-09',
    isFallbackYesterday: false,
    metrics: { totalCount: 42 },
    renderedZh: 'zh-v1',
    renderedEn: 'en-v1',
    createdAt: '2026-12-10T12:00:00.000Z',
  };
  const saved1 = await store.upsertDailyReport(report1);
  assert.equal(saved1.reportId, 1);
  const saved2 = await store.upsertDailyReport({ ...report1, renderedEn: 'en-v2' });
  assert.equal(saved2.reportId, 1);
  assert.equal(saved2.renderedEn, 'en-v2');
  assert.equal((await store.listDailyReports({ domainId: 'sample-domain' })).length, 1);

  const audit1 = await store.appendAuditLog({
    actorUserId: 'u-alice',
    eventAction: 'DRILLDOWN_EVAL',
    channel: 'WEB',
    resourceKind: 'ledger_row',
    permHash: 'permhash-v4',
    decision: 'ALLOW',
    detail: { rowCount: 5 },
  });
  assert.equal(audit1.auditId, 1);

  const ksResult = await store.triggerKillSwitch({
    actorUserId: 'u-admin',
    reason: 'security_incident',
    disableMcp: true,
  });
  assert.equal(ksResult.globalEpoch, 2);
  assert.equal(ksResult.killSwitchActive, true);
  assert.equal(ksResult.mcpEnabled, false);
  assert.equal(ksResult.revokedSessions, 2);
  assert.equal(await store.getUpstreamTokens('sess-1'), null);
  assert.equal((await store.listActiveSessions()).length, 0);

  const ksLogs = await store.listAuditLogs({ eventAction: 'KILL_SWITCH_TRIGGERED', limit: 5 });
  assert.equal(ksLogs.length, 1);
  assert.equal(ksLogs[0]?.decision, 'PURGE');
  assert.equal(ksLogs[0]?.actorUserId, 'u-admin');

  const webSess1: PersistedSessionRecord = {
    ...makePersistedSession('sess-web-old', 'u-sessions', 2),
    createdAtMs: 1_700_000_100_000,
    expiresAtMs: 1_700_086_500_000,
    clientType: 'WEB',
    deviceCodeId: null,
  };
  const mcpSess1: PersistedSessionRecord = {
    ...makePersistedSession('sess-mcp-1', 'u-sessions', 2),
    createdAtMs: 1_700_000_200_000,
    expiresAtMs: 1_700_086_600_000,
    clientType: 'MCP',
    deviceCodeId: 'dc-sess-1',
  };
  const webSess2: PersistedSessionRecord = {
    ...makePersistedSession('sess-web-new', 'u-sessions', 2),
    createdAtMs: 1_700_000_300_000,
    expiresAtMs: 1_700_086_700_000,
    clientType: 'WEB',
    deviceCodeId: null,
  };
  const mcpSess2: PersistedSessionRecord = {
    ...makePersistedSession('sess-mcp-2', 'u-sessions', 2),
    createdAtMs: 1_700_000_400_000,
    expiresAtMs: 1_700_086_800_000,
    clientType: 'MCP',
    deviceCodeId: 'dc-sess-2',
    status: 'revoked',
    revokedAtMs: 1_700_000_450_000,
    revokeReason: 'manual_revoke',
  };
  await store.createSession(webSess1);
  await store.createSession(mcpSess1);
  await store.createSession(webSess2);
  await store.createSession(mcpSess2);

  const allUserSessions = await store.listUserSessions('u-sessions');
  assert.deepEqual(
    allUserSessions.map((s) => s.sessionId),
    ['sess-mcp-2', 'sess-web-new', 'sess-mcp-1', 'sess-web-old'],
  );
  const mcpOnlySessions = await store.listUserSessions('u-sessions', 'MCP');
  assert.deepEqual(
    mcpOnlySessions.map((s) => [s.sessionId, s.clientType, s.deviceCodeId]),
    [
      ['sess-mcp-2', 'MCP', 'dc-sess-2'],
      ['sess-mcp-1', 'MCP', 'dc-sess-1'],
    ],
  );
  const webOnlySessions = await store.listUserSessions('u-sessions', 'WEB');
  assert.deepEqual(
    webOnlySessions.map((s) => [s.sessionId, s.clientType, s.deviceCodeId]),
    [
      ['sess-web-new', 'WEB', null],
      ['sess-web-old', 'WEB', null],
    ],
  );
  assert.equal((await store.getLatestUserSession('u-sessions'))?.sessionId, 'sess-mcp-2');
  assert.equal((await store.getLatestUserSession('u-sessions', 'MCP'))?.sessionId, 'sess-mcp-2');
  assert.equal((await store.getLatestUserSession('u-sessions', 'WEB'))?.sessionId, 'sess-web-new');
  assert.equal(await store.getLatestUserSession('u-nonexistent'), null);

  assert.equal(await store.getDeviceCodeByHash('missing-hash'), null);
  assert.equal(await store.getDeviceCodeByUserCode('MISSING'), null);
  assert.deepEqual(await store.pollDeviceCode('missing-hash', 'cli-1', 1_700_000_000_000), {
    outcome: 'not_found',
  });
  assert.deepEqual(await store.approveDeviceCode('MISSING', 'u-alice', 1_700_000_000_000), {
    updated: false,
    record: null,
    reason: 'not_found',
  });
  assert.deepEqual(await store.denyDeviceCode('MISSING', 1_700_000_000_000), {
    updated: false,
    record: null,
    reason: 'not_found',
  });

  const baseNow = 1_700_000_000_000;
  const dc1: DeviceCodeRecord = {
    deviceCodeId: 'dc-id-1',
    deviceCodeHash: 'hash-dc-1',
    userCode: 'ABCD-1234',
    clientId: 'local-mcp-cli',
    scope: 'mcp:read',
    status: 'PENDING',
    approvedUserId: null,
    intervalSec: 5,
    lastPolledAtMs: null,
    expiresAtMs: baseNow + 600_000,
    createdAtMs: baseNow,
  };
  await store.createDeviceCode(dc1);
  assert.deepEqual(await store.getDeviceCodeByHash('hash-dc-1'), dc1);
  assert.deepEqual(await store.getDeviceCodeByUserCode('ABCD-1234'), dc1);

  assert.deepEqual(await store.pollDeviceCode('hash-dc-1', 'wrong-client', baseNow + 1_000), {
    outcome: 'client_mismatch',
  });
  assert.deepEqual(await store.getDeviceCodeByHash('hash-dc-1'), dc1);

  assert.deepEqual(await store.pollDeviceCode('hash-dc-1', 'local-mcp-cli', baseNow + 2_000), {
    outcome: 'authorization_pending',
    intervalSec: 5,
  });
  assert.deepEqual(await store.pollDeviceCode('hash-dc-1', 'local-mcp-cli', baseNow + 4_000), {
    outcome: 'slow_down',
    intervalSec: 10,
  });
  assert.deepEqual(await store.pollDeviceCode('hash-dc-1', 'local-mcp-cli', baseNow + 14_000), {
    outcome: 'authorization_pending',
    intervalSec: 10,
  });

  const approved1 = await store.approveDeviceCode('ABCD-1234', 'u-alice', baseNow + 20_000);
  assert.equal(approved1.updated, true);
  assert.equal(approved1.record?.status, 'APPROVED');
  assert.equal(approved1.record?.approvedUserId, 'u-alice');

  const reApprove1 = await store.approveDeviceCode('ABCD-1234', 'u-bob', baseNow + 21_000);
  assert.equal(reApprove1.updated, false);
  assert.equal(reApprove1.reason, 'already_decided');

  const denyAfterApprove = await store.denyDeviceCode('ABCD-1234', baseNow + 22_000);
  assert.equal(denyAfterApprove.updated, false);
  assert.equal(denyAfterApprove.reason, 'already_decided');

  const consumed1 = await store.pollDeviceCode('hash-dc-1', 'local-mcp-cli', baseNow + 25_000);
  assert.equal(consumed1.outcome, 'consumed');
  if (consumed1.outcome === 'consumed') {
    assert.equal(consumed1.record.status, 'CONSUMED');
    assert.equal(consumed1.record.approvedUserId, 'u-alice');
    assert.equal(consumed1.record.lastPolledAtMs, baseNow + 25_000);
  }
  assert.deepEqual(await store.pollDeviceCode('hash-dc-1', 'local-mcp-cli', baseNow + 30_000), {
    outcome: 'already_consumed',
  });

  const dcDeny: DeviceCodeRecord = {
    deviceCodeId: 'dc-id-deny',
    deviceCodeHash: 'hash-dc-deny',
    userCode: 'DENY-0001',
    clientId: 'local-mcp-cli',
    scope: 'mcp:read',
    status: 'PENDING',
    approvedUserId: null,
    intervalSec: 5,
    lastPolledAtMs: null,
    expiresAtMs: baseNow + 600_000,
    createdAtMs: baseNow,
  };
  await store.createDeviceCode(dcDeny);
  const denied = await store.denyDeviceCode('DENY-0001', baseNow + 5_000);
  assert.equal(denied.updated, true);
  assert.equal(denied.record?.status, 'DENIED');
  assert.equal(denied.record?.approvedUserId, null);
  assert.equal((await store.approveDeviceCode('DENY-0001', 'u-alice', baseNow + 6_000)).reason, 'already_decided');
  assert.deepEqual(await store.pollDeviceCode('hash-dc-deny', 'local-mcp-cli', baseNow + 7_000), {
    outcome: 'access_denied',
  });

  const dcExpPendingPoll: DeviceCodeRecord = {
    deviceCodeId: 'dc-id-exp-1',
    deviceCodeHash: 'hash-dc-exp-1',
    userCode: 'EXPP-0001',
    clientId: 'local-mcp-cli',
    scope: 'mcp:read',
    status: 'PENDING',
    approvedUserId: null,
    intervalSec: 5,
    lastPolledAtMs: null,
    expiresAtMs: baseNow + 60_000,
    createdAtMs: baseNow,
  };
  await store.createDeviceCode(dcExpPendingPoll);
  assert.deepEqual(await store.pollDeviceCode('hash-dc-exp-1', 'local-mcp-cli', baseNow + 60_000), {
    outcome: 'expired_token',
  });
  assert.equal((await store.getDeviceCodeByHash('hash-dc-exp-1'))?.status, 'EXPIRED');
  assert.equal(
    (await store.approveDeviceCode('EXPP-0001', 'u-alice', baseNow + 61_000)).reason,
    'expired',
  );

  const dcExpApprove: DeviceCodeRecord = {
    deviceCodeId: 'dc-id-exp-2',
    deviceCodeHash: 'hash-dc-exp-2',
    userCode: 'EXPA-0002',
    clientId: 'local-mcp-cli',
    scope: 'mcp:read',
    status: 'PENDING',
    approvedUserId: null,
    intervalSec: 5,
    lastPolledAtMs: null,
    expiresAtMs: baseNow + 60_000,
    createdAtMs: baseNow,
  };
  await store.createDeviceCode(dcExpApprove);
  const expOnApprove = await store.approveDeviceCode('EXPA-0002', 'u-alice', baseNow + 60_000);
  assert.equal(expOnApprove.updated, false);
  assert.equal(expOnApprove.reason, 'expired');
  assert.equal(expOnApprove.record?.status, 'EXPIRED');
  assert.deepEqual(await store.pollDeviceCode('hash-dc-exp-2', 'local-mcp-cli', baseNow + 61_000), {
    outcome: 'expired_token',
  });

  const dcExpApproved: DeviceCodeRecord = {
    deviceCodeId: 'dc-id-exp-3',
    deviceCodeHash: 'hash-dc-exp-3',
    userCode: 'EXPB-0003',
    clientId: 'local-mcp-cli',
    scope: 'mcp:read',
    status: 'PENDING',
    approvedUserId: null,
    intervalSec: 5,
    lastPolledAtMs: null,
    expiresAtMs: baseNow + 60_000,
    createdAtMs: baseNow,
  };
  await store.createDeviceCode(dcExpApproved);
  assert.equal((await store.approveDeviceCode('EXPB-0003', 'u-alice', baseNow + 10_000)).updated, true);
  assert.deepEqual(await store.pollDeviceCode('hash-dc-exp-3', 'local-mcp-cli', baseNow + 60_000), {
    outcome: 'expired_token',
  });
  assert.equal((await store.getDeviceCodeByHash('hash-dc-exp-3'))?.status, 'EXPIRED');

  const dcKsPending: DeviceCodeRecord = {
    deviceCodeId: 'dc-id-ks-1',
    deviceCodeHash: 'hash-dc-ks-1',
    userCode: 'KSPE-0001',
    clientId: 'local-mcp-cli',
    scope: 'mcp:read',
    status: 'PENDING',
    approvedUserId: null,
    intervalSec: 5,
    lastPolledAtMs: null,
    expiresAtMs: baseNow + 600_000,
    createdAtMs: baseNow,
  };
  const dcKsApproved: DeviceCodeRecord = {
    deviceCodeId: 'dc-id-ks-2',
    deviceCodeHash: 'hash-dc-ks-2',
    userCode: 'KSAP-0002',
    clientId: 'local-mcp-cli',
    scope: 'mcp:read',
    status: 'PENDING',
    approvedUserId: null,
    intervalSec: 5,
    lastPolledAtMs: null,
    expiresAtMs: baseNow + 600_000,
    createdAtMs: baseNow,
  };
  await store.createDeviceCode(dcKsPending);
  await store.createDeviceCode(dcKsApproved);
  assert.equal((await store.approveDeviceCode('KSAP-0002', 'u-alice', baseNow + 1_000)).updated, true);

  await store.triggerKillSwitch({
    actorUserId: 'u-admin',
    reason: 'expire-pending-device-codes',
    disableMcp: true,
  });

  assert.equal((await store.getDeviceCodeByHash('hash-dc-ks-1'))?.status, 'EXPIRED');
  assert.equal((await store.getDeviceCodeByHash('hash-dc-ks-2'))?.status, 'EXPIRED');
  assert.equal((await store.getDeviceCodeByHash('hash-dc-ks-2'))?.approvedUserId, null);
  assert.deepEqual(await store.pollDeviceCode('hash-dc-ks-1', 'local-mcp-cli', baseNow + 2_000), {
    outcome: 'expired_token',
  });
  assert.deepEqual(await store.pollDeviceCode('hash-dc-ks-2', 'local-mcp-cli', baseNow + 2_000), {
    outcome: 'expired_token',
  });

  assert.equal(await store.getPermissionsConfig('test-domain'), null);
  const epochBeforePerms = await store.getSecurityEpoch();
  const savedPerms = await store.savePermissionsConfig(
    'test-domain',
    {
      schemaVersion: 1,
      updatedAt: '2026-12-11T00:00:00.000Z',
      updatedBy: 'u-admin',
      revision: 0,
      loginAllowlist: {
        mode: 'allowlist',
        allowedUserIds: ['u-alice'],
        allowedEmails: ['alice@example.com'],
        allowedDeptIds: ['dept_sales'],
      },
      pagePolicies: {
        defaultPolicy: {
          allowedPages: ['overview', 'activities'],
          variables: { mode: 'org_bound', allowUnfilteredAll: false, manualValues: [] },
        },
        deptRules: {},
        userOverrides: {},
      },
      dataSourcePolicies: {
        defaultRules: {
          orders: { mode: 'org_bound' },
        },
        deptRules: {},
        userOverrides: {},
      },
    },
    'u-admin',
    'cbi25-parity-test',
  );
  assert.equal(savedPerms.epochState.policyRevision, epochBeforePerms.policyRevision + 1);
  assert.equal(savedPerms.config.revision, savedPerms.epochState.policyRevision);
  assert.equal(savedPerms.config.loginAllowlist.mode, 'allowlist');
  const loadedPerms = await store.getPermissionsConfig('test-domain');
  assert.deepEqual(loadedPerms?.loginAllowlist, savedPerms.config.loginAllowlist);
  assert.deepEqual(loadedPerms?.pagePolicies, savedPerms.config.pagePolicies);
  assert.deepEqual(loadedPerms?.dataSourcePolicies, savedPerms.config.dataSourcePolicies);

  const legacySavedPerms = await store.savePermissionsConfig(
    'legacy-domain',
    {
      ...savedPerms.config,
      loginAllowlist: {
        mode: 'all_org' as unknown as LoginAllowlistConfig['mode'],
        allowedUserIds: ['u-alice'],
        allowedEmails: [],
        allowedDeptIds: [],
      },
    },
    'u-admin',
    'cbi44-legacy-coercion-test',
  );
  assert.equal(legacySavedPerms.config.loginAllowlist.mode, 'allowlist');
  const legacyLoadedPerms = await store.getPermissionsConfig('legacy-domain');
  assert.equal(legacyLoadedPerms?.loginAllowlist.mode, 'allowlist');
  assert.deepEqual(legacyLoadedPerms?.loginAllowlist.allowedUserIds, ['u-alice']);

  const svA1 = await store.upsertSavedView({
    id: 'sv-parity-1',
    userId: 'u-alice',
    scope: 'funnel:projects',
    name: 'Alice View 1',
    config: { stages: ['a', 'b'], mode: 'cumulative_from_previous' },
  });
  const svA2 = await store.upsertSavedView({
    id: 'sv-parity-2',
    userId: 'u-alice',
    scope: 'funnel:projects',
    name: 'Alice View 2',
    config: { stages: ['c', 'd'] },
  });
  const svB1 = await store.upsertSavedView({
    id: 'sv-parity-3',
    userId: 'u-bob',
    scope: 'funnel:projects',
    name: 'Bob View 1',
    config: { stages: ['x'] },
  });
  assert.equal(svA1.orderIndex, 0);
  assert.equal(svA2.orderIndex, 1);
  assert.equal(svB1.orderIndex, 0);

  await assert.rejects(
    () =>
      store.upsertSavedView({
        id: 'sv-parity-1',
        userId: 'u-bob',
        scope: 'funnel:projects',
        name: 'Hijack',
        config: {},
      }),
    /another user/i,
  );

  const reordered = await store.reorderSavedViews('u-alice', 'funnel:projects', [
    'sv-parity-2',
    'sv-parity-1',
  ]);
  assert.deepEqual(
    reordered.map((v) => [v.id, v.orderIndex]),
    [
      ['sv-parity-2', 0],
      ['sv-parity-1', 1],
    ],
  );
  assert.deepEqual(
    (await store.listSavedViews('u-alice', 'funnel:projects')).map((v) => v.id),
    ['sv-parity-2', 'sv-parity-1'],
  );
  assert.deepEqual(
    (await store.listSavedViews('u-bob', 'funnel:projects')).map((v) => v.id),
    ['sv-parity-3'],
  );

  const crossDelete = await store.deleteSavedView('u-bob', 'sv-parity-1');
  assert.deepEqual(crossDelete, { deleted: false, reason: 'forbidden' });
  const ownDelete = await store.deleteSavedView('u-alice', 'sv-parity-1');
  assert.deepEqual(ownDelete, { deleted: true });
  const missingDelete = await store.deleteSavedView('u-alice', 'sv-parity-1');
  assert.deepEqual(missingDelete, { deleted: false, reason: 'not_found' });
}

describe('@local-bi/platform-core control-plane', () => {
  test('loadControlPlaneMigrations loads 13 generic idempotent SQL migrations without business terms', () => {
    const migrations = loadControlPlaneMigrations();
    assert.deepEqual(
      migrations.map((m) => m.fileName),
      [
        '0001_extensions_and_schemas.sql',
        '0002_auth_and_org.sql',
        '0003_cerbos_and_control.sql',
        '0004_roles_and_grants.sql',
        '0005_lake_release_history.sql',
        '0006_permissions_policy.sql',
        '0007_saved_views.sql',
        '0008_report_routines.sql',
        '0009_org_department_tenant_id.sql',
        '0010_roles_saved_views_domain_and_normalize_permissions.sql',
        '0011_report_schedule_leases.sql',
        '0012_multi_replica_state_sync.sql',
        '0013_platform_events_and_leases.sql',
      ],
    );

    const allSql = migrations.map((m) => m.sql).join('\n');
    const lowered = allSql.toLowerCase();

    for (const schema of ['auth', 'cerbos_policies', 'control']) {
      assert.match(allSql, new RegExp(`CREATE SCHEMA IF NOT EXISTS ${schema};`));
    }
    for (const requiredTable of [
      'control.schema_migrations',
      'auth.org_department',
      'auth.org_user',
      'auth.org_sync_cursor',
      'auth.org_event_dedup',
      'auth.auth_security_epoch',
      'auth.auth_session',
      'auth.auth_device_code',
      'auth.auth_oauth_transaction',
      'auth.auth_perm_audit_log',
      'cerbos_policies.policy',
      'cerbos_policies.policy_ancestor',
      'cerbos_policies.policy_revision',
      'cerbos_policies.attr_schema_defs',
      'control.etl_field_binding',
      'control.data_release_pointer',
      'control.lake_release_version',
      'control.data_release_pointer_history',
      'control.etl_batch_audit',
      'control.daily_report_archive',
      'control.permissions_policy_config',
      'control.user_role_assignments',
      'control.login_allowlist',
      'control.report_routines',
      'control.report_runs',
      'control.report_schedule_leases',
      'control.saved_views',
    ]) {
      assert.ok(allSql.includes(requiredTable), `Expected table ${requiredTable} in migrations`);
    }

    assert.match(allSql, /USING GIN \(ancestor_ids\)/);
    assert.match(allSql, /CHECK \(id = 1\)/);
    assert.match(allSql, /ON CONFLICT \(id\) DO NOTHING/);
    assert.match(allSql, /CREATE ROLE bi_readonly/);
    assert.match(allSql, /CREATE ROLE etl_writer/);
    assert.match(allSql, /CREATE ROLE app_control_rw/);
    assert.match(allSql, /CREATE ROLE app_domain_rw/);
    assert.match(allSql, /CREATE ROLE bi_analytics_ro/);
    assert.match(allSql, /REVOKE UPDATE, DELETE, TRUNCATE ON auth\.auth_perm_audit_log/);

    for (const m of migrations) {
      const expectedChecksum = createHash('sha256').update(m.sql, 'utf8').digest('hex');
      assert.equal(m.checksum, expectedChecksum);
    }

    const createdTables = Array.from(
      allSql.matchAll(/CREATE TABLE IF NOT EXISTS\s+([a-z_]+\.[a-z_]+)/g),
      (match) => match[1],
    ).sort();
    assert.deepEqual(createdTables, [
      'auth.auth_device_code',
      'auth.auth_oauth_transaction',
      'auth.auth_perm_audit_log',
      'auth.auth_security_epoch',
      'auth.auth_session',
      'auth.org_department',
      'auth.org_event_dedup',
      'auth.org_sync_cursor',
      'auth.org_user',
      'cerbos_policies.attr_schema_defs',
      'cerbos_policies.policy',
      'cerbos_policies.policy_ancestor',
      'cerbos_policies.policy_revision',
      'control.daily_report_archive',
      'control.data_release_pointer',
      'control.data_release_pointer_history',
      'control.distributed_leases',
      'control.etl_batch_audit',
      'control.etl_field_binding',
      'control.event_consumer_dedup',
      'control.event_outbox',
      'control.inbox_items',
      'control.lake_release_version',
      'control.login_allowlist',
      'control.permissions_policy_config',
      'control.report_routines',
      'control.report_runs',
      'control.report_schedule_leases',
      'control.saved_views',
      'control.schema_migrations',
      'control.user_role_assignments',
      'control.webhook_inbound_endpoints',
      'control.webhook_outbound_subscriptions',
    ]);

    const guardrailScript = readFileSync(
      fileURLToPath(new URL('../../../scripts/check-no-prod-leakage.py', import.meta.url)),
      'utf8',
    );
    const termsBlock = /FORBIDDEN_CORE_TERMS\s*=\s*\(([\s\S]*?)\)/.exec(guardrailScript)?.[1] ?? '';
    const forbiddenTerms = Array.from(termsBlock.matchAll(/"([^"]+)"/g), (m) => m[1]!);
    assert.ok(forbiddenTerms.length > 0);
    for (const term of forbiddenTerms) {
      assert.equal(lowered.includes(term), false, `Forbidden business term found: ${term}`);
    }
  });

  test('runControlPlaneMigrations is idempotent and rejects tampered migration checksums', async () => {
    const pool = new MockPgPoolLike();
    const migrations = loadControlPlaneMigrations();

    const first = await runControlPlaneMigrations(pool, migrations);
    assert.deepEqual(first, {
      applied: migrations.map((m) => m.version),
      skipped: [],
      total: 13,
    });

    const epoch = pool.getSecurityEpochRow();
    assert.equal(epoch?.global_epoch, 1);
    assert.equal(epoch?.kill_switch_active, false);
    assert.equal(epoch?.mcp_enabled, true);

    const second = await runControlPlaneMigrations(pool, migrations);
    assert.deepEqual(second, {
      applied: [],
      skipped: migrations.map((m) => m.version),
      total: 13,
    });

    const tampered: ControlPlaneMigration[] = migrations.map((m, idx) =>
      idx === 1
        ? {
            ...m,
            sql: `${m.sql}\n-- tampered`,
            checksum: createHash('sha256').update(`${m.sql}\n-- tampered`, 'utf8').digest('hex'),
          }
        : m,
    );

    await assert.rejects(
      () => runControlPlaneMigrations(pool, tampered),
      /Migration checksum mismatch for 0002_auth_and_org/,
    );
  });

  test('InMemoryControlPlaneStore and PostgresControlPlaneStore satisfy identical contract parity', async () => {
    await runControlPlaneParitySuite(async () => new InMemoryControlPlaneStore());

    const pool = new MockPgPoolLike();
    await runControlPlaneMigrations(pool);
    pool.recordedQueries.length = 0;

    await runControlPlaneParitySuite(
      async () => new PostgresControlPlaneStore(pool, { tokenEncryptionSecret: 'test-vault-secret-01' }),
    );

    const injectionText = "Alice'; DROP TABLE auth.org_user; --";
    for (const q of pool.recordedQueries) {
      assert.equal(
        q.sql.includes(injectionText),
        false,
        `User value interpolated into SQL: ${q.sql}`,
      );
      assert.equal(
        q.sql.includes('security_incident'),
        false,
        `Kill-switch reason interpolated into SQL: ${q.sql}`,
      );
    }

    const tokenWrites = pool.recordedQueries.filter((q) =>
      q.sql.includes('SET upstream_tokens_enc ='),
    );
    assert.ok(tokenWrites.length >= 2);
    for (const w of tokenWrites) {
      const cipherParam = w.params.find((p) => Buffer.isBuffer(p)) as Buffer | undefined;
      assert.ok(cipherParam, 'Expected Buffer parameter for encrypted upstream_tokens_enc');
      const utf8 = cipherParam.toString('utf8');
      assert.equal(utf8.includes('tok-v1'), false);
      assert.equal(utf8.includes('tok-v2'), false);
      assert.equal(utf8.includes('ref-v1'), false);
      assert.equal(utf8.includes('ref-v2'), false);
    }

    const casQuery = pool.recordedQueries.find((q) =>
      q.sql.includes('WHERE session_id = $1 AND status = \'active\' AND upstream_token_version = $2'),
    );
    assert.ok(casQuery, 'Expected parameterized upstream token CAS query');

    const lockEpochQuery = pool.recordedQueries.find((q) =>
      q.sql.includes('FROM auth.auth_security_epoch') && q.sql.includes('FOR UPDATE'),
    );
    assert.ok(lockEpochQuery, 'Expected FOR UPDATE lock in transactional kill-switch');

    const lockDeviceCodeQuery = pool.recordedQueries.find((q) =>
      q.sql.includes('FROM auth.auth_device_code') && q.sql.includes('FOR UPDATE'),
    );
    assert.ok(lockDeviceCodeQuery, 'Expected FOR UPDATE lock in transactional device code operations');

    const pgStore = new PostgresControlPlaneStore(pool, { tokenEncryptionSecret: 'test-vault-secret-01' });
    await assert.rejects(() => pgStore.listAuditLogs({ limit: Number.NaN }), /Invalid query limit/);
    await assert.rejects(() => pgStore.listBatchAudits(undefined, Number.POSITIVE_INFINITY), /Invalid query limit/);
    const flooredLogs = await pgStore.listAuditLogs({ limit: 1.9 });
    assert.equal(flooredLogs.length, 1);

    const pgStoreWrongKey = new PostgresControlPlaneStore(pool, { tokenEncryptionSecret: 'wrong-key' });
    const sNew = makePersistedSession('sess-enc-check', 'u-alice', 2);
    await pgStore.createSession(sNew);
    await pgStore.setUpstreamTokens('sess-enc-check', {
      accessToken: 'secret-access-123',
      expiresAtMs: 2_000_000,
      tokenVersion: 1,
    });
    assert.equal((await pgStore.getUpstreamTokens('sess-enc-check'))?.accessToken, 'secret-access-123');
    await assert.rejects(() => pgStoreWrongKey.getUpstreamTokens('sess-enc-check'));
  });

  test('I-KS-MONOTONIC: globalEpoch is strictly monotonic, sessions fully revoked, and audit log immutable', async () => {
    const stores: ControlPlaneStore[] = [new InMemoryControlPlaneStore()];
    const pool = new MockPgPoolLike();
    await runControlPlaneMigrations(pool);
    stores.push(new PostgresControlPlaneStore(pool));

    for (const store of stores) {
      const rand = createPrng(20261210);
      let prevEpoch = (await store.getSecurityEpoch()).globalEpoch;
      let prevAuditCount = 0;
      let lastAuditId = 0;
      let stepCounter = 0;

      for (let i = 0; i < 40; i += 1) {
        stepCounter += 1;
        const roll = rand();

        if (roll < 0.5) {
          const sid = `prop-sess-${stepCounter}`;
          const uid = `prop-user-${(stepCounter % 4) + 1}`;
          const current = await store.getSecurityEpoch();
          await store.createSession(makePersistedSession(sid, uid, current.globalEpoch));
          await store.setUpstreamTokens(sid, {
            accessToken: `tok-${stepCounter}`,
            expiresAtMs: 2_000_000_000,
            tokenVersion: 1,
          });
          const after = await store.getSecurityEpoch();
          assert.equal(after.globalEpoch, prevEpoch);
        } else if (roll < 0.8) {
          const disableMcp = rand() > 0.25;
          const activeBefore = await store.listActiveSessions();
          const result = await store.triggerKillSwitch({
            actorUserId: 'u-ops-admin',
            reason: `drill-${stepCounter}`,
            disableMcp,
          });
          assert.equal(result.globalEpoch, prevEpoch + 1);
          assert.equal(result.killSwitchActive, true);
          assert.equal(result.revokedSessions, activeBefore.length);
          assert.equal((await store.listActiveSessions()).length, 0);

          for (const oldSess of activeBefore) {
            const reloaded = await store.getSession(oldSess.sessionId);
            assert.equal(reloaded?.status, 'revoked');
            assert.equal(await store.getUpstreamTokens(oldSess.sessionId), null);
          }

          prevEpoch = result.globalEpoch;
          const logs = await store.listAuditLogs();
          assert.ok(logs.length > prevAuditCount);
          assert.ok((logs[0]?.auditId ?? 0) > lastAuditId);
          assert.equal(logs[0]?.eventAction, 'KILL_SWITCH_TRIGGERED');
          prevAuditCount = logs.length;
          lastAuditId = logs[0]!.auditId;
        } else {
          const enableMcp = rand() > 0.5;
          const cleared = await store.clearKillSwitch({
            actorUserId: 'u-ops-admin',
            reason: `clear-${stepCounter}`,
            enableMcp,
          });
          assert.equal(cleared.globalEpoch, prevEpoch);
          assert.equal(cleared.killSwitchActive, false);

          const logs = await store.listAuditLogs();
          assert.ok(logs.length > prevAuditCount);
          assert.ok((logs[0]?.auditId ?? 0) > lastAuditId);
          assert.equal(logs[0]?.eventAction, 'KILL_SWITCH_CLEARED');
          prevAuditCount = logs.length;
          lastAuditId = logs[0]!.auditId;
        }
      }
    }
  });

  test('bridges and release pointer adapter support hydrate, write-through, flush, and rollback', async () => {
    const store = new InMemoryControlPlaneStore();
    const auditLogger = new ControlPlaneAuditLogger(store);

    const sessionBridgeA = new ControlPlaneSessionStoreBridge(store);
    await sessionBridgeA.hydrate();
    const created = sessionBridgeA.createSession({
      providerId: 'mock',
      ttlMs: 60_000,
      nowMs: 1_700_000_000_000,
      user: {
        userId: 'u-bridge',
        displayName: 'Bridge User',
        departmentId: 'dept-a',
        ancestorDeptIds: ['dept-root', 'dept-a'],
        roles: ['platform_user'],
        activeSecurityEpoch: 1,
        permVersion: 1,
        isSynthetic: true,
      },
    });
    sessionBridgeA.setUpstreamTokens(created.sessionId, {
      accessToken: 'up-1',
      expiresAtMs: 1_700_050_000_000,
      tokenVersion: 1,
    });
    assert.equal(
      sessionBridgeA.compareAndSwapUpstreamTokens(created.sessionId, 1, {
        accessToken: 'up-2',
        expiresAtMs: 1_700_060_000_000,
        tokenVersion: 2,
      }),
      true,
    );
    await sessionBridgeA.flush();

    const sessionBridgeB = new ControlPlaneSessionStoreBridge(store);
    await sessionBridgeB.hydrate();
    const hydratedSession = sessionBridgeB.getSession(created.sessionId);
    assert.equal(hydratedSession?.user.userId, 'u-bridge');
    assert.equal(hydratedSession?.permHash, created.permHash);
    assert.equal(sessionBridgeB.getUpstreamTokens(created.sessionId)?.accessToken, 'up-2');

    sessionBridgeB.setPolicyRevision(3);
    const expectedRev3Hash = hydratedSession!.permHash;
    assert.notEqual(expectedRev3Hash, created.permHash);
    await sessionBridgeB.flush();
    const persistedAfterRev = await store.getSession(created.sessionId);
    assert.equal(persistedAfterRev?.permHash, expectedRev3Hash);

    await store.bumpPolicyRevision('u-admin', 'external_bump');
    const sessionBridgeC = new ControlPlaneSessionStoreBridge(store);
    await sessionBridgeC.hydrate();
    assert.notEqual(sessionBridgeC.getSession(created.sessionId)?.permHash, expectedRev3Hash);

    const unhydratedBridge = new ControlPlaneSessionStoreBridge(store);
    const localSyncCount = unhydratedBridge.syncUserSessions('u-bridge', {
      departmentId: 'dept-remote-new',
      ancestorDeptIds: ['dept-root', 'dept-remote-new'],
      permVersion: 9,
    });
    assert.equal(localSyncCount, 0);
    await unhydratedBridge.flush();
    const remoteSynced = await store.getSession(created.sessionId);
    assert.equal(remoteSynced?.permVersion, 9);
    assert.equal(remoteSynced?.user.departmentId, 'dept-remote-new');

    await store.compareAndSwapUpstreamTokens(created.sessionId, 2, {
      accessToken: 'up-remote-3',
      expiresAtMs: 1_700_070_000_000,
      tokenVersion: 3,
    });
    const staleSwapAccepted = sessionBridgeB.compareAndSwapUpstreamTokens(created.sessionId, 2, {
      accessToken: 'up-local-conflict',
      expiresAtMs: 1_700_070_000_000,
      tokenVersion: 3,
    });
    assert.equal(staleSwapAccepted, true);
    await assert.rejects(() => sessionBridgeB.flush(), /Upstream token CAS conflict/);

    const ks = await store.triggerKillSwitch({
      actorUserId: 'u-admin',
      reason: 'bridge_test',
    });
    sessionBridgeB.applyKillSwitchState(ks);
    assert.equal(sessionBridgeB.currentSecurityEpoch, 2);
    assert.equal(sessionBridgeB.killSwitchActive, true);
    assert.equal(sessionBridgeB.getSession(created.sessionId)?.status, 'revoked');
    assert.equal(sessionBridgeB.getUpstreamTokens(created.sessionId), null);

    const failingStore: ControlPlaneStore = {
      ...store,
      createSession: async () => {
        throw new Error('pg connection lost');
      },
      getSecurityEpoch: () => store.getSecurityEpoch(),
      listActiveSessions: () => store.listActiveSessions(),
    } as unknown as ControlPlaneStore;
    const failingBridge = new ControlPlaneSessionStoreBridge(failingStore);
    failingBridge.createSession({
      providerId: 'mock',
      ttlMs: 1000,
      user: created.user,
    });
    await assert.rejects(() => failingBridge.flush(), /pg connection lost/);

    const mcpBridgeStore = new InMemoryControlPlaneStore();
    const mcpBridgeA = new ControlPlaneSessionStoreBridge(mcpBridgeStore);
    await mcpBridgeA.hydrate();
    const webSession = mcpBridgeA.createSession({
      providerId: 'mock',
      clientType: 'WEB',
      ttlMs: 60_000,
      nowMs: 1_700_000_000_000,
      user: created.user,
    });
    const mcpSession = mcpBridgeA.createSession({
      providerId: 'mock',
      clientType: 'MCP',
      deviceCodeId: 'dc-bridge-1',
      ttlMs: 60_000,
      nowMs: 1_700_000_001_000,
      user: created.user,
    });
    assert.equal(webSession.clientType, 'WEB');
    assert.equal(webSession.deviceCodeId, null);
    assert.equal(mcpSession.clientType, 'MCP');
    assert.equal(mcpSession.deviceCodeId, 'dc-bridge-1');
    await mcpBridgeA.flush();

    const mcpBridgeB = new ControlPlaneSessionStoreBridge(mcpBridgeStore);
    await mcpBridgeB.hydrate();
    assert.equal(mcpBridgeB.listActiveSessions().length, 2);
    const hydratedMcp = mcpBridgeB.getSession(mcpSession.sessionId);
    assert.equal(hydratedMcp?.clientType, 'MCP');
    assert.equal(hydratedMcp?.deviceCodeId, 'dc-bridge-1');

    const mcpBridgeUnhydrated = new ControlPlaneSessionStoreBridge(mcpBridgeStore);
    assert.equal(mcpBridgeUnhydrated.revokeUserSessions('u-bridge'), 0);
    await mcpBridgeUnhydrated.flush();
    assert.equal((await mcpBridgeStore.getSession(webSession.sessionId))?.status, 'revoked');
    assert.equal((await mcpBridgeStore.getSession(mcpSession.sessionId))?.status, 'revoked');
    assert.equal((await mcpBridgeStore.listActiveSessions()).length, 0);

    const orgBridgeA = new ControlPlaneOrgDirectoryBridge(store);
    orgBridgeA.upsertDepartment({
      deptId: 'dept-root',
      parentDeptId: null,
      name: 'Root',
      ancestorDeptIds: [],
      externalProvider: 'mock',
      isDeleted: false,
      lastEventTs: 10,
      lastEventId: 'e1',
      unresolvedParent: false,
    });
    orgBridgeA.upsertUser(makeSyntheticUser('u-org-1', 'dept-root'));
    orgBridgeA.setCursor({
      providerId: 'mock',
      cursor: 'c-10',
      watermarkTs: 10,
      updatedAt: '2026-12-10T08:00:00.000Z',
    });
    orgBridgeA.recordProcessedEvent('e1');
    await orgBridgeA.flush();

    const orgBridgeB = new ControlPlaneOrgDirectoryBridge(store);
    await orgBridgeB.hydrate();
    assert.equal(orgBridgeB.getDepartment('dept-root')?.name, 'Root');
    assert.equal(orgBridgeB.getUserByExternalSubject('mock', 'ext-u-org-1')?.userId, 'u-org-1');
    assert.equal(orgBridgeB.getCursor()?.cursor, 'c-10');
    assert.equal(orgBridgeB.hasProcessedEvent('e1'), true);

    const lakeRoot = mkdtempSync(join(tmpdir(), 'cp-release-test-'));
    try {
      const domainDir = join(lakeRoot, 'sample-domain');
      mkdirSync(join(domainDir, 'lake', 'v=v1'), { recursive: true });
      mkdirSync(join(domainDir, 'lake', 'v=v2'), { recursive: true });
      writeFileSync(
        join(domainDir, 'current-pointer.json'),
        JSON.stringify({
          domainId: 'sample-domain',
          activeVersion: 'v1',
          previousVersion: null,
          switchedAt: '2026-12-10T07:00:00.000Z',
          manifestPath: 'lake/v=v1/release-manifest.json',
        }),
      );
      writeFileSync(
        join(domainDir, 'lake', 'v=v1', 'release-manifest.json'),
        JSON.stringify({
          domainId: 'sample-domain',
          dataVersion: 'v1',
          generatedAt: '2026-12-10T07:00:00.000Z',
          artifacts: [],
        }),
      );
      writeFileSync(
        join(domainDir, 'lake', 'v=v2', 'release-manifest.json'),
        JSON.stringify({
          domainId: 'sample-domain',
          dataVersion: 'v2',
          generatedAt: '2026-12-10T08:00:00.000Z',
          artifacts: [],
        }),
      );

      const fileStore = new FileReleasePointerStore(lakeRoot);
      const pointerAdapter = new ControlPlaneReleasePointerAdapter(fileStore, store);

      const seeded = await pointerAdapter.hydrate('sample-domain');
      assert.equal(seeded?.activeVersion, 'v1');
      assert.equal(pointerAdapter.readActiveManifest('sample-domain')?.dataVersion, 'v1');

      await assert.rejects(
        () => pointerAdapter.rollbackPointer('sample-domain', undefined, 'u-admin'),
        /No rollback target version available/,
      );

      await pointerAdapter.switchPointer({
        domainId: 'sample-domain',
        activeVersion: 'v2',
        previousVersion: 'v1',
        manifestPath: 'lake/v=v2/release-manifest.json',
        switchedBy: 'u-admin',
        switchedAt: '2026-12-10T08:05:00.000Z',
      });

      const pointerAdapterRestarted = new ControlPlaneReleasePointerAdapter(fileStore, store);
      await pointerAdapterRestarted.hydrate('sample-domain');
      assert.equal(pointerAdapterRestarted.readPointer('sample-domain')?.activeVersion, 'v2');
      assert.equal(
        pointerAdapterRestarted.readActiveManifest('sample-domain')?.dataVersion,
        'v2',
      );

      const rolledBack = await pointerAdapterRestarted.rollbackPointer(
        'sample-domain',
        undefined,
        'u-admin',
      );
      assert.equal(rolledBack.activeVersion, 'v1');
      assert.equal(rolledBack.previousVersion, 'v2');
      assert.equal(
        pointerAdapterRestarted.readActiveManifest('sample-domain')?.dataVersion,
        'v1',
      );

      const logged = await auditLogger.logEvent({
        actorUserId: 'u-admin',
        eventAction: 'POINTER_ROLLBACK',
        channel: 'ADMIN_API',
        decision: 'ALLOW',
        detail: { to: 'v1' },
      });
      assert.equal(logged.eventAction, 'POINTER_ROLLBACK');
      const fetchedLogs = await auditLogger.list({ eventAction: 'POINTER_ROLLBACK' });
      assert.equal(fetchedLogs.length, 1);
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('PBT-2 (I-RFC8628-SINGLEUSE): exact parity and single-use/monotonicity invariants across 160 randomized sequences', async () => {
    const rand = createPrng(0x8628face);
    const memStore = new InMemoryControlPlaneStore();
    const pool = new MockPgPoolLike();
    await runControlPlaneMigrations(pool);
    const pgStore = new PostgresControlPlaneStore(pool);

    const terminalStatuses = new Set(['CONSUMED', 'DENIED', 'EXPIRED']);

    for (let seq = 0; seq < 160; seq += 1) {
      const createdAtMs = 1_700_000_000_000 + seq * 1_000_000;
      const ttlMs = 30_000 + Math.floor(rand() * 120_000);
      const expiresAtMs = createdAtMs + ttlMs;
      const initialInterval = 5;
      const clientId = `client-${seq % 3}`;
      const record: DeviceCodeRecord = {
        deviceCodeId: `pbt-dc-${seq}`,
        deviceCodeHash: `pbt-hash-${seq}`,
        userCode: `PBT-${seq}`,
        clientId,
        scope: 'mcp:read',
        status: 'PENDING',
        approvedUserId: null,
        intervalSec: initialInterval,
        lastPolledAtMs: null,
        expiresAtMs,
        createdAtMs,
      };

      await memStore.createDeviceCode(record);
      await pgStore.createDeviceCode(record);

      let nowMs = createdAtMs;
      let consumedCount = 0;
      let observedTerminal: string | null = null;
      let prevIntervalSec = initialInterval;

      const steps = 8 + Math.floor(rand() * 10);
      for (let step = 0; step < steps; step += 1) {
        const deltaMs = rand() < 0.12 ? ttlMs + 5_000 : Math.floor(rand() * 25_000);
        nowMs += deltaMs;

        const opRoll = rand();
        const beforeMem = await memStore.getDeviceCodeByHash(record.deviceCodeHash);
        const beforePg = await pgStore.getDeviceCodeByHash(record.deviceCodeHash);
        assert.deepEqual(beforeMem, beforePg);

        if (opRoll < 0.55) {
          const pollClient = rand() < 0.15 ? 'wrong-client' : clientId;
          const resMem = await memStore.pollDeviceCode(record.deviceCodeHash, pollClient, nowMs);
          const resPg = await pgStore.pollDeviceCode(record.deviceCodeHash, pollClient, nowMs);
          assert.deepEqual(resMem, resPg);

          const afterMem = await memStore.getDeviceCodeByHash(record.deviceCodeHash);
          const afterPg = await pgStore.getDeviceCodeByHash(record.deviceCodeHash);
          assert.deepEqual(afterMem, afterPg);

          if (resMem.outcome === 'client_mismatch') {
            assert.deepEqual(afterMem, beforeMem);
          } else if (resMem.outcome === 'slow_down') {
            assert.ok(resMem.intervalSec > prevIntervalSec);
            assert.equal(resMem.intervalSec, prevIntervalSec + 5);
            prevIntervalSec = resMem.intervalSec;
          } else if (resMem.outcome === 'consumed') {
            consumedCount += 1;
            assert.equal(consumedCount, 1);
            assert.equal(observedTerminal, null);
            observedTerminal = 'CONSUMED';
          } else if (resMem.outcome === 'already_consumed') {
            assert.equal(observedTerminal, 'CONSUMED');
          } else if (resMem.outcome === 'access_denied') {
            assert.equal(observedTerminal, 'DENIED');
          } else if (resMem.outcome === 'expired_token') {
            assert.ok(
              observedTerminal === null || observedTerminal === 'EXPIRED',
              `Unexpected expired_token after terminal ${observedTerminal}`,
            );
            observedTerminal = 'EXPIRED';
          }
        } else if (opRoll < 0.8) {
          const approver = `user-${seq % 5}`;
          const resMem = await memStore.approveDeviceCode(record.userCode, approver, nowMs);
          const resPg = await pgStore.approveDeviceCode(record.userCode, approver, nowMs);
          assert.deepEqual(resMem, resPg);

          if (observedTerminal !== null) {
            assert.equal(resMem.updated, false);
          }
          if (resMem.record && terminalStatuses.has(resMem.record.status)) {
            if (observedTerminal !== null) {
              assert.equal(resMem.record.status, observedTerminal);
            }
            observedTerminal = resMem.record.status;
          }
        } else {
          const resMem = await memStore.denyDeviceCode(record.userCode, nowMs);
          const resPg = await pgStore.denyDeviceCode(record.userCode, nowMs);
          assert.deepEqual(resMem, resPg);

          if (observedTerminal !== null) {
            assert.equal(resMem.updated, false);
          }
          if (resMem.updated) {
            observedTerminal = 'DENIED';
          } else if (resMem.record && terminalStatuses.has(resMem.record.status)) {
            if (observedTerminal !== null) {
              assert.equal(resMem.record.status, observedTerminal);
            }
            observedTerminal = resMem.record.status;
          }
        }

        const current = await memStore.getDeviceCodeByHash(record.deviceCodeHash);
        assert.ok(current);
        assert.ok(current.intervalSec >= prevIntervalSec);
        if (observedTerminal !== null) {
          assert.equal(current.status, observedTerminal);
        }
      }

      assert.ok(consumedCount <= 1);
    }
  });

  test('bumpSecurityEpoch enforces atomic monotonic epoch rotation across InMemory and Postgres stores and monotonic bridge hydrate', async () => {
    const runBumpParity = async (store: ControlPlaneStore): Promise<void> => {
      await assert.rejects(
        () => store.bumpSecurityEpoch({ actorUserId: 'usr_admin', reason: '   ' }),
        /non-empty reason/,
      );

      await store.createSession(makePersistedSession('sess-bump-1', 'u-alice', 1));
      await store.setUpstreamTokens('sess-bump-1', {
        accessToken: 'up-tok-1',
        refreshToken: 'up-ref-1',
        expiresAtMs: Date.UTC(2027, 0, 1),
        tokenVersion: 1,
      });

      const pendingDcHash = createHash('sha256').update('dc-pending').digest('hex');
      const approvedDcHash = createHash('sha256').update('dc-approved').digest('hex');
      await store.createDeviceCode({
        deviceCodeId: 'dc-pending-1',
        deviceCodeHash: pendingDcHash,
        userCode: 'ABCD-1234',
        clientId: 'bi-mcp-cli',
        scope: 'mcp:read',
        status: 'PENDING',
        approvedUserId: null,
        intervalSec: 5,
        lastPolledAtMs: null,
        expiresAtMs: Date.UTC(2027, 0, 1),
        createdAtMs: Date.UTC(2026, 11, 10),
      });
      await store.createDeviceCode({
        deviceCodeId: 'dc-approved-1',
        deviceCodeHash: approvedDcHash,
        userCode: 'EFGH-5678',
        clientId: 'bi-mcp-cli',
        scope: 'mcp:read',
        status: 'APPROVED',
        approvedUserId: 'u-alice',
        intervalSec: 5,
        lastPolledAtMs: null,
        expiresAtMs: Date.UTC(2027, 0, 1),
        createdAtMs: Date.UTC(2026, 11, 10),
      });

      const bumped = await store.bumpSecurityEpoch({
        actorUserId: 'usr_admin',
        reason: '  scheduled rotation  ',
      });
      assert.equal(bumped.previousEpoch, 1);
      assert.equal(bumped.globalEpoch, 2);
      assert.equal(bumped.killSwitchActive, false);
      assert.equal(bumped.mcpEnabled, true);
      assert.equal(bumped.policyRevision, 1);
      assert.equal(bumped.revokedSessions, 1);
      assert.equal(bumped.expiredDeviceCodes, 2);
      assert.equal(bumped.reason, 'scheduled rotation');

      const sAfter = await store.getSession('sess-bump-1');
      assert.equal(sAfter?.status, 'revoked');
      assert.equal(sAfter?.revokeReason, 'SECURITY_EPOCH_BUMPED');
      assert.equal(await store.getUpstreamTokens('sess-bump-1'), null);

      const dcPendingAfter = await store.getDeviceCodeByHash(pendingDcHash);
      const dcApprovedAfter = await store.getDeviceCodeByHash(approvedDcHash);
      assert.equal(dcPendingAfter?.status, 'EXPIRED');
      assert.equal(dcApprovedAfter?.status, 'EXPIRED');
      assert.equal(dcApprovedAfter?.approvedUserId, null);

      await store.triggerKillSwitch({
        actorUserId: 'usr_admin',
        reason: 'incident',
        disableMcp: true,
      });
      const bumpedWhileKilled = await store.bumpSecurityEpoch({
        actorUserId: 'usr_admin',
        reason: 'rotate during incident',
        revokeSessions: false,
        expireDeviceCodes: false,
      });
      assert.equal(bumpedWhileKilled.previousEpoch, 3);
      assert.equal(bumpedWhileKilled.globalEpoch, 4);
      assert.equal(bumpedWhileKilled.killSwitchActive, true);
      assert.equal(bumpedWhileKilled.mcpEnabled, false);

      const logs = await store.listAuditLogs({ eventAction: 'SECURITY_EPOCH_BUMPED' });
      assert.equal(logs.length, 2);
      assert.equal(logs[0]?.channel, 'ADMIN_API');
      assert.equal(logs[0]?.decision, 'PURGE');
    };

    const memStore = new InMemoryControlPlaneStore();
    await runBumpParity(memStore);

    const pool = new MockPgPoolLike();
    await runControlPlaneMigrations(pool);
    pool.recordedQueries.length = 0;
    const pgStore = new PostgresControlPlaneStore(pool, { tokenEncryptionSecret: 'test-vault-secret-01' });
    await runBumpParity(pgStore);

    const lockForUpdate = pool.recordedQueries.find((q) =>
      q.sql.includes('FROM auth.auth_security_epoch') && q.sql.includes('FOR UPDATE'),
    );
    assert.ok(lockForUpdate, 'Expected FOR UPDATE lock in Postgres bumpSecurityEpoch');

    const freshControlPlane = new InMemoryControlPlaneStore();
    const bridge = new ControlPlaneSessionStoreBridge(freshControlPlane);
    bridge.bumpSecurityEpoch();
    bridge.bumpSecurityEpoch();
    await bridge.hydrate();
    assert.equal(bridge.currentSecurityEpoch, 3);
  });

  test('PBT-4 (seed 0x4250a701): InMemory vs Postgres differential parity for Invariant 1 across 60 randomized epoch/kill-switch/session/device transitions', async () => {
    const rng = createPrng(0x4250a701);
    const fixedNowMs = Date.UTC(2026, 11, 10, 12, 0, 0);
    const futureExpMs = Date.UTC(2027, 0, 1);

    const memStore = new InMemoryControlPlaneStore({ nowMs: () => fixedNowMs });
    const pool = new MockPgPoolLike();
    await runControlPlaneMigrations(pool);
    const pgStore = new PostgresControlPlaneStore(pool, { tokenEncryptionSecret: 'pbt4-vault-secret-01' });

    let expectedEpoch = 1;
    let expectedKillSwitch = false;
    let expectedMcpEnabled = true;
    const sessionIds: string[] = [];
    const deviceCodes: Array<{ readonly hash: string; readonly userCode: string; readonly clientId: string }> = [];

    for (let step = 0; step < 60; step += 1) {
      const roll = rng();

      if (roll < 0.3) {
        const sid = `pbt4-sess-${step}`;
        const clientType = step % 2 === 0 ? 'WEB' : 'MCP';
        const sessionRecord: PersistedSessionRecord = {
          ...makePersistedSession(sid, `u-${step % 4}`, expectedEpoch),
          clientType,
          expiresAtMs: futureExpMs,
        };
        await memStore.createSession(sessionRecord);
        await pgStore.createSession(sessionRecord);
        sessionIds.push(sid);
      } else if (roll < 0.55) {
        const dcHash = createHash('sha256').update(`pbt4-dc-${step}`).digest('hex');
        const userCode = `UC-${String(1000 + step)}`;
        const clientId = 'bi-mcp-cli';
        const dcRecord = {
          deviceCodeId: `pbt4-dcid-${step}`,
          deviceCodeHash: dcHash,
          userCode,
          clientId,
          scope: 'mcp:read',
          status: 'PENDING' as const,
          approvedUserId: null,
          intervalSec: 5,
          lastPolledAtMs: null,
          expiresAtMs: futureExpMs,
          createdAtMs: fixedNowMs,
        };
        await memStore.createDeviceCode(dcRecord);
        await pgStore.createDeviceCode(dcRecord);
        if (rng() < 0.5) {
          const memApp = await memStore.approveDeviceCode(userCode, `u-${step % 4}`, fixedNowMs);
          const pgApp = await pgStore.approveDeviceCode(userCode, `u-${step % 4}`, fixedNowMs);
          assert.equal(memApp.updated, pgApp.updated);
          assert.equal(memApp.record?.status, pgApp.record?.status);
        }
        deviceCodes.push({ hash: dcHash, userCode, clientId });
      } else if (roll < 0.72) {
        const memBump = await memStore.bumpSecurityEpoch({
          actorUserId: 'usr_admin',
          reason: `pbt4-bump-${step}`,
        });
        const pgBump = await pgStore.bumpSecurityEpoch({
          actorUserId: 'usr_admin',
          reason: `pbt4-bump-${step}`,
        });
        expectedEpoch += 1;
        assert.equal(memBump.globalEpoch, expectedEpoch);
        assert.equal(pgBump.globalEpoch, expectedEpoch);
        assert.equal(memBump.killSwitchActive, expectedKillSwitch);
        assert.equal(pgBump.killSwitchActive, expectedKillSwitch);
        assert.equal(memBump.mcpEnabled, expectedMcpEnabled);
        assert.equal(pgBump.mcpEnabled, expectedMcpEnabled);
        assert.equal(memBump.revokedSessions, pgBump.revokedSessions);
        assert.equal(memBump.expiredDeviceCodes, pgBump.expiredDeviceCodes);
      } else if (roll < 0.88) {
        const disableMcp = rng() < 0.7;
        const memKs = await memStore.triggerKillSwitch({
          actorUserId: 'usr_admin',
          reason: `pbt4-ks-${step}`,
          disableMcp,
        });
        const pgKs = await pgStore.triggerKillSwitch({
          actorUserId: 'usr_admin',
          reason: `pbt4-ks-${step}`,
          disableMcp,
        });
        expectedEpoch += 1;
        expectedKillSwitch = true;
        expectedMcpEnabled = disableMcp ? false : expectedMcpEnabled;
        assert.equal(memKs.globalEpoch, expectedEpoch);
        assert.equal(pgKs.globalEpoch, expectedEpoch);
        assert.equal(memKs.killSwitchActive, true);
        assert.equal(pgKs.killSwitchActive, true);
        assert.equal(memKs.mcpEnabled, expectedMcpEnabled);
        assert.equal(pgKs.mcpEnabled, expectedMcpEnabled);
        assert.equal(memKs.revokedSessions, pgKs.revokedSessions);
      } else {
        const enableMcp = rng() < 0.5;
        const memClr = await memStore.clearKillSwitch({
          actorUserId: 'usr_admin',
          reason: `pbt4-clr-${step}`,
          enableMcp,
        });
        const pgClr = await pgStore.clearKillSwitch({
          actorUserId: 'usr_admin',
          reason: `pbt4-clr-${step}`,
          enableMcp,
        });
        expectedKillSwitch = false;
        expectedMcpEnabled = enableMcp ? true : expectedMcpEnabled;
        assert.equal(memClr.globalEpoch, expectedEpoch);
        assert.equal(pgClr.globalEpoch, expectedEpoch);
        assert.equal(memClr.killSwitchActive, false);
        assert.equal(pgClr.killSwitchActive, false);
        assert.equal(memClr.mcpEnabled, expectedMcpEnabled);
        assert.equal(pgClr.mcpEnabled, expectedMcpEnabled);
      }

      const [memEpoch, pgEpoch, memActive, pgActive] = await Promise.all([
        memStore.getSecurityEpoch(),
        pgStore.getSecurityEpoch(),
        memStore.listActiveSessions(),
        pgStore.listActiveSessions(),
      ]);
      assert.equal(memEpoch.globalEpoch, expectedEpoch);
      assert.equal(pgEpoch.globalEpoch, expectedEpoch);
      assert.equal(memEpoch.killSwitchActive, expectedKillSwitch);
      assert.equal(pgEpoch.killSwitchActive, expectedKillSwitch);
      assert.equal(memActive.length, pgActive.length);
      for (const s of memActive) {
        assert.equal(s.securityEpoch, expectedEpoch);
      }
      for (const sid of sessionIds) {
        const [ms, ps] = await Promise.all([memStore.getSession(sid), pgStore.getSession(sid)]);
        assert.equal(ms?.status, ps?.status);
        assert.equal(ms?.revokeReason ?? null, ps?.revokeReason ?? null);
        if (ms && ms.securityEpoch < expectedEpoch) {
          assert.equal(ms.status, 'revoked');
        }
      }
      for (const dc of deviceCodes) {
        const [md, pd] = await Promise.all([
          memStore.getDeviceCodeByHash(dc.hash),
          pgStore.getDeviceCodeByHash(dc.hash),
        ]);
        assert.equal(md?.status, pd?.status);
        assert.equal(md?.approvedUserId, pd?.approvedUserId);
      }
    }
  });

  test('FileControlPlaneStore reloads persisted policies by resource, normalizes legacy name records, and rejects malformed policies', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cp-policy-reload-'));
    try {
      const filePath = join(dir, 'control-plane-state.json');
      const store1 = new FileControlPlaneStore({ filePath });

      const declarativePolicy: DeclarativeCerbosPolicy = {
        id: 'acme-domain:ledger_row',
        kind: 'resource',
        resource: 'ledger_row',
        version: 'default',
        scope: 'acme',
        description: 'Row access policy',
        disabled: false,
        layer: 'layer2_row',
        rules: [
          {
            id: 'allow-dept',
            actions: ['view_detail'],
            effect: 'EFFECT_ALLOW',
            roles: ['platform_user'],
            condition: {
              kind: 'resource_attr_in_principal_list',
              resourceAttr: 'owner_dept_id',
              principalAttr: 'allowed_dept_ids',
            },
          },
        ],
      };

      const canonicalPolicy: StoredCerbosPolicyRecord = {
        id: 'acme-domain:ledger_row',
        domainId: 'acme-domain',
        kind: 'resource',
        resource: 'ledger_row',
        version: 'default',
        scope: 'acme',
        description: 'Row access policy',
        disabled: false,
        policy: declarativePolicy,
        updatedAt: '2026-12-11T10:00:00.000Z',
      };

      const globalPolicy: StoredCerbosPolicyRecord = {
        id: 'global:bi_dashboard',
        domainId: null,
        kind: 'resource',
        resource: 'bi_dashboard',
        version: 'v2',
        scope: '',
        description: 'Global dashboard policy',
        disabled: true,
        policy: {
          ...declarativePolicy,
          id: 'global:bi_dashboard',
          resource: 'bi_dashboard',
          version: 'v2',
          layer: 'layer1_summary',
        },
        updatedAt: '2026-12-11T10:01:00.000Z',
      };

      await store1.upsertPolicy(canonicalPolicy, 'u-admin');
      await store1.upsertPolicy(globalPolicy, 'u-admin');

      const store2 = new FileControlPlaneStore({ filePath });
      const reloaded = await store2.listPolicies();
      assert.equal(reloaded.length, 2);
      assert.deepEqual(reloaded[0], canonicalPolicy);
      assert.deepEqual(reloaded[1], globalPolicy);
      assert.equal((await store2.getSecurityEpoch()).policyRevision, 3);

      const rawDisk = JSON.parse(readFileSync(filePath, 'utf8')) as {
        policies: Array<Record<string, unknown>>;
        [k: string]: unknown;
      };
      const legacyPath = join(dir, 'legacy-name-policy.json');
      const legacyPolicies = rawDisk.policies.map((p) => {
        const { resource, ...rest } = p;
        return { ...rest, name: resource };
      });
      writeFileSync(
        legacyPath,
        JSON.stringify({ ...rawDisk, policies: legacyPolicies }, null, 2),
        { mode: 0o600 },
      );

      const legacyStore = new FileControlPlaneStore({ filePath: legacyPath });
      const legacyReloaded = await legacyStore.listPolicies();
      assert.equal(legacyReloaded.length, 2);
      assert.deepEqual(legacyReloaded[0], canonicalPolicy);
      assert.deepEqual(legacyReloaded[1], globalPolicy);
      assert.equal('name' in (legacyReloaded[0] as unknown as Record<string, unknown>), false);

      const missingBothPath = join(dir, 'missing-resource-and-name.json');
      const { resource: _droppedRes, ...missingBothPolicy } = rawDisk.policies[0]!;
      writeFileSync(
        missingBothPath,
        JSON.stringify({ ...rawDisk, policies: [missingBothPolicy] }, null, 2),
        { mode: 0o600 },
      );
      assert.throws(
        () => new FileControlPlaneStore({ filePath: missingBothPath }),
        /malformed policy record/i,
      );

      const nonStringResourcePath = join(dir, 'non-string-resource.json');
      writeFileSync(
        nonStringResourcePath,
        JSON.stringify(
          { ...rawDisk, policies: [{ ...missingBothPolicy, resource: 123 }] },
          null,
          2,
        ),
        { mode: 0o600 },
      );
      assert.throws(
        () => new FileControlPlaneStore({ filePath: nonStringResourcePath }),
        /malformed policy record/i,
      );

      const nonStringNamePath = join(dir, 'non-string-name.json');
      writeFileSync(
        nonStringNamePath,
        JSON.stringify(
          { ...rawDisk, policies: [{ ...missingBothPolicy, name: ['ledger_row'] }] },
          null,
          2,
        ),
        { mode: 0o600 },
      );
      assert.throws(
        () => new FileControlPlaneStore({ filePath: nonStringNamePath }),
        /malformed policy record/i,
      );

      const invalidDomainIdPath = join(dir, 'invalid-domain-id.json');
      writeFileSync(
        invalidDomainIdPath,
        JSON.stringify(
          { ...rawDisk, policies: [{ ...rawDisk.policies[0], domainId: 42 }] },
          null,
          2,
        ),
        { mode: 0o600 },
      );
      assert.throws(
        () => new FileControlPlaneStore({ filePath: invalidDomainIdPath }),
        /malformed policy record/i,
      );

      const malformedEmbeddedPolicyPath = join(dir, 'malformed-embedded-policy.json');
      writeFileSync(
        malformedEmbeddedPolicyPath,
        JSON.stringify(
          {
            ...rawDisk,
            policies: [
              {
                ...rawDisk.policies[0],
                policy: {
                  ...(rawDisk.policies[0]!.policy as Record<string, unknown>),
                  rules: [{ actions: ['view'], effect: 'INVALID_EFFECT', roles: ['platform_user'] }],
                },
              },
            ],
          },
          null,
          2,
        ),
        { mode: 0o600 },
      );
      assert.throws(
        () => new FileControlPlaneStore({ filePath: malformedEmbeddedPolicyPath }),
        /malformed embedded Cerbos policy/i,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
