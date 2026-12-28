---
name: add-a-data-table
description: Build a standard single-line tabular ledger page using DataTablePageLayout, SingleLineCell, EntityRefCell, and TableDateRangePolicy.
---

# Add a Data Table

## When to Use

- Creating or refactoring a filterable tabular ledger, entity listing, or drilldown table inside a domain web page.
- Do NOT use for master-detail triage queues (use `InboxPageLayout`) or single-record forms (use `EntityDetailPageLayout`).

## Files to Touch

- `domains/<id>/web/pages/<Page>.tsx` — table page rendered inside `AppShell` (`fullBleed: true`).
- `packages/contracts/src/table-policy.ts` — shared `TableDateRangePolicy` contract (read-only unless extending base).
- `@local-bi/app-shell/layouts` (`DataTablePageLayout`) and `@local-bi/ui-kit` (`SingleLineCell`, `EntityRefCell`).
- Reference `.agents/skills/build-on-app-base/SKILL.md` before modifying layout or navigation chrome.
- **Forbidden**: raw native scrollbars, `scrollbar-lint-ignore`, two-line table cells, or custom hand-rolled table chrome.

## Exact Steps

1. Import `DataTablePageLayout` from `@local-bi/app-shell/layouts` and enable `fullBleed: true` on the route so header hoisting and sticky geometry connect automatically.
2. Define typed `DataTableColumn` columns (`key`, `label`, `width`) for `DataTablePageLayout`, or `TableColumnSchema` (`id`, `labelZh`/`labelEn` in `packages/ui-kit/src/lib/table-schema.ts`) for schema-driven tables.
3. Render every cell strictly single-line using `SingleLineCell` or `EntityRefCell` from `@local-bi/ui-kit`; move secondary descriptions or history into dedicated columns or `EntityDetailPageLayout`.
4. Bind date filtering to `TableDateRangePolicy` from `@local-bi/contracts` (and `table-date-range-policy` helpers in `@local-bi/ui-kit`) instead of ad-hoc date math.
5. Configure `savedViews`, `filterFields`, and `displayMenu` props on `DataTablePageLayout` (backed by `SavedViewTabs`, `FilterBar`, and `DisplayMenu`), and keep all overflow containers on `ScrollArea`.

## Verification Gate

```bash
pnpm run lint:single-line-cells
pnpm run lint:scrollbars
pnpm run typecheck:workspace
```
