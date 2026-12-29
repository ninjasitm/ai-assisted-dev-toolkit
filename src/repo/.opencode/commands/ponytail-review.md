---
description: "Review changes for over-engineering, what can be deleted"
---

Recommended agent: `oracle`

## Project input or bundled fallback

If `.claude/prompt-snippets/ponytail-review.md` exists under the project root, read and follow it instead of the primary bundled fallback below. Otherwise follow the primary bundled fallback.

## Primary bundled fallback

Review the current code changes for over-engineering only, not correctness. One line per finding: L<line>: <tag> <what to cut>. <replacement>. Tags: delete (dead code/speculative feature), stdlib (reinvented standard library), native (dependency doing what the platform does), yagni (abstraction with one implementation), shrink (same logic, fewer lines). End with the net lines removable. If nothing to cut: 'Lean already. Ship.'
