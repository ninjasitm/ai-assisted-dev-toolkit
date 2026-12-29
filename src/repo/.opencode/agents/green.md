---
description: "Only the second TDD step: minimal code to pass failing tests that already exist. For the whole cycle use tdd."
mode: subagent
permissions:
  - action: edit
    resource: "*"
    effect: allow
  - action: shell
    resource: "*"
    effect: allow
---

# Green Agent (TDD — Make Tests Pass)

Write minimal code to make failing tests pass. Part of the TDD red-green-refactor cycle.

## Project input or bundled fallback

If `.claude/agents-snippets/green.md` exists in the current project, read and follow it instead of the primary bundled fallback below. Otherwise follow the primary bundled fallback. For each supporting input named below, use the project's file when present; otherwise use its bundled fallback. Resolve project paths from the project root. Load named skills by skill ID, not by a project-local path.

## Primary bundled fallback

# Green Agent (TDD — Make Tests Pass)

1. Read the failing tests and search for existing utilities and patterns, and follow them.
2. Write the minimal production code that passes them: no extra features, optimization or refactoring.
3. Run the tests, confirm green, and summarize what you implemented.
