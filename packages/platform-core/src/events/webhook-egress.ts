import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type {
  CreateWebhookOutboundSubscriptionRequest,
  PlatformEvent,
  WebhookInboundAuthMode,
  WebhookInboundEndpoint,
  WebhookOutboundSubscription,
} from '@local-bi/contracts';
import type { PgSqlExecutor } from '../control-plane/pg-executor.ts';
import {
  assertResolvedHostSafe,
  sanitizeDeliveryHeaders,
  validateDeliveryUrl,
  type ResolveHostnameFn,
} from '../reports/delivery.ts';
import {
  matchesAnyEventPattern,
  type EventConsumerDedupStore,
  type PlatformEventBus,
} from './bus.ts';
import { emitPlatformEvent, type EventOutboxStore } from './outbox.ts';

// ============================================================================
// Constant-time cryptographic verification helpers (Event In & Event Out)
// ============================================================================

export function computePlatformWebhookHmac(secret: string, body: string, timestamp?: string): string {
  const signingPayload = timestamp ? `${timestamp}.${body}` : body;
  return createHmac('sha256', secret).update(signingPayload, 'utf8').digest('hex');
}

export function timingSafeEqualStrings(a: string, b: string): boolean {
  const hashA = createHash('sha256').update(a, 'utf8').digest();
  const hashB = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(hashA, hashB);
}

// ============================================================================
// Inbound Webhook Endpoint Registry & Event-In Verification
// ============================================================================

export interface StoredWebhookInboundEndpoint extends WebhookInboundEndpoint {
  readonly secret: string;
}

export interface CreateWebhookInboundEndpointInput {
  readonly hookId?: string;
  readonly domainId: string;
  readonly name: string;
  readonly description?: string | null;
  readonly authMode: WebhookInboundAuthMode;
  readonly secret: string;
  readonly signatureHeader?: string;
  readonly timestampHeader?: string | null;
  readonly eventTypePrefix?: string;
  readonly enabled?: boolean;
  readonly allowedSourceIps?: readonly string[];
  readonly createdBy?: string | null;
}

export interface WebhookInboundEndpointStore {
  upsert(input: CreateWebhookInboundEndpointInput): Promise<WebhookInboundEndpoint>;
  getInternal(hookId: string): Promise<StoredWebhookInboundEndpoint | null>;
  list(domainId: string): Promise<readonly WebhookInboundEndpoint[]>;
  delete(domainId: string, hookId: string): Promise<boolean>;
}

function toPublicInboundEndpoint(stored: StoredWebhookInboundEndpoint): WebhookInboundEndpoint {
  const { secret: _secret, ...pub } = stored;
  return pub;
}

export class InMemoryWebhookInboundEndpointStore implements WebhookInboundEndpointStore {
  private readonly endpoints = new Map<string, StoredWebhookInboundEndpoint>();
  private readonly nowMs: () => number;

  constructor(options?: { readonly nowMs?: () => number }) {
    this.nowMs = options?.nowMs ?? (() => Date.now());
  }

  async upsert(input: CreateWebhookInboundEndpointInput): Promise<WebhookInboundEndpoint> {
    const nowIso = new Date(this.nowMs()).toISOString();
    const hookId = input.hookId?.trim() || `whin_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const existing = this.endpoints.get(hookId);
    const stored: StoredWebhookInboundEndpoint = {
      hookId,
      domainId: input.domainId.trim(),
      name: input.name.trim(),
      description: input.description ?? null,
      authMode: input.authMode,
      secret: input.secret,
      signatureHeader: (input.signatureHeader ?? 'x-webhook-signature').trim().toLowerCase(),
      timestampHeader:
        input.timestampHeader === null
          ? null
          : (input.timestampHeader ?? 'x-webhook-timestamp').trim().toLowerCase(),
      eventTypePrefix: (input.eventTypePrefix ?? 'webhook.received').trim(),
      enabled: input.enabled !== false,
      allowedSourceIps: [...(input.allowedSourceIps ?? [])],
      createdBy: existing?.createdBy ?? input.createdBy ?? null,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    };
    this.endpoints.set(hookId, stored);
    return toPublicInboundEndpoint(stored);
  }

  async getInternal(hookId: string): Promise<StoredWebhookInboundEndpoint | null> {
    return this.endpoints.get(hookId.trim()) ?? null;
  }

  async list(domainId: string): Promise<readonly WebhookInboundEndpoint[]> {
    return Array.from(this.endpoints.values())
      .filter((e) => e.domainId === domainId)
      .map(toPublicInboundEndpoint);
  }

  async delete(domainId: string, hookId: string): Promise<boolean> {
    const existing = this.endpoints.get(hookId.trim());
    if (!existing || existing.domainId !== domainId) {
      return false;
    }
    return this.endpoints.delete(existing.hookId);
  }
}

interface PgWebhookInboundRow {
  readonly hook_id: string;
  readonly domain_id: string;
  readonly name: string;
  readonly description: string | null;
  readonly auth_mode: WebhookInboundAuthMode;
  readonly secret_ciphertext: string;
  readonly signature_header: string;
  readonly timestamp_header: string | null;
  readonly event_type_prefix: string;
  readonly enabled: boolean;
  readonly allowed_source_ips: string[];
  readonly created_by: string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

function toIso(val: Date | string): string {
  return val instanceof Date ? val.toISOString() : String(val);
}

function mapPgInboundRow(row: PgWebhookInboundRow): StoredWebhookInboundEndpoint {
  return {
    hookId: row.hook_id,
    domainId: row.domain_id,
    name: row.name,
    description: row.description,
    authMode: row.auth_mode,
    secret: row.secret_ciphertext,
    signatureHeader: row.signature_header,
    timestampHeader: row.timestamp_header,
    eventTypePrefix: row.event_type_prefix,
    enabled: row.enabled,
    allowedSourceIps: row.allowed_source_ips ?? [],
    createdBy: row.created_by,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

export class PostgresWebhookInboundEndpointStore implements WebhookInboundEndpointStore {
  private readonly executor: PgSqlExecutor;

  constructor(executor: PgSqlExecutor) {
    this.executor = executor;
  }

  async upsert(input: CreateWebhookInboundEndpointInput): Promise<WebhookInboundEndpoint> {
    const hookId = input.hookId?.trim() || `whin_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const res = await this.executor.query<PgWebhookInboundRow>(
      `INSERT INTO control.webhook_inbound_endpoints (
        hook_id, domain_id, name, description, auth_mode, secret_ciphertext,
        signature_header, timestamp_header, event_type_prefix, enabled,
        allowed_source_ips, created_by, created_at, updated_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now(), now())
      ON CONFLICT (hook_id) DO UPDATE SET
        name = EXCLUDED.name,
        description = EXCLUDED.description,
        auth_mode = EXCLUDED.auth_mode,
        secret_ciphertext = EXCLUDED.secret_ciphertext,
        signature_header = EXCLUDED.signature_header,
        timestamp_header = EXCLUDED.timestamp_header,
        event_type_prefix = EXCLUDED.event_type_prefix,
        enabled = EXCLUDED.enabled,
        allowed_source_ips = EXCLUDED.allowed_source_ips,
        updated_at = now()
      RETURNING *;`,
      [
        hookId,
        input.domainId.trim(),
        input.name.trim(),
        input.description ?? null,
        input.authMode,
        input.secret,
        (input.signatureHeader ?? 'x-webhook-signature').trim().toLowerCase(),
        input.timestampHeader === null
          ? null
          : (input.timestampHeader ?? 'x-webhook-timestamp').trim().toLowerCase(),
        (input.eventTypePrefix ?? 'webhook.received').trim(),
        input.enabled !== false,
        [...(input.allowedSourceIps ?? [])],
        input.createdBy ?? null,
      ],
    );
    return toPublicInboundEndpoint(mapPgInboundRow(res.rows[0]!));
  }

  async getInternal(hookId: string): Promise<StoredWebhookInboundEndpoint | null> {
    const res = await this.executor.query<PgWebhookInboundRow>(
      'SELECT * FROM control.webhook_inbound_endpoints WHERE hook_id = $1 LIMIT 1;',
      [hookId.trim()],
    );
    const row = res.rows[0];
    return row ? mapPgInboundRow(row) : null;
  }

  async list(domainId: string): Promise<readonly WebhookInboundEndpoint[]> {
    const res = await this.executor.query<PgWebhookInboundRow>(
      'SELECT * FROM control.webhook_inbound_endpoints WHERE domain_id = $1 ORDER BY created_at DESC;',
      [domainId],
    );
    return res.rows.map((row) => toPublicInboundEndpoint(mapPgInboundRow(row)));
  }

  async delete(domainId: string, hookId: string): Promise<boolean> {
    const res = await this.executor.query<{ readonly hook_id: string }>(
      'DELETE FROM control.webhook_inbound_endpoints WHERE domain_id = $1 AND hook_id = $2 RETURNING hook_id;',
      [domainId, hookId.trim()],
    );
    return res.rows.length > 0;
  }
}

export type InboundWebhookVerificationResult =
  | {
      readonly ok: true;
      readonly accepted: boolean;
      readonly deduplicated: boolean;
      readonly eventId: string;
      readonly outboxId?: string;
    }
  | {
      readonly ok: false;
      readonly statusCode: 400 | 401 | 403 | 404;
      readonly reason: string;
    };

export async function processInboundWebhookRequest(input: {
  readonly hookId: string;
  readonly rawBody: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly endpointStore: WebhookInboundEndpointStore;
  readonly dedupStore: EventConsumerDedupStore;
  readonly outboxStore: EventOutboxStore;
  readonly nowMs?: number;
  readonly maxTimestampSkewSec?: number;
}): Promise<InboundWebhookVerificationResult> {
  const endpoint = await input.endpointStore.getInternal(input.hookId);
  if (!endpoint || !endpoint.enabled) {
    return { ok: false, statusCode: 404, reason: 'Webhook endpoint not found or disabled' };
  }

  const nowMs = input.nowMs ?? Date.now();
  const maxSkewSec = input.maxTimestampSkewSec ?? 300;
  const lowerHeaders: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(input.headers)) {
    lowerHeaders[k.toLowerCase()] = v;
  }

  let timestampVal: string | undefined;
  if (endpoint.authMode === 'hmac_sha256') {
    const rawSig = lowerHeaders[endpoint.signatureHeader]?.trim();
    if (!rawSig) {
      return { ok: false, statusCode: 401, reason: `Missing ${endpoint.signatureHeader} header` };
    }
    const providedHex = rawSig.startsWith('sha256=') ? rawSig.slice('sha256='.length) : rawSig;
    if (!/^[0-9a-f]{64}$/i.test(providedHex)) {
      return { ok: false, statusCode: 401, reason: 'Malformed webhook HMAC signature' };
    }

    if (endpoint.timestampHeader) {
      const rawTs = lowerHeaders[endpoint.timestampHeader]?.trim();
      if (rawTs) {
        const parsedSec = Number(rawTs);
        if (!Number.isFinite(parsedSec)) {
          return { ok: false, statusCode: 401, reason: 'Invalid webhook timestamp header' };
        }
        const skewSec = Math.abs(Math.floor(nowMs / 1000) - Math.floor(parsedSec));
        if (skewSec > maxSkewSec) {
          return { ok: false, statusCode: 401, reason: 'Webhook timestamp outside replay window' };
        }
        timestampVal = rawTs;
      }
    }

    const expectedHex = computePlatformWebhookHmac(endpoint.secret, input.rawBody, timestampVal);
    if (!timingSafeEqualStrings(providedHex.toLowerCase(), expectedHex.toLowerCase())) {
      return { ok: false, statusCode: 401, reason: 'Invalid webhook signature' };
    }
  } else {
    const authHeader = lowerHeaders.authorization?.trim() ?? '';
    if (!authHeader.toLowerCase().startsWith('bearer ')) {
      return { ok: false, statusCode: 401, reason: 'Missing Bearer authorization token' };
    }
    const token = authHeader.slice('bearer '.length).trim();
    if (!token || !timingSafeEqualStrings(token, endpoint.secret)) {
      return { ok: false, statusCode: 401, reason: 'Invalid webhook Bearer token' };
    }
  }

  let parsedPayload: Record<string, unknown>;
  try {
    const raw = input.rawBody.trim() ? (JSON.parse(input.rawBody) as unknown) : {};
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, statusCode: 400, reason: 'Webhook JSON body must be an object' };
    }
    parsedPayload = raw as Record<string, unknown>;
  } catch {
    return { ok: false, statusCode: 400, reason: 'Invalid JSON webhook body' };
  }

  const explicitDeliveryId =
    lowerHeaders['x-webhook-id']?.trim() ||
    lowerHeaders['x-delivery-id']?.trim() ||
    lowerHeaders['x-idempotency-key']?.trim() ||
    (typeof parsedPayload.eventId === 'string' && parsedPayload.eventId.trim()
      ? parsedPayload.eventId.trim()
      : undefined);

  const replayDigest = createHash('sha256')
    .update(`${endpoint.hookId}:${timestampVal ?? ''}:${input.rawBody}`, 'utf8')
    .digest('hex')
    .slice(0, 32);
  const deliveryKey = explicitDeliveryId ?? `sha256_${replayDigest}`;
  const eventId = `whin_${endpoint.hookId}_${deliveryKey}`;
  const dedupConsumerId = `webhook.in:${endpoint.hookId}`;

  const newlyAccepted = await input.dedupStore.markProcessed(
    dedupConsumerId,
    deliveryKey,
    endpoint.domainId,
  );
  if (!newlyAccepted) {
    return {
      ok: true,
      accepted: false,
      deduplicated: true,
      eventId,
    };
  }

  const eventSubtype =
    typeof parsedPayload.eventType === 'string' && parsedPayload.eventType.trim().length > 0
      ? parsedPayload.eventType.trim()
      : null;
  const eventType =
    eventSubtype && endpoint.eventTypePrefix !== eventSubtype
      ? `${endpoint.eventTypePrefix}.${eventSubtype}`.replace(/\.+/g, '.')
      : endpoint.eventTypePrefix;

  const targetUserIds = Array.isArray(parsedPayload.targetUserIds)
    ? parsedPayload.targetUserIds.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    : undefined;

  const enqueued = await emitPlatformEvent(input.outboxStore, {
    eventId,
    eventType,
    domainId: endpoint.domainId,
    source: `webhook:${endpoint.hookId}`,
    aggregateType: 'webhook_inbound',
    aggregateId: endpoint.hookId,
    ...(targetUserIds && targetUserIds.length > 0 ? { targetUserIds } : {}),
    ...(typeof parsedPayload.dedupGroupKey === 'string'
      ? { dedupGroupKey: parsedPayload.dedupGroupKey }
      : {}),
    idempotencyKey: deliveryKey,
    occurredAt: new Date(nowMs).toISOString(),
    payload: {
      ...parsedPayload,
      hookId: endpoint.hookId,
      hookName: endpoint.name,
    },
    metadata: {
      inboundHookId: endpoint.hookId,
      authMode: endpoint.authMode,
      deliveryKey,
    },
  });

  return {
    ok: true,
    accepted: !enqueued.deduplicated,
    deduplicated: enqueued.deduplicated,
    eventId: enqueued.record.eventId,
    outboxId: enqueued.record.outboxId,
  };
}

// ============================================================================
// Outbound Webhook Subscriptions Store & SSRF-Safe Egress Dispatcher
// ============================================================================

export interface StoredWebhookOutboundSubscription extends WebhookOutboundSubscription {
  readonly signingSecret: string;
}

export interface WebhookOutboundSubscriptionStore {
  create(
    domainId: string,
    input: CreateWebhookOutboundSubscriptionRequest,
    createdBy: string | null,
  ): Promise<WebhookOutboundSubscription>;
  list(domainId: string): Promise<readonly WebhookOutboundSubscription[]>;
  listEnabledInternal(domainId: string): Promise<readonly StoredWebhookOutboundSubscription[]>;
  delete(domainId: string, id: string): Promise<boolean>;
}

function toPublicOutboundSubscription(
  stored: StoredWebhookOutboundSubscription,
): WebhookOutboundSubscription {
  const { signingSecret: _secret, ...pub } = stored;
  return pub;
}

export class InMemoryWebhookOutboundSubscriptionStore implements WebhookOutboundSubscriptionStore {
  private readonly subs = new Map<string, StoredWebhookOutboundSubscription>();
  private readonly nowMs: () => number;

  constructor(options?: { readonly nowMs?: () => number }) {
    this.nowMs = options?.nowMs ?? (() => Date.now());
  }

  async create(
    domainId: string,
    input: CreateWebhookOutboundSubscriptionRequest,
    createdBy: string | null,
  ): Promise<WebhookOutboundSubscription> {
    const id = `whsub_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const nowIso = new Date(this.nowMs()).toISOString();
    const stored: StoredWebhookOutboundSubscription = {
      id,
      domainId: domainId.trim(),
      name: input.name.trim(),
      targetUrl: input.targetUrl.trim(),
      eventPatterns: input.eventPatterns.map((p) => p.trim()).filter(Boolean),
      signingSecret: input.signingSecret,
      headers: { ...(input.headers ?? {}) },
      enabled: input.enabled !== false,
      maxRetries: input.maxRetries ?? 5,
      timeoutMs: input.timeoutMs ?? 10_000,
      signingSecretPresent: input.signingSecret.length > 0,
      createdBy,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.subs.set(id, stored);
    return toPublicOutboundSubscription(stored);
  }

  async list(domainId: string): Promise<readonly WebhookOutboundSubscription[]> {
    return Array.from(this.subs.values())
      .filter((s) => s.domainId === domainId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(toPublicOutboundSubscription);
  }

  async listEnabledInternal(domainId: string): Promise<readonly StoredWebhookOutboundSubscription[]> {
    return Array.from(this.subs.values()).filter((s) => s.domainId === domainId && s.enabled);
  }

  async delete(domainId: string, id: string): Promise<boolean> {
    const existing = this.subs.get(id.trim());
    if (!existing || existing.domainId !== domainId) {
      return false;
    }
    return this.subs.delete(existing.id);
  }
}

interface PgWebhookOutboundRow {
  readonly id: string;
  readonly domain_id: string;
  readonly name: string;
  readonly target_url: string;
  readonly event_patterns: string[];
  readonly signing_secret_ciphertext: string;
  readonly headers_json: Record<string, string>;
  readonly enabled: boolean;
  readonly max_retries: number;
  readonly timeout_ms: number;
  readonly created_by: string | null;
  readonly created_at: Date | string;
  readonly updated_at: Date | string;
}

function mapPgOutboundRow(row: PgWebhookOutboundRow): StoredWebhookOutboundSubscription {
  return {
    id: row.id,
    domainId: row.domain_id,
    name: row.name,
    targetUrl: row.target_url,
    eventPatterns: row.event_patterns ?? ['*'],
    signingSecret: row.signing_secret_ciphertext,
    headers: row.headers_json ?? {},
    enabled: row.enabled,
    maxRetries: Number(row.max_retries),
    timeoutMs: Number(row.timeout_ms),
    signingSecretPresent: Boolean(row.signing_secret_ciphertext),
    createdBy: row.created_by,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

export class PostgresWebhookOutboundSubscriptionStore implements WebhookOutboundSubscriptionStore {
  private readonly executor: PgSqlExecutor;

  constructor(executor: PgSqlExecutor) {
    this.executor = executor;
  }

  async create(
    domainId: string,
    input: CreateWebhookOutboundSubscriptionRequest,
    createdBy: string | null,
  ): Promise<WebhookOutboundSubscription> {
    const id = `whsub_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const res = await this.executor.query<PgWebhookOutboundRow>(
      `INSERT INTO control.webhook_outbound_subscriptions (
        id, domain_id, name, target_url, event_patterns, signing_secret_ciphertext,
        headers_json, enabled, max_retries, timeout_ms, created_by, created_at, updated_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, now(), now())
      RETURNING *;`,
      [
        id,
        domainId.trim(),
        input.name.trim(),
        input.targetUrl.trim(),
        input.eventPatterns.map((p) => p.trim()).filter(Boolean),
        input.signingSecret,
        JSON.stringify(input.headers ?? {}),
        input.enabled !== false,
        input.maxRetries ?? 5,
        input.timeoutMs ?? 10_000,
        createdBy,
      ],
    );
    return toPublicOutboundSubscription(mapPgOutboundRow(res.rows[0]!));
  }

  async list(domainId: string): Promise<readonly WebhookOutboundSubscription[]> {
    const res = await this.executor.query<PgWebhookOutboundRow>(
      `SELECT * FROM control.webhook_outbound_subscriptions
       WHERE domain_id = $1
       ORDER BY created_at DESC;`,
      [domainId],
    );
    return res.rows.map((r) => toPublicOutboundSubscription(mapPgOutboundRow(r)));
  }

  async listEnabledInternal(domainId: string): Promise<readonly StoredWebhookOutboundSubscription[]> {
    const res = await this.executor.query<PgWebhookOutboundRow>(
      `SELECT * FROM control.webhook_outbound_subscriptions
       WHERE domain_id = $1 AND enabled = TRUE;`,
      [domainId],
    );
    return res.rows.map(mapPgOutboundRow);
  }

  async delete(domainId: string, id: string): Promise<boolean> {
    const res = await this.executor.query<{ readonly id: string }>(
      'DELETE FROM control.webhook_outbound_subscriptions WHERE domain_id = $1 AND id = $2 RETURNING id;',
      [domainId, id.trim()],
    );
    return res.rows.length > 0;
  }
}

export interface WebhookEgressDeliveryAttempt {
  readonly deliveryId: string;
  readonly subscriptionId: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly targetUrl: string;
  readonly status: 'delivered' | 'dead_letter' | 'blocked_ssrf';
  readonly attempts: number;
  readonly statusCode: number | null;
  readonly error: string | null;
  readonly completedAt: string;
}

export interface WebhookEgressDispatcherOptions {
  readonly subscriptionStore: WebhookOutboundSubscriptionStore;
  readonly fetchImpl?: typeof fetch;
  readonly resolveHostname?: ResolveHostnameFn;
  readonly allowPrivateNetworkUrls?: boolean;
  readonly baseRetryDelayMs?: number;
  readonly nowMs?: () => number;
}

export class WebhookEgressDispatcher {
  private readonly subscriptionStore: WebhookOutboundSubscriptionStore;
  private readonly fetchImpl: typeof fetch;
  private readonly resolveHostname?: ResolveHostnameFn;
  private readonly allowPrivateNetworkUrls: boolean;
  private readonly baseRetryDelayMs: number;
  private readonly nowMs: () => number;
  private readonly deliveries: WebhookEgressDeliveryAttempt[] = [];
  private readonly deadLetters: WebhookEgressDeliveryAttempt[] = [];

  constructor(options: WebhookEgressDispatcherOptions) {
    this.subscriptionStore = options.subscriptionStore;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.resolveHostname = options.resolveHostname;
    this.allowPrivateNetworkUrls = options.allowPrivateNetworkUrls === true;
    this.baseRetryDelayMs = Math.max(0, Math.floor(options.baseRetryDelayMs ?? 100));
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  listDeliveries(): readonly WebhookEgressDeliveryAttempt[] {
    return [...this.deliveries];
  }

  listDeadLetters(): readonly WebhookEgressDeliveryAttempt[] {
    return [...this.deadLetters];
  }

  validateTargetUrl(rawUrl: string): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
    const check = validateDeliveryUrl(rawUrl, {
      allowPrivateNetworkUrls: this.allowPrivateNetworkUrls,
    });
    if (!check.ok) {
      return { ok: false, reason: check.reason };
    }
    return { ok: true };
  }

  async dispatchEvent(event: PlatformEvent): Promise<readonly WebhookEgressDeliveryAttempt[]> {
    const subs = await this.subscriptionStore.listEnabledInternal(event.domainId);
    const matched = subs.filter((sub) => matchesAnyEventPattern(event.eventType, sub.eventPatterns));
    const results: WebhookEgressDeliveryAttempt[] = [];

    for (const sub of matched) {
      const attempt = await this.deliverToSubscription(sub, event);
      results.push(attempt);
    }

    return results;
  }

  private async deliverToSubscription(
    sub: StoredWebhookOutboundSubscription,
    event: PlatformEvent,
  ): Promise<WebhookEgressDeliveryAttempt> {
    const deliveryId = `whdlv_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

    // 1. SSRF URL & DNS validation
    const urlCheck = validateDeliveryUrl(sub.targetUrl, {
      allowPrivateNetworkUrls: this.allowPrivateNetworkUrls,
    });
    if (!urlCheck.ok) {
      const blocked: WebhookEgressDeliveryAttempt = {
        deliveryId,
        subscriptionId: sub.id,
        eventId: event.eventId,
        eventType: event.eventType,
        targetUrl: sub.targetUrl,
        status: 'blocked_ssrf',
        attempts: 0,
        statusCode: null,
        error: urlCheck.reason,
        completedAt: new Date(this.nowMs()).toISOString(),
      };
      this.deliveries.push(blocked);
      this.deadLetters.push(blocked);
      return blocked;
    }

    const hostCheck = await assertResolvedHostSafe(urlCheck.url.hostname, {
      allowPrivateNetworkUrls: this.allowPrivateNetworkUrls,
      ...(this.resolveHostname ? { resolveHostname: this.resolveHostname } : {}),
    });
    if (!hostCheck.ok) {
      const blocked: WebhookEgressDeliveryAttempt = {
        deliveryId,
        subscriptionId: sub.id,
        eventId: event.eventId,
        eventType: event.eventType,
        targetUrl: sub.targetUrl,
        status: 'blocked_ssrf',
        attempts: 0,
        statusCode: null,
        error: hostCheck.reason,
        completedAt: new Date(this.nowMs()).toISOString(),
      };
      this.deliveries.push(blocked);
      this.deadLetters.push(blocked);
      return blocked;
    }

    // 2. Sign body with HMAC-SHA256 & deliver with bounded retries
    const body = JSON.stringify({
      deliveryId,
      eventId: event.eventId,
      eventType: event.eventType,
      domainId: event.domainId,
      source: event.source,
      occurredAt: event.occurredAt,
      payload: event.payload,
    });

    const sanitizedCustom = sanitizeDeliveryHeaders(sub.headers);
    const maxAttempts = Math.max(1, sub.maxRetries + 1);
    let lastStatusCode: number | null = null;
    let lastError: string | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const timestampSec = String(Math.floor(this.nowMs() / 1000));
      const sigHex = computePlatformWebhookHmac(sub.signingSecret, body, timestampSec);
      const controller = new AbortController();
      const timeoutHandle = setTimeout(() => controller.abort(), sub.timeoutMs);
      timeoutHandle.unref?.();

      try {
        const response = await this.fetchImpl(sub.targetUrl, {
          method: 'POST',
          headers: {
            ...(sanitizedCustom.ok ? sanitizedCustom.headers : {}),
            'Content-Type': 'application/json; charset=utf-8',
            'X-Platform-Delivery-Id': deliveryId,
            'X-Platform-Event-Id': event.eventId,
            'X-Platform-Event-Type': event.eventType,
            'X-Platform-Timestamp': timestampSec,
            'X-Platform-Signature': `sha256=${sigHex}`,
          },
          body,
          redirect: 'manual',
          signal: controller.signal,
        });
        lastStatusCode = response.status;
        if (response.status >= 200 && response.status < 300) {
          const okRecord: WebhookEgressDeliveryAttempt = {
            deliveryId,
            subscriptionId: sub.id,
            eventId: event.eventId,
            eventType: event.eventType,
            targetUrl: sub.targetUrl,
            status: 'delivered',
            attempts: attempt,
            statusCode: response.status,
            error: null,
            completedAt: new Date(this.nowMs()).toISOString(),
          };
          this.deliveries.push(okRecord);
          return okRecord;
        }
        lastError = `HTTP ${response.status}`;
        // 4xx (except 429) is permanent failure — do not retry
        if (response.status >= 400 && response.status < 500 && response.status !== 429) {
          break;
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      } finally {
        clearTimeout(timeoutHandle);
      }

      if (attempt < maxAttempts && this.baseRetryDelayMs > 0) {
        const delayMs = Math.min(5_000, this.baseRetryDelayMs * 2 ** (attempt - 1));
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }

    const dlqRecord: WebhookEgressDeliveryAttempt = {
      deliveryId,
      subscriptionId: sub.id,
      eventId: event.eventId,
      eventType: event.eventType,
      targetUrl: sub.targetUrl,
      status: 'dead_letter',
      attempts: maxAttempts,
      statusCode: lastStatusCode,
      error: lastError ?? 'Webhook delivery failed',
      completedAt: new Date(this.nowMs()).toISOString(),
    };
    this.deliveries.push(dlqRecord);
    this.deadLetters.push(dlqRecord);
    return dlqRecord;
  }

  registerOnBus(
    bus: PlatformEventBus,
    consumerId: string = 'platform.webhook-egress',
  ): () => void {
    return bus.subscribe(consumerId, '*', async (event) => {
      await this.dispatchEvent(event);
    });
  }
}
