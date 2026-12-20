import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { AuthProviderId } from '@local-bi/contracts';

const CONTROL_OR_BACKSLASH_PATTERN = /[\u0000-\u001f\u007f\\]/;
const DEFAULT_OAUTH_TX_TTL_MS = 300_000;
const DUMMY_ORIGIN = 'http://localhost.invalid';

export function generateCodeVerifier(): string {
  return randomBytes(32).toString('base64url');
}

export function generateOidcNonce(): string {
  return randomBytes(24).toString('base64url');
}

export function deriveCodeChallengeS256(verifier: string): string {
  return createHash('sha256').update(verifier, 'utf8').digest('base64url');
}

export function sanitizeReturnTo(raw?: string | null): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) {
    return '/';
  }
  if (CONTROL_OR_BACKSLASH_PATTERN.test(raw)) {
    return '/';
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return '/';
  }

  if (CONTROL_OR_BACKSLASH_PATTERN.test(decoded)) {
    return '/';
  }

  if (!raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) {
    return '/';
  }
  if (!decoded.startsWith('/') || decoded.startsWith('//') || decoded.startsWith('/\\')) {
    return '/';
  }

  try {
    const parsedRaw = new URL(raw, DUMMY_ORIGIN);
    const parsedDecoded = new URL(decoded, DUMMY_ORIGIN);
    if (parsedRaw.origin !== DUMMY_ORIGIN || parsedDecoded.origin !== DUMMY_ORIGIN) {
      return '/';
    }
    if (
      !parsedRaw.pathname.startsWith('/') ||
      parsedRaw.pathname.startsWith('//') ||
      !parsedDecoded.pathname.startsWith('/') ||
      parsedDecoded.pathname.startsWith('//')
    ) {
      return '/';
    }
    return `${parsedRaw.pathname}${parsedRaw.search}${parsedRaw.hash}`;
  } catch {
    return '/';
  }
}

export interface CreateOAuthTransactionInput {
  readonly providerId: AuthProviderId;
  readonly returnTo: string;
  readonly codeVerifier: string;
  readonly codeChallenge: string;
  readonly redirectUri: string;
  readonly nonce?: string;
  readonly personaId?: string;
  readonly nowMs?: number;
  readonly ttlMs?: number;
}

export interface CreatedOAuthTransaction {
  readonly state: string;
  readonly bindToken: string;
  readonly expiresAtMs: number;
}

export interface OAuthTransaction {
  readonly state: string;
  readonly providerId: AuthProviderId;
  readonly returnTo: string;
  readonly codeVerifier: string;
  readonly codeChallenge: string;
  readonly redirectUri: string;
  readonly nonce?: string;
  readonly personaId?: string;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
}

export interface PersistedOAuthTransactionRecord extends OAuthTransaction {
  readonly bindTokenHash: string;
}

interface StoredOAuthTransaction extends OAuthTransaction {
  readonly bindTokenHash: Buffer;
  consumed: boolean;
}

export interface OAuthTransactionStore {
  create(
    input: CreateOAuthTransactionInput,
  ): CreatedOAuthTransaction | Promise<CreatedOAuthTransaction>;
  consume(
    state: string,
    bindToken: string,
    nowMs?: number,
  ): OAuthTransaction | null | Promise<OAuthTransaction | null>;
}

export interface OAuthTransactionBackingStore {
  createOAuthTransaction(record: PersistedOAuthTransactionRecord, nowMs?: number): Promise<void>;
  consumeOAuthTransaction(
    state: string,
    bindTokenHash: string,
    nowMs?: number,
  ): Promise<OAuthTransaction | null>;
}

function sha256Buffer(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

export function hashOAuthBindToken(bindToken: string): string {
  return createHash('sha256').update(bindToken, 'utf8').digest('hex');
}

export class ControlPlaneOAuthTransactionStore implements OAuthTransactionStore {
  private readonly store: OAuthTransactionBackingStore;

  constructor(store: OAuthTransactionBackingStore) {
    this.store = store;
  }

  async create(input: CreateOAuthTransactionInput): Promise<CreatedOAuthTransaction> {
    const nowMs = input.nowMs ?? Date.now();
    const ttlMs = input.ttlMs ?? DEFAULT_OAUTH_TX_TTL_MS;
    const state = randomBytes(32).toString('base64url');
    const bindToken = randomBytes(32).toString('base64url');
    const expiresAtMs = nowMs + ttlMs;

    await this.store.createOAuthTransaction(
      {
        state,
        providerId: input.providerId,
        returnTo: sanitizeReturnTo(input.returnTo),
        codeVerifier: input.codeVerifier,
        codeChallenge: input.codeChallenge,
        redirectUri: input.redirectUri,
        ...(input.nonce !== undefined ? { nonce: input.nonce } : {}),
        ...(input.personaId !== undefined ? { personaId: input.personaId } : {}),
        createdAtMs: nowMs,
        expiresAtMs,
        bindTokenHash: hashOAuthBindToken(bindToken),
      },
      nowMs,
    );

    return {
      state,
      bindToken,
      expiresAtMs,
    };
  }

  async consume(
    state: string,
    bindToken: string,
    nowMs: number = Date.now(),
  ): Promise<OAuthTransaction | null> {
    if (!state || !bindToken) {
      return null;
    }
    return this.store.consumeOAuthTransaction(state, hashOAuthBindToken(bindToken), nowMs);
  }
}

export class InMemoryOAuthTransactionStore implements OAuthTransactionStore {
  private readonly transactions = new Map<string, StoredOAuthTransaction>();

  create(input: CreateOAuthTransactionInput): CreatedOAuthTransaction {
    const nowMs = input.nowMs ?? Date.now();
    const ttlMs = input.ttlMs ?? DEFAULT_OAUTH_TX_TTL_MS;
    const state = randomBytes(32).toString('base64url');
    const bindToken = randomBytes(32).toString('base64url');
    const expiresAtMs = nowMs + ttlMs;

    this.pruneExpired(nowMs);
    this.transactions.set(state, {
      state,
      providerId: input.providerId,
      returnTo: sanitizeReturnTo(input.returnTo),
      codeVerifier: input.codeVerifier,
      codeChallenge: input.codeChallenge,
      redirectUri: input.redirectUri,
      ...(input.nonce !== undefined ? { nonce: input.nonce } : {}),
      personaId: input.personaId,
      createdAtMs: nowMs,
      expiresAtMs,
      bindTokenHash: sha256Buffer(bindToken),
      consumed: false,
    });

    return {
      state,
      bindToken,
      expiresAtMs,
    };
  }

  consume(state: string, bindToken: string, nowMs: number = Date.now()): OAuthTransaction | null {
    if (!state || !bindToken) {
      return null;
    }

    const record = this.transactions.get(state);
    if (!record) {
      return null;
    }

    if (record.consumed || record.expiresAtMs <= nowMs) {
      this.transactions.delete(state);
      return null;
    }

    const actualHash = sha256Buffer(bindToken);
    if (
      actualHash.length !== record.bindTokenHash.length ||
      !timingSafeEqual(actualHash, record.bindTokenHash)
    ) {
      return null;
    }

    record.consumed = true;
    this.transactions.delete(state);

    return {
      state: record.state,
      providerId: record.providerId,
      returnTo: record.returnTo,
      codeVerifier: record.codeVerifier,
      codeChallenge: record.codeChallenge,
      redirectUri: record.redirectUri,
      ...(record.nonce !== undefined ? { nonce: record.nonce } : {}),
      personaId: record.personaId,
      createdAtMs: record.createdAtMs,
      expiresAtMs: record.expiresAtMs,
    };
  }

  private pruneExpired(nowMs: number): void {
    for (const [key, tx] of this.transactions.entries()) {
      if (tx.consumed || tx.expiresAtMs <= nowMs) {
        this.transactions.delete(key);
      }
    }
  }
}
