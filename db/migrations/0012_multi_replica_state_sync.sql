-- Multi-replica session/org revision tracking and PostgreSQL-backed OAuth PKCE transaction store.
-- Ensures K8s multi-replica and warm serverless instances stay strongly consistent on session
-- creation/revocation, org directory mutations, and cross-instance OAuth/OIDC PKCE callbacks.
-- Strictly domain-agnostic, idempotent, and least-privilege (app_control_rw only).

ALTER TABLE auth.auth_security_epoch
  ADD COLUMN IF NOT EXISTS session_revision BIGINT NOT NULL DEFAULT 1;

ALTER TABLE auth.auth_security_epoch
  ADD COLUMN IF NOT EXISTS org_revision BIGINT NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS auth.auth_oauth_transaction (
  state TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL,
  return_to TEXT NOT NULL,
  code_verifier TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  nonce TEXT,
  persona_id TEXT,
  bind_token_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_auth_oauth_transaction_expires_at
  ON auth.auth_oauth_transaction (expires_at ASC);

REVOKE ALL PRIVILEGES ON auth.auth_oauth_transaction FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_control_rw') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON auth.auth_oauth_transaction TO app_control_rw;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_domain_rw') THEN
    REVOKE ALL PRIVILEGES ON auth.auth_oauth_transaction FROM app_domain_rw;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bi_analytics_ro') THEN
    REVOKE ALL PRIVILEGES ON auth.auth_oauth_transaction FROM bi_analytics_ro;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bi_readonly') THEN
    REVOKE ALL PRIVILEGES ON auth.auth_oauth_transaction FROM bi_readonly;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'etl_writer') THEN
    REVOKE ALL PRIVILEGES ON auth.auth_oauth_transaction FROM etl_writer;
  END IF;
END
$$;
