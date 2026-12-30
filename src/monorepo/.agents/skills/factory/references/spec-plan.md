# Spec and plan

**Baseline.** No check runs without the user's original request. If `intake.md` has no `## Original request` or `## Baseline confirmed` (a start from a key or slug), show what you found (ticket text, existing spec) as candidates, have the user confirm or paste it, and save it under `## Baseline confirmed`.

## Loop, once for the spec and once for the plan

Plan-only jobs skip the spec.

For the plan, set `estimateMinutes` before the plan confirmation and show it in the summary; the user's estimate wins, no extra stop. If only that changes: `update` it together with `stage` `awaiting-plan`, `respond`, publish again, no replanning.

1. Dispatch `planner` (`roles/spec.md`, then `roles/plan.md`). It writes into the feature folder.
2. `update` stage `awaiting-spec` / `awaiting-plan` (for the plan also `size`, from its `**Size:**` line; no valid line after one retry is `unclear`).
3. Check it: A for the spec, B for the plan (`roles/check.md`). Also give B the confirmed spec.
   - `PASS`: continue.
   - `CHANGES` marked `requires user decision`: show the findings and ask, one decision per question; repair nothing until answered. For B, append the question and answer to `intake.md` (identify Oracle answers), revise the plan if needed and recheck. Confirming an existing choice alone neither reopens intake nor forces the spec route; changed requirements still follow the routing rules.
   - Other `CHANGES`: send the findings to `planner`, labelled as reviewer findings, and check again. A repair that changes nothing, or the same finding again, is BLOCKED.
4. Spec only: any open `[PRODUCT DECISION]` is a `question`, not a confirmation.
5. Show the artifact (spec: the PRD link from `outcome.prd` when the route has one, summary, criteria, open questions; plan: approach, every `## Records affected` line, steps, size, `tasks.md`, build mode, tracking) and the check's verdict, then publish `spec_confirmation` / `plan_confirmation` and wait, in every approval mode (a `/nitm:autonomously` run asks Oracle). Only publish after a `PASS` on the current file. Ask about an `unclear` size, build mode or tracking before the plan confirmation.
6. Requested changes: save the user's words verbatim as `spec-<k>.md` / `plan-<k>.md` (next free `k`), `respond`, rerun `planner` with that file, and go to 2.

A plan change that changes requirements goes back through the spec. UI work: if the project's rules call for mockups, ask once, record `mockups`, and list the files in `mockup_files` `{"spec":[…],"plan":[…]}` before publishing.
