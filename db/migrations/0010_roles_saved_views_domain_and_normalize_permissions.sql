-- Role split (app_control_rw / app_domain_rw / bi_analytics_ro),
-- saved_views domain_id isolation with composite PK (domain_id, id),
-- and normalized permissions tables (control.user_role_assignments & control.login_allowlist).
-- Strictly domain-agnostic and idempotent.

-- 1. Domain isolation on control.saved_views with composite PRIMARY KEY (domain_id, id)
ALTER TABLE control.saved_views
  ADD COLUMN IF NOT EXISTS domain_id TEXT NOT NULL DEFAULT 'default';

UPDATE control.saved_views
SET domain_id = 'default'
WHERE domain_id IS NULL OR btrim(domain_id) = '';

DO $$
DECLARE
  pk_name TEXT;
  pk_cols TEXT[];
BEGIN
  SELECT conname, ARRAY(
    SELECT a.attname
    FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
    ORDER BY k.ord
  )
  INTO pk_name, pk_cols
  FROM pg_constraint c
  WHERE c.conrelid = 'control.saved_views'::regclass AND c.contype = 'p';

  IF pk_cols IS DISTINCT FROM ARRAY['domain_id', 'id']::TEXT[] THEN
    IF pk_name IS NOT NULL THEN
      EXECUTE format('ALTER TABLE control.saved_views DROP CONSTRAINT %I', pk_name);
    END IF;
    ALTER TABLE control.saved_views ADD CONSTRAINT saved_views_pkey PRIMARY KEY (domain_id, id);
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_saved_views_domain_user_scope_order
  ON control.saved_views (domain_id, user_id, scope, order_index ASC, created_at ASC);

-- 2. Normalize high-cardinality permissions policy sections out of permissions_policy_config.config_json
CREATE TABLE IF NOT EXISTS control.user_role_assignments (
  domain_id TEXT NOT NULL REFERENCES control.permissions_policy_config (domain_id) ON DELETE CASCADE,
  user_id TEXT NOT NULL CHECK (btrim(user_id) <> ''),
  role_id TEXT NOT NULL CHECK (btrim(role_id) <> ''),
  order_index INTEGER NOT NULL DEFAULT 0,
  assigned_by TEXT,
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (domain_id, user_id, role_id)
);

ALTER TABLE control.user_role_assignments
  ADD COLUMN IF NOT EXISTS order_index INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_user_role_assignments_domain_role
  ON control.user_role_assignments (domain_id, role_id, user_id);

CREATE INDEX IF NOT EXISTS idx_user_role_assignments_user
  ON control.user_role_assignments (user_id, domain_id);

CREATE INDEX IF NOT EXISTS idx_user_role_assignments_domain_user_order
  ON control.user_role_assignments (domain_id, user_id, order_index ASC, role_id ASC);

CREATE TABLE IF NOT EXISTS control.login_allowlist (
  domain_id TEXT NOT NULL REFERENCES control.permissions_policy_config (domain_id) ON DELETE CASCADE,
  entry_type TEXT NOT NULL CHECK (entry_type IN ('user_id', 'email', 'dept_id')),
  entry_value TEXT NOT NULL CHECK (btrim(entry_value) <> ''),
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (domain_id, entry_type, entry_value)
);

CREATE INDEX IF NOT EXISTS idx_login_allowlist_domain_type
  ON control.login_allowlist (domain_id, entry_type, entry_value);

-- Idempotent backfill from legacy permissions_policy_config.config_json blobs
INSERT INTO control.user_role_assignments (domain_id, user_id, role_id, order_index, assigned_by, assigned_at)
SELECT
  p.domain_id,
  btrim(u.user_key),
  btrim(r.role_val),
  (r.ord - 1)::INTEGER,
  p.updated_by,
  p.updated_at
FROM control.permissions_policy_config AS p
CROSS JOIN LATERAL jsonb_each(
  CASE
    WHEN jsonb_typeof(p.config_json -> 'userRoleAssignments') = 'object'
      THEN p.config_json -> 'userRoleAssignments'
    ELSE '{}'::jsonb
  END
) AS u(user_key, role_list)
CROSS JOIN LATERAL jsonb_array_elements_text(
  CASE
    WHEN jsonb_typeof(u.role_list) = 'array' THEN u.role_list
    ELSE '[]'::jsonb
  END
) WITH ORDINALITY AS r(role_val, ord)
WHERE btrim(u.user_key) <> '' AND btrim(r.role_val) <> ''
ON CONFLICT (domain_id, user_id, role_id) DO NOTHING;

INSERT INTO control.login_allowlist (domain_id, entry_type, entry_value, created_by, created_at)
SELECT
  p.domain_id,
  src.entry_type,
  CASE
    WHEN src.entry_type = 'email' THEN lower(btrim(v.val))
    ELSE btrim(v.val)
  END,
  p.updated_by,
  p.updated_at
FROM control.permissions_policy_config AS p
CROSS JOIN LATERAL (
  VALUES
    ('user_id', p.config_json -> 'loginAllowlist' -> 'allowedUserIds'),
    ('email', p.config_json -> 'loginAllowlist' -> 'allowedEmails'),
    ('dept_id', p.config_json -> 'loginAllowlist' -> 'allowedDeptIds')
) AS src(entry_type, arr)
CROSS JOIN LATERAL jsonb_array_elements_text(
  CASE
    WHEN jsonb_typeof(src.arr) = 'array' THEN src.arr
    ELSE '[]'::jsonb
  END
) AS v(val)
WHERE btrim(v.val) <> ''
ON CONFLICT (domain_id, entry_type, entry_value) DO NOTHING;

-- Slim legacy config_json blobs after backfill so normalized tables remain authoritative
-- (preserving only explicit empty [] role markers for zero-role peer semantics)
UPDATE control.permissions_policy_config
SET config_json = jsonb_set(
  jsonb_set(
    config_json,
    '{userRoleAssignments}',
    COALESCE(
      (
        SELECT jsonb_object_agg(u.key, '[]'::jsonb)
        FROM jsonb_each(
          CASE
            WHEN jsonb_typeof(config_json -> 'userRoleAssignments') = 'object'
              THEN config_json -> 'userRoleAssignments'
            ELSE '{}'::jsonb
          END
        ) AS u(key, val)
        WHERE jsonb_typeof(u.val) = 'array' AND jsonb_array_length(u.val) = 0
      ),
      '{}'::jsonb
    ),
    TRUE
  ),
  '{loginAllowlist}',
  jsonb_build_object(
    'mode', 'allowlist',
    'allowedUserIds', '[]'::jsonb,
    'allowedEmails', '[]'::jsonb,
    'allowedDeptIds', '[]'::jsonb
  ),
  TRUE
)
WHERE (
  jsonb_typeof(config_json -> 'userRoleAssignments') = 'object'
  AND EXISTS (
    SELECT 1
    FROM jsonb_each(config_json -> 'userRoleAssignments') AS u(key, val)
    WHERE jsonb_typeof(u.val) = 'array' AND jsonb_array_length(u.val) > 0
  )
) OR (
  jsonb_typeof(config_json -> 'loginAllowlist') = 'object'
  AND (
    (CASE
      WHEN jsonb_typeof(config_json #> '{loginAllowlist,allowedUserIds}') = 'array'
        THEN jsonb_array_length(config_json #> '{loginAllowlist,allowedUserIds}')
      ELSE 0
    END) > 0
    OR (CASE
      WHEN jsonb_typeof(config_json #> '{loginAllowlist,allowedEmails}') = 'array'
        THEN jsonb_array_length(config_json #> '{loginAllowlist,allowedEmails}')
      ELSE 0
    END) > 0
    OR (CASE
      WHEN jsonb_typeof(config_json #> '{loginAllowlist,allowedDeptIds}') = 'array'
        THEN jsonb_array_length(config_json #> '{loginAllowlist,allowedDeptIds}')
      ELSE 0
    END) > 0
  )
);

-- 3. Clean Role Split: app_control_rw, app_domain_rw, bi_analytics_ro
--    Resolves the 0004~0008 contradiction where bi_readonly held write privileges on control/auth tables,
--    and restricts sensitive session/device credential tables from analytics read-only roles.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_control_rw') THEN
    CREATE ROLE app_control_rw NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_domain_rw') THEN
    CREATE ROLE app_domain_rw NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bi_analytics_ro') THEN
    CREATE ROLE bi_analytics_ro NOLOGIN;
  END IF;
END
$$;

-- Strictly read-only enforcement for bi_analytics_ro and legacy bi_readonly
REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA auth, cerbos_policies, control
  FROM bi_readonly, bi_analytics_ro;
REVOKE USAGE, UPDATE ON SEQUENCE auth.auth_perm_audit_log_audit_id_seq
  FROM bi_readonly, bi_analytics_ro;

GRANT USAGE ON SCHEMA auth, cerbos_policies, control TO bi_analytics_ro, bi_readonly;
-- Grant SELECT only on non-secret metadata/analytics tables (explicitly excluding auth.auth_session & auth.auth_device_code)
GRANT SELECT ON
  auth.org_department,
  auth.org_user,
  auth.org_sync_cursor,
  auth.org_event_dedup,
  auth.auth_security_epoch,
  auth.auth_perm_audit_log
  TO bi_analytics_ro, bi_readonly;
GRANT SELECT ON ALL TABLES IN SCHEMA cerbos_policies, control TO bi_analytics_ro, bi_readonly;
REVOKE ALL PRIVILEGES ON auth.auth_session, auth.auth_device_code
  FROM bi_analytics_ro, bi_readonly;

-- Least-privilege control-plane read/write role: app_control_rw
GRANT USAGE ON SCHEMA auth, cerbos_policies, control TO app_control_rw;
GRANT SELECT ON control.schema_migrations TO app_control_rw;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  auth.org_department,
  auth.org_user,
  auth.org_sync_cursor,
  auth.org_event_dedup,
  auth.auth_security_epoch,
  auth.auth_session,
  auth.auth_device_code
  TO app_control_rw;
GRANT SELECT, INSERT ON auth.auth_perm_audit_log TO app_control_rw;
GRANT USAGE, SELECT ON SEQUENCE auth.auth_perm_audit_log_audit_id_seq TO app_control_rw;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  cerbos_policies.policy,
  cerbos_policies.policy_ancestor,
  cerbos_policies.attr_schema_defs
  TO app_control_rw;
GRANT SELECT, INSERT ON cerbos_policies.policy_revision TO app_control_rw;
GRANT USAGE, SELECT ON SEQUENCE cerbos_policies.policy_revision_revision_id_seq TO app_control_rw;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  control.etl_field_binding,
  control.data_release_pointer,
  control.etl_batch_audit,
  control.daily_report_archive,
  control.permissions_policy_config,
  control.user_role_assignments,
  control.login_allowlist,
  control.saved_views,
  control.report_routines,
  control.report_runs
  TO app_control_rw;
GRANT SELECT, INSERT ON
  control.lake_release_version,
  control.data_release_pointer_history
  TO app_control_rw;
GRANT USAGE, SELECT ON SEQUENCE
  control.daily_report_archive_report_id_seq,
  control.data_release_pointer_history_history_id_seq
  TO app_control_rw;

-- Domain OLTP application role: app_domain_rw (read-only access to shared control/org metadata, no writes on platform tables)
REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA auth, cerbos_policies, control
  FROM app_domain_rw;
GRANT USAGE ON SCHEMA auth, control TO app_domain_rw;
GRANT SELECT ON
  auth.org_department,
  auth.org_user,
  control.data_release_pointer,
  control.lake_release_version
  TO app_domain_rw;

-- ETL writer read access to normalized permissions tables
GRANT SELECT ON control.user_role_assignments, control.login_allowlist TO etl_writer;

-- Preserve append-only and immutability invariants across all runtime roles
REVOKE UPDATE, DELETE, TRUNCATE ON auth.auth_perm_audit_log
  FROM app_control_rw, app_domain_rw, bi_analytics_ro, bi_readonly, etl_writer;
REVOKE UPDATE, DELETE, TRUNCATE ON control.lake_release_version, control.data_release_pointer_history
  FROM app_control_rw, app_domain_rw, bi_analytics_ro, bi_readonly, etl_writer;
