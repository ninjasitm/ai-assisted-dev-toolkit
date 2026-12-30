# Implement Feature

Implement a feature by running its ready task lanes, each through the delivery loop.

## Usage

```
/nitm:implement-feature {{ISSUE_KEY}}-123
/nitm:implement-feature docs/features/{{FEATURE_NAME}}/tasks.md
```

> **🛑 First read [implement.md](implement.md).** Every task and the whole feature run its delivery loop. Dispatch builders directly: no planning skill, and no spec or plan written first. **Feature Builder** may build a task, but its own review never replaces the independent one, and only you accept.

> **📋 Standards**: [Coding Standards](../rules-snippets/coding-standards.md), [Testing](../rules-snippets/testing.md), [Documentation](../rules-snippets/documentation.md) (pre-commit checklist).

1. **Load Feature Context**:
   - The supplied feature text or task list is the requirement; no spec or plan is required. Read whichever of `spec.md`, `plan.md`, `tasks.md` exist in `docs/features/{{ISSUE_ID}}-{{FEATURE_NAME}}/` as context, plus `AGENTS.md`.
   - Derive acceptance criteria and real checks (implement.md step 1). Preserve the original full-feature text, acceptance criteria, and real checks separately for aggregate review; task-local inputs never overwrite them.

2. **Parallelization Analysis**:
   - Scan the task list for independent tasks; verify `[P]` hints against write sets. Route each lane by domain (UI lanes: UI Work Routing section of [subagent-workflow](../rules-snippets/subagent-workflow.md)).
   - An approval gate that already applies (for example a Factory spec or plan gate) must be confirmed before dispatch; honor it. This flow adds no new spec or plan approval requirement.
   - Batch all ready lanes per [Split Before Dispatch](../rules-snippets/subagent-workflow.md#split-before-dispatch) (`dispatching-parallel-agents`). Shared write paths or output dependencies stay sequential. Tasks with an unknown or undeclared write set → keep sequential. Check whole-feature and integration constraints (shared files or config, feature-level checks, single-owner fixtures or output) before batching. A serial host runs the batch in order.
   - Schedule with `autonomous-mode`: park only a blocked task and its dependents; human-only items last. C and D apply only with an accepted spec or plan: C then gates each task's first build and D runs at aggregate review, not per task. Follow fit-review's decision and repair rules.

3. **Create Feature Branch**, then take the baseline snapshot (implement.md step 1), both before any build:

   ```bash
   git checkout -b feature/{{FEATURE_NAME}}
   git pull origin dev
   ```

4. **Task Implementation.** For each dependent task, in dependency order (independent ready lanes run as a batch per step 2; their loops continue while integration writes run one at a time):

   a. **Mark Task In Progress**

   b. **Research & Understand** similar patterns, referenced files and dependencies. Then bind the current task's original text unchanged, task-local acceptance criteria, and applicable real checks (implement.md step 1) for builder, verify, reviewer and acceptance. Do not use another task's criteria or require later tasks to pass. Check C also gets the full-feature summary and goals. Keep the saved baseline unchanged.

   c. **Delivery loop for the task** (implement.md steps 2–5; no D here). The builder updates the docs the task requires: `README.md` (setup, commands, env vars), `CHANGELOG.md` `[Unreleased]`, and a feature `spec.md`/`plan.md` only if one exists. A parked mandatory task is never ticked or reported complete.

   d. **Commit the Task** (coordinator only, after acceptance and explicit user commit approval): follow the Commit rule in [implement.md](implement.md), with the task's accepted paths.

   ```bash
   git commit -m "feat({{SCOPE}}): {{DESCRIPTION}}"
   ```

   e. **Mark Task Complete** (coordinator only, after the commit): in a slim `tasks.md`, tick `- [x]` on the task's line. In a legacy one, tick only checkboxes under the current task's heading, never under others; if it has none, report "no checkboxes under <heading>; nothing ticked".

5. **Feature Review** (aggregate loop, every round):
   - Restore the saved full-feature text, acceptance criteria, and real checks as inputs.
   - **Implementation review D** (only with an accepted spec or plan; before aggregate verification and review): follow [fit-review](../rules-snippets/fit-review.md) for D, including decisions, repairs, reuse and expansion: a finding that needs a user decision is asked, not repaired. Give the reviewer the feature text and amendments, summary and goals, the spec and plan, and the changed files against the merge-base, including uncommitted and new ones. Only the explicit `VERDICT: PASS` releases aggregate verification and review. With no fresh independent reviewer, aggregate acceptance is `BLOCKED`.
   - Run implement.md steps 3, 4 and 5 for the **whole feature**, against every requirement from step 1, not only the last task.
   - Review scope: `git diff $(git merge-base dev HEAD)` plus untracked files, read directly (never only `dev...HEAD`, which misses them). Compare preexisting files with the baseline copies.
   - Route each ordinary repair finding once, to one root-cause owner, not the builder that owns each file. If it spans scopes, first stop the prior writers (each confirmed done or stopped), reconcile their paths, then give one owner the whole root cause. Repairs stay uncommitted; D (if it ran), steps 3–5 and review repeat.
   - Exits are implement.md's, with no round limit; only acceptance succeeds. In autonomous mode, start this only once every mandatory task is accepted; a parked one means the feature is not accepted.

6. **Create Pull Request** (only after the feature review is accepted):

   a. **Final Validation**: run the project's full required regression checks once on the final integrated tree. All must pass. Any edit after this run requires revalidation.

   **Each commit and deployment requires the user's explicit approval; pushes and PRs do too, except an approved Factory job's own feature-branch push and PR into `dev` under the standing policy in `AGENTS.md`. Tracker writes require authorization for the exact action. Acceptance alone is not consent.** Without approval, stop before that action, report it as pending and ask.

   b. **Commit and publish**: commit still-uncommitted accepted changes once, by path (skip when nothing is staged; no repair-only commits).

   ```bash
   git commit -m "feat({{SCOPE}}): {{DESCRIPTION}}"   # only with explicit user commit approval
   ```

   For an approved Factory job, use `nitm factory publish <job>` via the [maintainer Factory wrapper](../../.agents/skills/factory/SKILL.md); never use `git push` or `gh pr create`. Otherwise, obtain separate user approvals before pushing the feature branch and creating a PR targeting `dev` with feature summary, AC evidence and testing notes.

7. **Report Status**: tasks accepted, blocked or awaiting decision; feature verdict `ACCEPTED`, `BLOCKED` or `NOT ACCEPTED` with open items; PR URL only when accepted.

**No placeholders** ("Coming Soon") and no partial features. TDD is mandatory. One logical change per commit.
