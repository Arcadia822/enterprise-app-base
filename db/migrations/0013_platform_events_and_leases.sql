-- Additive CNPG-safe control-plane migration: 0013_platform_events_and_leases
-- Covers:
--   1. Multi-replica background job distributed leases (`control.distributed_leases`)
--   2. Audit channel CHECK constraint expansion (`auth.auth_perm_audit_log`)
--   3. Event outbox, consumer dedup, inbox items, inbound webhooks, and outbound webhook subscriptions
-- Strictly domain-agnostic, idempotent, and least-privilege (`app_control_rw` only).

-- 1. Expand append-only audit log channel CHECK constraint idempotently.
ALTER TABLE auth.auth_perm_audit_log
  DROP CONSTRAINT IF EXISTS auth_perm_audit_log_channel_check;

ALTER TABLE auth.auth_perm_audit_log
  ADD CONSTRAINT auth_perm_audit_log_channel_check
  CHECK (
    channel IN (
      'WEB',
      'MCP',
      'AI_SIDEBAR',
      'REPORT_JOB',
      'ADMIN_API',
      'ORG_SYNC',
      'WORKFLOW',
      'WEBHOOK',
      'SERVICE_ACCOUNT',
      'AUTOMATION'
    )
  );

-- 2. General-purpose distributed lease table (`control.distributed_leases`).
-- Shared across multi-replica org-sync auto-reconcile, outbox relays, schedulers,
-- workflow timers, and domain background jobs.
CREATE TABLE IF NOT EXISTS control.distributed_leases (
  lease_key TEXT PRIMARY KEY,
  holder_id TEXT NOT NULL,
  fence_token BIGINT NOT NULL DEFAULT 1,
  lease_until TIMESTAMPTZ NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_distributed_leases_lease_until
  ON control.distributed_leases (lease_until ASC);

-- 3. Platform transactional outbox (`control.event_outbox`).
CREATE TABLE IF NOT EXISTS control.event_outbox (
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

CREATE INDEX IF NOT EXISTS idx_control_event_outbox_status_next_attempt
  ON control.event_outbox (status, next_attempt_at ASC);

CREATE INDEX IF NOT EXISTS idx_control_event_outbox_domain_created
  ON control.event_outbox (domain_id, created_at DESC);

-- 4. Idempotent consumer deduplication ledger (`control.event_consumer_dedup`).
CREATE TABLE IF NOT EXISTS control.event_consumer_dedup (
  consumer_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  domain_id TEXT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer_id, event_id)
);

CREATE INDEX IF NOT EXISTS idx_control_event_consumer_dedup_processed_at
  ON control.event_consumer_dedup (processed_at DESC);

-- 5. User notification inbox items (`control.inbox_items`).
CREATE TABLE IF NOT EXISTS control.inbox_items (
  id TEXT PRIMARY KEY,
  domain_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  severity TEXT NOT NULL DEFAULT 'info'
    CHECK (severity IN ('info', 'success', 'warning', 'error')),
  status TEXT NOT NULL DEFAULT 'unread'
    CHECK (status IN ('unread', 'read', 'archived')),
  dedup_group_key TEXT,
  occurrence_count INTEGER NOT NULL DEFAULT 1 CHECK (occurrence_count >= 1),
  action_url TEXT,
  resource_kind TEXT,
  resource_id TEXT,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  read_at TIMESTAMPTZ,
  archived_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_control_inbox_items_user_status_updated
  ON control.inbox_items (domain_id, user_id, status, updated_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_control_inbox_items_active_dedup
  ON control.inbox_items (domain_id, user_id, dedup_group_key)
  WHERE dedup_group_key IS NOT NULL AND status <> 'archived';

-- 6. Event In webhook endpoints (`control.webhook_inbound_endpoints`).
CREATE TABLE IF NOT EXISTS control.webhook_inbound_endpoints (
  hook_id TEXT PRIMARY KEY,
  domain_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  auth_mode TEXT NOT NULL CHECK (auth_mode IN ('hmac_sha256', 'bearer')),
  secret_ciphertext TEXT NOT NULL,
  signature_header TEXT NOT NULL DEFAULT 'x-webhook-signature',
  timestamp_header TEXT DEFAULT 'x-webhook-timestamp',
  event_type_prefix TEXT NOT NULL DEFAULT 'webhook.received',
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  allowed_source_ips TEXT[] NOT NULL DEFAULT '{}'::text[],
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_control_webhook_inbound_domain_enabled
  ON control.webhook_inbound_endpoints (domain_id, enabled);

-- 7. Event Out webhook subscriptions (`control.webhook_outbound_subscriptions`).
CREATE TABLE IF NOT EXISTS control.webhook_outbound_subscriptions (
  id TEXT PRIMARY KEY,
  domain_id TEXT NOT NULL,
  name TEXT NOT NULL,
  target_url TEXT NOT NULL,
  event_patterns TEXT[] NOT NULL DEFAULT ARRAY['*']::text[],
  signing_secret_ciphertext TEXT NOT NULL,
  headers_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  max_retries INTEGER NOT NULL DEFAULT 5 CHECK (max_retries >= 0),
  timeout_ms INTEGER NOT NULL DEFAULT 10000 CHECK (timeout_ms >= 500),
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_control_webhook_outbound_domain_enabled
  ON control.webhook_outbound_subscriptions (domain_id, enabled);

-- Least-privilege grants (app_control_rw only; revoke from PUBLIC and all other roles).
REVOKE ALL PRIVILEGES ON control.distributed_leases FROM PUBLIC;
REVOKE ALL PRIVILEGES ON control.event_outbox FROM PUBLIC;
REVOKE ALL PRIVILEGES ON control.event_consumer_dedup FROM PUBLIC;
REVOKE ALL PRIVILEGES ON control.inbox_items FROM PUBLIC;
REVOKE ALL PRIVILEGES ON control.webhook_inbound_endpoints FROM PUBLIC;
REVOKE ALL PRIVILEGES ON control.webhook_outbound_subscriptions FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_control_rw') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON control.distributed_leases TO app_control_rw;
    GRANT SELECT, INSERT, UPDATE, DELETE ON control.event_outbox TO app_control_rw;
    GRANT SELECT, INSERT, UPDATE, DELETE ON control.event_consumer_dedup TO app_control_rw;
    GRANT SELECT, INSERT, UPDATE, DELETE ON control.inbox_items TO app_control_rw;
    GRANT SELECT, INSERT, UPDATE, DELETE ON control.webhook_inbound_endpoints TO app_control_rw;
    GRANT SELECT, INSERT, UPDATE, DELETE ON control.webhook_outbound_subscriptions TO app_control_rw;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_domain_rw') THEN
    REVOKE ALL PRIVILEGES ON control.distributed_leases FROM app_domain_rw;
    REVOKE ALL PRIVILEGES ON control.event_outbox FROM app_domain_rw;
    REVOKE ALL PRIVILEGES ON control.event_consumer_dedup FROM app_domain_rw;
    REVOKE ALL PRIVILEGES ON control.inbox_items FROM app_domain_rw;
    REVOKE ALL PRIVILEGES ON control.webhook_inbound_endpoints FROM app_domain_rw;
    REVOKE ALL PRIVILEGES ON control.webhook_outbound_subscriptions FROM app_domain_rw;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bi_analytics_ro') THEN
    REVOKE ALL PRIVILEGES ON control.distributed_leases FROM bi_analytics_ro;
    REVOKE ALL PRIVILEGES ON control.event_outbox FROM bi_analytics_ro;
    REVOKE ALL PRIVILEGES ON control.event_consumer_dedup FROM bi_analytics_ro;
    REVOKE ALL PRIVILEGES ON control.inbox_items FROM bi_analytics_ro;
    REVOKE ALL PRIVILEGES ON control.webhook_inbound_endpoints FROM bi_analytics_ro;
    REVOKE ALL PRIVILEGES ON control.webhook_outbound_subscriptions FROM bi_analytics_ro;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bi_readonly') THEN
    REVOKE ALL PRIVILEGES ON control.distributed_leases FROM bi_readonly;
    REVOKE ALL PRIVILEGES ON control.event_outbox FROM bi_readonly;
    REVOKE ALL PRIVILEGES ON control.event_consumer_dedup FROM bi_readonly;
    REVOKE ALL PRIVILEGES ON control.inbox_items FROM bi_readonly;
    REVOKE ALL PRIVILEGES ON control.webhook_inbound_endpoints FROM bi_readonly;
    REVOKE ALL PRIVILEGES ON control.webhook_outbound_subscriptions FROM bi_readonly;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'etl_writer') THEN
    REVOKE ALL PRIVILEGES ON control.distributed_leases FROM etl_writer;
    REVOKE ALL PRIVILEGES ON control.event_outbox FROM etl_writer;
    REVOKE ALL PRIVILEGES ON control.event_consumer_dedup FROM etl_writer;
    REVOKE ALL PRIVILEGES ON control.inbox_items FROM etl_writer;
    REVOKE ALL PRIVILEGES ON control.webhook_inbound_endpoints FROM etl_writer;
    REVOKE ALL PRIVILEGES ON control.webhook_outbound_subscriptions FROM etl_writer;
  END IF;
END
$$;
