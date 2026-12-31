# Domain triple-store reference

`@local-bi/platform-core` provides `EntityTripleStore` in `packages/platform-core/src/data/triple-store.ts` for schema-less operational domain CRUD without per-domain flat table DDL.

## Storage selection boundary

`EntityTripleStore` is restricted to small prototypes and dynamic extension attributes.

| Workload | Required storage |
| --- | --- |
| Small prototype (fewer than 1,000 rows) or dynamic extension attributes | `EntityTripleStore` (`domain_oltp.entity_triples`) |
| Core business entity (more than 1,000 rows, or requiring multi-column filtering, sorting, joins, or foreign keys) | Drizzle PostgreSQL relational table under `domain_<id>` via `defineDomainEntity` |

Do not store core transactional tables, high-volume ledgers, or relational reporting entities in `domain_oltp.entity_triples`.

## Storage modes

`EntityTripleStore` reports its active backend via `storageMode`:

| `storageMode` | Implementation | Activation condition |
| --- | --- | --- |
| `pg_triple_store` | `PgTripleStore` | `APP_DOMAIN_DATABASE_URL` is configured with a valid PostgreSQL connection string. |
| `memory_triple` | `MemoryTripleStore` | Default fallback when `APP_DOMAIN_DATABASE_URL` is unset. |

## Migrations and grants

Apply domain migrations to the dedicated domain database configured by `APP_DOMAIN_DATABASE_URL`.

| Migration file | Purpose |
| --- | --- |
| `db/domain-migrations/0001_domain_triples.sql` | Creates schema `domain_oltp`, table `domain_oltp.entity_triples`, value CHECK constraints, and 5 composite indexes. |
| `db/domain-migrations/0002_domain_triples_grants.sql` | Revokes `PUBLIC` access, grants CRUD to `app_domain_rw`, and revokes access from `app_control_rw`, `bi_analytics_ro`, `bi_readonly`, and `etl_writer`. |
| `db/domain-migrations/0003_domain_event_outbox.sql` | Creates `domain_oltp.event_outbox` with exclusive grants to `app_domain_rw`. |

To apply migrations against the local Docker PostgreSQL stack:

```bash
pnpm run dev:db:migrate
```

To apply the triple-store DDL directly with `psql`:

```bash
psql "$APP_DOMAIN_DATABASE_URL" -f db/domain-migrations/0001_domain_triples.sql
psql "$APP_DOMAIN_DATABASE_URL" -f db/domain-migrations/0002_domain_triples_grants.sql
```

`packages/platform-core/src/data/triple-migrations.ts` parses dollar-quoted and standard SQL statements and tracks applied versions under the `domain:` prefix in `control.schema_migrations`.

## Table schema

The table `domain_oltp.entity_triples` has primary key `(domain_id, entity_type, subject_id, predicate)`.

| Column | PostgreSQL type | Constraints |
| --- | --- | --- |
| `domain_id` | `TEXT` | `NOT NULL`, matches `^[a-z][a-z0-9_-]{0,63}$` |
| `entity_type` | `TEXT` | `NOT NULL`, matches `^[a-z][a-z0-9_-]{0,63}$` |
| `subject_id` | `TEXT` | `NOT NULL`, trimmed length 1 to 128 |
| `predicate` | `TEXT` | `NOT NULL`, matches `^[a-z][a-z0-9_]{0,63}$` |
| `object_type` | `TEXT` | `NOT NULL`, one of `text`, `num`, `bool`, `json`, `ref` |
| `object_text` | `TEXT` | Non-null only when `object_type = 'text'` |
| `object_num` | `DOUBLE PRECISION` | Non-null only when `object_type = 'num'` |
| `object_bool` | `BOOLEAN` | Non-null only when `object_type = 'bool'` |
| `object_json` | `JSONB` | Non-null only when `object_type = 'json'` |
| `object_ref` | `TEXT` | Non-null only when `object_type = 'ref'` |
| `version` | `INTEGER` | `NOT NULL DEFAULT 1`, `version >= 1` |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` |
| `updated_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` |
| `updated_by` | `TEXT` | `NOT NULL DEFAULT ''` |

A table-level `CHECK` constraint guarantees that exactly one typed `object_*` column is populated for each row.

### Indexes

| Index name | Columns | Partial predicate |
| --- | --- | --- |
| `idx_entity_triples_domain_entity_pred_text` | `(domain_id, entity_type, predicate, object_text)` | `WHERE object_text IS NOT NULL` |
| `idx_entity_triples_domain_entity_pred_num` | `(domain_id, entity_type, predicate, object_num)` | `WHERE object_num IS NOT NULL` |
| `idx_entity_triples_domain_entity_pred_ref` | `(domain_id, entity_type, predicate, object_ref)` | `WHERE object_ref IS NOT NULL` |
| `idx_entity_triples_domain_entity_updated` | `(domain_id, entity_type, updated_at DESC)` | None |
| `idx_entity_triples_domain_entity_subject` | `(domain_id, entity_type, subject_id)` | None |

## Value encoding and input validation

`triple-store.ts` validates every identifier and value before building parameterized queries. Invalid input throws `TripleStoreValidationError` (`code: 'TRIPLE_VALIDATION_ERROR'`).

- `domain_id` and `entity_type` must match `/^[a-z][a-z0-9_-]{0,63}$/`.
- `predicate` must match `/^[a-z][a-z0-9_]{0,63}$/` and cannot be `__proto__`, `prototype`, or `constructor`.
- `subject_id` must be 1 to 128 characters with no leading whitespace, trailing whitespace, or ASCII control characters (`\u0000` through `\u001f`, `\u007f`).
- `updatedBy` must be at most 128 characters with no control characters.
- `text` values reject embedded NUL bytes (`\u0000`).
- `num` values must be finite numbers (`Number.isFinite`).
- `ref` values use the object wrapper `{ $ref: "<target>" }`.
- Arrays and plain objects without the `$ref` shape encode as `json`.

## Operations and optimistic locking

Every store instance is permanently scoped to one `(domainId, entityType)` pair.

| Method | Behavior |
| --- | --- |
| `createSubject(subjectId, attributes, options)` | Inserts all predicate rows at `version = 1` in one transaction. Throws `TripleStoreConflictError` (`TRIPLE_SUBJECT_EXISTS`) if the subject already exists. |
| `patchSubject(subjectId, patch, options)` | Upserts changed predicates, deletes `unsetPredicates`, and increments `version` atomically. When `expectedVersion` does not match the stored version, throws `TripleStoreConflictError` (`TRIPLE_VERSION_CONFLICT`, mapped to HTTP `409`). |
| `deleteSubject(subjectId, options)` | Deletes all triples for the subject. Checks `expectedVersion` when provided and throws `TripleStoreConflictError` on mismatch. |
| `getSubject(subjectId, options)` | Loads one subject and applies optional `rlsPredicate`. |
| `listSubjects(options)` | Lists subjects with optional `predicates`, `equals`, `limit`, `offset`, and `rlsPredicate`. |
| `queryTriples(filter)` | Returns raw `EntityTriple` rows filtered by subject, predicate, or typed object slot. |

## Control-plane isolation

`packages/platform-core/src/server/domain-db.ts` enforces strict separation between domain OLTP and control-plane schemas at runtime and database role level:

- `APP_DOMAIN_DATABASE_URL` cannot reuse `CONTROL_PLANE_PG_URL` or connect as `app_control_rw`.
- The SQL lexer in `domain-db.ts` strips comments and string literals, rejects Unicode escape syntax (`U&'...'`) and unterminated tokens, and throws `DomainDbAccessDeniedError` (`code: 'FORBIDDEN'`) if any query references `auth`, `control`, `cerbos_policies`, protected platform tables, or session mutation commands (`SET ROLE`, `SET search_path`, `set_config`).
- Database grants in `0002_domain_triples_grants.sql` restrict `domain_oltp.entity_triples` exclusively to `app_domain_rw`.

## Template and CRM starter routes

`domains/_template` and `scripts/scaffold-domain.mjs --crm-demo` wire `EntityTripleStore` to these domain API routes:

- `GET`, `POST`, `PATCH`, and `DELETE` on `/api/domain/records`
- `GET /api/domain/records/:id/triples`
- `GET`, `POST`, `PATCH`, and `DELETE` on `/api/domain/accounts` (CRM demo)

All writable domain routes inherit session authentication, CSRF origin validation, audit logging, and V3 action and row-level authorization from `ApiDomainExtension.registerRoutes`.
