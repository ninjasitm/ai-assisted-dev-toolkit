# Plan-only route

No spec: `plan.md` carries the requirements. **All** must hold, else use the spec route (an unknown counts as a miss):

- A new feature: no folder, spec, plan or job names it.
- One or two plan steps.
- Testable acceptance criteria come from the request or answers (ones you derive are labelled `Derived:` and confirmed).
- No open product decision or ambiguity.
- The whole working context (instructions, files read, results, QA) stays well under 100k tokens; if not, suggest splitting.
- The user confirms it at the intake gate.

The job starts at stage `plan`. Never read, copy or require `spec.md`, even a stale one.

**Re-enter the spec route**, before the build, if the plan's size is not `small`, a product decision opens, a change touches requirements, or a check finds the scope grew: tell the user why, set `route` (`full_feature`, `adjustment` or `other`), `spec_route` `spec`, stage `spec`. Reuse the confirmed intake; reopen it only if the outcome, scope, users or measures changed or were never confirmed. Follow [intake](intake.md)'s roadmap and PRD rules for the new route before the Spec. Then spec, confirmation, a new plan and a new plan confirmation. After the build starts, use [rework](rework.md) instead.
