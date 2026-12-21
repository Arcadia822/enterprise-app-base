---
name: build-on-app-base
description: Hard architectural, layout, navigation, and UI copy standards for building enterprise applications on top of enterprise-app-base (@local-bi/app-shell, @local-bi/ui-kit, @local-bi/platform-core). Load before designing or refactoring any domain web page, sidebar navigation, or auth flow on this base.
---

# Build on `enterprise-app-base` — Hard Standards

All business applications built on `enterprise-app-base` MUST obey these hard rules. Violations are merge-blocking.

## 1. Mandatory Standard Page Layouts & Shell Primitives

Never hand-roll page grids, custom tables, custom tab bars, or gray slide-over drawers when a base layout exists. Inside `AppShell`, ALWAYS import `DataTablePageLayout`, `EntityDetailPageLayout`, and `InboxPageLayout` from `@local-bi/app-shell/layouts` (so shell header hoisting, dividers, and full-bleed geometry connect automatically); use `@local-bi/ui-kit/arc/page-layouts` only for standalone non-shell surfaces:

| Page Archetype | Required Base Component | Notes |
|---|---|---|
| List + active working sheet / triage inbox | `InboxPageLayout` + `InboxListItem` | Built on `MasterDetailLayout` with dual `ScrollArea` panes; automatically enables the `AppShell` main header bottom divider (`headerDivider: true` / `layout: 'inbox'`). |
| Tabular ledger / filterable list | `DataTablePageLayout` | Full Showcase-standard Helper Header (`SavedViewTabs` + `FilterBar` + `DisplayMenu`) + full-bleed Bitable table with sticky header/first column, column visibility & drag-reordering, column resize, grouping, sorting, density, gridlines, summary bar, and enforced single-line cells. |
| Single-record detail / approval workflow | `EntityDetailPageLayout` | Hoists single-line `breadcrumbs`, `onBack`, and `actions` natively into `AppShell`'s single-line `ScreenShell` header (ZERO duplicate inner `.topBar` / two-line header) + left main content + right properties rail. **NEVER** replace full-entity detail workflows with a gray slide-over drawer. |
| Image preview & before/after comparison | `LightboxGallery` / `LightboxViewer` / `ImageCompare` | Import from `@local-bi/app-shell/layouts` or `@local-bi/ui-kit/arc/lightbox-gallery` & `@local-bi/ui-kit/arc/image-compare`. Theme-aware light/dark veil, viewport zoom/pan, Esc/Arrow navigation. **NEVER** hand-roll dark image modal overlays. |
| AppShell header divider & page spacing | `AppShell` (`layout`, `fullBleed`, `headerDivider`, `useAppShellHeader`) | Main header bottom divider is hidden by default and enabled ONLY for Inbox / explicit split-pane views. Standard routes (`fullBleed: false`) receive unified top & horizontal padding from `AppShell`; Inbox & Bitable table routes use `fullBleed: true`. |
| All tab & filter switches | Ghost `NavTabs` or `Tabs` | Open-track Ghost button styling (`border: 0`, transparent track, subtle tint on active). **NEVER** build custom pill/boxed/accent-filled tab bars. |
| Permissions & access control | Built-in `AppPermissionsPage` | Reached through `AppShell`'s built-in `/permissions` route and fixed sidebar entry directly above `AppSidebarFooter` (`features.permissions !== false`). **DO NOT** add a duplicate sidebar menu item for permissions. |
| Scroll containers | `ScrollArea` (`@local-bi/ui-kit/arc/scroll-area`) | Zero raw native scrollbars and zero `scrollbar-lint-ignore` exemptions. |
| Privacy mask ("打码") | `shell.features.privacyMask` | Opt-in ONLY (`false` by default). Enable ONLY for BI / financial analytics domains where screen-sharing obfuscation is required. |

## 2. Strict Single-Line Discipline

- **NO two-line page titles**: `AppShell` renders the single-line page title in the top header bar. Do **NOT** render a duplicate `<h2>` + descriptive `<p>` subtitle banner inside the page body.
- **NO two-line sidebar items or footers**: Every navigation item and every row in `AppSidebarFooter` (including the Agent entry and user trigger) MUST stay strictly single-line with ellipsis truncation.
- **NO two-line table cells**: Every `<td>` inside `DataTablePageLayout` / `SortableDataTable` MUST stay strictly single-line (`white-space: nowrap; overflow: hidden; text-overflow: ellipsis`). Move secondary details (rework counts, descriptions, timestamps, history) into dedicated columns or the `EntityDetailPageLayout` properties rail.

## 3. Zero AI-Flavored Demo Copy & Zero Technical Jargon

Write plain, factual operational labels. Strictly forbid both marketing/AI filler prose and internal engineering terminology in user-facing UI:

- **FORBIDDEN AI filler phrases**:
  - `"实时掌握..."`, `"全流程追踪..."`, `"一键赋能..."`, `"智能洞察..."`, `"全面提升..."`, `"打造闭环..."`, `"赋能业务..."`
- **FORBIDDEN user-facing technical jargon**:
  - `"基于 Triple-Store"`, `"V3 权限引擎"`, `"Canvas 防作弊"`, `"UTF-8 BOM"`, `"Synthetic"`, `"合成测试身份"`, raw `domainId` badges in headers, or raw triple/JSON debug dumps in standard business pages.
- **Keep labels direct and concrete**:
  - Good: `"导出 CSV"`, `"新建工单"`, `"整改前"`, `"整改后"`, `"操作记录"`.
  - Bad: `"导出 Excel UTF-8 BOM CSV 台账"`, `"不可篡改审计时间线"`, `"查看底层 Triple-Store 三元组"`.

## 4. Zero Nested Gray-Background Card Stacks

- Do **NOT** nest `var(--surface-muted)` gray boxes inside `var(--surface)` cards inside another gray/bordered container.
- Build page hierarchy directly on `var(--surface)` using clean whitespace and `1px solid var(--border-subtle)` hairline dividers.
- Reserve `var(--surface-muted)` strictly for interactive hover states, small code chips, or subtle column sort tints.

## 5. Concise Sidebar Navigation

- Keep primary sidebar navigation focused (3–5 core business routes).
- Every Chinese sidebar label MUST be **<= 4 Chinese characters** (e.g., `工作台`, `巡检`, `整改工单`; NEVER `工作台与待办`, `现场巡检与模板中心`, `整改工单台账`).
- Every `DomainNavItem` MUST specify a distinct `icon` component (`DomainNavItem.icon`) matching its business meaning; never leave all items on the fallback `LayoutGrid`.
- Do **NOT** duplicate Permissions in the primary sidebar — use the built-in base entry in `AppSidebarFooter` / `/permissions`.

## 6. Clean Auth, Mock Login & Localization

- **Mock login (`AUTH_PROVIDER=mock`)**:
  - The out-of-the-box default V3 `loginAllowlist` permits all built-in mock personas without manual admin seeding.
  - The login screen displays **avatar + name + human-readable role badge** per account — never raw department IDs, `"Synthetic"` tags, or technical footers/disclaimers.
- **Full bilingual localization (`zh` / `en`)**:
  - All controls, including the `SettingsModal` timezone selector and all domain page labels, must render complete Chinese and English localization with no raw English technical identifiers leaking into Chinese UI.

## 7. Mandatory Pre-Delivery Verification Gates

Run all gates in the target repository before committing or opening review:

```bash
node scripts/audit-base-cleanliness.mjs   # 0 hits
pnpm run check:boundaries                 # 0 violations
pnpm run lint:scrollbars                  # 0 violations / 0 exemptions
pnpm run typecheck:workspace              # 0 errors, 0 added TS suppressions
pnpm run test:ts                          # 100% pass
pnpm run build:web                        # PASS
```
