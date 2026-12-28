import { CliError, EXIT } from './errors.ts';

export const TOP_USAGE =
  "factory-cli [--project <repo>] <command|object> [<verb>] [--input '<JSON>'] [--json] [--dry-run]";

export interface ParsedArgs {
  /** Flag name (dashes normalised to underscores) -> raw value. */
  flags: Record<string, string | string[] | boolean>;
  positionals: string[];
}

function addFlag(
  flags: Record<string, string | string[] | boolean>,
  name: string,
  value: string | boolean,
): void {
  const key = name.replaceAll('-', '_');
  const existing = flags[key];
  if (existing === undefined) {
    flags[key] = value;
  } else if (Array.isArray(existing)) {
    existing.push(String(value));
  } else {
    flags[key] = [String(existing), String(value)];
  }
}

/**
 * No interactive prompting is possible: every value must come from argv, and a
 * flag written without a value is kept as `true` so the caller can report a
 * precise "requires a value" error against the verb that declares it.
 */
export function parseArgv(argv: string[]): ParsedArgs {
  const flags: Record<string, string | string[] | boolean> = {};
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === '-h' || token === '--help') {
      addFlag(flags, 'help', true);
      continue;
    }
    if (!token.startsWith('--')) {
      if (token.startsWith('-') && token.length > 1) {
        throw new CliError('usage', `未知短参数 ${token}`, {
          exitCode: EXIT.usage,
          usage: TOP_USAGE,
        });
      }
      positionals.push(token);
      continue;
    }
    const eq = token.indexOf('=');
    if (eq > 2) {
      addFlag(flags, token.slice(2, eq), token.slice(eq + 1));
      continue;
    }
    const name = token.slice(2);
    if (name.length === 0) {
      throw new CliError('usage', `空参数名 ${token}`, {
        exitCode: EXIT.usage,
        usage: TOP_USAGE,
      });
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('-')) {
      addFlag(flags, name, next);
      i += 1;
    } else {
      addFlag(flags, name, true);
    }
  }
  return { flags, positionals };
}

export function flagBool(args: ParsedArgs, name: string): boolean {
  return args.flags[name] === true || args.flags[name] === 'true';
}

export function hasFlag(args: ParsedArgs, name: string): boolean {
  return Object.hasOwn(args.flags, name);
}

/** Reads a flag that must carry exactly one value. */
export function flagString(args: ParsedArgs, name: string, usage?: string): string | undefined {
  const value = args.flags[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0) {
    throw new CliError('usage', `--${name.replaceAll('_', '-')} 需要一个值`, {
      exitCode: EXIT.usage,
      usage,
    });
  }
  return value;
}

