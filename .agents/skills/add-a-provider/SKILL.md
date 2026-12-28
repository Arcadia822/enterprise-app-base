---
name: add-a-provider
description: Implement and register a pluggable auth, object-storage, or report-delivery provider in @local-bi/platform-core with zero-Docker testability.
---

# Add a Provider

## When to Use

- Adding a new identity/SSO provider, object-storage backend driver, or report-delivery channel in `@local-bi/platform-core`.
- Do NOT use for domain-specific external API wrappers; keep domain integrations isolated under `domains/<id>/api/`.

## Files to Touch

- `packages/platform-core/src/auth/provider-registry.ts` and `provider-types.ts` — identity/org providers (`AuthProviderRegistry`).
- `packages/platform-core/src/lake/object-storage.ts` — object-storage drivers (`ObjectStorageAdapter`).
- `packages/platform-core/src/reports/delivery.ts` — report delivery adapters (`ReportDeliveryAdapter`).
- `packages/platform-core/src/providers/` — shared provider registry modules when adding cross-cutting provider SPIs.
- `packages/platform-core/test/` — deterministic unit tests with injected fetch/mock stubs.
- **Forbidden**: hardcoded credentials, real secrets in `.env.example`, or breaking `mock` / `local` / `dry-run` default drivers.

## Exact Steps

1. Implement the target interface (`ServerIdentityOrgProvider`, `ObjectStorageAdapter`, or report delivery adapter) as a domain-agnostic module in `packages/platform-core/src/`.
2. Parse configuration via runtime env helpers with strict validation, timeouts, and fail-closed defaults; document empty placeholders in `.env.example`.
3. Register the provider factory in `provider-registry.ts` (or the corresponding storage/delivery factory) without altering existing built-in driver defaults.
4. Redact secrets, tokens, passwords, and DSNs from all thrown errors and structured log fields.
5. Add unit tests in `packages/platform-core/test/` covering success, retry/timeout, malformed config, and redaction without requiring live network or Docker services.

## Verification Gate

```bash
bun test packages/platform-core/test
pnpm run typecheck:workspace
```
