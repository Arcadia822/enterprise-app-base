---
name: add-an-api-route
description: Register a domain API route under /api/domain/* or a platform route in @local-bi/platform-core with auth, CSRF, RBAC, and audit guards.
---

# Add an API Route

## When to Use

- Adding a new domain HTTP endpoint via `DomainRouter` (`domains/<id>/api/routes.ts`) or a shared platform endpoint under `packages/platform-core/src/server/routes/`.
- Do NOT register domain handlers in `apps/api/src/` or shadow reserved platform routes (`RESERVED_PLATFORM_ROUTE_PREFIXES`).

## Files to Touch

- `domains/<id>/api/routes.ts` — domain HTTP routes mounted under `/api/domain/<subpath>` via `DomainRouter`.
- `packages/platform-core/src/server/routes/` — shared platform HTTP routes (Base-First in `enterprise-app-base` only).
- `packages/platform-core/src/server/domain-router.ts` — reference `RESERVED_PLATFORM_ROUTE_PREFIXES` and route validation.
- `packages/contracts/src/domain-routes.ts` — `PlatformRequestContext`, `DomainRouteOptions`, and `DomainRouter` contracts.
- **Forbidden**: shadowing `/api/auth`, `/api/permissions`, `/api/admin`, `/api/mcp`, `/api/status`, `/api/control`, or importing `domains/*` into `packages/*` or `apps/api/src/`.

## Exact Steps

1. Choose the right layer: domain business endpoints belong in `domains/<id>/api/routes.ts`; cross-domain platform routes belong in `packages/platform-core/src/server/routes/`.
2. Register the route with `router.get|post|put|patch|delete('/<subpath>', handler, options)` and set `requiredDataSourceAction` (or `requireAdmin`) plus `auditAction`.
3. For mutating handlers, verify CSRF via `ctx.verifyCsrf()`, parse bounded JSON via `ctx.readJsonBody()`, and emit `ctx.auditLog(...)` entries.
4. Access domain OLTP storage only through `ctx.requireDomainDb()` (least-privilege `app_domain_rw`), never direct superuser or control-plane pools.
5. Add route tests covering happy path, 401/403 denial, CSRF failure, and shadowing rejection in `domains/<id>/tests/` or `apps/api/test/`.

## Verification Gate

```bash
bun test packages/platform-core/test apps/api/test
pnpm run check:boundaries
```
