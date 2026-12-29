# Rework

`/nitm:factory rework <job-id> <note>`: allowed at `awaiting-human`, `needs-human`, or a preview row that allows it, with the build location present and no agent possibly still running. A stopped job: publish `stuck` and wait for the user's explicit Try again; this command is not one. In a preview batch, refuse while a shared step is pending.

1. **Classify first.** A fresh reviewer (`roles/check.md`, letter R) gets the goals, spec, plan, latest `build.md` and the note. Without an original request, ask for it. Save as `rework-classification-<b>.md` with `Starts at round <round+1>`.
2. `repair`, with nothing marked for the user, goes to step 4. Otherwise ask: spec change, plan change, intent change (reopen [intake](intake.md)) or leave it. A change to outcome or scope allows only the last two.
3. For a spec or plan change, also save the note verbatim as `spec-<k>.md` or `plan-<k>.md`. A plan-only job switching to spec sets both `route` (`adjustment`, `other` or `full_feature`) and `spec_route` `spec`.
4. **Record the rework before anything else**, so a resume knows it is pending: save `rework-<k>.md` (`Starts at round N.` then the note verbatim; never overwrite a numbered file) and keep the old `decision.md` as `decision-<round>.md`. In one `update`: `round` N, `reviews` `{}`, stage `build` (or `spec`/`plan` for a change), clear `substate` and `preview*` fields, appending `{round, previewCommit, previewRunning}` to `previewHistory`.
   For a change, now run [spec-plan](spec-plan.md) from there, with `planner` writing in the **build location's** feature folder (the engine reads documents from `worktree_path`), so every check and confirmation is of that copy. The confirmations are required again. Commit those docs by exact path afterwards, never `qa.md` with them.
5. Rerun the worktree bootstrap, redo C if the plan or approach changed, run `implementer` in `rework` mode, then D and review round N. The three-round budget restarts.
