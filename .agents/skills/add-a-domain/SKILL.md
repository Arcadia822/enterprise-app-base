---
name: add-a-domain
description: Scaffold and wire a new pluggable business domain under domains/<id> conforming to the enterprise-app-base Domain SPI.
---

# Add a Domain

## When to Use

- Adding a new pluggable business domain under `domains/<id>/` with isolated contracts, API routes, web workbench, and optional ETL pack.
- Do NOT use for shared platform capabilities; edit `packages/*` in `enterprise-app-base` first instead.
- Storage redline: use `EntityTripleStore` only for small prototypes (< 1,000 rows) and dynamic extension attributes; core business entities (> 1,000 rows or requiring multi-filter, sort, join, or FK) MUST use Drizzle PostgreSQL relational tables under `domain_<id>` via `defineDomainEntity`.

## Files to Touch

- `domains/<id>/domain.manifest.json` — domain metadata, `spiVersion`, slices, and warmup tiers.
- `domains/<id>/contracts/` — domain-scoped types and `DomainPermissionsCatalog`.
- `domains/<id>/api/index.ts` and `domains/<id>/api/routes.ts` — backend plugin and `/api/domain/*` handlers.
- `domains/<id>/web/index.tsx` — React workbench plugin registered for `VITE_BI_DOMAIN=<id>`.
- `domains/<id>/etl/pack.py` (optional) — Python ETL pack when the domain ships analytical slices.
- **Forbidden**: never import `domains/<id>/*` from `packages/*`, `apps/*/src/*`, `services/*`, or another domain.

## Exact Steps

1. Generate the starter skeleton (`--minimal` OLTP starter is default; add `--with-analytics` for BI/ETL):
   `bun scripts/scaffold-domain.mjs --domain-id <id> --display-zh "<中文名>" --display-en "<Title>"`
2. Review `domains/<id>/domain.manifest.json` and declare `defaultRoute`, `slices`, and `warmup` tiers.
3. Define domain permissions and data sources in `domains/<id>/contracts/permissions.ts`.
4. Model core business entities with `defineDomainEntity` under `domain_<id>` (keep `EntityTripleStore` for < 1,000-row prototypes or dynamic extension attributes), register routes via `router.typedRoute` in `domains/<id>/api/routes.ts`, and export the plugin in `domains/<id>/api/index.ts`.
5. Build domain UI views in `domains/<id>/web/` using `@local-bi/app-shell/layouts` and `@local-bi/ui-kit` (follow `build-on-app-base`).
6. Add synthetic tests under `domains/<id>/tests/` without committing raw data files (`.parquet`, `.csv`, `.xlsx`).

## Verification Gate

```bash
bun scripts/verify-domain-spi.mjs --domain <id>
pnpm run check:boundaries
VITE_BI_DOMAIN=<id> pnpm run build:web
```
