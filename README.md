# Enterprise App Base

A 100% domain-agnostic, modular enterprise application and analytics foundation.
Build read-heavy analytics workbenches, writable operational apps, or hybrid BI + CRUD domains on top of a shared platform core, V3 policy authorization, DuckDB-WASM query runtime, Streamable HTTP + stdio MCP tooling, and Kubernetes/Docker deployment assets.

## Architecture

| Layer | Path | Responsibility |
| --- | --- | --- |
| **Contracts & SPI** | `packages/contracts` | 3-Tier Domain SPI (`domain.manifest.json`, `BiDomainPlugin` / `CoreAppDomainPlugin`, `ApiDomainExtension`, V3 permissions, writable domain routes & MCP tool contracts). |
| **Structured Logging** | `packages/logs` | Zero-dependency JSON logger (`@local-bi/logs`) with child bindings, log levels, fail-safe serialization, and mandatory secret/PII redaction. |
| **Platform Core** | `packages/platform-core` | Auth & SSO (mock, OIDC, Feishu OAuth/H5), org directory sync, control-plane stores (memory / file / PostgreSQL), universal PostgreSQL & in-memory Triple-Store (`EntityTripleStore`), native V3 PDP + optional Cerbos ABAC, generic SQL/JS RLS compiler, writable domain route dispatcher, saved views, report routines + lease locks, Streamable HTTP MCP server, and Agent Guide generator. |
| **Analytics Core** | `packages/analytics-core` | DuckDB-WASM worker engine, progressive wave slice loader, server-side slice pruner, integrity checks, query compiler, and cache/purge coordination. |
| **UI Kit & Shells** | `packages/ui-kit`, `packages/bi-shell`, `packages/app-shell` | Accessible Radix-based design system (`ui-kit`), workbench chrome, V3 permissions studio & simulator, report studio, and domain-neutral app shell. |
| **MCP Bridge** | `packages/mcp-bridge` | Local stdio-to-HTTP MCP bridge CLI (`bi-mcp-bridge`) with Device Flow login, `0600` credential persistence, and silent token refresh. |
| **Ingestion & ETL Core** | `packages/feishu-bitable`, `services/etl-core`, `services/pipeline` | Generic upstream source SDK, immutable Parquet lakehouse publisher, quality gates, incremental watermarks, 3-tier warmup orchestrator, and auto-discovering pipeline composition root. |
| **Host Applications** | `apps/api`, `apps/web`, `apps/status-page` | Thin API server, Vite SPA host (auto-discovering domains via `BI_ACTIVE_DOMAIN` / `VITE_BI_DOMAIN`, defaulting to `template-demo`), and zero-domain standalone availability status page. |
| **Reference Domain** | `domains/_template` | Working `template-demo` reference domain demonstrating writable CRUD routes, V3 permissions, 10 Starter MCP tools, analytics slices, and Python ETL pack. |
| **Database & Deployment** | `db/migrations`, `db/domain-migrations`, `policies/cerbos`, `deploy`, `scripts/cbictl` | Control-plane PostgreSQL migrations (`db/migrations`), isolated domain OLTP Triple-Store migrations (`db/domain-migrations`), optional Cerbos policies, Dockerfiles, Kustomize base/overlays/blue-green manifests, and K3s operations CLI. |

## Quickstart

### 1. Install Dependencies

Requires Node.js >= 20, `pnpm`, `bun`, and Python 3.12+.

```bash
pnpm install
cp .env.example .env
```

`.env.example` defaults both `BI_ACTIVE_DOMAIN` and `VITE_BI_DOMAIN` to `template-demo` with local mock authentication enabled for development.

### 2. Run the Reference Domain (`template-demo`)

Start the API and Web workbench in separate terminals:

```bash
# Terminal 1: API server (default http://127.0.0.1:3001)
BI_ACTIVE_DOMAIN=template-demo pnpm run dev:api

# Terminal 2: Web SPA (default http://127.0.0.1:3000)
VITE_BI_DOMAIN=template-demo pnpm run dev
```

Build production web and status-page bundles:

```bash
VITE_BI_DOMAIN=template-demo pnpm run build:web
pnpm run build:status-page
```

### 3. Scaffold a New Domain Pack

Use `scripts/scaffold-domain.mjs` to bootstrap a compliant domain package under `domains/<domain-id>` or run an isolated end-to-end CRM writable-app drill:

```bash
# Run an isolated writable CRM domain drill (cleans up temp workspace automatically)
node scripts/scaffold-domain.mjs --drill --crm-demo --json

# Create a new domain pack in this workspace
pnpm run scaffold:domain -- --domain-id my-crm --display-en "My CRM" --display-zh "我的 CRM"
```

### 4. Standalone Status Page (`apps/status-page`)

`apps/status-page` is completely decoupled from `domains/` and monitors `/healthz` / `/readyz` endpoints configured via `status-config.json`:

```bash
pnpm --filter @local-bi/status-page dev
pnpm run build:status-page
```

## V3 Permissions, Writable Routes & MCP

- **V3 Policy Authorization**: Native V3 PDP evaluates page access, row-level filters (generic SQL & JS RLS compiler supporting string, number, boolean, date, array, and org-tree operators), column masks, and action permissions out of the box, with optional Cerbos PDP delegation (`CERBOS_MODE=http`).
- **Writable Domain Routes**: Domains register typed read/write HTTP handlers via `ApiDomainExtension.registerRoutes` backed by `EntityTripleStore` (`PgTripleStore` via `APP_DOMAIN_DATABASE_URL` or automatic `MemoryTripleStore` fallback), automatically protected by session auth, CSRF origin validation, audit logging, and V3 action + row-level guards.
- **MCP Server & Bridge**: Every domain can expose read-only or write-scoped MCP tools over Streamable HTTP (`POST /mcp`) with OAuth Device Flow authentication and human-readable setup instructions at `/agent-guide/mcp.md`. Local stdio MCP hosts connect through `packages/mcp-bridge` (`bi-mcp-bridge`).

## Universal PostgreSQL Triple-Store (Zero-DDL Domain CRUD)

New operational domains and custom fields do **not** need hand-written flat table DDL. `@local-bi/platform-core` provides a unified `EntityTripleStore` abstraction (`PgTripleStore` + `MemoryTripleStore`) backed by a single isolated domain OLTP table:

- **Migration Path**: Apply [`db/domain-migrations/0001_domain_triples.sql`](db/domain-migrations/0001_domain_triples.sql) to the dedicated domain database configured via `APP_DOMAIN_DATABASE_URL`:
  ```bash
  psql "$APP_DOMAIN_DATABASE_URL" -f db/domain-migrations/0001_domain_triples.sql
  ```
- **Strict Control-Plane Isolation**: The table lives in `domain_oltp.entity_triples`, completely separated from control-plane schemas (`auth`, `control`, `cerbos_policies`) and enforced by `domain-db.ts` SQL table guards.
- **Schema & Typing**: Primary key `(domain_id, entity_type, subject_id, predicate)` with typed value slots (`object_type` in `text | num | bool | json | ref`, `object_text`, `object_num`, `object_bool`, `object_json`, `object_ref`), optimistic locking `version`, audit columns (`created_at`, `updated_at`, `updated_by`), and composite indexes on `(domain_id, entity_type, predicate, object_text)`, `(domain_id, entity_type, predicate, object_ref)`, and `(domain_id, entity_type, updated_at DESC)`.
- **Security & Concurrency**:
  - Strict regex validation on every predicate (`/^[a-z][a-z0-9_]{0,63}$/`, blocking SQL injection and prototype keys) and fully parameterized queries.
  - Hard `(domain_id, entity_type)` scoping on every read/write/delete.
  - Transactional `createSubject`, `patchSubject`, and `deleteSubject` with `expectedVersion` optimistic locking (`409 CONFLICT` on stale writes) and generic V3 RLS row predicates.
- **CRM Starter & Template Reuse**: Both `domains/_template` and `scripts/scaffold-domain.mjs --crm-demo` wire `GET/POST/PATCH/DELETE /api/domain/records` (plus `/api/domain/accounts*` for CRM and `GET /api/domain/records/:id/triples`), writable MCP tools, and `@local-bi/app-shell` CRUD views directly onto `EntityTripleStore`, reporting `storageMode: "pg_triple_store"` when `APP_DOMAIN_DATABASE_URL` is configured or `"memory_triple"` otherwise.

## Verification & Guardrails

```bash
# Workspace TypeScript typecheck
pnpm run typecheck:workspace

# TypeScript test suites (contracts, logs, analytics, platform, shells, mcp-bridge, ui-kit, api, status-page, domains, scripts)
pnpm run test:ts

# Python ETL & SPI test suites
pnpm run test:py

# Architectural boundaries, 3-Tier SPI conformance, scrollbar lint, and cleanliness audit
pnpm run check:boundaries

# Standalone cleanliness audit gate
pnpm run audit:cleanliness

# Full foundation verification
pnpm run verify:foundation
```
