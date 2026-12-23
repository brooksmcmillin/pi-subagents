# Maintaining the pi-subagents fork

The [weekly workflow](../.github/workflows/upstream-sync.yml) proposes `nicobailon:main` into `brooksmcmillin:main`. Its PR head moves. Record the exact upstream SHA under review rather than relying on the opening description. Do not push resolutions to upstream.

## Prepare an integration

Check `git remote -v` first: `origin` must fetch and push `github.com/brooksmcmillin/pi-subagents`, and `upstream` must fetch `github.com/nicobailon/pi-subagents`. Optional once per clone (affects all its worktrees):

```sh
git config --local remote.pushDefault origin
git config --local rerere.autoupdate false
git config --local rerere.enabled true
git config --local merge.conflictStyle zdiff3
```

For a conflict or a sync needing fork changes, run `scripts/prepare-upstream-sync` from the fork root. It checks the remotes, fetches both main branches and prints the fork, upstream and merge-base SHAs. Compare the printed upstream SHA with the intended sync before proceeding. The helper lists overlapping paths and selected review-sensitive upstream files, not a complete risk assessment.

Unless already integrated, it creates `sync/upstream-<12-character SHA>` under `~/.worktrees/brooksmcmillin/pi-subagents/sync-<12-character SHA>` from the pinned fork commit and attempts an uncommitted merge. It never pushes or reuses a branch or directory. Change into the printed worktree and set `tip=$(git rev-parse MERGE_HEAD)` there before committing.

If the merge conflicts, continue in that worktree. Inspect `git status`, `git rerere diff`, `git diff` and `git diff --cached`; review reused resolutions before staging individual files. Use `git merge --abort` there to abandon a pending merge. Inspect both sides from `git merge-base HEAD "$tip"`, especially workflow permissions, publication, dependencies, install scripts, agent instructions and tool declarations. Review before installing or running merged code.

## What to preserve, even on a clean merge

Use [VISION.md](../VISION.md) to judge differences. If upstream now covers a behavior, verify it with the regression before retiring the fork implementation. Generate the actual patch inventory after committing with `git diff --no-renames --name-status "$tip" HEAD`, not a diff against the previous fork tip.

| Behavior and reason | Implementation | Regression |
| --- | --- | --- |
| Reviewers can inspect a selected repo without gaining write tools | `src/extension/inspection-shell.ts` | `test/unit/inspection-shell.test.ts` |
| Report-only correction must not overwrite published evidence | `src/runs/shared/report-correction.ts` | `test/unit/report-correction.test.ts`, `test/integration/workflow-result-publication.test.ts` |
| Invalid structured results require explicit recovery, not optimistic completion | `src/runs/shared/structured-output.ts` | `test/unit/structured-output-recovery-contract.test.ts` |
| Parents can discover scoped capabilities without exposing agent prompts | `src/agents/agent-management.ts` | `test/unit/agent-management.test.ts` |
| Rex should not signal completion while delegated work remains | `src/integrations/program-status.ts` | `test/unit/program-status.test.ts` |
| Coalesce ordinary review notices without losing delivery | `src/runs/background/notify.ts` | `test/integration/intercom-result-delivery.test.ts`, `test/unit/session-liveness-delivery.test.ts` |
| Keep workflow guidance consistent with callable tools and prompt budgets | `docs/workflows.md` | `npm run check:workflow-guidance`, `npm run check:budgets` |
| Child launches must resolve the installed host | `runner-peer-preload.mjs` | `test/unit/host-peer-runtime-imports.test.ts` and native host CI |

## Validate and land

Review the staged diff. Using Node 24 in the integration root, run `npm ci --ignore-scripts`, which the optional pre-commit hook needs. Then commit the merge locally, preserving both parents, before running tests. Mutation snapshots run Git for every changed file, so an uncommitted merge can time out unrelated tests. Commit any fixes before rerunning the check, and do not push until it passes or you have explained every failure.

Run `scripts/check-upstream-sync` with Node 24. Both helpers refuse inherited Git repository, index, object-store or config overrides such as `GIT_INDEX_FILE`. The check also refuses unresolved conflicts and uncommitted or untracked files, exercises the preparation helper against disposable local repositories, then runs `npm run typecheck`, `npm run lint` and `npm run test:all`. The last runs unit and integration suites, including the focused guidance and budget tests; `npm test` alone omits integration. Check skips and failures. Local checks do not replace the platform and host jobs in [CI](../.github/workflows/test.yml).

Push only the integration branch to the fork and target fork `main`. Recheck the original sync PR head for newer commits. Use a merge commit, not squash or rebase. After delivery, fetch fork `main` and verify `git merge-base --is-ancestor "$tip" origin/main` before treating that revision as integrated.

Record fork changes in [FORK_CHANGELOG.md](../FORK_CHANGELOG.md), leaving upstream release history alone. Prefer sibling files for independent fork regressions; keep changes to existing assertions and fixtures with their consumers.
