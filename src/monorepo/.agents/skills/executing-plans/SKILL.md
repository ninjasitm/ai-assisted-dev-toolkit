---
name: executing-plans
description: Use when you have a written implementation plan to execute in a separate session with review checkpoints
---

# Executing Plans

Announce at start: "I'm using the executing-plans skill to implement this plan."

Checkpoints for the plan goal-fit check (B) use Oracle when available read-only, otherwise a fresh reviewer.

1. **Load and review critically.** Read the plan file, and check for applicable plan goal-fit evidence: an explicit B PASS for this plan (fit-review). Without it, request the plan goal-fit check (B). Do not start until the independent B review returns PASS and, where one applies, the user has confirmed the plan. Raise concerns with the user before starting; otherwise create a todo list.
2. **Execute a batch** (default: the first 3 tasks). Mark each in progress, then completed. Follow each step exactly, run its verifications, use the skills it names.
3. **Review, then report.** Get an independent review of the batch (`code-review`) and handle its findings. Then report what was implemented, the verification output and the review result, say "Ready for feedback.", and wait.
4. **Continue.** Classify each feedback item first: an ordinary repair stays within the plan; a plan or spec change follows Plan and Spec Changes in subagent-workflow.
5. **Finish.** After all tasks are verified, announce and use `finishing-a-development-branch` (required).

**Stop and ask, don't guess,** on a blocker (missing dependency, failing test, unclear instruction), a critical plan gap, or repeated verification failure.

Return to step 1 when the approach needs rethinking, or:
- Partner updates the plan based on your feedback: Planner revises it → plan goal-fit check (B) → applicable existing confirmation → resume the affected work. The partner's amendment remains the authoritative goal input.
