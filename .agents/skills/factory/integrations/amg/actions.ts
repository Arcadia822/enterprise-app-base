// Callback action encoding, ingress parsing and validation for Feishu cards.
//
// This file is the shared receive-side contract. It never executes anything:
// `recordClick` writes a durable receipt and `executeReceipt` is a separate,
// explicitly authorized step. A validated click is a attributed statement that
// a named operator pressed a named button on an issued card; it is not an
// approval, not a verification of the original task and not a command.

import { createHmac } from 'node:crypto';
import { isPlainObject } from '../../scripts/lib/types.ts';
import {
  FileCardStore,
  claimDigest,
  type AskRecord,
  type ExecutionRecord,
  type IssuedCard,
  type Json,
  type OperatorRecord,
  type ReceiptRecord,
} from './store.ts';

export const CARD_OPS = ['decision.choose', 'handoff.done', 'card.snooze', 'status.task', 'task.relaunch'] as const;
export type CardOp = (typeof CARD_OPS)[number];

export const ACTION_KEYS = ['v', 'card', 'nonce', 'op', 'task', 'key', 'opt'] as const;

export interface CardActionValue {
  v: 1;
  card: string;
  nonce: string;
  op: CardOp;
  task: string;
  key?: string;
  opt?: string;
}

export interface ActionRejection {
  ok: false;
  code: string;
  message: string;
}

export type DecodeResult = { ok: true; value: CardActionValue } | ActionRejection;

const CARD_ID = /^hc_[a-f0-9]{6,32}$/;
const NONCE = /^[A-Za-z0-9_-]{6,128}$/;
const SAFE_TEXT = /^[\s\S]{1,200}$/;

function nonEmpty(value: unknown, name: string): string | ActionRejection {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return { ok: false, code: 'invalid_action', message: `${name} must be a non-empty string` };
  }
  if (!SAFE_TEXT.test(value)) return { ok: false, code: 'invalid_action', message: `${name} is too long` };
  return value;
}

/**
 * Decode a button value. Unknown keys are rejected rather than ignored: a
 * caller cannot smuggle `verified`, `approve`, `authority` or `command` into a
 * click and have it survive validation.
 */
export function decodeAction(raw: unknown): DecodeResult {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      return { ok: false, code: 'invalid_action', message: 'button value is not JSON' };
    }
  }
  if (!isPlainObject(value)) return { ok: false, code: 'invalid_action', message: 'button value must be an object' };
  const unknown = Object.keys(value).filter((key) => !(ACTION_KEYS as readonly string[]).includes(key));
  if (unknown.length > 0) {
    return { ok: false, code: 'action_fields_injected', message: `button value has unsupported fields: ${unknown.join(', ')}` };
  }
  if (value.v !== 1) return { ok: false, code: 'invalid_action', message: 'button value version must be 1' };
  const card = nonEmpty(value.card, 'card');
  if (typeof card !== 'string') return card;
  if (!CARD_ID.test(card)) return { ok: false, code: 'invalid_action', message: 'card id has an invalid shape' };
  const nonce = nonEmpty(value.nonce, 'nonce');
  if (typeof nonce !== 'string') return nonce;
  if (!NONCE.test(nonce)) return { ok: false, code: 'invalid_action', message: 'nonce has an invalid shape' };
  if (typeof value.op !== 'string' || !CARD_OPS.includes(value.op as CardOp)) {
    return { ok: false, code: 'unsupported_op', message: `unsupported op ${JSON.stringify(value.op)}` };
  }
  const task = nonEmpty(value.task, 'task');
  if (typeof task !== 'string') return task;
  const out: CardActionValue = { v: 1, card, nonce, op: value.op as CardOp, task };
  if (value.key !== undefined) {
    const key = nonEmpty(value.key, 'key');
    if (typeof key !== 'string') return key;
    out.key = key;
  }
  if (value.opt !== undefined) {
    const opt = nonEmpty(value.opt, 'opt');
    if (typeof opt !== 'string') return opt;
    out.opt = opt;
  }
  if (out.op === 'decision.choose' && (!out.key || !out.opt)) {
    return { ok: false, code: 'invalid_action', message: 'decision.choose requires key and opt' };
  }
  return { ok: true, value: out };
}

// ---------------------------------------------------------------- event parsing

export interface ParsedCallback {
  eventId: string;
  operatorId: string | null;
  operatorType: string;
  operatorIdType: string;
  messageId: string | null;
  action: unknown;
  raw: Json;
}

function stringAt(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

interface EventParts {
  body: Json;
  header: Json;
}

function eventBody(raw: unknown): EventParts | null {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.content === 'string') {
    try {
      const parsed = JSON.parse(raw.content) as unknown;
      if (!isPlainObject(parsed)) return null;
      return { body: parsed, header: isPlainObject(parsed.header) ? parsed.header : {} };
    } catch {
      return null;
    }
  }
  const header = isPlainObject(raw.header) ? raw.header : {};
  if (isPlainObject(raw.event)) return { body: raw.event, header };
  return { body: raw, header };
}

function operatorOf(data: Json): { id: string | null; type: string; id_type: string } {
  const direct = data.operator;
  if (typeof direct === 'string') return { id: direct, type: stringAt(data.operator_type) ?? 'unknown', id_type: 'open_id' };
  if (isPlainObject(direct)) {
    const id = stringAt(direct.open_id) ?? stringAt(direct.id) ?? stringAt(direct.operator_id);
    return {
      id,
      type: stringAt(direct.type) ?? stringAt(data.operator_type) ?? 'unknown',
      id_type: stringAt(direct.id_type) ?? 'open_id',
    };
  }
  const nested = data.operator_id;
  const id = stringAt(nested) ?? (isPlainObject(nested) ? stringAt(nested.open_id) ?? stringAt(nested.id) : null);
  return { id, type: stringAt(data.operator_type) ?? 'unknown', id_type: 'open_id' };
}

/**
 * Parse the two shapes a host actually delivers: an AMG `card.action` event
 * (optionally wrapped by `amg_open` in a `content` string) and a Feishu card
 * callback body. Anything else is refused; chat history polling is not a click.
 */
export function parseCallbackEvent(raw: unknown): ParsedCallback | ActionRejection {
  const parts = eventBody(raw);
  if (!parts) return { ok: false, code: 'not_card_action', message: 'event is not a JSON object' };
  const { body, header } = parts;
  const type = stringAt(body.type) ?? stringAt(header.event_type) ?? stringAt(body.event_type);
  // AMG reports `card.action`; Feishu's own subscription body is
  // `card.action.trigger`. Both are a click; chat history is still not one.
  if (type !== 'card.action' && type !== 'card.action.trigger') {
    return { ok: false, code: 'not_card_action', message: `not a card click: ${JSON.stringify(type)}` };
  }
  const data = isPlainObject(body.data) ? body.data : body;
  const operator = operatorOf(data);
  const context = isPlainObject(data.context) ? data.context : {};
  let action = data.action;
  if (isPlainObject(action) && 'value' in action) action = action.value;
  return {
    eventId: stringAt(header.event_id) ?? stringAt(body.event_id) ?? stringAt(body.id) ?? '',
    operatorId: operator.id,
    operatorType: operator.type,
    operatorIdType: operator.id_type,
    messageId: stringAt(data.message_id) ?? stringAt(context.open_message_id) ?? stringAt(data.open_message_id),
    action,
    raw: body,
  };
}

// ---------------------------------------------------------------- identity

export interface IdentityContext {
  /** open_id -> member id from factory.yaml `members[].identities`. */
  identityMap: Record<string, string>;
  /** open_ids allowed to click this instance's cards. */
  allowedOperators: string[];
}

export function identityContext(config: Json, factory: Json): IdentityContext {
  const identityMap: Record<string, string> = {};
  const members = Array.isArray(factory.members) ? factory.members : [];
  for (const member of members) {
    if (!isPlainObject(member)) continue;
    const id = typeof member.id === 'string' ? member.id : '';
    if (!id) continue;
    const identities = isPlainObject(member.identities) ? member.identities : {};
    for (const key of ['feishu', 'feishu_open_id', 'open_id']) {
      const openId = identities[key];
      if (typeof openId === 'string' && openId.trim()) identityMap[openId] = id;
    }
  }
  const allowed = new Set<string>();
  const configured = Array.isArray(config.allowed_operators) ? config.allowed_operators : [];
  for (const entry of configured) if (typeof entry === 'string' && entry.trim()) allowed.add(entry);
  const owner = config.owner_open_id;
  if (typeof owner === 'string' && owner.trim()) allowed.add(owner);
  for (const openId of Object.keys(identityMap)) allowed.add(openId);
  return { identityMap, allowedOperators: [...allowed] };
}

// ---------------------------------------------------------------- attestation

export interface Ingress {
  host: string;
  event_id: string;
  received_at?: string;
  operator?: { id: string; id_type?: string; type?: string };
  message_id?: string;
  resource?: { instance?: string; chat_id?: string };
  attestation?: { alg: string; signature: string; key_id?: string };
  ack?: Json;
}

export interface IngressEnvelope {
  event: unknown;
  ingress: Ingress;
}

export function parseIngressEnvelope(raw: unknown): IngressEnvelope | ActionRejection {
  if (!isPlainObject(raw)) return { ok: false, code: 'invalid_ingress', message: 'ingress envelope must be an object' };
  if (!('event' in raw)) return { ok: false, code: 'invalid_ingress', message: 'ingress envelope requires event' };
  if (!isPlainObject(raw.ingress)) return { ok: false, code: 'invalid_ingress', message: 'ingress envelope requires ingress' };
  const ingress = raw.ingress;
  if (typeof ingress.host !== 'string' || !ingress.host.trim()) {
    return { ok: false, code: 'invalid_ingress', message: 'ingress.host is required' };
  }
  if (typeof ingress.event_id !== 'string' || !ingress.event_id.trim()) {
    return { ok: false, code: 'invalid_ingress', message: 'ingress.event_id is required' };
  }
  return { event: raw.event, ingress: ingress as unknown as Ingress };
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (isPlainObject(value)) {
    const out: Json = {};
    for (const key of Object.keys(value).sort()) out[key] = canonical(value[key]);
    return out;
  }
  return value;
}

export function attestationPayload(envelope: IngressEnvelope): string {
  const { attestation: _ignored, ...ingress } = envelope.ingress;
  return JSON.stringify(canonical({ event: envelope.event, ingress }));
}

export interface TrustResult {
  ok: boolean;
  mode: 'attested' | 'unverified';
  host: string | null;
  reason: string;
  evidence: Json;
}

/**
 * A secret configured by the host makes attestation mandatory. With no secret,
 * the receipt is explicitly unverified and is never executable.
 */
export function verifyIngress(envelope: IngressEnvelope, secret: string | null): TrustResult {
  const attestation = envelope.ingress.attestation;
  if (!secret) {
    return {
      ok: true,
      mode: 'unverified',
      host: envelope.ingress.host,
      reason: 'no ingress secret configured',
      evidence: { host: envelope.ingress.host },
    };
  }
  if (!isPlainObject(attestation)) {
    return { ok: false, mode: 'unverified', host: envelope.ingress.host, reason: 'attestation is missing', evidence: {} };
  }
  if (attestation.alg !== 'hmac-sha256' || typeof attestation.signature !== 'string') {
    return { ok: false, mode: 'unverified', host: envelope.ingress.host, reason: 'attestation algorithm is unsupported', evidence: {} };
  }
  const expected = createHmac('sha256', secret).update(attestationPayload(envelope)).digest('hex');
  const actual = attestation.signature.toLowerCase();
  const valid = expected.length === actual.length && expected === actual;
  return {
    ok: valid,
    mode: valid ? 'attested' : 'unverified',
    host: envelope.ingress.host,
    reason: valid ? 'hmac-sha256 verified' : 'attestation signature mismatch',
    evidence: { host: envelope.ingress.host, key_id: attestation.key_id ?? null },
  };
}

// ---------------------------------------------------------------- validation

export interface ClickContext {
  store: FileCardStore;
  identities: IdentityContext;
  resource: { instance: string; chat_id: string };
  trust: TrustResult;
  now?: () => Date;
}

export interface ValidatedClick {
  action: CardActionValue;
  card: IssuedCard;
  ask: AskRecord | null;
  operator: OperatorRecord;
  receiptDraft: Omit<ReceiptRecord, 'receipt_id' | 'recorded_at' | 'updated_at' | 'duplicate_of' | 'duplicate_clicks' | 'state'>;
}

export type ValidateResult = { ok: true; click: ValidatedClick } | ActionRejection;

function reject(code: string, message: string): ActionRejection {
  return { ok: false, code, message };
}

const EXPECTED_HANDOFF: Partial<Record<CardOp, string>> = {
  'decision.choose': 'decision',
  'handoff.done': 'action',
  'task.relaunch': 'error',
};

export function validateClick(event: ParsedCallback, ctx: ClickContext): ValidateResult {
  if (!event.operatorId) return reject('operator_missing', 'card click has no operator');
  if (!['user', 'human', 'unknown'].includes(event.operatorType)) {
    return reject('operator_not_human', `operator type ${event.operatorType} cannot act on a card`);
  }
  if (ctx.identities.allowedOperators.length === 0) {
    return reject('operator_not_configured', 'no operator allowlist is configured for this channel instance');
  }
  if (!ctx.identities.allowedOperators.includes(event.operatorId)) {
    return reject('operator_not_allowed', 'click is not from an allowed operator');
  }

  const decoded = decodeAction(event.action);
  if (!decoded.ok) return decoded;
  const action = decoded.value;

  const card = ctx.store.getIssued(action.card);
  if (!card) return reject('unknown_card', 'card was not issued by this store');
  if (card.status !== 'issued') return reject('card_not_issued', `card status is ${card.status}`);
  if (card.message_id === null) return reject('ack_unknown', 'card has no provider ACK message id');
  if (event.messageId === null) return reject('message_missing', 'callback has no message id');
  if (event.messageId !== card.message_id) return reject('message_mismatch', 'click did not come from the issued card message');
  if (card.nonce !== action.nonce) return reject('nonce_mismatch', 'card nonce does not match');
  if (card.resource.chat_id !== ctx.resource.chat_id || card.resource.instance !== ctx.resource.instance) {
    return reject('resource_mismatch', 'click did not come from the card\'s resource instance');
  }

  const spec = card.spec as Json;
  const handoffs: Json[] = [];
  if (isPlainObject(spec.handoff)) handoffs.push(spec.handoff);
  if (Array.isArray(spec.handoffs)) handoffs.push(...spec.handoffs.filter(isPlainObject));
  const handoff = handoffs.find((item) => {
    const itemTask = (item.task ?? item.issue ?? item.id) ?? null;
    const itemKey = item.key ?? (item.type === 'decision' ? itemTask : null);
    return itemTask === action.task && (itemKey ?? null) === (action.key ?? null);
  });
  if (!handoff) return reject('handoff_not_on_card', `card has no handoff for task ${JSON.stringify(action.task)}`);
  if (handoff.resolved) return reject('handoff_already_resolved', `handoff is already resolved: ${String(handoff.resolved)}`);
  const expected = EXPECTED_HANDOFF[action.op];
  if (expected && handoff.type !== expected) {
    return reject('op_not_supported_for_handoff', `op ${action.op} does not belong to a ${String(handoff.type)} handoff`);
  }
  if (action.op === 'decision.choose') {
    const options = Array.isArray(handoff.options) ? handoff.options.filter(isPlainObject) : [];
    if (!options.some((option) => option.id === action.opt)) {
      return reject('option_not_on_card', `option ${JSON.stringify(action.opt)} is not on this card`);
    }
  }

  let ask: AskRecord | null = null;
  if (card.ask_id) {
    ask = ctx.store.getAsk(card.ask_id);
    if (!ask) return reject('unknown_ask', 'card is bound to an ask that is not in the store');
    if (ask.status === 'closed') return reject('ask_closed', 'ask is already closed');
    if (ask.card_id !== card.card_id) return reject('ask_card_mismatch', 'ask is bound to a different card');
    if (action.op === 'decision.choose' && action.key !== ask.ask_id) {
      return reject('ask_key_mismatch', 'decision key is not the ask id');
    }
  }

  const member = ctx.identities.identityMap[event.operatorId] ?? null;
  const operator: OperatorRecord = {
    id: event.operatorId,
    id_type: event.operatorIdType,
    type: event.operatorType,
    member,
    verified: ctx.trust.mode === 'attested',
  };
  // Only an attested ingress can attribute a click to a person. An unverified
  // receipt is still durable, but it never counts toward an ask or an approval.
  const countsToward = Boolean(ctx.trust.mode === 'attested' && ask && member && ask.from.includes(member));
  const eligibleApprover = Boolean(ctx.trust.mode === 'attested' && ask && member && ask.approve_from.includes(member));
  const now = (ctx.now ?? (() => new Date()))().toISOString();
  return {
    ok: true,
    click: {
      action,
      card,
      ask,
      operator,
      receiptDraft: {
        v: 1,
        card_id: card.card_id,
        nonce: card.nonce,
        message_id: card.message_id,
        op: action.op,
        task: action.task,
        key: action.key ?? null,
        opt: action.opt ?? null,
        ask_id: ask?.ask_id ?? null,
        operator,
        source: {
          provider: 'amg',
          host: ctx.trust.host,
          event_id: event.eventId,
          message_id: event.messageId,
          chat_id: ctx.resource.chat_id,
          instance: ctx.resource.instance,
          received_at: now,
        },
        trust: { mode: ctx.trust.mode, reason: ctx.trust.reason, evidence: ctx.trust.evidence },
        counts_toward: countsToward,
        eligible_approver: eligibleApprover,
        authority: false,
        approval: false,
      },
    },
  };
}

export type RecordResult =
  | { ok: true; duplicate: boolean; receipt: ReceiptRecord }
  | ActionRejection;

export function receiptIdFor(value: CardActionValue, messageId: string, operatorId: string): string {
  const digest = claimDigest([value.card, value.op, value.task, value.key ?? '', value.opt ?? '', messageId, operatorId]);
  return `rc_${digest.slice(0, 24)}`;
}

export function recordClick(event: ParsedCallback, ctx: ClickContext): RecordResult {
  const validated = validateClick(event, ctx);
  if (!validated.ok) return validated;
  const { click } = validated;
  const receiptId = receiptIdFor(click.action, click.card.message_id!, click.operator.id);
  const digest = claimDigest(['click', receiptId]);
  const claim = ctx.store.claim('click', digest);
  const now = (ctx.now ?? (() => new Date()))().toISOString();
  if (!claim.claimed) {
    const existing = ctx.store.getReceipt(receiptId);
    if (existing) {
      const updated = ctx.store.updateReceipt(receiptId, { duplicate_clicks: existing.duplicate_clicks + 1 });
      return { ok: true, duplicate: true, receipt: updated ?? existing };
    }
    return reject('in_flight', 'an identical click is already being recorded; reconcile before retrying');
  }
  const receipt: ReceiptRecord = {
    ...click.receiptDraft,
    receipt_id: receiptId,
    state: 'recorded',
    duplicate_of: null,
    duplicate_clicks: 0,
    recorded_at: now,
    updated_at: now,
  };
  ctx.store.putReceipt(receipt);
  return { ok: true, duplicate: false, receipt };
}

// ---------------------------------------------------------------- execution

export interface ExecutorRequest {
  op: CardOp;
  task: string;
  key: string | null;
  opt: string | null;
  card_id: string;
  message_id: string;
  ask_id: string | null;
}

export interface ExecutorResult {
  outcome: 'completed' | 'failed' | 'unknown';
  detail?: string;
  value?: Json;
}

/**
 * Supplied by trusted host code, never by an event or a CLI flag. The core
 * cannot know what a project means by "done" or "restart"; it can only refuse
 * to guess.
 */
export interface CardExecutor {
  id: string;
  supports(op: CardOp): boolean;
  run(request: ExecutorRequest): ExecutorResult | Promise<ExecutorResult>;
}

export type ExecutionResult =
  | { ok: true; status: ExecutionRecord['status']; duplicate: boolean; execution: ExecutionRecord }
  | ActionRejection;

export async function executeReceipt(
  store: FileCardStore,
  receipt: ReceiptRecord,
  executor: CardExecutor | null,
): Promise<ExecutionResult> {
  if (receipt.duplicate_of || receipt.state === 'duplicate') return reject('duplicate_receipt', 'duplicate receipts are not executed');
  if ((receipt.trust as Json).mode !== 'attested') {
    return reject('ingress_not_attested', 'receipt is not attested by a trusted ingress; no execution');
  }
  if (!executor) return reject('no_trusted_executor', 'no trusted executor is configured; receipt is durable only');
  const op = receipt.op as CardOp;
  if (!executor.supports(op)) return reject('executor_unsupported_op', `executor ${executor.id} does not support ${op}`);

  const digest = claimDigest(['exec', receipt.receipt_id]);
  const executionId = `ex_${digest.slice(0, 24)}`;
  const claim = store.claim('exec', digest);
  if (!claim.claimed) {
    const existing = store.getExecution(executionId);
    if (existing) return { ok: true, status: existing.status, duplicate: true, execution: existing };
    return reject('execution_in_flight', 'an identical execution is already claimed; reconcile before retrying');
  }

  const startedAt = new Date().toISOString();
  const claimed: ExecutionRecord = {
    v: 1,
    execution_id: executionId,
    receipt_id: receipt.receipt_id,
    op,
    status: 'claimed',
    outcome: 'claimed',
    detail: '',
    started_at: startedAt,
    finished_at: null,
    executor: executor.id,
  };
  store.putExecution(claimed);

  let result: ExecutorResult;
  try {
    result = await executor.run({
      op,
      task: receipt.task,
      key: receipt.key,
      opt: receipt.opt,
      card_id: receipt.card_id,
      message_id: receipt.message_id,
      ask_id: receipt.ask_id,
    });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    const failed: ExecutionRecord = {
      ...claimed,
      status: 'unknown',
      outcome: 'unknown',
      detail: `executor threw: ${message}`.slice(0, 1000),
      finished_at: new Date().toISOString(),
    };
    store.putExecution(failed);
    return { ok: true, status: failed.status, duplicate: false, execution: failed };
  }

  const status: ExecutionRecord['status'] = result.outcome === 'completed'
    ? 'completed'
    : result.outcome === 'unknown' ? 'unknown' : 'failed';
  const finished: ExecutionRecord = {
    ...claimed,
    status,
    outcome: result.outcome,
    detail: (result.detail ?? '').slice(0, 1000),
    finished_at: new Date().toISOString(),
  };
  store.putExecution(finished);
  return { ok: true, status, duplicate: false, execution: finished };
}
