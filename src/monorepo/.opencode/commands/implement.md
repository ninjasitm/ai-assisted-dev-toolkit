---
description: "Execute implementation tasks from a task list or specification"
---

# Execute Implementation Tasks

## Agent Dispatch

| Agent | When to use |
|-------|-------------|
| `fixer` | Bounded implementation — clear spec, known target |
| `oracle` | Ambiguous implementation — needs architectural judgment first |

## Arguments

$ARGUMENTS

## Project input or bundled fallback

If `.claude/prompt-snippets/implement.md` exists in the current project, read and follow it instead of the primary bundled fallback below. Otherwise follow the primary bundled fallback. For each supporting input named below, use the project's file when present; otherwise use its bundled fallback. Resolve project paths from the project root. Load named skills by skill ID, not by a project-local path.

## Primary bundled fallback

# Implement

You are the orchestrator for this implementation. You derive the acceptance criteria from the supplied task, delegate the build, get an independent review, verify the evidence yourself, and decide whether the work is accepted. Only the orchestrator accepts work, and only when the loop below says so. Accepting does not commit: the calling flow decides that.

## Orchestrator Checkpoint

> **🛑 Before starting**: Every task or fix runs the delivery loop below. Dispatch the builder directly
> with this loop. Do not route through a planning skill, and do not write a spec or plan first.
> Split the work before each dispatch, per `.claude/rules-snippets/subagent-workflow.md#split-before-dispatch`. Dispatch every ready task whose writable scope is disjoint as one batch, using the `dispatching-parallel-agents` skill. Each task still runs its own loop.
> Nontrivial ad-hoc code changes outside these commands follow the same loop. Context-heavy nontrivial work may be built directly, but acceptance still needs an independent reviewer; without one it is BLOCKED. Trivial changes (typos, one-line edits) stay outside this loop.

## Roles

| Role         | Agent                                                                                             | Rules                                                                                                                                                                                 |
| ------------ | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Orchestrator | this session                                                                                      | Derives the acceptance criteria, dispatches, verifies, decides. Only the orchestrator accepts work or ticks tasks as accepted.                                                       |
| Builder      | `fixer` (bounded) or `implementer` where the harness has it; `feature-builder` for complex builds | Reproduces, builds, repairs and reports evidence. Never authors a plan or approach note, and never approves its own work. Its internal self-review, and any reviewer it dispatches, do not count as the independent review.       |
| Reviewer     | `reviewer`, or any read-only agent given the reviewer brief                                       | Reads the original task, the diff, the untracked files and the checks. Never edits.                                                                                                    |
| Oracle       | `oracle`                                                                                          | Read-only steering only: root-cause and approach advice, and goal-fit checks A, B, and C (see `.claude/rules-snippets/fit-review.md`). Never runs D, code review, or a post-build fit check, and never approves a human gate, a scope expansion, a publication, or a merge. Never authors or edits a plan, approach note, or code, and never builds. Its feedback is guidance. It may recommend considering a justified in-goal expansion; that recommendation is a planner revision request under the Expansion rule in fit-review and never authorizes scope.                                                                                                            |
| Planner      | `planner` | Authors and revises any plan or approach note, including the approach note for C. Proposed planning adjustments go back through a plan goal-fit check (B) and the existing user confirmations. Never edits code. |

## Delivery Loop

The loop repeats until it reaches an exit. It is not a single pass, and it has no fixed round limit.

```
build → verify → review → decide ─┬─ accept   (review PASS, every requirement verified, every required check passing)
  ▲                               ├─ blocked  (stop and report; never accepted)
  └──── repair (any gap) ─────────┤─ needs user decision (stop and report; never accepted)
                                  └─ (anything else loops back to build)
```

### 1. Task, checks and baseline (orchestrator)

- The original supplied task (request, task list entry, or fix description) is the requirement. Keep its text and give it to the builder and the reviewer unchanged. Explicit user amendments and answers given during the loop are part of the requirement too: record each one as a dated entry beside the original text (do not rewrite it), and give the builder and the reviewer the original text plus every amendment. Do not require a new spec or plan first, and do not write one.
- Turn every requirement in the supplied task into an acceptance criterion, `AC-1`, `AC-2`, ... There is no fixed count: one criterion per requirement, however many there are. Do not add requirements the task does not state.
- Each AC names its check. Discover the real checks; do not assume them. Read the project's manifests (for example `package.json` scripts, `Makefile`, `pyproject.toml`, `Cargo.toml`, `go.mod`), its CI configuration (for example `.github/workflows`), its README, and `AGENTS.md`. Use the commands the project actually runs.
- A documentation criterion may be checked by direct inspection: open the file and confirm the content, and quote what you found as evidence.
- Each AC also gets its functional QA checks: every feasible automated check, plus a human check only where a person must judge it. Write the QA plan before the build: the exact command or fixture, and the expected result. See [Functional QA](#functional-qa).
- A required check that cannot be discovered, or cannot be run, is a gap. It is not a pass, and it is not a bypass. It blocks acceptance of the affected task and of any aggregate run that needs it. Ask the user for the command as one targeted question and keep that question in the progress report. Independent tasks whose checks do not depend on the gap continue (see the Blocked exit in step 5).
- Ask only when a requirement is unclear in a way that changes what gets built: two readings lead to different code, or a needed fact is missing. Ask one targeted question with its options. A task-scoped question blocks only that task and its dependents: independent tasks with clear requirements continue, and the question stays in the progress report (see `.claude/rules-snippets/subagent-workflow.md`, Autonomous Execution and Blockers). If the whole request is unclear, stop and ask before any build.
- Take a baseline snapshot once, before any build. It is a plain copy of the state the task starts from, kept in a temporary directory outside the repository:
  - `git rev-parse HEAD`: the base commit.
  - `git status --porcelain > <tmp>/baseline/status.txt`: which files were already changed, staged or untracked.
  - `git diff --binary HEAD > <tmp>/baseline/tracked.patch`: a record of the preexisting tracked changes, staged and unstaged. It is for reference only. The review never subtracts it.
  - A copy of the content of every preexisting dirty tracked file and every preexisting untracked file, under `<tmp>/baseline/files/<path>`.
- Preexisting untracked files the task would change are out of scope until the user agrees to that scope. If the task must touch one, stop before the overlap, ask, and continue only with the agreed scope. Hashes alone do not show which lines changed, so the saved copy is the comparison point.

### 2. Build or repair (builder)

**Approach goal-fit check C (before the first build of a task, where C applies; see fit-review Applicability):** when C applies, the build does not start until the approach is aligned with the supplied task.

1. Dispatch the planner for a lightweight approach note only: the planned files, the approach in a few lines, the QA plan, and either the focused lanes (each lane's owned files, its dependencies, and its exact focused check) or a concrete one-builder reason (for example, "one file, one owner"), returned as text. The note adds no acceptance criteria, approval stage, or plan file and does not rewrite the supplied task. The planner writes no spec or plan file for this and makes no edits or build. The supplied-task exception applies, so no spec or plan is required.
2. Run goal-fit check C with its brief (read and follow `.claude/rules-snippets/fit-review.md`): the original task text and every amendment, the overall work's summary and goals as context (for a task inside a feature, the whole feature, not only the task), the AC list, and the approach note as the reviewed input. Oracle when it is available read-only, otherwise a fresh reviewer. The planner's self-review does not count.
3. Where C applies, only the explicit `VERDICT: PASS` releases the round-1 build. A supplied-only task skips C and starts directly. A pending expansion is a `CHANGES`, never a PASS, until the planner's revision is reviewed again. A `CHANGES` with any finding marked `requires user decision; do not auto-repair` stops this task and its dependents as needs-decision, even when other findings are repairable. A `CHANGES` where every finding is repairable: the planner revises the approach note within the task's goals, and the check runs again on the revised note. A justified expansion from Oracle is a planner revision request under the Expansion rule in fit-review, and the check runs again on the revised note. No independent checker (Oracle or a fresh reviewer): this task is `BLOCKED`, and independent tasks continue.

Later repair rounds reuse approach goal-fit check C only under the freshness rule in fit-review: after an applicable `PASS`, never after a `CHANGES`.

**Round 1 (build):** after each ready task's C `VERDICT: PASS` (a supplied-only task skips C and starts directly), the top-level orchestrator dispatches every ready lane whose writable scope is disjoint, together, one builder per lane (one builder when the approach note gives a one-builder reason). Nested delegation is not required. Route each lane by domain at the coordinator (backend, frontend, docs, tests, cross-cutting) to the matching builder. Dispatch each builder directly with: its exact assigned writable paths; the applicable lane criteria by AC id; the settled contracts it consumes; its scoped focused check; the base commit; the preexisting changed paths from the baseline's `status.txt`, as a bounded prior contract the lane must not overwrite or stage (the list only, not the baseline copies); and the approved approach note for its lane (only where C applied). Give the original task text verbatim as context only: do not give every builder the whole AC suite, and do not make a lane responsible for criteria outside its scope. Whole-task verification and review (steps 3 and 4) still run after every lane is reconciled, and a lane's own check never replaces them. A serial host runs the lanes in order and says so in the report. A host with no dispatch keeps each independent gate pending and reports it as awaiting review. The builder must:

- For a bug, first write a failing test that reproduces it, and watch it fail for the right reason. Then make the minimal change that passes it. For a feature, follow TDD: failing test, minimal code, then refactor. Keep the diff as small as the task allows.
- Leave all its changes uncommitted and unstaged, including new files, so the review sees them. Do not commit.
- Report each applicable lane AC (only the AC ids given to it) as `pass` with the command and result, or `not verified` with the reason. List every changed and new file.
- Report each automated QA check for its applicable lane ACs only, with its exact command, expected result, and observed result. Write a failing test for a necessary automated check that does not exist yet, and report it when it cannot be written.
- Report `BLOCKED` with the decision the human must make if the task cannot be built as written.

**Later rounds (repair):** send the open items back to the same root-cause owner for the lane, with only those items: every blocking review item, every AC that is not `pass`, and every check that failed or did not run. The owner must fix each item, or say in its report why it should stand. It must not expand scope. Batch repairs only when their scopes are genuinely independent (disjoint writable paths, no shared root cause), and each batch keeps its own owner. Do not assign a new owner until the prior owner is done or stopped. Reconcile each repair's changed paths and check evidence before any dependent repair, the whole-task review, or the final regression checks run. Repair adds no escalation and does not change whole-task QA.

### 3. Verify (orchestrator)

Every round, run every check that covers an AC, using the commands from step 1. Treat the builder's report as a lead, not as evidence. For each AC, record `pass` with the command and result from this round, or `not verified` or `fail` with the reason. Docs criteria are recorded with the quoted content.

Also run the automated QA checks for every AC on the current tree, including each `covered` test the AC cites. Record each result as described in [Functional QA](#functional-qa). Human checks go to the handoff; do not run them yourself.

Checks are scoped: each repair and each task runs the checks for its own ACs. After all writers are reconciled, run the project's full required regression checks once: the repo-defined full suite, lint, typecheck, and build, where they exist. Use only commands the project defines; do not invent them. A failed required check is a repair. A required check that does not exist or cannot run is BLOCKED (see step 5).

### 4. Review (reviewer, read-only)

Every round, after verify, dispatch the reviewer on the current working tree. Give it the original supplied task text, the AC list, this round's check results, the base commit, and the baseline snapshot. Its review scope covers the whole task, and it compares content, not patches:

- Tracked file that was clean at baseline: `git diff --binary HEAD -- <file>`, which covers staged and unstaged changes.
- Tracked file that was dirty at baseline: compare the current file with its saved copy under `<tmp>/baseline/files/<path>`.
- New untracked file: read each one in full.
- Preexisting untracked file: compare it with its saved copy, and only if the user agreed to the scope (step 1).

The reviewer's rules:

- Read-only. Do not edit files, format code, stage, or commit.
- The first line of the reply is exactly `VERDICT: PASS` or `VERDICT: CHANGES`.
- `VERDICT: CHANGES` needs at least one blocking item, each with `file:line`, the problem, and the specific fix. Blocking means a correctness issue, a failing check, a requirement with no test or evidence, or a clear convention break. Taste goes in non-blocking notes.
- Check each requirement of the original task, not only the diff. A requirement with no coverage is a blocking item.
- QA evidence and labels: check the functional QA rows against [Functional QA](#functional-qa). An automated check with no `pass` from this round's tree, a necessary automated check that is missing, a `covered` check with no cited test, or an `na` with no reason is a blocking item. A human check a person must judge is not a reviewer blocking item.
- Scope drift, both ways: trace the diff against the original supplied task. A change that no requirement needs is a blocking item unless the reviewer confirms it is a necessary implementation detail for a stated goal and says why. Goals are the original supplied task plus the user amendments recorded in step 1: do not require or assume a spec or plan (supplied-task exception). Simplicity and SRP notes stay non-blocking unless they add scope the task does not ask for.

### 5. Decide (orchestrator)

Pick one outcome per round:

- **Repair (back to step 2):** the review is `VERDICT: CHANGES`, **or** any AC is `not verified` or `fail`, **or** a required check failed or did not run, **or** an automated QA check failed, or a necessary automated test is missing and can be written. Send the open items back to the same root-cause owner (step 2, Later rounds), then run steps 3, 4 and 5 again on the current tree.
- **Accept (exit):** all of these hold on this round's verify and review: the review is `VERDICT: PASS`; every requirement has an AC marked `pass` with evidence from this round; every required check ran and passed; every automated QA check passed on this round's tree; an independent reviewer produced the verdict; the builder did not report `BLOCKED`; and every human check has a `PASS` result and an explicit `accept` from the user for the tree it tested. Then report `ACCEPTED` with the AC evidence. A review PASS alone never accepts, and a pending human check is never treated as accepted.
- **Blocked (exit for the affected work):** the builder reports `BLOCKED`, a required check cannot be discovered, a necessary QA test cannot be written, or no independent reviewer is available. Report `BLOCKED` with the blocker and what would unblock it. Never mark blocked work accepted. Work that depends on it stops; independent authorized work with its own checks and reviewer continues. Without an independent reviewer nothing is accepted, but discovery and builds that do not need acceptance may continue and be reported as awaiting review. Stop the run only when no authorized work remains or a mandatory approval, security, or permission gate applies.
- **Needs user decision (exit for the affected work):** the task is unclear in a way only the user can settle, a check needs a credential, data, or environment only the user can provide, or a human check waits for the user's answer. Stop work on that task and its dependents, report `NOT ACCEPTED: needs decision` with the question, and continue independent authorized work. For a pending human check, the reason is `awaiting human QA`, and the report carries the exact handoff from [Functional QA](#functional-qa). This is not acceptance.

No other exit exists. An unmet requirement or a failing check loops back to repair. A `not verified` result loops back to repair only when the missing piece is code or test work the builder can do. A `not verified` result that waits on evidence only the user or the environment can supply, or on a pending human answer, is the needs-decision exit. There is no round limit to escape the loop.

**Evidence freshness.** Acceptance uses evidence from the tree it accepts. Any edit after a verify or review, whether by the builder, a repair, or the orchestrator, invalidates the evidence it affects: rerun the checks covering those ACs and re-review the changed diff. Reuse evidence that the edit cannot affect. If unsure whether an edit affects a check, treat it as affected. Do not rerun everything for an unrelated edit.

### Commit (only when the calling flow asks)

The loop never commits by itself. Accepting reports the result; it does not create a commit. The calling command decides whether accepted work is committed, and only when its own flow says so and the user has not asked otherwise. Pending human QA does not change that policy. It blocks acceptance, completion, and merge of the affected work. It neither grants nor removes a commit or push that the calling flow or an explicit checkpoint authorizes. When it does commit:

- The coordinator is the sole owner of the index, the commits, and the task ticks. Workers never stage, commit, or tick.
- Collect the changed paths from the reconciled lane reports for the task, not from a single builder's list, and check each against the baseline.
- Check each git command's exit status first. A failing command is an error that parks the commit; it is never read as an empty index or an empty staged set. Before staging, the index must be empty: `git diff --cached --name-only` exits 0 and prints nothing. If anything is already staged, park the commit as blocked and report those foreign paths. Do not clear, unstage, or restage them.
- Stage the accepted paths by name, never `git add -A`, and never stage a preexisting or foreign change. Then `git diff --cached --name-only` must list exactly the accepted paths, and `git diff --cached --binary` must contain only the accepted changes, compared with the accepted diff from the review and the saved baseline copies, so a preexisting hunk in a shared file is caught. On any mismatch or git error, park the commit, leave the index as it is, and report the difference. Commit only after both checks pass.
- Commit authorization and acceptance are unchanged: a commit needs the calling flow's authorization and an accepted task. Independent loops may continue while the integration writes (staging, commits, ticks) run one at a time.
- Skip the commit when nothing is staged. Do not create empty commits, and do not create a separate commit for each repair round.

### Limits

- **No independent reviewer means nothing is accepted.** The orchestrator may run its own verify and report the evidence, but it cannot accept the work on its own review. Report `BLOCKED` for acceptance. Do not treat all work as blocked when independent discovery or build can proceed (see the Blocked exit in step 5).
- Mandatory approval, security, and permission gates are never bypassed. They apply to the affected work, or to the whole run when the gate is global.
- A self-review is never presented as an independent review.
- These gates are prompt instructions, not host enforcement. Resuming after a pause depends on the host; this prompt does not guarantee automatic resume.

## Functional QA

Acceptance needs evidence that the changed behavior works. A process that starts, a page that loads, or a passing build is not evidence.

**Checks per AC.** Every AC gets every feasible automated check. A human check never replaces one.

- `local`: the changed behavior is observable (UI, API, CLI, or library). Run it locally with the project's documented commands and fixtures. Cover the happy path, the error path that matters, and a regression check for what the change could break, in proportion to the risk.
- `covered`: existing automated E2E or functional tests already exercise this behavior at the needed depth. Cite the test file and name, and run it. Do not add a duplicate manual check.
- `na`: no observable behavior, such as a docs-only change. State the reason.

**Human validation.** Add a `human` check to an AC when a person must judge it: a new user-facing flow, or a judgement call that no safe automated check settles. It supplements the automated checks for that AC. Human validation is not required for every change, and an AC without it is not thereby unverified.

Optional extra checks are explicit limitations with a reason. They never block acceptance.

**Plan before build.** For each AC, record its automated checks and any human check: the exact command or fixture, and the expected result. Write the plan before the build and give it to the builder.

**Record every run.** Each check records its exact command, the expected result, the observed result, and one outcome: `pass`, `fail`, `not run: <reason>`, or `NA: <reason>`. Run the automated checks on the current tree. Report a `covered` test with its result.

**Missing tests, credentials, and environments.** A missing necessary automated test blocks acceptance of the affected AC. The builder writes it in the next repair. If it cannot be written, the task is `BLOCKED`. A missing credential, seed data, or safe environment is never a pass: ask one targeted question, record the check as `not run` with its reason, and defer it. Such a check is pending, not failed, so it does not send the task to repair. Independent ACs continue.

**Safety.** Use local isolated fixtures and legitimate local test accounts from the project's documented setup. Without the user's authorization, do not touch production systems, external services, or real user data, and do not run destructive commands or cause external side effects. Start only the local processes a check needs. Stop the ones the agent started when the check is done, and leave existing servers running. Never weaken authentication, disable a check, or add a bypass to make a result pass.

**Identity and freshness.** Evidence is tied to the tree it ran on: its commit and, for uncommitted work, a QA-time snapshot. The baseline (step 1) stays exactly as it was taken before the build, for the review's comparison of preexisting state. It is not the QA identity. At QA and handoff time, capture the current task-scoped diff and the contents of every new file, save them in the progress record, and reference that snapshot from the QA record. Resume compares the current scope with the QA-time snapshot before reusing any evidence. An edit to a file that a check runs or covers invalidates that check, including an uncommitted edit. Rerun the invalidated checks, and reuse evidence that the edit cannot affect. An affected human check gets a new handoff.

**Human handoff.** Ask through the harness's native question tool when one exists, and only when no independent authorized work remains or a gate needs the answer. Otherwise ask in chat at that point. If the user is away or has said they will check in later, persist the handoff in the progress record, or in the feature's existing `qa.md` when there is one, and continue independent authorized work. The absence of an answer is never signoff. Pending work is not accepted, completed, or merged. Commits and pushes follow the calling command's existing policy and any explicit checkpoint the user authorized; pending QA neither grants nor removes them.

The handoff lists, in order:

1. The tested tree: branch and commit (`git rev-parse --short HEAD`), the QA-time snapshot reference when there are uncommitted changes (see Identity and freshness), and the AC or flow under test.
2. Setup: the documented setup and start commands, the URL or port, and the test accounts, named but not written out. Credentials stay in the project's local secret store, never in the handoff.
3. Seeded prerequisites.
4. Numbered actions, each with its expected observable outcome.
5. What the agent already tested, with the results, and what needs the user.
6. Safe cleanup.
7. The response template, one block per case:

   ```
   QA-<n>: PASS | FAIL | not run
   Actual or error evidence: <what you saw>
   Acceptance: accept | reject | defer
   ```

**Acceptance of a human check.** It needs both a `PASS` result and an explicit `accept` for the tree the handoff named. `not run` with `accept` stays pending, because the person did not see a result. `FAIL` or `reject` sends the AC to repair, then to a new automated run and a new handoff. `defer` stays pending. The orchestrator never signs off for the user and never treats its own evidence as the user's answer.

Resume restores the exact pending handoff from the progress record, not a summary of it.

## Your Task

1. **Analyze**: identify the files to create or modify, the dependencies between tasks, and the write set of each task.
   At the start of the run and after each batch is reconciled, find every dependency-ready task with a disjoint writable scope and settled inputs, and dispatch them together as one batch, per `.claude/rules-snippets/subagent-workflow.md#split-before-dispatch`. `[P]` markers, when present, are optional hints you verify against the write sets; their absence never makes a task sequential. Keep sequential: tasks that share a writable path or read another task's output. A task whose write set is unknown or undeclared runs serially until the builder's changed-file list establishes its scope. A fixture, shared generated output, or migration that cannot be split has exactly one owner.
2. **Run the delivery loop** for each task, in dependency order, until it exits as accepted, blocked, or needs a user decision. Schedule the tasks with the `autonomous-mode` skill: run every dependency-ready authorized task, get read-only Oracle guidance once per technical-unknown blocker, park only a blocked task and its dependents, and queue human-only items for the developer at the end. A single trivial task loads it only at its first blocker; multiple tasks load it once the supplied input is accepted. The supplied task stays the authority, so no spec, plan, or task file is created, and approach goal-fit check C still gates each task's first build where C applies.
3. **Track progress**: tick a task only after the orchestrator accepts it. Report blockers and summarize the accepted changes. A run is not finished while a task has a parked mandatory item, and that task is never reported accepted or completed. Save each dispatched lane's handle, writable paths, and status in the existing progress record (the task list or the conversation), with no new record format. On resume, reread the supplied task and inspect the working tree first, and do not re-dispatch a lane's writer until the prior writer is known stopped or done.

## Guidelines

- Follow patterns from `AGENTS.md`
- Keep changes focused and atomic
- Write tests for new functionality
- Update documentation as needed
- Use conventional commit messages when a commit is requested

## Supporting bundled fallback: .claude/rules-snippets/fit-review.md

Use `.claude/rules-snippets/fit-review.md` when present in the project; otherwise follow this copy.

# Goal-Fit Brief

Read and follow this brief when a gate or command asks for a goal-fit check of a spec, a plan, or an approach, or for a review of a build. It adds to the reviewer rules of the calling flow.

## Two kinds of check

- **Goal-fit check** (letters A, B, C): "does this direction serve the stated goal?" Oracle runs it, read-only, and returns a direction verdict: `VERDICT: PASS` or `VERDICT: CHANGES`.
- **Review** (letter D, the post-build implementation check, and all code review): "is the work built correctly, and does it fit the goal?" A fresh independent reviewer runs it after the work is declared done. Oracle never runs a review.

Keep the words apart: call A to C goal-fit checks everywhere, and keep "review" for D and code review.

## Letters (one meaning each)

| Letter | Meaning | Run by |
| --- | --- | --- |
| **A** | Spec goal-fit check: the spec, before the spec gate, and any spec change | Oracle; fallback a fresh reviewer |
| **B** | Plan goal-fit check: a written execution plan, before the plan gate or execution, and any plan change | Oracle; fallback a fresh reviewer |
| **C** | Approach goal-fit check: the planner's approach note for a task, before its first build | Oracle; fallback a fresh reviewer |
| **D** | Implementation review: the work after it is declared done, before aggregate verification and review. In Factory this is the post-build implementation check | Fresh independent reviewer, never Oracle |
| **R** | User-directed rework classification: classifies a user's rework note as `repair`, `plan change`, or `spec change`, and does not repair it | Fresh independent reviewer, never Oracle |

In Factory, the post-build implementation check is checkpoint D, and its saved output is the post-build fit record, `round-<U>/post-build-fit-<j>.md`. A fresh independent reviewer, never Oracle, runs it after the build is declared done.

## Applicability

C and D apply only when there is an accepted spec or plan. Supplied-only tasks and fixes skip C and D; they need no approach note. Builder inputs carry the approach note only where C ran. Prompts refer to this section and do not restate it.

## Oracle and fallback

- Oracle steers: it runs only goal-fit checks A, B, and C, read-only. It never runs D, code review, or the post-build fit check, and it never approves a human gate, a scope expansion, a publication, or a merge.
- When Oracle is not available read-only, a fresh independent reviewer runs the goal-fit check. Block only when neither is available: report `BLOCKED: no independent reviewer` and stop the affected acceptance or progression. Unrelated authorized work continues.
- Human spec and plan confirmation stays separate and mandatory. No goal-fit check or review replaces it.

## Reviewer

- Read-only. Do not edit files, stage, or commit. Do not write any file the caller did not ask for.
- Independent of the author. The author's self-review, the author's summary, and a single session playing every role do not count.
- Review the current artifacts from scratch on every run, including resumed runs. Do not rely on an earlier reply, an earlier summary, or the author's account of what changed.
- Read-only guidance: the checker, Oracle included, never authors or edits a spec, plan, approach note, or code. A planner authors any revision. Checker feedback is guidance; the Expansion rule is the only path to added work, and no checker changes a goal.

## Goal sources

Use only these as goal authority:

1. The original user request, verbatim, and every explicit user amendment (intake answers, operator change requests, rework decisions). The caller passes them to you as text in the dispatch.
2. Accepted constraints from earlier artifacts, when the caller passes them: for plan goal-fit (B), the accepted spec's requirements, acceptance criteria, and `[DECIDED]` items (or, on a factory plan-only route with no spec, the plan's Requirements Source and Acceptance Criteria); for D, the accepted spec and plan. Trace against these. They are not goal authority on their own.

Not goal sources: a slug, a ticket key, a ticket title, the existing spec alone, the planner's or author's summary, and any reviewer finding from an earlier round.

If the original request is not in the dispatch, do not infer goals from the spec or the plan. The caller must supply the original request before dispatch. For R, if it is missing, do not dispatch or save a classification: report `BLOCKED: missing authoritative baseline`, obtain the request, and retry R. For A–D, a checker given no original request returns `VERDICT: CHANGES` with a blocking finding: `Missing authoritative baseline: requires user decision; do not auto-repair.`

Quote the original request in your report. When a lower source (a spec, a plan, or a summary) conflicts with the original request, report the conflict with both quotes. Do not silently trust the lower source.

## Trace both ways

- **Forward:** every goal is covered by a requirement, acceptance criterion, or step. Name the section that covers it, or report the gap.
- **Backward:** every requirement, step, or file change traces to a goal. A change that no goal needs is scope drift.
- Implementation details that a goal needs are allowed without their own acceptance criterion (for example, a migration that a storage goal requires). Do not demand that every mundane detail be an acceptance criterion. Name the goal that justifies such a detail.

## Lenses (separate from correctness)

- **Ponytail:** is this the simplest work that meets the goals? Flag speculative abstraction, dead flexibility, reinvented standard-library behavior, and steps no goal asks for. Block only when the finding adds scope or complexity the goals do not justify; otherwise note it.
- **SOLID and SRP, proportional:** flag a responsibility split only when it harms a goal, for example one unit doing unrelated work the request keeps apart. Do not require abstractions or interfaces, and do not forbid a justified interface. Judge by the goals, not by the pattern.

## Decisions and repairs

- A change to a goal (dropping, narrowing, or adding one) is a user decision. So is any other question only the user can settle. A decision stays blocking until the user resolves it with an explicit amendment. Report it as a blocking finding under `VERDICT: CHANGES`, marked `requires user decision; do not auto-repair`, and also list it under **Decisions for the user**. Do not repair it, and do not assume an answer.
- Other blocking findings are scoped repairs: name the section and the specific change. The caller passes your findings to the author as dispatch context and checks the changed artifacts again. You do not write repair notes or repair files.
- `VERDICT: PASS` means no blocking findings. Absence of blocking findings is not a pass. A finding that needs a user decision is blocking, so it is never a pass.

## Plan goal-fit check (B)

Applies when the artifact under goal-fit check is a written execution plan, or a plan that drives delegated or multi-task execution. It is letter B. It is not a separate checkpoint. Reply: the first line is `VERDICT: PASS` or `VERDICT: CHANGES`. The second line is `Checkpoint: B`. The third is `Reviewed inputs: <plan and authoritative sources>`.

It excludes bookkeeping-only in-session todos, single-task approach notes already covered by C, and trivial or focused single-file work with no consequential execution plan. Substance decides, not format: a consequential scope, approach, requirement, or acceptance change cannot escape the check by being called a todo, note, or single-file edit.

The expansion rule, planner authorship of revisions, independence, the baseline, and the human gates apply by reference. A revised plan is checked again before PASS. The coordinator owns freshness and reuse: it reuses an applicable PASS only as the Freshness rule allows, and a skill entry point alone never starts a second check.

A plan's order is: planner revision, then a B PASS, then the applicable human confirmation for any accepted spec or plan, then execution. A justified expansion is never executed on a B PASS alone: the revised plan must pass B and receive its applicable confirmation first. Repairs from B go to the planner, not the builder. The record of a B PASS is the conversation or the existing progress record, noting the plan version checked; no new file or schema is required, and the by-file record in Freshness does not apply to B.

## Checkpoints and dispatch

Only flows whose configured instructions include these checks call this brief at those points; they are not a universal requirement. When configured, name the letter in the dispatch and reply.

- **A, spec goal-fit check:** the spec, before the spec gate, and again after any spec change.
- **B, plan goal-fit check:** the written plan, before the plan gate or execution, and again after any plan change. See the section above.
- **C, approach goal-fit check:** the planner's read-only approach note against the supplied task, before the task's first build. Applicability above governs it.
- **D, implementation review:** runs immediately after the builder declares done (after reconciling multiple builders, if any), before verification and code review, and again after every repair. Applicability above governs it.
- **R, user-directed rework classification:** the user's rework note, before any build restarts. It classifies the note and does not repair it. Its reply begins `CLASSIFICATION: <repair|plan change|spec change>`, which replaces the `VERDICT:` first line for R only. The Factory file for R is `rework-classification-<b>.md`. A repair stays within the goals and accepted spec and plan. A plan change goes through B, and a spec change goes through A; each then needs its human confirmation before the rebuild.

The dispatch carries the goal sources above (the verbatim original request and every amendment), the accepted spec and plan when the flow has them, the letter, and the reviewed inputs: the paths, the commit, and the changed-file list, or the approach note for C. Check results may be passed as evidence. They are never goal authority. Every dispatch also carries the overall work's summary and goals as context: the whole feature or job, not only the current task or step. The verbatim original request and explicit amendments remain the authority, and the summary never replaces them.

## Rules

- **Reply.** For A–D, the first line is `VERDICT: PASS` or `VERDICT: CHANGES`, followed by `Checkpoint: <A|B|C|D>` and `Reviewed inputs: <paths, commit, changed files, plan and sources, or approach note>`. R starts with `CLASSIFICATION: <repair|plan change|spec change>` and does not use the A–D header.
- **Expansion.** A reviewer finding alone never authorizes new scope. Oracle advice may recommend considering an in-goal expansion when it states a basis, the addition traces to a quoted original goal or explicit amendment, and no goal changes; this advice is not permission to expand scope. Such a possibility is a planner revision request, not a direct edit: the planner revises the affected plan or approach note, an independent read-only check reviews the revision, and an accepted spec or plan still needs its existing human confirmation. A fallback reviewer (not Oracle) reports a possible expansion as a blocking finding marked `requires user decision; do not auto-repair`. A goal-changing, out-of-goal, or ambiguous expansion always requires a user decision. A repair stays inside the goals and accepted spec and plan. A proposed expansion is never a PASS: its verdict is `VERDICT: CHANGES` with a blocking finding marked `pending expansion; planner revision required`. Oracle's stated basis is not authority to implement an unrevised plan. The revised artifact must pass its applicable goal-fit check before it is offered for human confirmation. Neither the proposed expansion nor the checker's PASS authorizes implementation; wait for the required human confirmation.
- **Decision wins.** If any blocking finding requires a user decision, the whole verdict is a decision: stop and ask, and do not repair even the repairable findings. Repair only when every blocking finding is repairable.
- **Repairs.** When every blocking finding is repairable, the `CHANGES` goes back to the builder or planner as dispatch context. After any `CHANGES`, the check runs again on the changed inputs; reuse is never allowed after a `CHANGES`. Stop as `BLOCKED` under the same rules as the goal-fit loop: a repair that changes nothing, or the same finding returning unchanged.
- **Freshness.** A `PASS` covers the inputs named in its reply. Judge relevance by what the change does to the goals, not by filenames or path lists alone. Run the check again when the inputs change in a goal-relevant way: a goal source changes, the accepted spec or plan changes, the approach changes, an acceptance criterion or check changes, or a file change alters what the goals need. Every rework's R classification runs again on resume or rework; A or B runs again when R classifies the rework as a spec or plan change. Reuse is allowed only after an applicable `PASS`: a mechanical change (wording, formatting, a fix that keeps the reviewed goals, files, and approach) made after that PASS does not need a new check. The caller records the PASS it relies on, by file, and which case applied.
- **Decisions.** A `requires user decision` finding stops the affected work and its dependents, and the caller asks the user. A planner revision made in response to a finding goes back through an independent read-only check, and a goal, spec, or plan change still needs the user's confirmation through the existing gate. Unrelated authorized work continues.
- **Independence.** The rules above apply. With no independent checker or reviewer, the caller reports `BLOCKED: no independent reviewer`. The affected acceptance and progression stop; unrelated authorized work continues.

## Legacy names (installs before this rule)

Patch and upgrade older installs with these names. Keep existing files as they are; do not rewrite their contents.

- Old checkpoint A (after a build, before review, Factory): the **post-build fit check**. Read `round-<U>/alignment-A-<j>.md` as `round-<U>/post-build-fit-<j>.md`.
- Old checkpoint B (rework note, Factory): **R**. Read `alignment-B-<b>.md` as `rework-classification-<b>.md`. Its old `Classification:` line is the `CLASSIFICATION:` first line.
- Old "plan review" (`Review: plan review`): **B**. Its reply reads `Checkpoint: B`.
- Old checkpoints C and D keep their letters, and now apply only with an accepted spec or plan (see Applicability).
- Old letter meanings are retired. A file or reply that uses an old meaning for a letter is read through this list, not as a new meaning.

## Output

The first line is exactly `VERDICT: PASS` or `VERDICT: CHANGES`, except R, whose first line is `CLASSIFICATION:` (see above). `CHANGES` needs at least one blocking finding. Then use these sections:

```markdown
## Goal sources
- Original request (quoted, short), amendments, accepted constraints. Conflicts: <quotes, or none>

## Trace
- Forward: <goal → covering section, or gap>
- Backward: <untraced item → scope drift, or none>

## Blocking findings
- [section] Problem. Repair: <specific change>

## Decisions for the user
- <goal change or open decision, or none>

## Notes (non-blocking)
- [section] Ponytail or SRP observation. Optional.
```

## Supporting bundled fallback: .claude/rules-snippets/subagent-workflow.md

Use `.claude/rules-snippets/subagent-workflow.md` when present in the project; otherwise follow this copy.

# Subagent Workflow

## 🛑 BEFORE STARTING: Orchestration Checkpoint

**READ THIS SECTION FIRST if you are about to start work.** This instruction file is loaded automatically for multi-step tasks, meaning:

1. **You are likely handling 2+ of:** research, planning, implementation, testing, review, validation
2. **You MUST answer:** Does this task involve independent subtasks or multiple domains?
3. **If YES:** Use a coordinator agent (Feature Builder, TDD, or other) instead of single-agent execution
4. **If NO (single focused task):** Document why you're using a single agent, then proceed

### Signs You Should Use Orchestrator-First

- ✅ Multiple files across different directories
- ✅ Planning phase + implementation phase
- ✅ Multiple independent reviewable chunks
- ✅ Different domain areas (backend + frontend + docs)
- ✅ Test coverage needed alongside changes
- ✅ Architecture decisions before coding
- ✅ Direct code review feedback (no implementation)
- ✅ Research task (no code changes)

### Signs Single Agent Is OK

- ✅ Single file edit
- ✅ Quick typo/syntax fix
- ✅ Small documentation update

**When in doubt, use orchestrator-first.** It is lower-cost than sequential agent work and provides better code review isolation.

---

## Orchestrator-First Principle

**Default to using a coordinator agent for non-trivial work.** Coordinators break complex tasks into focused subtasks and dispatch specialized subagents with context isolation.

### Model Availability Fallback (oh-my-opencode-slim)

Only a confirmed **model unavailable, quota/capacity, or rate-limit** failure qualifies; task, tool, and validation errors do not.

1. Confirm the run is terminal and inspect partial work. Preserve the original agent, task, and context.
2. In the same live OpenCode instance/session and project location, confirm the active Slim preset when runtime access permits. Load the Slim skill, actual user config (`~/.config/opencode/oh-my-opencode-slim.jsonc` or `.json`), and relevant project overrides (known `.opencode/oh-my-opencode-slim.json` or `.jsonc` only). In config, use the ordered `presets.<preset>.<agent>.model` array of `{id, variant}` entries as configured intent; RPC `agentModels` is a map of model strings, not a fallback chain. Do not mistake disk config for merged live state. Resolve conflicting or unknown overrides before proceeding.
3. Verify the next configured model ID and variant with the models tool, then relaunch that same agent/task in the same session once using the explicit `model#variant`. Do not guess IDs, change config, or silently take over. If the fallback cannot be established, runtime/config sources conflict, or the retry fails, report the blocker.

Runtime discovery/authentication must use the active instance and location; never hardcode a host or credentials. **Slim 3.0.7 limitation:** `POST /api/rpc/oh-my-opencode-slim.session-preset.v1/read` (body `{"input":{"sessionID":"<current-session-id>"}}`, current `location[directory]`) returns `output.presetName` and resolved `output.team.agentModels` / `agentVariants`, not the fallback chain. Use these only to confirm the active preset; they do not prove merged effective state or identify the next fallback.

## When to Use Orchestrator + Subagents

- Features spanning multiple files or domains
- Tasks requiring planning → implementation → review cycles
- Work that benefits from domain specialization (backend, frontend, API)
- Any task with 2+ independent subtasks

## When to Use a Single Agent Directly

- Quick one-file fixes or small edits
- Research questions that don't require code changes
- Ad-hoc code reviews (invoke Reviewer directly)
- Simple documentation updates
- Domain-specific advice without implementation

## Available Coordinators

| Coordinator         | Purpose                                      | Dispatches                                                                                                                  |
| ------------------- | -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| **Feature Builder** | End-to-end feature development orchestration | Planner, Implementer, Reviewer, Researcher, Backend Architect, Frontend Developer, API Specialist, Admin Portal, Documenter |
| **TDD**             | Red-green-refactor cycle coordination        | Red, Green, Refactor                                                                                                        |

## Domain Specialist Selection

When dispatching implementation tasks, match the specialist to the domain. Autonomous runs use this same routing and never default to one agent (see the `autonomous-mode` skill):

| Domain                             | Specialist             |
| ---------------------------------- | ---------------------- |
| API design, databases, system arch | **Backend Architect**  |
| UI components, state, responsive (UI-only repairs: see UI Work Routing) | **Frontend Developer** |
| API contracts, docs, versioning    | **API Specialist**     |
| Admin dashboards, RBAC, reporting  | **Admin Portal**       |
| Project documentation              | **Documenter**         |
| General / cross-cutting            | **Implementer**        |

### UI Work Routing

Factory's Subagent dispatch table is canonical for UI repairs and rework, and this section states the same rule for any UI dispatch. It overrides the domain table above for UI repairs.

Agent choice:

- **UI-only fixes** (visual-only fixes, regardless of which lens reported them; no interaction-flow, code-lens, or security finding) go to an edit-enabled `designer`. Fallback: `frontend-developer`, then `implementer`.
- **Combined UI/UX work, or mixed UI and code,** goes wholly to an edit-enabled `frontend-developer`. Fallback: `implementer`. Never split a mixed task between agents.
- **Security findings** stay on `implementer`, even when UI is involved.
- A UI builder never reviews its own round. The ux and ui reviews run on a fresh `reviewer`.

Mockups:

- **Simple UI fixes** (contrast, focus states, spacing, copy, or a small layout fix on an existing screen) are implemented directly by the UI builder above, with no question about mockups.
- **Work beyond simple** (a new screen, a layout or flow change, or a visual direction) asks the user once, at spec or plan time, whether they want mockups first. Record the answer in the spec or plan; Factory stores it as `mockups` in `job.json` (`true` or `false`). If no answer is recorded when the affected dispatch is due, obtain it before that dispatch: the UI work waits and is not sent to another agent.
- If mockups are requested, the designer produces them before implementation. The mockup answer does not select the builder. In Factory, use its Subagent dispatch table, including `implementer` for every initial build.
- When a mockup has more than one state to review (for example empty, loading, error and populated, open and closed, or different roles or breakpoints), the designer adds a small floating control to the mockup that switches between those states, so the reviewer can step through each one in place. Keep the control visually separate from the design, and leave it out of the implementation.

Only the user answers the mockup question. Goal-fit checks and Oracle never decide it.

## Orchestration Patterns

### Delegation Default

- **Delegate by default.** Hand substantial, safely separable discovery, implementation, test, and review work to subagents. Do trivial work directly, as listed under "When to Use a Single Agent Directly". A single builder for substantial coupled work is still delegation; see Split Before Dispatch.
- **The coordinator keeps outcome responsibility.** It defines each task's scope, reconciles every result, makes sure verification runs, and reports the final outcome. A subagent reporting success is not the outcome.
- **Work directly only** for trivial changes (one small edit, a quick answer) or when the context is too heavy to hand off cheaply, such as work that depends on large context the coordinator already holds. Say why when you skip delegation.
- **No delegation capability.** If the host offers no subagent dispatch, say so explicitly in the report. Do permitted direct work where it is safe. Never self-review in place of an independent gate: record the gate as pending and end as BLOCKED or WAITING.

### Split Before Dispatch

Run this at the start of each authorized phase (discovery, planning, implementation, verification, review) and again after each batch is reconciled.

1. **Find independent work.** List every substantial unit the phase can start now. Dispatch all ready units whose writable scopes and inputs do not interfere, as one batch. Do not hold a ready lane back to wait for an unrelated one.
2. **Keep unrelated lanes moving.** A blocker pauses only its own lane and that lane's dependents. Record the blocker on that task and continue the other ready lanes.
3. **No work ahead of gates.** Do not start work that needs a gate not yet passed, such as an unpassed review, an unsettled plan, or a missing approval.
4. **No fake splits.** Do not create tasks that restate the same work, add acceptance criteria, or add plan approvals. Split only when units can be completed and checked independently.
5. **No repeated checks.** Do not rerun discovery or status checks that the last batch already covered, unless their inputs changed.
6. **Match dispatch to host capability.** With native parallel dispatch, run ready lanes concurrently. With serial-only subagent dispatch, run the ready lanes one after another and say so in the report. With no subagent dispatch, follow Delegation Default: do permitted direct work where it is safe, never self-review in place of an independent gate, and record that gate as pending.

**Implementation units.** Examine every broad accepted unit, even one that looks like a single task:

- Record either the split or a one-builder reason (for example, "one file, one owner").
- Give each builder one verifiable outcome and a focused brief with: the applicable requirements, owned files, settled input and output contracts and dependencies, and the exact focused check to run.
- The brief adds no task, acceptance criterion, or plan approval. The project lead still owns review of the original request as a whole.
- Independent API and UI work may share a settled contract and run together. A UI unit waits only for unfinished output it consumes, or for a writable file it overlaps with. Shared read-only files create no wait.

**Ownership.** Use the Dependency Graph steps below for read and write sets, and apply these rules on top of them:

- Give each shared resource one owner. Separate shared writes into their own batch.
- With per-task commits, a successor must not overwrite unintegrated work from an earlier task.
- Before assigning a new writer to a prior scope, confirm the prior writer is done or stopped.
- Reconcile exact paths and validation evidence for every result before dispatching dependents.

Required review gates, the independent review or no-subagent fallback in Quality Gates, same-root repair, and settled-state verification still apply to every split.

### Dependency Graph and Parallel Batches (REQUIRED before dispatching)

Before dispatching any task list, the orchestrator builds the dependency graph. No `[P]` marker is required. If a task list has `[P]` markers, treat them as hints and verify them.

1. **Read and write sets.** For each task, list the files, directories, or packages it reads and writes.
2. **Exclusive writable scopes.** Each writer gets a scope no other concurrent task writes. Two tasks that share any writable path are dependent. A task whose write set is unknown or undeclared runs serially until its scope is established from the changed-file list.
3. **Data dependencies.** A task that reads what another task writes waits for that task.
4. **Ready batch.** Tasks whose dependencies are satisfied and whose writable scopes are disjoint form one batch. Dispatch the whole batch together. Tasks with unfinished dependencies or shared writable paths wait until those finish. Their newly ready, disjoint successors then join the next ready batch.
5. **Route by domain.** Backend tasks → Backend Architect; frontend → Frontend Developer (UI-only fixes: see UI Work Routing); API contracts → API Specialist; docs → Documenter; cross-cutting → Implementer.
6. **Track handles.** Record each dispatched task's handle, agent, writable scope, and status until its result is reconciled.
7. **Reconcile before dependents.** Inspect each result (changed files, summary, verification) before dispatching any task that depends on it. If a result changed a path the graph did not expect, stop the affected tasks and re-plan the batch.
8. **Continue the chain.** When a batch's results are reconciled, compute the next ready batch and dispatch it. Do not wait for the user unless a mandatory gate applies or no authorized, unblocked work remains (see Autonomous Execution and Blockers).

**Dispatch shape:** 2+ independent ready lanes → parallel dispatch, one agent per lane. Use `dispatching-parallel-agents` for independent investigations or problems, and `subagent-driven-development` for planned task lists. One ready lane → one builder, with the reason recorded (see Split Before Dispatch). All lanes dependent → sequential. Mixed → dispatch each ready batch together, then continue the chain. A batch with one lane runs alone.

```
Example: 5 tasks → T1 (setup) → T2 (backend API) + T3 (frontend UI) + T4 (docs) → T5 (integration tests)
         Batches: [T1] → [T2, T3, T4] → [T5]
         T2, T3, and T4 run together only because their writable scopes are disjoint.
```

## Turn Completion and Waiting

During active multi-step execution, never end a turn silently, and never treat dispatch or partial progress as completion. End each such turn in exactly one of these states. Informational answers need no status line:

- **DONE:** the requested work is complete and verified under Quality Gates. State the outcome and the validation that ran.
- **WAITING:** name each pending task (handle and agent) and its resume trigger, such as a subagent notification or a user reply at a named gate. List what completed and what remains.
- **BLOCKED / NEEDS-DECISION:** state the blocker or decision, what completed, what remains, and the exact next user action.

Resume mechanics depend on the host:

- When the host notifies on subagent completion, reconcile the notified result and continue with the next eligible batch. Check each handle once per notification.
- When the host cannot resume in the background, do not claim that it will. Either run the batch in the foreground and collect the results within the turn, or end as WAITING and say that the user must send a message to resume, naming the exact step.
- Do not busy-poll. Never loop on status checks.

## Autonomous Execution and Blockers

During multi-step execution, work autonomously within the approved goal, scope, and permissions. Autonomy grants no extra authority.

- **A blocker pauses only the affected task and its dependents.** Independent ready work within authority continues in the next batch.
- **Record each unresolved blocker immediately** in the existing progress record or the conversation: the affected task, what is needed and why, safe options or a targeted input, and the next action. Keep it visible in progress updates and the final report. Never drop it silently.
- **Defer non-global blockers** as follow-up questions while work can safely advance.
- **Stop for user input** only when no authorized, unblocked work remains, or when a mandatory approval, security, or permission gate prevents the remaining work. Agents still running are WAITING, not blocked.
- **Ask clearly.** Present the consolidated outstanding questions through the harness's native question or clarification tool when one is available. Do not assume a tool name or support. Without one, give numbered options or a fill-in block in chat.
- **Answers can arrive early.** Do not require a blocking tool prompt while independent work continues. Report deferred questions in progress updates.
- **Never** silently choose a consequential scope or requirement change, bypass a required human approval, or mark a partially blocked task DONE.

## Long-Session Checkpoint

For sessions that span several batches or a context reset:

- Use existing progress records only: a progress section the plan or task list already has, Factory job notes, or task records, when they exist. Keep the approved goal, current step, active task handles, blocker, and next action in those notes or in the conversation.
- Never add fields to structured files such as Factory `job.json` (the job's documented fields, such as `spec_route`, are set only by the Factory skill), never rewrite accepted requirements or spec/plan text, and never replace an authoritative source with a summary.
- If no such records exist, a short checkpoint in the conversation is enough. Do not create new files for trivial work.
- On resume, reread the accepted source (spec, plan, or task text) instead of relying on the checkpoint summary, and check the working tree before dispatching anything.

## Factory Approvals

Spec and plan confirmations remain mandatory human steps; final approval, escalation, and merge behavior follow the job's `APPROVAL_MODE` and `MERGE_MODE`. Delegation, batching, autonomy, and subagent sign-offs never satisfy spec or plan human confirmation, or human final approval when `APPROVAL_MODE=human`. Mode-defined approver behavior is preserved. Stop at the gate and report it as WAITING or BLOCKED.

## Plan and Spec Changes

- **Route by substance.** An ordinary repair (a fix inside the accepted plan and goals) stays with the builder or specialist that owns the files. A plan or spec change, or any expansion, goes to the planner: the planner authors the revision, and no reviewer, Oracle, or builder does.
- **Order.** The planner authors the revision, then a plan goal-fit check (B) (fit-review), then the applicable existing confirmation (Factory's spec and plan gates, or none where the flow has no gate), then resume the affected work. A PASS on an earlier plan does not cover the revised one.
- **Handoff and resume.** Every handoff and resume carries the verbatim original request and explicit amendments as the goal authority, plus the overall summary and goals as context. The summary is not authority and never replaces them. No new record schema or structured-file field is added: use the existing progress record or the conversation.
- **Expansion.** Oracle may recommend considering a justified in-goal expansion; this is advice, not authorization. Under fit-review's Expansion rule it goes to the planner as a revision request, and no expansion is authorized until the planner's revision passes independent review and any applicable confirmation.
- **Feature Builder.** A standalone Planner-to-Implementer handoff is a bypass: it must get the plan gate and classify each feedback item as a repair or a plan or spec change before implementation.
- **Reviewers.** A reviewer dispatched under a goal-fit check or review contract follows that contract's reply format, not the generic review summary.

## Quality Gates

- Every implementation must pass **Reviewer** before proceeding
- Every plan must pass the plan goal-fit check (B) (fit-review) before implementation begins; the Reviewer gate applies to implementations
- Coordinators should not skip review even for "simple" changes
- If a reviewer requests changes, the original specialist fixes them and re-review occurs

## Model Capacity Fallback

When a subagent stops on a model capacity, quota, session limit, or reset-wait failure (most often Claude), switch its **model** and keep its **agent**. This is automatic for those failures; do not ask first.

- **Same agent, same role.** Re-dispatch the same agent with the same task, permissions, and context (and session, where the harness supports it). Do not substitute an equivalent agent.
- **Model order, one attempt each.** Try the next model in the configured fallback order for that agent. When the order is exhausted, try the harness's known available default, unless it was already tried. Then stop; do not cycle back.
- **Never** retry the same unavailable model, and never wait blindly for a quota reset.
- **Only supported switching.** Change the model through per-call selection the runtime supports, using only fallback models and defaults that are already configured or exposed. Do not invent model IDs, and do not edit persistent or global config, accounts, or billing.
- **Blocker when nothing is left.** If no configured fallback or default is available, or per-call selection is unsupported, the affected task is reported BLOCKED with the question of which model to use. Its dependents stop; independent authorized work continues (see Autonomous Execution and Blockers).
- **Inspect before resuming.** Check what the failed attempt left in the working tree, then resume from that partial work. Never run two writers on the same files at once.
- **Keep review independent.** The reviewer stays a separate agent from the builder, even when the builder moves to a fallback model.
- **Disclose.** The final report names the original model, each fallback attempted, and the model that finished the work.

## Skills Integration

These skills complement subagent workflows:

| Skill                            | When to Use                                      |
| -------------------------------- | ------------------------------------------------ |
| `writing-plans`                  | Creating implementation plans before execution   |
| `subagent-driven-development`    | Executing plans with fresh subagent per task     |
| `executing-plans`                | Following through on plans in a separate session |
| `dispatching-parallel-agents`    | Multiple independent problems to solve           |
| `requesting-code-review`         | Structured review between implementation stages  |
| `receiving-code-review`          | Responding constructively to review feedback     |
| `verification-before-completion` | Quality checks before claiming work done         |
| `finishing-a-development-branch` | Completing work after all tasks pass review      |
| `orient-to-recent-work`          | Build context from recent project activity       |
| `brainstorming`                  | Structured ideation when scope is fuzzy          |
| `systematic-debugging`           | Structured root cause investigation              |
| `using-superpowers`              | Leveraging the full skill system                 |
