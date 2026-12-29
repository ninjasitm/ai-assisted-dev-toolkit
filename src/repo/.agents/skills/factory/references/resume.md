# Resume and recovery

Run `nitm factory transition` op `resume` first; it returns `userInput` (saved answers) and `nextAction`; read pending `decisions` from `job.json`. Handle those first; never publish a question again once answered. Then compare the record with the repository, say what changed, and use the table below.

- No record yet but a `job.json` with `"toolkit": 7`: `adopt` once. Any other `job.json` is not run: print its stage and change nothing.
- `merged`, `abandoned` or archived: say so and stop; a merged job's pending acceptance is still asked.
- A `route` of `supplied_task` or `fix_maintenance` is not a job: offer the direct loop or abandon.
- Keep the recorded route and ask nothing again. New text that changes outcome or scope: before the build, reopen [intake](intake.md); after, [rework](rework.md).
- A stopped job (`needs-human`, no `substate`) moves only after Try again ([stuck](engine.md#stuck)).
- A missing `spec.md` (spec route) or `plan.md`: redo that stage and say why.

An `uncommitted` field in the `resume` result lists unsaved files in the build location: before building or dispatching, find out who owns them; ask if unsure.

## Existing build location

Before reusing it or dispatching into it: `git -C <path> branch --show-current` is `factory/<id>`, and `git -C <path> status --porcelain` is empty or every change is adopted by a rework note. Otherwise run nothing; show the changes and ask the user to commit them or hand them over with a rework.

## Where to continue

| Stage | Continue with |
| --- | --- |
| `spec`, `plan` | a pending PRD confirmation at `spec` first; then rerun the planner ([spec-plan](spec-plan.md)) |
| `awaiting-spec`, `awaiting-plan` | check the current file again, then ask |
| `build` | [build](build.md): a current approach check first; then, in order: a `rework-<k>.md` newer than `build.md` → builder in `rework` mode; `READY` → D; parked → [lanes](lanes.md#parked-tasks); otherwise rerun the builder |
| `review` | keep reports for the current `reviewedSha`; dispatch only the missing lenses; D must be current first |
| `approve` | current D, then the approver |
| `awaiting-human` | an approval already recorded: go on with [merge](merge.md), do not ask again; otherwise current D, then show the same handoff from `qa.md` and [ask](merge.md) again |
| `needs-human`, `substate` `preview` | [preview table](preview-merge.md#preview-state) |
| `needs-human` otherwise | show the recorded reason (`decision.md`, `build.md`, `merge-conflict.md`, `bootstrap.md`); offer rework, abandon, or a retry of `failed_stage` |

A merge found in progress (`MERGE_HEAD`), or copies already in `main-copies/` before a merge: leave both as they are and ask the user. Never repeat work whose agent may still be running (a timeout, or a `launched` lane row): ask the user to confirm it stopped. A `review` or `approve` stop for a missing independent reviewer resumes only when the user says one is available. A repair already committed (`READY` newer than a `CHANGES` report) goes to D and the next round, not a second repair.
