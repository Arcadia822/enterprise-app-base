import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, test } from 'node:test';

interface CleanlinessHit {
  readonly kind: string;
  readonly ruleId: string;
  readonly file: string;
  readonly line: number;
}

interface CleanlinessReport {
  readonly ok: boolean;
  readonly ruleCount: number;
  readonly hitCount: number;
  readonly hits: readonly CleanlinessHit[];
}

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const AUDIT_SCRIPT_PATH = join(REPO_ROOT, 'scripts', 'audit-base-cleanliness.mjs');

async function loadAuditScanner(): Promise<(rootDir: string) => CleanlinessReport> {
  const mod = (await import(pathToFileURL(AUDIT_SCRIPT_PATH).href)) as {
    readonly scanRepositoryCleanliness: (rootDir: string) => CleanlinessReport;
  };
  return mod.scanRepositoryCleanliness;
}

const SAMPLE_NEEDLES = {
  rule01: String.fromCodePoint(99, 108, 111, 117, 100, 119, 105, 115, 101),
  rule02: String.fromCodePoint(20113, 26234, 24935),
  rule03: String.fromCodePoint(97, 114, 99, 97, 100, 105, 97),
  rule12: String.fromCodePoint(105, 98, 121, 116, 101, 112, 108, 117, 115),
};

describe('scripts/audit-base-cleanliness.mjs', () => {
  test('detects multi-match text content, binary filenames, empty directories, and symlink names/targets', async () => {
    const scanRepositoryCleanliness = await loadAuditScanner();
    const tmpRoot = mkdtempSync(join(tmpdir(), 'audit-cleanliness-test-'));
    try {
      // 1. Multi-match case-insensitive text content on a single line
      writeFileSync(
        join(tmpRoot, 'notes.md'),
        `Alpha ${SAMPLE_NEEDLES.rule01.toUpperCase()} / ${SAMPLE_NEEDLES.rule01} / ${SAMPLE_NEEDLES.rule02}\n`,
        'utf-8',
      );
      // 2. Binary filename (.png & .ico) must STILL be checked for forbidden path tokens
      writeFileSync(
        join(tmpRoot, `${SAMPLE_NEEDLES.rule03}-logo.png`),
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]),
      );
      writeFileSync(
        join(tmpRoot, `${SAMPLE_NEEDLES.rule12}.ico`),
        Buffer.from([0x00, 0x00, 0x01, 0x00]),
      );
      // 3. Empty directory with forbidden name
      mkdirSync(join(tmpRoot, `${SAMPLE_NEEDLES.rule01}-empty-dir`));
      // 4. Symlink with forbidden name and forbidden target (without following symlink)
      symlinkSync(
        `/nonexistent/${SAMPLE_NEEDLES.rule12}/secret`,
        join(tmpRoot, `${SAMPLE_NEEDLES.rule03}-link`),
      );
      // 5. Skipped directory (.git / node_modules) should not trigger hits
      mkdirSync(join(tmpRoot, 'node_modules'));
      writeFileSync(join(tmpRoot, 'node_modules', `${SAMPLE_NEEDLES.rule01}.txt`), SAMPLE_NEEDLES.rule01);

      const report = scanRepositoryCleanliness(tmpRoot);
      assert.equal(report.ok, false);
      assert.equal(report.ruleCount, 12);

      const summary = report.hits.map((h) => `${h.kind}:${h.ruleId}:${h.file}:${h.line}`);
      // 2 hits of rule-01 + 1 hit of rule-02 on line 1 of notes.md
      assert.equal(
        summary.filter((s) => s === 'content:rule-01:notes.md:1').length,
        2,
        `Expected 2 content hits of rule-01 on notes.md:1, got ${JSON.stringify(summary)}`,
      );
      assert.ok(summary.includes('content:rule-02:notes.md:1'));
      assert.ok(summary.includes(`filename:rule-03:${SAMPLE_NEEDLES.rule03}-logo.png:0`));
      assert.ok(summary.includes(`filename:rule-12:${SAMPLE_NEEDLES.rule12}.ico:0`));
      assert.ok(summary.includes(`dirname:rule-01:${SAMPLE_NEEDLES.rule01}-empty-dir:0`));
      assert.ok(summary.includes(`symlink:rule-03:${SAMPLE_NEEDLES.rule03}-link:0`));
      assert.ok(summary.includes(`symlink-target:rule-12:${SAMPLE_NEEDLES.rule03}-link:0`));
      assert.equal(
        report.hits.some((h) => h.file.startsWith('node_modules/')),
        false,
        'Skipped directories must not be scanned',
      );
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('fails closed with exit code 1 and structured JSON when --root is a file or does not exist', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'audit-cleanliness-invalid-'));
    try {
      const regularFile = join(tmpRoot, 'plain.txt');
      writeFileSync(regularFile, 'clean\n', 'utf-8');

      const fileProc = spawnSync('node', [AUDIT_SCRIPT_PATH, '--root', regularFile, '--json'], {
        cwd: REPO_ROOT,
        encoding: 'utf-8',
      });
      assert.equal(fileProc.status, 1);
      const filePayload = JSON.parse(fileProc.stderr.trim()) as { ok: boolean; error: string };
      assert.equal(filePayload.ok, false);
      assert.match(filePayload.error, /must be a directory/i);

      const missingProc = spawnSync(
        'node',
        [AUDIT_SCRIPT_PATH, '--root', join(tmpRoot, 'does-not-exist'), '--json'],
        { cwd: REPO_ROOT, encoding: 'utf-8' },
      );
      assert.equal(missingProc.status, 1);
      const missingPayload = JSON.parse(missingProc.stderr.trim()) as { ok: boolean; error: string };
      assert.equal(missingPayload.ok, false);
      assert.match(missingPayload.error, /does not exist/i);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('audit script itself contains zero raw forbidden substrings and current repo passes with 0 hits', async () => {
    const scanRepositoryCleanliness = await loadAuditScanner();
    const scriptSource = readFileSync(AUDIT_SCRIPT_PATH, 'utf-8').toLowerCase();
    for (const needle of Object.values(SAMPLE_NEEDLES)) {
      assert.equal(scriptSource.includes(needle), false);
    }
    const repoReport = scanRepositoryCleanliness(REPO_ROOT);
    assert.equal(repoReport.ok, true, JSON.stringify(repoReport.hits));
    assert.equal(repoReport.hitCount, 0);
  });
});
