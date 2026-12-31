---
name: autonomous-mode
description: Use after an accepted task list or plan (or a supplied authorized task, feature or list) to run every dependency-ready unit, get Oracle guidance once per technical-unknown blocker, park only blocked closures, and queue human-only items for the developer last. Never skips a goal-fit check, review, approval, or human gate. Also use when the user types /nitm:autonomously.
---

For fit review, use the project file `.claude/rules-snippets/fit-review.md` when present; otherwise read the bundled [fit-review.md](fit-review.md).

For the subagent workflow, use the project file `.claude/rules-snippets/subagent-workflow.md` when present; otherwise read the bundled [subagent-workflow.md](subagent-workflow.md).

# Autonomous Mode

Run an accepted plan forward. Autonomous mode never picks an agent: each task routes to its specialist by its content, exactly as it does outside autonomous mode. **Announce:** "I'm using the autonomous-mode skill to run the accepted tasks."

**Only when the user typed `/nitm:autonomously`:** read [run.md](run.md) first. It changes who answers questions until the run ends and adds the merge and deploy rules. Ordinary words asking for autonomous work never start it: everything below applies, with the normal approvals.

## Activation

Load this skill only when an accepted source exists: a supplied authorized task (`/nitm:implement`), a supplied authorized feature or task list, or an accepted one (`/nitm:implement-feature`, no plan required), or a plan that has passed its human confirmation gate (Factory's build stage).

- Single task (`/nitm:implement`, one task, no dependencies): do not load this skill up front. Load this skill at the first blocker.
- **Multiple tasks:** load this skill only after the accepted input exists.
- **Units** are the task list's lines, or on a plan-only job without one, the plan's numbered steps.

Goal-fit check C still gates each first build where it applies, review D still gates aggregate verification and review, and Factory's post-build fit check still precedes its review round (fit-review Applicability).

## Authority

This skill grants no approval, scope or checkpoint waiver, and does not widen the calling flow's permissions. Ordinary lawful writes the flow defines (builder edits, progress records, ticking an accepted task) stay allowed. Do not create plan, spec or task files, and do not add record fields. Only the calling flow selects its resume and repair commands. Do not guess or invent one; if unknown, park the item with that question.

- **`/nitm:implement`:** the supplied task is the authority; its exception covers missing spec, plan and task files.
- **`/nitm:implement-feature`:** the supplied feature or task list is the authority; no spec or plan gate is invented. Approvals and checks that already apply must be in place before dispatch, and code review always runs.
- **C and D:** only supplied-only work without an accepted spec or plan skips them.
- **Factory (post-plan only):** the human has confirmed the plan gate. This mode never confirms a spec or plan gate, and never gives final approval when `APPROVAL_MODE=human`.

`grill-me` is pre-approval clarification and is not run during execution. **Goal-fit checks and reviews** are independent and read-only, and never replace a human gate.

## Scheduling

Build the graph per the subagent workflow, Dependency Graph and Parallel Batches.

1. A unit is eligible when its dependencies are accepted, its authority is in place, it is not parked, and its writable scope is disjoint from the rest of the batch (an undeclared write set runs serially).
2. Dispatch every eligible unit in batches and reconcile each result before its dependents.
3. Park only a blocked unit and its transitive dependents; everything else keeps running.
4. When nothing is eligible, go to Completion.

## Blocker Classes

Each blocker gets one class, by who can settle it. One that fits a human and a technical class is human.

| Class | What it is | Route |
| --- | --- | --- |
| **Technical-unknown** | Cause or approach not established, and in-scope sources may answer it | One read-only Oracle consult per stable key |
| **Requirement meaning** | Sources do not settle what the task requires | Human-only. No Oracle |
| **Role or permission** | Needs a role, permission, secret or environment the flow does not grant | Human-only. No Oracle |
| **Undefined check command** | A required check is not defined by manifests, CI or docs | Human-only: ask for it. Oracle may not invent one |
| **Human approval or decision** | A `requires user decision` finding, mandatory approval, scope change, manual QA `accept`, unapproved external action (not routine ticket updates allowed by Consent) | Human-only. No Oracle |

## Oracle Consults

- Technical-unknown only. A consult is separate from Oracle's goal-fit checks, and Oracle never authorizes anything through it.
- **Stable key:** the task identity plus the cited inputs (file paths with content, quoted criterion, check output), not the global commit or other workers' activity.
- Never consult the same key twice. A goal-relevant change to a cited input makes a new key and one new consult; that is a reason to re-examine, not approval.
- Guidance is not authority: Oracle cannot change goals, scope, plan, criteria or checks, or approve, accept or review. The builder then repairs within the task; verification and review follow. Expansion goes through fit-review's rules and is not eligible until revised and approved.
- No in-scope answer, or an answer that turns out human-only (`inconclusive`): park.

## Parking

Record each blocker immediately in the existing progress record, or the conversation; add no file or schema. Note the unit and dependents, class, what is needed and why, safe options or a targeted input, the consult key and result if any, and the next action with its resume trigger. Keep parked items visible in every update and the final report; never drop one silently.

## Completion

A run is finished only when no eligible unit remains.

1. Give the developer one numbered list of human-only actions: action, class, affected tasks and resume trigger. Use AGENTS.md's targeted-input format for data. Invent no command.
2. A task with a parked mandatory item is not completed, ready or merged: report BLOCKED or NEEDS-DECISION. The run is not DONE while one is parked.
3. End the turn with exactly one state from the subagent workflow, Turn Completion and Waiting.

**Global gate exception.** A spec or plan confirmation, final approval, or a run-wide security or permission gate stops dependent work immediately. Keep running units that do not depend on it, then end with the queued list.

## Hard Rules

- Never delegate a human-only item or mark it passed on a guess.
- Never retry a parked blocker without a changed cited input.
- Never commit, stage or push beyond what the calling flow allows.
- Never weaken a check, add a bypass or accept a human check for the user.
- Mandatory gates are never skipped, even when every technical unit is finished.
