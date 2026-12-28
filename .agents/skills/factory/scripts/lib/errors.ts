import type { AdapterOutcome } from './types.ts';

export const EXIT = {
  ok: 0,
  /** The operation definitively failed. */
  error: 1,
  /** The command line itself was wrong. */
  usage: 2,
  /** The operation may have taken effect (adapter timeout / unreadable result). */
  unknown: 3,
} as const;

export interface CliErrorInit {
  exitCode?: number;
  usage?: string;
  outcome?: AdapterOutcome;
}

/**
 * Every failure path raises this. Messages never contain environment values,
 * only paths, field names and provider error text.
 */
export class CliError extends Error {
  readonly code: string;
  readonly exitCode: number;
  readonly usage?: string;
  readonly outcome?: AdapterOutcome;

  constructor(code: string, message: string, init: CliErrorInit = {}) {
    super(message);
    this.name = 'CliError';
    this.code = code;
    this.exitCode = init.exitCode ?? EXIT.error;
    this.usage = init.usage;
    this.outcome = init.outcome;
  }
}

export function usageError(message: string, usage?: string): CliError {
  return new CliError('usage', message, { exitCode: EXIT.usage, usage });
}

export function describeUnknown(error: unknown): string {
  if (error instanceof Error) return error.message;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

export function truncate(text: string, max = 240): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
