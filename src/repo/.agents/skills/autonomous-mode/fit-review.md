# Goal-Fit Brief

Read and follow this brief when a gate or command asks for a goal-fit check of a spec, plan or approach, or a review of a build. It adds to the calling flow's reviewer rules.

## Letters (one meaning each)

A **goal-fit check** (A, B, C) asks "does this direction serve the stated goal?": Oracle runs it, read-only. A **Review** (letter D, the post-build implementation check, and all code review) asks "is it built correctly, and does it fit?": a fresh independent reviewer runs it after the work is declared done. Oracle never runs a review. Call A to C goal-fit checks, never reviews.

| Letter | Meaning, and when it runs | Run by |
| --- | --- | --- |
| **A** | Spec goal-fit check: before the spec gate, and after any spec change | Oracle; fallback a fresh reviewer |
| **B** | Plan goal-fit check: a written execution plan, before the plan gate or execution, and after any plan change | Oracle; fallback a fresh reviewer |
| **C** | Approach goal-fit check: the planner's read-only approach note against the task, before its first build | Oracle; fallback a fresh reviewer |
| **D** | Implementation review: after the builder declares done (after reconciling several), before verification and code review, and after every repair. In Factory: the post-build implementation check, saved as the post-build fit record `round-<U>/post-build-fit-<j>.md` | Fresh independent reviewer, never Oracle |
| **R** | User-directed rework classification: classifies the user's rework note as `repair`, `plan change` or `spec change` before any build restarts, and does not repair it. Factory file: `rework-classification-<b>.md` | Fresh independent reviewer, never Oracle |

## Applicability

C and D apply only when there is an accepted spec or plan. Supplied-only tasks and fixes skip C and D; they need no approach note. Builder inputs carry the approach note only where C ran.

## Independence and Oracle

- Oracle steers: it runs only goal-fit checks A, B, and C, read-only. It never runs D, code review or the post-build check, and never approves a human gate, scope expansion, publication or merge. In a `/nitm:autonomously` run a separate, fresh Oracle session may also decide; it never decides on its own check.
- When Oracle is not available read-only, a fresh independent reviewer runs the goal-fit check. With no independent checker or reviewer, the caller reports `BLOCKED: no independent reviewer`: that acceptance stops; unrelated authorized work continues.
- The checker is read-only and independent: it edits, stages and authors nothing (a planner authors revisions), and self-review or one session playing every role does not count. Review the current artifacts from scratch on every run, including resumed runs. Human spec and plan confirmation stays separate and mandatory. No check replaces it.

## Goal sources

Goal authority is only the original user request, verbatim, and every explicit user amendment, which the caller passes to you as text in the dispatch. Also trace against accepted constraints passed with it (not authority alone): the confirmed PRD or outcome definition; for B the accepted spec's requirements, criteria and `[DECIDED]` items (plan-only: the plan's Requirements Source and Acceptance Criteria); for D the accepted spec and plan.

Not goal sources: a slug, a ticket key or title, the spec alone, a summary, an earlier finding. Without the original request, do not infer goals: A to D return `VERDICT: CHANGES` with `Missing authoritative baseline: requires user decision; do not auto-repair.`; R saves no classification and reports `BLOCKED: missing authoritative baseline`. Quote the original request, and both sides where a lower source conflicts.

## Trace and lenses

Trace O → G → US → FR → AC → evidence where applicable, from actual inputs rather than an artifact's claims, both ways. **Forward:** name what covers each goal, or report the gap. **Backward:** anything no goal needs is scope drift; needed implementation detail (a migration, say) is fine and needs no criterion of its own.

- **Ponytail:** flag anything beyond the simplest work that meets the goals; block only when it adds unjustified scope or complexity.
- **SOLID and SRP, proportional:** flag a split only when it harms a goal. Require no abstractions; do not forbid a justified interface.

## Plan goal-fit check (B)

It is letter B. It is not a separate checkpoint. It covers a written execution plan, or one driving delegated or multi-task work, not bookkeeping todos, approach notes covered by C, or trivial single-file work. Substance decides, not format: a consequential scope, approach, requirement or acceptance change cannot escape it by being called a todo, note or single-file edit. Order: planner revision, B `PASS`, the applicable human confirmation, execution. Repairs from B go to the planner, not the builder. Note the PASS and plan version in the conversation or progress record; no new file. The coordinator owns freshness and reuse, and a skill entry point alone never starts a second check. For affected records, inspect code and data independently. Trace each real state and its planned result to the request, documented rules or confirmed decisions. An unresolved user-visible difference requires a user decision.

## Checkpoints and dispatch

A dispatch carries the letter, goal sources, accepted spec and plan if any, reviewed inputs (paths, commit, changed files; for C the approach note) and the whole feature's summary and goals as context. Check results are evidence, not goal authority.

## Verdicts, decisions and repairs

- `VERDICT: PASS` means no blocking findings. Absence of blocking findings is not a pass: the verdict must be stated.
- A change to a goal (dropping, narrowing or adding one), or anything only the user can settle, is a blocking finding marked `requires user decision; do not auto-repair`. It stays blocking until the user resolves it with an explicit amendment; do not assume an answer.
- **Expansion.** A reviewer finding alone never authorizes new scope. Oracle may recommend an in-goal expansion (with its basis, traced to a quoted goal or amendment, no goal changed); that is not permission. It is `VERDICT: CHANGES` marked `pending expansion; planner revision required`: the planner revises, an independent check reviews the revision, an accepted spec or plan is confirmed by the user again, and only then is it built. A fallback reviewer (not Oracle) marks a possible expansion `requires user decision; do not auto-repair`. A goal-changing, out-of-goal or ambiguous expansion always requires a user decision.
- **Decision wins.** If any blocking finding requires a user decision, the whole verdict is a decision: stop and ask, and do not repair even the repairable findings. Repair only when every blocking finding is repairable.
- **Repairs.** Other findings are scoped repairs naming the section and change; the caller passes them to the author. You do not write repair notes or repair files. After any `CHANGES`, the check runs again on the changed inputs; reuse is never allowed after a `CHANGES`. Stop as `BLOCKED` when a repair changes nothing or the same finding returns unchanged.
- **Freshness.** A `PASS` covers the exact subject revision and dependent input revisions named in its reply. Run it again when any dependent input changes, including a repair or upstream approval; downstream confirmations lapse with it. R runs again on every resume or rework, then A or B if it classifies a spec or plan change (each with its human confirmation before the rebuild). Record the revisions and evidence used; a stale PASS or self-attestation is not a current review.
- A user decision stops the affected work and its dependents; unrelated work continues.

## Output

The first line is exactly `VERDICT: PASS` or `VERDICT: CHANGES`, then `Checkpoint: <A|B|C|D>` and `Reviewed inputs: <paths, commit, changed files, plan and sources, or approach note>`. R replies `CLASSIFICATION: <repair|plan change|spec change>` instead. `CHANGES` needs at least one blocking finding. Then these headings: **Goal sources** (original request quoted, amendments, conflicts), **Trace** (forward, backward), **Blocking findings** (`[section] Problem. Repair: <change>`), **Decisions for the user**, **Notes (non-blocking)**.
