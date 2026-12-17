-- User-scoped saved views with per-scope ordering.

CREATE TABLE IF NOT EXISTS control.saved_views (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  name TEXT NOT NULL,
  config_json JSONB NOT NULL,
  order_index INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_saved_views_user_scope_order
  ON control.saved_views (user_id, scope, order_index ASC, created_at ASC);

GRANT SELECT, INSERT, UPDATE, DELETE ON control.saved_views TO bi_readonly;
GRANT SELECT ON control.saved_views TO etl_writer;
