#!/usr/bin/env bun
// Regenerates project-level `assign-<id>` skills under `<repo>/.agents/skills/`
// from Factory persistent charters (plus optional `.factory/agents/persistent/`).
//
//   bun <factory>/scripts/assign-skills.ts --project <repo> [--check] [--factory <factory-dir>]
//   bun <factory>/scripts/assign-skills.ts --project <repo> --write   [--factory <factory-dir>]
//
// `--check` (default) prints one project-relative drifted path per line and
// exits 1; `--write` regenerates. Deterministic: no timestamps and no absolute
// paths inside generated SKILL.md files.

import { flagBool, flagString, parseArgv } from './lib/args.ts';
import { checkAssignSkills, writeAssignSkills } from './lib/assign-skills.ts';
import { CliError, EXIT, describeUnknown } from './lib/errors.ts';

const USAGE = 'assign-skills --project <repo> [--check|--write] [--factory <factory-dir>]';
const ALLOWED_FLAGS = new Set(['help', 'check', 'write', 'project', 'factory']);

function usageError(message: string): CliError {
  return new CliError('usage', message, { exitCode: EXIT.usage, usage: USAGE });
}

async function main(argv: string[]): Promise<number> {
  const args = parseArgv(argv);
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

  if (write) {
    const result = await writeAssignSkills(project, { factoryDir });
    for (const path of result.written) process.stdout.write(`wrote ${path}\n`);
    for (const path of result.removed) process.stdout.write(`removed ${path}\n`);
    return EXIT.ok;
  }
  const drift = await checkAssignSkills(project, { factoryDir });
  for (const entry of drift) process.stdout.write(`drift ${entry.path}: ${entry.reason}\n`);
  if (drift.length > 0) {
    process.stdout.write(`drift: ${drift.length} 项，运行 --write 重新生成\n`);
    return EXIT.error;
  }
  process.stdout.write('ok: assign 技能与章程一致\n');
  return EXIT.ok;
}

try {
  process.exit(await main(process.argv.slice(2)));
} catch (error) {
  if (error instanceof CliError) {
    process.stderr.write(`ERROR: ${error.message}\n`);
    if (error.usage !== undefined) process.stderr.write(`usage: ${error.usage}\n`);
    process.exit(error.exitCode);
  }
  process.stderr.write(`ERROR: ${describeUnknown(error)}\n`);
  process.exit(EXIT.error);
}
