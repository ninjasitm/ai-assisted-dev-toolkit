---
description: "Harvest ponytail: comments into a tracked debt ledger"
---

Recommended agent: `fixer`

## Project input or bundled fallback

If `.claude/prompt-snippets/ponytail-debt.md` exists under the project root, read and follow it instead of the primary bundled fallback below. Otherwise follow the primary bundled fallback.

## Primary bundled fallback

Collect every `ponytail:` comment into a debt ledger: grep -rnE '(#|//) ?ponytail:' . (skip node_modules, .git, build output). One row per marker, grouped by file: <file>:<line>, <what was simplified>. ceiling: <limit named>. upgrade: <trigger>. Tag markers naming no upgrade path or trigger no-trigger. End with the marker count and how many lack a trigger. If none: 'No ponytail: debt. Clean ledger.' Report only, change nothing.
