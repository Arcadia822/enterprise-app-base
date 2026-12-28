---
name: add-a-domain
description: Scaffold and wire a new pluggable business domain under domains/<id> conforming to the enterprise-app-base Domain SPI.
---

# Add a Domain

## When to Use

- Adding a new pluggable business domain under `domains/<id>/` with isolated contracts, API routes, web workbench, and optional ETL pack.
- Do NOT use for shared platform capabilities; edit `packages/*` in `enterprise-app-base` first instead.

## Files to Touch

- `domains/<id>/domain.manifest.json` — domain metadata, `spiVersion`, slices, and warmup tiers.
- `domains/<id>/contracts/` — domain-scoped types and `DomainPermissionsCatalog`.
- `domains/<id>/api/index.ts` and `domains/<id>/api/routes.ts` — backend plugin and `/api/domain/*` handlers.
- `domains/<id>/web/index.tsx` — React workbench plugin registered for `VITE_BI_DOMAIN=<id>`.
- `domains/<id>/etl/pack.py` (optional) — Python ETL pack when the domain ships analytical slices.
- **Forbidden**: never import `domains/<id>/*` from `packages/*`, `apps/*/src/*`, `services/*`, or another domain.

## Exact Steps

1. Generate the starter skeleton from the template:
   `bun scripts/scaffold-domain.mjs --domain-id <id> --display-zh "<中文名>" --display-en "<Title>"`
2. Review `domains/<id>/domain.manifest.json` and declare `defaultRoute`, `slices`, and `warmup` tiers.
3. Define domain permissions and data sources in `domains/<id>/contracts/permissions.ts`.
4. Implement domain API routes in `domains/<id>/api/routes.ts` and export the plugin in `domains/<id>/api/index.ts`.
5. Build domain UI views in `domains/<id>/web/` using `@local-bi/app-shell/layouts` and `@local-bi/ui-kit` (follow `build-on-app-base`).
6. Add synthetic tests under `domains/<id>/tests/` without committing raw data files (`.parquet`, `.csv`, `.xlsx`).

## Verification Gate

```bash
bun scripts/verify-domain-spi.mjs --domain <id>
pnpm run check:boundaries
VITE_BI_DOMAIN=<id> pnpm run build:web
```
