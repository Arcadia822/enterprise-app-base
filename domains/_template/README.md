# Starter domain template (`domains/_template`)

This directory is the reference universal application template (`contracts`, `policies`, `api`, `web`, optional `etl`) for onboarding a new writable OLTP or BI domain onto `@local-bi/app-shell` and `@local-bi/platform-core` without putting domain logic in `packages/*` or `services/etl-core/*`.

## Directory layout

- `domain.manifest.json`: defines domain identity (`domainId`, `status`, `spiVersion`, `defaultRoute`, and optional `slices`).
- `contracts/index.ts`: defines `SliceDescriptor[]`, `ColumnWhitelist`, and sample department constants.
- `contracts/permissions.ts`: defines the V3 `DomainPermissionsCatalog` with a 4-level `org_hierarchy` tree, `headerBindings`, and `read/create/update/delete` `DataSourceAction` capabilities driven by the platform's built-in generic V3 RLS SQL+JS compiler (zero custom RLS evaluator hooks).
- `policies/index.ts` and `policies/cerbos/resource_policies/ledger_row.yaml`: optional declarative Cerbos policies.
- `api/`:
  - `records-store.ts`: zero-Parquet OLTP record store powered by `@local-bi/platform-core` `EntityTripleStore` (`PgTripleStore` via `APP_DOMAIN_DATABASE_URL` & `db/domain-migrations/0001_domain_triples.sql`, or automatic `MemoryTripleStore` fallback, reporting `storageMode: "pg_triple_store" | "memory_triple"` with optimistic locking `version`) + generic V3 RLS filtering via `@local-bi/contracts`.
  - `routes.ts`: controlled writable business HTTP routes (`GET/POST/PATCH/DELETE /api/domain/records` + `GET /api/domain/records/:id/triples`, with `?expected_version=` / `expected_version` optimistic locking `409`) mounted via `ApiDomainExtension.registerRoutes(router, ctx)` with platform auth, CSRF, V3 `DataSourceAction`, generic V3 RLS, and audit logging.
  - `mcp-tools.ts`: read-only (`readOnly: true`) and writable (`readOnly: false` requiring `mcp:write` scope + V3 write action + audit log + optional `expected_version`) MCP tools (`query_template_summary`, `list_template_records`, `create_template_record`, `update_template_record`, `delete_template_record`).
  - `index.ts`: exports `templateApiExtension` and `createTemplateApiExtension` with zero custom RLS hooks.
- `web/`:
  - `index.tsx`: exports `templateWebPlugin` (`CoreAppDomainPlugin`) mounted declaratively onto `@local-bi/app-shell` (`shell.routes` + `supportsMcpWrite: true`, zero `renderApp` bypass), giving out-of-the-box Login, `/device` MCP write authorization UX, `SettingsModal`, `AgentAccessDialog`, full V3 `AppPermissionsPage` (`RuleStudioEditor` + `EffectivePermissionsSimulator`), and `FilterBar` / `DisplayMenu` CRUD pages.
  - `TemplateWorkbenchPages.tsx` & `TemplateWorkbench.module.css`: Overview, Writable Records CRUD (`FilterBar` + `DisplayMenu` + `/api/domain/records`), V3 Permissions, and Query Preview pages.
- `etl/`: optional synthetic ETL pack (`TemplateDomainPack`) for BI domains. Non-BI OLTP domains scaffolded with `--minimal` require zero Parquet and zero ETL.
- `tests/`: TypeScript SPI, MCP, writable Triple-Store routes, and `@local-bi/app-shell` tests (`template-spi.test.ts`, `cbi77-template-starter-mcp.test.ts`, `cbi121-template-writable-app.test.ts`) and Python ETL tests (`test_template_etl.py`).

## Onboarding a new domain

1. Scaffold a new full or non-BI minimal writable domain:
   ```bash
   pnpm run scaffold:domain -- --id <new-domain>
   pnpm run scaffold:domain -- --id <new-crm-app> --minimal
   ```
2. Run the end-to-end non-BI writable CRM demo drill:
   ```bash
   pnpm run scaffold:domain -- --drill --minimal --domain-id crm-demo --json
   ```
3. Run SPI, boundary, and foundation checks:
   ```bash
   pnpm run verify:spi
   pnpm run verify:foundation
   ```
