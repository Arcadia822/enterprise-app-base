import type { ApiDomainExtension } from '@local-bi/contracts';

/**
 * Compile-time bundled API domain registry.
 * In local dev/test mode this object is empty and `domain-registry.ts` auto-discovers
 * domains dynamically from `domains/<dir>/domain.manifest.json` (preferring the first
 * non-template business domain and falling back to `'template-demo'`).
 * Build-time bundlers may replace this module with a target domain discovered at
 * compile time so read-only serverless runtimes require zero filesystem access to `domains/`.
 */
export const BUNDLED_DEFAULT_DOMAIN_ID: string | null = null;
export const BUNDLED_API_DOMAINS: Readonly<Record<string, ApiDomainExtension>> = {};
