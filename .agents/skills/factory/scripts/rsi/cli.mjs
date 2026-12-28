#!/usr/bin/env node
import { resolve } from 'node:path';
import { EngineError } from '../engine/schema.mjs';
import { projectRunStateDirs } from '../engine/store.mjs';
import { analyzeRuns, loadRunsForRsi, renderRsiReport } from './aggregate.mjs';

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i += 1;
    }
  }
  return { command: positionals[0] ?? 'summary', flags };
}

function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));
  if (!['summary', 'transcript-healthcheck', 'routine-healthcheck'].includes(command)) {
    throw new EngineError(
      'usage',
      'usage: cli.mjs <summary|transcript-healthcheck|routine-healthcheck> [--repo <dir>] [--state-dir <dir>] [--since-hours <N>] [--raw]',
    );
  }
  const repo = resolve(typeof flags.repo === 'string' ? flags.repo : process.cwd());
  const stateDirs = typeof flags['state-dir'] === 'string' ? [resolve(flags['state-dir'])] : projectRunStateDirs(repo);
  const sinceHours = typeof flags['since-hours'] === 'string' ? Number.parseFloat(flags['since-hours']) : null;
  const sinceMs = sinceHours && Number.isFinite(sinceHours) && sinceHours > 0 ? Date.now() - sinceHours * 3600_000 : null;

  const runs = stateDirs.flatMap((dir) => loadRunsForRsi(dir, { sinceMs }))
    .sort((a, b) => a.run_id.localeCompare(b.run_id));
  const analysis = analyzeRuns(runs);
  const report = renderRsiReport(analysis, { mode: command });

  if (flags.raw) {
    if (!report.quiet && report.text) {
      process.stdout.write(`${report.text}\n`);
    }
    return null;
  }
  return {
    ok: true,
    mode: command,
    quiet: report.quiet,
    report: report.text,
    suggestions: report.suggestions ?? analysis.suggestions ?? [],
    analysis,
  };
}

try {
  const out = main();
  if (out !== null) {
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  }
} catch (err) {
  const code = err instanceof EngineError ? err.code : 'rsi_error';
  process.stderr.write(`${JSON.stringify({ ok: false, error: { code, message: err instanceof Error ? err.message : String(err) } }, null, 2)}\n`);
  process.exit(code === 'usage' ? 2 : 1);
}
