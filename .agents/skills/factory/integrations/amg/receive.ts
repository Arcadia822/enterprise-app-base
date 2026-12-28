// Trusted-ingress entrypoint for one AMG `card.action` event.
//
// Factory has no Feishu event subscription and no Feishu client. AMG owns the
// lark App, its credentials and event delivery; a trusted host inside that AMG
// session passes the event plus an ingress envelope here. Nothing in this file
// sends messages or runs a task command: it validates the click against a card
// we issued, writes one durable receipt, and returns an explicit "no executor"
// result.
//
// Usage:
//   bun receive.ts --project <repo> [--dry-run] < envelope.json
//
// Envelope:
//   {
//     "event": <AMG lark card.action event>,
//     "ingress": {
//       "host": "amg",
//       "event_id": "...",
//       "received_at": "...",
//       "operator": {"id": "ou_...", "type": "user", "id_type": "open_id"},
//       "message_id": "om_...",
//       "resource": {"instance": "<amg-resource-id>", "chat_id": "oc_..."},
//       "attestation": {"alg": "hmac-sha256", "signature": "<hex>"}  // optional
//     }
//   }
//
// With `integrations.amg.ingress_secret_env` (default
// FACTORY_CARD_INGRESS_SECRET) set, a valid HMAC is mandatory. Without a
// secret, the receipt is written as unverified and can never be executed.

import { isPlainObject } from '../../scripts/lib/types.ts';
import { loadConfigFile } from '../../scripts/lib/config.ts';
import {
  executeReceipt,
  identityContext,
  parseCallbackEvent,
  parseIngressEnvelope,
  recordClick,
  validateClick,
  verifyIngress,
  type ActionRejection,
  type ParsedCallback,
} from './actions.ts';
import {
  FileCardStore,
  resolveCardsDir,
  type Json,
  type ReceiptRecord,
} from './store.ts';

type Obj = Record<string, unknown>;

class IngressFailure extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'IngressFailure';
    this.code = code;
  }
}

function isPlain(value: unknown): value is Obj {
  return isPlainObject(value);
}

function obj(value: unknown): Obj {
  return isPlain(value) ? value : {};
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function argValue(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

function withIngress(event: ParsedCallback, ingress: Obj): ParsedCallback {
  const operator = obj(ingress.operator);
  return {
    ...event,
    operatorId: text(operator.id) ?? event.operatorId,
    operatorType: text(operator.type) ?? event.operatorType,
    operatorIdType: text(operator.id_type) ?? event.operatorIdType,
    messageId: text(ingress.message_id) ?? event.messageId,
  };
}

function rejection(error: ActionRejection): never {
  throw new IngressFailure(error.code, error.message);
}

function directive(receipt: ReceiptRecord): Json {
  if (receipt.op === 'decision.choose') {
    return {
      kind: 'ask.answer_candidate',
      ask_id: receipt.ask_id,
      option: receipt.opt,
      counts_toward: receipt.counts_toward,
      eligible_approver: receipt.eligible_approver,
      note: 'candidate only: completion and approval are counted by the ask owner',
    };
  }
  if (receipt.op === 'handoff.done') return { kind: 'handoff.ack', note: 'acknowledgement only; not a completion verdict' };
  if (receipt.op === 'card.snooze') return { kind: 'card.snooze', note: 'host re-raises the handoff later; no command ran' };
  if (receipt.op === 'status.task') return { kind: 'status.request', note: 'host may read status from the original provider' };
  if (receipt.op === 'task.relaunch') return { kind: 'task.action', action: 'relaunch', note: 'host executor only; no command ran' };
  return { kind: 'unknown', note: 'no directive' };
}

export async function handleIngress(raw: unknown, options: {
  project: string;
  dryRun: boolean;
  env?: Record<string, string | undefined>;
}): Promise<Obj> {
  const envelope = parseIngressEnvelope(raw);
  if ('ok' in envelope && envelope.ok === false) rejection(envelope);
  if (!('ingress' in envelope)) throw new IngressFailure('invalid_ingress', 'ingress envelope is missing');
  const config = await loadConfigFile(options.project);
  if (config.bind?.channel !== 'amg') {
    throw new IngressFailure('channel_not_bound', 'bind.channel is not amg; this ingress only validates AMG-delivered cards');
  }
  const integration = config.integrations?.amg;
  const cfg = isPlain(integration) ? integration : {};
  const instance = text(cfg.resource_id) ?? 'amg-lark';
  const expectedHost = text(cfg.ingress_host) ?? 'amg';
  if (text(envelope.ingress.host) && envelope.ingress.host !== expectedHost) {
    throw new IngressFailure('ingress_host', `event was not delivered by ${expectedHost}`);
  }
  const resource = obj(envelope.ingress.resource);
  if (text(resource.instance) && resource.instance !== instance) {
    throw new IngressFailure('resource_mismatch', 'ingress instance is not the configured AMG resource');
  }
  const rawEvent = typeof envelope.event === 'string'
    ? JSON.parse(envelope.event) as unknown
    : envelope.event;
  const eventObject = obj(rawEvent);
  const eventResource = text(eventObject.resource_id) ?? text(obj(eventObject.data).resource_id);
  if (eventResource && eventResource !== instance) {
    throw new IngressFailure('resource_mismatch', 'event resource is not the configured AMG resource');
  }
  const eventChat = text(obj(eventObject.data).chat_id) ?? text(resource.chat_id) ?? '';

  const env = options.env ?? process.env;
  const secretEnv = text(cfg.ingress_secret_env) ?? 'FACTORY_CARD_INGRESS_SECRET';
  const secret = text(env[secretEnv]) ?? null;
  if (!secret && cfg.allow_unverified !== true) {
    throw new IngressFailure('ingress_secret_required', `set ${secretEnv} to sign AMG callbacks, or explicitly allow_unverified for a local read-only receipt`);
  }
  const trust = verifyIngress(envelope, secret);
  if (!trust.ok) throw new IngressFailure('attestation_invalid', trust.reason);

  const parsed = parseCallbackEvent(envelope.event);
  if ('ok' in parsed && parsed.ok === false) rejection(parsed);
  if (!('action' in parsed)) throw new IngressFailure('not_card_action', 'event is not a card action');
  const event = withIngress(parsed, envelope.ingress);
  const store = new FileCardStore(resolveCardsDir(options.project, cfg));
  const ctx = {
    store,
    // FactoryConfig is a struct, not an index signature; the identity helper
    // only reads members and a few scalar keys.
    identities: identityContext(cfg, config as unknown as Json),
    resource: { instance, chat_id: eventChat },
    trust,
  };

  if (options.dryRun) {
    const validated = validateClick(event, ctx);
    if (!validated.ok) rejection(validated);
    return {
      dry_run: true,
      trust,
      click: {
        card_id: validated.click.card.card_id,
        message_id: validated.click.card.message_id,
        op: validated.click.action.op,
        task: validated.click.action.task,
        key: validated.click.action.key ?? null,
        opt: validated.click.action.opt ?? null,
        ask_id: validated.click.ask?.ask_id ?? null,
        operator: validated.click.operator,
        counts_toward: validated.click.receiptDraft.counts_toward,
        eligible_approver: validated.click.receiptDraft.eligible_approver,
        authority: false,
        approval: false,
      },
      execution: { status: 'unsupported', reason: 'dry run: no receipt and no execution' },
    };
  }

  const recorded = recordClick(event, ctx);
  if (!recorded.ok) rejection(recorded);
  const receipt = recorded.receipt;

  // Receipts are durable here. Execution is a separate host capability; this
  // entrypoint deliberately supplies none, so nothing can run from an event.
  const execution = await executeReceipt(store, receipt, null);
  return {
    receipt,
    duplicate: recorded.duplicate,
    directive: directive(receipt),
    execution: execution.ok
      ? { status: execution.status, execution: execution.execution }
      : { status: 'unsupported', reason: execution.message },
    trust,
    note: 'receipt recorded; no task command, approval or authority was granted',
  };
}

export async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const project = argValue(args, '--project') ?? process.cwd();
  const dryRun = args.includes('--dry-run');
  const raw = await Bun.stdin.json();
  try {
    const data = await handleIngress(raw, { project, dryRun });
    console.log(JSON.stringify({ ok: true, data }));
  } catch (cause) {
    const code = cause instanceof IngressFailure ? cause.code : 'ingress';
    const message = cause instanceof Error ? cause.message : 'Ingress failed';
    console.log(JSON.stringify({ ok: false, error: { code, message, outcome: 'none' } }));
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  await main();
}
