# tmux Runtime Integration

Standard Factory IO runtime adapter backed by `tmux` (macOS & Linux out of the box).

## Capabilities

- `runtime` verbs: `start`, `status`, `result`, `send`, `capture`, `cancel`, `release`
- `integration` verbs: `check`
- Traits: `interactive_session`, `human_takeover`, `local_execution`

## Configuration (`.factory/factory.yaml` or `.factory/local.yaml`)

```yaml
bind:
  runtime: tmux
integrations:
  tmux:
    session: factory-my-project
    targets:
      - id: local
        host: local
    options:
      development:
        interactive: true
```

## Security & Isolation Invariants

- All `tmux` commands execute via direct argv arrays (`Bun.spawn`), never shell string interpolation.
- Task runs on local targets enforce isolated linked `wt` / `git worktree` placement (refusing the primary checkout).
- Per-run state lives under `<root>/.factory-state/tmux/<run.id>/` (`record.json`, `prompt.txt`, `report.json`, atomic `lifecycle.lock/`).
- `cancel` and `release` only close the owned pane/window and never kill an unrelated shared tmux session.
