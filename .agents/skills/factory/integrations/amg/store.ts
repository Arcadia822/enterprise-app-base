// Durable store for issued Feishu cards, asks, callback receipts and
// executions. Files are the record: there is no in-memory source of truth and
// no database.
//
// The store is split into four kinds of file:
//   issued/<card_id>.json   what we actually sent (ACK message id included)
//   asks/<ask_id>.json      the ask that a decision card answers
//   receipts/<id>.json      a validated click, recorded before any execution
//   executions/<id>.json    what a trusted executor attempted, recorded after
// Claims are exclusive files created with O_EXCL, so exactly one process wins a
// given click/execution. A claim without a completed record means "in flight",
// never "safe to run again".

import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { isPlainObject } from '../../scripts/lib/types.ts';

export type Json = Record<string, unknown>;

export interface CardResource {
  provider: 'amg';
  /** Registered AMG resource id (for lark: the concrete App resource). */
  instance: string;
  chat_id: string;
  /** AMG thread lane, not a direct Feishu receive id. */
  receive_id_type: string;
}

export interface IssuedCard {
  v: 1;
  card_id: string;
  nonce: string;
  status: 'sending' | 'issued' | 'unknown' | 'failed' | 'revoked';
  /** The provider ACK. Null only while `status` is `sending`/`unknown`/`failed`. */
  message_id: string | null;
  resource: CardResource;
  kind: string;
  spec: Json;
  spec_sha256: string;
  ask_id?: string;
  issued_at: string;
  updated_at: string;
  ack?: Json;
  source: Json;
}

export interface AskOption {
  id: string;
  label: string;
  effect: string;
}

export interface AskRecord {
  v: 1;
  ask_id: string;
  task: string;
  question: string;
  options: AskOption[];
  default?: string;
  from: string[];
  approve_from: string[];
  complete: string;
  approve: boolean;
  sla?: string;
  on_timeout?: string;
  status: 'open' | 'closed';
  card_id: string | null;
  message_id: string | null;
  chat_id: string;
  instance: string;
  created_at: string;
  updated_at: string;
  closed_at?: string;
  answer_count: number;
  approval: false;
}

export interface OperatorRecord {
  id: string;
  id_type: string;
  type: string;
  member: string | null;
  verified: boolean;
}

export interface ReceiptRecord {
  v: 1;
  receipt_id: string;
  state: 'recorded' | 'duplicate';
  card_id: string;
  nonce: string;
  message_id: string;
  op: string;
  task: string;
  key: string | null;
  opt: string | null;
  ask_id: string | null;
  operator: OperatorRecord;
  source: Json;
  trust: Json;
  counts_toward: boolean;
  eligible_approver: boolean;
  /** A click is never an approval or an authority grant. */
  authority: false;
  approval: false;
  duplicate_of: string | null;
  duplicate_clicks: number;
  recorded_at: string;
  updated_at: string;
}

export interface ExecutionRecord {
  v: 1;
  execution_id: string;
  receipt_id: string;
  op: string;
  status: 'claimed' | 'completed' | 'failed' | 'unknown';
  outcome: string;
  detail: string;
  started_at: string;
  finished_at: string | null;
  executor: string;
}

export interface ClaimResult {
  claimed: boolean;
  existing: string | null;
}

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CLAIM_NAME = /^[a-f0-9]{64}$/;

export function assertSafeName(value: string, what: string): string {
  if (!SAFE_NAME.test(value)) throw new Error(`${what} is not a safe file name: ${JSON.stringify(value)}`);
  return value;
}

export function claimDigest(parts: string[]): string {
  return createHash('sha256').update(parts.join('\u0000')).digest('hex');
}

function nowIso(): string {
  return new Date().toISOString();
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value)}\n`, 'utf8');
  renameSync(tmp, path);
}

function errno(cause: unknown): string | undefined {
  if (typeof cause !== 'object' || cause === null || !('code' in cause)) return undefined;
  return String((cause as { code?: unknown }).code ?? '');
}

function readJson<T>(path: string): T | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return isPlainObject(parsed) ? (parsed as T) : null;
  } catch (cause) {
    if (errno(cause) === 'ENOENT') return null;
    throw cause;
  }
}

/** A configured cards directory, resolved once against the project root. */
export function resolveCardsDir(project: string, config: Json): string {
  const configured = config.cards_dir;
  if (typeof configured === 'string' && configured.trim().length > 0) {
    return isAbsolute(configured) ? configured : resolve(project, configured);
  }
  return join(resolve(project), '.factory-state', 'cards');
}

export class FileCardStore {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = resolve(dir);
    mkdirSync(this.dir, { recursive: true });
  }

  private issuedPath(cardId: string): string {
    return join(this.dir, 'issued', `${assertSafeName(cardId, 'card_id')}.json`);
  }

  private askPath(askId: string): string {
    return join(this.dir, 'asks', `${assertSafeName(askId, 'ask_id')}.json`);
  }

  private receiptPath(receiptId: string): string {
    return join(this.dir, 'receipts', `${assertSafeName(receiptId, 'receipt_id')}.json`);
  }

  private executionPath(executionId: string): string {
    return join(this.dir, 'executions', `${assertSafeName(executionId, 'execution_id')}.json`);
  }

  private claimsDir(kind: 'click' | 'exec'): string {
    return join(this.dir, 'claims', kind);
  }

  /** O_EXCL create. The winner is the only process allowed to act on the key. */
  claim(kind: 'click' | 'exec', digest: string): ClaimResult {
    if (!CLAIM_NAME.test(digest)) throw new Error('claim digest must be 64 lowercase hex characters');
    const dir = this.claimsDir(kind);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${digest}.claim`);
    try {
      const fd = openSync(path, 'wx');
      writeFileSync(fd, `${nowIso()} ${process.pid}\n`);
      closeSync(fd);
      return { claimed: true, existing: null };
    } catch (cause) {
      if (errno(cause) !== 'EEXIST') throw cause;
      let existing: string | null = null;
      try {
        existing = readFileSync(path, 'utf8').trim();
      } catch {
        existing = '';
      }
      return { claimed: false, existing };
    }
  }

  /** Explicitly release a claim only when the caller knows nothing was sent. */
  release(kind: 'click' | 'exec', digest: string): void {
    const path = join(this.claimsDir(kind), `${digest}.claim`);
    try {
      unlinkSync(path);
    } catch (cause) {
      if (errno(cause) !== 'ENOENT') throw cause;
    }
  }

  getIssued(cardId: string): IssuedCard | null {
    return readJson<IssuedCard>(this.issuedPath(cardId));
  }

  putIssued(record: IssuedCard): void {
    writeJsonAtomic(this.issuedPath(record.card_id), record);
  }

  updateIssued(cardId: string, patch: Partial<IssuedCard>): IssuedCard | null {
    const current = this.getIssued(cardId);
    if (!current) return null;
    const next = { ...current, ...patch, card_id: current.card_id, updated_at: nowIso() } as IssuedCard;
    writeJsonAtomic(this.issuedPath(cardId), next);
    return next;
  }

  getAsk(askId: string): AskRecord | null {
    return readJson<AskRecord>(this.askPath(askId));
  }

  putAsk(record: AskRecord): void {
    writeJsonAtomic(this.askPath(record.ask_id), record);
  }

  updateAsk(askId: string, patch: Partial<AskRecord>): AskRecord | null {
    const current = this.getAsk(askId);
    if (!current) return null;
    const next = { ...current, ...patch, ask_id: current.ask_id, updated_at: nowIso() } as AskRecord;
    writeJsonAtomic(this.askPath(askId), next);
    return next;
  }

  getReceipt(receiptId: string): ReceiptRecord | null {
    return readJson<ReceiptRecord>(this.receiptPath(receiptId));
  }

  putReceipt(record: ReceiptRecord): void {
    writeJsonAtomic(this.receiptPath(record.receipt_id), record);
  }

  updateReceipt(receiptId: string, patch: Partial<ReceiptRecord>): ReceiptRecord | null {
    const current = this.getReceipt(receiptId);
    if (!current) return null;
    const next = { ...current, ...patch, receipt_id: current.receipt_id, updated_at: nowIso() } as ReceiptRecord;
    writeJsonAtomic(this.receiptPath(receiptId), next);
    return next;
  }

  listReceipts(): ReceiptRecord[] {
    return this.listDir('receipts') as ReceiptRecord[];
  }

  listIssued(): IssuedCard[] {
    return this.listDir('issued') as IssuedCard[];
  }

  listAsks(): AskRecord[] {
    return this.listDir('asks') as AskRecord[];
  }

  getExecution(executionId: string): ExecutionRecord | null {
    return readJson<ExecutionRecord>(this.executionPath(executionId));
  }

  putExecution(record: ExecutionRecord): void {
    writeJsonAtomic(this.executionPath(record.execution_id), record);
  }

  listExecutions(): ExecutionRecord[] {
    return this.listDir('executions') as ExecutionRecord[];
  }

  private listDir(name: string): Json[] {
    const dir = join(this.dir, name);
    if (!existsSync(dir)) return [];
    const out: Json[] = [];
    for (const entry of readdirSync(dir)) {
      if (!entry.endsWith('.json')) continue;
      const value = readJson<Json>(join(dir, entry));
      if (value) out.push(value);
    }
    return out;
  }
}
