# Intake and routing

Nothing is created until this is done.

**Look first** (read-only): `AGENTS.md`, the code the request touches, existing `spec.md`/`prd.md` under `<FACTORY_FEATURE_PATHS>` for overlap or duplicates, and `nitm roadmap status` if there is a roadmap.

**`push-mr` only:** run `nitm factory auto-pr status` once. If it reports `off`, tell the user in one sentence that otherwise the job stops at the end for a yes, and offer to turn `auto-pr` on for the project in chat. Go on without waiting.

**Assess every new or materially changed request:** load and follow the `grill-me` skill, after brainstorming with the user if the intent is exploratory. Ask only what you cannot settle yourself and would change the spec: ambiguity, conflict with an existing feature, unclear target app, missing user or acceptance. Compare the request with the states and records that really occur. Where it leaves open how one is treated, and the options give users different results, ask, with one real example; a convenient default or reused code does not settle it. If nothing remains that would change the spec, skip the interview. At most five numbered questions (Factory's limit wins over grill-me's default), then wait. Open product questions that can wait become `[PRODUCT DECISION]` items in the spec. An unchanged resume repeats nothing.

- A term with two readings that would change requirements: first show concrete examples and counterexamples (checked against the glossary and ADRs; no doc writes; not counted as a question).
- If one blocking question remains that only a runnable demo can decide, you may offer a throwaway prototype as one of the five. Run it only on a yes: synthetic data, a temporary folder outside the project, no commits, new dependencies or external actions. Keep the decision, not the code.

**Route**: the first row that applies.

| # | Condition | Route (`record.route`) |
| --- | --- | --- |
| 1 | A compatible job exists | resume it |
| 2 | An approved outcome or scope changed | amend and reconfirm it, reclassify, redo dependent approvals |
| 3 | A supplied, executable task | no job: run it with the project's direct implement loop |
| 4 | Exploratory or unresolved | brainstorm, ask, reclassify |
| 5 | Bounded fix or maintenance | no job: direct loop; reclassify if behaviour grows |
| 6 | Small new request | `plan_only`, if [eligible](plan-only.md) |
| 7 | Full feature or multi-phase (new capability or user journey) | `full_feature`: PRD, spec, plan |
| 8 | Adjustment of a feature | `adjustment`: outcome, spec, plan |
| 9 | Other defined work | `other`: outcome, spec, plan |

For rows 3 and 5, hand over the request yourself; the user does not retype it.

A feature the user **supplied** that no roadmap initiative covers is not `full_feature` while `docs/roadmap.json` exists (the engine would require an initiative): route it `other`, still write a PRD if it is multi-phase, and never block on the missing initiative. For any other `full_feature` where a roadmap exists, ask which initiative and set `outcome.initiative`.

**Intake gate** (rows 6 to 9 when you asked questions, propose plan-only, or an outcome needs confirming, which rows 7 to 9 always do): show answers, route and why, outcome, scope and what's out, users and success measures, plus each smaller user-visible choice you made, with an example. Ask once: 1 continue, 2 change, 3 confirm this but use the spec route (when proposing plan-only). Choosing a spec route in the user's own words counts as 3, unless they also ask for changes: then revise and reconfirm. 1 or 3 confirms what was shown and the intent to write any PRD the route needs; an approved PRD is confirmed by reference. After 3, take the route the user named, else rows 7 to 9, subject to the roadmap rule above; don't repeat the gate. Ask a missing initiative as a plain question.

In the outcome summary (intake gate), show due date, type, priority, parent and follow-up, marking your proposals; no extra stop. The user's values win; otherwise run `date`, propose a realistic due date, and use priority `normal`. `parent` is the existing roadmap feature, PRD story or tracker epic this job belongs to, never its own ticket; if none, omit it. A ticket's key and URL come from the user or tracker, never guess; omit an unknown URL. In an autonomous run your values stand.

## Create the job

1. Feature folder: reuse the matching `<root>/<KEY>-<slug>/` or `<root>/<slug>/`; several matches: ask. New ones go to the first root without `*`, or into the one app a `*` root matches (say which). `<KEY>` is a ticket key like `ABC-12`.
2. If an open job already has this `feature_dir`, resume it; do not create a second.
3. Id `<NNN>-<slug>`: one above the highest number in `factory/jobs/` and `factory/archive/`.
4. `create` (on `job_exists`, take the next number) with `record`: `dueDate` (`YYYY-MM-DD`), `type` (`feature`, `fix`, `improvement`, `upkeep`), `priority` (`high`, `normal`, `low`), `route`, `stage` (`plan` for plan-only, else `spec`), `spec_route` (`plan-only` or `spec`), `feature_dir`, `issue_key` and `issue_url` when known, `parent` and `followsUp` when known, `size` `unclear`, `tracking` `none`, `worktree` (`false` for in-place), `worktree_path` `null`; `retro` `true` if asked or the RETRO setting is `on`; `learn` `true` only if asked. A `full_feature` with an approved PRD already also gets `outcome` `{"prd":"<its path>"}` (plus `initiative` where there is a roadmap); the engine refuses the Spec without it.
5. Write `factory/jobs/<id>/intake.md`: the request verbatim under `## Original request` (only if the user typed it), questions and answers, what the intake gate showed, `## Route` with its reason.

## PRD (only `full_feature` or multi-phase work, with no approved one)

Other routes go straight to [spec-plan](spec-plan.md). Before the Spec: dispatch `planner` (`roles/prd.md`) to draft it from what the intake gate confirmed. If the draft holds only that, `update` `outcome` `{"prd":"<path>"}` (plus `initiative` where there is a roadmap) without asking again, then [spec-plan](spec-plan.md). If it adds or changes outcome, scope, users or success measures, publish a `question` (`subjectID` `prd`, `path` the PRD, choices `confirm` and `changes`) that shows only that difference. On changes, redraft and ask again. A question once asked must be answered `confirm` before the Spec; then `update` `outcome` as above and go to [spec-plan](spec-plan.md).

**Roadmap** (if `docs/roadmap.json` exists): never hand-edit `docs/roadmap.md`; `nitm roadmap sync --root . --write` refreshes stale Markdown, and a conflict is reported, not overwritten. A real new feature with no initiative gets one pending-reconciliation entry ([engine-extra](engine-extra.md)); never invent or infer an initiative, and never block on it.
