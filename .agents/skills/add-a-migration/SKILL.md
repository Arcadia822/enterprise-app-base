---
name: add-a-migration
description: Add an additive, idempotent PostgreSQL migration with least-privilege role grants without modifying historical migration checksums.
---

# Add a Migration

## When to Use

- Adding a new schema, table, index, or grant to the PostgreSQL control plane (`db/migrations/`) or domain OLTP store (`db/domain-migrations/`).
- Do NOT edit already-applied SQL files (`0001..0012` in `db/migrations/` or `0001..0002` in `db/domain-migrations/`); `control.schema_migrations` verifies SHA-256 checksums.

## Files to Touch

- `db/migrations/NNNN_<slug>.sql` — additive control-plane DDL (`auth`, `cerbos_policies`, `control` schemas).
- `db/domain-migrations/NNNN_<slug>.sql` — additive domain OLTP DDL (`domain_oltp` schema).
- Reference `db/migrations/0004_roles_and_grants.sql` and `0010_roles_saved_views_domain_and_normalize_permissions.sql` for least-privilege grants.
- `scripts/dev-db-migrate.mjs` — local PostgreSQL migration runner (uses identical `control.schema_migrations` SHA-256 tracking).
- **Forbidden**: editing historical migrations, granting superuser/DDL to `app_control_rw` or `app_domain_rw`, or putting domain-specific terms in `db/migrations/`.

## Exact Steps

1. Pick the next zero-padded 4-digit sequence number (`NNNN_<slug>.sql`) in `db/migrations/` (control-plane) or `db/domain-migrations/` (`domain_oltp`).
2. Write strictly idempotent DDL (`CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`) so replays are safe.
3. Explicitly grant least-privilege access to `app_control_rw` (control-plane) or `app_domain_rw` (`domain_oltp`) and `REVOKE ALL` cross-role privileges inside a guarded `DO $$` block.
4. Keep `auth.auth_perm_audit_log` strictly append-only (`INSERT`/`SELECT` only; never `UPDATE`/`DELETE`/`TRUNCATE`).
5. Validate locally against the dev stack (`pnpm run dev:db:migrate` or dry-run) and run migration/cbictl tests.

## Verification Gate

```bash
python3 -m unittest -v services/pipeline/tests/test_cbictl.py
bun test packages/platform-core/test
```
