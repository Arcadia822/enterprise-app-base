-- Identity, organization directory, sessions, security epoch, and append-only permission audit log.

CREATE TABLE IF NOT EXISTS auth.org_department (
  dept_id TEXT PRIMARY KEY,
  external_provider TEXT NOT NULL,
  external_id TEXT,
  dept_name TEXT NOT NULL,
  -- No self-FK: out-of-order org sync events permit unresolved_parent = TRUE until parent arrives.
  parent_dept_id TEXT,
  ancestor_ids TEXT[] NOT NULL DEFAULT '{}',
  leader_user_ids TEXT[] NOT NULL DEFAULT '{}',
  is_deleted BOOLEAN NOT NULL DEFAULT FALSE,
  unresolved_parent BOOLEAN NOT NULL DEFAULT FALSE,
  last_event_ts BIGINT NOT NULL DEFAULT 0,
  last_event_id TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_org_department_ancestor_ids
  ON auth.org_department USING GIN (ancestor_ids);

CREATE UNIQUE INDEX IF NOT EXISTS idx_org_department_ext_unique
  ON auth.org_department (external_provider, external_id)
  WHERE external_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_org_department_parent_active
  ON auth.org_department (parent_dept_id)
  WHERE is_deleted = FALSE;

CREATE TABLE IF NOT EXISTS auth.org_user (
  user_id TEXT PRIMARY KEY,
  external_provider TEXT NOT NULL,
  external_subject_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  primary_dept_id TEXT NOT NULL,
  dept_ids TEXT[] NOT NULL DEFAULT '{}',
  ancestor_dept_ids TEXT[] NOT NULL DEFAULT '{}',
  status TEXT NOT NULL CHECK (status IN ('active', 'inactive')),
  roles TEXT[] NOT NULL DEFAULT ARRAY['platform_user']::TEXT[],
  -- Holds generic extensible attributes; zero hardcoded domain columns.
  attributes JSONB NOT NULL DEFAULT '{}'::jsonb,
  perm_version BIGINT NOT NULL DEFAULT 1,
  is_synthetic BOOLEAN NOT NULL DEFAULT FALSE,
  last_event_ts BIGINT NOT NULL DEFAULT 0,
  last_event_id TEXT NOT NULL DEFAULT '',
  resigned_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (external_provider, external_subject_id)
);

CREATE INDEX IF NOT EXISTS idx_org_user_dept_ids
  ON auth.org_user USING GIN (dept_ids);

CREATE INDEX IF NOT EXISTS idx_org_user_ancestor_dept_ids
  ON auth.org_user USING GIN (ancestor_dept_ids);

CREATE TABLE IF NOT EXISTS auth.org_sync_cursor (
  provider_id TEXT PRIMARY KEY,
  cursor TEXT,
  watermark_ts BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS auth.org_event_dedup (
  event_id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS auth.auth_security_epoch (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  global_epoch BIGINT NOT NULL DEFAULT 1,
  mcp_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  kill_switch_active BOOLEAN NOT NULL DEFAULT FALSE,
  policy_revision BIGINT NOT NULL DEFAULT 1,
  triggered_by TEXT,
  reason TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO auth.auth_security_epoch (
  id,
  global_epoch,
  mcp_enabled,
  kill_switch_active,
  policy_revision,
  triggered_by,
  reason
)
VALUES (1, 1, TRUE, FALSE, 1, NULL, NULL)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS auth.auth_session (
  session_id TEXT PRIMARY KEY,
  -- No hard FK to org_user so synthetic/SSO logins succeed before directory sync completes.
  user_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  client_type TEXT NOT NULL DEFAULT 'WEB' CHECK (client_type IN ('WEB', 'MCP')),
  device_code_id TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  user_snapshot_json JSONB NOT NULL,
  upstream_tokens_enc BYTEA,
  upstream_token_version INT NOT NULL DEFAULT 1,
  security_epoch BIGINT NOT NULL,
  perm_version BIGINT NOT NULL,
  perm_hash TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  revoke_reason TEXT,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_auth_session_active_user
  ON auth.auth_session (user_id)
  WHERE status = 'active';

CREATE TABLE IF NOT EXISTS auth.auth_device_code (
  device_code_id TEXT PRIMARY KEY,
  device_code_hash TEXT UNIQUE NOT NULL,
  user_code TEXT UNIQUE NOT NULL,
  client_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'APPROVED', 'DENIED', 'CONSUMED', 'EXPIRED')),
  approved_user_id TEXT,
  interval_sec INT NOT NULL DEFAULT 5,
  last_polled_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Append-only permission and security audit log.
CREATE TABLE IF NOT EXISTS auth.auth_perm_audit_log (
  audit_id BIGSERIAL PRIMARY KEY,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor_user_id TEXT,
  target_user_id TEXT,
  event_action TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('WEB', 'MCP', 'AI_SIDEBAR', 'REPORT_JOB', 'ADMIN_API', 'ORG_SYNC')),
  resource_kind TEXT,
  perm_hash TEXT,
  decision TEXT NOT NULL CHECK (decision IN ('ALLOW', 'DENY', 'PURGE')),
  detail_json JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_auth_perm_audit_log_time_actor
  ON auth.auth_perm_audit_log (occurred_at DESC, actor_user_id);
