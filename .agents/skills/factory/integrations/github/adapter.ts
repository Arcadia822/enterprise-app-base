#!/usr/bin/env bun
/**
 * Factory IO — GitHub integration (abstraction: repository).
 *
 * Entrypoint contract (docs/design/factory-io.md §6.1, factory-implementation-contract.md):
 *   stdin  : one AdapterRequest JSON  { protocol:1, object, verb, input, dry_run, project, config, factory }
 *   stdout : exactly one AdapterResponse JSON  { ok:true, data } | { ok:false, error:{ code, message, outcome? } }
 *   stderr : diagnostics only
 *
 * Every GitHub read goes through the installed `gh` binary with an explicit `--repo`. The configured repo and
 * base branch are hard scope limits: a change outside them is reported as scope_violation, never adapted.
 *
 * This integration is read-only. Merging/landing a change is deliberately not implemented — the change verbs are
 * find / head / checks, and the response carries the facts (head sha, state, draft flag, commit and file counts)
 * that a coordinator needs to judge delivery. A pull request existing is a fact, not a completed delivery.
 */

const PROTOCOL = 1;
const BIN = "gh";
const GH_TIMEOUT_MS = 60_000;
const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 1000;
const HEAD_BRANCH_CANDIDATE_LIMIT = 20;

const FIND_FIELDS =
  "number,url,title,state,isDraft,headRefName,headRefOid,baseRefName,baseRefOid,createdAt,updatedAt,mergedAt,closedAt,author,body,commits,changedFiles,additions,deletions,reviewDecision,mergeable,mergeStateStatus";
const HEAD_FIELDS =
  "number,url,title,state,isDraft,headRefName,headRefOid,baseRefName,baseRefOid,createdAt,updatedAt,mergedAt,closedAt,author,commits,files,changedFiles,additions,deletions,reviewDecision,mergeable,mergeStateStatus,statusCheckRollup";
const CHECK_FIELDS = "name,state,bucket,link,event,workflow,description,startedAt,completedAt";

type Outcome = "none" | "unknown";

type AdapterRequest = {
  protocol: number;
  object: string;
  verb: string;
  input: Record<string, unknown>;
  dry_run: boolean;
  project: string;
  config: Record<string, unknown>;
  factory: Record<string, unknown>;
};

type AdapterError = { code: string; message: string; outcome?: Outcome; details?: unknown };

class Fail extends Error {
  code: string;
  outcome?: Outcome;
  details?: unknown;
  constructor(code: string, message: string, opts: { outcome?: Outcome; details?: unknown } = {}) {
    super(message);
    this.code = code;
    this.outcome = opts.outcome;
    this.details = opts.details;
  }
}

const asStr = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v : null);
const asArr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const asRecord = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const asInt = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : null);

function reqInt(v: unknown, name: string, dflt: number, min: number, max: number): number {
  if (v === undefined || v === null) return dflt;
  if (typeof v !== "number" || !Number.isInteger(v)) throw new Fail("invalid_input", `input.${name} must be an integer (got ${JSON.stringify(v)})`);
  if (v < min || v > max) throw new Fail("invalid_input", `input.${name} must be between ${min} and ${max} (got ${v})`);
  return v;
}

function reqEnum<T extends string>(v: unknown, name: string, allowed: readonly T[], dflt: T): T {
  if (v === undefined || v === null) return dflt;
  if (typeof v === "string" && (allowed as readonly string[]).includes(v)) return v as T;
  throw new Fail("invalid_input", `input.${name} must be one of ${allowed.join("|")} (got ${JSON.stringify(v)})`);
}

// ---------------------------------------------------------------- process

type Proc = { code: number; stdout: string; stderr: string; timedOut: boolean; spawnError?: string };

/** The subset of Bun.spawn's handle this adapter uses (no bundler types are installed for this repo). */
type Spawned = {
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  kill: (signal?: number | string) => void;
};

async function run(bin: string, args: string[], timeoutMs = GH_TIMEOUT_MS): Promise<Proc> {
  let handle: Spawned | null = null;
  let spawnError: string | null = null;
  try {
    // Bun.spawn's handle is structurally the Spawned subset; the cast only bridges missing bun-types.
    handle = Bun.spawn([bin, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" }) as unknown as Spawned;
  } catch (e) {
    spawnError = e instanceof Error ? e.message : String(e);
  }
  if (!handle) return { code: -1, stdout: "", stderr: "", timedOut: false, spawnError: spawnError ?? "spawn failed" };

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      handle.kill();
    } catch {
      /* already gone */
    }
  }, timeoutMs);
  const stdoutP = new Response(handle.stdout).text().catch(() => "");
  const stderrP = new Response(handle.stderr).text().catch(() => "");
  const code = await handle.exited;
  clearTimeout(timer);
  return { code, stdout: await stdoutP, stderr: await stderrP, timedOut };
}

function ghDiag(proc: Proc): string {
  return (proc.stdout || proc.stderr).trim().split("\n").slice(0, 3).join(" | ").slice(0, 300);
}

/** One `gh` call whose stdout must be JSON. Read-only: no outcome is attached to failures. */
async function ghJson(args: string[]): Promise<unknown> {
  const proc = await run(BIN, args);
  if (proc.spawnError) throw new Fail("provider_unavailable", `${BIN} could not be started: ${proc.spawnError}`);
  if (proc.timedOut) throw new Fail("provider_timeout", `${BIN} ${args.slice(0, 2).join(" ")} timed out after ${GH_TIMEOUT_MS}ms`);
  if (proc.code !== 0) throw new Fail("provider_error", `${BIN} ${args.slice(0, 2).join(" ")} exited ${proc.code}: ${ghDiag(proc)}`);
  try {
    return JSON.parse(proc.stdout);
  } catch {
    throw new Fail("provider_unparseable", `${BIN} ${args.slice(0, 2).join(" ")} did not return JSON: ${(proc.stdout || proc.stderr).trim().slice(0, 300) || "<empty>"}`);
  }
}

// ---------------------------------------------------------------- scope

type GhScope = { repo: string; base: string; source: string };

type GhCtx = {
  req: AdapterRequest;
  input: Record<string, unknown>;
  dryRun: boolean;
  scope: GhScope;
  viewerLogin?: string | null;
};

/** Config-only resolution; returns the failure instead of throwing so `integration:check` can report it. */
function resolveGhScope(req: AdapterRequest): { scope: GhScope | null; error: Fail | null } {
  const config = asRecord(req.config) ?? {};
  const integration = asRecord(asRecord(req.factory.integrations)?.github) ?? {};
  const repoScope = asRecord(asRecord(req.factory.repository)?.scope);

  const repoConfig = asStr(config.repo);
  const repo = repoConfig ?? asStr(integration.repo) ?? (repoScope ? asStr(repoScope.repo) : null);
  const repoSource = repoConfig ? "config" : asStr(integration.repo) ? "factory.integrations.github" : "factory.repository.scope";
  const baseConfig = asStr(config.base);
  const base = baseConfig ?? asStr(integration.base) ?? (repoScope ? asStr(repoScope.base) : null);
  const baseSource = baseConfig ? "config" : asStr(integration.base) ? "factory.integrations.github" : "factory.repository.scope";

  const missing = [repo ? null : "repo", base ? null : "base"].filter((k): k is string => !!k);
  if (missing.length) {
    return {
      scope: null,
      error: new Fail(
        "config_missing",
        `repository scope is incomplete: missing ${missing.join(", ")}. Fill integrations.github.repo (owner/name) and integrations.github.base in .factory/factory.yaml.`,
      ),
    };
  }
  if (!/^[^/\s:]+\/[^/\s]+$/.test(repo)) {
    return { scope: null, error: new Fail("config_invalid", `integrations.github.repo must be "owner/name" (got ${JSON.stringify(repo)}).`) };
  }
  if (/\s/.test(base)) {
    return { scope: null, error: new Fail("config_invalid", `integrations.github.base must be a branch name without whitespace (got ${JSON.stringify(base)}).`) };
  }

  const source = repoSource === baseSource ? repoSource : `${repoSource}/${baseSource}`;
  const input = asRecord(req.input) ?? {};
  for (const key of ["repo", "base"] as const) {
    const requested = asStr(input[key]);
    const actual = key === "repo" ? repo : base;
    if (requested && requested !== actual) {
      return { scope: null, error: new Fail("scope_violation", `input.${key}=${requested} is outside the configured repository scope (${key}=${actual}, from ${source}).`) };
    }
  }
  return { scope: { repo, base, source }, error: null };
}

async function viewerLogin(ctx: GhCtx): Promise<string | null> {
  if (ctx.viewerLogin !== undefined) return ctx.viewerLogin;
  const proc = await run(BIN, ["api", "user", "--jq", ".login"]);
  ctx.viewerLogin = proc.code === 0 && !proc.timedOut && !proc.spawnError ? asStr(proc.stdout.trim()) : null;
  return ctx.viewerLogin;
}

// ---------------------------------------------------------------- change resolution

async function resolvePrNumber(ctx: GhCtx, value: unknown): Promise<{ number: number; resolved_by: string }> {
  const numeric = asInt(value);
  if (numeric !== null && numeric > 0) return { number: numeric, resolved_by: "number" };
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw new Fail("input_missing", 'input.change must be a pull request number, url, "owner/repo#123", or a head branch name');
  if (/^\d+$/.test(text)) return { number: Number(text), resolved_by: "number" };

  const urlPrefix = `https://github.com/${ctx.scope.repo}/pull/`;
  if (text.toLowerCase().startsWith(urlPrefix.toLowerCase())) {
    const tail = (text.slice(urlPrefix.length).split(/[/?#]/)[0] ?? "").trim();
    if (!/^\d+$/.test(tail)) throw new Fail("invalid_input", `could not read a pull request number out of ${JSON.stringify(text)}`);
    return { number: Number(tail), resolved_by: "url" };
  }
  if (/^https?:\/\//i.test(text)) {
    throw new Fail("scope_violation", `${text} is not a pull request of the configured repo ${ctx.scope.repo} (expected a ${urlPrefix}... url).`);
  }
  const repoPrefixed = /^([^/\s]+\/[^/\s]+)#(\d+)$/.exec(text);
  if (repoPrefixed) {
    if (repoPrefixed[1].toLowerCase() !== ctx.scope.repo.toLowerCase()) {
      throw new Fail("scope_violation", `${repoPrefixed[1]} is outside the configured repo ${ctx.scope.repo}.`);
    }
    return { number: Number(repoPrefixed[2]), resolved_by: "repo#number" };
  }

  const rows = asArr(
    await ghJson(["pr", "list", "--repo", ctx.scope.repo, "--head", text, "--state", "all", "--limit", String(HEAD_BRANCH_CANDIDATE_LIMIT), "--json", "number,url,state,isDraft,headRefName,baseRefName"]),
  )
    .map((r) => asRecord(r))
    .filter((r): r is Record<string, unknown> => !!r);
  if (rows.length === 0) throw new Fail("not_found", `no pull request in ${ctx.scope.repo} has head branch ${text}.`);
  if (rows.length > 1) {
    throw new Fail("ambiguous_change", `head branch ${text} has ${rows.length} pull requests in ${ctx.scope.repo}; pass a pull request number or url`, {
      details: { candidates: rows.map((r) => ({ number: r.number, url: r.url, state: r.state, is_draft: r.isDraft, base: r.baseRefName })) },
    });
  }
  return { number: Number(rows[0].number), resolved_by: "head_branch" };
}

async function fetchPr(ctx: GhCtx, number: number): Promise<Record<string, unknown>> {
  let row: Record<string, unknown> | null = null;
  try {
    row = asRecord(await ghJson(["pr", "view", String(number), "--repo", ctx.scope.repo, "--json", HEAD_FIELDS]));
  } catch (e) {
    if (e instanceof Fail && e.code === "provider_error" && /could not resolve|no pull requests found|not found/i.test(e.message)) {
      throw new Fail("not_found", `pull request ${number} was not found in ${ctx.scope.repo}.`);
    }
    throw e;
  }
  if (!row) throw new Fail("not_found", `pull request ${number} was not found in ${ctx.scope.repo}.`);
  const actualBase = String(row.baseRefName ?? "");
  if (actualBase !== ctx.scope.base) {
    throw new Fail(
      "scope_violation",
      `pull request ${number} targets base ${actualBase || "<none>"}, not the configured base ${ctx.scope.base}.`,
      { details: { pr: number, base: actualBase, scope_base: ctx.scope.base } },
    );
  }
  return row;
}

function commitFacts(row: Record<string, unknown>): Record<string, unknown>[] {
  return asArr(row.commits)
    .map((c) => asRecord(c))
    .filter((c): c is Record<string, unknown> => !!c)
    .map((c) => ({
      oid: String(c.oid ?? ""),
      headline: String(c.messageHeadline ?? ""),
      authored_date: c.committedDate ?? null,
      authors: asArr(c.authors)
        .map((a) => asRecord(a))
        .filter((a): a is Record<string, unknown> => !!a)
        .map((a) => asStr(a.login) ?? String(a.name ?? ""))
        .filter((n) => !!n),
    }));
}

function fileFacts(row: Record<string, unknown>): Record<string, unknown>[] {
  return asArr(row.files)
    .map((f) => asRecord(f))
    .filter((f): f is Record<string, unknown> => !!f)
    .map((f) => ({ path: String(f.path ?? ""), additions: asInt(f.additions) ?? 0, deletions: asInt(f.deletions) ?? 0 }));
}

async function changeFind(ctx: GhCtx): Promise<unknown> {
  const state = reqEnum(ctx.input.state, "state", ["open", "closed", "merged", "all"] as const, "all");
  const limit = reqInt(ctx.input.limit, "limit", DEFAULT_LIMIT, 1, MAX_LIMIT);
  const task = asStr(ctx.input.task);
  const ref = asStr(ctx.input.ref);
  const branch = asStr(ctx.input.branch);
  const searchTerm = task ?? ref;

  const args = ["pr", "list", "--repo", ctx.scope.repo, "--base", ctx.scope.base, "--state", state, "--limit", String(limit), "--json", FIND_FIELDS];
  if (branch) args.push("--head", branch);
  if (searchTerm) args.push("--search", searchTerm);

  const rows = asArr(await ghJson(args))
    .map((r) => asRecord(r))
    .filter((r): r is Record<string, unknown> => !!r);
  const login = await viewerLogin(ctx);
  const externalOnly = ctx.input.external === true;

  const all = rows.map((row) => {
    const author = asRecord(row.author);
    const body = typeof row.body === "string" ? row.body : "";
    const title = String(row.title ?? "");
    const mentions = task ? title.includes(task) || body.includes(task) : null;
    return {
      number: asInt(row.number),
      url: String(row.url ?? ""),
      title,
      state: String(row.state ?? ""),
      is_draft: row.isDraft === true,
      base: { branch: String(row.baseRefName ?? ""), sha: row.baseRefOid ?? null },
      head: { branch: String(row.headRefName ?? ""), sha: row.headRefOid ?? null },
      author: { login: author ? asStr(author.login) : null, is_viewer: !!login && !!author && asStr(author.login) === login },
      created_at: row.createdAt ?? null,
      updated_at: row.updatedAt ?? null,
      merged_at: row.mergedAt ?? null,
      closed_at: row.closedAt ?? null,
      review_decision: row.reviewDecision ?? null,
      mergeable: row.mergeable ?? null,
      merge_state_status: row.mergeStateStatus ?? null,
      commits: asArr(row.commits).length,
      changed_files: asInt(row.changedFiles) ?? 0,
      additions: asInt(row.additions) ?? 0,
      deletions: asInt(row.deletions) ?? 0,
      mentions_task: mentions,
      match: { by: searchTerm ? "search" : branch ? "head_branch" : "base", term: searchTerm ?? branch ?? ctx.scope.base },
    };
  });
  const changes = externalOnly ? all.filter((c) => !asRecord(c.author)?.is_viewer) : all;

  return {
    scope: ctx.scope,
    viewer: { login },
    query: { repo: ctx.scope.repo, base: ctx.scope.base, state, limit, search_term: searchTerm, head: branch, external_only: externalOnly },
    changes,
    count: changes.length,
    // gh --limit caps the result set; when the page is full, more may exist and nothing is silently dropped.
    limit_reached: changes.length >= limit,
    excluded_viewer_authored: externalOnly ? all.length - changes.length : 0,
    dry_run: ctx.dryRun,
    note: "a pull request existing is not a delivered task; judge delivery from state, is_draft and the commit/file facts.",
  };
}

async function changeHead(ctx: GhCtx): Promise<unknown> {
  const resolved = await resolvePrNumber(ctx, ctx.input.change);
  const row = await fetchPr(ctx, resolved.number);
  const files = fileFacts(row);
  const commits = commitFacts(row);
  const changedFiles = asInt(row.changedFiles) ?? 0;
  const author = asRecord(row.author);
  const login = await viewerLogin(ctx);

  return {
    scope: ctx.scope,
    resolved_by: resolved.resolved_by,
    change: {
      number: asInt(row.number),
      url: String(row.url ?? ""),
      title: String(row.title ?? ""),
      state: String(row.state ?? ""),
      is_draft: row.isDraft === true,
      base: { branch: String(row.baseRefName ?? ""), sha: row.baseRefOid ?? null },
      head: { branch: String(row.headRefName ?? ""), sha: row.headRefOid ?? null, repo: asRecord(row.headRepository) ? String(asRecord(row.headRepository)?.nameWithOwner ?? "") : null },
      author: { login: author ? asStr(author.login) : null, is_viewer: !!login && !!author && asStr(author.login) === login },
      created_at: row.createdAt ?? null,
      updated_at: row.updatedAt ?? null,
      merged_at: row.mergedAt ?? null,
      closed_at: row.closedAt ?? null,
      review_decision: row.reviewDecision ?? null,
      mergeable: row.mergeable ?? null,
      merge_state_status: row.mergeStateStatus ?? null,
    },
    commits,
    files,
    totals: { commits: commits.length, changed_files: changedFiles, additions: asInt(row.additions) ?? 0, deletions: asInt(row.deletions) ?? 0, files_returned: files.length },
    files_complete: files.length >= changedFiles,
    delivery_facts: {
      is_draft: row.isDraft === true,
      head_sha_present: !!asStr(String(row.headRefOid ?? "")),
      commit_count: commits.length,
      changed_files: changedFiles,
      additions: asInt(row.additions) ?? 0,
      deletions: asInt(row.deletions) ?? 0,
      // Facts a coordinator needs to refuse an empty draft as delivered; not a verdict.
      empty_draft_candidate: row.isDraft === true && commits.length === 0 && changedFiles === 0,
    },
    checks_present: asArr(row.statusCheckRollup).length > 0,
    dry_run: ctx.dryRun,
  };
}

async function changeChecks(ctx: GhCtx): Promise<unknown> {
  const resolved = await resolvePrNumber(ctx, ctx.input.change);
  const row = await fetchPr(ctx, resolved.number);
  const proc = await run(BIN, ["pr", "checks", String(resolved.number), "--repo", ctx.scope.repo, "--json", CHECK_FIELDS]);
  if (proc.spawnError) throw new Fail("provider_unavailable", `${BIN} could not be started: ${proc.spawnError}`);
  if (proc.timedOut) throw new Fail("provider_timeout", `${BIN} pr checks timed out after ${GH_TIMEOUT_MS}ms`);

  let parsed: unknown = null;
  try {
    parsed = JSON.parse(proc.stdout);
  } catch {
    parsed = null;
  }
  const change = { number: resolved.number, url: String(row.url ?? ""), state: String(row.state ?? ""), is_draft: row.isDraft === true, head_sha: row.headRefOid ?? null };
  if (parsed === null) {
    const diag = `${proc.stdout}${proc.stderr}`.trim();
    if (/no checks reported/i.test(diag)) {
      return { scope: ctx.scope, resolved_by: resolved.resolved_by, change, checks: [], buckets: {}, total: 0, note: diag.split("\n")[0] ?? "no checks reported", dry_run: ctx.dryRun };
    }
    throw new Fail("provider_unparseable", `${BIN} pr checks did not return JSON (exit ${proc.code}): ${diag.slice(0, 300) || "<empty>"}`);
  }

  const checks = asArr(parsed)
    .map((c) => asRecord(c))
    .filter((c): c is Record<string, unknown> => !!c)
    .map((c) => ({
      name: String(c.name ?? ""),
      state: String(c.state ?? ""),
      bucket: String(c.bucket ?? ""),
      workflow: c.workflow === undefined || c.workflow === null ? null : String(c.workflow),
      event: c.event === undefined || c.event === null ? null : String(c.event),
      link: c.link === undefined || c.link === null ? null : String(c.link),
      description: c.description === undefined || c.description === null ? null : String(c.description),
      started_at: c.startedAt ?? null,
      completed_at: c.completedAt ?? null,
    }));
  const buckets: Record<string, number> = {};
  for (const check of checks) buckets[check.bucket || "unknown"] = (buckets[check.bucket || "unknown"] ?? 0) + 1;

  return {
    scope: ctx.scope,
    resolved_by: resolved.resolved_by,
    change,
    checks,
    buckets,
    total: checks.length,
    dry_run: ctx.dryRun,
    note: "check conclusions are facts about the current head sha; they are not a delivery verdict.",
  };
}

// ---------------------------------------------------------------- handler: integration check

/** Reads config and does read-only checks. A missing/invalid scope is reported as a failed check, not an error. */
async function integrationCheck(req: AdapterRequest, scopeError: Fail | null): Promise<unknown> {
  const checks: { name: string; ok: boolean; detail: string; live: boolean }[] = [];
  const config = asRecord(req.config) ?? {};
  const resolved = resolveGhScope(req);
  const scope = resolved.scope;
  const live = asRecord(req.input)?.live === true;
  let identity: Record<string, unknown> | null = null;

  const version = await run(BIN, ["--version"], 15_000);
  checks.push({
    name: "bin:gh",
    live: false,
    ok: !version.spawnError && version.code === 0,
    detail: version.spawnError ?? (version.stdout || version.stderr).trim().split("\n")[0] ?? "",
  });
  checks.push({
    name: "config:repo",
    live: false,
    ok: !!scope && /^[^/\s:]+\/[^/\s]+$/.test(scope.repo),
    detail: scope
      ? `${scope.repo} (source=${scope.source}, config.repo=${config.repo === undefined ? "<unset>" : String(config.repo)})`
      : `${(scopeError ?? resolved.error)?.code ?? "config_missing"}: ${(scopeError ?? resolved.error)?.message ?? "repository scope is not configured"}`,
  });
  checks.push({
    name: "config:base",
    live: false,
    ok: !!scope && !!scope.base && !/\s/.test(scope.base),
    detail: scope ? scope.base : "unset",
  });

  if (live) {
    const auth = await run(BIN, ["auth", "status"], 20_000);
    const authDetail = (auth.stderr || auth.stdout).trim().split("\n").slice(0, 2).join(" | ");
    checks.push({ name: "live:auth", live: true, ok: !auth.spawnError && !auth.timedOut && auth.code === 0, detail: authDetail || "gh auth status returned no output" });

    const login = scope ? await viewerLogin({ req, input: asRecord(req.input) ?? {}, dryRun: req.dry_run === true, scope }) : null;
    if (login) identity = { login };
    checks.push({ name: "live:user", live: true, ok: !!login, detail: login ?? "could not read the authenticated login (gh api user)" });

    if (scope) {
      try {
        const repo = asRecord(await ghJson(["repo", "view", scope.repo, "--json", "nameWithOwner,defaultBranchRef"]));
        const defaultBranch = repo ? asStr(asRecord(repo.defaultBranchRef)?.name) : null;
        checks.push({
          name: "live:repo",
          live: true,
          ok: !!repo,
          detail: repo ? `${String(repo.nameWithOwner)} (default ${defaultBranch ?? "<none>"})` : "repo not readable",
        });
      } catch (e) {
        checks.push({ name: "live:repo", live: true, ok: false, detail: e instanceof Fail ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e) });
      }

      const branch = await run(BIN, ["api", `repos/${scope.repo}/branches/${scope.base}`, "--jq", ".name"]);
      checks.push({
        name: "live:base_branch",
        live: true,
        ok: branch.code === 0 && !branch.timedOut,
        detail: branch.code === 0 ? `branch ${scope.base} exists` : `${scope.base} is not readable: ${ghDiag(branch)}`,
      });
    } else {
      checks.push({ name: "live:scope", live: true, ok: false, detail: "scope-dependent live checks were skipped because the configured repo/base is unusable" });
    }
  }

  const blocked = checks.filter((c) => !c.ok).map((c) => c.name);
  return {
    ready: blocked.length === 0,
    live,
    checks,
    blocked,
    identity,
    note: live
      ? "live checks are read-only (gh auth status, repo view, branch lookup)."
      : "static checks only; run doctor --live for read-only GitHub verification.",
  };
}

// ---------------------------------------------------------------- dispatch

type Handler = (ctx: GhCtx) => Promise<unknown>;

const HANDLERS: Record<string, Handler> = {
  "repository:find": changeFind,
  "repository:head": changeHead,
  "repository:checks": changeChecks,
};

/** Verbs that must work even when the configured scope is unusable (they report that as a check). */
const CHECK_HANDLERS: Record<string, (req: AdapterRequest, scopeError: Fail | null) => Promise<unknown>> = {
  "integration:check": integrationCheck,
};

async function readStdin(): Promise<string> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of Bun.stdin.stream()) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

/** Writes the response and flushes before exiting; process.exit() alone can truncate a large stdout write. */
async function writeResponse(payload: Record<string, unknown>, exitCode: number): Promise<void> {
  await Bun.write(Bun.stdout, `${JSON.stringify(payload)}\n`);
  process.exit(exitCode);
}

async function protocolError(code: string, message: string): Promise<never> {
  await writeResponse({ ok: false, error: { code, message, outcome: "none" satisfies Outcome } }, 2);
  throw new Error("unreachable");
}

function responseFor(e: unknown): { ok: false; error: AdapterError } {
  if (e instanceof Fail) {
    const error: AdapterError = { code: e.code, message: e.message };
    if (e.outcome) error.outcome = e.outcome;
    if (e.details !== undefined) error.details = e.details;
    return { ok: false, error };
  }
  return { ok: false, error: { code: "adapter_crash", message: e instanceof Error ? e.message : String(e) } };
}

async function main(): Promise<void> {
  const raw = await readStdin();
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    await protocolError("protocol_bad_request", `stdin is not an AdapterRequest JSON object: ${e instanceof Error ? e.message : String(e)}`);
  }
  const record = asRecord(parsed);
  if (!record) await protocolError("protocol_bad_request", "stdin is not an AdapterRequest JSON object");
  if (record.protocol !== PROTOCOL) await protocolError("protocol_mismatch", `adapter protocol is ${PROTOCOL}, got ${JSON.stringify(record.protocol)}`);

  const req: AdapterRequest = {
    protocol: PROTOCOL,
    object: typeof record.object === "string" ? record.object : "",
    verb: typeof record.verb === "string" ? record.verb : "",
    input: asRecord(record.input) ?? {},
    dry_run: record.dry_run === true,
    project: typeof record.project === "string" ? record.project : "",
    config: asRecord(record.config) ?? {},
    factory: asRecord(record.factory) ?? {},
  };

  const key = `${req.object}:${req.verb}`;

  const checkHandler = CHECK_HANDLERS[key];
  if (checkHandler) {
    try {
      const data = await checkHandler(req, null);
      await writeResponse({ ok: true, data }, 0);
    } catch (e) {
      if (!(e instanceof Fail)) process.stderr.write(`github adapter unexpected error: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
      await writeResponse(responseFor(e), 0);
    }
    return;
  }

  const handler = HANDLERS[key];
  if (!handler) {
    await writeResponse(
      {
        ok: false,
        error: {
          code: "unsupported_verb",
          message: `the github integration does not implement ${req.object || "<missing object>"} ${req.verb || "<missing verb>"}; it is read-only and never merges or lands a change`,
          outcome: "none",
          details: { supported: [...Object.keys(HANDLERS), ...Object.keys(CHECK_HANDLERS)] },
        },
      },
      0,
    );
    return;
  }

  try {
    const resolved = resolveGhScope(req);
    if (!resolved.scope) throw resolved.error!;
    const data = await handler({ req, input: asRecord(req.input) ?? {}, dryRun: req.dry_run === true, scope: resolved.scope });
    await writeResponse({ ok: true, data }, 0);
  } catch (e) {
    if (!(e instanceof Fail)) process.stderr.write(`github adapter unexpected error: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
    await writeResponse(responseFor(e), 0);
  }
}

await main();
