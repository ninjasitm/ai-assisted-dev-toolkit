---
name: receiving-code-review
description: Use when receiving code review feedback, before implementing suggestions, especially if feedback seems unclear or technically questionable - requires technical rigor and verification, not performative agreement or blind implementation
---

# Code Review Reception

Feedback is a suggestion to evaluate, not an order: read it all, verify it against the codebase, then implement or push back.

**Unclear items:** clarify all of them before implementing any; they may be related. ("I understand 1, 2, 3 and 6. I need clarification on 4 and 5 before proceeding.")

Restate each requirement in your own words, or ask.

**From the user:** implement once understood; ask if scope is unclear.

**From external reviewers**, check first: correct for this codebase? breaks anything? why is it built this way now? works on all platforms and versions? does the reviewer have the context? If you can't verify, say what's missing and ask how to proceed. If it conflicts with the user's earlier decisions, discuss with the user first.

**Push back** when a suggestion breaks functionality, is wrong for this stack, adds unused features, ignores legacy or compatibility needs or missing context, or conflicts with the user's architecture (involve the user).

**"Implement it properly" suggestions:** grep for real usage. If unused, propose removing it (YAGNI).

## Plan and Spec Feedback

Classify feedback as an ordinary repair or a plan or spec change, and follow Plan and Spec Changes in subagent-workflow. A plan or spec change goes to the planner and back through the matching goal-fit check (A for a spec, B for a plan). This skill adds no gate of its own.

## Implementation Order

Clarify first, then blocking issues (breakage, security), simple fixes, complex fixes. Test each fix and check for regressions.

## Replying

No performative agreement or thanks ("You're absolutely right!", "Great point!"). State the fix ("Fixed: [change] in [location]"), ask the question, or give the technical reason against, citing code or tests. If your pushback was wrong, say so in one line and fix it.

On GitHub, reply to inline comments in their thread (`gh api repos/{owner}/{repo}/pulls/{pr}/comments/{id}/replies`), not as a top-level PR comment.
