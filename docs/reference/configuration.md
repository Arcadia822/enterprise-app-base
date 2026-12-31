# Configuration reference

This reference lists environment variables parsed by `apps/api`, `apps/web`, `packages/platform-core`, `packages/mcp-bridge`, `services/etl-core`, and `services/pipeline`. Copy `.env.example` to `.env` for local defaults.

## Runtime and domain selection

| Variable | Default | Accepted values and notes |
| --- | --- | --- |
| `APP_ENV` | `development` | Runtime environment (`development`, `preview`, `production`). Fallbacks: `VERCEL_ENV`, `NODE_ENV`. |
| `BI_ACTIVE_DOMAIN` | `template-demo` | Active domain ID loaded by `apps/api`. Config aliases: `APP_DOMAIN_ID`, `BI_DOMAIN`. |
| `VITE_BI_DOMAIN` | `template-demo` | Active domain ID loaded by `apps/web` at dev and build time. |
| `API_PORT` | `3001` | HTTP port bound by `apps/api`. |
| `WEB_PORT` | `3000` | Dev server port bound by `apps/web`. |
| `LAKE_ROOT` | `.local-lake` | Local directory for file control-plane state and local object storage. |
| `APP_FEATURE_*` | Domain manifest default | Boolean overrides for `AI`, `PERMISSIONS`, `REPORTS`, `SAVED_VIEWS`, `ANALYTICS`, `ORG_DIRECTORY`, `DCDN`, `PRIVACY_MASK`, and `NOTIFICATIONS`. |

## Deployment topology and driver compatibility

`DEPLOYMENT_TOPOLOGY` controls the fail-closed topology guard in `packages/platform-core/src/locks/types.ts` (`resolveDeploymentTopology` and `assertLockTopologyCompatibility`).

| `DEPLOYMENT_TOPOLOGY` | Accepted aliases | Permitted lock `topologyScope` values |
| --- | --- | --- |
| `single-node` (default) | `single_node`, `single`, empty | `single-process`, `single-host`, `multi-node` |
| `multi-replica` | `multi_replica`, `multi-node` | `multi-node` only; throws `LockTopologyIncompatibleError` otherwise |

### Lock driver topology matrix

| Lock driver | Implementation | `topologyScope` | Compatible with `single-node` | Compatible with `multi-replica` |
| --- | --- | --- | --- | --- |
| `memory` | `MemoryLockManager` | `single-process` | Yes | No (fail closed) |
| `file` | `FileLockManager` | `single-host` | Yes | No (fail closed) |
| `postgres` | `PostgresLockManager` | `multi-node` | Yes | Yes |

### Control-plane, domain OLTP, and object storage drivers

| Variable | Default | Accepted values and notes |
| --- | --- | --- |
| `CONTROL_PLANE_DRIVER` | `memory` | `memory` (single-process), `file` (single-host JSON at `CONTROL_PLANE_STATE_PATH`), or `postgres` (multi-node via `CONTROL_PLANE_PG_URL`). |
| `CONTROL_PLANE_PG_URL` | Empty | Least-privilege runtime PostgreSQL URL (`app_control_rw`). Required when `CONTROL_PLANE_DRIVER=postgres`. |
| `CONTROL_PLANE_ADMIN_PG_URL` | Empty | Privileged migration URL used only by release migration jobs (`MIGRATION_DATABASE_URL` alias). Never pass to runtime API pods. |
| `CONTROL_PLANE_STATE_PATH` | `<LAKE_ROOT>/_platform/control-plane-state.json` | Atomic JSON state path when `CONTROL_PLANE_DRIVER=file`. |
| `APP_DOMAIN_DATABASE_URL` | Empty | Least-privilege PostgreSQL URL (`app_domain_rw`) for `domain_oltp.*`. Must differ from `CONTROL_PLANE_PG_URL`. |
| `OBJECT_STORAGE_DRIVER` | `local` | `local` or `memory` (single-node), or `s3`, `oss`, `tos` (multi-replica shared object storage). Alias: `APP_PROVIDER_STORAGE`. |
| `OBJECT_STORAGE_ENDPOINT` | Empty | HTTP or HTTPS endpoint for `s3`, `oss`, or `tos`. |
| `OBJECT_STORAGE_BUCKET` | Empty | Target bucket name for `s3`, `oss`, or `tos`. |
| `OBJECT_STORAGE_REGION` | `us-east-1` | Region identifier for request signing. |
| `OBJECT_STORAGE_ADDRESSING_STYLE` | `auto` | `auto`, `virtual-hosted`, or `path`. |
| `OBJECT_STORAGE_SIGNING_PROTOCOL` | `aws4` | `aws4` (S3 and TOS) or `oss4` (Aliyun OSS). |
| `OBJECT_STORAGE_SIGNING_SERVICE` | `s3` | `s3`, `oss`, or `tos`. |
| `OBJECT_STORAGE_ALLOW_INSECURE_HTTP` | `false` | Set `true` only for loopback local dev stacks such as SeaweedFS (`127.0.0.1:8333`). |

## Authentication and organization sync

| Variable | Default | Accepted values and notes |
| --- | --- | --- |
| `AUTH_PROVIDER` | `mock` | `mock`, `feishu`, or `oidc`. Alias: `APP_PROVIDER_SSO`. |
| `AUTH_ALLOW_MOCK_LOGIN` | Unset | Defaults to `false` when `NODE_ENV=production`. |
| `AUTH_SESSION_SECRET` | Empty | Must be at least 32 bytes for `oidc`, `feishu`, or production deployments. |
| `COOKIE_SECURE` | `false` | Set `true` behind HTTPS termination. |
| `AUTH_ALLOWED_ORIGINS` | Localhost dev origins | Comma-separated scheme, host, and optional port allowlist for CSRF and OAuth callback checks. |
| `AUTH_JWT_TTL_SECONDS` | `300` | Short-lived access token lifetime in seconds. |
| `AUTH_SESSION_TTL_SECONDS` | `604800` | Browser session lifetime in seconds (7 days). |
| `FEISHU_APP_ID`, `FEISHU_APP_SECRET` | Empty | Required when `AUTH_PROVIDER=feishu`. |
| `FEISHU_REDIRECT_URI` | `http://localhost:3000/api/auth/feishu/callback` | OAuth redirect URI registered with Feishu. |
| `FEISHU_USER_ID_TYPE` | `union_id` | `union_id` or `open_id`. |
| `FEISHU_ADMIN_SUBJECT_IDS`, `FEISHU_ADMIN_EMAILS` | Empty | Comma-separated admin identities granted `platform_admin`. |
| `ORG_SYNC_SNAPSHOT_PATH` | Empty | Local org snapshot file for directory sync. |
| `ORG_SYNC_CB_MAX_RATIO` | `0.1` | Circuit breaker maximum deletion ratio (`0` to `1`). |
| `ORG_SYNC_CB_MIN_BASELINE` | `10` | Minimum baseline user count before the org-sync circuit breaker triggers. |

## Authorization and Cerbos PDP

`packages/platform-core/src/cerbos/config.ts` resolves policy engine configuration with fail-closed validation.

| Variable | Default | Accepted values and notes |
| --- | --- | --- |
| `CERBOS_MODE` | `v3` (`.env.example` sets legacy `local`) | `v3`, `disabled`, legacy `local` (all use the built-in V3 PDP), or `http` (delegates to an external Cerbos server). |
| `CERBOS_HTTP_URL` | Empty | External Cerbos base URL (`http` or `https`). Required when `CERBOS_MODE=http`. Legacy alias: `CERBOS_ENDPOINT`. |
| `CERBOS_TIMEOUT_MS` | `2000` | Positive integer timeout in milliseconds for Cerbos HTTP calls. |
| `CERBOS_RUNTIME_ENV` | `dev` | `dev`, `ops-staging`, or `production`. |
| `CERBOS_ADMIN_USER`, `CERBOS_ADMIN_PASS` | Empty | Must be set together if Cerbos Admin API Basic Auth is enabled. |

## MCP server and `app-mcp-bridge`

### Server runtime (`apps/api`)

| Variable | Default | Notes |
| --- | --- | --- |
| `MCP_ALLOWED_CLIENT_IDS` | `app-mcp-cli,bi-mcp-cli,claude-desktop-mcp,local-mcp-agent` | Comma-separated OAuth Device Flow client IDs accepted by `POST /mcp`. |
| `MCP_DEVICE_CODE_TTL_SECONDS` | `600` | Device authorization code TTL in seconds. |
| `MCP_DEVICE_POLL_INTERVAL_SECONDS` | `5` | Minimum client poll interval in seconds. |
| `MCP_JWT_TTL_SECONDS` | `900` | MCP access token TTL in seconds. |
| `MCP_SESSION_TTL_SECONDS` | `2592000` | MCP refresh session TTL in seconds (30 days). |
| `MCP_MAX_ROWS_PER_CALL` | `200` | Maximum rows returned by a single MCP query tool invocation. |

### Local stdio bridge (`packages/mcp-bridge`)

`app-mcp-bridge` reads canonical `APP_MCP_*` variables first and falls back to legacy `BI_MCP_*` variables.

| Canonical variable | Legacy fallback | CLI flag and default |
| --- | --- | --- |
| `APP_MCP_ORIGIN` (alias `APP_MCP_URL`) | `BI_MCP_URL` | `--url <origin>` |
| `APP_MCP_CLIENT_ID` (alias `APP_MCP_CLIENT_NAME`) | `BI_MCP_CLIENT_NAME` | `--client-name <name>`, default `app-mcp-cli` |
| `APP_MCP_SCOPE` | `BI_MCP_SCOPE` | `--scope <scope>`, default `mcp:read offline_access` |
| `APP_MCP_ALLOW_WRITE` | `BI_MCP_ALLOW_WRITE` | `--allow-write`, set `true` or `1` to request `mcp:write` |
| `APP_MCP_CREDENTIALS_PATH` (alias `APP_MCP_AUTH_FILE`) | `BI_MCP_AUTH_FILE` | `--auth-file <path>`, stored with mode `0600` |

## ETL pipeline plugins, schedule windows, and edge topology

### Pipeline CLI plugin selection (`services/pipeline`)

`create_default_plugin_registry` in `services/pipeline/src/pipeline/plugins/__init__.py` mounts optional operational plugins on top of base commands (`status`, `run`, `run-local`, `validate-source`, `publish`, `swap-pointer`, `rollback`, `rollback-drill`).

| `ETL_PIPELINE_PLUGINS` value | Mounted optional plugins |
| --- | --- |
| Unset or `all` | `org-reconcile`, `daily-scheduler`, and `warmup` |
| `none`, `minimal`, or `base` | None (base ETL commands only) |
| Comma-separated IDs (example: `org-reconcile,warmup`) | Only the listed plugin IDs |

### `ScheduleWindowConfig` (`services/etl-core`)

`ScheduleWindowConfig.from_env` in `services/etl-core/src/local_bi_etl_core/scheduler.py` validates batch windows fail-closed.

| Variable | Default | Notes |
| --- | --- | --- |
| `ETL_SCHEDULE_TIMEZONE` | `Asia/Shanghai` | IANA timezone name or `+08:00`. |
| `ETL_SCHEDULE_WINDOW_ID` | `1900` | Logical window identifier. |
| `ETL_SCHEDULE_BATCH_START` | `19:00` | Batch start clock (`HH:MM`). |
| `ETL_SCHEDULE_REPORT_DISPATCH` | `19:00` | Report dispatch clock (`HH:MM`). |
| `ETL_SCHEDULE_ALLOWED_START` | `19:00` (or `00:00` if batch start is not in hour 19) | Earliest permitted execution clock (`HH:MM`). |
| `ETL_SCHEDULE_ALLOWED_END` | `19:59` (or `23:59` if dispatch is not in hour 19) | Latest permitted execution clock (`HH:MM`). |
| `ETL_LOCK_TTL_SECONDS` | `3600` | Scheduler lease TTL in seconds. |

### `EdgeTopologyConfig` and DCDN (`services/etl-core`)

`EdgeTopologyConfig.from_env` in `services/etl-core/src/local_bi_etl_core/warmup.py` merges built-in regional POP presets with custom JSON presets.

| Variable | Default | Notes |
| --- | --- | --- |
| `ETL_EDGE_POP_PRESETS_JSON` | Empty | JSON object mapping preset names to non-empty region arrays. Fallback: `DCDN_POP_PRESETS_JSON`. |
| `DCDN_EDGE_CACHE_ENABLED` | `false` | Enables edge slice cache headers and routing. |
| `DCDN_SLICE_PATH_STYLE` | `domain_first` | `domain_first` or `version_prefix`. |
| `DCDN_ENFORCE_ACTIVE_VERSION` | `false` | Rejects requests for non-active lake versions when `true`. |
| `DCDN_WARMUP_BASE_URL` | Empty | Target origin base URL for 3-tier slice pre-warming. |
| `DCDN_WARMUP_REGIONS` | `default` | Comma-separated preset names or region codes. |

## Notifications, AI gateway, and observability

| Variable | Default | Notes |
| --- | --- | --- |
| `NOTIFICATION_PROVIDER` | Registry default | Alias: `APP_PROVIDER_NOTIFICATIONS`. Supports `feishu`, `smtp`, `resend`, `webhook`, `console`, `noop`. |
| `REPORT_DELIVERY_MODE` | `dry-run` | Controls report dispatch behavior alongside `REPORT_WEBHOOK_URL` and `REPORT_FEISHU_RECEIVE_ID`. |
| `REPORT_AI_BASE_URL`, `REPORT_AI_MODEL`, `REPORT_AI_API_KEY` | Empty | Optional OpenAI-compatible gateway for report and assistant summaries. |
| `GLITCHTIP_DSN`, `SENTRY_DSN` | Empty | Optional error tracking DSNs. |
| `VICTORIA_METRICS_ENDPOINT` | Empty | Optional VictoriaMetrics remote-write endpoint. |
