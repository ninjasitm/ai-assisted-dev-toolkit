---
name: grill-me
description: Assess new or materially changed intake and resolve consequential ambiguity before a spec, plan, or build relies on it. Ask only unresolved decisions that change the outcome; no questions are needed for clear requests.
---

# Grill Me

Settle the decisions that change the outcome. This skill only gathers answers.

_Attribution: the design-tree, frontier, and round format are adapted from mattpocock/skills (MIT), `skills/productivity/grilling/SKILL.md` at commit `d65391149dbb5fe76478e76fa8d5122b2aa5a70e`. No text is copied._

## When to Use

- Assess each new or materially changed `/nitm:plan` or Factory intake; reuse unchanged confirmed intake on resume. Other callers may request assessment.
- Ask only on real ambiguity in scope, acceptance criteria, or what gets built; not on clear requests.

## Rules

- **Read-only.** No file, tracker, git, or other writes.
- **Facts are yours.** Look them up first; ask the user only for decisions.
- **Decisions are the user's.** Put each one to the user as its own question; never assume an answer. Routine technical choices users won't notice are yours.
- **Real records.** Check real states and records in code and data. If neither the request nor a documented rule settles their treatment and plausible options give users different results, ask, naming the state and a real record. Otherwise ask nothing about it. Your default, reused code or a generic exclusion does not settle it.
- **Blocking only.** Ask what blocks the next step; record a non-blocking preference as open.
- **Batch.** Ask every question whose prerequisites are settled in one round; dependent ones wait.
- **Recommend and trade off.** Numbered options with a short pro/con and one recommendation, worded so "yes" accepts it.
- **Never auto-confirm.** Silence, a recommendation, or a partial answer is not acceptance; record it as open.
- **Stop when enough.** Stop when nothing blocking is left. A round cap set by the caller (for example, Factory) wins over the default. Without one, if more than three rounds seem necessary, say the request needs scoping and stop.
- **Existing approvals stand.** Never override or reopen an approval already given.
- **Not a gate.** It does not replace independent fit review, artifact acceptance, or human approval.

## Round Format

```
**Q1 — <title>**: <question, with numbered options and trade-offs>
Recommended: <option> — <one-line reason>
```

Then stop and wait.

## Done Report

- **Settled**: each decision with the user's answer, quoted.
- **Open**: unanswered decisions, each marked blocking or not.
- **Not accepted**: recommendations or assumptions the caller must not treat as given.
