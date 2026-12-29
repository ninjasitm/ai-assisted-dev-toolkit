# Generate Task Checklist

Break the plan into a slim checklist; no prior specification is required. Acceptance criteria live in an applicable confirmed `spec.md`, otherwise in `plan.md` under **Requirements Source** and **Acceptance Criteria**; approach, files and effort live in `plan.md`. Do not repeat them.

## Usage

```
/nitm:tasks {{ISSUE_KEY}}-123
```

Small work (1-2 steps) needs no `tasks.md`: say a separate implementation command can handle it; do not implement it here.

## Process

1. **Load context**: `apps/{{APP_NAME}}/docs/features/{{ISSUE_ID}}-{{FEATURE_NAME}}/plan.md` and `AGENTS.md`. Read sibling `spec.md` when applicable and confirmed; ignore stale Specs on plan-only routes. Otherwise use `plan.md` under **Requirements Source** and **Acceptance Criteria** as the requirements source. Cover every requirement and acceptance criterion in the deliverables without copying them into the checklist; preserve applicable O → G → US → FR → AC references. If that source is missing or unclear, ask the user; do not require creating a specification.

2. **Consolidate**: group by deliverable (model + migration + factory = 1 task) and by layer or resource; nothing under 1-2 hours stands alone; no "Create X" / "Configure X" / "Test X" splits. Targets: simple (< 4 h) 2-3 tasks, medium (4-16 h) 3-5, complex (16-40 h) 5-8, large 8-12. Keep each task inside one app; cross-app work is a shared package task first, then app tasks.

3. **Write** `apps/{{APP_NAME}}/docs/features/{{ISSUE_ID}}-{{FEATURE_NAME}}/tasks.md`, one line per task:

   ```markdown
   # Tasks: {{ISSUE_ID}}-{{FEATURE_NAME}}

   - [ ] T1 Schema + migration for sessions — PROJ-124
   - [ ] T2 Login/logout endpoints [P]
   ```

   - **ID** `T<n>`, sequential, in dependency order. Tick `- [x]` once implemented and reviewed.
   - **Description**: what ships, not how. No file lists, effort, or acceptance criteria. Sub-bullets only when truly needed.
   - **`[P]`** only for different files and no shared state.
   - **` — <ticket key>`** is written by `/nitm:assign-tasks` once a ticket exists, never before.
   - Order: setup, tests before or alongside code (TDD), core, integration, polish.

4. **Report**: path, task count, `[P]` count, consolidation note ("Combined X items into Y tasks"). Next: `/nitm:implement-feature`, or `/nitm:assign-tasks` for tickets.

## Orchestrator Dispatch Guide

For `/nitm:implement-feature` or `/nitm:implement`: `[P]` tasks dispatch concurrently (`dispatching-parallel-agents`), others in dependency order, one specialist per task. Follow the shared delivery loop in `implement.md`; only the orchestrator accepts and ticks `[x]` after independent review and required evidence. This command only generates the checklist; do not dispatch implementation or bypass required human approval.
