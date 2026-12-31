---
name: verify-base-parity
description: Verify 0-diff parity across all 15 shared src directories between enterprise-app-base and a downstream repo plus cleanliness and Factory gates.
---

# Verify Base Parity

## When to Use

- Before merging any Base-First change in `enterprise-app-base`, after forward-syncing into a downstream repo, or when auditing starter cleanliness.
- Do NOT skip when touching any file inside the 15 shared `*/src` directories (`packages/{contracts,logs,notifications,i18n,platform-core,data-core,analytics-core,data-model,mcp-bridge,ui-kit,bi-shell,app-shell}/src`, `apps/{api,web,status-page}/src`).

## Files to Touch

- Read-only verification across the 15 shared `*/src` directories (plus any newly promoted shared base package).
- `scripts/audit-base-cleanliness.mjs` — zero forbidden org/domain/personal tokens in `enterprise-app-base`.
- `scripts/check-no-prod-leakage.py`, `scripts/verify-domain-spi.mjs`, and `scripts/check-ui-layers.mjs` — boundary, SPI, and 3-layer UI gates.
- `.agents/skills/factory/scripts/assign-skills.ts` — generated Factory skill parity check (`--project . --check`).
- **Forbidden**: hand-editing `.agents/skills/assign-{luna,hornet,watcher}/SKILL.md` or introducing downstream-only edits in shared `*/src` directories.

## Exact Steps

1. Run the cleanliness audit in `enterprise-app-base` and confirm `0 hits`.
2. Run full foundation and boundary checks (`pnpm run verify:foundation` and `pnpm run check:boundaries`).
3. Verify generated Factory assign-skills parity (`bun .agents/skills/factory/scripts/assign-skills.ts --project . --check`).
4. Compare all 15 shared `*/src` directories against the peer repository with `diff -rq` and confirm `SHARED_15DIR_DIFF_COUNT=0`.

## Verification Gate

```bash
node scripts/audit-base-cleanliness.mjs
pnpm run verify:foundation
bun .agents/skills/factory/scripts/assign-skills.ts --project . --check
BASE_DIR=../enterprise-app-base; DIFFS=0; for d in packages/{contracts,logs,notifications,i18n,platform-core,data-core,analytics-core,data-model,mcp-bridge,ui-kit,bi-shell,app-shell}/src apps/{api,web,status-page}/src; do diff -rq "$BASE_DIR/$d" "$d" || DIFFS=$((DIFFS+1)); done; echo "SHARED_15DIR_DIFF_COUNT=$DIFFS" && test "$DIFFS" -eq 0
```
