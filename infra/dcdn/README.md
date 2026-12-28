# DCDN Same-Origin Routing, SEA/MEA/HMT Regional POPs, Edge-Signature & Warmup Reference

This directory provides the domain-agnostic reference DCDN configuration and edge verification worker for the analytics platform, covering overseas acceleration across **SEA (Southeast Asia)**, **MEA (Middle East & Africa)**, and **HMT (Hong Kong, Macau & Taiwan)** alongside Mainland China fallback.

## 1. Same-Origin Path Classification (`routing-policy.json`)

All browser traffic shares a single origin (preserving `__Host-` session cookies and eliminating cross-origin CORS preflights over high-RTT overseas links) and is partitioned strictly by URL path prefix:

| Route Class | Path Prefixes | Origin Pool | Client `Cache-Control` | Edge `CDN-Cache-Control` | Cookie / Auth Handling |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `immutable_static` | `/assets/*` | `edge_static` | `public, max-age=31536000, immutable` | `public, max-age=31536000, immutable` | Strips request `Cookie`/`Authorization` & response `Set-Cookie` |
| `signed_slice` | `/slices/v=<data_version>/*`, `/slices/*` | `edge_slice_object` | `public, max-age=60, s-maxage=86400, immutable` (Layer-1 cookie-less only) | `public, max-age=31536000, immutable` on verified `.parquet` snapshots | Strips request `Cookie`/`Authorization` & response `Set-Cookie`; `ignoreQueryForCacheKey: true` |
| `dynamic_api` | `/api/*` (incl. `/api/auth/*`, `/api/permissions/*`, `/api/admin/*`), `/mcp`, `/agent-guide`, `/agent-guide/`, `/healthz`, `/readyz` | `origin_api` | `private, no-store` | `no-store` (strict bypass, never cached) | Preserves `Cookie`/`Authorization`; `Vary: Origin, Cookie, Authorization` |
| `app_shell` | `/`, `/index.html`, SPA fallback | `edge_static` | `no-cache, no-store, must-revalidate` | `no-store` | Strips request `Cookie`/`Authorization` & response `Set-Cookie` |

> **Provider Compiler Requirement**: `routing-policy.json` keeps `rules[]` strictly 0-diff compatible with `DEFAULT_DCDN_ROUTING_POLICY` in `@local-bi/platform-core`. External DCDN rule compilers MUST union `strictBypassPrefixes` (including bare `/agent-guide`) into the `dynamic_api` bypass rule so no auth/API/MCP/agent-guide path ever falls through to `app_shell`.

## 2. Regional POP Routing & Origin-Shield Topology (SEA / MEA / HMT)

`routing-policy.json` (`regionalPopRouting`) and `edge-worker.mjs` (`resolveRegionalPopRoute`) classify incoming requests via explicit `X-Edge-Region` (warmup probes) or provider geo headers (`CF-IPCountry`, `X-BytePlus-Geo-Country`, `X-Volc-Geo-Country`, `X-Geo-Country`) into deterministic regional POP groups:

| Region Group | Target POPs | Origin Shield | Target Geographies |
| :--- | :--- | :--- | :--- |
| **SEA** (Priority 1) | `sea-sg` (Singapore, primary), `sea-kul` (Kuala Lumpur), `sea-jkt` (Jakarta) | `hmt-hkg` | SG, MY, ID, TH, VN, PH, BN, KH, LA, MM |
| **MEA** (Priority 2) | `mea-dxb` (Dubai, primary), `mea-bah` (Bahrain), `mea-fra` (Frankfurt relay) | `sea-sg` | AE, BH, SA, QA, OM, KW, EG, ZA, KE, NG, MA, IL, JO, TR |
| **HMT** (Priority 1) | `hmt-hkg` (Hong Kong, primary), `hmt-tpe` (Taipei) | `hmt-hkg` | HK, MO, TW |
| **CN** (Priority 3) | `cn-bj` (Beijing, origin) | `cn-bj` | CN (direct / domestic fallback) |

Every request emits non-PII routing headers `X-DCDN-Region-Group`, `X-DCDN-Pop`, and `X-DCDN-Origin-Shield` for edge cache hit-ratio observability and origin-shield verification.

## 3. Edge-Signature & Security Invariants (`edge-worker.mjs`)

- **Canonical HMAC Payload**: `v1\n<domainId>\n<dataVersion>\n<artifactPath>\n<ep>\n<exp>\n<permHash>`
- **Bounded TTL & Digest Validation**: Short-lived signed URLs (`<= 900s` max TTL), 32-byte SHA-256 HMAC validated in constant time, strict safe-integer `exp`/`ep` bounds, and `permHash` length cap (`<= 256`).
- **Epoch & Kill-Switch**: `ep` must match active `CURRENT_SECURITY_EPOCH`; `KILL_SWITCH_ACTIVE` preempts all slice requests with `403 KILL_SWITCH_ACTIVE` and `PURGE_LOCAL_CACHE`.
- **Canonical Cache Key**: Query parameters (`exp`, `ep`, `ph`, `sig`) are stripped from the cache key; canonical key is `/slices/v=<dataVersion>/<domainId>/<artifactPath>`.
- **Path, Partition & Cross-Version Safety**: Traversal (`..`, `%2e`, `%2f`, `\`, `%5c`, `\0`, `//`), `uninitialized`, `v=` smuggling, and version mismatches against `ACTIVE_DATA_VERSION` fail closed (`403`/`404`). Monthly partition Parquet leaves (`partitions/.../month=YYYY-MM.parquet` or `month=__null__.parquet`) are explicitly permitted in parity with platform-core.
- **Private Bypass (Fail-Closed)**: All `/api/*` (including `/api/auth/*`, `/api/permissions/*`, `/api/admin/*`), `/mcp`, `/agent-guide/`, Layer-2 row-level slices, error responses, and any slice request carrying `Cookie`/`Authorization` ALWAYS emit `Cache-Control: private, no-store`, `CDN-Cache-Control: no-store`, `Pragma: no-cache`, and `X-DCDN-Cache-Policy: bypass-private` with zero `Set-Cookie` leakage — even if an upstream response erroneously sets `Cache-Control: public`.

## 4. Post-ETL Tier 1–3 Regional POP Warmup Flow

1. After ETL promotion commits an immutable lake version `v=<dataVersion>`, each domain declares its warmup tiers in `domain.manifest.json` (`warmup.schemaVersion = 1`).
2. `DCDN_WARMUP_REGIONS` supports explicit POP lists or built-in presets (e.g., `sea-mea-hmt` -> `sea-sg,sea-kul,sea-jkt,mea-dxb,mea-bah,mea-fra,hmt-hkg,hmt-tpe`; `preview-smoke` -> `sea-sg,mea-dxb,hmt-hkg`).
3. **Tier 1** (priority summary cubes) and **Tier 2** (secondary summaries / operational views) edge-cacheable slices (`edgeCacheable: true`) are warmed first across each target POP with signed `/slices/v=<dataVersion>/<domainId>/<artifact>` `GET`/`HEAD` requests carrying `X-Edge-Region` and `X-Edge-Region-Group`.
4. **Tier 3** (`edgeCacheable: false`, `layer2_row`) slices remain origin-enforced (`private, no-store`) and are never populated as public edge cache objects.
5. Administrators inspect runtime DCDN policy and verification counters via `GET /api/admin/dcdn/status` (requires `platform_admin`).
