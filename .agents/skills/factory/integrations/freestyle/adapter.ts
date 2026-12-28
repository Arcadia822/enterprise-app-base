type Obj = Record<string, unknown>;
class Failure extends Error { constructor(public code: string, message: string, public outcome = 'none') { super(message); } }
const string = (v: unknown, key: string): string => {
  if (typeof v !== 'string' || !v.trim()) throw new Failure('input', `${key} must be non-empty`);
  return v;
};
async function main(req: Obj): Promise<Obj> {
  const cfg = req.config ?? {}, input = req.input ?? {};
  const pool = cfg.vms;
  if (!Array.isArray(pool) || !pool.length || pool.some(v => !/^vm-[a-zA-Z0-9]+$/.test(v.id)))
    throw new Failure('config', 'integrations.freestyle.vms must explicitly list authorized VM IDs');
  const command = cfg.command ?? ['npx', '-y', 'freestyle@latest'];
  if (!Array.isArray(command) || !command.length || command.some(x => typeof x !== 'string' || !x)) throw new Failure('config', 'command must be an argv array');
  async function vm(action: string, args: string[] = [], writing = false): Promise<Obj> {
    const p = Bun.spawn([...command, 'vm', action, ...args, '--output', 'json'], { stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; p.kill(); }, 45000);
    let stdout: string, code: number;
    try {
      [stdout, , code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    } finally { clearTimeout(timer); }
    if (timedOut || code !== 0) throw new Failure('provider', `Freestyle ${action} ${timedOut ? 'timed out' : `exited ${code}`}; re-read VM state before retrying`, writing ? 'unknown' : 'none');
    try { return JSON.parse(stdout); } catch { throw new Failure('protocol', 'Freestyle returned non-JSON output', writing ? 'unknown' : 'none'); }
  }
  const check = req.object === 'integration' && req.verb === 'check';
  if (check || req.object === 'compute' && req.verb === 'list') {
    const result = await vm('list');
    if (!Array.isArray(result.vms)) throw new Failure('protocol', 'Freestyle list response has no vms array');
    const ids = new Set(pool.map(v => v.id));
    const vms = result.vms.filter((v: Obj) => ids.has(v.id));
    const missing = [...ids].filter(id => !vms.some((v: Obj) => v.id === id));
    if (check) return { checks: [{ name: 'freestyle-pool', ok: !missing.length, missing }], vms, live_ready: !missing.length };
    return { vms, missing };
  }
  if (req.object !== 'compute' || !['acquire', 'release'].includes(req.verb)) throw new Failure('unsupported', 'Unsupported compute operation');
  const id = string(input.id, 'id'), claim = string(input.claim, 'claim');
  if (claim.length > 160 || /[\n\r]/.test(claim)) throw new Failure('input', 'Invalid claim');
  const allowed = pool.find(v => v.id === id);
  if (!allowed) throw new Failure('scope', 'VM is not in the configured authorized pool');
  const owner = string(req.factory?.name, 'factory.name');
  const response = await vm('get', [id]);
  const machine = response.vm ?? response;
  if (machine.id !== id || typeof machine.state !== 'string') throw new Failure('protocol', 'Freestyle get response has no matching VM identity/state');
  const meta = machine.metadata ?? {};
  const expectedProject = allowed.project ?? owner;
  if (meta.project && meta.project !== expectedProject) throw new Failure('ownership', `VM belongs to project ${meta.project}; refusing takeover`);
  if (meta.factory_owner && meta.factory_owner !== owner) throw new Failure('ownership', 'VM belongs to another factory');
  const owned = meta.factory_owner === owner && meta.factory_claim === claim;
  if (meta.factory_claim && meta.factory_claim !== claim) throw new Failure('ownership', 'VM is claimed by another run');
  if (req.verb === 'release') {
    if (!owned) throw new Failure('ownership', 'Release requires the exact existing factory/run claim');
    if (req.dry_run) return { dry_run: true, operation: 'release', id, claim, state: machine.state };
    if (machine.state !== 'paused') await vm('pause', [id], true);
    const confirmation = await vm('get', [id], true);
    const paused = confirmation.vm ?? confirmation;
    if (paused.id !== id || paused.state !== 'paused') throw new Failure('pause_unconfirmed', 'VM pause is not confirmed; do not report release', 'unknown');
    await vm('update', [id, '--metadata', 'factory_claim='], true);
    return { id, state: 'paused', released: true, claim };
  }
  if (machine.state !== 'paused' && !(machine.state === 'running' && owned))
    throw new Failure('ownership', 'Only a paused VM or this exact running claim can be acquired');
  if (req.dry_run) return { dry_run: true, operation: 'acquire', id, claim, state: machine.state };
  if (!owned) await vm('update', [id, '--metadata', `factory_owner=${owner}`, '--metadata', `factory_claim=${claim}`], true);
  if (machine.state === 'paused') await vm('start', [id], true);
  const confirmation = await vm('get', [id], true);
  const active = confirmation.vm ?? confirmation;
  if (active.id !== id || active.state !== 'running') throw new Failure('start_unconfirmed', 'VM is not confirmed running; reconcile before retrying', 'unknown');
  return { id, claim, state: active.state, reused: owned };
}
try {
  const req = await Bun.stdin.json();
  if (req.protocol !== 1) throw new Failure('protocol', 'Expected adapter protocol 1');
  console.log(JSON.stringify({ ok: true, data: await main(req) }));
} catch (error) {
  const e = error instanceof Failure ? error : new Failure('adapter', error instanceof Error ? error.message : 'Adapter failed');
  console.log(JSON.stringify({ ok: false, error: { code: e.code, message: e.message, outcome: e.outcome } }));
  process.exitCode = 1;
}
