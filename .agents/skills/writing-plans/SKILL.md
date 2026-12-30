---
name: writing-plans
description: Use when you have a spec or requirements for a multi-step task, before touching code
---

In a monorepo, identify each affected app or package, read its applicable `AGENTS.md` alongside the root context, and use scoped test commands. For app-specific work, use `apps/<app>/docs/features/` (substitute the actual app name); follow project conventions for packages and cross-app work.

# Writing Plans

Write for a skilled developer who knows nothing about this codebase, toolset or domain, and is weak on test design. DRY, YAGNI, TDD, frequent commits.

Announce at start: "I'm using the writing-plans skill to create the implementation plan."

Run in a dedicated worktree. Save to `docs/features/{{ISSUE_ID}}-{{FEATURE_NAME}}/plan.md`.

## Header

```markdown
# [Feature Name] Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use executing-plans to implement this plan task-by-task.

**Goal:** [One sentence]
**Architecture:** [2-3 sentences]
**Tech Stack:** [Key technologies]

---
```

## Tasks

Each step is one 2-5 minute action.

```markdown
### Task N: [Component Name]

**Files:**
- Create: `exact/path/to/file.py`
- Modify: `exact/path/to/existing.py:123-145`
- Test: `tests/exact/path/to/test.py`

**Step 1: Write the failing test** (complete code)
**Step 2: Run it** - Run: `pytest tests/path/test.py::test_name -v` - Expected: FAIL with "function not defined"
**Step 3: Write minimal implementation** (complete code)
**Step 4: Run it again** - Expected: PASS
**Step 5: Commit** (only if the executing flow commits: the coordinator, with the user's authorization, never a worker) - `git add <exact files> && git commit -m "feat: add specific feature"`
```

Give complete code (not "add validation"), exact commands with expected output, docs to check, and reference relevant skills by name.

## Plan Review Before Handoff

Before the execution handoff, run the plan goal-fit check (B) (fit-review) on the saved plan, with the original request, amendments, and the overall summary and goals as context. The plan is execution-ready only after an explicit PASS and any applicable human confirmation. A revised plan is checked again before it is handed off.

## Execution Handoff

Offer the choice:

> Plan complete and saved to `<path>`. Two execution options:
> 1. **Subagent-Driven (this session):** fresh subagent per task, review between tasks
> 2. **Parallel Session:** open a new session in the worktree with executing-plans, batches with checkpoints
>
> Which approach?

Use `subagent-driven-development` for 1; for 2 the new session uses `executing-plans`.
