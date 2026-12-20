-- Idempotent least-privilege grants for domain_oltp.entity_triples.
-- Grants USAGE on schema domain_oltp and CRUD on domain_oltp.entity_triples exclusively to app_domain_rw,
-- keeping platform control/analytics/ETL runtime roles isolated from domain OLTP tables.

REVOKE ALL PRIVILEGES ON SCHEMA domain_oltp FROM PUBLIC;
REVOKE ALL PRIVILEGES ON domain_oltp.entity_triples FROM PUBLIC;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_domain_rw') THEN
    CREATE ROLE app_domain_rw NOLOGIN;
  END IF;
  GRANT USAGE ON SCHEMA domain_oltp TO app_domain_rw;
  GRANT SELECT, INSERT, UPDATE, DELETE ON domain_oltp.entity_triples TO app_domain_rw;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_control_rw') THEN
    REVOKE ALL PRIVILEGES ON domain_oltp.entity_triples FROM app_control_rw;
    REVOKE ALL PRIVILEGES ON SCHEMA domain_oltp FROM app_control_rw;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bi_analytics_ro') THEN
    REVOKE ALL PRIVILEGES ON domain_oltp.entity_triples FROM bi_analytics_ro;
    REVOKE ALL PRIVILEGES ON SCHEMA domain_oltp FROM bi_analytics_ro;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bi_readonly') THEN
    REVOKE ALL PRIVILEGES ON domain_oltp.entity_triples FROM bi_readonly;
    REVOKE ALL PRIVILEGES ON SCHEMA domain_oltp FROM bi_readonly;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'etl_writer') THEN
    REVOKE ALL PRIVILEGES ON domain_oltp.entity_triples FROM etl_writer;
    REVOKE ALL PRIVILEGES ON SCHEMA domain_oltp FROM etl_writer;
  END IF;
END
$$;
