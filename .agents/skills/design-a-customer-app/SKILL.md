---
name: design-a-customer-app
description: Decision tree for designing and implementing a custom enterprise application on enterprise-app-base using Drizzle relational tables, standard layouts, V3 permissions, typedRoute OpenAPI APIs, and Golden Path wiring.
---

# Design a customer app

Use this skill before scaffolding or modeling a new customer application on `enterprise-app-base`. It turns customer requirements into concrete choices across storage, page layouts, permissions, API routes, platform integrations, and pre-delivery gates.

## 1. Choose entity storage

Pick one storage mechanism per entity based on row count and query shape:

| Entity profile | Storage choice | Rule |
| --- | --- | --- |
| Core business records (more than 1,000 rows, or needing multi-column filters, sorting, joins, or foreign keys) | Drizzle PostgreSQL relational table under `domain_<id>` via `defineDomainEntity` | Default choice for orders, tickets, assets, CRM accounts, and inventory. |
| Small prototype (fewer than 1,000 rows) or dynamic extension attributes | `EntityTripleStore` (`domain_oltp.entity_triples`) | Do not place high-volume core tables or relational reporting entities in EAV triples. |
| Historical snapshots, pivots, funnels, and read-heavy analytics | Parquet + `dlt` ETL (`services/etl-core`) queried via `LocalOlapDataEngine` or `ServerOlapDataEngine` | Scaffold with `--with-analytics` only when the app needs analytical slices. |

Scaffold operational apps with the default minimal mode (`bun scripts/scaffold-domain.mjs --domain-id <id> --display-zh "<中文名>" --display-en "<Title>"`). Add `--with-analytics` only for BI or ETL workloads.

## 2. Map screens to the 3 standard layouts

Import page layouts from `@local-bi/app-shell/layouts` instead of creating bespoke page shells:

- `DataTablePageLayout`: lists, ledgers, queues, and searchable registries. Keep table cells single-line, render foreign entities through `EntityRefCell`, and use standard `ScrollArea`.
- `EntityDetailPageLayout`: single-record views with header status, breadcrumbs, tabs, and back navigation. Reserve slots for shared `core.*` modules (attachments, comments, linked records) as they ship.
- `InboxPageLayout`: approvals, notifications, and assigned tasks connected to `usePlatformInbox`.

For responsive field or mobile approval screens, keep desktop tables on `DataTablePageLayout` and collapse small screens to card lists once the shared card-stream variant lands.

## 3. Design the V3 permission catalog

Define permissions in `domains/<id>/contracts/permissions.ts` (or `domains/<id>/api/permissions.ts` in minimal domains) conforming to `DomainPermissionsCatalog`:

- Keep the built-in default role (`__default__`) fail-closed with zero permissions.
- Declare explicit page access, action permissions (`create`, `update`, `delete`, `restore`), row-level filter fields (`rlsField`), and masked columns.
- Do not add a duplicate `permissions` item to the domain sidebar navigation. `AppSidebarFooter` already renders the permissions studio entry.

## 4. Standardize APIs with `defineDomainEntity` and `router.typedRoute`

Define relational entities with `defineDomainEntity` from `@local-bi/platform-core` and register routes through `router.typedRoute(...)` so every handler publishes Zod request and response schemas to `GET /api/openapi.json`:

- Push filtering, parameterized search, sorting, soft delete (`deleted_at IS NULL`), pagination, and V3 RLS SQL predicates (`compileV3RlsSql`) down into PostgreSQL. Do not load full tables into Node memory to filter.
- Enable optimistic locking (`expectedVersion`) on mutable entities and return HTTP `409` with `VERSION_CONFLICT` on stale writes.
- Emit transactional outbox events (`emitDomainEvent`) inside the same database transaction as the entity write.
- Use neutral business error codes: `RECORD_NOT_FOUND`, `INVALID_REQUEST`, and `VERSION_CONFLICT`. Remove template-specific codes such as `SLICE_NOT_FOUND` or `INVALID_ADMIN_REQUEST`.
- Keep auth, CSRF origin checks, audit logging, and V3 action guards enabled on all writable routes.

## 5. Wire the Golden Path

Connect new domains to shared platform capabilities instead of building custom clones:

- **Inbox and live updates.** Use `usePlatformInbox` from `@local-bi/app-shell/data`, backed by `GET /api/inbox/stream` SSE and PostgreSQL Outbox.
- **Interactive tables.** Use `InteractiveDataEngine` from `@local-bi/data-core` for zero-WASM mutable tables. Defer `LocalOlapDataEngine` (DuckDB-WASM) until the user opens an analytical view.
- **Deployment profile.** Keep pure OLTP domains free of DuckDB bundles (`slices: []`). On single-database hosts such as Vercel and Neon, opt into multi-schema sharing explicitly with `ALLOW_SHARED_DOMAIN_PG_URL=true` when `APP_DOMAIN_DATABASE_URL` is unset.
- **Planned `core.*` detail slots.** Align new detail pages with Phase 2 shared tables (`core.entity_sequences`, `core.attachments`, `core.comments`, `core.entity_links`) so adoption requires mounting standard slots inside `EntityDetailPageLayout` instead of rewriting tables.

## 6. Run mandatory pre-delivery verification gates

Run these checks before delivering a customer domain:

```bash
bun scripts/verify-domain-spi.mjs --domain <id>
pnpm run check:boundaries
node scripts/audit-base-cleanliness.mjs
VITE_BI_DOMAIN=<id> pnpm run build:web
```

When a change also edits shared code in the 15 base `*/src` directories, verify 0-diff base parity with downstream repositories and run `pnpm run verify:foundation`.
