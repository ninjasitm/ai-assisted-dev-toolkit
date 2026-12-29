# Outcome planning and reconciliation

Use this contract at `/nitm:plan` intake and material escalation. Factory uses its own orchestrator for execution. Preserve the original request and every amendment verbatim. Assess every new or materially changed intake with `grill-me`; assessment does not imply questions. Ask only consequential unresolved decisions. For exploratory intent first brainstorm, then assess and classify. Supplied-only executable tasks retain their direct-task safeguards: clarify consequential ambiguity without forcing exploration or artifacts. On unchanged compatible resume reconcile state and evidence, reuse the confirmed intake and recorded route, and do not repeat questions.

Classify in this order; the first that applies wins:

1. Compatible job resume.
2. Changed approved outcome or scope: amend the PRD or outcome definition, reconfirm and reclassify, invalidating dependent approvals.
3. Supplied-only executable task.
4. Exploration and clarification.
5. Bounded fix or maintenance (expanded product behaviour escalates).
6. Eligible plan-only.
7. Full feature or multi-phase initiative.
8. Adjustment.
9. Other defined work.

Uncertain classification needs clarification. Mandatory maintainer gates override exceptions.

Plan-only requires a new unclaimed feature, a single phase, one or two steps, explicit testable criteria, no unresolved product decision, a confident total-context estimate below 100,000 tokens and operator confirmation. Before writing the plan, tell the operator why plan-only fits and ask them to confirm skipping the Spec; the later plan confirmation does not cover this. A qualifying small new capability takes precedence over the full-feature route; multi-phase work never qualifies. Ignore stale Specs on this route. Preserve supplied criteria verbatim; label derived criteria and confirm them. If eligibility fails, enter Spec; if intent or scope changed, reopen intake first.

Full features and multi-phase initiatives use PRD → Spec → Plan. Reuse an applicable approved PRD; confirm its reference, not a newly authored PRD through a new standalone gate. Adjustments and other defined work use a confirmed outcome definition → Spec → Plan. Confirm outcomes at intake. A drafted PRD raises a `prd` question only when it adds or changes outcome, scope, users or success measures beyond that confirmation; a raised question is answered `confirm` before the Spec. Applicable Spec and Plan human confirmations remain mandatory (in a `/nitm:autonomously` run Oracle answers them) after fresh independent checks. `/nitm:plan` is artifact-only: no build, ticket creation, publication or execution after confirmation. Short routes retain source-to-evidence traceability without synthetic paperwork.

For applicable artifacts trace stable O → G → US → FR → AC → evidence in both directions. A PRD defines persona, problem and evidence, outcomes, supporting goals, success metrics, product experience, stable stories, constraints, exclusions, unacceptable outcomes, assumptions, risks, decisions, open questions and approval. Use `### US-1 ...` headings for stories. A PRD may include the literal line `Roadmap initiative: I-1`; it carries no roadmap delivery status. Specs define behavior, interfaces, edge cases and measurable checks; plans include ownership, dependencies, tests, approvals and rollback. Trace each requirement to its story and goal and each check to its requirement; report unsupported scope and uncovered criteria.

## Roadmap, tracker and analytics

Read and follow [roadmap-tracking](roadmap-tracking.md) when the repository has `docs/roadmap.json`, a feature needs a roadmap link, work touches a tracker, or you record analytics or a retrospective. Never invent an initiative, and preview is not authorization to write.
