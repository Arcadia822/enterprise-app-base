#!/usr/bin/env bun
// Syncs Tier-3 subagent charters from `<factory>/assets/agents/subagents/*.md`
// (plus optional `<repo>/.factory/agents/subagents/*.md`) into harness-specific
// definitions under `<repo>/.agents/agents/` (`agy`), `<repo>/.omp/agents/` (`omp`),
// and optionally `<repo>/.claude/agents/` (`claude-code`).
//
//   bun <factory>/scripts/sync-subagents.ts --project <repo> [--targets agy,omp] [--check|--write] [--factory <dir>] [--json]
//
// `--check` (default) reports drift and exits 1; `--write` regenerates and
// prunes obsolete Factory-managed files without touching user-authored files.

import { flagBool, flagString, parseArgv } from './lib/args.ts';
import { CliError, EXIT, describeUnknown } from './lib/errors.ts';
import {
  checkSubagentSync,
  parseSubagentTargets,
  planSubagentSync,
  writeSubagentSync,
} from './lib/subagent-sync.ts';

const USAGE =
  'sync-subagents --project <repo> [--factory <dir>] [--targets agy,omp] [--check|--write] [--json]';
const ALLOWED_FLAGS = new Set(['help', 'check', 'write', 'project', 'factory', 'targets', 'json']);

function usageError(message: string): CliError {
  return new CliError('usage', message, { exitCode: EXIT.usage, usage: USAGE });
}

function parseTargetsFlag(raw: string | string[] | boolean | undefined) {
  if (raw === undefined) return undefined;
  if (typeof raw === 'boolean') {
    throw usageError('--targets 需要至少一个目标（agy, omp, claude-code）');
  }
  return parseSubagentTargets(raw);
}

async function main(argv: string[]): Promise<number> {
  const args = parseArgv(argv);
  const json = flagBool(args, 'json');
  try {
    if (flagBool(args, 'help')) {
      process.stdout.write(`${USAGE}\n`);
      return EXIT.ok;
    }
    for (const key of Object.keys(args.flags)) {
      if (!ALLOWED_FLAGS.has(key)) {
        throw usageError(`未知参数 --${key.replaceAll('_', '-')}`);
      }
    }
    if (args.positionals.length > 0) throw usageError(`未知参数 ${args.positionals[0]}`);
    const check = flagBool(args, 'check');
    const write = flagBool(args, 'write');
    if (check && write) throw usageError('--check 与 --write 只能选一个');
    const project = flagString(args, 'project', USAGE);
    if (project === undefined) throw usageError('--project <repo> 必填');
    const factoryDir = flagString(args, 'factory', USAGE);
    const targets = parseTargetsFlag(args.flags.targets);

    if (write) {
      const result = await writeSubagentSync(project, { factoryDir, targets });
      if (json) {
        process.stdout.write(`${JSON.stringify({ ok: true, data: { project, mode: 'write', ...result } })}\n`);
      } else {
        for (const path of result.written) process.stdout.write(`wrote ${path}\n`);
        for (const path of result.unchanged) process.stdout.write(`unchanged ${path}\n`);
        for (const path of result.removed) process.stdout.write(`removed ${path}\n`);
      }
      return EXIT.ok;
    }

    const plan = await planSubagentSync(project, { factoryDir, targets });
    const drift = await checkSubagentSync(project, { factoryDir, targets });
    const ok = drift.length === 0;
    if (json) {
      process.stdout.write(
        `${JSON.stringify({
          ok,
          data: {
            project,
            mode: 'check',
            ok,
            targets: plan.targets,
            ids: plan.ids,
            files: plan.files.map((file) => file.path),
            drift,
          },
        })}\n`,
      );
      return ok ? EXIT.ok : EXIT.error;
    }

    for (const entry of drift) process.stdout.write(`drift ${entry.path}: ${entry.reason}\n`);
    if (!ok) {
      process.stdout.write(`drift: ${drift.length} 项，运行 --write 重新生成\n`);
      return EXIT.error;
    }
    process.stdout.write(`ok: subagents 与章程一致（targets: ${plan.targets.join(',')}）\n`);
    return EXIT.ok;
  } catch (error) {
    const cliError = error instanceof CliError ? error : new CliError('internal', describeUnknown(error), {});
    if (json) {
      process.stderr.write(
        `${JSON.stringify({ ok: false, error: { code: cliError.code, message: cliError.message } })}\n`,
      );
    } else {
      process.stderr.write(`ERROR: ${cliError.message}\n`);
      if (cliError.usage !== undefined) process.stderr.write(`usage: ${cliError.usage}\n`);
    }
    return cliError.exitCode;
  }
}

process.exit(await main(process.argv.slice(2)));
