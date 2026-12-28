import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  EnterpriseAppConfigError,
  FEATURE_FLAG_ENV_VARS,
  formatEnterpriseAppConfigDiagnostics,
  isFeatureEnabled,
  isRouteGroupEnabled,
  parseOptionalBooleanEnv,
  PROVIDER_ENV_VARS,
  redactConfigDiagnosticText,
  resolveAiEnabledFromEnv,
  resolveEnterpriseAppConfig,
  resolvePlatformAiEnabled,
  ROUTE_FEATURE_REQUIREMENTS,
} from '../src/config/index.ts';

describe('EnterpriseAppConfig resolution & precedence', () => {
  test('enforces deterministic precedence: explicit > env > domainExtension > domainManifest > defaults', () => {
    const resolved = resolveEnterpriseAppConfig({
      explicit: {
        domainId: 'explicit-app',
        env: 'production',
        features: {
          ai: false,
          privacyMask: true,
        },
        providers: {
          sso: 'okta',
        },
      },
      env: {
        APP_DOMAIN_ID: 'env-app',
        APP_ENV: 'preview',
        APP_FEATURE_AI: 'true',
        APP_FEATURE_REPORTS: 'false',
        APP_FEATURE_DCDN: 'true',
        APP_PROVIDER_SSO: 'oidc',
        OBJECT_STORAGE_DRIVER: 's3',
        NOTIFICATION_PROVIDER: 'resend',
      },
      domainExtension: {
        domainId: 'ext-app',
        features: {
          ai: true,
          reports: true,
          savedViews: false,
          notifications: true,
        },
        providers: {
          sso: 'feishu',
          storage: 'oss',
          notifications: 'feishu',
        },
      },
      domainManifest: {
        domainId: 'manifest-app',
        features: {
          savedViews: true,
          orgDirectory: false,
          permissions: false,
        },
        providers: {
          sso: 'mock',
          storage: 'memory',
          notifications: 'console',
        },
      },
    });

    assert.equal(resolved.config.domainId, 'explicit-app');
    assert.equal(resolved.sources.domainId.source, 'explicit');

    assert.equal(resolved.config.env, 'production');
    assert.equal(resolved.sources.env.source, 'explicit');

    assert.equal(resolved.config.features.ai, false);
    assert.equal(resolved.sources.features.ai.source, 'explicit');

    assert.equal(resolved.config.features.privacyMask, true);
    assert.equal(resolved.sources.features.privacyMask.source, 'explicit');

    assert.equal(resolved.config.features.reports, false);
    assert.equal(resolved.sources.features.reports.source, 'env');
    assert.equal(resolved.sources.features.reports.matchedKey, 'APP_FEATURE_REPORTS');

    assert.equal(resolved.config.features.dcdn, true);
    assert.equal(resolved.sources.features.dcdn.source, 'env');

    assert.equal(resolved.config.features.savedViews, false);
    assert.equal(resolved.sources.features.savedViews.source, 'domain');
    assert.equal(
      resolved.sources.features.savedViews.matchedKey,
      'domainExtension.features.savedViews',
    );

    assert.equal(resolved.config.features.notifications, true);
    assert.equal(resolved.sources.features.notifications.source, 'domain');

    assert.equal(resolved.config.features.orgDirectory, false);
    assert.equal(resolved.sources.features.orgDirectory.source, 'domain');
    assert.equal(
      resolved.sources.features.orgDirectory.matchedKey,
      'domainManifest.features.orgDirectory',
    );

    assert.equal(resolved.config.features.permissions, false);
    assert.equal(resolved.sources.features.permissions.source, 'domain');

    assert.equal(resolved.config.features.analytics, false);
    assert.equal(resolved.sources.features.analytics.source, 'default');

    assert.equal(resolved.config.providers.sso, 'okta');
    assert.equal(resolved.sources.providers.sso.source, 'explicit');

    assert.equal(resolved.config.providers.storage, 's3');
    assert.equal(resolved.sources.providers.storage.source, 'env');
    assert.equal(resolved.sources.providers.storage.matchedKey, 'OBJECT_STORAGE_DRIVER');

    assert.equal(resolved.config.providers.notifications, 'resend');
    assert.equal(resolved.sources.providers.notifications.source, 'env');
    assert.equal(resolved.sources.providers.notifications.matchedKey, 'NOTIFICATION_PROVIDER');
  });

  test('defaults analytics=true for BI domains with slices and analytics=false for non-BI OLTP domains', () => {
    const biResolved = resolveEnterpriseAppConfig({
      env: {},
      domainExtension: {
        domainId: 'sales-bi',
        slices: [{ name: 'kpi_summary' }],
        columnWhitelists: { kpi_summary: { region: { col: 'region', duckdbType: 'VARCHAR' } } },
      },
    });
    assert.equal(biResolved.config.features.analytics, true);
    assert.equal(biResolved.sources.features.analytics.source, 'default');

    const oltpResolved = resolveEnterpriseAppConfig({
      env: {},
      domainExtension: {
        domainId: 'crm-oltp',
      },
    });
    assert.equal(oltpResolved.config.features.analytics, false);
    assert.equal(oltpResolved.sources.features.analytics.source, 'default');

    const manifestWithSlices = resolveEnterpriseAppConfig({
      env: {},
      domainManifest: {
        domainId: 'ops-bi',
        slices: ['daily_metrics'],
      },
    });
    assert.equal(manifestWithSlices.config.features.analytics, true);

    const manifestNoSlices = resolveEnterpriseAppConfig({
      env: {},
      domainManifest: {
        domainId: 'ticket-app',
        slices: [],
      },
    });
    assert.equal(manifestNoSlices.config.features.analytics, false);
  });

  test('supports legacy env and option aliases while canonical keys win', () => {
    const fromLegacy = resolveEnterpriseAppConfig({
      env: {
        BI_DOMAIN: 'legacy-app',
        VERCEL_ENV: 'preview',
        PLATFORM_AI_ENABLED: '0',
        REPORT_SCHEDULER_ENABLED: 'false',
        DCDN_EDGE_CACHE_ENABLED: '1',
        AUTH_PROVIDER: 'feishu',
        OBJECT_STORAGE_DRIVER: 'tos',
        NOTIFICATION_PROVIDER: 'console',
      },
    });
    assert.equal(fromLegacy.config.domainId, 'legacy-app');
    assert.equal(fromLegacy.config.env, 'preview');
    assert.equal(fromLegacy.config.features.ai, false);
    assert.equal(fromLegacy.config.features.reports, false);
    assert.equal(fromLegacy.config.features.dcdn, true);
    assert.equal(fromLegacy.config.providers.sso, 'feishu');
    assert.equal(fromLegacy.config.providers.storage, 'tos');
    assert.equal(fromLegacy.config.providers.notifications, 'console');

    const canonicalBeatsLegacy = resolveEnterpriseAppConfig({
      env: {
        APP_DOMAIN_ID: 'canonical-app',
        BI_DOMAIN: 'legacy-app',
        APP_FEATURE_AI: 'true',
        PLATFORM_AI_ENABLED: 'false',
        AI_ENABLED: 'false',
        APP_PROVIDER_SSO: 'oidc',
        AUTH_PROVIDER: 'mock',
        APP_PROVIDER_STORAGE: 'oss',
        OBJECT_STORAGE_DRIVER: 'local',
        APP_PROVIDER_NOTIFICATIONS: 'smtp',
        NOTIFICATION_PROVIDER: 'noop',
      },
    });
    assert.equal(canonicalBeatsLegacy.config.domainId, 'canonical-app');
    assert.equal(canonicalBeatsLegacy.config.features.ai, true);
    assert.equal(canonicalBeatsLegacy.config.providers.sso, 'oidc');
    assert.equal(canonicalBeatsLegacy.config.providers.storage, 'oss');
    assert.equal(canonicalBeatsLegacy.config.providers.notifications, 'smtp');

    const legacyAiOption = resolveEnterpriseAppConfig({
      domainManifest: { domainId: 'opt-app', aiEnabled: true },
      aiEnabled: false,
      env: { APP_FEATURE_AI: 'true' },
    });
    assert.equal(legacyAiOption.config.features.ai, false);
    assert.equal(legacyAiOption.sources.features.ai.matchedKey, 'options.aiEnabled');
  });

  test('fails closed on missing domainId, invalid booleans, invalid env, or invalid provider IDs without leaking secrets', () => {
    assert.throws(
      () => resolveEnterpriseAppConfig({ env: {} }),
      (err: unknown) =>
        err instanceof EnterpriseAppConfigError && err.code === 'MISSING_DOMAIN_ID',
    );

    const leakedSecret = 'sk-super-secret-live-token-9876543210';
    assert.throws(
      () =>
        resolveEnterpriseAppConfig({
          domainManifest: { domainId: 'safe-app' },
          env: { APP_FEATURE_AI: leakedSecret },
        }),
      (err: unknown) => {
        assert.ok(err instanceof EnterpriseAppConfigError);
        assert.equal(err.code, 'INVALID_ENV_VALUE');
        assert.equal(err.message.includes(leakedSecret), false);
        assert.equal(err.message.includes('APP_FEATURE_AI'), true);
        return true;
      },
    );

    assert.throws(
      () =>
        resolveEnterpriseAppConfig({
          domainManifest: { domainId: 'safe-app' },
          env: { AUTH_PROVIDER: '__proto__' },
        }),
      (err: unknown) =>
        err instanceof EnterpriseAppConfigError && err.code === 'INVALID_ENV_VALUE',
    );

    assert.throws(
      () =>
        resolveEnterpriseAppConfig({
          domainManifest: { domainId: 'safe-app' },
          env: { APP_ENV: 'staging-invalid' },
        }),
      (err: unknown) =>
        err instanceof EnterpriseAppConfigError && err.code === 'INVALID_ENV_VALUE',
    );

    assert.throws(
      () =>
        resolveEnterpriseAppConfig({
          domainManifest: { domainId: 'safe-app' },
          env: {},
          explicit: {
            providers: { storage: 'constructor' },
          },
        }),
      (err: unknown) =>
        err instanceof EnterpriseAppConfigError && err.code === 'INVALID_PROVIDER_ID',
    );
  });

  test('redaction helper and diagnostics scrub URLs, tokens, DSNs, and sensitive key-value pairs', () => {
    const raw =
      'Failed connect postgres://admin:TopSecret123@db.internal:5432/app?token=abc123&api_key=xyz ' +
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secret.sig ' +
      'key=sk-prod-1234567890abcdef op://vault/item/pass\npassword=my_secret_pw';
    const redacted = redactConfigDiagnosticText(raw);

    assert.equal(redacted.includes('TopSecret123'), false);
    assert.equal(redacted.includes('abc123'), false);
    assert.equal(redacted.includes('xyz'), false);
    assert.equal(redacted.includes('eyJhbGciOiJIUzI1NiJ9'), false);
    assert.equal(redacted.includes('sk-prod-1234567890abcdef'), false);
    assert.equal(redacted.includes('vault/item/pass'), false);
    assert.equal(redacted.includes('my_secret_pw'), false);
    assert.equal(redacted.includes('\n'), false);

    const resolved = resolveEnterpriseAppConfig({
      domainManifest: { domainId: 'diag-app' },
      env: {
        AUTH_PROVIDER: 'oidc',
        OIDC_CLIENT_SECRET: 'super-secret-oidc-value',
        RESEND_API_KEY: 're_super_secret_1234567890',
        DATABASE_URL: 'postgres://user:pass@localhost/db',
      },
    });
    const diagJson = formatEnterpriseAppConfigDiagnostics(resolved);
    assert.equal(diagJson.includes('super-secret-oidc-value'), false);
    assert.equal(diagJson.includes('re_super_secret_1234567890'), false);
    assert.equal(diagJson.includes('postgres://'), false);
    const parsed = JSON.parse(diagJson) as {
      domainId: string;
      providers: { sso: string };
      enabledFeatures: string[];
      disabledFeatures: string[];
    };
    assert.equal(parsed.domainId, 'diag-app');
    assert.equal(parsed.providers.sso, 'oidc');
    assert.ok(parsed.enabledFeatures.includes('ai'));
    assert.ok(parsed.disabledFeatures.includes('dcdn'));
  });

  test('compatibility helpers and route feature gate checks stay aligned', () => {
    assert.equal(parseOptionalBooleanEnv('YES'), true);
    assert.equal(parseOptionalBooleanEnv('off'), false);
    assert.equal(parseOptionalBooleanEnv('unknown'), undefined);

    assert.equal(resolveAiEnabledFromEnv({ AI_ENABLED: 'false' }), false);
    assert.equal(
      resolveAiEnabledFromEnv({ PLATFORM_AI_ENABLED: 'true', AI_ENABLED: 'false' }),
      true,
    );
    assert.equal(
      resolveAiEnabledFromEnv({ APP_FEATURE_AI: '0', PLATFORM_AI_ENABLED: '1' }),
      false,
    );

    assert.equal(
      resolvePlatformAiEnabled({
        domainExtension: { domainId: 'no-ai', features: { aiEnabled: false } },
      }),
      false,
    );
    assert.equal(
      resolvePlatformAiEnabled({
        aiEnabled: true,
        domainExtension: { domainId: 'no-ai', aiEnabled: false },
      }),
      true,
    );

    const resolved = resolveEnterpriseAppConfig({
      domainManifest: { domainId: 'gate-app' },
      env: { APP_FEATURE_AI: 'false', APP_FEATURE_REPORTS: 'false', APP_FEATURE_DCDN: 'true' },
    });
    assert.equal(isFeatureEnabled(resolved.config, 'ai'), false);
    assert.equal(isFeatureEnabled(resolved.config.features, 'dcdn'), true);
    assert.equal(isRouteGroupEnabled(resolved.config, 'mcp'), false);
    assert.equal(isRouteGroupEnabled(resolved.config, 'reports'), false);
    assert.equal(isRouteGroupEnabled(resolved.config, 'dcdn'), true);
    assert.equal(isRouteGroupEnabled(resolved.config, 'permissions'), true);
    assert.equal(ROUTE_FEATURE_REQUIREMENTS.mcp, 'ai');
    assert.ok(FEATURE_FLAG_ENV_VARS.ai.includes('APP_FEATURE_AI'));
    assert.ok(PROVIDER_ENV_VARS.storage.includes('OBJECT_STORAGE_DRIVER'));
  });

  test('explicit + appConfig merge strips undefined, preserves explicit.aiEnabled precedence, redacts JSON secrets, and handles null columnWhitelists', () => {
    const merged = resolveEnterpriseAppConfig({
      domainManifest: { domainId: 'merge-app' },
      env: { APP_FEATURE_AI: 'true', AUTH_PROVIDER: 'feishu' },
      appConfig: {
        features: { ai: true, reports: false },
        providers: { sso: 'oidc' },
      },
      explicit: {
        features: {
          ai: undefined,
          aiEnabled: false,
          reports: undefined,
        },
        providers: {
          sso: undefined,
        },
      },
    });
    assert.equal(merged.config.features.ai, false);
    assert.equal(merged.config.features.reports, false);
    assert.equal(merged.config.providers.sso, 'oidc');

    const jsonSecretBody =
      '{"password":"my-json-password","api_key":"opaque-json-key-999","client_secret":"opaque-secret","ok":false}';
    const redactedJson = redactConfigDiagnosticText(jsonSecretBody);
    assert.equal(redactedJson.includes('my-json-password'), false);
    assert.equal(redactedJson.includes('opaque-json-key-999'), false);
    assert.equal(redactedJson.includes('opaque-secret'), false);
    assert.equal(redactedJson.includes('"ok":false'), true);

    // Linear-time ReDoS regression guard on 64 KiB repetitive input
    const largeInput = 'a'.repeat(65_536);
    const startMs = performance.now();
    const redactedLarge = redactConfigDiagnosticText(largeInput);
    const elapsedMs = performance.now() - startMs;
    assert.equal(redactedLarge.length, 65_536);
    assert.ok(elapsedMs < 100, `redactConfigDiagnosticText took ${elapsedMs.toFixed(2)}ms on 64 KiB`);

    const nullWhitelists = resolveEnterpriseAppConfig({
      env: {},
      domainExtension: {
        domainId: 'null-wl-app',
        slices: [{ name: 's1' }],
        columnWhitelists: null as unknown as Readonly<Record<string, unknown>>,
      },
    });
    assert.equal(nullWhitelists.config.features.analytics, false);
  });
});
