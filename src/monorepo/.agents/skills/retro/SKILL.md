---
name: retro
description: "Optional advisory retrospective on a Factory job after explicit operator acceptance, or run by hand on a Factory job or feature folder. Finds friction and suggests inexpensive guardrails without authorizing changes."
---

# Retro

Adapted from `mattpocock/skills`, `skills/engineering/retro/SKILL.md` at commit `d65391149dbb5fe76478e76fa8d5122b2aa5a70e` (https://github.com/mattpocock/skills/blob/d65391149dbb5fe76478e76fa8d5122b2aa5a70e/skills/engineering/retro/SKILL.md). That source is MIT licensed: Copyright (c) 2026 Matt Pocock. The license is at https://github.com/mattpocock/skills/blob/d65391149dbb5fe76478e76fa8d5122b2aa5a70e/LICENSE. This file is a new adaptation that copies no source text.

Look back only after explicit operator acceptance; an approver decision, passing tests or publication is not acceptance. Offer it optionally then; without acceptance, stop. It is advice, not a verdict, and never authorizes changes or changes a verdict, stage, gate, approval, or merge. Run no tests, lint, build, git, or tracker command. Edit nothing but the report file.

## Input

One accepted Factory job: verify the operator's acceptance evidence first (`decision.md` alone is not it). Read only:

- `decision.md` (header lines `Round: N` and `Tested commit: <sha|none>`)
- `build.md` and `qa.md` (in the build location)
- `round-<R>/review-*.md` and `round-<R>/post-build-fit-*.md` for that round
- `intake.md`, `plan.md`, `tasks.md`, and `spec.md` if present (plan-only jobs have none)

A manual run names a job id or a feature folder that resolves to one; with no job, name the artifacts to read. Do not read session logs, shell output, tracker data, or the network. Name any missing file and continue.

## Findings

List each point that needed a stop, repair, rework, redo or manual step, with the artifact line or heading as evidence. Categories:

- **Navigation:** hunted for a file or fact; a pointer would fix it.
- **Guardrails:** an automated check would have caught it, or one exists but is unwired or broken. Read the check commands in `AGENTS.md` first and report an unwired check as the finding.
- **Standards:** a reviewer or rule missed something, or a rule is unclear.
- **Steering:** an instruction in `AGENTS.md` or a skill is too long, unused, or contradicted.
- **Tool economy:** an expensive tool call was avoidable.
- **Information access:** a needed fact was unavailable.

Each guardrail is **deterministic** (mechanical: fixed pattern, banned API, import shape, file location; recommend an existing check or the cheapest new lint, type check, test, hook or CI job) or **judgment** (needs a human eye; a line in the coding standards the reviewer reads). Prefer a check; never use judgment where a check could enforce it.

Rank by severity, at most ten: **Blocker** (`ESCALATE`, `needs-human` stop, failed check), **Repair** (a `CHANGES` verdict), **Friction** (slowed, no stop).

## Redaction

Replace every secret, token, password, key, credential, connection string, personal email address or name, and internal host with `[redacted]`. Quote only the line that shows the problem. Never copy a value that looks like a secret, even if an artifact contains it.

## Report

```
Decision: <APPROVE|ESCALATE>, round <R>
Tested commit: <sha|none>

# Retro: <job id or feature>
Inputs: <each file read>
Missing inputs: <none, or the list>

1. [Blocker | Repair | Friction] <category>: <one-line finding>. Evidence: <artifact:line, redacted>. Guardrail: <deterministic: the check> | <judgment: the rule and where it goes>. Advice: <one specific change>.
```

The orchestrator may save it once as `round-<R>/retro-<D>.md` in the job folder, its first two lines using the decision word without `VERDICT:` and round from `decision.md` (`Decision`), and its `Tested commit`. If the file exists and those match, skip; if they differ, do not overwrite. A manual run on a job saves it only when the operator asks; with no job, print in chat and write nothing.
