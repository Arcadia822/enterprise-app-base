import {
  AUTH_PROVIDER_ID_PATTERN,
  isValidAuthProviderId,
  type AuthProviderId,
} from './auth.ts';
import type { ObjectStorageDriver } from './control-plane.ts';
import type { DomainShellFeatures } from './plugin.ts';

export type EnterpriseAppEnv = 'development' | 'preview' | 'production' | 'test';

export const ENTERPRISE_APP_ENVS: readonly EnterpriseAppEnv[] = Object.freeze([
  'development',
  'preview',
  'production',
  'test',
]);

const ENTERPRISE_APP_ENV_SET: ReadonlySet<string> = new Set(ENTERPRISE_APP_ENVS);

export const ENTERPRISE_DOMAIN_ID_PATTERN = /^[a-z][a-z0-9-]{1,31}$/;

export const PROVIDER_ID_PATTERN = AUTH_PROVIDER_ID_PATTERN;

const FORBIDDEN_PROVIDER_ID_NAMES: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

export function isValidEnterpriseAppEnv(value: unknown): value is EnterpriseAppEnv {
  return typeof value === 'string' && ENTERPRISE_APP_ENV_SET.has(value);
}

export function normalizeEnterpriseAppEnv(value: unknown): EnterpriseAppEnv | null {
  if (typeof value !== 'string') {
    return null;
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === 'dev') {
    return 'development';
  }
  if (normalized === 'prod') {
    return 'production';
  }
  return isValidEnterpriseAppEnv(normalized) ? normalized : null;
}

export function isValidDomainId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    !FORBIDDEN_PROVIDER_ID_NAMES.has(value) &&
    ENTERPRISE_DOMAIN_ID_PATTERN.test(value)
  );
}

export function normalizeProviderId(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const normalized = value.trim().toLowerCase();
  if (!normalized || FORBIDDEN_PROVIDER_ID_NAMES.has(normalized)) {
    return null;
  }
  return PROVIDER_ID_PATTERN.test(normalized) ? normalized : null;
}

export function isValidProviderId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    !FORBIDDEN_PROVIDER_ID_NAMES.has(value) &&
    PROVIDER_ID_PATTERN.test(value)
  );
}

export type BuiltinStorageProviderId = ObjectStorageDriver;

export type StorageProviderId = BuiltinStorageProviderId | (string & {});

export const BUILTIN_STORAGE_PROVIDER_IDS: readonly BuiltinStorageProviderId[] = Object.freeze([
  'local',
  'memory',
  's3',
  'oss',
  'tos',
]);

export function isValidStorageProviderId(value: unknown): value is StorageProviderId {
  return isValidProviderId(value);
}

export function normalizeStorageProviderId(value: unknown): StorageProviderId | null {
  return normalizeProviderId(value);
}

export type BuiltinNotificationProviderId =
  | 'noop'
  | 'console'
  | 'smtp'
  | 'resend'
  | 'webhook'
  | 'feishu';

export type NotificationProviderId = BuiltinNotificationProviderId | (string & {});

export const BUILTIN_NOTIFICATION_PROVIDER_IDS: readonly BuiltinNotificationProviderId[] =
  Object.freeze(['noop', 'console', 'smtp', 'resend', 'webhook', 'feishu']);

export function isValidNotificationProviderId(value: unknown): value is NotificationProviderId {
  return isValidProviderId(value);
}

export function normalizeNotificationProviderId(value: unknown): NotificationProviderId | null {
  return normalizeProviderId(value);
}

export type NotificationChannel =
  | 'email'
  | 'webhook'
  | 'feishu'
  | 'console'
  | 'noop'
  | (string & {});

export interface NotificationMessage {
  readonly idempotencyKey?: string;
  readonly to: readonly string[];
  readonly subject: string;
  readonly text: string;
  readonly html?: string;
  readonly metadata?: Readonly<Record<string, string>>;
  readonly templateId?: string;
  readonly templateVars?: Readonly<Record<string, unknown>>;
}

export interface NotificationSendResult {
  readonly ok: boolean;
  readonly providerId: NotificationProviderId;
  readonly messageId?: string;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly sentAt: string;
}

export interface NotificationProvider {
  readonly id: NotificationProviderId;
  readonly channel: NotificationChannel;
  send(message: NotificationMessage, signal?: AbortSignal): Promise<NotificationSendResult>;
  verifyConnection?(): Promise<{ readonly ok: boolean; readonly detail?: string }>;
}

export interface EnterpriseAppFeatureFlags {
  /** Enable AI / Agent / MCP routes (`/api/mcp/*`, `/mcp`, `/agent-guide/*`) & LLM synthesis. Default: true. */
  readonly ai: boolean;
  /** Enable built-in RBAC/V3 Permissions Studio & `/api/admin/permissions/*`. Default: true. */
  readonly permissions: boolean;
  /** Enable scheduled reports & delivery routes (`/api/reports/*`, `/api/internal/reports/tick`). Default: true. */
  readonly reports: boolean;
  /** Enable Saved Views persistence (`/api/saved-views/*`). Default: true. */
  readonly savedViews: boolean;
  /** Enable Analytics lakehouse slices & drilldown (`/api/datasets/*`, `/slices/*`, `/api/analytics/*`). Default: true for BI domains, false when domain declares zero slices. */
  readonly analytics: boolean;
  /** Enable Organization directory & sync routes (`/api/org/*`, `/api/directory/*`). Default: true. */
  readonly orgDirectory: boolean;
  /** Enable DCDN edge-signed slice URLs & cache headers. Default: false. */
  readonly dcdn: boolean;
  /** Enable Privacy Mask toggle in AppShell. Default: false (BI domains opt in). */
  readonly privacyMask: boolean;
  /** Enable standalone transactional notifications (`@local-bi/notifications`). Default: false. */
  readonly notifications: boolean;
}

export type EnterpriseAppFeatureFlagName = keyof EnterpriseAppFeatureFlags;

export const ENTERPRISE_APP_FEATURE_FLAG_NAMES: readonly EnterpriseAppFeatureFlagName[] =
  Object.freeze([
    'ai',
    'permissions',
    'reports',
    'savedViews',
    'analytics',
    'orgDirectory',
    'dcdn',
    'privacyMask',
    'notifications',
  ]);

export const DEFAULT_ENTERPRISE_APP_FEATURE_FLAGS: EnterpriseAppFeatureFlags = Object.freeze({
  ai: true,
  permissions: true,
  reports: true,
  savedViews: true,
  analytics: true,
  orgDirectory: true,
  dcdn: false,
  privacyMask: false,
  notifications: false,
});

export type PartialEnterpriseAppFeatureFlags = Partial<EnterpriseAppFeatureFlags> & {
  /** Legacy compatibility alias for `ai`. */
  readonly aiEnabled?: boolean;
};

export interface EnterpriseAppProvidersConfig {
  readonly sso: AuthProviderId;
  readonly storage: StorageProviderId;
  readonly notifications: NotificationProviderId;
}

export type PartialEnterpriseAppProvidersConfig = Partial<EnterpriseAppProvidersConfig>;

export const DEFAULT_ENTERPRISE_APP_PROVIDERS_CONFIG: EnterpriseAppProvidersConfig = Object.freeze({
  sso: 'mock',
  storage: 'local',
  notifications: 'noop',
});

export interface EnterpriseAppConfig {
  readonly domainId: string;
  readonly env: EnterpriseAppEnv;
  readonly features: EnterpriseAppFeatureFlags;
  readonly providers: EnterpriseAppProvidersConfig;
}

export interface EnterpriseAppConfigOverride {
  readonly domainId?: string;
  readonly env?: EnterpriseAppEnv;
  readonly features?: PartialEnterpriseAppFeatureFlags;
  readonly providers?: PartialEnterpriseAppProvidersConfig;
}

export interface DomainDeclarativeAppConfig {
  readonly domainId?: string;
  readonly features?: PartialEnterpriseAppFeatureFlags;
  readonly providers?: PartialEnterpriseAppProvidersConfig;
  readonly aiEnabled?: boolean;
  readonly slices?: readonly unknown[];
  readonly columnWhitelists?: Readonly<Record<string, unknown>>;
}

export type EnterpriseAppConfigSource = 'explicit' | 'env' | 'domain' | 'default';

export interface EnterpriseAppConfigValidationIssue {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

export interface EnterpriseAppConfigValidationResult {
  readonly ok: boolean;
  readonly issues: readonly EnterpriseAppConfigValidationIssue[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function validateEnterpriseAppConfig(config: unknown): EnterpriseAppConfigValidationResult {
  const issues: EnterpriseAppConfigValidationIssue[] = [];

  if (!isPlainRecord(config)) {
    return {
      ok: false,
      issues: [
        {
          path: '$',
          code: 'INVALID_TYPE',
          message: 'EnterpriseAppConfig must be a plain object',
        },
      ],
    };
  }

  if (!isValidDomainId(config.domainId)) {
    issues.push({
      path: 'domainId',
      code: 'INVALID_DOMAIN_ID',
      message: 'domainId must match /^[a-z][a-z0-9-]{1,31}$/',
    });
  }

  if (!isValidEnterpriseAppEnv(config.env)) {
    issues.push({
      path: 'env',
      code: 'INVALID_ENV',
      message: `env must be one of: ${ENTERPRISE_APP_ENVS.join(', ')}`,
    });
  }

  if (!isPlainRecord(config.features)) {
    issues.push({
      path: 'features',
      code: 'INVALID_FEATURES',
      message: 'features must be an object containing all EnterpriseAppFeatureFlags booleans',
    });
  } else {
    for (const flag of ENTERPRISE_APP_FEATURE_FLAG_NAMES) {
      if (typeof config.features[flag] !== 'boolean') {
        issues.push({
          path: `features.${flag}`,
          code: 'INVALID_FEATURE_FLAG',
          message: `features.${flag} must be a boolean`,
        });
      }
    }
  }

  if (!isPlainRecord(config.providers)) {
    issues.push({
      path: 'providers',
      code: 'INVALID_PROVIDERS',
      message: 'providers must be an object with sso, storage, and notifications provider IDs',
    });
  } else {
    const sso = config.providers.sso;
    if (!isValidAuthProviderId(sso) || FORBIDDEN_PROVIDER_ID_NAMES.has(sso)) {
      issues.push({
        path: 'providers.sso',
        code: 'INVALID_PROVIDER_ID',
        message: 'providers.sso must be a valid lowercase provider identifier',
      });
    }
    if (!isValidStorageProviderId(config.providers.storage)) {
      issues.push({
        path: 'providers.storage',
        code: 'INVALID_PROVIDER_ID',
        message: 'providers.storage must be a valid lowercase provider identifier',
      });
    }
    if (!isValidNotificationProviderId(config.providers.notifications)) {
      issues.push({
        path: 'providers.notifications',
        code: 'INVALID_PROVIDER_ID',
        message: 'providers.notifications must be a valid lowercase provider identifier',
      });
    }
  }

  return {
    ok: issues.length === 0,
    issues,
  };
}

export function assertValidEnterpriseAppConfig(
  config: unknown,
): asserts config is EnterpriseAppConfig {
  const result = validateEnterpriseAppConfig(config);
  if (!result.ok) {
    const summary = result.issues.map((issue) => `${issue.path}: ${issue.message}`).join('; ');
    throw new Error(`Invalid EnterpriseAppConfig: ${summary}`);
  }
}

export function toDomainShellFeatures(
  flags: EnterpriseAppFeatureFlags,
): Required<DomainShellFeatures> {
  return {
    aiEnabled: flags.ai,
    permissions: flags.permissions,
    privacyMask: flags.privacyMask,
  };
}
