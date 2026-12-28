import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import {
  SINGLE_LINE_CELL_ATTR,
  SingleLineCell,
  formatSingleLineCellValue,
  type SingleLineCellProps,
} from '../src/index.ts';

interface GuardViolation {
  file: string;
  line: number;
  column: number;
  code: string;
  message: string;
}

interface GuardModule {
  lintSingleLineCellsSource: (content: string, relPath: string) => { violations: GuardViolation[] };
  scanSingleLineCells: (rootDir?: string) => {
    ok: boolean;
    rootDir: string;
    scannedFiles: number;
    violationCount: number;
    violations: GuardViolation[];
  };
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');
const UI_KIT_SRC = path.join(REPO_ROOT, 'packages/ui-kit/src');
const GUARD_SCRIPT = path.join(REPO_ROOT, 'scripts/check-single-line-cells.mjs');

async function loadGuardModule(): Promise<GuardModule> {
  return (await import(pathToFileURL(GUARD_SCRIPT).href)) as GuardModule;
}

function typecheckVirtualSnippet(snippet: string): readonly ts.Diagnostic[] {
  const virtualFile = path.join(REPO_ROOT, 'packages/ui-kit/test/__virtual_single_line_cell__.tsx');
  const configPath = path.join(REPO_ROOT, 'packages/ui-kit/tsconfig.json');
  const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(
    configFile.config,
    ts.sys,
    path.dirname(configPath),
  );
  const host = ts.createCompilerHost(parsed.options);
  const origGetSourceFile = host.getSourceFile.bind(host);
  const origFileExists = host.fileExists.bind(host);
  const origReadFile = host.readFile.bind(host);

  host.getSourceFile = (fileName, languageVersion, onError, shouldCreateNewSourceFile) => {
    if (path.resolve(fileName) === path.resolve(virtualFile)) {
      return ts.createSourceFile(fileName, snippet, languageVersion, true, ts.ScriptKind.TSX);
    }
    return origGetSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
  };
  host.fileExists = (fileName) =>
    path.resolve(fileName) === path.resolve(virtualFile) || origFileExists(fileName);
  host.readFile = (fileName) =>
    path.resolve(fileName) === path.resolve(virtualFile) ? snippet : origReadFile(fileName);

  const program = ts.createProgram([virtualFile], { ...parsed.options, noEmit: true }, host);
  const sf = program.getSourceFile(virtualFile);
  assert.ok(sf, 'Virtual TSX source file must load in TypeScript program');
  return [
    ...program.getSyntacticDiagnostics(sf),
    ...program.getSemanticDiagnostics(sf),
  ];
}

describe('SingleLineCell component & single-line cell static guard', () => {
  test('1. SingleLineCell renders scalar values, handles 0/null/empty/newlines, tooltip/title, align, muted, and testId', () => {
    assert.equal(SINGLE_LINE_CELL_ATTR, 'data-single-line-cell');

    const basicHtml = renderToStaticMarkup(
      React.createElement(SingleLineCell, {
        value: 'Approved',
        tooltip: 'Stage 2 · Reviewer A',
        align: 'left',
        testId: 'cell-basic',
      }),
    );
    assert.match(basicHtml, /^<span\b/);
    assert.match(basicHtml, /data-single-line-cell="true"/);
    assert.match(basicHtml, /data-align="left"/);
    assert.match(basicHtml, /data-testid="cell-basic"/);
    assert.match(basicHtml, /title="Stage 2 · Reviewer A"/);
    assert.doesNotMatch(basicHtml, /data-empty=/);
    assert.match(basicHtml, />Approved<\/span>$/);

    // Numeric zero renders "0" (not fallback), right alignment supported
    const zeroHtml = renderToStaticMarkup(
      React.createElement(SingleLineCell, {
        value: 0,
        align: 'right',
        title: 'Zero count',
      }),
    );
    assert.match(zeroHtml, /data-align="right"/);
    assert.match(zeroHtml, /title="Zero count"/);
    assert.doesNotMatch(zeroHtml, /data-empty=/);
    assert.match(zeroHtml, />0<\/span>$/);

    // Null / undefined / blank / NaN fall back cleanly and omit title when not supplied
    for (const emptyVal of [null, undefined, '', '   \n\t  ', Number.NaN, Number.POSITIVE_INFINITY]) {
      const html = renderToStaticMarkup(
        React.createElement(SingleLineCell, { value: emptyVal }),
      );
      assert.match(html, /data-empty="true"/);
      assert.doesNotMatch(html, /\btitle=/);
      assert.match(html, />—<\/span>$/);
    }

    // Custom fallback & muted styling
    const customFallbackHtml = renderToStaticMarkup(
      React.createElement(SingleLineCell, {
        value: null,
        fallback: 'N/A',
        muted: true,
        align: 'center',
      }),
    );
    assert.match(customFallbackHtml, /data-align="center"/);
    assert.match(customFallbackHtml, /data-muted="true"/);
    assert.match(customFallbackHtml, /data-empty="true"/);
    assert.match(customFallbackHtml, />N\/A<\/span>$/);

    // Embedded newlines are collapsed into a single line at runtime
    const multilineValue = 'Line 1\nLine 2\r\nLine 3';
    assert.deepEqual(formatSingleLineCellValue(multilineValue), {
      text: 'Line 1 Line 2 Line 3',
      isEmpty: false,
    });
    const collapsedHtml = renderToStaticMarkup(
      React.createElement(SingleLineCell, { value: multilineValue }),
    );
    assert.match(collapsedHtml, />Line 1 Line 2 Line 3<\/span>$/);

    // tooltip takes precedence over title when both are provided
    const precedenceHtml = renderToStaticMarkup(
      React.createElement(SingleLineCell, {
        value: 'Status',
        tooltip: 'Primary tooltip',
        title: 'Secondary title',
      }),
    );
    assert.match(precedenceHtml, /title="Primary tooltip"/);
  });

  test('2. SingleLineCell CSS enforces single-line block geometry and runtime strips untyped forbidden props', () => {
    const css = fs.readFileSync(
      path.join(UI_KIT_SRC, 'arc/single-line-cell/single-line-cell.module.css'),
      'utf-8',
    );
    assert.match(css, /display:\s*block;/);
    assert.match(css, /white-space:\s*nowrap;/);
    assert.match(css, /overflow:\s*hidden;/);
    assert.match(css, /text-overflow:\s*ellipsis;/);
    assert.match(css, /max-width:\s*100%;/);
    assert.match(css, /height:\s*var\(--single-line-cell-height,\s*1\.5em\);/);
    assert.match(css, /max-height:\s*var\(--single-line-cell-height,\s*1\.5em\);/);
    assert.match(css, /line-height:\s*var\(--single-line-cell-line-height,\s*1\.5em\);/);

    // Runtime defense-in-depth even if TypeScript is bypassed via `as unknown as SingleLineCellProps`
    const bypassedProps = {
      value: 'Only Line',
      children: React.createElement('div', null, 'Illegal second line'),
      subText: 'Illegal subText',
      subtitle: 'Illegal subtitle',
    } as unknown as SingleLineCellProps;
    const html = renderToStaticMarkup(React.createElement(SingleLineCell, bypassedProps));
    assert.match(html, />Only Line<\/span>$/);
    assert.doesNotMatch(html, /Illegal second line/);
    assert.doesNotMatch(html, /Illegal subText/);
    assert.doesNotMatch(html, /Illegal subtitle/);
    assert.doesNotMatch(html, /<div/);
  });

  test('3. TypeScript compile-time contract rejects children, subText, and subtitle on <SingleLineCell>', () => {
    const validDiags = typecheckVirtualSnippet(`
      import React from 'react';
      import { SingleLineCell } from '../src/index.ts';
      export const ok = <SingleLineCell value="Ready" tooltip="Details" align="right" fallback="-" />;
    `);
    assert.equal(
      validDiags.length,
      0,
      `Valid SingleLineCell usage must compile cleanly; got: ${validDiags.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('; ')}`,
    );

    const invalidCases: ReadonlyArray<readonly [string, string]> = [
      ['JSX children', '<SingleLineCell value="A"><span>Extra</span></SingleLineCell>'],
      ['children prop', '<SingleLineCell value="A" children="Extra" />'],
      ['subText prop', '<SingleLineCell value="A" subText="Line 2" />'],
      ['subtitle prop', '<SingleLineCell value="A" subtitle="Line 2" />'],
    ];

    for (const [label, jsx] of invalidCases) {
      const diags = typecheckVirtualSnippet(`
        import React from 'react';
        import { SingleLineCell } from '../src/index.ts';
        export const bad = ${jsx};
      `);
      assert.ok(
        diags.length > 0,
        `TypeScript MUST reject <SingleLineCell> with ${label} at compile time`,
      );
    }
  });

  test('4. Static guard lintSingleLineCellsSource catches cellSub, nested div/br, and SingleLineCell composition with zero false positives', async () => {
    const { lintSingleLineCellsSource } = await loadGuardModule();
    const cleanSource = `
      import React from 'react';
      import { SingleLineCell } from '@local-bi/ui-kit';
      // Comment mentioning styles.cellSub and <div> inside singleTextCell must be ignored.
      const styles = { singleTextCell: 'a', cellSubInline: 'b', cellMuted: 'c' };
      export function CleanTable({ row }: { row: { status: string; note?: string } }) {
        return (
          <table>
            <tbody>
              <tr>
                <td className={styles.singleTextCell}>
                  <SingleLineCell value={row.status} tooltip={row.note} />
                </td>
                <td className={styles.singleTextCell}>
                  <span className={styles.cellSubInline}>{row.status}</span>
                </td>
              </tr>
            </tbody>
          </table>
        );
      }
    `;
    const cleanResult = lintSingleLineCellsSource(cleanSource, 'domains/demo/web/pages/CleanPage.tsx');
    assert.equal(cleanResult.violations.length, 0, 'Clean table page must produce 0 violations');

    const badSource = `
      import React from 'react';
      import { SingleLineCell } from '@local-bi/ui-kit';
      const styles = { singleTextCell: 'a', cellSub: 'b' };
      export function BadTable({ status, detail }: { status: string; detail: string }) {
        return (
          <table>
            <tbody>
              <tr>
                <td className={styles.singleTextCell}>
                  {status}
                  <div className={styles.cellSub}>{detail}</div>
                </td>
                <td className={styles.singleTextCell}>
                  {status}
                  <br />
                  {detail}
                </td>
                <td>
                  <span className="extra cellSub">{detail}</span>
                </td>
                <td>
                  <SingleLineCell value={status} subText={detail}>
                    <div>nested</div>
                  </SingleLineCell>
                </td>
              </tr>
            </tbody>
          </table>
        );
      }
    `;
    const badResult = lintSingleLineCellsSource(badSource, 'domains/demo/web/pages/BadPage.tsx');
    const codes = badResult.violations.map((v) => v.code);
    assert.ok(codes.includes('FORBIDDEN_CELL_SUB'), 'Must block styles.cellSub and className="... cellSub"');
    assert.ok(
      codes.includes('FORBIDDEN_NESTED_DIV_IN_SINGLE_LINE_CELL'),
      'Must block nested <div> inside singleTextCell and <SingleLineCell>',
    );
    assert.ok(
      codes.includes('FORBIDDEN_NESTED_BR_IN_SINGLE_LINE_CELL'),
      'Must block nested <br /> inside singleTextCell',
    );
    assert.ok(
      codes.includes('FORBIDDEN_SINGLE_LINE_CELL_PROP'),
      'Must block subText/subtitle/children props on <SingleLineCell>',
    );
    assert.ok(
      codes.includes('FORBIDDEN_SINGLE_LINE_CELL_CHILDREN'),
      'Must block JSX children inside <SingleLineCell>',
    );
    assert.ok(
      badResult.violations.every((v) => v.line > 0 && v.column > 0),
      'Every violation must include accurate 1-indexed line and column numbers',
    );
  });

  test('5. Static guard CLI and scanSingleLineCells scan domains/*/web/pages/ accurately', async () => {
    const { scanSingleLineCells } = await loadGuardModule();
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'single-line-cell-guard-'));
    try {
      const pagesDir = path.join(tmpRoot, 'domains', 'sample', 'web', 'pages');
      const nonPageDir = path.join(tmpRoot, 'domains', 'sample', 'web', 'components');
      fs.mkdirSync(pagesDir, { recursive: true });
      fs.mkdirSync(nonPageDir, { recursive: true });

      fs.writeFileSync(
        path.join(pagesDir, 'GoodPage.tsx'),
        `import React from 'react';
         export const GoodPage = () => <td className={styles.singleTextCell}><SingleLineCell value="OK" /></td>;`,
        'utf-8',
      );
      // Outside domains/*/web/pages/ should not be scanned
      fs.writeFileSync(
        path.join(nonPageDir, 'Card.tsx'),
        `export const Card = () => <div className={styles.cellSub}>Card subtitle</div>;`,
        'utf-8',
      );

      const cleanReport = scanSingleLineCells(tmpRoot);
      assert.equal(cleanReport.ok, true);
      assert.equal(cleanReport.scannedFiles, 1);
      assert.equal(cleanReport.violationCount, 0);

      const cleanCli = spawnSync(process.execPath, [GUARD_SCRIPT, '--root', tmpRoot, '--json'], {
        encoding: 'utf-8',
      });
      assert.equal(cleanCli.status, 0, `Clean CLI run must exit 0: ${cleanCli.stderr}`);
      assert.equal(JSON.parse(cleanCli.stdout).ok, true);

      // Add violating page under domains/sample/web/pages/
      fs.writeFileSync(
        path.join(pagesDir, 'ViolatingPage.tsx'),
        `export const ViolatingPage = () => (
          <td className={styles.singleTextCell}>
            Primary
            <div className={styles.cellSub}>Secondary</div>
          </td>
        );`,
        'utf-8',
      );

      const failCli = spawnSync(process.execPath, [GUARD_SCRIPT, '--root', tmpRoot, '--json'], {
        encoding: 'utf-8',
      });
      assert.equal(failCli.status, 1, 'Violating CLI run must exit 1');
      const parsed = JSON.parse(failCli.stdout);
      assert.equal(parsed.ok, false);
      assert.equal(parsed.scannedFiles, 2);
      assert.ok(parsed.violationCount >= 2);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
