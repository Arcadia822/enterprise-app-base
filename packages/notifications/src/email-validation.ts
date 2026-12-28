import { sanitizeNotificationHeaders } from './ssrf.ts';

export const MAX_EMAIL_RECIPIENTS = 50;
export const MAX_EMAIL_SUBJECT_LENGTH = 998;

const CONTROL_CHAR_RE = /[\r\n\0]/;
const BARE_EMAIL_RE =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

const MAILBOX_WITH_NAME_RE = /^([^<>"]{1,128}|"[^<>"]{1,128}")\s*<([^<>\s]+)>$/;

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
  if (!trimmed || trimmed.length > 254 || CONTROL_CHAR_RE.test(trimmed)) {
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
  if (!trimmed || trimmed.length > 320 || CONTROL_CHAR_RE.test(trimmed)) {
    return false;
  }
  if (isValidBareEmail(trimmed)) {
    return true;
  }
  const match = MAILBOX_WITH_NAME_RE.exec(trimmed);
  if (!match) {
    return false;
  }
  return isValidBareEmail(match[2]!);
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
        reason: `Invalid email address in ${label}: "${addr.replace(CONTROL_CHAR_RE, '')}"`,
      };
    }
  }
  return { ok: true, addresses: cleaned };
}

export function parseEmailRecipientString(raw: string): readonly string[] {
  return raw
    .split(/[,;]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

export function validateEmailSubject(
  rawSubject: string,
):
  | { readonly ok: true; readonly subject: string }
  | { readonly ok: false; readonly reason: string } {
  if (CONTROL_CHAR_RE.test(rawSubject)) {
    return { ok: false, reason: 'Email subject must not contain CR, LF, or NUL characters' };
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
