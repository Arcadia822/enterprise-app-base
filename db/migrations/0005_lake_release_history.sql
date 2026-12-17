-- Lakehouse release version registry and atomic release-pointer audit history.

ALTER TABLE control.data_release_pointer
  ADD COLUMN IF NOT EXISTS manifest_sha256 TEXT,
  ADD COLUMN IF NOT EXISTS storage_backend TEXT NOT NULL DEFAULT 'local',
  ADD COLUMN IF NOT EXISTS storage_bucket TEXT,
  ADD COLUMN IF NOT EXISTS storage_prefix TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS is_synthetic BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS source_mode TEXT NOT NULL DEFAULT 'local-synthetic',
  ADD COLUMN IF NOT EXISTS pointer_revision BIGINT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS batch_id TEXT;

CREATE TABLE IF NOT EXISTS control.lake_release_version (
  domain_id TEXT NOT NULL,
  data_version TEXT NOT NULL,
  manifest_path TEXT NOT NULL,
  manifest_sha256 TEXT NOT NULL,
  artifact_count INTEGER NOT NULL CHECK (artifact_count >= 0),
  total_byte_size BIGINT NOT NULL CHECK (total_byte_size >= 0),
  storage_backend TEXT NOT NULL DEFAULT 'local',
  storage_bucket TEXT,
  storage_prefix TEXT NOT NULL DEFAULT '',
  is_synthetic BOOLEAN NOT NULL DEFAULT TRUE,
  source_mode TEXT NOT NULL DEFAULT 'local-synthetic',
  manifest_json JSONB NOT NULL,
  published_by TEXT NOT NULL DEFAULT 'SYSTEM',
  published_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  verified_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (domain_id, data_version)
);

CREATE INDEX IF NOT EXISTS idx_lake_release_version_domain_published
  ON control.lake_release_version (domain_id, published_at DESC);

CREATE TABLE IF NOT EXISTS control.data_release_pointer_history (
  history_id BIGSERIAL PRIMARY KEY,
  domain_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('PROMOTE', 'ROLLBACK', 'BOOTSTRAP')),
  from_version TEXT,
  to_version TEXT NOT NULL,
  manifest_path TEXT NOT NULL,
  manifest_sha256 TEXT,
  pointer_revision BIGINT NOT NULL,
  switched_by TEXT NOT NULL DEFAULT 'SYSTEM',
  reason TEXT NOT NULL DEFAULT '',
  switched_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_data_release_pointer_history_domain_switched
  ON control.data_release_pointer_history (domain_id, switched_at DESC, history_id DESC);

GRANT SELECT ON control.lake_release_version, control.data_release_pointer_history TO bi_readonly;
GRANT SELECT, INSERT ON control.lake_release_version, control.data_release_pointer_history TO etl_writer;
GRANT USAGE, SELECT ON SEQUENCE control.data_release_pointer_history_history_id_seq TO etl_writer;

REVOKE UPDATE, DELETE, TRUNCATE ON control.lake_release_version, control.data_release_pointer_history FROM bi_readonly, etl_writer;
