import { createDecipheriv, createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { ErrorCode } from '@local-bi/contracts';

const DEFAULT_MAX_TIMESTAMP_SKEW_SEC = 300;

export interface FeishuEventVerificationConfig {
  readonly eventEncryptKey?: string;
  readonly eventVerificationToken?: string;
  readonly eventMaxTimestampSkewSec?: number;
}

export type FeishuWebhookVerifyResult =
  | {
      readonly ok: true;
      readonly payload: Record<string, unknown>;
    }
  | {
      readonly ok: false;
      readonly statusCode: 400 | 401 | 503;
      readonly code: ErrorCode;
      readonly message: string;
    };

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readHeaderValue(headers: IncomingHttpHeaders, name: string): string | undefined {
  const raw = headers[name.toLowerCase()];
  if (typeof raw === 'string') {
    return nonEmptyString(raw);
  }
  if (Array.isArray(raw) && raw.length > 0) {
    return nonEmptyString(raw[0]);
  }
  return undefined;
}

function timingSafeStringEqual(expected: string, actual: string): boolean {
  const expectedBuf = Buffer.from(expected, 'utf8');
  const actualBuf = Buffer.from(actual, 'utf8');
  if (expectedBuf.length !== actualBuf.length) {
    return false;
  }
  return timingSafeEqual(expectedBuf, actualBuf);
}

export function decryptFeishuEventPayload(
  encryptedBase64: string,
  encryptKey: string,
): Record<string, unknown> {
  const trimmed = nonEmptyString(encryptedBase64);
  if (!trimmed) {
    throw new Error('Encrypted payload is empty');
  }
  const key = createHash('sha256').update(encryptKey, 'utf8').digest();
  const rawBuf = Buffer.from(trimmed, 'base64');
  if (rawBuf.length < 32) {
    throw new Error('Encrypted payload is too short');
  }
  const iv = rawBuf.subarray(0, 16);
  const ciphertext = rawBuf.subarray(16);
  const decipher = createDecipheriv('aes-256-cbc', key, iv);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  const parsed: unknown = JSON.parse(plaintext);
  if (!isPlainRecord(parsed)) {
    throw new Error('Decrypted Feishu event payload must be a JSON object');
  }
  return parsed;
}

export function verifyAndDecryptFeishuWebhook(input: {
  readonly rawBody: string;
  readonly headers: IncomingHttpHeaders;
  readonly config: FeishuEventVerificationConfig;
  readonly nowMs?: number;
}): FeishuWebhookVerifyResult {
  const encryptKey = nonEmptyString(input.config.eventEncryptKey);
  const verificationToken = nonEmptyString(input.config.eventVerificationToken);

  if (!encryptKey && !verificationToken) {
    return {
      ok: false,
      statusCode: 503,
      code: 'ORG_SYNC_UNAVAILABLE',
      message: 'Feishu event webhook verification keys are not configured',
    };
  }

  const maxSkewSec =
    typeof input.config.eventMaxTimestampSkewSec === 'number' &&
    Number.isFinite(input.config.eventMaxTimestampSkewSec) &&
    input.config.eventMaxTimestampSkewSec > 0
      ? input.config.eventMaxTimestampSkewSec
      : DEFAULT_MAX_TIMESTAMP_SKEW_SEC;

  const timestampRaw = readHeaderValue(input.headers, 'x-lark-request-timestamp');
  const nonce = readHeaderValue(input.headers, 'x-lark-request-nonce');
  const signatureRaw = readHeaderValue(input.headers, 'x-lark-signature');
  const hasAnySignatureHeader = Boolean(timestampRaw || nonce || signatureRaw);

  if (encryptKey && hasAnySignatureHeader) {
    if (!timestampRaw || !nonce || !signatureRaw) {
      return {
        ok: false,
        statusCode: 401,
        code: 'AUTH_REQUIRED',
        message: 'Missing required Feishu webhook signature headers',
      };
    }

    if (!/^\d+$/.test(timestampRaw)) {
      return {
        ok: false,
        statusCode: 401,
        code: 'AUTH_REQUIRED',
        message: 'Invalid Feishu webhook timestamp',
      };
    }

    const timestampSec = Number(timestampRaw);
    const currentSec = (input.nowMs ?? Date.now()) / 1000;
    if (!Number.isFinite(timestampSec) || Math.abs(currentSec - timestampSec) > maxSkewSec) {
      return {
        ok: false,
        statusCode: 401,
        code: 'AUTH_REQUIRED',
        message: 'Feishu webhook timestamp outside allowed skew window',
      };
    }

    const normalizedSig = signatureRaw.toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(normalizedSig)) {
      return {
        ok: false,
        statusCode: 401,
        code: 'AUTH_REQUIRED',
        message: 'Invalid Feishu webhook signature format',
      };
    }

    const expectedSig = createHash('sha256')
      .update(`${timestampRaw}${nonce}${encryptKey}${input.rawBody}`, 'utf8')
      .digest('hex');

    if (!timingSafeStringEqual(expectedSig, normalizedSig)) {
      return {
        ok: false,
        statusCode: 401,
        code: 'AUTH_REQUIRED',
        message: 'Feishu webhook signature verification failed',
      };
    }
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(input.rawBody);
  } catch {
    return {
      ok: false,
      statusCode: 400,
      code: 'INVALID_ORG_SYNC_EVENT',
      message: 'Invalid JSON request body',
    };
  }

  if (!isPlainRecord(parsedBody)) {
    return {
      ok: false,
      statusCode: 400,
      code: 'INVALID_ORG_SYNC_EVENT',
      message: 'Feishu webhook body must be a JSON object',
    };
  }

  let payload: Record<string, unknown> = parsedBody;
  const wasEncrypted = 'encrypt' in parsedBody;
  if (wasEncrypted) {
    if (typeof parsedBody.encrypt !== 'string') {
      return {
        ok: false,
        statusCode: 400,
        code: 'INVALID_ORG_SYNC_EVENT',
        message: 'Invalid encrypted Feishu webhook payload',
      };
    }
    if (!encryptKey) {
      return {
        ok: false,
        statusCode: 401,
        code: 'AUTH_REQUIRED',
        message: 'Encrypted Feishu webhook payload received without encrypt key configured',
      };
    }
    try {
      payload = decryptFeishuEventPayload(parsedBody.encrypt, encryptKey);
    } catch {
      return {
        ok: false,
        statusCode: 401,
        code: 'AUTH_REQUIRED',
        message: 'Failed to decrypt Feishu webhook payload',
      };
    }
  }

  const isUrlVerification = payload.type === 'url_verification';
  if (encryptKey && !hasAnySignatureHeader) {
    if (!isUrlVerification) {
      return {
        ok: false,
        statusCode: 401,
        code: 'AUTH_REQUIRED',
        message: 'Missing required Feishu webhook signature headers',
      };
    }
    if (!wasEncrypted) {
      return {
        ok: false,
        statusCode: 401,
        code: 'AUTH_REQUIRED',
        message: 'Encrypted payload required for Feishu url_verification when encrypt key is configured',
      };
    }
  }

  if (verificationToken) {
    const hasHeaderToken = isPlainRecord(payload.header) && 'token' in payload.header;
    const candidateToken = hasHeaderToken
      ? nonEmptyString((payload.header as Record<string, unknown>).token)
      : nonEmptyString(payload.token);

    if (!candidateToken || !timingSafeStringEqual(verificationToken, candidateToken)) {
      return {
        ok: false,
        statusCode: 401,
        code: 'AUTH_REQUIRED',
        message: 'Feishu webhook verification token mismatch',
      };
    }
  }

  return {
    ok: true,
    payload,
  };
}
