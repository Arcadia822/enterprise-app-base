import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import type {
  AuthUserIdentity,
  CerbosPrincipal,
  DomainPermissionsCatalog,
  EffectivePermissionsResponse,
  NotificationChannel,
  NotificationMessage,
  NotificationProvider,
  NotificationProviderId,
  NotificationSendResult,
  PermissionsPolicyConfig,
  ReportDeliveryAdapter,
  ReportDeliveryContext,
  ReportDeliveryPayload,
  ReportDeliveryResult,
  ReportDeliveryTarget,
  ReportDeliveryValidationResult,
  ReportRoutineRecord,
  ReportRoutineRunResponse,
  ReportRunRecord,
  ReportRunTrigger,
  ReportTickSummary,
  SecurityEpochState,
} from '@local-bi/contracts';
import type { Logger } from '@local-bi/logs';
import type { AuthRuntimeConfig } from '../../auth/config.ts';
import { isGuestSession } from '../../auth/guest-session.ts';
import {
  hasAssignedPlatformAdminRole,
  resolveEffectivePermissions,
} from '../../auth/permissions-resolver.ts';
import {
  computeUserPermHash,
  type PlatformSession,
} from '../../auth/session-store.ts';
import type { CerbosService, TwoLayerAuthorizer } from '../../cerbos/index.ts';
import { redactConfigDiagnosticText } from '../../config/enterprise-app-config.ts';
import type { ControlPlaneStore } from '../../control-plane/index.ts';
import {
  createStarterAuthorizedDataReader,
  STARTER_MAX_SCAN_ROWS,
} from '../../mcp/starter-tools.ts';
import {
  defaultNotificationProviderRegistry,
  type NotificationProviderRegistry,
  type NotificationProviderResolveConfig,
} from '../../providers/notification-provider-registry.ts';
import {
  assertResolvedHostSafe,
  computeNextRunAtIso,
  createDefaultReportDeliveryRegistry,
  createReportRoutineScheduler,
  executeReportRoutine,
  extractDeliveryUrlSecrets,
  resolveReportCronSecrets,
  runReportScheduleTick,
  sanitizeDeliveryUrl,
  validateDeliveryUrl,
  type ReportDeliveryRegistry,
  type ReportRoutineScheduler,
  type ResolveHostnameFn,
} from '../../reports/index.ts';
import { sendError } from '../http-helpers.ts';
import { resolveManifestSliceArtifact } from '../sanitizers.ts';
import type {
  ApiDomainExtensionWithBackendSpi,
  PlatformReportsOptions,
  ServerSlicePruner,
} from '../types.ts';
import type { OrgDirectoryRuntime, StorageRuntime } from './types.ts';

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_GLOBAL_RE = /[\u0000-\u001f\u007f]+/g;
const STRICT_EMAIL_RE =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
const MAX_EMAIL_LENGTH = 254;
const MAX_EMAIL_RECIPIENTS = 50;
const MAX_SUBJECT_LENGTH = 200;
const MIN_TIMEOUT_MS = 50;
const MAX_TIMEOUT_MS = 120_000;
const FEISHU_HOOK_PATH_RE = /^\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9_-]+$/;

function sanitizeNotificationSubject(raw: string, fallback = 'Scheduled Report'): string {
  const cleaned = raw.replace(CONTROL_CHAR_GLOBAL_RE, ' ').replace(/\s+/g, ' ').trim();
  const effective = cleaned.length > 0 ? cleaned : fallback;
  return effective.slice(0, MAX_SUBJECT_LENGTH);
}

function clampTimeoutMs(raw: number): number {
  if (!Number.isFinite(raw)) {
    return 10_000;
  }
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(raw)));
}

function readEnvTrimmed(
  env: Readonly<Record<string, string | undefined>> | undefined,
  key: string,
): string | undefined {
  const raw = env?.[key];
  if (typeof raw !== 'string') {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function redactWithSecrets(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  return redactConfigDiagnosticText(out);
}

function isTrustedFeishuWebhookUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  const isTrustedHost = host === 'open.feishu.cn' || host === 'open.larksuite.com';
  return (
    isTrustedHost &&
    url.protocol === 'https:' &&
    url.port === '' &&
    url.username === '' &&
    url.password === '' &&
    url.search === '' &&
    url.hash === '' &&
    FEISHU_HOOK_PATH_RE.test(url.pathname)
  );
}

function collectConfiguredNotificationSecrets(
  config: NotificationProviderResolveConfig,
  env?: Readonly<Record<string, string | undefined>>,
): readonly string[] {
  const secrets: string[] = [];
  const pushSecret = (value: string | undefined): void => {
    const trimmed = value?.trim();
    if (trimmed && trimmed.length >= 4) {
      secrets.push(trimmed);
    }
  };
  const pushUrlSecrets = (rawUrl: string | undefined): void => {
    if (!rawUrl?.trim()) return;
    for (const s of extractDeliveryUrlSecrets(rawUrl)) {
      pushSecret(s);
    }
  };

  pushSecret(config.resend?.apiKey);
  pushSecret(config.smtp?.auth?.pass);
  pushSecret(config.webhook?.secret);
  pushUrlSecrets(config.webhook?.url);
  if (config.webhook?.headers) {
    for (const s of extractDeliveryUrlSecrets(undefined, undefined, config.webhook.headers)) {
      pushSecret(s);
    }
  }
  pushSecret(config.feishu?.secret);
  pushUrlSecrets(config.feishu?.webhookUrl);

  if (env) {
    for (const key of [
      'RESEND_API_KEY',
      'SMTP_PASS',
      'SMTP_PASSWORD',
      'NOTIFICATION_WEBHOOK_SECRET',
      'REPORT_WEBHOOK_SECRET',
      'NOTIFICATION_FEISHU_WEBHOOK_SECRET',
      'REPORT_FEISHU_WEBHOOK_SECRET',
      'FEISHU_REPORT_WEBHOOK_SECRET',
    ]) {
      pushSecret(env[key]);
    }
    for (const urlKey of [
      'SMTP_URL',
      'NOTIFICATION_WEBHOOK_URL',
      'REPORT_WEBHOOK_URL',
      'NOTIFICATION_FEISHU_WEBHOOK_URL',
      'REPORT_FEISHU_WEBHOOK_URL',
      'FEISHU_REPORT_WEBHOOK_URL',
    ]) {
      pushUrlSecrets(env[urlKey]);
    }
  }

  return Array.from(new Set(secrets));
}

function parseEmailRecipientList(raw: string): readonly string[] {
  return raw
    .split(/[;,]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/**
 * Runtime notification service interface structurally compatible with
 * `@local-bi/notifications`'s `NotificationService` as well as providers resolved
 * via `NotificationProviderRegistry`.
 */
export interface RuntimeNotificationService {
  readonly provider: NotificationProvider;
  readonly providerId: NotificationProviderId;
  send(message: NotificationMessage, signal?: AbortSignal): Promise<NotificationSendResult>;
  verifyConnection(): Promise<{ readonly ok: boolean; readonly detail?: string }>;
}

export interface CreateRuntimeNotificationServiceOptions {
  readonly provider: NotificationProvider;
  readonly logger?: Logger;
  readonly nowMs?: () => number;
  readonly extraSecretsToRedact?: readonly string[];
}

export function createRuntimeNotificationService(
  options: CreateRuntimeNotificationServiceOptions,
): RuntimeNotificationService {
  const { provider, logger } = options;
  const nowMs = options.nowMs ?? (() => Date.now());
  const extraSecrets = options.extraSecretsToRedact ?? [];

  return {
    provider,
    get providerId(): NotificationProviderId {
      return provider.id;
    },
    async send(message: NotificationMessage, signal?: AbortSignal): Promise<NotificationSendResult> {
      const sanitizedMessage: NotificationMessage = {
        ...message,
        subject: sanitizeNotificationSubject(message.subject, 'Notification'),
      };
      const messageSecrets = [
        ...extraSecrets,
        ...sanitizedMessage.to.flatMap((dest) =>
          /^https?:\/\//i.test(dest.trim()) ? extractDeliveryUrlSecrets(dest) : [],
        ),
      ];
      try {
        const result = await provider.send(sanitizedMessage, signal);
        if (!result.ok) {
          const sanitizedError = result.errorMessage
            ? redactWithSecrets(result.errorMessage, messageSecrets)
            : undefined;
          logger?.warn('notification_send_failed', {
            providerId: result.providerId,
            channel: provider.channel,
            errorCode: result.errorCode ?? null,
            error: sanitizedError ?? null,
          });
          return {
            ...result,
            ...(sanitizedError !== undefined ? { errorMessage: sanitizedError } : {}),
          };
        }
        return result;
      } catch (err) {
        const rawErr = err instanceof Error ? err.message : String(err);
        const redacted = redactWithSecrets(rawErr, messageSecrets);
        logger?.error('notification_send_exception', {
          providerId: provider.id,
          channel: provider.channel,
          error: redacted,
        });
        return {
          ok: false,
          providerId: provider.id,
          errorCode: 'PROVIDER_EXCEPTION',
          errorMessage: redacted,
          sentAt: new Date(nowMs()).toISOString(),
        };
      }
    },
    async verifyConnection(): Promise<{ readonly ok: boolean; readonly detail?: string }> {
      if (!provider.verifyConnection) {
        return {
          ok: true,
          detail: `Provider "${provider.id}" does not implement verifyConnection`,
        };
      }
      try {
        const status = await provider.verifyConnection();
        return {
          ok: status.ok,
          ...(status.detail !== undefined
            ? { detail: redactWithSecrets(status.detail, extraSecrets) }
            : {}),
        };
      } catch (err) {
        const rawErr = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          detail: redactWithSecrets(rawErr, extraSecrets),
        };
      }
    },
  };
}

export interface HardenedNotificationReportDeliveryAdapterOptions {
  readonly id?: string;
  readonly displayName?: string;
  readonly channel?: NotificationChannel;
  readonly defaultRecipients?: readonly string[];
  readonly defaultUrl?: string;
  readonly allowPrivateNetworkUrls?: boolean;
  readonly requireHttps?: boolean;
  readonly allowCustomWebhookHosts?: boolean;
  /**
   * When true, indicates the wrapped provider holds a global signing/auth secret.
   * Caller-supplied `target.url` overrides that differ from `defaultUrl` are rejected
   * fail-closed so the bridge cannot be abused as a signing/auth oracle.
   */
  readonly hasProviderDefaultSecret?: boolean;
  readonly resolveHostname?: ResolveHostnameFn;
  readonly extraSecretsToRedact?: readonly string[];
  readonly nowMs?: () => number;
}

/**
 * Bridges any `NotificationProvider` (from `@local-bi/notifications` or `NotificationProviderRegistry`)
 * to a `ReportDeliveryAdapter` while enforcing fail-closed SSRF checks, header sanitization,
 * email address validation, PII-free `endpointSanitized`, and secret redaction on all errors.
 */
export function createHardenedNotificationReportDeliveryAdapter(
  provider: NotificationProvider,
  options: HardenedNotificationReportDeliveryAdapterOptions = {},
): ReportDeliveryAdapter {
  const channel: NotificationChannel = options.channel ?? provider.channel;
  const adapterId =
    options.id?.trim().toLowerCase() || (channel === 'email' ? 'email' : provider.id || channel);
  const displayName =
    options.displayName ??
    (channel === 'email' ? 'Email Notification' : `Notification (${provider.id})`);

  const resolveEmailRecipients = (
    target: ReportDeliveryTarget,
    env?: Readonly<Record<string, string | undefined>>,
  ): { readonly ok: true; readonly recipients: readonly string[] } | { readonly ok: false; readonly reason: string } => {
    const raw =
      target.recipient !== undefined
        ? target.recipient
        : options.defaultRecipients && options.defaultRecipients.length > 0
          ? options.defaultRecipients.join(',')
          : (readEnvTrimmed(env, 'REPORT_EMAIL_TO') ??
            readEnvTrimmed(env, 'NOTIFICATION_DEFAULT_TO') ??
            '');
    if (CONTROL_CHAR_RE.test(raw)) {
      return {
        ok: false,
        reason: `Email delivery channel "${adapterId}" recipient contains invalid control characters`,
      };
    }
    const recipients = parseEmailRecipientList(raw);
    if (recipients.length === 0) {
      return {
        ok: false,
        reason: `Email delivery channel "${adapterId}" requires at least one recipient`,
      };
    }
    if (recipients.length > MAX_EMAIL_RECIPIENTS) {
      return {
        ok: false,
        reason: `Email delivery channel "${adapterId}" supports at most ${MAX_EMAIL_RECIPIENTS} recipients`,
      };
    }
    for (const addr of recipients) {
      if (addr.length > MAX_EMAIL_LENGTH || !STRICT_EMAIL_RE.test(addr)) {
        return {
          ok: false,
          reason: `Invalid email recipient for delivery channel "${adapterId}"`,
        };
      }
    }
    return { ok: true, recipients };
  };

  const resolveUrlTarget = (
    target: ReportDeliveryTarget,
    env?: Readonly<Record<string, string | undefined>>,
  ): { readonly url?: string; readonly invalidRecipientError?: string } => {
    if (target.url?.trim()) {
      return { url: target.url.trim() };
    }
    if (target.recipient?.trim()) {
      return {
        invalidRecipientError:
          'Webhook/Feishu notification target requires a valid http(s) URL (non-URL recipient is not permitted)',
      };
    }
    if (options.defaultUrl?.trim()) {
      return { url: options.defaultUrl.trim() };
    }
    const envUrl =
      channel === 'feishu'
        ? (readEnvTrimmed(env, 'NOTIFICATION_FEISHU_WEBHOOK_URL') ??
          readEnvTrimmed(env, 'REPORT_FEISHU_WEBHOOK_URL') ??
          readEnvTrimmed(env, 'FEISHU_REPORT_WEBHOOK_URL'))
        : (readEnvTrimmed(env, 'NOTIFICATION_WEBHOOK_URL') ??
          readEnvTrimmed(env, 'REPORT_WEBHOOK_URL'));
    if (envUrl) {
      return { url: envUrl };
    }
    return {};
  };

  const validateTarget = (
    target: ReportDeliveryTarget,
    ctx?: Pick<ReportDeliveryContext, 'env' | 'allowPrivateNetworkUrls'>,
  ): ReportDeliveryValidationResult => {
    const allowPrivate = ctx?.allowPrivateNetworkUrls ?? options.allowPrivateNetworkUrls ?? false;

    if (target.headers && Object.keys(target.headers).length > 0) {
      return {
        valid: false,
        reason:
          'Per-target custom headers are not supported by generic NotificationProvider bridge; configure provider defaults or use a dedicated ReportDeliveryAdapter',
      };
    }

    if (channel === 'email') {
      if (target.url?.trim()) {
        return {
          valid: false,
          reason: 'Email report delivery target does not accept a URL; provide recipient email(s)',
        };
      }
      const emailCheck = resolveEmailRecipients(target, ctx?.env);
      if (!emailCheck.ok) {
        return { valid: false, reason: emailCheck.reason };
      }
      return { valid: true };
    }

    if (channel === 'webhook' || channel === 'feishu') {
      if (target.secret?.trim()) {
        return {
          valid: false,
          reason:
            'Per-target secret signing is not supported by generic NotificationProvider bridge; configure provider defaultSecret or use a dedicated webhook/Feishu ReportDeliveryAdapter',
        };
      }
      const resolved = resolveUrlTarget(target, ctx?.env);
      if (resolved.invalidRecipientError) {
        return { valid: false, reason: resolved.invalidRecipientError };
      }
      if (!resolved.url) {
        return {
          valid: false,
          reason: `Notification channel "${adapterId}" requires a target URL`,
        };
      }
      if (
        options.hasProviderDefaultSecret === true &&
        target.url?.trim() &&
        (!options.defaultUrl || target.url.trim() !== options.defaultUrl.trim())
      ) {
        return {
          valid: false,
          reason:
            'Caller-supplied target URL override is not permitted when bridged provider carries a global signing secret',
        };
      }
      const requireHttps = options.requireHttps ?? !allowPrivate;
      const urlCheck = validateDeliveryUrl(resolved.url, {
        allowPrivateNetworkUrls: allowPrivate,
        requireHttps,
      });
      if (!urlCheck.ok) {
        return { valid: false, reason: urlCheck.reason };
      }
      if (
        channel === 'feishu' &&
        !allowPrivate &&
        options.allowCustomWebhookHosts !== true &&
        !isTrustedFeishuWebhookUrl(urlCheck.url)
      ) {
        return {
          valid: false,
          reason:
            'Feishu webhook URL must target https://open.feishu.cn/open-apis/bot/v2/hook/<token> or https://open.larksuite.com/open-apis/bot/v2/hook/<token>',
        };
      }
      return { valid: true };
    }

    if (target.recipient && CONTROL_CHAR_RE.test(target.recipient)) {
      return {
        valid: false,
        reason: 'Delivery recipient contains invalid control characters',
      };
    }
    return { valid: true };
  };

  return {
    id: adapterId,
    displayName,
    validateTarget,
    async deliver(
      payload: ReportDeliveryPayload,
      target: ReportDeliveryTarget,
      ctx: ReportDeliveryContext,
    ): Promise<ReportDeliveryResult> {
      const nowFn = ctx.nowMs ?? options.nowMs ?? (() => Date.now());
      const deliveredAt = new Date(nowFn()).toISOString();
      const allowPrivate = ctx.allowPrivateNetworkUrls ?? options.allowPrivateNetworkUrls ?? false;
      const preResolvedUrl =
        channel === 'webhook' || channel === 'feishu' ? resolveUrlTarget(target, ctx.env) : {};
      const secretsToRedact = Array.from(
        new Set([
          ...(options.extraSecretsToRedact ?? []),
          ...extractDeliveryUrlSecrets(target.url, target.secret, target.headers),
          ...(preResolvedUrl.url ? extractDeliveryUrlSecrets(preResolvedUrl.url) : []),
          ...(options.defaultUrl ? extractDeliveryUrlSecrets(options.defaultUrl) : []),
        ]),
      );

      const validation = validateTarget(target, {
        ...(ctx.env !== undefined ? { env: ctx.env } : {}),
        ...(ctx.allowPrivateNetworkUrls !== undefined
          ? { allowPrivateNetworkUrls: ctx.allowPrivateNetworkUrls }
          : {}),
      });
      if (!validation.valid) {
        return {
          channel: adapterId,
          status: 'failed',
          deliveredAt,
          endpointSanitized: preResolvedUrl.url
            ? sanitizeDeliveryUrl(preResolvedUrl.url)
            : target.url
              ? sanitizeDeliveryUrl(target.url)
              : null,
          error: redactWithSecrets(
            validation.reason ?? `Invalid delivery target for channel "${adapterId}"`,
            secretsToRedact,
          ),
        };
      }

      let to: readonly string[];
      let endpointSanitized: string | null = null;
      if (channel === 'email') {
        const emailCheck = resolveEmailRecipients(target, ctx.env);
        if (!emailCheck.ok) {
          return {
            channel: adapterId,
            status: 'failed',
            deliveredAt,
            endpointSanitized: null,
            error: redactWithSecrets(emailCheck.reason, secretsToRedact),
          };
        }
        to = emailCheck.recipients;
        // Never expose raw recipient PII in endpointSanitized.
        endpointSanitized = `email:${to.length} recipient${to.length === 1 ? '' : 's'}`;
      } else if (channel === 'webhook' || channel === 'feishu') {
        const effectiveUrl = preResolvedUrl.url;
        if (!effectiveUrl) {
          return {
            channel: adapterId,
            status: 'failed',
            deliveredAt,
            endpointSanitized: null,
            error: `Notification channel "${adapterId}" requires a target URL`,
          };
        }
        const parsedTargetUrl = new URL(effectiveUrl);
        endpointSanitized = sanitizeDeliveryUrl(effectiveUrl);
        // Pre-connect DNS SSRF guard: reject hosts resolving to private, loopback, or metadata IPs
        // even when bridging custom NotificationProvider implementations.
        const dnsCheck = await assertResolvedHostSafe(parsedTargetUrl.hostname, {
          allowPrivateNetworkUrls: allowPrivate,
          ...(options.resolveHostname ? { resolveHostname: options.resolveHostname } : {}),
        });
        if (!dnsCheck.ok) {
          return {
            channel: adapterId,
            status: 'failed',
            deliveredAt,
            endpointSanitized,
            error: redactWithSecrets(dnsCheck.reason, secretsToRedact),
          };
        }
        // Pass the exact validated URL so validation, DNS check, endpointSanitized, and delivery match 1:1.
        to = [effectiveUrl];
      } else {
        to = target.recipient?.trim() ? [target.recipient.trim()] : [adapterId];
        endpointSanitized = adapterId;
      }

      if (ctx.dryRun === true) {
        return {
          channel: adapterId,
          status: 'skipped',
          deliveredAt,
          messageId: null,
          endpointSanitized,
          error: null,
          details: {
            dryRun: true,
            providerId: provider.id,
            recipientCount: to.length,
          },
        };
      }

      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (ctx.timeoutMs !== undefined) {
        const effectiveTimeoutMs = clampTimeoutMs(ctx.timeoutMs);
        timer = setTimeout(() => {
          const timeoutErr = new Error(`Report delivery timed out after ${effectiveTimeoutMs}ms`);
          timeoutErr.name = 'TimeoutError';
          controller.abort(timeoutErr);
        }, effectiveTimeoutMs);
        timer.unref?.();
      }

      try {
        const subject = sanitizeNotificationSubject(
          payload.analysis?.title?.trim() || payload.routine.name,
          'Scheduled Report',
        );
        const text = payload.analysis?.markdown || payload.summary;
        const result = await provider.send(
          {
            idempotencyKey: ctx.idempotencyKey || payload.runId,
            to,
            subject,
            text,
            metadata: {
              domainId: ctx.domainId || payload.routine.domainId,
              routineId: payload.routine.id,
              runId: payload.runId,
              dataVersion: payload.dataVersion,
              status: payload.status,
              trigger: payload.trigger,
            },
          },
          controller.signal,
        );
        if (!result.ok) {
          return {
            channel: adapterId,
            status: 'failed',
            deliveredAt: new Date(nowFn()).toISOString(),
            messageId: result.messageId ?? null,
            endpointSanitized,
            error: redactWithSecrets(
              result.errorMessage ?? `Notification provider "${provider.id}" failed`,
              secretsToRedact,
            ),
            details: {
              providerId: result.providerId,
              ...(result.errorCode ? { errorCode: result.errorCode } : {}),
            },
          };
        }
        return {
          channel: adapterId,
          status: 'delivered',
          deliveredAt: new Date(nowFn()).toISOString(),
          messageId: result.messageId ?? null,
          endpointSanitized,
          error: null,
          details: {
            providerId: result.providerId,
            recipientCount: to.length,
          },
        };
      } catch (err) {
        const rawErr = err instanceof Error ? err.message : String(err);
        return {
          channel: adapterId,
          status: 'failed',
          deliveredAt: new Date(nowFn()).toISOString(),
          messageId: null,
          endpointSanitized,
          error: redactWithSecrets(rawErr, secretsToRedact),
        };
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
    },
  };
}

/**
 * Injected L3 permissions dependency port for L5 notifications & reports runtime.
 * Keeps `server/runtime/notifications.ts` 100% decoupled from `server/runtime/permissions/**`.
 */
export interface NotificationsPermissionsPort {
  readonly hasCustomDefaultPermissionsHook: boolean;
  readonly cerbosService: CerbosService;
  readonly permissionsAuthorizer: TwoLayerAuthorizer;
  getPermissionsCatalog(): DomainPermissionsCatalog;
  loadEffectivePermissionsConfig(): Promise<{
    readonly saved: PermissionsPolicyConfig | null;
    readonly config: PermissionsPolicyConfig;
  }>;
  loadLoginEnforcementConfig(): Promise<PermissionsPolicyConfig | null>;
  checkUserIsConfiguredAdmin(identity: AuthUserIdentity): boolean;
  checkLoginAllowedForUser(
    identity: AuthUserIdentity,
    config: PermissionsPolicyConfig | null,
  ): boolean;
  resolveIdentityWithRbacAdmin(identity: AuthUserIdentity): Promise<{
    readonly identity: AuthUserIdentity;
    readonly isAdmin: boolean;
    readonly isAssignedAdmin: boolean;
  }>;
  buildEffectivePrincipal(
    session: PlatformSession,
    options?: {
      readonly activeDrilldownDataSourceKey?: string;
      readonly preloadedPermissionsConfig?: PermissionsPolicyConfig;
      readonly policyRevision?: number;
    },
  ): Promise<
    | { readonly allowed: true; readonly principal: CerbosPrincipal }
    | { readonly allowed: false }
  >;
}

export type NotificationsOrgDirectoryPort = Pick<
  OrgDirectoryRuntime,
  'orgStore' | 'orgBridge' | 'orgSyncService'
>;

export type NotificationsStoragePort = Pick<
  StorageRuntime,
  'pointerAdapter' | 'readLakeArtifactBytesIfExists' | 'parseReportSliceJsonRows'
>;

export interface NotificationsProviderWiringOptions {
  /** Inject an existing NotificationService (e.g. from `@local-bi/notifications`). */
  readonly notificationService?: RuntimeNotificationService;
  /** Inject a concrete NotificationProvider (from `@local-bi/notifications` or custom). */
  readonly notificationProvider?: NotificationProvider;
  /** Optional provider registry (defaults to `defaultNotificationProviderRegistry`). */
  readonly notificationProviderRegistry?: NotificationProviderRegistry;
  /** Explicit provider ID override (`'noop' | 'console' | 'smtp' | 'resend' | 'webhook' | 'feishu' | custom`). */
  readonly notificationProviderId?: NotificationProviderId;
  /** Config passed to `notificationProviderRegistry.resolve(...)`. */
  readonly notificationProviderConfig?: NotificationProviderResolveConfig;
  /** Env map used when resolving provider ID / credentials from env. */
  readonly notificationEnv?: Readonly<Record<string, string | undefined>>;
  /**
   * Bridge the resolved NotificationProvider into `reportDeliveryRegistry` as a `ReportDeliveryAdapter`.
   * Defaults to `true` when the resolved provider's channel is `'email'`, and `false` otherwise
   * (so dedicated SSRF-hardened `webhook`/`feishu` report adapters are preserved by default).
   */
  readonly bridgeNotificationToReportDelivery?: boolean;
  readonly bridgeAdapterOptions?: HardenedNotificationReportDeliveryAdapterOptions;
}

export interface CreateNotificationsRuntimeContext {
  readonly domainExtension: ApiDomainExtensionWithBackendSpi;
  readonly authConfig: AuthRuntimeConfig;
  readonly reportsOptions?: PlatformReportsOptions;
  readonly notificationsOptions?: NotificationsProviderWiringOptions;
  readonly aiEnabled: boolean;
  /** Optional feature flag toggle; when `false`, disables report scheduler startup. Default: `true`. */
  readonly reportsEnabled?: boolean;
  /** Optional feature flag toggle; when `false`, forces noop notification delivery and disables report-delivery bridging. Default: `true`. */
  readonly notificationsEnabled?: boolean;
  readonly slicePruner?: ServerSlicePruner;
  readonly nowMs: () => number;
  readonly hasExplicitNowMs?: boolean;
  readonly logger?: Logger;
  readonly controlPlaneStore: ControlPlaneStore;
  readonly storage: NotificationsStoragePort;
  readonly orgDirectory: NotificationsOrgDirectoryPort;
  readonly permissions: NotificationsPermissionsPort;
  readonly ensureHydrated: () => Promise<void>;
  readonly syncControlPlaneEpoch: () => Promise<SecurityEpochState>;
}

export type ExecuteReportRoutineForOwnerResult =
  | { readonly status: 'ok'; readonly response: ReportRoutineRunResponse }
  | { readonly status: 'deleted' }
  | { readonly status: 'lease_lost' }
  | { readonly status: 'skipped'; readonly reason: string };

export interface NotificationsRuntime {
  readonly notificationProviderRegistry: NotificationProviderRegistry;
  readonly notificationProvider: NotificationProvider;
  readonly notificationService: RuntimeNotificationService;
  readonly hasReportsPageDeclared: boolean;
  readonly inFlightManualReportRuns: ReadonlySet<string>;
  isReportRoutineInFlight(routineId: string): boolean;
  readonly reportDeliveryRegistry: ReportDeliveryRegistry;
  readonly reportScheduler: ReportRoutineScheduler | null;
  resolveLiveReportIdentity(
    rawIdentity: AuthUserIdentity,
  ): Promise<
    | { readonly allowed: true; readonly identity: AuthUserIdentity }
    | { readonly allowed: false }
  >;
  resolveEffectivePermissionsForReportAccess(
    liveIdentity: AuthUserIdentity,
    session: PlatformSession,
    epochState: SecurityEpochState,
  ): Promise<EffectivePermissionsResponse | null>;
  isReportsPagePermitted(
    liveIdentity: AuthUserIdentity,
    effectivePermissions: EffectivePermissionsResponse | null,
  ): boolean;
  requireReportsPageAccess(res: ServerResponse, session: PlatformSession): Promise<boolean>;
  resolveOwnerSessionForReport(
    ownerUserId: string,
    epochState: SecurityEpochState,
    explicitSession?: PlatformSession,
  ): Promise<PlatformSession | null>;
  executeReportRoutineForOwner(
    routine: ReportRoutineRecord,
    trigger: ReportRunTrigger,
    explicitSession?: PlatformSession,
    executionMeta?: {
      readonly deliveryIdempotencyKey?: string;
      readonly leaseGuard?: {
        readonly leaseKey: string;
        readonly ownerId: string;
        readonly fenceToken: number;
      };
    },
  ): Promise<ExecuteReportRoutineForOwnerResult>;
  resolveReportCronSecretsForRuntime(): readonly string[];
  runScheduledReportsTick(): Promise<ReportTickSummary>;
}

function createReadOnlySetView<T>(backing: Set<T>): ReadonlySet<T> {
  return Object.freeze({
    get size(): number {
      return backing.size;
    },
    has(value: T): boolean {
      return backing.has(value);
    },
    forEach(callbackfn: (value: T, value2: T, set: ReadonlySet<T>) => void, thisArg?: unknown): void {
      for (const item of backing) {
        callbackfn.call(thisArg, item, item, this);
      }
    },
    entries(): SetIterator<[T, T]> {
      return backing.entries();
    },
    keys(): SetIterator<T> {
      return backing.keys();
    },
    values(): SetIterator<T> {
      return backing.values();
    },
    [Symbol.iterator](): SetIterator<T> {
      return backing[Symbol.iterator]();
    },
  });
}

/**
 * L5 Notifications & Scheduled Reports runtime module: wires `NotificationProviderRegistry` +
 * `RuntimeNotificationService` (compatible with `@local-bi/notifications`), bridges providers to
 * `ReportDeliveryRegistry` with SSRF/redaction invariants intact, enforces fail-closed reports
 * access control, executes manual & scheduled report routines with single-flight guards, and
 * manages `ReportRoutineScheduler`.
 */
export function createNotificationsRuntime(
  ctx: CreateNotificationsRuntimeContext,
): NotificationsRuntime {
  const {
    domainExtension,
    authConfig,
    reportsOptions,
    notificationsOptions,
    aiEnabled,
    reportsEnabled = true,
    notificationsEnabled = true,
    slicePruner,
    nowMs,
    hasExplicitNowMs = false,
    logger,
    controlPlaneStore,
    storage,
    orgDirectory,
    permissions,
    ensureHydrated,
    syncControlPlaneEpoch,
  } = ctx;

  const domainSlices = domainExtension.slices ?? [];
  const { pointerAdapter, readLakeArtifactBytesIfExists, parseReportSliceJsonRows } = storage;
  const { orgStore, orgBridge, orgSyncService } = orgDirectory;

  const notificationProviderRegistry =
    notificationsOptions?.notificationProviderRegistry ?? defaultNotificationProviderRegistry;

  const effectiveNotificationEnv =
    notificationsOptions?.notificationEnv ?? reportsOptions?.deliveryEnv;
  const resolvedProviderConfig: NotificationProviderResolveConfig = {
    nowMs,
    ...(effectiveNotificationEnv !== undefined ? { env: effectiveNotificationEnv } : {}),
    ...notificationsOptions?.notificationProviderConfig,
  };
  const configuredSecretsToRedact = collectConfiguredNotificationSecrets(
    resolvedProviderConfig,
    effectiveNotificationEnv,
  );

  let notificationProvider: NotificationProvider;
  let notificationService: RuntimeNotificationService;

  if (!notificationsEnabled) {
    notificationProvider = notificationProviderRegistry.has('noop')
      ? notificationProviderRegistry.resolve('noop', resolvedProviderConfig)
      : defaultNotificationProviderRegistry.resolve('noop', resolvedProviderConfig);
    notificationService = createRuntimeNotificationService({
      provider: notificationProvider,
      logger,
      nowMs,
      extraSecretsToRedact: configuredSecretsToRedact,
    });
  } else if (notificationsOptions?.notificationService) {
    notificationService = notificationsOptions.notificationService;
    notificationProvider = notificationService.provider;
  } else {
    if (notificationsOptions?.notificationProvider) {
      notificationProvider = notificationsOptions.notificationProvider;
    } else if (notificationsOptions?.notificationProviderId) {
      notificationProvider = notificationProviderRegistry.resolve(
        notificationsOptions.notificationProviderId,
        resolvedProviderConfig,
      );
    } else {
      notificationProvider = notificationProviderRegistry.resolveFromEnv(
        effectiveNotificationEnv ?? {},
        resolvedProviderConfig,
      );
    }
    notificationService = createRuntimeNotificationService({
      provider: notificationProvider,
      logger,
      nowMs,
      extraSecretsToRedact: configuredSecretsToRedact,
    });
  }

  const hasReportsPageDeclared = Boolean(
    domainExtension.permissionsCatalog?.pages.some((p) => p.id === 'reports'),
  );

  async function resolveLiveReportIdentity(
    rawIdentity: AuthUserIdentity,
  ): Promise<
    | { readonly allowed: true; readonly identity: AuthUserIdentity }
    | { readonly allowed: false }
  > {
    await ensureHydrated();
    const persistedOrgUser = await controlPlaneStore.getUser(rawIdentity.userId);
    if (persistedOrgUser) {
      if (orgBridge) {
        orgBridge.syncCachedUser(persistedOrgUser);
      } else {
        orgStore.upsertUser(persistedOrgUser);
      }
      if (persistedOrgUser.status !== 'active') {
        return { allowed: false };
      }
    }
    const resolved = orgSyncService.resolveEffectiveIdentity(rawIdentity);
    if (!resolved.allowed) {
      return { allowed: false };
    }
    if (persistedOrgUser) {
      const persistedEmail =
        typeof persistedOrgUser.attributes?.email === 'string' &&
        persistedOrgUser.attributes.email.trim().length > 0
          ? persistedOrgUser.attributes.email.trim()
          : resolved.identity.email;
      return {
        allowed: true,
        identity: {
          ...resolved.identity,
          roles: [...persistedOrgUser.roles],
          departmentId: persistedOrgUser.primaryDeptId,
          ancestorDeptIds: [...persistedOrgUser.ancestorDeptIds],
          permVersion: persistedOrgUser.permVersion,
          ...(persistedEmail !== undefined ? { email: persistedEmail } : {}),
        },
      };
    }
    return { allowed: true, identity: resolved.identity };
  }

  async function resolveEffectivePermissionsForReportAccess(
    liveIdentity: AuthUserIdentity,
    session: PlatformSession,
    epochState: SecurityEpochState,
  ): Promise<EffectivePermissionsResponse | null> {
    const { saved, config } = await permissions.loadEffectivePermissionsConfig();
    if (!saved && !hasReportsPageDeclared && !permissions.hasCustomDefaultPermissionsHook) {
      return null;
    }
    const catalog = permissions.getPermissionsCatalog();
    const isConfiguredAdmin = permissions.checkUserIsConfiguredAdmin(liveIdentity);
    const isAssignedAdmin = hasAssignedPlatformAdminRole({
      identity: liveIdentity,
      config,
      orgStore,
    });
    const isAdmin =
      liveIdentity.roles.includes('platform_admin') || isConfiguredAdmin || isAssignedAdmin;
    return resolveEffectivePermissions({
      identity: liveIdentity,
      config,
      catalog,
      orgStore,
      isAdmin,
      isGuest: false,
      permHash: session.permHash,
      policyRevision: epochState.policyRevision,
      isConfiguredAdmin,
    });
  }

  function isReportsPagePermitted(
    liveIdentity: AuthUserIdentity,
    effectivePermissions: EffectivePermissionsResponse | null,
  ): boolean {
    if (!hasReportsPageDeclared) {
      return true;
    }
    if (
      liveIdentity.roles.includes('platform_admin') ||
      permissions.checkUserIsConfiguredAdmin(liveIdentity)
    ) {
      return true;
    }
    if (!effectivePermissions) {
      return false;
    }
    if (effectivePermissions.isAdmin) {
      return true;
    }
    return (
      effectivePermissions.allowedPages.includes('*') ||
      effectivePermissions.allowedPages.includes('reports')
    );
  }

  async function requireReportsPageAccess(
    res: ServerResponse,
    session: PlatformSession,
  ): Promise<boolean> {
    if (isGuestSession(session)) {
      sendError(res, 403, 'FORBIDDEN', 'Guest sessions cannot access reports', undefined, {
        vary: 'Cookie, Authorization',
      });
      return false;
    }
    const epochState = await syncControlPlaneEpoch();
    const live = await resolveLiveReportIdentity(session.user);
    if (!live.allowed) {
      sendError(
        res,
        403,
        'SESSION_REVOKED',
        'User account is inactive in organization directory',
        'PURGE_LOCAL_CACHE',
        { vary: 'Cookie, Authorization' },
      );
      return false;
    }
    const effectivePermissions = await resolveEffectivePermissionsForReportAccess(
      live.identity,
      session,
      epochState,
    );
    if (!isReportsPagePermitted(live.identity, effectivePermissions)) {
      sendError(res, 403, 'FORBIDDEN', 'Reports page access is not permitted', undefined, {
        vary: 'Cookie, Authorization',
      });
      return false;
    }
    return true;
  }

  async function resolveOwnerSessionForReport(
    ownerUserId: string,
    epochState: SecurityEpochState,
    explicitSession?: PlatformSession,
  ): Promise<PlatformSession | null> {
    const now = nowMs();
    if (explicitSession && explicitSession.user.userId === ownerUserId) {
      if (
        isGuestSession(explicitSession) ||
        explicitSession.expiresAtMs <= now ||
        explicitSession.securityEpoch !== epochState.globalEpoch
      ) {
        return null;
      }
      return explicitSession;
    }
    const persisted = await controlPlaneStore.getLatestUserSession(ownerUserId);
    if (
      persisted &&
      persisted.status === 'active' &&
      !isGuestSession(persisted) &&
      persisted.expiresAtMs > now &&
      persisted.securityEpoch === epochState.globalEpoch
    ) {
      return {
        sessionId: persisted.sessionId,
        providerId: persisted.providerId,
        user: persisted.user,
        securityEpoch: persisted.securityEpoch,
        permVersion: persisted.permVersion,
        permHash: persisted.permHash,
        createdAtMs: persisted.createdAtMs,
        expiresAtMs: persisted.expiresAtMs,
        status: 'active',
      };
    }
    const persistedOrgUser = await controlPlaneStore.getUser(ownerUserId);
    if (persistedOrgUser) {
      if (orgBridge) {
        orgBridge.syncCachedUser(persistedOrgUser);
      } else {
        orgStore.upsertUser(persistedOrgUser);
      }
    }
    const orgUser = persistedOrgUser ?? orgStore.getUser(ownerUserId);
    if (!orgUser || orgUser.status !== 'active') {
      return null;
    }
    const rawEmail =
      typeof orgUser.attributes?.email === 'string' && orgUser.attributes.email.trim().length > 0
        ? orgUser.attributes.email.trim()
        : undefined;
    const userIdentity: AuthUserIdentity = {
      userId: orgUser.userId,
      displayName: orgUser.displayName,
      ...(rawEmail !== undefined ? { email: rawEmail } : {}),
      departmentId: orgUser.primaryDeptId,
      ancestorDeptIds: [...orgUser.ancestorDeptIds],
      roles: [...orgUser.roles],
      activeSecurityEpoch: epochState.globalEpoch,
      permVersion: orgUser.permVersion,
      isSynthetic: orgUser.isSynthetic,
      externalProvider: orgUser.externalProvider,
      externalSubjectId: orgUser.externalSubjectId,
    };
    return {
      sessionId: `report_sched_${ownerUserId}`,
      providerId: authConfig.providerId,
      user: userIdentity,
      securityEpoch: epochState.globalEpoch,
      permVersion: orgUser.permVersion,
      permHash: computeUserPermHash(userIdentity),
      createdAtMs: now,
      expiresAtMs: now + 60_000,
      status: 'active',
    };
  }

  const reportDeliveryRegistry: ReportDeliveryRegistry =
    reportsOptions?.deliveryRegistry ??
    createDefaultReportDeliveryRegistry({
      ...(reportsOptions?.deliveryAdapters
        ? { customAdapters: reportsOptions.deliveryAdapters }
        : {}),
      ...(reportsOptions?.allowPrivateNetworkDeliveryUrls !== undefined
        ? {
            webhook: { allowPrivateNetworkUrls: reportsOptions.allowPrivateNetworkDeliveryUrls },
            feishu: { allowPrivateNetworkUrls: reportsOptions.allowPrivateNetworkDeliveryUrls },
          }
        : {}),
    });
  if (reportsOptions?.deliveryRegistry && reportsOptions.deliveryAdapters) {
    for (const adapter of reportsOptions.deliveryAdapters) {
      reportDeliveryRegistry.register(adapter, { overwrite: true });
    }
  }

  const shouldBridgeNotificationProvider =
    notificationsEnabled &&
    (notificationsOptions?.bridgeNotificationToReportDelivery ??
      notificationProvider.channel === 'email');
  if (shouldBridgeNotificationProvider) {
    const hasConfiguredSecret = Boolean(
      resolvedProviderConfig.webhook?.secret ||
        resolvedProviderConfig.feishu?.secret ||
        readEnvTrimmed(effectiveNotificationEnv, 'NOTIFICATION_WEBHOOK_SECRET') ||
        readEnvTrimmed(effectiveNotificationEnv, 'NOTIFICATION_FEISHU_WEBHOOK_SECRET'),
    );
    const bridgedAdapter = createHardenedNotificationReportDeliveryAdapter(notificationProvider, {
      ...(reportsOptions?.allowPrivateNetworkDeliveryUrls !== undefined
        ? { allowPrivateNetworkUrls: reportsOptions.allowPrivateNetworkDeliveryUrls }
        : {}),
      hasProviderDefaultSecret: hasConfiguredSecret,
      extraSecretsToRedact: configuredSecretsToRedact,
      nowMs,
      ...notificationsOptions?.bridgeAdapterOptions,
    });
    if (!reportDeliveryRegistry.has(bridgedAdapter.id)) {
      reportDeliveryRegistry.register(bridgedAdapter, { overwrite: false });
    }
  }

  const reportSchedulerOwnerId =
    reportsOptions?.schedulerOwnerId?.trim() ||
    `inst_${randomUUID().replace(/-/g, '').slice(0, 12)}`;

  // Closure-private single-flight manual/scheduled routine execution tracker.
  const inFlightRuns = new Set<string>();
  const inFlightManualReportRuns = createReadOnlySetView(inFlightRuns);

  async function executeReportRoutineForOwner(
    routine: ReportRoutineRecord,
    trigger: ReportRunTrigger,
    explicitSession?: PlatformSession,
    executionMeta?: {
      readonly deliveryIdempotencyKey?: string;
      readonly leaseGuard?: {
        readonly leaseKey: string;
        readonly ownerId: string;
        readonly fenceToken: number;
      };
    },
  ): Promise<ExecuteReportRoutineForOwnerResult> {
    if (inFlightRuns.has(routine.id)) {
      throw new Error('Routine is already running');
    }
    inFlightRuns.add(routine.id);
    try {
      // Sync latest epoch, org directory, and declarative policies across replicas
      // before evaluating owner identity, kill-switch, and report data authorization.
      const epochState = await syncControlPlaneEpoch();

      const recordRejectedRun = async (
        reason: string,
        persistRunRecord: boolean,
      ): Promise<
        | { readonly status: 'ok'; readonly response: ReportRoutineRunResponse }
        | { readonly status: 'deleted' }
        | { readonly status: 'skipped'; readonly reason: string }
      > => {
        const completedMs = nowMs();
        const nowIso = new Date(completedMs).toISOString();
        if (!persistRunRecord) {
          await controlPlaneStore.advanceReportRoutineSchedule(
            routine.ownerUserId,
            routine.domainId,
            routine.id,
            null,
            (latest) => computeNextRunAtIso(latest.schedule, latest.enabled, completedMs),
          );
          return { status: 'skipped', reason };
        }
        const failedRun: ReportRunRecord = {
          runId: `run_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
          routineId: routine.id,
          domainId: routine.domainId,
          ownerUserId: routine.ownerUserId,
          trigger,
          status: 'failed',
          summary: reason,
          snapshot: null,
          analysis: null,
          aiMode: 'structured_fallback',
          model: null,
          startedAt: nowIso,
          completedAt: nowIso,
          durationMs: 0,
          error: reason,
        };
        const recorded = await controlPlaneStore.recordReportRoutineRun(failedRun, (latest) =>
          computeNextRunAtIso(latest.schedule, latest.enabled, completedMs),
        );
        if (!recorded.recorded || !recorded.routine || !recorded.run) {
          return { status: 'deleted' };
        }
        return {
          status: 'ok',
          response: { ok: true, routine: recorded.routine, run: recorded.run },
        };
      };

      const ownerSession = await resolveOwnerSessionForReport(
        routine.ownerUserId,
        epochState,
        explicitSession,
      );
      if (!ownerSession) {
        return await recordRejectedRun(
          'Owner account is inactive or unavailable',
          trigger === 'manual',
        );
      }

      const live = await resolveLiveReportIdentity(ownerSession.user);
      if (!live.allowed) {
        return await recordRejectedRun('Owner account is inactive or unavailable', false);
      }
      const rbacLive = await permissions.resolveIdentityWithRbacAdmin(live.identity);
      const liveIdentity = rbacLive.isAdmin ? rbacLive.identity : live.identity;
      const liveSession: PlatformSession = {
        ...ownerSession,
        user: liveIdentity,
      };
      if (epochState.killSwitchActive && !rbacLive.isAdmin) {
        return await recordRejectedRun(
          'Emergency kill-switch is active; routine execution skipped',
          false,
        );
      }

      const enforcementConfig = await permissions.loadLoginEnforcementConfig();
      if (!permissions.checkLoginAllowedForUser(liveIdentity, enforcementConfig)) {
        return await recordRejectedRun(
          'Owner account is not permitted to access this workspace',
          false,
        );
      }

      const builtPrincipal = await permissions.buildEffectivePrincipal(liveSession);
      if (!builtPrincipal.allowed) {
        return await recordRejectedRun('Owner principal is not authorized', false);
      }

      const effectivePermissions = await resolveEffectivePermissionsForReportAccess(
        liveIdentity,
        liveSession,
        epochState,
      );
      if (!isReportsPagePermitted(liveIdentity, effectivePermissions)) {
        return await recordRejectedRun('Reports page access is not permitted', false);
      }

      const pointer = await pointerAdapter.readPointerAsync(domainExtension.domainId);
      const dataVersion = pointer?.activeVersion ?? 'uninitialized';
      const manifest =
        dataVersion !== 'uninitialized'
          ? await pointerAdapter.readManifestForVersionAsync(domainExtension.domainId, dataVersion)
          : null;
      const publishedAt = pointer?.switchedAt ?? manifest?.generatedAt ?? null;

      const readAllSliceRows = async (
        sliceName: string,
      ): Promise<readonly Record<string, unknown>[]> => {
        if (dataVersion === 'uninitialized') {
          return [];
        }
        const desc = domainSlices.find((s) => s.name === sliceName);
        if (!desc) {
          return [];
        }
        const manifestArtifact = manifest?.artifacts?.find(
          (artifact) => artifact.name === sliceName || artifact.path === desc.lakeArtifact,
        );
        const jsonAlt = resolveManifestSliceArtifact(desc, manifestArtifact, 'json');
        const primary = resolveManifestSliceArtifact(desc, manifestArtifact, null);
        const preferred = !slicePruner && primary.format === 'parquet' ? jsonAlt : primary;
        const candidates = [preferred.artifactPath];
        if (preferred.artifactPath.endsWith('.parquet')) {
          candidates.push(`${preferred.artifactPath.slice(0, -8)}.json`);
        } else if (preferred.artifactPath.endsWith('.json')) {
          candidates.push(`${preferred.artifactPath.slice(0, -5)}.parquet`);
        }

        for (const artifactPath of candidates) {
          const outcome = await readLakeArtifactBytesIfExists(
            domainExtension.domainId,
            dataVersion,
            artifactPath,
          );
          if (!outcome.ok || !outcome.found) {
            continue;
          }
          if (artifactPath.endsWith('.parquet')) {
            if (!slicePruner) {
              continue;
            }
            const queried = await slicePruner.queryParquetRows({
              bytes: outcome.bytes,
              compiledWhere: { allowed: true, sql: '1 = 1', params: [] },
              limit: STARTER_MAX_SCAN_ROWS,
              offset: 0,
            });
            return queried.rows;
          }
          const rows = parseReportSliceJsonRows(outcome.bytes);
          return rows.length <= STARTER_MAX_SCAN_ROWS
            ? rows
            : rows.slice(0, STARTER_MAX_SCAN_ROWS);
        }
        return [];
      };

      const resolvePrincipalForDataSource = async (
        dataSourceKey?: string,
      ): Promise<CerbosPrincipal | null> => {
        const res = await permissions.buildEffectivePrincipal(
          liveSession,
          dataSourceKey ? { activeDrilldownDataSourceKey: dataSourceKey } : undefined,
        );
        return res.allowed ? res.principal : null;
      };

      const reader = createStarterAuthorizedDataReader({
        domainExtension,
        session: liveSession,
        orgStore,
        authorizer: permissions.permissionsAuthorizer,
        cerbosService: permissions.cerbosService,
        dataVersion,
        publishedAt,
        manifestGeneratedAt: manifest?.generatedAt ?? null,
        maxRows: STARTER_MAX_SCAN_ROWS,
        basePrincipal: builtPrincipal.principal,
        effectivePermissions,
        resolvePrincipalForDataSource,
        readAllSliceRows,
      });

      const result = await executeReportRoutine({
        routine,
        trigger,
        domainExtension,
        controlPlaneStore,
        dataVersion,
        publishedAt,
        principal: builtPrincipal.principal,
        effectivePermissions,
        readAuthorizedDataSourceRows: reader.readAuthorizedDataSourceRows,
        readAuthorizedSliceRows: reader.readAuthorizedSliceRows,
        aiEnabled,
        ...(reportsOptions?.aiEnv !== undefined ? { env: reportsOptions.aiEnv } : {}),
        ...(reportsOptions?.aiFetchImpl !== undefined
          ? { fetchImpl: reportsOptions.aiFetchImpl }
          : {}),
        deliveryRegistry: reportDeliveryRegistry,
        ...(reportsOptions?.deliveryEnv !== undefined
          ? { deliveryEnv: reportsOptions.deliveryEnv }
          : {}),
        ...(reportsOptions?.deliveryFetchImpl !== undefined
          ? { deliveryFetchImpl: reportsOptions.deliveryFetchImpl }
          : {}),
        ...(reportsOptions?.deliveryTimeoutMs !== undefined
          ? { deliveryTimeoutMs: reportsOptions.deliveryTimeoutMs }
          : {}),
        ...(reportsOptions?.allowPrivateNetworkDeliveryUrls !== undefined
          ? { allowPrivateNetworkUrls: reportsOptions.allowPrivateNetworkDeliveryUrls }
          : {}),
        ...(executionMeta?.deliveryIdempotencyKey !== undefined
          ? { deliveryIdempotencyKey: executionMeta.deliveryIdempotencyKey }
          : {}),
        ...(executionMeta?.leaseGuard !== undefined
          ? { leaseGuard: executionMeta.leaseGuard }
          : {}),
        nowMs,
      });

      if (result.leaseLost) {
        return { status: 'lease_lost' };
      }
      if (!result.recorded || !result.routine) {
        return { status: 'deleted' };
      }
      return {
        status: 'ok',
        response: {
          ok: true,
          routine: result.routine,
          run: result.run,
        },
      };
    } finally {
      inFlightRuns.delete(routine.id);
    }
  }

  const resolveReportCronSecretsForRuntime = (): readonly string[] =>
    resolveReportCronSecrets({
      ...(reportsOptions?.cronSecret !== undefined
        ? { cronSecret: reportsOptions.cronSecret }
        : {}),
      ...(reportsOptions?.cronEnv !== undefined ? { env: reportsOptions.cronEnv } : {}),
    });

  const runScheduledReportsTick = async (): Promise<ReportTickSummary> => {
    await syncControlPlaneEpoch();
    const tickOwnerId = `${reportSchedulerOwnerId}:${randomUUID().replace(/-/g, '').slice(0, 8)}`;
    return runReportScheduleTick({
      domainId: domainExtension.domainId,
      controlPlaneStore,
      ownerId: tickOwnerId,
      ...(reportsOptions?.leaseTtlMs !== undefined
        ? { leaseTtlMs: reportsOptions.leaseTtlMs }
        : {}),
      ...(hasExplicitNowMs ? { nowMs } : {}),
      executeDueRoutine: async (routine, tickCtx) =>
        executeReportRoutineForOwner(routine, 'schedule', undefined, {
          deliveryIdempotencyKey: tickCtx.leaseKey,
          leaseGuard: {
            leaseKey: tickCtx.leaseKey,
            ownerId: tickCtx.ownerId,
            fenceToken: tickCtx.fenceToken,
          },
        }),
    });
  };

  const reportScheduler: ReportRoutineScheduler | null =
    !reportsEnabled || reportsOptions?.schedulerEnabled === false
      ? null
      : createReportRoutineScheduler({
          domainId: domainExtension.domainId,
          controlPlaneStore,
          intervalMs: reportsOptions?.schedulerIntervalMs,
          ...(reportsOptions?.leaseTtlMs !== undefined
            ? { leaseTtlMs: reportsOptions.leaseTtlMs }
            : {}),
          ownerId: reportSchedulerOwnerId,
          ...(hasExplicitNowMs ? { nowMs } : {}),
          executeDueRoutine: async (routine, tickCtx) =>
            executeReportRoutineForOwner(routine, 'schedule', undefined, {
              deliveryIdempotencyKey: tickCtx.leaseKey,
              leaseGuard: {
                leaseKey: tickCtx.leaseKey,
                ownerId: tickCtx.ownerId,
                fenceToken: tickCtx.fenceToken,
              },
            }),
        });

  return {
    notificationProviderRegistry,
    notificationProvider,
    notificationService,
    hasReportsPageDeclared,
    inFlightManualReportRuns,
    isReportRoutineInFlight: (routineId: string) => inFlightRuns.has(routineId),
    reportDeliveryRegistry,
    reportScheduler,
    resolveLiveReportIdentity,
    resolveEffectivePermissionsForReportAccess,
    isReportsPagePermitted,
    requireReportsPageAccess,
    resolveOwnerSessionForReport,
    executeReportRoutineForOwner,
    resolveReportCronSecretsForRuntime,
    runScheduledReportsTick,
  };
}
