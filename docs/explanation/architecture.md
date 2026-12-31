# Platform architecture

Enterprise app base separates domain business logic from shared platform infrastructure so multiple applications can share one codebase without leaking dependencies across layers. This document explains why five architectural boundaries exist and what trade-offs they make.

## Three-layer UI boundaries and static design lints

The frontend uses three strict dependency layers:

1. **Layer 1 (`packages/ui-kit`):** domain-agnostic Radix components, CSS tokens, and motion tokens.
2. **Layer 2 (`packages/bi-shell` and `packages/app-shell`):** workbench chrome, navigation shells, permissions studio, and layout facades.
3. **Layer 3 (`domains/<domain>/web` and `apps/web`):** domain pages and domain composition roots.

Teams building multiple business domains on a shared UI kit usually suffer slow decay. One developer imports a Radix primitive directly in a domain view, hardcodes `#ffffff` instead of a semantic CSS token, pins `en-US` inside a shared formatter, or invents a long sidebar label that breaks navigation width. Code review catches some of those slips, but reviewers tire out.

Instead of relying on convention, `pnpm run check:boundaries` runs TypeScript AST checks on every commit:

- `lint:ui-layers` (`scripts/check-ui-layers.mjs`) blocks upward imports from `ui-kit`, blocks direct `@local-bi/bi-shell` or `@radix-ui/*` imports from domain web code, forces page layouts through `@local-bi/app-shell/layouts`, and stops browser layers from importing server modules.
- `lint:design-tokens` (`scripts/check-design-tokens.mjs`) rejects raw color literals, raw Tailwind palette classes, hardcoded `z-index >= 10`, and hardcoded non-zero motion durations so themes and reduced-motion preferences stay consistent.
- `lint:ui-i18n` (`scripts/check-ui-i18n.mjs`) blocks hardcoded locale tags in `Intl.*` and `toLocale*` calls inside `packages/ui-kit`.
- `lint:ui-copy-and-nav` (`scripts/check-ui-copy-and-nav.mjs`) rejects marketing filler, internal engineering jargon in user-facing labels, missing navigation icons, duplicate `/permissions` entries, and overly long Chinese sidebar labels.
- `lint:scrollbars` and `lint:single-line-cells` enforce consistent table density and scroll container rules.

The trade-off is upfront strictness. Adding a new interactive control takes an extra step because it belongs in `packages/ui-kit` rather than inside a domain folder. That friction pays off once two or more domains share the base: theme upgrades, locale switches, and layout fixes apply everywhere without per-domain rewrites.

## Dual-database role isolation and bounded data contexts

Platform control-plane tables (`auth.*`, `control.*`, `cerbos_policies.*`) and domain operational tables (`domain_oltp.*`) use separate PostgreSQL roles and separate connection URLs (`CONTROL_PLANE_PG_URL` with `app_control_rw`, and `APP_DOMAIN_DATABASE_URL` with `app_domain_rw`).

Putting session tokens, role assignments, and audit logs behind the same database role as domain CRUD handlers creates a large blast radius. One SQL bug in a domain extension could read `auth.auth_session` or tamper with `control.permissions_policy_config`. Enforcing separation at two layers closes that gap:

- **Database grants:** `db/migrations/0004_roles_and_grants.sql` and `db/domain-migrations/0002_domain_triples_grants.sql` ensure `app_domain_rw` can access only `domain_oltp.*`, while `app_control_rw` cannot touch `domain_oltp.*`. Append-only audit and release history tables revoke `UPDATE`, `DELETE`, and `TRUNCATE` for all runtime roles.
- **Runtime SQL lexer:** `packages/platform-core/src/server/domain-db.ts` parses outgoing domain SQL, rejects references to control schemas or session-mutating commands like `SET ROLE`, and rejects configurations that reuse the control-plane connection URL.

The concrete PostgreSQL table definitions live in [packages/platform-core/src/control-plane/schema/](../../packages/platform-core/src/control-plane/schema/index.ts), and the cross-context contracts and dynamic schema registry live in [packages/data-model/](../../packages/data-model/src/index.ts). Keeping schemas in typed packages instead of repeating table definitions in prose prevents drift between code and documentation.

## Multi-engine query routing in `@local-bi/data-core`

A single query engine handles operational tables and large analytical charts poorly. Loading DuckDB-WASM on an operational CRUD screen adds cold-start latency and memory overhead for a 50-row editable table. Conversely, sending every interactive filter or small chart slice back to a server adds network lag and saturates API pods.

`DataEngineRouter` in `packages/data-core/src/engines/router.ts` solves this by dispatching one `DataQuerySpec` contract across three engines:

- `InteractiveDataEngine` (`scenario: 'interactive'`) runs in memory with an inverted token index and pluggable REST or SSE transport. It loads with zero WASM overhead and handles mutable datasets up to `DEFAULT_INTERACTIVE_MAX_ROWS` (`10,000` rows).
- `LocalOlapDataEngine` (`scenario: 'charting'`) wraps DuckDB-WASM behind a lazy factory. It initializes only on the first analytical query (group-by, pivot, funnel, or time-bucket) and handles datasets within `DEFAULT_LOCAL_MAX_ROWS` (`200,000` rows) and `DEFAULT_LOCAL_WINDOW_DAYS` (`90` days).
- `ServerOlapDataEngine` (`scenario: 'large-olap'`) posts `DataQuerySpec` to `POST /api/analytics/query`, where a server worker pool executes pruned Parquet queries under server-compiled V3 RLS predicates.

This design adds a routing layer and requires maintaining query semantics across three backends. We accept that cost because it lets operational apps stay snappy at 0 ms WASM startup while still giving analysts sub-second local pivots and server pushdown for multi-year history.

## Dual-database transactional outbox, event bus, and inbox SSE

Domain mutations often need to notify users in real time, trigger outbound webhooks, or drive downstream automation. Publishing directly to an in-memory bus or calling an external webhook inside a request handler drops events when a pod crashes and leaks uncommitted state when a database transaction rolls back.

`packages/platform-core/src/events/` applies the transactional outbox pattern across both database boundaries:

- Platform actions write to `control.event_outbox` under `app_control_rw`.
- Domain transactions write to `domain_oltp.event_outbox` under `app_domain_rw`, keeping the dual-DB isolation boundary intact.
- `OutboxRelay` claims pending rows from both outbox stores, retries with backoff up to `max_attempts`, moves persistent failures to `dead_letter`, and publishes to `PlatformEventBus`.
- `PlatformEventBus` enforces consumer idempotency through `control.event_consumer_dedup` before fanning out to the Inbox projector (`control.inbox_items`), `SseHub` (`GET /api/inbox/stream` with `Last-Event-ID` replay, 25-second heartbeats, and PostgreSQL `LISTEN platform_events` for multi-replica fan-out), and `WebhookEgressDispatcher`.
- Inbound webhooks enter at `POST /api/webhooks/in/:hookId`, verify HMAC-SHA256 or bearer credentials, and enqueue into the same outbox.
- Outbound user alerts route through `@local-bi/notifications`, which centralizes SSRF host validation, secret redaction, and retry backoff across Feishu, SMTP, Resend, and webhook providers.

Choosing PostgreSQL for the outbox, leases (`packages/platform-core/src/locks/`), and `LISTEN` fan-out avoids running Kafka or Redis in small and medium deployments. When `DEPLOYMENT_TOPOLOGY=single-node`, the entire subsystem still works with zero Docker containers using in-memory stores. When `DEPLOYMENT_TOPOLOGY=multi-replica`, `assertLockTopologyCompatibility` fails closed unless multi-node PostgreSQL providers are active.

## Format-neutral `dlt` ETL with optional Feishu Bitable

Early analytics foundations often couple ingestion directly to one SaaS API such as Feishu Bitable. That coupling forces every new domain that reads from PostgreSQL, REST APIs, or CSV exports to bypass the pipeline or fork the runner.

`services/etl-core` uses `dlt` (`DltPipelineConfig` in `dlt_engine.py`) behind `SourceProviderRegistry` and `TargetProviderRegistry`, paired with four quality gates (`Gate1SourcesGate` through `Gate4MappingGate`), `ObjectStorageAdapter`, and atomic release pointers in `ControlPlanePointerStore`. When `dlt` is not installed in a minimal test environment, the same provider and gate lifecycle falls back cleanly to Python stdlib execution.

`packages/feishu-bitable` stays an optional extra (`local-bi-etl-core[feishu]`) loaded lazily only when a Feishu source provider runs. `pyproject.toml` enforces this boundary with `importlinter` contracts so `feishu_bitable_kit` never imports `local_bi_etl_core`, `pipeline`, or `domains`, and `local_bi_etl_core` never imports domain packs. Keeping the connector optional adds one indirection layer, but it prevents vendor SDK lock-in and keeps pure-SQL or JSON domains lightweight.
