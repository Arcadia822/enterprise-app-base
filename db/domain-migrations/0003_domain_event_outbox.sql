-- Additive CNPG-safe domain OLTP migration: domain:0003_domain_event_outbox
-- Transactional event outbox strictly isolated inside schema `domain_oltp`.
-- Enables domain transactions (`app_domain_rw`) to atomically persist business writes
-- and domain events without crossing into platform control-plane schemas.

CREATE SCHEMA IF NOT EXISTS domain_oltp;

CREATE TABLE IF NOT EXISTS domain_oltp.event_outbox (
  outbox_id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE,
  domain_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  source TEXT NOT NULL,
  aggregate_type TEXT,
  aggregate_id TEXT,
  actor_user_id TEXT,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'dispatched', 'dead_letter')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts >= 1),
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  locked_at TIMESTAMPTZ,
  locked_by TEXT,
  last_error TEXT,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  dispatched_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_domain_oltp_event_outbox_status_next_attempt
  ON domain_oltp.event_outbox (status, next_attempt_at ASC);

CREATE INDEX IF NOT EXISTS idx_domain_oltp_event_outbox_domain_created
  ON domain_oltp.event_outbox (domain_id, created_at DESC);

REVOKE ALL PRIVILEGES ON domain_oltp.event_outbox FROM PUBLIC;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_domain_rw') THEN
    CREATE ROLE app_domain_rw NOLOGIN;
  END IF;
  GRANT USAGE ON SCHEMA domain_oltp TO app_domain_rw;
  GRANT SELECT, INSERT, UPDATE, DELETE ON domain_oltp.event_outbox TO app_domain_rw;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_control_rw') THEN
    REVOKE ALL PRIVILEGES ON domain_oltp.event_outbox FROM app_control_rw;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bi_analytics_ro') THEN
    REVOKE ALL PRIVILEGES ON domain_oltp.event_outbox FROM bi_analytics_ro;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bi_readonly') THEN
    REVOKE ALL PRIVILEGES ON domain_oltp.event_outbox FROM bi_readonly;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'etl_writer') THEN
    REVOKE ALL PRIVILEGES ON domain_oltp.event_outbox FROM etl_writer;
  END IF;
END
$$;
