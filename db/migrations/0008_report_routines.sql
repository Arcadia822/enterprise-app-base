-- User-scoped scheduled report routines and archived execution runs.

CREATE TABLE IF NOT EXISTS control.report_routines (
  id TEXT PRIMARY KEY,
  domain_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  instruction TEXT NOT NULL,
  schedule_json JSONB NOT NULL,
  sources_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  destination TEXT NOT NULL DEFAULT 'workspace',
  model TEXT NOT NULL DEFAULT 'auto',
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  next_run_at TIMESTAMPTZ,
  last_run_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_report_routines_domain_owner_updated
  ON control.report_routines (domain_id, owner_user_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_report_routines_due
  ON control.report_routines (domain_id, enabled, next_run_at ASC)
  WHERE enabled = TRUE AND next_run_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS control.report_runs (
  run_id TEXT PRIMARY KEY,
  routine_id TEXT NOT NULL REFERENCES control.report_routines (id) ON DELETE CASCADE,
  domain_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('manual', 'schedule')),
  status TEXT NOT NULL CHECK (status IN ('success', 'failed', 'skipped')),
  summary TEXT NOT NULL,
  snapshot_json JSONB,
  analysis_json JSONB,
  ai_mode TEXT NOT NULL CHECK (ai_mode IN ('llm', 'structured_fallback')),
  model TEXT,
  started_at TIMESTAMPTZ NOT NULL,
  completed_at TIMESTAMPTZ NOT NULL,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  error TEXT
);

CREATE INDEX IF NOT EXISTS idx_report_runs_owner_routine_started
  ON control.report_runs (domain_id, owner_user_id, routine_id, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_report_runs_owner_started
  ON control.report_runs (domain_id, owner_user_id, started_at DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON control.report_routines TO bi_readonly;
GRANT SELECT, INSERT, UPDATE, DELETE ON control.report_runs TO bi_readonly;
GRANT SELECT ON control.report_routines TO etl_writer;
GRANT SELECT ON control.report_runs TO etl_writer;
