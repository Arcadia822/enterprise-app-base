// Feishu Schema 2.0 canonical card compiler for a portrait phone screen.
//
// Pure single-template compiler: no network, no credentials, no host paths, no
// operator identities and no provider-specific commands. Callers supply every
// Epic, task, blocker, question and button action. The only fixed vocabulary is
// the single canonical card shape (1-line header, answer-first summary,
// Epic-grouped progress rows, optional stray other_tasks, non-empty blockers,
// focused single-handoff box, default-collapsed 1-line task list) and the
// callback op names that `actions.ts` validates.

import { randomBytes } from 'node:crypto';

export const MAX_PAYLOAD_BYTES = 24000;
export const ELEMENT_BUDGET = 190;

export type Obj = Record<string, unknown>;

export type HandoffType = 'decision' | 'action' | 'error';
export type TaskState = 'waiting' | 'blocked' | 'running' | 'queued' | 'paused' | 'backlog' | 'done';
export type CardStatus = 'active' | 'done' | 'blocked' | 'error';

export const HANDOFF_TYPES: readonly HandoffType[] = ['decision', 'action', 'error'];
export const TASK_STATE_ORDER: readonly TaskState[] = ['waiting', 'blocked', 'running', 'queued', 'paused', 'backlog', 'done'];
export const CARD_STATUSES: readonly CardStatus[] = ['active', 'done', 'blocked', 'error'];

export const EPIC_COLORS: readonly string[] = ['purple', 'blue', 'indigo', 'turquoise', 'wathet', 'orange'];
export const EPIC_ICONS: readonly string[] = ['🔑', '📊', '🚀', '🧩', '⚙️', '📌'];

export const VALID_FONT_COLORS: ReadonlySet<string> = new Set([
  'red', 'orange', 'yellow', 'green', 'turquoise', 'wathet', 'blue',
  'indigo', 'purple', 'violet', 'carmine', 'grey', 'neutral',
]);

export const VALID_HEADER_TEMPLATES: ReadonlySet<string> = new Set([
  'blue', 'wathet', 'turquoise', 'green', 'yellow', 'orange', 'red',
  'carmine', 'violet', 'purple', 'indigo', 'grey', 'default',
]);

// handoff type -> (emoji, verb, font colour)
export const HANDOFF_STYLE: Record<HandoffType, readonly [string, string, string]> = {
  decision: ['🙋', '待你决策', 'orange'],
  action: ['🛠', '待你操作', 'orange'],
  error: ['⛔', '异常待处理', 'red'],
};

const HANDOFF_HEADER_PREFIX: Record<HandoffType, readonly [string, string, string]> = {
  decision: ['🙋 待你决策 · ', '🙋', '待你决策'],
  action: ['🛠 待你操作 · ', '🛠', '待你操作'],
  error: ['⛔ 异常待处理 · ', '⛔', '异常待处理'],
};

export const HANDOFF_BG: Record<HandoffType, string> = {
  decision: 'orange-50',
  action: 'red-50',
  error: 'red-50',
};

export const STATE_STYLE: Record<TaskState, readonly [string, string]> = {
  waiting: ['待接手', 'orange'],
  blocked: ['阻塞', 'red'],
  running: ['进行中', 'blue'],
  queued: ['排队', 'wathet'],
  paused: ['已暂停', 'neutral'],
  backlog: ['待办', 'grey'],
  done: ['已完成', 'green'],
};

const SUMMARY_COUNT_ORDER: readonly TaskState[] = ['running', 'waiting', 'blocked', 'queued', 'paused', 'backlog', 'done'];

export class SpecError extends Error {
  readonly code: string;

  constructor(message: string, code = 'invalid_card_spec') {
    super(message);
    this.name = 'SpecError';
    this.code = code;
  }
}

function isPlainObject(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function required(obj: Obj, key: string, where: string): string {
  const value = obj[key];
  if (value === undefined || value === null || String(value).trim() === '') {
    throw new SpecError(`${where} requires '${key}'`, 'missing_card_field');
  }
  return String(value);
}

function optionalString(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw new SpecError('expected a string', 'invalid_card_field');
  return value.trim().length > 0 ? value : undefined;
}

function oneLine(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function truncateCodepoints(value: string, max: number): string {
  const chars = Array.from(value);
  return chars.length <= max ? value : chars.slice(0, max).join('');
}

function truncateButtonLabel(value: string, max = 24): string {
  const chars = Array.from(value);
  if (chars.length <= max) return value;
  return `${chars.slice(0, max - 1).join('')}…`;
}

function stringOrStrings(value: unknown, where: string): string[] {
  if (value === undefined || value === null) return [];
  if (typeof value === 'string') {
    return value
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const item of value) {
      if (typeof item !== 'string') {
        throw new SpecError(`${where} entries must be strings`, 'invalid_card_field');
      }
      const trimmed = item.trim();
      if (trimmed.length > 0) out.push(trimmed);
    }
    return out;
  }
  throw new SpecError(`${where} must be a string or string[]`, 'invalid_card_field');
}

// ---------------------------------------------------------------- primitives

export function md(content: string, align?: string, size?: string): Obj {
  const el: Obj = { tag: 'markdown', content };
  if (align) el.text_align = align;
  if (size) el.text_size = size;
  return el;
}

export function grey(text: string): string {
  return `<font color='grey'>${text}</font>`;
}

export function hr(): Obj {
  return { tag: 'hr' };
}

export function box(children: Obj[], bg: string): Obj {
  return {
    tag: 'column_set',
    flex_mode: 'stretch',
    background_style: bg,
    columns: [{
      tag: 'column',
      width: 'weighted',
      weight: 1,
      padding: '12px 14px',
      vertical_spacing: '8px',
      elements: children,
    }],
  };
}

export interface ButtonOptions {
  value?: Obj;
  url?: string;
  app_url?: string;
  primary?: boolean;
  disabled?: boolean;
  confirm?: string;
}

export function button(text: string, options: ButtonOptions = {}): Obj {
  const btn: Obj = {
    tag: 'button',
    text: { tag: 'plain_text', content: text },
    type: options.primary ? 'primary_filled' : 'default',
    size: options.primary ? 'medium' : 'small',
  };
  if (options.url) {
    const behavior: Obj = { type: 'open_url', default_url: options.url };
    if (options.app_url) {
      behavior.pc_url = options.app_url;
      behavior.ios_url = options.app_url;
      behavior.android_url = options.app_url;
    }
    btn.behaviors = [behavior];
  } else {
    btn.behaviors = [{ type: 'callback', value: options.value ?? {} }];
  }
  if (options.disabled && !options.url) btn.disabled = true;
  if (options.confirm && !options.disabled) {
    btn.confirm = {
      title: { tag: 'plain_text', content: `确认${text}？` },
      text: { tag: 'plain_text', content: options.confirm },
    };
  }
  return btn;
}

export function buttonRow(buttons: Obj[]): Obj {
  return {
    tag: 'column_set',
    flex_mode: 'flow',
    horizontal_spacing: '8px',
    columns: buttons.map((b) => ({ tag: 'column', width: 'auto', elements: [b] })),
  };
}

export function countElements(el: Obj): number {
  let count = 1;
  for (const key of ['columns', 'elements']) {
    const sub = el[key];
    if (!Array.isArray(sub)) continue;
    for (const item of sub) {
      if (isPlainObject(item) && typeof item.tag === 'string') count += countElements(item);
    }
  }
  return count;
}

export function envelopeBytes(card: Obj): number {
  const envelope: Obj = {
    receive_id: 'x'.repeat(128),
    root_id: 'x'.repeat(128),
    msg_type: 'interactive',
    content: JSON.stringify(card),
    uuid: '0'.repeat(36),
  };
  return Buffer.byteLength(JSON.stringify(envelope), 'utf8');
}

// ---------------------------------------------------------------- sections

export interface EpicItem {
  title: string;
  progress?: string | number;
  color?: string;
  icon?: string;
  summary: string;
}

function formatEpicProgress(value: unknown, where: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new SpecError(`${where} progress must be a finite number or string`, 'invalid_card_field');
    }
    return `${value}%`;
  }
  if (typeof value === 'string') {
    const cleaned = oneLine(value);
    return cleaned.length > 0 ? cleaned : undefined;
  }
  throw new SpecError(`${where} progress must be a string or number`, 'invalid_card_field');
}

export function renderEpics(epics: Obj[]): Obj[] {
  const elements: Obj[] = [];
  for (let i = 0; i < epics.length; i += 1) {
    const raw = epics[i];
    if (!isPlainObject(raw)) {
      throw new SpecError(`epics[${i}] must be an object`, 'invalid_card_field');
    }
    const where = `epics[${i}]`;
    const title = oneLine(required(raw, 'title', where));
    const summary = required(raw, 'summary', where).trim();
    const rawColor = optionalString(raw.color);
    const color = rawColor ? rawColor.trim().toLowerCase() : EPIC_COLORS[i % EPIC_COLORS.length]!;
    if (!VALID_FONT_COLORS.has(color)) {
      throw new SpecError(`${where} (${title}) has unknown color ${JSON.stringify(rawColor)}`, 'invalid_card_field');
    }
    const rawIcon = optionalString(raw.icon);
    const icon = rawIcon ? oneLine(rawIcon) : EPIC_ICONS[i % EPIC_ICONS.length]!;
    const progress = formatEpicProgress(raw.progress, where);
    const label = progress ? `${title} · ${progress}` : title;
    elements.push(md(`<font color='${color}'>${icon} **${label}**</font>：${summary}`));
  }
  return elements;
}

export interface OtherTasksItem {
  title?: string;
  icon?: string;
  color?: string;
  summary: string;
}

export function renderOtherTasks(raw: unknown): Obj | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string') {
    const summary = raw.trim();
    if (!summary) return null;
    return md(`<font color='grey'>📌 **其他任务**</font>：${summary}`);
  }
  if (!isPlainObject(raw)) {
    throw new SpecError('other_tasks must be a string or object', 'invalid_card_field');
  }
  const summary = optionalString(raw.summary)?.trim();
  if (!summary) return null;
  const title = optionalString(raw.title) ? oneLine(optionalString(raw.title)!) : '其他任务';
  const rawIcon = optionalString(raw.icon);
  const icon = rawIcon ? oneLine(rawIcon) : '📌';
  const rawColor = optionalString(raw.color);
  const color = rawColor ? rawColor.trim().toLowerCase() : 'grey';
  if (!VALID_FONT_COLORS.has(color)) {
    throw new SpecError(`other_tasks has unknown color ${JSON.stringify(rawColor)}`, 'invalid_card_field');
  }
  return md(`<font color='${color}'>${icon} **${title}**</font>：${summary}`);
}

export function renderBlockers(blockers: string[]): Obj | null {
  if (blockers.length === 0) return null;
  if (blockers.length === 1) {
    return md(`<font color='red'>🚧 **阻塞**</font>：${blockers[0]}`);
  }
  return md(`<font color='red'>🚧 **阻塞**</font>\n${blockers.map((line) => `• ${line}`).join('\n')}`);
}

export interface BaseAction {
  v: 1;
  card: string;
  nonce: string;
}

export interface HandoffOption {
  /** Machine key passed in callback payload only; never rendered in markdown or button text. */
  id: string;
  /** Concise Chinese user-facing option title. */
  label: string;
  /** Optional concise Chinese button text override (defaults to label). */
  button_label?: string;
  effect: string;
  recommended?: boolean;
}

export interface HandoffItem {
  type: HandoffType;
  issue?: string;
  id?: string;
  title: string;
  task?: string;
  key?: string;
  waiting?: string;
  snoozed?: string;
  resolved?: string;
  if_ignored?: string;
  detail?: string | string[];
  link?: { label?: string; url?: string; app_url?: string };
  question?: string;
  options?: HandoffOption[];
  request?: string;
  steps?: string | string[];
  reason?: string;
  relaunch?: boolean;
}

export function renderHandoff(item: Obj, base: BaseAction, resolved: boolean): Obj {
  if (!isPlainObject(item)) {
    throw new SpecError('handoff item must be an object', 'invalid_card_field');
  }
  const type = item.type;
  if (typeof type !== 'string' || !HANDOFF_TYPES.includes(type as HandoffType)) {
    throw new SpecError(`handoff type must be decision, action or error, got ${JSON.stringify(type)}`, 'unknown_handoff_type');
  }
  const handoffType = type as HandoffType;
  const issue = optionalString(item.issue) ?? optionalString(item.id) ?? optionalString(item.task);
  if (!issue) {
    throw new SpecError("handoff requires 'issue', 'id', or 'task'", 'missing_card_field');
  }
  const where = `${handoffType} handoff ${issue}`;
  const style = HANDOFF_STYLE[handoffType];
  const taskId = optionalString(item.task) ?? issue;
  const value: Obj = { ...base, task: taskId };
  const key = optionalString(item.key) ?? (handoffType === 'decision' ? taskId : undefined);
  if (key) value.key = key;
  const disabled = resolved || Boolean(optionalString(item.resolved));

  let meta = `${style[0]} ${style[1]}`;
  const waiting = optionalString(item.waiting);
  if (waiting) meta += ` · 已等 ${waiting}`;

  const children: Obj[] = [
    md(`**${issue}  ${oneLine(required(item, 'title', where))}**\n<font color='${style[2]}'>${meta}</font>`),
  ];
  if (!disabled) {
    const snoozed = optionalString(item.snoozed);
    if (snoozed) children.push(md(grey(`⏰ 已推迟，${snoozed} 再提醒`), undefined, 'notation'));
  }

  const detail = stringOrStrings(item.detail, `${where}.detail`);
  for (const line of detail) children.push(md(grey(line), undefined, 'notation'));

  const primary: Obj[] = [];
  if (handoffType === 'decision') {
    children.push(md(required(item, 'question', where)));
    const options = item.options;
    if (!Array.isArray(options) || options.length < 2) {
      throw new SpecError(`${where} needs at least two options`, 'invalid_decision_options');
    }
    const decisionKey = key ?? taskId;
    const hasRecommended = options.some((raw) => isPlainObject(raw) && raw.recommended === true);
    for (const raw of options) {
      if (!isPlainObject(raw)) throw new SpecError(`${where} option must be an object`, 'invalid_decision_options');
      for (const field of ['id', 'label', 'effect']) {
        if (!raw[field] || String(raw[field]).trim() === '') {
          throw new SpecError(`${where} option needs '${field}'`, 'invalid_decision_options');
        }
      }
      const opt = raw as unknown as HandoffOption;
      const optId = String(opt.id).trim();
      const optLabel = oneLine(String(opt.label));
      const optEffect = String(opt.effect).trim();
      const isRec = opt.recommended === true;
      const recBadge = isRec && !optLabel.includes('推荐') ? "  <font color='blue'>(推荐)</font>" : '';
      // Never display opt.id in markdown or button labels; opt.id lives only in callback payload.
      children.push(md(`**${optLabel}**${recBadge}\n${grey(optEffect)}`));
      const rawBtn = optionalString(opt.button_label) ? oneLine(optionalString(opt.button_label)!) : optLabel;
      const btnText = truncateButtonLabel(isRec && !rawBtn.includes('推荐') ? `${rawBtn} (推荐)` : rawBtn);
      primary.push(button(btnText, {
        primary: hasRecommended ? isRec : true,
        disabled,
        value: { ...value, op: 'decision.choose', key: decisionKey, opt: optId },
      }));
    }
  } else if (handoffType === 'action') {
    children.push(md(required(item, 'request', where)));
    const steps = stringOrStrings(item.steps, `${where}.steps`);
    if (steps.length > 0) children.push(md(steps.map((step, index) => `${index + 1}. ${step}`).join('\n')));
    primary.push(button('我已完成', {
      primary: true,
      disabled,
      value: { ...value, op: 'handoff.done' },
    }));
  } else {
    children.push(md(required(item, 'reason', where)));
    if (item.relaunch !== false) {
      primary.push(button('重启 worker', {
        primary: true,
        disabled,
        value: { ...value, op: 'task.relaunch' },
        confirm: '重启 worker 进程，不丢弃工作区和已提交的改动。',
      }));
    }
  }

  const ifIgnored = optionalString(item.if_ignored);
  if (ifIgnored) children.push(md(grey(`不处理：${ifIgnored}`), undefined, 'notation'));

  const link = isPlainObject(item.link) ? item.link : {};
  const url = optionalString(link.url);
  if (primary.length > 0) children.push(buttonRow(primary));
  if (url) {
    const label = optionalString(link.label) ?? '查看详情';
    children.push(buttonRow([button(label, { url, app_url: optionalString(link.app_url) })]));
  }
  return box(children, disabled ? 'grey' : HANDOFF_BG[handoffType]);
}

export interface TaskRow {
  id?: string;
  issue?: string;
  title?: string;
  state?: TaskState;
  progress?: string;
  note?: string;
}

export function renderTasks(tasks: Obj[], expanded = false): Obj[] {
  const normalized: { state: TaskState; line: string }[] = [];
  const counts: Partial<Record<TaskState, number>> = {};

  for (const task of tasks) {
    if (!isPlainObject(task)) {
      throw new SpecError('task item must be an object', 'invalid_card_field');
    }
    const state = (task.state ?? 'running') as TaskState;
    if (!Object.prototype.hasOwnProperty.call(STATE_STYLE, state)) {
      throw new SpecError(`unknown task state ${JSON.stringify(state)}`, 'unknown_task_state');
    }
    const rawRef = optionalString(task.issue) ?? optionalString(task.id);
    const rawTitle = optionalString(task.title);
    const ref = rawRef ? oneLine(rawRef) : '';
    const title = rawTitle ? oneLine(rawTitle) : '';
    if (!ref && !title) {
      throw new SpecError("task requires at least one of 'issue', 'id', or 'title'", 'missing_card_field');
    }
    const displayTitle = title && title !== ref ? title : '';
    const [label, color] = STATE_STYLE[state];
    // Never render env/harness/model machine labels; keep human progress & note only.
    const metaParts = [task.progress, task.note]
      .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
      .map(oneLine)
      .filter(Boolean);
    const meta = metaParts.join(' · ');
    const main = [ref ? `**${ref}**` : '', displayTitle].filter(Boolean).join(' ');
    const line = `• <font color='${color}'>${label}</font>${main ? `  ${main}` : ''}${meta ? `  ${grey(meta)}` : ''}`;
    normalized.push({ state, line });
    counts[state] = (counts[state] ?? 0) + 1;
  }

  normalized.sort((a, b) => TASK_STATE_ORDER.indexOf(a.state) - TASK_STATE_ORDER.indexOf(b.state));

  const countParts: string[] = [];
  for (const state of SUMMARY_COUNT_ORDER) {
    const n = counts[state] ?? 0;
    if (n > 0) countParts.push(`${n} ${STATE_STYLE[state][0]}`);
  }
  const summary = `**任务列表** · ${tasks.length} 个${countParts.length > 0 ? `（${countParts.join(' · ')}）` : ''}`;

  return [{
    tag: 'collapsible_panel',
    expanded,
    header: {
      title: { tag: 'markdown', content: summary },
      icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
      icon_position: 'right',
      icon_expanded_angle: -180,
    },
    vertical_spacing: '6px',
    elements: normalized.map((entry) => md(entry.line)),
  }];
}

// ---------------------------------------------------------------- card

export interface CardSpec extends Obj {
  title?: string;
  template?: string;
  status?: CardStatus;
  revision?: string;
  resolved?: string;
  summary?: string;
  epics?: EpicItem[];
  other_tasks?: string | OtherTasksItem;
  body?: string | string[];
  blockers?: string | string[];
  /** Preferred singular handoff for a focused handoff card (max 1 per card). */
  handoff?: HandoffItem;
  /** Compatibility alias; length <= 1 and mutually exclusive with `handoff`. */
  handoffs?: HandoffItem[];
  tasks?: TaskRow[];
  tasks_expanded?: boolean;
  card_id?: string;
  nonce?: string;
}

export interface CardIdentity {
  card_id: string;
  nonce: string;
}

export function createCardIdentity(): CardIdentity {
  return {
    card_id: `hc_${randomBytes(4).toString('hex')}`,
    nonce: randomBytes(6).toString('base64url'),
  };
}

function handoffLabel(handoff: HandoffItem): string {
  return oneLine(String(handoff.issue ?? handoff.id ?? handoff.task ?? ''));
}

function resolveSingleHandoff(spec: CardSpec): HandoffItem | null {
  const hasSingular = spec.handoff !== undefined && spec.handoff !== null;
  const hasPlural = spec.handoffs !== undefined && spec.handoffs !== null;
  if (hasPlural && !Array.isArray(spec.handoffs)) {
    throw new SpecError('handoffs must be an array', 'invalid_card_field');
  }
  const pluralList = Array.isArray(spec.handoffs) ? spec.handoffs : [];
  if (hasSingular && pluralList.length > 0) {
    throw new SpecError("specify either 'handoff' or 'handoffs', not both", 'invalid_card_spec');
  }
  if (pluralList.length > 1) {
    throw new SpecError('each card supports at most 1 handoff; send multiple handoffs as separate cards', 'invalid_card_spec');
  }
  if (hasSingular) {
    if (!isPlainObject(spec.handoff)) {
      throw new SpecError('handoff must be an object', 'invalid_card_field');
    }
    return spec.handoff;
  }
  if (pluralList.length === 1) {
    const only = pluralList[0];
    if (!isPlainObject(only)) {
      throw new SpecError('handoff item must be an object', 'invalid_card_field');
    }
    return only as unknown as HandoffItem;
  }
  return null;
}

const STALE_HANDOFF_PREFIXES: readonly string[] = [
  '☑️ 已处理 · ',
  '🙋 待你决策 · ',
  '🛠 待你操作 · ',
  '⛔ 异常待处理 · ',
  '🙋 需要你 · ',
];

function stripHandoffTitlePrefix(title: string): string {
  for (const prefix of STALE_HANDOFF_PREFIXES) {
    if (title.startsWith(prefix)) return title.slice(prefix.length).trim();
  }
  return title;
}

function applyTitlePrefix(base: string, prefix: string, emoji: string, keyword: string): string {
  const cleaned = oneLine(base);
  const bare = prefix.replace(/ · $/, '');
  if (!cleaned) return bare;
  if (cleaned.startsWith(emoji) || cleaned.startsWith(keyword)) return cleaned;
  const stripped = stripHandoffTitlePrefix(cleaned);
  return stripped ? `${prefix}${stripped}` : bare;
}

export function renderCard(spec: CardSpec): Obj {
  if (!isPlainObject(spec)) {
    throw new SpecError('card_spec must be an object', 'invalid_card_spec');
  }
  if (spec.status !== undefined && !CARD_STATUSES.includes(spec.status)) {
    throw new SpecError(`unknown status ${JSON.stringify(spec.status)}; expected one of ${CARD_STATUSES.join(', ')}`, 'invalid_card_field');
  }
  if (spec.epics !== undefined && !Array.isArray(spec.epics)) {
    throw new SpecError('epics must be an array', 'invalid_card_field');
  }
  if (spec.tasks !== undefined && !Array.isArray(spec.tasks)) {
    throw new SpecError('tasks must be an array', 'invalid_card_field');
  }

  const identity: BaseAction = {
    v: 1,
    card: optionalString(spec.card_id) ?? createCardIdentity().card_id,
    nonce: optionalString(spec.nonce) ?? createCardIdentity().nonce,
  };
  const revision = optionalString(spec.revision);
  const summary = optionalString(spec.summary);
  const epics = Array.isArray(spec.epics) ? spec.epics : [];
  const otherTasksEl = renderOtherTasks(spec.other_tasks);
  const lines = stringOrStrings(spec.body, 'body');
  const blockers = stringOrStrings(spec.blockers, 'blockers');
  const handoff = resolveSingleHandoff(spec);
  const tasks = Array.isArray(spec.tasks) ? spec.tasks : [];

  if (handoff !== null && (epics.length > 0 || otherTasksEl !== null)) {
    throw new SpecError(
      'handoff card must focus on the handoff only (omit epics/other_tasks; send progress reports in a separate card)',
      'invalid_card_spec',
    );
  }

  const resolvedBanner = optionalString(spec.resolved) ?? (handoff ? optionalString(handoff.resolved) : undefined);

  if (
    !resolvedBanner
    && !summary
    && epics.length === 0
    && otherTasksEl === null
    && lines.length === 0
    && blockers.length === 0
    && handoff === null
    && tasks.length === 0
  ) {
    throw new SpecError(
      "card requires at least one content section ('summary', 'epics', 'other_tasks', 'body', 'blockers', 'handoff', 'tasks', or 'resolved')",
      'missing_card_field',
    );
  }

  const explicitTemplate = optionalString(spec.template)?.trim();
  if (explicitTemplate && !VALID_HEADER_TEMPLATES.has(explicitTemplate)) {
    throw new SpecError(`unknown template ${JSON.stringify(explicitTemplate)}`, 'invalid_card_field');
  }

  const elements: Obj[] = [];
  if (revision) {
    const revText = /^更新/.test(revision.trim()) ? oneLine(revision) : `更新于 ${oneLine(revision)}`;
    elements.push(md(grey(revText), undefined, 'notation'));
  }
  if (resolvedBanner) {
    elements.push(box([md(`☑️ ${resolvedBanner}`)], 'grey'));
  }
  if (summary) elements.push(md(summary));
  if (epics.length > 0) {
    elements.push(...renderEpics(epics as unknown as Obj[]));
  }
  if (otherTasksEl) elements.push(otherTasksEl);
  for (const line of lines) elements.push(md(line));
  const blockersEl = renderBlockers(blockers);
  if (blockersEl) elements.push(blockersEl);

  if (handoff !== null) {
    elements.push(renderHandoff(handoff as unknown as Obj, identity, Boolean(resolvedBanner)));
  }

  if (tasks.length > 0) {
    if (elements.length > 0) elements.push(hr());
    elements.push(...renderTasks(tasks as unknown as Obj[], spec.tasks_expanded === true));
  }

  const rawTitle = optionalString(spec.title);
  const baseTitle = rawTitle ? oneLine(rawTitle) : '';
  let title: string;
  if (handoff !== null) {
    const subject = baseTitle || handoffLabel(handoff);
    if (resolvedBanner) {
      title = applyTitlePrefix(subject, '☑️ 已处理 · ', '☑️', '已处理');
    } else {
      const [prefix, emoji, keyword] = HANDOFF_HEADER_PREFIX[handoff.type as HandoffType];
      title = applyTitlePrefix(subject, prefix, emoji, keyword);
    }
  } else if (baseTitle) {
    title = baseTitle;
  } else if (resolvedBanner) {
    title = '☑️ 已处理';
  } else {
    title = '📋 进展汇报';
  }
  title = truncateCodepoints(title, 80);

  let template: string;
  if (resolvedBanner) {
    template = 'grey';
  } else if (explicitTemplate) {
    template = explicitTemplate;
  } else if (spec.status === 'error' || handoff?.type === 'error') {
    template = 'red';
  } else if (spec.status === 'blocked' || handoff !== null || blockers.length > 0) {
    template = 'orange';
  } else if (spec.status === 'done') {
    template = 'green';
  } else {
    template = 'blue';
  }

  // Strictly 1-line header: title + template only (no subtitle, no tags).
  const header: Obj = {
    title: { tag: 'plain_text', content: title },
    template,
  };

  const card: Obj = {
    schema: '2.0',
    header,
    body: { direction: 'vertical', vertical_spacing: '10px', elements },
  };

  const total = elements.reduce((sum, element) => sum + countElements(element), 0);
  if (total > ELEMENT_BUDGET) {
    throw new SpecError(`card has ${total} components, over the ${ELEMENT_BUDGET} budget; split it`, 'card_budget_exceeded');
  }
  const size = envelopeBytes(card);
  if (size > MAX_PAYLOAD_BYTES) {
    throw new SpecError(`card request is ${size} bytes, over the ${MAX_PAYLOAD_BYTES} budget; split it`, 'card_payload_exceeded');
  }
  return card;
}
