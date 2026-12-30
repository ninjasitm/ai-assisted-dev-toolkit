# Review and approval

## Round N (N starts at 1)

1. `update` stage `review`, `round`, `lenses` (`<FACTORY_REVIEW_LENSES>`), `reviews` (each `pending`), `reviewedSha` = the branch HEAD.
2. Dispatch `code` and `security` together, each a fresh reviewer. Then `ux`/`ui` if configured: after those reports, so builds don't clobber their dev servers.
3. Save each reply as `round-<N>/review-<lens>.md` (first line `VERDICT: PASS` or `VERDICT: CHANGES`); `update` `reviews` with `PASS`, `CHANGES` or `BLOCKED` (no reviewer, or invalid twice: stuck with `failed_stage` `review`).
4. If the branch moved from `reviewedSha`, redo D, then start the round again.

Then, first match:

- A `Not verified:` item: no repair; stuck.
- Any `CHANGES`, fewer than three rounds in this cycle: repair, D, next round. Repair is `implementer` in `repair` mode with all findings; purely visual fixes may go to `designer`, combined UI and UX to `frontend-developer`, anything with a security finding stays on `implementer`. A UI builder never reviews its own round.
- `CHANGES` on the third round: write `decision.md` starting `VERDICT: ESCALATE` with the open items; stuck.
- All `PASS`: approve.

A cycle starts with the job or the latest rework.

## Approver

1. `update` stage `approve`. Commit state must be clean; `qa.md` is committed.
2. Make a `verification` ref of `qa.md` (`--root` the build location, `--revision <reviewedSha>`) and run `completion` (automated rows passing; `human` rows may still be pending), stating whether the docs this change needs were updated.
3. Dispatch a fresh reviewer (`roles/approve.md`). Save its reply as `decision.md`, adding line 2 `Round: <N>` and line 3 `Tested commit: <sha from qa.md, or none>`.
4. `ESCALATE`: stuck, with its reason. An invalid reply twice: stuck, `failed_stage` `approve`. In a `/nitm:autonomously` run: follow the `autonomous-mode` skill's `run.md` and publish `approval` instead.
5. `APPROVE`: the rule for `auto` mode, and before every preview, record it with `approver`. Then continue at [merge](merge.md), or with [preview](preview-merge.md) active, go there.
