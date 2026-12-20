import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, test } from 'node:test';

const UI_KIT_SRC = resolve(import.meta.dirname, '../src');

type Oklab = readonly [number, number, number];

function oklchToOklab(L: number, C: number, H: number): Oklab {
  const hRad = (H * Math.PI) / 180;
  return [L, C * Math.cos(hRad), C * Math.sin(hRad)];
}

function oklabToRelativeLuminance([L, a, b]: Oklab): number {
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

function mixOklab(c1: Oklab, c2: Oklab, weight1: number): Oklab {
  const weight2 = 1 - weight1;
  return [
    c1[0] * weight1 + c2[0] * weight2,
    c1[1] * weight1 + c2[1] * weight2,
    c1[2] * weight1 + c2[2] * weight2,
  ];
}

function wcagContrastLab(c1: Oklab, c2: Oklab): number {
  const l1 = oklabToRelativeLuminance(c1);
  const l2 = oklabToRelativeLuminance(c2);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function parseOklchCss(raw: string | undefined): Oklab | null {
  if (!raw) return null;
  const match = raw.match(/oklch\(\s*([\d.]+)(%?)\s+([\d.]+)\s+([\d.]+)/);
  if (!match) return null;
  const L = match[2] === '%' ? Number(match[1]) / 100 : Number(match[1]);
  return oklchToOklab(L, Number(match[3]), Number(match[4]));
}

describe('Dark Theme WCAG AA+ Contrast Baseline', () => {
  test('foundation.css enforces 3-layer dark surface gradient and WCAG AA+ text & semantic contrast', () => {
    const foundationCss = readFileSync(join(UI_KIT_SRC, 'arc/foundation.css'), 'utf-8');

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

    const canvas = oklchToOklab(0.145, 0.008, 265);
    const card = oklchToOklab(0.205, 0.009, 265);
    const floating = oklchToOklab(0.278, 0.011, 265);
    const primary = oklchToOklab(0.955, 0.004, 265);
    const secondary = oklchToOklab(0.815, 0.009, 265);
    const muted = oklchToOklab(0.715, 0.01, 265);

    // Distinct 3-layer lightness ladder
    assert.ok(card[0] - canvas[0] >= 0.05, 'card layer must step >= 0.05 above canvas');
    assert.ok(floating[0] - card[0] >= 0.06, 'floating layer must step >= 0.06 above card');

    for (const surface of [canvas, card, floating]) {
      assert.ok(wcagContrastLab(primary, surface) >= 11);
      assert.ok(wcagContrastLab(secondary, surface) >= 6);
      assert.ok(wcagContrastLab(muted, surface) >= 4.5);
    }

    const semanticTones: ReadonlyArray<readonly [string, Oklab]> = [
      ['teal', oklchToOklab(0.8, 0.145, 180)],
      ['sky', oklchToOklab(0.78, 0.145, 234)],
      ['orchid', oklchToOklab(0.77, 0.175, 324)],
      ['violet', oklchToOklab(0.76, 0.165, 288)],
      ['rose', oklchToOklab(0.74, 0.195, 14)],
      ['amber', oklchToOklab(0.84, 0.165, 78)],
      ['green', oklchToOklab(0.79, 0.175, 154)],
    ];
    for (const [name, tone] of semanticTones) {
      const ratio = wcagContrastLab(tone, card);
      assert.ok(
        ratio >= 4.5,
        `dark semantic tone "${name}" contrast (${ratio.toFixed(2)}:1) must be >= 4.5:1 on card`,
      );
    }
  });

  test('ALL dark palettes in factory-themes.css pass WCAG AA+ text (>=6:1 secondary, >=4.5:1 muted) and dark badge contrast across all surface layers', () => {
    const factoryCss = readFileSync(join(UI_KIT_SRC, 'theme/factory-themes.css'), 'utf-8');
    const badgeCss = readFileSync(join(UI_KIT_SRC, 'arc/badge/badge.module.css'), 'utf-8');

    // Verify midnight 3-layer ladder & standalone midnight selector support
    assert.ok(factoryCss.includes('--background: oklch(0.145 0.008 265);'));
    assert.ok(factoryCss.includes('--panel: oklch(0.205 0.009 265);'));
    assert.ok(factoryCss.includes('--popover: oklch(0.278 0.011 265);'));
    assert.ok(factoryCss.includes(':root[data-palette="midnight"]:not([data-theme="light"])'));
    assert.ok(factoryCss.includes('--surface-border: var(--border);'));

    // Extract actual color-mix weights from :root[data-theme="dark"][data-palette]
    const secMatch = factoryCss.match(
      /--text-secondary:\s*color-mix\(in oklab,\s*var\(--foreground\)\s+(\d+)%,\s*var\(--background\)\);/,
    );
    const mutMatch = factoryCss.match(
      /--text-muted:\s*color-mix\(in oklab,\s*var\(--foreground\)\s+(\d+)%,\s*var\(--background\)\);/,
    );
    assert.ok(secMatch, 'dark palette --text-secondary color-mix must exist');
    assert.ok(mutMatch, 'dark palette --text-muted color-mix must exist');
    const secWeight = Number(secMatch[1]) / 100;
    const mutWeight = Number(mutMatch[1]) / 100;

    // Extract actual dark badge tint & ink weights
    const badgeMatch = badgeCss.match(
      /:global\(:root\[data-theme="dark"\]\)\s*\.badge\s*\{[^}]*--badge-tint:\s*(\d+)%;[^}]*--badge-ink:\s*(\d+)%;/,
    );
    assert.ok(badgeMatch, 'dark .badge tint & ink weights must exist');
    const badgeTint = Number(badgeMatch[1]) / 100;
    const badgeInk = Number(badgeMatch[2]) / 100;

    const semanticTones: ReadonlyArray<readonly [string, Oklab]> = [
      ['teal', oklchToOklab(0.8, 0.145, 180)],
      ['sky', oklchToOklab(0.78, 0.145, 234)],
      ['orchid', oklchToOklab(0.77, 0.175, 324)],
      ['violet', oklchToOklab(0.76, 0.165, 288)],
      ['rose', oklchToOklab(0.74, 0.195, 14)],
      ['amber', oklchToOklab(0.84, 0.165, 78)],
      ['green', oklchToOklab(0.79, 0.175, 154)],
    ];

    const paletteRegex = /:root\[data-theme="dark"\]\[data-palette="([^"]+)"\][^{]*\{([^}]*)\}/g;
    let checkedPalettes = 0;
    let match: RegExpExecArray | null;
    while ((match = paletteRegex.exec(factoryCss)) !== null) {
      const paletteName = match[1]!;
      const body = match[2]!;
      const vars = new Map<string, string>();
      for (const vm of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
        vars.set(vm[1]!, vm[2]!.trim());
      }
      const bg = parseOklchCss(vars.get('--background'));
      const fg = parseOklchCss(vars.get('--foreground'));
      const panel = parseOklchCss(vars.get('--panel'));
      const popover = parseOklchCss(vars.get('--popover'));
      const mutedBg = parseOklchCss(vars.get('--muted'));
      assert.ok(bg && fg && panel && popover, `Palette "${paletteName}" missing core dark tokens`);
      checkedPalettes += 1;

      const secColor = mixOklab(fg, bg, secWeight);
      const mutColor = mixOklab(fg, bg, mutWeight);
      const surfaces: ReadonlyArray<readonly [string, Oklab]> = [
        ['background', bg],
        ['panel', panel],
        ['popover', popover],
        ...(mutedBg ? ([['muted', mutedBg]] as const) : []),
      ];

      for (const [surfaceName, surface] of surfaces) {
        const secRatio = wcagContrastLab(secColor, surface);
        const mutRatio = wcagContrastLab(mutColor, surface);
        assert.ok(
          secRatio >= 6.0,
          `Palette "${paletteName}" --text-secondary on ${surfaceName} (${secRatio.toFixed(2)}:1) must be >= 6.0:1`,
        );
        assert.ok(
          mutRatio >= 4.5,
          `Palette "${paletteName}" --text-muted on ${surfaceName} (${mutRatio.toFixed(2)}:1) must be >= 4.5:1`,
        );
      }

      for (const [toneName, tone] of semanticTones) {
        const badgeBg = mixOklab(tone, panel, badgeTint);
        const badgeFg = mixOklab(tone, fg, badgeInk);
        const badgeRatio = wcagContrastLab(badgeFg, badgeBg);
        assert.ok(
          badgeRatio >= 4.5,
          `Palette "${paletteName}" dark badge tone "${toneName}" (${badgeRatio.toFixed(2)}:1) must be >= 4.5:1`,
        );
      }
    }

    assert.ok(checkedPalettes >= 50, `Expected >= 50 dark palettes audited, found ${checkedPalettes}`);
  });

  test('component dark-mode contrast refinements preserve light mode, sorted headers, high-contrast gridlines, and sibling tooltip borders', () => {
    const barChartCss = readFileSync(join(UI_KIT_SRC, 'arc/bar-chart/bar-chart.module.css'), 'utf-8');
    const lineChartCss = readFileSync(join(UI_KIT_SRC, 'arc/line-chart/line-chart.module.css'), 'utf-8');
    const waterfallCss = readFileSync(
      join(UI_KIT_SRC, 'arc/blocks/mrr-waterfall/mrr-waterfall.module.css'),
      'utf-8',
    );
    const treemapCss = readFileSync(join(UI_KIT_SRC, 'arc/treemap/treemap.module.css'), 'utf-8');
    const sunburstCss = readFileSync(join(UI_KIT_SRC, 'arc/sunburst/sunburst.module.css'), 'utf-8');
    const funnelCss = readFileSync(
      join(UI_KIT_SRC, 'arc/funnel-chart/funnel-chart.module.css'),
      'utf-8',
    );
    const tableCss = readFileSync(
      join(UI_KIT_SRC, 'arc/sortable-data-table/sortable-data-table.module.css'),
      'utf-8',
    );

    // High-contrast mode exclusion on dark chart gridlines
    assert.ok(barChartCss.includes(':global(:root[data-theme="dark"]:not([data-contrast="high"])) .grid'));
    assert.ok(lineChartCss.includes(':global(:root[data-theme="dark"]:not([data-contrast="high"])) .grid'));
    assert.ok(waterfallCss.includes(':global(:root[data-theme="dark"]:not([data-contrast="high"])) .grid'));

    // Consistent dark tooltip border across sibling chart primitives
    for (const css of [lineChartCss, treemapCss, sunburstCss, funnelCss]) {
      assert.match(css, /:global\(:root\[data-theme="dark"\]\)\s*\.tooltip\s*\{\s*border-color:\s*var\(--border-strong\);/);
    }

    // SortableDataTable preserves light-mode th color and dark th[data-sorted] fill & color
    assert.ok(tableCss.includes('border-bottom: 1px solid var(--border); color: var(--text-muted);'));
    assert.ok(tableCss.includes(':global(:root[data-theme="dark"]) .table th { color: var(--text-secondary); }'));
    assert.ok(tableCss.includes(':global(:root[data-theme="dark"]) .table th:not([data-sorted])'));
    assert.ok(tableCss.includes(':global(:root[data-theme="dark"]) .table th[data-sorted] { color: var(--foreground); }'));
  });
});
