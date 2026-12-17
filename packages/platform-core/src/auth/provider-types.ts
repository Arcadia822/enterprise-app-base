import type { AuthUserIdentity, FeishuH5LoginFlow, IdentityOrgProvider } from '@local-bi/contracts';
import type { UpstreamTokenRecord } from './session-store.ts';

export interface AuthExchangeResult {
  readonly user: AuthUserIdentity;
  readonly upstreamTokens?: Omit<UpstreamTokenRecord, 'tokenVersion'>;
}

export interface AuthCodeExchangeOptions {
  readonly flow?: FeishuH5LoginFlow;
  readonly allowOidcFallback?: boolean;
  readonly expectedNonce?: string;
}

export interface ServerIdentityOrgProvider extends IdentityOrgProvider {
  exchangeAuthCodeForSession(
    code: string,
    redirectUri?: string,
    codeVerifier?: string,
    options?: AuthCodeExchangeOptions,
  ): Promise<AuthExchangeResult>;
}
