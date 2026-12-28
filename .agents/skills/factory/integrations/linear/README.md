# linear — Factory IO task integration

Linear-backed implementation of the `task` abstraction. Every call goes through the installed
[`linctl`](https://github.com/) binary (`linctl graphql`), so Linear access uses the operator's existing
`linctl` credentials. No secret is ever read by this adapter or written into `factory.yaml`.

## Prerequisites

- `linctl` on `PATH`.
- Credentials visible to the process that runs the CLI (`LINCTL_API_KEY` / `LINEAR_API_KEY` in the
  environment, or a prior `linctl auth login`). Missing credentials are reported as
  `provider_unavailable: linctl is not authenticated for Linear: ...` — never silently as "ok".
- Verified against the Linear GraphQL schema by read-only introspection (`team`, `project`,
  `projectMilestones`, `issue`, `issues`, `searchIssues`, `issueRelations`, `comments`, `workflowStates`,
  `IssueCreateInput`, `IssueUpdateInput`, `CommentCreateInput`, `CommentUpdateInput`, `IssueFilter`).

## Configuration

Read from the adapter request, first match wins. `scope_source` in every response says which one was used.

```yaml
version: 2
name: my-project
bind: {task: linear, ...}
task:
  scope: {team: <team uuid>, project: <project uuid>}   # project optional
  states: {queued: Todo, running: In Progress, handoff: In Progress, done: In Review}
integrations:
  linear: {team: <team uuid>, project: <project uuid>, states: <same mapping>}
```

- **`team` is the only required scope.** Every other narrowing is optional: omit `project` and the scope is
  the whole team. With `project` set, every issue read/write is checked against both: an issue in another
  team, or with a missing/different project, is a `scope_violation`. TACO-54 (team TACO, no project) is a
  real example of that negative case for a project-scoped config.
- **A project-only verb names the missing config instead of guessing one.** `kind:"milestones"`,
  `input.milestone`, and a control request `target` need a project; without `task.scope.project` they fail
  with `config_missing` (the scope is never widened to another project).
- A request may repeat `scope.team` / `scope.project`; a *different* value — or a `project` when none is
  configured — is a `scope_violation`, never silently ignored.
- `task.states` is optional in configuration but required by the verbs that map slots to states: `task states`,
  `state-set`, and `create` (queued). Slots
  **may share one state** (e.g. `running: In Progress`, `handoff: In Progress`): the mapping is per slot, and
  each task reports `semantic` plus `semantic_candidates` (in `queued/running/handoff/done` order) so a shared
  state is never silently collapsed into one meaning. `task states` reports `slots_sharing_a_state`.
  A slot whose name does not exist in the team is `state_mapping_unresolved` — the adapter never creates or
  renames a workflow state.

## Protocol

The CLI runs `bun <integrationDir>/adapter.ts` (cwd = the `--project` directory) with one
`AdapterRequest` JSON on stdin and reads exactly one `AdapterResponse` JSON from stdout; stderr carries
diagnostics only. Exit is `0` whenever a JSON response was printed (including `ok:false`), `2` only when the
request itself could not be parsed.

```json
// stdin
{"protocol":1,"object":"task","verb":"get","input":{"key":"TACO-79"},"dry_run":false,
 "project":"/path/to/repo","config":{},"factory":{}}
// stdout
{"ok":true,"data":{...}}
{"ok":false,"error":{"code":"scope_violation","message":"...","outcome":"none","details":{...}}}
```

`outcome` is only set for write verbs: `none` (Linear answered and did not apply — validation/auth errors) or
`unknown` (a mutation was issued and its result could not be read). A write that reports `outcome:"unknown"`
is never retried by this adapter.

## Supported verbs

| object | verb | writes | input | data |
|---|---|---|---|---|
| task | get | – | `key` (e.g. `TACO-79`) or `id` | `{scope, task}` |
| task | list | – | `kind:"tasks"\|"milestones"` (default `tasks`), `milestone` (uuid), `state` (slot), `page_size` (1..250), `filter` (IssueFilter) | `{scope, kind, milestone, filter, tasks[], count, page_size}` or `{scope, kind, milestones[], count, page_size}` |
| task | create | ✓ | `title` (required), `body`, `ref`, `milestone` (uuid) | `{scope, created, reused, matched_by?, dedup, task}` |
| task | correlate | – | `ref` and/or `query`, `page_size` | `{scope, candidates[], count, note}` |
| task | ready | – | `milestone` (uuid), `filter` (IssueFilter) | `{scope, milestone, filter, ready[], blocked[], in_flight[], delivered[], excluded[], unknown[], counts, rule}` |
| task | states | – | – | `{scope, team, states[], mapping, unresolved, slots_sharing_a_state, configured}` |
| task | state-set | ✓ | `key`\|`id`, `state`: `queued\|running\|handoff\|done` | `{scope, changed, state, previous_state, task}` |
| task | progress-get | – | `key`\|`id` | `{scope, task, progress, progress_error?, factory_block}` |
| task | progress-set | ✓ | `key`\|`id`, `progress` (object with `runs[]`, `prs[]`, `request_ids[]`; `phase` is retired) | `{scope, changed, progress, human_body_preserved, task}` |
| task | handoff-get | – | `key`\|`id` | `{scope, task, handoff, comment, open_handoffs}` |
| task | handoff-record | ✓ | `key`\|`id`, `handoff{question, options?, default?, from?, approve_from?, deadline?, stage?, channel?, evidence?, message_id?, reply_progress?, note?}`, `close?`, `ask_id?` | `{scope, recorded, created, handoff, comment}` |
| task | request | ✓ | `key`\|`id`, `request{kind, body?, payload?, request_id?}` | `{scope, created, reused, request_id, request_id_source, request, plan?}` |
| task | requests | – | `key`\|`id` | `{scope, issue, viewer, requests[], handoffs[], human_comments[], count, ambiguity[], note}` |
| integration | check | – | `live:true` for read-only live checks | `{ready, live, checks[], blocked[], identity, note}` |

The CLI's `--dry-run` reaches the adapter as `dry_run:true`. For `create`, `state-set`, `progress-set`,
`handoff-record` and `request` the adapter then does its reads (scope, dedup, target verification) and returns
`{dry_run:true, wrote:false, plan:{...}}` — it performs no mutation and never fabricates ids.

## Task selection (scope, milestone, filter)

Every issue read (`list`, `ready`, `correlate`, `create` dedup) is anchored on the configured
`task.scope` — the required `team` plus the optional `project` — and no input can replace that anchor:

- **Unfiltered means this scope.** `task list` / `task ready` with neither `milestone` nor `filter`
  return the tasks of the configured team (and of `task.scope.project` when one is configured); there is no
  widening beyond the configured team.
- **`filter` is Linear's own `IssueFilter`, forwarded as-is.** Any field the API supports (`labels`,
  `project`, `projectMilestone`, `state`, `priority`, `assignee`, `title`, `createdAt`, …) and nested
  `and` / `or` work, with **no whitelist and no name resolution**: a field this adapter does not
  know is Linear's to accept or reject, never silently dropped. The filter is nested under `and`
  alongside the scope, so it can only narrow the configured team (plus project when set) — never widen it.
  The response echoes the applied `filter`.
- **`kind:"milestones"` discovers project milestones** inside the configured project (id / name /
  status / target_date / progress / description); it needs `task.scope.project` and fails with
  `config_missing` when the scope pins only a team. It is read-only and takes no `milestone`, `state` or
  `filter` — those select issues, not milestones, and the combination is rejected as `invalid_input`
  instead of being ignored.
- **A milestone is addressed by server uuid, never by display name.** `input.milestone` must be an `id`
  from `kind:"milestones"` (so a configured project is required); a display name is rejected with
  `milestone_not_id`. `projectMilestone.id` is
  the physical association — the word "milestone" in a conversation is not automatically that id.
- A malformed `filter` is always refused **before any request reaches Linear**, in two layers: the CLI
  rejects one that is not a JSON object (exit 2 — `--filter '[]'`, `--filter 'not-json'`, or `"filter": []`
  through `--input`), and the adapter rejects an object whose composition is malformed (empty object,
  `and`/`or` not a non-empty array of objects → `invalid_input`, exit 1). An unknown
  **field** is not malformed: it is forwarded, and Linear answers with its own provider error.
  Linear's observed `IssueFilter` schema has no generic `not` field. Use its field-level operators
  such as `neq` or `nin`; unsupported conditions return an explicit provider error.

```bash
FACTORY=skills/factory/scripts/factory-cli.ts

# physical milestone: discover ids first (never guess a name into an id)
bun $FACTORY --project . task list --input '{"kind":"milestones"}' --json
# issues of the configured project that carry a label, plus a native condition
bun $FACTORY --project . task list --input '{"filter":{"labels":{"name":{"eq":"M1"}},"priority":{"lte":2}}}' --json
# native composition is passed through unchanged, still ANDed with the scope
bun $FACTORY --project . task list --input '{"filter":{"or":[{"labels":{"name":{"eq":"M1"}}},{"labels":{"name":{"eq":"M2"}}}]}}' --json
bun $FACTORY --project . task ready --input '{"filter":{"labels":{"name":{"eq":"M1"}}}}' --json
```

## Task description codec (`## factory` block)

The coordinating record lives at the end of the Linear issue description:

````markdown
<human-written body, preserved byte for byte>

## factory

```json
{"runs":[{"address":"tern:local:manual.1"}],"prs":["https://github.com/o/r/pull/12"],"request_ids":["req-..."],"op_key":"...","external_refs":["gh:o/r#12"]}
```
````

- `progress-set` merges the incoming object into the existing block (`null` deletes a key), stamps
  `updated_at`, keeps the markers (`op_key`, `external_refs`, `request_ids`), preserves everything above the
  heading, and preserves any text that follows the fenced block. It refuses to rewrite a block it cannot parse
  (`factory_block_unreadable`) and verifies the read-back before reporting success.
- `create` writes the initial block (`external_refs`, `op_key`) in the same mutation.
- A malformed block is never guessed at: `get`/`list`/`ready` return `progress:null` plus `progress_error`,
  and `ready` classifies that task as `unknown`.

### Delivery and state

Factory delivery is independent of Linear's native Done/In Review: `ready` checks recorded delivery/runs and Linear state type together, and reports an issue whose Linear state type is `completed` without recorded delivery facts as `unknown`.

### Handoff

Linear has no blocked/needs-human state in this workspace, so `handoff` is expressed two ways:

- the **state slot** `handoff` mapped in `task.states` (here: `In Progress`), and
- the **real handoff record**: a `task handoff-record` comment (plus progress metadata).

The comment starts with `factory · 交接` and carries `<!-- factory:handoff v1 -->` + a fenced JSON payload
(stage, channel, question, options, default, from, approve_from, deadline, evidence, message_id,
reply_progress, open, history). `handoff-record` updates that comment in place (`commentUpdate`), appends a
history entry, and refuses the impossible combination of `approve_from` + automatic `default`
(`invalid_handoff`; counting is not approving). `close:true` flips `open` to false. `handoff-get` returns the
open record if any, else the most recent one.

## Control requests

`task request` receives `{key, request:{kind, body?, payload?, request_id?}}` and writes a real Linear comment holding
`<!-- factory:request v1 -->` + JSON: `{request_id, kind, actions, target?, created_at, text?}`.

- Normalization: the adapter normalizes the incoming request into stored `actions: [{...request.payload, action: request.kind}]`,
  `kind: request.kind`, `text: request.body`, and resolves `target: request.payload.target` against project scope.
  The stored/read-back schema remains `{kind, actions, target, text}` with no flat input compatibility.
- `target` addresses a milestone of the configured project: `{project, milestone}` where `project` defaults to
  the configured project (a different one is a `scope_violation`) and `milestone` must be a project milestone
  **id** that belongs to it. Both are recorded in the comment, so a milestone-level control (pause/resume/
  priority/cancel for a milestone, including an empty one) is a real, addressable record rather than a local
  flag.
- `request_id` is caller-supplied (`request.request_id`) or derived deterministically as
  `req-<sha256(key|kind|actions|target|text)[0:12]>`; a repeat of the same request reuses the existing comment
  (`reused:true`) instead of writing a second one.
- `author` is **not** an input (neither top-level nor in `request`). Passing it is rejected (`invalid_input`):
  authorship comes only from the provider-real Linear comment's `user`.
- `task requests` reads comments back with the human `body` (from stored `text`), `kind`, `actions`, `target`,
  the provider author (`author.id`, `name`, `email`, `is_viewer`, and `member_id` when the id matches
  `factory.members[].identities.linear`), timestamps, `author_source:"linear_comment.user"`, plus `applied` /
  `applied_source` — `applied` is true only when the coordinating issue's own progress block lists the
  `request_id` in `request_ids`. Received is not applied.
- Anything the adapter cannot classify is reported in `ambiguity[]` (unmarked comments from the factory
  account, unreadable marker payloads, a payload that carried an `author` field, more than one open handoff,
  requests missing from `progress.request_ids`).

## `ready`

Reads every in-scope issue with its relations (paginated) and classifies by factory progress plus the
dependency graph — never by Linear state name alone:

- `delivered` — recorded delivery facts (`delivered: true` / `delivered_at`).
- `in_flight` — active `runs[]` or open handoff.
- `excluded` — explicitly cancelled, or Linear state type `canceled` with no delivery recorded.
- `unknown` — unreadable progress block, or Linear state type `completed` without recorded delivery facts.
- `blocked` — every `blocks` blocker (inverse relations) has `delivered !== true`; `blocked_by[]` lists each
  blocker with `in_scope`, `delivered` (null when it cannot be decided) and `progress_error`.
- `ready` — otherwise.

`counts.total` is every in-scope task and `counts.outstanding = total - delivered`, so blocked, Backlog and
unknown work stays in the denominator.

## Pagination and limits

`issues`, `searchIssues`, `projectMilestones`, `comments` and relations are read page by page with cursors.
Page sizes are explicit (`page_size`, 1..250, default 100); the adapter walks pages until `hasNextPage` is
false and raises `pagination_exhausted` after 50 pages instead of returning a silently truncated list.
`task list {"kind":"milestones"}` returns every milestone of the project (an empty project honestly returns
`[]`).

## Error codes

`config_missing`, `config_invalid` (github only), `scope_violation`, `scope_team_not_found`,
`scope_project_not_found`, `invalid_input`, `input_missing`, `milestone_not_id`, `not_found`, `unsupported_verb`,
`state_mapping_unresolved`, `invalid_handoff`, `factory_block_unreadable`, `dedup_unverified`,
`pagination_exhausted`, `internal_state`, `provider_unavailable`, `provider_error`, `provider_timeout`,
`provider_unparseable`, `adapter_crash`, `protocol_bad_request`, `protocol_mismatch`.

`dedup_unverified` is the safe stop for `create`: the ref/operation_key text matched an existing issue but its
factory block could not be verified, so nothing is written and the caller must read that issue first.

## Notes / deliberate non-goals

- No scheduling, waiting, retrying or local state; one request in, one response out.
- No natural-language interpretation, no author from payload data, no automatic scope widening.
- No workflow-state creation/renaming, no milestone creation, no issue deletion, no merge/land of changes.
- `task create` dedups by `ref` and/or `operation_key` only (never by title similarity); without either it
  proceeds and reports `dedup.checked:false`.

`task create` takes the complete human Markdown in `body`, appends the factory progress block, and creates the
native issue in the configured `queued` state. The dry-run plan exposes that state's UUID in `plan.target.state`.
Linear may normalize Markdown separator blank lines on storage; preserve the content and fenced-code whitespace
when checking the readback.

## Runnable examples

`factory-cli` calls the adapter once per command; the examples below are copy-pasteable (`--json` prints the
full response, `--dry-run` is only meaningful for the write verbs).

```bash
FACTORY=skills/factory/scripts/factory-cli.ts

# workflow states + the configured slot mapping (see slots_sharing_a_state)
bun $FACTORY --project . task states --json
# everything in scope, with state/milestone/dependencies/progress per task
bun $FACTORY --project . task list --json
# what may start now (progress + blockers, not state names)
bun $FACTORY --project . task ready --json
bun $FACTORY --project . task ready --input '{"milestone":"<milestone uuid>"}' --json
bun $FACTORY --project . task ready --input '{"filter":{"labels":{"name":{"eq":"M1"}}}}' --json
bun $FACTORY --project . task list --input '{"kind":"milestones"}' --json
bun $FACTORY --project . task list --input '{"filter":{"and":[{"labels":{"name":{"eq":"M1"}}},{"priority":{"lte":2}}]}}' --json
# one task
bun $FACTORY --project . task get --input '{"key":"TACO-79"}' --json
# dedup candidates before creating anything (candidates only; the agent decides)
bun $FACTORY --project . task correlate --input '{"query":"taco cli 本地工具箱"}' --json
bun $FACTORY --project . task correlate --input '{"ref":"gh:owner/repo#12"}' --json
# create: dry run first, then write; ref/operation_key make it idempotent
bun $FACTORY --project . task create --input '{"title":"标题","body":"人写的正文","ref":"gh:owner/repo#12"}' --dry-run --json
bun $FACTORY --project . task create --input '{"title":"标题","body":"人写的正文","ref":"gh:owner/repo#12"}' --json
# coordinator bookkeeping
bun $FACTORY --project . task state-set --input '{"key":"TACO-79","state":"running"}' --json
bun $FACTORY --project . task progress-get --input '{"key":"TACO-79"}' --json
bun $FACTORY --project . task progress-set --input '{"key":"TACO-79","progress":{"runs":[{"address":"tern:local:manual.1"}],"prs":["https://github.com/o/r/pull/12"]}}' --json
# handoff record
bun $FACTORY --project . task handoff-record --input '{"key":"TACO-79","handoff":{"stage":"shape","question":"范围是否包含 X？","options":[{"id":"yes","label":"包含"},{"id":"no","label":"不包含"}],"from":["owner"],"approve_from":["pm"],"deadline":"2026-10-20T09:00:00Z"}}' --json
bun $FACTORY --project . task handoff-get --input '{"key":"TACO-79"}' --json
# milestone-level control request on the coordinating issue (empty milestones included)
bun $FACTORY --project . task request --input '{"key":"<coordinating issue in scope>","request":{"kind":"pause","payload":{"target":{"milestone":"<milestone uuid>"}},"body":"先暂停 M1"}}' --json
bun $FACTORY --project . task requests --input '{"key":"<coordinating issue in scope>"}' --json
# read-only live verification of this integration
bun $FACTORY --project . doctor --live --json
```
