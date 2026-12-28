#!/usr/bin/env bun
// Factory IO CLI entry.
//
//   bun <factory>/scripts/factory-cli.ts --project <repo> <对象> <动词> --input '<JSON>' --json [--dry-run]
//   bun <factory>/scripts/factory-cli.ts --project <repo> init --from <YAML-file> [--replace]
//   bun <factory>/scripts/factory-cli.ts --project <repo> doctor [--live]
//   bun <factory>/scripts/factory-cli.ts --project <repo> status [--milestone <uuid>] [--filter '<IssueFilter>']
//   bun <factory>/scripts/factory-cli.ts --project <repo> context
//   bun <factory>/scripts/factory-cli.ts orders list|add|remove|clear --repo <repo> [--json] [--key <k>] [--text <t>] [--reason <r>] [--source <s>]
//
// One process per call: no scheduler, no wait loop, no local state. Every
// error exits non-zero with a usage hint and never prompts.

import { runCli } from './lib/commands.ts';

process.exit(await runCli(process.argv.slice(2)));
