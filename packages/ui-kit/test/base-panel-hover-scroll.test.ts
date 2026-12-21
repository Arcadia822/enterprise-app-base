import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  BI_PANEL_ATTR,
  BI_PANEL_SURFACE_CLASS,
  DashboardPanel,
  PanelSurface,
  ScrollArea,
} from '../src/index.ts';
import { MetricCard } from '../src/arc/metric-card/metric-card.tsx';
import { SortableDataTable } from '../src/arc/sortable-data-table/sortable-data-table.tsx';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');
const UI_KIT_SRC = path.join(REPO_ROOT, 'packages/ui-kit/src');
const BI_SHELL_SRC = path.join(REPO_ROOT, 'packages/bi-shell/src');

function readRel(base: string, relPath: string): string {
  return fs.readFileSync(path.join(base, relPath), 'utf-8');
}

describe('BASE-PANEL-HOVER-SCROLL: Scroll chaining & unified Base dashboard panel hover contract', () => {
  test('1. ScrollArea defaults to non-modal scroll chaining (overscroll="auto") with scroll-state attributes and supports explicit contain/none/panel modes', () => {
    const defaultHtml = renderToStaticMarkup(
      React.createElement(
        ScrollArea,
        { axis: 'vertical', 'data-testid': 'panel-scroll' } as React.ComponentProps<typeof ScrollArea>,
        React.createElement('div', null, 'Panel body'),
      ),
    );
    assert.match(defaultHtml, /data-scroll-area=""/);
    assert.match(defaultHtml, /data-axis="vertical"/);
    assert.match(defaultHtml, /data-overscroll="auto"/);
    assert.match(defaultHtml, /data-scrollable="false"/);
    assert.match(defaultHtml, /data-scrollable-y="false"/);
    assert.match(defaultHtml, /data-scrollable-x="false"/);
    assert.doesNotMatch(defaultHtml, /data-bi-panel=/);

    const modalHtml = renderToStaticMarkup(
      React.createElement(
        ScrollArea,
        { axis: 'vertical', overscroll: 'contain' },
        React.createElement('div', null, 'Modal body'),
      ),
    );
    assert.match(modalHtml, /data-overscroll="contain"/);

    const panelScrollHtml = renderToStaticMarkup(
      React.createElement(
        ScrollArea,
        { axis: 'vertical', surface: 'panel' },
        React.createElement('div', null, 'Interactive panel scroll'),
      ),
    );
    assert.match(panelScrollHtml, /data-bi-panel="true"/);
    assert.match(panelScrollHtml, /bi-panel-surface/);
    assert.match(panelScrollHtml, /data-overscroll="auto"/);
  });

  test('2. scroll-area.module.css defaults viewport to overscroll-behavior: auto while enforcing contain for explicit prop & all overlay containers', () => {
    const css = readRel(UI_KIT_SRC, 'arc/scroll-area/scroll-area.module.css');

    // Default viewport allows scroll chaining (standalone .viewport rule)
    assert.match(css, /^\.viewport\s*\{[^}]*overscroll-behavior:\s*auto;/m);
    assert.doesNotMatch(css, /^\.viewport\s*\{[^}]*overscroll-behavior:\s*contain;/m);

    // Explicit overscroll modes
    assert.match(css, /\.root\[data-overscroll="contain"\]\s*>\s*\.viewport\s*\{\s*overscroll-behavior:\s*contain;/);
    assert.match(css, /\.root\[data-overscroll="none"\]\s*>\s*\.viewport\s*\{\s*overscroll-behavior:\s*none;/);

    // Overlay defense-in-depth rules
    for (const overlaySelector of [
      ':global([role="dialog"])',
      ':global([aria-modal="true"])',
      ':global([data-radix-popper-content-wrapper])',
      ':global([data-sheet])',
      ':global([data-overlay-scroll-trap="true"])',
    ]) {
      assert.ok(
        css.includes(overlaySelector),
        `scroll-area.module.css must include overlay defense-in-depth selector ${overlaySelector}`,
      );
    }

    // Scrollable hover thumb peek + high contrast + reduced motion
    assert.match(css, /\.root\[data-scrollable="true"\]:hover\s*>\s*\.thumb/);
    assert.match(css, /:global\(\[data-surface="card"\]\):hover\s+\.root\[data-scrollable="true"\]\s*>\s*\.thumb/);
    assert.match(css, /:global\(:root\[data-contrast="high"\]\)\s+\.thumb/);
    assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
    assert.match(css, /:global\(:root\[data-reduce-motion="true"\]\)\s+\.thumb/);
  });

  test('3. Modal / Dialog / Popover / Drawer / Sheet overlays explicitly trap overscroll, while non-modal inline blocks allow vertical scroll chaining', () => {
    // Overlay CSS must explicitly contain overscroll
    const overlayCssChecks: ReadonlyArray<readonly [string, RegExp]> = [
      ['arc/dialog/dialog.module.css', /\.body\s*\{[^}]*overscroll-behavior:\s*contain;/],
      ['arc/popover/popover.module.css', /\.content\s*\{[^}]*overscroll-behavior:\s*contain;/],
      ['arc/dropdown-menu/dropdown-menu.module.css', /\.menu\s*\{[^}]*overscroll-behavior:\s*contain;/],
      ['arc/select/select.module.css', /\.content\s*\{[^}]*overscroll-behavior:\s*contain;/],
      ['arc/date-picker/date-picker.module.css', /\.popover\s*\{[^}]*overscroll-behavior:\s*contain;/],
      ['arc/date-range-picker/date-range-picker.module.css', /\.panel\s*\{[^}]*overscroll-behavior:\s*contain;/],
      ['arc/hover-card/hover-card.module.css', /\.card\s*\{[^}]*overscroll-behavior:\s*contain;/],
      ['arc/lightbox-gallery/lightbox-gallery.module.css', /overscroll-behavior:\s*contain;/],
      ['arc/screen-shell/screen-shell.module.css', /\.panel\[data-sheet\]\s+\.panelInner\s*\{[^}]*overscroll-behavior:\s*contain;/],
    ];
    for (const [relPath, pattern] of overlayCssChecks) {
      const css = readRel(UI_KIT_SRC, relPath);
      assert.match(css, pattern, `${relPath} must preserve overscroll-behavior: contain on overlay`);
    }

    // Overlay ScrollArea call sites across ui-kit and bi-shell explicitly pass overscroll="contain"
    const uiKitOverlayTsx = [
      'arc/command-palette/command-palette.tsx',
      'arc/select/select.tsx',
      'arc/date-picker/date-picker.tsx',
      'arc/drilldown-modal/drilldown-modal.tsx',
      'arc/filter-toolbar/filter-toolbar.tsx',
      'arc/blocks/pivot-builder/pivot-builder.tsx',
    ];
    for (const relPath of uiKitOverlayTsx) {
      const tsx = readRel(UI_KIT_SRC, relPath);
      assert.match(
        tsx,
        /<ScrollArea[^>]*overscroll="contain"/,
        `${relPath} overlay ScrollArea must explicitly set overscroll="contain"`,
      );
    }

    const biShellOverlayTsx = [
      'components/SettingsModal.tsx',
      'components/NotificationInboxBell.tsx',
      'components/workbench/DisplayMenu.tsx',
      'components/workbench/EnumMultiSelectMenu.tsx',
      'components/workbench/FilterBar.tsx',
      'components/AppSidebarFooter.tsx',
      'components/permissions/LoginAuthOrgModal.tsx',
      'components/permissions/RolesManagementPanel.tsx',
      'pages/ReportsPage.tsx',
    ];
    for (const relPath of biShellOverlayTsx) {
      const tsx = readRel(BI_SHELL_SRC, relPath);
      assert.match(
        tsx,
        /<ScrollArea[^>]*overscroll="contain"/,
        `bi-shell ${relPath} overlay ScrollArea must explicitly set overscroll="contain"`,
      );
    }

    // Non-modal inline block scrollers allow vertical scroll chaining (no vertical contain trap)
    const activityFeedCss = readRel(UI_KIT_SRC, 'arc/blocks/activity-feed/activity-feed.module.css');
    assert.match(activityFeedCss, /\.scroller\s*\{[^}]*overscroll-behavior:\s*auto;/);

    const pivotCss = readRel(UI_KIT_SRC, 'arc/blocks/pivot-builder/pivot-builder.module.css');
    assert.match(pivotCss, /\.scroll\s*\{[^}]*overscroll-behavior-x:\s*contain;\s*overscroll-behavior-y:\s*auto;/);

    const ganttCss = readRel(UI_KIT_SRC, 'arc/blocks/gantt-timeline/gantt-timeline.module.css');
    assert.match(ganttCss, /\.panelScroll\s*\{[^}]*overscroll-behavior:\s*auto;/);
    assert.match(ganttCss, /\.panelScroll\[data-sheet\]\s*\{\s*overscroll-behavior:\s*contain;\s*\}/);
    assert.match(ganttCss, /\.ownerList\s*\{[^}]*overscroll-behavior:\s*contain;/);

    const kanbanCss = readRel(UI_KIT_SRC, 'arc/blocks/kanban-board/kanban-board.module.css');
    assert.match(kanbanCss, /\.board\[data-mode="status"\]\s+\.cell\s*\{[^}]*overscroll-behavior:\s*auto;/);
    assert.match(kanbanCss, /\.peekScroll\s*\{[^}]*overscroll-behavior:\s*contain;/);

    const calCss = readRel(UI_KIT_SRC, 'arc/blocks/month-calendar/month-calendar.module.css');
    assert.match(calCss, /\.paneScroll\s*\{[^}]*overscroll-behavior:\s*auto;/);
    assert.match(calCss, /:global\(aside\[data-sheet\]\)\s+\.paneScroll\s*\{\s*overscroll-behavior:\s*contain;\s*\}/);

    const chatCss = readRel(UI_KIT_SRC, 'arc/blocks/ai-chat/chat.module.css');
    assert.match(chatCss, /\.scroller\s*\{[^}]*overscroll-behavior:\s*auto;/);
    assert.match(chatCss, /\.menu\s*\{[^}]*overscroll-behavior:\s*contain;/);
  });

  test('4. PanelSurface / DashboardPanel and Base panel primitives emit the unified data-bi-panel contract', () => {
    assert.equal(BI_PANEL_SURFACE_CLASS, 'bi-panel-surface');
    assert.equal(BI_PANEL_ATTR, 'data-bi-panel');
    assert.equal(DashboardPanel, PanelSurface);

    const panelHtml = renderToStaticMarkup(
      React.createElement(
        PanelSurface,
        { as: 'article', padding: 'sm', 'data-testid': 'kpi-panel' } as React.ComponentProps<typeof PanelSurface>,
        React.createElement('p', null, 'KPI content'),
      ),
    );
    assert.match(panelHtml, /^<article\b/);
    assert.match(panelHtml, /class="[^"]*bi-panel-surface[^"]*"/);
    assert.match(panelHtml, /data-bi-panel="true"/);
    assert.match(panelHtml, /data-panel-padding="sm"/);

    const staticPanelHtml = renderToStaticMarkup(
      React.createElement(PanelSurface, { interactive: false }, 'Static panel'),
    );
    assert.match(staticPanelHtml, /data-bi-panel="false"/);
    assert.doesNotMatch(staticPanelHtml, /bi-panel-surface/);

    const metricHtml = renderToStaticMarkup(
      React.createElement(MetricCard, {
        label: 'Active Users',
        value: 1280,
        context: 'Last 30 days',
      }),
    );
    assert.match(metricHtml, /data-bi-panel="true"/);

    const tableHtml = renderToStaticMarkup(
      React.createElement(SortableDataTable<{ id: string; name: string }>, {
        rows: [{ id: '1', name: 'Alpha' }],
        columns: [{ key: 'name', label: 'Name' }],
        rowKey: 'id',
      }),
    );
    assert.match(tableHtml, /data-bi-panel="auto-nested"/);

    // Base blocks opt into data-bi-panel="true"
    for (const relPath of [
      'arc/blocks/mrr-waterfall/mrr-waterfall.tsx',
      'arc/blocks/budget-variance/budget-variance.tsx',
      'arc/blocks/small-multiples/small-multiples.tsx',
      'arc/blocks/kpi-drilldown/kpi-drilldown.tsx',
      'arc/blocks/revenue-globe/revenue-globe.tsx',
      'arc/blocks/activity-feed/activity-feed.tsx',
      'arc/blocks/uptime-status/uptime-status.tsx',
      'arc/blocks/pivot-builder/pivot-builder.tsx',
    ]) {
      const tsx = readRel(UI_KIT_SRC, relPath);
      assert.match(tsx, /data-bi-panel="true"/, `${relPath} must emit data-bi-panel="true"`);
    }

    // Re-exported through bi-shell/layouts
    const biShellLayouts = readRel(BI_SHELL_SRC, 'layouts.ts');
    assert.match(biShellLayouts, /DashboardPanel/);
    assert.match(biShellLayouts, /PanelSurface/);
    assert.match(biShellLayouts, /BI_PANEL_SURFACE_CLASS/);
  });

  test('5. foundation.css and factory-themes.css define light/dark/high-contrast/reduced-motion panel hover contract with zero layout shift', () => {
    const foundationCss = readRel(UI_KIT_SRC, 'arc/foundation.css');
    const factoryThemesCss = readRel(UI_KIT_SRC, 'theme/factory-themes.css');

    for (const token of [
      '--panel-hover-border',
      '--panel-hover-ring',
      '--panel-hover-shadow',
      '--panel-scroll-hover-border',
      '--panel-scroll-hover-ring',
      '--panel-scroll-hover-shadow',
      '--panel-transition',
    ]) {
      assert.ok(foundationCss.includes(`${token}:`), `foundation.css must define ${token}`);
    }

    // Covers data-bi-panel, bi-panel-surface, AND consumer [data-surface="card"]
    assert.ok(
      foundationCss.includes(
        ':is([data-bi-panel]:not([data-bi-panel="false"]), .bi-panel-surface, [data-surface="card"])',
      ),
    );
    // Scrollable panel hover elevation
    assert.ok(foundationCss.includes(':has([data-scroll-area][data-scrollable="true"])'));
    // Keyboard focus-visible / focus-within support
    assert.ok(foundationCss.includes(':is(:focus-visible, :has(:focus-visible))'));
    // High-contrast mode in both foundation.css and factory-themes.css
    assert.match(foundationCss, /:root\[data-contrast="high"\]\s*\{[^}]*--panel-hover-border:/);
    assert.match(factoryThemesCss, /:root\[data-theme="light"\]\[data-contrast="high"\][^{]*\{[^}]*--panel-hover-border:/);
    assert.match(factoryThemesCss, /:root\[data-theme="dark"\]\[data-contrast="high"\][^{]*\{[^}]*--panel-hover-border:/);

    // Reduced motion via both media query and data-reduce-motion attribute
    assert.match(foundationCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[^}]*transition:\s*none;/);
    assert.match(foundationCss, /:root\[data-reduce-motion="true"\][^}]*transition:\s*none;/);

    // Zero layout shift: panel hover block must not use transform/translate/scale
    const panelSection = foundationCss.slice(
      foundationCss.indexOf('Unified Base Dashboard Panel Hover'),
    );
    assert.doesNotMatch(panelSection, /\btransform\s*:/, 'Base panel hover must not shift layout via transform');
  });
});
