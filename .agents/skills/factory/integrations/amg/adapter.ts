// AMG channel adapter: listen / notify / ask.
//
// Factory owns no Feishu client, credential or event subscription. Two AMG lark
// tools are the only write surfaces, and `integrations.amg.channel_mode` picks
// which one a plain-text notify uses:
//
//   bot_channel (default) — `lark_reply {event_id, content}` answers one inbound
//     event in the owner DM. Text only, and it needs the `event_id` of the event
//     being answered.
//   thread — `lark_thread_open` opens/appends the session thread. This is the
//     lane cards always use, because AMG channel replies are text-only.
//
// Every card click arrives from AMG as a `card.action` event and is validated by
// `actions.ts` / `receive.ts`. There is no direct-provider fallback: if the AMG
// tool or its capability is missing, the adapter fails explicitly.
//
// AMG owns the Feishu credentials, the owner DM/thread lane and the
// single-writer rule; Factory only supplies the text/card payload, the inbound
// `event_id` a channel reply answers and a stable operation id.

import { createHash } from 'node:crypto';
import { isPlainObject } from '../../scripts/lib/types.ts';
import {
  createCardIdentity,
  renderCard,
  SpecError,
  type CardSpec,
} from './cards.ts';
import {
  FileCardStore,
  resolveCardsDir,
  type AskOption,
  type AskRecord,
  type IssuedCard,
  type Json,
} from './store.ts';

type Obj = Record<string, unknown>;

export interface AmgToolRequest {
  name: string;
  args: Json;
  session: string;
  operationId: string;
  url?: string;
  tokenFile?: string;
  env: Record<string, string | undefined>;
  timeoutMs: number;
}

export interface AmgToolResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface AdapterDeps {
  runTool?: (request: AmgToolRequest) => Promise<AmgToolResult>;
  env?: Record<string, string | undefined>;
  now?: () => Date;
}

function isPlain(value: unknown): value is Obj {
  return isPlainObject(value);
}

function obj(value: unknown): Obj {
  return isPlain(value) ? value : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

class Failure extends Error {
  readonly code: string;
  readonly outcome: 'none' | 'unknown';

  constructor(code: string, message: string, outcome: 'none' | 'unknown' = 'none') {
    super(message);
    this.name = 'Failure';
    this.code = code;
    this.outcome = outcome;
  }
}

function required(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) throw new Failure('input', `${name} must be non-empty`);
  return value;
}

function nowIso(deps: AdapterDeps): string {
  return (deps.now ?? (() => new Date()))().toISOString();
}

function arrayOfStrings(value: unknown): string[] {
  return list(value).filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0);
}

type ChannelMode = 'bot_channel' | 'thread';

interface ChannelNextAction {
  kind: 'human' | 'config';
  detail: string;
}

const CARD_LANE_NOTE = 'cards use the session thread lane; bot_channel replies are text-only';

function channelMode(cfg: Obj): ChannelMode {
  const raw = text(cfg.channel_mode) ?? 'bot_channel';
  if (raw !== 'bot_channel' && raw !== 'thread') {
    throw new Failure('config', `integrations.amg.channel_mode must be bot_channel or thread, got ${raw}`);
  }
  return raw;
}

// Why a bot_channel reply lane is not usable yet; undefined means ready.
function botChannelProblem(supported: boolean, bound: boolean, verified: boolean): ChannelNextAction | undefined {
  if (!supported) {
    return { kind: 'human', detail: 'the AMG lark App does not advertise bot_channel support; enable channel replies for the lark App in AMG' };
  }
  if (!bound) {
    return { kind: 'human', detail: 'the AMG lark App channel is not bound to the owner DM; bind it in AMG and re-run check' };
  }
  if (!verified) {
    return { kind: 'human', detail: 'bot_channel is bound but unverified: one verified two-way exchange is still missing (the owner sends one DM and the bot answers it once with lark_reply); re-run check after that round trip' };
  }
  return undefined;
}

async function defaultRunTool(request: AmgToolRequest): Promise<AmgToolResult> {
  const bin = text(request.env.AMG_BIN) ?? 'amg';
  const cmd = [bin, 'tool', request.name, '--session', request.session, '--json', JSON.stringify(request.args)];
  if (request.operationId) cmd.push('--operation-id', request.operationId);
  if (request.url) cmd.push('--url', request.url);
  if (request.tokenFile) cmd.push('--token-file', request.tokenFile);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries({ ...process.env, ...request.env })) {
    if (typeof value === 'string') env[key] = value;
  }
  const proc = Bun.spawn({ cmd, stdout: 'pipe', stderr: 'pipe', env });
  const timer = setTimeout(() => {
    try {
      proc.kill(9);
    } catch {
    }
  }, request.timeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code: typeof code === 'number' ? code : 1, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

export interface CreateAdapterResult {
  ok: boolean;
  data?: unknown;
  error?: { code: string; message: string; outcome?: 'none' | 'unknown' };
}

// ---------------------------------------------------------------- specs

function defaultText(input: Obj): string {
  return [input.task, input.event].filter((part): part is string => typeof part === 'string' && part.trim().length > 0).join(' · ');
}

function hasOtherTasks(value: unknown): boolean {
  if (typeof value === 'string') return value.trim().length > 0;
  if (isPlain(value)) return text(value.summary) !== undefined;
  return false;
}

function hasTextList(value: unknown): boolean {
  if (typeof value === 'string') return value.trim().length > 0;
  return Array.isArray(value) && value.some((entry) => typeof entry === 'string' && entry.trim().length > 0);
}

function messageSpec(input: Obj, identity: { card_id: string; nonce: string }): CardSpec {
  const source = isPlain(input.card) ? JSON.parse(JSON.stringify(input.card)) as CardSpec : null;
  const spec: CardSpec = source ?? {};
  const hasRichContent = Boolean(
    text(spec.resolved)
    || text(spec.summary)
    || (Array.isArray(spec.epics) && spec.epics.length > 0)
    || hasOtherTasks(spec.other_tasks)
    || hasTextList(spec.blockers)
    || isPlain(spec.handoff)
    || (Array.isArray(spec.handoffs) && spec.handoffs.length > 0)
    || (Array.isArray(spec.tasks) && spec.tasks.length > 0),
  );
  if (spec.body === undefined && !hasRichContent) {
    spec.body = text(input.message) ?? text(input.text) ?? defaultText(input);
  }
  spec.card_id = text(spec.card_id) ?? identity.card_id;
  spec.nonce = text(spec.nonce) ?? identity.nonce;
  if (spec.title === undefined) {
    spec.title = text(input.title) ?? (!hasRichContent ? text(input.task) : undefined);
  }
  if (!hasRichContent && !hasTextList(spec.body)) {
    throw new Failure('input', "card requires 'body', 'input.message', or another content section");
  }
  return spec;
}

function normalizeAskOptions(input: Obj): AskOption[] {
  const raw = list(input.options);
  if (raw.length < 2) throw new Failure('input', 'ask needs at least two options');
  const fallback = text(input.default);
  return raw.map((entry, index) => {
    if (isPlain(entry)) {
      const id = required(entry.id, `options[${index}].id`);
      const label = required(entry.label, `options[${index}].label`);
      const effect = text(entry.effect) ?? (fallback === label || fallback === id ? '默认动作' : '记录为答复');
      return { id, label, effect };
    }
    const label = required(entry, `options[${index}]`);
    return { id: String(index + 1), label, effect: fallback === label ? '默认动作' : '记录为答复' };
  });
}

function askDetail(input: Obj, approve: boolean): string[] {
  const lines: string[] = [];
  const from = arrayOfStrings(input.from);
  const approvers = arrayOfStrings(input.approve_from);
  if (from.length > 0) lines.push(`计票范围：${from.join('、')}`);
  if (approvers.length > 0) lines.push(`批准人：${approvers.join('、')}`);
  const complete = text(input.complete);
  if (complete) lines.push(`完成规则：${complete}`);
  const sla = text(input.sla);
  const onTimeout = text(input.on_timeout);
  if (sla) lines.push(`截止：${sla}${onTimeout ? `，超时：${onTimeout}` : ''}`);
  if (approve) lines.push('计数满足后仍需批准人答复，卡片点击本身不构成批准');
  return lines;
}

function askSpec(input: Obj, identity: { card_id: string; nonce: string }, askId: string): CardSpec {
  const options = normalizeAskOptions(input);
  const approve = arrayOfStrings(input.approve_from).length > 0;
  const task = required(input.task, 'input.task');
  return {
    card_id: identity.card_id,
    nonce: identity.nonce,
    title: text(input.card_title),
    handoff: {
      type: 'decision',
      issue: task,
      title: text(input.title) ?? '待你决定',
      task,
      key: askId,
      question: required(input.question, 'input.question'),
      options,
      detail: askDetail(input, approve),
      if_ignored: text(input.on_timeout) ?? (text(input.default) ? `不回答则按默认动作 ${text(input.default)}` : undefined),
      link: isPlain(input.link) && text(input.link.label) && text(input.link.url)
        ? { label: text(input.link.label), url: text(input.link.url), app_url: text(input.link.app_url) }
        : undefined,
    },
  };
}

// ---------------------------------------------------------------- adapter

export async function handleRequest(req: Obj, deps: AdapterDeps = {}): Promise<Obj> {
  const cfg = obj(req.config);
  const input = obj(req.input);
  const project = required(req.project, 'project');
  const env = deps.env ?? process.env;
  const runTool = deps.runTool ?? defaultRunTool;
  const timeoutMs = typeof cfg.timeout_ms === 'number' && cfg.timeout_ms > 0 ? cfg.timeout_ms : 60000;
  const sessionEnv = text(cfg.session_env) ?? 'AMG_SESSION_ID';
  const session = text(cfg.session_id) ?? text(env[sessionEnv]) ?? text(env.ANTIGRAVITY_CONVERSATION_ID) ?? '';
  const instance = text(cfg.resource_id) ?? 'amg-lark';
  const mode = channelMode(cfg);
  const store = () => new FileCardStore(resolveCardsDir(project, cfg));
  let storeHandle: FileCardStore | null = null;
  const getStore = () => {
    storeHandle ??= store();
    return storeHandle;
  };

  const verb = typeof req.verb === 'string' ? req.verb : '';
  const isCheck = req.object === 'integration' && verb === 'check';
  if (!isCheck && (req.object !== 'channel' || !['listen', 'notify', 'ask'].includes(verb))) {
    throw new Failure('unsupported', 'Unsupported AMG channel operation');
  }

  function stableIdFor(stableVerb: string, value: Obj): string {
    return text(value.id) ?? text(value.operation_key)
      ?? sha256(JSON.stringify({ verb: stableVerb, session, input: value })).slice(0, 32);
  }

  async function callTool(name: string, args: Json, operationId: string, write: boolean): Promise<unknown> {
    if (!session) {
      throw new Failure('amg_session_required', `AMG session is required: set integrations.amg.session_id or ${sessionEnv}`, 'none');
    }
    const result = await runTool({
      name,
      args,
      session,
      operationId,
      url: text(cfg.url),
      tokenFile: text(cfg.token_file),
      env,
      timeoutMs,
    });
    if (result.code !== 0) {
      const detail = (result.stderr || result.stdout || 'amg tool failed').trim().slice(0, 600);
      throw new Failure('amg_tool_failed', `${name}: ${detail}`, write ? 'unknown' : 'none');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout);
    } catch {
      throw new Failure('amg_protocol', `${name}: AMG stdout is not JSON: ${result.stdout.slice(0, 300)}`, write ? 'unknown' : 'none');
    }
    const value = obj(parsed);
    if (typeof value.error === 'string') throw new Failure('amg_tool_failed', `${name}: ${value.error}`, write ? 'unknown' : 'none');
    return parsed;
  }

  function resourceOf(receipt: Obj): { provider: 'amg'; instance: string; chat_id: string; receive_id_type: string } {
    return { provider: 'amg', instance, chat_id: text(receipt.chat_id) ?? '', receive_id_type: 'amg_thread' };
  }

  async function issueCard(spec: CardSpec, options: {
    verb: string;
    stableId: string;
    askId?: string;
    summary: string;
    title?: string;
    transport?: 'thread' | 'amg_send';
    eventId?: string;
  }): Promise<Obj> {
    const transport = options.transport ?? 'thread';
    const sendMode = options.eventId ? 'reply' : 'send';
    const identity = { card_id: text(spec.card_id) ?? createCardIdentity().card_id, nonce: text(spec.nonce) ?? createCardIdentity().nonce };
    spec.card_id = identity.card_id;
    spec.nonce = identity.nonce;
    const card = renderCard(spec);
    const issuedAt = nowIso(deps);
    const initialReceiveType = transport === 'amg_send'
      ? (sendMode === 'reply' ? 'amg_bot_channel' : 'amg_send')
      : 'amg_thread';
    const record: IssuedCard = {
      v: 1,
      card_id: identity.card_id,
      nonce: identity.nonce,
      status: 'sending',
      message_id: null,
      resource: { provider: 'amg', instance, chat_id: '', receive_id_type: initialReceiveType },
      kind: 'card',
      spec: JSON.parse(JSON.stringify(spec)) as Json,
      spec_sha256: sha256(JSON.stringify(card)),
      ask_id: options.askId,
      issued_at: issuedAt,
      updated_at: issuedAt,
      source: { app: 'factory-skillset', integration: 'amg', project, verb: options.verb, transport },
    };
    const current = getStore().getIssued(identity.card_id);
    if (current) {
      if (current.spec_sha256 === record.spec_sha256 && current.status === 'issued' && current.message_id) {
        return {
          message_id: current.message_id,
          card_id: current.card_id,
          nonce: current.nonce,
          chat_id: current.resource.chat_id,
          format: 'card',
          ...(transport === 'amg_send' ? { mode: sendMode === 'reply' ? 'bot_channel' : 'amg_send', transport: 'amg_send' } : {}),
          submitted: true,
          duplicate: true,
          approval: false,
        };
      }
      throw new Failure('card_id_collision', `card ${identity.card_id} was already issued differently`, 'none');
    }
    getStore().putIssued(record);
    try {
      if (transport === 'amg_send') {
        const receipt = obj(await callTool('amg_send', {
          format: 'amg.message.v1',
          target: instance,
          mode: sendMode,
          render_mode: 'card',
          ...(options.eventId ? { reply_to_event_id: options.eventId } : {}),
          ...(options.title ? { title: options.title } : {}),
          card,
        }, options.stableId, true));
        const ackId = text(receipt.message_id);
        if (ackId === undefined) {
          throw new Failure('amg_protocol', 'amg_send returned no message id; reconcile before retrying', 'unknown');
        }
        const chatId = text(receipt.chat_id) ?? text(receipt.conversation_id) ?? '';
        const resource = { provider: 'amg' as const, instance, chat_id: chatId, receive_id_type: initialReceiveType };
        getStore().updateIssued(identity.card_id, {
          status: 'issued',
          message_id: ackId,
          resource,
          ack: {
            message_id: ackId,
            chat_id: chatId,
            conversation_id: text(receipt.conversation_id) ?? null,
            provider: 'amg',
            tool: 'amg_send',
            mode: sendMode,
          },
        });
        return {
          message_id: ackId,
          card_id: identity.card_id,
          nonce: identity.nonce,
          chat_id: chatId,
          format: 'card',
          mode: sendMode === 'reply' ? 'bot_channel' : 'amg_send',
          transport: 'amg_send',
          submitted: true,
          approval: false,
          ack: 'amg_message_id',
          callback: { mode: 'amg_event', validation: 'card nonce operator message resource' },
        };
      }
      const receipt = obj(await callTool('lark_thread_open', {
        content: options.summary,
        title: options.title ?? options.summary.slice(0, 80),
        card: JSON.stringify(card),
      }, options.stableId, true));
      const cardMessageId = text(receipt.card_message_id);
      if (!cardMessageId) {
        throw new Failure('amg_card_unsupported', 'AMG lark_thread_open returned no card_message_id; upgrade AMG to the interactive-card capability', 'none');
      }
      const resource = resourceOf(receipt);
      getStore().updateIssued(identity.card_id, {
        status: 'issued',
        message_id: cardMessageId,
        resource,
        ack: {
          message_id: cardMessageId,
          text_message_id: text(receipt.message_id) ?? null,
          thread_id: text(receipt.thread_id) ?? null,
          chat_id: resource.chat_id,
          provider: 'amg',
          tool: 'lark_thread_open',
        },
      });
      return {
        message_id: cardMessageId,
        thread_id: text(receipt.thread_id) ?? null,
        channel: text(receipt.channel) ?? null,
        card_id: identity.card_id,
        nonce: identity.nonce,
        chat_id: resource.chat_id,
        format: 'card',
        submitted: true,
        approval: false,
        ack: 'amg_card_message_id',
        callback: { mode: 'amg_event', validation: 'card nonce operator message resource' },
      };
    } catch (cause) {
      const failure = cause instanceof Failure ? cause : new Failure('amg_tool_failed', String(cause), 'unknown');
      getStore().updateIssued(identity.card_id, { status: failure.outcome === 'unknown' ? 'unknown' : 'failed' });
      throw failure;
    }
  }

  // -------------------------------------------------------------- check

  if (isCheck) {
    const factoryPersist = obj(obj(req.factory).persist);
    if (text(factoryPersist.bot_mode) === 'assistant') {
      return {
        checks: [{
          name: 'amg-internal',
          ok: true,
          session,
          detail: 'persist.bot_mode=assistant: external human IM channel check skipped; AMG is scoped to internal A2A / Inbox collaboration',
        }],
        live_ready: true,
        bot_mode: 'assistant',
        channel_mode: 'assistant_internal',
      };
    }
    // amg_channels reports the facts per resource; a missing tool is a fact about
    // the AMG build, so it degrades the check instead of throwing.
    const configuredResource = text(cfg.resource_id);
    let channelsError: Failure | undefined;
    let larkFound = false;
    let larkApp: Obj = {};
    try {
      const raw = await callTool('amg_channels', {}, '', false);
      const channels = list(Array.isArray(raw) ? raw : obj(raw).apps).filter(isPlain);
      const match = channels.find((entry) => (text(entry.app_id) ?? text(entry.id)) === 'lark');
      larkFound = match !== undefined;
      larkApp = obj(match);
    } catch (cause) {
      if (!(cause instanceof Failure)) throw cause;
      channelsError = cause;
    }
    const supported = larkFound && larkApp.supported === true;
    const resources = list(larkApp.resources).filter(isPlain);
    let selected: Obj | undefined;
    let selectionProblem: ChannelNextAction | undefined;
    if (channelsError) {
      const missingTool = /unknown[_ ]tool|tool_not_found/i.test(channelsError.message);
      selectionProblem = {
        kind: 'human',
        detail: missingTool ? 'upgrade AMG to a build that exposes amg_channels, then re-run check' : channelsError.message,
      };
    } else if (!larkFound) {
      let detail = 'amg_channels and amg_catalog could not confirm a lark bot_channel; inspect the effective lark plugin in AMG';
      if (mode === 'bot_channel') {
        try {
          const catalog = await callTool('amg_catalog', { app_id: 'lark' }, '', false);
          const apps = list(Array.isArray(catalog) ? catalog : obj(catalog).apps);
          const app = obj(obj(catalog).id === 'lark' ? catalog : apps.find((entry) => obj(entry).id === 'lark'));
          if (app.id === 'lark' && app.enabled === false) {
            detail = 'the lark App is disabled in AMG; enable it before checking bot_channel';
          } else if (app.id === 'lark') {
            detail = 'the lark App is registered in catalog but absent from amg_channels; check the effective lark plugin bot_channel declaration';
          } else {
            detail = 'the AMG catalog returned no lark App; check the gateway and plugin registration';
          }
        } catch (error) {
          if (!(error instanceof Failure)) throw error;
        }
      }
      selectionProblem = { kind: 'human', detail };
    } else if (configuredResource) {
      selected = resources.find((entry) => text(entry.resource_id) === configuredResource);
      if (selected === undefined) {
        selectionProblem = { kind: 'config', detail: `integrations.amg.resource_id ${configuredResource} is not a resource of the AMG lark App; set it to a bound resource_id` };
      }
    } else if (resources.length === 1) {
      selected = resources[0];
    } else if (resources.length === 0) {
      selectionProblem = { kind: 'human', detail: 'the AMG lark App has no resource yet; bind the owner DM in AMG and re-run check' };
    } else {
      const known = resources.map((entry) => text(entry.resource_id) ?? '?').join(', ');
      selectionProblem = { kind: 'config', detail: `the AMG lark App has ${resources.length} resources, so the adapter does not guess; set integrations.amg.resource_id to one of: ${known}` };
    }
    const bound = selected !== undefined && selected.bound === true;
    const verified = selected !== undefined && selected.verified === true;
    const ownerId = selected === undefined ? null : text(selected.owner_id) ?? null;
    const resourceId = (selected === undefined ? undefined : text(selected.resource_id)) ?? instance;

    // `amg_session_facts` answers only for the calling session, so it is the one
    // source that can prove the selected resource belongs to this session's
    // owner. A build without the tool is not evidence of a match.
    let sessionOwnerId: string | null = null;
    let ownerMatches: boolean | null = null;
    let ownerProblem: ChannelNextAction | undefined;
    if (selected !== undefined) {
      try {
        const sessionFacts = obj(obj(await callTool('amg_session_facts', {}, '', false)).session);
        sessionOwnerId = text(sessionFacts.owner_id) ?? null;
        ownerMatches = sessionOwnerId !== null && ownerId !== null ? sessionOwnerId === ownerId : null;
        if (ownerMatches === null) {
          ownerProblem = {
            kind: 'human',
            detail: 'owner unverified: AMG reported no owner_id for this session or resource; upgrade AMG so amg_session_facts and amg_channels report owner_id, then re-run check',
          };
        } else if (!ownerMatches) {
          ownerProblem = {
            kind: 'config',
            detail: `integrations.amg.resource_id ${resourceId} is bound to owner ${ownerId}, not to this session's owner ${sessionOwnerId}; set integrations.amg.resource_id to a resource bound to this owner, then re-run check`,
          };
        }
      } catch (cause) {
        if (!(cause instanceof Failure)) throw cause;
        const unregistered = /unknown amg session id/i.test(cause.message);
        ownerProblem = {
          kind: 'human',
          detail: unregistered
            ? 'owner unverified: this session is not registered in AMG (unknown AMG Session ID); launch the role through AMG or cli.mjs role --group-id'
            : 'owner unverified: amg_session_facts did not answer for this session; upgrade AMG to a build that exposes amg_session_facts, then re-run check',
        };
      }
    }

    // thread mode keeps the lark app enabled rule and never needs amg_channels;
    // bot_channel readiness is decided by the amg_channels facts above.
    let appEnabled = false;
    if (mode === 'thread') {
      const catalog = await callTool('amg_catalog', { app_id: 'lark' }, '', false);
      const catalogObj = obj(catalog);
      const apps = Array.isArray(catalog)
        ? catalog
        : Array.isArray(catalogObj.apps)
          ? catalogObj.apps
          : catalogObj.id === 'lark'
            ? [catalogObj]
            : [];
      const app = obj(apps.find((entry) => isPlain(entry) && entry.id === 'lark'));
      appEnabled = app.enabled !== false && app.id === 'lark';
    }

    const facts = `supported=${supported}, bound=${bound}, verified=${verified}`;
    const ownerFact = ownerMatches === null ? 'unverified' : ownerMatches ? 'matched' : 'mismatch';
    let ok: boolean;
    let detail: string;
    let nextAction: ChannelNextAction | undefined;
    if (mode === 'thread') {
      // Documented migration fallback: an explicit `channel_mode: thread` keeps
      // working on an AMG build that has no amg_channels.
      ok = appEnabled;
      detail = `${facts}; ${appEnabled ? 'AMG lark app is enabled' : 'AMG lark app is missing or disabled'}`;
      if (!appEnabled) nextAction = { kind: 'human', detail: 'enable the lark App in AMG (amg_catalog) and re-run check' };
    } else if (channelsError) {
      ok = false;
      detail = 'amg_channels unavailable';
      nextAction = selectionProblem;
    } else {
      const problem = selectionProblem ?? ownerProblem ?? botChannelProblem(supported, bound, verified);
      ok = problem === undefined;
      detail = problem === undefined
        ? `${facts}, owner=${ownerFact}; bot_channel replies are ready`
        : `${facts}, owner=${ownerFact}; ${problem.detail}`;
      nextAction = problem;
    }

    return {
      checks: [{
        name: 'amg-lark',
        ok,
        session,
        resource_id: resourceId,
        detail,
      }],
      live_ready: ok,
      channel_mode: mode,
      bot_channel: { supported, bound, verified, owner_id: ownerId, owner_matches: ownerMatches, session_owner_id: sessionOwnerId },
      text_contract: { tool: 'lark_reply', requires: 'event_id' },
      card_contract: {
        render: 'feishu_schema_2_0',
        send: { tool: 'lark_thread_open', card_field: 'card', ack: 'card_message_id' },
        callback: { transport: 'AMG card.action event', subscription: 'AMG', validation: 'card nonce operator message resource' },
        store: resolveCardsDir(project, cfg),
      },
      ...(nextAction === undefined ? {} : { next_action: nextAction }),
    };
  }

  // -------------------------------------------------------------- listen

  if (verb === 'listen') {
    const limit = input.limit === undefined ? 50 : input.limit;
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new Failure('input', 'limit must be between 1 and 100');
    }
    const args: Json = { app_id: 'lark', scope: 'retained', limit };
    if (input.since !== undefined) args.cursor = required(input.since, 'since');
    const rawResult = await callTool('amg_app', args, '', false);
    const result = obj(rawResult);
    const rawEvents = Array.isArray(rawResult) ? rawResult : Array.isArray(result.events) ? result.events : [];
    const messages: Obj[] = [];
    const cardActions: Obj[] = [];
    // An event can arrive without its payload; hydrating it through amg_open
    // is what makes the human's text and chat type readable at all.
    const events = await Promise.all(rawEvents.map(async (raw) => {
      const event = obj(raw);
      const eventId = text(event.id);
      if (isPlain(event.data) || !eventId) return event;
      const opened = obj(await callTool('amg_open', { event_id: eventId }, '', false));
      const content = text(opened.content);
      if (!content) return event;
      try {
        const parsed = JSON.parse(content);
        return isPlain(parsed) ? { ...event, ...parsed } : event;
      } catch {
        return event;
      }
    }));
    for (const event of events) {
      const type = text(event.type);
      const data = obj(event.data);
      if (type === 'card.action') {
        cardActions.push(event);
        continue;
      }
      if (!['message.mention', 'message.received', 'thread.reply'].includes(type ?? '')) continue;
      messages.push({
        id: text(data.message_id) ?? null,
        // The AMG event id, not the platform message id, is the address a
        // channel-mode reply answers: `channel notify --event-id` takes this.
        event_id: text(event.id) ?? null,
        chat_id: text(data.chat_id) ?? null,
        chat_type: text(data.chat_type) ?? null,
        thread_id: text(data.thread_id) ?? null,
        author: {
          id: text(data.sender) ?? null,
          type: text(data.sender_type) ?? 'unknown',
          id_type: 'open_id',
        },
        create_time: text(event.occurred_at) ?? null,
        type: text(data.message_type) ?? null,
        content: text(data.text) ?? '',
        mentions_bot: data.mentions_bot === true,
      });
    }
    return {
      resource_id: instance,
      messages,
      card_actions: {
        available: true,
        transport: 'AMG card.action event; pass it to receive.ts, do not treat it as a chat message',
        count: cardActions.length,
      },
      has_more: result.has_more === true,
      page_token: text(result.next_cursor) ?? text(result.page_token) ?? null,
      cursor: text(result.next_cursor) ?? null,
    };
  }

  // -------------------------------------------------------------- notify

  if (verb === 'notify') {
    const format = text(input.format) ?? (isPlain(input.card) ? 'card' : 'text');
    if (!['text', 'card'].includes(format)) throw new Failure('input', 'format must be text or card');
    const stableId = stableIdFor('notify', input);
    if (format === 'text') {
      const message = required(input.text ?? input.message ?? defaultText(input), 'input.message');
      const eventId = text(input.event_id);
      if (mode === 'bot_channel' && eventId === undefined) {
        throw new Failure(
          'channel_reply_required',
          'notify text in channel_mode=bot_channel answers one inbound event: pass input.event_id (the AMG event being answered), or set integrations.amg.channel_mode=thread to post into the session thread lane',
          'none',
        );
      }
      if (req.dry_run === true) {
        return {
          dry_run: true,
          operation: 'notify',
          format: 'text',
          mode,
          text: message,
          event_id: eventId ?? null,
          approval: false,
        };
      }
      if (mode === 'bot_channel') {
        const reply = obj(await callTool('lark_reply', { event_id: eventId, content: message }, stableId, true));
        const replyId = text(reply.message_id);
        if (replyId === undefined) throw new Failure('amg_protocol', 'lark_reply returned no message id; reconcile before retrying', 'unknown');
        const verificationProblem = text(reply.verification_problem);
        return {
          message_id: replyId,
          conversation_id: text(reply.conversation_id) ?? null,
          format: 'text',
          mode: 'bot_channel',
          verified: reply.verified === true,
          ...(verificationProblem === undefined ? {} : { verification_problem: verificationProblem }),
          request_id: stableId,
          kind: 'notify',
          submitted: true,
          approval: false,
          ack: 'amg_message_id',
        };
      }
      const receipt = obj(await callTool('lark_thread_open', {
        content: message,
        title: text(input.title) ?? '',
      }, stableId, true));
      const messageId = text(receipt.message_id) ?? text(receipt.root_message_id);
      if (!messageId) throw new Failure('amg_protocol', 'lark_thread_open returned no message id; reconcile before retrying', 'unknown');
      return {
        message_id: messageId,
        thread_id: text(receipt.thread_id) ?? null,
        chat_id: text(receipt.chat_id) ?? null,
        request_id: stableId,
        kind: 'notify',
        format: 'text',
        mode: 'thread',
        submitted: true,
        approval: false,
        ack: 'amg_message_id',
      };
    }
    const spec = messageSpec(input, createCardIdentity());
    const summary = text(input.message) ?? text(input.text) ?? defaultText(input) ?? '任务卡片';
    const messageId = text(input.message_id);
    if (messageId !== undefined) {
      const card = renderCard(spec);
      if (req.dry_run === true) {
        return {
          dry_run: true,
          operation: 'notify',
          format: 'card',
          mode: 'update',
          message_id: messageId,
          card_id: spec.card_id,
          nonce: spec.nonce,
          card,
          approval: false,
        };
      }
      const receipt = obj(await callTool('amg_send', {
        format: 'amg.message.v1',
        target: instance,
        mode: 'update',
        message_id: messageId,
        card,
      }, stableId, true));
      if (spec.card_id && getStore().getIssued(spec.card_id)) {
        getStore().updateIssued(spec.card_id, {
          spec: JSON.parse(JSON.stringify(spec)) as Json,
          spec_sha256: sha256(JSON.stringify(card)),
        });
      }
      return {
        message_id: text(receipt.message_id) ?? messageId,
        card_id: spec.card_id,
        nonce: spec.nonce,
        format: 'card',
        mode: 'update',
        updated: true,
        submitted: true,
        approval: false,
        ack: 'amg_message_id',
      };
    }
    if (text(input.transport) === 'amg_send') {
      const eventId = text(input.event_id);
      const sendMode = eventId ? 'reply' : 'send';
      const title = text(input.title);
      if (req.dry_run === true) {
        return {
          dry_run: true,
          operation: 'notify',
          format: 'card',
          mode: sendMode === 'reply' ? 'bot_channel' : 'amg_send',
          transport: 'amg_send',
          card_id: spec.card_id,
          nonce: spec.nonce,
          card: renderCard(spec),
          ...(eventId ? { event_id: eventId } : {}),
          approval: false,
        };
      }
      return await issueCard(spec, {
        verb: 'notify',
        stableId,
        summary,
        title,
        transport: 'amg_send',
        eventId,
      });
    }
    if (req.dry_run === true) {
      return {
        dry_run: true,
        operation: 'notify',
        format: 'card',
        mode: 'thread',
        card_id: spec.card_id,
        nonce: spec.nonce,
        card: renderCard(spec),
        lane_note: CARD_LANE_NOTE,
        approval: false,
      };
    }
    const issued = await issueCard(spec, { verb: 'notify', stableId, summary, title: text(input.title) });
    return { ...issued, mode: 'thread', lane_note: CARD_LANE_NOTE };
  }

  // -------------------------------------------------------------- ask

  const op = text(input.op) ?? 'send';
  if (!['send', 'get', 'close'].includes(op)) throw new Failure('input', 'ask op must be send, get or close');
  if (op !== 'send') {
    const askId = required(input.ask_id ?? input.id, 'ask_id');
    if (req.dry_run === true) return { dry_run: true, operation: `ask.${op}`, ask_id: askId, mode: 'thread' };
    const found = getStore().getAsk(askId);
    if (!found) throw new Failure('unknown_ask', `no ask ${askId} in the card store`);
    if (op === 'close') {
      if (found.status === 'closed') return { ask_id: askId, status: 'closed', changed: false, mode: 'thread', approval: false };
      getStore().updateAsk(askId, { status: 'closed', closed_at: nowIso(deps) });
      return { ask_id: askId, status: 'closed', changed: true, mode: 'thread', approval: false };
    }
    const receipts = getStore().listReceipts().filter((receipt) => receipt.ask_id === askId);
    return {
      ask: found,
      ask_id: found.ask_id,
      status: found.status,
      mode: 'thread',
      ack: { message_id: found.message_id, card_id: found.card_id, provider: 'amg' },
      answers: receipts.map((receipt) => ({
        option: receipt.opt,
        option_label: found.options.find((option) => option.id === receipt.opt)?.label ?? null,
        operator: receipt.operator,
        source: receipt.source,
        trust: receipt.trust,
        counts_toward: receipt.counts_toward,
        eligible_approver: receipt.eligible_approver,
        authority: false,
        approval: false,
        recorded_at: receipt.recorded_at,
      })),
      answer_count: receipts.length,
      approval: false,
      note: 'a recorded answer is not an approval; completion and approval stay with the caller',
    };
  }

  const task = required(input.task, 'input.task');
  const question = required(input.question, 'input.question');
  const options = normalizeAskOptions(input);
  const from = arrayOfStrings(input.from);
  if (from.length === 0) throw new Failure('input', 'input.from must name at least one counting member');
  const approveFrom = arrayOfStrings(input.approve_from);
  const complete = required(input.complete, 'input.complete');
  if (!/^(any|all|quorum:[1-9][0-9]*)$/.test(complete)) throw new Failure('input', 'complete must be any, all or quorum:<n>');
  const onTimeout = text(input.on_timeout);
  if (approveFrom.length > 0 && onTimeout !== undefined && onTimeout !== 'escalate') {
    throw new Failure('input', 'an approval ask may only use on_timeout=escalate');
  }
  const stableId = stableIdFor('ask', input);
  const askId = text(input.ask_id) ?? `ask_${stableId.slice(0, 16)}`;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(askId)) throw new Failure('input', 'ask_id has an invalid shape');
  const format = text(input.format) ?? 'card';
  if (!['text', 'card'].includes(format)) throw new Failure('input', 'format must be text or card');
  const defaultOption = text(input.default);
  if (defaultOption && !options.some((option) => option.label === defaultOption || option.id === defaultOption)) {
    throw new Failure('input', 'default must be one of the options');
  }
  const existing = getStore().getAsk(askId);
  if (existing) {
    if (existing.task === task && existing.question === question) {
      return { ask_id: askId, message_id: existing.message_id, status: existing.status, duplicate: true, mode: 'thread', approval: false };
    }
    throw new Failure('ask_exists', `ask ${askId} already exists with different content; close it first`);
  }
  const baseAsk: Omit<AskRecord, 'card_id' | 'message_id' | 'status' | 'created_at' | 'updated_at' | 'answer_count' | 'approval' | 'chat_id' | 'instance'> = {
    v: 1,
    ask_id: askId,
    task,
    question,
    options,
    default: defaultOption,
    from,
    approve_from: approveFrom,
    complete,
    approve: approveFrom.length > 0,
    sla: text(input.sla),
    on_timeout: onTimeout,
  };
  const createdAt = nowIso(deps);
  const record: AskRecord = {
    ...baseAsk,
    status: 'open',
    card_id: null,
    message_id: null,
    chat_id: '',
    instance,
    created_at: createdAt,
    updated_at: createdAt,
    answer_count: 0,
    approval: false,
  };
  const transport = text(input.transport) ?? 'thread';
  if (!['thread', 'amg_send'].includes(transport)) throw new Failure('input', 'transport must be thread or amg_send');
  const eventId = text(input.event_id);

  if (format === 'text') {
    const lines = [
      question,
      '',
      '选项：',
      ...options.map((option, index) => `${index + 1}. ${option.label}${option.effect === '默认动作' ? '（默认）' : ''}`),
      '',
      `上下文：${task}`,
    ];
    if (req.dry_run === true) return { dry_run: true, operation: 'ask.send', format: 'text', ask_id: askId, mode: 'thread', text: lines.join('\n'), approval: false };
    getStore().putAsk(record);
    const receipt = obj(await callTool('lark_thread_open', { content: lines.join('\n'), title: task }, askId, true));
    const messageId = text(receipt.message_id) ?? text(receipt.root_message_id);
    if (!messageId) throw new Failure('amg_protocol', 'lark_thread_open returned no message id for the ask', 'unknown');
    getStore().updateAsk(askId, { message_id: messageId, chat_id: text(receipt.chat_id) ?? '' });
    return { ask_id: askId, message_id: messageId, format: 'text', mode: 'thread', submitted: true, approval: false, answers_recorded: false };
  }

  const identity = createCardIdentity();
  const spec = askSpec(input, identity, askId);
  const summary = text(input.title) ?? `待你决定：${question}`;
  if (req.dry_run === true) {
    if (transport === 'amg_send') {
      return {
        dry_run: true,
        operation: 'ask.send',
        format: 'card',
        ask_id: askId,
        mode: eventId ? 'bot_channel' : 'amg_send',
        transport: 'amg_send',
        card_id: identity.card_id,
        nonce: identity.nonce,
        card: renderCard(spec),
        ...(eventId ? { event_id: eventId } : {}),
        approval: false,
      };
    }
    return { dry_run: true, operation: 'ask.send', format: 'card', ask_id: askId, mode: 'thread', card_id: identity.card_id, nonce: identity.nonce, card: renderCard(spec), approval: false };
  }
  getStore().putAsk(record);
  const result = await issueCard(spec, {
    verb: 'ask',
    stableId,
    askId,
    summary,
    title: text(input.card_title) ?? task,
    transport: transport as 'thread' | 'amg_send',
    eventId,
  });
  const cardId = text(result.card_id);
  const messageId = text(result.message_id);
  if (!cardId || !messageId) throw new Failure('amg_protocol', 'ask card has no AMG receipt', 'unknown');
  getStore().updateAsk(askId, { card_id: cardId, message_id: messageId, chat_id: text(result.chat_id) ?? '' });
  const askMode = transport === 'amg_send' ? (eventId ? 'bot_channel' : 'amg_send') : 'thread';
  return { ...result, ask_id: askId, request_id: askId, kind: 'ask', mode: askMode, approval: false, answers_recorded: false };
}

export function createAdapter(deps: AdapterDeps = {}): (req: Obj) => Promise<CreateAdapterResult> {
  return async (req: Obj): Promise<CreateAdapterResult> => {
    try {
      return { ok: true, data: await handleRequest(req, deps) };
    } catch (cause) {
      if (cause instanceof SpecError) return { ok: false, error: { code: cause.code, message: cause.message, outcome: 'none' } };
      if (cause instanceof Failure) return { ok: false, error: { code: cause.code, message: cause.message, outcome: cause.outcome } };
      return { ok: false, error: { code: 'adapter', message: cause instanceof Error ? cause.message : 'Adapter failed', outcome: 'none' } };
    }
  };
}

if (import.meta.main) {
  const req = await Bun.stdin.json();
  const result = await createAdapter()(isPlain(req) ? req : {});
  console.log(JSON.stringify(result));
  if (!result.ok) process.exitCode = 1;
}
