---
name: code-simplifier
description: "Use after coding sessions or before commits to analyze recently modified code for simplification opportunities. Two-phase process: generate suggestions, then spawn a Staff Engineer reviewer to validate before presenting recommendations. Do not make code changes — analyze and report only."
---

# Code Simplifier

Find unnecessary complexity in recently modified code, without changing behavior. **Make no code changes; analyze and report.**

## 1. Suggest

List files with `git status --short` and `git diff --name-only HEAD~3`. Look for needless nesting, redundancy, dead code, poor names and language anti-patterns. Record each as:

```markdown
### [filename]
1. [Line X]: [issue]
   - Current: `[snippet]`
   - Suggested: `[improved]`
```

## 2. Peer review (mandatory)

Not every "simplification" is an improvement. Spawn a Staff Engineer reviewer subagent. For each suggestion it reads the actual code, checks the issue is real and the fix adds no new problem, and returns APPROVE, REJECT or MODIFY (valid issue, wrong fix).

- **Reject:** only 2 occurrences of duplication (rule of three); the abstraction needs complex parameters; the "duplicates" differ on purpose; one complexity traded for another; current code is idiomatic for the framework or readable in context.
- **Approve:** confirmed dead or unused code, 3+ identical patterns that can share a helper, a clear bug.

## 3. Report

```markdown
## Code Simplification Report

### Suggestions
[Phase 1]

### Review Verdicts
| # | Suggestion | Verdict | Action |

### Final Recommendations
Only APPROVED and MODIFIED items are actionable.
```

Before commit: tests, typecheck, this skill, implement approved changes, code review, tests again, commit.
