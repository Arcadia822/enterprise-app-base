import { hasControlChars, sanitizeNotificationHeaders, stripControlCharsForLog } from './ssrf.ts';

export const MAX_EMAIL_RECIPIENTS = 50;
export const MAX_EMAIL_SUBJECT_LENGTH = 998;

const BARE_EMAIL_RE =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

// Unquoted display names forbid RFC 5322 specials (`,`, `;`, `:`, `@`, `\`, `<`, `>`, `"`)
// while quoted display names may contain commas (e.g. `"Doe, John" <john@example.com>`).
// Control characters are rejected up front via `hasControlChars`.
const MAILBOX_WITH_NAME_RE =
  /^(?:([A-Za-z0-9 .!#$%&'*+/=?^_`{|}~-]{1,128})|"([^<>\\"]{1,128})")\s*<([^<>\s]+)>$/;

const RESERVED_EMAIL_HEADERS = new Set([
  'from',
  'to',
  'cc',
  'bcc',
  'reply-to',
  'subject',
  'date',
  'message-id',
  'mime-version',
  'content-type',
  'content-transfer-encoding',
  'return-path',
  'received',
  'dkim-signature',
  'authorization',
]);

export function isValidBareEmail(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 254 || hasControlChars(trimmed)) {
    return false;
  }
  const atIdx = trimmed.indexOf('@');
  if (atIdx <= 0 || atIdx !== trimmed.lastIndexOf('@')) {
    return false;
  }
  const local = trimmed.slice(0, atIdx);
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) {
    return false;
  }
  return BARE_EMAIL_RE.test(trimmed);
}

export function isValidMailboxAddress(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 320 || hasControlChars(trimmed)) {
    return false;
  }
  if (isValidBareEmail(trimmed)) {
    return true;
  }
  const match = MAILBOX_WITH_NAME_RE.exec(trimmed);
  if (!match) {
    return false;
  }
  const unquotedName = match[1];
  if (unquotedName !== undefined && unquotedName.trim().length === 0) {
    return false;
  }
  return isValidBareEmail(match[3]!);
}

export function validateEmailRecipients(
  recipients: readonly string[] | undefined,
  label: string,
  options?: { readonly required?: boolean; readonly maxCount?: number },
):
  | { readonly ok: true; readonly addresses: readonly string[] }
  | { readonly ok: false; readonly reason: string } {
  const cleaned = (recipients ?? []).map((r) => r.trim()).filter((r) => r.length > 0);
  if (cleaned.length === 0) {
    if (options?.required) {
      return { ok: false, reason: `Email ${label} requires at least one valid recipient address` };
    }
    return { ok: true, addresses: [] };
  }
  const maxCount = options?.maxCount ?? MAX_EMAIL_RECIPIENTS;
  if (cleaned.length > maxCount) {
    return {
      ok: false,
      reason: `Email ${label} exceeds maximum recipient count (${maxCount})`,
    };
  }
  for (const addr of cleaned) {
    if (!isValidMailboxAddress(addr)) {
      return {
        ok: false,
        reason: `Invalid email address in ${label}: "${stripControlCharsForLog(addr)}"`,
      };
    }
  }
  return { ok: true, addresses: cleaned };
}

/**
 * Split comma/semicolon-separated recipient strings while preserving commas inside
 * quoted display names (e.g. `"Doe, John" <john@example.com>, ops@example.com`).
 */
export function parseEmailRecipientString(raw: string): readonly string[] {
  const parts: string[] = [];
  let current = '';
  let inQuotes = false;
  let angleDepth = 0;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === '"' && angleDepth === 0) {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if (!inQuotes) {
      if (ch === '<') {
        angleDepth += 1;
        current += ch;
        continue;
      }
      if (ch === '>' && angleDepth > 0) {
        angleDepth -= 1;
        current += ch;
        continue;
      }
      if ((ch === ',' || ch === ';') && angleDepth === 0) {
        const trimmed = current.trim();
        if (trimmed.length > 0) {
          parts.push(trimmed);
        }
        current = '';
        continue;
      }
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail.length > 0) {
    parts.push(tail);
  }
  return parts;
}

export function validateEmailSubject(
  rawSubject: string,
):
  | { readonly ok: true; readonly subject: string }
  | { readonly ok: false; readonly reason: string } {
  if (hasControlChars(rawSubject)) {
    return { ok: false, reason: 'Email subject must not contain control characters' };
  }
  const trimmed = rawSubject.trim();
  if (!trimmed) {
    return { ok: false, reason: 'Email subject must be a non-empty string' };
  }
  if (trimmed.length > MAX_EMAIL_SUBJECT_LENGTH) {
    return {
      ok: false,
      reason: `Email subject exceeds maximum length (${MAX_EMAIL_SUBJECT_LENGTH} characters)`,
    };
  }
  return { ok: true, subject: trimmed };
}

export function sanitizeEmailCustomHeaders(
  headers?: Readonly<Record<string, string>>,
):
  | { readonly ok: true; readonly headers: Record<string, string> }
  | { readonly ok: false; readonly reason: string } {
  return sanitizeNotificationHeaders(headers, RESERVED_EMAIL_HEADERS);
}
