import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { allowedOutcomesForNode, loadGraphForRun } from './collect.mjs';
import { buildContextInjection } from './context.mjs';
import { resultPathFor } from './runtime.mjs';
import { EngineError } from './schema.mjs';
import { readRunState } from './store.mjs';

const AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function escapeXml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function loadAgentAsset(kind, id) {
  if (typeof id !== 'string' || !AGENT_ID_PATTERN.test(id)) return null;
  const assetsRoot = resolve(import.meta.dirname, '..', '..', 'assets', 'agents');
  if (kind === 'subagent') {
    const mdPath = join(assetsRoot, 'subagents', `${id}.md`);
    return existsSync(mdPath) ? { path: mdPath, text: readFileSync(mdPath, 'utf8').trim() } : null;
  }
  const mdPath = join(assetsRoot, 'persistent', `${id}.md`);
  if (existsSync(mdPath)) return { path: mdPath, text: readFileSync(mdPath, 'utf8').trim() };
  const ownerMd = join(assetsRoot, `${id}.md`);
  if (existsSync(ownerMd)) return { path: ownerMd, text: readFileSync(ownerMd, 'utf8').trim() };
  return null;
}

function pinnedHeadOf(state) {
  for (const value of [state.vars?.prepare?.head, state.vars?.head]) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return null;
}

function upstreamSummary(state, limit = 3) {
  const history = Array.isArray(state.history) ? state.history.slice(-limit) : [];
  if (history.length === 0) {
    return ['- no prior node recorded; work from the pinned head'];
  }
  return history.map((entry) => {
    const status = entry.outcome ?? entry.status ?? 'unknown';
    const summary =
      typeof entry.summary === 'string' && entry.summary.trim() !== ''
        ? `: ${entry.summary.trim()}`
        : '';
    return escapeXml(`- ${entry.node_id ?? 'unknown'} (${entry.kind ?? 'node'}) ${status}${summary}`);
  });
}

export function buildDispatchEnvelope({
  stateDir,
  runId,
  repo = null,
  maxChars = 4000,
  allowWorkflowDrift = false,
  taskTitle: taskTitleOverride = null,
  instance: instanceOverride = null,
  target: targetOverride = null,
  targetRepo: targetRepoOverride = null,
  targetWorktree: targetWorktreeOverride = null,
}) {
  const state = readRunState(stateDir, runId);
  if (state.status !== 'waiting_agent' && state.status !== 'waiting_subagent') {
    throw new EngineError(
      'not_dispatchable',
      `run "${runId}" status "${state.status}" has no agent/subagent action to dispatch`,
    );
  }
  const pending = state.pending_action;
  if (!pending) {
    throw new EngineError('not_dispatchable', `run "${runId}" missing pending_action`);
  }

  const loaded = loadGraphForRun(state, { repo, allowWorkflowDrift });

  const node = loaded.graph.nodes[pending.node_id];
  const assetId = pending.kind === 'subagent' ? pending.subagent : (node?.role ?? 'task-owner');
  const asset = loadAgentAsset(pending.kind, assetId);
  const injection = buildContextInjection({ stateDir, repo: state.repo ?? repo, runId, maxChars });

  const findingsBlock =
    Array.isArray(state.vars?.last_findings) && state.vars.last_findings.length > 0
      ? `\n\n<active-findings count="${state.vars.last_findings.length}">\n${escapeXml(JSON.stringify(state.vars.last_findings, null, 2))}\n</active-findings>`
      : '';

  const allowedOutcomesForPrompt = allowedOutcomesForNode(node);
  const pinnedHead = pinnedHeadOf(state);
  const nodeContract = [
    `<node-contract run="${escapeXml(state.run_id)}" workflow="${escapeXml(state.workflow_id)}" node="${escapeXml(pending.node_id)}" action="${escapeXml(pending.action_id)}" rev="${state.rev}">`,
    'contract: preset_node',
    `role: ${escapeXml(assetId)}`,
    `pinned_head: ${escapeXml(pinnedHead ?? 'unknown')}`,
    `allowed_outcomes: ${allowedOutcomesForPrompt.join(', ')}`,
    'upstream:',
    ...upstreamSummary(state),
    'restricted:',
    '- Execute only this node in this run; do not re-triage, re-plan, or select another workflow.',
    '- Do not start a new run, open a replacement session, or create a second writer.',
    '- Do not widen scope, authority, permissions, or acceptance criteria.',
    '- Do not self-approve an independent_review or verifier node.',
    '- Do not merge, deploy, release, or contact a human unless this node is explicitly that step and the workflow authorized it.',
    '- Do not hand-build advance; the result file plus collect_cmd is the only return.',
    '- Use typed status/question only when replying to your Task Owner; never issue peer handoff messages or self-route across runs.',
    '- Never embed machine-local bare filesystem paths (such as /Users/... or /tmp/...) in remote/peer handoff messages.',
    'return: write exactly one JSON result to the path in <factory-result>; the action id is idempotent.',
    '</node-contract>',
  ].join('\n');
  const resultPath = resultPathFor(stateDir, runId, pending.action_id);
  const collectArgs = [
    resolve(import.meta.dirname, 'cli.mjs'),
    'collect',
    '--repo',
    state.repo,
    '--state-dir',
    resolve(stateDir),
    '--run',
    runId,
    '--action-id',
    pending.action_id,
  ];
  const collectCmd = `node ${collectArgs.map(shellQuote).join(' ')}`;
  const resultBlock = [
    `\n\n<factory-result path="${escapeXml(resultPath)}">`,
    'When the action is finished, write exactly one JSON object to the path above (create parent directories if needed), then run:',
    escapeXml(collectCmd),
    `- "outcome": one of ${allowedOutcomesForPrompt.map((o) => `"${o}"`).join(', ')}`,
    ...(allowedOutcomesForPrompt.includes('findings')
      ? ['- "findings": required and non-empty for outcome "findings"; each item {"id","severity","file","line","issue","suggested_fix","needs_human"} with a non-empty "issue"']
      : []),
    '- "summary": one or two sentences on what you did and why this outcome',
    '- add pr_url / head_sha / model_family when you have them',
    'Do not run the advance command yourself. The written file is what completes this action: the collect command applies it now, and the heartbeat applies an uncollected result on its next tick.',
    '</factory-result>',
  ].join('\n');
  const promptSections = [
    `\n\n${nodeContract}`,
    `\n\n${pending.prompt}`,
    ...(asset ? [`\n\n<role-charter path="${escapeXml(asset.path)}">\n${escapeXml(asset.text)}\n</role-charter>`] : []),
    ...(injection.text ? [`\n\n${injection.text}`] : []),
    findingsBlock,
    resultBlock,
  ];

  const cliPath = resolve(import.meta.dirname, 'cli.mjs');
  const absStateDir = resolve(stateDir);
  const expectedNode = pending.node_id;
  const expectedRev = state.rev;
  const actionId = pending.action_id;
  const idempotencyKey = `${runId}:${actionId}`;
  const allowedOutcomes = allowedOutcomesForNode(node);

  const callbackArgs = [
    cliPath,
    'advance',
    '--repo',
    state.repo,
    '--state-dir',
    absStateDir,
    '--run',
    runId,
    '--expected-node',
    expectedNode,
    '--expected-rev',
    String(expectedRev),
    '--action-id',
    actionId,
    '--idempotency-key',
    idempotencyKey,
  ];

  const callbackCmd = `node ${callbackArgs.map(shellQuote).join(' ')} --outcome <${allowedOutcomes.join('|')}>`;

  // The layout keeps the real issue id in the visible tab title. A run without
  // an external issue keeps its real local id; a title falls back to the
  // workflow title rather than inventing one.
  const taskTitle = typeof taskTitleOverride === 'string' && taskTitleOverride.trim()
    ? taskTitleOverride.trim()
    : typeof state.task_title === 'string' && state.task_title.trim()
      ? state.task_title.trim()
      : (typeof loaded.graph.title === 'string' ? loaded.graph.title : null);
  const instance = typeof instanceOverride === 'string' && instanceOverride.trim()
    ? instanceOverride.trim()
    : (typeof state.instance === 'string' && state.instance.trim() ? state.instance.trim() : null);
  const target = typeof targetOverride === 'string' && targetOverride.trim()
    ? targetOverride.trim()
    : (typeof state.target === 'string' && state.target.trim() ? state.target.trim() : null);
  const targetRepo = typeof targetRepoOverride === 'string' && targetRepoOverride.trim()
    ? targetRepoOverride.trim()
    : (typeof state.target_repo === 'string' && state.target_repo.trim() ? state.target_repo.trim() : null);
  const targetWorktree = typeof targetWorktreeOverride === 'string' && targetWorktreeOverride.trim()
    ? targetWorktreeOverride.trim()
    : (typeof state.target_worktree === 'string' && state.target_worktree.trim() ? state.target_worktree.trim() : null);
  const issue = typeof state.task_key === 'string' && state.task_key.trim() ? state.task_key.trim() : state.run_id;
  return {
    run_id: state.run_id,
    task_key: state.task_key ?? null,
    task_title: taskTitle,
    issue,
    instance,
    target,
    target_repo: targetRepo,
    target_worktree: targetWorktree,
    workflow_id: state.workflow_id,
    repo: state.repo,
    worktree: state.worktree ?? state.repo,
    status: state.status,
    node_id: expectedNode,
    expected_rev: expectedRev,
    action_id: actionId,
    idempotency_key: idempotencyKey,
    contract: 'preset_node',
    pinned_head: pinnedHead,
    allowed_outcomes: allowedOutcomes,
    kind: pending.kind,
    role_or_subagent: assetId,
    route: pending.resolved_route ?? null,
    agent_asset_path: asset?.path ?? null,
    prompt: promptSections.join(''),
    callback_args: callbackArgs,
    callback_cmd: callbackCmd,
    result_path: resultPath,
    collect_args: collectArgs,
    collect_cmd: collectCmd,
  };
}
