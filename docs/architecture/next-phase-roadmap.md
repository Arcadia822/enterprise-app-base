# Enterprise App Base Four-Phase Customization Delivery Roadmap

Status: Active planning baseline (aligned with the architecture review report).
Data model contracts: [`packages/data-model/`](../../packages/data-model/src/index.ts).
Control-plane and domain schemas: [`packages/platform-core/src/control-plane/schema/`](../../packages/platform-core/src/control-plane/schema/index.ts).

This roadmap reorganizes the earlier six tracks into four ROI-ordered phases. The goal is to cut single-customer enterprise app delivery (demo environment, permissions, and automated gates) to 3 to 7 days, instead of mixing AI-assisted app delivery with a generic no-code and plugin platform.

## Track re-evaluation

Each original track was re-evaluated against delivery ROI and operational complexity.

| Original track | Decision | Rationale and split |
| --- | --- | --- |
| Track 1: Enterprise Data Model | Split into **1A** (early) and **1B** (deferred) | **1A (Phase 2):** `core.entity_sequences`, `core.attachments`, `core.comments`, and `core.entity_links` appear in almost every customer app and mount as `EntityDetailPageLayout` slots. **1B (Phase 4):** Splitting `auth.*` from `directory.*` touches ~21,000 lines of auth code and 35 historical tables. Short-term apps use nullable `person_id` and a standalone `groups` table until an HRIS order requires the full migration. |
| Track 2: Bitable Write and Sync | Split into **2A** (early) and **2B** (removed) | **2A (Phase 2):** `ObjectStorageAdapter` presigned URLs, `deleteObject`, inline edits, and optimistic-locked batch writes. **2B (removed from near-term):** Online table builders, formula and rollup engines, and TypeScript bidirectional Feishu sync are multi-month work; AI coding updates Drizzle, Zod, and TypeScript schemas in minutes. |
| Track 3: ESM Workflow Engine | Split into **3A** (core priority) and **3B** (order-triggered) | **3A (Phase 3):** `workflow.*` 4-table schema plus a pure TypeScript Workflow Runtime SDK for Git-reviewed modules under `domains/<id>/workflows/*.ts` captures ~90% of workflow value using `tsc`, unit tests, and Git deploys. **3B (Phase 4):** `packages/esm-compiler` (ESLint 9, `vtsls`, `ts-morph`), online IDE, and Windmill cluster wait until a customer contract requires self-service online authoring. |
| Track 4: Service Accounts and API Keys | Retain and pull forward (Phase 2) | Customer deliveries integrate with ERP, MES, OA, and scheduled scripts. Migration `0013_platform_events_and_leases.sql` already reserves the `SERVICE_ACCOUNT` and `AUTOMATION` audit channels. Adding hashed keys, scopes, and rate limits is small and high ROI. |
| Track 5: Multi-Domain and Multi-Tenancy | Defer, order-triggered (Phase 4) | Most custom deliveries run per-customer or on-premises. Early multi-domain aggregation and SaaS RLS raise isolation risk and debugging cost. Enable only when a group portal or multi-tenant SaaS order arrives. |
| Track 6: ZIP Plugin Hot-Loading | Remove from near-term | Import maps, Ed25519 signature verification, release pointers, and PostgreSQL `NOTIFY` multi-replica hot-reload are plugin-marketplace infrastructure. Shared React and UI-kit versions risk runtime white screens, while CI/CD blue-green deploys complete safely in 1 to 2 minutes. |

## Four-phase delivery plan

### Phase 1: Golden Path alignment and Domain CRUD Kit (1 to 2 weeks, current wave)

Goal: lower AI-generated module code from ~3,000 lines to 400 to 600 lines and deploy a new demo environment in under 5 minutes.

- **Golden Path starter.** Split a lightweight `oltp-starter` template (target under 1,000 lines, zero ETL or Parquet) and make `--minimal` the default mode of `scripts/scaffold-domain.mjs`. Wire starter domains to `router.typedRoute` (Zod to OpenAPI 3.1 and typed client), PostgreSQL Outbox, `usePlatformInbox`, and `InteractiveDataEngine`.
- **`defineDomainEntity` Drizzle PostgreSQL CRUD Kit.** Provide a declarative factory in `@local-bi/platform-core` over normalized `domain_<id>` or `domain_oltp` tables with server-side filtering, search, sorting, pagination, optimistic locking (`409 VERSION_CONFLICT`), soft delete and restore, V3 RLS SQL pushdown (`compileV3RlsSql`), transactional outbox writes (`emitDomainEvent`), and optional MCP tools.
- **Lazy DuckDB and single-database deployment profile.** Load DuckDB in `apps/api/src/vercel-handler.ts` only when a domain declares analytical slices (`slices.length > 0`) or `REQUIRE_DUCKDB=true`. Support single-database multi-schema hosts (for example Vercel and Neon) through explicit opt-in `ALLOW_SHARED_DOMAIN_PG_URL=true` when `APP_DOMAIN_DATABASE_URL` is unset.

### Phase 2: High-frequency business bricks and external integration (2 to 3 weeks)

Goal: remove duplicated boilerplate across custom projects for numbering, attachments, comments, imports, exports, and external API auth.

- **Presigned object storage and uploader.** Add `getPresignedUploadUrl`, `getPresignedDownloadUrl`, and `deleteObject` to `ObjectStorageAdapter`, paired with a frontend `FileUploader` component and mobile camera capture.
- **Track 1A shared `core.*` tables and slots.** Ship migrations, APIs, and `EntityDetailPageLayout` slots for `core.entity_sequences` (automatic document numbering), `core.attachments`, `core.comments`, and `core.entity_links`.
- **Operational form, import, export, and mobile primitives.** Add Zod-driven form primitives, `CsvImportDialog` with row-level error display, Chinese CSV and printable ledger export helpers, and automatic mobile card-stream rendering for `DataTablePageLayout`.
- **Track 4 Service Accounts and Scoped API Keys.** Implement non-human `service_account` principals (`person_id = null`), prefixed hashed secrets shown once at creation, key rotation and revocation, scopes, IP allowlists, token-bucket rate limits, and audit attribution on the `SERVICE_ACCOUNT` and `AUTOMATION` channels.

### Phase 3: Code-First lightweight ticket and approval engine (3 to 4 weeks)

Goal: deliver inspection remediation, ITSM, procurement, reimbursement, and asset checkout apps with no extra orchestration cluster.

- **Track 3A `workflow.*` schema and storage.** Ship migrations and stores for the four workflow objects defined in [`packages/data-model/src/workflow.ts`](../../packages/data-model/src/workflow.ts): definitions, work items, approval tasks, and activities.
- **Pure TypeScript Workflow Runtime SDK.** Run Git-reviewed workflow modules under `domains/<id>/workflows/*.ts` with `withEntityLock`, cycle-aware idempotency keys (`${ticketId}:${cycle}:${stepId}:${phase}`), dynamic approval resolution with Zero-HRIS fallback, `onCancel` compensation, SLA lease scanning (`control.distributed_leases`), separation of duties (SoD), and node-level field write controls (FLS).
- **Standard workflow UI.** Provide an approval drawer, multi-cycle timeline, and static progress graph rendered from declarative step definitions, wired to Inbox SSE and `@local-bi/notifications`.

Full design and Stage 3A vs 3B boundaries live in the [ESM workflow engine RFC](./esm-workflow-engine-rfc.md).

### Phase 4: Package distribution and order-triggered platform capabilities (scale-triggered)

Goal: eliminate multi-customer upgrade bottlenecks without paying maintenance costs before demand exists.

- **Private npm distribution (triggered when downstream repos >= 3).** Publish shared base packages to a private registry (for example GitHub Packages) and drop the BI-specific package scope prefix. Customer repositories keep only `domains/<id>` and thin deployment config, retiring 270,000-line full-repo copying and 0-diff directory syncing.
- **Order-triggered Track 3B.** Build `packages/esm-compiler` (ESLint 9, `vtsls`, `ts-morph`), the online workflow editor, isolated untrusted script execution, and the Windmill worker executor only after a contract requires customer self-service online authoring.
- **Order-triggered Track 5.** Add multi-domain API hosting and tenant-level PostgreSQL RLS only for group portals or multi-tenant SaaS orders.
- **Order-triggered Track 1B.** Execute the full `auth.*` and `directory.*` schema split only when complex HRIS sync requirements outgrow nullable `person_id` and standalone `groups`.

## Deprioritized and removed from near-term

These items are intentionally excluded from Phases 1 through 3:

- **Track 6 (ZIP Plugin Hot-Loading).** Excluded because runtime ZIP loading with Import Maps, Ed25519 signing, and `NOTIFY` reloads adds shared-React white-screen risk without improving custom delivery speed over 1 to 2 minute CI/CD blue-green deploys.
- **Track 2B (no-code online table, formula, and rollup builder; TS bidirectional Feishu sync).** Excluded because maintaining a custom formula evaluation engine and bidirectional conflict resolver costs months with low ROI when AI coding modifies Drizzle, Zod, and TypeScript schemas directly in minutes.

## Phase summary

| Phase | Timeframe | Primary deliverables | Trigger |
| --- | --- | --- | --- |
| Phase 1 | 1 to 2 weeks | `oltp-starter`, `--minimal` default, `defineDomainEntity`, lazy DuckDB, single-DB profile | Current wave |
| Phase 2 | 2 to 3 weeks | Presigned storage and `FileUploader`, Track 1A `core.*` slots, forms/CSV/mobile cards, Track 4 API keys | After Phase 1 |
| Phase 3 | 3 to 4 weeks | Track 3A `workflow.*` tables, pure TS Workflow Runtime SDK, approval drawer and timeline | After Phase 2 |
| Phase 4 | Scale-triggered | Private npm packages (repos >= 3), Track 3B, Track 5, Track 1B | Repos >= 3 or signed customer order |
