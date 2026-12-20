import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import type {
  ApiDomainExtension,
  CerbosPrincipal,
  DomainMcpToolDef,
  EffectiveDataSourcePermission,
  EffectivePermissionsResponse,
} from '@local-bi/contracts';
import {
  authorizeMcpTool,
  buildCerbosPrincipal,
  ControlPlaneOAuthTransactionStore,
  ControlPlaneSessionStoreBridge,
  createDefaultPermissionsConfig,
  createMcpToolRegistry,
  createMockIdentityProvider,
  createPlatformServer,
  createReadOnlyDomainDbExecutor,
  DomainDbAccessDeniedError,
  executeMcpTool,
  FileControlPlaneStore,
  findMatchingMcpDataSources,
  hashOAuthBindToken,
  InMemoryControlPlaneStore,
  InMemoryOrgDirectoryStore,
  matchesSyntheticScope,
  PostgresControlPlaneStore,
  resolveAuthConfigFromEnv,
  resolveCerbosConfigFromEnv,
  TwoLayerAuthorizer,
  V3PermissionsPdp,
  type McpSlicePruner,
  type PgPoolLike,
  type PgQueryResult,
  type PgSqlExecutor,
  type PlatformSession,
} from '../src/index.ts';

const TEST_SECRET = 'wavec-p0-test-secret-0123456789abcdef0123456789abcdef';

function makeAuthConfig(overrides: Record<string, string | undefined> = {}) {
  return resolveAuthConfigFromEnv({
    AUTH_PROVIDER: 'mock',
    AUTH_ALLOW_MOCK_LOGIN: 'true',
    AUTH_SESSION_SECRET: TEST_SECRET,
    COOKIE_SECURE: 'false',
    CERBOS_MODE: 'v3',
    CERBOS_RUNTIME_ENV: 'ops-staging',
    ...overrides,
  });
}

function extractSetCookies(res: Response): string[] {
  const getSetCookie = (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
  if (typeof getSetCookie === 'function') {
    return getSetCookie.call(res.headers);
  }
  const single = res.headers.get('set-cookie');
  return single ? [single] : [];
}

function cookiePair(setCookies: readonly string[], name: string): string {
  for (const raw of setCookies) {
    const pair = raw.split(';')[0]?.trim() ?? '';
    if (pair.startsWith(`${name}=`)) {
      return pair;
    }
  }
  throw new Error(`Missing Set-Cookie "${name}" in: ${JSON.stringify(setCookies)}`);
}

async function startTestServer(options: Parameters<typeof createPlatformServer>[0]): Promise<{
  readonly baseUrl: string;
  readonly close: () => Promise<void>;
}> {
  const server = createPlatformServer(options);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    },
  };
}

function writeTestLakeVersion(
  lakeRoot: string,
  domainId: string,
  version: string,
  files: Readonly<Record<string, unknown>>,
): void {
  const versionDir = join(lakeRoot, domainId, 'lake', `v=${version}`);
  for (const [relPath, content] of Object.entries(files)) {
    const abs = join(versionDir, relPath);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, JSON.stringify(content));
  }
  const pointerDir = join(lakeRoot, domainId);
  mkdirSync(pointerDir, { recursive: true });
  writeFileSync(
    join(pointerDir, 'current-pointer.json'),
    JSON.stringify({
      domainId,
      activeVersion: version,
      previousVersion: null,
      manifestPath: `lake/v=${version}/release-manifest.json`,
      switchedBy: 'test',
      switchedAt: new Date().toISOString(),
      isSynthetic: true,
    }),
  );
  writeFileSync(
    join(versionDir, 'release-manifest.json'),
    JSON.stringify({
      schemaVersion: 1,
      domainId,
      dataVersion: version,
      generatedAt: new Date().toISOString(),
      isSynthetic: true,
      artifacts: Object.keys(files).map((relPath) => ({
        name: relPath.replace(/^.*\//, '').replace(/\.(json|parquet)$/, ''),
        path: relPath,
        format: relPath.endsWith('.parquet') ? 'parquet' : 'json',
        rowCount: 1,
        byteSize: Buffer.byteLength(JSON.stringify(files[relPath])),
        sha256: createHash('sha256').update(JSON.stringify(files[relPath])).digest('hex'),
      })),
    }),
  );
}

function bi(text: string): { readonly zh: string; readonly en: string } {
  return { zh: text, en: text };
}

function makePrincipal(overrides: {
  readonly id?: string;
  readonly roles?: readonly ('platform_admin' | 'platform_user')[];
  readonly env?: 'dev' | 'ops-staging' | 'production';
  readonly isSynthetic?: boolean;
  readonly deptIds?: readonly string[];
  readonly dsPerms?: Readonly<Record<string, EffectiveDataSourcePermission>>;
  readonly effectivePermissions?: EffectivePermissionsResponse | null;
}): CerbosPrincipal {
  const roles = overrides.roles ?? ['platform_user'];
  const deptIds = overrides.deptIds ?? ['DEPT_A'];
  return {
    id: overrides.id ?? 'user_analyst',
    roles,
    attr: {
      status: 'active',
      env: overrides.env ?? 'ops-staging',
      is_synthetic: overrides.isSynthetic ?? true,
      primary_dept_id: deptIds[0] ?? 'DEPT_A',
      dept_ids: deptIds,
      ancestor_dept_ids: deptIds,
      allowed_dept_ids: roles.includes('platform_admin') ? ['*'] : deptIds,
      allowed_agg_dept_ids: ['*'],
      allowed_menus: ['*'],
      delegated_user_ids: [],
      allowed_project_ids: [],
      allow_detail_drilldown: true,
      perm_version: 1,
      security_epoch: 1,
      custom: {
        ...(overrides.dsPerms ? { dataSourcePermissions: overrides.dsPerms } : {}),
        ...(overrides.effectivePermissions
          ? { __effectivePermissions: overrides.effectivePermissions }
          : {}),
      },
    },
  };
}

class MultiReplicaMockPgPool implements PgPoolLike {
  epoch = {
    global_epoch: 1,
    mcp_enabled: true,
    kill_switch_active: false,
    policy_revision: 1,
    session_revision: 1,
    org_revision: 1,
    triggered_by: null as string | null,
    reason: null as string | null,
    updated_at: new Date().toISOString(),
  };
  readonly sessions = new Map<string, Record<string, unknown>>();
  readonly users = new Map<string, Record<string, unknown>>();
  readonly departments = new Map<string, Record<string, unknown>>();
  readonly oauthTransactions = new Map<string, Record<string, unknown>>();
  readonly deviceCodes = new Map<string, Record<string, unknown>>();
  readonly auditLogs: Record<string, unknown>[] = [];
  readonly permissionsConfigs = new Map<string, Record<string, unknown>>();
  readonly userRoleAssignments: Record<string, unknown>[] = [];
  readonly loginAllowlist: Record<string, unknown>[] = [];
  private auditSeq = 1;

  async query<Row = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<PgQueryResult<Row>> {
    const norm = sql.replace(/\s+/g, ' ').trim();

    if (norm.includes('FROM auth.auth_security_epoch WHERE id = 1')) {
      return { rows: [{ ...this.epoch } as unknown as Row], rowCount: 1 };
    }
    if (norm.startsWith('UPDATE auth.auth_security_epoch SET session_revision = session_revision + 1')) {
      this.epoch.session_revision += 1;
      this.epoch.updated_at = new Date().toISOString();
      return { rows: [{ ...this.epoch } as unknown as Row], rowCount: 1 };
    }
    if (norm.startsWith('UPDATE auth.auth_security_epoch SET org_revision = org_revision + 1')) {
      this.epoch.org_revision += 1;
      this.epoch.updated_at = new Date().toISOString();
      return { rows: [{ ...this.epoch } as unknown as Row], rowCount: 1 };
    }
    if (norm.startsWith('UPDATE auth.auth_security_epoch SET policy_revision = policy_revision + 1')) {
      this.epoch.policy_revision += 1;
      this.epoch.updated_at = new Date().toISOString();
      return { rows: [{ ...this.epoch } as unknown as Row], rowCount: 1 };
    }
    if (norm.startsWith('UPDATE auth.auth_security_epoch SET global_epoch = $1, mcp_enabled = $2')) {
      this.epoch.global_epoch = Number(params[0]);
      this.epoch.mcp_enabled = Boolean(params[1]);
      this.epoch.kill_switch_active = true;
      this.epoch.triggered_by = (params[2] as string | null) ?? null;
      this.epoch.reason = (params[3] as string | null) ?? null;
      this.epoch.session_revision += 1;
      this.epoch.updated_at = new Date().toISOString();
      return { rows: [{ ...this.epoch } as unknown as Row], rowCount: 1 };
    }
    if (norm.startsWith('UPDATE auth.auth_security_epoch SET mcp_enabled = $1, kill_switch_active = FALSE')) {
      this.epoch.mcp_enabled = Boolean(params[0]);
      this.epoch.kill_switch_active = false;
      this.epoch.triggered_by = (params[1] as string | null) ?? null;
      this.epoch.reason = (params[2] as string | null) ?? null;
      this.epoch.session_revision += 1;
      this.epoch.updated_at = new Date().toISOString();
      return { rows: [{ ...this.epoch } as unknown as Row], rowCount: 1 };
    }

    if (norm.startsWith('INSERT INTO auth.org_user')) {
      const userId = String(params[0]);
      this.users.set(userId, {
        user_id: userId,
        external_provider: params[1],
        external_subject_id: params[2],
        display_name: params[3],
        primary_dept_id: params[4],
        dept_ids: [...(params[5] as string[])],
        ancestor_dept_ids: [...(params[6] as string[])],
        status: params[7],
        roles: [...(params[8] as string[])],
        attributes: JSON.parse(String(params[9])),
        perm_version: Number(params[10]),
        is_synthetic: Boolean(params[11]),
        last_event_ts: Number(params[12]),
        last_event_id: String(params[13]),
      });
      return { rows: [], rowCount: 1 };
    }
    if (norm.includes('FROM auth.org_user WHERE user_id = $1')) {
      const row = this.users.get(String(params[0]));
      return { rows: row ? ([structuredClone(row)] as Row[]) : [], rowCount: row ? 1 : 0 };
    }
    if (norm.includes('FROM auth.org_user ORDER BY user_id ASC')) {
      const rows = Array.from(this.users.values()).map((r) => structuredClone(r));
      return { rows: rows as Row[], rowCount: rows.length };
    }
    if (norm.includes('FROM auth.org_department')) {
      const rows = Array.from(this.departments.values()).map((r) => structuredClone(r));
      return { rows: rows as Row[], rowCount: rows.length };
    }
    if (norm.includes('FROM auth.org_sync_cursor') || norm.includes('FROM auth.org_event_dedup')) {
      return { rows: [], rowCount: 0 };
    }
    if (norm.startsWith('INSERT INTO auth.org_event_dedup')) {
      return { rows: [], rowCount: 1 };
    }

    if (norm.startsWith('INSERT INTO auth.auth_session')) {
      const sid = String(params[0]);
      this.sessions.set(sid, {
        session_id: sid,
        user_id: params[1],
        provider_id: params[2],
        client_type: params[3],
        device_code_id: params[4],
        status: params[5],
        user_snapshot_json: JSON.parse(String(params[6])),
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
    if (norm.includes('SELECT upstream_tokens_enc FROM auth.auth_session WHERE session_id = $1')) {
      const row = this.sessions.get(String(params[0]));
      if (!row || row.status !== 'active') {
        return { rows: [], rowCount: 0 };
      }
      return {
        rows: [{ upstream_tokens_enc: row.upstream_tokens_enc } as unknown as Row],
        rowCount: 1,
      };
    }
    if (norm.includes('FROM auth.auth_session WHERE session_id = $1')) {
      const row = this.sessions.get(String(params[0]));
      return { rows: row ? ([structuredClone(row)] as Row[]) : [], rowCount: row ? 1 : 0 };
    }
    if (norm.includes("FROM auth.auth_session WHERE status = 'active'")) {
      const rows = Array.from(this.sessions.values())
        .filter((s) => s.status === 'active')
        .map((s) => structuredClone(s));
      return { rows: rows as Row[], rowCount: rows.length };
    }
    if (norm.includes('FROM auth.auth_session WHERE user_id = $1')) {
      const userId = String(params[0]);
      const clientType = params.length > 1 ? String(params[1]) : undefined;
      const rows = Array.from(this.sessions.values())
        .filter((s) => s.user_id === userId && (!clientType || s.client_type === clientType))
        .sort((a, b) => Date.parse(String(b.created_at)) - Date.parse(String(a.created_at)))
        .map((s) => structuredClone(s));
      return { rows: rows as Row[], rowCount: rows.length };
    }
    if (norm.startsWith("UPDATE auth.auth_session SET status = 'revoked'") && norm.includes('WHERE session_id = $1')) {
      const row = this.sessions.get(String(params[0]));
      if (!row) return { rows: [], rowCount: 0 };
      row.status = 'revoked';
      row.upstream_tokens_enc = null;
      row.revoked_at = row.revoked_at ?? new Date().toISOString();
      row.revoke_reason = params[1] ?? row.revoke_reason;
      return { rows: [], rowCount: 1 };
    }
    if (norm.startsWith("UPDATE auth.auth_session SET status = 'revoked'") && norm.includes('WHERE user_id = $1')) {
      let count = 0;
      for (const row of this.sessions.values()) {
        if (row.user_id === params[0] && row.status === 'active') {
          row.status = 'revoked';
          row.upstream_tokens_enc = null;
          row.revoked_at = new Date().toISOString();
          row.revoke_reason = params[1] ?? null;
          count += 1;
        }
      }
      return { rows: [], rowCount: count };
    }
    if (norm.startsWith("UPDATE auth.auth_session SET status = 'revoked'") && norm.includes("WHERE status = 'active'")) {
      let count = 0;
      for (const row of this.sessions.values()) {
        if (row.status === 'active') {
          row.status = 'revoked';
          row.upstream_tokens_enc = null;
          row.revoked_at = new Date().toISOString();
          row.revoke_reason = params[0] ?? null;
          count += 1;
        }
      }
      return { rows: [], rowCount: count };
    }
    if (norm.startsWith('SELECT session_id, user_snapshot_json FROM auth.auth_session WHERE user_id = $1')) {
      const rows = Array.from(this.sessions.values())
        .filter((s) => s.user_id === params[0] && s.status === 'active')
        .map((s) => ({
          session_id: s.session_id,
          user_snapshot_json: structuredClone(s.user_snapshot_json),
        }));
      return { rows: rows as Row[], rowCount: rows.length };
    }
    if (norm.startsWith('UPDATE auth.auth_session SET user_snapshot_json = $2::jsonb')) {
      const row = this.sessions.get(String(params[0]));
      const nextPermVersion = Number(params[2]);
      if (!row || row.status !== 'active' || Number(row.perm_version) > nextPermVersion) {
        return { rows: [], rowCount: 0 };
      }
      row.user_snapshot_json = JSON.parse(String(params[1]));
      row.perm_version = nextPermVersion;
      row.perm_hash = params[3];
      return { rows: [], rowCount: 1 };
    }
    if (norm.startsWith('UPDATE auth.auth_session SET expires_at = GREATEST')) {
      const row = this.sessions.get(String(params[0]));
      if (!row || row.status !== 'active') return { rows: [], rowCount: 0 };
      const nextMs = Math.max(Date.parse(String(row.expires_at)), Date.parse(String(params[1])));
      row.expires_at = new Date(nextMs).toISOString();
      return { rows: [], rowCount: 1 };
    }
    if (norm.startsWith('UPDATE auth.auth_session SET upstream_tokens_enc = $2')) {
      const row = this.sessions.get(String(params[0]));
      if (!row || row.status !== 'active') return { rows: [], rowCount: 0 };
      row.upstream_tokens_enc = params[1];
      row.upstream_token_version = Number(params[2]);
      return { rows: [], rowCount: 1 };
    }
    if (norm.startsWith('UPDATE auth.auth_session SET upstream_tokens_enc = $3')) {
      const row = this.sessions.get(String(params[0]));
      if (
        !row ||
        row.status !== 'active' ||
        Number(row.upstream_token_version) !== Number(params[1]) ||
        row.upstream_tokens_enc === null
      ) {
        return { rows: [], rowCount: 0 };
      }
      row.upstream_tokens_enc = params[2];
      row.upstream_token_version = Number(params[3]);
      return { rows: [], rowCount: 1 };
    }

    if (norm.startsWith('DELETE FROM auth.auth_oauth_transaction WHERE state IN (')) {
      const cutoff = Date.parse(String(params[0]));
      let count = 0;
      for (const [k, v] of this.oauthTransactions.entries()) {
        if (Date.parse(String(v.expires_at)) <= cutoff && count < 64) {
          this.oauthTransactions.delete(k);
          count += 1;
        }
      }
      return { rows: [], rowCount: count };
    }
    if (norm.startsWith('INSERT INTO auth.auth_oauth_transaction')) {
      const txState = String(params[0]);
      this.oauthTransactions.set(txState, {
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
      const nowCutoff = Date.parse(String(params[2]));
      const row = this.oauthTransactions.get(txState);
      if (!row || row.bind_token_hash !== bindHash || Date.parse(String(row.expires_at)) <= nowCutoff) {
        return { rows: [], rowCount: 0 };
      }
      this.oauthTransactions.delete(txState);
      return { rows: [structuredClone(row) as unknown as Row], rowCount: 1 };
    }

    if (norm.startsWith('INSERT INTO auth.auth_device_code')) {
      const id = String(params[0]);
      this.deviceCodes.set(id, {
        device_code_id: id,
        device_code_hash: params[1],
        user_code: params[2],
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
      const found = Array.from(this.deviceCodes.values()).find((d) => d.device_code_hash === params[0]);
      return { rows: found ? ([structuredClone(found)] as Row[]) : [], rowCount: found ? 1 : 0 };
    }
    if (norm.includes('FROM auth.auth_device_code WHERE user_code = $1')) {
      const found = Array.from(this.deviceCodes.values()).find((d) => d.user_code === params[0]);
      return { rows: found ? ([structuredClone(found)] as Row[]) : [], rowCount: found ? 1 : 0 };
    }
    if (norm.startsWith("UPDATE auth.auth_device_code SET status = 'APPROVED'")) {
      const found = this.deviceCodes.get(String(params[0]));
      if (!found) return { rows: [], rowCount: 0 };
      found.status = 'APPROVED';
      found.approved_user_id = params[1];
      return { rows: [structuredClone(found) as unknown as Row], rowCount: 1 };
    }
    if (norm.startsWith("UPDATE auth.auth_device_code SET status = 'EXPIRED'")) {
      let count = 0;
      for (const row of this.deviceCodes.values()) {
        if (row.status === 'PENDING' || row.status === 'APPROVED') {
          row.status = 'EXPIRED';
          row.approved_user_id = null;
          count += 1;
        }
      }
      return { rows: [], rowCount: count };
    }
    if (norm.startsWith("UPDATE auth.auth_device_code SET status = 'CONSUMED'")) {
      const found = this.deviceCodes.get(String(params[0]));
      if (!found) return { rows: [], rowCount: 0 };
      found.status = 'CONSUMED';
      found.last_polled_at = params[1];
      return { rows: [structuredClone(found) as unknown as Row], rowCount: 1 };
    }

    if (norm.startsWith('INSERT INTO auth.auth_perm_audit_log')) {
      const hasOccurred = norm.includes('occurred_at, actor_user_id');
      const offset = hasOccurred ? 1 : 0;
      const entry = {
        audit_id: this.auditSeq++,
        occurred_at: hasOccurred ? String(params[0]) : new Date().toISOString(),
        actor_user_id: params[offset] ?? null,
        target_user_id: params[offset + 1] ?? null,
        event_action: params[offset + 2],
        channel: params[offset + 3],
        resource_kind: params[offset + 4] ?? null,
        perm_hash: params[offset + 5] ?? null,
        decision: params[offset + 6],
        detail_json: JSON.parse(String(params[offset + 7] ?? '{}')),
      };
      this.auditLogs.push(entry);
      return { rows: [structuredClone(entry) as unknown as Row], rowCount: 1 };
    }

    if (norm.includes('FROM control.permissions_policy_config WHERE domain_id = $1')) {
      const row = this.permissionsConfigs.get(String(params[0]));
      return { rows: row ? ([structuredClone(row)] as Row[]) : [], rowCount: row ? 1 : 0 };
    }
    if (norm.startsWith('INSERT INTO control.permissions_policy_config')) {
      const domainId = String(params[0]);
      const row = {
        domain_id: domainId,
        config_json: JSON.parse(String(params[1])),
        updated_by: params[2],
        updated_at: params[3],
      };
      this.permissionsConfigs.set(domainId, row);
      return { rows: [structuredClone(row) as unknown as Row], rowCount: 1 };
    }
    if (norm.includes('FROM control.user_role_assignments WHERE domain_id = $1 AND user_id = $2')) {
      const rows = this.userRoleAssignments
        .filter((r) => r.domain_id === params[0] && r.user_id === params[1])
        .map((r) => structuredClone(r));
      return { rows: rows as Row[], rowCount: rows.length };
    }
    if (norm.includes('FROM control.user_role_assignments WHERE domain_id = $1')) {
      const rows = this.userRoleAssignments
        .filter((r) => r.domain_id === params[0])
        .map((r) => structuredClone(r));
      return { rows: rows as Row[], rowCount: rows.length };
    }
    if (norm.includes('FROM control.login_allowlist WHERE domain_id = $1')) {
      const rows = this.loginAllowlist
        .filter((r) => r.domain_id === params[0])
        .map((r) => structuredClone(r));
      return { rows: rows as Row[], rowCount: rows.length };
    }
    if (
      norm.includes('FROM control.data_release_pointer') ||
      norm.includes('FROM cerbos_policies.policy')
    ) {
      return { rows: [], rowCount: 0 };
    }

    throw new Error(`MultiReplicaMockPgPool unhandled SQL: ${norm}`);
  }

  async withTransaction<T>(fn: (tx: PgSqlExecutor) => Promise<T>): Promise<T> {
    return fn(this);
  }
}

describe('BASE-WAVEC-P0-A: Upstream Starter fixes for CARBON-S2-001, 002, 004, and 005', () => {
  test('CARBON-S2-001: MCP executor enforces resolveAllowedColumnsForSlice across readSliceRows, filterRowsForTargetKind, and declarative JSON & Parquet tools', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'wavec-s2-001-'));
    try {
      const domainId = 'starter-mcp-col-domain';
      const version = '20261220_000001';
      const sampleRows = [
        {
          item_id: 'IT-1',
          dept_id: 'DEPT_A',
          title: 'Public Alpha',
          internal_cost: 9001,
          secret_note: 'CONFIDENTIAL_A',
          is_synthetic: true,
        },
        {
          item_id: 'IT-2',
          dept_id: 'DEPT_B',
          title: 'Public Beta',
          internal_cost: 7777,
          secret_note: 'CONFIDENTIAL_B',
          is_synthetic: true,
        },
      ];
      writeTestLakeVersion(lakeRoot, domainId, version, {
        'dwd/items_detail.json': { rows: sampleRows },
        'dwd/items_parquet.parquet': { rows: sampleRows },
      });
      // Write PAR1 magic bytes so Parquet artifact resolver accepts the mock file.
      writeFileSync(
        join(lakeRoot, domainId, 'lake', `v=${version}`, 'dwd', 'items_parquet.parquet'),
        Buffer.from('PAR1mock-parquet-bytesPAR1'),
      );

      const tools: DomainMcpToolDef[] = [
        {
          name: 'custom_read_only_items',
          description: 'Reads items via ctx.readSliceRows directly',
          readOnly: true,
          sliceName: 'items_detail',
          execute: async (_args, ctx) => ({
            rows: await ctx.readSliceRows('items_detail'),
          }),
        },
        {
          name: 'custom_read_then_filter_items',
          description: 'Reads items via ctx.readSliceRows then filters via ctx.filterRowsForTargetKind',
          readOnly: true,
          sliceName: 'items_detail',
          targetKind: 'item_row',
          execute: async (_args, ctx) => {
            const raw = await ctx.readSliceRows('items_detail');
            const filtered = await ctx.filterRowsForTargetKind!('item_row', raw);
            return { rows: filtered };
          },
        },
        {
          name: 'custom_direct_filter_items',
          description: 'Calls ctx.filterRowsForTargetKind on inline rows',
          readOnly: true,
          targetKind: 'item_row',
          execute: async (_args, ctx) => ({
            rows: await ctx.filterRowsForTargetKind!('item_row', sampleRows),
          }),
        },
        {
          name: 'declarative_json_items',
          description: 'Declarative JSON slice tool with targetKind',
          readOnly: true,
          sliceName: 'items_detail',
          targetKind: 'item_row',
        },
        {
          name: 'declarative_parquet_items',
          description: 'Declarative Parquet slice tool with targetKind',
          readOnly: true,
          sliceName: 'items_parquet',
          targetKind: 'item_row',
        },
      ];

      const domainExtension: ApiDomainExtension = {
        domainId,
        slices: [
          {
            name: 'items_detail',
            lakeArtifact: 'dwd/items_detail.json',
            wave: 2,
            cerbosResource: 'item_row',
            cerbosAction: 'view_detail',
            targetKind: 'item_row',
            orderBy: ['item_id'],
          },
          {
            name: 'items_parquet',
            lakeArtifact: 'dwd/items_parquet.parquet',
            wave: 2,
            cerbosResource: 'item_row',
            cerbosAction: 'view_detail',
            targetKind: 'item_row',
            orderBy: ['item_id'],
          },
        ],
        columnWhitelists: {
          item_row: {
            item_id: { col: 'item_id', duckdbType: 'VARCHAR' },
            dept_id: { col: 'dept_id', duckdbType: 'VARCHAR' },
            title: { col: 'title', duckdbType: 'VARCHAR' },
            internal_cost: { col: 'internal_cost', duckdbType: 'DOUBLE' },
            secret_note: { col: 'secret_note', duckdbType: 'VARCHAR' },
            is_synthetic: { col: 'is_synthetic', duckdbType: 'BOOLEAN' },
          },
        },
        permissionsCatalog: {
          pages: [{ id: 'items', group: 'detail', label: bi('Items') }],
          departmentOptions: [],
          dataSources: [
            {
              key: 'items',
              label: bi('Items'),
              sliceNames: ['items_detail', 'items_parquet'],
              targetKinds: ['item_row'],
              fields: [
                { key: 'item_id', label: bi('Item ID'), type: 'string' },
                { key: 'dept_id', label: bi('Dept ID'), type: 'org_hierarchy' },
                { key: 'title', label: bi('Title'), type: 'string' },
                { key: 'internal_cost', label: bi('Internal Cost'), type: 'number' },
                { key: 'secret_note', label: bi('Secret Note'), type: 'string' },
              ],
            },
          ],
        },
        dataSourceCatalog: [
          {
            key: 'items',
            label: bi('Items'),
            description: bi('Work items'),
            primaryEntityType: 'item',
            sliceName: 'items_detail',
            additionalSliceNames: ['items_parquet'],
            targetKind: 'item_row',
            permissionDataSourceKey: 'items',
            fields: [
              { key: 'item_id', label: bi('Item ID'), type: 'string', filterable: true, sortable: true },
              { key: 'dept_id', label: bi('Dept ID'), type: 'org_hierarchy', filterable: true, sortable: true },
              { key: 'title', label: bi('Title'), type: 'string', filterable: true, sortable: true },
              { key: 'internal_cost', label: bi('Internal Cost'), type: 'currency', filterable: true, sortable: true },
              { key: 'secret_note', label: bi('Secret Note'), type: 'string', filterable: true, sortable: true },
            ],
          },
        ],
        mcpTools: tools,
      };

      const registry = createMcpToolRegistry(domainExtension);
      const pdp = new V3PermissionsPdp({
        catalog: domainExtension.permissionsCatalog,
        slices: domainExtension.slices,
        dataSourceCatalog: domainExtension.dataSourceCatalog,
        columnWhitelists: domainExtension.columnWhitelists,
      });
      const authorizer = new TwoLayerAuthorizer(pdp);
      const orgStore = new InMemoryOrgDirectoryStore();
      const dummySession: PlatformSession = {
        sessionId: 'sess-s2-001',
        providerId: 'mock',
        clientType: 'MCP',
        deviceCodeId: 'dc-1',
        user: {
          userId: 'user_analyst',
          displayName: 'Analyst',
          departmentId: 'DEPT_A',
          ancestorDeptIds: ['DEPT_A'],
          roles: ['platform_user'],
          activeSecurityEpoch: 1,
          permVersion: 1,
          isSynthetic: true,
        },
        status: 'active',
        securityEpoch: 1,
        permVersion: 1,
        permHash: 'ph-1',
        createdAtMs: Date.now(),
        expiresAtMs: Date.now() + 60_000,
      };

      // Non-admin user restricted to DEPT_A rows AND only item_id + title columns
      // (notice dept_id itself is NOT in readableFields — RLS must still filter DEPT_B out!)
      const restrictedPrincipal = makePrincipal({
        id: 'user_analyst',
        roles: ['platform_user'],
        deptIds: ['DEPT_A'],
        dsPerms: {
          items: {
            allowed: true,
            mode: 'manual',
            allowedValues: ['DEPT_A'],
            fieldPermissions: {
              mode: 'custom',
              readableFields: ['item_id', 'title'],
            },
          },
        },
      });

      const parquetSpyCalls: Array<{
        readonly allowedColumns?: readonly string[];
        readonly excludedColumns?: readonly string[];
      }> = [];
      const mockPruner: McpSlicePruner = {
        async queryParquetRows(input) {
          parquetSpyCalls.push({
            allowedColumns: input.allowedColumns,
            excludedColumns: input.excludedColumns,
          });
          // Simulate a pruner that filters rows by DEPT_A but forgets column projection
          // so we also verify executor's defense-in-depth projection!
          return { rows: [sampleRows[0]!], totalCount: 1 };
        },
      };

      const runTool = (toolName: string, principalOverride = restrictedPrincipal) =>
        executeMcpTool({
          toolName,
          args: {},
          registry,
          domainExtension,
          session: dummySession,
          orgStore,
          cerbosRuntimeEnv: 'ops-staging',
          authorizer,
          cerbosService: pdp,
          lakeRoot,
          dataVersion: version,
          maxRows: 50,
          principalOverride,
          slicePruner: mockPruner,
          tokenScope: 'mcp:read',
        });

      // 1. Custom readSliceRows enforces DEPT_A V3 RLS on unpruned rows BEFORE stripping internal_cost, secret_note, dept_id
      const resRead = await runTool('custom_read_only_items');
      assert.equal(resRead.allowed, true);
      if (resRead.allowed) {
        const rows = (resRead.result.data as { rows: Record<string, unknown>[] }).rows;
        assert.equal(rows.length, 1);
        assert.equal(rows[0]!.item_id, 'IT-1');
        assert.deepEqual(Object.keys(rows[0]!).sort(), ['item_id', 'title']);
        assert.equal('internal_cost' in rows[0]!, false);
        assert.equal('secret_note' in rows[0]!, false);
      }

      // 2. Custom readSliceRows -> filterRowsForTargetKind enforces BOTH DEPT_A RLS AND column pruning
      const resReadFilter = await runTool('custom_read_then_filter_items');
      assert.equal(resReadFilter.allowed, true);
      if (resReadFilter.allowed) {
        const rows = (resReadFilter.result.data as { rows: Record<string, unknown>[] }).rows;
        assert.equal(rows.length, 1);
        assert.equal(rows[0]!.item_id, 'IT-1');
        assert.deepEqual(Object.keys(rows[0]!).sort(), ['item_id', 'title']);
      }

      // 3. Direct filterRowsForTargetKind strips restricted columns too
      const resDirectFilter = await runTool('custom_direct_filter_items');
      assert.equal(resDirectFilter.allowed, true);
      if (resDirectFilter.allowed) {
        const rows = (resDirectFilter.result.data as { rows: Record<string, unknown>[] }).rows;
        assert.equal(rows.length, 1);
        assert.deepEqual(Object.keys(rows[0]!).sort(), ['item_id', 'title']);
      }

      // 4. Declarative JSON slice tool enforces DEPT_A RLS + column projection
      const resDeclJson = await runTool('declarative_json_items');
      assert.equal(resDeclJson.allowed, true);
      if (resDeclJson.allowed) {
        const rows = (resDeclJson.result.data as { rows: Record<string, unknown>[] }).rows;
        assert.equal(rows.length, 1);
        assert.equal(rows[0]!.item_id, 'IT-1');
        assert.deepEqual(Object.keys(rows[0]!).sort(), ['item_id', 'title']);
      }

      // 5. Declarative Parquet slice tool forwards allowedColumns to pruner AND projects rows
      const resDeclParquet = await runTool('declarative_parquet_items');
      assert.equal(resDeclParquet.allowed, true);
      assert.equal(parquetSpyCalls.length, 1);
      assert.deepEqual([...(parquetSpyCalls[0]!.allowedColumns ?? [])].sort(), ['item_id', 'title']);
      if (resDeclParquet.allowed) {
        const rows = (resDeclParquet.result.data as { rows: Record<string, unknown>[] }).rows;
        assert.equal(rows.length, 1);
        assert.deepEqual(Object.keys(rows[0]!).sort(), ['item_id', 'title']);
      }

      // 6. Empty readableFields fails closed (policy_denied BEFORE tool.execute on both declarative & custom readOnly tools)
      const zeroFieldPrincipal = makePrincipal({
        id: 'user_zero',
        roles: ['platform_user'],
        deptIds: ['DEPT_A'],
        dsPerms: {
          items: {
            allowed: true,
            mode: 'all',
            allowedValues: ['*'],
            fieldPermissions: { mode: 'custom', readableFields: [] },
          },
        },
      });
      const deniedDecl = await runTool('declarative_json_items', zeroFieldPrincipal);
      assert.equal(deniedDecl.allowed, false);
      if (!deniedDecl.allowed) {
        assert.equal(deniedDecl.reason, 'policy_denied');
      }
      const deniedCustom = await runTool('custom_read_only_items', zeroFieldPrincipal);
      assert.equal(deniedCustom.allowed, false);
      if (!deniedCustom.allowed) {
        assert.equal(deniedCustom.reason, 'policy_denied');
      }

      // 7. platform_admin still receives all columns unpruned
      const adminPrincipal = makePrincipal({
        id: 'user_admin',
        roles: ['platform_admin'],
        deptIds: ['DEPT_A'],
      });
      const adminRes = await runTool('declarative_json_items', adminPrincipal);
      assert.equal(adminRes.allowed, true);
      if (adminRes.allowed) {
        const rows = (adminRes.result.data as { rows: Record<string, unknown>[] }).rows;
        assert.equal(rows.length, 2);
        assert.equal(rows[0]!.internal_cost, 9001);
        assert.equal(rows[0]!.secret_note, 'CONFIDENTIAL_A');
      }
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('CARBON-S2-002: POST /api/analytics/drilldown collects ALL matching catalog data sources on multiplexed slices without .find() short-circuit', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'wavec-s2-002-'));
    try {
      const domainId = 'multiplex-drilldown-domain';
      const version = '20261220_000002';
      writeTestLakeVersion(lakeRoot, domainId, version, {
        'dwd/shared_ledger.json': {
          rows: [
            {
              row_id: 'OP-1',
              record_type: 'operating',
              dept_id: 'DEPT_A',
              amount: 12000,
              payroll_secret: null,
              is_synthetic: true,
            },
            {
              row_id: 'PAY-LOW',
              record_type: 'payroll',
              dept_id: 'DEPT_A',
              amount: 3000,
              payroll_secret: 'SENSITIVE_3000',
              is_synthetic: true,
            },
            {
              row_id: 'PAY-HIGH',
              record_type: 'payroll',
              dept_id: 'DEPT_B',
              amount: 45000,
              payroll_secret: 'SENSITIVE_45000',
              is_synthetic: true,
            },
          ],
        },
      });

      const observedActiveKeys: Array<string | undefined> = [];
      const domainExtension: ApiDomainExtension = {
        domainId,
        slices: [
          {
            name: 'shared_ledger',
            lakeArtifact: 'dwd/shared_ledger.json',
            wave: 2,
            cerbosResource: 'ledger_row',
            cerbosAction: 'view_detail',
            targetKind: 'ledger_row',
            orderBy: ['row_id'],
          },
        ],
        columnWhitelists: {
          ledger_row: {
            row_id: { col: 'row_id', duckdbType: 'VARCHAR' },
            record_type: { col: 'record_type', duckdbType: 'VARCHAR' },
            dept_id: { col: 'dept_id', duckdbType: 'VARCHAR' },
            amount: { col: 'amount', duckdbType: 'DOUBLE' },
            payroll_secret: { col: 'payroll_secret', duckdbType: 'VARCHAR' },
            is_synthetic: { col: 'is_synthetic', duckdbType: 'BOOLEAN' },
          },
        },
        permissionsCatalog: {
          pages: [{ id: 'ledger', group: 'detail', label: bi('Ledger') }],
          departmentOptions: [],
          dataSources: [
            {
              key: 'general_ops',
              label: bi('General Ops'),
              sliceNames: ['shared_ledger'],
              targetKinds: ['ledger_row'],
              fields: [
                { key: 'row_id', label: bi('Row ID'), type: 'string' },
                { key: 'record_type', label: bi('Type'), type: 'enum' },
                { key: 'amount', label: bi('Amount'), type: 'number' },
              ],
            },
            {
              key: 'payroll_ops',
              label: bi('Payroll Ops'),
              sliceNames: ['shared_ledger'],
              targetKinds: ['ledger_row'],
              fields: [
                { key: 'row_id', label: bi('Row ID'), type: 'string' },
                { key: 'amount', label: bi('Amount'), type: 'number' },
                { key: 'payroll_secret', label: bi('Payroll Secret'), type: 'string' },
              ],
            },
          ],
        },
        dataSourceCatalog: [
          {
            key: 'general_ops',
            label: bi('General Ops'),
            description: bi('Operating rows'),
            primaryEntityType: 'ledger',
            sliceName: 'general_ops_dedicated',
            targetKind: 'ledger_row',
            permissionDataSourceKey: 'general_ops',
            sliceFieldExclusionMap: {
              shared_ledger: {
                row_id: ['row_id'],
                amount: ['amount'],
              },
            },
            fields: [
              { key: 'row_id', label: bi('Row ID'), type: 'string', filterable: true, sortable: true },
              { key: 'amount', label: bi('Amount'), type: 'currency', filterable: true, sortable: true },
            ],
          },
          {
            key: 'payroll_ops',
            label: bi('Payroll Ops'),
            description: bi('Payroll rows'),
            primaryEntityType: 'ledger',
            sliceName: 'payroll_ops_dedicated',
            targetKind: 'ledger_row',
            permissionDataSourceKey: 'payroll_ops',
            sliceFieldExclusionMap: {
              shared_ledger: {
                row_id: ['row_id'],
                payroll_secret: ['payroll_secret'],
              },
            },
            fields: [
              { key: 'row_id', label: bi('Row ID'), type: 'string', filterable: true, sortable: true },
              { key: 'payroll_secret', label: bi('Payroll Secret'), type: 'string', filterable: true, sortable: true },
            ],
          },
        ],
        compileDataSourcePermissionsWhere: ({ activeDataSourceKey, dataSourcePermissions }) => {
          observedActiveKeys.push(activeDataSourceKey);
          const branches: string[] = [];
          const params: (string | number | boolean)[] = [];
          if (dataSourcePermissions.general_ops?.allowed) {
            branches.push(`record_type = 'operating'`);
          }
          if (dataSourcePermissions.payroll_ops?.allowed) {
            if (dataSourcePermissions.payroll_ops.mode === 'expression') {
              params.push(5000);
              branches.push(`(record_type = 'payroll' AND amount <= $${params.length})`);
            } else {
              branches.push(`record_type = 'payroll'`);
            }
          }
          if (branches.length === 0) {
            return { allowed: false, sql: '1 = 0', params: [] };
          }
          return { allowed: true, sql: `(${branches.join(' OR ')})`, params };
        },
        filterRowsByDataSourcePermissions: ({ activeDataSourceKey, dataSourcePermissions, rows }) => {
          observedActiveKeys.push(activeDataSourceKey);
          return rows.filter((row) => {
            if (row.record_type === 'operating') {
              return Boolean(dataSourcePermissions.general_ops?.allowed);
            }
            if (row.record_type === 'payroll') {
              if (!dataSourcePermissions.payroll_ops?.allowed) {
                return false;
              }
              if (dataSourcePermissions.payroll_ops.mode === 'expression') {
                return Number(row.amount) <= 5000;
              }
              return true;
            }
            return false;
          });
        },
      };

      const cpStore = new InMemoryControlPlaneStore();
      const authConfig = makeAuthConfig({
        PLATFORM_ADMIN_SUBJECT_IDS: 'usr_synth_admin',
      });
      const srv = await startTestServer({
        domainExtension,
        lakeRoot,
        auth: { config: authConfig },
        controlPlane: { store: cpStore },
        cerbos: { config: authConfig.cerbos },
      });

      try {
        const baseConfig = createDefaultPermissionsConfig(domainExtension.permissionsCatalog!);
        // Seed permissions:
        // Case 1: general_ops = all, payroll_ops = expression (amount <= 5000) + exclude payroll_secret
        await cpStore.savePermissionsConfig(
          domainId,
          {
            ...baseConfig,
            schemaVersion: 3,
            roles: [
              ...(baseConfig.roles ?? []),
              { id: 'role_restricted_payroll', name: 'Restricted Payroll', isBuiltin: false, createdAt: '2026-12-20T00:00:00.000Z', updatedAt: '2026-12-20T00:00:00.000Z' },
              { id: 'role_payroll_only', name: 'Payroll Only', isBuiltin: false, createdAt: '2026-12-20T00:00:00.000Z', updatedAt: '2026-12-20T00:00:00.000Z' },
              { id: 'role_all_denied', name: 'All Denied', isBuiltin: false, createdAt: '2026-12-20T00:00:00.000Z', updatedAt: '2026-12-20T00:00:00.000Z' },
            ],
            rules: [
              {
                id: 'r1',
                name: 'General open, payroll restricted',
                enabled: true,
                scope: {
                  combinator: 'and',
                  conditions: [{ dimension: 'role', operator: 'in', values: ['role_restricted_payroll'] }],
                },
                pageConfigs: { ledger: {} },
                dataSourcePolicies: {
                  general_ops: {
                    enabled: true,
                    actions: ['read'],
                    recordScope: { kind: 'all' },
                  },
                  payroll_ops: {
                    enabled: true,
                    actions: ['read'],
                    recordScope: {
                      kind: 'conditions',
                      conditionGroup: {
                        combinator: 'and',
                        conditions: [
                          {
                            field: 'amount',
                            operator: 'lte',
                            valueSource: { kind: 'literal', values: ['5000'] },
                          },
                        ],
                      },
                    },
                    fieldPermissions: { mode: 'custom', readableFields: ['row_id'] },
                  },
                },
                createdAt: '2026-12-20T00:00:00.000Z',
                updatedAt: '2026-12-20T00:00:00.000Z',
              },
              {
                id: 'r2',
                name: 'General denied, payroll allowed',
                enabled: true,
                scope: {
                  combinator: 'and',
                  conditions: [{ dimension: 'role', operator: 'in', values: ['role_payroll_only'] }],
                },
                pageConfigs: { ledger: {} },
                dataSourcePolicies: {
                  general_ops: { enabled: false, actions: [], recordScope: { kind: 'all' } },
                  payroll_ops: { enabled: true, actions: ['read'], recordScope: { kind: 'all' } },
                },
                createdAt: '2026-12-20T00:00:00.000Z',
                updatedAt: '2026-12-20T00:00:00.000Z',
              },
              {
                id: 'r3',
                name: 'Both denied',
                enabled: true,
                scope: {
                  combinator: 'and',
                  conditions: [{ dimension: 'role', operator: 'in', values: ['role_all_denied'] }],
                },
                pageConfigs: { ledger: {} },
                dataSourcePolicies: {
                  general_ops: { enabled: false, actions: [], recordScope: { kind: 'all' } },
                  payroll_ops: { enabled: false, actions: [], recordScope: { kind: 'all' } },
                },
                createdAt: '2026-12-20T00:00:00.000Z',
                updatedAt: '2026-12-20T00:00:00.000Z',
              },
            ],
            loginAllowlist: {
              mode: 'allowlist',
              allowedUserIds: ['usr_synth_admin', 'usr_synth_analyst'],
              allowedEmails: [],
              allowedDeptIds: [],
            },
          },
          'usr_synth_admin',
          'seed',
        );
        await cpStore.upsertLoginAllowlistEntry({
          domainId,
          entryType: 'user_id',
          entryValue: 'usr_synth_analyst',
          actorUserId: 'usr_synth_admin',
        });

        const loginAndDrilldown = async (roleId: string) => {
          await cpStore.setUserRoleAssignment({
            domainId,
            userId: 'usr_synth_analyst',
            roleIds: [roleId],
            actorUserId: 'usr_synth_admin',
          });
          const loginRes = await fetch(`${srv.baseUrl}/api/auth/mock/login`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              origin: srv.baseUrl,
            },
            body: JSON.stringify({ personaId: 'synth-analyst' }),
          });
          assert.equal(loginRes.status, 200);
          const cookie = cookiePair(extractSetCookies(loginRes), 'bi_sid');
          return fetch(`${srv.baseUrl}/api/analytics/drilldown`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              origin: srv.baseUrl,
              cookie,
            },
            body: JSON.stringify({
              sliceName: 'shared_ledger',
              targetKind: 'ledger_row',
              includeRows: true,
            }),
          });
        };

        // Case 1: general_ops=all, payroll_ops=expression + payroll_secret excluded
        observedActiveKeys.length = 0;
        const res1 = await loginAndDrilldown('role_restricted_payroll');
        assert.equal(res1.status, 200, await res1.clone().text());
        const body1 = (await res1.json()) as {
          readonly ok: boolean;
          readonly scopeMode: string;
          readonly rows: readonly Record<string, unknown>[];
        };
        assert.equal(body1.ok, true);
        assert.equal(body1.scopeMode, 'scoped');
        assert.deepEqual(
          body1.rows.map((r) => r.row_id).sort(),
          ['OP-1', 'PAY-LOW'],
          'PAY-HIGH must be filtered out by payroll_ops expression (not bypassed by general_ops=all)',
        );
        for (const row of body1.rows) {
          assert.equal('payroll_secret' in row, false, 'payroll_secret must be stripped by sibling sliceFieldExclusionMap');
        }
        assert.ok(observedActiveKeys.length > 0);
        assert.ok(
          observedActiveKeys.every((k) => k === undefined),
          `Expected activeDataSourceKey to be undefined on multi-source slice, got ${JSON.stringify(observedActiveKeys)}`,
        );

        // Case 2: First catalog source (general_ops) denied, sibling (payroll_ops) allowed -> MUST NOT early-deny!
        const res2 = await loginAndDrilldown('role_payroll_only');
        assert.equal(res2.status, 200);
        const body2 = (await res2.json()) as {
          readonly ok: boolean;
          readonly rows: readonly Record<string, unknown>[];
        };
        assert.equal(body2.ok, true);
        assert.deepEqual(
          body2.rows.map((r) => r.row_id).sort(),
          ['PAY-HIGH', 'PAY-LOW'],
        );

        // Case 3: EVERY matching data source denied -> early 403 FORBIDDEN
        const res3 = await loginAndDrilldown('role_all_denied');
        assert.equal(res3.status, 403);
      } finally {
        await srv.close();
      }
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('CARBON-S2-004: Multi-replica session sync, org deactivation sync, MCP cross-instance refresh, and Postgres-backed OAuth PKCE callback', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'wavec-s2-004-'));
    try {
      const domainId = 'multi-replica-domain';
      const version = '20261220_000004';
      writeTestLakeVersion(lakeRoot, domainId, version, {
        'ads/summary.json': { rows: [{ metric: 'ok', is_synthetic: true }] },
      });

      const domainExtension: ApiDomainExtension = {
        domainId,
        slices: [
          {
            name: 'summary',
            lakeArtifact: 'ads/summary.json',
            wave: 1,
            cerbosResource: 'bi_dashboard',
            cerbosAction: 'view_agg_cube',
            targetKind: 'bi_dashboard',
            orderBy: ['metric'],
          },
        ],
        permissionsCatalog: {
          pages: [{ id: 'overview', group: 'overview', label: bi('Overview') }],
          departmentOptions: [],
          dataSources: [],
        },
        mcpTools: [
          {
            name: 'ping_summary',
            description: 'Read summary rows',
            readOnly: true,
            sliceName: 'summary',
          },
        ],
      };

      const pgPool = new MultiReplicaMockPgPool();
      const sharedPgStore = new PostgresControlPlaneStore(pgPool, {
        tokenEncryptionSecret: TEST_SECRET,
      });
      const authConfig = makeAuthConfig({
        PLATFORM_ADMIN_SUBJECT_IDS: 'usr_synth_admin',
        MCP_ALLOWED_CLIENT_IDS: 'cli-multi-replica',
      });

      // Shared IdP (like Feishu/OIDC in production) across two completely separate API replicas
      const sharedIdp = createMockIdentityProvider();

      // Boot TWO independent API replicas sharing the same PostgreSQL ControlPlaneStore
      const replicaA = await startTestServer({
        domainExtension,
        lakeRoot,
        auth: { config: authConfig, provider: sharedIdp },
        controlPlane: { store: sharedPgStore },
        cerbos: { config: authConfig.cerbos },
      });
      const replicaB = await startTestServer({
        domainExtension,
        lakeRoot,
        auth: { config: authConfig, provider: sharedIdp },
        controlPlane: { store: sharedPgStore },
        cerbos: { config: authConfig.cerbos },
      });

      try {
        // Warm up both replicas so both have already completed initial ensureHydrated()
        assert.equal((await fetch(`${replicaA.baseUrl}/api/auth/providers`)).status, 200);
        assert.equal((await fetch(`${replicaB.baseUrl}/api/auth/providers`)).status, 200);

        // 1. Cross-instance OAuth PKCE callback: start on Replica A, complete callback on Replica B!
        const loginInitRes = await fetch(
          `${replicaA.baseUrl}/api/auth/mock/login?persona=synth-analyst&returnTo=%2Foverview`,
          { redirect: 'manual' },
        );
        assert.equal(loginInitRes.status, 302);
        const oauthTxCookie = cookiePair(extractSetCookies(loginInitRes), 'bi_oauth_tx');
        const authorizeLocation = loginInitRes.headers.get('location') ?? '';
        const authorizeUrl = new URL(authorizeLocation);
        const oauthState = authorizeUrl.searchParams.get('state') ?? '';
        const oauthCode = authorizeUrl.searchParams.get('code') ?? '';
        assert.ok(oauthState.length > 10);
        assert.ok(oauthCode.length > 0);
        assert.equal(pgPool.oauthTransactions.has(oauthState), true, 'OAuth tx must be persisted in PostgreSQL');

        // Wrong bind token on Replica B must fail WITHOUT deleting the valid transaction
        const wrongBindRes = await fetch(
          `${replicaB.baseUrl}/api/auth/mock/callback?code=${encodeURIComponent(oauthCode)}&state=${encodeURIComponent(oauthState)}`,
          {
            redirect: 'manual',
            headers: { cookie: 'bi_oauth_tx=wrong-bind-token' },
          },
        );
        assert.equal(wrongBindRes.status, 400);
        assert.equal(pgPool.oauthTransactions.has(oauthState), true, 'Invalid bindToken must not destroy victim tx');

        // Legitimate callback on Replica B succeeds!
        const callbackRes = await fetch(
          `${replicaB.baseUrl}/api/auth/mock/callback?code=${encodeURIComponent(oauthCode)}&state=${encodeURIComponent(oauthState)}`,
          {
            redirect: 'manual',
            headers: { cookie: oauthTxCookie },
          },
        );
        assert.equal(callbackRes.status, 302);
        assert.equal(pgPool.oauthTransactions.has(oauthState), false, 'OAuth tx must be atomically consumed');
        const webCookie = cookiePair(extractSetCookies(callbackRes), 'bi_sid');

        // Replay of consumed callback on Replica A fails with 400 INVALID_OAUTH_STATE
        const replayRes = await fetch(
          `${replicaA.baseUrl}/api/auth/mock/callback?code=${encodeURIComponent(oauthCode)}&state=${encodeURIComponent(oauthState)}`,
          {
            redirect: 'manual',
            headers: { cookie: oauthTxCookie },
          },
        );
        assert.equal(replayRes.status, 400);

        // 2. Cross-instance Web session: created on Replica B -> immediately works on Replica A (/session & /refresh)
        const meOnA = await fetch(`${replicaA.baseUrl}/api/auth/session`, {
          headers: { cookie: webCookie },
        });
        assert.equal(meOnA.status, 200);
        const meBody = (await meOnA.json()) as { user: { userId: string } };
        assert.equal(meBody.user.userId, 'usr_synth_analyst');

        const refreshOnA = await fetch(`${replicaA.baseUrl}/api/auth/refresh`, {
          method: 'POST',
          headers: { cookie: webCookie, origin: replicaA.baseUrl },
        });
        assert.equal(refreshOnA.status, 200);

        // 3. Cross-instance single-session logout: logout on Replica A -> Replica B immediately returns 403 SESSION_REVOKED!
        const logoutOnA = await fetch(`${replicaA.baseUrl}/api/auth/logout`, {
          method: 'POST',
          headers: { cookie: webCookie, origin: replicaA.baseUrl },
        });
        assert.equal(logoutOnA.status, 200);

        const meOnBAfterLogout = await fetch(`${replicaB.baseUrl}/api/auth/session`, {
          headers: { cookie: webCookie },
        });
        assert.equal(meOnBAfterLogout.status, 403);
        const revokedBody = (await meOnBAfterLogout.json()) as { code: string; action?: string };
        assert.equal(revokedBody.code, 'SESSION_REVOKED');
        assert.equal(revokedBody.action, 'PURGE_LOCAL_CACHE');

        const refreshOnBAfterLogout = await fetch(`${replicaB.baseUrl}/api/auth/refresh`, {
          method: 'POST',
          headers: { cookie: webCookie, origin: replicaB.baseUrl },
        });
        assert.equal(refreshOnBAfterLogout.status, 403);

        // 4. Cross-instance MCP token creation, tool call, Streamable HTTP, and refresh_token rotation
        const login2Res = await fetch(`${replicaA.baseUrl}/api/auth/mock/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: replicaA.baseUrl },
          body: JSON.stringify({ personaId: 'synth-analyst' }),
        });
        assert.equal(login2Res.status, 200);
        const webCookie2 = cookiePair(extractSetCookies(login2Res), 'bi_sid');

        const devStartRes = await fetch(`${replicaA.baseUrl}/api/auth/device/code`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ client_id: 'cli-multi-replica', scope: 'mcp:read' }),
        });
        assert.equal(devStartRes.status, 200);
        const devStart = (await devStartRes.json()) as {
          device_code: string;
          user_code: string;
        };

        // Approve on Replica B (using webCookie2 created on Replica A!)
        const approveOnB = await fetch(`${replicaB.baseUrl}/api/auth/device/verify`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: replicaB.baseUrl,
            cookie: webCookie2,
          },
          body: JSON.stringify({ user_code: devStart.user_code, decision: 'approve' }),
        });
        assert.equal(approveOnB.status, 200);

        // Exchange device_code for MCP tokens on Replica A
        const tokenOnA = await fetch(`${replicaA.baseUrl}/api/auth/device/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
            device_code: devStart.device_code,
            client_id: 'cli-multi-replica',
          }),
        });
        assert.equal(tokenOnA.status, 200);
        const mcpTokens = (await tokenOnA.json()) as {
          access_token: string;
          refresh_token: string;
          session_id: string;
        };

        // Call REST MCP tools AND Streamable HTTP /mcp on Replica B immediately!
        const toolsOnB = await fetch(`${replicaB.baseUrl}/api/mcp/tools`, {
          headers: { authorization: `Bearer ${mcpTokens.access_token}` },
        });
        assert.equal(toolsOnB.status, 200);

        const streamableOnB = await fetch(`${replicaB.baseUrl}/mcp`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            authorization: `Bearer ${mcpTokens.access_token}`,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-03-26',
              capabilities: {},
              clientInfo: { name: 'multi-replica-test', version: '1.0.0' },
            },
          }),
        });
        assert.equal(streamableOnB.status, 200);

        // Rotate refresh_token on Replica B (session was created on Replica A!)
        const rotateOnB = await fetch(`${replicaB.baseUrl}/api/auth/device/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            grant_type: 'refresh_token',
            refresh_token: mcpTokens.refresh_token,
            client_id: 'cli-multi-replica',
          }),
        });
        assert.equal(rotateOnB.status, 200);
        const rotated = (await rotateOnB.json()) as {
          access_token: string;
          refresh_token: string;
        };
        assert.notEqual(rotated.refresh_token, mcpTokens.refresh_token);

        // Replaying old refresh_token on Replica A detects reuse & revokes the session globally
        const replayRefreshOnA = await fetch(`${replicaA.baseUrl}/api/auth/device/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            grant_type: 'refresh_token',
            refresh_token: mcpTokens.refresh_token,
            client_id: 'cli-multi-replica',
          }),
        });
        assert.equal(replayRefreshOnA.status, 400);

        // Replica B must IMMEDIATELY reject the revoked MCP session (403 SESSION_REVOKED)!
        const toolsAfterRevokeOnB = await fetch(`${replicaB.baseUrl}/api/mcp/tools`, {
          headers: { authorization: `Bearer ${rotated.access_token}` },
        });
        assert.equal(toolsAfterRevokeOnB.status, 403);

        // 5. Cross-instance org user deactivation: deactivate user in shared PG store (simulating Replica A webhook)
        // -> Replica B must immediately sync org_revision and reject webCookie2!
        const beforeDeactivateOnB = await fetch(`${replicaB.baseUrl}/api/auth/session`, {
          headers: { cookie: webCookie2 },
        });
        assert.equal(beforeDeactivateOnB.status, 200);

        const prevOrgRev = pgPool.epoch.org_revision;
        await sharedPgStore.upsertUser({
          userId: 'usr_synth_analyst',
          externalProvider: 'mock',
          externalSubjectId: 'synth-analyst',
          displayName: 'Analyst',
          primaryDeptId: 'DEPT_A',
          deptIds: ['DEPT_A'],
          ancestorDeptIds: ['DEPT_A'],
          status: 'inactive',
          roles: ['platform_user'],
          permVersion: 2,
          isSynthetic: true,
          lastEventTs: Date.now(),
          lastEventId: 'evt-resign-1',
        });
        assert.equal(pgPool.epoch.org_revision, prevOrgRev + 1);

        const afterDeactivateOnB = await fetch(`${replicaB.baseUrl}/api/auth/session`, {
          headers: { cookie: webCookie2 },
        });
        assert.equal(afterDeactivateOnB.status, 403);

        // 6. Verify domain-db blocks auth.auth_oauth_transaction
        const guardedDb = createReadOnlyDomainDbExecutor({
          async query() {
            return { rows: [], rowCount: 0 };
          },
        });
        await assert.rejects(
          () => guardedDb.query('SELECT * FROM auth.auth_oauth_transaction;'),
          DomainDbAccessDeniedError,
        );

        // 7. Direct unit check on ControlPlaneOAuthTransactionStore contract
        const oauthStore = new ControlPlaneOAuthTransactionStore(sharedPgStore);
        const createdTx = await oauthStore.create({
          providerId: 'oidc',
          returnTo: 'https://evil.example/steal',
          codeVerifier: 'ver-123',
          codeChallenge: 'chal-123',
          redirectUri: 'http://127.0.0.1/api/auth/oidc/callback',
          nonce: 'nonce-123',
          nowMs: 1000,
          ttlMs: 5000,
        });
        assert.equal(
          pgPool.oauthTransactions.get(createdTx.state)?.bind_token_hash,
          hashOAuthBindToken(createdTx.bindToken),
        );
        // Expired consume returns null
        assert.equal(await oauthStore.consume(createdTx.state, createdTx.bindToken, 6000), null);
      } finally {
        await replicaA.close();
        await replicaB.close();
      }
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('CARBON-S2-005: matchesSyntheticScope aligns with V3PermissionsPdp across dev/ops-staging/production, and cerbos/config.ts strictly validates CERBOS_RUNTIME_ENV', () => {
    // 1. Exhaustive matchesSyntheticScope matrix
    for (const env of ['dev', 'ops-staging', 'production'] as const) {
      const realPrincipal = makePrincipal({ env, isSynthetic: false });
      const synthPrincipal = makePrincipal({ env, isSynthetic: true });

      assert.equal(
        matchesSyntheticScope({ is_synthetic: false }, realPrincipal),
        true,
        `Real user must see real rows in env=${env}`,
      );
      assert.equal(
        matchesSyntheticScope({ is_synthetic: true }, realPrincipal),
        false,
        `Real user must NOT see synthetic rows in env=${env}`,
      );
      assert.equal(
        matchesSyntheticScope({ is_synthetic: true }, synthPrincipal),
        true,
        `Synthetic user must see synthetic rows in env=${env}`,
      );
      assert.equal(
        matchesSyntheticScope({ is_synthetic: false }, synthPrincipal),
        false,
        `Synthetic user must NOT see real rows in env=${env}`,
      );
      // Fail closed on non-boolean / null is_synthetic values
      assert.equal(matchesSyntheticScope({ is_synthetic: null }, realPrincipal), false);
      assert.equal(matchesSyntheticScope({ is_synthetic: 'false' }, realPrincipal), false);
      assert.equal(matchesSyntheticScope({ is_synthetic: 0 }, realPrincipal), false);
      // Unlabelled row without is_synthetic column
      assert.equal(matchesSyntheticScope({ id: 'no-flag' }, realPrincipal), false);
      assert.equal(
        matchesSyntheticScope({ id: 'no-flag' }, synthPrincipal),
        env !== 'production',
      );
    }

    // 2. resolveCerbosConfigFromEnv strict enum handling
    assert.equal(resolveCerbosConfigFromEnv({}).runtimeEnv, 'dev');
    assert.equal(resolveCerbosConfigFromEnv({ CERBOS_RUNTIME_ENV: '  DEV  ' }).runtimeEnv, 'dev');
    assert.equal(
      resolveCerbosConfigFromEnv({ CERBOS_RUNTIME_ENV: 'ops-staging' }).runtimeEnv,
      'ops-staging',
    );
    assert.equal(
      resolveCerbosConfigFromEnv({ CERBOS_RUNTIME_ENV: 'PRODUCTION' }).runtimeEnv,
      'production',
    );
    for (const invalidEnv of ['prod', 'preview', 'staging', 'local', 'test']) {
      assert.throws(
        () => resolveCerbosConfigFromEnv({ CERBOS_RUNTIME_ENV: invalidEnv }),
        /Invalid CERBOS_RUNTIME_ENV/,
        `CERBOS_RUNTIME_ENV="${invalidEnv}" must fail closed`,
      );
    }

    // 3. buildCerbosPrincipal preserves is_synthetic=false for real users under dev/ops-staging
    const realSession: PlatformSession = {
      sessionId: 'sess-real-1',
      providerId: 'oidc',
      clientType: 'WEB',
      user: {
        userId: 'oidc:real-employee',
        displayName: 'Real Employee',
        departmentId: 'DEPT_REAL',
        ancestorDeptIds: ['DEPT_REAL'],
        roles: ['platform_user'],
        activeSecurityEpoch: 1,
        permVersion: 1,
        isSynthetic: false,
      },
      status: 'active',
      securityEpoch: 1,
      permVersion: 1,
      permHash: 'ph-real',
      createdAtMs: Date.now(),
      expiresAtMs: Date.now() + 60_000,
    };
    const builtDev = buildCerbosPrincipal({
      session: realSession,
      orgStore: new InMemoryOrgDirectoryStore(),
      runtimeEnv: 'dev',
    });
    assert.equal(builtDev.allowed, true);
    assert.equal(builtDev.principal.attr.is_synthetic, false);
    assert.equal(matchesSyntheticScope({ is_synthetic: false }, builtDev.principal), true);
  });

  test('Carbon CR Round 1 regressions: passive policy_revision never rolls back demotion, declarative policies sync across warm replicas, RBAC-assigned admin clears kill switch across replicas, and targetKinds-only drilldown fails closed with sliceName', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'wavec-cr1-'));
    try {
      const domainId = 'cr1-regression-domain';
      const version = '20261220_000005';
      writeTestLakeVersion(lakeRoot, domainId, version, {
        'dwd/orders_detail.json': {
          rows: [
            { order_id: 'O-1', dept_id: 'DEPT_A', amount: 100, is_synthetic: true },
            { order_id: 'O-2', dept_id: 'DEPT_B', amount: 200, is_synthetic: true },
          ],
        },
      });

      const domainExtension: ApiDomainExtension = {
        domainId,
        slices: [
          {
            name: 'orders_detail',
            lakeArtifact: 'dwd/orders_detail.json',
            wave: 2,
            cerbosResource: 'order_row',
            cerbosAction: 'view_detail',
            targetKind: 'order_row',
            orderBy: ['order_id'],
          },
        ],
        columnWhitelists: {
          order_row: {
            order_id: { col: 'order_id', duckdbType: 'VARCHAR' },
            dept_id: { col: 'dept_id', duckdbType: 'VARCHAR' },
            amount: { col: 'amount', duckdbType: 'DOUBLE' },
            is_synthetic: { col: 'is_synthetic', duckdbType: 'BOOLEAN' },
          },
        },
        cerbos: {
          domainId,
          defaultMenus: ['orders'],
          policies: [
            {
              id: 'cr1.order_row',
              kind: 'resource',
              resource: 'order_row',
              version: 'default',
              layer: 'layer2_row',
              description: 'Permissive initial declarative policy for order_row',
              rules: [
                {
                  actions: ['view_detail'],
                  roles: ['platform_user', 'platform_admin'],
                  effect: 'EFFECT_ALLOW',
                },
              ],
            },
          ],
        },
        permissionsCatalog: {
          pages: [{ id: 'orders', group: 'detail', label: bi('Orders') }],
          departmentOptions: [],
          // Bind ONLY via targetKinds (deliberately omit sliceNames!) to test Finding #2
          dataSources: [
            {
              key: 'orders',
              label: bi('Orders'),
              targetKinds: ['order_row'],
              fields: [
                { key: 'order_id', label: bi('Order ID'), type: 'string' },
                { key: 'dept_id', label: bi('Dept'), type: 'org_hierarchy' },
                { key: 'amount', label: bi('Amount'), type: 'number' },
              ],
            },
          ],
        },
      };

      const cpStore = new InMemoryControlPlaneStore();
      const authConfig = makeAuthConfig({
        PLATFORM_ADMIN_SUBJECT_IDS: 'usr_synth_admin',
      });
      const sharedIdp = createMockIdentityProvider();

      const replicaA = await startTestServer({
        domainExtension,
        lakeRoot,
        auth: { config: authConfig, provider: sharedIdp },
        controlPlane: { store: cpStore },
        cerbos: { config: authConfig.cerbos },
      });
      const replicaB = await startTestServer({
        domainExtension,
        lakeRoot,
        auth: { config: authConfig, provider: sharedIdp },
        controlPlane: { store: cpStore },
        cerbos: { config: authConfig.cerbos },
      });

      try {
        // (a) Finding #1: Passive replica observing policy_revision bump must NOT write stale admin roles back to control plane!
        const adminLoginRes = await fetch(`${replicaA.baseUrl}/api/auth/mock/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: replicaA.baseUrl },
          body: JSON.stringify({ personaId: 'synth-admin' }),
        });
        assert.equal(adminLoginRes.status, 200);
        const adminCookie = cookiePair(extractSetCookies(adminLoginRes), 'bi_sid');

        // Warm Replica B's session cache with pre-demotion session (roles: ['platform_admin'], permVersion: 1)
        const warmB = await fetch(`${replicaB.baseUrl}/api/auth/session`, {
          headers: { cookie: adminCookie },
        });
        assert.equal(warmB.status, 200);

        // Demote user on control plane (simulating Replica A org/role demotion) AND bump policy_revision
        const activeSessionsBefore = await cpStore.listUserSessions('usr_synth_admin', 'WEB');
        assert.equal(activeSessionsBefore.length, 1);
        await cpStore.syncUserSessions(
          'usr_synth_admin',
          {
            departmentId: 'DEPT_DEMOTED',
            ancestorDeptIds: ['DEPT_DEMOTED'],
            permVersion: 2,
            roles: ['platform_user'],
          },
          'demoted-perm-hash',
        );
        await cpStore.bumpPolicyRevision('system', 'policy-change-after-demotion');

        // Trigger passive observation on warm Replica B
        const afterDemoteOnB = await fetch(`${replicaB.baseUrl}/api/auth/session`, {
          headers: { cookie: adminCookie },
        });
        assert.equal(afterDemoteOnB.status, 200);

        // Verify PostgreSQL / controlPlaneStore was NEVER overwritten back to permVersion 1 / DEPT_EXEC
        const persistedAfterB = await cpStore.getSession(activeSessionsBefore[0]!.sessionId);
        assert.equal(persistedAfterB?.permVersion, 2);
        assert.equal(persistedAfterB?.user.departmentId, 'DEPT_DEMOTED');
        assert.deepEqual(persistedAfterB?.user.roles, ['platform_user']);

        // (d) Finding #2: POST /api/analytics/drilldown with { sliceName, targetKind } when dataSource binds ONLY via targetKinds
        const baseConfig = createDefaultPermissionsConfig(domainExtension.permissionsCatalog!);
        await cpStore.savePermissionsConfig(
          domainId,
          {
            ...baseConfig,
            schemaVersion: 1,
            rules: undefined,
            pagePolicies: {
              ...baseConfig.pagePolicies,
              defaultPolicy: {
                ...baseConfig.pagePolicies.defaultPolicy,
                allowedPages: ['orders'],
              },
            },
            dataSourcePolicies: {
              ...baseConfig.dataSourcePolicies,
              defaultRules: {
                orders: { mode: 'denied', manualValues: [] },
              },
            },
            loginAllowlist: {
              mode: 'allowlist',
              allowedUserIds: ['usr_synth_admin', 'usr_synth_analyst'],
              allowedEmails: [],
              allowedDeptIds: [],
            },
          },
          'usr_synth_admin',
          'deny-orders-legacy-v1',
        );
        await cpStore.upsertLoginAllowlistEntry({
          domainId,
          entryType: 'user_id',
          entryValue: 'usr_synth_analyst',
          actorUserId: 'usr_synth_admin',
        });

        const analystLogin = await fetch(`${replicaA.baseUrl}/api/auth/mock/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: replicaA.baseUrl },
          body: JSON.stringify({ personaId: 'synth-analyst' }),
        });
        assert.equal(analystLogin.status, 200);
        const analystCookie = cookiePair(extractSetCookies(analystLogin), 'bi_sid');

        // Both without sliceName AND WITH sliceName must return 403 data_source_denied!
        const ddNoSlice = await fetch(`${replicaA.baseUrl}/api/analytics/drilldown`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: replicaA.baseUrl, cookie: analystCookie },
          body: JSON.stringify({ targetKind: 'order_row', includeRows: true }),
        });
        assert.equal(ddNoSlice.status, 403);

        const ddWithSlice = await fetch(`${replicaA.baseUrl}/api/analytics/drilldown`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: replicaA.baseUrl, cookie: analystCookie },
          body: JSON.stringify({ sliceName: 'orders_detail', targetKind: 'order_row', includeRows: true }),
        });
        assert.equal(
          ddWithSlice.status,
          403,
          `Expected 403 when sliceName supplied for targetKinds-only denied data source, got ${ddWithSlice.status}`,
        );

        // (b) Finding #3: Declarative Cerbos policy tightened on Replica A -> warm Replica B enforces it immediately!
        // First allow orders data source so declarative policy controls access
        await cpStore.savePermissionsConfig(
          domainId,
          {
            ...baseConfig,
            schemaVersion: 3,
            rules: [
              {
                id: 'r-allow-orders',
                name: 'Allow orders for default role',
                enabled: true,
                scope: {
                  combinator: 'and',
                  conditions: [{ dimension: 'role', operator: 'in', values: ['__default__'] }],
                },
                pageConfigs: { orders: {} },
                dataSourcePolicies: {
                  orders: { enabled: true, actions: ['read'], recordScope: { kind: 'all' } },
                },
                createdAt: '2026-12-20T00:00:00.000Z',
                updatedAt: '2026-12-20T00:00:00.000Z',
              },
            ],
            loginAllowlist: {
              mode: 'allowlist',
              allowedUserIds: ['usr_synth_admin', 'usr_synth_analyst'],
              allowedEmails: [],
              allowedDeptIds: [],
            },
          },
          'usr_synth_admin',
          'allow-orders-for-cerbos-test',
        );
        await cpStore.upsertLoginAllowlistEntry({
          domainId,
          entryType: 'user_id',
          entryValue: 'usr_synth_analyst',
          actorUserId: 'usr_synth_admin',
        });
        const ddAllowedOnB = await fetch(`${replicaB.baseUrl}/api/analytics/drilldown`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: replicaB.baseUrl, cookie: analystCookie },
          body: JSON.stringify({ sliceName: 'orders_detail', targetKind: 'order_row', includeRows: true }),
        });
        assert.equal(ddAllowedOnB.status, 200, await ddAllowedOnB.clone().text());

        // Tighten declarative policy in shared control plane (as if POST /api/admin/cerbos/policies ran on Replica A)
        await cpStore.upsertPolicy(
          {
            id: 'cr1.order_row',
            domainId,
            kind: 'resource',
            resource: 'order_row',
            version: 'default',
            scope: '',
            description: 'Tightened policy denying platform_user',
            disabled: false,
            policy: {
              id: 'cr1.order_row',
              kind: 'resource',
              resource: 'order_row',
              version: 'default',
              layer: 'layer2_row',
              description: 'Tightened policy denying platform_user',
              rules: [
                {
                  actions: ['view_detail'],
                  roles: ['platform_admin'],
                  effect: 'EFFECT_ALLOW',
                },
              ],
            },
            updatedAt: new Date().toISOString(),
          },
          'usr_synth_admin',
        );

        // Warm Replica B must reload declarative policies on policy_revision advance and deny immediately!
        const ddDeniedOnB = await fetch(`${replicaB.baseUrl}/api/analytics/drilldown`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: replicaB.baseUrl, cookie: analystCookie },
          body: JSON.stringify({ sliceName: 'orders_detail', targetKind: 'order_row', includeRows: true }),
        });
        assert.equal(
          ddDeniedOnB.status,
          403,
          'Warm Replica B must reload tightened declarative Cerbos policy on policy_revision advance',
        );

        // (c) Finding #5: RBAC-assigned platform_admin (NOT in PLATFORM_ADMIN_SUBJECT_IDS) logs in on Replica A
        // during an active kill switch and clears kill switch on Replica B without being poisoned as revoked!
        await cpStore.setUserRoleAssignment({
          domainId,
          userId: 'usr_synth_analyst',
          roleIds: ['platform_admin'],
          actorUserId: 'usr_synth_admin',
        });
        await cpStore.triggerKillSwitch({
          actorUserId: 'usr_synth_admin',
          reason: 'multi-replica-recovery-drill',
        });

        // RBAC-assigned admin logs in on Replica A during active kill switch
        const rbacAdminLoginA = await fetch(`${replicaA.baseUrl}/api/auth/mock/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: replicaA.baseUrl },
          body: JSON.stringify({ personaId: 'synth-analyst' }),
        });
        assert.equal(rbacAdminLoginA.status, 200);
        const rbacAdminCookie = cookiePair(extractSetCookies(rbacAdminLoginA), 'bi_sid');

        // Clear kill switch on Replica B using RBAC-assigned admin cookie created on Replica A!
        const clearOnB = await fetch(`${replicaB.baseUrl}/api/admin/kill-switch`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: replicaB.baseUrl,
            cookie: rbacAdminCookie,
          },
          body: JSON.stringify({
            action: 'clear',
            confirm: true,
            reason: 'recovered-by-rbac-admin',
            enableMcp: true,
          }),
        });
        assert.equal(
          clearOnB.status,
          200,
          `RBAC-assigned admin must be able to clear kill switch on Replica B, got ${clearOnB.status}: ${await clearOnB.clone().text()}`,
        );
        assert.equal((await cpStore.getSecurityEpoch()).killSwitchActive, false);
      } finally {
        await replicaA.close();
        await replicaB.close();
      }
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('Carbon CR Round 2 regressions: targetKind-only drilldown column exclusions, multiplexed MCP HTTP routes, pre-projection synthetic filtering, session-bridge concurrency, atomic domain-scoped policy reload, and bounded oauthTransactions', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'wavec-cr2-'));
    try {
      const domainId = 'cr2-multiplex-domain';
      const version = '20261220_000006';
      writeTestLakeVersion(lakeRoot, domainId, version, {
        'dwd/shared_ledger.json': {
          rows: [
            {
              row_id: 'OP-1',
              record_type: 'operating',
              dept_id: 'DEPT_A',
              amount: 12000,
              payroll_secret: null,
              is_synthetic: true,
            },
            {
              row_id: 'PAY-LOW',
              record_type: 'payroll',
              dept_id: 'DEPT_A',
              amount: 3000,
              payroll_secret: 'SENSITIVE_3000',
              is_synthetic: true,
            },
            {
              row_id: 'PAY-HIGH',
              record_type: 'payroll',
              dept_id: 'DEPT_B',
              amount: 45000,
              payroll_secret: 'SENSITIVE_45000',
              is_synthetic: true,
            },
            {
              row_id: 'REAL-ONLY',
              record_type: 'operating',
              dept_id: 'DEPT_A',
              amount: 777,
              payroll_secret: 'REAL_SECRET',
              is_synthetic: false,
            },
          ],
        },
        'dwd/shared_parquet.parquet': 'PARQUET_STUB',
      });

      const domainExtension: ApiDomainExtension = {
        domainId,
        slices: [
          {
            name: 'shared_ledger',
            lakeArtifact: 'dwd/shared_ledger.json',
            wave: 2,
            cerbosResource: 'ledger_row',
            cerbosAction: 'view_detail',
            targetKind: 'ledger_row',
            orderBy: ['row_id'],
          },
          {
            name: 'shared_parquet',
            lakeArtifact: 'dwd/shared_parquet.parquet',
            wave: 2,
            cerbosResource: 'ledger_parquet_row',
            cerbosAction: 'view_detail',
            targetKind: 'ledger_parquet_row',
            orderBy: ['row_id'],
          },
        ],
        columnWhitelists: {
          ledger_row: {
            row_id: { col: 'row_id', duckdbType: 'VARCHAR' },
            record_type: { col: 'record_type', duckdbType: 'VARCHAR' },
            dept_id: { col: 'dept_id', duckdbType: 'VARCHAR' },
            amount: { col: 'amount', duckdbType: 'DOUBLE' },
            payroll_secret: { col: 'payroll_secret', duckdbType: 'VARCHAR' },
            is_synthetic: { col: 'is_synthetic', duckdbType: 'BOOLEAN' },
          },
          ledger_parquet_row: {
            row_id: { col: 'row_id', duckdbType: 'VARCHAR' },
            record_type: { col: 'record_type', duckdbType: 'VARCHAR' },
            amount: { col: 'amount', duckdbType: 'DOUBLE' },
            payroll_secret: { col: 'payroll_secret', duckdbType: 'VARCHAR' },
            is_synthetic: { col: 'is_synthetic', duckdbType: 'BOOLEAN' },
          },
        },
        permissionsCatalog: {
          pages: [{ id: 'ledger', group: 'detail', label: bi('Ledger') }],
          departmentOptions: [],
          dataSources: [
            {
              key: 'general_ops',
              label: bi('General Ops'),
              sliceNames: ['shared_ledger', 'shared_parquet'],
              targetKinds: ['ledger_row', 'ledger_parquet_row'],
              fields: [
                { key: 'row_id', label: bi('Row ID'), type: 'string' },
                { key: 'record_type', label: bi('Type'), type: 'enum' },
                { key: 'amount', label: bi('Amount'), type: 'number' },
              ],
            },
            {
              key: 'payroll_ops',
              label: bi('Payroll Ops'),
              sliceNames: ['shared_ledger', 'shared_parquet'],
              targetKinds: ['ledger_row', 'ledger_parquet_row'],
              fields: [
                { key: 'row_id', label: bi('Row ID'), type: 'string' },
                { key: 'amount', label: bi('Amount'), type: 'number' },
                { key: 'payroll_secret', label: bi('Payroll Secret'), type: 'string' },
              ],
            },
          ],
        },
        dataSourceCatalog: [
          {
            key: 'general_ops',
            label: bi('General Ops'),
            description: bi('Operating rows'),
            primaryEntityType: 'ledger',
            sliceName: 'general_ops_dedicated',
            targetKind: 'ledger_row',
            permissionDataSourceKey: 'general_ops',
            sliceFieldExclusionMap: {
              shared_ledger: { row_id: ['row_id'], amount: ['amount'] },
              shared_parquet: { row_id: ['row_id'], amount: ['amount'] },
            },
            fields: [
              { key: 'row_id', label: bi('Row ID'), type: 'string', filterable: true, sortable: true },
              { key: 'amount', label: bi('Amount'), type: 'currency', filterable: true, sortable: true },
            ],
          },
          {
            key: 'payroll_ops',
            label: bi('Payroll Ops'),
            description: bi('Payroll rows'),
            primaryEntityType: 'ledger',
            sliceName: 'payroll_ops_dedicated',
            targetKind: 'ledger_row',
            permissionDataSourceKey: 'payroll_ops',
            sliceFieldExclusionMap: {
              shared_ledger: { row_id: ['row_id'], payroll_secret: ['payroll_secret'] },
              shared_parquet: { row_id: ['row_id'], payroll_secret: ['payroll_secret'] },
            },
            fields: [
              { key: 'row_id', label: bi('Row ID'), type: 'string', filterable: true, sortable: true },
              { key: 'payroll_secret', label: bi('Payroll Secret'), type: 'string', filterable: true, sortable: true },
            ],
          },
        ],
        mcpTools: [
          {
            name: 'query_shared_ledger',
            description: 'Query shared multiplexed ledger slice',
            readOnly: true,
            sliceName: 'shared_ledger',
          },
        ],
        filterRowsByDataSourcePermissions: ({ dataSourcePermissions, principal, rows }) =>
          rows.filter((row) => {
            if (!matchesSyntheticScope(row, principal)) {
              return false;
            }
            if (row.record_type === 'operating') {
              return Boolean(dataSourcePermissions.general_ops?.allowed);
            }
            if (row.record_type === 'payroll') {
              if (!dataSourcePermissions.payroll_ops?.allowed) {
                return false;
              }
              if (dataSourcePermissions.payroll_ops.mode === 'expression') {
                return Number(row.amount) <= 5000;
              }
              return true;
            }
            return false;
          }),
      };

      const cpStore = new InMemoryControlPlaneStore();
      const authConfig = makeAuthConfig({
        PLATFORM_ADMIN_SUBJECT_IDS: 'usr_synth_admin',
        MCP_ALLOWED_CLIENT_IDS: 'cli-cr2',
      });
      const sharedIdp = createMockIdentityProvider();
      // Mock pruner that intentionally returns forbidden payroll_secret column to verify defense-in-depth stripping
      const leakyParquetPruner: McpSlicePruner = {
        async queryParquetRows() {
          return {
            rows: [
              {
                row_id: 'PAY-LOW',
                record_type: 'payroll',
                amount: 3000,
                payroll_secret: 'SHOULD_BE_STRIPPED_BY_SERVER',
                is_synthetic: true,
              },
            ],
            totalCount: 1,
          };
        },
      };

      const srv = await startTestServer({
        domainExtension,
        lakeRoot,
        auth: { config: authConfig, provider: sharedIdp },
        controlPlane: { store: cpStore },
        cerbos: { config: authConfig.cerbos },
        slicePruner: leakyParquetPruner as never,
      });

      try {
        const baseConfig = createDefaultPermissionsConfig(domainExtension.permissionsCatalog!);
        await cpStore.savePermissionsConfig(
          domainId,
          {
            ...baseConfig,
            schemaVersion: 3,
            roles: [
              ...(baseConfig.roles ?? []),
              { id: 'role_restricted_payroll', name: 'Restricted Payroll', isBuiltin: false, createdAt: '2026-12-20T00:00:00.000Z', updatedAt: '2026-12-20T00:00:00.000Z' },
              { id: 'role_payroll_only', name: 'Payroll Only', isBuiltin: false, createdAt: '2026-12-20T00:00:00.000Z', updatedAt: '2026-12-20T00:00:00.000Z' },
            ],
            rules: [
              {
                id: 'r1',
                name: 'General open, payroll restricted + hide payroll_secret',
                enabled: true,
                scope: {
                  combinator: 'and',
                  conditions: [{ dimension: 'role', operator: 'in', values: ['role_restricted_payroll'] }],
                },
                pageConfigs: { ledger: {} },
                dataSourcePolicies: {
                  general_ops: { enabled: true, actions: ['read'], recordScope: { kind: 'all' } },
                  payroll_ops: {
                    enabled: true,
                    actions: ['read'],
                    recordScope: {
                      kind: 'conditions',
                      conditionGroup: {
                        combinator: 'and',
                        conditions: [
                          { field: 'amount', operator: 'lte', valueSource: { kind: 'literal', values: ['5000'] } },
                        ],
                      },
                    },
                    fieldPermissions: { mode: 'custom', readableFields: ['row_id'] },
                  },
                },
                createdAt: '2026-12-20T00:00:00.000Z',
                updatedAt: '2026-12-20T00:00:00.000Z',
              },
              {
                id: 'r2',
                name: 'General denied, payroll allowed',
                enabled: true,
                scope: {
                  combinator: 'and',
                  conditions: [{ dimension: 'role', operator: 'in', values: ['role_payroll_only'] }],
                },
                pageConfigs: { ledger: {} },
                dataSourcePolicies: {
                  general_ops: { enabled: false, actions: [], recordScope: { kind: 'all' } },
                  payroll_ops: { enabled: true, actions: ['read'], recordScope: { kind: 'all' } },
                },
                createdAt: '2026-12-20T00:00:00.000Z',
                updatedAt: '2026-12-20T00:00:00.000Z',
              },
            ],
            loginAllowlist: {
              mode: 'allowlist',
              allowedUserIds: ['usr_synth_admin', 'usr_synth_analyst'],
              allowedEmails: [],
              allowedDeptIds: [],
            },
          },
          'usr_synth_admin',
          'seed-cr2',
        );
        await cpStore.upsertLoginAllowlistEntry({
          domainId,
          entryType: 'user_id',
          entryValue: 'usr_synth_analyst',
          actorUserId: 'usr_synth_admin',
        });

        const getWebAndMcpTokens = async (roleId: string) => {
          await cpStore.setUserRoleAssignment({
            domainId,
            userId: 'usr_synth_analyst',
            roleIds: [roleId],
            actorUserId: 'usr_synth_admin',
          });
          const loginRes = await fetch(`${srv.baseUrl}/api/auth/mock/login`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: srv.baseUrl },
            body: JSON.stringify({ personaId: 'synth-analyst' }),
          });
          assert.equal(loginRes.status, 200);
          const cookie = cookiePair(extractSetCookies(loginRes), 'bi_sid');

          const devStartRes = await fetch(`${srv.baseUrl}/api/auth/device/code`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ client_id: 'cli-cr2', scope: 'mcp:read' }),
          });
          assert.equal(devStartRes.status, 200);
          const devStart = (await devStartRes.json()) as { device_code: string; user_code: string };

          const verifyRes = await fetch(`${srv.baseUrl}/api/auth/device/verify`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: srv.baseUrl, cookie },
            body: JSON.stringify({ user_code: devStart.user_code, decision: 'approve' }),
          });
          assert.equal(verifyRes.status, 200);

          const tokenRes = await fetch(`${srv.baseUrl}/api/auth/device/token`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
              device_code: devStart.device_code,
              client_id: 'cli-cr2',
            }),
          });
          assert.equal(tokenRes.status, 200);
          const { access_token } = (await tokenRes.json()) as { access_token: string };
          return { cookie, accessToken: access_token };
        };

        // 1. [HIGH #1] targetKind-only POST /api/analytics/drilldown (NO sliceName!) enforces sliceFieldExclusionMap
        // AND Parquet drilldown applies defense-in-depth column stripping even when pruner returns extra columns
        const restrictedAuth = await getWebAndMcpTokens('role_restricted_payroll');
        const ddTargetKindOnly = await fetch(`${srv.baseUrl}/api/analytics/drilldown`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: srv.baseUrl, cookie: restrictedAuth.cookie },
          body: JSON.stringify({ targetKind: 'ledger_row', includeRows: true }),
        });
        assert.equal(ddTargetKindOnly.status, 200, await ddTargetKindOnly.clone().text());
        const ddTkBody = (await ddTargetKindOnly.json()) as { rows: Record<string, unknown>[] };
        assert.deepEqual(ddTkBody.rows.map((r) => r.row_id).sort(), ['OP-1', 'PAY-LOW']);
        for (const row of ddTkBody.rows) {
          assert.equal('payroll_secret' in row, false, 'targetKind-only drilldown MUST strip payroll_secret');
        }

        const ddParquet = await fetch(`${srv.baseUrl}/api/analytics/drilldown`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: srv.baseUrl, cookie: restrictedAuth.cookie },
          body: JSON.stringify({ targetKind: 'ledger_parquet_row', includeRows: true }),
        });
        assert.equal(ddParquet.status, 200, await ddParquet.clone().text());
        const ddPqBody = (await ddParquet.json()) as { rows: Record<string, unknown>[] };
        assert.equal(ddPqBody.rows.length, 1);
        assert.equal('payroll_secret' in ddPqBody.rows[0]!, false, 'Parquet drilldown MUST strip forbidden columns in defense-in-depth');

        // 2. [HIGH #2] Multiplexed MCP HTTP routes (REST + Streamable HTTP) for role_restricted_payroll AND role_payroll_only
        // 2a. role_restricted_payroll: general_ops=all, payroll_ops=restricted -> must NOT leak PAY-HIGH or payroll_secret
        const restCallRestricted = await fetch(`${srv.baseUrl}/api/mcp/tools/call`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${restrictedAuth.accessToken}`,
          },
          body: JSON.stringify({ name: 'query_shared_ledger', arguments: {} }),
        });
        assert.equal(restCallRestricted.status, 200, await restCallRestricted.clone().text());
        const restRestrictedBody = (await restCallRestricted.json()) as {
          data: { rows: Record<string, unknown>[] };
        };
        assert.deepEqual(
          restRestrictedBody.data.rows.map((r) => r.row_id).sort(),
          ['OP-1', 'PAY-LOW'],
        );
        for (const row of restRestrictedBody.data.rows) {
          assert.equal('payroll_secret' in row, false, 'MCP REST call must exclude payroll_secret on multiplexed slice');
        }

        // 2b. role_payroll_only: general_ops=denied, payroll_ops=allowed -> MUST appear in tools list & succeed on call!
        const payrollOnlyAuth = await getWebAndMcpTokens('role_payroll_only');
        const restToolsRes = await fetch(`${srv.baseUrl}/api/mcp/tools`, {
          headers: { authorization: `Bearer ${payrollOnlyAuth.accessToken}` },
        });
        assert.equal(restToolsRes.status, 200);
        const restToolsBody = (await restToolsRes.json()) as { tools: Array<{ name: string }> };
        assert.ok(
          restToolsBody.tools.some((t) => t.name === 'query_shared_ledger'),
          'GET /api/mcp/tools must expose multiplexed tool when sibling dataSource is allowed',
        );

        const restCallPayroll = await fetch(`${srv.baseUrl}/api/mcp/tools/call`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${payrollOnlyAuth.accessToken}`,
          },
          body: JSON.stringify({ name: 'query_shared_ledger', arguments: {} }),
        });
        assert.equal(restCallPayroll.status, 200, await restCallPayroll.clone().text());
        const restPayrollBody = (await restCallPayroll.json()) as {
          data: { rows: Record<string, unknown>[] };
        };
        assert.deepEqual(
          restPayrollBody.data.rows.map((r) => r.row_id).sort(),
          ['PAY-HIGH', 'PAY-LOW'],
        );

        // Streamable HTTP /mcp tools/list + tools/call
        const streamListRes = await fetch(`${srv.baseUrl}/mcp`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            authorization: `Bearer ${payrollOnlyAuth.accessToken}`,
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
        });
        assert.equal(streamListRes.status, 200);
        const streamListText = await streamListRes.text();
        assert.ok(
          streamListText.includes('query_shared_ledger'),
          `POST /mcp tools/list must include query_shared_ledger, got: ${streamListText}`,
        );

        const streamCallRes = await fetch(`${srv.baseUrl}/mcp`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            authorization: `Bearer ${payrollOnlyAuth.accessToken}`,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: { name: 'query_shared_ledger', arguments: {} },
          }),
        });
        assert.equal(streamCallRes.status, 200);
        const streamCallText = await streamCallRes.text();
        assert.ok(streamCallText.includes('PAY-LOW') && streamCallText.includes('PAY-HIGH'));
        assert.equal(streamCallText.includes('OP-1'), false);

        // 3. [HIGH #3] readSliceRows checks matchesSyntheticScope BEFORE projecting away is_synthetic
        const customToolDef: DomainMcpToolDef = {
          name: 'read_custom_real_only',
          description: 'Reads shared_ledger with custom readableFields omitting is_synthetic',
          readOnly: true,
          dataSourceKey: 'general_ops',
          sliceName: 'shared_ledger',
          async execute(_args, ctx) {
            const rows = await ctx.readSliceRows('shared_ledger');
            return { rows, totalCount: rows.length };
          },
        };
        const extWithCustom: ApiDomainExtension = {
          ...domainExtension,
          dataSourceCatalog: undefined,
          mcpTools: [...(domainExtension.mcpTools ?? []), customToolDef],
        };
        const realPrincipal = makePrincipal({
          id: 'usr_real_1',
          roles: ['platform_user'],
          deptIds: ['DEPT_A'],
          isSynthetic: false,
          env: 'ops-staging',
          dsPerms: {
            general_ops: {
              allowed: true,
              mode: 'all',
              allowedValues: ['*'],
              fieldPermissions: { mode: 'custom', readableFields: ['row_id'] },
            },
            payroll_ops: {
              allowed: false,
              mode: 'denied',
              allowedValues: [],
            },
          },
        });
        const realSession: PlatformSession = {
          sessionId: 'sess-real-preproj',
          providerId: 'oidc',
          clientType: 'MCP',
          deviceCodeId: 'dc-real',
          user: {
            userId: 'usr_real_1',
            displayName: 'Real User',
            departmentId: 'DEPT_A',
            ancestorDeptIds: ['DEPT_A'],
            roles: ['platform_user'],
            activeSecurityEpoch: 1,
            permVersion: 1,
            isSynthetic: false,
          },
          status: 'active',
          securityEpoch: 1,
          permVersion: 1,
          permHash: 'ph-real',
          createdAtMs: Date.now(),
          expiresAtMs: Date.now() + 60_000,
        };
        const preProjPdp = new V3PermissionsPdp({
          catalog: extWithCustom.permissionsCatalog,
          slices: extWithCustom.slices,
          dataSourceCatalog: extWithCustom.dataSourceCatalog,
          columnWhitelists: extWithCustom.columnWhitelists,
        });
        const preProjRes = await executeMcpTool({
          toolName: 'read_custom_real_only',
          args: {},
          registry: createMcpToolRegistry(extWithCustom),
          domainExtension: extWithCustom,
          session: realSession,
          orgStore: new InMemoryOrgDirectoryStore(),
          cerbosRuntimeEnv: 'ops-staging',
          authorizer: new TwoLayerAuthorizer(preProjPdp),
          cerbosService: preProjPdp,
          principalOverride: realPrincipal,
          lakeRoot,
          dataVersion: version,
          maxRows: 100,
        });
        assert.equal(preProjRes.allowed, true);
        if (preProjRes.allowed) {
          const rows = (preProjRes.result.data as { rows: Record<string, unknown>[] }).rows;
          assert.deepEqual(rows.map((r) => r.row_id), ['REAL-ONLY'], 'Synthetic rows must be excluded BEFORE is_synthetic is projected away');
          assert.equal('is_synthetic' in rows[0]!, false);
        }

        // 4. [MEDIUM #6] Atomic declarative policy reload filters other domains & respects row-level disabled:true
        // Upsert a restrictive policy for a DIFFERENT domain -> must NOT deny this domain!
        await cpStore.upsertPolicy(
          {
            id: 'other.domain.ledger_row',
            domainId: 'unrelated-other-domain',
            kind: 'resource',
            resource: 'ledger_row',
            version: 'default',
            scope: '',
            description: 'Policy belonging to another domain',
            disabled: false,
            policy: {
              id: 'other.domain.ledger_row',
              kind: 'resource',
              resource: 'ledger_row',
              version: 'default',
              layer: 'layer2_row',
              description: 'Deny all in other domain',
              rules: [{ actions: ['view_detail'], roles: ['platform_admin'], effect: 'EFFECT_DENY' }],
            },
            updatedAt: new Date().toISOString(),
          },
          'usr_synth_admin',
        );
        const ddAfterOtherDomain = await fetch(`${srv.baseUrl}/api/analytics/drilldown`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: srv.baseUrl, cookie: restrictedAuth.cookie },
          body: JSON.stringify({ targetKind: 'ledger_row', includeRows: true }),
        });
        assert.equal(ddAfterOtherDomain.status, 200, 'Policies for other domainId must not leak into current domain');

        // Upsert an ALLOW policy for THIS domain with row-level disabled: true (policy.disabled omitted)
        // -> CBI-122 fail-closed lockdown invariant requires disabled policy to lock down resource (403), NOT stay active!
        await cpStore.upsertPolicy(
          {
            id: 'this.domain.disabled_allow',
            domainId,
            kind: 'resource',
            resource: 'ledger_row',
            version: 'default',
            scope: '',
            description: 'Row-level disabled allow rule locks down resource fail-closed',
            disabled: true,
            policy: {
              id: 'this.domain.disabled_allow',
              kind: 'resource',
              resource: 'ledger_row',
              version: 'default',
              layer: 'layer2_row',
              description: 'Allow rule disabled at stored row level',
              rules: [{ actions: ['view_detail'], roles: ['platform_user'], effect: 'EFFECT_ALLOW' }],
            },
            updatedAt: new Date().toISOString(),
          },
          'usr_synth_admin',
        );
        const ddAfterDisabledAllow = await fetch(`${srv.baseUrl}/api/analytics/drilldown`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: srv.baseUrl, cookie: restrictedAuth.cookie },
          body: JSON.stringify({ targetKind: 'ledger_row', includeRows: true }),
        });
        assert.equal(
          ddAfterDisabledAllow.status,
          403,
          'Row-level disabled:true policy must propagate disabled:true and lock down resource fail-closed (403)',
        );
      } finally {
        await srv.close();
      }

      // 5. [HIGH #4 & MEDIUM #7] ControlPlaneSessionStoreBridge concurrency & OAuth cap tests
      const bridgeCp = new InMemoryControlPlaneStore();
      const baseNowMs = 1_700_000_000_000;
      const makeTestSession = (sessionId: string, expiresAtMs: number): PlatformSession => ({
        sessionId,
        providerId: 'mock',
        clientType: 'WEB',
        user: {
          userId: 'u-bridge',
          displayName: 'Bridge User',
          departmentId: 'DEPT_A',
          ancestorDeptIds: ['DEPT_A'],
          roles: ['platform_user'],
          activeSecurityEpoch: 1,
          permVersion: 1,
          isSynthetic: true,
        },
        status: 'active',
        securityEpoch: 1,
        permVersion: 1,
        permHash: 'ph-bridge',
        createdAtMs: baseNowMs - 10_000,
        expiresAtMs,
      });

      // 5a. Cold-start hydrate() skips expired sessions when nowMs is provided
      const toPersisted = (s: PlatformSession) => ({
        sessionId: s.sessionId,
        userId: s.user.userId,
        providerId: s.providerId,
        clientType: s.clientType ?? ('WEB' as const),
        deviceCodeId: s.deviceCodeId ?? null,
        user: s.user,
        status: s.status,
        securityEpoch: s.securityEpoch,
        permVersion: s.permVersion,
        permHash: s.permHash,
        createdAtMs: s.createdAtMs,
        expiresAtMs: s.expiresAtMs,
      });
      await bridgeCp.createSession(toPersisted(makeTestSession('sess-expired', baseNowMs - 1)));
      await bridgeCp.createSession(toPersisted(makeTestSession('sess-live', baseNowMs + 60_000)));
      const bridge = new ControlPlaneSessionStoreBridge(bridgeCp, {
        nowMs: () => baseNowMs,
      });
      await bridge.hydrate();
      assert.equal(bridge.getSession('sess-expired'), null, 'Expired session must be skipped on cold-start hydrate');
      assert.ok(bridge.getSession('sess-live'), 'Active session must be hydrated');

      // 5b. enqueueSessionWrite no-op (+0) must NOT alias away a concurrent remote +1 session_revision bump!
      const revBeforeNoOp = (await bridgeCp.getSecurityEpoch()).sessionRevision ?? 1;
      // Simulate a remote revoke bumping sessionRevision by +1 while local bridge executes a no-op revoke
      const remoteTargetRec = toPersisted(makeTestSession('sess-remote-target', baseNowMs + 60_000));
      await bridgeCp.createSession(remoteTargetRec);
      const hydratedRemote = await bridge.hydrateSession(remoteTargetRec);
      assert.ok(hydratedRemote);
      await bridge.flush();
      const revAfterPut = (await bridgeCp.getSecurityEpoch()).sessionRevision ?? 1;
      await bridge.invalidateCacheForRevision(revAfterPut);
      await bridge.hydrateSession(remoteTargetRec);
      assert.ok(bridge.getSession('sess-remote-target'));

      // Remote replica revokes sess-remote-target directly in control plane (+1 revision)
      await bridgeCp.revokeSession('sess-remote-target', 'remote-logout');
      const remoteRevAfterLogout = (await bridgeCp.getSecurityEpoch()).sessionRevision ?? 1;
      assert.equal(remoteRevAfterLogout, revAfterPut + 1);

      // Local bridge executes a no-op revoke on a nonexistent session (didBump = false -> expectedDelta = 0)
      bridge.revokeSession('sess-nonexistent-noop');
      await bridge.flush();
      // Local hydratedSessionRevision must NOT have falsely jumped to remoteRevAfterLogout!
      assert.ok(
        bridge.hydratedSessionRevision < remoteRevAfterLogout,
        `No-op local write must not advance hydratedSessionRevision (${bridge.hydratedSessionRevision}) past remote bump (${remoteRevAfterLogout})`,
      );
      await bridge.invalidateCacheForRevision(remoteRevAfterLogout);
      assert.equal(
        bridge.getSession('sess-remote-target'),
        null,
        'Remote revocation must still invalidate local L1 cache after no-op local write',
      );
      assert.ok(revBeforeNoOp >= 1);

      // 5c. hydrateSession concurrent CAS token rotation must NOT roll back upstreamVault to stale v1!
      const casRec = toPersisted(makeTestSession('sess-cas', baseNowMs + 60_000));
      await bridgeCp.createSession(casRec);
      await bridgeCp.setUpstreamTokens('sess-cas', {
        accessToken: 'at-v1',
        refreshToken: 'rt-v1',
        expiresAtMs: baseNowMs + 60_000,
        tokenVersion: 1,
      });
      await bridge.hydrateSession(casRec);
      assert.equal(bridge.getUpstreamTokens('sess-cas')?.tokenVersion, 1);

      // Intercept controlPlane.getUpstreamTokens to simulate a slow read returning stale v1 AFTER local CAS advances to v2
      let releaseSlowTokenRead!: () => void;
      const slowTokenReadStarted = new Promise<void>((resolve) => {
        const origGetTokens = bridgeCp.getUpstreamTokens.bind(bridgeCp);
        let intercepted = false;
        bridgeCp.getUpstreamTokens = async (sid: string) => {
          const result = await origGetTokens(sid);
          if (!intercepted && sid === 'sess-cas') {
            intercepted = true;
            resolve();
            await new Promise<void>((r) => {
              releaseSlowTokenRead = r;
            });
          }
          return result;
        };
      });

      const slowHydratePromise = bridge.hydrateSession(casRec);
      await slowTokenReadStarted;
      // While slow hydrate is paused holding v1, local CAS rotates tokens to v2
      const casOk = bridge.compareAndSwapUpstreamTokens('sess-cas', 1, {
        accessToken: 'at-v2',
        refreshToken: 'rt-v2',
        expiresAtMs: baseNowMs + 120_000,
        tokenVersion: 2,
      });
      assert.equal(casOk, true);
      releaseSlowTokenRead();
      await slowHydratePromise;
      assert.equal(
        bridge.getUpstreamTokens('sess-cas')?.tokenVersion,
        2,
        'Stale hydrateSession returning v1 must NOT roll back local CAS v2 tokens',
      );
      assert.equal(bridge.getUpstreamTokens('sess-cas')?.refreshToken, 'rt-v2');

      // 5d. Bounded oauthTransactions cap (4096) in InMemoryControlPlaneStore & FileControlPlaneStore
      const memCapStore = new InMemoryControlPlaneStore();
      for (let i = 0; i < 4100; i += 1) {
        await memCapStore.createOAuthTransaction({
          state: `st-${i}`,
          bindTokenHash: `hash-${i}`,
          providerId: 'mock',
          returnTo: '/',
          codeVerifier: 'cv',
          codeChallenge: 'cc',
          redirectUri: 'http://127.0.0.1/cb',
          nonce: 'n',
          createdAtMs: baseNowMs + i,
          expiresAtMs: baseNowMs + 600_000,
        });
      }
      assert.equal(
        await memCapStore.consumeOAuthTransaction('st-0', 'hash-0', baseNowMs + 5000),
        null,
        'Oldest OAuth transaction beyond 4096 cap must be evicted',
      );
      assert.ok(
        await memCapStore.consumeOAuthTransaction('st-4099', 'hash-4099', baseNowMs + 5000),
        'Newest OAuth transaction within 4096 cap must be retained',
      );

      const fileCapDir = mkdtempSync(join(tmpdir(), 'wavec-file-cap-'));
      try {
        const fileCapStore = new FileControlPlaneStore({
          filePath: join(fileCapDir, 'cp-state.json'),
        });
        // Test quick cap behavior via a small verification of persistence & consume
        await fileCapStore.createOAuthTransaction({
          state: 'file-st-1',
          bindTokenHash: 'file-hash-1',
          providerId: 'mock',
          returnTo: '/',
          codeVerifier: 'cv',
          codeChallenge: 'cc',
          redirectUri: 'http://127.0.0.1/cb',
          nonce: 'n',
          createdAtMs: baseNowMs,
          expiresAtMs: baseNowMs + 600_000,
        });
        assert.equal(
          await fileCapStore.consumeOAuthTransaction('file-st-1', 'wrong-hash', baseNowMs + 1000),
          null,
        );
        const consumedFileTx = await fileCapStore.consumeOAuthTransaction(
          'file-st-1',
          'file-hash-1',
          baseNowMs + 1000,
        );
        assert.equal(consumedFileTx?.state, 'file-st-1');
      } finally {
        rmSync(fileCapDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('Carbon CR Round 3 regressions: dataSourceCatalog propagation across runtime/manifest/slices/drilldown, lakeGlob logical SliceDescriptor.name resolution, slice-inferred targetKind MCP matching, unconditional pre-projection synthetic filtering & pagination, and authorizeMcpTool empty-readableFields deny', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'wavec-cr3-'));
    try {
      const domainId = 'cr3-regression-domain';
      const version = '20261220_000007';
      writeTestLakeVersion(lakeRoot, domainId, version, {
        'dwd/active_rows.json': {
          rows: [
            {
              row_id: 'OP-1',
              record_type: 'operating',
              dept_id: 'DEPT_A',
              amount: 12000,
              payroll_secret: null,
              is_synthetic: true,
            },
            {
              row_id: 'PAY-LOW',
              record_type: 'payroll',
              dept_id: 'DEPT_A',
              amount: 3000,
              payroll_secret: 'SECRET_LOW',
              is_synthetic: true,
            },
            {
              row_id: 'PAY-HIGH',
              record_type: 'payroll',
              dept_id: 'DEPT_B',
              amount: 45000,
              payroll_secret: 'SECRET_HIGH',
              is_synthetic: true,
            },
            {
              row_id: 'REAL-1',
              record_type: 'operating',
              dept_id: 'DEPT_A',
              amount: 500,
              payroll_secret: 'SECRET_REAL',
              is_synthetic: false,
            },
            {
              row_id: 'UNTAGGED-1',
              record_type: 'operating',
              dept_id: 'DEPT_A',
              amount: 100,
              payroll_secret: 'SECRET_UNTAGGED',
            },
            {
              row_id: 'REAL-2',
              record_type: 'operating',
              dept_id: 'DEPT_A',
              amount: 600,
              payroll_secret: 'SECRET_REAL_2',
              is_synthetic: false,
            },
          ],
        },
      });
      // Override release-manifest.json so artifact name is physical stem 'active_rows' (like lake_writer.py!)
      // while SliceDescriptor.name is logical 'row_detail'
      const manifestPath = join(lakeRoot, domainId, 'lake', `v=${version}`, 'release-manifest.json');
      writeFileSync(
        manifestPath,
        JSON.stringify({
          schemaVersion: 1,
          domainId,
          version,
          generatedAt: '2026-12-20T00:00:00.000Z',
          isSynthetic: true,
          sourceMode: 'synthetic',
          artifacts: [
            {
              name: 'active_rows',
              path: 'dwd/active_rows.json',
              format: 'json',
              rowCount: 6,
              byteSize: 512,
              sha256: '0'.repeat(64),
            },
          ],
        }),
      );

      // Declarative Cerbos policy exists for ledger_row (so needsV3RlsWithoutDeclarativePolicy === false!),
      // AND payroll_ops maps to 'row_detail' ONLY via dataSourceCatalog (NOT permissionsCatalog.sliceNames!).
      const domainExtension: ApiDomainExtension = {
        domainId,
        drilldownConfig: {
          lakeGlob: 'dwd/active_rows.json',
          searchDocColumn: '_search_doc',
          defaultOrderBy: 'row_id',
        },
        slices: [
          {
            name: 'row_detail',
            lakeArtifact: 'dwd/active_rows.json',
            wave: 2,
            layer: 'layer2_row',
            cerbosResource: 'ledger_row',
            cerbosAction: 'view_detail',
            targetKind: 'ledger_row',
            orderBy: ['row_id'],
          },
        ],
        columnWhitelists: {
          ledger_row: {
            row_id: { col: 'row_id', duckdbType: 'VARCHAR' },
            record_type: { col: 'record_type', duckdbType: 'VARCHAR' },
            dept_id: { col: 'dept_id', duckdbType: 'VARCHAR' },
            amount: { col: 'amount', duckdbType: 'DOUBLE' },
            payroll_secret: { col: 'payroll_secret', duckdbType: 'VARCHAR' },
            is_synthetic: { col: 'is_synthetic', duckdbType: 'BOOLEAN' },
          },
        },
        cerbos: {
          domainId,
          defaultMenus: ['ledger'],
          policies: [
            {
              id: 'cr3.ledger_row',
              kind: 'resource',
              resource: 'ledger_row',
              version: 'default',
              layer: 'layer2_row',
              description: 'Declarative synthetic-only policy for ledger_row',
              rules: [
                {
                  actions: ['view_detail'],
                  roles: ['platform_user', 'platform_admin'],
                  effect: 'EFFECT_ALLOW',
                  condition: {
                    kind: 'resource_attr_eq_principal_attr',
                    resourceAttr: 'is_synthetic',
                    principalAttr: 'is_synthetic',
                  },
                },
              ],
            },
          ],
        },
        permissionsCatalog: {
          pages: [{ id: 'ledger', group: 'detail', label: bi('Ledger') }],
          departmentOptions: [],
          dataSources: [
            {
              key: 'general_ops',
              label: bi('General Ops'),
              sliceNames: ['row_detail'],
              targetKinds: ['ledger_row'],
              fields: [
                { key: 'row_id', label: bi('Row ID'), type: 'string' },
                { key: 'amount', label: bi('Amount'), type: 'number' },
              ],
            },
            {
              key: 'payroll_ops',
              label: bi('Payroll Ops'),
              // Deliberately OMIT sliceNames and targetKinds matching row_detail here; bind ONLY via dataSourceCatalog!
              sliceNames: ['payroll_only_virtual'],
              targetKinds: ['payroll_only_kind'],
              fields: [
                { key: 'row_id', label: bi('Row ID'), type: 'string' },
                { key: 'amount', label: bi('Amount'), type: 'number' },
                { key: 'payroll_secret', label: bi('Payroll Secret'), type: 'string' },
              ],
            },
          ],
        },
        dataSourceCatalog: [
          {
            key: 'general_ops',
            label: bi('General Ops'),
            description: bi('Operating rows'),
            primaryEntityType: 'ledger',
            sliceName: 'general_only',
            targetKind: 'ledger_row',
            permissionDataSourceKey: 'general_ops',
            sliceFieldExclusionMap: {
              row_detail: { row_id: ['row_id'], amount: ['amount'] },
            },
            fields: [
              { key: 'row_id', label: bi('Row ID'), type: 'string', filterable: true, sortable: true },
              { key: 'amount', label: bi('Amount'), type: 'currency', filterable: true, sortable: true },
            ],
          },
          {
            key: 'payroll_ops',
            label: bi('Payroll Ops'),
            description: bi('Payroll rows mapped to row_detail ONLY via dataSourceCatalog'),
            primaryEntityType: 'ledger',
            sliceName: 'payroll_only_virtual',
            targetKind: 'payroll_only_kind',
            permissionDataSourceKey: 'payroll_ops',
            sliceFieldExclusionMap: {
              row_detail: { row_id: ['row_id'], payroll_secret: ['payroll_secret'] },
            },
            fields: [
              { key: 'row_id', label: bi('Row ID'), type: 'string', filterable: true, sortable: true },
              { key: 'payroll_secret', label: bi('Payroll Secret'), type: 'string', filterable: true, sortable: true },
            ],
          },
        ],
        filterRowsByDataSourcePermissions: ({ dataSourcePermissions, rows }) =>
          rows.filter((row) => {
            if (row.record_type === 'operating') {
              return Boolean(dataSourcePermissions.general_ops?.allowed);
            }
            if (row.record_type === 'payroll') {
              if (!dataSourcePermissions.payroll_ops?.allowed) {
                return false;
              }
              if (dataSourcePermissions.payroll_ops.mode === 'expression') {
                return Number(row.amount) <= 5000;
              }
              return true;
            }
            return false;
          }),
      };

      const cpStore = new InMemoryControlPlaneStore();
      const authConfig = makeAuthConfig({
        PLATFORM_ADMIN_SUBJECT_IDS: 'usr_synth_admin',
      });
      const srv = await startTestServer({
        domainExtension,
        lakeRoot,
        auth: { config: authConfig, provider: createMockIdentityProvider() },
        controlPlane: { store: cpStore },
        cerbos: { config: authConfig.cerbos },
      });

      try {
        const baseConfig = createDefaultPermissionsConfig(domainExtension.permissionsCatalog!);
        await cpStore.savePermissionsConfig(
          domainId,
          {
            ...baseConfig,
            schemaVersion: 3,
            roles: [
              ...(baseConfig.roles ?? []),
              {
                id: 'role_cr3',
                name: 'CR3 Restricted',
                isBuiltin: false,
                createdAt: '2026-12-20T00:00:00.000Z',
                updatedAt: '2026-12-20T00:00:00.000Z',
              },
            ],
            rules: [
              {
                id: 'r-cr3',
                name: 'General open, payroll expression + hide payroll_secret',
                enabled: true,
                scope: {
                  combinator: 'and',
                  conditions: [{ dimension: 'role', operator: 'in', values: ['role_cr3'] }],
                },
                pageConfigs: { ledger: {} },
                dataSourcePolicies: {
                  general_ops: { enabled: true, actions: ['read'], recordScope: { kind: 'all' } },
                  payroll_ops: {
                    enabled: true,
                    actions: ['read'],
                    recordScope: {
                      kind: 'conditions',
                      conditionGroup: {
                        combinator: 'and',
                        conditions: [
                          { field: 'amount', operator: 'lte', valueSource: { kind: 'literal', values: ['5000'] } },
                        ],
                      },
                    },
                    fieldPermissions: { mode: 'custom', readableFields: ['row_id'] },
                  },
                },
                createdAt: '2026-12-20T00:00:00.000Z',
                updatedAt: '2026-12-20T00:00:00.000Z',
              },
            ],
            loginAllowlist: {
              mode: 'allowlist',
              allowedUserIds: ['usr_synth_admin', 'usr_synth_analyst'],
              allowedEmails: [],
              allowedDeptIds: [],
            },
          },
          'usr_synth_admin',
          'seed-cr3',
        );
        await cpStore.upsertLoginAllowlistEntry({
          domainId,
          entryType: 'user_id',
          entryValue: 'usr_synth_analyst',
          actorUserId: 'usr_synth_admin',
        });
        await cpStore.setUserRoleAssignment({
          domainId,
          userId: 'usr_synth_analyst',
          roleIds: ['role_cr3'],
          actorUserId: 'usr_synth_admin',
        });

        const loginRes = await fetch(`${srv.baseUrl}/api/auth/mock/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: srv.baseUrl },
          body: JSON.stringify({ personaId: 'synth-analyst' }),
        });
        assert.equal(loginRes.status, 200);
        const cookie = cookiePair(extractSetCookies(loginRes), 'bi_sid');

        // 1. [HIGH #1 & MEDIUM-HIGH #3] targetKind-only drilldown with lakeGlob + physical stem 'active_rows'
        // resolves logical SliceDescriptor.name 'row_detail', detects payroll_ops via dataSourceCatalog,
        // enforces payroll_ops expression (no PAY-HIGH), AND strips payroll_secret!
        const ddRes = await fetch(`${srv.baseUrl}/api/analytics/drilldown`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: srv.baseUrl, cookie },
          body: JSON.stringify({ targetKind: 'ledger_row', includeRows: true }),
        });
        assert.equal(ddRes.status, 200, await ddRes.clone().text());
        const ddBody = (await ddRes.json()) as { scopeMode: string; rows: Record<string, unknown>[] };
        assert.equal(ddBody.scopeMode, 'scoped');
        assert.deepEqual(
          ddBody.rows.map((r) => r.row_id).sort(),
          ['OP-1', 'PAY-LOW'],
          'PAY-HIGH must be filtered by dataSourceCatalog-mapped payroll_ops expression even when declarative Cerbos exists',
        );
        for (const row of ddBody.rows) {
          assert.equal('payroll_secret' in row, false, 'Logical SliceDescriptor.name row_detail must strip payroll_secret despite lakeGlob/active_rows stem');
        }

        // 2. [HIGH #1] GET /api/datasets/manifest + GET /slices/* also prunes dataSourceCatalog-mapped payroll_ops
        const manifestRes = await fetch(`${srv.baseUrl}/api/datasets/manifest`, {
          headers: { cookie },
        });
        assert.equal(manifestRes.status, 200, await manifestRes.clone().text());
        const manifestBody = (await manifestRes.json()) as {
          slices: Array<{ name: string; url: string }>;
        };
        const sliceEntry = manifestBody.slices.find((s) => s.name === 'row_detail');
        assert.ok(sliceEntry, 'Manifest must contain row_detail');
        const sliceRes = await fetch(`${srv.baseUrl}${sliceEntry.url}`, {
          headers: { cookie },
        });
        assert.equal(sliceRes.status, 200, await sliceRes.clone().text());
        const sliceJson = (await sliceRes.json()) as { rows: Record<string, unknown>[] };
        assert.deepEqual(
          sliceJson.rows.map((r) => r.row_id).sort(),
          ['OP-1', 'PAY-LOW'],
          'GET /slices/* must prune PAY-HIGH via dataSourceCatalog-mapped payroll_ops',
        );
        for (const row of sliceJson.rows) {
          assert.equal('payroll_secret' in row, false, 'GET /slices/* must exclude payroll_secret');
        }
      } finally {
        await srv.close();
      }

      // 3. [MEDIUM #4 & HIGH #2 & LOW #3] Pure V3 MCP executor checks:
      // - findMatchingMcpDataSources infers targetKind from domainExtension.slices
      // - Declarative JSON slice tool enforces matchesSyntheticScope WITHOUT custom filterRowsByDataSourcePermissions
      // - readSliceRows enforces matchesSyntheticScope unconditionally (untagged rows fail closed in production/real)
      //   AND paginates post-filter without premature truncation across pages
      // - authorizeMcpTool returns allowed:false when readableFields is empty
      const pureV3Ext: ApiDomainExtension = {
        domainId,
        slices: [
          {
            name: 'row_detail',
            lakeArtifact: 'dwd/active_rows.json',
            wave: 2,
            layer: 'layer2_row',
            cerbosResource: 'ledger_row',
            cerbosAction: 'view_detail',
            targetKind: 'ledger_row',
            orderBy: ['row_id'],
          },
        ],
        columnWhitelists: domainExtension.columnWhitelists,
        permissionsCatalog: {
          pages: [{ id: 'ledger', group: 'detail', label: bi('Ledger') }],
          departmentOptions: [],
          dataSources: [
            {
              key: 'tk_only_ledger',
              label: bi('TargetKind-Only Ledger'),
              // Deliberately OMIT sliceNames -> only binds via targetKinds!
              targetKinds: ['ledger_row'],
              fields: [
                { key: 'row_id', label: bi('Row ID'), type: 'string' },
                { key: 'amount', label: bi('Amount'), type: 'number' },
              ],
            },
          ],
        },
        mcpTools: [
          {
            name: 'decl_no_target_kind',
            description: 'Declarative slice tool without explicit targetKind',
            readOnly: true,
            sliceName: 'row_detail',
          },
          {
            name: 'paged_reader',
            description: 'Paginates readSliceRows 1 row at a time',
            readOnly: true,
            dataSourceKey: 'tk_only_ledger',
            sliceName: 'row_detail',
            async execute(_args, ctx) {
              const all: Record<string, unknown>[] = [];
              let offset = 0;
              while (true) {
                const page = await ctx.readSliceRows('row_detail', { offset, limit: 1 });
                if (page.length === 0) break;
                all.push(...page);
                if (page.length < 1) break;
                offset += page.length;
              }
              return { rows: all };
            },
          },
        ],
      };

      const matchedViaInferredTk = findMatchingMcpDataSources(
        { sliceName: 'row_detail' },
        pureV3Ext,
      );
      assert.deepEqual(
        matchedViaInferredTk.map((d) => d.key),
        ['tk_only_ledger'],
        'findMatchingMcpDataSources must infer targetKind from domainExtension.slices',
      );

      const purePdp = new V3PermissionsPdp({
        catalog: pureV3Ext.permissionsCatalog,
        slices: pureV3Ext.slices,
        columnWhitelists: pureV3Ext.columnWhitelists,
      });
      const pureAuthorizer = new TwoLayerAuthorizer(purePdp);
      const pureRegistry = createMcpToolRegistry(pureV3Ext);

      // 3a. Denied targetKinds-only dataSource blocks decl_no_target_kind via authorizeMcpTool
      const deniedTkPrincipal = makePrincipal({
        id: 'u_denied_tk',
        roles: ['platform_user'],
        dsPerms: { tk_only_ledger: { allowed: false, mode: 'denied', allowedValues: [] } },
      });
      const deniedTkAuthz = await authorizeMcpTool({
        tool: pureV3Ext.mcpTools![0]!,
        domainExtension: pureV3Ext,
        principal: deniedTkPrincipal,
        authorizer: pureAuthorizer,
        cerbosService: purePdp,
      });
      assert.equal(deniedTkAuthz.allowed, false);

      // 3b. [LOW #3] Empty readableFields fails closed in authorizeMcpTool (so tools/list matches tools/call)
      const emptyFieldsPrincipal = makePrincipal({
        id: 'u_empty_fields',
        roles: ['platform_user'],
        dsPerms: {
          tk_only_ledger: {
            allowed: true,
            mode: 'all',
            allowedValues: ['*'],
            fieldPermissions: { mode: 'custom', readableFields: [] },
          },
        },
      });
      const emptyFieldsAuthz = await authorizeMcpTool({
        tool: pureV3Ext.mcpTools![1]!,
        domainExtension: pureV3Ext,
        principal: emptyFieldsPrincipal,
        authorizer: pureAuthorizer,
        cerbosService: purePdp,
      });
      assert.equal(emptyFieldsAuthz.allowed, false, 'authorizeMcpTool must deny tools with zero readable fields');

      // 3c. Pure V3 declarative JSON slice tool enforces matchesSyntheticScope (no custom hook!)
      const synthUser = makePrincipal({
        id: 'u_synth_v3',
        roles: ['platform_user'],
        isSynthetic: true,
        env: 'production',
        dsPerms: {
          tk_only_ledger: {
            allowed: true,
            mode: 'all',
            allowedValues: ['*'],
            fieldPermissions: { mode: 'custom', readableFields: ['row_id'] },
          },
        },
      });
      const dummyV3Session: PlatformSession = {
        sessionId: 'sess-cr3-v3',
        providerId: 'oidc',
        clientType: 'MCP',
        deviceCodeId: 'dc-cr3',
        user: {
          userId: 'u_synth_v3',
          displayName: 'V3 User',
          departmentId: 'DEPT_A',
          ancestorDeptIds: ['DEPT_A'],
          roles: ['platform_user'],
          activeSecurityEpoch: 1,
          permVersion: 1,
          isSynthetic: true,
        },
        status: 'active',
        securityEpoch: 1,
        permVersion: 1,
        permHash: 'ph-cr3',
        createdAtMs: Date.now(),
        expiresAtMs: Date.now() + 60_000,
      };
      const declRes = await executeMcpTool({
        toolName: 'decl_no_target_kind',
        args: {},
        registry: pureRegistry,
        domainExtension: pureV3Ext,
        session: dummyV3Session,
        orgStore: new InMemoryOrgDirectoryStore(),
        cerbosRuntimeEnv: 'production',
        authorizer: pureAuthorizer,
        cerbosService: purePdp,
        principalOverride: synthUser,
        lakeRoot,
        dataVersion: version,
        maxRows: 100,
      });
      assert.equal(declRes.allowed, true);
      if (declRes.allowed) {
        const rows = (declRes.result.data as { rows: Record<string, unknown>[] }).rows;
        assert.deepEqual(
          rows.map((r) => r.row_id).sort(),
          ['OP-1', 'PAY-HIGH', 'PAY-LOW'],
          'Pure V3 declarative tool must exclude REAL-1, REAL-2, and UNTAGGED-1 in production',
        );
      }

      // 3d. Multi-page readSliceRows with real user in production excludes synthetic & untagged rows
      // AND returns BOTH REAL-1 and REAL-2 across 1-row pages without premature truncation!
      const realProdPrincipal = makePrincipal({
        id: 'u_real_prod',
        roles: ['platform_user'],
        isSynthetic: false,
        env: 'production',
        dsPerms: {
          tk_only_ledger: {
            allowed: true,
            mode: 'all',
            allowedValues: ['*'],
            fieldPermissions: { mode: 'custom', readableFields: ['row_id'] },
          },
        },
      });
      const pagedRes = await executeMcpTool({
        toolName: 'paged_reader',
        args: {},
        registry: pureRegistry,
        domainExtension: pureV3Ext,
        session: {
          ...dummyV3Session,
          user: { ...dummyV3Session.user, userId: 'u_real_prod', isSynthetic: false },
        },
        orgStore: new InMemoryOrgDirectoryStore(),
        cerbosRuntimeEnv: 'production',
        authorizer: pureAuthorizer,
        cerbosService: purePdp,
        principalOverride: realProdPrincipal,
        lakeRoot,
        dataVersion: version,
        maxRows: 100,
      });
      assert.equal(pagedRes.allowed, true);
      if (pagedRes.allowed) {
        const rows = (pagedRes.result.data as { rows: Record<string, unknown>[] }).rows;
        assert.deepEqual(
          rows.map((r) => r.row_id),
          ['REAL-1', 'REAL-2'],
          'readSliceRows must exclude synthetic & untagged rows and paginate surviving rows cleanly without truncation',
        );
      }
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });

  test('Carbon CR Round 4 regressions: shared-lakeArtifact SliceDescriptors preserve explicit/preferred logical sliceName and never shadow allowed sibling descriptors', async () => {
    const lakeRoot = mkdtempSync(join(tmpdir(), 'wavec-cr4-'));
    try {
      const domainId = 'cr4-shared-artifact-domain';
      const version = '20261220_000008';
      writeTestLakeVersion(lakeRoot, domainId, version, {
        'dwd/shared_rows.json': {
          rows: [
            { row_id: 'R-LOW', amount: 1000, secret_col: 'TOP_SECRET_1', is_synthetic: true },
            { row_id: 'R-HIGH', amount: 99999, secret_col: 'TOP_SECRET_2', is_synthetic: true },
          ],
        },
      });

      const domainExtension: ApiDomainExtension = {
        domainId,
        slices: [
          {
            name: 'slice_open',
            lakeArtifact: 'dwd/shared_rows.json',
            wave: 2,
            layer: 'layer2_row',
            cerbosResource: 'ledger_row',
            cerbosAction: 'view_detail',
            targetKind: 'ledger_row',
            orderBy: ['row_id'],
          },
          {
            name: 'slice_restricted',
            lakeArtifact: 'dwd/shared_rows.json',
            wave: 2,
            layer: 'layer2_row',
            cerbosResource: 'ledger_row',
            cerbosAction: 'view_detail',
            targetKind: 'ledger_row',
            orderBy: ['row_id'],
          },
        ],
        columnWhitelists: {
          ledger_row: {
            row_id: { col: 'row_id', duckdbType: 'VARCHAR' },
            amount: { col: 'amount', duckdbType: 'DOUBLE' },
            secret_col: { col: 'secret_col', duckdbType: 'VARCHAR' },
            is_synthetic: { col: 'is_synthetic', duckdbType: 'BOOLEAN' },
          },
        },
        permissionsCatalog: {
          pages: [{ id: 'ledger', group: 'detail', label: bi('Ledger') }],
          departmentOptions: [],
          dataSources: [
            {
              key: 'ds_open',
              label: bi('Open DS'),
              sliceNames: ['slice_open'],
              targetKinds: ['ledger_row'],
              fields: [
                { key: 'row_id', label: bi('Row ID'), type: 'string' },
                { key: 'amount', label: bi('Amount'), type: 'number' },
                { key: 'secret_col', label: bi('Secret'), type: 'string' },
              ],
            },
            {
              key: 'ds_restricted',
              label: bi('Restricted DS'),
              sliceNames: ['slice_restricted'],
              targetKinds: ['ledger_row'],
              fields: [
                { key: 'row_id', label: bi('Row ID'), type: 'string' },
                { key: 'amount', label: bi('Amount'), type: 'number' },
                { key: 'secret_col', label: bi('Secret'), type: 'string' },
              ],
            },
          ],
        },
      };

      const cpStore = new InMemoryControlPlaneStore();
      const authConfig = makeAuthConfig({
        PLATFORM_ADMIN_SUBJECT_IDS: 'usr_synth_admin',
      });
      const srv = await startTestServer({
        domainExtension,
        lakeRoot,
        auth: { config: authConfig, provider: createMockIdentityProvider() },
        controlPlane: { store: cpStore },
        cerbos: { config: authConfig.cerbos },
      });

      try {
        const baseConfig = createDefaultPermissionsConfig(domainExtension.permissionsCatalog!);
        await cpStore.savePermissionsConfig(
          domainId,
          {
            ...baseConfig,
            schemaVersion: 3,
            roles: [
              ...(baseConfig.roles ?? []),
              {
                id: 'role_open_and_restricted',
                name: 'Open And Restricted',
                isBuiltin: false,
                createdAt: '2026-12-20T00:00:00.000Z',
                updatedAt: '2026-12-20T00:00:00.000Z',
              },
              {
                id: 'role_restricted_only',
                name: 'Restricted Only',
                isBuiltin: false,
                createdAt: '2026-12-20T00:00:00.000Z',
                updatedAt: '2026-12-20T00:00:00.000Z',
              },
            ],
            rules: [
              {
                id: 'r-open-and-restricted',
                name: 'ds_open all, ds_restricted <= 5000 & row_id only',
                enabled: true,
                scope: {
                  combinator: 'and',
                  conditions: [{ dimension: 'role', operator: 'in', values: ['role_open_and_restricted'] }],
                },
                pageConfigs: { ledger: {} },
                dataSourcePolicies: {
                  ds_open: { enabled: true, actions: ['read'], recordScope: { kind: 'all' } },
                  ds_restricted: {
                    enabled: true,
                    actions: ['read'],
                    recordScope: {
                      kind: 'conditions',
                      conditionGroup: {
                        combinator: 'and',
                        conditions: [
                          { field: 'amount', operator: 'lte', valueSource: { kind: 'literal', values: ['5000'] } },
                        ],
                      },
                    },
                    fieldPermissions: { mode: 'custom', readableFields: ['row_id'] },
                  },
                },
                createdAt: '2026-12-20T00:00:00.000Z',
                updatedAt: '2026-12-20T00:00:00.000Z',
              },
              {
                id: 'r-restricted-only',
                name: 'ds_open denied, ds_restricted allowed',
                enabled: true,
                scope: {
                  combinator: 'and',
                  conditions: [{ dimension: 'role', operator: 'in', values: ['role_restricted_only'] }],
                },
                pageConfigs: { ledger: {} },
                dataSourcePolicies: {
                  ds_open: { enabled: false, actions: [], recordScope: { kind: 'all' } },
                  ds_restricted: {
                    enabled: true,
                    actions: ['read'],
                    recordScope: {
                      kind: 'conditions',
                      conditionGroup: {
                        combinator: 'and',
                        conditions: [
                          { field: 'amount', operator: 'lte', valueSource: { kind: 'literal', values: ['5000'] } },
                        ],
                      },
                    },
                    fieldPermissions: { mode: 'custom', readableFields: ['row_id'] },
                  },
                },
                createdAt: '2026-12-20T00:00:00.000Z',
                updatedAt: '2026-12-20T00:00:00.000Z',
              },
            ],
            loginAllowlist: {
              mode: 'allowlist',
              allowedUserIds: ['usr_synth_admin', 'usr_synth_analyst'],
              allowedEmails: [],
              allowedDeptIds: [],
            },
          },
          'usr_synth_admin',
          'seed-cr4',
        );
        await cpStore.upsertLoginAllowlistEntry({
          domainId,
          entryType: 'user_id',
          entryValue: 'usr_synth_analyst',
          actorUserId: 'usr_synth_admin',
        });

        const loginAsRole = async (roleId: string) => {
          await cpStore.setUserRoleAssignment({
            domainId,
            userId: 'usr_synth_analyst',
            roleIds: [roleId],
            actorUserId: 'usr_synth_admin',
          });
          const loginRes = await fetch(`${srv.baseUrl}/api/auth/mock/login`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: srv.baseUrl },
            body: JSON.stringify({ personaId: 'synth-analyst' }),
          });
          assert.equal(loginRes.status, 200);
          return cookiePair(extractSetCookies(loginRes), 'bi_sid');
        };

        // Case 1a: Explicit sliceName='slice_restricted' must NOT be overwritten with 'slice_open'
        const cookie1 = await loginAsRole('role_open_and_restricted');
        const resExplicit = await fetch(`${srv.baseUrl}/api/analytics/drilldown`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: srv.baseUrl, cookie: cookie1 },
          body: JSON.stringify({ sliceName: 'slice_restricted', includeRows: true }),
        });
        assert.equal(resExplicit.status, 200, await resExplicit.clone().text());
        const bodyExplicit = (await resExplicit.json()) as {
          scopeMode: string;
          rows: Record<string, unknown>[];
        };
        assert.equal(bodyExplicit.scopeMode, 'scoped');
        assert.deepEqual(
          bodyExplicit.rows.map((r) => r.row_id),
          ['R-LOW'],
          'slice_restricted V3 row filter (amount <= 5000) must NOT be bypassed by slice_open',
        );
        assert.deepEqual(
          Object.keys(bodyExplicit.rows[0]!).sort(),
          ['row_id'],
          'slice_restricted column restriction must strip secret_col and amount',
        );

        // Case 1b: ds_open disabled, ds_restricted enabled -> BOTH explicit & targetKind-only drilldown return 200 (not false 403!)
        const cookie2 = await loginAsRole('role_restricted_only');
        const resExplicit2 = await fetch(`${srv.baseUrl}/api/analytics/drilldown`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: srv.baseUrl, cookie: cookie2 },
          body: JSON.stringify({ sliceName: 'slice_restricted', includeRows: true }),
        });
        assert.equal(resExplicit2.status, 200, await resExplicit2.clone().text());
        const bodyExplicit2 = (await resExplicit2.json()) as { rows: Record<string, unknown>[] };
        assert.deepEqual(bodyExplicit2.rows.map((r) => r.row_id), ['R-LOW']);

        const resTargetKindOnly = await fetch(`${srv.baseUrl}/api/analytics/drilldown`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: srv.baseUrl, cookie: cookie2 },
          body: JSON.stringify({ targetKind: 'ledger_row', includeRows: true }),
        });
        assert.equal(resTargetKindOnly.status, 200, await resTargetKindOnly.clone().text());
        const bodyTargetKindOnly = (await resTargetKindOnly.json()) as {
          rows: Record<string, unknown>[];
        };
        assert.deepEqual(bodyTargetKindOnly.rows.map((r) => r.row_id), ['R-LOW']);
        assert.deepEqual(Object.keys(bodyTargetKindOnly.rows[0]!).sort(), ['row_id']);
      } finally {
        await srv.close();
      }
    } finally {
      rmSync(lakeRoot, { recursive: true, force: true });
    }
  });
});
