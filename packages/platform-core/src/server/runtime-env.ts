/**
 * Resolves the canonical runtime environment label (e.g. "preview", "prod", "development")
 * used for structured logs, telemetry, and error tracking.
 */
export function resolveRuntimeEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const candidates = [env.APP_ENV, env.BI_ENV, env.SENTRY_ENVIRONMENT, env.NODE_ENV];
  for (const raw of candidates) {
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
  }
  return 'development';
}
