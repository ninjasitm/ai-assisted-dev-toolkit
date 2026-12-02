---
description: "Review currently staged files before committing"
---

# Review Staged Files

## Agent Dispatch
| Agent | When to use |
|-------|-------------|
| `reviewer` | Standard pre-commit review — correctness, style, patterns |
| `oracle` | Complex staged change — trade-offs, security, scalability |


$ARGUMENTS

## Project input or bundled fallback

If `.claude/prompt-snippets/review-staged.md` exists in the current project, read and follow it instead of the primary bundled fallback below. Otherwise follow the primary bundled fallback. For each supporting input named below, use the project's file when present; otherwise use its bundled fallback. Resolve project paths from the project root. Load named skills by skill ID, not by a project-local path.

## Primary bundled fallback

# Review Staged Files

Review the current staged files before committing.

> **📋 Builds on `.claude/prompt-snippets/review.md` (or its supporting bundled fallback)** — Uses the same review categories and report format. This prompt adds staged-files-specific context loading and a pre-commit focus.

## Usage

```
/review-staged
```

## Process

1. **Load Staged Context**:
   - Run `git diff --cached` to get all staged changes
   - Run `git diff --cached --stat` for a summary of affected files
   - Read and follow the `code-review` skill for the requirements source and lens rules
   - Evidence boundary: the staged index only, via `git diff --cached`. Do not read unstaged changes or untracked files as review input, even when dirty. If nothing is staged, stop and report that. Do not fall through to unstaged or untracked changes
   - Load `AGENTS.md` for project patterns
   - Identify the scope of changes (feature, fix, refactor, etc.)

2. **Apply Review Checklist**:
   - Apply all review categories from `.claude/prompt-snippets/review.md` (or its supporting bundled fallback) (Architecture & Patterns, Functionality, Code Quality, Error Handling, Security, Performance, Testing, Documentation)
   - Focus on issues that should block this specific commit
   - Assess the requirements-fit lens per the code-review skill against the staged change, or report it as not assessed

3. **Pre-Commit Checks**:
   - [ ] Documentation updated (see `.claude/rules-snippets/documentation.md`)
   - [ ] No debug code, console logs, or TODO comments left in
   - [ ] No secrets, credentials, or sensitive data
   - [ ] Changes match the commit message scope

4. **Output Format**:

   Use the standard report format from `.claude/prompt-snippets/review.md` (or its supporting bundled fallback). The Lenses block scope is `staged`.

   If issues are found, recommend either fixing before commit or creating a follow-up task.

## Supporting bundled fallback: .claude/prompt-snippets/review.md

Use `.claude/prompt-snippets/review.md` when present in the project; otherwise follow this copy.

# Code Review

Comprehensive code review checklist for quality, security, and maintainability.

> **📋 This is the base review prompt.** [/review-pr](review-pr.md) and [/review-staged](review-staged.md) build on this with scenario-specific guidance. All three share the same review categories and report format defined here.

## Usage

```
/review <source-directory>/feature/component.<file-extension>
/review feature-name
/review
```

## Orchestrator Checkpoint

> **🛑 For large PRs** (10+ files or 3+ domains): Dispatch specialist reviewers in parallel:
>
> - **Backend Architect** → architecture, API design, database
> - **Frontend Developer** → UI, components, accessibility
> - **Reviewer** → code quality, SOLID, DRY
> - **Documenter** → documentation completeness
>   Each reviewer returns findings independently; the orchestrator merges results.
>   See `.claude/rules-snippets/subagent-workflow.md` for patterns.

> **🛑 Subagent isolation**: For independent quality reviews (especially after implementation), dispatch the Reviewer as a fresh subagent with NO shared conversation context. Shared context creates anchoring bias and causes reviewers to rubber-stamp work they watched being built.

## Process

> **📋 Standards**: Review against `.claude/rules-snippets/coding-standards.md` and `.claude/rules-snippets/testing.md`.

1. **Determine Context**:
   - If file path provided, review that file
   - If feature name provided, review related files
   - If no argument, resolve local scope per the `code-review` skill: staged, unstaged, and new relevant files. Skip unrelated dirty files and name them. Use chat history only to judge relevance

2. **Load Context**:
   - Retrieve file contents and changes
   - Load `AGENTS.md` for project patterns
   - Check linked issues if available
   - **Git context** (when reviewing changes): note the base SHA (before changes) and head SHA (after changes) to scope the diff
   - Read and follow the `code-review` skill for scope rules and the requirements source rule

3. **Conduct Review**:
   Apply the review checklist through the project-standards lens. Assess the requirements-fit lens per the code-review skill, or report it as not assessed. Never write a pass for an unassessed lens.

## Review Categories

### Architecture & Patterns

- [ ] Controllers/handlers are thin (business logic in services/models)
- [ ] Proper separation of concerns
- [ ] Appropriate use of design patterns
- [ ] Follows project architecture from `AGENTS.md`

### Functionality

- [ ] Code does what it's supposed to do
- [ ] Edge cases are handled
- [ ] No obvious bugs or logic errors

### Code Quality

- [ ] Code is readable and well-structured
- [ ] Functions are small and focused
- [ ] Variable names are descriptive
- [ ] No code duplication
- [ ] Follows project conventions from `AGENTS.md`

### Error Handling

- [ ] Errors are handled gracefully
- [ ] User-facing errors are friendly
- [ ] Errors are logged appropriately

### Security

- [ ] No security vulnerabilities
- [ ] Input validation is present
- [ ] Authorization checks in place
- [ ] Sensitive data handled properly
- [ ] No hardcoded secrets or credentials

### Performance

- [ ] No obvious performance issues
- [ ] Database queries optimized (no N+1)
- [ ] Appropriate caching where needed
- [ ] No unnecessary loops or operations

### Testing

- [ ] Tests verify actual behavior (not mocked behavior)
- [ ] Edge cases covered
- [ ] Tests are readable and maintainable
- [ ] No brittle or over-specified tests

### Documentation

- [ ] Complex logic is commented
- [ ] Public APIs are documented
- [ ] README updated if needed

## Report Format

```markdown
## Code Review: [file/feature]

### Strengths

[What was done well — call out good patterns, clean code, solid testing]

### Findings

#### Critical 🔴

- [Must fix before merge — security issues, data loss risks, broken functionality]

#### Important 🟡

- [Should address — performance problems, maintainability concerns, missing error handling]

#### Minor 🟢

- [Optional improvements — style inconsistencies, naming suggestions, documentation gaps]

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

After findings are reported:

1. **Critical issues**: MUST be fixed before proceeding. Re-review after fixes.
2. **Important issues**: SHOULD be fixed. Reviewer re-reviews after fixes.
3. **Minor issues**: Can be deferred or fixed at implementer's discretion.

If fixes are applied, verify them before marking the review complete.
