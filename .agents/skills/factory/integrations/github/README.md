# github — Factory IO repository integration

Read-only, `gh`-backed implementation of the `repository` abstraction. It reports facts about pull requests; it
never merges, lands, or writes anything.

## Prerequisites

- `gh` on `PATH`.
- `gh auth status` succeeds for the account that owns the token used by the CLI (verified with
  `gh --version`, `gh auth status`, `gh repo view`, `gh api repos/<repo>/branches/<base>`).
- Field names used are the ones `gh` itself reports for `pr list` / `pr view` / `pr checks` JSON output.

## Configuration

```yaml
version: 2
name: my-project
bind: {repository: github, ...}
repository:
  scope: {repo: owner/name, base: main}
integrations:
  github: {repo: owner/name, base: main}
```

- `repo` must be `owner/name` and `base` a branch name without whitespace; anything else is `config_invalid`.
  Both are required (`config_missing` otherwise).
- A request may repeat `repo` / `base`; a different value is a `scope_violation`, and a pull request whose
  `baseRefName` differs from the configured base is a `scope_violation` too — the scope is never widened to
  make a change fit.

## Protocol

Same as every integration: one `AdapterRequest` JSON on stdin, exactly one `AdapterResponse` JSON on stdout,
diagnostics on stderr, exit `0` once a response was printed (`2` only for an unparsable request).

## Supported verbs

| object | verb | input | data |
|---|---|---|---|
| repository | find | `task` (issue key), `ref` (external ref), `branch` (head branch), `state`: `open\|closed\|merged\|all` (default `all`), `external` (bool), `limit` (1..1000, default 30) | `{scope, viewer, query, changes[], count, limit_reached, excluded_viewer_authored, dry_run, note}` |
| repository | head | `change`: number, `https://github.com/<repo>/pull/<n>`, `owner/repo#<n>`, or a head branch name | `{scope, resolved_by, change, commits[], files[], totals, files_complete, delivery_facts, checks_present, dry_run}` |
| repository | checks | `change` (same forms) | `{scope, resolved_by, change, checks[], buckets, total, dry_run, note}` |
| integration | check | `live:true` for read-only live checks | `{ready, live, checks[], blocked[], identity, note}` |

`repository find` always adds `--repo <repo> --base <base> --state <state> --limit <limit>`; `task`/`ref` become
`--search` and `branch` becomes `--head`. The search term is passed through verbatim and echoed in
`query.search_term` (nothing is "normalised" from a URL shape). Every change also carries
`mentions_task` (title/body contains the given task key) so a coordinator can see why it matched.

`repository head` returns the current facts:

```json
{"change":{"number":14689,"url":"...","state":"OPEN","is_draft":false,
           "base":{"branch":"trunk","sha":"..."},"head":{"branch":"...","sha":"..."}},
 "totals":{"commits":3,"changed_files":2,"additions":40,"deletions":5,"files_returned":2},
 "files_complete":true,
 "delivery_facts":{"is_draft":false,"head_sha_present":true,"commit_count":3,"changed_files":2,
                   "additions":40,"deletions":5,"empty_draft_candidate":false}}
```

`empty_draft_candidate` is a fact combination (draft + zero commits + zero changed files), not a verdict: a
pull request existing is not a delivered task, and only the coordinator decides delivery from
`state`/`is_draft`/`head sha`/commit and file counts.

`repository checks` reads `gh pr checks --json name,state,bucket,link,event,workflow,description,startedAt,completedAt`,
counts `buckets` by bucket (`pass`, `fail`, `pending`, `skipping`, `cancel`), and returns an empty `checks[]`
with a note when `gh` reports "no checks reported" (a PR without CI is not an error). Check conclusions are
facts about the current head sha, not a delivery verdict.

### Change resolution

`get`/`head`/`checks` accept a number, a URL of the configured repo, `owner/repo#number`, or a head branch
name. A URL of another repo is a `scope_violation`; a head branch with no PR is `not_found`; a head branch with
more than one PR is `ambiguous_change` with the candidates listed — the adapter never picks one for you.

## Limits

`gh --limit` caps the list page. `count === limit` sets `limit_reached:true` so a truncated listing is visible
instead of silent. `files_complete` is false when `gh pr view` returned fewer files than `changedFiles`;
`totals.files_returned` and `totals.changed_files` are both reported.

## Error codes

`config_missing`, `config_invalid`, `scope_violation`, `invalid_input`, `input_missing`, `not_found`,
`ambiguous_change`, `unsupported_verb`, `provider_unavailable`, `provider_error`, `provider_timeout`,
`provider_unparseable`, `adapter_crash`, `protocol_bad_request`, `protocol_mismatch`.

## Doctor

`integration check` runs static checks (`gh --version`, repo/base shape) always, and with `live:true`:
`gh auth status`, `gh api user` login, `gh repo view <repo> --json nameWithOwner,defaultBranchRef`, and
`gh api repos/<repo>/branches/<base>`. An unusable scope is reported as a failed check inside
`{ready, live, checks[], blocked[]}` rather than as a hard error. All of these are read-only.

## Deliberate non-goals

- No `land` / merge / review / comment writes: `repository land` is not implemented and reports `unsupported_verb`
  with the supported verb list and an explicit "never merges or lands a PR" message.
- No pushes, no branch creation, no PR creation or editing.

## Runnable examples

```bash
FACTORY=skills/factory/scripts/factory-cli.ts

# changes in the configured repo, targeting the configured base
bun $FACTORY --project . repository find --json
# changes that mention a task key (search term is echoed in query.search_term)
bun $FACTORY --project . repository find --input '{"task":"TACO-79"}' --json
# external changes only (authored by someone other than the authenticated gh user)
bun $FACTORY --project . repository find --input '{"external":true,"state":"open","limit":50}' --json
# one change by number, url, owner/repo#number, or head branch
bun $FACTORY --project . repository head --input '{"change":12}' --json
bun $FACTORY --project . repository head --input '{"change":"https://github.com/owner/repo/pull/12"}' --json
bun $FACTORY --project . repository checks --input '{"change":12}' --json
# read-only live verification of this integration
bun $FACTORY --project . doctor --live --json
```
