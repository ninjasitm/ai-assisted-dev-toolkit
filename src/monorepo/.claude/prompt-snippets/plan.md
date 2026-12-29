# Plan Feature Implementation

Plan the supplied feature or requirement. `/nitm:plan` never executes the work; a prior specification is not always required.

## Usage

```
/nitm:plan {{ISSUE_KEY}}-123
/nitm:plan apps/{{APP_NAME}}/docs/features/user-authentication/spec.md
```

> **🛑 Complex multi-domain features:** dispatch **Researcher** subagents in parallel per domain, and use the `writing-plans` skill (dispatch rules below). This command's artifact-only scope, source preservation, template and review gates override that skill's execution handoff, worktree and commit procedures. Stop after reporting the accepted artifacts.

> **Dispatching for this command:** read only the parts of [subagent-workflow](../rules-snippets/subagent-workflow.md) that apply, instead of all of it: Split Before Dispatch (parallel agents), UI Work Routing (UI work), Model Capacity Fallback (capacity, quota or rate-limit failure).

> **Intake and routing**: read and follow [outcome planning](../rules-snippets/outcome-planning.md) first; its precedence and exceptions govern. Before writing a plan, complete the selected route's applicable PRD or outcome definition and Spec, including the Spec's independent check and human confirmation. Architecture patterns: [Patterns](../rules-snippets/patterns.md).

## Process

1. **Load Feature Context** (`AGENTS.md`, `docs/constitution.md`, relevant code): Determine the target app (`apps/{{APP_NAME}}/`).
   - Load and follow `grill-me` to assess every new or materially changed intake. Ask targeted questions only for consequential uncertainty; unchanged compatible resumes reuse their confirmed intake. Do not require a specification for an eligible exception.
   - Conditional: offer a disposable prototype only when discussion and examples cannot settle one blocking behavior, UI, or state question and a runnable demo can. Get the user's permission; keep it isolated and synthetic, with no commits or external operations, and carry forward only the answer.
   - Conditional: for a domain term that blocks requirements, resolve it from examples and the existing glossary or ADRs first; ask only about unresolved intent, with no automatic glossary or ADR edits.
   - UI work: follow the UI Work Routing section of [subagent-workflow](../rules-snippets/subagent-workflow.md).
   - Use an applicable confirmed specification; ignore stale specifications on the plan-only route.
   - Without an existing specification, persist the original supplied requirements and acceptance criteria verbatim in `plan.md` under **Requirements Source** and **Acceptance Criteria**, including the source path or issue key when available. Preserve constraints; label any derived criteria or assumptions separately and ask the user about unclear or missing criteria rather than inventing approval. This plan is the durable requirements source for `/nitm:tasks` and `/nitm:assign-tasks`.
   - With an existing specification, link to its requirements and acceptance criteria instead of duplicating them. Surface conflicts with the request before proceeding. On re-entry from plan-only, remove copied **Requirements Source** and **Acceptance Criteria** text that the approved specification supersedes; keep the original source link and the goal-fit check and plan confirmation records.

2. **Generate** `apps/{{APP_NAME}}/docs/features/{{ISSUE_ID}}-{{FEATURE_NAME}}/plan.md` from the template below, covering functional and non-functional requirements, dependencies and integrations, exact file paths, and independent tasks marked `[P]`.
   - **Approach note for later C**: record planned files, approach, QA, and focused lanes (owners, dependencies, checks) or a concrete one-builder reason, with goal and spec input revisions; record the final plan digest after writing. It adds no acceptance criteria or gate. An implementation workflow must still run independent C before any applicable build, reusing the note when inputs are unchanged.
   - If needed, add `research.md`, `data-model.md` or `api-contract.md` in the same folder.

3. **Review and Accept Planning Artifacts**:
   - The orchestrator runs the plan goal-fit check (B) with the brief (read and follow [fit-review](../rules-snippets/fit-review.md)) with the original request, requirements/context and the actual artifact paths. The checker reads the whole brief; you need only its Goal sources, Plan goal-fit check (B), Checkpoints and dispatch, and Verdicts sections. Use read-only Oracle for this goal-fit check; if Oracle is unavailable, use a fresh independent reviewer. Report BLOCKED only when neither can run. The author's self-review does not count. It checks completeness, dependencies/order, actionability and coverage, trace goals and plan items both ways, and returns `VERDICT: PASS` or `VERDICT: CHANGES` with blocking findings and section references. A finding that needs a user decision is blocking, marked `requires user decision; do not auto-repair`; stop and ask the user.
   - Repair blocking findings within scope, repeat affected artifact checks, and repeat the plan goal-fit check (B) on the changed artifacts independently. Repeat until PASS or blocked, or until the user decides. Stop as BLOCKED with the reason when a repair changes nothing or the same finding returns unchanged. A goal change from the check is a user decision, not a repair. Open decisions block PASS until the user resolves them.
   - Only the orchestrator presents the plan for human confirmation, and only after an explicit independent PASS and evidence for every requirement and every applicable artifact check. If neither Oracle nor a fresh independent reviewer can run, report BLOCKED; self-review cannot substitute for independent acceptance.
   - This is a lightweight artifact check, not a code build loop: do not implement the plan, run runtime build/TDD/git procedures, or add commit, push, or apply steps. Keep human confirmation separate from the goal-fit PASS.

4. **Report Completion** (only after artifact acceptance and human confirmation): plan path, extra artifacts, ready for `/nitm:tasks`.

## Plan Template

```markdown
# Implementation Plan: {{FEATURE_NAME}}

## Overview
[Feature description and goals]

## Requirements Source
[Without a specification: original requirements verbatim and source path/issue key. Otherwise: link to the specification's.]

## Acceptance Criteria
[Without a specification: original criteria verbatim; label derived ones. Otherwise: link.]

## Architecture
[Components, relationships, data flow]

## Approach note for C
[Planned files, approach, QA, lanes and checks or one-builder reason; goal and spec input revisions]

## Tech Stack
- {{FRAMEWORK}}: [usage]
- {{DATABASE}}: [usage]

## File Structure
- `{{SRC_DIR}}/{{FEATURE_NAME}}/index.{{FILE_EXTENSION}}` - Entry point

## API Design
[Endpoints, inputs, outputs]

## Database Changes
[Schema modifications]

## Testing Strategy
[Unit, integration, E2E]

## Security
[Authentication, authorization, validation]

## Open Questions
- [ ] Question 1
```
