---
name: add-a-ui-primitive
description: Create a domain-agnostic UI primitive in @local-bi/ui-kit using semantic CSS tokens, reduced-motion tokens, and explicit package exports.
---

# Add a UI Primitive

## When to Use

- Building a reusable, domain-agnostic UI component or visual primitive under `packages/ui-kit/src/arc/<name>/`.
- Do NOT use for domain-specific widgets; put domain UI under `domains/<id>/web/components/`. Always author base primitives in `enterprise-app-base` first.

## Files to Touch

- `packages/ui-kit/src/arc/<name>/index.ts`, `<name>.tsx`, and `<name>.module.css` — component implementation and scoped styles.
- `packages/ui-kit/src/index.ts` and `packages/ui-kit/src/arc/index.ts` — public barrel re-exports.
- `packages/ui-kit/package.json` — explicit subpath entry under `"exports"`.
- `packages/ui-kit/src/theme/factory-themes.css` and `packages/ui-kit/src/arc/motion-tokens.ts` — semantic CSS & reduced-motion tokens.
- `packages/ui-kit/test/<name>.test.ts` — unit, accessibility, and contrast/behavior tests.
- **Forbidden**: hardcoded hex colors, raw native scrollbars (use `ScrollArea`), domain names, or `scrollbar-lint-ignore`.

## Exact Steps

1. Create `packages/ui-kit/src/arc/<name>/` with clean TypeScript props, semantic CSS variables (`var(--surface)`, `var(--border-subtle)`, `var(--text-primary)`), and keyboard/ARIA accessibility.
2. Respect reduced motion by using tokens from `packages/ui-kit/src/arc/motion-tokens.ts` and `@media (prefers-reduced-motion: reduce)`.
3. Wrap any scrollable region in `ScrollArea` from `@local-bi/ui-kit/arc/scroll-area`.
4. Re-export the primitive from `packages/ui-kit/src/index.ts` and add `"./arc/<name>": "./src/arc/<name>/index.ts"` to `packages/ui-kit/package.json`.
5. Add unit tests in `packages/ui-kit/test/` covering states, light/dark token usage, and edge cases.

## Verification Gate

```bash
pnpm run lint:scrollbars
bun test packages/ui-kit/test
pnpm run typecheck:workspace
```
