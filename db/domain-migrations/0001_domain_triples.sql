-- Domain OLTP Triple-Store Schema (strictly isolated from platform auth/control/cerbos_policies schemas)
-- Enables schema-less domain entities and fields with zero per-domain flat table DDL.

CREATE SCHEMA IF NOT EXISTS domain_oltp;

CREATE TABLE IF NOT EXISTS domain_oltp.entity_triples (
  domain_id   TEXT NOT NULL CHECK (domain_id ~ '^[a-z][a-z0-9_-]{0,63}$'),
  entity_type TEXT NOT NULL CHECK (entity_type ~ '^[a-z][a-z0-9_-]{0,63}$'),
  subject_id  TEXT NOT NULL CHECK (char_length(btrim(subject_id)) BETWEEN 1 AND 128),
  predicate   TEXT NOT NULL CHECK (predicate ~ '^[a-z][a-z0-9_]{0,63}$'),
  object_type TEXT NOT NULL CHECK (object_type IN ('text', 'num', 'bool', 'json', 'ref')),
  object_text TEXT,
  object_num  DOUBLE PRECISION,
  object_bool BOOLEAN,
  object_json JSONB,
  object_ref  TEXT,
  version     INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by  TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (domain_id, entity_type, subject_id, predicate),
  CHECK (
    (object_type = 'text' AND object_text IS NOT NULL AND object_num IS NULL AND object_bool IS NULL AND object_json IS NULL AND object_ref IS NULL)
    OR (object_type = 'num' AND object_num IS NOT NULL AND object_text IS NULL AND object_bool IS NULL AND object_json IS NULL AND object_ref IS NULL)
    OR (object_type = 'bool' AND object_bool IS NOT NULL AND object_text IS NULL AND object_num IS NULL AND object_json IS NULL AND object_ref IS NULL)
    OR (object_type = 'json' AND object_json IS NOT NULL AND object_text IS NULL AND object_num IS NULL AND object_bool IS NULL AND object_ref IS NULL)
    OR (object_type = 'ref' AND object_ref IS NOT NULL AND object_text IS NULL AND object_num IS NULL AND object_bool IS NULL AND object_json IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_entity_triples_domain_entity_pred_text
  ON domain_oltp.entity_triples (domain_id, entity_type, predicate, object_text)
  WHERE object_text IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_entity_triples_domain_entity_pred_num
  ON domain_oltp.entity_triples (domain_id, entity_type, predicate, object_num)
  WHERE object_num IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_entity_triples_domain_entity_pred_ref
  ON domain_oltp.entity_triples (domain_id, entity_type, predicate, object_ref)
  WHERE object_ref IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_entity_triples_domain_entity_updated
  ON domain_oltp.entity_triples (domain_id, entity_type, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_entity_triples_domain_entity_subject
  ON domain_oltp.entity_triples (domain_id, entity_type, subject_id);
