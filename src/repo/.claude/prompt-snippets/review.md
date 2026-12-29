# Code Review

Base review prompt: [/nitm:review-pr](review-pr.md) and [/nitm:review-staged](review-staged.md) share its categories and report format.

## Usage

```
/nitm:review {{SRC_DIR}}/feature/component.{{FILE_EXTENSION}}
/nitm:review feature-name
/nitm:review
```

> **🛑 Large reviews** (10+ files or 3+ domains): parallel specialists (Backend Architect, Frontend Developer, Reviewer, Documenter), merged by you (`.claude/rules-snippets/subagent-workflow.md`). After implementation, dispatch the Reviewer as a fresh subagent with NO shared context, so it does not anchor on work it watched.

## Process

Standards: [Coding Standards](../rules-snippets/coding-standards.md), [Testing](../rules-snippets/testing.md).

1. **Scope**: the given file or feature. If no argument, resolve local scope per the `code-review` skill: staged, unstaged, and new relevant files; name unrelated dirty files as skipped. Chat history only judges relevance.
2. **Context**: the changes, `AGENTS.md`, linked issues, base and head SHA. Load and follow the `code-review` skill for scope rules and the requirements source rule.
3. **Review** through the project-standards lens. Assess the requirements-fit lens per the code-review skill, or report it as not assessed. Never write a pass for an unassessed lens.

## Review Categories

- **Architecture & Patterns**: thin controllers, separation of concerns, fits `AGENTS.md` architecture
- **Functionality**: does what it should, edge cases, logic errors
- **Code Quality**: readable, small focused functions, clear names, no duplication, project conventions
- **Error Handling**: graceful, friendly to users, logged
- **Security**: input validation, authorization, sensitive data, no hardcoded secrets
- **Performance**: no N+1, needless work, or missing caching
- **Testing**: tests real behavior (not mocks), edge cases, not brittle
- **Documentation**: complex logic commented, public APIs and README current

## Report Format

```markdown
## Code Review: [file/feature]

### Strengths

### Findings

#### Critical 🔴
[Must fix before merge: security, data loss, broken functionality]

#### Important 🟡
[Should fix: performance, maintainability, error handling]

#### Minor 🟢
[Optional]

### Lenses

- Scope: <staged | unstaged | new | range <base>...HEAD | PR #n>
- Skipped: <unrelated dirty or untracked files, with reason | none>
- Project standards: <n findings, or pass with checks made>
- Requirements fit: <pass | n gaps | not assessed>
- Requirements source: <request | linked approved artifact at <exact path or link> | absent (requirements fit is not assessed)>

### Assessment

[✅ Approved | ⚠️ Approved with suggestions | ❌ Changes required]
```

## Review Loop

Critical issues MUST be fixed and re-reviewed. Important ones SHOULD be, then re-reviewed. Minor ones may be deferred. Verify any applied fix before marking the review complete.
