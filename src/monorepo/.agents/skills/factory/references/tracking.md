# Tickets

For `tracking` `tracked` or an existing `issue_key` or `issue_url` (even when untracked). Propose tracking when the plan is `large` and `AGENTS.md` names a tracker. Use the project's `issue-tracker` skill; without one, ask. Ticket results never prove delivery, approval or acceptance.

For `tracked` jobs, after plan confirmation, before the build:

1. Settle the names for In Progress, In Review and Done (`tracker_states`; ask only if unclear).
2. Show the exact preview (parent, one ticket per `tasks.md` line without a key, titles, types, points, blockers) and ask: create, change, or no tracking. Plan confirmation is not this consent; a changed preview needs it again. Reconcile existing tickets with `nitm tracker preview`.
3. Create only what was shown, writing ` — <KEY>` onto each line as it is made (a rerun skips keyed lines); set `issue_key` and `issue_url` as the tracker returned them.
4. Only for a key like `ABC-123`: an unkeyed folder is renamed to `<KEY>-<slug>/` with `mv` (not `git mv`), only if the destination is free and nothing there is staged; plan-only moves just `plan.md` and `tasks.md`. `update` `feature_dir`. References like `owner/repo#123` keep `<slug>/`. If the default branch tracks files under the old folder, move each with `git mv` in the worktree's docs commit; never commit a deletion without its counterpart.

If creation fails, stay at `awaiting-plan`, report what exists, record `tracker_errors`. For any job with existing tickets, follow AGENTS.md Consent: comment on or change the status of only tickets covering the current work in the same turn at start, merge, release or blockage; comment when blocked or on partial progress. Move each relevant ticket to In Progress at build or rework, In Review at review, and Done only when all the ticket’s tasks and the project’s definition of done are met; a development-branch merge is not a release. If done is undefined, leave the last clear state and say so. Report forbidden or failed updates and ask; record failures, which never block work. On abandon, do not change status; on a stop, leave tickets alone unless blocked, when a comment is due.
