# Build

## Location (worktree; [in place](in-place.md) only if asked)

1. With `tracking` `tracked`, do [tracking](tracking.md) first.
2. `git worktree add .worktrees/<id> -b factory/<id> <DEFAULT_BRANCH>` (keep `.worktrees/` ignored). If the branch already exists: `git worktree add .worktrees/<id> factory/<id>`. Reuse an existing one only as [resume](resume.md#existing-build-location) allows.
3. Copy `spec.md` (spec route), `plan.md`, `tasks.md`, every mockup or attachment they link and, only if this job uses them, its PRD and the `docs/roadmap.*` pair into the same paths in the worktree. Note their digests and the main `HEAD` in `build.md`: if a main copy changes later, stop and overwrite neither side.
4. Only now `update` `branch`, `worktree_path` (absolute), stage `build`. (The engine reads documents from `worktree_path`; set early, it voids the confirmations.)
5. Run each command line of `factory/worktree-bootstrap.md` in the worktree with `FACTORY_JOB_ID`, `FACTORY_PORT_BUILDER`, `FACTORY_WORKTREE`, `FACTORY_MAIN_CHECKOUT` set. First compare a SHA-256 over those lines and the scripts, hooks and lockfiles they run with the recorded `bootstrapDigest`; record it the first time. If changed or indeterminate, run nothing until the user approves. A failing step: write `bootstrap.md` (step, exit, output tail), stop as `needs-human`.
6. Commit the feature docs on the branch: `git add -- <those exact paths>`, then `git commit --only -m "docs: feature docs for <id>" -- <paths>`. If the index already holds anything else, stop.

## Approach check (C)

Before any code: `oracle` or a fresh reviewer checks the plan's approach note (`roles/check.md`). Save as `factory/jobs/<id>/round-<N>/approach-fit-<j>.md`, never overwriting, then `approach`. A repairable `CHANGES` goes to `planner`; a user decision stops the job. If the repair changes the plan or spec, it needs a fresh A/B `PASS` and the user's confirmation again, then C. A repair that changes nothing, or the same finding again, is BLOCKED. Redo C whenever the plan, spec or goals change.

## Build

Dispatch `implementer` (`roles/build.md`, mode `build`). Its final reply ends the dispatch; a `build.md` on disk alone does not. First line of `build.md`:

- `STATUS: READY` (with no `## Parked items`): run D.
- `STATUS: BLOCKED` with parked items: [lanes](lanes.md#parked-tasks).
- Anything else: stuck.

## Post-build check (D), before every review round

A fresh reviewer (`roles/check.md`, never `oracle`) checks the build location's changes, uncommitted and new files included, against goals, spec and plan. Save as `round-<N>/post-build-fit-<j>.md`. It counts only while what it names (`HEAD`, changes, plan, spec, goals) is unchanged; redo it when `HEAD` moves.

- `PASS`: [review](review.md).
- Repairable `CHANGES`: `implementer` in `repair` mode with the findings, then D again. A repair that changes nothing, or the same finding again, is stuck.
- A user decision, or an expansion of the plan: stuck; the user routes it with `/nitm:factory rework`.
