import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const adapterPath = fileURLToPath(new URL('./adapter.ts', import.meta.url));

function failure(code, message, outcome = 'none') {
  return Object.assign(new Error(message), { code, details: { outcome } });
}

/** One adapter request over stdin/stdout; a reply that cannot be read is unknown. */
function askAdapter(request) {
  const body = JSON.stringify(request);
  return new Promise((resolve, reject) => {
    const child = spawn('bun', [adapterPath], { stdio: ['pipe', 'pipe', 'ignore'] });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (data) => { stdout += data; });
    child.stdin.on('error', () => {});
    child.on('error', (error) => reject(failure('tmux_adapter_unavailable', `Could not start the tmux provider with Bun: ${error.message}`)));
    child.on('close', (exitCode) => {
      let reply;
      try { reply = JSON.parse(stdout); } catch { /* No valid provider response. */ }
      if (reply?.ok === false) {
        reject(failure(reply.error.code, reply.error.message, reply.error.outcome));
      } else if (exitCode === 0 && reply?.ok === true) {
        resolve(reply.data);
      } else {
        reject(failure('tmux_session_unknown', 'tmux provider returned no valid result; inspect the tmux session before retrying', 'unknown'));
      }
    });
    child.stdin.end(body);
  });
}

export async function startTmuxSession({
  id, cwd, repo, command, args = [], prompt, promptMode = 'argv', session, windowName, layout, ownerId, allowPrimary = false,
  project, factory, config, root, target,
}) {
  const data = await askAdapter({
    protocol: 1,
    object: 'runtime',
    verb: 'start',
    project,
    factory,
    config,
    root,
    input: {
      run: { provider: 'tmux', target, id },
      session_launch: {
        cwd,
        repo,
        command,
        args,
        prompt,
        prompt_mode: promptMode,
        ...(session ? { session } : {}),
        ...(windowName ? { window_name: windowName } : {}),
        ...(layout ? { layout } : {}),
        ...(ownerId ? { owner_id: ownerId } : {}),
        ...(allowPrimary ? { allow_primary: true } : {}),
      },
    },
  });
  if (!['created', 'reused'].includes(data?.status)) {
    throw failure('tmux_session_unknown', 'tmux provider returned no valid launch result; inspect the tmux session before retrying', 'unknown');
  }
  return data;
}

export async function statusTmuxSession({ id, project, factory, config, root, target }) {
  return askAdapter({
    protocol: 1,
    object: 'runtime',
    verb: 'status',
    project,
    factory,
    config,
    root,
    input: { run: { provider: 'tmux', target, id } },
  });
}

export async function sendTmuxSession({ id, text, enter = true, project, factory, config, root, target }) {
  return askAdapter({
    protocol: 1,
    object: 'runtime',
    verb: 'send',
    project,
    factory,
    config,
    root,
    input: { run: { provider: 'tmux', target, id }, text, enter },
  });
}

export async function captureTmuxSession({ id, lines = 200, project, factory, config, root, target }) {
  return askAdapter({
    protocol: 1,
    object: 'runtime',
    verb: 'capture',
    project,
    factory,
    config,
    root,
    input: { run: { provider: 'tmux', target, id }, lines },
  });
}

export async function cancelTmuxSession({ id, project, factory, config, root, target }) {
  return askAdapter({
    protocol: 1,
    object: 'runtime',
    verb: 'cancel',
    project,
    factory,
    config,
    root,
    input: { run: { provider: 'tmux', target, id } },
  });
}

export async function releaseTmuxSession({ id, project, factory, config, root, target }) {
  return askAdapter({
    protocol: 1,
    object: 'runtime',
    verb: 'release',
    project,
    factory,
    config,
    root,
    input: { run: { provider: 'tmux', target, id } },
  });
}
