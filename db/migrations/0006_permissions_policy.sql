-- Domain-scoped dynamic permissions policy configuration (login allowlist, page/variable policies, detail source policies).

CREATE TABLE IF NOT EXISTS control.permissions_policy_config (
  domain_id TEXT PRIMARY KEY,
  config_json JSONB NOT NULL,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

GRANT SELECT ON control.permissions_policy_config TO bi_readonly;
GRANT SELECT ON control.permissions_policy_config TO etl_writer;
