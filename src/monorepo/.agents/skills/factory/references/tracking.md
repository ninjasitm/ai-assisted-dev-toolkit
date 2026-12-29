# Tickets

Only with `tracking` `tracked` (propose it when the plan is `large` and `AGENTS.md` names a tracker). Use the project's `issue-tracker` skill; without one, ask. Ticket results never prove delivery, approval or acceptance.

After plan confirmation, before the build:

1. Settle the names for In Progress, In Review and Done (`tracker_states`; ask only if unclear).
2. Show the exact preview (parent, one ticket per `tasks.md` line without a key, titles, types, points, blockers) and ask: create, change, or no tracking. Plan confirmation is not this consent; a changed preview needs it again. Reconcile existing tickets with `nitm tracker preview`.
3. Create only what was shown, writing ` — <KEY>` onto each line as it is made (a rerun skips keyed lines); set `issue_key` and `issue_url` as the tracker returned them.
4. Only for a key like `ABC-123`: an unkeyed folder is renamed to `<KEY>-<slug>/` with `mv` (not `git mv`), only if the destination is free and nothing there is staged; plan-only moves just `plan.md` and `tasks.md`. `update` `feature_dir`. References like `owner/repo#123` keep `<slug>/`. If the default branch tracks files under the old folder, move each with `git mv` in the worktree's docs commit; never commit a deletion without its counterpart.

If creation fails, stay at `awaiting-plan`, report what exists, record `tracker_errors`. Later, move parent and subtasks: build or rework → In Progress; review → In Review; merged → Done (the rule for `auto` mode: after the merge, on `/nitm:factory approve`). A failed transition is recorded and never blocks. Leave tickets alone on abandon or a stop.
