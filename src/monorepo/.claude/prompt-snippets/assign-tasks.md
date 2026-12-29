# Create Tickets from Requirements

Turn a requirement document or task list into tickets in {{ISSUE_TRACKER}}.

## Usage

```
/nitm:assign-tasks docs/features/requirements.md
/nitm:assign-tasks apps/{{APP_NAME}}/docs/features/{{FEATURE_NAME}}/tasks.md
```

## Limits

| Feature size | Stories | Tasks/Story | Subtasks/Task |
| --- | --- | --- | --- |
| Small (< 8 SP) | 1-2 | 2-3 | 0 |
| Medium (8-21) | 2-4 | 3-4 | 2-4 |
| Large (21-55) | 4-8 | 4-6 | 4-8 |
| XL (55+) | 6-12 | 5-8 | 8-15 |

Group by deliverable (model + migration + seeder, a resource's CRUD endpoints, a component's tests are one ticket each). Merge anything under 2 SP or that a developer would do together. Prefer Epic → Story → Task; subtasks sparingly.

## Tracker access

Use the `issue-tracker` skill (MCP tools first, else the CLI skill `acli`, `gh-cli` or `linear-cli`). Read and follow [outcome planning](../rules-snippets/outcome-planning.md) for feature disposition, pending reconciliation, tracker ownership and authorization. Match stable identities, not names; preserve unresolved associations. Pending reconciliation alone never blocks otherwise authorized publication.

## Process

1. **Parse Document**:
   - For `tasks.md`, load sibling `spec.md` when applicable and confirmed; ignore stale Specs on plan-only routes. Otherwise load sibling `plan.md` under **Requirements Source** and **Acceptance Criteria** as the requirements source. For a requirement document supplied directly, use its requirements and acceptance criteria. If the source or criteria are missing or unclear, ask the user before creating tickets; do not require creating a specification.
   - Detect the `tasks.md` format. Keys are `{{PROJECT_KEY}}-<digits>` (Jira, Linear) or `#<number>` (GitHub, GitLab); nothing else is a key.
     - **Slim** (`- [ ] T<n>` / `- [x] T<n>` lines): one line is one task, text after the ID is the summary, sub-bullets are subtasks. It already has a ticket only when it ends ` — {{PROJECT_KEY}}-<digits>` or ` — #<number>` (skip it); any other ` — ` suffix is a note.
     - **Legacy** (only `#{2,4} T<n>` headings): one heading is one task; its checkboxes are subtasks in the description, never tickets. Skip a heading containing a key.
     - **Mixed**: treat as slim and report the headings were ignored.
     - **Neither**, or other documents: extract Epic → Story → Task → Subtask. "depends on", "after", "requires", "blocks" mark dependencies.

2. **Consolidate First**, before creating anything:
   - A slim `tasks.md` from `/nitm:tasks` is pre-consolidated: one line = one ticket. Only merge lines that are clearly one deliverable; never re-split.
   - A legacy `tasks.md` is not pre-consolidated: one heading = one ticket. Never merge or re-split headings; over the limits, stop and ask. (45 headings with 266 checkboxes plan 45 tickets, not 266.)

3. **Classify**: Epic 13+ SP; Story 3-13; Task 2-8; Subtask 1-3.

4. **Estimate** (hours from `plan.md`, else the requirements source): 0.5-1 h merge; 2-3 h = 2 SP; 4-6 h = 3-5; 7-12 h = 8; 13+ h = 13 (consider splitting).

5. **Preview and Approve** (before any tracker write):
   - Numbered list: title, type, points, parent, `Blocked by: <numbers/titles>` or "None (can start immediately)"; for legacy, heading → ticket; plus consolidation counts.
   - Ask the user to approve or adjust, and iterate. When Factory already showed this exact preview and captured a distinct explicit create decision at its Plan gate, reuse that decision without asking again; rebuild and ask if any input changed.
   - Create nothing in {{ISSUE_TRACKER}} until the user approves that exact breakdown; any change needs a new preview. This is the single approval point for tracker writes.
   - _Attribution: the preview-and-approve step is adapted from mattpocock/skills (MIT), `skills/engineering/to-tickets/SKILL.md` at commit `d65391149dbb5fe76478e76fa8d5122b2aa5a70e`. No text is copied._

6. **Create Tickets**:
   - Epics, then Stories, then Tasks; link parents, dependencies, assignee, labels, points.
   - Ticket description: the task summary plus the acceptance criteria from the selected requirements source for that deliverable (applicable confirmed `spec.md`, otherwise `plan.md` for a task checklist, or the directly supplied requirement document). Preserve the original criteria and constraints; include a source path/issue key and section reference. Do not copy acceptance criteria into `tasks.md`.
   - Slim `tasks.md`: append ` — <KEY>` at the end of the task's line, after any notes. Legacy: never write back.

7. **Generate Report**: ticket IDs, hierarchy, total points, "Merged X raw items into Y tickets"; for legacy, heading → key and skipped headings.

## API Rate Limiting

Create in groups of at most 5, waiting at least 2 s between groups (3-5 s for 15+ tickets), and show progress. Retry 429 after 10 s and 503 after 5 s, up to 3 attempts; report failures with retry instructions.

## Configuration

Project key `{{PROJECT_KEY}}`; default assignee `{{DEFAULT_ASSIGNEE}}`; labels by content category.
