# Fork changelog

Record fork-only changes here going forward. See [upstream release notes](CHANGELOG.md) for imported changes and the [maintenance guide](docs/fork-maintenance.md) for the behavior to verify during a sync.

## Unreleased

- Wake parent sessions after 30 minutes of native child inactivity instead of every 30 minutes of runtime.
- Add local helpers to prepare a pinned upstream merge, flag overlapping changes and run validation.
- Require a committed merge before `scripts/check-upstream-sync` runs, avoiding false test timeouts from uncommitted files.
- Document how to integrate upstream `main` and check fork-specific behavior before delivery.
- Keep `subagent_agents({ capabilities: true })`, `subagent_report_correct` and stricter pane dismissal checks after upstream 0.91.0 removed or simplified the code around them.
