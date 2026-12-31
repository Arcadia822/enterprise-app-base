# Enterprise app base

Enterprise app base is a domain-agnostic foundation for operational web applications, read-heavy analytics workbenches, and hybrid domains that combine transactional writes with Parquet queries. By default, it runs the `template-demo` reference domain with `DEPLOYMENT_TOPOLOGY=single-node`, memory or file control-plane drivers, local object storage, and mock authentication without Docker.

## Repository layout

| Path | Responsibility |
| --- | --- |
| `apps/api` | HTTP API host mounting platform routes, domain extensions, and `POST /mcp`. |
| `apps/web` | Vite React host loading the active domain from `VITE_BI_DOMAIN`. |
| `apps/status-page` | Standalone availability status page decoupled from `domains/`. |
| `packages/contracts` | Domain SPI contracts, V3 permission types, data engine specs, and event schemas. |
| `packages/data-model` | Enterprise capability profile, identity and directory contracts, workflow contracts, and `DynamicSchemaRegistry`. |
| `packages/logs` | Zero-dependency JSON logger (`@local-bi/logs`) with mandatory secret redaction. |
| `packages/i18n` | Compile-time checked `zh` and `en` translation namespace registry (`@local-bi/i18n`). |
| `packages/ui-kit` | Tokenized Radix UI components and page layouts (`@local-bi/ui-kit`). |
| `packages/bi-shell` | Analytics workbench chrome, permissions studio, and report studio (`@local-bi/bi-shell`). |
| `packages/app-shell` | Domain-facing shell facade and layout exports (`@local-bi/app-shell`). |
| `packages/data-core` | Multi-engine query runtime, `DataEngineRouter`, DuckDB-WASM worker, and server pushdown executor. |
| `packages/analytics-core` | Backward-compatible pass-through re-export of `@local-bi/data-core`. |
| `packages/platform-core` | Auth, org sync, control-plane stores, `EntityTripleStore`, V3 PDP, locks, events, and MCP server. |
| `packages/notifications` | Unified notification providers (Feishu, SMTP, Resend, webhook, console, noop) with SSRF guards. |
| `packages/mcp-bridge` | Local stdio-to-HTTP MCP CLI (`app-mcp-bridge` and legacy alias `bi-mcp-bridge`). |
| `packages/feishu-bitable` | Optional Python Feishu Bitable OpenAPI client and schema binding kit. |
| `services/etl-core` | Format-neutral Python `dlt` ETL kernel, quality gates, and atomic pointer publisher. |
| `services/pipeline` | Pipeline CLI composition root with pluggable operational commands. |
| `domains/_template` | Reference `template-demo` domain with CRUD routes, V3 rules, MCP tools, and ETL pack. |
| `db/migrations` | Additive PostgreSQL migrations for `auth`, `control`, and `cerbos_policies` schemas. |
| `db/domain-migrations` | Additive PostgreSQL migrations for isolated `domain_oltp` tables and grants. |
| `deploy` | Dockerfiles, Nginx configs, and Kustomize manifests for Kubernetes deployments. |

## Run the reference domain locally

Install these prerequisites before starting: **Node.js >= 24**, **`pnpm` 12.16.1**, **`Bun` >= 1.3**, **Python >= 3.13** (`pyproject.toml` supports `>= 3.12`), and **required `uv` >= 0.9**.

1. Install workspace packages and create a local environment file.

	```bash
	pnpm install
	cp .env.example .env
	```

	`pnpm install` links all workspace packages with zero errors, and `.env` sets `BI_ACTIVE_DOMAIN=template-demo`, `VITE_BI_DOMAIN=template-demo`, and `AUTH_PROVIDER=mock`.

2. Start both the API and web workbench together with one command, or run them in separate terminals.

	```bash
	pnpm run dev:all
	```

	To start them separately and inspect the API health and OpenAPI endpoints:

	```bash
	BI_ACTIVE_DOMAIN=template-demo pnpm run dev:api
	curl -s http://127.0.0.1:3001/healthz
	curl -s http://127.0.0.1:3001/api/openapi.json | head -c 200
	```

	`/healthz` returns `{"ok":true,"status":"ok","domainId":"template-demo",...}`. In development, `GET /api/openapi.json` returns an OpenAPI 3.1 JSON document merging platform routes and domain `typedRoute` handlers.

3. If you started the API separately, start the web workbench in a second terminal.

	```bash
	VITE_BI_DOMAIN=template-demo pnpm run dev
	```

	Vite prints the local URL `http://127.0.0.1:3000`. Opening that URL shows the `template-demo` workbench with mock persona login enabled.

4. Optional: start the local Docker stack (PostgreSQL 16 and SeaweedFS S3), run migrations, and seed synthetic fixtures.

	```bash
	pnpm run dev:stack:up
	pnpm run dev:db:migrate
	pnpm run dev:seed
	```

	`dev:stack:up` starts PostgreSQL on `127.0.0.1:5432` and SeaweedFS S3 on `127.0.0.1:8333`. `dev:db:migrate` applies `db/migrations` and `db/domain-migrations` and provisions `app_control_rw` and `app_domain_rw`. `dev:seed` writes synthetic organization, policy, and lake release fixtures.

5. Build production frontend bundles.

	```bash
	VITE_BI_DOMAIN=template-demo pnpm run build:web
	pnpm run build:status-page
	```

	Vite writes the production assets to `apps/web/dist` and `apps/status-page/dist`.

## Create a new domain

The scaffold generator uses `--minimal` (an operational OLTP starter with no ETL or Parquet files) as its default mode. Add `--with-analytics` when a domain needs Python ETL and lakehouse slices, or run an isolated CRM drill in a temporary directory:

```bash
pnpm run scaffold:domain -- --domain-id my-crm --display-en "My CRM" --display-zh "我的 CRM"
pnpm run scaffold:domain -- --domain-id my-bi --display-en "My BI" --display-zh "我的 BI" --with-analytics
node scripts/scaffold-domain.mjs --drill --crm-demo --json
```

## Core capabilities

- **Relational domain CRUD kit.** `defineDomainEntity` in `@local-bi/platform-core` generates PostgreSQL relational repositories (with automatic memory fallback without Docker) for `domain_<id>` tables, including server-side filtering, search, sorting, pagination, optimistic locking (`409 VERSION_CONFLICT`), soft delete, V3 RLS SQL pushdown, transactional outbox events, optional MCP tools, and `router.typedRoute` OpenAPI 3.1 registration. Reserve `EntityTripleStore` for small prototypes (fewer than 1,000 rows) and dynamic extension attributes.
- **Multi-engine data runtime.** `@local-bi/data-core` routes queries through `DataEngineRouter` across `InteractiveDataEngine` (zero-WASM mutable tables), lazy `LocalOlapDataEngine` (browser DuckDB-WASM initialized on first analytical query), and `ServerOlapDataEngine` backed by `POST /api/analytics/query`.
- **Authorization and dual-database isolation.** The native V3 PDP enforces page access, row-level filters, column masks, and action permissions, with optional external Cerbos delegation (`CERBOS_MODE=http`). Runtime database access separates `app_control_rw` (`auth`, `control`, `cerbos_policies`) from `app_domain_rw` (`domain_oltp`), with schema definitions in [packages/platform-core/src/control-plane/schema/](packages/platform-core/src/control-plane/schema/index.ts) and [packages/data-model/](packages/data-model/src/index.ts).
- **Topology-guarded locks and leases.** `packages/platform-core/src/locks/` provides `memory`, `file`, and `postgres` lock providers implementing `DistributedLeaseManager` and `TransactionLockManager`. `assertLockTopologyCompatibility` fails closed when `DEPLOYMENT_TOPOLOGY=multi-replica` receives a single-process or single-host lock driver.
- **Event outbox, inbox SSE, webhooks, and notifications.** `createPlatformEventsSubsystem` wires `control.event_outbox` and `domain_oltp.event_outbox` into `OutboxRelay`, `PlatformEventBus`, `/api/inbox` with `SseHub` (`GET /api/inbox/stream`), inbound webhooks (`POST /api/webhooks/in/:hookId`), and `WebhookEgressDispatcher`. Outbound delivery runs through `@local-bi/notifications`.
- **MCP server and local bridge.** Domains expose read and write tools over Streamable HTTP (`POST /mcp`) with OAuth Device Flow and generated setup guides at `/agent-guide/mcp.md`. Local stdio clients connect through `app-mcp-bridge` (with `bi-mcp-bridge` kept as a legacy alias).
- **Format-neutral ETL.** `services/etl-core` wraps `dlt` (`DltPipelineConfig`) with quality gates, object storage adapters, and atomic release pointers, while keeping `packages/feishu-bitable` optional and isolated from the ETL kernel.

## Verify changes

Run the full foundation verification gate before opening a pull request:

```bash
pnpm run verify:foundation
```

Run targeted checks while iterating:

- `pnpm run typecheck:workspace` runs TypeScript checks across every workspace package.
- `pnpm run test:ts` runs Bun test suites across packages, apps, domains, and scripts.
- `pnpm run test:py` runs Python unit tests across `packages/feishu-bitable`, `services/etl-core`, `services/pipeline`, and domains.
- `pnpm run check:boundaries` runs production leakage checks, Domain SPI verification, `lint:scrollbars`, `lint:single-line-cells`, `lint:ui-layers`, `lint:design-tokens`, `lint:ui-i18n`, `lint:ui-copy-and-nav`, and `audit:cleanliness`.
- `pnpm run lint:ox` and `pnpm run format:check` check linting and formatting with `oxlint` and `oxfmt`.

## Documentation

- **How-to guides:** [Digital employee onboarding](docs/how-to/digital-employees-onboarding.md)
- **Reference:** [Configuration reference](docs/reference/configuration.md), [Domain triple-store reference](docs/reference/domain-triple-store.md), [Data model contracts](packages/data-model/src/index.ts), [Control-plane Drizzle schemas](packages/platform-core/src/control-plane/schema/index.ts)
- **Explanation:** [Platform architecture](docs/explanation/architecture.md)
- **Architecture RFCs and roadmap:** [ESM workflow engine RFC](docs/architecture/esm-workflow-engine-rfc.md), [Next-phase roadmap](docs/architecture/next-phase-roadmap.md)
- **Pilot specification:** [IT Asset Desk pilot requirements](docs/specs/pilot-app-requirements.md)
