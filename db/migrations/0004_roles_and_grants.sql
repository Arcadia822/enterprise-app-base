-- Idempotent database roles and least-privilege grants.
-- Audit log table is strictly append-only for runtime roles (no UPDATE/DELETE/TRUNCATE).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bi_readonly') THEN
    CREATE ROLE bi_readonly NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'etl_writer') THEN
    CREATE ROLE etl_writer NOLOGIN;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA auth, cerbos_policies, control TO bi_readonly;
GRANT SELECT ON ALL TABLES IN SCHEMA auth, cerbos_policies, control TO bi_readonly;
GRANT INSERT, UPDATE ON auth.auth_session, auth.auth_device_code TO bi_readonly;
GRANT INSERT ON auth.auth_perm_audit_log TO bi_readonly;
GRANT USAGE, SELECT ON SEQUENCE auth.auth_perm_audit_log_audit_id_seq TO bi_readonly;

GRANT USAGE ON SCHEMA auth, control TO etl_writer;
GRANT SELECT ON auth.org_department, auth.org_user, auth.org_sync_cursor, auth.org_event_dedup TO etl_writer;
GRANT SELECT, INSERT, UPDATE ON
  control.etl_field_binding,
  control.data_release_pointer,
  control.etl_batch_audit,
  control.daily_report_archive
  TO etl_writer;
GRANT USAGE, SELECT ON SEQUENCE control.daily_report_archive_report_id_seq TO etl_writer;

REVOKE UPDATE, DELETE, TRUNCATE ON auth.auth_perm_audit_log FROM bi_readonly, etl_writer;
