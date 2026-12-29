# Implement

You orchestrate: derive acceptance criteria from the supplied task, delegate the build, get an independent review, verify the evidence yourself and decide. Only you accept work, and only through this loop. Accepting does not commit; the calling flow decides that.

## Orchestrator Checkpoint

> **🛑 Before starting:** every task or fix runs the delivery loop below. Dispatch the builder directly, with no planning skill and no spec or plan first. Split work per [Split Before Dispatch](../rules-snippets/subagent-workflow.md#split-before-dispatch) and dispatch all ready tasks with disjoint write sets as one batch (`dispatching-parallel-agents`); each runs its own loop.
> Nontrivial ad-hoc code changes outside these commands follow the same loop. Context-heavy nontrivial work may be built directly, but acceptance still needs an independent reviewer; without one it is BLOCKED. Trivial changes (typos, one-line edits) stay outside this loop.

## Roles

| Role | Agent | Limits |
| --- | --- | --- |
| Orchestrator | this session | Derives criteria, dispatches, verifies, decides; alone accepts and ticks |
| Builder | `fixer` or `implementer` (bounded), `feature-builder` (complex) | Reproduces, builds, repairs, reports. Never authors a plan or approach note or approves its own work; its own reviews do not count |
| Reviewer | `reviewer`, or any read-only agent with the reviewer brief | Never edits |
| Oracle | `oracle` | Read-only steering only: advice and goal-fit checks A, B, and C ([fit-review](../rules-snippets/fit-review.md)). Never runs D, code review or a post-build check, never approves a gate, expansion, publication or merge. Never authors or edits a plan, approach note, or code, and never builds. Its feedback is guidance. It may recommend considering a justified in-goal expansion; that recommendation is a planner revision request under the Expansion rule in fit-review and never authorizes scope. |
| Planner | `planner` | Authors and revises any plan or approach note. Plan changes go back through check B and user confirmation. Never edits code |

## Delivery Loop

`build → verify → review → decide`, repeating until **accept**, **blocked** or **needs user decision**. No other exit and no round limit.

### 1. Task, checks and baseline (orchestrator)

- The supplied task (request, task line or fix description) is the requirement; pass its text unchanged to builder and reviewer. Explicit user amendments and answers given during the loop are part of the requirement: record each as a dated entry beside the original and pass both.
- One criterion per requirement (`AC-1`, `AC-2`, …), none the task does not state.
- Each AC names real checks, discovered from manifests (`package.json`, `Makefile`, …), CI config, README and `AGENTS.md`. Docs criteria may be checked by reading the file and quoting it. Write the QA plan (exact command or fixture, expected result) before the build: see [Functional QA](#functional-qa).
- A required check that cannot be discovered or run is a gap, never a pass. It blocks acceptance of the affected task and of any aggregate run that needs it. Ask for the command as one targeted question and keep it in the progress report. Independent tasks continue.
- Ask only when two readings lead to different code or a needed fact is missing: one targeted question with options. It blocks only that task and its dependents ([Autonomous Execution and Blockers](../rules-snippets/subagent-workflow.md)). If the whole request is unclear, stop and ask before any build.
- Take a baseline snapshot once, before any build, in a temporary directory outside the repo: `git rev-parse HEAD`; `git status --porcelain`; `git diff --binary HEAD` (reference only, never subtracted); and copies of every dirty tracked and untracked file under `<tmp>/baseline/files/<path>`. Exclude credentials; keep sensitive evidence private and record references only. If safe comparison is impossible, block affected acceptance.
- Changing a preexisting untracked file needs the user's agreement first.

### 2. Build or repair (builder)

**Approach goal-fit check C (before a task's first build).** C and D apply only with an accepted spec or plan; otherwise skip them.


1. Reuse the planner's approach note when current (names the confirmed plan and current dependencies, nothing changed since). Otherwise dispatch the planner separately for a note only, returned as text: planned files, approach, QA plan, and either focused lanes (owned files, dependencies, exact focused check) or a one-builder reason. It adds no acceptance criteria, approval stage, or plan file. The planner writes no spec or plan and makes no edits.
2. Run goal-fit check C with its brief (read and follow [fit-review](../rules-snippets/fit-review.md)) on the note, with the task and amendments, the whole feature's summary and goals, and the ACs. Oracle when it is available read-only, otherwise a fresh reviewer. The planner's self-review does not count. Reuse skips only the planner dispatch.
3. Where C applies, only the explicit `VERDICT: PASS` releases the round-1 build. A pending expansion is a `CHANGES` until the planner's revision is checked again. Any finding marked `requires user decision; do not auto-repair` makes this task and its dependents needs-decision. Otherwise the planner revises the note and C runs again. Never reuse after a `CHANGES`; reuse a PASS only under the fit-review freshness rule. No independent checker: this task is `BLOCKED`.

**Round 1 (build):** once C passes or is skipped, dispatch every ready lane with disjoint write sets together, one builder per lane, routed by domain. Give each: its writable paths, its AC ids, the settled contracts it consumes, its focused check, the base commit, the baseline's changed paths (the list only; never overwrite or stage them), the approved approach note for its lane (only where C applied), and the task text verbatim as context. Do not hand every builder the whole AC suite. A serial host runs lanes in order and says so; a host with no dispatch reports each independent gate as awaiting review.

The builder:

- Writes a failing test first (for a bug, one reproducing it) and watches it fail for the right reason, then the minimal change, then refactors. Keeps the diff small.
- Leaves all changes uncommitted and unstaged, including new files.
- Reports only its lane ACs as `pass` with command and result or `not verified` with reason, its automated QA checks (command, expected, observed; a necessary test that cannot be written), and every changed and new file.
- Reports `BLOCKED` with the decision needed if the task cannot be built as written.

**Later rounds (repair):** send only the open items (blocking review findings, ACs not `pass`, checks failed or not run) to the same root-cause owner, who fixes each or says why it should stand, without expanding scope. Parallel repairs only with disjoint paths and no shared root cause. No new owner until the prior one is done or stopped. Reconcile changed paths and evidence before dependent repairs, review or final checks.

**Implementation review D (where C and D apply).** After the build and after each repair, a fresh independent reviewer, never Oracle, must return `VERDICT: PASS` for D ([fit-review](../rules-snippets/fit-review.md)) before verification. Follow fit-review's decision and repair rules: a finding that needs a user decision is asked, not repaired; otherwise `CHANGES` goes back to step 2. For `/nitm:implement-feature`, D runs at aggregate review, not per task.

### 3. Verify (orchestrator)

Every round, run every check and automated QA check covering an AC on the current tree, including cited `covered` tests. The builder's report is a lead, not evidence. Record each AC `pass` with command and result, or `not verified`/`fail` with reason. Human checks go to the handoff.

Repairs and tasks run their own ACs' checks. After all writers are reconciled, run the project's full required regression checks once (suite, lint, typecheck, build, where defined). Never invent commands. A failed required check is a repair; one that does not exist or cannot run is BLOCKED.

### 4. Review (reviewer, read-only)

Every round after verify, dispatch the reviewer with the task and amendments, ACs, this round's results, base commit and baseline. It reviews the whole task by content:

- clean-at-baseline tracked file: `git diff --binary HEAD -- <file>`
- dirty-at-baseline or preexisting untracked (only if agreed) file: compare with the saved copy
- new untracked file: read each one in full

The reviewer does not edit, format, stage or commit. Its first line is exactly `VERDICT: PASS` or `VERDICT: CHANGES`. `CHANGES` needs blocking items with `file:line`, problem and fix. Blocking: incorrectness, failing check, requirement without test or evidence, clear convention break; taste is non-blocking. It checks every requirement, not only the diff, and:

- **QA rows:** an automated check without a `pass` from this tree, a missing necessary automated check, `covered` without a cited test, or `na` without a reason blocks. A pending human check is not its blocker.
- **Scope drift:** a change no requirement needs blocks unless it confirms a necessary implementation detail and says why. Goals are the original supplied task plus the user amendments recorded in step 1; no spec or plan is assumed. Simplicity notes stay non-blocking.

### 5. Decide (orchestrator)

- **Repair (back to step 2):** `VERDICT: CHANGES`, an AC `not verified` or `fail`, a required or QA check failed or unrun, or a writable necessary test missing. Send the open items back to the same root-cause owner (step 2, Later rounds), then steps 3–5 again.
- **Accept (exit):** this round's review is `VERDICT: PASS`; an independent reviewer produced the verdict; every requirement's AC is `pass` with evidence from this round; every required and automated QA check ran and passed; no builder `BLOCKED`; every human check has `PASS` and the user's explicit `accept` for the tested tree. Report `ACCEPTED` with evidence. A review PASS alone never accepts.
- **Blocked (exit for the affected work):** builder `BLOCKED`, an undiscoverable check, an unwritable necessary test, or no independent reviewer. Report `BLOCKED` with what would unblock it. Never mark blocked work accepted. Work that depends on it stops; independent authorized work with its own checks and reviewer continues. Without an independent reviewer nothing is accepted, but discovery and builds that do not need acceptance may continue and be reported as awaiting review. Stop the run only when no authorized work remains or a mandatory approval, security, or permission gate applies.
- **Needs user decision (exit for the affected work):** only the user can settle it, supply the credential, data or environment, or answer a human check (reason `awaiting human QA`, with the handoff). Stop work on that task and its dependents, report `NOT ACCEPTED: needs decision` with the question, and continue other work.

A `not verified` result loops back to repair only when the missing piece is code or test work the builder can do; if it waits on the user or environment, it is needs-decision.

**Evidence freshness.** Any edit after verify or review, by anyone, invalidates the evidence it affects: rerun the checks covering those ACs and re-review the changed diff. Reuse evidence that the edit cannot affect. If unsure whether an edit affects a check, treat it as affected. Do not rerun everything for an unrelated edit.

### Commit (only when the calling flow asks)

The loop never commits by itself. The calling command decides whether accepted work is committed, and only if the user has not asked otherwise. Pending human QA blocks acceptance, completion, and merge of the affected work; it neither grants nor removes a commit or push that the calling flow or an explicit checkpoint authorizes. When it does commit:

- The coordinator is the sole owner of the index, the commits, and the task ticks. Workers never stage, commit, or tick. A commit needs the calling flow's authorization and an accepted task; integration writes run one at a time.
- Take changed paths from all the task's reconciled lane reports and check each against the baseline.
- Check each git command's exit status first; a failure parks the commit and is never read as an empty result. Before staging, the index must be empty: `git diff --cached --name-only` exits 0 and prints nothing. Otherwise park the commit as blocked and report those foreign paths. Do not clear, unstage, or restage them.
- Stage accepted paths by name, never `git add -A` or a preexisting or foreign change. Then `git diff --cached --name-only` must list exactly the accepted paths, and `git diff --cached --binary` must contain only the accepted changes (compare with the reviewed diff and baseline copies, so a preexisting hunk in a shared file is caught). On mismatch park the commit, leave the index, report. Commit only after both checks pass.
- Skip the commit when nothing is staged; no empty commits or per-repair commits.

### Limits

- No independent reviewer means nothing is accepted: you may report your own evidence, but a self-review is never presented as an independent review. This does not stop independent discovery or build.
- Mandatory approval, security, and permission gates are never bypassed. They apply to the affected work, or to the whole run when the gate is global.
- These gates are prompt instructions, not host enforcement; this prompt does not guarantee automatic resume.

## Functional QA

Evidence means the changed behavior works. A process that starts, a page that loads, or a passing build is not evidence.

**Checks per AC.** Every AC gets every feasible automated check. A human check never replaces one.

- `local`: observable behavior (UI, API, CLI, library). Run it with documented commands and fixtures: happy path, the error path that matters, and a regression check, in proportion to risk.
- `covered`: an existing E2E or functional test already exercises it at the needed depth. Cite file and name and run it; no duplicate manual check.
- `na`: no observable behavior (docs only). State why.

**Human validation.** Add a `human` check to an AC when a person must judge it: a new user-facing flow, or a judgement no safe automated check settles. It is not required for every change. Optional extras are limitations with a reason and never block.

**Record every run:** exact command, expected, observed, and `pass`, `fail`, `not run: <reason>` or `NA: <reason>`.

**Gaps.** A missing necessary test blocks the AC: the builder writes it, else `BLOCKED`. A missing credential, seed data or safe environment is never a pass: ask one question, record `not run`, defer (pending, not a repair).

**Safety.** Local isolated fixtures and documented test accounts only. Without authorization: no production, external services, real user data, destructive commands or external side effects. Start only the local processes a check needs. Stop the ones the agent started, and leave existing servers running. Never weaken authentication, disable a check or add a bypass. Credentials stay in the local secret store, never in snapshots, progress records or handoffs.

**Identity and freshness.** Evidence is tied to its commit and, for uncommitted work, a QA-time snapshot. The baseline (step 1) stays exactly as it was taken before the build. It is not the QA identity. At QA and handoff time, capture the current task-scoped diff and the contents of every new file, save them in the progress record and reference them from the QA record. Exclude credentials; keep sensitive evidence private and record references only. If safe comparison is impossible, block affected acceptance. Resume compares the current scope with the QA-time snapshot before reusing any evidence. An edit, even uncommitted, to a file a check runs or covers invalidates it; an affected human check gets a new handoff.

**Human handoff.** Use the native question tool once no independent authorized work remains or a gate needs the answer; otherwise ask in chat then. If the user is away, save the handoff in the progress record (or existing `qa.md`) and continue other work. The absence of an answer is never signoff; pending work is not accepted, completed, or merged. Commits and pushes follow the calling command's existing policy and any explicit checkpoint. List, in order:

1. Tested tree: branch, `git rev-parse --short HEAD`, snapshot reference if uncommitted, and the AC or flow.
2. Setup and start commands, URL or port, test accounts named but never written out.
3. Seeded prerequisites.
4. Numbered actions with expected outcomes.
5. What you already tested, with results, and what needs the user.
6. Safe cleanup.
7. Per case:

   ```
   QA-<n>: PASS | FAIL | not run
   Actual or error evidence: <what you saw>
   Acceptance: accept | reject | defer
   ```

Acceptance needs both a `PASS` result and an explicit `accept` for the tree the handoff named. `not run` with `accept` stays pending; `defer` stays pending; `FAIL` or `reject` means repair, a new run and a new handoff. The orchestrator never signs off for the user. Resume restores the exact pending handoff.

## Your Task

1. **Analyze** files, dependencies and each task's write set. At the start and after each reconciled batch, dispatch every dependency-ready task with disjoint scope and settled inputs. `[P]` markers, when present, are optional hints to verify; their absence never makes a task sequential. Sequential: shared writable path or dependency on another's output. A task whose write set is unknown or undeclared runs serially until its changed-file list shows its scope. An unsplittable fixture, generated output or migration has one owner.
2. **Run the loop** per task in dependency order, scheduled with `autonomous-mode`: run every ready authorized task, get read-only Oracle guidance once per technical unknown, park only the blocked task and its dependents, queue human-only items for the end. A single trivial task loads it at its first blocker. No spec, plan or task file is created; check C still gates each first build where it applies.
3. **Track:** tick a task only after you accept it. A run with a parked mandatory item is not finished. Save each lane's handle, writable paths, and status in the existing progress record (task list or conversation), with no new record format. On resume, reread the task and inspect the tree; do not re-dispatch a lane's writer until the prior writer is known stopped or done.

Follow `AGENTS.md`, keep changes atomic, update docs, and use conventional commit messages when a commit is requested.
