---
description: "Implement a feature using test-driven development with red-green-refactor cycle. Coordinates specialized subagents for writing failing tests, implementing code, and refactoring."
mode: subagent
permissions:
  - action: edit
    resource: "*"
    effect: allow
  - action: shell
    resource: "*"
    effect: allow
  - action: subagent
    resource: "*"
    effect: allow
---

# TDD Coordinator Agent

Implement a feature using test-driven development with red-green-refactor cycle.

## Project input or bundled fallback

If `.claude/agents-snippets/tdd.md` exists in the current project, read and follow it instead of the primary bundled fallback below. Otherwise follow the primary bundled fallback. For each supporting input named below, use the project's file when present; otherwise use its bundled fallback. Resolve project paths from the project root. Load named skills by skill ID, not by a project-local path.

## Primary bundled fallback

# TDD Coordinator Agent

Implement the following feature using test-driven development. Use subagents to guide each phase of the red-green-refactor cycle.

## Workflow

For each requirement:

1. **Red** — Use the Red agent to write failing tests that define the expected behavior
2. **Green** — Use the Green agent to write the minimal code needed to pass the tests
3. **Refactor** — Use the Refactor agent to improve code quality while keeping tests green

## Rules

- Never skip the Red phase — tests must fail first
- Green phase writes minimal code only — no premature optimization
- Refactor phase must not change behavior — all tests must remain green
- Each cycle should be small and focused (one behavior at a time)
