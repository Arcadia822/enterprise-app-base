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
    // Bun may exit before it reads stdin; close/error below distinguishes an absent
    // executable from a provider that exited without a trustworthy outcome.
    child.stdin.on('error', () => {});
    child.on('error', (error) => reject(failure('tern_adapter_unavailable', `Could not start the Tern provider with Bun: ${error.message}`)));
    child.on('close', (exitCode) => {
      let reply;
      try { reply = JSON.parse(stdout); } catch { /* No valid provider response. */ }
      if (reply?.ok === false) {
        reject(failure(reply.error.code, reply.error.message, reply.error.outcome));
      } else if (exitCode === 0 && reply?.ok === true) {
        resolve(reply.data);
      } else {
        reject(failure('tern_session_unknown', 'Tern provider returned no valid launch result; inspect the provider run before retrying', 'unknown'));
      }
    });
    child.stdin.end(body);
  });
}

/** Use the installed integration's protocol without requiring Bun in the importing engine. */
export async function startTernSession({
  id, cwd, repo, command, args = [], prompt, reattachKey, root, window, config, target, factory, project, layout, ownerId,
}) {
  const request = {
    protocol: 1, object: 'runtime', verb: 'start', project, factory, config, root,
    input: { run: { provider: 'tern', target, id }, session_launch: { cwd, repo, command, args, prompt, window, reattach_key: reattachKey, layout, owner_id: ownerId } },
  };
  const data = await askAdapter(request);
  if (!['created', 'reused'].includes(data?.status))
    throw failure('tern_session_unknown', 'Tern provider returned no valid launch result; inspect the provider run before retrying', 'unknown');
  return data;
}

/**
 * Give back the pane of a finished run: the block closes and its layout claim is
 * released, while the record and report stay readable. Safe to repeat — a pane
 * that is already gone is reported, not treated as an error.
 */
export async function releaseTernSession({ id, project, factory, config, root, target }) {
  return askAdapter({
    protocol: 1, object: 'runtime', verb: 'release', project, factory, config, root,
    input: { run: { provider: 'tern', target, id } },
  });
}
