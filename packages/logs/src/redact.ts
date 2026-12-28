export const REDACTED_VALUE = '[REDACTED]';

const MAX_REDACTION_DEPTH = 12;
const MAX_STACK_LINES = 10;

const ALWAYS_SENSITIVE_TOKENS = new Set([
  'secret',
  'secrets',
  'password',
  'passwords',
  'passwd',
  'pwd',
  'passphrase',
  'dsn',
  'authorization',
  'credential',
  'credentials',
  'ak',
  'sk',
]);

const SAFE_METADATA_SUFFIXES = new Set([
  'policy',
  'policies',
  'name',
  'names',
  'count',
  'ttl',
  'seconds',
  'ms',
  'enabled',
  'configured',
  'present',
  'required',
  'length',
  'mode',
  'driver',
]);

const SENSITIVE_TOKEN_PAIRS: ReadonlyArray<readonly [string, ReadonlySet<string>]> = [
  ['api', new Set(['key', 'keys'])],
  ['access', new Set(['key', 'keys'])],
  ['private', new Set(['key', 'keys'])],
  ['signing', new Set(['key', 'keys'])],
  ['encrypt', new Set(['key', 'keys'])],
  ['encryption', new Set(['key', 'keys'])],
  ['session', new Set(['key', 'keys', 'id', 'ids'])],
  ['auth', new Set(['header', 'headers'])],
  ['set', new Set(['cookie', 'cookies'])],
  ['open', new Set(['id', 'ids'])],
  ['connection', new Set(['string', 'uri', 'url'])],
];

const COOKIE_VALUE_FOLLOWERS = new Set([
  'value',
  'values',
  'header',
  'headers',
  'raw',
  'str',
  'string',
  'jar',
  'data',
  'pair',
]);

const TOKEN_VALUE_FOLLOWERS = new Set([
  'value',
  'values',
  'secret',
  'hash',
  'raw',
  'header',
  'headers',
  'str',
  'string',
  'data',
  'key',
  'id',
]);

const URL_CREDENTIALS_RE =
  /\b([a-z][a-z0-9+.-]*:\/\/)((?:[^/\s?#:@]*:[^/\s?#]+|[^/\s?#:@]+)@)/gi;

const DIGEST_AUTH_RE =
  /\b(Digest)\s+(?:[a-z0-9_-]+\s*=\s*(?:"[^"]*"|[^\s,;]+)(?:\s*,\s*)?)+/gi;

const AUTHORIZATION_HEADER_RE = /\b(authorization\s*:\s*)[^\r\n,;]+/gi;

const AUTH_SCHEME_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9\-._~+/=]{6,}/gi;

const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;

const CLOUD_AK_RE =
  /\b(?:(?:AKIA|ASIA|LTAI|ABIA|ACCA|AIDA|AROA|AIPA|ANPA|ANVA)[0-9A-Z]{12,}|AKID[A-Za-z0-9]{16,})\b/g;

const COOKIE_HEADER_LINE_RE = /\b(set-cookie|cookie)\s*:\s*[^\r\n]+/gi;

const SESSION_COOKIE_PAIR_RE =
  /(^|[\s,;])((?:__Host-|__Secure-)?(?:bi_sid|bi_oauth_tx)|session_id|connect\.sid|JSESSIONID)=([^;\s,"']+)/gi;

const INLINE_KV_SECRET_RE =
  /(["']?\b(?:x[_-]?api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?token|auth[_-]?token|csrf[_-]?token|bearer[_-]?token|verification[_-]?token|token|password|passwd|passphrase|(?:db|pg|app|user|redis|smtp|auth)[_-]?pass|(?:db|pg|app|user)[_-]?pwd|pass|pwd|client[_-]?secret|app[_-]?secret|session[_-]?secret|webhook[_-]?secret|secret[_-]?access[_-]?key|secret[_-]?key|secret|api[_-]?key|access[_-]?key[_-]?id|access[_-]?key|private[_-]?key|signing[_-]?key|encrypt[_-]?key|dsn|cookie|set[_-]?cookie|session[_-]?id|ak|sk)\b["']?\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s&;,"'\]})]+)/gi;

const OPEN_ID_RE = /\bou_[A-Za-z0-9_-]{6,}\b/g;

export function splitKeyTokens(key: string): readonly string[] {
  const expanded = key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase();
  return expanded.split(/[^a-z0-9]+/).filter((part) => part.length > 0);
}

type KeySensitivity = 'none' | 'always' | 'non_metric';

function classifyKeySensitivity(key: string): KeySensitivity {
  const tokens = splitKeyTokens(key);
  if (tokens.length === 0) {
    return 'none';
  }

  const lastToken = tokens[tokens.length - 1]!;
  const hasSafeSuffix = tokens.length > 1 && SAFE_METADATA_SUFFIXES.has(lastToken);

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    const next = tokens[i + 1];

    if (next) {
      for (const [first, seconds] of SENSITIVE_TOKEN_PAIRS) {
        if (token === first && seconds.has(next)) {
          return 'always';
        }
      }
    }

    if (ALWAYS_SENSITIVE_TOKENS.has(token)) {
      if (hasSafeSuffix && (token === 'secret' || token === 'password' || token === 'passwd' || token === 'pwd')) {
        continue;
      }
      return 'always';
    }

    if ((token === 'pass' || token === 'sid') && i === tokens.length - 1) {
      return 'always';
    }

    if (token === 'cookie' || token === 'cookies') {
      if (i === tokens.length - 1 || (next !== undefined && COOKIE_VALUE_FOLLOWERS.has(next))) {
        return 'always';
      }
    }

    if (token === 'token' || token === 'tokens') {
      if (i === tokens.length - 1) {
        return 'non_metric';
      }
      if (next !== undefined && TOKEN_VALUE_FOLLOWERS.has(next)) {
        return 'always';
      }
    }
  }

  return 'none';
}

export function isSensitiveKey(key: string): boolean {
  return classifyKeySensitivity(key) !== 'none';
}

function shouldRedactKeyValue(key: string, value: unknown): boolean {
  const sensitivity = classifyKeySensitivity(key);
  if (sensitivity === 'none') {
    return false;
  }
  if (sensitivity === 'non_metric') {
    // Numeric timing metrics (e.g. stagesMs.feishu_tenant_token = 12.4) and boolean flags
    // are operational telemetry rather than secret token values.
    if (typeof value === 'number' || typeof value === 'boolean') {
      return false;
    }
  }
  return true;
}

export function redactString(input: unknown): string {
  const str = typeof input === 'string' ? input : String(input ?? '');
  if (str.length === 0) {
    return str;
  }
  return str
    .replace(URL_CREDENTIALS_RE, `$1${REDACTED_VALUE}@`)
    .replace(DIGEST_AUTH_RE, `$1 ${REDACTED_VALUE}`)
    .replace(AUTHORIZATION_HEADER_RE, `$1${REDACTED_VALUE}`)
    .replace(AUTH_SCHEME_RE, `$1 ${REDACTED_VALUE}`)
    .replace(JWT_RE, REDACTED_VALUE)
    .replace(CLOUD_AK_RE, REDACTED_VALUE)
    .replace(COOKIE_HEADER_LINE_RE, `$1: ${REDACTED_VALUE}`)
    .replace(SESSION_COOKIE_PAIR_RE, `$1$2=${REDACTED_VALUE}`)
    .replace(INLINE_KV_SECRET_RE, (fullMatch, prefix: string) => {
      const valuePart = fullMatch.slice(prefix.length);
      // Avoid redacting benign shell working directory env var such as PWD=/app.
      if (/^PWD\s*=$/.test(prefix.trim()) && valuePart.startsWith('/')) {
        return fullMatch;
      }
      if (valuePart.startsWith('"') && valuePart.endsWith('"')) {
        return `${prefix}"${REDACTED_VALUE}"`;
      }
      if (valuePart.startsWith("'") && valuePart.endsWith("'")) {
        return `${prefix}'${REDACTED_VALUE}'`;
      }
      return `${prefix}${REDACTED_VALUE}`;
    })
    .replace(OPEN_ID_RE, `ou_${REDACTED_VALUE}`);
}

function safeReadProperty(obj: object, key: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    return { ok: true, value: (obj as Record<string, unknown>)[key] };
  } catch {
    return { ok: false };
  }
}

function formatRedactedStack(rawStack: unknown): string | undefined {
  if (typeof rawStack !== 'string' || rawStack.length === 0) {
    return undefined;
  }
  const lines = rawStack.split(/\r?\n/).slice(0, MAX_STACK_LINES);
  return redactString(lines.join('\n'));
}

function serializeError(
  error: Error,
  depth: number,
  ancestors: WeakSet<object>,
): Record<string, unknown> {
  const nameRead = safeReadProperty(error, 'name');
  const messageRead = safeReadProperty(error, 'message');
  const codeRead = safeReadProperty(error, 'code');
  const stackRead = safeReadProperty(error, 'stack');
  const causeRead = safeReadProperty(error, 'cause');

  const result: Record<string, unknown> = {
    name: nameRead.ok ? redactString(nameRead.value || 'Error') : '[Unreadable]',
    message: messageRead.ok ? redactString(messageRead.value ?? '') : '[Unreadable]',
  };

  if (codeRead.ok) {
    if (typeof codeRead.value === 'string') {
      result.code = redactString(codeRead.value);
    } else if (typeof codeRead.value === 'number') {
      result.code = codeRead.value;
    }
  } else {
    result.code = '[Unreadable]';
  }

  if (stackRead.ok) {
    const stack = formatRedactedStack(stackRead.value);
    if (stack) {
      result.stack = stack;
    }
  }

  if (causeRead.ok && causeRead.value !== undefined && depth < MAX_REDACTION_DEPTH) {
    result.cause = redactValueInternal(causeRead.value, depth + 1, ancestors);
  } else if (!causeRead.ok) {
    result.cause = '[Unreadable]';
  }

  return result;
}

function redactValueInternal(
  value: unknown,
  depth: number,
  ancestors: WeakSet<object>,
): unknown {
  if (value === null || value === undefined) {
    return value;
  }

  const kind = typeof value;
  if (kind === 'string') {
    return redactString(value);
  }
  if (kind === 'number' || kind === 'boolean') {
    return value;
  }
  if (kind === 'bigint') {
    return (value as bigint).toString();
  }
  if (kind === 'function' || kind === 'symbol') {
    return undefined;
  }

  if (depth >= MAX_REDACTION_DEPTH) {
    return '[MaxDepth]';
  }

  const obj = value as object;
  if (obj instanceof Date) {
    return Number.isNaN(obj.getTime()) ? 'Invalid Date' : obj.toISOString();
  }
  if (obj instanceof RegExp) {
    return redactString(obj.toString());
  }
  if (ArrayBuffer.isView(obj) || obj instanceof ArrayBuffer) {
    return `[Binary:${obj.byteLength}B]`;
  }

  if (ancestors.has(obj)) {
    return '[Circular]';
  }
  ancestors.add(obj);

  try {
    if (obj instanceof Error) {
      return serializeError(obj, depth, ancestors);
    }

    if (Array.isArray(obj)) {
      return obj.map((item) => {
        const redacted = redactValueInternal(item, depth + 1, ancestors);
        return redacted === undefined ? null : redacted;
      });
    }

    if (obj instanceof Set) {
      const items: unknown[] = [];
      for (const item of obj) {
        const redacted = redactValueInternal(item, depth + 1, ancestors);
        items.push(redacted === undefined ? null : redacted);
      }
      return items;
    }

    if (obj instanceof Map) {
      const mapped: Record<string, unknown> = {};
      for (const [k, v] of obj.entries()) {
        const keyStr = String(k);
        if (keyStr === '__proto__' || keyStr === 'constructor' || keyStr === 'prototype') {
          continue;
        }
        if (shouldRedactKeyValue(keyStr, v)) {
          mapped[keyStr] = REDACTED_VALUE;
        } else {
          const redacted = redactValueInternal(v, depth + 1, ancestors);
          if (redacted !== undefined) {
            mapped[keyStr] = redacted;
          }
        }
      }
      return mapped;
    }

    let keys: string[];
    try {
      keys = Object.keys(obj);
    } catch {
      return '[Unreadable]';
    }

    const out: Record<string, unknown> = {};
    for (const key of keys) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        continue;
      }
      const prop = safeReadProperty(obj, key);
      if (!prop.ok) {
        out[key] = '[Unreadable]';
        continue;
      }
      const rawVal = prop.value;
      if (rawVal === undefined || typeof rawVal === 'function' || typeof rawVal === 'symbol') {
        continue;
      }
      if (shouldRedactKeyValue(key, rawVal)) {
        out[key] = REDACTED_VALUE;
      } else {
        const redacted = redactValueInternal(rawVal, depth + 1, ancestors);
        if (redacted !== undefined) {
          out[key] = redacted;
        }
      }
    }
    return out;
  } finally {
    ancestors.delete(obj);
  }
}

export function redactValue(value: unknown): unknown {
  return redactValueInternal(value, 0, new WeakSet<object>());
}

export function redactLogFields(input: Readonly<Record<string, unknown>>): Record<string, unknown> {
  try {
    const result = redactValueInternal(input, 0, new WeakSet<object>());
    if (result && typeof result === 'object' && !Array.isArray(result)) {
      return result as Record<string, unknown>;
    }
    return {};
  } catch {
    return { redactionError: true };
  }
}
