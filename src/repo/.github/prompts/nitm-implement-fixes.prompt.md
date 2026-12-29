---
name: "nitm:implement-fixes"
description: Implement bug fixes with proper tracking and validation
tools: ["read", "search", "edit", "terminal", "agent"]
argument-hint: "issue key or fix description"
---

# Implement Fixes

## Agent Dispatch

| Agent | When to use |
|-------|-------------|
| `fixer` | Bounded fixes — clear root cause, known scope |
| `oracle` | Ambiguous fixes — root cause unclear, needs investigation first |

**CRITICAL: READ:** [.claude/prompt-snippets/implement-fixes.md](../../.claude/prompt-snippets/implement-fixes.md).
