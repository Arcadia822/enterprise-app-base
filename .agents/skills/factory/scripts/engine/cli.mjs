#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { amgUrlFromEnv, emitToAmg } from './amg-emit.mjs';
import { amgGatewayUrl } from './amg-gateway.mjs';
import { collectActionResult, loadGraphForRun } from './collect.mjs';
import { ackCallback, buildContextInjection, callbackStateDir, enqueueCallback, enqueueProjectCallback } from './context.mjs';
import { buildDispatchEnvelope } from './dispatch.mjs';
import { reconcileRunDirs, runHeartbeat } from './heartbeat.mjs';
import { readJournalDiff } from './journal.mjs';
import { callTaskOwnerTransport, routeLunaIntent, startInSessionDispatch } from './luna.mjs';
import { planGroupHandoff, validatePeerMessage } from './messaging.mjs';
import { buildProjectOverview, renderOverviewMarkdown } from './overview.mjs';
import {
  evaluateReadOnlyCommand,
  listProposals,
  readWatchCircuit,
  recordWatchRun,
  resetWatchCircuit,
  saveProposals,
} from './readonly-guard.mjs';
import { defaultIdentityStateDir, identityStatePath, pruneIdentityState, readIdentityState, resumeIdentity, sha256File, writeIdentityState } from './identity.mjs';
import { renderTodo } from './reconcile.mjs';
import { loadRoutingPolicy, resolveNodeRoute } from './routing.mjs';
import { advanceRun, recoverRun, startRun } from './runner.mjs';
import { EngineError, listWorkflowGraphs, loadWorkflowGraph } from './schema.mjs';
import { projectRunStateDir, projectRunStateDirs, readRunState } from './store.mjs';
import { launchRoleRuntime, launchRuntime, loadPersistentRole, readFactoryPersistConfig, resolveRoleRuntimeConfig } from './runtime.mjs';
import { checkTeardownSafety, checkWorkspacePlacement, prepareWorkspace } from './workspace.mjs';

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i += 1;
    }
  }
  return { command: positionals[0], args: positionals.slice(1), flags };
}

function matchesGroupMemberRole(member, role) {
  const raw = typeof member?.handle === 'string' && member.handle.trim() !== ''
    ? member.handle.trim().replace(/^@/, '')
    : typeof member?.role === 'string'
      ? member.role.trim().replace(/^@/, '')
      : '';
  return raw.toLowerCase() === String(role ?? '').trim().replace(/^@/, '').toLowerCase();
}

function groupProjectKey(group) {
  if (typeof group?.key === 'string' && group.key.trim() !== '') return group.key;
  if (typeof group?.project_key === 'string' && group.project_key.trim() !== '') return group.project_key;
  return null;
}

async function groupMemberOwner(repo, groupId, role) {
  const enrollment = readIdentityState(defaultIdentityStateDir(repo), 'luna');
  const projectGroup = enrollment?.payload?.project_group;
  const expectedKey = groupProjectKey(projectGroup);
  if (projectGroup?.id !== groupId || expectedKey === null || !enrollment?.session?.owner_id) {
    throw new EngineError('amg_group_membership_unavailable', `Luna's enrollment does not bind project group ${groupId}`);
  }
  const primaryUrl = new URL(`/api/v1/groups/${encodeURIComponent(groupId)}`, amgGatewayUrl());
  let reply = await fetch(primaryUrl, { redirect: 'error', signal: AbortSignal.timeout(10_000) });
  if (reply.status === 404) {
    const legacyUrl = new URL(`/api/v1/ops-groups/${encodeURIComponent(groupId)}`, amgGatewayUrl());
    reply = await fetch(legacyUrl, { redirect: 'error', signal: AbortSignal.timeout(10_000) });
  }
  if (!reply.ok) throw new EngineError('amg_group_unavailable', `AMG project group ${groupId} returned HTTP ${reply.status}`);
  const group = await reply.json();
  const members = Array.isArray(group?.members) ? group.members : [];
  const luna = members.find((member) => matchesGroupMemberRole(member, 'luna'));
  const actualKey = groupProjectKey(group);
  const owner = group?.id === groupId && actualKey === expectedKey && !group.stopped &&
    luna?.owner_id === enrollment.session.owner_id
    ? members.find((member) => matchesGroupMemberRole(member, role))?.owner_id
    : null;
  if (typeof owner !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(owner) ||
    members.filter((member) => member?.owner_id === owner).length !== 1) {
    throw new EngineError('amg_group_membership_unavailable', `AMG project group ${groupId} has no active owner mapping for ${role}`);
  }
  return owner;
}

function parseJsonFlag(raw, name) {
  if (raw === undefined) return null;
  if (typeof raw !== 'string') throw new EngineError('invalid_flag', `--${name} requires a JSON string`);
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new EngineError('invalid_json', `--${name} invalid JSON: ${err.message}`);
  }
}

async function maybeEmitAmg(flags, state, prevStatus = null) {
  if (flags['no-emit-amg']) return null;
  const amgUrl =
    typeof flags['amg-url'] === 'string'
      ? flags['amg-url']
      : amgUrlFromEnv();
  if (!amgUrl && !flags['emit-amg']) return null;
  const mode = typeof flags['amg-mode'] === 'string' ? flags['amg-mode'] : 'webhook';
  return emitToAmg({ state, prevStatus, amgUrl, mode });
}

function selectIdentityStateDir(flags, explicitStateDir, repo) {
  if (explicitStateDir !== null) return explicitStateDir;
  const cwdStateDir = defaultIdentityStateDir();
  if (typeof flags.repo !== 'string' || flags.repo.trim() === '') return cwdStateDir;
  const projectStateDir = defaultIdentityStateDir(repo);
  // An identity originally saved next to the process must still resume and
  // update there if it has no project-local record.
  if (projectStateDir !== cwdStateDir && !existsSync(identityStatePath(projectStateDir, flags.identity))
      && existsSync(identityStatePath(cwdStateDir, flags.identity))) return cwdStateDir;
  return projectStateDir;
}

const SUBCOMMAND_HELP = {
  role: 'usage: cli.mjs role --repo <dir> --role <id> [--group-id <id>] [--harness <name>] [--spawn-mode <mode>] [--session-mode <mode>] [--model <id>] [--effort <level>] [--target <id>] [--cwd <dir>] [--title <text>] [--dry-run]',
  'identity-status': 'usage: cli.mjs identity-status [--repo <dir>] --identity <id> [--asset <path>] [--state-dir <dir>]',
  'identity-save': 'usage: cli.mjs identity-save [--repo <dir>] --identity <id> [--data <json>] [--asset <path>] [--state-dir <dir>]',
  'identity-prune': 'usage: cli.mjs identity-prune [--repo <dir>] --identity <id> [--max-research <n>] [--strip-forbidden] [--state-dir <dir>]',
};

async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));
  if (flags.help || flags.h) {
    const usage = SUBCOMMAND_HELP[command] ??
      'usage: cli.mjs <validate|list-workflows|start|advance|status|todo|reconcile|recover|route|workspace-check|teardown-check|callback-push|callback-ack|inject|amg-emit|heartbeat|dispatch|role|collect|identity-status|identity-save|identity-prune|luna-route|journal|guard-check|proposal-record|watch-circuit|message-check|group-mentions|overview> [--repo <dir>] [--state-dir <dir>] ...';
    return { ok: true, usage };
  }
  if (flags['amg-url'] !== undefined && (typeof flags['amg-url'] !== 'string' || flags['amg-url'].trim() === '')) {
    throw new EngineError('invalid_flag', '--amg-url requires a non-empty URL');
  }
  if (flags['webhook-url'] !== undefined && (typeof flags['webhook-url'] !== 'string' || flags['webhook-url'].trim() === '')) {
    throw new EngineError('invalid_flag', '--webhook-url requires a non-empty URL');
  }
  const repo = resolve(typeof flags.repo === 'string' ? flags.repo : process.cwd());
  const explicitStateDir = typeof flags['state-dir'] === 'string' ? resolve(flags['state-dir']) : null;
  const stateDirForRun = (runId) => explicitStateDir ?? projectRunStateDir(repo, typeof runId === 'string' ? runId : null);
  const projectDirs = () => explicitStateDir !== null ? [explicitStateDir] : projectRunStateDirs(repo);
  const callbackDirs = () => explicitStateDir !== null ? [explicitStateDir] : projectRunStateDirs(repo, { checkRunConflicts: false });
  switch (command) {
    case 'validate': {
      const wf = flags.workflow;
      const loaded = loadWorkflowGraph(wf, { repo });
      return { ok: true, id: loaded.graph.id, version: loaded.graph.version, source: loaded.source };
    }
    case 'start': {
      const loaded = loadWorkflowGraph(flags.workflow, { repo });
      const { policy } = loadRoutingPolicy({ repo });
      const runId = typeof flags.run === 'string' ? flags.run : `run-${Date.now()}`;
      const stateDir = stateDirForRun(runId);
      const state = startRun({
        graph: loaded.graph,
        source: loaded.source,
        repo,
        worktree: typeof flags.worktree === 'string' ? flags.worktree : null,
        taskKey: typeof flags.task === 'string' ? flags.task : null,
        taskTitle: typeof flags.title === 'string' ? flags.title : null,
        instance: typeof flags.instance === 'string' ? flags.instance : null,
        target: typeof flags.target === 'string' ? flags.target : null,
        targetRepo: typeof flags['target-repo'] === 'string' ? flags['target-repo'] : null,
        targetWorktree: typeof flags['target-worktree'] === 'string' ? flags['target-worktree'] : null,
        runId,
        stateDir,
        routingPolicy: policy,
        initialVars: parseJsonFlag(flags.vars, 'vars') ?? {},
      });
      const amgEmit = await maybeEmitAmg(flags, state, null);
      return amgEmit ? { ok: true, state, amg_emit: amgEmit } : { ok: true, state };
    }
    case 'advance': {
      const runId = flags.run;
      const stateDir = stateDirForRun(runId);
      const current = readRunState(stateDir, runId);
      const loaded = loadGraphForRun(
        { ...current, ...(typeof flags.workflow === 'string' ? { workflow_path: flags.workflow } : {}) },
        { repo: current.repo ?? repo, allowWorkflowDrift: Boolean(flags['allow-workflow-drift']) },
      );
      const { policy } = loadRoutingPolicy({ repo: current.repo ?? repo });
      const expectedRev = typeof flags['expected-rev'] === 'string' ? Number.parseInt(flags['expected-rev'], 10) : null;
      const res = advanceRun({
        stateDir,
        graph: loaded.graph,
        runId,
        outcome: flags.outcome,
        option: typeof flags.option === 'string' ? flags.option : null,
        data: parseJsonFlag(flags.data, 'data'),
        idempotencyKey: typeof flags['idempotency-key'] === 'string' ? flags['idempotency-key'] : null,
        by: typeof flags.by === 'string' ? flags.by : null,
        expectedNode: typeof flags['expected-node'] === 'string' ? flags['expected-node'] : null,
        expectedRev: Number.isFinite(expectedRev) ? expectedRev : null,
        actionId: typeof flags['action-id'] === 'string' ? flags['action-id'] : null,
        routingPolicy: policy,
      });
      const amgEmit = res.deduplicated ? null : await maybeEmitAmg(flags, res.state, current.status);
      return amgEmit ? { ok: true, ...res, amg_emit: amgEmit } : { ok: true, ...res };
    }
    case 'status': {
      return { ok: true, state: readRunState(stateDirForRun(flags.run), flags.run) };
    }
    case 'todo': {
      const state = readRunState(stateDirForRun(flags.run), flags.run);
      const loaded = loadGraphForRun(
        { ...state, ...(typeof flags.workflow === 'string' ? { workflow_path: flags.workflow } : {}) },
        { allowWorkflowDrift: Boolean(flags['allow-workflow-drift']) },
      );
      const text = renderTodo(state, loaded.graph);
      if (flags.raw) {
        process.stdout.write(`${text}\n`);
        return null;
      }
      return { ok: true, todo: text };
    }
    case 'reconcile': {
      const summary = reconcileRunDirs(projectDirs());
      return { ok: true, ...summary };
    }
    case 'recover': {
      const runId = flags.run;
      const stateDir = stateDirForRun(runId);
      const current = readRunState(stateDir, runId);
      const loaded = loadGraphForRun(
        { ...current, ...(typeof flags.workflow === 'string' ? { workflow_path: flags.workflow } : {}) },
        { allowWorkflowDrift: Boolean(flags['allow-workflow-drift']) },
      );
      const { policy } = loadRoutingPolicy({ repo: current.repo });
      const state = recoverRun({
        stateDir,
        graph: loaded.graph,
        runId,
        action: flags.action,
        targetNode: typeof flags.target === 'string' ? flags.target : null,
        reason: flags.reason,
        patchVars: parseJsonFlag(flags.vars, 'vars'),
        routingPolicy: policy,
      });
      const amgEmit = await maybeEmitAmg(flags, state, current.status);
      return amgEmit ? { ok: true, state, amg_emit: amgEmit } : { ok: true, state };
    }
    case 'route': {
      const loaded = loadWorkflowGraph(flags.workflow, { repo });
      const node = loaded.graph.nodes[flags.node];
      if (!node) throw new EngineError('unknown_node', `node "${flags.node}" not in workflow "${loaded.graph.id}"`);
      const { policy, source } = loadRoutingPolicy({ repo });
      const vars = parseJsonFlag(flags.vars, 'vars') ?? {};
      return { ok: true, source, route: resolveNodeRoute(policy, { workflowId: loaded.graph.id, nodeId: flags.node, node, vars }) };
    }
    case 'workspace-check': {
      const res = checkWorkspacePlacement({
        repo,
        worktree: typeof flags.worktree === 'string' ? flags.worktree : repo,
        requireLinkedWorktree: flags['allow-primary'] !== true,
      });
      if (!res.ok) {
        throw new EngineError('workspace_check_failed', res.issues.map((i) => i.message).join('; '), res);
      }
      return res;
    }
    case 'workspace-prepare': {
      if (typeof flags.branch !== 'string' || !flags.branch.trim()) {
        throw new EngineError('usage', 'workspace-prepare needs --branch <name>');
      }
      return prepareWorkspace({
        repo,
        branch: flags.branch,
        baseRef: typeof flags.base === 'string' ? flags.base : null,
        worktree: typeof flags.worktree === 'string' ? flags.worktree : null,
      });
    }
    case 'teardown-check': {
      const wt = typeof flags.worktree === 'string' ? flags.worktree : repo;
      const res = checkTeardownSafety({
        worktree: wt,
        baseRef: typeof flags.base === 'string' ? flags.base : null,
      });
      if (!res.safe) {
        throw new EngineError('teardown_unsafe', res.issues.map((i) => i.message).join('; '), res);
      }
      return res;
    }
    case 'list-workflows': {
      return { ok: true, workflows: listWorkflowGraphs({ repo }) };
    }
    case 'callback-push': {
      const payload = parseJsonFlag(flags.event, 'event') ?? {
        id: typeof flags.id === 'string' ? flags.id : undefined,
        source: typeof flags.source === 'string' ? flags.source : 'amg',
        kind: typeof flags.kind === 'string' ? flags.kind : 'task.update',
        run_id: typeof flags.run === 'string' ? flags.run : null,
        task_key: typeof flags.task === 'string' ? flags.task : null,
        summary: typeof flags.summary === 'string' ? flags.summary : '',
      };
      const result = explicitStateDir === null
        ? enqueueProjectCallback(repo, payload)
        : enqueueCallback(explicitStateDir, payload);
      return { ok: true, ...result };
    }
    case 'callback-ack': {
      const stateDir = explicitStateDir ?? callbackStateDir(callbackDirs(), flags.id) ?? stateDirForRun();
      return { ok: true, ...ackCallback(stateDir, flags.id) };
    }
    case 'inject': {
      const maxChars = typeof flags['max-chars'] === 'string' ? Number.parseInt(flags['max-chars'], 10) : 4000;
      const runId = typeof flags.run === 'string' ? flags.run : null;
      const stateDirs = runId === null ? projectDirs() : callbackDirs();
      const res = buildContextInjection({
        stateDir: runId === null ? undefined : stateDirForRun(runId),
        stateDirs,
        repo,
        runId,
        maxChars: Number.isFinite(maxChars) && maxChars > 0 ? maxChars : 4000,
      });
      // Resolve all ids before acknowledging any, so an ambiguous packet
      // cannot partially drain either callback store.
      const ackTargets = flags['ack-injected']
        ? res.injected_callback_ids.map((id) => [callbackStateDir(stateDirs, id) ?? stateDirs[0], id])
        : null;
      const acked = ackTargets?.map(([dir, id]) => ackCallback(dir, id));
      if (flags.raw) {
        if (res.text) process.stdout.write(`${res.text}\n`);
        return null;
      }
      return { ok: true, ...res, ...(acked ? { acked } : {}) };
    }
    case 'amg-emit': {
      const state = readRunState(stateDirForRun(flags.run), flags.run);
      const amgUrl =
        typeof flags['amg-url'] === 'string'
          ? flags['amg-url']
          : amgUrlFromEnv();
      const mode = typeof flags['amg-mode'] === 'string' ? flags['amg-mode'] : 'webhook';
      const res = await emitToAmg({ state, amgUrl, mode });
      return { ok: true, amg_emit: res };
    }
    case 'heartbeat': {
      const maxChars = typeof flags['max-chars'] === 'string' ? Number.parseInt(flags['max-chars'], 10) : 4000;
      const webhookUrl =
        typeof flags['webhook-url'] === 'string' ? flags['webhook-url'] : (process.env.FACTORY_BOT_WEBHOOK_URL ?? null);
      const res = await runHeartbeat({
        stateDirs: projectDirs(),
        repo,
        webhookUrl,
        maxChars: Number.isFinite(maxChars) && maxChars > 0 ? maxChars : 4000,
        stateful: Boolean(flags.stateful),
        amgUrl: flags['no-emit-amg']
          ? ''
          : typeof flags['amg-url'] === 'string'
            ? flags['amg-url']
            : amgUrlFromEnv(),
      });
      if (flags.raw) {
        if (res.wake && res.packet) process.stdout.write(`${res.packet}\n`);
        return null;
      }
      return { ok: true, ...res };
    }
    case 'collect': {
      const res = await collectActionResult({
        stateDir: stateDirForRun(flags.run),
        runId: flags.run,
        actionId: flags['action-id'],
        repo,
        allowWorkflowDrift: Boolean(flags['allow-workflow-drift']),
        amgUrl: flags['no-emit-amg']
          ? ''
          : typeof flags['amg-url'] === 'string'
            ? flags['amg-url']
            : amgUrlFromEnv(),
      });
      return { ok: true, ...res };
    }
    case 'identity-status': {
      const identityStateDir = selectIdentityStateDir(flags, explicitStateDir, repo);
      return {
        ok: true,
        ...resumeIdentity({
          stateDir: identityStateDir,
          identity: flags.identity,
          assetPath: typeof flags.asset === 'string' ? flags.asset : null,
        }),
      };
    }
    case 'identity-save': {
      const identityStateDir = selectIdentityStateDir(flags, explicitStateDir, repo);
      const data = parseJsonFlag(flags.data, 'data') ?? {};
      if (Object.prototype.hasOwnProperty.call(data, 'session') && data.session !== undefined) {
        throw new EngineError(
          'forbidden_field',
          'session enrollment is owned by onboarding enroll; identity-save only persists cursor, payload, and asset',
        );
      }
      const withAsset =
        typeof flags.asset === 'string'
          ? { ...data, asset: { path: resolve(flags.asset), sha256: sha256File(flags.asset) } }
          : data;
      const state = writeIdentityState(identityStateDir, flags.identity, withAsset);
      return { ok: true, identity: state.identity, state_path: resolve(identityStateDir, 'identities', `${state.identity}.json`), state };
    }
    case 'identity-prune': {
      const identityStateDir = selectIdentityStateDir(flags, explicitStateDir, repo);
      const maxResearch = typeof flags['max-research'] === 'string' ? Number.parseInt(flags['max-research'], 10) : 10;
      const res = pruneIdentityState(identityStateDir, flags.identity, {
        maxCompletedResearch: Number.isFinite(maxResearch) && maxResearch >= 0 ? maxResearch : 10,
        stripForbidden: Boolean(flags['strip-forbidden']),
      });
      return { ok: true, ...res };
    }
    case 'luna-route': {
      // The human-facing charter calls this: one message in, one routing
      // decision out. The transport commands are the host's own effects.
      const identityStateDir = selectIdentityStateDir(flags, explicitStateDir, repo);
      const identity = typeof flags.identity === 'string' ? flags.identity : 'luna';
      const intent = typeof flags.intent === 'string' ? flags.intent : undefined;
      const intentId = typeof flags['intent-id'] === 'string' ? flags['intent-id'] : undefined;
      const message = typeof flags.message === 'string' ? flags.message : '';
      if (intent === undefined) throw new EngineError('usage', 'luna-route needs --intent research|implementation|status');
      if (intentId === undefined) throw new EngineError('usage', 'luna-route needs --intent-id <id>');
      const dispatchCmd = typeof flags['dispatch-cmd'] === 'string' ? flags['dispatch-cmd'] : null;
      const ownerCmd = typeof flags['owner-cmd'] === 'string' ? flags['owner-cmd'] : null;
      const effects = {};
      if (dispatchCmd) effects.dispatchResearch = (envelope) => startInSessionDispatch(dispatchCmd, envelope, repo);
      if (ownerCmd) effects.createTaskOwner = (envelope) => callTaskOwnerTransport(ownerCmd, envelope, repo);
      const routed = await routeLunaIntent({ intent, intentId, message, stateDir: identityStateDir, identity, effects });
      return { ok: true, identity, state_dir: identityStateDir, ...routed };
    }
    case 'dispatch': {
      const stateDir = stateDirForRun(flags.run);
      const maxChars = typeof flags['max-chars'] === 'string' ? Number.parseInt(flags['max-chars'], 10) : 4000;
      const envelope = buildDispatchEnvelope({
        stateDir,
        runId: flags.run,
        repo,
        maxChars: Number.isFinite(maxChars) && maxChars > 0 ? maxChars : 4000,
        // Display-only overrides for this launch plan; run state is untouched.
        taskTitle: typeof flags.title === 'string' ? flags.title : null,
        instance: typeof flags.instance === 'string' ? flags.instance : null,
        target: typeof flags.target === 'string' ? flags.target : null,
        targetRepo: typeof flags['target-repo'] === 'string' ? flags['target-repo'] : null,
        targetWorktree: typeof flags['target-worktree'] === 'string' ? flags['target-worktree'] : null,
      });
      if (!flags.launch) {
        return { ok: true, ...envelope };
      }
      if (flags.bin !== undefined) throw new EngineError('usage', '--bin is not supported; Tern manages the interactive worker');
      // Old releases launched outside the provider's address space. A retry cannot safely adopt those sessions.
      const previous = readRunState(stateDir, envelope.run_id).launches?.find((l) => l.action_id === envelope.action_id);
      if (previous) throw new EngineError('legacy_launch_pending', 'Reconcile the existing worker and collect its result before launching another action', previous);
      const launch = await launchRuntime({
        provider: typeof flags.runtime === 'string' && flags.runtime.trim() ? flags.runtime.trim() : null,
        envelope,
        stateDir,
        model: typeof flags.model === 'string' ? flags.model : null,
        dryRun: Boolean(flags['dry-run']),
      });
      return { ok: true, ...envelope, launch };
    }
    case 'role': {
      const charter = loadPersistentRole(flags.role, repo);
      const groupId = flags['group-id'];
      if (groupId !== undefined && (typeof groupId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(groupId))) {
        throw new EngineError('usage', '--group-id must be the AMG group ID returned by group provisioning');
      }
      if (flags['owner-id'] !== undefined) throw new EngineError('usage', 'Role owners are resolved from the AMG project group');
      const persist = readFactoryPersistConfig(repo);
      const cliRuntime = {
        harness: typeof flags.harness === 'string' ? flags.harness : null,
        spawnMode: typeof flags['spawn-mode'] === 'string' ? flags['spawn-mode'] : null,
        sessionMode: typeof flags['session-mode'] === 'string' ? flags['session-mode'] : null,
        model: typeof flags.model === 'string' ? flags.model : null,
        effort: typeof flags.effort === 'string' ? flags.effort : null,
        target: typeof flags.target === 'string' ? flags.target : null,
      };
      // Fail closed on unresolved runtime/model before making any AMG Hub or Tern calls.
      const resolvedRuntime = resolveRoleRuntimeConfig({
        role: charter.id,
        cli: cliRuntime,
        persist,
      });
      const ownerId = groupId !== undefined && !flags['dry-run'] && resolvedRuntime.spawn_mode === 'independent'
        ? await groupMemberOwner(repo, groupId, charter.id)
        : undefined;
      const invitation = groupId === undefined ? '' : `\n\nLuna invites you to AMG project discussion group ${groupId}. Verify your role and owner mapping in that group, then acknowledge membership to Luna there.`;
      const resolvedTitle = typeof flags.title === 'string' ? flags.title : charter.title;
      const launch = await launchRoleRuntime({
        role: charter.id,
        title: resolvedTitle,
        prompt: `First invoke the assign-${charter.id} skill for this project and follow its startup procedure.${invitation}\n\n${charter.text}`,
        repo,
        cwd: typeof flags.cwd === 'string' ? flags.cwd : null,
        harness: cliRuntime.harness,
        spawnMode: cliRuntime.spawnMode,
        sessionMode: cliRuntime.sessionMode,
        model: cliRuntime.model,
        effort: cliRuntime.effort,
        instance: typeof flags.instance === 'string' ? flags.instance : null,
        ownerId,
        target: cliRuntime.target,
        targetRepo: typeof flags['target-repo'] === 'string' ? flags['target-repo'] : null,
        persist,
        dryRun: Boolean(flags['dry-run']),
      });
      if (launch.mode === 'in-swarm') {
        return {
          ok: true,
          mode: 'in-swarm',
          role: charter.id,
          title: resolvedTitle,
          harness: 'agy',
          model: launch.model,
          effort: launch.effort,
          prompt: launch.prompt,
          swarm_add: launch.swarm_add,
          launch,
        };
      }
      if (launch.mode === 'amg-new-session') {
        return {
          ok: true,
          mode: 'amg-new-session',
          role: charter.id,
          title: resolvedTitle,
          harness: launch.harness,
          session_mode: launch.session_mode,
          receiver: launch.receiver,
          model: launch.model,
          effort: launch.effort,
          ...(launch.target ? { target: launch.target } : {}),
          prompt: launch.prompt,
          amg_task_create: launch.amg_task_create,
          launch,
        };
      }
      return { ok: true, mode: 'independent', role: charter.id, title: resolvedTitle, launch };
    }
    case 'journal': {
      const limit = typeof flags.limit === 'string' ? Number.parseInt(flags.limit, 10) : 50;
      const diff = readJournalDiff(repo, {
        sinceKey: typeof flags['since-key'] === 'string' ? flags['since-key'] : null,
        sinceDate: typeof flags['since-date'] === 'string' ? flags['since-date'] : null,
        limit: Number.isFinite(limit) && limit > 0 ? limit : 50,
      });
      if (flags.raw) {
        if (diff.entries.length > 0) {
          process.stdout.write(
            `${diff.entries.map((e) => `- [${e.timestamp}] [${e.status}] ${e.workflow_id} ${e.run_id} — ${e.summary}`).join('\n')}\n`,
          );
        }
        return null;
      }
      return { ok: true, ...diff };
    }
    case 'guard-check': {
      const cmd = typeof flags.cmd === 'string' ? flags.cmd : '';
      const res = evaluateReadOnlyCommand(cmd);
      if (flags.enforce && !res.allowed) {
        throw new EngineError('readonly_command_blocked', `command blocked by read-only guard: ${res.reason}`, res);
      }
      return { ok: true, ...res };
    }
    case 'proposal-record': {
      const source = typeof flags.source === 'string' ? flags.source : null;
      if (flags.list || flags.proposals === undefined) {
        const listed = listProposals(repo, { source });
        return { ok: true, ...listed };
      }
      if (!source) {
        throw new EngineError('usage', 'proposal-record requires --source <name>');
      }
      const parsed = parseJsonFlag(flags.proposals, 'proposals');
      const saved = saveProposals({ repo, source, proposals: parsed });
      return { ok: true, ...saved };
    }
    case 'watch-circuit': {
      if (flags.reset) {
        const res = resetWatchCircuit(repo, { reason: typeof flags.reason === 'string' ? flags.reason : 'manual_reset' });
        return { ok: true, ...res };
      }
      if (flags['record-ok']) {
        const res = recordWatchRun(repo, { ok: true });
        return { ok: true, ...res };
      }
      if (flags['record-fail']) {
        const res = recordWatchRun(repo, { ok: false, error: typeof flags.error === 'string' ? flags.error : 'watch_failed' });
        return { ok: true, ...res };
      }
      return { ok: true, ...readWatchCircuit(repo) };
    }
    case 'message-check': {
      const hop = typeof flags.hop === 'string' ? Number.parseInt(flags.hop, 10) : 0;
      const res = validatePeerMessage({
        purpose: flags.purpose,
        from: flags.from,
        to: flags.to,
        channel: typeof flags.channel === 'string' ? flags.channel : null,
        body: typeof flags.body === 'string' ? flags.body : '',
        hop: Number.isFinite(hop) ? hop : 0,
        stopped_by_human: Boolean(flags.stopped),
      });
      return { ok: true, ...res };
    }
    case 'group-mentions': {
      const hop = typeof flags.hop === 'string' ? Number.parseInt(flags.hop, 10) : 0;
      const res = planGroupHandoff({
        text: typeof flags.text === 'string' ? flags.text : '',
        sender: typeof flags.sender === 'string' ? flags.sender : null,
        hop: Number.isFinite(hop) ? hop : 0,
        stoppedByHuman: Boolean(flags.stopped),
      });
      return { ok: true, ...res };
    }
    case 'overview': {
      const limit = typeof flags.limit === 'string' ? Number.parseInt(flags.limit, 10) : 10;
      const res = buildProjectOverview({
        repo,
        stateDirs: explicitStateDir !== null ? [explicitStateDir] : null,
        journalLimit: Number.isFinite(limit) && limit > 0 ? limit : 10,
      });
      if (flags.raw) {
        process.stdout.write(renderOverviewMarkdown(res));
        return null;
      }
      return { ok: true, ...res };
    }
    default:
      throw new EngineError(
        'usage',
        'usage: cli.mjs <validate|list-workflows|start|advance|status|todo|reconcile|recover|route|workspace-check|workspace-prepare|teardown-check|callback-push|callback-ack|inject|amg-emit|heartbeat|dispatch|role|collect|identity-status|identity-save|identity-prune|luna-route|journal|guard-check|proposal-record|watch-circuit|message-check|group-mentions|overview> [--repo <dir>] [--state-dir <dir>] ...',
      );
  }
}

try {
  const out = await main();
  if (out !== null) {
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  }
} catch (err) {
  const code = err instanceof EngineError ? err.code : 'engine_error';
  const payload = {
    ok: false,
    error: {
      code,
      message: err instanceof Error ? err.message : String(err),
      ...(err instanceof EngineError && err.details !== undefined ? { details: err.details } : {}),
    },
  };
  process.stderr.write(`${JSON.stringify(payload, null, 2)}\n`);
  process.exit(code === 'usage' ? 2 : 1);
}
