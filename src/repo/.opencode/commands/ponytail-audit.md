---
description: "Audit the whole repo for over-engineering, what can be deleted"
---

Recommended agent: `oracle`

## Project input or bundled fallback

If `.claude/prompt-snippets/ponytail-audit.md` exists under the project root, read and follow it instead of the primary bundled fallback below. Otherwise follow the primary bundled fallback.

## Primary bundled fallback

Audit the entire repository for over-engineering only, not correctness. Scan the whole tree, not a diff. One line per finding, ranked biggest cut first: <tag> <what to cut>. <replacement>. [path]. Tags: delete (dead code/speculative feature), stdlib (reinvented standard library), native (dependency doing what the platform does), yagni (abstraction with one implementation), shrink (same logic, fewer lines). End with the net lines and dependencies removable. If nothing to cut: 'Lean already. Ship.'
