const SENSITIVE_HEADER_NAME_RE = /(?:auth|token|secret|key|cookie|sign|password|credential|pass)/i;

const SENSITIVE_FIELD_KEY_EXACT = new Set([
  'auth',
  'authorization',
  'bearer',
  'cookie',
  'credential',
  'credentials',
  'dsn',
  'jwt',
  'key',
  'otp',
  'pass',
  'passwd',
  'password',
  'pin',
  'secret',
  'session',
  'sign',
  'signature',
  'token',
]);

const SENSITIVE_FIELD_KEY_COMPOUND_RE =
  /(?:^|[-_])(?:auth(?:orization)?|pass(?:word|wd)?|secret|token|api[-_]?key|private[-_]?key|access[-_]?key|client[-_]?secret|cookie|credential|dsn|webhook[-_]?url|jwt|session[-_]?id|bearer|otp|pin|signature)(?:$|[-_])/i;

const CAPABILITY_PATH_PREFIXES = [
  '/open-apis/bot/v2/hook/',
  '/hook/',
  '/webhooks/',
  '/api/webhooks/',
  '/services/',
  '/incoming/',
] as const;

function isSensitiveFieldKey(key: string): boolean {
  const normalized = key.trim().toLowerCase();
  if (!normalized) {
    return false;
  }
  if (SENSITIVE_FIELD_KEY_EXACT.has(normalized)) {
    return true;
  }
  // Split camelCase boundaries before matching compound names (e.g. apiKey -> api_key)
  const snake = key
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase();
  return SENSITIVE_FIELD_KEY_COMPOUND_RE.test(snake);
}

export function sanitizeNotificationUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    let safePath = parsed.pathname;
    let maskedCapability = false;
    const lowerPath = safePath.toLowerCase();
    for (const prefix of CAPABILITY_PATH_PREFIXES) {
      const idx = lowerPath.indexOf(prefix);
      if (idx >= 0) {
        safePath = `${safePath.slice(0, idx + prefix.length)}[REDACTED]`;
        maskedCapability = true;
        break;
      }
    }
    if (!maskedCapability) {
      safePath = safePath
        .split('/')
        .map((seg) =>
          seg.length >= 24 && /[0-9]/.test(seg) && /[a-zA-Z]/.test(seg) ? '[REDACTED]' : seg,
        )
        .join('/');
    }
    const querySuffix = parsed.search ? '?[REDACTED]' : '';
    return `${parsed.protocol}//${parsed.host}${safePath}${querySuffix}`;
  } catch {
    return '[INVALID_URL]';
  }
}

export function extractNotificationSecrets(
  rawUrl?: string,
  secret?: string,
  headers?: Readonly<Record<string, string>>,
): readonly string[] {
  const secrets: string[] = [];
  const trimmedUrl = rawUrl?.trim();
  if (trimmedUrl) {
    secrets.push(trimmedUrl);
    try {
      const parsed = new URL(trimmedUrl);
      if (parsed.password) {
        secrets.push(parsed.password);
        try {
          const decoded = decodeURIComponent(parsed.password);
          if (decoded && decoded !== parsed.password) {
            secrets.push(decoded);
          }
        } catch {
          // Ignore malformed percent-encoding.
        }
      }
      if (parsed.username && parsed.username.length >= 4) {
        secrets.push(parsed.username);
        try {
          const decoded = decodeURIComponent(parsed.username);
          if (decoded && decoded !== parsed.username) {
            secrets.push(decoded);
          }
        } catch {
          // Ignore malformed percent-encoding.
        }
      }
      if (parsed.search && parsed.search.length > 1) {
        secrets.push(parsed.search.slice(1));
        for (const val of parsed.searchParams.values()) {
          const trimmedVal = val.trim();
          if (trimmedVal.length >= 4) {
            secrets.push(trimmedVal);
          }
        }
      }
      const lowerPath = parsed.pathname.toLowerCase();
      for (const prefix of CAPABILITY_PATH_PREFIXES) {
        const idx = lowerPath.indexOf(prefix);
        if (idx >= 0) {
          const tail = parsed.pathname.slice(idx + prefix.length);
          if (tail.length >= 4) {
            secrets.push(tail);
          }
          for (const seg of tail.split('/')) {
            const trimmedSeg = seg.trim();
            if (trimmedSeg.length >= 4) {
              secrets.push(trimmedSeg);
            }
          }
        }
      }
      // Also capture high-entropy path segments outside known capability prefixes.
      for (const seg of parsed.pathname.split('/')) {
        const trimmedSeg = seg.trim();
        if (trimmedSeg.length >= 24 && /[0-9]/.test(trimmedSeg) && /[a-zA-Z]/.test(trimmedSeg)) {
          secrets.push(trimmedSeg);
        }
      }
    } catch {
      // Ignore parse failure; raw URL already captured.
    }
  }
  const trimmedSecret = secret?.trim();
  if (trimmedSecret) {
    secrets.push(trimmedSecret);
  }
  if (headers) {
    for (const [k, v] of Object.entries(headers)) {
      if (SENSITIVE_HEADER_NAME_RE.test(k) && v.trim().length >= 4) {
        secrets.push(v.trim());
      }
    }
  }
  return Array.from(new Set(secrets));
}

export function redactNotificationSecrets(
  text: string,
  secretValues: readonly (string | undefined)[] = [],
): string {
  let out = text;

  // Replace longest explicit secrets first to prevent partial-substring mangling.
  const explicitSecrets = Array.from(
    new Set(
      secretValues
        .map((s) => s?.trim())
        .filter((s): s is string => typeof s === 'string' && s.length > 0),
    ),
  );
  // oxlint-disable-next-line unicorn/no-array-sort -- tsconfig lib targets ES2022 (no Array#toSorted)
  explicitSecrets.sort((a, b) => b.length - a.length);

  for (const secret of explicitSecrets) {
    out = out.split(secret).join('[REDACTED]');
    const encoded = encodeURIComponent(secret);
    if (encoded && encoded !== secret) {
      out = out.split(encoded).join('[REDACTED]');
    }
  }

  out = out
    .replace(
      /\b((?:smtps?|https?|postgres(?:ql)?|rediss?|amqps?):\/\/)([^:\s/@]*):([^@\s/]+)@/gi,
      '$1[REDACTED]:[REDACTED]@',
    )
    .replace(
      /\b((?:smtps?|https?|postgres(?:ql)?|rediss?|amqps?):\/\/)([^:\s/@]+)@/gi,
      '$1[REDACTED]@',
    )
    .replace(
      /([?&](?:key|token|secret|api_?key|access_?key|client_?secret|password|access_?token|auth|sig(?:nature)?)=)[^&\s"'<>]+/gi,
      '$1[REDACTED]',
    )
    .replace(/\b((?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
    .replace(
      /((?:authorization|x-(?:goog-)?api-key|x-webhook-secret|x-(?:report|notification)-signature-256)\s*[:=]\s*)[^\s,;'"<>]+/gi,
      '$1[REDACTED]',
    )
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(/\bre_[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .replace(/\bAIza[A-Za-z0-9_-]{12,}\b/g, '[REDACTED]')
    .replace(/\bghp_[A-Za-z0-9]{16,}\b/g, '[REDACTED]')
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED]');

  return out;
}

export function redactStructuredFields(
  value: unknown,
  extraSecrets: readonly (string | undefined)[] = [],
  maxDepth = 6,
): unknown {
  // Track only active ancestors so shared non-circular DAG references serialize properly.
  const ancestors = new Set<object>();

  const walk = (node: unknown, depth: number): unknown => {
    if (typeof node === 'string') {
      return redactNotificationSecrets(node, extraSecrets);
    }
    if (node === null || typeof node !== 'object') {
      return node;
    }
    if (node instanceof Date) {
      return Number.isNaN(node.getTime()) ? '[INVALID_DATE]' : node.toISOString();
    }
    if (node instanceof Uint8Array || Buffer.isBuffer(node)) {
      return `[BINARY:${node.byteLength}B]`;
    }
    if (depth >= maxDepth) {
      return '[TRUNCATED]';
    }
    if (ancestors.has(node)) {
      return '[CIRCULAR]';
    }
    ancestors.add(node);
    try {
      if (Array.isArray(node)) {
        return node.map((item) => walk(item, depth + 1));
      }
      if (node instanceof Set) {
        return Array.from(node, (item) => walk(item, depth + 1));
      }
      if (node instanceof Map) {
        const mapped: Record<string, unknown> = {};
        for (const [k, v] of node.entries()) {
          const keyStr = String(k);
          mapped[keyStr] = isSensitiveFieldKey(keyStr) ? '[REDACTED]' : walk(v, depth + 1);
        }
        return mapped;
      }

      const out: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
        if (isSensitiveFieldKey(key)) {
          out[key] = '[REDACTED]';
        } else {
          out[key] = walk(val, depth + 1);
        }
      }
      return out;
    } finally {
      ancestors.delete(node);
    }
  };

  return walk(value, 0);
}
