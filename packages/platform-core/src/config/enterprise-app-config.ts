import {
  assertValidEnterpriseAppConfig,
  DEFAULT_ENTERPRISE_APP_FEATURE_FLAGS,
  DEFAULT_ENTERPRISE_APP_PROVIDERS_CONFIG,
  ENTERPRISE_APP_ENVS,
  ENTERPRISE_APP_FEATURE_FLAG_NAMES,
  isValidDomainId,
  normalizeEnterpriseAppEnv,
  normalizeProviderId,
  type AuthProviderId,
  type DomainDeclarativeAppConfig,
  type EnterpriseAppConfig,
  type EnterpriseAppConfigOverride,
  type EnterpriseAppConfigSource,
  type EnterpriseAppEnv,
  type EnterpriseAppFeatureFlagName,
  type EnterpriseAppFeatureFlags,
  type EnterpriseAppProvidersConfig,
  type NotificationProviderId,
  type PartialEnterpriseAppFeatureFlags,
  type StorageProviderId,
} from '@local-bi/contracts';

export type EnterpriseAppConfigErrorCode =
  | 'MISSING_DOMAIN_ID'
  | 'INVALID_DOMAIN_ID'
  | 'INVALID_ENV'
  | 'INVALID_ENV_VALUE'
  | 'INVALID_FEATURE_FLAG'
  | 'INVALID_PROVIDER_ID'
  | 'INVALID_CONFIG';

export class EnterpriseAppConfigError extends Error {
  readonly code: EnterpriseAppConfigErrorCode;
  readonly fieldPath?: string;

  constructor(
    code: EnterpriseAppConfigErrorCode,
    message: string,
    fieldPath?: string,
  ) {
    super(redactConfigDiagnosticText(message));
    this.name = 'EnterpriseAppConfigError';
    this.code = code;
    if (fieldPath !== undefined) {
      this.fieldPath = fieldPath;
    }
  }
}

export interface ConfigResolutionEntry<T> {
  readonly value: T;
  readonly source: EnterpriseAppConfigSource;
  readonly matchedKey?: string;
}

export interface EnterpriseAppConfigSources {
  readonly domainId: ConfigResolutionEntry<string>;
  readonly env: ConfigResolutionEntry<EnterpriseAppEnv>;
  readonly features: Readonly<Record<EnterpriseAppFeatureFlagName, ConfigResolutionEntry<boolean>>>;
  readonly providers: {
    readonly sso: ConfigResolutionEntry<AuthProviderId>;
    readonly storage: ConfigResolutionEntry<StorageProviderId>;
    readonly notifications: ConfigResolutionEntry<NotificationProviderId>;
  };
}

export interface EnterpriseAppConfigDiagnostics {
  readonly domainId: string;
  readonly domainIdSource: EnterpriseAppConfigSource;
  readonly env: EnterpriseAppEnv;
  readonly envSource: EnterpriseAppConfigSource;
  readonly features: EnterpriseAppFeatureFlags;
  readonly providers: EnterpriseAppProvidersConfig;
  readonly enabledFeatures: readonly EnterpriseAppFeatureFlagName[];
  readonly disabledFeatures: readonly EnterpriseAppFeatureFlagName[];
  readonly sources: EnterpriseAppConfigSources;
}

export interface ResolvedEnterpriseAppConfig {
  readonly config: EnterpriseAppConfig;
  readonly sources: EnterpriseAppConfigSources;
  readonly diagnostics: EnterpriseAppConfigDiagnostics;
}

export interface ResolveEnterpriseAppConfigOptions {
  /** Highest-precedence explicit programmatic overrides. */
  readonly explicit?: EnterpriseAppConfigOverride;
  /** Alias for `explicit` matching `PlatformServerOptions.appConfig`. */
  readonly appConfig?: EnterpriseAppConfigOverride;
  /** Legacy compatibility alias for `explicit.features.ai`. */
  readonly aiEnabled?: boolean;
  /** Environment dictionary (defaults to `process.env` when omitted). */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Domain API extension declarative metadata (higher priority than manifest within domain layer). */
  readonly domainExtension?: DomainDeclarativeAppConfig;
  /** Domain manifest declarative metadata (e.g. `domain.manifest.json`). */
  readonly domainManifest?: DomainDeclarativeAppConfig;
}

export const FEATURE_FLAG_ENV_VARS: Readonly<
  Record<EnterpriseAppFeatureFlagName, readonly string[]>
> = Object.freeze({
  ai: Object.freeze(['APP_FEATURE_AI', 'PLATFORM_AI_ENABLED', 'AI_ENABLED']),
  permissions: Object.freeze(['APP_FEATURE_PERMISSIONS']),
  reports: Object.freeze(['APP_FEATURE_REPORTS', 'REPORT_SCHEDULER_ENABLED']),
  savedViews: Object.freeze(['APP_FEATURE_SAVED_VIEWS']),
  analytics: Object.freeze(['APP_FEATURE_ANALYTICS']),
  orgDirectory: Object.freeze(['APP_FEATURE_ORG_DIRECTORY']),
  dcdn: Object.freeze(['APP_FEATURE_DCDN', 'DCDN_EDGE_CACHE_ENABLED']),
  privacyMask: Object.freeze(['APP_FEATURE_PRIVACY_MASK']),
  notifications: Object.freeze(['APP_FEATURE_NOTIFICATIONS']),
});

export const PROVIDER_ENV_VARS: Readonly<{
  readonly sso: readonly string[];
  readonly storage: readonly string[];
  readonly notifications: readonly string[];
}> = Object.freeze({
  sso: Object.freeze(['APP_PROVIDER_SSO', 'AUTH_PROVIDER']),
  storage: Object.freeze(['APP_PROVIDER_STORAGE', 'OBJECT_STORAGE_DRIVER']),
  notifications: Object.freeze(['APP_PROVIDER_NOTIFICATIONS', 'NOTIFICATION_PROVIDER']),
});

export const DOMAIN_ID_ENV_VARS: readonly string[] = Object.freeze([
  'APP_DOMAIN_ID',
  'BI_DOMAIN',
]);

export const APP_ENV_VARS: readonly string[] = Object.freeze([
  'APP_ENV',
  'VERCEL_ENV',
  'NODE_ENV',
]);

export type EnterpriseAppRouteGroup =
  | 'mcp'
  | 'reports'
  | 'savedViews'
  | 'orgDirectory'
  | 'analytics'
  | 'permissions'
  | 'dcdn'
  | 'notifications';

export const ROUTE_FEATURE_REQUIREMENTS: Readonly<
  Record<EnterpriseAppRouteGroup, EnterpriseAppFeatureFlagName>
> = Object.freeze({
  mcp: 'ai',
  reports: 'reports',
  savedViews: 'savedViews',
  orgDirectory: 'orgDirectory',
  analytics: 'analytics',
  permissions: 'permissions',
  dcdn: 'dcdn',
  notifications: 'notifications',
});

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/g;
const URL_CREDENTIALS_RE = /\b([a-z][a-z0-9+.-]{0,31}:\/\/)([^@\s/]+)@/gi;
const SENSITIVE_QUERY_PARAM_RE =
  /([?&](?:token|key|api_key|apikey|secret|password|passwd|sig|signature|auth|access_token|client_secret)=)([^&#\s]*)/gi;
const AUTH_SCHEME_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi;
const SENSITIVE_KV_RE =
  /(?<![A-Za-z0-9_.-])(["']?)([A-Za-z0-9_.-]{0,64}(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|signing[_-]?key|cookie|authorization|database[_-]?url|dsn)[A-Za-z0-9_.-]{0,64})\1\s*([:=])\s*("[^"]*"|'[^']*'|[^\s,;}]+)/gi;
const OP_REF_RE = /\bop:\/\/[^\s,;]+/gi;
const KNOWN_SECRET_TOKEN_RE =
  /\b(?:sk-[A-Za-z0-9._-]{8,}|re_[A-Za-z0-9._-]{8,}|ghp_[A-Za-z0-9]{12,}|cli_[A-Za-z0-9._-]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16})\b/g;

export function redactConfigDiagnosticText(input: string): string {
  return input
    .replace(CONTROL_CHAR_RE, ' ')
    .replace(URL_CREDENTIALS_RE, '$1[REDACTED]@')
    .replace(SENSITIVE_QUERY_PARAM_RE, '$1[REDACTED]')
    .replace(AUTH_SCHEME_RE, '$1 [REDACTED]')
    .replace(OP_REF_RE, 'op://[REDACTED]')
    .replace(KNOWN_SECRET_TOKEN_RE, '[REDACTED]')
    .replace(
      SENSITIVE_KV_RE,
      (_match, quote: string, key: string, sep: string, rawVal: string) => {
        const redactedVal = rawVal.startsWith('"')
          ? '"[REDACTED]"'
          : rawVal.startsWith("'")
            ? "'[REDACTED]'"
            : '[REDACTED]';
        return `${quote}${key}${quote}${sep}${redactedVal}`;
      },
    );
}

export function parseOptionalBooleanEnv(raw: string | undefined): boolean | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase();
  if (!normalized) {
    return undefined;
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'off' || normalized === 'no') {
    return false;
  }
  if (normalized === 'true' || normalized === '1' || normalized === 'on' || normalized === 'yes') {
    return true;
  }
  return undefined;
}

function parseStrictOptionalBooleanEnv(
  raw: string | undefined,
  envKey: string,
  fieldPath: string,
): boolean | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  const parsed = parseOptionalBooleanEnv(trimmed);
  if (parsed === undefined) {
    throw new EnterpriseAppConfigError(
      'INVALID_ENV_VALUE',
      `Invalid boolean value for ${envKey}: expected one of true, false, 1, 0, on, off, yes, no`,
      fieldPath,
    );
  }
  return parsed;
}

function readExplicitFeatureFlag(
  features: PartialEnterpriseAppFeatureFlags | undefined,
  flag: EnterpriseAppFeatureFlagName,
  pathPrefix: string,
): { readonly value: boolean; readonly matchedKey: string } | undefined {
  if (!features) {
    return undefined;
  }
  const rawCanonical = features[flag];
  if (rawCanonical !== undefined) {
    if (typeof rawCanonical !== 'boolean') {
      throw new EnterpriseAppConfigError(
        'INVALID_FEATURE_FLAG',
        `${pathPrefix}.${flag} must be a boolean`,
        `${pathPrefix}.${flag}`,
      );
    }
    return { value: rawCanonical, matchedKey: `${pathPrefix}.${flag}` };
  }
  if (flag === 'ai' && features.aiEnabled !== undefined) {
    if (typeof features.aiEnabled !== 'boolean') {
      throw new EnterpriseAppConfigError(
        'INVALID_FEATURE_FLAG',
        `${pathPrefix}.aiEnabled must be a boolean`,
        `${pathPrefix}.aiEnabled`,
      );
    }
    return { value: features.aiEnabled, matchedKey: `${pathPrefix}.aiEnabled` };
  }
  return undefined;
}

function hasDomainLakehouseSlices(domain: DomainDeclarativeAppConfig): boolean {
  return (
    Array.isArray(domain.slices) &&
    domain.slices.length > 0 &&
    typeof domain.columnWhitelists === 'object' &&
    domain.columnWhitelists !== null &&
    !Array.isArray(domain.columnWhitelists) &&
    Object.keys(domain.columnWhitelists).length > 0
  );
}

function resolveDefaultAnalyticsFlag(
  domainExtension: DomainDeclarativeAppConfig | undefined,
  domainManifest: DomainDeclarativeAppConfig | undefined,
): boolean {
  if (domainExtension !== undefined) {
    return hasDomainLakehouseSlices(domainExtension);
  }
  if (domainManifest !== undefined) {
    return Array.isArray(domainManifest.slices) && domainManifest.slices.length > 0;
  }
  return DEFAULT_ENTERPRISE_APP_FEATURE_FLAGS.analytics;
}

function resolveDomainId(
  explicit: EnterpriseAppConfigOverride | undefined,
  env: Readonly<Record<string, string | undefined>>,
  domainExtension: DomainDeclarativeAppConfig | undefined,
  domainManifest: DomainDeclarativeAppConfig | undefined,
): ConfigResolutionEntry<string> {
  if (explicit?.domainId !== undefined) {
    const candidate = typeof explicit.domainId === 'string' ? explicit.domainId.trim() : '';
    if (!isValidDomainId(candidate)) {
      throw new EnterpriseAppConfigError(
        'INVALID_DOMAIN_ID',
        'explicit.domainId must match /^[a-z][a-z0-9-]{1,31}$/',
        'domainId',
      );
    }
    return { value: candidate, source: 'explicit', matchedKey: 'explicit.domainId' };
  }

  for (const envKey of DOMAIN_ID_ENV_VARS) {
    const raw = env[envKey];
    if (raw === undefined) {
      continue;
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    if (!isValidDomainId(trimmed)) {
      throw new EnterpriseAppConfigError(
        'INVALID_DOMAIN_ID',
        `Invalid domain identifier in ${envKey}: must match /^[a-z][a-z0-9-]{1,31}$/`,
        'domainId',
      );
    }
    return { value: trimmed, source: 'env', matchedKey: envKey };
  }

  if (domainExtension?.domainId !== undefined) {
    const candidate =
      typeof domainExtension.domainId === 'string' ? domainExtension.domainId.trim() : '';
    if (!isValidDomainId(candidate)) {
      throw new EnterpriseAppConfigError(
        'INVALID_DOMAIN_ID',
        'domainExtension.domainId must match /^[a-z][a-z0-9-]{1,31}$/',
        'domainId',
      );
    }
    return { value: candidate, source: 'domain', matchedKey: 'domainExtension.domainId' };
  }

  if (domainManifest?.domainId !== undefined) {
    const candidate =
      typeof domainManifest.domainId === 'string' ? domainManifest.domainId.trim() : '';
    if (!isValidDomainId(candidate)) {
      throw new EnterpriseAppConfigError(
        'INVALID_DOMAIN_ID',
        'domainManifest.domainId must match /^[a-z][a-z0-9-]{1,31}$/',
        'domainId',
      );
    }
    return { value: candidate, source: 'domain', matchedKey: 'domainManifest.domainId' };
  }

  throw new EnterpriseAppConfigError(
    'MISSING_DOMAIN_ID',
    'Missing required domainId: provide explicit.domainId, APP_DOMAIN_ID/BI_DOMAIN, or domain metadata',
    'domainId',
  );
}

function resolveAppEnv(
  explicit: EnterpriseAppConfigOverride | undefined,
  env: Readonly<Record<string, string | undefined>>,
): ConfigResolutionEntry<EnterpriseAppEnv> {
  if (explicit?.env !== undefined) {
    const normalized = normalizeEnterpriseAppEnv(explicit.env);
    if (!normalized) {
      throw new EnterpriseAppConfigError(
        'INVALID_ENV',
        `explicit.env must be one of: ${ENTERPRISE_APP_ENVS.join(', ')}`,
        'env',
      );
    }
    return { value: normalized, source: 'explicit', matchedKey: 'explicit.env' };
  }

  for (const envKey of APP_ENV_VARS) {
    const raw = env[envKey];
    if (raw === undefined) {
      continue;
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    const normalized = normalizeEnterpriseAppEnv(trimmed);
    if (!normalized) {
      throw new EnterpriseAppConfigError(
        'INVALID_ENV_VALUE',
        `Invalid environment in ${envKey}: expected one of ${ENTERPRISE_APP_ENVS.join(', ')}`,
        'env',
      );
    }
    return { value: normalized, source: 'env', matchedKey: envKey };
  }

  return { value: 'development', source: 'default', matchedKey: 'default' };
}

function resolveFeatureFlag(
  flag: EnterpriseAppFeatureFlagName,
  options: {
    readonly explicit?: EnterpriseAppConfigOverride;
    readonly legacyExplicitAiEnabled?: boolean;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly domainExtension?: DomainDeclarativeAppConfig;
    readonly domainManifest?: DomainDeclarativeAppConfig;
    readonly defaultValue: boolean;
  },
): ConfigResolutionEntry<boolean> {
  const fromExplicit = readExplicitFeatureFlag(
    options.explicit?.features,
    flag,
    'explicit.features',
  );
  if (fromExplicit !== undefined) {
    return {
      value: fromExplicit.value,
      source: 'explicit',
      matchedKey: fromExplicit.matchedKey,
    };
  }
  if (flag === 'ai' && options.legacyExplicitAiEnabled !== undefined) {
    if (typeof options.legacyExplicitAiEnabled !== 'boolean') {
      throw new EnterpriseAppConfigError(
        'INVALID_FEATURE_FLAG',
        'options.aiEnabled must be a boolean',
        'features.ai',
      );
    }
    return {
      value: options.legacyExplicitAiEnabled,
      source: 'explicit',
      matchedKey: 'options.aiEnabled',
    };
  }

  for (const envKey of FEATURE_FLAG_ENV_VARS[flag]) {
    const parsed = parseStrictOptionalBooleanEnv(options.env[envKey], envKey, `features.${flag}`);
    if (parsed !== undefined) {
      return { value: parsed, source: 'env', matchedKey: envKey };
    }
  }

  const fromDomainExt = readExplicitFeatureFlag(
    options.domainExtension?.features,
    flag,
    'domainExtension.features',
  );
  if (fromDomainExt !== undefined) {
    return {
      value: fromDomainExt.value,
      source: 'domain',
      matchedKey: fromDomainExt.matchedKey,
    };
  }
  if (flag === 'ai' && options.domainExtension?.aiEnabled !== undefined) {
    if (typeof options.domainExtension.aiEnabled !== 'boolean') {
      throw new EnterpriseAppConfigError(
        'INVALID_FEATURE_FLAG',
        'domainExtension.aiEnabled must be a boolean',
        'features.ai',
      );
    }
    return {
      value: options.domainExtension.aiEnabled,
      source: 'domain',
      matchedKey: 'domainExtension.aiEnabled',
    };
  }

  const fromDomainManifest = readExplicitFeatureFlag(
    options.domainManifest?.features,
    flag,
    'domainManifest.features',
  );
  if (fromDomainManifest !== undefined) {
    return {
      value: fromDomainManifest.value,
      source: 'domain',
      matchedKey: fromDomainManifest.matchedKey,
    };
  }
  if (flag === 'ai' && options.domainManifest?.aiEnabled !== undefined) {
    if (typeof options.domainManifest.aiEnabled !== 'boolean') {
      throw new EnterpriseAppConfigError(
        'INVALID_FEATURE_FLAG',
        'domainManifest.aiEnabled must be a boolean',
        'features.ai',
      );
    }
    return {
      value: options.domainManifest.aiEnabled,
      source: 'domain',
      matchedKey: 'domainManifest.aiEnabled',
    };
  }

  return { value: options.defaultValue, source: 'default', matchedKey: 'default' };
}

function resolveProviderSlot<TId extends string>(
  slot: keyof EnterpriseAppProvidersConfig,
  options: {
    readonly explicit?: EnterpriseAppConfigOverride;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly domainExtension?: DomainDeclarativeAppConfig;
    readonly domainManifest?: DomainDeclarativeAppConfig;
    readonly defaultValue: TId;
  },
): ConfigResolutionEntry<TId> {
  const fieldPath = `providers.${slot}`;

  const explicitRaw = options.explicit?.providers?.[slot];
  if (explicitRaw !== undefined) {
    const normalized = normalizeProviderId(explicitRaw);
    if (!normalized) {
      throw new EnterpriseAppConfigError(
        'INVALID_PROVIDER_ID',
        `explicit.${fieldPath} must be a valid lowercase provider identifier`,
        fieldPath,
      );
    }
    return {
      value: normalized as TId,
      source: 'explicit',
      matchedKey: `explicit.${fieldPath}`,
    };
  }

  for (const envKey of PROVIDER_ENV_VARS[slot]) {
    const raw = options.env[envKey];
    if (raw === undefined) {
      continue;
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    const normalized = normalizeProviderId(trimmed);
    if (!normalized) {
      throw new EnterpriseAppConfigError(
        'INVALID_ENV_VALUE',
        `Invalid provider identifier in ${envKey}: must match lowercase provider ID pattern`,
        fieldPath,
      );
    }
    return { value: normalized as TId, source: 'env', matchedKey: envKey };
  }

  const domainExtRaw = options.domainExtension?.providers?.[slot];
  if (domainExtRaw !== undefined) {
    const normalized = normalizeProviderId(domainExtRaw);
    if (!normalized) {
      throw new EnterpriseAppConfigError(
        'INVALID_PROVIDER_ID',
        `domainExtension.${fieldPath} must be a valid lowercase provider identifier`,
        fieldPath,
      );
    }
    return {
      value: normalized as TId,
      source: 'domain',
      matchedKey: `domainExtension.${fieldPath}`,
    };
  }

  const domainManifestRaw = options.domainManifest?.providers?.[slot];
  if (domainManifestRaw !== undefined) {
    const normalized = normalizeProviderId(domainManifestRaw);
    if (!normalized) {
      throw new EnterpriseAppConfigError(
        'INVALID_PROVIDER_ID',
        `domainManifest.${fieldPath} must be a valid lowercase provider identifier`,
        fieldPath,
      );
    }
    return {
      value: normalized as TId,
      source: 'domain',
      matchedKey: `domainManifest.${fieldPath}`,
    };
  }

  return { value: options.defaultValue, source: 'default', matchedKey: 'default' };
}

function stripUndefinedEntries<T extends object>(obj: T | undefined): Partial<T> {
  if (!obj) {
    return {};
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out as Partial<T>;
}

function mergeExplicitOverrides(
  explicit: EnterpriseAppConfigOverride | undefined,
  appConfig: EnterpriseAppConfigOverride | undefined,
): EnterpriseAppConfigOverride | undefined {
  if (!explicit && !appConfig) {
    return undefined;
  }
  if (!explicit) {
    return appConfig;
  }
  if (!appConfig) {
    return explicit;
  }
  let mergedFeatures: PartialEnterpriseAppFeatureFlags | undefined;
  if (appConfig.features || explicit.features) {
    const baseFeatures = stripUndefinedEntries(appConfig.features);
    const overrideFeatures = stripUndefinedEntries(explicit.features);
    if (overrideFeatures.aiEnabled !== undefined && overrideFeatures.ai === undefined) {
      delete (baseFeatures as Record<string, unknown>).ai;
    }
    mergedFeatures = {
      ...baseFeatures,
      ...overrideFeatures,
    };
  }
  const mergedProviders =
    appConfig.providers || explicit.providers
      ? {
          ...stripUndefinedEntries(appConfig.providers),
          ...stripUndefinedEntries(explicit.providers),
        }
      : undefined;
  return {
    ...(appConfig.domainId !== undefined ? { domainId: appConfig.domainId } : {}),
    ...(explicit.domainId !== undefined ? { domainId: explicit.domainId } : {}),
    ...(appConfig.env !== undefined ? { env: appConfig.env } : {}),
    ...(explicit.env !== undefined ? { env: explicit.env } : {}),
    ...(mergedFeatures !== undefined ? { features: mergedFeatures } : {}),
    ...(mergedProviders !== undefined ? { providers: mergedProviders } : {}),
  };
}

export function resolveEnterpriseAppConfig(
  options: ResolveEnterpriseAppConfigOptions = {},
): ResolvedEnterpriseAppConfig {
  const env = options.env ?? process.env;
  const explicit = mergeExplicitOverrides(options.explicit, options.appConfig);
  const { domainExtension, domainManifest } = options;

  const domainIdEntry = resolveDomainId(explicit, env, domainExtension, domainManifest);
  const envEntry = resolveAppEnv(explicit, env);

  const defaultAnalytics = resolveDefaultAnalyticsFlag(domainExtension, domainManifest);
  const featureDefaults: EnterpriseAppFeatureFlags = {
    ...DEFAULT_ENTERPRISE_APP_FEATURE_FLAGS,
    analytics: defaultAnalytics,
  };

  const featureEntries = {} as Record<
    EnterpriseAppFeatureFlagName,
    ConfigResolutionEntry<boolean>
  >;
  const features = {} as Record<EnterpriseAppFeatureFlagName, boolean>;

  for (const flag of ENTERPRISE_APP_FEATURE_FLAG_NAMES) {
    const entry = resolveFeatureFlag(flag, {
      explicit,
      legacyExplicitAiEnabled: options.aiEnabled,
      env,
      domainExtension,
      domainManifest,
      defaultValue: featureDefaults[flag],
    });
    featureEntries[flag] = Object.freeze(entry);
    features[flag] = entry.value;
  }

  const ssoEntry = Object.freeze(
    resolveProviderSlot<AuthProviderId>('sso', {
      explicit,
      env,
      domainExtension,
      domainManifest,
      defaultValue: DEFAULT_ENTERPRISE_APP_PROVIDERS_CONFIG.sso,
    }),
  );
  const storageEntry = Object.freeze(
    resolveProviderSlot<StorageProviderId>('storage', {
      explicit,
      env,
      domainExtension,
      domainManifest,
      defaultValue: DEFAULT_ENTERPRISE_APP_PROVIDERS_CONFIG.storage,
    }),
  );
  const notificationsEntry = Object.freeze(
    resolveProviderSlot<NotificationProviderId>('notifications', {
      explicit,
      env,
      domainExtension,
      domainManifest,
      defaultValue: DEFAULT_ENTERPRISE_APP_PROVIDERS_CONFIG.notifications,
    }),
  );

  const config: EnterpriseAppConfig = Object.freeze({
    domainId: domainIdEntry.value,
    env: envEntry.value,
    features: Object.freeze({ ...features } as EnterpriseAppFeatureFlags),
    providers: Object.freeze({
      sso: ssoEntry.value,
      storage: storageEntry.value,
      notifications: notificationsEntry.value,
    }),
  });

  try {
    assertValidEnterpriseAppConfig(config);
  } catch (err) {
    throw new EnterpriseAppConfigError(
      'INVALID_CONFIG',
      err instanceof Error ? err.message : 'EnterpriseAppConfig failed schema validation',
    );
  }

  const sources: EnterpriseAppConfigSources = Object.freeze({
    domainId: Object.freeze(domainIdEntry),
    env: Object.freeze(envEntry),
    features: Object.freeze({ ...featureEntries }),
    providers: Object.freeze({
      sso: ssoEntry,
      storage: storageEntry,
      notifications: notificationsEntry,
    }),
  });

  const enabledFeatures = Object.freeze(
    ENTERPRISE_APP_FEATURE_FLAG_NAMES.filter((flag) => config.features[flag]),
  );
  const disabledFeatures = Object.freeze(
    ENTERPRISE_APP_FEATURE_FLAG_NAMES.filter((flag) => !config.features[flag]),
  );

  const diagnostics: EnterpriseAppConfigDiagnostics = Object.freeze({
    domainId: config.domainId,
    domainIdSource: sources.domainId.source,
    env: config.env,
    envSource: sources.env.source,
    features: config.features,
    providers: config.providers,
    enabledFeatures,
    disabledFeatures,
    sources,
  });

  return Object.freeze({ config, sources, diagnostics });
}

export function formatEnterpriseAppConfigDiagnostics(
  resolved: ResolvedEnterpriseAppConfig,
): string {
  const { diagnostics } = resolved;
  const payload = {
    domainId: diagnostics.domainId,
    domainIdSource: diagnostics.domainIdSource,
    env: diagnostics.env,
    envSource: diagnostics.envSource,
    providers: diagnostics.providers,
    enabledFeatures: diagnostics.enabledFeatures,
    disabledFeatures: diagnostics.disabledFeatures,
  };
  return redactConfigDiagnosticText(JSON.stringify(payload));
}

export function resolveAiEnabledFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): boolean | undefined {
  for (const key of FEATURE_FLAG_ENV_VARS.ai) {
    const parsed = parseOptionalBooleanEnv(env[key]);
    if (parsed !== undefined) {
      return parsed;
    }
  }
  return undefined;
}

export function resolvePlatformAiEnabled(input: {
  readonly aiEnabled?: boolean;
  readonly appConfig?: EnterpriseAppConfigOverride;
  readonly domainExtension?: DomainDeclarativeAppConfig;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly lakeRoot?: string;
}): boolean {
  const env = input.env ?? {};
  const entry = resolveFeatureFlag('ai', {
    explicit: input.appConfig,
    legacyExplicitAiEnabled: input.aiEnabled,
    env,
    domainExtension: input.domainExtension,
    defaultValue: DEFAULT_ENTERPRISE_APP_FEATURE_FLAGS.ai,
  });
  return entry.value;
}

export function isFeatureEnabled(
  configOrFlags: EnterpriseAppConfig | EnterpriseAppFeatureFlags,
  flag: EnterpriseAppFeatureFlagName,
): boolean {
  const flags = 'features' in configOrFlags ? configOrFlags.features : configOrFlags;
  return flags[flag] === true;
}

export function isRouteGroupEnabled(
  configOrFlags: EnterpriseAppConfig | EnterpriseAppFeatureFlags,
  routeGroup: EnterpriseAppRouteGroup,
): boolean {
  const requiredFlag = ROUTE_FEATURE_REQUIREMENTS[routeGroup];
  return isFeatureEnabled(configOrFlags, requiredFlag);
}
