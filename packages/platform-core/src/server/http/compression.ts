import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';
import type { ErrorCode } from '@local-bi/contracts';
import type { MiddlewareHandler } from 'hono';
import {
  COMPRESSION_MIN_BYTES,
  MAX_ADMIN_BODY_BYTES,
  mergeVaryHeader,
  negotiateResponseEncoding,
} from '../http-helpers.ts';
import { TypedHttpError } from './typed-app.ts';
import type { TypedPlatformEnv } from './types.ts';

function isJsonContentType(rawHeader: string | undefined): {
  readonly present: boolean;
  readonly valid: boolean;
} {
  if (rawHeader === undefined) {
    return { present: false, valid: false };
  }
  const trimmed = rawHeader.trim();
  if (!trimmed) {
    return { present: false, valid: false };
  }
  const mediaType = trimmed.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return {
    present: true,
    valid: mediaType === 'application/json' || mediaType.endsWith('+json'),
  };
}

/**
 * Sets the route-specific `ErrorCode` emitted when Zod input validation or JSON parsing fails.
 */
export function setValidationErrorCode(code: ErrorCode): MiddlewareHandler<TypedPlatformEnv> {
  return async (c, next) => {
    c.set('validationErrorCode', code);
    await next();
  };
}

export interface EnforceJsonBodyPolicyOptions {
  readonly maxBytes?: number;
  readonly errorCode: ErrorCode;
  readonly allowEmpty?: boolean;
}

/**
 * Enforces `readJsonBody`-equivalent JSON body safeguards (64 KiB cap, strict `application/json`
 * media type check, plain-object check, and optional empty-body `{}` support) before Hono's
 * Zod JSON validator runs. Populates `c.req.bodyCache.text` so the stream is never read twice.
 */
function hasDuplicateContentTypeHeader(
  rawHeader: string | undefined,
  incoming?: { readonly rawHeaders?: readonly string[]; readonly headers?: Record<string, unknown> },
): boolean {
  if (incoming && Array.isArray(incoming.rawHeaders) && incoming.rawHeaders.length > 0) {
    let count = 0;
    for (let i = 0; i < incoming.rawHeaders.length; i += 2) {
      if (incoming.rawHeaders[i]?.toLowerCase() === 'content-type') {
        count += 1;
        if (count > 1) {
          return true;
        }
      }
    }
  }
  const incomingCt = incoming?.headers?.['content-type'];
  if (Array.isArray(incomingCt) && incomingCt.length > 1) {
    return true;
  }
  // Fetch `Headers` coalesces duplicate Content-Type headers with commas; valid JSON
  // media types (`application/json`, `application/*+json`) never contain unquoted commas.
  if (rawHeader !== undefined && rawHeader.includes(',')) {
    return true;
  }
  return false;
}

export function enforceJsonBodyPolicy(
  options: EnforceJsonBodyPolicyOptions,
): MiddlewareHandler<TypedPlatformEnv> {
  const maxBytes =
    options.maxBytes !== undefined && Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? Math.floor(options.maxBytes)
      : MAX_ADMIN_BODY_BYTES;
  const allowEmpty = options.allowEmpty === true;

  return async (c, next) => {
    const rawContentType = c.req.header('content-type');
    if (hasDuplicateContentTypeHeader(rawContentType, c.env?.incoming)) {
      throw new TypedHttpError(400, options.errorCode, 'Invalid Content-Type header');
    }
    const ct = isJsonContentType(rawContentType);
    if (ct.present && !ct.valid) {
      throw new TypedHttpError(400, options.errorCode, 'Content-Type must be application/json');
    }

    const rawContentLength = c.req.header('content-length');
    if (rawContentLength !== undefined) {
      const declared = Number(rawContentLength.trim());
      if (Number.isFinite(declared) && declared > maxBytes) {
        throw new TypedHttpError(
          400,
          options.errorCode,
          `Request body exceeds ${maxBytes} bytes limit`,
        );
      }
    }

    let rawBuf: Buffer;
    const bodyStream = c.req.raw.body;
    if (bodyStream) {
      const reader = bodyStream.getReader();
      const chunks: Buffer[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          const chunkBuf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          total += chunkBuf.byteLength;
          if (total > maxBytes) {
            await reader.cancel();
            throw new TypedHttpError(
              400,
              options.errorCode,
              `Request body exceeds ${maxBytes} bytes limit`,
            );
          }
          chunks.push(chunkBuf);
        }
      } finally {
        reader.releaseLock();
      }
      rawBuf = Buffer.concat(chunks, total);
    } else {
      const text = await c.req.text();
      rawBuf = Buffer.from(text, 'utf8');
      if (rawBuf.byteLength > maxBytes) {
        throw new TypedHttpError(
          400,
          options.errorCode,
          `Request body exceeds ${maxBytes} bytes limit`,
        );
      }
    }

    // Hono's runtime `#cachedBody('text')` stores and awaits a `Promise<string>` on
    // `c.req.bodyCache.text` (despite Hono's `.d.ts` typing `bodyCache.text` as `string`).
    const bodyCache = c.req.bodyCache as unknown as { text?: Promise<string> };

    const trimmed = rawBuf.toString('utf8').trim();
    if (!trimmed) {
      if (!allowEmpty) {
        throw new TypedHttpError(400, options.errorCode, 'Invalid request body');
      }
      bodyCache.text = Promise.resolve('{}');
      await next();
      return;
    }

    if (!ct.present) {
      throw new TypedHttpError(
        400,
        options.errorCode,
        'Content-Type: application/json is required for JSON request bodies',
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new TypedHttpError(400, options.errorCode, 'Invalid JSON request body');
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new TypedHttpError(400, options.errorCode, 'Request body must be a JSON object');
    }

    bodyCache.text = Promise.resolve(trimmed);
    await next();
  };
}

/**
 * Mirrors legacy `sendJson` Brotli/Gzip negotiation for JSON responses >= 1024 bytes,
 * merging `Accept-Encoding` into `Vary` and leaving 204/304 or already-encoded responses intact.
 */
export function jsonCompressionMiddleware(): MiddlewareHandler<TypedPlatformEnv> {
  return async (c, next) => {
    await next();

    const res = c.res;
    if (!res || res.status === 204 || res.status === 304) {
      return;
    }
    if (res.headers.has('content-encoding')) {
      return;
    }
    const contentType = res.headers.get('content-type') ?? '';
    if (!contentType.includes('application/json')) {
      return;
    }

    const rawBuf = Buffer.from(await res.arrayBuffer());
    const headers = new Headers(res.headers);

    if (rawBuf.byteLength < COMPRESSION_MIN_BYTES) {
      headers.set('content-length', String(rawBuf.byteLength));
      c.res = new Response(rawBuf, {
        status: res.status,
        statusText: res.statusText,
        headers,
      });
      return;
    }

    headers.set('Vary', mergeVaryHeader(headers.get('vary') ?? undefined, 'Accept-Encoding'));
    const encoding = negotiateResponseEncoding(c.req.header('accept-encoding'));
    if (encoding === 'br') {
      const compressed = brotliCompressSync(rawBuf, {
        params: {
          [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
          [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
        },
      });
      headers.set('content-encoding', 'br');
      headers.set('content-length', String(compressed.byteLength));
      c.res = new Response(compressed, {
        status: res.status,
        statusText: res.statusText,
        headers,
      });
      return;
    }
    if (encoding === 'gzip') {
      const compressed = gzipSync(rawBuf, { level: 6 });
      headers.set('content-encoding', 'gzip');
      headers.set('content-length', String(compressed.byteLength));
      c.res = new Response(compressed, {
        status: res.status,
        statusText: res.statusText,
        headers,
      });
      return;
    }

    headers.set('content-length', String(rawBuf.byteLength));
    c.res = new Response(rawBuf, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  };
}
