---
name: add-a-permission-rule
description: Add or update fail-closed V3 permission rules, domain permission catalogs, or optional Cerbos policies without weakening RBAC invariants.
---

# Add a Permission Rule

## When to Use

- Defining a new page, metric, data-source action (`read`/`create`/`update`/`delete`), or row-level rule (`PermissionRuleV2`) in a domain catalog or optional Cerbos policy.
- Do NOT use for ad-hoc `if (user.email === ...)` checks in routes or UI components; centralize all access rules in the authorization model.

## Files to Touch

- `packages/contracts/src/permissions.ts` — shared V3 `PermissionRuleV2` and `DomainPermissionsCatalog` contracts.
- `domains/<id>/contracts/permissions.ts` — domain pages, data sources, fields, actions, and default V3 policy.
- `packages/platform-core/src/auth/permissions-resolver.ts` — platform V3 PDP evaluation (Base-First only).
- `policies/cerbos/` (optional) — declarative Cerbos resource policies and derived roles when `CERBOS_MODE=http`.
- **Forbidden**: bypassing `checkDataSourceAction` / `requireDataSourceAction`, loosening default-deny, or weakening last-admin lockout protection.

## Exact Steps

1. Declare the resource, page key, or data-source action in `domains/<id>/contracts/permissions.ts` (`DomainPermissionsCatalog`).
2. Add the corresponding `PermissionRuleV2` entry (or Cerbos policy rule under `policies/cerbos/`) using explicit allow/deny semantics and fail-closed defaults.
3. Enforce the rule on the server route via `DomainRouteOptions.requiredDataSourceAction` or `ctx.requireDataSourceAction(...)`, never solely on the client.
4. Keep `AUTH_PROVIDER=mock` default allowlist behavior intact so local development personas remain testable without manual DB seeding.
5. Add unit and negative-authorization tests (unauthenticated, denied role, wrong org scope, and last-admin protection) in `packages/platform-core/test/` or `domains/<id>/tests/`.

## Verification Gate

```bash
bun test packages/platform-core/test
bun scripts/verify-domain-spi.mjs
```
