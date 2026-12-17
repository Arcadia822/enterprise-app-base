-- Cerbos PostgreSQL policy storage schema and generic control-plane metadata tables.

CREATE TABLE IF NOT EXISTS cerbos_policies.policy (
  id BIGINT PRIMARY KEY,
  -- Stable string identifier for application-level lookup while keeping Cerbos BIGINT primary key.
  policy_key TEXT UNIQUE NOT NULL,
  domain_id TEXT,
  kind VARCHAR(128) NOT NULL,
  name VARCHAR(1024) NOT NULL,
  version VARCHAR(128) NOT NULL DEFAULT 'default',
  scope VARCHAR(512) NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  disabled BOOLEAN NOT NULL DEFAULT FALSE,
  definition BYTEA NOT NULL,
  definition_json JSONB,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_cerbos_policy_domain
  ON cerbos_policies.policy (domain_id)
  WHERE disabled = FALSE;

CREATE TABLE IF NOT EXISTS cerbos_policies.policy_ancestor (
  policy_id BIGINT NOT NULL REFERENCES cerbos_policies.policy(id) ON DELETE CASCADE,
  ancestor_id BIGINT NOT NULL,
  PRIMARY KEY (policy_id, ancestor_id)
);

CREATE TABLE IF NOT EXISTS cerbos_policies.policy_revision (
  revision_id BIGSERIAL PRIMARY KEY,
  action TEXT NOT NULL CHECK (action IN ('INSERT', 'UPDATE', 'DELETE')),
  id BIGINT NOT NULL,
  kind VARCHAR(128),
  name VARCHAR(1024),
  version VARCHAR(128),
  scope VARCHAR(512),
  description TEXT,
  disabled BOOLEAN,
  definition BYTEA,
  update_timestamp TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS cerbos_policies.attr_schema_defs (
  id VARCHAR(255) PRIMARY KEY,
  definition JSONB NOT NULL
);

CREATE TABLE IF NOT EXISTS control.etl_field_binding (
  domain_id TEXT NOT NULL,
  source_app_token TEXT NOT NULL,
  source_table_id TEXT NOT NULL,
  field_id TEXT NOT NULL,
  field_key TEXT NOT NULL,
  canonical_column TEXT NOT NULL,
  field_type SMALLINT NOT NULL,
  etl_contract TEXT NOT NULL CHECK (etl_contract IN ('CRITICAL', 'OPTIONAL')),
  display_name TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (domain_id, source_app_token, source_table_id, field_id)
);

CREATE TABLE IF NOT EXISTS control.data_release_pointer (
  domain_id TEXT PRIMARY KEY,
  active_version TEXT NOT NULL,
  previous_version TEXT,
  manifest_path TEXT NOT NULL,
  switched_by TEXT NOT NULL DEFAULT 'SYSTEM',
  switched_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS control.etl_batch_audit (
  batch_id TEXT PRIMARY KEY,
  domain_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('RUNNING', 'PASSED', 'FAILED', 'ROLLED_BACK')),
  gate_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  row_counts JSONB NOT NULL DEFAULT '{}'::jsonb,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_etl_batch_audit_domain_started
  ON control.etl_batch_audit (domain_id, started_at DESC);

CREATE TABLE IF NOT EXISTS control.daily_report_archive (
  report_id BIGSERIAL PRIMARY KEY,
  domain_id TEXT NOT NULL,
  report_date DATE NOT NULL,
  dept_id TEXT NOT NULL,
  report_type TEXT NOT NULL CHECK (report_type IN ('DAILY', 'MTD')),
  data_cutoff_date DATE NOT NULL,
  is_fallback_yesterday BOOLEAN NOT NULL DEFAULT FALSE,
  metrics_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  rendered_zh TEXT NOT NULL DEFAULT '',
  rendered_en TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (domain_id, report_date, dept_id, report_type)
);
