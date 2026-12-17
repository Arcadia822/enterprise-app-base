# DCDN Same-Origin Routing, Edge-Signature & Warmup Reference

This directory provides the domain-agnostic reference DCDN configuration and edge verification worker for the analytics platform.

## 1. Same-Origin Path Classification (`routing-policy.json`)

All browser traffic shares a single origin and is partitioned strictly by URL path prefix:

| Route Class | Path Prefixes | Origin Pool | Cache-Control | Cookie / Auth Handling |
| :--- | :--- | :--- | :--- | :--- |
| `immutable_static` | `/assets/*` | `edge_static` | `public, max-age=31536000, immutable` | Strips request `Cookie`/`Authorization` & response `Set-Cookie` |
| `signed_slice` | `/slices/v=<data_version>/*`, `/slices/*` | `edge_slice_object` | `public, max-age=60, s-maxage=86400, immutable` (Layer-1 cookie-less only) | Strips request `Cookie`/`Authorization` & response `Set-Cookie`; `ignoreQueryForCacheKey: true` |
| `dynamic_api` | `/api/*`, `/healthz`, `/readyz` | `origin_api` | `private, no-store` | Preserves `Cookie`/`Authorization`; `Vary: Origin, Cookie, Authorization` |
| `app_shell` | `/`, `/index.html`, SPA fallback | `edge_static` | `no-cache, no-store, must-revalidate` | Strips request `Cookie`/`Authorization` & response `Set-Cookie` |

## 2. Edge-Signature & Security Invariants (`edge-worker.mjs`)

- **Canonical HMAC Payload**: `v1\n<domainId>\n<dataVersion>\n<artifactPath>\n<ep>\n<exp>\n<permHash>`
- **Bounded TTL**: Short-lived signed URLs (`<= 900s` max TTL), validated with constant-time comparison.
- **Epoch & Kill-Switch**: `ep` must match active `CURRENT_SECURITY_EPOCH`; `KILL_SWITCH_ACTIVE` preempts all slice requests with `403 KILL_SWITCH_ACTIVE` and `PURGE_LOCAL_CACHE`.
- **Canonical Cache Key**: Query parameters (`exp`, `ep`, `ph`, `sig`) are stripped from the cache key; canonical key is `/slices/v=<dataVersion>/<domainId>/<artifactPath>`.
- **Path & Cross-Version Safety**: Traversal (`..`, `%2e`, `\`, `%5c`, `\0`, `//`), `uninitialized`, `v=` smuggling, and version mismatches against `ACTIVE_DATA_VERSION` fail closed (`403`/`404`).
- **Private Bypass**: Layer-2 row-level slices, error responses, and any request carrying `Cookie`/`Authorization` ALWAYS emit `Cache-Control: private, no-store` and `X-DCDN-Cache-Policy: bypass-private` with zero `Set-Cookie` leakage.

## 3. Post-19:00 Scheduled Warmup Flow

1. After ETL promotion commits an immutable lake version `v=<dataVersion>`, each domain declares its warmup tiers in `domain.manifest.json` (`warmup.schemaVersion = 1`).
2. **Tier 1** (priority summary cubes) and **Tier 2** (secondary summaries / operational views) edge-cacheable slices (`edgeCacheable: true`) are warmed first with signed `/slices/v=<dataVersion>/<domainId>/<artifact>` `GET`/`HEAD` requests.
3. **Tier 3** (`edgeCacheable: false`, `layer2_row`) slices remain origin-enforced (`private, no-store`) and are never populated as public edge cache objects.
4. Administrators inspect runtime DCDN policy and verification counters via `GET /api/admin/dcdn/status` (requires `platform_admin`).
