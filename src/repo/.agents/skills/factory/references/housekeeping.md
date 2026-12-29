# Status, abandon, archive, prune

**status**: read-only; one row per open `factory/jobs/*/job.json` (id, stage, round, reviews, ticket, next action); count the hidden closed ones; mark jobs without `"toolkit": 7` read-only. **watch**: run `npx nitm-ai-assisted-dev-toolkit factory status`, and tell the user to run `… factory watch` in their own terminal.

## Abandon

Merges, pushes and reverts nothing. Not for `merged` or `abandoned` jobs; ask first if an agent may be running; respect the preview table and batch rule. `update` stage `abandoned`, `failed_stage` `null`, `abandonReason` (the user's reason, else one from the job record; don't ask). If the branch has no commits the default branch lacks, `git worktree remove` and `git branch -d` (never force); otherwise keep both. Report what was kept, ticket keys, any open request URL, and whether a preview merge remains (`git merge-base --is-ancestor <previewCommit> <DEFAULT_BRANCH>`).

## Archive and prune

`npx nitm-ai-assisted-dev-toolkit factory archive [--all] [--dry-run]` moves closed jobs (older than 7 days unless `--all`) to `factory/archive/`. `… factory prune [--all] [--abandoned]` only lists without `--yes`. With `--dry-run` (archive or prune), list only: no question, deletion, move or branch cleanup.

- Prune deletes permanently: show the list, ask once, then rerun with `--yes`. Merged jobs only unless the user wants `--abandoned`.
- For each abandoned job whose branch remains, ask once per branch before deleting it and its worktree, showing its unmerged commit count; then `git worktree remove` (no `--force`) and `git branch -D`. Never delete merged jobs' branches here; list them.
- Open jobs and feature folders are never touched. Nothing is pushed.
