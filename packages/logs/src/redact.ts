export const REDACTED_VALUE = '[REDACTED]';

const MAX_REDACTION_DEPTH = 12;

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

const SENSITIVE_TOKEN_PAIRS: ReadonlyArray<readonly [string, ReadonlySet<string>]> = [
  ['api', new Set(['key', 'keys'])],
  ['access', new Set(['key', 'keys'])],
  ['private', new Set(['key', 'keys'])],
  ['signing', new Set(['key', 'keys'])],
  ['encrypt', new Set(['key', 'keys'])],
  ['encryption', new Set(['key', 'keys'])],
  ['session', new Set(['key', 'keys'])],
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
  /\b((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|https?|s3):\/\/)([^/\s?#:]+(?::[^/\s?#]+)?@)/gi;

const AUTH_SCHEME_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9\-._~+/=]{6,}/gi;

const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;

const CLOUD_AK_RE = /\b(?:AKIA|ASIA|LTAI|ABIA|ACCA)[0-9A-Z]{12,}\b/g;

const COOKIE_HEADER_LINE_RE = /\b(set-cookie|cookie)\s*:\s*[^\r\n]+/gi;

const SESSION_COOKIE_PAIR_RE =
  /(^|[\s,;])(bi_sid|bi_oauth_tx|session_id|connect\.sid|JSESSIONID)=([^;\s,"']+)/gi;

const INLINE_KV_SECRET_RE =
  /\b((?:access_?token|refresh_?token|id_?token|session_?token|auth_?token|csrf_?token|bearer_?token|verification_?token|token|password|passwd|pwd|passphrase|client_?secret|app_?secret|session_?secret|webhook_?secret|secret_?access_?key|secret_?key|secret|api_?key|access_?key_?id|access_?key|private_?key|signing_?key|encrypt_?key|dsn|ak|sk)\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s&;,"'\]})]+)/gi;

const OPEN_ID_RE = /\bou_[A-Za-z0-9_-]{6,}\b/g;

export function splitKeyTokens(key: string): readonly string[] {
  const expanded = key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase();
  return expanded.split(/[^a-z0-9]+/).filter((part) => part.length > 0);
}

export function isSensitiveKey(key: string): boolean {
  const tokens = splitKeyTokens(key);
  if (tokens.length === 0) {
    return false;
  }

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (ALWAYS_SENSITIVE_TOKENS.has(token)) {
      return true;
    }

    const next = tokens[i + 1];
    if (next) {
      for (const [first, seconds] of SENSITIVE_TOKEN_PAIRS) {
        if (token === first && seconds.has(next)) {
          return true;
        }
      }
    }

    if (token === 'cookie' || token === 'cookies') {
      if (i === tokens.length - 1 || (next !== undefined && COOKIE_VALUE_FOLLOWERS.has(next))) {
        return true;
      }
    }

    if (token === 'token' || token === 'tokens') {
      if (i === tokens.length - 1 || (next !== undefined && TOKEN_VALUE_FOLLOWERS.has(next))) {
        return true;
      }
    }
  }

  return false;
}

export function redactString(input: string): string {
  if (input.length === 0) {
    return input;
  }
  return input
    .replace(URL_CREDENTIALS_RE, `$1${REDACTED_VALUE}@`)
    .replace(AUTH_SCHEME_RE, `$1 ${REDACTED_VALUE}`)
    .replace(JWT_RE, REDACTED_VALUE)
    .replace(CLOUD_AK_RE, REDACTED_VALUE)
    .replace(COOKIE_HEADER_LINE_RE, `$1: ${REDACTED_VALUE}`)
    .replace(SESSION_COOKIE_PAIR_RE, `$1$2=${REDACTED_VALUE}`)
    .replace(INLINE_KV_SECRET_RE, `$1${REDACTED_VALUE}`)
    .replace(OPEN_ID_RE, `ou_${REDACTED_VALUE}`);
}

function serializeError(
  error: Error,
  depth: number,
  ancestors: WeakSet<object>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {
    name: redactString(error.name || 'Error'),
    message: redactString(error.message || ''),
  };

  const errRecord = error as unknown as Record<string, unknown>;
  if (typeof errRecord.code === 'string') {
    result.code = redactString(errRecord.code);
  } else if (typeof errRecord.code === 'number') {
    result.code = errRecord.code;
  }

  if ('cause' in error && error.cause !== undefined && depth < MAX_REDACTION_DEPTH) {
    result.cause = redactValueInternal(error.cause, depth + 1, ancestors);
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
    return redactString(value as string);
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
        if (isSensitiveKey(keyStr)) {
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

    const out: Record<string, unknown> = {};
    for (const key of Object.keys(obj as Record<string, unknown>)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        continue;
      }
      const rawVal = (obj as Record<string, unknown>)[key];
      if (rawVal === undefined || typeof rawVal === 'function' || typeof rawVal === 'symbol') {
        continue;
      }
      if (isSensitiveKey(key)) {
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
  const result = redactValueInternal(input, 0, new WeakSet<object>());
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    return result as Record<string, unknown>;
  }
  return {};
}
