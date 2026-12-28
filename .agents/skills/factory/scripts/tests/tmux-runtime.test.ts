import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  createAdapter,
  parsePaneList,
  type ExecResult,
  type TargetExecutor,
  type TmuxTarget,
} from '../../integrations/tmux/adapter.ts';
import {
  buildLaunchPlan,
  cancelRuntime,
  captureRuntime,
  launchRuntime,
  normalizeRuntimeProvider,
  readFactoryRuntimeProvider,
  releaseRuntime,
  sendRuntime,
  statusRuntime,
} from '../engine/runtime.mjs';
import { loadMergedConfigRaw, mergeConfigOverlay, validateConfig } from '../lib/config.ts';
import { factoryRoot } from '../lib/integrations.ts';

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..', '..', '..');

interface FakeTmuxState {
  sessions: Set<string>;
  panes: Map<
    string,
    {
      session: string;
      windowId: string;
      paneId: string;
      dead: boolean;
      deadStatus: number | null;
      pid: number;
      command: string;
      cwd: string;
      output: string;
      factoryRunId: string;
      factoryGeneration: string;
    }
  >;
  nextWin: number;
  nextPane: number;
  calls: string[][];
  failNextSendKeys?: boolean;
}

function createMockExecutor(rootDir: string): { exec: TargetExecutor; state: FakeTmuxState } {
  const state: FakeTmuxState = {
    sessions: new Set<string>(),
    panes: new Map(),
    nextWin: 1,
    nextPane: 1,
    calls: [],
  };

  const exec: TargetExecutor = async (_target: TmuxTarget, argv: string[], opts?: { stdin?: string }): Promise<ExecResult> => {
    state.calls.push(argv);
    const bin = argv[0];
    if (bin === 'mkdir') {
      const pFlag = argv[1] === '-p';
      const targetPath = pFlag ? argv[2]! : argv[1]!;
      try {
        mkdirSync(targetPath, { recursive: pFlag });
        return { stdout: '', stderr: '', exitCode: 0 };
      } catch (err) {
        return { stdout: '', stderr: String(err), exitCode: 1 };
      }
    }
    if (bin === 'tee') {
      writeFileSync(argv[1]!, opts?.stdin ?? '', 'utf8');
      return { stdout: opts?.stdin ?? '', stderr: '', exitCode: 0 };
    }
    if (bin === 'cat') {
      try {
        return { stdout: readFileSync(argv[1]!, 'utf8'), stderr: '', exitCode: 0 };
      } catch {
        return { stdout: '', stderr: 'No such file', exitCode: 1 };
      }
    }
    if (bin === 'rm') {
      const targetPath = argv[argv.length - 1]!;
      rmSync(targetPath, { recursive: true, force: true });
      return { stdout: '', stderr: '', exitCode: 0 };
    }
    if (bin === 'printenv' && argv[1] === 'HOME') {
      return { stdout: `${rootDir}\n`, stderr: '', exitCode: 0 };
    }

    // Parse tmux subcommand (skip optional -L/-S flags)
    let idx = 1;
    if (argv[idx] === '-L' || argv[idx] === '-S') idx += 2;
    const sub = argv[idx];

    if (sub === '-V') {
      return { stdout: 'tmux 3.4\n', stderr: '', exitCode: 0 };
    }
    if (sub === 'list-panes') {
      if (state.panes.size === 0) {
        return { stdout: '', stderr: 'no server running on /tmp/tmux-mock/default\n', exitCode: 1 };
      }
      const lines = [...state.panes.values()].map(
        (p) => `${p.session}\t${p.windowId}\t${p.paneId}\t${p.dead ? '1' : '0'}\t${p.deadStatus ?? ''}\t${p.pid}\t${p.command}\t${p.cwd}\t${p.factoryRunId}\t${p.factoryGeneration}`,
      );
      return { stdout: `${lines.join('\n')}\n`, stderr: '', exitCode: 0 };
    }
    if (sub === 'has-session') {
      const tIdx = argv.indexOf('-t', idx);
      const raw = argv[tIdx + 1] ?? '';
      const name = raw.startsWith('=') ? raw.slice(1) : raw;
      return { stdout: '', stderr: '', exitCode: state.sessions.has(name) ? 0 : 1 };
    }
    if (sub === 'new-session' || sub === 'new-window') {
      const sFlag = sub === 'new-session' ? '-s' : '-t';
      const sIdx = argv.indexOf(sFlag, idx);
      const rawSess = argv[sIdx + 1] ?? 'factory';
      const session = rawSess.startsWith('=') ? rawSess.slice(1) : rawSess;
      const cIdx = argv.indexOf('-c', idx);
      const cwd = cIdx >= 0 ? argv[cIdx + 1]! : rootDir;
      const sepIdx = argv.indexOf('--', idx);
      const command = sepIdx >= 0 ? (argv[sepIdx + 1] ?? 'agy') : 'agy';
      const windowId = `@${state.nextWin++}`;
      const paneId = `%${state.nextPane++}`;
      const pid = 40000 + state.nextPane;
      state.sessions.add(session);
      state.panes.set(paneId, {
        session,
        windowId,
        paneId,
        dead: false,
        deadStatus: null,
        pid,
        command,
        cwd,
        output: `started ${command}\n`,
        factoryRunId: '',
        factoryGeneration: '',
      });
      return { stdout: `${session}\t${windowId}\t${paneId}\t${pid}\n`, stderr: '', exitCode: 0 };
    }
    if (sub === 'set-option') {
      // Handle chained `; set-option -p -t <paneId> <opt> <val>` invocations
      const segments: string[][] = [];
      let current: string[] = [];
      for (let i = idx; i < argv.length; i += 1) {
        if (argv[i] === ';') {
          if (current.length > 0) segments.push(current);
          current = [];
        } else {
          current.push(argv[i]!);
        }
      }
      if (current.length > 0) segments.push(current);
      for (const seg of segments) {
        if (seg[0] !== 'set-option') continue;
        const tIdx = seg.indexOf('-t');
        const targetId = tIdx >= 0 ? seg[tIdx + 1] : undefined;
        const pane = targetId ? state.panes.get(targetId) : undefined;
        if (!pane) continue;
        const opt = seg[seg.length - 2];
        const val = seg[seg.length - 1] ?? '';
        if (opt === '@factory_run_id') pane.factoryRunId = val;
        if (opt === '@factory_generation') pane.factoryGeneration = val;
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    }
    if (sub === 'send-keys') {
      if (state.failNextSendKeys) {
        state.failNextSendKeys = false;
        return { stdout: '', stderr: 'simulated send-keys failure', exitCode: 1 };
      }
      const tIdx = argv.indexOf('-t', idx);
      const paneId = argv[tIdx + 1]!;
      const pane = state.panes.get(paneId);
      if (!pane || pane.dead) return { stdout: '', stderr: 'pane not found', exitCode: 1 };
      const literalIdx = argv.indexOf('-l', idx);
      if (literalIdx >= 0) {
        const sepIdx = argv.indexOf('--', literalIdx);
        const text = argv[sepIdx + 1] ?? '';
        pane.output += text;
      } else if (argv[argv.length - 1] === 'Enter') {
        pane.output += '\n';
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    }
    if (sub === 'capture-pane') {
      const tIdx = argv.indexOf('-t', idx);
      const paneId = argv[tIdx + 1]!;
      const pane = state.panes.get(paneId);
      if (!pane) return { stdout: '', stderr: 'pane not found', exitCode: 1 };
      return { stdout: pane.output, stderr: '', exitCode: 0 };
    }
    if (sub === 'kill-pane') {
      const tIdx = argv.indexOf('-t', idx);
      const paneId = argv[tIdx + 1]!;
      const pane = state.panes.get(paneId);
      if (!pane) return { stdout: '', stderr: 'can\'t find pane', exitCode: 1 };
      state.panes.delete(paneId);
      const hasRemaining = [...state.panes.values()].some((p) => p.session === pane.session);
      if (!hasRemaining) state.sessions.delete(pane.session);
      return { stdout: '', stderr: '', exitCode: 0 };
    }
    return { stdout: '', stderr: `unmocked command: ${argv.join(' ')}`, exitCode: 1 };
  };

  return { exec, state };
}

describe('tmux runtime adapter', () => {
  test('full lifecycle: start, idempotent reuse, send, capture, status, result, cancel, release (zero shell injection)', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cbi-tmux-adapter-'));
    try {
      const { exec, state } = createMockExecutor(tmp);
      const isolatedChecks: Array<{ repo: string; worktree: string }> = [];
      const adapter = createAdapter({
        exec,
        requireIsolatedWorktree: ({ repo, worktree }) => {
          isolatedChecks.push({ repo, worktree });
        },
      });
      const baseReq = {
        protocol: 1,
        project: join(tmp, 'repo'),
        factory: { name: 'app-base' },
        config: {
          session: 'factory-app-base',
          targets: [{ id: 'local', host: 'local', root: tmp }],
        },
      };

      const dangerousPrompt = `Check $(touch /tmp/pwned); 'quoted' "double" \`backtick\``;
      const started = await adapter.handle({
        ...baseReq,
        object: 'runtime',
        verb: 'start',
        input: {
          run: { provider: 'tmux', target: 'local', id: 'task-1' },
          session_launch: {
            cwd: join(tmp, 'wt-task-1'),
            repo: join(tmp, 'repo'),
            command: 'agy',
            args: ['--model', 'gemini-4-neon-high', '--effort', 'high'],
            prompt: dangerousPrompt,
            layout: { shape: 'task', issue: 'CBI-99' },
          },
        },
      });

      expect(started.status).toBe('created');
      expect(started.session).toBe('factory-app-base');
      expect(started.pane_id).toBe('%1');
      expect(isolatedChecks.length).toBe(1);

      // Verify argv-only invocation via `env ... --` (never sh -c, literal prompt element preserved)
      const createCall = state.calls.find((c) => c.includes('new-session'))!;
      expect(createCall).toBeDefined();
      expect(createCall[0]).toBe('tmux');
      expect(createCall).toContain('env');
      expect(createCall).not.toContain('sh');
      expect(createCall).toContain(dangerousPrompt);

      // Verify attach_cmd selects window BEFORE attach-session
      const attachCmd = started.attach_cmd as string[];
      expect(attachCmd.indexOf('select-window')).toBeGreaterThan(-1);
      expect(attachCmd.indexOf('select-window')).toBeLessThan(attachCmd.indexOf('attach-session'));

      // Idempotent start reuses live pane with same digest
      const reused = await adapter.handle({
        ...baseReq,
        object: 'runtime',
        verb: 'start',
        input: {
          run: { provider: 'tmux', target: 'local', id: 'task-1' },
          session_launch: {
            cwd: join(tmp, 'wt-task-1'),
            repo: join(tmp, 'repo'),
            command: 'agy',
            args: ['--model', 'gemini-4-neon-high', '--effort', 'high'],
            prompt: dangerousPrompt,
            layout: { shape: 'task', issue: 'CBI-99' },
          },
        },
      });
      expect(reused.status).toBe('reused');
      expect(reused.reused).toBe(true);
      expect(reused.pane_id).toBe('%1');

      // Different digest while live fails closed with run_id_conflict
      await expect(
        adapter.handle({
          ...baseReq,
          object: 'runtime',
          verb: 'start',
          input: {
            run: { provider: 'tmux', target: 'local', id: 'task-1' },
            session_launch: {
              cwd: join(tmp, 'wt-task-1'),
              repo: join(tmp, 'repo'),
              command: 'agy',
              args: ['--model', 'gemini-4-neon-high'],
              prompt: 'different prompt',
            },
          },
        }),
      ).rejects.toThrow(/different execution digest/);

      // Second run inside same session uses new-window (not new-session)
      const second = await adapter.handle({
        ...baseReq,
        object: 'runtime',
        verb: 'start',
        input: {
          run: { provider: 'tmux', target: 'local', id: 'task-2' },
          session_launch: {
            cwd: join(tmp, 'wt-task-2'),
            repo: join(tmp, 'repo'),
            command: 'omp',
            args: ['--model', 'deepseek-4.1-flash-1214'],
            prompt: 'review diff',
          },
        },
      });
      expect(second.status).toBe('created');
      expect(state.calls.some((c) => c.includes('new-window'))).toBe(true);

      // send + capture
      const sent = await adapter.handle({
        ...baseReq,
        object: 'runtime',
        verb: 'send',
        input: { run: { provider: 'tmux', target: 'local', id: 'task-1' }, text: 'continue please', enter: true },
      });
      expect(sent.sent).toBe(true);
      const captured = await adapter.handle({
        ...baseReq,
        object: 'runtime',
        verb: 'capture',
        input: { run: { provider: 'tmux', target: 'local', id: 'task-1' }, lines: 50 },
      });
      expect(String(captured.output)).toContain('continue please\n');

      // status while running
      const stRunning = await adapter.handle({
        ...baseReq,
        object: 'runtime',
        verb: 'status',
        input: { run: { provider: 'tmux', target: 'local', id: 'task-1' } },
      });
      expect(stRunning.state).toBe('running');
      expect(stRunning.live).toBe(true);

      // Mark pane dead and write report.json -> completed + result available
      state.panes.get('%1')!.dead = true;
      state.panes.get('%1')!.deadStatus = 0;
      const reportPath = String(started.report_path);
      writeFileSync(reportPath, JSON.stringify({ status: 'READY', commit_sha: 'abc1234' }), 'utf8');

      const stCompleted = await adapter.handle({
        ...baseReq,
        object: 'runtime',
        verb: 'status',
        input: { run: { provider: 'tmux', target: 'local', id: 'task-1' } },
      });
      expect(stCompleted.state).toBe('completed');
      expect(stCompleted.report_status).toBe('READY');

      const res = await adapter.handle({
        ...baseReq,
        object: 'runtime',
        verb: 'result',
        input: { run: { provider: 'tmux', target: 'local', id: 'task-1' } },
      });
      expect(res.available).toBe(true);
      expect((res.report as Record<string, unknown>).commit_sha).toBe('abc1234');

      // release closes only task-1 pane, leaves task-2 & report.json intact
      const rel1 = await adapter.handle({
        ...baseReq,
        object: 'runtime',
        verb: 'release',
        input: { run: { provider: 'tmux', target: 'local', id: 'task-1' } },
      });
      expect(rel1.released).toEqual(['%1']);
      expect(rel1.session_present).toBe(true);
      expect(JSON.parse(readFileSync(reportPath, 'utf8')).status).toBe('READY');

      // repeat release is idempotent
      const rel2 = await adapter.handle({
        ...baseReq,
        object: 'runtime',
        verb: 'release',
        input: { run: { provider: 'tmux', target: 'local', id: 'task-1' } },
      });
      expect(rel2.released).toEqual([]);

      // cancel closes task-2 and marks record cancelled
      const cancelled = await adapter.handle({
        ...baseReq,
        object: 'runtime',
        verb: 'cancel',
        input: { run: { provider: 'tmux', target: 'local', id: 'task-2' } },
      });
      expect(cancelled.accepted).toBe(true);
      expect(cancelled.closed).toEqual(['%2']);
      const stCancelled = await adapter.handle({
        ...baseReq,
        object: 'runtime',
        verb: 'status',
        input: { run: { provider: 'tmux', target: 'local', id: 'task-2' } },
      });
      expect(stCancelled.state).toBe('cancelled');

      // integration check + select_development_target
      const check = await adapter.handle({
        ...baseReq,
        object: 'integration',
        verb: 'check',
        input: { select_development_target: true },
      });
      expect(check.ready).toBe(true);
      expect(check.selected_target).toBe('local');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('enforces isolated worktree check on task runs and fails closed if repo/project omitted', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cbi-tmux-wt-'));
    try {
      const { exec } = createMockExecutor(tmp);
      const adapter = createAdapter({
        exec,
        requireIsolatedWorktree: () => {
          throw new Error('not_isolated_worktree: primary checkout refused');
        },
      });
      await expect(
        adapter.handle({
          protocol: 1,
          object: 'runtime',
          verb: 'start',
          project: join(tmp, 'repo'),
          factory: { name: 'app-base' },
          config: { targets: [{ id: 'local', host: 'local', root: tmp }] },
          input: {
            run: { provider: 'tmux', target: 'local', id: 'task-primary' },
            session_launch: {
              cwd: join(tmp, 'repo'),
              repo: join(tmp, 'repo'),
              command: 'agy',
              args: ['--model', 'gemini-4-neon-high'],
              prompt: 'hello',
            },
          },
        }),
      ).rejects.toThrow(/not_isolated_worktree/);

      // Missing both repo and project fails closed rather than silently skipping isolation
      await expect(
        adapter.handle({
          protocol: 1,
          object: 'runtime',
          verb: 'start',
          factory: { name: 'app-base' },
          config: { targets: [{ id: 'local', host: 'local', root: tmp }] },
          input: {
            run: { provider: 'tmux', target: 'local', id: 'task-no-repo' },
            session_launch: {
              cwd: join(tmp, 'wt-only'),
              command: 'agy',
              args: ['--model', 'gemini-4-neon-high'],
              prompt: 'hello',
            },
          },
        }),
      ).rejects.toThrow(/repo or project path is required/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('CR Round 1 regressions: single-arg execvp safety, recycled pane ID protection, and send-keys cleanup', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cbi-tmux-cr1-'));
    try {
      const { exec, state } = createMockExecutor(tmp);
      const adapter = createAdapter({ exec, requireIsolatedWorktree: () => {} });
      const baseReq = {
        protocol: 1,
        project: join(tmp, 'repo'),
        factory: { name: 'app-base' },
        config: { session: 'factory-cbi', targets: [{ id: 'local', host: 'local', root: tmp }] },
      };

      // 1. Single-arg command (args=[], prompt='') still passes >= 5 args via `env -- VAR=VAL ... <cmd>` (never /bin/sh -c)
      const started = await adapter.handle({
        ...baseReq,
        object: 'runtime',
        verb: 'start',
        input: {
          run: { provider: 'tmux', target: 'local', id: 'single-arg-run' },
          session_launch: {
            cwd: join(tmp, 'wt-1'),
            repo: join(tmp, 'repo'),
            command: 'my-bin; id',
            args: [],
            prompt: '',
            prompt_mode: 'file-only',
          },
        },
      });
      const createCall = state.calls.find((c) => c.includes('new-session'))!;
      const sepIdx = createCall.indexOf('--');
      const semiIdx = createCall.indexOf(';', sepIdx);
      const launchedArgv = createCall.slice(sepIdx + 1, semiIdx);
      expect(launchedArgv.length).toBeGreaterThanOrEqual(5);
      expect(launchedArgv[0]).toBe('env');
      expect(launchedArgv[1]).toBe('--');
      expect(launchedArgv[2]).toBe('FACTORY_RUN_ID=single-arg-run');
      expect(launchedArgv[3]).toBe('FACTORY_GENERATION=1');
      expect(launchedArgv[launchedArgv.length - 1]).toBe('my-bin; id');

      // 1b. Reject command containing '=' so `env` can never misparse it as an env assignment
      await expect(
        adapter.handle({
          ...baseReq,
          object: 'runtime',
          verb: 'start',
          input: {
            run: { provider: 'tmux', target: 'local', id: 'bad-cmd-eq' },
            session_launch: {
              cwd: join(tmp, 'wt-1'),
              repo: join(tmp, 'repo'),
              command: 'FOO=bar',
              args: [],
              prompt: '',
              prompt_mode: 'file-only',
            },
          },
        }),
      ).rejects.toThrow(/must not contain "="/);

      // 1c. Actually execute the generated `env -- ...` argv via Bun.spawnSync to verify real POSIX/BSD/GNU env behavior
      await adapter.handle({
        ...baseReq,
        object: 'runtime',
        verb: 'start',
        input: {
          run: { provider: 'tmux', target: 'local', id: 'real-env-exec' },
          session_launch: {
            cwd: join(tmp, 'wt-env'),
            repo: join(tmp, 'repo'),
            command: '/bin/sh',
            args: ['-c', 'printf "%s:%s" "$FACTORY_RUN_ID" "$FACTORY_GENERATION"'],
            prompt: '',
            prompt_mode: 'file-only',
          },
        },
      });
      const envWinCall = [...state.calls].reverse().find((c) => c.includes('new-window') && c.includes('FACTORY_RUN_ID=real-env-exec'))!;
      const envSepIdx = envWinCall.indexOf('--');
      const realCmdArgv = envWinCall.slice(envSepIdx + 1);
      const execCheck = Bun.spawnSync(realCmdArgv, { stdout: 'pipe', stderr: 'pipe' });
      expect(execCheck.exitCode).toBe(0);
      expect(new TextDecoder().decode(execCheck.stdout)).toBe('real-env-exec:1');

      // 2. Recycled pane ID after server restart (different session or missing @factory_run_id) is NOT killed
      const paneId = String(started.pane_id);
      state.panes.set(paneId, {
        session: 'unrelated-user-session',
        windowId: '@1',
        paneId,
        dead: false,
        deadStatus: null,
        pid: 99999,
        command: 'vim',
        cwd: tmp,
        output: '',
        factoryRunId: '',
        factoryGeneration: '',
      });
      const cancelRes = await adapter.handle({
        ...baseReq,
        object: 'runtime',
        verb: 'cancel',
        input: { run: { provider: 'tmux', target: 'local', id: 'single-arg-run' } },
      });
      expect(cancelRes.closed).toEqual([]);
      expect(state.panes.has(paneId)).toBe(true);

      // 3. send-keys failure cleans up newly created pane (no untracked orphan)
      state.failNextSendKeys = true;
      await expect(
        adapter.handle({
          ...baseReq,
          object: 'runtime',
          verb: 'start',
          input: {
            run: { provider: 'tmux', target: 'local', id: 'send-fail-run' },
            session_launch: {
              cwd: join(tmp, 'wt-2'),
              repo: join(tmp, 'repo'),
              command: 'agy',
              args: ['--model', 'gemini-4-neon-high'],
              prompt: 'will fail send-keys',
              prompt_mode: 'send-keys',
            },
          },
        }),
      ).rejects.toThrow(/send-keys/);
      // Only the unrelated pane remains; the failed run's pane was cleaned up
      expect([...state.panes.values()].some((p) => p.factoryRunId === 'send-fail-run')).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('parsePaneList parses tab-separated tmux pane inventory with ownership tags', () => {
    const parsed = parsePaneList('factory-cbi\t@1\t%3\t0\t\t12345\tagy\t/tmp/wt\trun-a\t1\nfactory-cbi\t@2\t%4\t1\t0\t12346\tomp\t/tmp/wt2\trun-b\t2\n');
    expect(parsed.length).toBe(2);
    expect(parsed[0]).toMatchObject({ session: 'factory-cbi', windowId: '@1', paneId: '%3', dead: false, deadStatus: null, pid: 12345, factoryRunId: 'run-a', factoryGeneration: 1 });
    expect(parsed[1]).toMatchObject({ session: 'factory-cbi', windowId: '@2', paneId: '%4', dead: true, deadStatus: 0, pid: 12346, factoryRunId: 'run-b', factoryGeneration: 2 });
  });

  test('real local tmux smoke test (runs when tmux binary is installed)', async () => {
    if (!Bun.which('tmux')) {
      return;
    }
    const tmp = mkdtempSync(join(tmpdir(), 'cbi-tmux-live-'));
    const socketName = `cbi-smoke-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const adapter = createAdapter({
      requireIsolatedWorktree: () => {},
    });
    const req = {
      protocol: 1,
      project: tmp,
      factory: { name: 'cbi-smoke' },
      config: {
        session: 'smoke-session',
        targets: [{ id: 'local', host: 'local', root: tmp, socket_name: socketName }],
      },
    };
    try {
      const started = await adapter.handle({
        ...req,
        object: 'runtime',
        verb: 'start',
        input: {
          run: { provider: 'tmux', target: 'local', id: 'live-1' },
          session_launch: {
            cwd: tmp,
            command: '/bin/sh',
            args: ['-c', 'read line; echo "GOT:$line"; sleep 5'],
            prompt: '',
            prompt_mode: 'file-only',
            allow_primary: true,
          },
        },
      });
      expect(started.status).toBe('created');
      await adapter.handle({
        ...req,
        object: 'runtime',
        verb: 'send',
        input: { run: { provider: 'tmux', target: 'local', id: 'live-1' }, text: 'hello-tmux', enter: true },
      });
      await Bun.sleep(200);
      const cap = await adapter.handle({
        ...req,
        object: 'runtime',
        verb: 'capture',
        input: { run: { provider: 'tmux', target: 'local', id: 'live-1' }, lines: 20 },
      });
      expect(String(cap.output)).toContain('GOT:hello-tmux');
      const cancelled = await adapter.handle({
        ...req,
        object: 'runtime',
        verb: 'cancel',
        input: { run: { provider: 'tmux', target: 'local', id: 'live-1' } },
      });
      expect(cancelled.accepted).toBe(true);
    } finally {
      Bun.spawnSync(['tmux', '-L', socketName, 'kill-server']);
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('engine runtime.mjs + config overlay + onboarding inspect integration', () => {
  test('runtime.mjs accepts tmux provider and wraps lifecycle verbs', async () => {
    expect(normalizeRuntimeProvider('tmux')).toBe('tmux');
    expect(normalizeRuntimeProvider('tern')).toBe('tern');

    const tmp = mkdtempSync(join(tmpdir(), 'cbi-engine-rt-'));
    try {
      mkdirSync(join(tmp, '.factory'), { recursive: true });
      writeFileSync(join(tmp, '.factory', 'factory.yaml'), 'version: 2\nname: demo\nbind:\n  runtime: tern\n', 'utf8');
      writeFileSync(join(tmp, '.factory', 'local.yaml'), 'bind:\n  runtime: tmux\n', 'utf8');
      expect(readFactoryRuntimeProvider(tmp)).toBe('tmux');

      const fakeStateDir = join(tmp, 'state');
      mkdirSync(fakeStateDir, { recursive: true });
      const launched = await launchRuntime(
        {
          provider: 'tmux',
          stateDir: fakeStateDir,
          envelope: {
            run_id: 'run-1',
            action_id: 'act-1',
            repo: '/tmp/repo',
            target: 'local',
            target_repo: '/tmp/repo',
            target_worktree: '/tmp/wt',
            prompt: 'do work',
            route: { harness: 'agy', model: 'gemini-4-neon-high', effort: 'high' },
          },
        },
        async (req: Record<string, unknown>) => ({ status: 'created', pane_id: '%9', received_cmd: req.command }),
      );
      expect(launched.provider).toBe('tmux');
      expect(launched.launched).toBe(true);

      const st = await statusRuntime(
        { stateDir: fakeStateDir, runId: 'run-1', actionId: 'act-1', provider: 'tmux' },
        async () => ({ state: 'running', live: true }),
      );
      expect(st.state).toBe('running');

      const sent = await sendRuntime(
        { stateDir: fakeStateDir, runId: 'run-1', actionId: 'act-1', text: 'hi', provider: 'tmux' },
        async (arg: Record<string, unknown>) => ({ sent: true, text: arg.text }),
      );
      expect(sent.sent).toBe(true);

      const cap = await captureRuntime(
        { stateDir: fakeStateDir, runId: 'run-1', actionId: 'act-1', lines: 30, provider: 'tmux' },
        async () => ({ output: 'ok' }),
      );
      expect(cap.output).toBe('ok');

      const can = await cancelRuntime(
        { stateDir: fakeStateDir, runId: 'run-1', actionId: 'act-1', provider: 'tmux' },
        async () => ({ accepted: true }),
      );
      expect(can.accepted).toBe(true);

      const rel = await releaseRuntime(
        { stateDir: fakeStateDir, runId: 'run-1', actionId: 'act-1', provider: 'tmux' },
        async () => ({ released: ['%9'] }),
      );
      expect(rel.provider).toBe('tmux');
      expect(rel.released).toEqual(['%9']);

      // Verify project bind.runtime=tmux takes precedence over static routing.json runtime_provider='tern'
      const planFromBound = buildLaunchPlan({
        provider: null,
        stateDir: fakeStateDir,
        envelope: {
          run_id: 'run-bound',
          action_id: 'act-bound',
          repo: tmp,
          target: 'local',
          target_repo: tmp,
          target_worktree: join(tmp, 'wt'),
          prompt: 'bound tmux wins over routing default tern',
          route: { harness: 'agy', model: 'gemini-4-neon-high', effort: 'high', runtime_provider: 'tern' },
        },
      });
      expect(planFromBound.provider).toBe('tmux');

      // Verify tmux-only helpers fail closed when provider='tern' without custom mock
      await expect(
        statusRuntime({ stateDir: fakeStateDir, runId: 'run-1', actionId: 'act-1', provider: 'tern' }),
      ).rejects.toThrow(/only implemented for tmux/);
      await expect(
        sendRuntime({ stateDir: fakeStateDir, runId: 'run-1', actionId: 'act-1', text: 'x', provider: 'tern' }),
      ).rejects.toThrow(/only implemented for tmux/);

      // Verify buildLaunchPlan rejects unsupported provider
      expect(() => buildLaunchPlan({ provider: 'unknown-rt', envelope: {}, stateDir: fakeStateDir })).toThrow();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('project-local factoryRoot resolves .agents/skills/factory first', () => {
    expect(factoryRoot(REPO_ROOT)).toBe(join(REPO_ROOT, '.agents', 'skills', 'factory'));
  });

  test('local.yaml.example overlays factory.yaml cleanly (prunes unbound integrations.tern)', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cbi-overlay-'));
    try {
      mkdirSync(join(tmp, '.factory'), { recursive: true });
      writeFileSync(
        join(tmp, '.factory', 'factory.yaml'),
        readFileSync(join(REPO_ROOT, '.factory', 'factory.yaml'), 'utf8'),
        'utf8',
      );
      writeFileSync(
        join(tmp, '.factory', 'local.yaml'),
        readFileSync(join(REPO_ROOT, '.factory', 'local.yaml.example'), 'utf8'),
        'utf8',
      );
      const merged = (await loadMergedConfigRaw(tmp)) as Record<string, unknown>;
      const issues = validateConfig(merged).filter((i) => i.level === 'error');
      expect(issues).toEqual([]);
      expect((merged.bind as Record<string, unknown>).runtime).toBe('tmux');
      expect((merged.integrations as Record<string, unknown>).tmux).toBeDefined();
      expect((merged.integrations as Record<string, unknown>).tern).toBeUndefined();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('mergeConfigOverlay supports null unbinding of optional capabilities', () => {
    const merged = mergeConfigOverlay(
      {
        version: 2,
        name: 'demo',
        bind: { task: 'linear', runtime: 'tern' },
        task: { scope: { team: 't1' } },
        integrations: { tern: { targets: [{ id: 'local', host: 'local' }] } },
      },
      {
        bind: { task: null, runtime: 'tmux' },
        task: null,
        integrations: { tmux: { targets: [{ id: 'local', host: 'local' }] } },
      },
    );
    expect((merged.bind as Record<string, unknown>).task).toBeUndefined();
    expect((merged.bind as Record<string, unknown>).runtime).toBe('tmux');
    expect(merged.task).toBeUndefined();
    expect((merged.integrations as Record<string, unknown>).tern).toBeUndefined();
    expect((merged.integrations as Record<string, unknown>).tmux).toBeDefined();
  });

  test('onboarding inspect --json exposes tmux as supported runtime_candidates when tmux is on PATH', () => {
    const tmpBin = mkdtempSync(join(tmpdir(), 'cbi-tmux-bin-'));
    try {
      const fakeTmux = join(tmpBin, 'tmux');
      writeFileSync(fakeTmux, '#!/usr/bin/env sh\necho "tmux 3.4"\n', 'utf8');
      chmodSync(fakeTmux, 0o755);

      const proc = Bun.spawnSync(
        ['bun', join(REPO_ROOT, '.agents', 'skills', 'factory', 'scripts', 'factory-cli.ts'), '--project', REPO_ROOT, 'onboarding', 'inspect', '--json'],
        {
          env: { ...process.env, PATH: `${tmpBin}:${process.env.PATH ?? ''}` },
          stdout: 'pipe',
          stderr: 'pipe',
        },
      );
      expect(proc.exitCode).toBe(0);
      const parsed = JSON.parse(new TextDecoder().decode(proc.stdout)) as { ok: boolean; data: Record<string, unknown> };
      expect(parsed.ok).toBe(true);
      const categories = parsed.data.categories as Array<{ id: string; integrations: Array<Record<string, unknown>> }>;
      const execCategory = categories.find((c) => c.id === 'execution')!;
      const tmuxRow = execCategory.integrations.find((r) => r.provider === 'tmux')!;
      expect(tmuxRow.detected).toBe(true);
      expect(tmuxRow.supported).toBe(true);
      expect(tmuxRow.missing).toEqual([]);

      const candidates = parsed.data.runtime_candidates as Array<Record<string, unknown>>;
      const tmuxCandidate = candidates.find((c) => c.provider === 'tmux')!;
      expect(tmuxCandidate).toBeDefined();
      expect(tmuxCandidate.traits).toEqual(['interactive_session', 'human_takeover', 'local_execution']);
    } finally {
      rmSync(tmpBin, { recursive: true, force: true });
    }
  }, 20_000);

  test('factory-cli runtime status works for bind.runtime=tmux without explicit --target', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cbi-cli-tmux-'));
    try {
      const fakeBin = join(tmp, 'bin');
      mkdirSync(fakeBin, { recursive: true });
      const fakeTmux = join(fakeBin, 'tmux');
      writeFileSync(
        fakeTmux,
        '#!/usr/bin/env sh\nif [ "$1" = "list-panes" ]; then echo "no server running" >&2; exit 1; fi\necho "tmux 3.4"\n',
        'utf8',
      );
      chmodSync(fakeTmux, 0o755);

      mkdirSync(join(tmp, '.factory'), { recursive: true });
      writeFileSync(
        join(tmp, '.factory', 'factory.yaml'),
        [
          'version: 2',
          'name: tmux-cli-test',
          'bind:',
          '  runtime: tmux',
          'members:',
          '  - id: agy',
          '    kind: agent',
          'integrations:',
          '  tmux:',
          '    targets:',
          '      - id: local',
          '        host: local',
          `        root: ${tmp}`,
        ].join('\n'),
        'utf8',
      );
      const proc = Bun.spawnSync(
        ['bun', join(REPO_ROOT, '.agents', 'skills', 'factory', 'scripts', 'factory-cli.ts'), '--project', tmp, 'runtime', 'status', 'missing-run-1', '--json'],
        {
          env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ''}` },
          stdout: 'pipe',
          stderr: 'pipe',
        },
      );
      expect(proc.exitCode).toBe(0);
      const parsed = JSON.parse(new TextDecoder().decode(proc.stdout)) as { ok: boolean; data: Record<string, unknown> };
      expect(parsed.ok).toBe(true);
      expect(parsed.data.state).toBe('missing');
      expect((parsed.data.run as Record<string, unknown>).target).toBe('local');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  test('CR Round 2 regressions: trailing semicolon escaping and dot-free tmux session names', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cbi-tmux-cr2-'));
    try {
      const { exec, state } = createMockExecutor(tmp);
      const adapter = createAdapter({ exec, requireIsolatedWorktree: () => {} });
      const started = await adapter.handle({
        protocol: 1,
        object: 'runtime',
        verb: 'start',
        project: join(tmp, 'repo'),
        factory: { name: 'app.base.v2' },
        config: {
          session: 'factory.app.base',
          targets: [{ id: 'local', host: 'local', root: tmp }],
        },
        input: {
          run: { provider: 'tmux', target: 'local', id: 'semicolon-run' },
          session_launch: {
            cwd: join(tmp, 'wt-semicolon'),
            repo: join(tmp, 'repo'),
            command: 'agy',
            args: ['--note', 'item;'],
            prompt: 'Finish step 1;',
          },
        },
      });
      expect(started.status).toBe('created');
      expect(started.session).toBe('factory-app-base');
      expect(String(started.session)).not.toContain('.');
      const createCall = state.calls.find((c) => c.includes('new-session'))!;
      expect(createCall).toContain('item\\;');
      expect(createCall).toContain('Finish step 1\\;');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
