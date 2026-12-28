#!/usr/bin/env bun
/**
 * Factory IO — Linear integration (abstraction: task).
 *
 * Entrypoint contract (docs/design/factory-io.md §6.1, factory-implementation-contract.md):
 *   stdin  : one AdapterRequest JSON  { protocol:1, object, verb, input, dry_run, project, config, factory }
 *   stdout : exactly one AdapterResponse JSON  { ok:true, data } | { ok:false, error:{ code, message, outcome? } }
 *   stderr : diagnostics only
 *
 * All Linear access goes through the installed `linctl` binary (`linctl graphql`). Every value travels as a
 * GraphQL variable; no query text is ever built from user input. Every write reads its target and its scope
 * first, and a write whose result cannot be read back is reported as outcome:"unknown" — never re-sent.
 *
 * This adapter does not interpret natural language, schedule work, retry writes, or accept an author from a
 * payload (comment authorship always comes from the provider).
 */

const PROTOCOL = 1;
const BIN = "linctl";
const GQL_TIMEOUT_MS = 60_000;
const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 250;
const MAX_PAGES = 50;
const RELATION_PAGE_SIZE = 100;

const HANDOFF_MARKER = "<!-- factory:handoff v1 -->";
const REQUEST_MARKER = "<!-- factory:request v1 -->";

const FACTORY_HEADING_RE = /^##[ \t]+factory[ \t]*$/m;
const FENCE_RE = /```json[ \t]*\r?\n([\s\S]*?)```/;

const SLOTS = ["queued", "running", "handoff", "done"] as const;
type Slot = (typeof SLOTS)[number];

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
const isUuid = (v: string): boolean => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const nowIso = (): string => new Date().toISOString();
const hash12 = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex").slice(0, 12);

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

function rejectInjectedAuthor(input: Record<string, unknown>, where: string): void {
  const nested = asRecord(input.request) ?? asRecord(input.handoff);
  if (input.author !== undefined || (nested && nested.author !== undefined)) {
    throw new Fail(
      "invalid_input",
      `${where} does not accept an author: the author of a factory record is always the Linear comment author returned by the API, never payload data.`,
    );
  }
}

// ---------------------------------------------------------------- process / GraphQL

type Proc = { code: number; stdout: string; stderr: string; timedOut: boolean; spawnError?: string };

/** The subset of Bun.spawn's handle this adapter uses (no bundler types are installed for this repo). */
type Spawned = {
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  kill: (signal?: number | string) => void;
};

async function run(bin: string, args: string[], timeoutMs = GQL_TIMEOUT_MS): Promise<Proc> {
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

function gqlErrorMessage(payload: unknown): string {
  if (!payload || typeof payload !== "object" || !("errors" in payload)) return "";
  const errors = payload.errors;
  if (!Array.isArray(errors) || errors.length === 0) return "";
  return errors
    .map((e) => (e && typeof e === "object" && "message" in e && typeof e.message === "string" ? e.message : JSON.stringify(e)))
    .join("; ");
}

/** One GraphQL call. `mode:"write"` only changes how an unreadable result is reported. */
async function gql(query: string, variables: Record<string, unknown>, mode: "read" | "write" = "read"): Promise<unknown> {
  const w = mode === "write";
  const proc = await run(BIN, ["graphql", "--query", query, "--variables", JSON.stringify(variables)]);
  if (proc.spawnError) throw new Fail("provider_unavailable", `${BIN} could not be started: ${proc.spawnError}`, { outcome: w ? "none" : undefined });
  if (proc.timedOut) throw new Fail("provider_timeout", `${BIN} graphql timed out after ${GQL_TIMEOUT_MS}ms`, { outcome: w ? "unknown" : undefined });

  let payload: unknown = null;
  try {
    payload = JSON.parse(proc.stdout);
  } catch {
    payload = null;
  }
  if (payload && typeof payload === "object") {
    const message = gqlErrorMessage(payload);
    // A GraphQL error response means Linear answered and did not apply the change.
    if (message) throw new Fail("provider_error", `Linear GraphQL error: ${message}`, { outcome: w ? "none" : undefined });
    const data = "data" in payload ? payload.data : null;
    if (data === null || data === undefined) {
      throw new Fail("provider_error", `Linear returned no data (exit ${proc.code}): ${proc.stdout.trim().slice(0, 300)}`, { outcome: w ? "unknown" : undefined });
    }
    return data;
  }
  const diag = `${proc.stdout}\n${proc.stderr}`.trim();
  // linctl reports missing credentials as a plain-text failure; name it instead of reporting an opaque parse error.
  if (/not authenticated|missing api key|invalid api key|unauthorized/i.test(diag)) {
    throw new Fail("provider_unavailable", `${BIN} is not authenticated for Linear: ${diag.slice(0, 200)}`, { outcome: w ? "none" : undefined });
  }
  const rejected = /status 4\d\d|GRAPHQL_VALIDATION_FAILED|Argument .* of required type/i.test(diag);
  throw new Fail("provider_unparseable", `${BIN} graphql did not return JSON (exit ${proc.code}): ${diag.slice(0, 400) || "<empty>"}`, {
    outcome: w ? (rejected ? "none" : "unknown") : undefined,
  });
}

/** A Linear lookup by id answers "Entity not found" instead of null; name that as not_found. */
async function gqlEntity(query: string, variables: Record<string, unknown>, notFoundMessage: string): Promise<unknown> {
  try {
    return await gql(query, variables);
  } catch (e) {
    if (e instanceof Fail && e.code === "provider_error" && /entity not found/i.test(e.message)) throw new Fail("not_found", notFoundMessage);
    throw e;
  }
}

// ---------------------------------------------------------------- description codec (## factory block)

type BlockParse = { found: boolean; progress: Record<string, unknown> | null; error?: string; human: string; tail: string };

function parseFactoryBlock(description: string): BlockParse {
  const text = description ?? "";
  const heading = FACTORY_HEADING_RE.exec(text);
  if (!heading || heading.index === undefined) return { found: false, progress: null, human: text, tail: "" };
  const human = text.slice(0, heading.index);
  const after = text.slice(heading.index + heading[0].length);
  const fence = FENCE_RE.exec(after);
  if (!fence) return { found: true, progress: null, error: "factory_block_without_json_fence", human, tail: "" };
  const tail = after.slice(fence.index + fence[0].length);
  try {
    const record = asRecord(JSON.parse(fence[1]));
    if (!record) return { found: true, progress: null, error: "factory_block_json_not_an_object", human, tail };
    return { found: true, progress: record, human, tail };
  } catch (e) {
    return { found: true, progress: null, error: `factory_block_invalid_json: ${e instanceof Error ? e.message : String(e)}`, human, tail };
  }
}

function renderFactoryBlock(human: string, progress: Record<string, unknown>, tail: string): string {
  const head = human.replace(/\s+$/, "");
  const body = `## factory\n\n\`\`\`json\n${JSON.stringify(progress, null, 2)}\n\`\`\`\n`;
  const rest = tail.replace(/^\s+|\s+$/g, "");
  return `${head ? `${head}\n\n` : ""}${body}${rest ? `\n${rest}\n` : ""}`;
}

function progressOf(block: BlockParse): { progress: Record<string, unknown> | null; error?: string } {
  if (block.error) return { progress: null, error: block.error };
  return { progress: block.progress ?? null };
}

const RETIRED_PROGRESS_KEYS = ["phase", "stage", "service", "service_logic_sha", "service_scans", "verdicts"] as const;

function assertProgressShape(progress: Record<string, unknown>): void {
  for (const key of RETIRED_PROGRESS_KEYS) {
    if (progress[key] !== undefined) {
      throw new Fail("progress_field_retired", `progress.${key} is retired; the progress block carries runs[] and provider-native facts only`);
    }
  }
}

// ---------------------------------------------------------------- GraphQL documents

const ISSUE_CORE = `
fragment IssueCore on Issue {
  id
  identifier
  title
  url
  description
  state { id name type }
  team { id key name }
  project { id name }
  projectMilestone { id name }
  labels { nodes { id name } }
  assignee { id name }
}
`;

const RELATIONS_SELECTION = `
      relations(first: ${RELATION_PAGE_SIZE}) {
        nodes { id type relatedIssue { ...IssueCore } }
        pageInfo { hasNextPage endCursor }
      }
      inverseRelations(first: ${RELATION_PAGE_SIZE}) {
        nodes { id type issue { ...IssueCore } }
        pageInfo { hasNextPage endCursor }
      }
`;

const Q_VIEWER = `query Viewer { viewer { id name email } }`;

/**
 * `team` is the only required scope; `project` is an optional narrowing. The
 * project field is omitted from the document when no project is configured,
 * because `project(id:)` takes a non-null id.
 */
function scopeQuery(withProject: boolean): string {
  return `
query Scope($team: String!${withProject ? ", $project: String!" : ""}) {
  team(id: $team) { id key name states { nodes { id name type position } } }${withProject ? `
  project(id: $project) { id name url teams { nodes { id key name } } }` : ""}
}
`;
}

const Q_ISSUE_FULL = `
${ISSUE_CORE}
query IssueFull($id: String!) {
  issue(id: $id) {
    ...IssueCore
${RELATIONS_SELECTION}
  }
}
`;

const Q_ISSUES_PAGE = `
${ISSUE_CORE}
query IssuesPage($filter: IssueFilter!, $first: Int!, $after: String) {
  issues(filter: $filter, first: $first, after: $after) {
    nodes {
      ...IssueCore
${RELATIONS_SELECTION}
    }
    pageInfo { hasNextPage endCursor }
  }
}
`;

const Q_ISSUES_PAGE_LIGHT = `
${ISSUE_CORE}
query IssuesLight($filter: IssueFilter!, $first: Int!, $after: String) {
  issues(filter: $filter, first: $first, after: $after) {
    nodes { ...IssueCore }
    pageInfo { hasNextPage endCursor }
  }
}
`;

// `issueSearch(query:)` is rejected by the Linear API as deprecated, and `searchIssues` returns
// IssueSearchResult objects (not Issue), so the search needs its own selection of the same fields.
const ISSUE_SEARCH_CORE = `
fragment IssueSearchCore on IssueSearchResult {
  id
  identifier
  title
  url
  description
  state { id name type }
  team { id key name }
  project { id name }
  projectMilestone { id name }
}
`;

const Q_SEARCH_PAGE = `
${ISSUE_SEARCH_CORE}
query SearchPage($term: String!, $teamId: String!, $filter: IssueFilter!, $first: Int!, $after: String) {
  searchIssues(term: $term, teamId: $teamId, filter: $filter, first: $first, after: $after) {
    nodes { ...IssueSearchCore }
    pageInfo { hasNextPage endCursor }
  }
}
`;

const Q_RELATIONS_PAGE = `
${ISSUE_CORE}
query RelationsPage($id: String!, $after: String!) {
  issue(id: $id) {
    relations(first: ${RELATION_PAGE_SIZE}, after: $after) {
      nodes { id type relatedIssue { ...IssueCore } }
      pageInfo { hasNextPage endCursor }
    }
  }
}
`;

const Q_INVERSE_RELATIONS_PAGE = `
${ISSUE_CORE}
query InverseRelationsPage($id: String!, $after: String!) {
  issue(id: $id) {
    inverseRelations(first: ${RELATION_PAGE_SIZE}, after: $after) {
      nodes { id type issue { ...IssueCore } }
      pageInfo { hasNextPage endCursor }
    }
  }
}
`;

const Q_COMMENTS_PAGE = `
query CommentsPage($id: String!, $first: Int!, $after: String) {
  issue(id: $id) {
    id
    identifier
    url
    comments(first: $first, after: $after) {
      nodes { id body url createdAt updatedAt user { id name email } }
      pageInfo { hasNextPage endCursor }
    }
  }
}
`;

const Q_MILESTONES_PAGE = `
query MilestonesPage($filter: ProjectMilestoneFilter!, $first: Int!, $after: String) {
  projectMilestones(filter: $filter, first: $first, after: $after) {
    nodes { id name status targetDate progress sortOrder description createdAt archivedAt }
    pageInfo { hasNextPage endCursor }
  }
}
`;

const Q_MILESTONE = `query Milestone($id: String!) { projectMilestone(id: $id) { id name status project { id name } } }`;

const M_ISSUE_CREATE = `
${ISSUE_CORE}
mutation IssueCreate($input: IssueCreateInput!) {
  issueCreate(input: $input) { success issue { ...IssueCore } }
}
`;

const M_ISSUE_UPDATE = `
${ISSUE_CORE}
mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) {
  issueUpdate(id: $id, input: $input) { success issue { ...IssueCore } }
}
`;

const M_COMMENT_CREATE = `mutation CommentCreate($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id url body createdAt updatedAt } } }`;

const M_COMMENT_UPDATE = `mutation CommentUpdate($id: String!, $input: CommentUpdateInput!) { commentUpdate(id: $id, input: $input) { success comment { id url body createdAt updatedAt } } }`;

// ---------------------------------------------------------------- configuration / scope

type TeamState = { id: string; name: string; type: string; position: number };
type TeamInfo = { id: string; key: string; name: string; states: TeamState[] };
type ProjectInfo = { id: string; name: string; url: string; teamIds: string[] };
type Scope = { team: string; project: string | null; source: string };
type StateRef = { name: string; id: string; type: string };

type Ctx = {
  req: AdapterRequest;
  input: Record<string, unknown>;
  dryRun: boolean;
  scope: Scope;
  stateNames: Record<Slot, string> | null;
  stateNamesSource: string;
  teamInfo?: TeamInfo;
  projectInfo?: ProjectInfo;
  viewer?: { id: string; name: string; email: string } | null;
};

type ConfigLayers = { config: Record<string, unknown>; integration: Record<string, unknown>; task: Record<string, unknown> };

function configLayers(req: AdapterRequest): ConfigLayers {
  return {
    config: asRecord(req.config) ?? {},
    integration: asRecord(asRecord(req.factory.integrations)?.linear) ?? {},
    task: asRecord(req.factory.task) ?? {},
  };
}

function pickScopeValue(layers: ConfigLayers, key: "team" | "project"): { value: string | null; source: string } {
  const fromConfig = asStr(layers.config[key]);
  if (fromConfig) return { value: fromConfig, source: "config" };
  const fromIntegration = asStr(layers.integration[key]);
  if (fromIntegration) return { value: fromIntegration, source: "factory.integrations.linear" };
  const scope = asRecord(layers.task.scope);
  const fromTask = scope ? asStr(scope[key]) : null;
  if (fromTask) return { value: fromTask, source: "factory.task.scope" };
  return { value: null, source: "unset" };
}

function pickStateNames(layers: ConfigLayers): { names: Record<Slot, string> | null; source: string; missing: Slot[] } {
  const candidates = [
    { source: "config", value: layers.config.states },
    { source: "factory.integrations.linear", value: layers.integration.states },
    { source: "factory.task.states", value: layers.task.states },
  ];
  for (const candidate of candidates) {
    const record = asRecord(candidate.value);
    if (!record) continue;
    const names: Partial<Record<Slot, string>> = {};
    const missing: Slot[] = [];
    for (const slot of SLOTS) {
      const name = asStr(record[slot]);
      if (name) names[slot] = name;
      else missing.push(slot);
    }
    return { names: missing.length ? null : (names as Record<Slot, string>), source: candidate.source, missing };
  }
  return { names: null, source: "unset", missing: [...SLOTS] };
}

/**
 * Config-only scope resolution; returns the failure instead of throwing so `integration:check` can report it.
 * Only the team is required: every other narrowing (project, states, filters) is optional.
 */
function resolveScope(req: AdapterRequest): { scope: Scope | null; error: Fail | null } {
  const layers = configLayers(req);
  const team = pickScopeValue(layers, "team");
  const project = pickScopeValue(layers, "project");
  if (!team.value) {
    return {
      scope: null,
      error: new Fail(
        "config_missing",
        "task scope has no team. Fill integrations.linear.team (or task.scope.team) in .factory/factory.yaml with a real Linear team id; project and every other narrowing are optional.",
      ),
    };
  }
  const scopeSource = !project.value ? team.source : team.source === project.source ? team.source : `${team.source}/${project.source}`;
  return { scope: { team: team.value, project: project.value, source: scopeSource }, error: null };
}

function loadCtx(req: AdapterRequest): Ctx {
  const layers = configLayers(req);
  const resolved = resolveScope(req);
  if (!resolved.scope) throw resolved.error!;
  const scope = resolved.scope;
  const input = asRecord(req.input) ?? {};

  // An explicit input scope is accepted only when it agrees with the configured one: silently ignoring it would
  // hide a typo, and honouring it would leave the configured scope.
  for (const key of ["team", "project"] as const) {
    const requested = asStr(input[key]);
    if (!requested) continue;
    const actual = key === "team" ? scope.team : scope.project;
    if (actual === null) {
      throw new Fail("scope_violation", `input.${key}=${requested} is outside the configured scope: no ${key} is configured (only team ${scope.team} is pinned).`);
    }
    if (requested !== actual) {
      throw new Fail("scope_violation", `input.${key}=${requested} is outside the configured scope (${key}=${actual}).`);
    }
  }

  const stateNames = pickStateNames(layers);
  return {
    req,
    input,
    dryRun: req.dry_run === true,
    scope,
    stateNames: stateNames.names,
    stateNamesSource: stateNames.names ? stateNames.source : `unset (missing ${stateNames.missing.join(",")})`,
  };
}

async function ensureScope(ctx: Ctx): Promise<void> {
  if (ctx.teamInfo) return;
  const withProject = ctx.scope.project !== null;
  const data = asRecord(
    await gql(scopeQuery(withProject), withProject ? { team: ctx.scope.team, project: ctx.scope.project } : { team: ctx.scope.team }),
  );
  const team = asRecord(data?.team);
  if (!team) throw new Fail("scope_team_not_found", `Linear team ${ctx.scope.team} was not found or is not visible to this token.`);

  const states = asArr(asRecord(team.states)?.nodes)
    .map((n) => asRecord(n))
    .filter((n): n is Record<string, unknown> => !!n)
    .map((n) => ({
      id: String(n.id),
      name: String(n.name),
      type: String(n.type),
      position: typeof n.position === "number" ? n.position : Number(n.position ?? 0),
    }));

  ctx.teamInfo = { id: String(team.id), key: String(team.key), name: String(team.name), states };
  if (!withProject) return;

  const project = asRecord(data?.project);
  if (!project) throw new Fail("scope_project_not_found", `Linear project ${ctx.scope.project} was not found or is not visible to this token.`);
  const teamIds = asArr(asRecord(project.teams)?.nodes)
    .map((n) => asRecord(n))
    .filter((n): n is Record<string, unknown> => !!n)
    .map((n) => String(n.id));

  ctx.projectInfo = { id: String(project.id), name: String(project.name), url: String(project.url ?? ""), teamIds };
  if (!teamIds.includes(ctx.teamInfo.id)) {
    throw new Fail(
      "scope_violation",
      `project ${ctx.projectInfo.name} (${ctx.projectInfo.id}) is not attached to team ${ctx.teamInfo.name} (${ctx.teamInfo.id}); the configured task scope binds team and project together.`,
      { details: { project_team_ids: teamIds, configured_team: ctx.teamInfo.id } },
    );
  }
}

/** Project-only reads (milestones, project-scoped control targets) name the missing config instead of guessing one. */
function requireProjectScope(ctx: Ctx, where: string): string {
  if (!ctx.scope.project) {
    throw new Fail(
      "config_missing",
      `${where} needs a project scope, but the configured task scope pins only team ${ctx.scope.team}. Add integrations.linear.project (or task.scope.project) to .factory/factory.yaml.`,
    );
  }
  return ctx.scope.project;
}

function stateMapping(ctx: Ctx): { mapping: Record<Slot, StateRef | null>; unresolved: Slot[] } {
  if (!ctx.teamInfo) throw new Fail("internal_state", "state mapping requested before the team scope was loaded");
  if (!ctx.stateNames) {
    throw new Fail(
      "state_mapping_unresolved",
      `task.states is not configured (${ctx.stateNamesSource}); the four semantic slots ${SLOTS.join(", ")} must map to real workflow state names.`,
    );
  }
  const byName = new Map(ctx.teamInfo.states.map((s) => [s.name.toLowerCase(), s]));
  const mapping: Record<Slot, StateRef | null> = { queued: null, running: null, handoff: null, done: null };
  const unresolved: Slot[] = [];
  for (const slot of SLOTS) {
    const found = byName.get(ctx.stateNames[slot].toLowerCase());
    if (found) mapping[slot] = { name: found.name, id: found.id, type: found.type };
    else unresolved.push(slot);
  }
  return { mapping, unresolved };
}

function requireState(ctx: Ctx, slot: Slot): StateRef {
  const { mapping, unresolved } = stateMapping(ctx);
  if (unresolved.length) {
    throw new Fail(
      "state_mapping_unresolved",
      `task.states has no workflow state for slot "${slot}"; unresolved slots: ${unresolved.join(", ")}. Team ${ctx.teamInfo?.key} states: ${ctx.teamInfo?.states.map((s) => s.name).join(", ")}`,
      { details: { unresolved, configured: ctx.stateNames, available: ctx.teamInfo?.states ?? [] } },
    );
  }
  return mapping[slot]!;
}

/** Every semantic slot this provider state id satisfies. Two slots may legitimately share one state name. */
function semanticCandidates(ctx: Ctx, stateId: string): Slot[] {
  if (!ctx.teamInfo || !ctx.stateNames) return [];
  const { mapping } = stateMapping(ctx);
  return SLOTS.filter((slot) => mapping[slot]?.id === stateId);
}

/** The configured slots that share a provider state name, so a collision stays visible instead of hidden. */
function slotCollisions(ctx: Ctx): Record<string, Slot[]> {
  if (!ctx.teamInfo) return {};
  const { mapping } = stateMapping(ctx);
  const byName: Record<string, Slot[]> = {};
  for (const slot of SLOTS) {
    const name = mapping[slot]?.name;
    if (!name) continue;
    byName[name] = [...(byName[name] ?? []), slot];
  }
  const collisions: Record<string, Slot[]> = {};
  for (const [name, slots] of Object.entries(byName)) {
    if (slots.length > 1) collisions[name] = slots;
  }
  return collisions;
}

async function viewerOf(ctx: Ctx): Promise<{ id: string; name: string; email: string } | null> {
  if (ctx.viewer !== undefined) return ctx.viewer;
  try {
    const data = asRecord(await gql(Q_VIEWER, {}));
    const v = asRecord(data?.viewer);
    ctx.viewer = v ? { id: String(v.id), name: String(v.name ?? ""), email: String(v.email ?? "") } : null;
  } catch {
    // Identity is only used to label read-back records; a failure must not invent one.
    ctx.viewer = null;
  }
  return ctx.viewer;
}

function memberForLinearId(factory: Record<string, unknown>, userId: string): string | null {
  for (const raw of asArr(factory.members)) {
    const member = asRecord(raw);
    if (!member) continue;
    const identities = asRecord(member.identities);
    if (identities && asStr(identities.linear) === userId) return asStr(member.id);
  }
  return null;
}

// ---------------------------------------------------------------- issue reads

type RelationRef = { id: string; type: string; node: Record<string, unknown> };
type IssueNode = Record<string, unknown> & { relations?: RelationRef[]; inverseRelations?: RelationRef[] };

function relationNodes(raw: unknown, side: "relatedIssue" | "issue"): RelationRef[] {
  return asArr(raw)
    .map((n) => asRecord(n))
    .filter((n): n is Record<string, unknown> => !!n)
    .map((n) => ({ id: String(n.id), type: String(n.type), node: asRecord(n[side]) ?? {} }))
    .filter((r) => !!r.node.id);
}

async function hydrateRelations(
  ctx: Ctx,
  issue: Record<string, unknown>,
  conn: Record<string, unknown> | null,
  side: "relatedIssue" | "issue",
  field: "relations" | "inverseRelations",
): Promise<void> {
  const pageInfo = asRecord(conn?.pageInfo);
  if (!conn || pageInfo?.hasNextPage !== true) return;
  const collected = relationNodes(conn.nodes, side);
  let after = asStr(pageInfo.endCursor);
  let pages = 1;
  while (after) {
    if (pages >= MAX_PAGES) {
      throw new Fail("pagination_exhausted", `relations of ${String(issue.identifier)} exceeded ${MAX_PAGES} pages of ${RELATION_PAGE_SIZE}; refusing to truncate silently.`);
    }
    const data = asRecord(await gql(field === "relations" ? Q_RELATIONS_PAGE : Q_INVERSE_RELATIONS_PAGE, { id: String(issue.id), after }));
    const next = asRecord(asRecord(data?.issue)?.[field]);
    collected.push(...relationNodes(next?.nodes, side));
    const info = asRecord(next?.pageInfo);
    after = info?.hasNextPage === true ? asStr(info.endCursor) : null;
    pages += 1;
  }
  issue[field] = collected;
}

function toIssueNode(raw: Record<string, unknown>): IssueNode {
  const node: IssueNode = { ...raw };
  const relations = asRecord(raw.relations);
  const inverse = asRecord(raw.inverseRelations);
  if (relations) node.relations = relationNodes(relations.nodes, "relatedIssue");
  if (inverse) node.inverseRelations = relationNodes(inverse.nodes, "issue");
  return node;
}

async function fetchIssue(ctx: Ctx, keyOrId: string): Promise<IssueNode> {
  const data = asRecord(await gqlEntity(Q_ISSUE_FULL, { id: keyOrId }, `Linear issue ${keyOrId} was not found (or is not visible to this token).`));
  const raw = asRecord(data?.issue);
  if (!raw) throw new Fail("not_found", `Linear issue ${keyOrId} was not found (or is not visible to this token).`);
  const node = toIssueNode(raw);
  await hydrateRelations(ctx, node, asRecord(raw.relations), "relatedIssue", "relations");
  await hydrateRelations(ctx, node, asRecord(raw.inverseRelations), "issue", "inverseRelations");
  return node;
}

/** Reads every page of an `issues` connection; never returns a silently truncated list. */
async function collectIssues(
  ctx: Ctx,
  filter: Record<string, unknown>,
  opts: { withRelations?: boolean; pageSize?: number } = {},
): Promise<Record<string, unknown>[]> {
  const query = opts.withRelations === false ? Q_ISSUES_PAGE_LIGHT : Q_ISSUES_PAGE;
  const pageSize = reqInt(opts.pageSize ?? DEFAULT_PAGE_SIZE, "page_size", DEFAULT_PAGE_SIZE, 1, MAX_PAGE_SIZE);
  const nodes: Record<string, unknown>[] = [];
  let after: string | null = null;
  let pages = 0;
  for (;;) {
    if (pages >= MAX_PAGES) {
      throw new Fail("pagination_exhausted", `issue query exceeded ${MAX_PAGES} pages of ${pageSize}; refusing to truncate silently. Narrow the scope with a milestone and retry.`);
    }
    const data = asRecord(await gql(query, { filter, first: pageSize, after }));
    const conn = asRecord(data?.issues);
    for (const raw of asArr(conn?.nodes)) {
      const node = asRecord(raw);
      if (node) nodes.push(node);
    }
    pages += 1;
    const info = asRecord(conn?.pageInfo);
    after = info?.hasNextPage === true ? asStr(info.endCursor) : null;
    if (!after) break;
  }
  return nodes;
}

/** Fills in relations for issue nodes whose inline relation selection had more pages. */
async function ensureRelations(ctx: Ctx, nodes: Record<string, unknown>[]): Promise<void> {
  for (const raw of nodes) {
    const issue = toIssueNode(raw);
    await hydrateRelations(ctx, issue, asRecord(raw.relations), "relatedIssue", "relations");
    await hydrateRelations(ctx, issue, asRecord(raw.inverseRelations), "issue", "inverseRelations");
    raw.relations = issue.relations;
    raw.inverseRelations = issue.inverseRelations;
  }
}

async function collectComments(ctx: Ctx, issueId: string): Promise<{ issue: Record<string, unknown>; comments: Record<string, unknown>[] }> {
  const comments: Record<string, unknown>[] = [];
  let after: string | null = null;
  let issue: Record<string, unknown> = {};
  let pages = 0;
  for (;;) {
    if (pages >= MAX_PAGES) throw new Fail("pagination_exhausted", `comment query exceeded ${MAX_PAGES} pages; refusing to truncate silently.`);
    const data = asRecord(await gql(Q_COMMENTS_PAGE, { id: issueId, first: MAX_PAGE_SIZE, after }));
    const node = asRecord(data?.issue);
    if (!node) throw new Fail("not_found", `Linear issue ${issueId} was not found (or is not visible to this token).`);
    issue = node;
    const conn = asRecord(node.comments);
    comments.push(...asArr(conn?.nodes).map((c) => asRecord(c)).filter((c): c is Record<string, unknown> => !!c));
    pages += 1;
    const info = asRecord(conn?.pageInfo);
    after = info?.hasNextPage === true ? asStr(info.endCursor) : null;
    if (!after) break;
  }
  return { issue, comments };
}

async function collectMilestones(ctx: Ctx, filter: Record<string, unknown>, pageSize: number = MAX_PAGE_SIZE): Promise<Record<string, unknown>[]> {
  const nodes: Record<string, unknown>[] = [];
  let after: string | null = null;
  let pages = 0;
  for (;;) {
    if (pages >= MAX_PAGES) throw new Fail("pagination_exhausted", `milestone query exceeded ${MAX_PAGES} pages of ${pageSize}; refusing to truncate silently.`);
    const data = asRecord(await gql(Q_MILESTONES_PAGE, { filter, first: pageSize, after }));
    const conn = asRecord(data?.projectMilestones);
    nodes.push(...asArr(conn?.nodes).map((n) => asRecord(n)).filter((n): n is Record<string, unknown> => !!n));
    pages += 1;
    const info = asRecord(conn?.pageInfo);
    after = info?.hasNextPage === true ? asStr(info.endCursor) : null;
    if (!after) break;
  }
  return nodes;
}

// ---------------------------------------------------------------- canonical task shape

/** An issue is in scope when its team matches; a configured project additionally demands an exact project match. */
function inScopeIds(ctx: Ctx, teamId: string | null, projectId: string | null): boolean {
  if (teamId !== ctx.scope.team) return false;
  return ctx.scope.project === null || projectId === ctx.scope.project;
}

function depRef(ctx: Ctx, raw: Record<string, unknown>): Record<string, unknown> {
  const team = asRecord(raw.team);
  const project = asRecord(raw.project);
  const state = asRecord(raw.state);
  const { progress, error } = progressOf(parseFactoryBlock(typeof raw.description === "string" ? raw.description : ""));
  const inScope = inScopeIds(ctx, team ? String(team.id) : null, project ? String(project.id) : null);
  const phase = progress && typeof progress.phase === "string" ? progress.phase : null;
  const ref: Record<string, unknown> = {
    id: String(raw.id ?? ""),
    key: String(raw.identifier ?? ""),
    title: String(raw.title ?? ""),
    url: String(raw.url ?? ""),
    state: state
      ? {
          id: String(state.id),
          name: String(state.name),
          type: String(state.type),
          semantic: semanticCandidates(ctx, String(state.id))[0] ?? null,
          semantic_candidates: semanticCandidates(ctx, String(state.id)),
        }
      : null,
    in_scope: inScope,
    progress_phase: phase,
    delivered: inScope && !error ? phase === "delivered" : null,
  };
  if (error) ref.progress_error = error;
  return ref;
}

function toCanonicalTask(ctx: Ctx, node: Record<string, unknown>): Record<string, unknown> {
  const state = asRecord(node.state);
  const team = asRecord(node.team);
  const project = asRecord(node.project);
  const milestone = asRecord(node.projectMilestone);
  const block = parseFactoryBlock(typeof node.description === "string" ? node.description : "");
  const { progress, error } = progressOf(block);

  const relations = node.relations ?? null;
  const inverse = node.inverseRelations ?? null;
  const dependencies =
    relations === null && inverse === null
      ? null
      : {
          blocked_by: (inverse ?? []).filter((r) => r.type === "blocks").map((r) => depRef(ctx, r.node)),
          blocks: (relations ?? []).filter((r) => r.type === "blocks").map((r) => depRef(ctx, r.node)),
          duplicate_of: (relations ?? []).filter((r) => r.type === "duplicate").map((r) => depRef(ctx, r.node)),
          duplicates: (inverse ?? []).filter((r) => r.type === "duplicate").map((r) => depRef(ctx, r.node)),
          related: (relations ?? []).filter((r) => r.type === "related").map((r) => depRef(ctx, r.node)),
        };

  const task: Record<string, unknown> = {
    id: String(node.id ?? ""),
    key: String(node.identifier ?? ""),
    title: String(node.title ?? ""),
    url: String(node.url ?? ""),
    description: typeof node.description === "string" ? node.description : "",
    state: state
      ? {
          id: String(state.id),
          name: String(state.name),
          type: String(state.type),
          semantic: semanticCandidates(ctx, String(state.id))[0] ?? null,
          semantic_candidates: semanticCandidates(ctx, String(state.id)),
        }
      : null,
    team: team ? { id: String(team.id), key: String(team.key), name: String(team.name) } : null,
    project: project ? { id: String(project.id), name: String(project.name) } : null,
    milestone: milestone ? { id: String(milestone.id), name: String(milestone.name) } : null,
    dependencies,
    progress,
    labels: (() => {
      const wrap = node.labels;
      const nodes = wrap && typeof wrap === 'object' && wrap !== null && Array.isArray((wrap as Record<string, unknown>).nodes)
        ? (wrap as Record<string, unknown>).nodes as Record<string, unknown>[]
        : Array.isArray(wrap) ? wrap as Record<string, unknown>[] : [];
      return nodes.map((l) => ({ id: String(l.id ?? ''), name: String(l.name ?? '') }));
    })(),
    assignee: node.assignee && typeof node.assignee === 'object' && node.assignee !== null
      ? { id: String((node.assignee as Record<string, unknown>).id ?? ''), name: String((node.assignee as Record<string, unknown>).name ?? '') }
      : null,
    factory_block: { found: block.found, human_body_length: block.human.length, tail_present: block.tail.trim().length > 0 },
  };
  if (error) task.progress_error = error;
  if (dependencies === null) task.dependencies_note = "relations were not fetched for this response; call task get for the dependency graph";
  return task;
}

function assertInScope(ctx: Ctx, node: Record<string, unknown>): void {
  const team = asRecord(node.team);
  const project = asRecord(node.project);
  const teamId = team ? String(team.id) : null;
  const projectId = project ? String(project.id) : null;
  if (inScopeIds(ctx, teamId, projectId)) return;
  const scopeText = ctx.scope.project === null ? `team=${ctx.scope.team}` : `team=${ctx.scope.team}, project=${ctx.scope.project}`;
  throw new Fail(
    "scope_violation",
    `issue ${String(node.identifier ?? node.id)} is outside the configured task scope: team=${teamId ?? "<none>"}, project=${projectId ?? "<none>"} (scope ${scopeText}).`,
    { details: { issue_team: teamId, issue_project: projectId, scope: ctx.scope } },
  );
}

/**
 * The configured scope is not a caller's to change: external conditions are
 * nested under `and` instead of being spread over the top level, so any filter
 * can only narrow what the scope already allows. The project condition is
 * present only when a project is configured.
 */
function scopeFilter(ctx: Ctx, extra: Record<string, unknown> = {}, external: Record<string, unknown> | null = null): Record<string, unknown> {
  const filter: Record<string, unknown> = {
    team: { id: { eq: ctx.scope.team } },
    ...(ctx.scope.project ? { project: { id: { eq: ctx.scope.project } } } : {}),
    ...extra,
  };
  if (external) filter.and = [external];
  return filter;
}

/**
 * The provider's own IssueFilter, forwarded as-is: no field whitelist and no name
 * resolution, because the filter vocabulary is Linear's to define. Only the
 * composition keys are shape-checked, so a malformed filter fails visibly here
 * instead of reaching Linear as an opaque provider error.
 */
function nativeFilter(input: Record<string, unknown>, where: string): Record<string, unknown> | null {
  const raw = input.filter;
  if (raw === undefined || raw === null) return null;
  const filter = asRecord(raw);
  if (!filter) {
    throw new Fail("invalid_input", `${where}: input.filter must be a Linear IssueFilter object, e.g. {"labels":{"name":{"eq":"M1"}}}`);
  }
  if (Object.keys(filter).length === 0) {
    throw new Fail("invalid_input", `${where}: input.filter is empty; give at least one condition or omit it`);
  }
  for (const key of ["and", "or"] as const) {
    const value = filter[key];
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.length === 0 || value.some((item) => !asRecord(item))) {
      throw new Fail("invalid_input", `${where}: input.filter.${key} must be a non-empty array of filter objects`);
    }
  }
  return filter;
}

/** Milestones are addressed by server id only; names are never guessed into ids. */
async function resolveMilestone(ctx: Ctx, value: unknown): Promise<{ id: string; name: string } | null> {
  if (value === undefined || value === null) return null;
  const id = asStr(value);
  if (!id) throw new Fail("invalid_input", "input.milestone must be a Linear project milestone id (uuid) or null");
  if (!isUuid(id)) {
    throw new Fail(
      "milestone_not_id",
      `input.milestone must be a project milestone id (uuid), got ${JSON.stringify(id)}. Names are not resolved here — call task list with {"kind":"milestones"} to discover ids.`,
    );
  }
  const projectId = requireProjectScope(ctx, "input.milestone");
  await ensureScope(ctx);
  const milestone = asRecord(
    asRecord(await gqlEntity(Q_MILESTONE, { id }, `Linear project milestone ${id} was not found (or is not visible to this token).`))?.projectMilestone,
  );
  if (!milestone) throw new Fail("not_found", `Linear project milestone ${id} was not found (or is not visible to this token).`);
  const project = asRecord(milestone.project);
  if (!project || String(project.id) !== projectId) {
    throw new Fail(
      "scope_violation",
      `milestone ${String(milestone.name)} belongs to project ${project ? String(project.id) : "<none>"}, not the configured project ${projectId}.`,
      { details: { milestone_project: project ? String(project.id) : null, scope_project: projectId } },
    );
  }
  return { id: String(milestone.id), name: String(milestone.name) };
}

async function resolveIssueInput(ctx: Ctx, input: Record<string, unknown>): Promise<{ node: IssueNode; task: Record<string, unknown> }> {
  const provided = [asStr(input.key), asStr(input.id), asStr(input.task)].filter((v): v is string => !!v);
  if (provided.length === 0) throw new Fail("input_missing", 'provide the issue as input.key (e.g. "TACO-54") or input.id (uuid)');
  if (new Set(provided).size > 1) throw new Fail("invalid_input", `ambiguous input: key/id/task disagree (${provided.join(", ")}); provide exactly one`);
  const node = await fetchIssue(ctx, provided[0]);
  assertInScope(ctx, node);
  return { node, task: toCanonicalTask(ctx, node) };
}

// ---------------------------------------------------------------- comment payloads

type ControlRequestParse = {
  kind: "control_request";
  request_id: string | null;
  request_kind: string | null;
  actions: unknown[];
  target: Record<string, unknown> | null;
  text: string | null;
  payload_author_ignored: boolean;
  error?: string;
};
type HandoffParse = { kind: "handoff"; handoff: Record<string, unknown> | null; payload_author_ignored: boolean; error?: string };
type UnclassifiedParse = { kind: "unclassified" };
type CommentParse = ControlRequestParse | HandoffParse | UnclassifiedParse;

type CommentAuthor = { id: string | null; name: string | null; email: string | null; is_viewer: boolean; member_id: string | null };

type ParsedComment = {
  comment_id: string;
  url: string;
  created_at: string;
  updated_at: string;
  author: CommentAuthor;
  author_source: string;
  body: string;
  parsed: CommentParse;
};

function extractMarkerJson(body: string, marker: string): { json: Record<string, unknown> | null; error?: string } | null {
  const at = body.indexOf(marker);
  if (at < 0) return null;
  const fence = FENCE_RE.exec(body.slice(at + marker.length));
  if (!fence) return { json: null, error: "marker_present_json_fence_missing" };
  try {
    const record = asRecord(JSON.parse(fence[1]));
    if (!record) return { json: null, error: "marker_json_not_an_object" };
    return { json: record };
  } catch (e) {
    return { json: null, error: `marker_json_invalid: ${e instanceof Error ? e.message : String(e)}` };
  }
}

function parseComment(ctx: Ctx, raw: Record<string, unknown>, viewerId: string | null): ParsedComment {
  const body = typeof raw.body === "string" ? raw.body : "";
  const user = asRecord(raw.user);
  const userId = user ? String(user.id) : null;
  const requestPayload = extractMarkerJson(body, REQUEST_MARKER);
  const handoffPayload = extractMarkerJson(body, HANDOFF_MARKER);

  let parsed: CommentParse = { kind: "unclassified" };
  if (requestPayload) {
    const json = requestPayload.json;
    parsed = {
      kind: "control_request",
      request_id: json ? asStr(json.request_id) : null,
      request_kind: json ? asStr(json.kind) : null,
      actions: json ? asArr(json.actions) : [],
      target: json ? asRecord(json.target) : null,
      text: json && typeof json.text === "string" ? json.text : null,
      payload_author_ignored: !!json && Object.prototype.hasOwnProperty.call(json, "author"),
      ...(requestPayload.error ? { error: requestPayload.error } : {}),
    };
  } else if (handoffPayload) {
    parsed = {
      kind: "handoff",
      handoff: handoffPayload.json,
      payload_author_ignored: !!handoffPayload.json && Object.prototype.hasOwnProperty.call(handoffPayload.json, "author"),
      ...(handoffPayload.error ? { error: handoffPayload.error } : {}),
    };
  }

  return {
    comment_id: String(raw.id ?? ""),
    url: String(raw.url ?? ""),
    created_at: String(raw.createdAt ?? ""),
    updated_at: String(raw.updatedAt ?? ""),
    // The author of a factory record is always the provider's comment.user, never a field inside the payload.
    author: {
      id: userId,
      name: user ? String(user.name ?? "") : null,
      email: user ? String(user.email ?? "") : null,
      is_viewer: !!viewerId && userId === viewerId,
      member_id: userId ? memberForLinearId(ctx.req.factory, userId) : null,
    },
    author_source: "linear_comment.user",
    body,
    parsed,
  };
}

async function readComments(ctx: Ctx, issueId: string): Promise<ParsedComment[]> {
  const { comments } = await collectComments(ctx, issueId);
  const me = await viewerOf(ctx);
  return comments.map((c) => parseComment(ctx, c, me?.id ?? null));
}

function renderRequestBody(payload: Record<string, unknown>, text: string | null): string {
  const head = `factory · 请求 ${String(payload.request_id ?? "")}`.trim();
  const body = `${head}\n\n${REQUEST_MARKER}\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\`\n`;
  return text ? `${body}\n${text}\n` : body;
}

function renderHandoffBody(handoff: Record<string, unknown>): string {
  const lines: string[] = ["factory · 交接", ""];
  const push = (label: string, value: unknown) => {
    if (value === undefined || value === null || value === "") return;
    const rendered = Array.isArray(value) ? value.join(", ") : String(value);
    if (!rendered) return;
    lines.push(`- ${label}: ${rendered}`);
  };
  push("段落", handoff.stage);
  push("Channel", handoff.channel);
  push("问题", handoff.question);
  if (Array.isArray(handoff.options)) {
    push(
      "选项",
      asArr(handoff.options)
        .map((o) => asRecord(o))
        .filter((o): o is Record<string, unknown> => !!o)
        .map((o) => `${String(o.id)}=${String(o.label ?? "")}`),
    );
  }
  push("默认动作", handoff.default);
  push("发起人", handoff.from);
  push("批准人", handoff.approve_from);
  push("截止", handoff.deadline);
  push("证据", handoff.evidence);
  push("回复进度", handoff.reply_progress ? JSON.stringify(handoff.reply_progress) : null);
  push("状态", handoff.open === true ? "open" : "closed");
  return `${lines.join("\n")}\n\n${HANDOFF_MARKER}\n\`\`\`json\n${JSON.stringify(handoff, null, 2)}\n\`\`\`\n`;
}

function handoffFromParse(parsed: CommentParse): Record<string, unknown> | null {
  if (parsed.kind !== "handoff" || !parsed.handoff) return null;
  return parsed.handoff.open === undefined ? { ...parsed.handoff, open: true } : parsed.handoff;
}

// ---------------------------------------------------------------- handlers: task

async function taskGet(ctx: Ctx): Promise<unknown> {
  const { task } = await resolveIssueInput(ctx, ctx.input);
  return { scope: ctx.scope, task };
}

async function taskList(ctx: Ctx): Promise<unknown> {
  const kind = reqEnum(ctx.input.kind, "kind", ["tasks", "milestones"] as const, "tasks");
  if (kind === "milestones") {
    const issueOnly = (["milestone", "state", "filter"] as const).filter((key) => ctx.input[key] !== undefined);
    if (issueOnly.length > 0) {
      throw new Fail(
        "invalid_input",
        `task list: ${issueOnly.map((key) => `input.${key}`).join(", ")} select issues, not project milestones; drop ${issueOnly.length > 1 ? "them" : "it"} or use input.kind:"tasks".`,
      );
    }
    const projectId = requireProjectScope(ctx, 'task list {"kind":"milestones"}');
    await ensureScope(ctx);
    const pageSize = reqInt(ctx.input.page_size, "page_size", DEFAULT_PAGE_SIZE, 1, MAX_PAGE_SIZE);
    const nodes = await collectMilestones(ctx, { project: { id: { eq: projectId } } }, pageSize);
    const milestones = nodes.map((n) => ({
      id: String(n.id),
      name: String(n.name),
      status: n.status === undefined || n.status === null ? null : String(n.status),
      target_date: n.targetDate === undefined || n.targetDate === null ? null : String(n.targetDate),
      progress: typeof n.progress === "number" ? n.progress : null,
      sort_order: typeof n.sortOrder === "number" ? n.sortOrder : null,
      description: typeof n.description === "string" ? n.description : null,
      created_at: String(n.createdAt ?? ""),
      archived_at: n.archivedAt === undefined || n.archivedAt === null ? null : String(n.archivedAt),
    }));
    return { scope: ctx.scope, kind, milestones, count: milestones.length, page_size: pageSize };
  }

  await ensureScope(ctx);
  const filter = nativeFilter(ctx.input, "task list");
  const milestone = await resolveMilestone(ctx, ctx.input.milestone);
  const extra: Record<string, unknown> = {};
  if (milestone) extra.projectMilestone = { id: { eq: milestone.id } };
  if (ctx.input.state !== undefined) {
    const slot = reqEnum(ctx.input.state, "state", SLOTS, "queued");
    extra.state = { id: { eq: requireState(ctx, slot).id } };
  }
  const pageSize = reqInt(ctx.input.page_size, "page_size", DEFAULT_PAGE_SIZE, 1, MAX_PAGE_SIZE);
  const nodes = await collectIssues(ctx, scopeFilter(ctx, extra, filter), { pageSize });
  await ensureRelations(ctx, nodes);
  return { scope: ctx.scope, kind, milestone, filter, tasks: nodes.map((n) => toCanonicalTask(ctx, n)), count: nodes.length, page_size: pageSize };
}

async function taskCreate(ctx: Ctx): Promise<unknown> {
  const title = asStr(ctx.input.title);
  if (!title) throw new Fail("input_missing", "input.title is required");
  const description = typeof ctx.input.body === "string" ? ctx.input.body : "";
  const ref = asStr(ctx.input.ref);
  const operationKey = asStr(ctx.input.operation_key);
  const priority = ctx.input.priority === undefined ? null : reqInt(ctx.input.priority, "priority", 3, 0, 4);

  await ensureScope(ctx);
  const milestone = await resolveMilestone(ctx, ctx.input.milestone);

  const conditions: Record<string, unknown>[] = [];
  if (ref) conditions.push({ description: { containsIgnoreCase: ref } });
  if (operationKey) conditions.push({ description: { containsIgnoreCase: operationKey } });

  let candidates: Record<string, unknown>[] = [];
  let dedup: Record<string, unknown> = { checked: false, reason: "no input.ref or input.operation_key: nothing to correlate against" };
  if (conditions.length) {
    candidates = await collectIssues(ctx, scopeFilter(ctx, conditions.length > 1 ? { or: conditions } : conditions[0]), { withRelations: false });
    dedup = { checked: true, by: { ref, operation_key: operationKey }, candidates: candidates.map((c) => String(c.identifier)) };
  }

  for (const candidate of candidates) {
    const block = parseFactoryBlock(typeof candidate.description === "string" ? candidate.description : "");
    const text = typeof candidate.description === "string" ? candidate.description : "";
    const refs = asArr(block.progress?.external_refs).map((r) => String(r));
    const verifiedKey = !!operationKey && asStr(block.progress?.op_key) === operationKey;
    const verifiedRef = !!ref && (refs.includes(ref) || text.includes(ref));
    if (verifiedKey || verifiedRef) {
      const node = await fetchIssue(ctx, String(candidate.id));
      return {
        scope: ctx.scope,
        created: false,
        reused: true,
        matched_by: verifiedKey ? "operation_key" : "external_ref",
        dedup,
        task: toCanonicalTask(ctx, node),
      };
    }
  }
  if (candidates.length) {
    throw new Fail(
      "dedup_unverified",
      `candidate issue(s) contain the ref/operation_key text but their ## factory block could not be verified: ${candidates.map((c) => String(c.identifier)).join(", ")}. Read them (task get) and continue that issue, or correct input.ref/input.operation_key; nothing was written.`,
      { details: { candidates: candidates.map((c) => ({ id: String(c.id), key: String(c.identifier) })) } },
    );
  }

  const block: Record<string, unknown> = { phase: "queued", external_refs: ref ? [ref] : [], created_at: nowIso() };
  if (operationKey) {
    block.op_key = operationKey;
    block.op_key_source = "input";
  }
  const newDescription = renderFactoryBlock(description, block, "");
  const queuedState = requireState(ctx, "queued");
  const plan = { action: "issueCreate", target: { team: ctx.scope.team, project: ctx.scope.project, milestone, state: queuedState.id }, title, priority, description_bytes: newDescription.length };
  if (ctx.dryRun) return { scope: ctx.scope, created: false, dry_run: true, wrote: false, plan, description_preview: newDescription, dedup };

  const payload = asRecord(
    await gql(
      M_ISSUE_CREATE,
      {
        input: {
          title,
          description: newDescription,
          teamId: ctx.scope.team,
          ...(ctx.scope.project ? { projectId: ctx.scope.project } : {}),
          stateId: queuedState.id,
          ...(milestone ? { projectMilestoneId: milestone.id } : {}),
          ...(priority !== null ? { priority } : {}),
        },
      },
      "write",
    ),
  );
  const result = asRecord(payload?.issueCreate);
  const createdIssue = asRecord(result?.issue);
  if (result?.success !== true || !createdIssue) {
    throw new Fail("provider_error", `issueCreate did not report success: ${JSON.stringify(payload)?.slice(0, 300)}`, { outcome: "none" });
  }
  const node = await fetchIssue(ctx, String(createdIssue.id));
  assertInScope(ctx, node);
  return { scope: ctx.scope, created: true, reused: false, dedup, task: toCanonicalTask(ctx, node) };
}

async function taskCorrelate(ctx: Ctx): Promise<unknown> {
  const ref = asStr(ctx.input.ref);
  const query = asStr(ctx.input.query);
  if (!ref && !query) {
    throw new Fail("input_missing", 'provide input.ref (external reference, exact match) or input.query (keyword search), e.g. --input \'{"ref":"gh:owner/repo#12"}\'');
  }
  await ensureScope(ctx);
  const candidates: Record<string, unknown>[] = [];
  const seen = new Set<string>();

  if (ref) {
    const filter = scopeFilter(ctx, { or: [{ description: { containsIgnoreCase: ref } }, { title: { containsIgnoreCase: ref } }] });
    for (const node of await collectIssues(ctx, filter, { withRelations: false })) {
      const text = typeof node.description === "string" ? node.description : "";
      const refs = asArr(parseFactoryBlock(text).progress?.external_refs).map((r) => String(r));
      const exact = refs.includes(ref) || text.includes(ref) || String(node.title ?? "").includes(ref);
      candidates.push({ ...toCanonicalTask(ctx, node), match: { by: refs.includes(ref) ? "external_ref" : "text", value: ref, exact } });
      seen.add(String(node.id));
    }
  }
  if (query) {
    const pageSize = reqInt(ctx.input.page_size, "page_size", DEFAULT_PAGE_SIZE, 1, MAX_PAGE_SIZE);
    let after: string | null = null;
    let pages = 0;
    for (;;) {
      if (pages >= MAX_PAGES) throw new Fail("pagination_exhausted", `search exceeded ${MAX_PAGES} pages of ${pageSize}; refusing to truncate silently.`);
      const data = asRecord(await gql(Q_SEARCH_PAGE, { term: query, teamId: ctx.scope.team, filter: scopeFilter(ctx), first: pageSize, after }));
      const conn = asRecord(data?.searchIssues);
      for (const raw of asArr(conn?.nodes)) {
        const node = asRecord(raw);
        if (!node || seen.has(String(node.id))) continue;
        seen.add(String(node.id));
        candidates.push({ ...toCanonicalTask(ctx, node), match: { by: "search", value: query, exact: false } });
      }
      pages += 1;
      const info = asRecord(conn?.pageInfo);
      after = info?.hasNextPage === true ? asStr(info.endCursor) : null;
      if (!after) break;
    }
  }

  return {
    scope: ctx.scope,
    candidates,
    count: candidates.length,
    note: "correlate returns candidates only; deciding whether two records are the same work is the agent's job.",
  };
}

type ReadyBucket = "ready" | "blocked" | "in_flight" | "delivered" | "excluded" | "unknown";

function classifyForReady(task: Record<string, unknown>): { bucket: ReadyBucket; reason?: string; blockedBy: Record<string, unknown>[] } {
  const progress = asRecord(task.progress);
  const phase = progress && typeof progress.phase === "string" ? progress.phase : null;
  const deps = asRecord(task.dependencies);
  const blockers = asArr(deps?.blocked_by)
    .map((b) => asRecord(b))
    .filter((b): b is Record<string, unknown> => !!b);
  const unresolved = blockers.filter((b) => b.delivered !== true);

  if (task.progress_error) return { bucket: "unknown", reason: String(task.progress_error), blockedBy: unresolved };
  if (phase === "delivered") return { bucket: "delivered", blockedBy: [] };
  if (phase === "running" || phase === "handoff" || phase === "paused") return { bucket: "in_flight", blockedBy: [] };
  if (phase === "cancelled") return { bucket: "excluded", reason: "factory progress phase is cancelled", blockedBy: [] };

  const state = asRecord(task.state);
  const stateType = state ? String(state.type) : "";
  if (stateType === "canceled") return { bucket: "excluded", reason: "linear state type is canceled and no factory delivery was recorded", blockedBy: [] };
  if (stateType === "completed") {
    return { bucket: "unknown", reason: "linear state type is completed but no factory delivered progress exists (factory delivered != Linear Done)", blockedBy: [] };
  }
  if (unresolved.length) return { bucket: "blocked", reason: "dependencies are not delivered", blockedBy: unresolved };
  return { bucket: "ready", blockedBy: [] };
}

async function taskReady(ctx: Ctx): Promise<unknown> {
  await ensureScope(ctx);
  const filter = nativeFilter(ctx.input, "task ready");
  const milestone = await resolveMilestone(ctx, ctx.input.milestone);
  const extra: Record<string, unknown> = milestone ? { projectMilestone: { id: { eq: milestone.id } } } : {};
  const nodes = await collectIssues(ctx, scopeFilter(ctx, extra, filter));
  await ensureRelations(ctx, nodes);
  const tasks = nodes.map((n) => toCanonicalTask(ctx, n));

  const buckets: Record<ReadyBucket, Record<string, unknown>[]> = { ready: [], blocked: [], in_flight: [], delivered: [], excluded: [], unknown: [] };
  for (const task of tasks) {
    const { bucket, reason, blockedBy } = classifyForReady(task);
    const ref = { id: task.id, key: task.key, title: task.title, url: task.url, state: task.state, progress: task.progress };
    if (bucket === "blocked") buckets.blocked.push({ ...ref, blocked_by: blockedBy, reason });
    else if (bucket === "unknown" || bucket === "excluded") buckets[bucket].push({ ...ref, reason });
    else buckets[bucket].push(ref);
  }

  const total = tasks.length;
  const delivered = buckets.delivered.length;
  return {
    scope: ctx.scope,
    milestone,
    filter,
    ready: buckets.ready,
    blocked: buckets.blocked,
    in_flight: buckets.in_flight,
    delivered: buckets.delivered,
    excluded: buckets.excluded,
    unknown: buckets.unknown,
    counts: {
      total,
      delivered,
      // Outstanding keeps blocked, backlog and unknown work in the denominator on purpose.
      outstanding: total - delivered,
      ready: buckets.ready.length,
      blocked: buckets.blocked.length,
      in_flight: buckets.in_flight.length,
      excluded: buckets.excluded.length,
      unknown: buckets.unknown.length,
    },
    rule: "ready = factory progress is queued/absent, the Linear state is not terminal, and every blocking dependency has progress.phase=delivered; Linear state names alone never make a task ready.",
  };
}

async function taskStates(ctx: Ctx): Promise<unknown> {
  await ensureScope(ctx);
  const { mapping, unresolved } = stateMapping(ctx);
  return {
    scope: ctx.scope,
    team: ctx.teamInfo,
    states: ctx.teamInfo!.states,
    mapping,
    unresolved,
    slots_sharing_a_state: slotCollisions(ctx),
    note: "slots may share one provider state (e.g. running and handoff both -> In Progress); a task's semantic_candidates lists every slot its state satisfies, in queued/running/handoff/done order.",
    states_source: ctx.stateNamesSource,
    configured: ctx.stateNames,
  };
}

async function taskStateSet(ctx: Ctx): Promise<unknown> {
  const slot = reqEnum(ctx.input.state, "state", SLOTS, "queued");
  const { node, task } = await resolveIssueInput(ctx, ctx.input);
  await ensureScope(ctx);
  const target = requireState(ctx, slot);
  const current = asRecord(node.state);
  const currentId = current ? String(current.id) : null;
  if (currentId === target.id) return { scope: ctx.scope, changed: false, reason: `issue is already in ${target.name}`, task };
  if (ctx.dryRun) {
    return {
      scope: ctx.scope,
      changed: false,
      dry_run: true,
      wrote: false,
      plan: { action: "issueUpdate", issue: { id: task.id, key: task.key }, state: { semantic: slot, provider: target }, from: current ? { id: currentId, name: String(current.name) } : null },
      task,
    };
  }

  const payload = asRecord(await gql(M_ISSUE_UPDATE, { id: String(node.id), input: { stateId: target.id } }, "write"));
  if (asRecord(payload?.issueUpdate)?.success !== true) {
    throw new Fail("provider_error", `issueUpdate did not report success: ${JSON.stringify(payload)?.slice(0, 300)}`, { outcome: "none" });
  }
  const verified = await fetchIssue(ctx, String(node.id));
  const verifiedState = asRecord(verified.state);
  if (!verifiedState || String(verifiedState.id) !== target.id) {
    throw new Fail("provider_error", `issueUpdate reported success but ${task.key} is in ${verifiedState ? String(verifiedState.name) : "<unknown>"}, not ${target.name}`, {
      outcome: "unknown",
      details: { expected_state_id: target.id, actual_state_id: verifiedState ? String(verifiedState.id) : null },
    });
  }
  return {
    scope: ctx.scope,
    changed: true,
    state: { semantic: slot, provider: target },
    previous_state: current ? { id: currentId, name: String(current.name) } : null,
    task: toCanonicalTask(ctx, verified),
  };
}

async function taskProgressGet(ctx: Ctx): Promise<unknown> {
  const { node, task } = await resolveIssueInput(ctx, ctx.input);
  const block = parseFactoryBlock(typeof node.description === "string" ? node.description : "");
  return {
    scope: ctx.scope,
    task: { id: task.id, key: task.key, title: task.title, url: task.url },
    progress: task.progress,
    ...(task.progress_error ? { progress_error: task.progress_error } : {}),
    factory_block: { found: block.found, human_body_length: block.human.length, tail_present: block.tail.trim().length > 0 },
  };
}

async function taskProgressSet(ctx: Ctx): Promise<unknown> {
  const { node, task } = await resolveIssueInput(ctx, ctx.input);
  const incoming = asRecord(ctx.input.progress);
  if (!incoming) throw new Fail("input_missing", 'input.progress must be an object, e.g. --input \'{"progress":{"phase":"running","run_id":"..."}}\'');
  assertProgressShape(incoming);
  const block = parseFactoryBlock(typeof node.description === "string" ? node.description : "");
  if (block.error) throw new Fail("factory_block_unreadable", `the existing ## factory block cannot be rewritten safely: ${block.error}`);

  const existingProgress = block.progress ?? {};
  const merged: Record<string, unknown> = { ...existingProgress };

  for (const [key, value] of Object.entries(incoming)) {
    if (value === null) delete merged[key];
    else merged[key] = value;
  }
  // runs[] is append-only: incoming runs extend the existing list, never rewrite it.
  if (Array.isArray(incoming.runs)) {
    const existingRuns = Array.isArray(existingProgress.runs) ? existingProgress.runs : [];
    merged.runs = [...existingRuns, ...incoming.runs];
  }

  // If attribution existed before, ensure it was not dropped by whole replacement
  for (const attrKey of ["service", "service_logic_sha"] as const) {
    const existingVal = existingProgress[attrKey];
    if (existingVal !== undefined && existingVal !== null) {
      merged[attrKey] = existingVal;
    }
  }

  merged.updated_at = nowIso();
  const description = renderFactoryBlock(block.human, merged, block.tail);

  if (ctx.dryRun) {
    return {
      scope: ctx.scope,
      changed: false,
      dry_run: true,
      wrote: false,
      plan: { action: "issueUpdate", issue: { id: task.id, key: task.key }, fields: ["description"], description_bytes: description.length },
      progress: merged,
      description_preview: description,
      human_body_preserved: block.human,
    };
  }

  const payload = asRecord(await gql(M_ISSUE_UPDATE, { id: String(node.id), input: { description } }, "write"));
  if (asRecord(payload?.issueUpdate)?.success !== true) {
    throw new Fail("provider_error", `issueUpdate did not report success: ${JSON.stringify(payload)?.slice(0, 300)}`, { outcome: "none" });
  }
  const verified = await fetchIssue(ctx, String(node.id));
  const verifiedBlock = parseFactoryBlock(typeof verified.description === "string" ? verified.description : "");
  const { progress: readBack, error } = progressOf(verifiedBlock);
  if (error || !readBack) throw new Fail("provider_error", `progress was written but the read-back block is unreadable: ${error ?? "no block"}`, { outcome: "unknown" });
  if (JSON.stringify(readBack) !== JSON.stringify(merged)) {
    throw new Fail("provider_error", `progress read-back differs from what was written for ${task.key}`, { outcome: "unknown", details: { written: merged, read: readBack } });
  }
  return { scope: ctx.scope, changed: true, progress: readBack, human_body_preserved: verifiedBlock.human, task: toCanonicalTask(ctx, verified) };
}

// ---------------------------------------------------------------- handlers: handoff

function validateHandoff(input: Record<string, unknown>): Record<string, unknown> {
  const handoff = asRecord(input.handoff);
  if (!handoff) throw new Fail("input_missing", 'input.handoff must be an object with at least {"question":"..."}');
  const question = asStr(handoff.question);
  if (!question && input.close !== true) throw new Fail("input_missing", "input.handoff.question is required when recording a handoff");

  const rawOptions = asArr(handoff.options);
  const options = rawOptions
    .map((o) => asRecord(o))
    .filter((o): o is Record<string, unknown> => !!o)
    .map((o) => ({ id: String(o.id ?? ""), label: String(o.label ?? "") }));
  if (options.length !== rawOptions.length) throw new Fail("invalid_input", "input.handoff.options must be objects of shape {id,label}");
  if (options.some((o) => !o.id)) throw new Fail("invalid_input", "every input.handoff.options entry needs a non-empty id");
  if (new Set(options.map((o) => o.id)).size !== options.length) throw new Fail("invalid_input", "input.handoff.options ids must be unique");

  const dflt = asStr(handoff.default);
  if (dflt && options.length && !options.some((o) => o.id === dflt)) {
    throw new Fail("invalid_input", `input.handoff.default=${dflt} is not one of the declared option ids (${options.map((o) => o.id).join(", ")})`);
  }
  const approveFrom = asArr(handoff.approve_from).map((m) => String(m));
  if (dflt && approveFrom.length) {
    throw new Fail("invalid_handoff", "an ask that requires approval (approve_from) must not carry an automatic default action (design §1.3: counting is not approving).");
  }
  const deadline = asStr(handoff.deadline);
  if (deadline && Number.isNaN(Date.parse(deadline))) {
    throw new Fail("invalid_handoff", `input.handoff.deadline must be an ISO-8601 timestamp (got ${JSON.stringify(deadline)})`);
  }
  return {
    stage: asStr(handoff.stage),
    channel: asStr(handoff.channel),
    question,
    options: options.length ? options : null,
    default: dflt,
    from: asArr(handoff.from).map((m) => String(m)),
    approve_from: approveFrom,
    deadline,
    evidence: asArr(handoff.evidence).map((m) => String(m)),
    message_id: asStr(handoff.message_id),
    reply_progress: handoff.reply_progress ?? null,
    note: handoff.note === undefined ? null : String(handoff.note),
  };
}

async function taskHandoffRecord(ctx: Ctx): Promise<unknown> {
  rejectInjectedAuthor(ctx.input, "task handoff-record");
  const { node, task } = await resolveIssueInput(ctx, ctx.input);
  const fields = validateHandoff(ctx.input);
  const parsed = await readComments(ctx, String(node.id));

  const handoffs = parsed.filter((c) => c.parsed.kind === "handoff");
  const open = handoffs.filter((c) => handoffFromParse(c.parsed)?.open === true);
  const existing = open.length ? open[open.length - 1] : (handoffs[handoffs.length - 1] ?? null);
  const previous = existing ? handoffFromParse(existing.parsed) : null;
  const closing = ctx.input.close === true;
  if (closing && previous?.open !== true) throw new Fail("not_found", `no open handoff to close on ${task.key}`);

  const history = previous && Array.isArray(previous.history) ? [...previous.history] : [];
  const askId =
    asStr(ctx.input.ask_id) ?? (previous?.open === true ? asStr(previous.ask_id) : null) ?? `ask-${hash12(`${task.id}|${String(fields.question ?? "")}|${JSON.stringify(fields.options ?? [])}`)}`;
  const record: Record<string, unknown> = {
    ...(previous ?? {}),
    ask_id: askId,
    stage: fields.stage ?? previous?.stage ?? null,
    channel: fields.channel ?? previous?.channel ?? null,
    question: fields.question ?? previous?.question ?? null,
    options: fields.options ?? previous?.options ?? null,
    default: fields.default ?? previous?.default ?? null,
    from: (fields.from as unknown[]).length ? fields.from : (previous?.from ?? []),
    approve_from: (fields.approve_from as unknown[]).length ? fields.approve_from : (previous?.approve_from ?? []),
    deadline: fields.deadline ?? previous?.deadline ?? null,
    evidence: (fields.evidence as unknown[]).length ? fields.evidence : (previous?.evidence ?? []),
    message_id: fields.message_id ?? previous?.message_id ?? null,
    reply_progress: fields.reply_progress ?? previous?.reply_progress ?? null,
    open: !closing,
    created_at: previous?.created_at ?? nowIso(),
    updated_at: nowIso(),
    history,
  };
  history.push({ at: nowIso(), note: fields.note ?? (closing ? "closed" : previous ? `updated (${fields.stage ?? "no stage"})` : "opened") });

  const body = renderHandoffBody(record);
  const plan = { action: existing ? "commentUpdate" : "commentCreate", issue: { id: task.id, key: task.key }, comment_id: existing ? existing.comment_id : null, bytes: body.length };
  if (ctx.dryRun) return { scope: ctx.scope, dry_run: true, wrote: false, plan, handoff: record };

  const payload = existing
    ? asRecord(await gql(M_COMMENT_UPDATE, { id: existing.comment_id, input: { body } }, "write"))
    : asRecord(await gql(M_COMMENT_CREATE, { input: { issueId: String(node.id), body } }, "write"));
  const result = asRecord(existing ? payload?.commentUpdate : payload?.commentCreate);
  const comment = asRecord(result?.comment);
  if (result?.success !== true || !comment) {
    throw new Fail("provider_error", `handoff comment write did not report success: ${JSON.stringify(payload)?.slice(0, 300)}`, { outcome: "none" });
  }
  return {
    scope: ctx.scope,
    recorded: true,
    created: !existing,
    handoff: record,
    comment: { id: String(comment.id), url: String(comment.url ?? ""), updated_at: String(comment.updatedAt ?? "") },
    history_entries: history.length,
  };
}

async function taskHandoffGet(ctx: Ctx): Promise<unknown> {
  const { node, task } = await resolveIssueInput(ctx, ctx.input);
  const parsed = await readComments(ctx, String(node.id));
  const handoffs = parsed.filter((c) => c.parsed.kind === "handoff");
  const open = handoffs.filter((c) => handoffFromParse(c.parsed)?.open === true);
  const found = (open.length ? open[open.length - 1] : handoffs[handoffs.length - 1]) ?? null;
  const parseError = found && found.parsed.kind === "handoff" ? found.parsed.error : undefined;
  return {
    scope: ctx.scope,
    task: { id: task.id, key: task.key, url: task.url },
    handoff: found ? handoffFromParse(found.parsed) : null,
    comment: found ? { id: found.comment_id, url: found.url, updated_at: found.updated_at, author: found.author, author_source: found.author_source } : null,
    open_handoffs: open.length,
    ...(parseError ? { handoff_parse_error: parseError } : {}),
  };
}

// ---------------------------------------------------------------- handlers: requests

/** Validates the target of a control request: a milestone inside the configured project, addressed by id. */
async function resolveRequestTarget(ctx: Ctx, value: unknown): Promise<Record<string, unknown> | null> {
  if (value === undefined || value === null) return null;
  const target = asRecord(value);
  if (!target) throw new Fail("invalid_input", 'input.target must be an object like {"project":"<uuid>","milestone":"<uuid>"}');
  const requestedProject = asStr(target.project);
  if (requestedProject && ctx.scope.project === null) {
    throw new Fail("scope_violation", `input.target.project=${requestedProject} is outside the configured scope: no project is configured (only team ${ctx.scope.team}).`);
  }
  if (requestedProject && requestedProject !== ctx.scope.project) {
    throw new Fail("scope_violation", `input.target.project=${requestedProject} is outside the configured project ${ctx.scope.project}.`);
  }
  if (asStr(target.project) === null && target.project !== undefined && target.project !== null) {
    throw new Fail("invalid_input", "input.target.project must be a non-empty project id when present");
  }
  const milestone = await resolveMilestone(ctx, target.milestone);
  if (!milestone) throw new Fail("input_missing", 'input.target requires a milestone id, e.g. {"project":"<uuid>","milestone":"<uuid>"}');
  return { project: ctx.scope.project, milestone: milestone.id, milestone_name: milestone.name };
}

async function taskRequest(ctx: Ctx): Promise<unknown> {
  rejectInjectedAuthor(ctx.input, "task request");
  const { node, task } = await resolveIssueInput(ctx, ctx.input);
  const request = asRecord(ctx.input.request);
  if (!request) throw new Fail("input_missing", "input.request is required");
  const requestKind = asStr(request.kind);
  if (!requestKind) throw new Fail("input_missing", "input.request.kind is required");
  const details = asRecord(request.payload) ?? {};
  const actions = [{ ...details, action: requestKind }];
  const text = typeof request.body === "string" ? request.body : null;
  await ensureScope(ctx);
  const target = await resolveRequestTarget(ctx, details.target);
  const given = asStr(request.request_id);
  const requestId = given ?? `req-${hash12(`${task.id}|${requestKind}|${JSON.stringify(actions)}|${JSON.stringify(target)}|${text ?? ""}`)}`;

  const parsed = await readComments(ctx, String(node.id));
  const duplicate = parsed.find((c) => c.parsed.kind === "control_request" && c.parsed.request_id === requestId);
  if (duplicate && duplicate.parsed.kind === "control_request") {
    return {
      scope: ctx.scope,
      created: false,
      reused: true,
      request_id: requestId,
      request_id_source: given ? "input" : "derived",
      request: { request_id: requestId, kind: duplicate.parsed.request_kind, body: duplicate.parsed.text, actions: duplicate.parsed.actions, target: duplicate.parsed.target, comment_id: duplicate.comment_id, url: duplicate.url },
      author: duplicate.author,
    };
  }

  const payload: Record<string, unknown> = { request_id: requestId, kind: requestKind, actions, created_at: nowIso() };
  if (target) payload.target = target;
  if (text) payload.text = text;
  const body = renderRequestBody(payload, text);

  if (ctx.dryRun) {
    return {
      scope: ctx.scope,
      created: false,
      dry_run: true,
      wrote: false,
      request_id: requestId,
      request_id_source: given ? "input" : "derived",
      plan: { action: "commentCreate", issue: { id: task.id, key: task.key }, bytes: body.length, body_preview: body },
    };
  }

  const payloadResult = asRecord(asRecord(await gql(M_COMMENT_CREATE, { input: { issueId: String(node.id), body } }, "write"))?.commentCreate);
  const comment = asRecord(payloadResult?.comment);
  if (payloadResult?.success !== true || !comment) {
    throw new Fail("provider_error", `request comment write did not report success: ${JSON.stringify(payloadResult)?.slice(0, 300)}`, { outcome: "none" });
  }
  return {
    scope: ctx.scope,
    created: true,
    request_id: requestId,
    request_id_source: given ? "input" : "derived",
    request: { request_id: requestId, kind: requestKind, body: text, actions, target, comment_id: String(comment.id), url: String(comment.url ?? ""), created_at: String(comment.createdAt ?? "") },
  };
}

async function taskRequests(ctx: Ctx): Promise<unknown> {
  const { node, task } = await resolveIssueInput(ctx, ctx.input);
  const parsed = await readComments(ctx, String(node.id));
  const me = await viewerOf(ctx);
  // "applied" is only claimed when the coordinating issue's own factory progress block lists the request id.
  const recordedRequestIds = asArr(asRecord(task.progress)?.request_ids).map((r) => String(r));

  const requests = parsed
    .filter((c) => c.parsed.kind === "control_request")
    .map((c) => {
      if (c.parsed.kind !== "control_request") throw new Fail("internal_state", "unreachable");
      return {
        request_id: c.parsed.request_id,
        kind: c.parsed.request_kind,
        body: c.parsed.text,
        actions: c.parsed.actions,
        target: c.parsed.target,
        comment_id: c.comment_id,
        url: c.url,
        created_at: c.created_at,
        updated_at: c.updated_at,
        author: c.author,
        author_source: c.author_source,
        applied: c.parsed.request_id ? recordedRequestIds.includes(c.parsed.request_id) : false,
        applied_source: "factory_progress_block.request_ids",
        payload_author_ignored: c.parsed.payload_author_ignored,
        ...(c.parsed.error ? { parse_error: c.parsed.error } : {}),
      };
    });

  const handoffs = parsed
    .filter((c) => c.parsed.kind === "handoff")
    .map((c) => {
      if (c.parsed.kind !== "handoff") throw new Fail("internal_state", "unreachable");
      return {
        ask_id: c.parsed.handoff ? asStr(c.parsed.handoff.ask_id) : null,
        open: c.parsed.handoff?.open === true,
        comment_id: c.comment_id,
        url: c.url,
        updated_at: c.updated_at,
        author: c.author,
        author_source: c.author_source,
        payload_author_ignored: c.parsed.payload_author_ignored,
        ...(c.parsed.error ? { parse_error: c.parsed.error } : {}),
      };
    });

  const humanComments = parsed
    .filter((c) => c.parsed.kind === "unclassified")
    .map((c) => ({
      comment_id: c.comment_id,
      url: c.url,
      created_at: c.created_at,
      updated_at: c.updated_at,
      author: c.author,
      author_source: c.author_source,
      body: c.body,
      authored_by_viewer: c.author.is_viewer,
    }));

  const ambiguity: Record<string, unknown>[] = [];
  for (const c of parsed) {
    if (c.parsed.kind === "unclassified") {
      if (c.author.is_viewer) ambiguity.push({ comment_id: c.comment_id, reason: "comment by the factory account carries no factory marker; not classified as a request" });
    } else if (c.parsed.error) {
      ambiguity.push({ comment_id: c.comment_id, reason: `factory marker present but payload unreadable: ${c.parsed.error}` });
    } else if (c.parsed.payload_author_ignored) {
      ambiguity.push({ comment_id: c.comment_id, reason: "payload contained an author field; it was ignored in favour of the provider comment author" });
    }
  }
  if (handoffs.filter((h) => h.open).length > 1) ambiguity.push({ reason: "more than one open handoff comment exists on this issue" });
  const unapplied = requests.filter((r) => r.request_id && !r.applied).length;
  if (unapplied) ambiguity.push({ reason: `${unapplied} control request(s) are not listed in the coordinating issue's progress.request_ids` });

  return {
    scope: ctx.scope,
    issue: { id: task.id, key: task.key, url: task.url },
    viewer: me ? { id: me.id, name: me.name } : null,
    requests,
    handoffs,
    human_comments: humanComments,
    count: { requests: requests.length, handoffs: handoffs.length, human_comments: humanComments.length, comments: parsed.length },
    ambiguity,
    note: "author ids come from Linear comment.user only; member_id is matched against factory.members[].identities.linear. Received is not applied — scheduling stays with the agent.",
  };
}

// ---------------------------------------------------------------- handler: integration check

/** Reads config and does read-only checks. A missing/invalid scope is reported as a failed check, not an error. */
async function integrationCheck(req: AdapterRequest, scopeError: Fail | null): Promise<unknown> {
  const checks: { name: string; ok: boolean; detail: string; live: boolean }[] = [];
  const layers = configLayers(req);
  const resolved = resolveScope(req);
  const scope = resolved.scope;
  const stateNames = pickStateNames(layers);
  const live = asRecord(req.input)?.live === true;
  let identity: Record<string, unknown> | null = null;

  const version = await run(BIN, ["--version"], 15_000);
  checks.push({
    name: "bin:linctl",
    live: false,
    ok: !version.spawnError && version.code === 0,
    detail: version.spawnError ?? (version.stdout || version.stderr).trim().split("\n")[0] ?? "",
  });
  checks.push({
    name: "config:scope",
    live: false,
    ok: !!scope,
    detail: scope
      ? `team=${scope.team} project=${scope.project ?? "<unset>"} source=${scope.source}`
      : `${(scopeError ?? resolved.error)?.code ?? "config_missing"}: ${(scopeError ?? resolved.error)?.message ?? "task scope is not configured"}`,
  });
  checks.push({
    name: "config:states",
    live: false,
    ok: !!stateNames.names,
    detail: stateNames.names ? JSON.stringify(stateNames.names) : `unmapped (${stateNames.source}; missing ${stateNames.missing.join(",")})`,
  });

  if (live) {
    try {
      const data = asRecord(await gql(Q_VIEWER, {}));
      const v = asRecord(data?.viewer);
      checks.push({
        name: "live:auth",
        live: true,
        ok: !!v,
        detail: v ? `${String(v.name ?? "")} <${String(v.email ?? "")}> ${String(v.id)}` : "linctl returned no viewer; the stored token may be missing or expired",
      });
      if (v) identity = { id: String(v.id), name: String(v.name ?? ""), email: String(v.email ?? "") };
    } catch (e) {
      checks.push({ name: "live:auth", live: true, ok: false, detail: e instanceof Fail ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e) });
    }
  }

  if (live && scope) {
    const ctx: Ctx = {
      req,
      input: asRecord(req.input) ?? {},
      dryRun: req.dry_run === true,
      scope,
      stateNames: stateNames.names,
      stateNamesSource: stateNames.names ? stateNames.source : `unset (missing ${stateNames.missing.join(",")})`,
    };
    try {
      await ensureScope(ctx);
      checks.push({ name: "live:team", live: true, ok: true, detail: `${ctx.teamInfo!.name} (${ctx.teamInfo!.key}, ${ctx.teamInfo!.id})` });
      if (ctx.projectInfo) {
        checks.push({ name: "live:project", live: true, ok: true, detail: `${ctx.projectInfo.name} (${ctx.projectInfo.id})` });
        checks.push({ name: "live:project_team", live: true, ok: true, detail: `project is attached to the configured team ${ctx.teamInfo!.id}` });
      }
      const { mapping, unresolved } = stateMapping(ctx);
      const collisions = slotCollisions(ctx);
      checks.push({
        name: "live:states",
        live: true,
        ok: unresolved.length === 0,
        detail:
          unresolved.length === 0
            ? `${SLOTS.map((s) => `${s}=${mapping[s]!.name}`).join(", ")}${Object.keys(collisions).length ? ` (shared: ${JSON.stringify(collisions)})` : ""}`
            : `unresolved slots ${unresolved.join(", ")}; team states: ${ctx.teamInfo!.states.map((s) => s.name).join(", ")}`,
      });
    } catch (e) {
      checks.push({ name: "live:scope", live: true, ok: false, detail: e instanceof Fail ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e) });
    }
  } else if (live) {
    checks.push({ name: "live:scope", live: true, ok: false, detail: "scope-dependent live checks were skipped because the configured team is unusable" });
  }

  const blocked = checks.filter((c) => !c.ok).map((c) => c.name);
  return {
    ready: blocked.length === 0,
    live,
    checks,
    blocked,
    identity,
    note: live ? "live checks are read-only queries (viewer, team, optional project, workflow states)." : "static checks only; run doctor --live for read-only Linear verification.",
  };
}

// ---------------------------------------------------------------- dispatch

type Handler = (ctx: Ctx) => Promise<unknown>;

const HANDLERS: Record<string, Handler> = {
  "task:get": taskGet,
  "task:list": taskList,
  "task:create": taskCreate,
  "task:correlate": taskCorrelate,
  "task:ready": taskReady,
  "task:states": taskStates,
  "task:state-set": taskStateSet,
  "task:progress-get": taskProgressGet,
  "task:progress-set": taskProgressSet,
  "task:handoff-get": taskHandoffGet,
  "task:handoff-record": taskHandoffRecord,
  "task:request": taskRequest,
  "task:requests": taskRequests,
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

/**
 * Codes this adapter raises only while validating a request, i.e. strictly before any mutation reaches Linear:
 * no write happened, so a write verb can report a provable no-op instead of an unknown outcome. Codes that can
 * also appear after a mutation (not_found, provider_*, pagination_exhausted, ...) are deliberately absent and
 * keep their own/unknown classification.
 */
const PRE_WRITE_REJECTIONS: Record<string, true> = {
  config_missing: true,
  scope_violation: true,
  scope_team_not_found: true,
  scope_project_not_found: true,
  invalid_input: true,
  input_missing: true,
  milestone_not_id: true,
  state_mapping_unresolved: true,
  invalid_handoff: true,
  factory_block_unreadable: true,
  dedup_unverified: true,
};
/** Verbs that mutate Linear; only these can carry a write outcome. */
const WRITE_VERBS: Record<string, true> = {
  "task:create": true,
  "task:state-set": true,
  "task:progress-set": true,
  "task:handoff-record": true,
  "task:request": true,
};

function responseFor(e: unknown, key: string): { ok: false; error: AdapterError } {
  if (e instanceof Fail) {
    const error: AdapterError = { code: e.code, message: e.message };
    if (e.outcome) error.outcome = e.outcome;
    else if (WRITE_VERBS[key] && PRE_WRITE_REJECTIONS[e.code]) error.outcome = "none";
    if (e.details !== undefined) error.details = e.details;
    return { ok: false, error };
  }
  // An unclassified throw may have happened after a mutation was issued, so the outcome is reported as unknown.
  return { ok: false, error: { code: "adapter_crash", message: e instanceof Error ? e.message : String(e), outcome: "unknown" } };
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
      if (!(e instanceof Fail)) process.stderr.write(`linear adapter unexpected error: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
      await writeResponse(responseFor(e, key), 0);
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
          message: `the linear integration does not implement ${req.object || "<missing object>"} ${req.verb || "<missing verb>"}`,
          outcome: "none",
          details: { supported: [...Object.keys(HANDLERS), ...Object.keys(CHECK_HANDLERS)] },
        },
      },
      0,
    );
    return;
  }

  try {
    const data = await handler(loadCtx(req));
    await writeResponse({ ok: true, data }, 0);
  } catch (e) {
    if (!(e instanceof Fail)) process.stderr.write(`linear adapter unexpected error: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
    await writeResponse(responseFor(e, key), 0);
  }
}

await main();
