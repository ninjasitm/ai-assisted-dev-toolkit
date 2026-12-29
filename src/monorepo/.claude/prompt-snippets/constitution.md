Create or update the project constitution at `docs/constitution.md`.

1. Load the existing one, if any, if any. Retain its original content for comparison.
2. Collect: project name and description, 3-5 non-negotiable principles, coding standards, architecture guidelines, testing requirements.
3. Draft from the template. Principles must be clear, testable and non-conflicting; version is semantic.
4. Save to `docs/constitution.md`.
5. **Review and accept** before reporting completion:
   - The orchestrator dispatches an independent, read-only reviewer with the original request, gathered requirements, original constitution (or confirmation it is new), saved file and validation results. It reviews the actual artifact for contradictions, unintended policy changes, and requirements coverage, returning `VERDICT: PASS` or `VERDICT: CHANGES` with blocking findings and section references.
   - Repair blocking findings within scope, repeat affected validation checks, and re-review the changed artifact independently. Repeat until PASS or blocked; unresolved policy decisions go to the user, never an invented amendment.
   - Only the orchestrator accepts, after an independent PASS and evidence for every requirement. If an independent reviewer is unavailable, report BLOCKED; self-review cannot substitute for independent acceptance.
   - Keep human/team approval and amendment governance separate from artifact acceptance. No commit, push or apply step.

## Constitution Template

```markdown
# {{PROJECT_NAME}} Constitution

**Version:** 1.0.0
**Last Updated:** {{DATE}}

## Preamble

{{PROJECT_DESCRIPTION}}

## Core Principles

### Principle 1: {{PRINCIPLE_1_NAME}}
{{PRINCIPLE_1_DESCRIPTION}}

### Principle 2: {{PRINCIPLE_2_NAME}}
{{PRINCIPLE_2_DESCRIPTION}}

## Standards

- {{STANDARD_1}}
- {{STANDARD_2}}

## Governance

- Amendments require team review
- Version increments: MAJOR (breaking), MINOR (additions), PATCH (fixes)
```
