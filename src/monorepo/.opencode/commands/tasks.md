---
description: "Generate an actionable task list from a specification or plan"
---

# Generate Task List

## Agent Dispatch

> **Recommended agent:** `planner`
> Task breakdown and management

## Arguments

$ARGUMENTS

## Project input or bundled fallback

If `.claude/prompt-snippets/tasks.md` exists in the current project, read and follow it instead of the primary bundled fallback below. Otherwise follow the primary bundled fallback. For each supporting input named below, use the project's file when present; otherwise use its bundled fallback. Resolve project paths from the project root. Load named skills by skill ID, not by a project-local path.

For a monorepo, locate the existing feature under `apps/<app>/docs/features/` or `packages/<package>/docs/features/` and write the checklist beside its plan. Ask if the target is unclear. Keep each task within one app or package where possible; schedule shared package work before dependent app work. For a single repository use root `docs/features/`.

## Primary bundled fallback

# Generate Task Checklist

Break the implementation plan into a slim task checklist; no prior specification is required.

`tasks.md` is a checklist only. Acceptance criteria live in `spec.md` when present, otherwise in `plan.md` under **Requirements Source** and **Acceptance Criteria**; approach, files, and effort live in `plan.md`. Do not repeat them here.

## Usage

```
/tasks {{ISSUE_KEY}}-123
/tasks docs/features/user-authentication/tasks.md
```

## When Not to Create tasks.md

Small work (1-2 steps) needs no `tasks.md`. Report that a separate implementation command can handle it; do not implement it in this command.

## Consolidation Rules (CRITICAL)

### Target Task Counts

| Feature Complexity  | Total Tasks |
| ------------------- | ----------- |
| Simple (< 4 hours)  | 2-3         |
| Medium (4-16 hours) | 3-5         |
| Complex (16-40 hrs) | 5-8         |
| Large (40+ hours)   | 8-12        |

### Principles

- **Group by deliverable**: combine work that ships together (model + migration + factory = 1 task)
- **Bundle by layer or resource**: all service work for one area, all endpoints for one resource
- **Avoid micro-tasks**: nothing under 1-2 hours standalone
- **Limit phases**: combine Foundation + Implementation when small

Before finalizing, ask: Can adjacent tasks merge? Would one developer naturally finish these together? Does each task show meaningful progress?

## Process

1. **Load context**: Read `docs/features/{{ISSUE_ID}}-{{FEATURE_NAME}}/plan.md` and `AGENTS.md` (project patterns). Read sibling `spec.md` when present; otherwise use `plan.md` under **Requirements Source** and **Acceptance Criteria** as the requirements source. Cover every requirement and acceptance criterion in the deliverables without copying them into the checklist. If that source is missing or unclear, ask the user; do not require creating a specification.

2. **Write `docs/features/{{ISSUE_ID}}-{{FEATURE_NAME}}/tasks.md`** in the format below.

3. **Report**: tasks file path, task count, number of `[P]` tasks, and the consolidation note ("Combined X items into Y tasks"). Next step: `/implement-feature`, or `/assign-tasks` to create tickets.

## Task Line Format

```markdown
# Tasks: {{ISSUE_ID}}-{{FEATURE_NAME}}

- [ ] T1 Schema + migration for sessions — PROJ-124
- [ ] T2 Login/logout endpoints [P]
- [ ] T3 Login form + error states [P]
```

Each task is one line:

- **Checkbox** `- [ ]`. Tick to `- [x]` once the task is implemented and reviewed.
- **ID** `T<n>`, sequential, in dependency order.
- **Description**: short and deliverable-focused (what ships, not how). No file lists, effort, or acceptance criteria.
- **`[P]`** only when the task can run in parallel (different files, no shared state). Omit otherwise.
- **` — <ticket key>`** appended after an em dash once a ticket exists. Written by `/assign-tasks`; never added before the ticket is created.
- **Sub-bullets** only when a task truly needs them (rare).

Ordering: setup before implementation; tests before or alongside code (TDD); core before integration; polish last. Tasks that touch the same files run sequentially and are never `[P]`.

## Anti-Patterns

❌ One task per file, per CRUD operation, or split into "Create X" / "Configure X" / "Test X"
❌ Standalone setup tasks under 1 hour

✅ All database work for an entity
✅ All API endpoints for a resource
✅ All configuration and setup for the feature

## Orchestrator Dispatch Guide

When this list is used by `/implement-feature` or `/implement`:

- **`[P]` tasks**: dispatch one subagent per task concurrently, using `dispatching-parallel-agents`
- **Other tasks**: execute in dependency order, one subagent per task
- **Domain routing**: match each task to a specialist (Backend Architect, Frontend Developer, API Specialist, etc.)
- **Review gate**: follow the shared delivery loop in `implement.md`; only the orchestrator accepts and ticks `[x]` after independent review and required evidence. This command only generates the checklist; do not dispatch implementation or bypass required human approval.
