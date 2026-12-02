---

---

## Agent Dispatch

> **Recommended agent:** `oracle`
> Diff-level over-engineering review

## Project input or bundled fallback

If `.claude/prompt-snippets/ponytail-review.md` exists in the current project, read and follow it instead of the primary bundled fallback below. Otherwise follow the primary bundled fallback. For each supporting input named below, use the project's file when present; otherwise use its bundled fallback. Resolve project paths from the project root. Load named skills by skill ID, not by a project-local path.

## Primary bundled fallback

---
description: Review changes for over-engineering, what can be deleted
---

Review the current code changes for over-engineering only, not correctness. One line per finding: L<line>: <tag> <what to cut>. <replacement>. Tags: delete (dead code/speculative feature), stdlib (reinvented standard library), native (dependency doing what the platform does), yagni (abstraction with one implementation), shrink (same logic, fewer lines). End with the net lines removable. If nothing to cut: 'Lean already. Ship.'
