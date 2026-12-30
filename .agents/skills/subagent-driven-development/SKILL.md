---
name: subagent-driven-development
description: Use when executing implementation plans with independent tasks in the current session
---

In a monorepo, identify each affected app or package, read its applicable `AGENTS.md` alongside the root context, and use scoped test commands. For app-specific work, use `apps/<app>/docs/features/` (substitute the actual app name); follow project conventions for packages and cross-app work.

For the subagent workflow, use the project file `.claude/rules-snippets/subagent-workflow.md` when present; otherwise read the bundled [subagent-workflow.md](subagent-workflow.md). References below mean that selected input.

# Subagent-Driven Development

Execute a plan in this session with a fresh subagent per task and two reviews per task: spec compliance, then code quality. Without a plan, or with tightly coupled tasks, brainstorm or work manually; for a separate session use `executing-plans`.

Read and follow the selected subagent workflow, Split Before Dispatch in each authorized phase and after each reconciled batch. Pick agents by its Domain Specialist Selection; split multi-domain work into one task per domain.

## Direct Entry and Plan Changes

This skill starts only from a plan that has an explicit plan goal-fit check (B) PASS and any applicable existing confirmation, even when invoked directly. Stop if either is missing.

Classify each finding before repair. An ordinary repair stays with the implementer. A consequential finding (scope, approach, requirement, or plan) is not fixed: the implementer stops and reports it, and the coordinator sends it to the planner for revision, then the plan goal-fit check (B) and any applicable confirmation, before work resumes.

One broad planned task may use multiple scoped execution lanes when each lane's brief is bounded by the task's original acceptance criteria and has settled inputs and a disjoint writable scope; otherwise use one owner or run serially. When using the implementer prompt for a lane, provide its bounded task context directly at dispatch. In a split, lane workers do not stage or commit; one coordinator owns integration and the index, and commits only with the user's authorization.

## The Process

1. Read the plan once. Extract every task's full text and context, and create a todo list.
2. Dispatch implementers with [implementer-prompt.md](implementer-prompt.md). Each gets the task text and where it fits, not the plan file. Answer their questions fully before they proceed. Each implements, tests, self-reviews; no staging or commits.
3. Reconcile changed paths and the lane's uncommitted diff. Review the current uncommitted diff rather than relying only on `BASE_SHA..HEAD_SHA`, including newly created untracked paths.
4. Spec review with [spec-reviewer-prompt.md](spec-reviewer-prompt.md). Anything missing or extra is not done: the same implementer fixes it, then re-review.
5. Only after spec passes, quality review with [code-quality-reviewer-prompt.md](code-quality-reviewer-prompt.md). Same repair and re-review loop. Self-review replaces neither review: authors miss what they misunderstood.
6. Mark the task complete, then dispatch the next ready lanes.
7. After all tasks, dispatch a final review of the whole implementation, then use `finishing-a-development-branch`.

Never skip a review or proceed with unfixed issues. Never dispatch overlapping writers, or a dependent lane before its prerequisite is reviewed and reconciled. Independent lanes may run in parallel. If a subagent fails a task, dispatch a fix subagent with specific instructions rather than fixing it yourself, which pollutes your context. Don't repeat settled verification.

Related skills: `writing-plans` (creates the plan), `code-review` (reviewer template), `test-driven-development` (implementers).
