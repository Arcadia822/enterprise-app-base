import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  Accordion,
  Breadcrumb,
  CodeBlock,
  Combobox,
  ContextMenu,
  Drawer,
  DrawerContent,
  DrawerTrigger,
  JsonViewer,
  MultiSelect,
  Pagination,
  RadioGroup,
  Slider,
  StatusDot,
  Stepper,
  Timeline,
  TreeView,
} from '../src/arc/index.ts';
import { getCollator, getDateTimeFormatter, getNumberFormatter, isZhLocale } from '../src/arc/lib/intl.ts';
import { sortTableRows } from '../src/arc/sortable-data-table/sortable-data-table.tsx';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const UI_KIT_ROOT = path.resolve(TEST_DIR, '..');
const SRC_DIR = path.join(UI_KIT_ROOT, 'src');
const ARC_DIR = path.join(SRC_DIR, 'arc');

const NEW_PRIMITIVES = [
  'accordion',
  'breadcrumb',
  'combobox',
  'context-menu',
  'drawer',
  'multi-select',
  'pagination',
  'radio-group',
  'slider',
  'status-dot',
  'stepper',
  'timeline',
  'tree-view',
  'code-block',
  'json-viewer',
] as const;

describe('ui-kit v7 adapted primitives & theme/i18n compliance', () => {
  test('1. all 15 new primitives are exported in package.json, src/arc/index.ts, and src/index.ts', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(UI_KIT_ROOT, 'package.json'), 'utf8')) as {
      exports: Record<string, string>;
    };
    const arcBarrel = fs.readFileSync(path.join(ARC_DIR, 'index.ts'), 'utf8');
    const rootBarrel = fs.readFileSync(path.join(SRC_DIR, 'index.ts'), 'utf8');

    for (const name of NEW_PRIMITIVES) {
      assert.equal(pkg.exports[`./arc/${name}`], `./src/arc/${name}/index.ts`, `missing package export for ${name}`);
      assert.ok(arcBarrel.includes(`./${name}/index.ts`), `missing arc barrel export for ${name}`);
      assert.ok(rootBarrel.includes(`./arc/${name}/index.ts`), `missing root barrel export for ${name}`);
    }
  });

  test('2. all 15 new primitives stay dependency-clean, reduced-motion-safe, and free of raw colors/z-index', () => {
    for (const name of NEW_PRIMITIVES) {
      const dir = path.join(ARC_DIR, name);
      const tsx = fs.readFileSync(path.join(dir, `${name}.tsx`), 'utf8');
      const css = fs.readFileSync(path.join(dir, `${name}.module.css`), 'utf8');

      assert.doesNotMatch(tsx, /hugeicons/i, `${name} must not depend on hugeicons`);
      assert.doesNotMatch(tsx, /from\s+["']next\//, `${name} must not import next/*`);
      assert.doesNotMatch(tsx, /@radix-ui\/react-accordion/, `${name} must not import uninstalled radix accordion`);
      assert.doesNotMatch(tsx, /@local-bi\/(?:i18n|bi-shell|app-shell|platform-core|analytics-core|data-core)/, `${name} violates Layer 1 purity`);

      assert.ok(css.includes('@media (prefers-reduced-motion: reduce)'), `${name}.module.css missing OS reduced-motion rule`);
      assert.ok(css.includes(':global(:root[data-reduce-motion="true"])'), `${name}.module.css missing data-reduce-motion rule`);
      assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/, `${name}.module.css contains hardcoded hex color`);
      assert.doesNotMatch(css, /\bz-index\s*:\s*(?:[1-9]\d+)\b/, `${name}.module.css contains hardcoded z-index >= 10`);
    }
  });

  test('3. theme compliance fixes remove raw oklch() shadows, hardcoded z-index >= 10, and mobile 16px literal', () => {
    const commandPaletteCss = fs.readFileSync(path.join(ARC_DIR, 'command-palette/command-palette.module.css'), 'utf8');
    const imageCompareCss = fs.readFileSync(path.join(ARC_DIR, 'image-compare/image-compare.module.css'), 'utf8');
    const kbdCss = fs.readFileSync(path.join(ARC_DIR, 'kbd/kbd.module.css'), 'utf8');
    const datePickerCss = fs.readFileSync(path.join(ARC_DIR, 'date-picker/date-picker.module.css'), 'utf8');
    const foundationCss = fs.readFileSync(path.join(ARC_DIR, 'foundation.css'), 'utf8');

    assert.doesNotMatch(commandPaletteCss, /oklch\(/i);
    assert.doesNotMatch(imageCompareCss, /oklch\(/i);
    assert.doesNotMatch(kbdCss, /oklch\(/i);
    assert.ok(datePickerCss.includes('font-size: var(--text-field);'));
    assert.doesNotMatch(datePickerCss, /font-size:\s*16px/);
    assert.ok(foundationCss.includes('--z-tooltip:'));
    assert.ok(foundationCss.includes('--z-drag-overlay:'));

    const allCssFiles: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.module.css')) allCssFiles.push(full);
      }
    };
    walk(ARC_DIR);

    for (const file of allCssFiles) {
      const css = fs.readFileSync(file, 'utf8');
      const rel = path.relative(ARC_DIR, file);
      assert.doesNotMatch(css, /\bz-index\s*:\s*(?:[1-9]\d+)\b/, `${rel} contains hardcoded z-index >= 10`);
    }

    const heatmapCss = fs.readFileSync(path.join(ARC_DIR, 'activity-heatmap/activity-heatmap.module.css'), 'utf8');
    assert.ok(heatmapCss.includes('.month[data-clipped]'));
    assert.ok(heatmapCss.includes('.grid[data-reveal="done"] .cell'));
  });

  test('4. intl helpers cache formatters and sortTableRows respects locale', () => {
    assert.strictEqual(getNumberFormatter('en-US'), getNumberFormatter('en-US'));
    assert.strictEqual(getDateTimeFormatter('zh-CN', { month: 'short' }), getDateTimeFormatter('zh-CN', { month: 'short' }));
    assert.strictEqual(getCollator('en', { numeric: true }), getCollator('en', { numeric: true }));
    assert.equal(isZhLocale('zh-CN'), true);
    assert.equal(isZhLocale('en-US'), false);

    const rows = [
      { id: '1', name: 'Item 10' },
      { id: '2', name: 'Item 2' },
      { id: '3', name: 'Item 1' },
    ];
    const sorted = sortTableRows(rows, [{ key: 'name', label: 'Name' }], { key: 'name', direction: 'asc' }, 'en-US');
    assert.deepEqual(sorted.map((r) => r.id), ['3', '2', '1']);
  });

  test('5. all 15 new primitives SSR-render cleanly with localized labels/locale props', () => {
    const htmlChecks: Array<[string, string]> = [
      ['accordion', renderToStaticMarkup(React.createElement(Accordion, { items: [{ title: 'Q1', content: 'A1' }], labels: { regionLabel: 'FAQ' } }))],
      ['breadcrumb', renderToStaticMarkup(React.createElement(Breadcrumb, { items: [{ label: 'Home', href: '/' }, { label: 'Reports' }], ariaLabel: 'Nav path' }))],
      ['combobox', renderToStaticMarkup(React.createElement(Combobox, { label: 'Owner', options: [{ value: 'a', label: 'Alice' }], labels: { clearSelection: 'Clear', optionsLabel: 'Choices' } }))],
      ['context-menu', renderToStaticMarkup(React.createElement(ContextMenu, { label: 'Row menu', items: [{ id: 'open', label: 'Open' }], children: React.createElement('span', null, 'Target') }))],
      ['drawer', renderToStaticMarkup(React.createElement(Drawer, { open: false, children: [React.createElement(DrawerTrigger, { key: 't' }, 'Open'), React.createElement(DrawerContent, { key: 'c', title: 'Details', closeLabel: 'Close', children: 'Body' })] }))],
      ['multi-select', renderToStaticMarkup(React.createElement(MultiSelect, { label: 'Tags', options: [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }, { value: 'c', label: 'Gamma' }], defaultValue: ['a', 'b', 'c'], locale: 'en-US', labels: { clear: 'Clear tags' } }))],
      ['pagination', renderToStaticMarkup(React.createElement(Pagination, { page: 2, pageCount: 10, onPageChange: () => {}, locale: 'en-US', labels: { previous: 'Prev', next: 'Next', page: (n) => `P${n}` } }))],
      ['radio-group', renderToStaticMarkup(React.createElement(RadioGroup, { label: 'Mode', options: [{ value: 'a', label: 'Auto' }, { value: 'm', label: 'Manual' }], value: 'a', onValueChange: () => {} }))],
      ['slider', renderToStaticMarkup(React.createElement(Slider, { label: 'Limit', defaultValue: 50, locale: 'en-US' }))],
      ['status-dot', renderToStaticMarkup(React.createElement(StatusDot, { status: 'online', labels: { online: 'Healthy' } }))],
      ['stepper', renderToStaticMarkup(React.createElement(Stepper, { steps: [{ id: '1', label: 'One' }, { id: '2', label: 'Two' }], current: 1, locale: 'en-US', labels: { complete: 'Done', upcoming: 'Pending', error: 'Failed' } }))],
      ['timeline', renderToStaticMarkup(React.createElement(Timeline, { label: 'History', now: Date.UTC(2026, 0, 2, 12), locale: 'en-US', events: [{ id: 'e1', at: Date.UTC(2026, 0, 2, 11, 45), actor: 'System', title: 'synced' }], labels: { today: 'Current day' } }))],
      ['tree-view', renderToStaticMarkup(React.createElement(TreeView, { nodes: [{ id: 'root', label: 'src', children: [{ id: 'f1', label: 'index.ts' }] }], defaultExpandedIds: ['root'], 'aria-label': 'Files' }))],
      ['code-block', renderToStaticMarkup(React.createElement(CodeBlock, { code: 'const x = 1;', filename: 'demo.ts', language: 'ts', labels: { copy: 'Copy snippet', selectableRegion: 'Snippet' } }))],
      ['json-viewer', renderToStaticMarkup(React.createElement(JsonViewer, { data: { ok: true, count: 3 }, locale: 'en-US', labels: { expandAll: 'Open all', collapseAll: 'Fold all' } }))],
    ];

    for (const [name, markup] of htmlChecks) {
      assert.ok(markup.length > 0, `${name} rendered empty SSR markup`);
    }
    assert.ok(htmlChecks.find(([n]) => n === 'status-dot')![1].includes('Healthy'));
    assert.ok(htmlChecks.find(([n]) => n === 'pagination')![1].includes('aria-label="Prev"'));
    assert.ok(htmlChecks.find(([n]) => n === 'timeline')![1].includes('Current day'));
  });
});
