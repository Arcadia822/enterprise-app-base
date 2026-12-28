import type { MessageParamValue, MessageTree, SupportedLocale } from './types.ts';

const FORBIDDEN_PATH_SEGMENTS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const PARAM_NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;

export interface InterpolateOptions {
  /** Optional hook invoked when a placeholder has no own property in `params`. Receives only the placeholder name (never values). */
  readonly onMissingParam?: (paramName: string) => void;
  /** Suppress dev console warnings for missing params. Defaults to `false`. */
  readonly silent?: boolean;
}

export interface ResolveMessageOptions {
  readonly params?: Readonly<Record<string, MessageParamValue>>;
  readonly fallback?: string;
  readonly locale?: SupportedLocale;
  /** Optional hook invoked when a path cannot be resolved to a leaf string. Receives only the path and optional locale (never param values). */
  readonly onMissingKey?: (path: string, locale?: SupportedLocale) => void;
  /** Optional hook invoked when a placeholder param is missing during interpolation. */
  readonly onMissingParam?: (paramName: string) => void;
  /** Suppress dev console warnings for missing keys/params. Defaults to `false`. */
  readonly silent?: boolean;
}

export function isDevEnvironment(): boolean {
  try {
    const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
    const nodeEnv = proc?.env?.NODE_ENV;
    if (nodeEnv !== undefined) {
      return nodeEnv !== 'production';
    }
  } catch {
    // Ignore restricted environment access.
  }

  try {
    const metaEnv = (import.meta as { env?: { DEV?: boolean; MODE?: string } }).env;
    if (typeof metaEnv?.DEV === 'boolean') {
      return metaEnv.DEV;
    }
    if (typeof metaEnv?.MODE === 'string') {
      return metaEnv.MODE !== 'production';
    }
  } catch {
    // Ignore unavailable import.meta.env.
  }

  return false;
}

function warnDev(message: string): void {
  if (!isDevEnvironment()) {
    return;
  }
  if (typeof console !== 'undefined' && typeof console.warn === 'function') {
    console.warn(message);
  }
}

/**
 * Single-pass `{param}` template interpolation with `{{` / `}}` literal brace escaping.
 *
 * Security & correctness guarantees:
 * - Single-pass scanning ensures substituted parameter values are NEVER re-interpolated.
 * - Uses `Object.prototype.hasOwnProperty` and rejects prototype keys (`__proto__`, `constructor`, `prototype`).
 * - Missing parameters leave `{param}` intact and only emit a dev warning with the parameter name (zero value/PII logging).
 */
export function interpolate(
  template: string,
  params?: Readonly<Record<string, MessageParamValue>>,
  options?: InterpolateOptions,
): string {
  if (!template || (template.indexOf('{') === -1 && template.indexOf('}') === -1)) {
    return template;
  }

  let output = '';
  let index = 0;
  const length = template.length;

  while (index < length) {
    const ch = template[index];

    if (ch === '{') {
      if (index + 1 < length && template[index + 1] === '{') {
        output += '{';
        index += 2;
        continue;
      }

      const closeIndex = template.indexOf('}', index + 1);
      if (closeIndex !== -1) {
        const key = template.slice(index + 1, closeIndex);
        if (key.length > 0 && PARAM_NAME_PATTERN.test(key) && !FORBIDDEN_PATH_SEGMENTS.has(key)) {
          if (params && Object.prototype.hasOwnProperty.call(params, key)) {
            const value = params[key];
            if (value !== undefined && value !== null) {
              output += String(value);
              index = closeIndex + 1;
              continue;
            }
          }

          options?.onMissingParam?.(key);
          if (!options?.silent) {
            warnDev(`[i18n] Missing interpolation parameter "${key}".`);
          }
          output += template.slice(index, closeIndex + 1);
          index = closeIndex + 1;
          continue;
        }
      }

      output += '{';
      index += 1;
      continue;
    }

    if (ch === '}' && index + 1 < length && template[index + 1] === '}') {
      output += '}';
      index += 2;
      continue;
    }

    output += ch;
    index += 1;
  }

  return output;
}

/**
 * Resolves a dot-separated leaf message path in a `MessageTree` with safe fallback
 * and dev-only missing-key warnings (zero secret/PII leakage).
 */
export function resolveMessagePath(
  tree: MessageTree,
  path: string,
  options?: ResolveMessageOptions,
): string {
  const reportMissing = (): string => {
    options?.onMissingKey?.(path, options.locale);
    if (!options?.silent) {
      const localeSuffix = options?.locale ? ` (locale="${options.locale}")` : '';
      warnDev(`[i18n] Missing message key "${path}"${localeSuffix}.`);
    }
    return options?.fallback ?? path;
  };

  if (typeof path !== 'string' || path.length === 0) {
    return reportMissing();
  }

  const segments = path.split('.');
  let current: unknown = tree;

  for (const segment of segments) {
    if (
      segment.length === 0 ||
      FORBIDDEN_PATH_SEGMENTS.has(segment) ||
      typeof current !== 'object' ||
      current === null ||
      Array.isArray(current) ||
      !Object.prototype.hasOwnProperty.call(current, segment)
    ) {
      return reportMissing();
    }
    current = (current as Record<string, unknown>)[segment];
  }

  if (typeof current !== 'string') {
    return reportMissing();
  }

  return interpolate(current, options?.params, {
    onMissingParam: options?.onMissingParam,
    silent: options?.silent,
  });
}
