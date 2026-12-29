# Parallel builders and parked tasks

## Parallel builders

For broad work with independent units (settled inputs, disjoint literal paths, a named check each). One integration owner (`implementer`, mode build) alone writes `qa.md`, `tasks.md`, `build.md` and commits; lane builders write only their paths, never stage or commit, start no server and reply with paths changed and checks with exit codes. Lanes use no ports, databases or fixtures; the owner runs those checks after all lanes stop.

- Before each batch, record in `round-<N>/lanes-<w>.md` one row per builder: a fresh token, its paths, any already-dirty files (blob id, mode, index state), status `launched` → `returned` → `done` (or `stopped`). Give each builder its token; accept only replies that carry it. Before dispatch, verify adopted dirty paths against the recorded blob, mode and index state; park unknown or changed baselines.
- A `launched` row without a reply may still be writing: hold its paths, finish the rest, then stick. Only the user's confirmation that it stopped frees them, and its partial work stays untouched until a rework note adopts it.
- A change outside a unit's paths parks the unit.
- The owner commits one unit at a time, all with `git --literal-pathspecs`: stage its paths and save `diff --cached --binary --full-index -- <paths>` (not empty); run its check with `diff -- <paths>` empty before and after; the staged patch must be unchanged; `commit -m <subject> -- <paths>`; then `diff HEAD~1 HEAD --binary --full-index -- <paths>` must equal the saved patch byte for byte and `show --name-only --format= HEAD` list only those paths. Then tick `tasks.md`. On a mismatch park it; undo nothing.
- After the last unit the owner runs the shared checks and QA once and writes `build.md`.

## Parked tasks

A `build.md` with `STATUS: BLOCKED` and `## Parked items` records is worked, not retried whole. Any malformed record, or `READY` with a parked section, is stuck. Classify each with the [autonomous-mode](../../autonomous-mode/SKILL.md) blocker classes; only a technical unknown is `technical`.

- `human-only` items and their dependents wait for the user.
- Each `technical` task may get one read-only `oracle` question per rework cycle (none without a read-only Oracle). Record it first under `## Oracle advice` in `build.md`: `- T3 | key: <ids of the cited files' blobs> | state: asked`. The answer is `RESOLVED` with in-scope evidence, or `INCONCLUSIVE`. It is advice: it approves nothing and changes no goal. A row left `asked` by a lost session is inconclusive.
- For `RESOLVED` tasks whose cited files are unchanged, send `implementer` once in `guided` mode (mark `dispatched` first); dependents only after their prerequisites are committed.
- When nothing more can move: list each parked item and the user's exact next step under `## Needs you`, print it, stick. The user resolves through `/nitm:factory rework <id> <note>`, which also renews the Oracle allowance.
