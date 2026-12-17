-- Distributed lease locks for scheduled report execution slots and delivery receipt persistence.
-- Prevents duplicate runs across concurrent API instances and overlapping Vercel Cron invocations.
-- Strictly domain-agnostic, idempotent, and least-privilege (app_control_rw only).

CREATE TABLE IF NOT EXISTS control.report_schedule_leases (
  lease_key TEXT PRIMARY KEY,
  domain_id TEXT NOT NULL,
  routine_id TEXT NOT NULL REFERENCES control.report_routines (id) ON DELETE CASCADE,
  scheduled_slot TIMESTAMPTZ NOT NULL,
  owner_id TEXT NOT NULL,
  fence_token BIGINT NOT NULL DEFAULT 1,
  status TEXT NOT NULL CHECK (status IN ('acquired', 'completed', 'failed')),
  acquired_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  completed_at TIMESTAMPTZ,
  run_id TEXT,
  last_error TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (routine_id, scheduled_slot)
);

ALTER TABLE control.report_schedule_leases
  ADD COLUMN IF NOT EXISTS fence_token BIGINT NOT NULL DEFAULT 1;

CREATE INDEX IF NOT EXISTS idx_report_schedule_leases_domain_slot
  ON control.report_schedule_leases (domain_id, scheduled_slot DESC);

CREATE INDEX IF NOT EXISTS idx_report_schedule_leases_status_expires
  ON control.report_schedule_leases (status, expires_at ASC);

ALTER TABLE control.report_runs
  ADD COLUMN IF NOT EXISTS delivery_json JSONB;

REVOKE ALL PRIVILEGES ON control.report_schedule_leases FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_control_rw') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON control.report_schedule_leases TO app_control_rw;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_domain_rw') THEN
    REVOKE ALL PRIVILEGES ON control.report_schedule_leases FROM app_domain_rw;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bi_analytics_ro') THEN
    REVOKE ALL PRIVILEGES ON control.report_schedule_leases FROM bi_analytics_ro;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bi_readonly') THEN
    REVOKE ALL PRIVILEGES ON control.report_schedule_leases FROM bi_readonly;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'etl_writer') THEN
    REVOKE ALL PRIVILEGES ON control.report_schedule_leases FROM etl_writer;
  END IF;
END
$$;
