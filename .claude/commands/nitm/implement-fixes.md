---
description: Implement bug fixes with proper tracking and validation
allowed-tools: "Read, Write, Edit, Bash(*), Task"
argument-hint: "bug description or fix requirements"
---

# Implement Fixes

## Agent Dispatch
| Agent | When to use |
|-------|-------------|
| `fixer` | Bounded fixes — clear root cause, known scope |
| `oracle` | Ambiguous fixes — root cause unclear, needs investigation first |

Follow the prompt defined in [.claude/prompt-snippets/implement-fixes.md](../../prompt-snippets/implement-fixes.md).
