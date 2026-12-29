---
name: systematic-debugging
description: Use when encountering any bug, test failure, or unexpected behavior, before proposing fixes, and when dispatching or dispatched as an agent to debug an issue
---

# Systematic Debugging

**No fixes without root cause investigation first.** Guessed fixes mask the real problem and create new ones, and working systematically is faster than thrashing. This holds for simple bugs, under time pressure and when the fix looks obvious. Complete each phase before the next.

If you're thinking "quick fix now, investigate later", "just try changing X", "it's probably X", "skip the test, I'll check by hand" or "one more attempt", stop and return to phase 1.

## 1. Root cause

Propose no fix until this phase is done: you can say what fails, where and why.

- Read errors, warnings and stack traces completely.
- Reproduce consistently. If you can't, gather more data; don't guess.
- Check recent changes: diff, commits, dependencies, config, environment.
- In multi-component systems (CI → build → signing, API → service → database), instrument each boundary and run once to see where it breaks before investigating that component. Record only redacted data type, count, or status; never log raw inputs, outputs, secrets, identifiers or personal data. Layer-by-layer example: [root-cause-tracing.md](root-cause-tracing.md).
- Trace a bad value back to its origin and fix at the source: [root-cause-tracing.md](root-cause-tracing.md).

## 2. Pattern

Find similar working code. Read any reference implementation completely, list every difference, however small, and check the dependencies, config and assumptions involved.

## 3. Hypothesis

State one: "X is the root cause because Y." Test it with the smallest change, one variable. If it fails, form a new one; don't stack fixes. If you don't understand something, say so, then research or ask.

## 4. Fix

1. Write a failing test or repro script first; it proves the fix (`test-driven-development`).
2. Make one fix for the root cause. No "while I'm here" changes or bundled refactoring.
3. Verify: the test passes, nothing else breaks, the issue is gone (`verification-before-completion`).
4. If it fails, count your attempts and return to phase 1 with what you learned. **After 3 failed fixes, stop.** Fixes that expose new coupling elsewhere, need massive refactoring or create new symptoms mean the architecture is wrong, not the hypothesis: question whether the pattern is sound, and discuss with the user before a fourth.

A redirection from the user ("stop guessing", "is that not happening?", "we're stuck?") also means return to phase 1.

If the cause really is environmental, timing or external, document what you investigated, handle it (retry, timeout, error message) and add monitoring. Most "no root cause" results are incomplete investigation.

## Techniques

- [dispatch.md](dispatch.md): dispatch template and report format for debugging by subagent
- [defense-in-depth.md](defense-in-depth.md): validate at several layers once the cause is found
- [condition-based-waiting.md](condition-based-waiting.md): replace arbitrary timeouts in flaky tests
