import { EngineError } from './schema.mjs';

export const MESSAGE_PURPOSES = Object.freeze(['status', 'question', 'handoff']);
export const PERSISTENT_ROLES = Object.freeze(['luna', 'hornet', 'watcher']);
export const MAX_GROUP_HOPS = 4;

const PERSISTENT_SET = new Set(PERSISTENT_ROLES);
const PURPOSE_SET = new Set(MESSAGE_PURPOSES);
const LOCAL_PATH_PATTERN =
  /(?:^|[\s(`'"：:，,;；、])((?:\/Users|\/home|\/tmp|\/var|\/private|\/opt)\/[^\s)`'">，,;；、]+|file:\/\/\/[^\s)`'">，,;；、]+|[A-Za-z]:\\[^\s)`'">，,;；、]+)/g;
const MENTION_PATTERN = /(?:^|(?<![A-Za-z0-9._%+\-/\\]))@([A-Za-z][A-Za-z0-9_-]*)/g;

/**
 * Classify a participant identifier into communication tier role kinds.
 */
export function classifyParticipant(id) {
  if (typeof id !== 'string' || id.trim() === '') return 'unknown';
  const norm = id.trim().toLowerCase();
  if (PERSISTENT_SET.has(norm)) return 'persistent';
  if (norm === 'human') return 'human';
  if (norm === 'task-owner' || norm.startsWith('task-owner:') || norm.startsWith('owner:')) {
    return 'task_owner';
  }
  return 'worker';
}

/**
 * Scan message prose for bare machine-local paths that remote/other-session
 * peers may not resolve; returns warning details without blocking delivery.
 */
export function findLocalOnlyPaths(text) {
  if (typeof text !== 'string' || text === '') return [];
  const scrubbed = text.replace(/https?:\/\/[^\s)>'"]+/g, (m) => ' '.repeat(m.length));
  const found = [];
  const seen = new Set();
  for (const match of scrubbed.matchAll(LOCAL_PATH_PATTERN)) {
    const path = match[1];
    if (!seen.has(path)) {
      seen.add(path);
      found.push(path);
    }
  }
  return found;
}

/**
 * Validate a typed peer message against the 3-tier topology:
 * 1) Persistent 3 roles (`luna`, `hornet`, `watcher`): ops group (`hop <= 4`).
 * 2) `hornet <-> task-owner`: strictly 1-to-1 private task channel (never group).
 * 3) Tier-3 shared subagents / workers <-> invoking caller (`task-owner` or any persistent role):
 *    hub-and-spoke (`worker` cannot emit `handoff`, enter `ops_group`, or chat directly with other subagents/human).
 */
export function validatePeerMessage(msg) {
  if (!msg || typeof msg !== 'object') {
    throw new EngineError('invalid_message', 'message must be an object');
  }
  const { purpose, from, to, body = '', channel = null, hop = 0, stopped_by_human: stoppedByHuman = false } = msg;
  if (typeof purpose !== 'string' || !PURPOSE_SET.has(purpose)) {
    throw new EngineError('invalid_message_purpose', `purpose must be one of ${MESSAGE_PURPOSES.join(', ')}`);
  }
  if (typeof from !== 'string' || from.trim() === '' || typeof to !== 'string' || to.trim() === '') {
    throw new EngineError('invalid_message_participants', 'from and to must be non-empty strings');
  }

  const fromKind = classifyParticipant(from);
  const toNorm = to.trim().toLowerCase();
  if (toNorm === 'all' || toNorm === 'broadcast' || to.includes(',')) {
    throw new EngineError('broadcast_forbidden', 'broadcast or multi-target `to` is not allowed on private/typed channels');
  }
  const toKind = classifyParticipant(to);

  if (stoppedByHuman) {
    return {
      ok: false,
      halted: true,
      reason: 'stopped_by_human',
      tier: null,
      warnings: findLocalOnlyPaths(body),
    };
  }

  if (fromKind === 'worker') {
    if (purpose === 'handoff') {
      throw new EngineError('worker_handoff_forbidden', 'workflow node workers/subagents must not issue handoff messages');
    }
    if (toKind !== 'task_owner' && toKind !== 'persistent') {
      throw new EngineError(
        'worker_direct_peer_forbidden',
        'subagents/workers must reply only to their invoking caller (task-owner or persistent role)',
      );
    }
  }

  if (fromKind === 'task_owner' || toKind === 'task_owner') {
    if (channel === 'ops_group') {
      throw new EngineError('task_owner_group_forbidden', 'hornet <-> task-owner must use 1-to-1 private task channels, not ops_group');
    }
    if (fromKind === 'task_owner' && toKind !== 'persistent' && toKind !== 'worker') {
      throw new EngineError('invalid_task_owner_target', `unsupported target "${to}" from task-owner`);
    }
    if (
      (fromKind === 'task_owner' && toKind === 'persistent' && toNorm !== 'hornet') ||
      (toKind === 'task_owner' && fromKind === 'persistent' && from.trim().toLowerCase() !== 'hornet')
    ) {
      throw new EngineError('task_owner_coordinator_only', 'only hornet may communicate directly with task-owners');
    }
  }

  if (channel === 'ops_group' && (fromKind !== 'persistent' || toKind !== 'persistent')) {
    throw new EngineError('ops_group_membership_invalid', 'ops_group only permits persistent roles (luna, hornet, watcher)');
  }

  if (Number.isInteger(hop) && hop > MAX_GROUP_HOPS) {
    throw new EngineError('group_hop_limit_exceeded', `hop ${hop} exceeds MAX_GROUP_HOPS (${MAX_GROUP_HOPS})`);
  }

  let tier = 'subagent';
  if (fromKind === 'persistent' && toKind === 'persistent') tier = 'persistent_ops_group';
  else if (
    (fromKind === 'persistent' && toKind === 'task_owner') ||
    (fromKind === 'task_owner' && toKind === 'persistent')
  ) {
    tier = 'coordinator_task_owner';
  }

  const localPaths = findLocalOnlyPaths(body);
  return {
    ok: true,
    halted: false,
    tier,
    purpose,
    from: from.trim(),
    to: to.trim(),
    warnings: localPaths.length > 0 ? ['local_only_path_detected'] : [],
    local_paths: localPaths,
  };
}

/**
 * Mask unaddressed Markdown segments (fenced code, indented code, blockquotes,
 * inline code spans, HTML comments, URLs/emails) using a deterministic state
 * machine with zero external dependencies, preserving character length.
 */
export function maskMarkdownUnaddressed(text) {
  if (typeof text !== 'string' || text === '') return '';
  const lines = text.split('\n');
  const maskedLines = [];
  let fence = null;
  let prevBlank = true;

  for (const line of lines) {
    if (fence) {
      const closeRe = new RegExp(`^\\s{0,3}${fence.char}{${fence.len},}\\s*$`);
      maskedLines.push(' '.repeat(line.length));
      if (closeRe.test(line)) fence = null;
      prevBlank = false;
      continue;
    }

    const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      fence = { char: marker[0], len: marker.length };
      maskedLines.push(' '.repeat(line.length));
      prevBlank = false;
      continue;
    }

    if (/^\s{0,3}>/.test(line)) {
      maskedLines.push(' '.repeat(line.length));
      prevBlank = false;
      continue;
    }

    if (prevBlank && /^(?:\t| {4})\S/.test(line)) {
      maskedLines.push(' '.repeat(line.length));
      prevBlank = false;
      continue;
    }

    let out = line;
    out = out.replace(/<!--[\s\S]*?-->/g, (m) => ' '.repeat(m.length));
    out = out.replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1/g, (m) => ' '.repeat(m.length));
    out = out.replace(/https?:\/\/[^\s)>'"]+/g, (m) => ' '.repeat(m.length));
    out = out.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, (m) => ' '.repeat(m.length));
    maskedLines.push(out);
    prevBlank = line.trim() === '';
  }

  return maskedLines.join('\n');
}

/**
 * Extract valid `@Name` mentions from Markdown prose while ignoring fenced
 * code, inline code, blockquotes, URLs, and emails.
 */
export function extractGroupMentions(text, { allowedRoles = PERSISTENT_ROLES } = {}) {
  const allowed = new Set(allowedRoles.map((r) => String(r).toLowerCase()));
  const masked = maskMarkdownUnaddressed(text);
  const mentions = [];
  const unknown = [];
  const seen = new Set();

  for (const match of masked.matchAll(MENTION_PATTERN)) {
    const role = match[1].toLowerCase();
    if (seen.has(role)) continue;
    seen.add(role);
    if (allowed.has(role)) mentions.push(role);
    else unknown.push(role);
  }
  return { mentions, unknown_mentions: unknown };
}

/**
 * Plan deterministic `@Name` doorbell routing inside the persistent ops group
 * with hop cap `MAX_GROUP_HOPS` (4) and immediate human Stop truncation.
 */
export function planGroupHandoff({
  text,
  sender = null,
  hop = 0,
  stoppedByHuman = false,
  maxHops = MAX_GROUP_HOPS,
  allowedRoles = PERSISTENT_ROLES,
} = {}) {
  const localPaths = findLocalOnlyPaths(text);
  const warnings = localPaths.length > 0 ? ['local_only_path_detected'] : [];
  if (stoppedByHuman) {
    return {
      dispatch: [],
      unknown_mentions: [],
      halted: true,
      reason: 'stopped_by_human',
      next_hop: hop,
      max_hops: maxHops,
      warnings,
      local_paths: localPaths,
    };
  }
  if (!Number.isInteger(hop) || hop < 0) {
    throw new EngineError('invalid_hop', 'hop must be a non-negative integer');
  }
  if (hop >= maxHops) {
    return {
      dispatch: [],
      unknown_mentions: [],
      halted: true,
      reason: 'hop_limit_reached',
      next_hop: hop,
      max_hops: maxHops,
      warnings,
      local_paths: localPaths,
    };
  }

  const { mentions, unknown_mentions: unknownMentions } = extractGroupMentions(text, { allowedRoles });
  const senderNorm = typeof sender === 'string' ? sender.trim().toLowerCase() : null;
  const dispatch = senderNorm ? mentions.filter((r) => r !== senderNorm) : mentions;

  return {
    dispatch,
    unknown_mentions: unknownMentions,
    halted: false,
    reason: dispatch.length > 0 ? 'mentions_found' : 'no_mentions',
    next_hop: dispatch.length > 0 ? hop + 1 : hop,
    max_hops: maxHops,
    warnings,
    local_paths: localPaths,
  };
}

/**
 * Narrow a batch of group messages for `target` so directly addressed items are
 * separated from ambient context without dropping chronology.
 */
export function narrowGroupMailBatch(messages, { target } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const targetNorm = typeof target === 'string' && target.trim() !== '' ? target.trim().toLowerCase() : null;
  const addressed = [];
  const context = [];

  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const explicitTo = typeof item.to === 'string' ? item.to.trim().toLowerCase() : null;
    const { mentions } = extractGroupMentions(item.body ?? item.text ?? '');
    if (targetNorm && (explicitTo === targetNorm || mentions.includes(targetNorm))) {
      addressed.push(item);
    } else {
      context.push(item);
    }
  }
  return { addressed, context };
}
