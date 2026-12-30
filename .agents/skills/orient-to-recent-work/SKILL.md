---
name: orient-to-recent-work
description: Build a compact mental model of recent project activity before any non-trivial task. Use proactively at the start of a session and before any investigation, planning, refactor, or multi-file change. Skip only for trivial fixes (typos, isolated docs, version bumps, mechanical refactors with a known target).
---

# Orient to recent work

Before a non-trivial task, learn what happened recently so settled decisions are not reopened. Once per session; repeat only if scope changes dramatically. Skip typos, isolated docs, version bumps and mechanical refactors with a known target.

1. If `CHANGELOG.md` exists, read [Unreleased] and the latest released section; otherwise use recent commits and other project history.
2. `git log --oneline -20`
3. For commits touching files you will modify, `git show <hash> --stat` (scope, not the full diff).

Keep a 3–5 line summary: what's in flight, what just shipped, recent decisions affecting the task (naming, refactor, schema), and, if relevant, `Recent touch on <files>: <commit summary>`.
