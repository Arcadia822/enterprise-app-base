import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, test } from 'node:test';

const UI_KIT_SRC = resolve(import.meta.dirname, '../src');

function oklchToRelativeLuminance(L: number, C: number, H: number): number {
  const hRad = (H * Math.PI) / 180;
  const a = C * Math.cos(hRad);
  const b = C * Math.sin(hRad);
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  const r = Math.max(0, Math.min(1, +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s));
  const g = Math.max(0, Math.min(1, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s));
  const bl = Math.max(0, Math.min(1, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s));
  return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
}

function wcagContrast(
  c1: readonly [number, number, number],
  c2: readonly [number, number, number],
): number {
  const l1 = oklchToRelativeLuminance(c1[0], c1[1], c1[2]);
  const l2 = oklchToRelativeLuminance(c2[0], c2[1], c2[2]);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

describe('Dark Theme WCAG AA+ Contrast Baseline', () => {
  test('foundation.css and factory-themes.css enforce 3-layer dark surface gradient and WCAG AA+ text & semantic contrast', () => {
    const foundationCss = readFileSync(join(UI_KIT_SRC, 'arc/foundation.css'), 'utf-8');
    const factoryCss = readFileSync(join(UI_KIT_SRC, 'theme/factory-themes.css'), 'utf-8');

    // 3-layer surface gradient tokens present in both foundation.css and factory-themes.css
    assert.ok(foundationCss.includes('--background: oklch(14.5% .008 265);'));
    assert.ok(foundationCss.includes('--surface: oklch(20.5% .009 265);'));
    assert.ok(foundationCss.includes('--surface-muted: oklch(24.8% .01 265);'));
    assert.ok(foundationCss.includes('--surface-raised: oklch(27.8% .011 265);'));
    assert.ok(foundationCss.includes('--foreground: oklch(95.5% .004 265);'));
    assert.ok(foundationCss.includes('--text-secondary: oklch(81.5% .009 265);'));
    assert.ok(foundationCss.includes('--text-muted: oklch(71.5% .01 265);'));
    assert.ok(foundationCss.includes('--border: oklch(100% 0 0 / .16);'));
    assert.ok(foundationCss.includes('--border-subtle: oklch(100% 0 0 / .11);'));
    assert.ok(foundationCss.includes('--border-strong: oklch(100% 0 0 / .28);'));

    assert.ok(factoryCss.includes('--background: oklch(0.145 0.008 265);'));
    assert.ok(factoryCss.includes('--panel: oklch(0.205 0.009 265);'));
    assert.ok(factoryCss.includes('--popover: oklch(0.278 0.011 265);'));
    assert.ok(factoryCss.includes('--text-secondary: color-mix(in oklab, var(--foreground) 82%, var(--background));'));
    assert.ok(factoryCss.includes('--text-muted: color-mix(in oklab, var(--foreground) 70%, var(--background));'));
    assert.ok(factoryCss.includes('--border: color-mix(in oklab, var(--foreground) 17%, var(--panel));'));
    assert.ok(factoryCss.includes('--border-subtle: color-mix(in oklab, var(--foreground) 11%, var(--panel));'));
    assert.ok(factoryCss.includes('--border-strong: color-mix(in oklab, var(--foreground) 29%, var(--panel));'));
    assert.ok(factoryCss.includes('--surface-border: var(--border);'));

    const canvas: readonly [number, number, number] = [0.145, 0.008, 265];
    const card: readonly [number, number, number] = [0.205, 0.009, 265];
    const floating: readonly [number, number, number] = [0.278, 0.011, 265];
    const primary: readonly [number, number, number] = [0.955, 0.004, 265];
    const secondary: readonly [number, number, number] = [0.815, 0.009, 265];
    const muted: readonly [number, number, number] = [0.715, 0.01, 265];

    // Distinct 3-layer lightness ladder
    assert.ok(card[0] - canvas[0] >= 0.05, 'card layer must step >= 0.05 above canvas');
    assert.ok(floating[0] - card[0] >= 0.06, 'floating layer must step >= 0.06 above card');

    // Text contrast across all 3 dark surfaces
    for (const surface of [canvas, card, floating]) {
      assert.ok(wcagContrast(primary, surface) >= 11, `primary contrast on L=${surface[0]} must be >= 11:1`);
      assert.ok(wcagContrast(secondary, surface) >= 6, `secondary contrast on L=${surface[0]} must be >= 6:1`);
      assert.ok(wcagContrast(muted, surface) >= 4.5, `muted contrast on L=${surface[0]} must be >= 4.5:1`);
    }

    // All 7 semantic tones achieve >= 4.5:1 WCAG AA contrast on dark card surface
    const semanticTones: ReadonlyArray<readonly [string, readonly [number, number, number]]> = [
      ['teal', [0.8, 0.145, 180]],
      ['sky', [0.78, 0.145, 234]],
      ['orchid', [0.77, 0.175, 324]],
      ['violet', [0.76, 0.165, 288]],
      ['rose', [0.74, 0.195, 14]],
      ['amber', [0.84, 0.165, 78]],
      ['green', [0.79, 0.175, 154]],
    ];
    for (const [name, tone] of semanticTones) {
      const ratio = wcagContrast(tone, card);
      assert.ok(ratio >= 4.5, `dark semantic tone "${name}" contrast (${ratio.toFixed(2)}:1) must be >= 4.5:1 on card`);
    }
  });

  test('component dark-mode contrast refinements are present in badge, charts, and sortable-data-table', () => {
    const badgeCss = readFileSync(join(UI_KIT_SRC, 'arc/badge/badge.module.css'), 'utf-8');
    const barChartCss = readFileSync(join(UI_KIT_SRC, 'arc/bar-chart/bar-chart.module.css'), 'utf-8');
    const lineChartCss = readFileSync(join(UI_KIT_SRC, 'arc/line-chart/line-chart.module.css'), 'utf-8');
    const waterfallCss = readFileSync(join(UI_KIT_SRC, 'arc/blocks/mrr-waterfall/mrr-waterfall.module.css'), 'utf-8');
    const tableCss = readFileSync(join(UI_KIT_SRC, 'arc/sortable-data-table/sortable-data-table.module.css'), 'utf-8');

    assert.ok(badgeCss.includes('--badge-tint: 16%; --badge-ink: 96%;'));
    assert.ok(barChartCss.includes(':global(:root[data-theme="dark"]) .grid'));
    assert.ok(lineChartCss.includes(':global(:root[data-theme="dark"]) .grid'));
    assert.ok(lineChartCss.includes(':global(:root[data-theme="dark"]) .tooltip { border-color: var(--border-strong); }'));
    assert.ok(waterfallCss.includes(':global(:root[data-theme="dark"]) .grid'));
    assert.ok(tableCss.includes('color: var(--text-secondary);'));
    assert.ok(tableCss.includes(':global(:root[data-theme="dark"]) .table th'));
  });
});
