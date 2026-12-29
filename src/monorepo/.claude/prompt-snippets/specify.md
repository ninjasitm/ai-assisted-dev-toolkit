# Create Feature Specification

Create a specification for the applicable confirmed outcome or PRD. Follow [outcome planning](../rules-snippets/outcome-planning.md) for routing, intake and traceability.

## Usage

```
/nitm:specify Add user authentication with OAuth2 support
```

## Process

> **📋 Context**: [Project Context](../rules-snippets/project-context.md), `AGENTS.md`, existing `apps/*/docs/features/`.

1. **Clarify Real Ambiguity** (only when needed):
   - Load and follow `grill-me` to assess new or materially changed intake. Ask only when scope, criteria or exclusions change what gets built; do not interview clear requests.
   - Conditional: offer a disposable prototype only when discussion and examples cannot settle one blocking behavior, UI, or state question and a runnable demo can. Get the user's permission; keep it isolated and synthetic, with no commits or external operations, and carry forward only the answer.
   - Conditional: for a domain term that blocks requirements, resolve it from examples and the existing glossary or ADRs first; ask only about unresolved intent, with no automatic glossary or ADR edits.
   - Record settled answers in the spec. Keep unanswered ones in **Open Questions** as `[NEEDS CLARIFICATION: question]`; an unanswered recommendation is not accepted.

2. **Generate Specification** at `apps/{{APP_NAME}}/docs/features/{{ISSUE_ID}}-{{FEATURE_NAME}}/spec.md`, specific, actionable and testable:

   ```markdown
   # Feature: {{FEATURE_NAME}}

   ## Overview
   [What this feature does and why it's needed]

   ## Outcome trace
   [PRD or confirmed outcome source: O → G → US → FR → AC → evidence.]

   ## User Stories
   - As a [user type], I want [goal] so that [benefit]

   ## Functional Requirements
   1. [Requirement 1]

   ## Non-Functional Requirements
   - Performance: [expectations]
   - Security: [considerations]
   - Scalability: [requirements]

   ## Acceptance Criteria
   - [ ] Criterion 1

   ## Technical Constraints
   - [Framework, library, integration requirements]

   ## Out of Scope
   - [What this feature does NOT include]

   ## Open Questions
   - [ ] [Questions needing clarification]
   ```

   Name a module boundary or interface only when it changes accepted behavior: state what callers can rely on, with no file paths or code. Leave implementation design to `/nitm:plan`.
   _Attribution: the interface-decision rule is adapted from mattpocock/skills (MIT), `skills/engineering/to-spec/SKILL.md` at commit `d65391149dbb5fe76478e76fa8d5122b2aa5a70e`. No text is copied._

3. **Review and Accept the Specification**:
   - Run the spec goal-fit check (A) with the brief (read and follow [fit-review](../rules-snippets/fit-review.md)) with the original request (verbatim, with any later user amendments), intake answers and `spec.md`. Use read-only Oracle for this goal-fit check; if Oracle is unavailable, use a fresh independent reviewer. Report BLOCKED only when neither can run. The author's self-review does not count.
   - The checker traces requirements and criteria both ways against the request, checks each is testable, and returns `VERDICT: PASS` or `VERDICT: CHANGES` with blocking findings and section references. A finding that needs a user decision is blocking, marked `requires user decision; do not auto-repair`; stop and ask the user.
   - Repair blocking findings within scope and repeat the check on the changed spec independently, until PASS, blocked or the user decides. Stop as BLOCKED with the reason when a repair changes nothing or the same finding returns unchanged. A goal change from the check is a user decision, not a repair. Open decisions block PASS until the user resolves them.
   - Only the orchestrator presents the spec for human confirmation, and only after an explicit independent PASS. If neither checker can run, report BLOCKED; self-review cannot substitute for independent acceptance. Acceptance is separate from human approval: the human still confirms the spec.

4. **Report Completion** only after artifact acceptance: feature directory, spec path, branch if you created one (optional: `git checkout -b feature/{{FEATURE_NAME}}`), ready for `/nitm:plan`.
